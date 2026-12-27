# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Comprehensive tests for modular ADK Agent Parity toolsets (Files, Chat, Connectors, Core Files, Tasks/Feed, Preferences)."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types as genai_types

from hushh_mcp.one_adk import (
    action_tools,
    agent_tree,
    connector_chat_tools,
    core_files_tools,
    files_tools,
    pod_chat_tools,
    preferences_tools,
    tasks_feed_tools,
)
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.files_agent import build_files_agent
from hushh_mcp.one_adk.owner_style import STATE_OWNER_STYLE, admit_owner_style
from hushh_mcp.one_adk.request_secrets import consume_request_secret, store_request_secret
from hushh_mcp.one_adk.skill_toolset import (
    EXPECTED_ONE_SKILL_NAMES,
    load_one_domain_skills,
)
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.one_adk.workspace_mcp_tools import WORKSPACE_CHAT_ADMISSION_STATE
from hushh_mcp.one_adk.workspace_toolsets import expand_declared_tool_names
from hushh_mcp.services.pod_files.chat_staging import (
    CHAT_STAGING_PARENT_ID,
    create_staged_attachment,
)
from hushh_mcp.services.pod_files.library import FilesLibrary
from hushh_mcp.services.pod_files.storage import FilesLocalStore


def _typed_ctx(
    *,
    owner: str = "owner_parity",
    conversation_id: str = "conv_main",
    surface: str = "typed_chat",
    extra_state: dict[str, Any] | None = None,
    screen_state: dict[str, Any] | None = None,
) -> SimpleNamespace:
    state: dict[str, Any] = {
        STATE_USER_ID: owner,
        STATE_EXECUTION_SURFACE: surface,
        WORKSPACE_CHAT_ADMISSION_STATE: True,
        "hussh:conversation_id": conversation_id,
        "hussh:consent_token": "tok_owner",
        "hussh:timezone": "America/Los_Angeles",
        "hussh:voice_context": {"screen": "chat", "screen_state": screen_state or {}},
    }
    if extra_state:
        state.update(extra_state)
    return SimpleNamespace(user_id=owner, state=state)


