"""Who an open-time search is for, and what One is told about it.

The server finds each named person itself, so a search needs no people lookup before it.
Only someone who is settled has their calendar checked. Anyone else is asked about beside
the owner's own open times. One is given names here, never an email address.
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, tzinfo
from typing import Any
from zoneinfo import ZoneInfo

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.agents.calendar.offered_times import Held
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

_MAX_BUTTON = 80
_MAX_EVENTS = 8
_MAX_GUESTS = 20
_ASK_NEXT = (
    "These times come from the owner's own calendar. In the same reply settle everyone in people "
    "who is not ready: 'did you mean' for a similar name, numbered choices for several, and who is "
    "on Hussh but not connected. A suggestion is not that person until the owner says so. When you "
    "ask who somebody is, each button names one of those people, never a bare time."
)
_LOOKED_NEXT = (
    "For someone in looked_at, the address they used most recently was checked. Do not ask which "
    "address now. Say in a few words whose calendar you looked at, by its mailbox_hint. The owner "
    "confirms it before anything is sent."
)
# How every answer that offers times reads: a recommendation, its reasons, then the rest.
RECOMMEND_NEXT = (
    "Open with the one time you recommend, normally the first, in a sentence. Then 'Why:' and one "
    "to three short bullets, each a fact from this result: what owner_events_soon has before or "
    "after it, how someone replied to those events, away_for_days, kept_free or skipped_holidays. "
    "Then the other times in one sentence as backups. Say once whose calendar you could not see "
    "and that nothing is booked yet. Call people and times by name, never by number. No note box or "
    "table."
)
BUTTONS_NEXT = "The app shows next_steps as buttons under your reply, so add no next steps line."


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
    # People found only in the owner's own meetings or mail, whose calendar was looked at.
    looked_at: list[dict[str, Any]] = field(default_factory=list)

    @property
    def everyone(self) -> list[str]:
        return list(self.names.values())


def plain_name(name: str) -> str:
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
    from hushh_mcp.one_adk.person_history import likely_address, shown_rows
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
    settled, nobody = True, False
    for email in emails:
        name = known.get(email.casefold(), "")
        found.names[email.casefold()] = name or mailbox_hint(email)
        if name:
            found.connected.add(email.casefold())
        buttons.append(plain_name(name))
    if wanted:
        people = await lookup_people(owner, wanted, rows=rows, **reach(context, owner, wanted))
        note_people(context, owner, people)
        looked_up: set[str] = set()
        for person in people:
            if is_ready(person) and person.address is not None:
                key = person.address.casefold()
                if key not in found.names:
                    found.emails.append(person.address)
                    buttons.append(plain_name(_as_said(person.name, person.matched_name)))
                found.names[key] = person.matched_name
                if key in known:
                    found.connected.add(key)
                continue
            if likely := likely_address(person.history):
                # Looked at only. The proposal tool still asks which address to invite.
                key = likely["email"].casefold()
                if key not in found.names:
                    found.emails.append(likely["email"])
                    found.names[key] = likely["name"]
                    buttons.append(plain_name(_as_said(person.name, likely["name"])))
                found.looked_at.append({**shown_rows([likely])[0], "why": "used most recently"})
                looked_up.add(person.name)
                settled = settled and bool(buttons[-1])
                continue
            if person.status == "not_found":
                # Nobody to choose from. A button names the people it is for, and only them.
                nobody = True
                continue
            only = person.suggestions[0]["name"] if len(person.suggestions) == 1 else ""
            settled = settled and bool(only and plain_name(only))
            buttons.append(plain_name(only))
        question = guest_question([one for one in people if one.name not in looked_up])
        if question is not None:
            question = await offer_cards(context, owner, question, resume=True)
            # The calendar read succeeded even when the people check did not.
            # Keep the card evidence and the actual source of an outage without
            # replacing the calendar's status with the guest review's status.
            found.question = {
                key: question[key]
                for key in ("people", "profile_card", "no_card_for")
                if key in question
            }
            if question["reason_code"] == "recipient_lookup_unavailable":
                found.question.update(message=question["message"], next_step=question["next_step"])
            else:
                found.question["next_step"] = _ASK_NEXT
        if found.looked_at:
            found.question = {
                **(found.question or {}),
                "looked_at": found.looked_at,
                "next_step": " ".join(
                    filter(None, ((found.question or {}).get("next_step"), _LOOKED_NEXT))
                ),
            }
    found.on_button = buttons if settled and (buttons or not nobody) else None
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


def _busy_blocks(entry: dict[str, Any]) -> list[tuple[datetime, datetime]]:
    from hushh_mcp.services.calendar_opening_selection import instant

    return [(instant(block["start"]), instant(block["end"])) for block in entry.get("busy") or ()]


def guest_busy(entries: list[dict[str, Any]]) -> list[tuple[datetime, datetime]]:
    """Guests' meetings to plan around, without a block that lasts for days."""
    from hushh_mcp.services.calendar_opening_selection import split_long_blocks

    return [one for entry in entries for one in split_long_blocks(_busy_blocks(entry))[0]]


