"""Typed Chat proposal for an owner-reviewed goal and its task steps."""

import re
from calendar import monthrange
from datetime import date, datetime, timedelta
from typing import Callable, Container, Literal, TypedDict, TypeGuard
from uuid import NAMESPACE_URL, UUID, uuid5
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.agents.calendar.read_projection import turn_instant
from hushh_mcp.one_adk.approval_policy import runs_when_asked
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    STATE_RECEIPT_HANDBACK,
    external_read_active,
)

GOAL_PLAN_TOOL = "propose_goal_plan"
SAVED_GOALS_TOOL = "review_saved_goal_workspace"
MAX_CONVERSATIONAL_APPROACHES = 5
MAX_STAGES = 5
MAX_TOTAL_STAGE_STEPS = 8
_STAGE_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

GoalZoneId = Literal[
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
]
GoalMode = Literal["achieve", "track", "habit", "project"]
GoalKind = Literal["general", "buying", "place", "project"]

GOAL_ZONE_IDS: tuple[GoalZoneId, ...] = (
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
_GOAL_MODES: frozenset[str] = frozenset(("achieve", "track", "habit", "project"))
_GOAL_KINDS: frozenset[str] = frozenset(("general", "buying", "place", "project"))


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


def validate_goal_stages(value: object) -> list[GoalPlanStage] | None:
    """Validate optional 1..5 stages with up to 8 total steps across all stages."""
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
                if not isinstance(due_date, str):
                    return None
                clean_due = due_date.strip()
                if not _STAGE_DATE_RE.fullmatch(clean_due):
                    return None
                try:
                    date.fromisoformat(clean_due)
                except ValueError:
                    return None
                step["due_date"] = clean_due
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


class GoalPlanApproach(TypedDict):
    label: str
    tradeoff: str
    steps: list[str]


class GoalPlanQuestion(TypedDict):
    question: str
    answers: list[str]


class SavedGoalEdits(TypedDict, total=False):
    title: str
    outcome: str
    category: str
    target_date: str
    steps: list[str]


def goal_planning_available() -> bool:
    """Planning in Chat goes live with scheduled task delivery and stops with it.

    Dev and UAT are on. Production, which also names the dark stage, stays off until
    ``HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED`` is set. "0" turns it off anywhere.
    """
    from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
        sandbox_scheduled_delivery_enabled,
    )

    return bool(sandbox_scheduled_delivery_enabled())


def goal_conversation_enabled(state_get: Callable[..., object]) -> bool:
    return state_get(STATE_EXECUTION_SURFACE) == "typed_chat" and goal_planning_available()


# The full playbook is a skill reference, so an ordinary turn pays only for this line.
GOAL_PLANNING_ROUTE = (
    "\n\nGoal planning is on: it takes one clarification or two to five approaches. Before "
    'planning a goal, read load_skill_resource("goals-and-schedules", '
    '"references/planning-in-chat.md") once in this chat and follow it.'
)


def goal_conversation_instruction(state_get: Callable[..., object] | None) -> str:
    """One routing line. Schedule review guidance lives in pod_schedule_proposal."""
    if state_get is None or not goal_conversation_enabled(state_get):
        return ""
    return GOAL_PLANNING_ROUTE


