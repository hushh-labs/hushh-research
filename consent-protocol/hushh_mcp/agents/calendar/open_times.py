"""Who an open-time search is for, and what One is told about it.

The server finds each named person itself, so a search needs no people lookup before it.
Only someone who is settled has their calendar checked. Anyone else is asked about beside
the owner's own open times. One is given names here, never an email address.
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.agents.calendar.offered_times import Held
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

_MAX_BUTTON = 80
_ASK_NEXT = (
    "These times come from the owner's own calendar. In the same reply settle everyone in people "
    "who is not ready: 'did you mean' for a similar name, numbered choices for several, and who is "
    "on Hussh but not connected. A suggestion is not that person until the owner says so."
)
BUTTONS_NEXT = (
    "The app shows next_steps as buttons under your reply, so add no next steps line. In "
    "two or three short sentences: name the day and the times once, never as a list, then whose "
    "calendar you could not see, any kept_free or skipped_holidays fact, and that nothing is booked "
    "yet."
)


@dataclass
class SearchPeople:
    """Everyone a search names. ``emails`` holds only settled people."""

    emails: list[str] = field(default_factory=list)
    # What One may call each checked mailbox.
    names: dict[str, str] = field(default_factory=dict)
    # Settled people on Hussh, who can be asked in the app.
    connected: set[str] = field(default_factory=set)
    # How each person is written on a button, or None when the owner must answer first.
    on_button: list[str] | None = field(default_factory=list)
    question: dict[str, Any] | None = None

    @property
    def everyone(self) -> list[str]:
        return list(self.names.values())


def _plain_name(name: str) -> str:
    """The name when it can only be read as a name. A button sends it as the owner's words."""
    name = " ".join(name.split())
    readable = all(unicodedata.category(c)[0] in "LM" or c in " .'’-" for c in name)
    return name if name and readable and len(name) <= 40 and len(name.split()) <= 3 else ""


def _as_said(said: str, full: str) -> str:
    """The part of a full name the owner used: "giri" for "Giri Rao" is "Giri"."""
    spoken = normalize_spoken_name(said).split()
    return " ".join(word for word in full.split() if normalize_spoken_name(word) in spoken) or full


async def search_people(
    context: ToolContext, owner: str, names: list[str] | None, emails: list[str]
) -> SearchPeople:
    """Settle every named person, and give each literal address a name to be called by."""
    from hushh_mcp.agents.calendar.guest_resolution import guest_question, is_ready
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint
    from hushh_mcp.one_adk.people_context import reach
    from hushh_mcp.one_adk.people_offers import note_people, offer_cards
    from hushh_mcp.one_adk.person_lookup import active_connections, lookup_people
    from hushh_mcp.services.spoken_name_resolver import split_spoken_names

    wanted = [
        part
        for name in names or ()
        if isinstance(name, str) and "@" not in name
        for part in split_spoken_names(name)
    ]
    found = SearchPeople(emails=list(emails))
    if not wanted and not emails:
        return found
    rows = await active_connections(owner)
    known = {
        str(row.get("email") or "").casefold(): str(row.get("displayName") or "")
        for row in rows or ()
        if row.get("email")
    }
    buttons: list[str] = []
    settled = True
    for email in emails:
        name = known.get(email.casefold(), "")
        found.names[email.casefold()] = name or mailbox_hint(email)
        if name:
            found.connected.add(email.casefold())
        buttons.append(_plain_name(name))
    if wanted:
        people = await lookup_people(owner, wanted, rows=rows, **reach(context, owner, wanted))
        note_people(context, owner, people)
        for person in people:
            if is_ready(person) and person.address is not None:
                key = person.address.casefold()
                if key not in found.names:
                    found.emails.append(person.address)
                    buttons.append(_plain_name(_as_said(person.name, person.matched_name)))
                found.names[key] = person.matched_name
                if key in known:
                    found.connected.add(key)
                continue
            only = person.suggestions[0]["name"] if len(person.suggestions) == 1 else ""
            settled = settled and bool(only and _plain_name(only))
            buttons.append(_plain_name(only))
        question = guest_question(people)
        if question is not None:
            question = offer_cards(context, owner, question, resume=True)
            found.question = {"people": question["people"], "next_step": _ASK_NEXT}
    found.on_button = buttons if settled else None
    return found


