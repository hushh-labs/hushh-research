"""Close an earlier request whose reply never finished, in the outgoing request only.

A reply that the owner stops, or that a crash cuts off, leaves no saved model
answer. The next request then holds two owner messages in a row, and the model
answers both: on UAT (2026-12-20) "What is the capital of Peru?" was answered and
the list the owner had just stopped was written again. Stored history is untouched.
"""

from typing import Any

from google.genai import types

UNFINISHED_TURN_MARKER = (
    "[That reply ended before it was finished. The request above is closed. "
    "Answer only the next message, and return to the closed request only if it asks for that.]"
)


def _texts(content: Any) -> list[str]:
    return [
        text
        for part in getattr(content, "parts", None) or []
        if isinstance(text := getattr(part, "text", None), str)
        and text.strip()
        and not getattr(part, "thought", None)
    ]


def _has_tool_result(content: Any) -> bool:
    return any(
        getattr(part, "function_response", None) is not None
        for part in getattr(content, "parts", None) or []
    )


_SKIP_SUMMARIZATION_COMPLETED_TOOLS = frozenset(
    {"propose_location_action", "suggest_follow_ups", "offer_file_download", "react_to_message"}
)


def _is_completed_skip_summarization_event(event: Any) -> bool:
    actions = getattr(event, "actions", None)
    if getattr(actions, "skip_summarization", False):
        return True
    content = getattr(event, "content", None)
    for part in getattr(content, "parts", None) or []:
        response = getattr(part, "function_response", None)
        if (
            response is not None
            and getattr(response, "name", None) in _SKIP_SUMMARIZATION_COMPLETED_TOOLS
            # A file asked for before the answer is written leaves that answer to come.
            and (getattr(response, "response", None) or {}).get("status") != "ready"
        ):
            return True
    return False


def _messages_after_unfinished_turns(events: list[Any]) -> set[str]:
    """Return the owner messages that follow a turn with no saved answer.

    Messages queued into one running turn share its invocation, so they are never
    treated as a new turn. Completed ``skip_summarization`` turns (such as an
    inline Location proposal card) intentionally omit a trailing text event and
    must never be flagged as aborted/unfinished turns.
    """
    found: set[str] = set()
    current: str | None = None
    answered = True
    for event in events:
        if getattr(event, "partial", None):
            continue
        if _is_completed_skip_summarization_event(event):
            answered = True
            continue
        content = getattr(event, "content", None)
        texts = _texts(content)
        if not texts:
            continue
        if getattr(event, "author", None) != "user":
            answered = True
            continue
        if _has_tool_result(content):
            continue
        invocation = getattr(event, "invocation_id", None)
        if not answered and invocation != current:
            found.add(texts[0])
        current, answered = invocation, False
    return found


def close_unfinished_turns_before_model(callback_context: Any, llm_request: Any) -> None:
    """Put a model turn between an unfinished request and the owner's next message."""
    contents = getattr(llm_request, "contents", None)
    events = getattr(getattr(callback_context, "session", None), "events", None)
    if not isinstance(contents, list) or len(contents) < 2 or not events:
        return None
    following = _messages_after_unfinished_turns(list(events))
    if not following:
        return None
    closed: list[Any] = []
    for content in contents:
        if (
            closed
            and getattr(closed[-1], "role", None) == "user"
            and getattr(content, "role", None) == "user"
            and not _has_tool_result(content)
            and following.intersection(_texts(content))
        ):
            closed.append(
                types.Content(role="model", parts=[types.Part(text=UNFINISHED_TURN_MARKER)])
            )
        closed.append(content)
    llm_request.contents = closed
    return None
