"""Regression tests for Location Testing Report 3 (Issue #11252) backend fixes."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from hushh_mcp.one_adk import action_tools, tool_scoping
from hushh_mcp.services.location_public_link_writer import write_public_link
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService


def test_tool_scoping_matches_report3_location_queries_on_turn_1() -> None:
    """F3/Latency: core Location queries must activate Location tools on Turn 1."""
    queries = (
        "Where am I right now?",
        "Check me in here",
        "Save this place as Home",
        "Who can see my location?",
        "Stop sharing my location",
        "Hide my location",
        "Test my Save My Soul SOS setup",
    )
    location_keywords = next(
        keywords
        for pack_id, _tools, keywords in tool_scoping._PACK_KEYWORDS
        if pack_id == "location"
    )
    for query in queries:
        lowered = query.lower()
        assert any(kw in lowered for kw in location_keywords), f"Turn-1 miss for: {query}"


@pytest.mark.asyncio
async def test_pod_live_voice_scope_admits_verified_owner_and_blocks_unbound(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """F3: authenticated pod voice sessions admit Location/Connect reads; unbound voice stays blocked."""
    monkeypatch.setattr("hushh_mcp.runtime_settings.pod_mode", lambda: True)
    ctx = SimpleNamespace(
        user_id="hushh-handle-1",
        session=SimpleNamespace(id="voice_abc123"),
        state={
            "temp:one_execution_surface": "voice",
            "hussh:user_id": "firebase-uid-1",
        },
    )

    # Without bound pod voice scope, must remain blocked.
    uid, blocked = await action_tools._information_read_user_id(ctx)
    assert uid is None
    assert blocked is not None and blocked["status"] == "blocked"

    # With bound pod voice scope backed by live require_access, admits exact Firebase owner UID.
    admitted_calls = 0

    async def _require_access() -> None:
        nonlocal admitted_calls
        admitted_calls += 1

    with action_tools.bind_live_voice_owner_scope(
        user_id="firebase-uid-1",
        session_id="voice_abc123",
        require_access=_require_access,
    ):
        uid2, blocked2 = await action_tools._information_read_user_id(ctx)
    assert uid2 == "firebase-uid-1"
    assert blocked2 is None
    assert admitted_calls == 1

    # ADK InMemorySessionService.create_session strips temp:* keys from initial state;
    # adk_live binds product_activity.bind_execution_surface("voice") for the live pump.
    from hushh_mcp.services.product_activity import bind_execution_surface

    ctx_without_temp_key = SimpleNamespace(
        user_id="hushh-handle-1",
        session=SimpleNamespace(id="voice_abc123"),
        state={"hussh:user_id": "firebase-uid-1"},
    )
    with bind_execution_surface("voice"):
        with action_tools.bind_live_voice_owner_scope(
            user_id="firebase-uid-1",
            session_id="voice_abc123",
            require_access=_require_access,
        ):
            uid3, blocked3 = await action_tools._information_read_user_id(ctx_without_temp_key)
    assert uid3 == "firebase-uid-1"
    assert blocked3 is None
    assert admitted_calls == 2


def test_revoke_public_invite_is_idempotent_for_already_revoked_link() -> None:
    """F27: retrying link revoke after a transient timeout returns the revoked link cleanly."""
    service = object.__new__(OneLocationAgentService)
    revoked_row = {
        "id": "11111111-1111-4111-8111-111111111111",
        "owner_user_id": "owner-1",
        "status": "revoked",
        "duration_hours": 1.0,
        "metadata": {},
    }
    calls = {"count": 0}

    def fake_execute_one(sql: str, _params: dict) -> dict | None:
        calls["count"] += 1
        if "UPDATE one_location_public_invites" in sql:
            return None
        return revoked_row

    service._execute_one = fake_execute_one  # type: ignore[method-assign]
    service._public_invite_payload = lambda row: {"id": row["id"], "status": row["status"]}  # type: ignore[method-assign]

    result = service._revoke_public_invite(
        owner_user_id="owner-1",
        invite_id="11111111-1111-4111-8111-111111111111",
    )
    assert result == {"id": "11111111-1111-4111-8111-111111111111", "status": "revoked"}
    assert calls["count"] == 2


def test_write_public_link_sets_bounded_lock_timeout() -> None:
    """F27: public-link writer bounds lock wait so heartbeat never stalls revoke for 2+ min."""
    executed_sql: list[str] = []
    fake_conn = MagicMock()
    fake_conn.execute.side_effect = lambda stmt, *_args, **_kwargs: executed_sql.append(str(stmt))

    class _Ctx:
        def __enter__(self) -> None:
            return None

        def __exit__(self, *_args: object) -> None:
            return None

    fake_service = SimpleNamespace(
        _event_bound_writer=lambda: _Ctx(),
        _key_writer_connection=fake_conn,
    )
    out = write_public_link(
        fake_service,
        owner="owner-1",
        action="location.revoke_public_link",
        invite_id="11111111-1111-4111-8111-111111111111",
        effect=lambda: {
            "invite": {"id": "11111111-1111-4111-8111-111111111111", "status": "revoked"}
        },
    )
    assert out["invite"]["status"] == "revoked"
    assert any("SET LOCAL lock_timeout" in sql for sql in executed_sql)


def test_view_self_skips_redundant_post_tool_summarization(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Report 5 latency fix: self-contained view_self cards skip redundant summarization."""
    from hushh_mcp.one_adk import location_chat_proposal, search_answer

    monkeypatch.setattr(search_answer, "_sole_search", lambda _inv, _name: True)
    tool_context = SimpleNamespace(
        state={location_chat_proposal.STATE_LOCATION_CHAT_CONVERSATION: True},
        actions=SimpleNamespace(skip_summarization=False),
        _invocation_context=object(),
    )
    out = location_chat_proposal.propose_location_action(
        action="view_self",
        complete_turn=False,
        tool_context=tool_context,
    )
    assert out["status"] == location_chat_proposal.PROPOSAL_READY
    assert tool_context.actions.skip_summarization is True
