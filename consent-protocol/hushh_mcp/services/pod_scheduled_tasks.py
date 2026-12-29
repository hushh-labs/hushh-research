"""Owner-approved schedules in the existing sealed pod log.

A clock delivers identifiers, never credentials or instructions. The registered
capability rechecks its own information/consent/effect authority at execution.
Claims precede effects. Interrupted claims require review; they never replay.
"""

from __future__ import annotations

import hashlib
import time
from collections.abc import Awaitable, Callable
from dataclasses import asdict
from typing import get_args

from hushh_mcp.services.pod_sandbox_scheduled_delivery import SandboxScheduledDelivery
from hushh_mcp.services.pod_scheduled_contracts import (
    INBOX,
    ExistingSchedule,
    ScheduleAccess,
    ScheduledCapability,
    ScheduledDelivery,
    ScheduleRefused,
    ScheduleRepeat,
    ScheduleRequest,
    capability_scopes,
    occurrence_id,
    schedule_id_for,
)
from hushh_mcp.services.pod_scheduled_contracts import (
    next_run_after as next_run_after,
)
from hushh_mcp.services.pod_scheduled_journal import KIND as KIND
from hushh_mcp.services.pod_scheduled_journal import MAX_SCHEDULES, ScheduledTaskJournal
from hushh_mcp.services.pod_scheduled_notices import ScheduledRunNotices
from hushh_mcp.services.pod_scheduled_recurrence import (
    EDITABLE_RECURRING_CAPABILITIES,
    apply_occurrence_exception,
    following_slot,
    needs_approval_again,
    schedule_occurrence_options,
    scheduled_slot,
    set_scheduled_slot,
)
from hushh_mcp.services.pod_scheduled_runner import ScheduledTaskRunner


