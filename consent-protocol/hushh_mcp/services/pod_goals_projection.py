# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Sealed commit-log persistence for Confidential Sandbox active Goals and Tasks plans.

Active Goals and Tasks plans are projected from the owner's unlocked app into
their Private Pod's encrypted commit log (``PodCommitLog``) under record kind
``pod_goals_projection_v1`` so unattended scheduled and background runs can read
current goals, target dates, milestones, and open tasks without holding the
foreground Human Vault Key.

Security invariants:
1. Strictly owner-isolated on both ``hushh_id`` and ``owner_user_id``.
2. ``session_only_lockdown`` or ``not background_prep_enabled`` immediately blocks
   all background reads before returning any projected plan text.
3. Strict Plane C zero-knowledge guard rejects secret references, raw credential
   prefixes, PEM material, and payment card PAN patterns so vault secrets can
   never enter Agent-Custody through a Goal or Task field.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections.abc import Mapping
from dataclasses import asdict, dataclass, field
from datetime import date
from functools import lru_cache
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from hushh_mcp.one_adk.memory_telemetry import record_goal_task_progressed
from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.pod_commit_log import (
    PodLogConflict,
    PodLogCursor,
    PodLogFenced,
    PodLogTampered,
)
from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND, PodConfig, config_from_records
from hushh_mcp.services.pod_memory_replay import _location
from hushh_mcp.services.sandbox_timing import pod_phase

logger = logging.getLogger(__name__)

POD_GOALS_PROJECTION_KIND = "pod_goals_projection_v1"
POD_GOALS_PROJECTION_VERSION = 1
MAX_PROJECTED_GOALS = 32
MAX_PROJECTED_TASKS = 64
MAX_TASK_LINKS_PER_GOAL = 32
MAX_GOALS_GROUNDING_CHARS = 4_000
_CHECKPOINT_MAX_BYTES = 2 * 1024 * 1024

_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SECRET_MARKER_RE = re.compile(
    r"(?:"
    r"\bsec_[0-9a-fA-F]{16}\b"
    r"|\bone_secret_ref:[A-Za-z0-9_-]{16,}\b"
    r"|-----BEGIN [A-Z0-9 ]+-----"
    r"|\bsk-[A-Za-z0-9_-]{20,}\b"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,}\b"
    r"|\bAIza[0-9A-Za-z_-]{30,}\b"
    r")"
)
_CARD_PAN_CANDIDATE_RE = re.compile(r"(?<!\d)(?:\d[ -]?){13,19}(?!\d)")


