"""One meeting occurrence's notes, read once and shared by both hostings.

``CalendarMeetingArtifacts`` resolves a meeting's Meet record and its generated files for a
connected Google account. The hub runs it on the shared account; a private agent runs the very same
resolver on its own login. This module sits on top of it for the meeting workspace: it reads the
exact occurrence's notes (and at most two earlier occurrences of the same series), builds the
passages, and hands them to the developments gene. Which hosting called it changes only the
``artifacts`` object and how a meeting is addressed; no rule is repeated per hosting.

Notes are untrusted content owned by the organizer's Drive permissions: this reads only what the
selected account can already read, and a file that is not available or not readable simply
contributes no passages.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

from hushh_mcp.services.calendar_meeting_developments import (
    DevelopmentsUnavailable,
    Occurrence,
    compose_developments,
    viewer_names,
)
from hushh_mcp.services.calendar_meeting_evidence import (
    artifact_ref,
    bound_passages,
    occurrence_ref,
    passages_from_text,
)

MAX_EARLIER = 2
_READ_TIMEOUT_SECONDS = 36.0


@dataclass(frozen=True)
class Target:
    """One occurrence, addressed the way its hosting addresses it."""

    calendar_id: str
    event_id: str
    date: str
    time_zone: str
    occurrence_id: str | None = None
    expected_grant: str | None = None


def _notes_text(detail: dict[str, Any]) -> tuple[dict[str, Any] | None, str | None]:
    """The first readable notes file, preferring generated notes over a transcript."""
    for kind in ("notes", "transcript"):
        for item in detail.get("artifacts") or []:
            if (
                isinstance(item, dict)
                and item.get("kind") == kind
                and item.get("state") == "available"
                and isinstance(item.get("text"), str)
                and item["text"].strip()
            ):
                return item, item["text"]
    return None, None


async def read_occurrence(
    artifacts: Any, *, owner_id: str, account_id: str, target: Target
) -> tuple[Occurrence | None, dict[str, Any], str | None]:
    """The occurrence's passages and its file states, or no passages when nothing is readable."""
    detail = await artifacts.detail(
        user_id=owner_id,
        calendar_id=target.calendar_id,
        event_id=target.event_id,
        expected_grant=target.expected_grant,
        occurrence_id=target.occurrence_id,
        date=target.date,
        time_zone=target.time_zone,
        content=True,
    )
    item, text = _notes_text(detail)
    if item is None or text is None:
        return None, detail, None
    reference = artifact_ref(account_id, str(item.get("file_id") or ""))
    passages, _ = bound_passages(passages_from_text(text, reference))
    occurrence = Occurrence(
        date=target.date,
        occurrence_ref=occurrence_ref(owner_id, account_id, target.calendar_id, target.event_id),
        artifact_ref=reference,
        revision=item.get("revision") if isinstance(item.get("revision"), str) else None,
        passages=passages,
    )
    return occurrence, detail, text


def _viewer(event: dict[str, Any]) -> list[str]:
    guests = [a for a in event.get("attendees") or [] if isinstance(a, dict)]
    own = next((a for a in guests if a.get("self") is True), None)
    others = [str(a.get("display_name") or "") for a in guests if a is not own]
    return viewer_names(
        (own or {}).get("email"),
        (own or {}).get("display_name"),
        others,
    )


async def build_workspace(
    *,
    artifacts: Any,
    owner_id: str,
    account_id: str,
    current: Target,
    earlier: list[Target],
    known: list[dict[str, str]],
    operation_id: str,
    include_text: bool,
    runner: Any = None,
) -> dict[str, Any]:
    """The meeting workspace content for one occurrence.

    ``developments`` is ``None`` when One could not read the notes into findings (the model was
    unavailable), which is different from a verified empty result; the files and the original
    notes are returned either way.
    """
    async with asyncio.timeout(_READ_TIMEOUT_SECONDS):
        here, detail, text = await read_occurrence(
            artifacts, owner_id=owner_id, account_id=account_id, target=current
        )
        held = detail.get("event")
        event: dict[str, Any] = held if isinstance(held, dict) else {}
        series = event.get("recurring_event_id")
        prior: list[Occurrence] = []
        if here and series:

            async def one(target: Target) -> Occurrence | None:
                try:
                    occurrence, other, _ = await read_occurrence(
                        artifacts, owner_id=owner_id, account_id=account_id, target=target
                    )
                except Exception:  # noqa: BLE001 - an unreadable earlier occurrence is simply skipped
                    return None
                same = (other.get("event") or {}).get("recurring_event_id") == series
                return occurrence if same else None

            found = await asyncio.gather(*(one(item) for item in earlier[:MAX_EARLIER]))
            prior = [item for item in found if item is not None]
    developments: dict[str, Any] | None = None
    if here:
        try:
            developments = await compose_developments(
                owner_id=owner_id,
                operation_id=operation_id,
                series_ref=str(series or here.occurrence_ref),
                names=_viewer(event),
                current=here,
                earlier=prior,
                known=known,
                runner=runner,
            )
        except DevelopmentsUnavailable:
            developments = None
    return {
        "event": {key: event.get(key) for key in ("title", "start", "end", "recurring_event_id")},
        "availability": detail.get("availability"),
        "discovery": detail.get("discovery"),
        "complete": bool(detail.get("complete")),
        "has_notes": here is not None,
        "occurrence_ref": here.occurrence_ref if here else None,
        "earlier_dates": [item.date for item in prior],
        "original": {"text": text} if include_text and text else None,
        "developments": developments,
    }


async def prep_notes(
    artifacts: Any,
    *,
    owner_id: str,
    account_id: str,
    meeting_ref: str,
    source_date: str,
    target: Target,
) -> Any:
    """The earlier occurrence's passages for a brief, or nothing when they cannot be read."""
    from hushh_mcp.services.calendar_schedule_brief import PrepNotes

    try:
        async with asyncio.timeout(20):
            occurrence, _, _ = await read_occurrence(
                artifacts, owner_id=owner_id, account_id=account_id, target=target
            )
    except Exception:  # noqa: BLE001 - notes that cannot be read simply prepare nothing
        return None
    if occurrence is None or not occurrence.passages:
        return None
    return PrepNotes(meeting_ref=meeting_ref, source_date=source_date, passages=occurrence.passages)


__all__ = ["Target", "build_workspace", "prep_notes", "read_occurrence"]