def propose_goal_plan(
    title: str,
    outcome: str,
    steps: list[str],
    category: str = "",
    target_date: str = "",
    target_after_count: int = 0,
    target_after_unit: str = "",
    tool_context: ToolContext | None = None,
    approaches: list[GoalPlanApproach] | None = None,
    clarification: GoalPlanQuestion | None = None,
    direct_save: bool = False,
    save_request: str = "",
    stages: list[GoalPlanStage] | None = None,
    zone_id: str = "",
    mode: str = "",
    goal_kind: str = "",
) -> dict:
    """Draft a goal when the person wants to plan or create one in Chat.

    Use a concise title, an observable outcome, and up to eight concrete task
    steps. Supply a short category that reflects the person's goal, preferring
    their wording when they provide one. Use General if no category fits.
    Ground useful next actions in the outcome and relevant preferences or
    constraints confirmed in the current conversation or through admitted
    owner context. If a material decision is missing, use clarification when
    enabled, with steps=[] if no tasks are settled. Otherwise ask in Chat.
    Never turn the question into a generic task. Treat stale or
    partial records as limited evidence. Include confirmed goal targets, and
    keep raw balances, pay figures, and account details out of the draft unless
    explicitly requested there. Never recommend specific lenders, rates,
    securities, tax positions, or medical or legal actions.

    Offer one checklist by default. For distinct viable approaches to the same
    goal and target date, pass them with an empty steps list. The standard
    review accepts two approaches. Conversational planning accepts two to five.
    Give each a short label, a trade-off, and one to eight concrete tasks.
    Use this result for the choice so the person can choose in Chat.

    Pass target_date as YYYY-MM-DD, or use target_after_count and
    target_after_unit (days, weeks, months, or years) for an exact offset from
    today. Use only one form. Leave a fuzzy or unspecified timeframe undated.
    A missing trusted local date leaves the proposal undated. For a proposed
    date earlier than the person's local today, use a future date they gave,
    ask one focused question if timing materially matters, or leave it undated.

    Only for an explicit request to create or save a private goal now, set
    direct_save=True and copy the owner's exact request into save_request.
    Otherwise draft for review. A save request is pending until the unlocked
    client verifies it. Never say it succeeded or offer Undo yourself. For
    an explicit private Files scheduling request, offer its separate review
    through propose_file_schedule.

    When the runtime enables conversational goal planning, use clarification
    for one question and two to five brief, self-contained possible replies.
    Include the current draft even while a question is open. Do not combine
    clarification and approaches.

    Optional labels, left out when unsure: zone_id is the area of life (health,
    career, money, learning, relationships, family, travel, home, creativity or
    mind), never a time zone. mode is achieve, track, habit or project.
    goal_kind is general, buying, place or project.
    """
    # A label only sorts the goal. One the app does not know must not cost the owner the draft.
    zone_id = _known_label(zone_id, GOAL_ZONE_IDS)
    mode = _known_label(mode, _GOAL_MODES)
    goal_kind = _known_label(goal_kind, _GOAL_KINDS)
    if stages == [] and steps:
        stages = None  # Some tool calls send an omitted list as [].
    today = _owner_local_today(tool_context)
    try:
        if target_after_unit:
            if target_date:
                raise ValueError("Choose one target date form")
            resolved_date = _relative_target_date(target_after_count, target_after_unit, today)
        elif target_after_count != 0:
            raise ValueError("Missing target date unit")
        elif target_date:
            requested = _parse_target_date(target_date)
            if requested is None or (today is not None and requested < today):
                raise ValueError("Invalid or past goal date")
            resolved_date = requested.isoformat() if today is not None else None
        else:
            resolved_date = None
    except (OverflowError, ValueError):
        return {"status": "invalid_proposal"}
    if direct_save:
        if (
            clarification is not None
            or approaches
            or tool_context is None
            or tool_context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
        ):
            return {"status": "invalid_proposal"}
        invocation = getattr(tool_context, "invocation_id", None)
        content = getattr(tool_context, "user_content", None)
        parts = getattr(content, "parts", None) or []
        # The model may request an effect only on the current, plain owner turn.
        # Imported material, background jobs and tool handbacks stay review-only.
        if (
            not invocation
            or external_read_active(tool_context)
            or tool_context.state.get(STATE_RECEIPT_HANDBACK) == invocation
            or getattr(content, "role", None) != "user"
            or len(parts) != 1
            or not isinstance(save_request, str)
            or not 0 < len(save_request.strip()) <= 4096
            or save_request.strip() != (getattr(parts[0], "text", None) or "").strip()
        ):
            return _build_goal_plan(
                title,
                outcome,
                steps,
                category,
                resolved_date,
                stages=stages,
                zone_id=zone_id,
                mode=mode,
                goal_kind=goal_kind,
            )
        proposal = _build_goal_plan(
            title,
            outcome,
            steps,
            category,
            resolved_date,
            stages=stages,
            zone_id=zone_id,
            mode=mode,
            goal_kind=goal_kind,
        )
        if proposal.get("status") != "proposal_ready":
            return proposal
        # Retries within this turn address one encrypted record and its own steps.
        draft_id = uuid5(NAMESPACE_URL, f"hussh:goal:{tool_context.user_id}:{invocation}")
        return {
            **proposal,
            "status": "save_requested",
            "type": "goals.direct_save",
            "draft_id": str(draft_id),
        }
    conversational = tool_context is not None and goal_conversation_enabled(tool_context.state.get)
    if clarification is not None:
        if not conversational:
            return {"status": "invalid_proposal"}
        # Some tool calls serialize an omitted optional list as []. A question
        # still needs validated answers and must never compete with real paths.
        if approaches == []:
            approaches = None
    return _build_goal_plan(
        title,
        outcome,
        steps,
        category,
        resolved_date,
        approaches,
        clarification,
        stages=stages,
        zone_id=zone_id,
        mode=mode,
        goal_kind=goal_kind,
        max_approaches=MAX_CONVERSATIONAL_APPROACHES if conversational else 2,
    )