class GoalsProjectionValidationError(ValueError):
    """Typed refusal for invalid or secret-contaminated Goals projection payloads."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        self.message = message
        super().__init__(message)


def _luhn_looks_like_card_pan(digits: str) -> bool:
    if not (13 <= len(digits) <= 19) or len(set(digits)) == 1:
        return False
    total = 0
    reverse_digits = digits[::-1]
    for idx, ch in enumerate(reverse_digits):
        n = ord(ch) - 48
        if idx % 2 == 1:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    return total % 10 == 0


def _reject_secret_like_text(value: str) -> str:
    clean = value.strip()
    if _SECRET_MARKER_RE.search(clean):
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_SECRET_REFUSED",
            "Plane C credentials and secret tokens cannot be stored in Goals projection.",
        )
    for match in _CARD_PAN_CANDIDATE_RE.finditer(clean):
        digits = re.sub(r"\D", "", match.group(0))
        if _luhn_looks_like_card_pan(digits):
            raise GoalsProjectionValidationError(
                "GOALS_PROJECTION_SECRET_REFUSED",
                "Payment card numbers cannot be stored in Goals projection.",
            )
    return clean


_ALLOWED_GOAL_ZONE_IDS: frozenset[str] = frozenset(
    (
        "health",
        "career",
        "money",
        "learning",
        "relationships",
        "family",
        "travel",
        "home",
        "creativity",
        "mind",
    )
)


class ProjectedGoalItem(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    id: str = Field(pattern=_ID_RE.pattern)
    title: str = Field(min_length=1, max_length=240)
    outcome: str = Field(default="", max_length=1000)
    status: Literal["active", "paused", "completed", "cancelled"] = "active"
    target_date: str | None = Field(default=None)
    task_ids: list[str] = Field(default_factory=list, max_length=MAX_TASK_LINKS_PER_GOAL)
    revision: int = Field(default=1, ge=1, le=1_000_000)
    updated_at: str = Field(default="", max_length=64)
    zone_id: str | None = Field(default=None, max_length=40)
    kind: Literal["goal", "zone"] | None = Field(default=None)
    parent_goal_id: str | None = Field(default=None, max_length=128)
    mode: Literal["achieve", "track", "habit", "project"] | None = Field(default=None)
    stages_summary: list[str] = Field(default_factory=list, max_length=16)

    @field_validator("title", "outcome")
    @classmethod
    def _clean_text(cls, value: str) -> str:
        return _reject_secret_like_text(value)

    @field_validator("zone_id")
    @classmethod
    def _clean_zone_id(cls, value: str | None) -> str | None:
        if value is None or value == "":
            return None
        cleaned = _reject_secret_like_text(value).lower()
        if cleaned not in _ALLOWED_GOAL_ZONE_IDS:
            raise ValueError("Invalid zone_id")
        return cleaned

    @field_validator("parent_goal_id")
    @classmethod
    def _validate_parent_goal_id(cls, value: str | None) -> str | None:
        if value is None or value == "":
            return None
        if not _ID_RE.fullmatch(value):
            raise ValueError("Invalid parent_goal_id")
        return value

    @field_validator("stages_summary")
    @classmethod
    def _clean_stages_summary(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for item in value:
            normalized = " ".join(item.split())
            if normalized:
                cleaned.append(_reject_secret_like_text(normalized)[:160])
        return cleaned

    @field_validator("target_date")
    @classmethod
    def _validate_target_date(cls, value: str | None) -> str | None:
        if value is None or value == "":
            return None
        if not _DATE_RE.fullmatch(value):
            raise ValueError("target_date must be YYYY-MM-DD")
        try:
            date.fromisoformat(value)
        except ValueError as exc:
            raise ValueError("target_date must be a valid calendar date") from exc
        return value

    @field_validator("task_ids")
    @classmethod
    def _validate_task_ids(cls, value: list[str]) -> list[str]:
        seen: list[str] = []
        for item in value:
            if not _ID_RE.fullmatch(item):
                raise ValueError("Invalid linked task id")
            if item not in seen:
                seen.append(item)
        return seen


class ProjectedTaskItem(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    id: str = Field(pattern=_ID_RE.pattern)
    title: str = Field(min_length=1, max_length=240)
    status: Literal["pending", "done"] = "pending"
    due_at: str | None = Field(default=None, max_length=64)
    revision: int = Field(default=1, ge=1, le=1_000_000)
    updated_at: str = Field(default="", max_length=64)

    @field_validator("title")
    @classmethod
    def _clean_title(cls, value: str) -> str:
        return _reject_secret_like_text(value)


class PodGoalsPlanPayload(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    goals: list[ProjectedGoalItem] = Field(default_factory=list, max_length=MAX_PROJECTED_GOALS)
    tasks: list[ProjectedTaskItem] = Field(default_factory=list, max_length=MAX_PROJECTED_TASKS)
    source_updated_at: str = Field(default="", max_length=64)


def dump_projected_goal(goal: ProjectedGoalItem) -> dict[str, Any]:
    """Serialize a goal keeping v1 keys stable and omitting unset optional v2 fields."""
    data: dict[str, Any] = {
        "id": goal.id,
        "title": goal.title,
        "outcome": goal.outcome,
        "status": goal.status,
        "target_date": goal.target_date,
        "task_ids": list(goal.task_ids),
        "revision": goal.revision,
        "updated_at": goal.updated_at,
    }
    if goal.zone_id is not None:
        data["zone_id"] = goal.zone_id
    if goal.kind is not None:
        data["kind"] = goal.kind
    if goal.parent_goal_id is not None:
        data["parent_goal_id"] = goal.parent_goal_id
    if goal.mode is not None:
        data["mode"] = goal.mode
    if goal.stages_summary:
        data["stages_summary"] = list(goal.stages_summary)
    return data


def _now_ms() -> int:
    return int(time.time() * 1000)


def validate_goals_plan_payload(raw: Mapping[str, Any]) -> PodGoalsPlanPayload:
    try:
        return PodGoalsPlanPayload.model_validate(dict(raw))
    except GoalsProjectionValidationError:
        raise
    except ValidationError as exc:
        for err in exc.errors():
            inner = (err.get("ctx") or {}).get("error")
            if isinstance(inner, GoalsProjectionValidationError):
                raise inner from None
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_INVALID",
            "Goals and Tasks projection payload failed contract validation.",
        ) from exc


def snapshot_from_records(
    records: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    background: bool = False,
) -> tuple[PodGoalsPlanPayload | None, int]:
    """Extract the newest valid ``pod_goals_projection_v1`` snapshot and timestamp."""
    clean_hushh = str(hushh_id or "").strip()
    clean_owner = str(owner_user_id or "").strip()
    if not clean_hushh or not clean_owner:
        return None, 0

    record_list = list(records or [])
    if background:
        cfg = config_from_records(record_list, hushh_id=clean_hushh)
        if cfg.session_only_lockdown or not cfg.background_prep_enabled:
            return None, 0

    newest_payload: Mapping[str, Any] | None = None
    recorded_at_ms = 0
    for record in record_list:
        if str((record or {}).get("kind") or "") != POD_GOALS_PROJECTION_KIND:
            continue
        payload = (record or {}).get("payload")
        if not isinstance(payload, Mapping):
            continue
        if (
            str(payload.get("hushh_id") or "") != clean_hushh
            or str(payload.get("owner_user_id") or "") != clean_owner
        ):
            continue
        newest_payload = payload
        recorded_at_ms = int(payload.get("recorded_at_ms") or 0)

    if newest_payload is None:
        return None, 0
    if newest_payload.get("cleared") is True:
        return PodGoalsPlanPayload(), recorded_at_ms

    plan_raw = newest_payload.get("plan")
    if not isinstance(plan_raw, Mapping):
        return None, 0
    try:
        return validate_goals_plan_payload(plan_raw), recorded_at_ms
    except GoalsProjectionValidationError as exc:
        logger.warning("pod_goals_projection.stored_record_ignored code=%s", exc.code)
        return None, 0


@dataclass(frozen=True)
class GoalsSnapshot:
    plan: PodGoalsPlanPayload | None = field(repr=False)
    recorded_at_ms: int
    config: PodConfig
    revision: str
    head_seq: int
    cleared: bool

    def require_plan(self) -> PodGoalsPlanPayload:
        if self.plan is None:
            raise PodLogTampered("Missing committed Goals plan")
        return self.plan


@dataclass
class _Checkpoint:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    sealed: bytes | None = field(default=None, repr=False)


@lru_cache(maxsize=8)
def _checkpoint(binding: str) -> _Checkpoint:
    # Only ciphertext survives a request. A cold process starts from the sealed slot.
    return _Checkpoint()


def _restore(log, sealed: bytes | None, binding: str):
    if sealed is None:
        return None, {}
    value = log._unseal(sealed)
    if (
        set(value) != {"binding", "cursor", "latest"}
        or value["binding"] != binding
        or not isinstance(value["cursor"], dict)
        or set(value["cursor"]) != {"seq", "key", "sha"}
    ):
        raise PodLogTampered("Invalid Goals checkpoint")
    cursor = PodLogCursor(**value["cursor"])
    return cursor, _checked_latest(value["latest"], cursor)


def _checked_latest(latest: Any, cursor: PodLogCursor) -> dict[str, Any]:
    if not isinstance(latest, dict):
        raise PodLogTampered("Invalid Goals checkpoint")
    for kind, row in latest.items():
        if (
            kind not in (POD_GOALS_PROJECTION_KIND, POD_CONFIG_RECORD_KIND)
            or not isinstance(row, dict)
            or row.get("kind") != kind
            or type(row.get("seq")) is not int
            or type(cursor.seq) is not int
            or not 0 < row["seq"] <= cursor.seq
        ):
            raise PodLogTampered("Invalid Goals checkpoint record")
    return latest


async def read_goals_snapshot(log: Any, *, hushh_id: str, owner_user_id: str) -> GoalsSnapshot:
    """Fold both kinds to one verified head, including explicit clears and policy changes."""
    from hushh_mcp.services.pod_session_authority import active_session_authority

    if log is None:
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_STORE_UNAVAILABLE",
            "This pod has no durable encrypted store for Goals projection.",
        )
    if not hushh_id or not owner_user_id:
        raise GoalsProjectionValidationError(
            "OWNER_IDENTITY_REQUIRED", "Owner and pod identities are required."
        )
    authority = active_session_authority()
    if getattr(log, "_owner_id", None) != hushh_id or (
        authority is not None and authority.hushh_id != hushh_id
    ):
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_OWNER_MISMATCH",
            "Pod commit log owner does not match requested pod identity.",
        )
    location = _location(log)
    binding = json.dumps(
        ["goals.v1", hushh_id, owner_user_id, location, authority.epoch if authority else None],
        sort_keys=True,
    )
    cache = _checkpoint(binding) if location is not None else _Checkpoint()
    access_started = time.monotonic()
    async with cache.lock:
        pod_phase("goals_lock_wait", access_started)
        if authority is not None:
            await authority.require_held()
        await log.require_open()
        anchor, latest = _restore(log, cache.sealed, binding)
        cold = cache.sealed is None
        slot = pod_fold_checkpoint.FoldCheckpoint(
            log,
            key=pod_fold_checkpoint.GOALS_KEY,
            owner=owner_user_id,
            hushh_id=hushh_id,
            max_bytes=_CHECKPOINT_MAX_BYTES,
            decode=_checked_latest,
        )
        if cold:
            anchor, saved_latest = await slot.start()
            latest = saved_latest or {}
        tail = {}

        def visit(row):
            kind = row.get("kind")
            if kind not in (POD_CONFIG_RECORD_KIND, POD_GOALS_PROJECTION_KIND) or kind in tail:
                return
            payload = row.get("payload")
            if not isinstance(payload, dict) or payload.get("hushh_id") != hushh_id:
                return
            if kind == POD_GOALS_PROJECTION_KIND and payload.get("owner_user_id") != owner_user_id:
                return
            tail[kind] = row

        fold_started = time.monotonic()
        cursor = await log.fold_since(anchor, visit)
        pod_phase("goals_fold", fold_started)
        latest.update(tail)
        for kind, row in latest.items():
            payload = row.get("payload")
            if not isinstance(payload, dict) or payload.get("hushh_id") != hushh_id:
                raise PodLogTampered("Goals checkpoint owner mismatch")
            if kind == POD_CONFIG_RECORD_KIND:
                cfg = payload.get("config")
                if not isinstance(cfg, dict) or any(
                    k in cfg and type(cfg[k]) is not bool
                    for k in ("session_only_lockdown", "background_prep_enabled")
                ):
                    raise PodLogTampered("Invalid Goals background policy")
            elif payload.get("owner_user_id") != owner_user_id:
                raise PodLogTampered("Goals checkpoint user mismatch")

        plan, ts = snapshot_from_records(
            latest.values(), hushh_id=hushh_id, owner_user_id=owner_user_id
        )
        saved = latest.get(POD_GOALS_PROJECTION_KIND)
        if saved and plan is None:
            raise PodLogTampered("Invalid stored Goals plan")
        config = config_from_records(latest.values(), hushh_id=hushh_id)
        if cold:
            await slot.save_if_due(cursor, lambda: latest)
        if authority is not None:
            await authority.require_held()
        await log.require_open(force=True)
        if active_session_authority() is not authority:
            raise PodLogFenced("Goals authority changed")
        if cursor is not None and (cold or cursor != anchor) and location is not None:
            sealed = log._seal({"binding": binding, "cursor": asdict(cursor), "latest": latest})
            if len(sealed) <= _CHECKPOINT_MAX_BYTES:
                cache.sealed = sealed
        snapshot = GoalsSnapshot(
            plan,
            ts,
            config,
            saved["sha"] if saved else "0",
            cursor.seq if cursor else 0,
            cleared=saved is not None and saved["payload"].get("cleared") is True,
        )
    # Total snapshot access includes contention and both authority checks.
    pod_phase("goals_access_complete", access_started)
    return snapshot


async def read_pod_goals_projection(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    background: bool = False,
) -> tuple[PodGoalsPlanPayload | None, int]:
    hushh_id, owner_user_id = (hushh_id or "").strip(), (owner_user_id or "").strip()
    if log is None or not hushh_id or not owner_user_id:
        return None, 0
    state = await read_goals_snapshot(log, hushh_id=hushh_id, owner_user_id=owner_user_id)
    if background and (
        state.config.session_only_lockdown or not state.config.background_prep_enabled
    ):
        return None, 0
    return state.plan, state.recorded_at_ms


def _check_revisions(previous: PodGoalsPlanPayload, incoming: PodGoalsPlanPayload) -> None:
    for old, new in ((previous.goals, incoming.goals), (previous.tasks, incoming.tasks)):
        by_id = {item.id: item for item in old}
        for item in new:
            prior = by_id.get(item.id)
            if prior and item.revision < prior.revision:
                raise PodLogConflict("An older item cannot replace a newer revision")


def _goal_task_progression_delta(
    previous: PodGoalsPlanPayload | None, current: PodGoalsPlanPayload
) -> tuple[int, int]:
    """Count newly completed tasks and newly completed goals without retaining identifiers."""
    prev_done_tasks = {t.id for t in (previous.tasks if previous else ()) if t.status == "done"}
    completed_tasks = sum(
        1 for t in current.tasks if t.status == "done" and t.id not in prev_done_tasks
    )
    prev_done_goals = {
        g.id for g in (previous.goals if previous else ()) if g.status == "completed"
    }
    progressed_goals = sum(
        1 for g in current.goals if g.status == "completed" and g.id not in prev_done_goals
    )
    return completed_tasks, progressed_goals


async def save_goals_snapshot(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    payload: Mapping[str, Any] | None,
    expected_revision: str | None = None,
    now_ms: int | None = None,
) -> tuple[GoalsSnapshot, bool]:
    """Only the explicit clear operation passes None. Never rebase over another Goals edit."""
    started = time.perf_counter()
    hushh_id, owner_user_id = (hushh_id or "").strip(), (owner_user_id or "").strip()
    plan = PodGoalsPlanPayload() if payload is None else validate_goals_plan_payload(payload)
    for _ in range(3):
        current = await read_goals_snapshot(log, hushh_id=hushh_id, owner_user_id=owner_user_id)
        if expected_revision is not None and expected_revision != current.revision:
            raise PodLogConflict("The Goals plan changed")
        expected_revision = current.revision
        if payload is not None and current.plan is not None:
            if current.plan == plan:
                record_goal_task_progressed(
                    outcome="unchanged",
                    elapsed_ms=round((time.perf_counter() - started) * 1000),
                )
                return current, False
            _check_revisions(current.plan, plan)
        try:
            record = await log.append(
                POD_GOALS_PROJECTION_KIND,
                {
                    "hushh_id": hushh_id,
                    "owner_user_id": owner_user_id,
                    "version": POD_GOALS_PROJECTION_VERSION,
                    "cleared": payload is None,
                    "plan": {
                        "goals": [dump_projected_goal(goal) for goal in plan.goals],
                        "tasks": [task.model_dump() for task in plan.tasks],
                        "source_updated_at": plan.source_updated_at,
                    },
                    "recorded_at_ms": now_ms if now_ms is not None else _now_ms(),
                },
                expected_seq=current.head_seq,
            )
        except PodLogConflict:
            continue
        # append returns no cursor key. Verify and publish the actual committed tail.
        saved = await read_goals_snapshot(log, hushh_id=hushh_id, owner_user_id=owner_user_id)
        if saved.revision != record["sha"]:
            raise PodLogConflict("A later Goals edit won")
        elapsed_ms = round((time.perf_counter() - started) * 1000)
        if payload is None:
            record_goal_task_progressed(outcome="cleared", elapsed_ms=elapsed_ms)
        else:
            completed_tasks, progressed_goals = _goal_task_progression_delta(current.plan, plan)
            record_goal_task_progressed(
                outcome="saved",
                completed_tasks=completed_tasks,
                progressed_goals=progressed_goals,
                elapsed_ms=elapsed_ms,
            )
        return saved, True
    raise PodLogConflict("The Goals log kept moving")


async def write_pod_goals_projection(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    payload: Mapping[str, Any],
    now_ms: int | None = None,
) -> tuple[PodGoalsPlanPayload, int, bool]:
    saved, appended = await save_goals_snapshot(
        log, hushh_id=hushh_id, owner_user_id=owner_user_id, payload=payload, now_ms=now_ms
    )
    return saved.require_plan(), saved.recorded_at_ms, appended


async def clear_pod_goals_projection(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    now_ms: int | None = None,
) -> int:
    saved, _ = await save_goals_snapshot(
        log, hushh_id=hushh_id, owner_user_id=owner_user_id, payload=None, now_ms=now_ms
    )
    return saved.recorded_at_ms


def format_pod_goals_grounding(
    plan: PodGoalsPlanPayload | None, *, goal_id: str | None = None
) -> str | None:
    """Render a bounded, prompt-safe summary of active Goals and Tasks for pod turns."""
    if plan is None or (not plan.goals and not plan.tasks):
        return None

    tasks_by_id = {task.id: task for task in plan.tasks}
    active_goals = [g for g in plan.goals if g.status in {"active", "paused"}]
    if goal_id is not None:
        active_goals = [g for g in active_goals if g.id == goal_id]
    open_tasks = [t for t in plan.tasks if t.status == "pending"] if goal_id is None else []
    if not active_goals and not open_tasks:
        return None

    lines: list[str] = ["owner_goals_and_tasks_plan:"]
    linked_task_ids: set[str] = set()
    for goal in active_goals:
        linked = [tasks_by_id[tid] for tid in goal.task_ids if tid in tasks_by_id]
        linked_task_ids.update(task.id for task in linked)
        done_count = sum(1 for task in linked if task.status == "done")
        meta_parts = [f"status={goal.status}"]
        if goal.zone_id:
            meta_parts.append(f"zone={goal.zone_id}")
        meta_parts.append(f"target_date={goal.target_date or 'none'}")
        if linked:
            meta_parts.append(f"steps={done_count}/{len(linked)}")
        header = f"- Goal ({', '.join(meta_parts)}): {goal.title}"
        if goal.outcome:
            header += f" | outcome: {goal.outcome[:240]}"
        lines.append(header)
        if goal.stages_summary:
            lines.append(f"  * stages: {', '.join(goal.stages_summary[:5])}")
        for step in linked[:8]:
            mark = "done" if step.status == "done" else "pending"
            due = f" (due {step.due_at})" if step.due_at else ""
            lines.append(f"  * [{mark}] {step.title}{due}")

    unlinked_open = [t for t in open_tasks if t.id not in linked_task_ids]
    if unlinked_open:
        lines.append("- Open standalone tasks:")
        for task in unlinked_open[:16]:
            due = f" (due {task.due_at})" if task.due_at else ""
            lines.append(f"  * [pending] {task.title}{due}")

    text = "\n".join(lines)
    if len(text) <= MAX_GOALS_GROUNDING_CHARS:
        return text

    clipped: list[str] = []
    used = 0
    for line in lines:
        if used + len(line) + 1 > MAX_GOALS_GROUNDING_CHARS - 44:
            break
        clipped.append(line)
        used += len(line) + 1
    clipped.append("(additional goals/tasks omitted for length)")
    return "\n".join(clipped)
