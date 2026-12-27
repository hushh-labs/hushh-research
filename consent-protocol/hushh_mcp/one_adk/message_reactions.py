"""Turn-local presentation tool for typed chat; no storage or action authority."""

from collections.abc import Callable
from typing import Any

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.follow_up_suggestions import ends_turn_after_answer_and_only_call
from hushh_mcp.services.agent_chat_reaction import (
    REACTION_EMOJIS,
    normalize_reaction,
)

REACTION_TOOL_NAME = "react_to_message"
_REACTION_SHOWN = "temp:message_reaction_shown"

REACTION_INSTRUCTION = """

MESSAGE REACTIONS (typed chat only)
After all needed tool results and your full answer, optionally end that response with
react_to_message alone or with suggest_follow_ups. Never mention it. Choose one allowed
emoji for their latest message in priority order.
1. Difficult or vulnerable news gets only 💛.
2. Any work or help request gets 👍 for receipt alone. Explain limits. A reaction
   never implies completion, permission or feasibility. Never endorse harm.
3. Match an obvious topic exactly.
4. Match humor, warmth, small wins or meaningful updates warmly or playfully.
Consider negation, quotes and sarcasm. Skip neutral remarks, ordinary questions and poor matches.
"""


def reaction_instruction(state_getter: Callable[..., Any] | None) -> str:
    if not callable(state_getter) or state_getter(STATE_EXECUTION_SURFACE) != "typed_chat":
        return ""
    return REACTION_INSTRUCTION + "\nAllowed emoji: " + " ".join(sorted(REACTION_EMOJIS))


def react_to_message(emoji: str, tool_context: ToolContext) -> dict[str, str]:
    """React to the latest message, ending only an already answered model step."""
    state = tool_context.state
    if state.get(STATE_EXECUTION_SURFACE) != "typed_chat" or state.get(_REACTION_SHOWN):
        return {"status": "ignored"}
    reaction = normalize_reaction({"emoji": emoji, "actor": "agent"})
    if reaction is None:
        return {"status": "ignored"}
    state[_REACTION_SHOWN] = True
    result = {"status": "shown", "emoji": reaction["emoji"]}
    if ends_turn_after_answer_and_only_call(tool_context, REACTION_TOOL_NAME):
        # ADK otherwise asks the model to summarize this metadata, adding a
        # model round after the answer is already visible. A reaction-first or
        # parallel real-tool call must still continue normally.
        tool_context.actions.skip_summarization = True
    # Joined input carries a server-owned client reference. The model never
    # supplies a message ID and cannot redirect a reaction to another bubble.
    for event in reversed(getattr(getattr(tool_context, "session", None), "events", []) or []):
        if event.author != "user":
            continue
        client_id = (event.custom_metadata or {}).get("clientMessageId")
        if isinstance(client_id, str) and client_id:
            result["clientMessageId"] = client_id
        break
    return result


def without_message_reactions(session: Any) -> Any:
    """Exclude reaction call/results from sealed history, preserving live ADK events."""
    events = []
    for event in session.events:
        updates = {}
        if event.content and event.content.parts:
            parts = [
                part
                for part in event.content.parts
                if not any(
                    getattr(getattr(part, kind, None), "name", None) == REACTION_TOOL_NAME
                    for kind in ("function_call", "function_response")
                )
            ]
            if len(parts) != len(event.content.parts):
                updates["content"] = (
                    event.content.model_copy(update={"parts": parts}) if parts else None
                )
        if _REACTION_SHOWN in event.actions.state_delta:
            updates["actions"] = event.actions.model_copy(
                update={
                    "state_delta": {
                        key: value
                        for key, value in event.actions.state_delta.items()
                        if key != _REACTION_SHOWN
                    }
                }
            )
        events.append(event.model_copy(update=updates) if updates else event)
    return session.model_copy(update={"events": events})