def away_for_days(entries: list[dict[str, Any]]) -> dict[str, tuple[datetime, datetime]]:
    """The first block of days on each guest's calendar, by address."""
    from hushh_mcp.services.calendar_opening_selection import split_long_blocks

    return {
        entry["email"]: long[0]
        for entry in entries
        if (long := split_long_blocks(_busy_blocks(entry))[1])
    }


def away_facts(
    away: dict[str, tuple[datetime, datetime]], people: SearchPeople, time_zone: str
) -> dict[str, Any]:
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint

    zone = ZoneInfo(time_zone)
    return {
        "people": [
            {
                "name": people.names.get(email.casefold()) or mailbox_hint(email),
                "busy_without_a_break": f"{_day_and_time(start, zone)} to {_day_and_time(end, zone)}",
            }
            for email, (start, end) in away.items()
        ],
        "note": (
            "The times are open for the owner only. A block this long is usually time off or a "
            "hold. Say so in the sentence right after the recommendation, and offer to wait "
            "until it ends."
        ),
    }


def events_around(
    events: list[dict[str, Any]], people: SearchPeople, time_zone: str
) -> list[dict[str, Any]]:
    """What the owner has on soon, and how the people in this search answered each one."""
    from hushh_mcp.services.calendar_event_facts import event_span, takes_time

    zone = ZoneInfo(time_zone)
    today = datetime.now(zone).date()
    rows = []
    for event in events:
        span = event_span(event)
        if span is None or not takes_time(event):
            continue
        replies = {
            people.names[key]: str(person.get("response_status") or "")
            for person in event.get("attendees") or ()
            if (key := str(person.get("email") or "").casefold()) in people.names
        }
        rows.append(
            {
                "title": str(event.get("title") or "Untitled event")[:120],
                "time": spoken_time(*span, zone, today=today),
                **({"replies": replies} if replies else {}),
            }
        )
    return rows[:_MAX_EVENTS]


def guest_replies(event: dict[str, Any]) -> dict[str, str]:
    """How each guest answered an invitation, by name or mailbox hint, never by address."""
    from hushh_mcp.one_adk.contacts_tool import mailbox_hint

    def called(guest: dict[str, Any]) -> str:
        name = str(guest.get("display_name") or guest.get("email") or "")
        return mailbox_hint(name) if "@" in name else name[:60]

    guests = [one for one in event.get("attendees") or () if not one.get("self")]
    return {
        called(one): str(one.get("response_status") or "unknown") for one in guests[:_MAX_GUESTS]
    }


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


def _day_and_time(moment: datetime, zone: ZoneInfo) -> str:
    local = moment.astimezone(zone)
    return f"{local:%a} {local.day} {local:%b}, {_clock(local)}"


def spoken_day(day: date, today: date | None = None) -> str:
    """One day in words: "Today, Thu 24 Dec"."""
    said = f"{day:%a} {day.day} {day:%b}"
    if today is not None and day in (today, today + timedelta(days=1)):
        return f"{'Today' if day == today else 'Tomorrow'}, {said}"
    return said


def spoken_clock(start: datetime, end: datetime, zone: tzinfo) -> str:
    """The clock part of one time: "4:00 to 4:30 PM"."""
    first, last = start.astimezone(zone), end.astimezone(zone)
    same_half = (first.hour < 12) == (last.hour < 12)
    return f"{_clock(first, half=not same_half)} to {_clock(last)}"


def spoken_time(start: datetime, end: datetime, zone: tzinfo, *, today: Any = None) -> str:
    """One time in words: "Today, Thu 24 Dec, 4:00 to 4:30 PM IST"."""
    first = start.astimezone(zone)
    return f"{spoken_day(first.date(), today)}, {spoken_clock(start, end, zone)} {first.tzname()}"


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
    "RECOMMEND_NEXT",
    "SearchPeople",
    "away_facts",
    "away_for_days",
    "events_around",
    "guest_replies",
    "guest_busy",
    "is_typed_chat",
    "kept_free",
    "next_steps",
    "plain_name",
    "search_people",
    "shown_attendees",
    "spoken_clock",
    "spoken_day",
    "spoken_time",
]