def shown_attendees(
    entries: list[dict[str, Any]], people: SearchPeople
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """The checked calendars under names, and who could and could not be seen."""
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint

    shown = [
        {
            "name": people.names.get(entry["email"].casefold()) or mailbox_hint(entry["email"]),
            **{key: value for key, value in entry.items() if key != "email"},
        }
        for entry in entries
    ]
    seen = [one["name"] for one in shown if one["status"] == "calendar_visible"]
    unseen = [one["name"] for one in shown if one["status"] != "calendar_visible"]
    facts: dict[str, Any] = {
        "attendee_availability": shown,
        "readable_attendees": seen,
        "private_attendees": unseen,
    }
    if unseen:
        facts["attendee_visibility_note"] = _visibility_note(shown)
    return shown, facts


def _joined(names: list[str]) -> str:
    return " and ".join([", ".join(names[:-1]), names[-1]] if len(names) > 1 else names)


def _visibility_note(attendees: list[dict[str, Any]]) -> str:
    """Say why busy times are missing. A failed check is never called a private calendar."""
    unseen = [a for a in attendees if a["status"] != "calendar_visible"]
    failed = [a["name"] for a in unseen if a.get("reason") == "unavailable"]
    private = [a["name"] for a in unseen if a.get("reason") != "unavailable"]
    notes: list[str] = []
    if private:
        noun = "calendar is" if len(private) == 1 else "calendars are"
        notes.append(
            f"Could not see busy times for {_joined(private)} because their {noun} private or "
            "not shared with your Google Calendar account."
        )
    if failed:
        noun = "calendar" if len(failed) == 1 else "calendars"
        notes.append(
            f"Could not check busy times for {_joined(failed)} because their {noun} couldn't be "
            "checked right now."
        )
    return " ".join(notes)


def _clock(moment: datetime, *, half: bool = True) -> str:
    text = f"{moment.hour % 12 or 12}:{moment:%M}"
    return f"{text} {'AM' if moment.hour < 12 else 'PM'}" if half else text


def spoken_time(start: datetime, end: datetime, zone: ZoneInfo, *, today: Any = None) -> str:
    """One time in words: "Today, Thu 24 Dec, 4:00 to 4:30 PM IST"."""
    first, last = start.astimezone(zone), end.astimezone(zone)
    day = f"{first:%a} {first.day} {first:%b}"
    if today is not None and first.date() in (today, today + timedelta(days=1)):
        day = f"{'Today' if first.date() == today else 'Tomorrow'}, {day}"
    same_half = (first.hour < 12) == (last.hour < 12)
    return f"{day}, {_clock(first, half=not same_half)} to {_clock(last)} {first.tzname()}"


def next_steps(
    openings: list[dict[str, Any]],
    people: SearchPeople,
    attendees: list[dict[str, Any]],
    time_zone: str,
) -> list[dict[str, str]]:
    """The buttons for this answer. Each one sends exactly the words it shows."""
    from hushh_mcp.services.calendar_opening_selection import instant

    if people.on_button is None or not openings:
        return []
    zone = ZoneInfo(time_zone)
    today = datetime.now(zone).date()
    names = people.on_button
    tail = f" with {_joined(names)}" if names and all(names) else ""
    times = []
    for slot in openings[:3]:
        said = spoken_time(instant(slot["start_at"]), instant(slot["end_at"]), zone, today=today)
        label = said + tail if len(said + tail) <= _MAX_BUTTON else said
        times.append({"label": label, "kind": "time"})
    private = {one["name"] for one in attendees if one.get("reason") == "not_shared"}
    askable = [
        button
        for email, button in zip(people.names, names, strict=False)
        if button and email in people.connected and people.names[email] in private
    ]
    if askable and people.question is None:
        times = [*times[:2], {"label": f"Ask {_joined(askable)} for free times", "kind": "ask"}]
    return times if len(times) > 1 else []


def kept_free(held: list[Held], time_zone: str) -> list[dict[str, Any]]:
    zone = ZoneInfo(time_zone)
    return [
        {
            "with": list(one.people),
            "times": [spoken_time(start, end, zone) for start, end in one.times],
            "state": "picked, waiting for the owner to confirm" if one.chosen else "offered",
        }
        for one in held
    ]


def is_typed_chat(context: Any) -> bool:
    return bool(context.state.get(STATE_EXECUTION_SURFACE) == "typed_chat")


__all__ = [
    "BUTTONS_NEXT",
    "SearchPeople",
    "is_typed_chat",
    "kept_free",
    "next_steps",
    "search_people",
    "shown_attendees",
    "spoken_time",
]
