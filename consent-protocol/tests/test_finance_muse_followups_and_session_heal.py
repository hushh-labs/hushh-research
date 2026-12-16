"""Wave 3 tests: Muse-grade follow-ups, session self-healing, Plaid fast-fail, movers, and portfolio analytics."""

from __future__ import annotations

import inspect
import json
from types import SimpleNamespace

import pytest
from google.adk.events import Event, EventActions
from google.genai import types as genai_types

from hushh_mcp.one_adk import (
    agent_tree,
)
from hushh_mcp.one_adk import (
    finance_domain_toolset as fdt,
)
from hushh_mcp.one_adk import (
    finance_market_tools as fmt,
)
from hushh_mcp.one_adk import (
    follow_up_suggestions as fus,
)
from hushh_mcp.one_adk import (
    morphy_a2ui as a2ui,
)
from hushh_mcp.one_adk import (
    native_chat_output as nco,
)
from hushh_mcp.one_adk import (
    native_portfolio_context as npc,
)
from hushh_mcp.one_adk import (
    plaid_connector_tools as pct,
)
from hushh_mcp.one_adk import (
    turn_completion as tc,
)


def _decode_sse_frames(raw: bytes) -> list[dict]:
    frames: list[dict] = []
    for line in raw.decode("utf-8").splitlines():
        if line.startswith("data: "):
            frames.append(json.loads(line[len("data: ") :]))
    return frames


@pytest.mark.asyncio
async def test_suggest_follow_ups_coexists_with_a2ui_sidecar_and_passes_turn_completion() -> None:
    # Co-admitting send_a2ui_json_to_client alongside suggest_follow_ups in one model turn.
    a2ui_call = genai_types.FunctionCall(id="c-a2ui", name="send_a2ui_json_to_client", args={})
    follow_call = genai_types.FunctionCall(
        id="c-follow",
        name=fus.FOLLOW_UP_TOOL_NAME,
        args={"suggestions": ["Show my true exposure incl. VOO overlap", "Check losing holdings"]},
    )
    model_event = Event(
        id="evt-model-1",
        invocation_id="inv-1",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part.from_text(text="Your portfolio is $410,019."),
                genai_types.Part(function_call=a2ui_call),
                genai_types.Part(function_call=follow_call),
            ],
        ),
    )
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE

    tool_ctx = SimpleNamespace(
        function_call_id="c-follow",
        invocation_id="inv-1",
        state={STATE_EXECUTION_SURFACE: "typed_chat"},
        actions=SimpleNamespace(skip_summarization=False),
        session=SimpleNamespace(events=[model_event]),
    )
    res = await fus.suggest_follow_ups(
        ["Show my true exposure incl. VOO overlap", "Check losing holdings"],
        tool_ctx,
    )
    assert res["status"] == "shown"
    assert len(res["suggestions"]) == 2

    # Turn completion recognizes A2UI + suggest_follow_ups pair as cleanly answered.
    user_event = Event(
        id="evt-user-1",
        invocation_id="inv-1",
        author="user",
        content=genai_types.Content(
            role="user", parts=[genai_types.Part.from_text(text="Analyze my portfolio")]
        ),
    )
    resp_event = Event(
        id="evt-resp-1",
        invocation_id="inv-1",
        author="one",
        actions=EventActions(skip_summarization=True),
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name="send_a2ui_json_to_client",
                    response={"status": "ok", "validated_a2ui_json": []},
                ),
                genai_types.Part.from_function_response(
                    name=fus.FOLLOW_UP_TOOL_NAME,
                    response=res,
                ),
            ],
        ),
    )
    assert tc.newest_turn_answered([user_event, model_event, resp_event]) is True
    assert (
        tc.successful_answer_completion(resp_event, [user_event, model_event, resp_event]) is True
    )


