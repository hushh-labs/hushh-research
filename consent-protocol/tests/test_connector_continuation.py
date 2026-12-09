"""Contract tests for typed connector continuation admission and hidden history projection."""

from __future__ import annotations

from types import SimpleNamespace

from google.adk.events import Event
from google.genai import types as genai_types

from hushh_mcp.one_adk.connector_continuation import (
    HIDDEN_CONTINUATION_STATE_PREFIX,
    STATE_CONNECTOR_CONTINUATION,
    admit_connector_continuation,
    hidden_continuation_invocations,
    record_hidden_continuation_turn,
)
from hushh_mcp.one_adk.history_projection import project_conversation_history


def _project_text_event(event: Event) -> tuple[str, dict | None]:
    parts = getattr(getattr(event, "content", None), "parts", None) or []
    text = "".join(str(getattr(part, "text", "") or "") for part in parts)
    return text, None


def test_admit_connector_continuation_validates_provider_and_hidden_flag() -> None:
    assert admit_connector_continuation(
        {"connectorContinuation": {"provider": "calendar", "hidden": True}}
    ) == {"provider": "calendar", "hidden": True}
    assert admit_connector_continuation(
        {"connectorContinuation": {"provider": "GMAIL", "hidden": True}}
    ) == {"provider": "gmail", "hidden": True}

    # Negative controls: unsupported provider, hidden=False, or malformed payload fail closed.
    assert (
        admit_connector_continuation(
            {"connectorContinuation": {"provider": "calendar", "hidden": False}}
        )
        is None
    )
    assert (
        admit_connector_continuation(
            {"connectorContinuation": {"provider": "unknown_connector", "hidden": True}}
        )
        is None
    )
    assert admit_connector_continuation({"connectorContinuation": "calendar"}) is None
    assert admit_connector_continuation({}) is None


def test_hidden_connector_continuation_omitted_on_reload_without_string_matching() -> None:
    state: dict[str, object] = {
        STATE_CONNECTOR_CONTINUATION: {"provider": "calendar", "hidden": True}
    }
    record_hidden_continuation_turn(SimpleNamespace(state=state, invocation_id="inv-resume-1"))
    assert state[f"{HIDDEN_CONTINUATION_STATE_PREFIX}inv-resume-1"] == "calendar"
    assert hidden_continuation_invocations(state) == {"inv-resume-1": "calendar"}

    events = [
        Event(
            id="e-user-1",
            invocation_id="inv-normal-1",
            author="user",
            content=genai_types.Content(
                role="user", parts=[genai_types.Part.from_text(text="Check my calendar tomorrow")]
            ),
        ),
        Event(
            id="e-one-1",
            invocation_id="inv-normal-1",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part.from_text(text="Connect Google Calendar below.")],
            ),
        ),
        Event(
            id="e-user-resume",
            invocation_id="inv-resume-1",
            author="user",
            content=genai_types.Content(
                role="user",
                parts=[genai_types.Part.from_text(text="Arbitrary synthetic continuation text")],
            ),
        ),
        Event(
            id="e-one-resume",
            invocation_id="inv-resume-1",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part.from_text(text="You have 2 meetings tomorrow.")],
            ),
        ),
    ]

    history = project_conversation_history(
        events,
        "conv-1",
        50,
        project_event=_project_text_event,
        session_state=state,
    )
    rendered = [(row["role"], row["content"]) for row in history["messages"]]
    assert rendered == [
        ("user", "Check my calendar tomorrow"),
        ("assistant", "Connect Google Calendar below."),
        ("assistant", "You have 2 meetings tomorrow."),
    ]