@pytest.fixture
def pod_files_lib(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> FilesLibrary:
    async def allow(*_args: Any, **_kwargs: Any) -> None:
        return None

    lib = FilesLibrary(
        owner="owner_parity",
        key=b"P" * 32,
        store=FilesLocalStore(str(tmp_path / "files")),
        check=allow,
    )

    @asynccontextmanager
    async def fake_op(**_kwargs: Any):
        yield lib

    monkeypatch.setattr(files_tools, "operation", fake_op)
    monkeypatch.setattr(files_tools, "require_files_access", allow)
    return lib


# ---------------------------------------------------------------------------
# 1. Files & Chat Attachments CRUD + Confirmation-Gated Trash + Undo
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_files_crud_edit_undo_trash_restore_and_chat_attachments(
    pod_files_lib: FilesLibrary,
) -> None:
    # Create code file (.py) via write_file and edit (replace + append)
    created = await files_tools.write_file(
        "script.py", "print('v1')\n", request_id="parity-py-0001"
    )
    assert created["status"] == "ok"
    file_id = created["file"]["id"]

    appended = await files_tools.edit_file(file_id, "print('v2')\n", mode="append")
    assert appended["status"] == "ok"
    assert appended["undoable"] is True
    assert (await files_tools.read_file(file_id))["untrusted_content"] == (
        "print('v1')\nprint('v2')\n"
    )

    replaced = await files_tools.edit_file("script.py", "print('v3')\n", mode="replace")
    assert replaced["status"] == "ok"
    assert (await files_tools.read_file(file_id))["untrusted_content"] == "print('v3')\n"

    # Undo restores v2, then v1 cleanly via versioned immutable chunks
    undone_once = await files_tools.undo_file_change(file_id)
    assert undone_once["status"] == "ok"
    assert (await files_tools.read_file(file_id))["untrusted_content"] == (
        "print('v1')\nprint('v2')\n"
    )
    undone_twice = await files_tools.undo_file_change(file_id)
    assert undone_twice["status"] == "ok"
    assert (await files_tools.read_file(file_id))["untrusted_content"] == "print('v1')\n"

    # Supports TypeScript / YAML / TOML / SQL / CSS / SH extensions and enforces 256 KB bound
    for ext in (".ts", ".tsx", ".yaml", ".toml", ".sql", ".css", ".sh", ".json", ".csv"):
        res = await files_tools.write_file(
            f"sample{ext}", f"// ok {ext}\n", request_id=f"parity-ext-{ext}"
        )
        assert res["status"] == "ok", f"Failed creating {ext}: {res}"

    oversize = await files_tools.edit_file(file_id, "x" * (256 * 1024 + 1))
    assert oversize["code"] == "FILES_WRITE_SIZE_LIMIT"
    bad_mode = await files_tools.edit_file(file_id, "x", mode="overwrite")  # type: ignore[arg-type]
    assert bad_mode["code"] == "FILES_OPERATION_UNSUPPORTED"

    # Confirmation-gated trash proposal does NOT trash file directly
    ctx = _typed_ctx()
    proposal = await files_tools.propose_file_trash(
        file_id, reason="Obsolete draft", tool_context=ctx
    )
    assert proposal["status"] == "confirmation_required"
    assert proposal["file_id"] == file_id
    assert proposal["confirm_label"] == "Move to trash"
    assert f"{STATE_PENDING_DIRECTIVE}:files_trash" in ctx.state
    assert (await pod_files_lib.stat(file_id))["state"] == "ready"

    # Applying without confirmed=True fails closed
    denied = await files_tools.apply_file_trash_proposal(
        file_id, proposal["revision"], confirmed=False
    )
    assert denied["code"] == "FILES_CONFIRMATION_REQUIRED"
    assert (await pod_files_lib.stat(file_id))["state"] == "ready"

    # Confirmed apply executes FilesLibrary.mutate(..., operation="trash", confirmed=True)
    trashed = await files_tools.apply_file_trash_proposal(
        file_id, proposal["revision"], confirmed=True
    )
    assert trashed["status"] == "ok"
    assert trashed["file"]["state"] == "trashed"

    # Restore brings trashed file back into ready state (by filename too)
    restored = await files_tools.restore_file("script.py")
    assert restored["status"] == "ok"
    assert restored["file"]["state"] == "ready"

    # Chat attachment promote and unpromote tools
    staged_bytes = b"col1,col2\n1,2\n"
    staged = await create_staged_attachment(
        pod_files_lib,
        name="chat-export.csv",
        mime_type="text/csv",
        size=len(staged_bytes),
        request_id="chat-att-parity-01",
        thread_id="thread-7",
    )
    await pod_files_lib.put_chunk(staged["id"], 0, staged_bytes)
    await pod_files_lib.complete(staged["id"])

    prom = await files_tools.promote_chat_attachment(staged["id"], thread_id="thread-7")
    assert prom["status"] == "ok"
    assert prom["promoted"] is True
    assert prom["file"]["parent"] == "root"

    unprom = await files_tools.unpromote_chat_attachment(staged["id"], thread_id="thread-7")
    assert unprom["status"] == "ok"
    assert unprom["promoted"] is False
    assert unprom["unpromoted"] is True
    assert unprom["file"]["parent"] == CHAT_STAGING_PARENT_ID
    assert unprom["file"]["state"] == "ready"
    assert (await files_tools.read_file(staged["id"]))["untrusted_content"] == "col1,col2\n1,2\n"


def test_files_agent_chat_vs_task_mode_tool_boundaries() -> None:
    manifest = agent_tree._load_product_agent_manifest("agent_files")
    task_agent = build_files_agent(manifest, model="gemini-2.5-flash", mode="task")
    chat_agent = build_files_agent(manifest, model="gemini-2.5-flash", mode="chat")

    task_tool_names = {getattr(t, "name", getattr(t, "__name__", "")) for t in task_agent.tools}
    chat_tool_names = {getattr(t, "name", getattr(t, "__name__", "")) for t in chat_agent.tools}

    assert task_tool_names == {
        "create_folder",
        "finish_task",
        "list_files",
        "read_file",
        "organize_file",
    }
    assert not (
        task_tool_names
        & {
            "write_file",
            "edit_file",
            "propose_file_trash",
            "restore_file",
            "undo_file_change",
            "promote_chat_attachment",
            "unpromote_chat_attachment",
        }
    )
    assert {
        "list_files",
        "search_files",
        "read_file",
        "write_file",
        "edit_file",
        "create_folder",
        "organize_file",
        "propose_file_trash",
        "restore_file",
        "undo_file_change",
        "promote_chat_attachment",
        "unpromote_chat_attachment",
    } == chat_tool_names


# ---------------------------------------------------------------------------
# 2. Pod Chat Management Toolset (Main Chat clear vs Secondary delete)
# ---------------------------------------------------------------------------


class _FakeSessionsService:
    def __init__(self, sessions: list[Session]) -> None:
        self._by_id = {s.id: s for s in sessions}

    async def list_sessions(self, *, app_name: str, user_id: str) -> Any:
        rows = [s for s in self._by_id.values() if s.app_name == app_name and s.user_id == user_id]
        return SimpleNamespace(sessions=rows)

    async def get_session(self, *, app_name: str, user_id: str, session_id: str) -> Session | None:
        s = self._by_id.get(session_id)
        if s is None or s.app_name != app_name or s.user_id != user_id:
            return None
        return s

    async def set_title(
        self, *, app_name: str, user_id: str, session_id: str, title: str
    ) -> Session | None:
        s = await self.get_session(app_name=app_name, user_id=user_id, session_id=session_id)
        if s is None:
            return None
        s.state["hussh:thread_title"] = title
        return s


@pytest.mark.asyncio
async def test_chat_management_toolset_gating_and_main_vs_secondary_operations(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_CHAT_TASKS_ENABLED", "1")
    toolset = pod_chat_tools.ChatManagementToolset()

    # Fails closed outside pod_mode
    monkeypatch.setattr(pod_chat_tools, "pod_mode", lambda: False)
    assert await toolset.get_tools() == []

    # Active in pod_mode typed_chat, blocked in scheduled_task
    monkeypatch.setattr(pod_chat_tools, "pod_mode", lambda: True)
    typed = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})
    assert {tool.name for tool in await toolset.get_tools(typed)} == {
        "list_chats",
        "search_chats",
        "rename_chat",
        "start_new_chat",
        "switch_chat",
        "propose_clear_or_delete_chat",
        "propose_chat_task",
    }
    assert "propose_chat_task" not in {tool.name for tool in await toolset.get_tools()}
    monkeypatch.setenv("ONE_CHAT_TASKS_ENABLED", "0")
    disabled = pod_chat_tools.ChatManagementToolset()
    assert "propose_chat_task" not in {tool.name for tool in await disabled.get_tools(typed)}
    assert (
        await toolset.get_tools(SimpleNamespace(state={STATE_EXECUTION_SURFACE: "scheduled_task"}))
        == []
    )

    main_session = Session(
        id="conv_main",
        app_name="hussh_one",
        user_id="owner_parity",
        state={"hussh:thread_title": "One", "hussh:is_main_chat": True},
        events=[
            Event(
                id="e1",
                invocation_id="turn-e1",
                author="user",
                content=genai_types.Content(
                    role="user", parts=[genai_types.Part(text="Check my morning brief")]
                ),
            )
        ],
        last_update_time=200.0,
    )
    sec_session = Session(
        id="conv_tax",
        app_name="hussh_one",
        user_id="owner_parity",
        state={"hussh:thread_title": "Tax Planning 2026", "hussh:is_main_chat": False},
        events=[
            Event(
                id="e2",
                invocation_id="turn-e2",
                author="user",
                content=genai_types.Content(
                    role="user", parts=[genai_types.Part(text="Review quarterly estimated taxes")]
                ),
            )
        ],
        last_update_time=150.0,
    )
    fake_sessions = _FakeSessionsService([main_session, sec_session])
    access = pod_chat_tools.PodChatSessionAccess(
        owner_id="owner_parity",
        sessions=fake_sessions,
        require_access=AsyncMock(),
        main_conversation_id="conv_main",
    )
    ctx = _typed_ctx(conversation_id="conv_main", extra_state={"temp:hussh:is_main_chat": True})

    with pod_chat_tools.pod_chat_session_scope(access):
        listed = await pod_chat_tools.list_chats(ctx, limit=10)
        assert listed["status"] == "ok"
        assert [c["conversation_id"] for c in listed["chats"]] == ["conv_main", "conv_tax"]
        assert listed["chats"][0]["is_main_chat"] is True
        assert listed["chats"][1]["is_main_chat"] is False

        found = await pod_chat_tools.search_chats("estimated taxes", ctx, limit=5)
        assert found["status"] == "ok"
        assert [m["conversation_id"] for m in found["matches"]] == ["conv_tax"]
        assert "estimated taxes" in found["matches"][0]["excerpt"]

        # Main Chat rename is protected; secondary rename returns a prior title without an undo token
        main_rename = await pod_chat_tools.rename_chat("conv_main", "Other", ctx)
        assert main_rename["status"] == "blocked"
        assert main_rename["code"] == "MAIN_CHAT_RENAME_PROTECTED"

        renamed = await pod_chat_tools.rename_chat("conv_tax", "2026 CPA Prep", ctx)
        assert renamed["status"] == "ok"
        assert renamed["title"] == "2026 CPA Prep"
        assert renamed["previous_title"] == "Tax Planning 2026"
        assert renamed["undoable"] is False
        assert renamed["directive"]["payload"]["undoable"] is False

        # A display name, even with stale Main hints, cannot change the target.
        assert (await pod_chat_tools.rename_chat("conv_tax", "  oNe ", ctx))["status"] == "ok"
        collision = await pod_chat_tools.search_chats("one", ctx)
        assert {hit["conversation_id"]: hit["is_main_chat"] for hit in collision["matches"]} == {
            "conv_main": True,
            "conv_tax": False,
        }
        assert (await pod_chat_tools.rename_chat("conv_tax", "One", ctx))["status"] == "ok"

        # Switch & start_new_chat emit typed client directives
        switched = await pod_chat_tools.switch_chat("conv_tax", ctx)
        assert switched["status"] == "ok"
        assert switched["route"] == "/one?conversation=conv_tax"
        assert (
            ctx.state[f"{STATE_PENDING_DIRECTIVE}:chat_switch"]["payload"]["type"] == "chat.switch"
        )

        started = await pod_chat_tools.start_new_chat(ctx, title="Q1 Roadmap")
        assert started["status"] == "ok"
        assert started["title"] == "Q1 Roadmap"
        assert ctx.state[f"{STATE_PENDING_DIRECTIVE}:chat_new"]["payload"]["type"] == "chat.new"

        # Confirmation-gated clear vs delete distinguishes Main Chat vs secondary
        main_prop = await pod_chat_tools.propose_clear_or_delete_chat(
            "conv_main", ctx, mode="delete", reason="Start fresh"
        )
        assert main_prop["status"] == "confirmation_required"
        assert main_prop["is_main_chat"] is True
        assert main_prop["mode"] == "clear"
        assert main_prop["main_chat_preserved"] is True
        assert main_prop["confirm_label"] == "Clear Main Chat"

        sec_prop = await pod_chat_tools.propose_clear_or_delete_chat(
            "conv_tax", ctx, mode="delete", reason="Done with taxes"
        )
        assert sec_prop["status"] == "confirmation_required"
        assert sec_prop["is_main_chat"] is False
        assert sec_prop["mode"] == "delete"
        assert sec_prop["confirm_label"] == "Delete conversation"

    legacy = Session(
        id="old", app_name="hussh_one", user_id="owner_parity", state={"hussh:thread_title": "One"}
    )
    stale = _typed_ctx(conversation_id="conv_tax", extra_state={"temp:hussh:is_main_chat": True})
    with pod_chat_tools.pod_chat_session_scope(
        pod_chat_tools.PodChatSessionAccess(
            owner_id="owner_parity",
            sessions=_FakeSessionsService([legacy, sec_session]),
            require_access=AsyncMock(),
        )
    ):
        assert (await pod_chat_tools.switch_chat("conv_tax", stale))["is_main_chat"] is False
        assert (await pod_chat_tools.rename_chat("old", "Changed", stale))["status"] == "blocked"
        assert (await pod_chat_tools.propose_clear_or_delete_chat("old", stale))[
            "status"
        ] == "blocked"
        assert legacy.state == {"hussh:thread_title": "One"}
    assert (await pod_chat_tools.propose_clear_or_delete_chat("conv_tax", ctx))[
        "status"
    ] == "unavailable"