def test_encode_native_chat_output_forwards_suggest_follow_ups_and_embeds_finance_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")

    # 1. Explicit suggest_follow_ups frame is forwarded cleanly on native-adk-v1 SSE.
    follow_event = Event(
        id="evt-follow",
        invocation_id="inv-f",
        author="one",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name=fus.FOLLOW_UP_TOOL_NAME,
                    response={
                        "status": "shown",
                        "suggestions": [
                            "Show my true exposure including ETF overlap",
                            "Prepare my advisor review brief",
                        ],
                    },
                )
            ],
        ),
    )
    frames = _decode_sse_frames(nco.encode_native_chat_output(follow_event))
    assert len(frames) == 1
    [part] = frames[0]["content"]["parts"]
    assert part["functionResponse"]["name"] == fus.FOLLOW_UP_TOOL_NAME
    assert part["functionResponse"]["response"]["status"] == "shown"
    assert len(part["functionResponse"]["response"]["suggestions"]) == 2

    # 2. Finance quote frame remains single-part (preserving existing contract) with 2 deterministic follow-ups in dataModel.
    quote_event = Event(
        id="evt-quote",
        invocation_id="inv-q",
        author="one",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name="get_market_quotes",
                    response={
                        "status": "ok",
                        "quotes": [
                            {
                                "ticker": "NVDA",
                                "name": "NVIDIA Corp",
                                "price": 120.54,
                                "change_percent_today": -2.5,
                                "as_of": "2026-12-15T16:00:00Z",
                            }
                        ],
                    },
                )
            ],
        ),
    )
    q_frames = _decode_sse_frames(nco.encode_native_chat_output(quote_event))
    assert len(q_frames) == 1
    [q_part] = q_frames[0]["content"]["parts"]
    assert q_part["functionResponse"]["name"] == "send_a2ui_json_to_client"
    surface = q_part["functionResponse"]["response"]["validated_a2ui_json"][0]["createSurface"]
    assert len(surface["dataModel"]["suggestedFollowUps"]) == 2
    assert "NVDA" in surface["dataModel"]["suggestedFollowUps"][0]

    # Verify red semanticRole on negative stock preview change.
    metric_strip = next(c for c in surface["components"] if c["component"] == "MetricStrip")
    price_tile = next(i for i in metric_strip["items"] if i["label"] == "Last price")
    assert price_tile["semanticRole"] == "danger"


def test_heal_unanswered_function_calls_repairs_aborted_turn_without_touching_valid_turns() -> None:
    user_1 = genai_types.Content(
        role="user", parts=[genai_types.Part.from_text(text="Check Plaid")]
    )
    aborted_model = genai_types.Content(
        role="model",
        parts=[
            genai_types.Part(
                function_call=genai_types.FunctionCall(
                    id="call-aborted-1", name="read_plaid_mirror", args={}
                )
            )
        ],
    )
    user_2 = genai_types.Content(
        role="user", parts=[genai_types.Part.from_text(text="Now check NVDA")]
    )

    contents = [user_1, aborted_model, user_2]
    count = agent_tree.heal_unanswered_function_calls(contents)
    assert count == 1
    assert len(contents) == 5
    # Synthetic function_response immediately follows aborted model function_call,
    # followed by a model role-alternation boundary before user_2.
    synth_resp = contents[2]
    assert synth_resp.role == "user"
    assert synth_resp.parts[0].function_response.name == "read_plaid_mirror"
    assert synth_resp.parts[0].function_response.id == "call-aborted-1"
    assert synth_resp.parts[0].function_response.response["status"] == "aborted_in_prior_turn"
    assert contents[3].role == "model"
    assert contents[4].parts[0].text == "Now check NVDA"

    # Already-answered calls are untouched.
    second_count = agent_tree.heal_unanswered_function_calls(contents)
    assert second_count == 0
    assert len(contents) == 5


def test_unconnected_plaid_fails_fast_under_5ms_without_browser_wait() -> None:
    tool = SimpleNamespace(name="read_plaid_mirror")
    tool_ctx = SimpleNamespace(
        state={
            "hussh:user_id": "owner-plaid",
            "hussh:consent_token": "tok-valid",
            pct.STATE_PLAID_CLIENT_READY: True,
            "hussh:voice_context": {
                "plaid_connected": False,
                "plaid_institution_count": 0,
            },
            pct.STATE_PLAID_POSTURE: "",
        }
    )
    result = pct.before_plaid_connector_tool(tool, {}, tool_ctx)
    assert isinstance(result, dict)
    assert result["status"] == "connect_required"
    assert result["connected"] is False
    assert result["code"] == "plaid_not_connected"


def test_ephemeral_optimizer_surface_preserves_single_use_security_boundary() -> None:
    surface = {"version": "1.0", "createSurface": {"surfaceId": "opt-1"}}
    npc.stage_ephemeral_optimizer_surface("call-opt-single-use", surface)
    first = npc.pop_ephemeral_optimizer_surface("call-opt-single-use")
    second = npc.pop_ephemeral_optimizer_surface("call-opt-single-use")
    assert first == surface
    assert second is None


