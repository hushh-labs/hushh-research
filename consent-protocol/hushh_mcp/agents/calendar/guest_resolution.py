"""The Calendar question for named guests who can't be invited yet."""

from __future__ import annotations

from typing import Any

from hushh_mcp.one_adk.person_lookup import CONNECTIONS, DIRECTORY, PersonLookup

_NEXT_STEP = (
    "Prepare nothing yet. Keep the time, length and every guest. Never ask again for someone "
    "already found. In one short question cover "
    "everyone in people at once: say who is ready, show each ambiguous person's choices with "
    "their email addresses, say who is on Hussh but not connected and offer a connection request "
    "or an email address, and ask whether a similar name is the person meant. Ask for an address "
    "only for the rest. A suggestion or directory match is never a guest until the owner says so. "
    "If a source is in unavailable, say it could not be checked, never that the person is missing. "
    "If hussh_directory is in unchecked, say only that they are not in the owner's connections. "
    "Never pick a choice yourself, and never show a status or reason code."
)
_SOURCE_NAMES = {CONNECTIONS: "The owner's connections", DIRECTORY: "Other people on Hussh"}
_UNAVAILABLE_NEXT_STEP = (
    "Say in one plain sentence what could not be checked just now, exactly as in message, and "
    "offer to try again. Blame no other source. Keep the time, length and every attendee "
    "already named. If the person gives an email address, use it. Never show a status or reason code."
)


def is_ready(person: PersonLookup) -> bool:
    return person.status == "matched_unique" and person.address is not None


def _reason(open_people: list[PersonLookup]) -> str:
    """The stable code of the first question, kept for clients that read it."""
    first = next((p for p in open_people if p.status == "ambiguous"), open_people[0])
    return {
        "ambiguous": "recipient_choice_needed",
        "matched_unique": "recipient_email_unavailable",
        "search_unavailable_or_timeout": "recipient_lookup_unavailable",
    }.get(first.status, "recipient_not_found")


def guest_question(people: list[PersonLookup]) -> dict[str, Any] | None:
    """Every named guest's state together, or None when all of them can be invited.

    The result carries facts. One writes the sentence.
    """
    open_people = [person for person in people if not is_ready(person)]
    if not open_people:
        return None
    result: dict[str, Any] = {
        "status": "input_required",
        "reason_code": _reason(open_people),
        "people": [person.public() for person in people],
    }
    if all(person.status == "search_unavailable_or_timeout" for person in open_people):
        failed = {source for person in open_people for source in person.unavailable}
        named = [label for source, label in _SOURCE_NAMES.items() if source in failed]
        result["message"] = f"{' and '.join(named) or 'People'} couldn't be checked just now."
        result["next_step"] = _UNAVAILABLE_NEXT_STEP
        return result
    ready = [person.matched_name for person in people if is_ready(person)]
    parts = [f"Ready: {', '.join(ready)}."] if ready else []
    parts.append(f"Still to settle: {', '.join(person.name for person in open_people)}.")
    result["message"] = " ".join(parts)
    result["next_step"] = _NEXT_STEP
    return result


__all__ = ["guest_question", "is_ready"]
