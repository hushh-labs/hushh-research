"""One claimed occurrence; settle before releasing the existing update permit."""

from __future__ import annotations

import asyncio
import logging
import time
from contextlib import suppress
from typing import TYPE_CHECKING
from uuid import uuid4

from hushh_mcp.one_adk.memory_telemetry import record_schedule_event
from hushh_mcp.services.pod_scheduled_contracts import (
    ExistingSchedule,
    ResumableScheduledCapability,
    ScheduledContinuation,
    ScheduleRefused,
    occurrence_id,
)
from hushh_mcp.services.pod_scheduled_journal import (
    LOCKDOWN_PAUSED,
    WAKE_BUDGET_PAUSED,
    ScheduledTaskJournal,
)
from hushh_mcp.services.pod_scheduled_lease import LEASE_SECONDS, ScheduledExecutionLease
from hushh_mcp.services.pod_scheduled_recurrence import (
    following_slot,
    replacement_for_missed_slot,
    scheduled_slot,
    set_scheduled_slot,
)

if TYPE_CHECKING:
    from hushh_mcp.services.pod_scheduled_notices import ScheduledRunNotices

logger = logging.getLogger(__name__)
_CAPABILITY_LABELS = frozenset(
    {
        "agent_one.execute_task.v1",
        "agent_files.organize_file.v1",
        "mail.send_followup.v1",
    }
)
_PROVIDER_LABELS = frozenset({"gemini", "vertex", "openai", "azure_openai", "anthropic", "puppy"})
_OUTCOME_LABELS = frozenset(
    {"completed", "failed", "needs_review", "cancelled", "outcome_uncertain"}
)


def _record(event: str, row: dict | None) -> None:
    terms = row.get("terms") if row else None
    record_schedule_event(event, goal_linked=isinstance(terms, dict) and bool(terms.get("goal_id")))


def _safe_model_label(model: object) -> str:
    raw = str(model or "").strip().lower()
    if not raw:
        return "unknown"
    if raw in {"gemini-helium", "gemini-4-hydrogen"}:
        return raw
    return "other"


def _log_segment_telemetry(
    claimed: dict, lease: ScheduledExecutionLease, outcome: str, elapsed_ms: int
) -> None:
    raw_cap = str(claimed.get("capability") or "")
    cap = raw_cap if raw_cap in _CAPABILITY_LABELS else "other"
    meta = getattr(lease, "last_telemetry", None) or {}
    terms_binding = (claimed.get("terms") or {}).get("model_binding") or {}
    raw_provider = str(meta.get("provider") or terms_binding.get("provider") or "").strip().lower()
    provider = (
        raw_provider
        if raw_provider in _PROVIDER_LABELS
        else ("other" if raw_provider else "unknown")
    )
    model = _safe_model_label(meta.get("model") or terms_binding.get("model"))
    llm_calls = meta.get("llm_calls_used", 0)
    calls = llm_calls if isinstance(llm_calls, int) and llm_calls >= 0 else 0
    with suppress(Exception):
        logger.info(
            "pod.schedule_segment capability=%s outcome=%s provider=%s model=%s llm_calls_used=%d elapsed_ms=%d",
            cap,
            outcome if outcome in _OUTCOME_LABELS else "outcome_uncertain",
            provider,
            model,
            calls,
            max(0, elapsed_ms),
        )


