# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""An agent turn names only the connected apps' tools it actually loads."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk import agent_tree, prompt_kernel, workspace_toolsets
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_CONNECTED_WORKSPACE_PROVIDERS,
    CalendarToolset,
    DriveToolset,
    GmailToolset,
    settle_pod_workspace_providers,
)

pytestmark = pytest.mark.asyncio


def _tool() -> dict[str, str]:
    return {"status": "ok"}


def _sandbox(monkeypatch: pytest.MonkeyPatch, states: dict[str, str], *, sandbox: bool = True):
    from hushh_mcp.services import pod_connector_credentials as creds

    for module in (workspace_toolsets, prompt_kernel):
        monkeypatch.setattr(module, "pod_mode", lambda: True)
        monkeypatch.setattr(module, "owner_cloud_agent", lambda: False)
    monkeypatch.setattr(workspace_toolsets, "private_pod_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "personal_sandbox_workspace_runtime", lambda: sandbox)
    monkeypatch.setattr(workspace_toolsets, "hosted_ace_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "one_mail_enabled", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "one_calendar_enabled", lambda: True)
    monkeypatch.setattr(prompt_kernel, "hosted_ace_runtime", lambda: True)
    monkeypatch.setattr(prompt_kernel, "connector_feature_enabled", lambda *args: True)
    monkeypatch.setattr(creds, "connector_states", lambda: states)
    monkeypatch.setattr(creds, "connector_account_credentials", lambda provider: ())
    monkeypatch.setattr("hushh_mcp.services.pod_hub_client.hub_base_url", lambda: "")


def _turn() -> SimpleNamespace:
    return SimpleNamespace(
        state={"temp:one_execution_surface": "typed_chat", "hussh:user_id": "owner"}
    )


async def test_without_gmail_the_instruction_never_names_a_gmail_tool(monkeypatch):
    _sandbox(monkeypatch, {"gmail": "absent", "calendar": "absent", "drive": "connected"})
    ctx = _turn()

    await settle_pod_workspace_providers(ctx)
    blocks = agent_tree.build_one_instruction_blocks(ctx, split_clock=True, is_pod_mode=True)

    assert ctx.state[STATE_CONNECTED_WORKSPACE_PROVIDERS] == ["drive"]
    assert await GmailToolset([_tool]).get_tools(ctx) == []
    assert "open_gmail_email_draft" not in blocks.context
    assert "gmail_search_mail" not in blocks.context
    assert "calendar_free_slots" not in blocks.context
    assert [t.name for t in await DriveToolset([_tool]).get_tools(ctx)] == ["_tool"]


async def test_a_connected_app_is_both_named_and_loaded(monkeypatch):
    _sandbox(monkeypatch, {"gmail": "connected", "calendar": "connected", "drive": "absent"})
    ctx = _turn()

    await settle_pod_workspace_providers(ctx)
    blocks = agent_tree.build_one_instruction_blocks(ctx, split_clock=True, is_pod_mode=True)

    assert ctx.state[STATE_CONNECTED_WORKSPACE_PROVIDERS] == ["calendar", "gmail"]
    assert "open_gmail_email_draft" in blocks.context
    assert await GmailToolset([_tool]).get_tools(ctx)
    assert await CalendarToolset([_tool]).get_tools(ctx)
    assert await DriveToolset([_tool]).get_tools(ctx) == []


async def test_a_list_the_caller_set_is_kept(monkeypatch):
    _sandbox(monkeypatch, {"gmail": "connected"})
    ctx = _turn()
    ctx.state[STATE_CONNECTED_WORKSPACE_PROVIDERS] = ["drive"]

    await settle_pod_workspace_providers(ctx)

    assert ctx.state[STATE_CONNECTED_WORKSPACE_PROVIDERS] == ["drive"]


async def test_an_agent_without_workspace_support_gets_an_empty_list(monkeypatch):
    _sandbox(monkeypatch, {"gmail": "connected"}, sandbox=False)
    ctx = _turn()

    await settle_pod_workspace_providers(ctx)

    assert ctx.state[STATE_CONNECTED_WORKSPACE_PROVIDERS] == []


async def test_outside_an_agent_the_toolsets_keep_deciding(monkeypatch):
    monkeypatch.setattr(workspace_toolsets, "pod_mode", lambda: False)
    ctx = _turn()

    await settle_pod_workspace_providers(ctx)

    assert STATE_CONNECTED_WORKSPACE_PROVIDERS not in ctx.state


def test_one_settles_connected_apps_before_its_instruction_is_built():
    import inspect

    source = inspect.getsource(agent_tree)
    hooks = source[source.index("before_agent_callback=[") :].split("]", 1)[0]
    assert "settle_pod_workspace_providers" in hooks
