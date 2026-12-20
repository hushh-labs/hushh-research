"""A receipt question through the real private chat route, agent, stream and saved history.

Only the model and the owner's device are scripted.
"""

from __future__ import annotations

import asyncio

import pytest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from hushh_mcp.one_adk.native_receipt_context import NativeReceiptContext, resolve_native_receipt
from hushh_mcp.one_adk.receipt_client_tools import PRIVATE_RECEIPT_ANSWER
from tests import test_private_chat_always_starts as private_chat
from tests.test_native_receipt_context import PRIVATE_LABEL, _call, _offers, _result
from tests.test_private_chat_always_starts import (  # noqa: F401
    chat,
    hub_key,
    pod,
    pod_environment,
)
from tests.test_receipt_client_tools import QUERY

ANSWER = f"You paid {PRIVATE_LABEL}."


@pytest.fixture
def ask(chat, pod, monkeypatch):  # noqa: F811
    """Ask about receipts; the device answers each read the agent sends it."""
    prompts: list[str] = []

    async def generate(self, llm_request, stream=False):
        self.calls += 1
        prompts.append(str([item.model_dump(exclude_none=True) for item in llm_request.contents]))
        part = _call("read-1", QUERY) if self.calls == 1 else types.Part(text=ANSWER)
        yield LlmResponse(content=types.Content(role="model", parts=[part]), turn_complete=True)

    monkeypatch.setattr(private_chat._Model, "generate_content_async", generate)
    offer = NativeReceiptContext.offer

    def offer_and_answer(self, event):
        frame = offer(self, event)
        for asked in _offers(frame):
            asyncio.get_running_loop().call_soon(
                lambda asked=asked: resolve_native_receipt(
                    owner=self.owner,
                    thread=self.thread,
                    run=self.run,
                    request_id=asked["requestId"],
                    binding=self._binding,
                    result=_result(asked["request"]),
                )
            )
        return frame

    monkeypatch.setattr(NativeReceiptContext, "offer", offer_and_answer)
    post = pod["client"].post

    def send(thread: str, **fields) -> str:
        monkeypatch.setattr(
            pod["client"],
            "post",
            lambda url, **request: post(url, **{**request, "json": {**request["json"], **fields}}),
        )
        return chat(thread)

    send.prompts = prompts
    send.history = chat.history
    return send


def test_one_answers_from_the_saved_receipts_and_keeps_none_of_them(ask, pod):  # noqa: F811
    body = ask("chat-receipts", receiptContext=True)
    assert "event: receipt_context" in body
    assert "event: done" in body and "event: error" not in body
    # One saw the receipts for this answer only, and the app gets back just the answer.
    assert PRIVATE_LABEL not in ask.prompts[0]
    assert PRIVATE_LABEL in ask.prompts[1]
    assert ANSWER in body
    assert PRIVATE_LABEL not in body.replace(ANSWER, "")
    # The saved chat and a later turn in it hold neither the receipts nor the answer.
    saved = ask.history("chat-receipts")
    assert "search for a phone" in saved and PRIVATE_RECEIPT_ANSWER in saved
    assert PRIVATE_LABEL not in saved
    assert "event: done" in ask("chat-receipts", receiptContext=True)
    assert PRIVATE_LABEL not in ask.prompts[2]


def test_an_app_that_cannot_answer_is_never_asked(ask):
    body = ask("chat-older-app")
    assert "event: receipt_context" not in body
    assert PRIVATE_LABEL not in "".join(ask.prompts)
