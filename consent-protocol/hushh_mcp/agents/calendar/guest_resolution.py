"""The Calendar question for named guests who can't be invited yet."""

from __future__ import annotations

from typing import Any

from hushh_mcp.one_adk.choice_answer import ASK_WITH_BUTTONS, without_numbers
from hushh_mcp.one_adk.person_lookup import CONNECTIONS, DIRECTORY, PLAIN_REPLY, PersonLookup

_LISTED = (
    "for several people with one name, every choice on its own line under its own number, with the "
    "email address; an address in past_addresses, as its mailbox_hint and where it came from, to "
    "use or not (numbered when there are several); several people on Hussh under their numbers; "
)
_ON_BUTTONS = (
    "for one address in past_addresses, its mailbox_hint and where it came from; for more than one "
    "choice, only who you need to know about; "
)
_NEXT_STEP = (
    "Prepare nothing yet. Keep the time, length and every guest. Never ask again for someone "
    "already found. Cover everyone in people in this one reply: who is ready; {choices}"
    "who is on Hussh but not connected, with a connection request (on their card when "
    "profile_card is present) or an email address as the two ways forward, or that a request is "
    "already waiting; a similar name as 'did "
    "you mean'; and the date, time or length if the owner has not given it. Ask for an address only "
    "for the rest. A suggestion or someone found on Hussh is never a guest until the owner says so, "
    "and never pick a choice yourself. The owner can also leave anyone out. "
)
_SOURCE_NAMES = {
    CONNECTIONS: "The owner's connections",
    DIRECTORY: "Other people you can search on Hussh",
}
_UNAVAILABLE_NEXT_STEP = (
    "Say in one plain sentence what could not be checked just now, exactly as in message, and "
    "offer to try again. Blame no other source. Keep the time, length and every attendee "
    "already named. If the person gives an email address, use it. "
    f"{PLAIN_REPLY}"
)


def is_ready(person: PersonLookup) -> bool:
    return person.status == "matched_unique" and person.address is not None


def _reason(open_people: list[PersonLookup]) -> str:
    """The stable code of the first question, kept for clients that read it."""
    first = next((p for p in open_people if p.status == "ambiguous"), open_people[0])
    return {
        "ambiguous": "recipient_choice_needed",
        "address_from_history": "recipient_choice_needed",
        "matched_unique": "recipient_email_unavailable",
        "search_unavailable_or_timeout": "recipient_lookup_unavailable",
    }.get(first.status, "recipient_not_found")


def guest_question(
    people: list[PersonLookup], buttons: list[dict[str, str]] | None = None
) -> dict[str, Any] | None:
    """Every named guest's state together, or None when all of them can be invited.

    The result carries facts. One writes the sentence. ``buttons`` are the choices the app shows
    under it, which then need no numbers.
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
    parts = [f"Ready to invite: {', '.join(ready)}."] if ready else []
    parts.append(f"Not ready yet: {', '.join(person.name for person in open_people)}.")
    result["message"] = " ".join(parts)
    if buttons:
        result["people"] = [without_numbers(person) for person in result["people"]]
        result["next_steps"] = buttons
        result["next_step"] = (
            f"{_NEXT_STEP.format(choices=_ON_BUTTONS)}{ASK_WITH_BUTTONS}{PLAIN_REPLY}"
        )
    else:
        result["next_step"] = f"{_NEXT_STEP.format(choices=_LISTED)}{PLAIN_REPLY}"
    return result


__all__ = ["guest_question", "is_ready"]
