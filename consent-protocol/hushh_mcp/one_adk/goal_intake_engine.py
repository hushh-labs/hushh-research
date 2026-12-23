# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Deterministic goal intake state machine, unit normalization, and safety guards."""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from datetime import date, datetime
from typing import Any, Literal, TypedDict

from hushh_mcp.one_adk.goal_playbooks.catalog import (
    BUYING_TEMPLATE,
    GOAL_PLAYBOOKS,
    PLACE_TEMPLATE,
    GoalPlaybook,
    GoalZoneId,
    get_goal_playbook,
)

MAX_STAGES = 5
MAX_TOTAL_STAGE_STEPS = 15
DEFAULT_MEMORY_STALE_DAYS = 30
MAX_SAFE_WEEKLY_WEIGHT_LOSS_KG = 1.0
LB_TO_KG = 0.45359237

GoalKind = Literal["general", "buying", "place", "project"]

_STOPWORDS = frozenset(
    {"a", "an", "the", "to", "for", "my", "in", "on", "of", "and", "or", "with", "goal", "plan"}
)
_TOKEN_RE = re.compile(r"[a-z0-9]+")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class GoalPlanStageStep(TypedDict, total=False):
    title: str
    owner: Literal["user", "one"]
    why: str
    done_criteria: str
    due_date: str
    cadence: str


class GoalPlanStage(TypedDict):
    name: str
    timing: str
    steps: list[GoalPlanStageStep]


def normalize_weight_to_kg(value: float, unit: str) -> float:
    """Convert weight measurements to canonical kilograms rounded to 0.1 kg."""
    if value <= 0:
        raise ValueError("Weight must be positive")
    clean_unit = unit.strip().lower()
    if clean_unit in ("kg", "kgs", "kilogram", "kilograms"):
        return round(float(value), 1)
    if clean_unit in ("lb", "lbs", "pound", "pounds"):
        return round(float(value) * LB_TO_KG, 1)
    raise ValueError(f"Unsupported weight unit: {unit}")


def is_memory_fact_stale(
    recorded_at: str | date | datetime | None,
    today: date,
    *,
    max_age_days: int = DEFAULT_MEMORY_STALE_DAYS,
) -> bool:
    """Return True when a remembered baseline fact is older than ``max_age_days``."""
    if recorded_at is None:
        return True
    parsed: date | None = None
    if isinstance(recorded_at, datetime):
        parsed = recorded_at.date()
    elif isinstance(recorded_at, date):
        parsed = recorded_at
    elif isinstance(recorded_at, str) and recorded_at.strip():
        raw = recorded_at.strip()[:10]
        try:
            parsed = date.fromisoformat(raw)
        except ValueError:
            return True
    if parsed is None:
        return True
    return (today - parsed).days > max_age_days


def evaluate_health_safety_guard(
    *,
    baseline_kg: float,
    target_kg: float,
    weeks: float,
) -> dict[str, Any]:
    """Flag aggressive weight-loss rates above 1.0 kg/week with gentle non-medical guidance."""
    if baseline_kg <= 0 or target_kg <= 0 or weeks <= 0:
        return {"safe": True, "weekly_change_kg": 0.0, "warning": None}
    delta_kg = baseline_kg - target_kg
    weekly_loss_kg = round(delta_kg / weeks, 2)
    if weekly_loss_kg > MAX_SAFE_WEEKLY_WEIGHT_LOSS_KG:
        recommended_weeks = max(1, int(round(delta_kg / 0.5)))
        return {
            "safe": False,
            "weekly_change_kg": weekly_loss_kg,
            "recommended_weeks": recommended_weeks,
            "warning": (
                f"Losing about {weekly_loss_kg:.1f} kg per week is faster than a sustainable pace. "
                f"A steadier pace (around 0.5 kg/week, roughly {recommended_weeks} weeks) is "
                "easier to keep off and gentler on your body."
            ),
        }
    return {"safe": True, "weekly_change_kg": weekly_loss_kg, "warning": None}


def _normalized_tokens(text: str) -> set[str]:
    return {
        tok for tok in _TOKEN_RE.findall(text.lower()) if tok not in _STOPWORDS and len(tok) > 1
    }


def detect_duplicate_active_goal(
    candidate_title: str,
    existing_goals: Sequence[Mapping[str, Any]],
) -> Mapping[str, Any] | None:
    """Return an existing active goal if ``candidate_title`` closely matches it."""
    clean = candidate_title.strip().casefold()
    if not clean:
        return None
    cand_tokens = _normalized_tokens(clean)
    for goal in existing_goals:
        status = str(goal.get("status") or "active").strip().lower()
        if status in ("completed", "cancelled", "archived"):
            continue
        existing_title = str(goal.get("title") or "").strip()
        if not existing_title:
            continue
        if existing_title.casefold() == clean:
            return goal
        existing_tokens = _normalized_tokens(existing_title)
        if cand_tokens and existing_tokens:
            overlap = len(cand_tokens & existing_tokens) / max(
                len(cand_tokens), len(existing_tokens)
            )
            if overlap >= 0.75:
                return goal
    return None


