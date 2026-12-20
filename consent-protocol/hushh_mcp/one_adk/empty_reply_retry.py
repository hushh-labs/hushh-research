"""Ask the model once more when a step came back empty or only with a refused read.

A model step can finish with no text and no tool call. When that happens before
anything else in the turn (no tool has run and no text was shown), asking again
cannot repeat an action, so One does it once. Any other empty step is left to
end the turn as unfinished, which the app reports plainly with Try again.

A step can also hold nothing but a device read with arguments the device would
refuse. Every failed reply on UAT on 2026-12-20 (6 of 190) was that. The read
never ran, so the model is told why and asked once for a corrected step.

Either way the new answer replaces the step in place, so One's own after-model
checks still validate it.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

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


@dataclass
class _Turn:
    model_calls: int = 0
    shown: bool = False
    retried: bool = False
    corrected: bool = False
    request: LlmRequest | None = None


def _replace_step(step: LlmResponse, answer: LlmResponse) -> None:
    """Put the new answer in the step. Returning it would skip One's own checks."""
    for field in answer.model_fields_set:
        setattr(step, field, getattr(answer, field))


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
        turn.request = llm_request
        return None

    async def after_model_callback(
        self, *, callback_context: CallbackContext, llm_response: LlmResponse
    ) -> LlmResponse | None:
        turn = self._turn(callback_context.invocation_id)
        if has_meaningful_content(llm_response):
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

    async def _correct_refused_read(
        self, callback_context: CallbackContext, turn: _Turn, llm_response: LlmResponse
    ) -> None:
        """Ask once for a corrected step; the refused one stands if that fails."""
        from hushh_mcp.one_adk.receipt_client_tools import refused_device_reads

        if llm_response.partial or turn.corrected or turn.request is None:
            return
        refused = refused_device_reads(callback_context.state, llm_response.content)
        if not refused:
            return
        turn.corrected = True
        note = "Your last step was not run.\n" + "\n".join(
            f"{name}: {reason}" for name, reason in refused
        )
        note += "\nSend a corrected step now, or answer without that tool."
        request = turn.request.model_copy(
            update={
                "contents": [
                    *turn.request.contents,
                    types.Content(role="user", parts=[types.Part(text=note)]),
                ]
            }
        )
        corrected = await self._ask_again(callback_context, request)
        answered = (
            corrected is not None
            and has_meaningful_content(corrected)
            and not refused_device_reads(callback_context.state, corrected.content)
        )
        logger.info(
            "one.refused_read_retry outcome=%s tools=%s",
            "answered" if answered else "refused",
            ",".join(sorted({name for name, _reason in refused})),
        )
        if answered and corrected is not None:
            _replace_step(llm_response, corrected)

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
