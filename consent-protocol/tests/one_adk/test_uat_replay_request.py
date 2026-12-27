# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Offline verification of the installed request assembly boundary."""

import asyncio
import socket
from contextvars import ContextVar
from dataclasses import replace

import pytest

from hushh_mcp.one_adk import uat_replay_request as replay
from scripts.eval_one_first_tool import DEFAULT_MODEL, load_cases


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail("Unexpected external or private operation")

    monkeypatch.setattr(socket.socket, "connect", forbidden)
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("HUSSH_SANDBOX_PROFILE", "virgin_pool_v1")
    monkeypatch.setenv("HUSSH_ID", "synthetic")
    monkeypatch.setenv("HUSSH_LEASE_ID", "synthetic")
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    from google.adk.tools import FunctionTool

    from db import connection, db_client
    from hushh_mcp.one_adk import workspace_toolsets
    from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
    from hushh_mcp.one_adk.mcp_turn_scope import McpTurnResources

    monkeypatch.setattr(connection, "get_pool", forbidden)
    monkeypatch.setattr(db_client, "get_db", forbidden)
    monkeypatch.setattr(db_client, "get_db_engine", forbidden)
    monkeypatch.setattr(replay._OfflineHead, "generate_content_async", forbidden)
    monkeypatch.setattr(FunctionTool, "run_async", forbidden)
    monkeypatch.setattr(McpTurnResources, "acquire", forbidden)
    monkeypatch.setattr(workspace_toolsets, "_pod_provider_connected", forbidden)
    for name in ("create_session", "get_session", "append_event"):
        monkeypatch.setattr(EncryptedAdkSessionService, name, forbidden)


async def test_rejects_arbitrary_context_and_model():
    case = load_cases()[0]
    for other in (
        replace(case, prompt="untrusted"),
        replace(case, screen="injected"),
        replace(case, id="unknown"),
    ):
        with pytest.raises(ValueError):
            await replay.assemble_request(other, model_name=DEFAULT_MODEL)
    with pytest.raises(ValueError):
        await replay.assemble_request(case, model_name="other")


async def test_isolated_native_requests_have_fixed_clock_and_no_executable_tools(monkeypatch):
    from hushh_mcp.one_adk import agent_tree
    from hushh_mcp.one_adk.receipt_client_tools import RECEIPT_TOOL_NAMES

    ambient = ContextVar("ambient", default=None)
    seen = []
    create = replay.InMemorySessionService.create_session

    async def record(self, **kwargs):
        assert ambient.get() is None
        seen.append((kwargs["user_id"], kwargs["session_id"]))
        return await create(self, **kwargs)

    monkeypatch.setattr(replay.InMemorySessionService, "create_session", record)
    case = next(c for c in load_cases() if c.family == "finance")
    token = ambient.set("private")
    try:
        requests = await asyncio.gather(
            *(replay.assemble_request(case, model_name=DEFAULT_MODEL) for _ in range(2))
        )
        assert ambient.get() == "private"
    finally:
        ambient.reset(token)
    assert len(seen) == 2 and seen[0][0] != seen[1][0] and seen[0][1] != seen[1][1]
    for request in requests:
        assert request.model == DEFAULT_MODEL
        assert not request.tools_dict
        names = {d.name for tool in request.config.tools for d in tool.function_declarations or []}
        # A fresh replayed conversation declares the core set; families load on use.
        assert {"ask_email_agent", "get_current_time", "load_tools"} <= names
        assert "calendar_availability" not in names
        assert not names.intersection(RECEIPT_TOOL_NAMES)
        texts = [p.text for c in request.contents for p in c.parts if p.text]
        assert case.prompt in texts
        tails = [text for text in texts if text.startswith(agent_tree._DYNAMIC_TURN_CONTEXT_MARKER)]
        assert len(tails) == 1
        assert "America/Los_Angeles" in tails[0] and "2026-01-01" in tails[0]
        assert all(
            owner not in str(request.contents) and thread not in str(request.contents)
            for owner, thread in seen
        )


@pytest.mark.parametrize("count", [0, 2])
async def test_requires_exactly_one_capture(monkeypatch, count):
    run = replay.Runner.run_async

    async def wrong_count(self, **kwargs):
        for _ in range(count):
            async for event in run(self, **kwargs):
                yield event

    monkeypatch.setattr(replay.Runner, "run_async", wrong_count)
    with pytest.raises(RuntimeError, match="Expected exactly one|Unexpected replay context"):
        await replay.assemble_request(load_cases()[0], model_name=DEFAULT_MODEL)
