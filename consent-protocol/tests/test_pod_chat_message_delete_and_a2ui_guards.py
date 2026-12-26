"""Tests for encrypted per-message pod delete tombstones and noisy A2UI guards."""

from __future__ import annotations

import logging
import secrets
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from api.middlewares.pod_ingress import is_app_surface
from api.routes.one import pod_agent_chat
from hushh_mcp.one_adk import native_chat_output
from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
from hushh_mcp.services.pod_chat_message_delete import (
    CHAT_CARD_ANSWERED_KIND,
    CHAT_MESSAGE_DELETED_KIND,
    chat_marks_for_conversation,
    deleted_message_ids_for_conversation,
    record_answered_card,
    reset_deleted_message_projections,
    tombstone_chat_message,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog


@pytest.mark.asyncio
async def test_tombstone_persists_encrypted_and_survives_pod_restart(tmp_path) -> None:
    key = secrets.token_bytes(32)
    store = LocalObjectStore(str(tmp_path / "pod-store"))
    log = PodCommitLog(store, seal_key=key, owner_id="ha1_owner")
    reset_deleted_message_projections()

    receipt = await tombstone_chat_message(
        log,
        owner_id="owner_1",
        conversation_id="conv_abc",
        message_id="msg_secret_42",
    )
    assert receipt["conversation_id"] == "conv_abc"
    assert receipt["message_id"] == "msg_secret_42"
    assert receipt["deleted"] is True
    assert receipt["deleted_at"]

    # Sealed records on disk must not leak plaintext message or conversation ids.
    record_files = list((tmp_path / "pod-store" / "records").glob("*.bin"))
    assert record_files
    for blob_path in record_files:
        raw = blob_path.read_bytes()
        assert b"msg_secret_42" not in raw
        assert b"conv_abc" not in raw
        assert CHAT_MESSAGE_DELETED_KIND.encode() not in raw

    # Same-process read sees the tombstone and isolates conversations/owners.
    assert await deleted_message_ids_for_conversation(
        log, owner_id="owner_1", conversation_id="conv_abc"
    ) == {"msg_secret_42"}
    assert (
        await deleted_message_ids_for_conversation(
            log, owner_id="owner_1", conversation_id="conv_other"
        )
        == set()
    )
    assert (
        await deleted_message_ids_for_conversation(
            log, owner_id="owner_2", conversation_id="conv_abc"
        )
        == set()
    )

    # Simulate a pod restart: fresh projection cache + fresh PodCommitLog over same store.
    reset_deleted_message_projections()
    restarted_log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "pod-store")), seal_key=key, owner_id="ha1_owner"
    )
    assert await deleted_message_ids_for_conversation(
        restarted_log, owner_id="owner_1", conversation_id="conv_abc"
    ) == {"msg_secret_42"}


@pytest.mark.asyncio
async def test_tombstone_rejects_invalid_identifiers(tmp_path) -> None:
    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "store")),
        seal_key=secrets.token_bytes(32),
        owner_id="ha1_owner",
    )
    for bad in ("", "   ", "../escape", "has space", "a" * 300):
        with pytest.raises(ValueError):
            await tombstone_chat_message(
                log, owner_id="owner_1", conversation_id=bad, message_id="msg_1"
            )
        with pytest.raises(ValueError):
            await tombstone_chat_message(
                log, owner_id="owner_1", conversation_id="conv_1", message_id=bad
            )


@pytest.mark.asyncio
async def test_an_answered_card_is_saved_encrypted_and_survives_a_pod_restart(tmp_path) -> None:
    key = secrets.token_bytes(32)
    path = str(tmp_path / "pod-store")
    log = PodCommitLog(LocalObjectStore(path), seal_key=key, owner_id="ha1_owner")
    reset_deleted_message_projections()

    for _ in range(2):  # The app may send the same answer twice.
        await record_answered_card(
            log, owner_id="owner_1", conversation_id="conv_abc", card_id="connector_gmail_1"
        )
    await tombstone_chat_message(
        log, owner_id="owner_1", conversation_id="conv_abc", message_id="msg_1"
    )

    records = list((tmp_path / "pod-store" / "records").glob("*.bin"))
    assert len(records) == 2
    for record in records:
        raw = record.read_bytes()
        assert b"gmail" not in raw
        assert b"conv_abc" not in raw
        assert CHAT_CARD_ANSWERED_KIND.encode() not in raw

    reset_deleted_message_projections()
    log = PodCommitLog(LocalObjectStore(path), seal_key=key, owner_id="ha1_owner")

    async def marks(owner: str, conversation: str):
        return await chat_marks_for_conversation(log, owner_id=owner, conversation_id=conversation)

    assert await marks("owner_1", "conv_abc") == ({"msg_1"}, {"connector_gmail_1"})
    assert await marks("owner_1", "conv_other") == (set(), set())
    assert await marks("owner_2", "conv_abc") == (set(), set())

    for bad in ("", "../escape", "has space", "a" * 300):
        with pytest.raises(ValueError):
            await record_answered_card(
                log, owner_id="owner_1", conversation_id="conv_1", card_id=bad
            )


