"""Sealed scheduled-task recovery, CAS mutation and metadata projection owner."""

from __future__ import annotations

import asyncio
import copy
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfoNotFoundError

from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.pod_action_proposals import (
    RECORD_KIND,
    SETTLED_KIND,
    PodActionProposalStore,
)
from hushh_mcp.services.pod_background_prep import WAKE_BUDGET_RECORD_KIND
from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND, config_from_records
from hushh_mcp.services.pod_log_replay import PodLogConflict, PodLogCursor
from hushh_mcp.services.pod_scheduled_contracts import (
    ScheduleAccess,
    ScheduleRefused,
    _ScheduleRecord,
)
from hushh_mcp.services.pod_scheduled_recurrence import needs_approval_again

KIND = "pod_scheduled_task_v1"
MAX_SCHEDULES = 50
MAX_RECENT_RUNS = 5
MAX_LOG_RECORDS = 30_000
MAX_LOG_BYTES = 64 * 1024 * 1024
MAX_PROPOSAL_BYTES = 4 * 1024 * 1024
MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024
HISTORY_KINDS = frozenset({KIND, POD_CONFIG_RECORD_KIND, WAKE_BUDGET_RECORD_KIND})
PROPOSAL_KINDS = frozenset({RECORD_KIND, SETTLED_KIND})
LOCKDOWN_PAUSED = "SCHEDULE_LOCKDOWN_PAUSED"
WAKE_BUDGET_PAUSED = "SCHEDULE_DAILY_WAKE_CAP_EXHAUSTED"


def _saved_records(value: Any, cursor: PodLogCursor, kinds: frozenset[str]) -> list[dict]:
    """Strict: any surprise discards the checkpoint for a full verified fold."""
    if not isinstance(value, list):
        raise ValueError("records")
    previous = 0
    for record in value:
        if (
            not isinstance(record, dict)
            or record.get("kind") not in kinds
            or type(record.get("seq")) is not int
            or not previous < record["seq"] <= cursor.seq
        ):
            raise ValueError("record")
        previous = record["seq"]
    return value


@dataclass
class SettledOccurrence:
    schedule_id: str
    occurrence_id: str
    checkpoint_row: dict | None = field(default=None, repr=False)
    state: str | None = None
    receipt: dict | None = field(default=None, repr=False)
    allow_earlier_incarnation: bool = False


