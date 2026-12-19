"""Request context, native-message projection, and graph authority middleware."""

from __future__ import annotations

import hashlib
import inspect
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from langchain.agents.middleware import AgentMiddleware


@dataclass(frozen=True)
class EmailRuntimeContext:
    user_id: str
    conversation_id: str
    timezone: str
    now_utc: datetime
    require_access: Callable[[], Awaitable[None]] = field(repr=False)
    consent_token: str = field(default="", repr=False)


async def _await(value: Any) -> Any:
    return await value if inspect.isawaitable(value) else value


def review_arguments_digest(arguments: dict[str, Any]) -> str:
    return hashlib.sha256(
        json.dumps(arguments, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    ).hexdigest()


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            (
                part.get("text", "")
                for part in content
                if isinstance(part, dict)
                and part.get("type") == "text"
                and isinstance(part.get("text"), str)
            )
        )
    return ""


# What the model is told when a turn's tool budget is spent. The model still
# owes the person an answer: a busy week can ask for more reads than one turn
# admits, and aborting the turn would discard everything already read.
TOOL_BUDGET_SPENT = {
    "status": "budget_spent",
    "code": "tool_budget_spent",
    "executed": False,
    "message": (
        "This turn's Gmail tool budget is spent and this call did not run. Answer now "
        "from what was already read, say what was not covered, and offer to continue "
        "in the next message."
    ),
}


class _AccessMiddleware(AgentMiddleware):
    def __init__(
        self,
        context: EmailRuntimeContext,
        counts: dict[str, int],
        max_tool_calls: int,
        on_budget_spent: Callable[[], None] | None = None,
    ):
        self.context = context
        self.counts = counts
        self.max_tool_calls = max_tool_calls
        self.on_budget_spent = on_budget_spent

    async def abefore_model(self, state, runtime):
        await self.context.require_access()
        self.counts["model_calls"] += 1

    async def aafter_model(self, state, runtime):
        await self.context.require_access()

    async def awrap_tool_call(self, request, handler):
        await self.context.require_access()
        self.counts["tool_calls"] += 1
        if self.counts["tool_calls"] > self.max_tool_calls:
            # Over budget: nothing runs, effects included. The refusal is a tool
            # result so the graph's next model call answers with partial coverage.
            if self.on_budget_spent is not None:
                self.on_budget_spent()
            from langchain_core.messages import ToolMessage

            return ToolMessage(
                content=json.dumps(TOOL_BUDGET_SPENT),
                tool_call_id=request.tool_call["id"],
                name=request.tool_call["name"],
                status="error",
            )
        result = await handler(request)
        await self.context.require_access()
        return result