@pytest.mark.asyncio
async def test_answered_card_route_seals_the_answer_and_history_returns_it(
    tmp_path, monkeypatch
) -> None:
    reset_deleted_message_projections()
    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "route-store")),
        seal_key=secrets.token_bytes(32),
        owner_id="ha1_owner",
    )
    session = SimpleNamespace(id="conv_1", events=[], state={}, last_update_time=123456.0)
    owner = SimpleNamespace(
        owner="owner_1",
        hushh_id="ha1_owner",
        log=log,
        projection=SimpleNamespace(
            snapshot=AsyncMock(return_value=(None, {(ONE_APP_NAME, "conv_1"): {"deleted": False}}))
        ),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=session)),
        require_access=AsyncMock(return_value=None),
    )
    for conversation, card, status in (("missing", "card_1", 404), ("conv_1", "bad/id", 400)):
        with pytest.raises(HTTPException) as refused:
            await pod_agent_chat.answer_card(conversation, card, owner=owner)
        assert refused.value.status_code == status

    await pod_agent_chat.answer_card("conv_1", "card_1", owner=owner)
    owner.require_access.assert_awaited()

    monkeypatch.setattr(
        "hushh_mcp.one_adk.consent_chat_admission.consent_history_access",
        AsyncMock(return_value=({}, False)),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.browser_activity_history.browser_activity_snapshots",
        AsyncMock(return_value={}),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_mcp_restore.pending_reviews", AsyncMock(return_value=[])
    )
    history = await pod_agent_chat.history("conv_1", limit=50, before=None, owner=owner)
    assert history["answeredCards"] == ["card_1"]

    # An owner whose access ended cannot write to the chat.
    owner.require_access = AsyncMock(side_effect=HTTPException(status_code=403))
    with pytest.raises(HTTPException):
        await pod_agent_chat.answer_card("conv_1", "card_2", owner=owner)
    assert (await chat_marks_for_conversation(log, owner_id="owner_1", conversation_id="conv_1"))[
        1
    ] == {"card_1"}


@pytest.mark.asyncio
async def test_delete_message_route_and_history_filtering(tmp_path, monkeypatch) -> None:
    reset_deleted_message_projections()
    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "route-store")),
        seal_key=secrets.token_bytes(32),
        owner_id="ha1_owner",
    )

    class _FakeProjection:
        async def snapshot(self):
            return None, {(ONE_APP_NAME, "conv_1"): {"deleted": False}}

    fake_session = SimpleNamespace(
        id="conv_1",
        events=[],
        state={},
        last_update_time=123456.0,
    )
    fake_owner = SimpleNamespace(
        owner="owner_1",
        hushh_id="ha1_owner",
        log=log,
        projection=_FakeProjection(),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=fake_session)),
        require_access=AsyncMock(return_value=None),
    )

    # Deleting from a non-existent conversation returns 404.
    with pytest.raises(HTTPException) as exc_404:
        await pod_agent_chat.delete_message("conv_missing", "msg_1", owner=fake_owner)
    assert exc_404.value.status_code == 404

    # Deleting an invalid message id returns 400.
    with pytest.raises(HTTPException) as exc_400:
        await pod_agent_chat.delete_message("conv_1", "bad/id", owner=fake_owner)
    assert exc_400.value.status_code == 400

    # Valid delete appends encrypted tombstone and returns exact contract.
    response = await pod_agent_chat.delete_message("conv_1", "msg_2", owner=fake_owner)
    assert response == {
        "conversation_id": "conv_1",
        "message_id": "msg_2",
        "deleted": True,
    }

    # History read filters out tombstoned message ids.
    monkeypatch.setattr(
        pod_agent_chat,
        "project_conversation_history",
        lambda *args, **kwargs: {
            "conversation_id": "conv_1",
            "messages": [
                {"id": "msg_1", "role": "user", "content": "Hello"},
                {"id": "msg_2", "role": "assistant", "content": "Delete me"},
                {"message_id": "msg_3", "role": "assistant", "content": "Keep me"},
            ],
        },
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.consent_chat_admission.consent_history_access",
        AsyncMock(return_value=({}, False)),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.browser_activity_history.browser_activity_snapshots",
        AsyncMock(return_value={}),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_mcp_restore.pending_reviews",
        AsyncMock(return_value=[]),
    )
    history = await pod_agent_chat.history("conv_1", owner=fake_owner)
    assert [m.get("id") or m.get("message_id") for m in history["messages"]] == [
        "msg_1",
        "msg_3",
    ]


