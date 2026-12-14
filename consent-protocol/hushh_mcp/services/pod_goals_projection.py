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

import logging
import re
import time
from collections.abc import Mapping
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from hushh_mcp.services.pod_config import config_from_records

logger = logging.getLogger(__name__)

POD_GOALS_PROJECTION_KIND = "pod_goals_projection_v1"
POD_GOALS_PROJECTION_VERSION = 1
MAX_PROJECTED_GOALS = 32
MAX_PROJECTED_TASKS = 64
MAX_TASK_LINKS_PER_GOAL = 32
MAX_GOALS_GROUNDING_CHARS = 4_000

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

    @field_validator("title", "outcome")
    @classmethod
    def _clean_text(cls, value: str) -> str:
        return _reject_secret_like_text(value)

    @field_validator("target_date")
    @classmethod
    def _validate_target_date(cls, value: str | None) -> str | None:
        if value is None or value == "":
            return None
        if not _DATE_RE.fullmatch(value):
            raise ValueError("target_date must be YYYY-MM-DD")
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


async def read_pod_goals_projection(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    background: bool = False,
) -> tuple[PodGoalsPlanPayload | None, int]:
    """Read the owner's latest sealed Goals and Tasks projection from ``log``."""
    clean_hushh = str(hushh_id or "").strip()
    clean_owner = str(owner_user_id or "").strip()
    if log is None or not clean_hushh or not clean_owner:
        return None, 0
    log_owner = getattr(log, "_owner_id", None)
    if log_owner is not None and log_owner != clean_hushh:
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_OWNER_MISMATCH",
            "Pod commit log owner does not match requested pod identity.",
        )
    await log.require_open()
    records = await log.replay()
    await log.require_open()
    return snapshot_from_records(
        records,
        hushh_id=clean_hushh,
        owner_user_id=clean_owner,
        background=background,
    )


async def write_pod_goals_projection(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    payload: Mapping[str, Any],
    now_ms: int | None = None,
) -> tuple[PodGoalsPlanPayload, int, bool]:
    """Validate and seal an updated Goals and Tasks plan snapshot into ``log``."""
    clean_hushh = str(hushh_id or "").strip()
    clean_owner = str(owner_user_id or "").strip()
    if log is None:
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_STORE_UNAVAILABLE",
            "This pod has no durable encrypted store for Goals projection.",
        )
    if not clean_hushh or not clean_owner:
        raise GoalsProjectionValidationError(
            "OWNER_IDENTITY_REQUIRED",
            "Owner and pod identities are required.",
        )
    log_owner = getattr(log, "_owner_id", None)
    if log_owner is not None and log_owner != clean_hushh:
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_OWNER_MISMATCH",
            "Pod commit log owner does not match requested pod identity.",
        )
    validated = validate_goals_plan_payload(payload)
    await log.require_open()
    records = await log.replay()
    existing, existing_ts = snapshot_from_records(
        records,
        hushh_id=clean_hushh,
        owner_user_id=clean_owner,
        background=False,
    )
    if existing is not None and existing.model_dump() == validated.model_dump():
        return existing, existing_ts, False

    ts = now_ms if now_ms is not None else _now_ms()
    await log.append(
        POD_GOALS_PROJECTION_KIND,
        {
            "hushh_id": clean_hushh,
            "owner_user_id": clean_owner,
            "version": POD_GOALS_PROJECTION_VERSION,
            "cleared": False,
            "plan": validated.model_dump(),
            "recorded_at_ms": ts,
        },
    )
    await log.require_open()
    return validated, ts, True


async def clear_pod_goals_projection(
    log: Any,
    *,
    hushh_id: str,
    owner_user_id: str,
    now_ms: int | None = None,
) -> int:
    """Append an explicit cleared tombstone snapshot for ``(hushh_id, owner_user_id)``."""
    clean_hushh = str(hushh_id or "").strip()
    clean_owner = str(owner_user_id or "").strip()
    if log is None:
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_STORE_UNAVAILABLE",
            "This pod has no durable encrypted store for Goals projection.",
        )
    if not clean_hushh or not clean_owner:
        raise GoalsProjectionValidationError(
            "OWNER_IDENTITY_REQUIRED",
            "Owner and pod identities are required.",
        )
    log_owner = getattr(log, "_owner_id", None)
    if log_owner is not None and log_owner != clean_hushh:
        raise GoalsProjectionValidationError(
            "GOALS_PROJECTION_OWNER_MISMATCH",
            "Pod commit log owner does not match requested pod identity.",
        )
    await log.require_open()
    ts = now_ms if now_ms is not None else _now_ms()
    await log.append(
        POD_GOALS_PROJECTION_KIND,
        {
            "hushh_id": clean_hushh,
            "owner_user_id": clean_owner,
            "version": POD_GOALS_PROJECTION_VERSION,
            "cleared": True,
            "plan": PodGoalsPlanPayload().model_dump(),
            "recorded_at_ms": ts,
        },
    )
    await log.require_open()
    return ts


def format_pod_goals_grounding(
    plan: PodGoalsPlanPayload | None, *, goal_id: str | None = None
) -> str | None:
    """Render a bounded, prompt-safe summary of active Goals and Tasks for sleeping runs."""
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
        if goal.target_date:
            meta_parts.append(f"target_date={goal.target_date}")
        if linked:
            meta_parts.append(f"steps={done_count}/{len(linked)}")
        header = f"- Goal ({', '.join(meta_parts)}): {goal.title}"
        if goal.outcome:
            header += f" | outcome: {goal.outcome[:240]}"
        lines.append(header)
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
