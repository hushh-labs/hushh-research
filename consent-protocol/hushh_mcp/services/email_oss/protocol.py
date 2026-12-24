"""Request context, native-message projection, and graph authority middleware."""

from __future__ import annotations

import asyncio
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


# Appended to the system instruction for the turn's answer call. Reading stops
# before the deadline or the model-call cap so a busy mailbox still gets an
# answer from what was read instead of a bare failure.
ANSWER_RESERVE_NOTE = (
    "ANSWER NOW: reading has stopped for this turn so the remaining time goes to "
    "the answer. Write it from the mail already read. Say plainly what part of the "
    "request was not covered and offer to continue in the next message."
)


class _AccessMiddleware(AgentMiddleware):
    def __init__(
        self,
        context: EmailRuntimeContext,
        counts: dict[str, int],
        max_tool_calls: int,
        on_budget_spent: Callable[[], None] | None = None,
        *,
        max_model_calls: int | None = None,
        reading_window: Callable[[], float] | None = None,
        windowed_tools: frozenset[str] = frozenset(),
    ):
        self.context = context
        self.counts = counts
        self.max_tool_calls = max_tool_calls
        self.on_budget_spent = on_budget_spent
        # The last admitted model call always answers; Gmail reads stop when
        # the reading window (deadline minus answer reserve) closes.
        self.max_model_calls = max_model_calls
        self.reading_window = reading_window
        self.windowed_tools = windowed_tools

    def _spent(self) -> None:
        if self.on_budget_spent is not None:
            self.on_budget_spent()

    def _refuse(self, request):
        # Nothing runs, effects included. The refusal is a tool result so the
        # graph's next model call answers with partial coverage.
        self._spent()
        from langchain_core.messages import ToolMessage

        return ToolMessage(
            content=json.dumps(TOOL_BUDGET_SPENT),
            tool_call_id=request.tool_call["id"],
            name=request.tool_call["name"],
            status="error",
        )

    def _window(self) -> float | None:
        return None if self.reading_window is None else self.reading_window()

    async def abefore_model(self, state, runtime):
        await self.context.require_access()
        self.counts["model_calls"] += 1

    async def aafter_model(self, state, runtime):
        await self.context.require_access()

    async def awrap_model_call(self, request, handler):
        last_call = (
            self.max_model_calls is not None and self.counts["model_calls"] >= self.max_model_calls
        )
        window = self._window()
        if not last_call and (window is None or window > 0):
            return await handler(request)
        if self.counts["model_calls"] > 1:
            # The graph only reaches another model call after tool calls, so
            # reading was still in progress when the reserve stopped it.
            self._spent()
        from langchain_core.messages import SystemMessage

        system = request.system_message
        content = system.content if system is not None else ""
        if not isinstance(content, str):
            content = _text(content)
        overrides: dict[str, Any] = {
            "system_message": SystemMessage(
                content=f"{content}\n\n{ANSWER_RESERVE_NOTE}" if content else ANSWER_RESERVE_NOTE
            )
        }
        if last_call:
            # No model call remains to read a tool result, so this one answers.
            overrides["tool_choice"] = "none"
        return await handler(request.override(**overrides))

    async def awrap_tool_call(self, request, handler):
        await self.context.require_access()
        self.counts["tool_calls"] += 1
        if self.counts["tool_calls"] > self.max_tool_calls:
            return self._refuse(request)
        window = self._window() if request.tool_call["name"] in self.windowed_tools else None
        if window is None:
            result = await handler(request)
        elif window <= 0:
            return self._refuse(request)
        else:
            # Only Gmail reads are bounded: cancelling one discards a result,
            # while cancelling an effect would leave its outcome unknown.
            limit = asyncio.timeout(window)
            try:
                async with limit:
                    result = await handler(request)
            except TimeoutError:
                if not limit.expired():
                    raise
                return self._refuse(request)
        await self.context.require_access()
        return result