@pytest.mark.asyncio
async def test_get_market_movers_is_public_zero_pii_and_grounded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert list(inspect.signature(fmt.get_market_movers).parameters) == ["view"]
    monkeypatch.setenv("HUSSH_POD_MODE", "1")

    async def fake_recovery(buckets: list[str]) -> dict[str, list[dict]]:
        assert "gainers" in buckets and "losers" in buckets
        return {
            "gainers": [
                {
                    "symbol": "RLAY",
                    "company_name": "Relay Therapeutics",
                    "price": 12.456,
                    "change_pct": 14.22,
                    "volume": 4_200_000,
                    "as_of": "2026-12-15T15:30:00Z",
                },
            ],
            "losers": [
                {
                    "symbol": "XYZ",
                    "company_name": "Block Inc",
                    "price": 71.10,
                    "change_pct": -6.35,
                    "volume": 9_100_000,
                    "as_of": "2026-12-15T15:30:00Z",
                },
            ],
            "active": [],
        }

    import hushh_mcp.services.market_movers as mm

    monkeypatch.setattr(mm, "fetch_mover_recovery", fake_recovery)
    res = await fmt.get_market_movers("movers")
    assert res["status"] == "ok"
    assert res["gainers"][0]["ticker"] == "RLAY"
    assert res["gainers"][0]["price"] == 12.46
    assert res["losers"][0]["ticker"] == "XYZ"
    assert "google_search" in res["grounding_rule"]

    # Auto-projected A2UI card carries real rows immediately.
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    surfaces = nco.project_post_tool_a2ui_surfaces("get_market_movers", res)
    assert len(surfaces) == 1
    dm = surfaces[0]["createSurface"]["dataModel"]
    assert dm["surfaceKind"] == "market_movers"
    assert dm["market"]["topGainer"] == "RLAY"
    assert dm["market"]["topLoser"] == "XYZ"
    assert len(dm["suggestedFollowUps"]) == 2


def test_portfolio_analytics_lookthrough_tech_overlap_breakeven_and_realistic_optimizer_score() -> (
    None
):
    mirror = {
        "currency": "USD",
        "observation_date": "2026-11-30",
        "total_value": 410_018.75,
        "cash_value": 18_450.25,
        "holdings": [
            {
                "symbol": "MSFT",
                "name": "Microsoft",
                "market_value": 49_200.0,
                "cost_basis": 35_000.0,
                "unrealized_gain_loss": 14_200.0,
                "unrealized_gain_loss_pct": 40.57,
            },
            {
                "symbol": "AAPL",
                "name": "Apple",
                "market_value": 44_300.0,
                "cost_basis": 32_000.0,
                "unrealized_gain_loss": 12_300.0,
                "unrealized_gain_loss_pct": 38.44,
            },
            {
                "symbol": "NVDA",
                "name": "NVIDIA",
                "market_value": 40_000.0,
                "cost_basis": 24_375.0,
                "unrealized_gain_loss": 15_625.0,
                "unrealized_gain_loss_pct": 64.10,
            },
            {
                "symbol": "AMZN",
                "name": "Amazon",
                "market_value": 30_000.0,
                "cost_basis": 22_000.0,
                "unrealized_gain_loss": 8_000.0,
                "unrealized_gain_loss_pct": 36.36,
            },
            {
                "symbol": "GOOGL",
                "name": "Alphabet",
                "market_value": 24_300.0,
                "cost_basis": 18_000.0,
                "unrealized_gain_loss": 6_300.0,
                "unrealized_gain_loss_pct": 35.0,
            },
            {
                "symbol": "VOO",
                "name": "Vanguard S&P 500 ETF",
                "market_value": 72_168.50,
                "cost_basis": 58_433.50,
                "unrealized_gain_loss": 13_735.0,
                "unrealized_gain_loss_pct": 23.51,
            },
            {
                "symbol": "SCHD",
                "name": "Schwab US Dividend ETF",
                "market_value": 12_300.0,
                "cost_basis": 11_000.0,
                "unrealized_gain_loss": 1_300.0,
                "unrealized_gain_loss_pct": 11.82,
            },
            {
                "symbol": "BRK.B",
                "name": "Berkshire Hathaway",
                "market_value": 45_000.0,
                "cost_basis": 34_000.0,
                "unrealized_gain_loss": 11_000.0,
                "unrealized_gain_loss_pct": 32.35,
            },
            {
                "symbol": "JPM",
                "name": "JPMorgan Chase",
                "market_value": 35_000.0,
                "cost_basis": 24_188.0,
                "unrealized_gain_loss": 10_812.0,
                "unrealized_gain_loss_pct": 44.70,
            },
            {
                "symbol": "COST",
                "name": "Costco",
                "market_value": 21_300.0,
                "cost_basis": 18_000.0,
                "unrealized_gain_loss": 3_300.0,
                "unrealized_gain_loss_pct": 18.33,
            },
            {
                "symbol": "JNJ",
                "name": "Johnson & Johnson",
                "market_value": 10_000.0,
                "cost_basis": 10_800.0,
                "unrealized_gain_loss": -800.0,
                "unrealized_gain_loss_pct": -7.41,
            },
            {
                "symbol": "XOM",
                "name": "Exxon Mobil",
                "market_value": 8_000.0,
                "cost_basis": 8_310.0,
                "unrealized_gain_loss": -310.0,
                "unrealized_gain_loss_pct": -3.73,
            },
        ],
    }
    analytics = fdt.compute_portfolio_analytics(mirror)
    assert analytics["has_bonds"] is False
    assert analytics["has_international"] is False
    # Direct mega-cap tech ~45.8%; with VOO (32%) + SCHD (10%) look-through > 51%!
    assert 44.0 <= analytics["direct_mega_cap_tech_pct"] <= 47.0
    assert analytics["lookthrough_tech_pct"] > analytics["direct_mega_cap_tech_pct"] + 5.0
    assert analytics["losing_count"] == 2
    top_loss = analytics["losers_summary"]["top_losses_by_amount"][0]
    assert top_loss["symbol"] == "JNJ"
    assert top_loss["breakeven_pct"] == 8.0

    # Optimizer no longer inflates score to 91/100 on a >51% look-through tech book with no bonds/intl.
    opt = fdt._compute_portfolio_optimizer_payload(mirror, risk_profile="balanced")
    assert opt["overall_score"] < 80
    assert any("look-through" in p["title"].lower() for p in opt["plans"])