class ScheduledTaskJournal:
    def __init__(
        self, access: ScheduleAccess, log, check_grant: Callable[[dict], Awaitable[int]], clock
    ):
        self.access, self.log, self.check_grant, self.clock = access, log, check_grant, clock
        self._lock = asyncio.Lock()
        self._replay_lock = asyncio.Lock()
        self._cursor: PodLogCursor | None = None
        self._sealed_history: bytes | None = None
        # Proposal reads share the same verified tail without exposing the payloads
        # to the schedule list. Only ciphertext is retained between calls.
        self._proposal_blobs: list[bytes] | None = []
        self._proposal_bytes = 0
        self._checkpoint = pod_fold_checkpoint.FoldCheckpoint(
            log,
            key=pod_fold_checkpoint.SCHEDULES_KEY,
            owner=access.owner_id,
            hushh_id=access.pod_id,
            max_bytes=MAX_CHECKPOINT_BYTES,
            decode=self._decode_checkpoint,
        )
        self._started = False
        self.proposals = PodActionProposalStore(
            log_resolver=lambda: self.log,
            clock=clock,
            hushh_id=access.pod_id,
            verified_history=self._proposal_history,
        )

    async def check(self) -> None:
        await self.access.check()
        await self.log.require_open()

    def _require_background_access(self, records: list[dict]) -> None:
        if config_from_records(records, hushh_id=self.access.pod_id).session_only_lockdown:
            raise ScheduleRefused(LOCKDOWN_PAUSED)

    def _count_wakes_for_day(self, records: list[dict], day_key: str) -> int:
        prep_wakes = 0
        scheduled_claims: set[tuple[str, str]] = set()
        for record in records:
            kind = record.get("kind")
            payload = record.get("payload")
            if not isinstance(payload, dict):
                continue
            if kind == WAKE_BUDGET_RECORD_KIND:
                if (
                    str(payload.get("hushh_id") or "") == self.access.pod_id
                    and str(payload.get("day") or "") == day_key
                ):
                    prep_wakes += 1
            elif kind == KIND and not payload.get("checkpoint"):
                if (payload.get("owner_id"), payload.get("pod_id")) != (
                    self.access.owner_id,
                    self.access.pod_id,
                ):
                    continue
                run = payload.get("last_run")
                if not isinstance(run, dict) or run.get("state") != "running":
                    continue
                claim_id = str(run.get("claim_id") or "")
                started_at = run.get("started_at")
                if not claim_id or type(started_at) is not int:
                    continue
                claim_day = datetime.fromtimestamp(float(started_at), tz=UTC).strftime("%Y-%m-%d")
                if claim_day == day_key:
                    scheduled_claims.add((str(payload.get("id") or ""), claim_id))
        return prep_wakes + len(scheduled_claims)

    async def require_background_wake_budget(self) -> None:
        await self.check()
        records, _ = await self._read_history()
        self._require_background_access(records)
        cfg = config_from_records(records, hushh_id=self.access.pod_id)
        day_key = datetime.fromtimestamp(float(self.clock()), tz=UTC).strftime("%Y-%m-%d")
        if self._count_wakes_for_day(records, day_key) >= cfg.background_daily_wake_cap:
            raise ScheduleRefused(WAKE_BUDGET_PAUSED)
        await self.check()

    async def check_background(self) -> None:
        await self.check()
        records, _ = await self._read_history()
        self._require_background_access(records)
        await self.check()

    async def _proposal_history(self) -> tuple[list[dict], int]:
        await self.check()
        _, sequence = await self._read_history()
        # No await between the verified head read and taking the corresponding
        # proposal snapshot. An oversized projection falls back to a full read.
        if self._proposal_blobs is None:
            records = await self.log.replay()
            return records, int(records[-1]["seq"]) if records else 0
        return [self.log._unseal(blob) for blob in self._proposal_blobs], sequence

    def _decode_checkpoint(
        self, state: Any, cursor: PodLogCursor
    ) -> tuple[list[dict], list[dict] | None]:
        if not isinstance(state, dict) or set(state) != {"records", "proposals"}:
            raise ValueError("schedules")
        records = _saved_records(state["records"], cursor, HISTORY_KINDS)
        if self._proposal_blobs is None:
            return records, None
        # A slot saved without proposals cannot answer for them here.
        return records, _saved_records(state["proposals"], cursor, PROPOSAL_KINDS)

    async def _start_locked(self) -> None:
        """Adopt the saved projection once; the fold below still verifies every newer record."""
        cursor, saved = await self._checkpoint.start()
        if cursor is not None:
            records, proposals = saved
            self._sealed_history = self.log._seal({"records": records})
            if proposals is not None:
                self._proposal_blobs = [self.log._seal(record) for record in proposals]
                self._proposal_bytes = sum(map(len, self._proposal_blobs))
            self._cursor = cursor
        self._started = True

    def _checkpoint_state(self, history: list[dict]) -> dict[str, Any]:
        blobs = self._proposal_blobs
        return {
            "records": history,
            "proposals": None if blobs is None else [self.log._unseal(blob) for blob in blobs],
        }

    async def _read_history(self) -> tuple[list[dict], int]:
        # Every read still verifies the live head and any new records. Retain
        # only the sealed projection for this journal, never owner plaintext.
        async with self._replay_lock:
            if not self._started:
                await self._start_locked()
            additions: list[dict] = []
            retained_bytes = len(self._sealed_history or b"")
            proposal_bytes = self._proposal_bytes
            proposal_tail: list[bytes] = []

            def collect(record: dict) -> None:
                nonlocal retained_bytes, proposal_bytes
                if record["seq"] > MAX_LOG_RECORDS:
                    raise ScheduleRefused("SCHEDULE_HISTORY_LIMIT")
                if record["kind"] in PROPOSAL_KINDS:
                    payload = record.get("payload")
                    if (
                        self._proposal_blobs is not None
                        and proposal_bytes <= MAX_PROPOSAL_BYTES
                        and isinstance(payload, dict)
                        and payload.get("hushh_id") == self.access.pod_id
                        and (
                            record["kind"] == SETTLED_KIND
                            or payload.get("ownerId") == self.access.owner_id
                        )
                    ):
                        blob = self.log._seal(record)
                        proposal_bytes += len(blob)
                        if proposal_bytes <= MAX_PROPOSAL_BYTES:
                            proposal_tail.append(blob)
                    return
                if record["kind"] not in HISTORY_KINDS:
                    return
                retained_bytes += len(json.dumps(record, separators=(",", ":")).encode()) + 1
                if retained_bytes > MAX_LOG_BYTES:
                    raise ScheduleRefused("SCHEDULE_HISTORY_LIMIT")
                additions.append(record)

            # fold_since verifies unrelated records without retaining them. Publish
            # the chronological projection only after ancestry and erasure checks.
            cursor = await self.log.fold_since(self._cursor, collect)
            history = (
                self.log._unseal(self._sealed_history)["records"]
                if self._sealed_history is not None
                else []
            )
            if additions:
                history.extend(reversed(additions))
                sealed = self.log._seal({"records": history})
                if len(sealed) > MAX_LOG_BYTES:
                    raise ScheduleRefused("SCHEDULE_HISTORY_LIMIT")
                self._sealed_history = sealed
            if proposal_bytes > MAX_PROPOSAL_BYTES:
                self._proposal_blobs = None
            elif self._proposal_blobs is not None:
                self._proposal_blobs.extend(reversed(proposal_tail))
                self._proposal_bytes = proposal_bytes
            self._cursor = cursor
            await self._checkpoint.save_if_due(cursor, lambda: self._checkpoint_state(history))
            return history, cursor.seq if cursor else 0

    async def snapshot(
        self,
        *,
        recent_runs: dict[str, dict[str, dict]] | None = None,
        settled_occurrence: SettledOccurrence | None = None,
        background: bool = False,
    ) -> tuple[dict[str, dict], int]:
        await self.check()
        records, sequence = await self._read_history()
        if background:
            self._require_background_access(records)
        rows: dict[str, dict] = {}
        for record in records:
            if record.get("kind") != KIND:
                continue
            row = record.get("payload")
            try:
                row = _ScheduleRecord.model_validate(row).model_dump(exclude_unset=True)
            except (ValueError, TypeError, ZoneInfoNotFoundError):
                raise ScheduleRefused("SCHEDULE_RECOVERY_INVALID") from None
            if (row["owner_id"], row["pod_id"]) != (
                self.access.owner_id,
                self.access.pod_id,
            ):
                raise ScheduleRefused("SCHEDULE_RECOVERY_INVALID")
            previous = rows.get(row["id"])
            if type(row.get("revision")) is not int or row["revision"] != (
                previous["revision"] + 1 if previous else 1
            ):
                raise ScheduleRefused("SCHEDULE_RECOVERY_INVALID")
            rows[row["id"]] = row
            run = row["last_run"]
            if (
                settled_occurrence
                and row["id"] == settled_occurrence.schedule_id
                and run
                and run["id"] == settled_occurrence.occurrence_id
                and row["incarnation"] == self.access.incarnation
            ):
                settled_occurrence.receipt = run
            if settled_occurrence and row["id"] == settled_occurrence.schedule_id and previous:
                before = previous["last_run"]
                if (
                    run
                    and before
                    and run["id"] == before["id"] == settled_occurrence.occurrence_id
                    and before["state"] == "running"
                    and run["state"] in {"completed", "failed"}
                    and run.get("claim_id")
                    and before.get("claim_id") == run["claim_id"]
                    and previous["incarnation"] == row["incarnation"]
                    and (
                        settled_occurrence.allow_earlier_incarnation
                        or row["incarnation"] == self.access.incarnation
                    )
                ):
                    # Advancing a recurring delivery drops its old checkpoint.
                    # The preceding sealed revision still owns the exact settled claim.
                    settled_occurrence.checkpoint_row = row if row.get("checkpoint") else previous
                    settled_occurrence.state = run["state"]
            if recent_runs is not None and run and run["state"] != "running":
                runs = recent_runs.setdefault(row["id"], {})
                runs[run["id"]] = {
                    "id": run["id"],
                    "state": run["state"],
                    "started_at": run["started_at"],
                    "finished_at": run.get("finished_at"),
                }
                if len(runs) > MAX_RECENT_RUNS:
                    del runs[next(iter(runs))]
        if len(rows) > MAX_SCHEDULES:
            raise ScheduleRefused("SCHEDULE_HISTORY_LIMIT")
        await self.check()
        return copy.deepcopy(rows), sequence

    async def read_settled_occurrence(
        self, schedule_id: str, occurrence_id: str, *, allow_earlier_incarnation: bool = False
    ) -> SettledOccurrence:
        # Historic results are immutable owner evidence. An already-settled claim
        # must still validate against its original incarnation and checkpoint.
        target = SettledOccurrence(
            schedule_id, occurrence_id, allow_earlier_incarnation=allow_earlier_incarnation
        )
        recent_runs: dict[str, dict[str, dict]] = {}
        rows, _ = await self.snapshot(recent_runs=recent_runs, settled_occurrence=target)
        row = rows.get(schedule_id)
        if (
            not row
            or (not allow_earlier_incarnation and row["incarnation"] != self.access.incarnation)
            or occurrence_id not in recent_runs.get(schedule_id, {})
            or not (target.checkpoint_row or {}).get("checkpoint")
        ):
            raise ScheduleRefused("SCHEDULE_RESULT_UNAVAILABLE")
        return target

    async def change(
        self,
        edit: Callable[[dict[str, dict]], dict],
        *,
        authorize: Callable[[dict], Awaitable[None]] | None = None,
        background: bool = False,
    ) -> dict:
        async with self._lock:
            for _ in range(4):
                rows, seq = await self.snapshot(background=background)
                row = edit(rows)
                # Refuse an invalid/oversized projection before it poisons recovery.
                try:
                    _ScheduleRecord.model_validate(row)
                except (ValueError, TypeError, ZoneInfoNotFoundError):
                    raise ScheduleRefused("SCHEDULE_RECOVERY_INVALID") from None
                await self.check()
                if authorize is not None:
                    await authorize(row)
                try:
                    await self.log.append(KIND, row, expected_seq=seq)
                    return row
                except PodLogConflict:
                    continue
            raise ScheduleRefused("SCHEDULE_REVISION_CONFLICT")

    async def list(self, *, goal_id: str | None = None) -> list[dict]:
        recent_runs: dict[str, dict[str, dict]] = {}
        rows, _ = await self.snapshot(recent_runs=recent_runs)
        result = []
        for row in rows.values():
            if goal_id is not None and (
                row["capability"] != "agent_one.execute_task.v1"
                or row["terms"].get("goal_id") != goal_id
            ):
                continue
            view = await self._view(row)
            runs = recent_runs.get(row["id"], {})
            if runs:
                view["recent_runs"] = list(reversed(runs.values()))
            result.append(view)
        return result

    async def _view(self, row: dict) -> dict:
        result = self.view(row)
        if result["state"] not in {"cancelled", "completed"}:
            try:
                await self.check_grant(row["grant"])
            except ScheduleRefused:
                result["state"] = "needs_review"
                result.pop("review_available", None)
        return result

    def view(self, row: dict) -> dict:
        result = {
            key: row[key]
            for key in (
                "id",
                "title",
                "capability",
                "repeat",
                "timezone",
                "next_run_at",
                "authorization_expires_at",
                "revision",
                "state",
                "last_run",
            )
        }
        if row.get("weekdays") is not None:
            result["weekdays"] = row["weekdays"]
        if row.get("monthly_rule") is not None:
            result["monthly_rule"] = row["monthly_rule"]
        if row.get("missed_run_policy") is not None:
            result["missed_run_policy"] = row["missed_run_policy"]
        result["run_now_pending"] = row.get("regular_run_at") is not None and row["state"] in {
            "pending_delivery",
            "scheduled",
        }
        if (
            row["incarnation"] != self.access.incarnation
            or row["authorization_expires_at"] <= self.clock()
        ):
            if result["state"] not in {"cancelled", "completed"}:
                result["state"] = "needs_review"
        if needs_approval_again(row, self.access.incarnation, self.clock()):
            result["approval_needed"] = True
        last_run = row.get("last_run")
        if last_run and last_run["state"] == "running" and last_run["lease_until"] <= self.clock():
            result["state"] = "needs_review"
            result["last_run"] = {**last_run, "state": "outcome_uncertain"}
        checkpoint = row.get("checkpoint") or {}
        if (
            row["capability"] == "agent_one.execute_task.v1"
            and row["state"] == "needs_review"
            and last_run
            and last_run["state"] == "needs_review"
            and row["incarnation"] == self.access.incarnation
            and row["authorization_expires_at"] > self.clock()
            and checkpoint.get("phase") == "needs_review"
            and len(checkpoint.get("pending") or {}) == 1
        ):
            result["review_available"] = True
        return result

    async def check_horizon(self, row: dict) -> None:
        expires_at = await self.check_grant(row["grant"])
        if (
            type(expires_at) is not int
            or row["authorization_expires_at"] > expires_at
            or row["authorization_expires_at"] <= self.clock()
        ):
            raise ScheduleRefused("SCHEDULE_AUTHORIZATION_HORIZON_REFUSED")

    async def get(self, schedule_id: str) -> dict:
        rows, _ = await self.snapshot()
        if schedule_id not in rows:
            raise ScheduleRefused("SCHEDULE_NOT_FOUND")
        return await self._view(rows[schedule_id])
