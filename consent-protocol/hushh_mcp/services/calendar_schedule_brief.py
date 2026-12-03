"""One's Schedule brief: the model chooses and words; code owns every fact and every check.

The Calendar agent's ``agent_calendar_schedule_brief`` gene reads a bounded set of facts about
one day (meetings, real overlaps, pending tasks with candidate slots, and earlier-occurrence
notes) and picks the few things worth the owner's attention. Availability, overlaps, deadlines
and slot arithmetic are computed by code before the call and re-verified after it: the model may
only name a meeting, task, slot or passage that was supplied, and may not state any number the
supplied facts do not contain. A suggestion that fails a check is dropped, never repaired.

Nothing here reads a provider or stores anything. The facts are the owner's own, supplied for
this call, and the result is returned to the same owner.
"""

from __future__ import annotations

import json
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime, time, timedelta
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.services.calendar_meeting_evidence import normalize_text

GENE_ID = "agent_calendar_schedule_brief"
FOCUS_BLOCK_MINUTES = 30
MAX_ITEMS = 3
_DIGITS = re.compile(r"\d+")


class BriefUnavailable(RuntimeError):
    """The model could not produce a usable brief; the schedule itself is unaffected."""


class BriefMeeting(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=200)
    phase: Literal["upcoming", "live"]


