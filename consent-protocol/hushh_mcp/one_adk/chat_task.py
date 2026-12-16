"""One isolated task. No chat runner, inherited grants, history or connector tools."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any, Literal

from google.adk.agents import LlmAgent
from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.services.pod_chat_task_journal import ChatId


class Answer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    outcome: Literal["answer", "unsupported"]
    text: str = Field(min_length=1, max_length=2000)
    source_message_ids: list[ChatId] = Field(max_length=6)


async def run_chat_task(
    *,
    owner_id: str,
    model: Any,
    request: str,
    excerpts: dict,
    scope: str,
    check: Callable[[], Awaitable[None]],
) -> Answer:
    from hushh_mcp.hushh_adk.turn import run_specialist_adk_turn
    from hushh_mcp.one_adk.agent_tree import _ONE_MANIFEST

    async def guard(callback_context, llm_request):
        await check()

    async def require_single_finish(callback_context, llm_response):
        parts = getattr(getattr(llm_response, "content", None), "parts", None) or []
        calls = [part.function_call.name for part in parts if part.function_call]
        if calls and calls != ["finish_task"]:
            raise ValueError("Unexpected task operation")

    async def allow_finish(tool, args, tool_context):
        await check()
        if tool.name != "finish_task":
            raise ValueError("Unexpected chat task tool")

    spec = next(child for child in _ONE_MANIFEST.subagents if child.id == "one_chat_task")
    agent = LlmAgent(
        name=spec.id,
        model=model,
        mode="task",
        instruction=spec.system_instruction,
        tools=[],
        output_schema=Answer,
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
        before_model_callback=guard,
        before_tool_callback=allow_finish,
        after_model_callback=require_single_finish,
    )
    turn = await run_specialist_adk_turn(
        agent=agent,
        app_name=spec.id,
        user_id=owner_id,
        consent_token="",
        message=json.dumps(dict(request=request, excerpts=excerpts, scope=scope)),
        max_llm_calls=2,
        total_timeout_s=55,
    )
    await check()
    answer = Answer.model_validate(turn.structured_output)
    ids = [m["message_id"] for m in excerpts["messages"]]
    cited = answer.source_message_ids
    if (
        not answer.text.strip()
        or (answer.outcome == "answer" and ids and not cited)
        or len(set(cited)) != len(cited)
        or any(ids.count(mid) != 1 for mid in cited)
    ):
        raise ValueError("Unverified task result")
    return answer


def receipt_text(event: Any, conversation_id: str) -> str:
    """Only the owner history endpoint renders presentation-only task receipts."""
    if event.content is not None or event.author != "one" or not event.custom_metadata:
        return ""
    data = event.custom_metadata.get("chat_task")
    if not isinstance(data, dict) or conversation_id not in (
        data.get("conversation_id"),
        data.get("child_conversation_id"),
    ):
        return ""
    if (
        event.id != f"task-{data.get('task_id')}-{data.get('revision')}"
        or event.invocation_id != event.id
    ):
        return ""
    if data.get("state") == "cancelled":
        return "Chat task stopped."
    if data.get("state") == "failed":
        return "One couldn’t finish the chat task."
    if data.get("state") != "completed" or data.get("verified") is not True:
        return ""
    scope = data.get("scope")
    if not isinstance(scope, str):
        return ""
    return {
        "read_chat": "Chat task finished. Open Chat tasks in the original chat to read the answer.",
        "save_note": "Private note saved. Open Chat tasks in the original chat to read it.",
        "create_task": "Personal task created. Open Chat tasks in the original chat for details.",
    }.get(scope, "")
