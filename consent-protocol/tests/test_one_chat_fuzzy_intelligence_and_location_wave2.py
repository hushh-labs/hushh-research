"""Regression tests for Wave 1-3: fuzzy ticker intelligence, Location follow-ups, and batched FCM."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from google.adk.events import Event
from google.genai import types as genai_types

from hushh_mcp.one_adk.finance_market_tools import normalize_tickers
from hushh_mcp.one_adk.finance_ticker_resolver import resolve_ticker_symbol
from hushh_mcp.one_adk.follow_up_suggestions import synthesize_location_follow_ups
from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.services import one_location_agent_service as loc_svc
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission


def test_finance_ticker_resolver_handles_us_india_typos_and_preserves_explicit_tickers() -> None:
    # US names and common typos
    assert resolve_ticker_symbol("invidia") == "NVDA"
    assert resolve_ticker_symbol("nvdia") == "NVDA"
    assert resolve_ticker_symbol("aple") == "AAPL"
    assert resolve_ticker_symbol("microsft") == "MSFT"
    assert resolve_ticker_symbol("teslla") == "TSLA"
    assert resolve_ticker_symbol("Google") == "GOOGL"
    assert resolve_ticker_symbol("Berkshire Hathaway") == "BRK-B"
    assert resolve_ticker_symbol("alphebet") == "GOOGL"

    # Indian NSE large-caps & typos auto-resolve to .NS
    assert resolve_ticker_symbol("relaince") == "RELIANCE.NS"
    assert resolve_ticker_symbol("Tata Motors") == "TATAMOTORS.NS"
    assert resolve_ticker_symbol("HDFC Bank") == "HDFCBANK.NS"
    assert resolve_ticker_symbol("Infosys") == "INFY.NS"
    assert resolve_ticker_symbol("infosis") == "INFY.NS"
    assert resolve_ticker_symbol("TCS") == "TCS.NS"
    assert resolve_ticker_symbol("zomato") == "ETERNAL.NS"
    assert resolve_ticker_symbol("Nifty 50") == "^NSEI"
    assert resolve_ticker_symbol("bitcoin") == "BTC-USD"

    # Explicit exchange tickers and arbitrary short symbols pass through untouched
    assert resolve_ticker_symbol("RELIANCE.BO") == "RELIANCE.BO"
    assert resolve_ticker_symbol("2222.SR") == "2222.SR"
    assert resolve_ticker_symbol("^GSPC") == "^GSPC"
    assert resolve_ticker_symbol("XYZ") == "XYZ"
    assert resolve_ticker_symbol("TEST0") == "TEST0"

    # normalize_tickers preserves order and deduplicates resolved aliases
    assert normalize_tickers(["invidia", "NVDA", "Tata Motors", "relaince"]) == [
        "NVDA",
        "TATAMOTORS.NS",
        "RELIANCE.NS",
    ]


def test_synthesize_location_follow_ups_uses_save_my_soul_and_skips_errors() -> None:
    chips = synthesize_location_follow_ups(
        ["get_last_sos_summary"],
        answer_text="Your last Save My Soul alert was sent to 2 contacts and ended 10 minutes ago.",
    )
    assert len(chips) == 2
    assert all("SOS" not in chip for chip in chips)
    assert any("Save My Soul" in chip for chip in chips)

    assert (
        synthesize_location_follow_ups(
            ["get_my_location"],
            answer_text="Please enable location permission to check nearby places.",
        )
        == []
    )
    assert (
        synthesize_location_follow_ups(
            ["list_my_location_circles"],
            answer_text="Location is temporarily unavailable. Please try again.",
        )
        == []
    )


@pytest.mark.asyncio
async def test_native_chat_frames_synthesizes_location_follow_ups_only_without_blocking_proposal() -> (
    None
):
    async def read_only_source():
        yield Event(
            id="r1",
            invocation_id="inv-1",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c1",
                            name="list_my_location_circles",
                            response={"status": "ok", "circles": [{"name": "Family"}]},
                        )
                    )
                ],
            ),
        )
        yield Event(
            id="a1",
            invocation_id="inv-1",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="You have 1 Circle: Family.")],
            ),
        )

    frames = [
        frame
        async for frame in native_chat_frames(
            read_only_source,
            owner_id="owner-1",
            conversation_id="conv-1",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="loc-followups-test",
            announce_start=True,
            location_chat_review=True,
        )
    ]
    joined = b"".join(frames)
    assert b"suggest_follow_ups" in joined
    assert b"Share my location with a Circle" in joined


def test_submit_notification_batch_uses_send_each_and_cleans_stale_tokens(monkeypatch) -> None:
    class FakeUnregisteredError(Exception):
        pass

    class FakeSenderIdMismatchError(Exception):
        pass

    removed: list[tuple[str, str]] = []
    monkeypatch.setattr(loc_svc, "get_db", lambda: "fake-db")
    monkeypatch.setattr(
        loc_svc,
        "remove_stale_push_token",
        lambda _db, uid, tok: removed.append((uid, tok)),
    )

    class InlineExecutor:
        def submit(self, fn, *args, **kwargs):
            fn(*args, **kwargs)

    monkeypatch.setattr(loc_svc, "_NOTIFICATION_EXECUTOR", InlineExecutor())

    send_each = MagicMock(
        return_value=SimpleNamespace(
            responses=[
                SimpleNamespace(success=True, exception=None),
                SimpleNamespace(success=False, exception=FakeUnregisteredError("stale")),
                SimpleNamespace(success=True, exception=None),
            ]
        )
    )
    send_single = MagicMock()
    messaging = SimpleNamespace(
        send_each=send_each,
        send=send_single,
        UnregisteredError=FakeUnregisteredError,
        SenderIdMismatchError=FakeSenderIdMismatchError,
    )

    ok = loc_svc._submit_notification_batch(
        messaging=messaging,
        items=[("tok-1", "msg-1"), ("tok-stale", "msg-2"), ("tok-3", "msg-3")],
        notification_type="sos_alert",
        user_id="user-1",
    )
    assert ok is True
    send_each.assert_called_once_with(["msg-1", "msg-2", "msg-3"])
    send_single.assert_not_called()
    assert removed == [("user-1", "tok-stale")]


def test_location_and_finance_skills_have_zero_em_dashes_and_natural_language_guidance() -> None:
    skills_root = Path(__file__).resolve().parents[1] / "hushh_mcp" / "agents" / "one" / "skills"
    loc_skill = (skills_root / "location-and-safety" / "SKILL.md").read_text(encoding="utf-8")
    fin_skill = (skills_root / "finance-and-wallet" / "SKILL.md").read_text(encoding="utf-8")
    for text in (loc_skill, fin_skill):
        assert "\u2014" not in text
        assert "\u2013" not in text
    assert "checkout_nearby" in loc_skill
    assert "SMS (Save My Soul)" in loc_skill
    assert "Hinglish" in loc_skill
    assert "Hinglish" in fin_skill


@pytest.mark.asyncio
async def test_get_my_location_live_summary_covers_all_4_buckets_with_zero_coordinates(
    monkeypatch,
) -> None:
    from datetime import datetime, timedelta, timezone

    from hushh_mcp.one_adk import action_tools

    future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
    past = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()

    async def fake_owner(_ctx):
        return ("owner-live-1", None)

    async def fake_pod_loc(_uid):
        return {
            "ownerGrants": [
                {
                    "id": "g-priv",
                    "status": "active",
                    "shareKind": "share",
                    "recipientDisplayName": "Ankit Kumar Singh",
                    "expiresAt": future,
                    "createdAt": past,
                    "latitude": 18.52,
                    "longitude": 73.85,
                },
                {
                    "id": "g-chk",
                    "status": "active",
                    "shareKind": "check_in",
                    "recipientDisplayName": "Kushal Trivedi",
                    "expiresAt": future,
                },
                {
                    "id": "g-sms",
                    "status": "active",
                    "shareKind": "sos",
                    "recipientDisplayName": "Roopmann",
                    "expiresAt": future,
                },
                {
                    "id": "g-expired",
                    "status": "active",
                    "shareKind": "share",
                    "recipientDisplayName": "Old Share",
                    "expiresAt": past,
                },
            ],
            "recipientGrants": [
                {
                    "id": "g-in",
                    "status": "active",
                    "shareKind": "share",
                    "ownerDisplayName": "Manish",
                    "expiresAt": future,
                }
            ],
            "requests": [
                {
                    "id": "req-out",
                    "status": "pending",
                    "ownerUserId": "other-1",
                    "requesterUserId": "owner-live-1",
                    "ownerDisplayName": "Jhumma",
                    "expiresAt": future,
                }
            ],
        }

    async def fake_pod_summary(_uid):
        return {
            "publicLinks": {
                "links": [
                    {
                        "id": "lnk-1",
                        "status": "active",
                        "label": "Airport pickup",
                        "expiresAt": future,
                        "publicUrl": "https://secret.example/token-must-never-leak",
                    }
                ]
            },
            "checkinHistory": {
                "activeCheckIn": {
                    "active": True,
                    "place": "Pune Office",
                    "expiresAt": future,
                }
            },
        }

    monkeypatch.setattr(action_tools, "_information_read_user_id", fake_owner)
    monkeypatch.setattr(action_tools, "_pod_location_state", fake_pod_loc)
    monkeypatch.setattr(action_tools, "_pod_location_summary_state", fake_pod_summary)

    result = await action_tools.get_my_location_live_summary(SimpleNamespace(state={}))
    assert result["status"] == "ok"
    assert result["allClear"] is False
    assert [g["personName"] for g in result["activePrivateShares"]] == ["Ankit Kumar Singh"]
    assert [g["personName"] for g in result["activeCheckInShares"]] == ["Kushal Trivedi"]
    assert [g["personName"] for g in result["activeSaveMySoulAlerts"]] == ["Roopmann"]
    assert [g["personName"] for g in result["activeIncomingShares"]] == ["Manish"]
    assert [r["personName"] for r in result["pendingOutgoingRequests"]] == ["Jhumma"]
    assert result["activeNearbyCheckIn"]["place"] == "Pune Office"
    assert result["activePublicLinks"]["activeCount"] == 1
    assert (
        result["activePublicLinks"]["links"][0]["visibility"]
        == "Anyone with the link can see your live location until it ends."
    )
    assert result["activePrivateShares"][0]["precision"] == "Exact spot"
    assert result["activeSaveMySoulAlerts"][0]["precision"] == "Exact spot"
    serialized = str(result)
    assert "18.52" not in serialized
    assert "73.85" not in serialized
    assert "token-must-never-leak" not in serialized


@pytest.mark.asyncio
async def test_get_my_location_live_summary_excludes_self_and_includes_connection_invites(
    monkeypatch,
) -> None:
    from datetime import datetime, timedelta, timezone

    from hushh_mcp.one_adk import action_tools

    future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()

    async def fake_owner(_ctx):
        return ("owner-self-1", None)

    async def fake_pod_loc(_uid):
        return {
            "ownerGrants": [
                {
                    "id": "g-self",
                    "status": "active",
                    "ownerUserId": "owner-self-1",
                    "recipientUserId": "owner-self-1",
                    "recipientDisplayName": "Myself",
                    "expiresAt": future,
                },
                {
                    "id": "g-approx",
                    "status": "active",
                    "ownerUserId": "owner-self-1",
                    "recipientUserId": "friend-2",
                    "recipientDisplayName": "Kushal Trivedi",
                    "precision": "approximate",
                    "expiresAt": future,
                },
            ],
            "receivedGrants": [
                {
                    "id": "g-in-self",
                    "status": "active",
                    "ownerUserId": "owner-self-1",
                    "recipientUserId": "owner-self-1",
                    "ownerDisplayName": "Myself",
                    "expiresAt": future,
                },
                {
                    "id": "g-in-friend",
                    "status": "active",
                    "ownerUserId": "friend-3",
                    "recipientUserId": "owner-self-1",
                    "ownerDisplayName": "Ankit Kumar Singh",
                    "expiresAt": future,
                },
            ],
            "circleInvites": [
                {
                    "id": "ci-live",
                    "status": "active",
                    "ownerUserId": "owner-self-1",
                    "expiresAt": future,
                    "maxUses": 1,
                    "useCount": 0,
                    "inviteUrl": "https://secret.example/invite/MUST-NOT-LEAK",
                }
            ],
            "requests": [],
        }

    async def fake_pod_summary(_uid):
        return {"publicLinks": {"links": []}, "checkinHistory": {}}

    monkeypatch.setattr(action_tools, "_information_read_user_id", fake_owner)
    monkeypatch.setattr(action_tools, "_pod_location_state", fake_pod_loc)
    monkeypatch.setattr(action_tools, "_pod_location_summary_state", fake_pod_summary)

    result = await action_tools.get_my_location_live_summary(SimpleNamespace(state={}))
    assert [g["personName"] for g in result["activePrivateShares"]] == ["Kushal Trivedi"]
    assert result["activePrivateShares"][0]["precision"] == "Nearby area (~1 km)"
    assert [g["personName"] for g in result["activeIncomingShares"]] == ["Ankit Kumar Singh"]
    assert result["activeConnectionInvites"]["activeCount"] == 1
    assert "MUST-NOT-LEAK" not in str(result)


def test_history_projection_preserves_multi_proposal_compound_turn() -> None:
    from google.adk.events import Event
    from google.genai import types as genai_types

    from hushh_mcp.one_adk.history_projection import project_conversation_history

    ev_text = Event(
        id="ev-1",
        invocation_id="inv-compound",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part.from_text(text="Sharing with Ankit and requesting his location.")
            ],
        ),
    )
    prop1_id = "11111111-1111-4111-8111-111111111111"
    prop2_id = "22222222-2222-4222-8222-222222222222"
    ev_prop1 = Event(
        id="ev-2",
        invocation_id="inv-compound",
        author="one",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        name="propose_location_action",
                        response={
                            "status": "proposal_ready",
                            "type": "location.chat_action",
                            "id": prop1_id,
                            "action": "share_live",
                            "people": ["Ankit"],
                            "durationHours": 1,
                        },
                    )
                )
            ],
        ),
    )
    ev_prop2 = Event(
        id="ev-3",
        invocation_id="inv-compound",
        author="one",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        name="propose_location_action",
                        response={
                            "status": "proposal_ready",
                            "type": "location.chat_action",
                            "id": prop2_id,
                            "action": "ask",
                            "people": ["Ankit"],
                            "durationHours": 1,
                        },
                    )
                )
            ],
        ),
    )

    def _project(ev):
        text = "".join(p.text for p in (ev.content.parts or []) if getattr(p, "text", None))
        return text, None

    projected = project_conversation_history(
        [ev_text, ev_prop1, ev_prop2],
        conversation_id="conv-compound",
        limit=20,
        project_event=_project,
    )
    assert len(projected["messages"]) == 1
    meta = projected["messages"][0]["metadata"]
    assert meta["locationChatProposal"]["id"] == prop1_id
    assert [p["id"] for p in meta["locationChatProposals"]] == [prop1_id, prop2_id]


def test_before_one_tool_allows_follow_ups_on_receipt_private_turn_while_blocking_other_tools() -> (
    None
):
    from hushh_mcp.one_adk.agent_tree import _before_one_tool
    from hushh_mcp.one_adk.follow_up_suggestions import suggest_follow_ups
    from hushh_mcp.one_adk.message_reactions import react_to_message
    from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_PRIVATE

    ctx = SimpleNamespace(
        invocation_id="inv-priv-1",
        state={STATE_RECEIPT_PRIVATE: ["inv-priv-1"]},
    )
    assert (
        _before_one_tool(
            SimpleNamespace(name="suggest_follow_ups", func=suggest_follow_ups), {}, ctx
        )
        is None
    )
    assert (
        _before_one_tool(SimpleNamespace(name="react_to_message", func=react_to_message), {}, ctx)
        is None
    )
    blocked = _before_one_tool(SimpleNamespace(name="unrelated_tool", func=lambda: None), {}, ctx)
    assert blocked == {"status": "unavailable", "code": "receipt_result_turn_is_read_only"}


def test_prompt_kernel_multilingual_and_location_proposal_rules() -> None:
    from hushh_mcp.one_adk.location_chat_proposal import (
        LOCATION_CHAT_INSTRUCTION,
        LOCATION_CHAT_TYPED_INSTRUCTION,
    )
    from hushh_mcp.one_adk.prompt_kernel import build_static_root_kernel

    kernel = build_static_root_kernel(manifest_instruction="Base.", persona_grounding="Persona.")
    assert "Hinglish" in kernel
    assert "in plain English" not in kernel
    for text in (LOCATION_CHAT_INSTRUCTION, LOCATION_CHAT_TYPED_INSTRUCTION):
        assert "get_my_location_live_summary" in text
        assert "inform my SMS circle" in text
        assert "\u2014" not in text
        assert "\u2013" not in text
