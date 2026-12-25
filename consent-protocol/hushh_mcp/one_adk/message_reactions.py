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

MESSAGE REACTIONS (typed chat only): you may put exactly one emoji on the person's
latest message. Write your full answer first, then call react_to_message at the end of that
final response, alone or alongside suggest_follow_ups, never with any other tool call. If you
still need a tool to answer, use it first and react after its result. The reaction never
replaces your answer and is never mentioned in it.
React in this order:
- Difficult or vulnerable news: a heart (💛) only, nothing celebratory or playful.
- A request for work or help in any wording, such as "Summarize this", "Please make a plan"
  or "Can you explain this?": 👍, ahead of any topic emoji. It means received, not done,
  allowed or possible, so explain any limits in your answer. Never endorse a harmful request.
- Something with an obvious emoji (a place, food, plan or hobby): that specific emoji.
- Humor, warmth, a small win or a meaningful update: a warm or playful emoji that fits.
Otherwise skip it, as for neutral statements and ordinary questions. Consider negation,
quotation, sarcasm and meaning, and skip when no allowed emoji fits.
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