# ---------------------------------------------------------------------------
# 3. Connectors Parity (sync_now + confirmation-gated disconnect/remove_account)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_manage_connector_sync_now_and_confirmation_gated_disconnect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(connector_chat_tools, "pod_mode", lambda: False)
    monkeypatch.setattr(
        connector_chat_tools, "validate_first_party_owner_token", AsyncMock(return_value=True)
    )

    connected_ctx = _typed_ctx(screen_state={"plaid_connected": True, "plaid_institution_count": 2})
    sync_res = await connector_chat_tools.manage_connector(
        "plaid", connected_ctx, operation="sync_now"
    )
    assert sync_res["status"] == "sync_triggered"
    assert sync_res["sync_triggered"] is True
    assert sync_res["reversible"] is True
    assert f"{STATE_PENDING_DIRECTIVE}:connector_sync" in connected_ctx.state

    # Disconnected provider cannot fake sync_now
    disc_ctx = _typed_ctx(screen_state={"plaid_connected": False})
    sync_disc = await connector_chat_tools.manage_connector("plaid", disc_ctx, operation="sync_now")
    assert sync_disc["status"] == "connect_required"
    assert sync_disc["sync_triggered"] is False

    # Confirmation-gated disconnect and remove_account never disconnect silently
    disc_prop = await connector_chat_tools.manage_connector(
        "plaid", connected_ctx, operation="disconnect", reason="Switching banks"
    )
    assert disc_prop["status"] == "confirmation_required"
    assert disc_prop["disconnected"] is False
    assert disc_prop["confirm_label"] == "Disconnect Plaid"
    assert f"{STATE_PENDING_DIRECTIVE}:connector_disconnect" in connected_ctx.state

    rm_prop = await connector_chat_tools.manage_connector(
        "plaid",
        connected_ctx,
        operation="remove_account",
        account_id="Chase Checking",
        reason="Closed account",
    )
    assert rm_prop["status"] == "confirmation_required"
    assert rm_prop["disconnected"] is False
    assert rm_prop["account_id"] == "Chase Checking"
    assert rm_prop["confirm_label"] == "Remove Plaid account"

    not_conn = await connector_chat_tools.manage_connector(
        "plaid", disc_ctx, operation="disconnect"
    )
    assert not_conn["status"] == "not_connected"
    assert not_conn["disconnected"] is False