def _known_label(value: object, known: Container[str]) -> str:
    label = value.strip().lower() if isinstance(value, str) else ""
    return label if label in known else ""


def _owner_local_today(context: ToolContext | None) -> date | None:
    if context is None:
        return None
    instant = turn_instant(context)
    zone_name = context.state.get("hussh:timezone")
    if not isinstance(instant, datetime) or not isinstance(zone_name, str) or not zone_name:
        return None
    try:
        return instant.astimezone(ZoneInfo(zone_name)).date()
    except (OverflowError, ValueError, ZoneInfoNotFoundError):
        return None


def _relative_target_date(count: int, unit: str, today: date | None) -> str | None:
    if type(count) is not int or count < 0 or unit not in ("days", "weeks", "months", "years"):
        raise ValueError("Invalid goal date interval")
    if today is None:
        return None
    if unit in ("days", "weeks"):
        return (today + timedelta(days=count * (7 if unit == "weeks" else 1))).isoformat()
    months = count * (12 if unit == "years" else 1)
    year, month_from_zero = divmod(today.year * 12 + today.month - 1 + months, 12)
    month = month_from_zero + 1
    return date(year, month, min(today.day, monthrange(year, month)[1])).isoformat()


def _parse_target_date(value: object) -> date | None:
    if not isinstance(value, str) or len(value) != 10:
        return None
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.isoformat() == value else None


def _valid_steps(steps: object) -> TypeGuard[list[str]]:
    return (
        isinstance(steps, list)
        and len(steps) <= 8
        and all(isinstance(step, str) and step.strip() and len(step) <= 240 for step in steps)
    )


def _reviewed_approaches(value: object, *, limit: int) -> list[GoalPlanApproach] | None:
    if not isinstance(value, list) or not 2 <= len(value) <= limit:
        return None
    result: list[GoalPlanApproach] = []
    for item in value:
        if not isinstance(item, dict):
            return None
        label, tradeoff, steps = item.get("label"), item.get("tradeoff"), item.get("steps")
        if (
            not isinstance(label, str)
            or not label.strip()
            or len(label) > 120
            or not isinstance(tradeoff, str)
            or not tradeoff.strip()
            or len(tradeoff) > 200
            or not _valid_steps(steps)
            or not steps
        ):
            return None
        result.append(
            {
                "label": label.strip(),
                "tradeoff": tradeoff.strip(),
                "steps": [step.strip() for step in steps],
            }
        )
    labels = {option["label"].casefold() for option in result}
    plans = {frozenset(step.casefold() for step in option["steps"]) for option in result}
    if len(labels) != len(result) or len(plans) != len(result):
        return None
    return result