class ScheduledTasks:
    def __init__(
        self,
        *,
        access: ScheduleAccess,
        log,
        capabilities: dict[str, ScheduledCapability],
        delivery: ScheduledDelivery,
        admission,
        check_grant: Callable[[dict], Awaitable[int]],
        clock: Callable[[], float] = time.time,
    ):
        self.access, self.log, self.capabilities = access, log, capabilities
        self.delivery, self.admission, self.clock = delivery, admission, clock
        self.check_grant = check_grant
        self.journal = ScheduledTaskJournal(access, log, check_grant, clock)
        self.notices = (
            ScheduledRunNotices(self.journal, delivery)
            if isinstance(delivery, SandboxScheduledDelivery)
            else None
        )
        self.runner = ScheduledTaskRunner(
            self.journal,
            capabilities,
            admission,
            self._offer,
            notices=self.notices,
        )

    async def check(self) -> None:
        await self.access.check()
        await self.log.require_open()

    async def create(
        self,
        request: ScheduleRequest,
        *,
        grant: dict,
        caller_check: Callable[[], Awaitable[None]] | None = None,
        require_background_access: bool = False,
    ) -> dict:
        # Internal callers can copy a request without revalidating it.
        if request.repeat not in get_args(ScheduleRepeat):
            raise ScheduleRefused("SCHEDULE_REQUEST_INVALID")
        self.delivery.require_ready()
        now = int(self.clock())
        capability = self.capabilities.get(request.capability)
        if capability is None:
            raise ScheduleRefused("SCHEDULE_CAPABILITY_UNAVAILABLE")
        if (
            request.missed_run_policy is not None or request.monthly_rule is not None
        ) and request.capability not in EDITABLE_RECURRING_CAPABILITIES:
            raise ScheduleRefused("SCHEDULE_CAPABILITY_UNAVAILABLE")
        # Authored adapter scopes, never a caller assertion or a model result.
        grant = {**grant, "scopes": capability_scopes(capability)}
        await self.check()

        async def authorize(row):
            if caller_check is not None:
                await caller_check()
            await self._check_horizon(row)

        await authorize(
            {"grant": grant, "authorization_expires_at": request.authorization_expires_at}
        )
        # Omitted recurrence options preserve the exact identity of earlier requests.
        fingerprint_exclude = {
            key
            for key in ("weekdays", "missed_run_policy", "monthly_rule")
            if getattr(request, key) is None
        }
        fingerprint = hashlib.sha256(
            request.model_dump_json(exclude=fingerprint_exclude).encode()
        ).hexdigest()
        schedule_id = schedule_id_for(self.access.owner_id, request.request_id)
        rows, _ = await self._snapshot()
        previous = rows.get(schedule_id)
        # A stopped schedule is the owner's own decision: a new approval for the same request replaces
        # it. Any other earlier schedule, including one that sent, stays the one approval for it.
        if previous and previous["state"] != "cancelled":
            if previous["request_fingerprint"] != fingerprint:
                raise ScheduleRefused("SCHEDULE_REQUEST_CONFLICT", schedule_id=schedule_id)
            if previous["state"] == "pending_delivery":
                await self._offer(previous, caller_check=caller_check)
            return await self.get(schedule_id)
        validate = getattr(capability, "validate_request", None)
        if validate:
            validate(request)
        terms = await capability.prepare(request.parameters)

        def edit(rows):
            previous = rows.get(schedule_id)
            if previous and previous["state"] != "cancelled":
                if previous["request_fingerprint"] != fingerprint:
                    raise ScheduleRefused("SCHEDULE_REQUEST_CONFLICT", schedule_id=schedule_id)
                # An exact duplicate returns the durable operation outside CAS.
                raise ExistingSchedule(previous)
            if request.first_run_at <= now or request.authorization_expires_at > now + 366 * 86400:
                raise ScheduleRefused("SCHEDULE_TIME_REFUSED")
            if len(rows) >= MAX_SCHEDULES:
                raise ScheduleRefused("SCHEDULE_LIMIT_REACHED")
            return {
                "id": schedule_id,
                "owner_id": self.access.owner_id,
                "pod_id": self.access.pod_id,
                "incarnation": self.access.incarnation,
                "title": request.title,
                "capability": request.capability,
                "terms": terms,
                "grant": grant,
                "repeat": request.repeat,
                **({"weekdays": request.weekdays} if request.weekdays is not None else {}),
                **(
                    {"monthly_rule": request.monthly_rule}
                    if request.monthly_rule is not None
                    else {}
                ),
                **(
                    {"missed_run_policy": request.missed_run_policy}
                    if request.missed_run_policy is not None
                    else {}
                ),
                "timezone": request.timezone,
                "first_run_at": request.first_run_at,
                "next_run_at": request.first_run_at,
                "authorization_expires_at": request.authorization_expires_at,
                "request_fingerprint": fingerprint,
                # History is a chain: a replacement continues the stopped schedule's revisions.
                "revision": previous["revision"] + 1 if previous else 1,
                "delivery_revision": previous["revision"] + 1 if previous else 1,
                "state": "pending_delivery",
                "last_run": None,
            }

        try:
            await self.check()
            row = await self._change(
                edit, authorize=authorize, background=require_background_access
            )
        except ExistingSchedule as existing:
            row = existing.row
        except ScheduleRefused:
            # Only a refusal proves nothing was saved. Any other failure may have scheduled it.
            await self._release(capability, terms)
            raise
        if row["state"] == "pending_delivery":
            await self._offer(row, caller_check=caller_check)
        return await self.get(schedule_id)

    @staticmethod
    async def _release(capability, terms: dict) -> None:
        """Let go of whatever ``prepare`` holds for a schedule that will never run."""
        release = getattr(capability, "release", None)
        if release:
            await release(terms)

    async def _offer(
        self, row: dict, *, caller_check: Callable[[], Awaitable[None]] | None = None
    ) -> None:
        # Publication failure leaves a durable outbox. An exact owner retry
        # offers the same named occurrence; it cannot duplicate an effect.
        await self.check()
        if (
            row["incarnation"] != self.access.incarnation
            or row["authorization_expires_at"] <= self.clock()
        ):
            raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")
        await self._check_horizon(row)
        if caller_check is not None:
            await caller_check()
        await self.delivery.offer(
            row["id"],
            row["delivery_revision"],
            occurrence_id(row["id"], row["delivery_revision"], row["next_run_at"]),
            row["next_run_at"],
        )
        if row["state"] != "pending_delivery":
            return

        def offered(rows):
            current = rows[row["id"]]
            if (
                current["state"] != "pending_delivery"
                or current["delivery_revision"] != row["delivery_revision"]
            ):
                raise ExistingSchedule(current)
            current.update(state="scheduled", revision=current["revision"] + 1)
            return current

        try:
            await self._change(offered)
        except ExistingSchedule:
            pass

    async def control(
        self,
        schedule_id: str,
        revision: int,
        operation: str,
        *,
        confirmed: bool = False,
        run_at: int | None = None,
        original_run_at: int | None = None,
        caller_check: Callable[[], Awaitable[None]] | None = None,
        caller_grant: dict | None = None,
        require_background_access: bool = False,
    ) -> dict:
        if operation not in {
            "pause",
            "resume",
            "cancel",
            "skip_next",
            "run_now",
            "reschedule_next",
            "skip_occurrence",
            "reschedule_occurrence",
            "approve_again",
        }:
            raise ScheduleRefused("SCHEDULE_CONTROL_REFUSED")
        occurrence_change = operation in {"skip_occurrence", "reschedule_occurrence"}
        if (operation in {"reschedule_next", "reschedule_occurrence"}) != (
            run_at is not None
        ) or occurrence_change != (original_run_at is not None):
            raise ScheduleRefused("SCHEDULE_CONTROL_REFUSED")
        needs_delivery = occurrence_change or operation in {
            "resume",
            "skip_next",
            "run_now",
            "reschedule_next",
            "approve_again",
        }
        renewed: dict = {}
        if needs_delivery:
            self.delivery.require_ready()
            if not confirmed:
                raise ScheduleRefused("SCHEDULE_APPROVAL_REQUIRED")
        if operation == "approve_again":
            renewed = await self._renewed_approval(schedule_id, revision, caller_grant)

        def reopen(row: dict) -> None:
            """Queue the next regular time. Work missed meanwhile is not run in bulk."""
            earliest = int(self.clock()) + 60
            slot = scheduled_slot(row)
            row.pop("regular_run_at", None)
            if slot.effective_at < earliest and row["repeat"] == "once":
                row["next_run_at"] = earliest
            else:
                if slot.effective_at < earliest:
                    slot = following_slot(row, slot, earliest - 1)
                if slot is None:
                    raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")
                set_scheduled_slot(row, slot)
            if row["next_run_at"] >= row["authorization_expires_at"]:
                raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")

        def edit(rows):
            row = rows.get(schedule_id)
            if row is None or row["revision"] != revision:
                raise ScheduleRefused("SCHEDULE_REVISION_CONFLICT")
            if (
                row["capability"] == INBOX
                and INBOX not in self.capabilities
                and operation not in {"pause", "cancel"}
            ):
                raise ScheduleRefused("SCHEDULE_CAPABILITY_UNAVAILABLE")
            if row["state"] in {"cancelled", "completed"}:
                raise ScheduleRefused("SCHEDULE_TERMINAL")
            if row["state"] == "cancelling":
                raise ScheduleRefused("SCHEDULE_CANCELLATION_PENDING")
            if operation == "pause" and row["state"] == "running":
                raise ScheduleRefused("SCHEDULE_ACTIVE_PAUSE_REFUSED")
            if operation == "approve_again":
                if not needs_approval_again(row, self.access.incarnation, self.clock()):
                    raise ScheduleRefused("SCHEDULE_APPROVAL_CURRENT")
                # The end date, title and recurrence stay exactly as first approved.
                row.update(incarnation=self.access.incarnation, **renewed)
                row["revision"] += 1
                if row["state"] != "paused":
                    reopen(row)
                    row.update(state="pending_delivery", delivery_revision=row["revision"])
                return row
            if occurrence_change and original_run_at is not None:
                if row["incarnation"] != self.access.incarnation:
                    raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")
                apply_occurrence_exception(row, original_run_at, run_at, int(self.clock()))
                return row
            if operation == "run_now":
                if not getattr(self.capabilities.get(row["capability"]), "allow_run_now", True):
                    raise ScheduleRefused("SCHEDULE_RUN_NOW_REFUSED")
                if row["state"] != "scheduled" or row.get("regular_run_at") is not None:
                    raise ScheduleRefused("SCHEDULE_RUN_NOW_REFUSED")
                if row["incarnation"] != self.access.incarnation:
                    raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")
                now = int(self.clock())
                if row["next_run_at"] < now + 60:
                    raise ScheduleRefused("SCHEDULE_RUN_NOW_TOO_CLOSE")
                next_revision = row["revision"] + 1
                row.update(
                    regular_run_at=row["next_run_at"],
                    next_run_at=now,
                    state="pending_delivery",
                    revision=next_revision,
                    delivery_revision=next_revision,
                )
                return row
            if operation == "reschedule_next":
                now = int(self.clock())
                original = row["next_run_at"]
                if (
                    row["state"] != "scheduled"
                    or row["repeat"] == "once"
                    or row.get("regular_run_at") is not None
                    or row.get("occurrence_overrides")
                    or row.get("checkpoint") is not None
                    or row["capability"]
                    not in {"agent_files.organize_file.v1", "agent_one.execute_task.v1"}
                    or type(run_at) is not int
                    or original <= now
                    or run_at == original
                    or not now + 60 <= run_at < row["authorization_expires_at"]
                ):
                    raise ScheduleRefused("SCHEDULE_RESCHEDULE_REFUSED")
                if row["incarnation"] != self.access.incarnation:
                    raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")

                def successor(due: int) -> int | None:
                    return next_run_after(
                        due,
                        row["repeat"],
                        row["timezone"],
                        due,
                        anchor_at=row["first_run_at"],
                        weekdays=row.get("weekdays"),
                        monthly_rule=row.get("monthly_rule"),
                    )

                # Both old and new readers calculate the successor from next_run_at.
                # Keep the same successor so the sealed record needs no new fields.
                if successor(run_at) != successor(original):
                    raise ScheduleRefused("SCHEDULE_RESCHEDULE_OUTSIDE_OCCURRENCE")
                next_revision = row["revision"] + 1
                row.update(
                    next_run_at=run_at,
                    state="pending_delivery",
                    revision=next_revision,
                    delivery_revision=next_revision,
                )
                return row
            if operation == "skip_next":
                if (
                    row["state"] != "scheduled"
                    or row["repeat"] == "once"
                    or row.get("regular_run_at") is not None
                ):
                    raise ScheduleRefused("SCHEDULE_SKIP_REFUSED")
                if row["incarnation"] != self.access.incarnation:
                    raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")
                following = following_slot(row, scheduled_slot(row), int(self.clock()))
                row["revision"] += 1
                row["delivery_revision"] = row["revision"]
                if (
                    following is not None
                    and following.effective_at < row["authorization_expires_at"]
                ):
                    set_scheduled_slot(row, following)
                    row["state"] = "pending_delivery"
                else:
                    row["state"] = "completed"
                return row
            if operation == "resume":
                if row.get("checkpoint") is not None:
                    raise ScheduleRefused("SCHEDULE_EXACT_CONTINUATION_REQUIRED")
                if (
                    row["incarnation"] != self.access.incarnation
                    or row["authorization_expires_at"] <= self.clock()
                ):
                    raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")
                last_run = row.get("last_run")
                if last_run and last_run["state"] in {"running", "outcome_uncertain"}:
                    raise ScheduleRefused("SCHEDULE_OUTCOME_UNCERTAIN")
                reopen(row)
            if operation == "pause" and row["state"] in {"scheduled", "pending_delivery"}:
                row["next_run_at"] = row.pop("regular_run_at", None) or row["next_run_at"]
            row["state"] = (
                "cancelling"
                if operation == "cancel" and row["state"] == "running"
                else {"pause": "paused", "resume": "pending_delivery", "cancel": "cancelled"}[
                    operation
                ]
            )
            row["revision"] += 1
            if operation == "resume":
                row["delivery_revision"] = row["revision"]
            return row

        async def authorize(row):
            if caller_check is not None:
                await caller_check()
            if needs_delivery:
                await self._check_horizon(row)
                if caller_grant is not None:
                    await self.check_grant(
                        {
                            **caller_grant,
                            "scopes": row["grant"].get("scopes", ["pod.act", "files.manage"]),
                        }
                    )

        row = await self._change(
            edit, authorize=authorize, background=require_background_access and needs_delivery
        )
        if needs_delivery and row["state"] == "pending_delivery":
            await self._offer(row, caller_check=caller_check)
        if row["state"] == "cancelled":
            await self._release(self.capabilities.get(row["capability"]), row["terms"])
        return await self.get(row["id"])

    async def _renewed_approval(
        self, schedule_id: str, revision: int, caller_grant: dict | None
    ) -> dict:
        """What the owner's new tap covers: the same work, checked against the updated agent.

        The signed-in app session that tapped becomes the approver, so a device that was
        since removed cannot keep a schedule alive. Access is never wider than before.
        """
        rows, _ = await self._snapshot()
        row = rows.get(schedule_id)
        if row is None or row["revision"] != revision:
            raise ScheduleRefused("SCHEDULE_REVISION_CONFLICT")
        if not needs_approval_again(row, self.access.incarnation, self.clock()):
            raise ScheduleRefused("SCHEDULE_APPROVAL_CURRENT")
        capability = self.capabilities.get(row["capability"])
        renew = getattr(capability, "renew", None)
        if capability is None or renew is None:
            raise ScheduleRefused("SCHEDULE_CAPABILITY_UNAVAILABLE")
        if caller_grant is None:
            raise ScheduleRefused("SCHEDULE_GRANT_REFUSED")
        scopes = capability_scopes(capability)
        if not set(scopes) <= set(row["grant"].get("scopes", ["pod.act", "files.manage"])):
            raise ScheduleRefused("SCHEDULE_NEW_APPROVAL_REQUIRED")
        return {"terms": await renew(row["terms"]), "grant": {**caller_grant, "scopes": scopes}}

    async def _snapshot(self):
        return await self.journal.snapshot()

    async def _change(self, edit, *, authorize=None, background=False):
        return await self.journal.change(edit, authorize=authorize, background=background)

    async def _check_horizon(self, row):
        await self.journal.check_horizon(row)

    async def list(self, *, goal_id: str | None = None) -> list[dict]:
        return await self._name_models(await self.journal.list(goal_id=goal_id))

    async def get(self, schedule_id: str) -> dict:
        [view] = await self._name_models([await self.journal.get(schedule_id)])
        return view

    async def _name_models(self, views: list[dict]) -> list[dict]:
        """Name the model a held schedule would run on, so the owner sees it before approving."""
        names: dict[str, str | None] = {}
        for view in views:
            if not view.get("approval_needed"):
                continue
            key = view["capability"]
            if key not in names:
                name = getattr(self.capabilities.get(key), "approval_model", None)
                try:
                    names[key] = await name() if name else None
                except ScheduleRefused:
                    names[key] = None  # Approving states the reason; the list must still load.
            if names[key]:
                view["approval_model"] = names[key]
        return views

    async def occurrence_options(self, schedule_id: str) -> dict:
        rows, _ = await self.journal.snapshot()
        row = rows.get(schedule_id)
        if row is None or row["incarnation"] != self.access.incarnation:
            raise ScheduleRefused("SCHEDULE_OCCURRENCE_REFUSED")
        await self.journal.check_horizon(row)
        return {
            "schedule_id": schedule_id,
            "revision": row["revision"],
            "slots": [asdict(slot) for slot in schedule_occurrence_options(row, int(self.clock()))],
        }

    async def run(
        self, schedule_id: str, revision: int, occurrence: str, *, notice_only: bool = False
    ) -> dict:
        if notice_only:
            if self.notices:
                await self.notices.publish(schedule_id, occurrence, after_revision=revision)
            return await self.get(schedule_id)
        result = await self.runner.run(schedule_id, revision, occurrence)
        if self.notices and result["state"] != "paused":
            await self.notices.publish(schedule_id, occurrence)
        return result
