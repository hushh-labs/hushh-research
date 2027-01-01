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
_PRESENTATION = frozenset(
    {
        "get_current_time",
        "load_tools",
        "load_skill",
        "list_skills",
        "load_skill_resource",
        "react_to_message",
        "suggest_follow_ups",
        "send_a2ui_json_to_client",
        "list_app_actions",
    }
)
_STAMP = "connectionOutcome"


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
        return f"Which {name} did you mean?"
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
    """Only typed lookup and connection-card receipts can produce these facts."""
    card = card_status(result)
    if card == "partial":
        return "I couldn't prepare every connection request."
    if card == "missing":
        return "I couldn't prepare a connection request. Nothing was sent."
    if not isinstance(result, dict) or (not card and name not in _LOOKUPS):
        return ""
    if name == "list_my_connections" and result.get("status") == "failed":
        return "I couldn't check your connections right now. Please try again."
    people = result.get("people")
    if not card and result.get("status") != "ok":
        return ""
    if (
        not isinstance(people, list)
        or not people
        or not all(isinstance(p, dict) and p.get("status") for p in people)
    ):
        return "I found a possible connection." if card else ""
    return "\n".join(_fact(person) for person in people[:10])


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


def turn_outcome(results: Iterable[Any]) -> str:
    """An unrelated tool never authorizes model claims about a missing review."""
    facts: list[str] = []
    companions: list[tuple[str, Any]] = []
    for result in results:
        name = str(getattr(result, "name", "") or "")
        response = getattr(result, "response", None)
        if fact := outcome(name, response):
            facts.append(fact)
        if name not in _LOOKUPS and name not in _PRESENTATION:
            companions.append((name, response))
    if not facts:
        return ""
    lines = [_companion(name, response) for name, response in companions[-10:]]
    return "\n".join(dict.fromkeys(filter(None, [*lines, *facts[-10:]])))


def _fingerprint(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def was_projected(event: Any, text: str) -> bool:
    """Keep a server-projected mixed answer intact after private reads are redacted."""
    metadata = getattr(event, "custom_metadata", None)
    return isinstance(metadata, dict) and metadata.get(_STAMP) == _fingerprint(text)


def _current_outcome(context: Any) -> str:
    from hushh_mcp.one_adk.private_chat_state import read_private

    state = getattr(context, "state", None)
    turn = getattr(context, "invocation_id", None)
    if not turn or state is None or state.get("temp:one_execution_surface") != "typed_chat":
        return ""
    results: list[Any] = []
    for event in reversed(getattr(getattr(context, "session", None), "events", ()) or ()):
        if getattr(event, "invocation_id", None) != turn:
            break
        if getattr(event, "author", None) == "one":
            results.extend(reversed(event.get_function_responses() or ()))
    if answer := turn_outcome(reversed(results)):
        return answer
    frame = read_private(state.get, "held_task")
    if (
        isinstance(frame, dict)
        and frame.get("binding") == [state.get("hussh:user_id"), state.get("hussh:conversation_id")]
        and frame.get("turn") == turn
    ):
        return frame.get("outcome") or ""
    return ""


def _continuing(parts: Any) -> bool:
    return any(p.function_call and p.function_call.name not in _PRESENTATION for p in parts)


def project_answer(context: Any, response: Any) -> bool:
    """Withhold unsupported prose on partial chunks and project once on the final response."""
    content = response.content
    parts = [part for part in content.parts or () if not part.thought and part.text]
    if not parts or not (answer := _current_outcome(context)):
        return False
    for part in parts:
        part.text = ""
    if not response.partial and not _continuing(content.parts):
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
