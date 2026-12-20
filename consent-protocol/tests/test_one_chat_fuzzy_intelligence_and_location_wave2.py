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