def _build_goal_plan(
    title: object,
    outcome: object,
    steps: object,
    category: object,
    target_date: object = None,
    approaches: object = None,
    clarification: object = None,
    *,
    stages: object = None,
    zone_id: object = None,
    mode: object = None,
    goal_kind: object = None,
    max_approaches: int = 2,
) -> dict:
    if (
        not isinstance(title, str)
        or not title.strip()
        or len(title) > 240
        or not isinstance(outcome, str)
        or not outcome.strip()
        or len(outcome) > 4_000
        or not isinstance(category, str)
        or len(category) > 80
        or (target_date is not None and _parse_target_date(target_date) is None)
        or not _valid_steps(steps)
    ):
        return {"status": "invalid_proposal"}
    normalized_steps = [step.strip() for step in steps]
    validated_stages = None
    if stages is not None:
        validated_stages = validate_goal_stages(stages)
        if validated_stages is None:
            return {"status": "invalid_proposal"}
        if not normalized_steps:
            flattened = [step["title"] for stage in validated_stages for step in stage["steps"]]
            normalized_steps = flattened[:8]
    clean_zone: GoalZoneId | None = None
    if zone_id is not None and zone_id != "":
        if not isinstance(zone_id, str) or zone_id.strip().lower() not in GOAL_ZONE_IDS:
            return {"status": "invalid_proposal"}
        clean_zone = zone_id.strip().lower()  # type: ignore[assignment]
    clean_mode: GoalMode | None = None
    if mode is not None and mode != "":
        if not isinstance(mode, str) or mode.strip().lower() not in _GOAL_MODES:
            return {"status": "invalid_proposal"}
        clean_mode = mode.strip().lower()  # type: ignore[assignment]
    clean_kind: GoalKind | None = None
    if goal_kind is not None and goal_kind != "":
        if not isinstance(goal_kind, str) or goal_kind.strip().lower() not in _GOAL_KINDS:
            return {"status": "invalid_proposal"}
        clean_kind = goal_kind.strip().lower()  # type: ignore[assignment]
    question = None
    if clarification is not None:
        question = _read_question(clarification)
        if question is None or approaches is not None:
            return {"status": "invalid_proposal"}
    paths = None
    if approaches is not None:
        paths = _reviewed_approaches(approaches, limit=max_approaches)
        if paths is None or (normalized_steps and normalized_steps != paths[0]["steps"]):
            return {"status": "invalid_proposal"}
        # The primary checklist remains available to single-plan callers.
        normalized_steps = paths[0]["steps"]
    return {
        "status": "proposal_ready",
        "type": "goals.plan",
        "title": title.strip(),
        "outcome": outcome.strip(),
        "category": category.strip() or None,
        "steps": normalized_steps,
        **({"target_date": target_date} if target_date is not None else {}),
        **({"approaches": paths} if paths is not None else {}),
        **({"clarification": question} if question is not None else {}),
        **({"stages": validated_stages} if validated_stages is not None else {}),
        **({"zone_id": clean_zone} if clean_zone is not None else {}),
        **({"mode": clean_mode} if clean_mode is not None else {}),
        **({"goal_kind": clean_kind} if clean_kind is not None else {}),
    }


def _read_question(value: object) -> GoalPlanQuestion | None:
    if not isinstance(value, dict):
        return None
    question, answers = value.get("question"), value.get("answers")
    if (
        not _single_line(question, 200)
        or not isinstance(answers, list)
        or not 2 <= len(answers) <= 5
        or any(not _single_line(answer, 80) for answer in answers)
        or len({answer.strip().casefold() for answer in answers}) != len(answers)
    ):
        return None
    return {"question": question.strip(), "answers": [answer.strip() for answer in answers]}


def _single_line(value: object, maximum: int) -> TypeGuard[str]:
    return (
        isinstance(value, str)
        and bool(value.strip())
        and len(value) <= maximum
        and all(character.isprintable() for character in value)
    )


def review_saved_goal_workspace(
    target: Literal["goal", "task"],
    intent: Literal["view", "edit", "complete"],
    query: str = "",
    updates: SavedGoalEdits | None = None,
    tool_context: ToolContext | None = None,
) -> dict:
    """In typed Chat only, open saved goals or tasks for the owner to review here.

    When SAVED GOALS AND TASKS WORKSPACE is already present in this turn's context,
    answer factual questions about saved goal titles, target_date values, outcomes,
    and steps directly from that block (including inside compound requests combined
    with Calendar, Mail, or Finance).

    Use intent="view" to find or list saved items and open the interactive review
    card in Chat. Pass the owner's title or short phrase as query, or leave it
    empty for the collection. The app loads the live records for the owner to
    view or select. To complete a task, pass its full saved title when you know
    it. This tool returns ONLY a client review request
    (status="workspace_requested") and never returns saved goal fields or target
    dates to the model. Never interpret workspace_requested or a missing date in
    memory.md as "no target date saved": if saved goal metadata is not in
    SAVED GOALS AND TASKS WORKSPACE, open the review card and tell the owner you
    opened their saved goals workspace so they can check the live target date there.
    Never infer progress from a draft or claim that a record was read or changed
    from this result.

    Use edit for goals and complete for goals or tasks. Include only requested
    edits. To add steps, pass new titles together in updates.steps. Never recreate
    a saved goal. Use YYYY-MM-DD for a date or an empty string to clear it.
    """
    if tool_context is None or tool_context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return {"status": "invalid_proposal"}
    runs_now = (
        target == "task"
        and intent == "complete"
        and bool(query.strip())
        and runs_when_asked(tool_context, "tasks.complete")
    )
    offer = _build_saved_workspace(
        {
            "target": target,
            "intent": intent,
            "query": query,
            "updates": updates,
            "runs_now": runs_now,
        }
    )
    if runs_now and offer["status"] == "workspace_requested":
        # Only the app can read the saved tasks, so it alone knows whether one matches.
        offer["message"] = (
            "The app marks the task complete when your reply finishes only if exactly one saved "
            "task has this title. Otherwise it shows what is close, for the owner to tap. Say in a "
            "few words that you are finding it to mark it complete. Do not say it is done and do "
            "not ask."
        )
    return offer


