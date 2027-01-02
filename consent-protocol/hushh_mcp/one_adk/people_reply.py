"""Connection receipts state what happened. Only the view supplies controls.

A private address hint or pending request can be withdrawn after the answer
streams, including when a device goes offline. Derive the same factual answer
from the lookup even if its actionable payload has gone away.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterable
from datetime import datetime
from typing import Any

_LOOKUPS = frozenset({"list_my_connections", "run_app_action"})
_LOOKUP_HELPERS = frozenset(
    {
        "load_tools",
        "load_skill",
        "list_skills",
        "load_skill_resource",
        "list_app_actions",
        "suggest_follow_ups",
    }
)
_PRESENTATION = _LOOKUP_HELPERS | {
    "get_current_time",
    "manage_connector",
    "offer_file_download",
    "react_to_message",
    "send_a2ui_json_to_client",
}
_STAMP = "connectionOutcome"
_ROLE_SEPARATORS = str.maketrans({",": " ", "&": " ", "/": " "})


def _directory_role(raw: Any) -> str:
    """Public display text only. A role may have more words than a person's name."""
    from hushh_mcp.agents.calendar.open_times import plain_name

    # Match the public role field in pod_command_reads._connect_facts.
    if not isinstance(raw, str) or not 0 < len(raw) <= 80 or not raw.isprintable():
        return ""
    label = " ".join(raw.split())
    words = label.translate(_ROLE_SEPARATORS).split()
    if not words or any(not plain_name(word) or "." in word.rstrip(".") for word in words):
        return ""
    return label


def _directory_choices(person: dict[str, Any]) -> str:
    """A separate review must not erase the numbers the owner can still choose."""
    from hushh_mcp.agents.calendar.open_times import plain_name

    matches = person.get("directory_matches")
    if not isinstance(matches, list) or len(matches) < 2:
        return ""
    lines = []
    for match in matches[:5]:
        if not isinstance(match, dict):
            continue
        number = match.get("number")
        label = plain_name(str(match.get("name") or ""))
        role = _directory_role(match.get("role"))
        if type(number) is int and 0 < number <= 999 and label:
            lines.append(f"{number}. {label}" + (f" ({role})" if role else ""))
    if len(lines) < 2:
        return ""
    return "\n".join(["Which person did you mean?", *lines])


def _fact(person: dict[str, Any]) -> str:
    from hushh_mcp.agents.calendar.open_times import plain_name

    status = person.get("status")
    name = plain_name(str(person.get("matched_name") or person.get("name") or "")) or "this person"
    if status == "address_from_history":
        return f"I found a possible address for {name}. No connection request was sent."
    if status == "matched_unique":
        return f"You're connected with {name}."
    if status == "discoverable_unconnected":
        matches = person.get("directory_matches")
        if isinstance(matches, list) and len(matches) == 1 and isinstance(matches[0], dict):
            match = matches[0]
            name = plain_name(str(match.get("name") or "")) or name
            return {
                "pending_outgoing": f"Your request to {name} is pending.",
                "pending_incoming": f"You have a request from {name}.",
                "connected": f"You're connected with {name}.",
            }.get(str(match.get("relationship") or ""), f"I found {name} on Hussh.")
        return _directory_choices(person) or f"Could you give me the full name for {name}?"
    if status in ("ambiguous", "similar_name_needs_clarification"):
        candidates = person.get("choices") or person.get("suggestions") or []
        labels = (
            [
                label
                for row in candidates[:5]
                if isinstance(row, dict) and (label := plain_name(str(row.get("name") or "")))
            ]
            if isinstance(candidates, list)
            else []
        )
        if labels:
            return "Did you mean " + " or ".join(labels) + "?"
    if status == "search_unavailable_or_timeout":
        return f"I couldn't check {name} just now. Please try again."
    return f"I couldn't confirm a connection with {name}. What's their full name?"


def card_status(result: Any) -> str:
    """Even a redacted read can retain whether a connection card failed, never its target."""
    if not isinstance(result, dict):
        return ""
    if result.get("no_card_for"):
        return "partial" if result.get("profile_card") else "missing"
    if result.get("profile_card"):
        return "offered"
    value = result.get("connection_card")
    return (
        value
        if result.get("content_redacted") is True and value in ("missing", "offered", "partial")
        else ""
    )


def outcome(name: str, result: Any) -> str:
    """Replace prose only when a connection or address control can be missing or withdrawn."""
    if not isinstance(result, dict):
        return ""
    card = card_status(result)
    rows = result.get("people")
    if not isinstance(rows, list):
        rows = []
    if not card and not (
        name in _LOOKUPS
        and (
            result.get("address_review_emitted") is True
            or any(isinstance(p, dict) and p.get("status") == "address_from_history" for p in rows)
        )
    ):
        # Ordinary lookups leave the answer, its warnings and any waiting task to
        # the usual reply reconciler, including model-written numbered choices.
        return ""
    people = [p for p in rows[:10] if isinstance(p, dict)]
    if card in {"missing", "partial"}:
        warning = (
            "I couldn't prepare every connection request."
            if card == "partial"
            else "I couldn't prepare a connection request. Nothing was sent."
        )
        choices = (_directory_choices(person) for person in people)
        return "\n".join([warning, *filter(None, choices)])
    if not people:
        return "I found a possible connection."
    return "\n".join(_fact(person) for person in people)