class ScheduledTaskRunner:
    def __init__(
        self,
        journal: ScheduledTaskJournal,
        capabilities,
        admission,
        offer,
        *,
        notices: ScheduledRunNotices | None = None,
    ):
        self.journal, self.capabilities = journal, capabilities
        self.admission, self.offer = admission, offer
        self.access, self.clock = journal.access, journal.clock
        self.notices = notices
        self._cleanup: dict[str, asyncio.Task] = {}
        self.cleanup_failures: dict[str, str] = {}

    async def continue_review(
        self,
        schedule_id: str,
        revision: int,
        occurrence: str,
        continuation: ScheduledContinuation,
        *,
        caller_check,
        caller_grant: dict,
    ) -> dict:
        from hushh_mcp.services.pod_scheduled_reclaim import reclaim_review

        row = permit = lease = None
        try:
            await caller_check()
            rows, _ = await self.journal.snapshot()
            row = rows.get(schedule_id)
            if (
                row is None
                or row["revision"] != revision
                or (row.get("last_run") or {}).get("id") != occurrence
            ):
                raise ScheduleRefused("SCHEDULE_CONTINUATION_CHANGED")
            capability = self.capabilities.get(row["capability"])
            if not isinstance(capability, ResumableScheduledCapability):
                raise ScheduleRefused("SCHEDULE_CONTINUATION_UNAVAILABLE")

            async def authorize(current):
                await caller_check()
                await self.journal.check_horizon(current)
                await self.journal.check_grant(
                    {**caller_grant, "scopes": current["grant"]["scopes"]}
                )
                await capability.check_continuation(current)
                await caller_check()

            await authorize(row)
            permit = await self.admission.acquire_turn(incarnation=self.access.incarnation)
            if self.notices:
                await self.notices.arm_after_approval(row, occurrence)
            claimed = await reclaim_review(
                self.journal,
                row,
                continuation,
                limit=capability.max_active_seconds,
                authorize=authorize,
            )
            lease = ScheduledExecutionLease(self.journal, claimed)
            return await self._execute(claimed, capability, lease, continuation)
        except Exception:
            # The owner check and turn admission can also refuse before a lease exists.
            # After reclaim, only the execution and settlement outcomes apply.
            if lease is None:
                _record("approval_refused", row)
            raise
        finally:
            if permit is not None:
                await self._finish_permit(lease, permit)

    async def run(self, schedule_id: str, revision: int, occurrence: str) -> dict:
        current = await self._pending(schedule_id, revision, occurrence)
        if current is None:
            return await self.journal.get(schedule_id)
        capability = self.capabilities.get(current["capability"])
        if capability is None:
            raise ScheduleRefused("SCHEDULE_CAPABILITY_UNAVAILABLE")
        limit = capability.max_active_seconds
        if type(limit) is not int or not 1 <= limit <= 900:
            raise ScheduleRefused("SCHEDULE_EXECUTION_LIMIT_REFUSED")
        permit = await self.admission.acquire_turn(incarnation=self.access.incarnation)
        lease = None
        try:
            try:
                await self.journal.require_background_wake_budget()
                claimed = await self._claim(schedule_id, revision, occurrence, limit)
            except ScheduleRefused as exc:
                if exc.code not in {LOCKDOWN_PAUSED, WAKE_BUDGET_PAUSED}:
                    raise
                return await self._pause_locked_occurrence(schedule_id, revision)
            if claimed["state"] != "running":
                _record("missed", claimed)
                if claimed["state"] == "pending_delivery":
                    await self._publish(claimed)
                return await self.journal.get(schedule_id)
            lease = ScheduledExecutionLease(self.journal, claimed, background=True)
            return await self._execute(claimed, capability, lease)
        finally:
            await self._finish_permit(lease, permit)

    async def _finish_permit(self, lease: ScheduledExecutionLease | None, permit) -> None:
        # A response deadline is not termination. Keep durable cancellation
        # pending and the update permit held until all owned tasks acknowledge.
        async def finish():
            if lease is not None:
                await lease.wait_quiescent()
                if not lease.settled:
                    await self._settle_lease(lease, "outcome_uncertain")
            await permit.release()

        key = lease.claimed["last_run"]["claim_id"] if lease is not None else uuid4().hex
        task = asyncio.create_task(finish(), name="scheduled-cleanup")
        self._cleanup[key] = task

        def closed(task):
            self._cleanup.pop(key, None)
            # Retain repair identity, not finished tasks or private tracebacks.
            if task.cancelled() or task.exception() is not None:
                self.cleanup_failures[lease.claimed["id"] if lease else "admission"] = key
                _record("cleanup_failed", lease.claimed if lease else None)

        task.add_done_callback(closed)
        if lease is None or lease.quiescent:
            await asyncio.shield(task)

    async def _pending(self, schedule_id: str, revision: int, occurrence: str) -> dict | None:
        await self.journal.check()
        rows, _ = await self.journal.snapshot()
        current = rows.get(schedule_id)
        if current is None:
            raise ScheduleRefused("SCHEDULE_NOT_FOUND")
        if current["delivery_revision"] != revision or current["state"] not in {
            "pending_delivery",
            "scheduled",
        }:
            # Settlement may have committed the next occurrence before its
            # queue publication reply was lost. The old worker retry repairs
            # only that durable outbox; it never repeats the completed effect.
            if (
                current["state"] == "pending_delivery"
                and current["incarnation"] == self.access.incarnation
                and current["authorization_expires_at"] > self.clock()
            ):
                _record("delivery_retry", current)
                await self._publish(current)
            return None
        if occurrence != occurrence_id(schedule_id, revision, current["next_run_at"]):
            raise ScheduleRefused("SCHEDULE_DELIVERY_REFUSED")
        if (
            current["incarnation"] != self.access.incarnation
            or current["authorization_expires_at"] <= self.clock()
        ):
            return None
        try:
            await self.journal.check_horizon(current)
        except ScheduleRefused:
            return None
        if current["next_run_at"] > self.clock():
            # Long-horizon delivery is a metadata checkpoint, never an early effect.
            await self._publish(current)
            return None
        return current

    async def _claim(self, schedule_id: str, revision: int, occurrence: str, limit: int) -> dict:

        def claim(rows):
            row = rows.get(schedule_id)
            if (
                row is None
                or row["delivery_revision"] != revision
                or row["state"] not in {"pending_delivery", "scheduled"}
            ):
                raise ScheduleRefused("SCHEDULE_REVISION_CONFLICT")
            now = int(self.clock())
            replace_missed, replacement = replacement_for_missed_slot(row, now)
            if replace_missed:
                row["revision"] += 1
                row["delivery_revision"] = row["revision"]
                if replacement and replacement.effective_at < row["authorization_expires_at"]:
                    set_scheduled_slot(row, replacement)
                    row.update(state="pending_delivery")
                else:
                    row.update(state="completed")
                return row
            deadline = min(now + limit, row["authorization_expires_at"])
            row.update(
                state="running",
                revision=row["revision"] + 1,
                last_run={
                    "id": occurrence,
                    "state": "running",
                    "started_at": now,
                    "lease_until": min(now + LEASE_SECONDS, deadline),
                    "claim_id": uuid4().hex,
                    "deadline_at": deadline,
                    "active_seconds": 0,
                    "active_limit_seconds": limit,
                    "segment_started_at": now,
                },
            )
            return row

        return await self.journal.change(
            claim, authorize=self.journal.check_horizon, background=True
        )

    async def _pause_locked_occurrence(self, schedule_id: str, revision: int) -> dict:
        def pause(rows):
            row = rows[schedule_id]
            if row["delivery_revision"] != revision or row["state"] not in {
                "scheduled",
                "pending_delivery",
            }:
                raise ExistingSchedule(row)
            row["next_run_at"] = row.pop("regular_run_at", None) or row["next_run_at"]
            row.update(state="paused", revision=row["revision"] + 1)
            return row

        try:
            paused = await self.journal.change(pause)
            _record("paused", paused)
        except ExistingSchedule:
            pass
        return await self.journal.get(schedule_id)

    async def _publish(self, row: dict) -> None:
        try:
            await self.offer(row)
        except Exception:
            _record("delivery_failed", row)
            raise

    async def _execute(
        self,
        claimed: dict,
        capability,
        lease: ScheduledExecutionLease,
        continuation: ScheduledContinuation | None = None,
    ) -> dict:
        schedule_id = claimed["id"]
        # Reclaim admits a continuation, never proof that its effect was dispatched.
        _record("approval_resumed" if continuation is not None else "triggered", claimed)
        outcome = "outcome_uncertain"
        started = time.perf_counter()
        try:
            outcome = await lease.execute(capability, continuation)
            if outcome not in {"completed", "failed", "needs_review", "cancelled"}:
                outcome = "outcome_uncertain"
        except BaseException:
            # No exception/provider body is recorded; cancellation cannot
            # erase a claimed intent or silently authorize another attempt.
            if lease.quiescent:
                await self._settle_lease(lease, outcome)
            raise
        finally:
            elapsed_ms = round((time.perf_counter() - started) * 1000)
            _log_segment_telemetry(claimed, lease, outcome, elapsed_ms)
        settled = await self._settle_lease(lease, outcome)
        if settled["state"] == "pending_delivery":
            await self._publish(settled)
        return await self.journal.get(schedule_id)

    async def _settle_lease(self, lease: ScheduledExecutionLease, outcome: str) -> dict:
        claim = lease.claimed
        run = claim["last_run"]
        try:
            settled = await self._settle(claim["id"], run["id"], outcome, claim_id=run["claim_id"])
        except BaseException:
            _record("settlement_failed", claim)
            raise
        lease.settled = True
        return settled

    async def _settle(
        self, schedule_id: str, occurrence: str, outcome: str, *, claim_id: str | None = None
    ) -> dict:
        def edit(rows):
            row = rows.get(schedule_id)
            if not row or not row["last_run"] or row["last_run"]["id"] != occurrence:
                raise ScheduleRefused("SCHEDULE_SETTLEMENT_REFUSED")
            if claim_id is not None and row["last_run"].get("claim_id") != claim_id:
                raise ScheduleRefused("SCHEDULE_SETTLEMENT_CLAIM_CHANGED")
            if row["last_run"]["state"] != "running":
                raise ExistingSchedule(row)
            row["last_run"].update(state=outcome, finished_at=int(self.clock()))
            if row["state"] == "running":
                following = None
                if outcome == "completed" and row["repeat"] != "once":
                    regular_slot = scheduled_slot(row)
                    regular = row.pop("regular_run_at", None)
                    now = int(self.clock())
                    following = (
                        regular_slot
                        if regular is not None and regular > now
                        else following_slot(row, regular_slot, now)
                    )
                row["state"] = (
                    "pending_delivery"
                    if following and following.effective_at < row["authorization_expires_at"]
                    else outcome
                    if outcome == "completed"
                    or (outcome == "cancelled" and row["repeat"] == "once")
                    else "needs_review"
                )
                if following:
                    set_scheduled_slot(row, following)
            elif row["state"] == "cancelling":
                row["state"] = "cancelled"
            if row["state"] in {"completed", "cancelled"}:
                row.pop("regular_run_at", None)
                row.pop("occurrence_anchor_at", None)
                row.pop("occurrence_overrides", None)
            row["revision"] += 1
            if row["state"] == "pending_delivery":
                # A completed occurrence's continuation is retained in history,
                # never reinterpreted as the next recurring invocation.
                row.pop("checkpoint", None)
                row["delivery_revision"] = row["revision"]
            return row

        try:
            settled = await self.journal.change(edit)
        except ExistingSchedule as existing:
            return existing.row
        # The edit can replay on a journal conflict. Count only the committed occurrence,
        # even when its enclosing series is already waiting for the next delivery.
        _record(settled["last_run"]["state"], settled)
        return settled
