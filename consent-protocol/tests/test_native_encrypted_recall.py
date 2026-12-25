# SPDX-License-Identifier: Apache-2.0
"""Trace user turns through native streaming, sealed pod recovery and ADK model input."""

import asyncio
import json
import re
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.models.llm_response import LlmResponse
from google.genai import types
from pydantic import PrivateAttr

from hushh_mcp.one_adk import queued_input
from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME, build_one_text_agent
from hushh_mcp.one_adk.chat_adk_app import build_chat_adk_app
from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.native_pod_chat import AdmittedNativePodTurn, run_native_pod_chat
from hushh_mcp.one_adk.pod_adk_session_repository import (
    PodAdkSessionProjection,
    PodAdkSessionRepository,
)
from hushh_mcp.one_adk.pod_chat_transport import mark_turn_stopping
from hushh_mcp.one_adk.turn_warmup import _WarmupLlm
from hushh_mcp.services.chat_key import ChatKeyMismatchError
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission
from tests.helpers.chat_keys import OTHER_CHAT_KEY, bound_request_chat_key

_OWNER, _POD, _CHAT = "recall-owner", "ha1_recall", "recall-chat"
_PROMPTS = (
    "QA A731. What is 7 plus 8? What is twice that? Answer both parts.",
    "QA B732. Give just the result of 12 times 12.",
    "QA C733. Describe twenty imaginary hiking trails in a short sentence each, numbered. Do not use tools or store memories.",
    "QA D734. Replace the previous task. What is 13 times 13? Give just the number. Do not use tools or store memories.",
    "QA E735. Describe a read-only browser task. Do not open anything.",
    "QA F736. Write one short numbered line each about sixty imaginary islands. No tools or memory changes.",
    "QA H738. Write one short numbered line each about one hundred imaginary space stations, with one word explaining what is unusual about each. No tools or memory changes.",
    "QA G737. Answer with only the number for 23 plus 25. No tools or memory changes.",
)
_CODES = [text.split()[1].rstrip(".") for text in _PROMPTS]


def _markers(contents):
    return [
        code
        for item in contents
        if item and item.role == "user"
        for part in item.parts or []
        for code in re.findall(r"QA ([A-H]73[1-8])\.", part.text or "")
    ]


class _Capture(_WarmupLlm):
    """Inspect requests only. Never supply a recall answer."""

    observed: list[list[str]] = []
    _stop: asyncio.Event = PrivateAttr(default_factory=asyncio.Event)

    async def generate_content_async(self, llm_request, stream=False):
        self.calls += 1
        self.observed.append(_markers(llm_request.contents))
        # Match the earlier probe's reply sizes, including the long sixth turn.
        size = (8, 3, 353, 3, 131, 4437, 69, 2, 4, 4)[self.calls - 1]
        response = types.Content(role="model", parts=[types.Part(text="x" * size)])
        if self.calls in (3, 7):
            self._stop.clear()
            yield LlmResponse(content=response, partial=True)
            await asyncio.wait_for(self._stop.wait(), 3)
            run = queued_input.current_run()
            assert run and queued_input.registry.stop_requested(_OWNER, _CHAT, run.run_id)
        yield LlmResponse(content=response, partial=False, turn_complete=True)


async def test_native_recall_survives_stop_and_encrypted_reload(monkeypatch, tmp_path):
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_custody_mcp.custody_configurations", AsyncMock(return_value=[])
    )
    access = AsyncMock()
    owner = SimpleNamespace(
        owner=_OWNER,
        subject_id="",
        runtime_scope=nullcontext,
        require_access=access,
        _mcp_owner_admission=AsyncMock(return_value=False),
    )

    def reopen():
        log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"r" * 32, owner_id=_POD)
        projection = PodAdkSessionProjection(owner_id=_OWNER, hushh_id=_POD, log=log)
        owner.sessions = EncryptedAdkSessionService(
            repository=PodAdkSessionRepository(projection=projection, require_access=access)
        )
        return PodUpgradeAdmission(log_resolver=lambda: log)

    admission = reopen()
    model = _Capture(model="gemini-4-hydrogen")

    async def prepare():
        head = build_one_text_agent(
            model=model,
            allow_workspace_tools=True,
            include_thought_summaries=True,
            include_client_receipt_tools=False,
            memory_available=True,
        )
        return build_chat_adk_app(head, app_name=ONE_APP_NAME), None, AsyncMock()

    for index, text in enumerate(
        (*_PROMPTS, "What was the first code?", "List all codes in order.")
    ):
        if index == len(_PROMPTS):
            admission = reopen()
            with (
                bound_request_chat_key(_OWNER, OTHER_CHAT_KEY),
                pytest.raises(ChatKeyMismatchError),
            ):
                await owner.sessions.get_session(
                    app_name=ONE_APP_NAME, user_id=_OWNER, session_id=_CHAT
                )
            with bound_request_chat_key(_OWNER):
                restored = await owner.sessions.get_session(
                    app_name=ONE_APP_NAME, user_id=_OWNER, session_id=_CHAT
                )
                assert restored is not None
                assert _markers(event.content for event in restored.events) == _CODES, (
                    "sealed recovery"
                )
        state = {"hussh:user_id": _OWNER, "hussh:conversation_id": _CHAT}
        turn = AdmittedNativePodTurn(_CHAT, f"run-{index}", state, text)
        with bound_request_chat_key(_OWNER):
            frames = []
            async for frame in run_native_pod_chat(
                owner,
                turn,
                prepare=prepare,
                settle=AsyncMock(),
                admission=admission,
                incarnation="recall",
            ):
                frames.append(frame)
                if frame.startswith(b"data: ") and json.loads(frame[6:]).get("partial"):
                    assert queued_input.registry.request_stop(_OWNER, _CHAT) is not None
                    mark_turn_stopping(_OWNER, _CHAT)
                    model._stop.set()
        assert frames and frames[-1].startswith(b"event: done"), (index, frames[-1:])
        assert len(model.observed) == index + 1
        assert model.observed[-1] == _CODES[: index + 1], ("ADK model input", index)