def _build_saved_workspace(value: object) -> dict:
    if not isinstance(value, dict):
        return {"status": "invalid_proposal"}
    target, intent, query = value.get("target"), value.get("intent"), value.get("query")
    if (
        target not in ("goal", "task")
        or intent not in ("view", "edit", "complete")
        or (target == "task" and intent == "edit")
        or not isinstance(query, str)
        or len(query) > 160
        or not all(character.isprintable() for character in query)
    ):
        return {"status": "invalid_proposal"}
    updates = value.get("updates")
    if updates is not None and (intent != "edit" or not _valid_goal_edits(updates)):
        return {"status": "invalid_proposal"}
    return {
        "status": "workspace_requested",
        "type": "goals.workspace",
        "workspace": {
            "target": target,
            "intent": intent,
            "query": query.strip(),
            **({"updates": dict(updates)} if updates else {}),
            **(
                {"runs_now": True}
                if value.get("runs_now") is True and (target, intent) == ("task", "complete")
                else {}
            ),
        },
    }


def _valid_goal_edits(updates: object) -> bool:
    if not isinstance(updates, dict) or updates.keys() - {
        "title",
        "outcome",
        "category",
        "target_date",
        "steps",
    }:
        return False
    if "steps" in updates and (not updates["steps"] or not _valid_steps(updates["steps"])):
        return False
    for key, limit in (("title", 240), ("outcome", 4_000), ("category", 80)):
        if key not in updates:
            continue
        text = updates[key]
        if (
            not isinstance(text, str)
            or len(text) > limit
            or (key != "category" and not text.strip())
        ):
            return False
    return (
        "target_date" not in updates
        or updates["target_date"] == ""
        or _parse_target_date(updates["target_date"]) is not None
    )


def goal_plan_proposal_from_result(result: object, *, workspace: bool = False) -> dict | None:
    """Project only displayable draft fields from the admitted tool result."""
    if not isinstance(result, dict):
        return None
    wrapped = result.get("result")
    payload = wrapped if isinstance(wrapped, dict) else result
    if workspace:
        if (
            payload.get("status") != "workspace_requested"
            or payload.get("type") != "goals.workspace"
        ):
            return None
        offer = _build_saved_workspace(payload.get("workspace"))
        return offer if offer["status"] == "workspace_requested" else None
    direct = (
        payload.get("status") == "save_requested" and payload.get("type") == "goals.direct_save"
    )
    if direct:
        draft_id = payload.get("draft_id")
        if not isinstance(draft_id, str) or "approaches" in payload or "clarification" in payload:
            return None
        try:
            if str(UUID(draft_id, version=5)) != draft_id:
                return None
        except ValueError:
            return None
    elif payload.get("status") != "proposal_ready" or payload.get("type") != "goals.plan":
        return None
    category = payload.get("category")
    proposal = _build_goal_plan(
        payload.get("title"),
        payload.get("outcome"),
        payload.get("steps"),
        category if category is not None else "",
        payload.get("target_date"),
        payload.get("approaches"),
        payload.get("clarification"),
        stages=payload.get("stages"),
        zone_id=payload.get("zone_id"),
        mode=payload.get("mode"),
        goal_kind=payload.get("goal_kind"),
        max_approaches=(MAX_CONVERSATIONAL_APPROACHES if goal_planning_available() else 2),
    )
    if proposal["status"] != "proposal_ready":
        return None
    if direct:
        return {
            **proposal,
            "status": "save_requested",
            "type": "goals.direct_save",
            "draft_id": draft_id,
        }
    return proposal