# ---------------------------------------------------------------------------
# 4. Core Files Read, Confirmation-Gated Edit, & Tier 3 Cache Invalidation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_core_files_read_propose_apply_and_tier3_cache_invalidation() -> None:
    owner = "owner_core_test"
    core_files_tools.clear_owner_core_files_state(owner)
    packet = (
        "# Memory\n\n## Facts\n- Prefers morning workouts.\n\n"
        "## Identity (identity.md)\n# Identity\n- Role / focus: Founder\n\n"
        "Recent activity in One today:\n09:00 Opened Files\n"
    )
    pkm_ref = store_request_secret(packet, preserve_whitespace=True)
    style_ref = admit_owner_style(
        {"communicationPreferences": {"tone": "executive", "length": "short", "agent_name": "One"}},
        owner_admitted=True,
    )
    try:
        ctx = _typed_ctx(
            owner=owner,
            extra_state={
                agent_tree.STATE_PKM_CONTEXT: pkm_ref,
                STATE_OWNER_STYLE: style_ref,
            },
        )
        mem = await core_files_tools.read_core_file("memory", ctx)
        assert mem["status"] == "ok"
        assert mem["file_name"] == "memory.md"
        assert "Prefers morning workouts" in mem["untrusted_content"]
        assert "Opened Files" not in mem["untrusted_content"]
        assert mem["editable_via_proposal"] is False
        later = await core_files_tools.read_core_file("memory", _typed_ctx(owner=owner))
        assert later["source"] == "default_template"
        assert "Prefers morning workouts" not in later["untrusted_content"]

        ident = await core_files_tools.read_core_file("identity", ctx)
        assert ident["file_name"] == "identity.md"
        assert "Founder" in ident["untrusted_content"]

        soul = await core_files_tools.read_core_file("soul", ctx)
        assert soul["file_name"] == "soul.md"
        assert "Executive" in soul["untrusted_content"]

        style = await core_files_tools.read_core_file("style", ctx)
        assert style["file_name"] == "style.md"
        assert "Short" in style["untrusted_content"]

        # memory.md cannot be edited via propose_core_file_edit
        mem_refused = await core_files_tools.propose_core_file_edit(
            "memory",  # type: ignore[arg-type]
            "# Memory\noverwrite",
            "try overwrite",
            ctx,
        )
        assert mem_refused["status"] == "blocked"
        assert mem_refused["code"] == "CORE_FILE_MEMORY_USE_ADD_TO_PKM"

        # Secret spans are blocked (constructed dynamically so static secret scanners stay clean)
        synthetic_secret = "API key: " + "sk-" + ("a" * 24)
        secret_refused = await core_files_tools.propose_core_file_edit(
            "soul", synthetic_secret, "bad secret", ctx
        )
        assert secret_refused["status"] == "blocked"
        assert secret_refused["code"] == "CORE_FILE_SECRET_REFUSED"

        # Confirmation-gated proposal does not modify cache or Tier 3 tail yet
        v_before = core_files_tools.get_core_files_cache_version(owner)
        prop = await core_files_tools.propose_core_file_edit(
            "soul",
            "# Soul\n\n## Persona\nCalm, high-leverage executive partner.",
            "Refine executive persona",
            ctx,
        )
        assert prop["status"] == "confirmation_required"
        assert prop["applied"] is False
        assert f"{STATE_PENDING_DIRECTIVE}:core_file_edit" in ctx.state
        assert core_files_tools.get_core_files_cache_version(owner) == v_before

        # Tier 0 static prefix stays immutable before and after apply
        static_before, _, tail_before = agent_tree._compose_one_instruction_parts(
            ctx, split_clock=True
        )
        assert "Calm, high-leverage executive partner." not in tail_before

        # Unconfirmed apply fails closed
        assert (
            core_files_tools.apply_core_file_edit_proposal(
                owner, "soul", prop["content_or_patch"], confirmed=False
            )["code"]
            == "CORE_FILE_CONFIRMATION_REQUIRED"
        )

        # Confirmed apply invalidates Tier 3 Core Files cache + invocation instruction cache
        agent_tree._INVOCATION_INSTRUCTION_CACHE[(1, "inv-stale", False)] = "stale"
        applied = core_files_tools.apply_core_file_edit_proposal(
            owner, "soul", prop["content_or_patch"], confirmed=True
        )
        assert applied["status"] == "ok"
        assert applied["cache_invalidated"] is True
        assert applied["cache_version"] == v_before + 1
        assert len(agent_tree._INVOCATION_INSTRUCTION_CACHE) == 0

        static_after, _, tail_after = agent_tree._compose_one_instruction_parts(
            ctx, split_clock=True
        )
        assert static_after == static_before
        assert "Calm, high-leverage executive partner." in tail_after
        fresh_soul = await core_files_tools.read_core_file("soul", ctx)
        assert fresh_soul["source"] == "cached_override"
        assert "Calm, high-leverage executive partner." in fresh_soul["untrusted_content"]
    finally:
        core_files_tools.clear_owner_core_files_state(owner)
        consume_request_secret(pkm_ref)
        consume_request_secret(style_ref)


# ---------------------------------------------------------------------------
# 5. Tasks & Feed Toolset
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_tasks_and_feed_toolset_crud_confirmation_and_feed_dismiss(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    toolset = tasks_feed_tools.TasksAndFeedToolset()
    monkeypatch.setattr(tasks_feed_tools, "pod_mode", lambda: False)
    assert await toolset.get_tools() == []
    monkeypatch.setattr(tasks_feed_tools, "pod_mode", lambda: True)
    assert (
        len(await toolset.get_tools(SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})))
        == 7
    )

    store = tasks_feed_tools.InMemoryPodTasksStore()

    class _FakeFeedPort:
        def __init__(self) -> None:
            self.items = [
                {
                    "id": 101,
                    "source_domain": "consent",
                    "event_type": "grant_approved",
                    "actor_label": "Manish",
                    "read_at": None,
                    "created_at": "2026-12-12T10:00:00Z",
                },
                {
                    "id": 102,
                    "source_domain": "kai",
                    "event_type": "portfolio_updated",
                    "actor_label": "Finance",
                    "read_at": "2026-12-12T09:00:00Z",
                    "created_at": "2026-12-12T08:00:00Z",
                },
            ]

        async def list_feed(self, owner_id: str, *, limit: int = 20) -> dict[str, Any]:
            del owner_id
            return {"items": self.items[:limit], "unread_count": 1}

        async def dismiss(self, owner_id: str, *, item_id: int) -> dict[str, Any]:
            del owner_id
            before = len(self.items)
            self.items = [item for item in self.items if item["id"] != item_id]
            return {
                "dismissed": len(self.items) < before,
                "dismissal_token": "tok_undo_101" if len(self.items) < before else "",
            }

    ctx = _typed_ctx()
    with tasks_feed_tools.pod_tasks_feed_scope(tasks_port=store, feed_port=_FakeFeedPort()):
        created = await tasks_feed_tools.create_task(
            "Prepare board memo",
            ctx,
            due_at="2026-12-15T17:00:00Z",
            priority="high",
        )
        assert created["status"] == "ok"
        task_id = created["task"]["task_id"]
        assert created["undoable"] is True

        listed_open = await tasks_feed_tools.list_tasks(ctx, status="open")
        assert [t["task_id"] for t in listed_open["tasks"]] == [task_id]

        completed = await tasks_feed_tools.complete_task(task_id, ctx, completed=True)
        assert completed["status"] == "ok"
        assert completed["completed"] is True
        assert completed["previous_completed"] is False
        assert (await tasks_feed_tools.list_tasks(ctx, status="open"))["tasks"] == []
        assert len((await tasks_feed_tools.list_tasks(ctx, status="completed"))["tasks"]) == 1

        # Confirmation-gated remove never deletes directly
        rm_prop = await tasks_feed_tools.propose_remove_task(task_id, ctx, reason="Done")
        assert rm_prop["status"] == "confirmation_required"
        assert rm_prop["removed"] is False
        assert (await store.get_task("owner_parity", task_id)) is not None

        assert (
            await tasks_feed_tools.apply_remove_task_proposal(
                "owner_parity", task_id, confirmed=False
            )
        )["code"] == "TASK_CONFIRMATION_REQUIRED"
        rm_done = await tasks_feed_tools.apply_remove_task_proposal(
            "owner_parity", task_id, confirmed=True
        )
        assert rm_done["status"] == "ok"
        assert (await store.get_task("owner_parity", task_id)) is None

        # Feed list + filter + reversible dismiss
        unread_feed = await tasks_feed_tools.list_feed_activity(ctx, unread_only=True)
        assert unread_feed["status"] == "ok"
        assert [row["id"] for row in unread_feed["items"]] == [101]

        dismissed = await tasks_feed_tools.dismiss_feed_item("101", ctx)
        assert dismissed["status"] == "ok"
        assert dismissed["dismissed"] is True
        assert dismissed["dismissal_token"] == "tok_undo_101"
        assert dismissed["undoable"] is True
        # Already done on the server: no confirmation card follows.
        assert f"{STATE_PENDING_DIRECTIVE}:feed_dismiss" not in ctx.state