def test_pod_ingress_allows_per_message_delete_path() -> None:
    assert is_app_surface("/api/one/pod/agent-chat/conversations/conv_123/messages/msg_abc-1.2")
    assert not is_app_surface("/api/one/pod/agent-chat/conversations/conv_123/messages/a/b")
    assert not is_app_surface("/api/one/pod/agent-chat/conversations/conv_123/messages/")


def test_pod_ingress_allows_the_answered_card_path() -> None:
    base = "/api/one/pod/agent-chat/conversations/conv_123/answered-cards"
    assert is_app_surface(f"{base}/0b6f6a1e-2f4c-5d1a-9a59-5f1f3c1e2d3b")
    assert not is_app_surface(f"{base}/a/b")
    assert not is_app_surface(f"{base}/")


def test_a2ui_guards_suppress_empty_advisor_silent_calendar_and_disconnected_plaid() -> None:
    # 1. Empty advisor search/list must NOT emit finance_share surface.
    for tool_name in ("search_verified_advisors", "list_verified_advisors"):
        surfaces = native_chat_output.project_post_tool_a2ui_surfaces(
            tool_name, {"status": "ok", "advisors": []}
        )
        assert surfaces == []

    # Explicit prepare_advisor_brief or share_ready=True still emits finance_share.
    brief_surfaces = native_chat_output.project_post_tool_a2ui_surfaces(
        "prepare_advisor_brief", {"status": "ok"}
    )
    assert len(brief_surfaces) == 1
    assert brief_surfaces[0]["createSurface"]["dataModel"]["surfaceKind"] == "finance_share"

    share_ready_surfaces = native_chat_output.project_post_tool_a2ui_surfaces(
        "prepare_advisor_review_brief", {"status": "ok", "share_ready": True}
    )
    assert len(share_ready_surfaces) == 1
    assert share_ready_surfaces[0]["createSurface"]["dataModel"]["surfaceKind"] == "finance_share"

    # 2. Calendar suppress_surface / silent / invalid events must emit nothing.
    for payload in (
        {"status": "ok", "suppress_surface": True, "events": [{"summary": "Standup"}]},
        {"status": "ok", "silent": True, "events": [{"summary": "Standup"}]},
        {"status": "ok", "events": ["not-a-dict", 123]},
        {"status": "ok", "events": []},
    ):
        assert native_chat_output.project_post_tool_a2ui_surfaces("calendar_events", payload) == []
    valid_cal = native_chat_output.project_post_tool_a2ui_surfaces(
        "calendar_summary", {"status": "ok", "events": [{"summary": "Design Review"}]}
    )
    assert len(valid_cal) == 1
    assert valid_cal[0]["createSurface"]["dataModel"]["surfaceKind"] == "calendar_schedule"

    # 3. Disconnected Plaid with zero institutions/accounts must emit nothing unless explicit.
    for plaid_tool in (
        "read_plaid_mirror",
        "sync_plaid_connector",
        "read_plaid_financial_posture",
    ):
        assert (
            native_chat_output.project_post_tool_a2ui_surfaces(
                plaid_tool,
                {"status": "ok", "connected": False, "institution_count": 0, "account_count": 0},
            )
            == []
        )
        assert (
            native_chat_output.project_durable_post_tool_a2ui_surfaces(
                plaid_tool,
                {"status": "ok", "connected": False, "institution_count": 0, "account_count": 0},
            )
            == []
        )
        explicit = native_chat_output.project_post_tool_a2ui_surfaces(
            plaid_tool,
            {
                "status": "ok",
                "connected": False,
                "institution_count": 0,
                "account_count": 0,
                "explicit_connect_prompt": True,
            },
        )
        assert len(explicit) == 1
        assert explicit[0]["createSurface"]["dataModel"]["surfaceKind"] == "plaid_cashflow"


def test_a2ui_value_error_is_logged_without_crashing(caplog, monkeypatch) -> None:
    def _boom(*args, **kwargs):
        raise ValueError("malformed payload")

    monkeypatch.setattr(native_chat_output, "build_calendar_schedule_surface", _boom)
    monkeypatch.setattr(native_chat_output, "_sanitize_directive_value", _boom)

    with caplog.at_level(logging.WARNING, logger=native_chat_output.__name__):
        assert (
            native_chat_output.project_post_tool_a2ui_surfaces(
                "calendar_events", {"status": "ok", "events": [{"summary": "Broken"}]}
            )
            == []
        )
        assert (
            native_chat_output._structured_review_response(
                "propose_drive_share", {"status": "proposal_ready"}
            )
            is None
        )

    warnings = [
        record.getMessage()
        for record in caplog.records
        if "one_adk.a2ui_projection_value_error" in record.getMessage()
    ]
    assert len(warnings) == 2
    assert any("tool=calendar_events" in msg for msg in warnings)
    assert any("tool=propose_drive_share" in msg for msg in warnings)
