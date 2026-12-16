# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Assemble a synthetic native Chat request without invoking a provider or a tool."""

from __future__ import annotations

import asyncio
from contextvars import Context
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import cast
from uuid import uuid4
from zoneinfo import ZoneInfo

from google.adk.agents.run_config import RunConfig
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

from hushh_mcp.hushh_adk.telemetry import private_telemetry
from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel
from scripts.eval_one_first_tool import Case, load_cases

_INSTANT = datetime(2026, 1, 2, 3, tzinfo=UTC)
_ZONE = "America/Los_Angeles"


class _OfflineHead(ProviderAdkModel):
    async def generate_content_async(self, llm_request, stream=False):
        raise RuntimeError("Replay reached inference")
        yield


async def _deny_owner(_context):
    return False


async def _refuse_lookup(_owner, _bundle):
    raise RuntimeError("Replay attempted a consent lookup")


def _refuse_tool(tool, args, tool_context):
    raise RuntimeError("Replay attempted tool execution")


async def assemble_request(case: Case, *, model_name: str) -> LlmRequest:
    """Only accept the installed fixture. Never forward a caller's prompt or context."""
    if type(case) is not Case or model_name != "gemini-4-hydrogen":
        raise ValueError("Unsupported replay input")
    fixtures = load_cases()
    selected = next((item for item in fixtures if item.id == case.id), None)
    if len(fixtures) != 76 or selected is None or selected != case:
        raise ValueError("Unsupported replay case")
    # Drop ambient owner, connector, chat-key and live input queue bindings.
    return await asyncio.create_task(_assemble(selected, model_name), context=Context())


async def _assemble(case: Case, model_name: str) -> LlmRequest:
    from api.routes.one.pod_agent_chat import _trusted_turn_state
    from hushh_mcp.agents.calendar.read_projection import turn_clock
    from hushh_mcp.one_adk import agent_tree as tree
    from hushh_mcp.one_adk.chat_adk_app import build_native_visual_chat_app
    from hushh_mcp.one_adk.finance_accelerator_plugin import FinanceSemanticAcceleratorPlugin
    from hushh_mcp.one_adk.mcp_turn_scope import mcp_turn_scope
    from hushh_mcp.one_adk.native_chat_output import STATE_NATIVE_VISUAL_CHAT
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.one_adk.workspace_toolsets import STATE_CONNECTED_WORKSPACE_PROVIDERS

    identity = "synthetic-" + uuid4().hex
    thread = "replay-" + uuid4().hex
    owner = SimpleNamespace(
        owner=identity,
        claims={},
        authority=SimpleNamespace(environment="uat", local_token=lambda _: ""),
    )
    state, _ = _trusted_turn_state(
        thread,
        dict(
            timezone=_ZONE,
            screenContext={"screen": case.screen} if case.screen else {},
            emailDraftContract=2,
            calendarReviewContract=1,
            emailReadReceiptContract=2,
        ),
        # Match the context audit's tokenless state input. Never construct a live Pod session.
        cast(PodChatContext, owner),
    )
    state.update(
        {
            STATE_CONNECTED_WORKSPACE_PROVIDERS: ["calendar", "gmail", "drive"],
            STATE_NATIVE_VISUAL_CHAT: True,
            "temp:hussh:split_dynamic_context": True,
            "temp:hussh:turn_started_at": _INSTANT.timestamp(),
        }
    )
    captured: list[LlmRequest] = []

    def snapshot(callback_context, llm_request):
        clock = turn_clock(callback_context).strip()
        tails = [
            part.text
            for content in llm_request.contents
            for part in content.parts or []
            if part.text and part.text.startswith(tree._DYNAMIC_TURN_CONTEXT_MARKER)
        ]
        local_day = _INSTANT.astimezone(ZoneInfo(_ZONE)).date().isoformat()
        if captured or len(tails) != 1 or local_day not in clock or clock not in tails[0]:
            raise RuntimeError("Unexpected replay context")
        # Only declarative model inputs leave the runner, never the callable tools.
        captured.append(
            LlmRequest(
                model=llm_request.model,
                contents=[content.model_copy(deep=True) for content in llm_request.contents],
                config=llm_request.config.model_copy(deep=True),
            )
        )
        return LlmResponse(content=types.Content(role="model", parts=[types.Part(text="Offline")]))

    agent = tree.build_one_text_agent(
        model=_OfflineHead(provider="gemini", model=model_name, credential=""),
        allow_private_mcp=True,
        include_client_receipt_tools=False,
        include_thought_summaries=True,
        consent_bundle_lookup=_refuse_lookup,
    )
    app = build_native_visual_chat_app(
        agent,
        app_name=tree.ONE_APP_NAME,
        plugins=[FinanceSemanticAcceleratorPlugin(prefetchers={})],
    )
    callbacks = agent.before_model_callback
    if not isinstance(callbacks, list) or not callbacks:
        raise RuntimeError("Missing native request callbacks")
    agent.before_model_callback = [*callbacks, snapshot]
    agent.before_tool_callback = _refuse_tool
    sessions = InMemorySessionService()
    await sessions.create_session(app_name=app.name, user_id=identity, session_id=thread)
    async with (
        mcp_turn_scope(
            thread,
            owner_id=identity,
            vault_only=True,
            configurations=[],
            owner_admission=_deny_owner,
        ),
        Runner(app=app, session_service=sessions) as runner,
    ):
        async for _ in runner.run_async(
            user_id=identity,
            session_id=thread,
            state_delta=state,
            new_message=types.Content(role="user", parts=[types.Part(text=case.prompt)]),
            run_config=RunConfig(telemetry=private_telemetry()),
        ):
            pass
    if len(captured) != 1:
        raise RuntimeError("Expected exactly one replay request")
    return captured[0]