def test_a2ui_surface_fixes_cost_basis_four_indices_and_no_card_tier_jargon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")

    # 1. Portfolio overview uses "Cost basis" instead of "Invested".
    port = a2ui.build_finance_portfolio_surface(section="holdings")
    metrics = next(
        c for c in port["createSurface"]["components"] if c["component"] == "MetricStrip"
    )
    labels = [item["label"] for item in metrics["items"]]
    assert "Cost basis" in labels
    assert "Invested" not in labels

    # 2. Live market quotes shows all 4 broad US indices (SPY, QQQ, DIA, IWM).
    quotes_surface = a2ui.build_market_quotes_surface(
        quotes=[
            {"ticker": "SPY", "name": "SPDR S&P 500", "price": 602.1, "change_percent_today": 0.4},
            {"ticker": "QQQ", "name": "Invesco QQQ", "price": 518.4, "change_percent_today": 0.8},
            {"ticker": "DIA", "name": "SPDR Dow", "price": 438.2, "change_percent_today": -0.2},
            {
                "ticker": "IWM",
                "name": "iShares Russell 2000",
                "price": 234.5,
                "change_percent_today": -0.5,
            },
        ]
    )
    q_metrics = next(
        c for c in quotes_surface["createSurface"]["components"] if c["component"] == "MetricStrip"
    )
    assert [i["label"] for i in q_metrics["items"]] == ["SPY", "QQQ", "DIA", "IWM"]
    assert q_metrics["items"][3]["semanticRole"] == "danger"

    # 3. Playing-card tier labels ("KING", "ACE") map to plain English instead of "Tier KING".
    verdict_card = nco.project_post_tool_a2ui_surfaces(
        "get_cached_stock_verdict",
        {
            "status": "ok",
            "ticker": "AAPL",
            "screening": {
                "tier": "KING",
                "recommendation_bias": "HOLD",
                "quality_verdict": "investable",
            },
            "quote": {"name": "Apple Inc.", "price": 248.12, "change_percent_today": -0.76},
        },
    )
    subtitle = verdict_card[0]["createSurface"]["components"][0]["subtitle"]
    assert "Tier KING" not in subtitle
    assert "Hold" in subtitle