class BriefSlot(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    slot_ref: str = Field(min_length=1, max_length=40)
    start_at: str = Field(min_length=20, max_length=40)
    end_at: str = Field(min_length=20, max_length=40)


class BriefTask(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str = Field(min_length=1, max_length=120)
    title: str = Field(min_length=1, max_length=200)
    due_date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    due_time: str | None = Field(default=None, pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    slots: list[BriefSlot] = Field(default_factory=list, max_length=8)


class PrepRequest(BaseModel):
    """An upcoming meeting and the earlier occurrence whose notes might prepare the owner.

    A private agent names the earlier occurrence by the keyed digest a day read returned
    (``source_id``); the shared hub names it by its exact calendar, event and grant.
    """

    model_config = ConfigDict(extra="forbid", strict=True)
    meeting_ref: str = Field(min_length=1, max_length=80)
    source_date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    source_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    account_id: str | None = Field(default=None, min_length=1, max_length=128)
    calendar_id: str | None = Field(default=None, min_length=1, max_length=1024)
    event_id: str | None = Field(default=None, min_length=1, max_length=2048)
    occurrence_id: str | None = Field(default=None, min_length=64, max_length=64)
    expected_grant: str | None = Field(default=None, min_length=64, max_length=64)


class BriefFacts(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    time_zone: str = Field(min_length=1, max_length=128)
    meetings: list[BriefMeeting] = Field(default_factory=list, max_length=40)
    overlaps: list[list[str]] = Field(default_factory=list, max_length=10)
    tasks: list[BriefTask] = Field(default_factory=list, max_length=12)
    prep_sources: list[PrepRequest] = Field(default_factory=list, max_length=2)


class PrepNotes(BaseModel):
    """Passages the server itself read for a ``PrepRequest``; never supplied by the browser."""

    model_config = ConfigDict(extra="forbid")
    meeting_ref: str
    source_date: str
    passages: list[dict[str, Any]]


class BriefItemOut(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    kind: Literal["focus", "overlap", "prep"]
    headline: str = Field(min_length=1, max_length=90)
    detail: str = Field(default="", max_length=220)
    task_ref: str | None = Field(default=None, max_length=120)
    slot_ref: str | None = Field(default=None, max_length=40)
    meeting_refs: list[str] = Field(default_factory=list, max_length=6)
    passage_id: str | None = Field(default=None, max_length=80)
    quote: str | None = Field(default=None, max_length=400)


class BriefOut(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[BriefItemOut] = Field(default_factory=list, max_length=MAX_ITEMS)


Runner = Callable[[str], Awaitable[dict[str, Any]]]


def task_deadline(due_date: str, due_time: str | None, zone: str) -> datetime:
    """When a task is due, under the To-do list's own rule.

    A task with a date is on time through that whole civil day (the list marks it overdue only
    once the date has passed), so a date alone means the end of that day in the owner's zone.
    A task with a time is due at that wall-clock time.
    """
    tz = ZoneInfo(zone)
    day = date.fromisoformat(due_date)
    if due_time:
        hours, minutes = (int(part) for part in due_time.split(":"))
        return datetime.combine(day, time(hours, minutes), tzinfo=tz).astimezone(UTC)
    return datetime.combine(day + timedelta(days=1), time(0, 0), tzinfo=tz).astimezone(UTC)


def _instant(value: str) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed.astimezone(UTC) if parsed.tzinfo else None


def usable_slots(task: BriefTask, zone: str, now: datetime) -> list[BriefSlot]:
    """Only slots that are one booking unit long, still ahead, and end by the real deadline."""
    deadline = task_deadline(task.due_date, task.due_time, zone)
    kept = []
    for slot in task.slots:
        start, end = _instant(slot.start_at), _instant(slot.end_at)
        if start is None or end is None or start < now:
            continue
        if end - start != timedelta(minutes=FOCUS_BLOCK_MINUTES) or end > deadline:
            continue
        kept.append(slot)
    return kept


@lru_cache(maxsize=1)
def _gene() -> Any:
    manifest = ManifestLoader.load(str(Path(__file__).parents[1] / "agents/calendar/agent.yaml"))
    return next(child for child in manifest.subagents if child.id == GENE_ID)


def prompt_for(facts: BriefFacts, tasks: list[BriefTask], prep: list[PrepNotes]) -> str:
    """The only private content the model sees: this owner's own facts for this one day."""
    return json.dumps(
        {
            "meetings": [meeting.model_dump() for meeting in facts.meetings],
            "overlaps": facts.overlaps,
            "tasks": [
                {
                    "ref": task.ref,
                    "title": task.title,
                    "due_date": task.due_date,
                    "due_time": task.due_time,
                    "slot_refs": [slot.slot_ref for slot in task.slots],
                }
                for task in tasks
            ],
            "prep_sources": [
                {
                    "meeting_ref": item.meeting_ref,
                    "earlier_occurrence_date": item.source_date,
                    "passages": [
                        {"passage_id": p["passage_id"], "text": p["text"]} for p in item.passages
                    ],
                }
                for item in prep
            ],
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _numbers(*texts: str | None) -> set[str]:
    return {number for text in texts if text for number in _DIGITS.findall(text)}


def verify_items(
    items: list[BriefItemOut],
    facts: BriefFacts,
    tasks: list[BriefTask],
    prep: list[PrepNotes],
) -> list[dict[str, Any]]:
    """Keep an item only when everything it names was supplied and every number it states is real."""
    meetings = {meeting.ref: meeting for meeting in facts.meetings}
    by_task = {task.ref: task for task in tasks}
    sources = {item.meeting_ref: item for item in prep}
    overlap_groups = [set(group) for group in facts.overlaps]
    accepted: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in items:
        if item.kind in seen:
            continue
        shown = _numbers(item.headline, item.detail)
        record: dict[str, Any] = {
            "kind": item.kind,
            "headline": item.headline,
            "detail": item.detail,
        }
        if item.kind == "focus":
            task = by_task.get(item.task_ref or "")
            slot = next(
                (s for s in (task.slots if task else []) if s.slot_ref == item.slot_ref), None
            )
            if task is None or slot is None or shown - _numbers(task.title):
                continue
            record.update(
                task_ref=task.ref, slot={"start_at": slot.start_at, "end_at": slot.end_at}
            )
        elif item.kind == "overlap":
            refs = list(dict.fromkeys(item.meeting_refs))
            if (
                len(refs) < 2
                or not any(set(refs) <= group for group in overlap_groups)
                or shown - _numbers(*(meetings[r].title for r in refs))
            ):
                continue
            record["meeting_refs"] = refs
        else:
            refs = list(dict.fromkeys(item.meeting_refs))
            source = sources.get(refs[0]) if len(refs) == 1 else None
            passage = next(
                (
                    p
                    for p in (source.passages if source else [])
                    if p["passage_id"] == item.passage_id
                ),
                None,
            )
            quote = (item.quote or "").strip()
            if (
                source is None
                or passage is None
                or len(quote) < 6
                or normalize_text(quote) not in normalize_text(passage["text"])
                or shown - _numbers(meetings[refs[0]].title, quote)
            ):
                continue
            record.update(
                meeting_refs=refs,
                quote=quote,
                passage_id=passage["passage_id"],
                source_date=source.source_date,
            )
        seen.add(item.kind)
        accepted.append(record)
    return accepted


async def _run_gene(prompt: str, *, owner_id: str, operation_id: str) -> dict[str, Any]:
    from hushh_mcp.hushh_adk.cached_single_turn import run_cached_single_turn

    result = await run_cached_single_turn(
        _gene(),
        output_schema=BriefOut,
        prompt=prompt,
        user_id=owner_id,
        consent_token=f"calendar-brief:{operation_id}",
        timeout_seconds=25.0,
    )
    return result.model_dump() if isinstance(result, BaseModel) else dict(result)


async def compose_brief(
    facts: BriefFacts,
    prep: list[PrepNotes],
    *,
    owner_id: str,
    operation_id: str,
    now: datetime | None = None,
    runner: Runner | None = None,
) -> dict[str, Any]:
    """The verified items One chose for this day, or ``BriefUnavailable``.

    No call is made when no fact could support an item, so a quiet day costs nothing.
    """
    moment = (now or datetime.now(UTC)).astimezone(UTC)
    tasks = []
    for task in facts.tasks:
        slots = usable_slots(task, facts.time_zone, moment)
        if slots:
            tasks.append(task.model_copy(update={"slots": slots}))
    if not (tasks or facts.overlaps or prep):
        return {"items": [], "model_ran": False}
    prompt = prompt_for(facts, tasks, prep)
    try:
        raw = (
            await runner(prompt)
            if runner
            else await _run_gene(prompt, owner_id=owner_id, operation_id=operation_id)
        )
        parsed = BriefOut.model_validate(raw)
    except Exception as exc:
        raise BriefUnavailable("The brief could not be composed") from exc
    return {"items": verify_items(parsed.items, facts, tasks, prep), "model_ran": True}


__all__ = [
    "BriefFacts",
    "BriefUnavailable",
    "FOCUS_BLOCK_MINUTES",
    "PrepNotes",
    "compose_brief",
    "task_deadline",
    "usable_slots",
    "verify_items",
]
