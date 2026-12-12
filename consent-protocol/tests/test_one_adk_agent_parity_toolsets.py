# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Comprehensive tests for modular ADK Agent Parity toolsets (Files, Chat, Connectors, Core Files, Tasks/Feed, Preferences)."""

from __future__ import annotations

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
    toolset = pod_chat_tools.ChatManagementToolset()

    # Fails closed outside pod_mode
    monkeypatch.setattr(pod_chat_tools, "pod_mode", lambda: False)
    assert await toolset.get_tools() == []

    # Active in pod_mode typed_chat, blocked in scheduled_task
    monkeypatch.setattr(pod_chat_tools, "pod_mode", lambda: True)
    assert (
        len(await toolset.get_tools(SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})))
        == 6
    )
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
        state={"hussh:thread_title": "Tax Planning 2026"},
        events=[
            Event(
                id="e2",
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

        # Main Chat rename is protected; secondary rename succeeds with undoable receipt
        main_rename = await pod_chat_tools.rename_chat("conv_main", "Other", ctx)
        assert main_rename["status"] == "blocked"
        assert main_rename["code"] == "MAIN_CHAT_RENAME_PROTECTED"

        renamed = await pod_chat_tools.rename_chat("conv_tax", "2026 CPA Prep", ctx)
        assert renamed["status"] == "ok"
        assert renamed["title"] == "2026 CPA Prep"
        assert renamed["previous_title"] == "Tax Planning 2026"
        assert renamed["undoable"] is True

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
        == 6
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
        assert f"{STATE_PENDING_DIRECTIVE}:feed_dismiss" in ctx.state


# ---------------------------------------------------------------------------
# 6. Direct Reversible Preferences Toolset & Action Tools Re-Exports
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_preferences_toolset_undo_receipts_and_action_tools_reexports() -> None:
    # Verify action_tools re-exports all 5 preference tools
    for fn_name in (
        "set_theme",
        "set_accent_color",
        "set_agent_name",
        "set_reasoning_trace",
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
        "propose_remove_task",
        "list_feed_activity",
        "dismiss_feed_item",
        "set_theme",
        "set_accent_color",
        "set_agent_name",
        "set_reasoning_trace",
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