# ---------------------------------------------------------------------------
# 6. Direct Reversible Preferences Toolset & Action Tools Re-Exports
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_preferences_toolset_undo_receipts_and_action_tools_reexports() -> None:
    # Verify action_tools re-exports all 6 preference tools
    for fn_name in (
        "set_theme",
        "set_accent_color",
        "set_agent_name",
        "set_reasoning_trace",
        "set_queue_while_replying",
        "check_or_enable_notifications",
    ):
        assert hasattr(action_tools, fn_name)

    ctx = _typed_ctx(
        screen_state={
            "theme": "light",
            "accent": "blue",
            "reasoning_trace_enabled": False,
            "notifications_enabled": False,
            "notifications_permission": "default",
        }
    )

    theme_res = await preferences_tools.set_theme("dark", ctx)
    assert theme_res["status"] == "ok"
    assert theme_res["theme"] == "dark"
    assert theme_res["undo_receipt"]["previous_value"] == "light"
    assert ctx.state[f"{STATE_PENDING_DIRECTIVE}:pref_theme"]["payload"]["slots"] == {
        "theme": "dark"
    }

    bad_theme = await preferences_tools.set_theme("neon", ctx)  # type: ignore[arg-type]
    assert bad_theme["status"] == "invalid_argument"

    accent_res = await preferences_tools.set_accent_color("gold", ctx)
    assert accent_res["status"] == "ok"
    assert accent_res["accent"] == "gold"
    assert accent_res["undo_receipt"]["previous_value"] == "blue"

    v_before = core_files_tools.get_core_files_cache_version("owner_parity")
    name_res = await preferences_tools.set_agent_name("Atlas", ctx)
    assert name_res["status"] == "ok"
    assert name_res["agent_name"] == "Atlas"
    assert name_res["undo_receipt"]["previous_value"] == "One"
    assert core_files_tools.get_core_files_cache_version("owner_parity") == v_before + 1

    trace_res = await preferences_tools.set_reasoning_trace(True, ctx)
    assert trace_res["status"] == "ok"
    assert trace_res["enabled"] is True
    assert trace_res["undo_receipt"]["previous_value"] is False

    # Queueing is off by default: asking One to turn it on stages one reversible
    # client action, and its Undo restores the previous value.
    queue_res = await preferences_tools.set_queue_while_replying(True, ctx)
    assert queue_res["status"] == "ok"
    assert queue_res["enabled"] is True
    assert queue_res["undo_receipt"]["previous_value"] is False
    assert queue_res["undo_receipt"]["undo_slots"] == {"enabled": False}
    queue_directive = ctx.state[f"{STATE_PENDING_DIRECTIVE}:pref_queue_while_replying"]
    assert queue_directive["payload"]["actionId"] == "preferences.set_queue_while_replying"
    assert queue_directive["payload"]["slots"] == {"enabled": True}
    bad_queue = await preferences_tools.set_queue_while_replying("yes", ctx)  # type: ignore[arg-type]
    assert bad_queue["status"] == "invalid_argument"
    queued_on_ctx = _typed_ctx(screen_state={"queue_while_replying_enabled": True})
    queue_off = await preferences_tools.set_queue_while_replying(False, queued_on_ctx)
    assert queue_off["undo_receipt"]["previous_value"] is True

    notif_check = await preferences_tools.check_or_enable_notifications(ctx, enable=False)
    assert notif_check["status"] == "ok"
    assert notif_check["enabled"] is False
    assert notif_check["can_prompt"] is True

    notif_enable = await preferences_tools.check_or_enable_notifications(ctx, enable=True)
    assert notif_enable["status"] == "action_required"
    assert notif_enable["trusted_activation_required"] is True
    assert (
        ctx.state[f"{STATE_PENDING_DIRECTIVE}:pref_notifications"]["payload"][
            "trustedActivationRequired"
        ]
        is True
    )

    denied_ctx = _typed_ctx(screen_state={"notifications_permission": "denied"})
    notif_denied = await preferences_tools.check_or_enable_notifications(denied_ctx, enable=True)
    assert notif_denied["status"] == "manual_only"


# ---------------------------------------------------------------------------
# 7. Root Pod Roster Wiring, 15 L2 Skills, & Zero Prohibited Terminology
# ---------------------------------------------------------------------------