def _meeting(row: Any) -> str:
    from hushh_mcp.agents.calendar.open_times import plain_name

    if not isinstance(row, dict):
        return ""
    try:
        start = datetime.fromisoformat(str(row.get("local_start_at") or ""))
    except ValueError:
        return ""
    title = plain_name(str(row.get("title") or row.get("summary") or "")) or "A meeting"
    at = start.strftime("%I:%M %p" if start.minute else "%I %p").lstrip("0")
    return f"{title} is at {at} on {start:%b %d}."


def _companion(name: str, result: Any) -> str:
    """Preserve other outcomes from their typed fields. Never echo messages, notes or bodies."""
    if not isinstance(result, dict):
        return ""
    status = result.get("status")
    if name == "propose_send_message":
        if result.get("sent") is False:
            if status == "confirmation_required":
                return "I drafted a message. It hasn't been sent."
            return "I couldn't prepare the message."
    if name == "open_gmail_email_draft" and status == "confirmation_required":
        return "I drafted an email. It hasn't been sent."
    if name in (
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "propose_calendar_cancellation",
    ):
        if status == "confirmation_required":
            return " ".join(
                filter(None, ("I prepared a calendar change.", _meeting(result.get("plan"))))
            )
        if status == "input_required":
            return "I need more details before I can prepare the calendar change."
    if status != "ok":
        return ""
    if name == "calendar_availability" and isinstance(result.get("busy"), list):
        return (
            "Your calendar shows a conflict."
            if result["busy"]
            else "Your calendar shows no conflict."
        )
    if name in ("calendar_events", "calendar_summary"):
        events = result.get("events")
        if isinstance(events, list):
            if not events:
                return "I found no matching calendar events."
            return (
                " ".join(filter(None, map(_meeting, events[:5])))
                or f"I found {len(events)} calendar events."
            )
    if name in ("ask_email_agent", "gmail_search_mail", "gmail_list_needs_reply"):
        items = result.get("untrusted_external_content")
        if isinstance(items, list):
            return "I found one email." if len(items) == 1 else f"I found {len(items)} emails."
    return ""


def turn_outcome(results: Iterable[Any], *, partial: bool = False) -> str:
    """An unrelated tool never authorizes model claims about a missing review."""
    facts: list[str] = []
    companions: list[tuple[str, Any]] = []
    failed_lookup = False
    other_result = False
    for result in results:
        name = str(getattr(result, "name", "") or "")
        response = getattr(result, "response", None)
        if name == "list_my_connections":
            # A retry supersedes an earlier failure. Never infer this from a generic tool error.
            failed_lookup = isinstance(response, dict) and response.get("status") == "failed"
            if not failed_lookup:
                other_result = True
        elif name not in _LOOKUP_HELPERS:
            other_result = True
        if fact := outcome(name, response):
            facts.append(fact)
        if name not in _LOOKUPS and name not in _PRESENTATION:
            companions.append((name, response))
    if not facts:
        # Hold incomplete directions until the card reconciler sees the full answer.
        # Only an isolated failure can replace it. Preserve other jobs and prior choices.
        if failed_lookup and (partial or not other_result):
            return "I couldn't check your connections just now. Please try again."
        return ""
    lines = [_companion(name, response) for name, response in companions[-10:]]
    return "\n".join(dict.fromkeys(filter(None, [*lines, *facts[-10:]])))


def _fingerprint(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def was_projected(event: Any, text: str) -> bool:
    """Keep a server-projected mixed answer intact after private reads are redacted."""
    metadata = getattr(event, "custom_metadata", None)
    return isinstance(metadata, dict) and metadata.get(_STAMP) == _fingerprint(text)


def _current_outcome(context: Any, *, partial: bool) -> str:
    state = getattr(context, "state", None)
    turn = getattr(context, "invocation_id", None)
    if not turn or state is None or state.get("temp:one_execution_surface") != "typed_chat":
        return ""
    results: list[Any] = []
    for event in reversed(getattr(getattr(context, "session", None), "events", ()) or ()):
        if getattr(event, "invocation_id", None) != turn:
            break
        if getattr(event, "author", None) == "one":
            responses = getattr(event, "get_function_responses", None)
            if callable(responses):
                results.extend(reversed(responses() or ()))
    return turn_outcome(reversed(results), partial=partial)


def _continuing(parts: Any) -> bool:
    return any(p.function_call and p.function_call.name not in _PRESENTATION for p in parts)


def project_answer(context: Any, response: Any) -> bool:
    """Withhold unsupported prose on partial chunks and project once on the final response."""
    content = response.content
    parts = [part for part in content.parts or () if not part.thought and part.text]
    partial = getattr(response, "partial", False)
    if not parts or not (answer := _current_outcome(context, partial=partial)):
        return False
    for part in parts:
        part.text = ""
    if not partial and not _continuing(content.parts):
        parts[0].text = answer
        response.custom_metadata = {
            **(response.custom_metadata or {}),
            _STAMP: _fingerprint(answer),
        }
    return True


def projected_event(event: Any, answer: str) -> Any:
    """Project only model text, leaving signatures, calls and session events untouched."""
    if event.author != "one" or getattr(event.content, "role", None) != "model":
        return event
    parts = event.content.parts or ()
    remaining = "" if event.partial or _continuing(parts) else answer
    projected = []
    for part in parts:
        if not part.thought and part.text:
            part = part.model_copy(update={"text": remaining})
            remaining = ""
        projected.append(part)
    return event.model_copy(
        update={"content": event.content.model_copy(update={"parts": projected})}
    )
