"""Ask the model once more when a step was cut off, empty, or only a refused read.

A model step can finish with no text and no tool call. When that happens before
anything else in the turn (no tool has run and no text was shown), asking again
cannot repeat an action, so One does it once. Any other empty step is left to
end the turn as unfinished, which the app reports plainly with Try again.

A step can also hold nothing but a device read with arguments the device would
refuse. Every failed reply on UAT on 2026-12-20 (6 of 190) was that. The read
never ran, so the model is told why and asked once for a corrected step. Refused
again, it is asked a last time without those tools, so it answers another way.

The connection can also drop before any of the step arrives, which ended a UAT
answer on 2026-12-26 after its reads had worked. Nothing of that step was shown
or run, so it is asked once more, whatever ran before it.

One's own after-model checks validate the new answer in every case.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

import aiohttp
import httpx
from google.adk.agents.callback_context import CallbackContext
from google.adk.flows.llm_flows.core._finalizer import has_meaningful_content
from google.adk.flows.llm_flows.core._model_call import resolve_llm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.plugins.base_plugin import BasePlugin
from google.genai import types

logger = logging.getLogger(__name__)

# One plugin serves one turn; the bound only guards a misuse that shares it.
_MAX_TRACKED_INVOCATIONS = 32
_RETRYABLE_FINISH = frozenset({None, types.FinishReason.STOP})
# The Gemini client streams over aiohttp or httpx, depending on how the owner's key is held.
_DROPPED = (
    httpx.NetworkError,
    httpx.RemoteProtocolError,
    aiohttp.ClientOSError,
    aiohttp.ClientPayloadError,
    aiohttp.ServerDisconnectedError,
)


@dataclass
class _Turn:
    model_calls: int = 0
    shown: bool = False
    step_shown: bool = False
    reconnected: bool = False
    retried: bool = False
    corrected: bool = False
    request: LlmRequest | None = None


def _replace_step(step: LlmResponse, answer: LlmResponse) -> None:
    """Put the new answer in the step. Returning it would skip One's own checks."""
    for field in answer.model_fields_set:
        setattr(step, field, getattr(answer, field))


def _without_device_reads(config: types.GenerateContentConfig) -> types.GenerateContentConfig:
    from hushh_mcp.one_adk.receipt_client_tools import PRIVATE_DEVICE_READ_TOOLS

    tools = []
    for tool in config.tools or []:
        if isinstance(tool, types.Tool) and tool.function_declarations:
            kept = [
                d for d in tool.function_declarations if d.name not in PRIVATE_DEVICE_READ_TOOLS
            ]
            if not kept:
                continue
            tool = tool.model_copy(update={"function_declarations": kept})
        tools.append(tool)
    return config.model_copy(update={"tools": tools})


class EmptyReplyRetryPlugin(BasePlugin):
    def __init__(self) -> None:
        super().__init__(name="one_empty_reply_retry")
        self._turns: dict[str, _Turn] = {}

    def _turn(self, invocation_id: str) -> _Turn:
        turn = self._turns.get(invocation_id)
        if turn is None:
            if len(self._turns) >= _MAX_TRACKED_INVOCATIONS:
                self._turns.pop(next(iter(self._turns)))
            turn = self._turns[invocation_id] = _Turn()
        return turn

    async def before_model_callback(
        self, *, callback_context: CallbackContext, llm_request: LlmRequest
    ) -> LlmResponse | None:
        turn = self._turn(callback_context.invocation_id)
        turn.model_calls += 1
        turn.step_shown = False
        turn.request = llm_request
        return None

    async def after_model_callback(
        self, *, callback_context: CallbackContext, llm_response: LlmResponse
    ) -> LlmResponse | None:
        turn = self._turn(callback_context.invocation_id)
        if has_meaningful_content(llm_response):
            turn.step_shown = True
            await self._correct_refused_read(callback_context, turn, llm_response)
            turn.shown = True
            return None
        if (
            llm_response.partial
            or llm_response.error_code is not None
            or llm_response.finish_reason not in _RETRYABLE_FINISH
            # A tool has run or text was shown: asking again could repeat work.
            or turn.model_calls != 1
            or turn.shown
            or turn.retried
            or turn.request is None
        ):
            return None
        turn.retried = True
        retried = await self._ask_again(callback_context, turn.request)
        if retried is None or not has_meaningful_content(retried):
            logger.info("one.empty_reply_retry outcome=empty")
            return None
        logger.info("one.empty_reply_retry outcome=answered")
        turn.shown = True
        _replace_step(llm_response, retried)
        return None

    async def on_model_error_callback(
        self, *, callback_context: CallbackContext, llm_request: LlmRequest, error: Exception
    ) -> LlmResponse | None:
        turn = self._turn(callback_context.invocation_id)
        if not isinstance(error, _DROPPED) or turn.step_shown or turn.reconnected:
            return None
        turn.reconnected = True
        answer = await self._ask_again(callback_context, llm_request)
        answered = has_meaningful_content(answer)
        logger.info("one.dropped_step_retry outcome=%s", "answered" if answered else "failed")
        return answer if answered else None

    async def _correct_refused_read(
        self, callback_context: CallbackContext, turn: _Turn, llm_response: LlmResponse
    ) -> None:
        """Ask for a corrected step, then for one without device reads."""
        from hushh_mcp.one_adk.receipt_client_tools import refused_device_reads

        if llm_response.partial or turn.request is None:
            return
        refused = refused_device_reads(callback_context.state, llm_response.content)
        if not refused:
            return
        while True:
            last, turn.corrected = turn.corrected, True
            note = "Your last step was not run.\n" + "\n".join(
                f"{name}: {reason}" for name, reason in refused
            )
            note += (
                "\nThat tool is off for this answer. Use another tool, or answer in words "
                "and say plainly what you could not read."
                if last
                else "\nSend a corrected step now, or answer without that tool."
            )
            request = turn.request.model_copy(
                update={
                    "contents": [
                        *turn.request.contents,
                        types.Content(role="user", parts=[types.Part(text=note)]),
                    ]
                }
            )
            if last:
                request.config = _without_device_reads(request.config)
            corrected = await self._ask_again(callback_context, request)
            answered = (
                corrected is not None
                and has_meaningful_content(corrected)
                and not refused_device_reads(callback_context.state, corrected.content)
            )
            logger.info(
                "one.refused_read_retry outcome=%s last=%s tools=%s",
                "answered" if answered else "refused",
                last,
                ",".join(sorted({name for name, _reason in refused})),
            )
            if answered and corrected is not None:
                _replace_step(llm_response, corrected)
                return
            if last:
                return

    async def _ask_again(
        self, callback_context: CallbackContext, request: LlmRequest
    ) -> LlmResponse | None:
        try:
            llm = await resolve_llm(callback_context._invocation_context)
            final: LlmResponse | None = None
            async for response in llm.generate_content_async(request, stream=False):
                if not response.partial:
                    final = response
            return final
        except Exception as exc:  # noqa: BLE001 - the first empty answer stands
            logger.warning("one.empty_reply_retry outcome=failed err=%s", type(exc).__name__)
            return None


def empty_reply_retry_plugins() -> list[BasePlugin]:
    return [EmptyReplyRetryPlugin()]