def test_pod_root_roster_wires_all_new_toolsets_and_15_clean_skills(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(agent_tree, "pod_mode", lambda: True)
    monkeypatch.setenv("POD_FILES_ENABLED", "true")
    roster = agent_tree._one_roster_tools(
        specialist_model="gemini-2.5-flash",
        allow_workspace_tools=False,
        allow_private_mcp=True,
        allow_receipt_tools=False,
        allow_planning_review=True,
    )
    tool_names = expand_declared_tool_names(roster)
    expected_new_tools = {
        "list_chats",
        "search_chats",
        "rename_chat",
        "switch_chat",
        "start_new_chat",
        "propose_clear_or_delete_chat",
        "read_core_file",
        "propose_core_file_edit",
        "list_tasks",
        "create_task",
        "complete_task",
        "reschedule_task",
        "propose_remove_task",
        "list_feed_activity",
        "dismiss_feed_item",
        "set_theme",
        "set_accent_color",
        "set_agent_name",
        "set_reasoning_trace",
        "set_queue_while_replying",
        "check_or_enable_notifications",
        "manage_connector",
        "files",
    }
    assert expected_new_tools <= tool_names

    skills = load_one_domain_skills()
    assert tuple(s.name for s in skills) == EXPECTED_ONE_SKILL_NAMES
    assert "chat-management" in EXPECTED_ONE_SKILL_NAMES
    assert "app-control" in EXPECTED_ONE_SKILL_NAMES
    banned_vendor_tokens = ("anti" + "gravity", "mu" + "se")
    for skill in skills:
        combined = f"{skill.description}\n{skill.instructions}"
        assert "\u2014" not in combined
        assert "\u2013" not in combined
        lowered = combined.lower()
        for token in banned_vendor_tokens:
            assert token not in lowered


# ---------------------------------------------------------------------------
# 8. Native Pod Chat client_directive Projection, Commit-Log Stores & Signed Feed
# ---------------------------------------------------------------------------


def _parse_client_directive_frames(raw: bytes) -> list[dict[str, Any]]:
    frames: list[dict[str, Any]] = []
    for block in raw.decode("utf-8").split("\n\n"):
        if block.startswith("event: client_directive\ndata: "):
            frames.append(json.loads(block.removeprefix("event: client_directive\ndata: ")))
    return frames


@pytest.mark.asyncio
async def test_encode_native_chat_output_projects_and_guards_client_directives(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from google.adk.events.event_actions import EventActions

    from hushh_mcp.one_adk import native_chat_output
    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

    allowed_directives: list[dict[str, Any]] = [
        {
            "kind": "action",
            "payload": {
                "actionId": "preferences.set_theme",
                "slots": {"theme": "dark"},
            },
        },
        {
            "kind": "action",
            "payload": {
                "actionId": "chat.switch_conversation",
                "conversationId": "conv_2",
                "route": "/one?conversation=conv_2",
            },
        },
        {
            "kind": "confirm_action",
            "payload": {
                "actionId": "core_files.apply_edit",
                "type": "core_file.edit_confirm",
                "fileName": "soul.md",
                "summary": "Refine voice",
                "contentOrPatch": "# Soul\nConcise.",
            },
        },
        {
            "kind": "action",
            "payload": {
                "actionId": "tasks.create",
                "task": {"task_id": "task_1", "title": "Ship release"},
            },
        },
        {
            "kind": "action",
            "payload": {
                "actionId": "feed.dismiss_item",
                "itemId": 42,
                "dismissalToken": "should-be-stripped-token",
            },
        },
        {
            "kind": "action",
            "payload": {
                "type": "wallet.open_card",
                "cardId": "card_9",
            },
        },
        {
            "kind": "action",
            "payload": {
                "actionId": "pkm.add",
                "slots": {"source_text": "Likes espresso"},
            },
        },
        {
            "kind": "action",
            "payload": {"actionId": "gmail.connect"},
        },
        {
            "kind": "navigate",
            "payload": {"actionId": "route.one_kai"},
        },
        {
            "kind": "confirm_action",
            "payload": {"actionId": "consent.cancel_request", "requestId": "req_1"},
        },
    ]

    # 1. State-delta-only event (content=None) emits client_directive frames cleanly.
    state_only_event = Event(
        id="evt_state_only",
        author="one",
        actions=EventActions(
            state_delta={
                STATE_PENDING_DIRECTIVE: allowed_directives[0],
                f"{STATE_PENDING_DIRECTIVE}:chat": allowed_directives[1],
                f"{STATE_PENDING_DIRECTIVE}:core": allowed_directives[2],
                f"{STATE_PENDING_DIRECTIVE}:tasks": allowed_directives[3],
                f"{STATE_PENDING_DIRECTIVE}:feed": allowed_directives[4],
                f"{STATE_PENDING_DIRECTIVE}:wallet": allowed_directives[5],
                f"{STATE_PENDING_DIRECTIVE}:pkm": allowed_directives[6],
                f"{STATE_PENDING_DIRECTIVE}:gmail": allowed_directives[7],
                f"{STATE_PENDING_DIRECTIVE}:route": allowed_directives[8],
                f"{STATE_PENDING_DIRECTIVE}:consent": allowed_directives[9],
            }
        ),
        content=None,
    )
    raw = native_chat_output.encode_native_chat_output(state_only_event)
    emitted = _parse_client_directive_frames(raw)
    assert len(emitted) == len(allowed_directives)
    action_ids = {str(d["payload"].get("actionId") or d["payload"].get("type")) for d in emitted}
    assert {
        "preferences.set_theme",
        "chat.switch_conversation",
        "core_files.apply_edit",
        "tasks.create",
        "feed.dismiss_item",
        "wallet.open_card",
        "pkm.add",
        "gmail.connect",
        "route.one_kai",
        "consent.cancel_request",
    } == action_ids
    feed_dir = next(d for d in emitted if d["payload"].get("actionId") == "feed.dismiss_item")
    assert "dismissalToken" not in feed_dir["payload"]
    assert feed_dir["payload"]["itemId"] == 42

    # 2. Deduplicates identical directive emitted in both state_delta and function_response
    #    and strips secret-named keys recursively.
    secret_bearing_dir = {
        "kind": "action",
        "payload": {
            "actionId": "preferences.set_accent_color",
            "slots": {
                "accent": "gold",
                "password": "hidden-password",
                "vault_key": "hidden-vault-key",
            },
            "accessToken": "hidden-token",
            "passphrase": "hidden-passphrase",
            "clientSecret": "hidden-secret",
        },
    }
    dual_event = Event(
        id="evt_dual",
        author="one",
        actions=EventActions(state_delta={f"{STATE_PENDING_DIRECTIVE}:accent": secret_bearing_dir}),
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name="set_accent_color",
                    response={"status": "ok", "directive": secret_bearing_dir},
                )
            ],
        ),
    )
    dual_frames = _parse_client_directive_frames(
        native_chat_output.encode_native_chat_output(dual_event)
    )
    assert len(dual_frames) == 1
    assert dual_frames[0]["payload"] == {
        "actionId": "preferences.set_accent_color",
        "slots": {"accent": "gold"},
    }
    assert "hidden-" not in json.dumps(dual_frames)

    # 3. Rejects disallowed actionIds, bad kinds, non-one author, partial events,
    #    oversized directives, secret-bearing values, and active chat-key markers.
    bad_events = [
        Event(
            id="evt_bad_action",
            author="one",
            actions=EventActions(
                state_delta={
                    f"{STATE_PENDING_DIRECTIVE}:evil": {
                        "kind": "action",
                        "payload": {"actionId": "evil.delete_vault"},
                    }
                }
            ),
        ),
        Event(
            id="evt_bad_pkm",
            author="one",
            actions=EventActions(
                state_delta={
                    f"{STATE_PENDING_DIRECTIVE}:pkm": {
                        "kind": "action",
                        "payload": {"actionId": "pkm.delete_all"},
                    }
                }
            ),
        ),
        Event(
            id="evt_bad_kind",
            author="one",
            actions=EventActions(
                state_delta={
                    f"{STATE_PENDING_DIRECTIVE}:kind": {
                        "kind": "script",
                        "payload": {"actionId": "preferences.set_theme"},
                    }
                }
            ),
        ),
        Event(
            id="evt_wrong_author",
            author="finance",
            actions=EventActions(
                state_delta={f"{STATE_PENDING_DIRECTIVE}:pref": allowed_directives[0]}
            ),
        ),
        Event(
            id="evt_partial",
            author="one",
            partial=True,
            actions=EventActions(
                state_delta={f"{STATE_PENDING_DIRECTIVE}:pref": allowed_directives[0]}
            ),
        ),
        Event(
            id="evt_oversized",
            author="one",
            actions=EventActions(
                state_delta={
                    f"{STATE_PENDING_DIRECTIVE}:big": {
                        "kind": "action",
                        "payload": {"actionId": "pkm.add", "slots": {"source_text": "x" * 40_000}},
                    }
                }
            ),
        ),
        Event(
            id="evt_secret_val",
            author="one",
            actions=EventActions(
                state_delta={
                    f"{STATE_PENDING_DIRECTIVE}:sec": {
                        "kind": "action",
                        "payload": {
                            "actionId": "pkm.add",
                            "slots": {"source_text": "sk-" + ("z" * 24)},
                        },
                    }
                }
            ),
        ),
    ]
    for bad in bad_events:
        assert native_chat_output.encode_native_chat_output(bad) == b""

    monkeypatch.setattr(
        native_chat_output, "current_chat_key_markers", lambda: ("CHAT_KEY_SENTINEL",)
    )
    leaked_event = Event(
        id="evt_key_leak",
        author="one",
        actions=EventActions(
            state_delta={
                f"{STATE_PENDING_DIRECTIVE}:leak": {
                    "kind": "action",
                    "payload": {
                        "actionId": "pkm.add",
                        "slots": {"source_text": "prefix CHAT_KEY_SENTINEL suffix"},
                    },
                }
            }
        ),
    )
    assert native_chat_output.encode_native_chat_output(leaked_event) == b""
    monkeypatch.setattr(native_chat_output, "current_chat_key_markers", lambda: ())

    # 4. native_chat_frames treats a state-delta-only client_directive as visible = True.
    async def directive_only_source():
        yield Event(
            id="evt_visible_dir",
            author="one",
            actions=EventActions(
                state_delta={f"{STATE_PENDING_DIRECTIVE}:pref": allowed_directives[0]}
            ),
            content=None,
        )

    settled = AsyncMock()
    stream_frames = [
        frame
        async for frame in native_chat_frames(
            directive_only_source,
            owner_id="owner_parity",
            conversation_id="conv_dir",
            require_access=AsyncMock(),
            settle=settled,
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="dir-test",
        )
    ]
    assert any(frame.startswith(b"event: client_directive\n") for frame in stream_frames)
    assert stream_frames[-1] == b"event: done\ndata: {}\n\n"
    settled.assert_awaited_once()