def classify_goal_intent(text: str) -> tuple[GoalZoneId, GoalKind]:
    """Classify free-text goal intent into a canonical zone and goal kind."""
    lower = text.strip().lower()
    if not lower:
        return ("career", "general")

    if any(re.search(rf"\b{re.escape(kw)}\b", lower) for kw in BUYING_TEMPLATE.keywords):
        return ("money", "buying")

    # Single-word or short place names (e.g., "Fremont") or explicit place phrases
    if any(re.search(rf"\b{re.escape(kw)}\b", lower) for kw in PLACE_TEMPLATE.keywords):
        return ("travel", "place")

    best_zone: GoalZoneId = "career"
    best_score = 0
    for zone_id, playbook in GOAL_PLAYBOOKS.items():
        score = sum(1 for kw in playbook.keywords if re.search(rf"\b{re.escape(kw)}\b", lower))
        if score > best_score:
            best_score = score
            best_zone = zone_id
    return (best_zone, "general")


def validate_goal_stages(value: object) -> list[GoalPlanStage] | None:
    """Validate optional 1..5 stages with up to 15 total steps across all stages."""
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_STAGES:
        return None
    stages: list[GoalPlanStage] = []
    total_steps = 0
    for raw_stage in value:
        if not isinstance(raw_stage, dict):
            return None
        name = raw_stage.get("name")
        timing = raw_stage.get("timing", "")
        raw_steps = raw_stage.get("steps")
        if (
            not isinstance(name, str)
            or not name.strip()
            or len(name.strip()) > 120
            or not isinstance(timing, str)
            or len(timing.strip()) > 80
            or not isinstance(raw_steps, list)
            or not 1 <= len(raw_steps) <= 6
        ):
            return None
        parsed_steps: list[GoalPlanStageStep] = []
        for raw_step in raw_steps:
            if not isinstance(raw_step, dict):
                return None
            title = raw_step.get("title")
            owner = raw_step.get("owner", "user")
            if (
                not isinstance(title, str)
                or not title.strip()
                or len(title.strip()) > 240
                or owner not in ("user", "one")
            ):
                return None
            step: GoalPlanStageStep = {
                "title": title.strip(),
                "owner": owner,
            }
            for optional_key, limit in (("why", 240), ("done_criteria", 240), ("cadence", 40)):
                raw_val = raw_step.get(optional_key)
                if raw_val is not None:
                    if not isinstance(raw_val, str) or len(raw_val.strip()) > limit:
                        return None
                    if raw_val.strip():
                        step[optional_key] = raw_val.strip()  # type: ignore[literal-required]
            due_date = raw_step.get("due_date")
            if due_date is not None and due_date != "":
                if not isinstance(due_date, str) or not _DATE_RE.fullmatch(due_date.strip()):
                    return None
                step["due_date"] = due_date.strip()
            parsed_steps.append(step)
            total_steps += 1
            if total_steps > MAX_TOTAL_STAGE_STEPS:
                return None
        stages.append(
            {
                "name": name.strip(),
                "timing": timing.strip(),
                "steps": parsed_steps,
            }
        )
    return stages


def build_stages_from_playbook(playbook: GoalPlaybook) -> list[GoalPlanStage]:
    """Materialize a playbook's stage templates into validated GoalPlanStage dicts."""
    return [
        {
            "name": stage.name,
            "timing": stage.timing,
            "steps": [
                {
                    "title": step.title,
                    "owner": step.owner,
                    "why": step.why,
                    "done_criteria": step.done_criteria,
                    **({"cadence": step.cadence} if step.cadence else {}),
                }
                for step in stage.steps
            ],
        }
        for stage in playbook.stages
    ]


def next_intake_step(
    *,
    zone_id: str,
    known_slots: Mapping[str, Any],
    goal_kind: GoalKind = "general",
    asked_count: int = 0,
    max_questions: int = 4,
) -> dict[str, Any]:
    """Deterministic next-step transition for the conversational goal intake engine.

    Asks strictly one missing question at a time (with concrete chips + ``Skip - you decide``),
    never re-asking a slot already present in ``known_slots``. Once required slots are filled
    or ``asked_count >= max_questions``, transitions directly to ``review_preview``.
    """
    playbook = get_goal_playbook(zone_id, goal_kind=goal_kind)
    answered = {k: v for k, v in known_slots.items() if v is not None and str(v).strip() != ""}

    if asked_count < max_questions:
        for question in playbook.questions:
            if question.slot in answered:
                continue
            if question.required or asked_count < 2:
                return {
                    "state": "asking",
                    "playbook_id": playbook.id,
                    "playbook_version": playbook.version,
                    "zone_id": playbook.zone_id,
                    "goal_kind": goal_kind,
                    "slot": question.slot,
                    "question": question.question,
                    "chips": list(question.chips),
                }

    stages = build_stages_from_playbook(playbook)
    return {
        "state": "review_preview",
        "playbook_id": playbook.id,
        "playbook_version": playbook.version,
        "zone_id": playbook.zone_id,
        "goal_kind": goal_kind,
        "default_mode": playbook.default_mode,
        "default_checkin_cadence": playbook.default_checkin_cadence,
        "stages": stages,
        "safety_note": playbook.safety_note,
    }
