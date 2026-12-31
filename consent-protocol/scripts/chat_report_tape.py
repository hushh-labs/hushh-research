"""A model's answers, kept once from a real run and played back without a model.

Recording wraps the real model. Playing back hands out the kept answers in order, so
everything after the model runs for real: tools, approval rules, cards and buttons.

Two things in an answer change from run to run and are kept as what they stand for:

- a day, as its distance from today, so a tape does not go out of date;
- a reference that One copied from a tool result, as where it was copied from.
"""

from __future__ import annotations

import contextvars
import json
import re
from collections.abc import AsyncGenerator, Callable
from datetime import date, timedelta
from typing import Any

from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types
from pydantic import PrivateAttr

_DAY = re.compile(r"\b20\d\d-\d\d-\d\d(?=\b|T)")
_KEPT_DAY = re.compile(r"\{day([+-]\d+)\}")
_NAME = re.compile(r'internal name is "([^"]+)"')
# Shorter values are words the owner might type, not references.
_REFERENCE = 12


class TapeEnded(RuntimeError):
    """The agent asked the model for more than the recorded turn did."""


class Turn:
    """The answers of one owner message, in order, for each agent that spoke."""

    def __init__(self, kept: dict[str, list[list[dict[str, Any]]]] | None = None) -> None:
        self.kept = kept if kept is not None else {}
        self.played: dict[str, int] = {}
        #: Why the tape no longer fits. The agent may recover from it, and the chat still misses.
        self.misfit = ""

    def refuse(self, why: str) -> TapeEnded:
        self.misfit = self.misfit or why
        return TapeEnded(why)

    def next(self, agent: str) -> list[dict[str, Any]]:
        at = self.played.get(agent, 0)
        answers = self.kept.get(agent, [])
        if at >= len(answers):
            raise self.refuse(f"{agent} asked the model {at + 1} times, not {len(answers)}")
        self.played[agent] = at + 1
        return answers[at]


TURN: contextvars.ContextVar[Turn] = contextvars.ContextVar("chat_report_turn")


def _walk(value: Any, change: Callable[[str], Any]) -> Any:
    if isinstance(value, dict):
        return {key: _walk(item, change) for key, item in value.items()}
    if isinstance(value, list):
        return [_walk(item, change) for item in value]
    return change(value) if isinstance(value, str) else value


def _keep_days(text: str, today: date) -> str:
    def distance(found: re.Match[str]) -> str:
        try:
            return f"{{day{(date.fromisoformat(found[0]) - today).days:+d}}}"
        except ValueError:
            return found[0]

    return _DAY.sub(distance, text)


def _put_days(text: str, today: date) -> str:
    return _KEPT_DAY.sub(lambda found: (today + timedelta(days=int(found[1]))).isoformat(), text)


def _results(request: LlmRequest) -> list[tuple[str, Any]]:
    """Every tool result the model was shown, oldest first."""
    return [
        (part.function_response.name or "", part.function_response.response)
        for content in request.contents or ()
        for part in content.parts or ()
        if part.function_response
    ]


def _find(value: Any, wanted: str) -> list[str | int] | None:
    """The path to this exact value."""
    if value == wanted:
        return []
    items = (
        value.items()
        if isinstance(value, dict)
        else enumerate(value)
        if isinstance(value, list)
        else ()
    )
    for key, item in items:
        if (path := _find(item, wanted)) is not None:
            return [key, *path]
    return None


def _keep(value: str, request: LlmRequest, today: date) -> Any:
    if len(value) >= _REFERENCE and " " not in value and not _DAY.search(value):
        shown = _results(request)
        for back, (tool, result) in enumerate(reversed(shown), 1):
            if (path := _find(result, value)) is not None:
                return {"$copied": [tool, back, path]}
    return _keep_days(value, today)


def _put(value: Any, request: LlmRequest, today: date) -> Any:
    if isinstance(value, dict) and set(value) == {"$copied"}:
        tool, back, path = value["$copied"]
        shown = _results(request)
        name, found = shown[-back] if back <= len(shown) else ("", None)
        if name != tool:
            raise TURN.get().refuse(f"{tool} no longer answers where One read it")
        try:
            for key in path:
                found = found[key]
        except (KeyError, IndexError, TypeError):
            raise TURN.get().refuse(f"{tool} no longer returns {path}") from None
        return found
    if isinstance(value, dict):
        return {key: _put(item, request, today) for key, item in value.items()}
    if isinstance(value, list):
        return [_put(item, request, today) for item in value]
    return _put_days(value, today) if isinstance(value, str) else value


class TapeModel(BaseLlm):
    """Records ``real`` when there is one, and plays the tape when there is none."""

    _real: Any = PrivateAttr()
    _today: date = PrivateAttr()

    def __init__(self, name: str, today: date, real: BaseLlm | None = None) -> None:
        super().__init__(model=name)
        self._real, self._today = real, today

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        turn = TURN.get()
        found = _NAME.search(str(llm_request.config.system_instruction or ""))
        agent = found[1] if found else "one"
        if self._real is None:
            parts = []
            for kept in turn.next(agent):
                if "call" in kept:
                    args = _put(kept["args"], llm_request, self._today)
                    call = types.FunctionCall(name=kept["call"], args=args)
                    parts.append(types.Part(function_call=call))
                else:
                    parts.append(types.Part(text=_put_days(kept["text"], self._today)))
            yield LlmResponse(content=types.Content(role="model", parts=parts))
            return
        answer: list[dict[str, Any]] = []
        async for response in self._real.generate_content_async(llm_request, stream=stream):
            for part in getattr(response.content, "parts", None) or ():
                if response.partial or part.thought:
                    continue
                if part.function_call:
                    args = json.loads(json.dumps(part.function_call.args or {}))
                    kept = _walk(args, lambda text: _keep(text, llm_request, self._today))
                    answer.append({"call": part.function_call.name, "args": kept})
                elif part.text:
                    answer.append({"text": _keep_days(part.text, self._today)})
            yield response
        # A call that was given up on part way said nothing the agent used.
        if answer:
            turn.kept.setdefault(agent, []).append(answer)