@pytest.mark.asyncio
async def test_pod_commit_log_tasks_and_core_files_persist_and_reload_across_instances(
    tmp_path: Path,
) -> None:
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    owner = "owner_commit_log_test"
    pod_id = "ha1_parity_test_pod"
    key = b"Z" * 32
    store_root = str(tmp_path / "pod_log")
    require_access = AsyncMock()

    log_a = PodCommitLog(LocalObjectStore(store_root), key, owner_id=pod_id)
    tasks_a = tasks_feed_tools.PodCommitLogTasksStore(log_a, require_access)
    t1 = await tasks_a.create_task(
        owner, title="Review Q1 plan", due_at="2026-12-20T18:00:00Z", priority="high"
    )
    t2 = await tasks_a.create_task(owner, title="Temporary draft", priority="low")
    await tasks_a.complete_task(owner, t1["task_id"], completed=True)
    assert await tasks_a.remove_task(owner, t2["task_id"]) is True

    # Reload via a brand-new PodCommitLog + brand-new PodCommitLogTasksStore instance.
    log_b = PodCommitLog(LocalObjectStore(store_root), key, owner_id=pod_id)
    tasks_b = tasks_feed_tools.PodCommitLogTasksStore(log_b, require_access)
    reloaded_all = await tasks_b.list_tasks(owner, status="all")
    assert [row["task_id"] for row in reloaded_all] == [t1["task_id"]]
    assert reloaded_all[0]["completed"] is True
    assert await tasks_b.get_task(owner, t2["task_id"]) is None
    assert await tasks_b.list_tasks("other_owner", status="all") == []

    # Core Files store persists confirmed overrides to encrypted commit log & invalidates cache.
    core_files_tools.clear_owner_core_files_state(owner)
    try:
        core_a = core_files_tools.PodCommitLogCoreFilesStore(log_a, require_access)
        v_before = core_files_tools.get_core_files_cache_version(owner)
        with core_files_tools.pod_core_files_scope(core_a):
            denied = await core_files_tools.apply_confirmed_core_file_edit(
                owner, "soul", "# Soul\nUnconfirmed", confirmed=False
            )
            assert denied["code"] == "CORE_FILE_CONFIRMATION_REQUIRED"

            saved = await core_files_tools.apply_confirmed_core_file_edit(
                owner,
                "soul",
                "# Soul\n\n## Persona\nPersisted pod persona.",
                confirmed=True,
            )
            assert saved["status"] == "ok"
            assert saved["persisted"] is True
            assert saved["cache_invalidated"] is True
            assert saved["cache_version"] == v_before + 1
            assert "Persisted pod persona." in core_files_tools.render_tier3_core_files_tail(owner)

        # Fresh log + fresh store instance reloads persisted Core File override cleanly.
        core_files_tools.clear_owner_core_files_state(owner)
        log_c = PodCommitLog(LocalObjectStore(store_root), key, owner_id=pod_id)
        core_b = core_files_tools.PodCommitLogCoreFilesStore(log_c, require_access)
        ctx = _typed_ctx(owner=owner)
        with core_files_tools.pod_core_files_scope(core_b):
            reloaded_soul = await core_files_tools.read_core_file("soul", ctx)
            assert reloaded_soul["status"] == "ok"
            assert reloaded_soul["source"] == "pod_commit_log"
            assert "Persisted pod persona." in reloaded_soul["untrusted_content"]
            assert "Persisted pod persona." in core_files_tools.render_tier3_core_files_tail(owner)
    finally:
        core_files_tools.clear_owner_core_files_state(owner)


@pytest.mark.asyncio
async def test_owner_feed_pod_feed_port_reads_signed_feed_without_postgres(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio
    import base64

    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

    from api.routes.one import pod_owner_feed as owner_feed_route
    from hushh_mcp.consent import token_signing
    from hushh_mcp.services import feed_service, pod_data_door
    from hushh_mcp.services.pod_owner_feed_client import PodOwnerFeedClient
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    owner = "owner_feed_pod_user"
    pod_id = "ha1_owner_feed_pod"
    signing_kid = "pods_" + "f" * 32
    pod_key_id = "pod-feed0123456789ab"
    seed = base64.b64encode(
        Ed25519PrivateKey.generate().private_bytes(
            serialization.Encoding.Raw,
            serialization.PrivateFormat.Raw,
            serialization.NoEncryption(),
        )
    ).decode()
    pod_priv = X25519PrivateKey.generate()
    pod_pub_b64 = base64.b64encode(
        pod_priv.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
    ).decode()

    monkeypatch.setenv("HUSSH_ID", pod_id)
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_POD_KMS_KEY", "synthetic-owner-kms")
    monkeypatch.setenv("OWNER_FEED_ED25519_PRIVATE_KEY", seed)
    monkeypatch.delenv("OWNER_FEED_ED25519_PUBLIC_KEYS", raising=False)
    token_signing.reset_caches()

    hub_feed_raw = {
        "items": [
            {
                "id": 501,
                "source_domain": "consent",
                "event_type": "grant_approved",
                "actor_label": "Manish",
                "read": False,
                "read_at": None,
                "created_at": "2026-12-12T10:00:00Z",
                "metadata": {"message_preview": "PRIVATE_DM_PREVIEW"},
            },
            {
                "id": 502,
                "source_domain": "kai",
                "event_type": "portfolio_updated",
                "actor_label": "Finance",
                "read": True,
                "read_at": "2026-12-12T09:00:00Z",
                "created_at": "2026-12-12T08:00:00Z",
            },
        ],
        "unread_count": 1,
    }

    # Verify Hub data door read invokes FeedService.list_feed(owner_id, limit=25) and strips metadata.
    class _StubHubFeedService:
        def list_feed(self, user_id: str, *, limit: int = 20) -> dict[str, Any]:
            assert user_id == owner
            assert limit == 25
            return hub_feed_raw

    monkeypatch.setattr(feed_service, "FeedService", _StubHubFeedService)
    door_projection = await pod_data_door.run_pod_data_door_read("feed", owner_id=owner)
    assert door_projection["unread_count"] == 1
    assert len(door_projection["items"]) == 2
    assert "PRIVATE_DM_PREVIEW" not in str(door_projection)

    # Now poison FeedService so any Postgres access inside pod_mode fails loudly.
    class _PoisonFeedService:
        def __init__(self) -> None:
            raise AssertionError("FeedService Postgres must never be called inside pod_mode")

    monkeypatch.setattr(feed_service, "FeedService", _PoisonFeedService)

    row = {
        "user_id": owner,
        "hushh_id": pod_id,
        "status": "provisioned",
        "deployment_target": "user_gcp",
        "pod_signing_key_id": signing_kid,
        "pod_key_id": pod_key_id,
        "pod_pubkey": pod_pub_b64,
        "backend_metadata": {},
    }

    class _Reg:
        async def get_by_hushh_id(self, hid: str):
            return row if hid == pod_id else None

        async def get(self, uid: str):
            return row if uid == owner else None

    async def _verify(_req: Any, _auth: Any, *, owner_bound: bool):
        assert owner_bound is True
        return VerifiedPod(pod_id, key_id=signing_kid)

    async def _reader(kind: str, owner_id: str, **_kwargs: Any):
        assert kind == "feed" and owner_id == owner
        return hub_feed_raw

    class _SignedFeedHub:
        def get(self, path: str, *, params: Any = None):
            del params
            assert path.endswith("/feed")
            served = asyncio.run(
                owner_feed_route.serve_owner_feed(
                    SimpleNamespace(),
                    "feed",
                    None,
                    registry=_Reg(),
                    verifier=_verify,
                    reader=_reader,
                )
            )
            return SimpleNamespace(status_code=200, json=lambda: served)

    client = PodOwnerFeedClient(
        hub=_SignedFeedHub(),
        keypair=SimpleNamespace(private_key=pod_priv, key_id=pod_key_id),
    )
    feed_port = tasks_feed_tools.OwnerFeedPodFeedPort(client)
    ctx = _typed_ctx(owner=owner)
    try:
        with tasks_feed_tools.pod_tasks_feed_scope(feed_port=feed_port):
            res = await tasks_feed_tools.list_feed_activity(ctx, unread_only=True)
            assert res["status"] == "ok"
            assert res["unread_count"] == 1
            assert [item["id"] for item in res["items"]] == [501]
            assert "PRIVATE_DM_PREVIEW" not in str(res)

            dismissed = await tasks_feed_tools.dismiss_feed_item("501", ctx)
            # The signed pod Feed is read-only: the card is the dismissal.
            assert dismissed["status"] == "confirmation_required"
            assert dismissed["dismissed"] is False
            assert (
                ctx.state[f"{STATE_PENDING_DIRECTIVE}:feed_dismiss"]["payload"]["actionId"]
                == "feed.dismiss_item"
            )
    finally:
        token_signing.reset_caches()


@pytest.mark.asyncio
async def test_pod_chat_context_runtime_scope_binds_tasks_feed_and_core_files_ports(
    tmp_path: Path,
) -> None:
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "ctx_log")),
        b"R" * 32,
        owner_id="ha1_ctx_pod",
    )
    ctx = PodChatContext.__new__(PodChatContext)
    ctx.owner = "owner_ctx"
    ctx.hushh_id = "ha1_ctx_pod"
    ctx.require_access = AsyncMock()
    writer = core_files_tools.PodCommitLogCoreFilesStore(log)
    await writer.put_override(ctx.owner, "style", "Begin with dates.")
    await writer.put_override("other", "style", "Do not disclose.")
    ctx.log = log
    ctx.sessions = SimpleNamespace()
    ctx.runtime = SimpleNamespace(owner_user_id="owner_ctx")
    ctx.mcp_approval = SimpleNamespace()
    ctx.mcp_pending = SimpleNamespace()
    ctx.browser_runtime = None
    ctx.claims = {"scopes": []}
    ctx.authority = SimpleNamespace(environment="development")

    assert tasks_feed_tools._tasks_port.get() is None
    assert tasks_feed_tools._feed_port.get() is None
    assert core_files_tools.active_core_files_port() is None

    with ctx.runtime_scope():
        assert isinstance(
            tasks_feed_tools._tasks_port.get(), tasks_feed_tools.PodCommitLogTasksStore
        )
        assert isinstance(tasks_feed_tools._feed_port.get(), tasks_feed_tools.OwnerFeedPodFeedPort)
        assert isinstance(
            core_files_tools.active_core_files_port(),
            core_files_tools.PodCommitLogCoreFilesStore,
        )

        await core_files_tools.active_core_files_port().list_overrides(ctx.owner)

    # AG-UI prepares memory and executes the model in separate runtime scopes.
    with ctx.runtime_scope():
        tail = core_files_tools.render_tier3_core_files_tail(ctx.owner)
        assert "Begin with dates." in tail
        assert "Do not disclose." not in tail

    assert tasks_feed_tools._tasks_port.get() is None
    assert tasks_feed_tools._feed_port.get() is None
    assert core_files_tools.active_core_files_port() is None


@pytest.mark.asyncio
async def test_core_file_replay_is_incremental_and_refuses_failed_readmission(
    tmp_path, monkeypatch
):
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"R" * 32, owner_id="ha1_core")
    store = core_files_tools.PodCommitLogCoreFilesStore
    await store(log).put_override("owner", "style", "Old style")
    fold = AsyncMock(wraps=log.fold_since)
    monkeypatch.setattr(log, "fold_since", fold)
    assert await store(log).list_overrides("owner") == {"style.md": "Old style"}
    assert fold.await_args.args[0].seq == 1

    # Simulate edits through a separately opened log between two turns.
    other = PodCommitLog(LocalObjectStore(str(tmp_path)), b"R" * 32, owner_id="ha1_core")
    await store(other).put_override("owner", "style", "Intermediate")
    await store(other).put_override("owner", "style", "Newest")
    denied = store(log, AsyncMock(side_effect=[None, PermissionError("revoked")]))
    with pytest.raises(PermissionError, match="revoked"):
        await denied.list_overrides("owner")
    assert denied.cached_overrides("owner") == {}
    assert await store(log).list_overrides("owner") == {"style.md": "Newest"}
    assert fold.await_args.args[0].seq == 1
    assert await store(log).list_overrides("other") == {}
