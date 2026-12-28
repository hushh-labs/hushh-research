"""Wave 3 tests: Muse-grade follow-ups, session self-healing, Plaid fast-fail, movers, and portfolio analytics."""

from __future__ import annotations

import asyncio
import inspect
import json
import math
from types import SimpleNamespace

import pytest
from google.adk.events import Event, EventActions
from google.genai import types as genai_types

from api.routes.one.agent_context import sanitize_agent_context
from hushh_mcp.one_adk import (
    agent_tree,
)
from hushh_mcp.one_adk import (
    external_read_boundary as erb,
)
from hushh_mcp.one_adk import (
    external_read_projection as erp,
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
    morphy_a2ui_toolset as a2ui_toolset,
)
from hushh_mcp.one_adk import (
    native_chat_output as nco,
)
from hushh_mcp.one_adk import (
    native_plaid_context as npc_plaid,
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
from hushh_mcp.one_adk.request_secrets import store_request_secret
from hushh_mcp.one_adk.state_keys import STATE_USER_ID


def _decode_sse_frames(raw: bytes) -> list[dict]:
    frames: list[dict] = []
    for line in raw.decode("utf-8").splitlines():
        if line.startswith("data: "):
            frames.append(json.loads(line[len("data: ") :]))
    return frames


@pytest.mark.asyncio
async def test_suggest_follow_ups_coexists_with_real_a2ui_card_offered_and_sealed_receipt() -> None:
    """Real send_a2ui_json_to_client('card_offered') + sealed projection passes turn completion."""
    state: dict = {
        erb.STATE_EXECUTION_SURFACE: "typed_chat",
        a2ui_toolset.STATE_NATIVE_VISUAL_CHAT: True,
        STATE_USER_ID: "owner-1",
        "hussh:consent_token": "tok-1",
    }
    a2ui_call = genai_types.FunctionCall(
        id="c-a2ui",
        name=a2ui_toolset.A2UI_TOOL_NAME,
        args={"component": "SavedPortfolio", "section": "holdings"},
    )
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

    a2ui_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-a2ui",
        invocation_id="inv-1",
        state=state,
        actions=SimpleNamespace(skip_summarization=None),
        session=SimpleNamespace(events=[model_event]),
    )
    a2ui_res = a2ui_toolset.send_a2ui_json_to_client(
        a2ui_ctx, component="SavedPortfolio", section="holdings"
    )
    assert a2ui_res["status"] == "card_offered"
    assert a2ui_res.get("validated_a2ui_json")

    follow_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-follow",
        invocation_id="inv-1",
        state=state,
        actions=SimpleNamespace(skip_summarization=False),
        session=SimpleNamespace(events=[model_event]),
    )
    follow_res = await fus.suggest_follow_ups(
        ["Show my true exposure incl. VOO overlap", "Check losing holdings"],
        follow_ctx,
    )
    assert follow_res["status"] == "shown"
    assert follow_ctx.actions.skip_summarization is True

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
                    name=a2ui_toolset.A2UI_TOOL_NAME,
                    response=a2ui_res,
                ),
                genai_types.Part.from_function_response(
                    name=fus.FOLLOW_UP_TOOL_NAME,
                    response=follow_res,
                ),
            ],
        ),
    )
    assert tc.newest_turn_answered([user_event, model_event, resp_event]) is True
    assert (
        tc.successful_answer_completion(resp_event, [user_event, model_event, resp_event]) is True
    )

    # Sealed durable_external_read_projection strips status & validated_a2ui_json,
    # keeping a2uiHistorySurfaces / financeHistoryReceipt — newest_turn_answered stays True.
    from google.adk.sessions import Session

    session = Session(
        id="sess-seal",
        app_name="one",
        user_id="owner-1",
        state={},
        events=[user_event, model_event, resp_event],
    )
    sealed = erp.durable_external_read_projection(session)
    sealed_resp = sealed.events[-1]
    sealed_a2ui_payload = sealed_resp.content.parts[0].function_response.response
    assert sealed_a2ui_payload.get("content_redacted") is True
    assert "status" not in sealed_a2ui_payload
    assert tc.newest_turn_answered(sealed.events) is True
    assert tc.successful_answer_completion(sealed_resp, sealed.events) is True


@pytest.mark.asyncio
async def test_failed_or_blocked_a2ui_sidecar_negative_controls_never_skip_summarization() -> None:
    """invalid_a2ui_surface or blocked A2UI never lets parallel suggest_follow_ups close the turn."""
    # Case 1: suggest_follow_ups runs BEFORE invalid send_a2ui_json_to_client -> dry-run rejects!
    state_invalid: dict = {
        erb.STATE_EXECUTION_SURFACE: "typed_chat",
        a2ui_toolset.STATE_NATIVE_VISUAL_CHAT: True,
        STATE_USER_ID: "owner-1",
        "hussh:consent_token": "tok-1",
    }
    bad_a2ui_call = genai_types.FunctionCall(
        id="c-bad-a2ui",
        name=a2ui_toolset.A2UI_TOOL_NAME,
        args={"component": "NonExistentComponent"},
    )
    follow_call = genai_types.FunctionCall(
        id="c-follow-bad",
        name=fus.FOLLOW_UP_TOOL_NAME,
        args={"suggestions": ["Check SPY", "Check QQQ"]},
    )
    model_event = Event(
        id="evt-m-bad",
        invocation_id="inv-bad",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part.from_text(text="Here is a card."),
                genai_types.Part(function_call=follow_call),
                genai_types.Part(function_call=bad_a2ui_call),
            ],
        ),
    )
    follow_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-follow-bad",
        invocation_id="inv-bad",
        state=state_invalid,
        actions=SimpleNamespace(skip_summarization=False),
        session=SimpleNamespace(events=[model_event]),
    )
    res_follow = await fus.suggest_follow_ups(["Check SPY", "Check QQQ"], follow_ctx)
    assert res_follow["status"] == "ignored"
    assert follow_ctx.actions.skip_summarization is False

    # Case 2: send_a2ui_json_to_client returns blocked via before_tool_callback -> after_external_read_tool records & forces skip_summarization=False.
    blocked_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-bad-a2ui",
        invocation_id="inv-bad",
        state=state_invalid,
        actions=SimpleNamespace(skip_summarization=True),
        session=SimpleNamespace(events=[model_event]),
    )
    erb.after_external_read_tool(
        SimpleNamespace(name=a2ui_toolset.A2UI_TOOL_NAME),
        {},
        blocked_ctx,
        {"status": "blocked", "reason": "connector_read_complete"},
    )
    assert blocked_ctx.actions.skip_summarization is False
    assert state_invalid[a2ui_toolset.STATE_A2UI_SIDECAR_OUTCOMES]["c-bad-a2ui"] == "blocked"

    # Turn completion rejects failed / blocked A2UI responses.
    user_event = Event(
        id="evt-u-bad",
        invocation_id="inv-bad",
        author="user",
        content=genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="Show")]),
    )
    for bad_payload in (
        {"status": "invalid_a2ui_surface"},
        {"status": "blocked"},
        {"content_redacted": True},
    ):
        bad_resp = Event(
            id="evt-r-bad",
            invocation_id="inv-bad",
            author="one",
            actions=EventActions(skip_summarization=True),
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part.from_function_response(
                        name=a2ui_toolset.A2UI_TOOL_NAME,
                        response=bad_payload,
                    ),
                    genai_types.Part.from_function_response(
                        name=fus.FOLLOW_UP_TOOL_NAME,
                        response={"status": "shown", "suggestions": ["Check SPY", "Check QQQ"]},
                    ),
                ],
            ),
        )
        assert tc.newest_turn_answered([user_event, model_event, bad_resp]) is False
        assert (
            tc.successful_answer_completion(bad_resp, [user_event, model_event, bad_resp]) is False
        )


def test_encode_native_chat_output_preserves_three_follow_ups_normalizes_and_never_injects_on_surfaces(
    monkeypatch: pytest.MonkeyPatch,
) -> None:

    # 1. Explicit suggest_follow_ups preserves up to 3 valid suggestions and strips control chars.
    follow_event = Event(
        id="evt-follow-3",
        invocation_id="inv-f3",
        author="one",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name=fus.FOLLOW_UP_TOOL_NAME,
                    response={
                        "status": "shown",
                        "suggestions": [
                            "Check my\ncalendar tomorrow",
                            "Summarize unread emails",
                            "Review my weekly goals",
                            "Extra fourth chip dropped",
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
    assert part["functionResponse"]["response"]["suggestions"] == [
        "Check my calendar tomorrow",
        "Summarize unread emails",
        "Review my weekly goals",
    ]

    # 2. Malformed / over-length (>80 char) suggestions are rejected via normalize_follow_ups().
    bad_follow_event = Event(
        id="evt-follow-bad",
        invocation_id="inv-fb",
        author="one",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name=fus.FOLLOW_UP_TOOL_NAME,
                    response={
                        "status": "shown",
                        "suggestions": [
                            "x" * 95,
                            "Only one valid chip",
                        ],
                    },
                )
            ],
        ),
    )
    assert _decode_sse_frames(nco.encode_native_chat_output(bad_follow_event)) == []

    # 3. Finance surfaces do NOT unconditionally inject suggestedFollowUps onto dataModel.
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
    assert "suggestedFollowUps" not in surface["dataModel"]

    # Verify red semanticRole on negative stock preview change.
    metric_strip = next(c for c in surface["components"] if c["component"] == "MetricStrip")
    price_tile = next(i for i in metric_strip["items"] if i["label"] == "Last price")
    assert price_tile["semanticRole"] == "danger"


def test_heal_unanswered_function_calls_covers_stripped_ids_partial_aborts_immutability_and_outcomes() -> (
    None
):
    # 1. Stripped-ID duplicate same-name parallel calls + partial parallel abort + immutability.
    user_1 = genai_types.Content(
        role="user", parts=[genai_types.Part.from_text(text="Compare quotes")]
    )
    model_parallel = genai_types.Content(
        role="model",
        parts=[
            genai_types.Part(
                function_call=genai_types.FunctionCall(
                    id=None, name="get_market_quotes", args={"tickers": ["NVDA"]}
                )
            ),
            genai_types.Part(
                function_call=genai_types.FunctionCall(
                    id=None, name="get_market_quotes", args={"tickers": ["META"]}
                )
            ),
        ],
    )
    partial_resp = genai_types.Content(
        role="user",
        parts=[
            genai_types.Part.from_function_response(
                name="get_market_quotes", response={"status": "ok", "quotes": []}
            )
        ],
    )
    user_2 = genai_types.Content(
        role="user", parts=[genai_types.Part.from_text(text="Now check AAPL")]
    )

    contents = [user_1, model_parallel, partial_resp, user_2]
    count = agent_tree.heal_unanswered_function_calls(contents)
    assert count == 1
    # Original partial_resp object is NEVER mutated in place.
    assert len(partial_resp.parts) == 1
    # Strict alternation: ['user', 'model', 'user', 'model', 'user']!
    assert [c.role for c in contents] == ["user", "model", "user", "model", "user"]
    assert len(contents[2].parts) == 2
    assert contents[2].parts[1].function_response.response["status"] == "interrupted_read"
    assert "answer fresh" not in str(contents[2].parts[1].function_response.response).lower()
    # Idempotent on second pass.
    assert agent_tree.heal_unanswered_function_calls(contents) == 0

    # 2. nxt.role == "model" does NOT insert duplicate consecutive model turns.
    aborted_side_effect = genai_types.Content(
        role="model",
        parts=[
            genai_types.Part(
                function_call=genai_types.FunctionCall(
                    id="call-mail-1", name="send_gmail_message", args={}
                )
            )
        ],
    )
    next_model = genai_types.Content(
        role="model", parts=[genai_types.Part.from_text(text="Earlier recovery text.")]
    )
    seq_model = [user_1, aborted_side_effect, next_model]
    assert agent_tree.heal_unanswered_function_calls(seq_model) == 1
    assert [c.role for c in seq_model] == ["user", "model", "user", "model"]
    side_resp = seq_model[2].parts[0].function_response.response
    assert side_resp["status"] == "interrupted_unknown_outcome"
    assert "answer the current user request fresh" not in side_resp["note"].lower()

    # 3. Aborted confirmation reports confirmed: False.
    aborted_confirm = genai_types.Content(
        role="model",
        parts=[
            genai_types.Part(
                function_call=genai_types.FunctionCall(
                    id="call-conf-1", name="adk_request_confirmation", args={}
                )
            )
        ],
    )
    seq_confirm = [user_1, aborted_confirm, user_2]
    assert agent_tree.heal_unanswered_function_calls(seq_confirm) == 1
    conf_resp = seq_confirm[2].parts[0].function_response.response
    assert conf_resp["confirmed"] is False
    assert [c.role for c in seq_confirm] == ["user", "model", "user", "model", "user"]

    # 4. Trailing orphan at end of contents is healed before dynamic context / queued input.
    seq_trailing = [user_1, aborted_side_effect]
    assert agent_tree.heal_unanswered_function_calls(seq_trailing) == 1
    assert [c.role for c in seq_trailing] == ["user", "model", "user"]

    # 5. Root callback order runs healer BEFORE timed_one_before_model and keeps club_queued_input[-2].
    from hushh_mcp.one_adk.agui_turn_timing import timed_one_before_model
    from hushh_mcp.one_adk.chat_memory import chat_memory_before_model
    from hushh_mcp.one_adk.queued_input import club_queued_input

    root = agent_tree.build_one_root_agent()
    cbs = root.canonical_before_model_callbacks
    assert cbs.index(agent_tree.heal_unanswered_function_calls_before_model) < cbs.index(
        timed_one_before_model
    )
    assert cbs[-2:] == [club_queued_input, chat_memory_before_model]


def test_plaid_fast_guard_uses_real_sanitize_agent_context_handles_strings_connected_users_and_cleanup() -> (
    None
):
    tool = SimpleNamespace(name="read_plaid_mirror")

    # 1. Real sanitize_agent_context nested screen_state + authoritative unconnected -> <5ms fast-fail & pending cleanup.
    sanitized_unconnected = sanitize_agent_context(
        {
            "screen": "agent_chat",
            "screen_state": {
                "plaid_connected": False,
                "plaid_institution_count": 0,
            },
        }
    )
    state_unconnected: dict = {
        "hussh:user_id": "owner-plaid",
        "hussh:consent_token": "tok-valid",
        pct.STATE_PLAID_CLIENT_READY: True,
        pct.STATE_PLAID_AUTHORITATIVE_CONNECTED: False,
        "hussh:voice_context": sanitized_unconnected,
        pct.STATE_PLAID_POSTURE: "",
        pct.STATE_PLAID_PENDING: {
            "call-stale": {"operation": "read_plaid_mirror", "issued_at": 1e12}
        },
    }

    # plaid_after_model must skip registering STATE_PLAID_PENDING for fast-unconnected calls.
    model_resp = SimpleNamespace(
        partial=False,
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="call-fast-1", name="read_plaid_mirror", args={"mirror": "all"}
                    )
                )
            ],
        ),
    )
    pct.plaid_after_model(SimpleNamespace(state=state_unconnected), model_resp)
    assert "call-fast-1" not in state_unconnected[pct.STATE_PLAID_PENDING]

    # NativePlaidContext.offer must NOT emit event: plaid_context when fast_unconnected=True.
    plaid_ctx = npc_plaid.NativePlaidContext(
        "owner-plaid",
        "thread-1",
        "run-1",
        b"binding-bytes",
        fast_unconnected=pct.is_plaid_fast_unconnected(state_unconnected),
    )
    offer_event = Event(
        id="evt-plaid-offer",
        invocation_id="inv-p",
        author="one",
        content=model_resp.content,
    )
    assert plaid_ctx.offer(offer_event) is None
    assert not plaid_ctx._futures_by_call

    # before_plaid_connector_tool returns connect_required and clears any pre-existing pending slot.
    res = pct.before_plaid_connector_tool(
        tool,
        {"mirror": "all"},
        SimpleNamespace(state=state_unconnected, function_call_id="call-stale"),
    )
    assert isinstance(res, dict)
    assert res["status"] == "connect_required"
    assert res["connected"] is False
    assert res["code"] == "plaid_not_connected"
    assert "call-stale" not in state_unconnected[pct.STATE_PLAID_PENDING]

    # 2. String / bool plaid_institution_count never raises ValueError and never misfires.
    for bad_count in ("none", "0", False, True):
        sanitized_bad = sanitize_agent_context(
            {
                "screen": "agent_chat",
                "screen_state": {
                    "plaid_connected": False,
                    "plaid_institution_count": bad_count,
                },
            }
        )
        state_bad = {
            "hussh:user_id": "owner-plaid",
            "hussh:consent_token": "tok-valid",
            pct.STATE_PLAID_CLIENT_READY: True,
            pct.STATE_PLAID_AUTHORITATIVE_CONNECTED: False,
            "hussh:voice_context": sanitized_bad,
            pct.STATE_PLAID_POSTURE: "",
        }
        assert pct.is_plaid_fast_unconnected(state_bad) is False
        out = pct.before_plaid_connector_tool(
            tool, {"mirror": "all"}, SimpleNamespace(state=state_bad, function_call_id="c-str")
        )
        assert out is None

    # 3. Negative controls: connected user (posture present, authoritative True, or stale unverified cache) NEVER fast-fails.
    state_stale_cache = {
        "hussh:user_id": "owner-plaid",
        "hussh:consent_token": "tok-valid",
        pct.STATE_PLAID_CLIENT_READY: True,
        "hussh:voice_context": sanitized_unconnected,
        pct.STATE_PLAID_POSTURE: "",
    }
    assert pct.is_plaid_fast_unconnected(state_stale_cache) is False

    state_connected_posture = {
        **state_unconnected,
        pct.STATE_PLAID_POSTURE: store_request_secret("Checking: $12,400 at Chase"),
    }
    assert pct.is_plaid_fast_unconnected(state_connected_posture) is False

    state_connected_auth = {
        **state_unconnected,
        pct.STATE_PLAID_AUTHORITATIVE_CONNECTED: True,
    }
    assert pct.is_plaid_fast_unconnected(state_connected_auth) is False


def test_ephemeral_optimizer_surface_preserves_single_use_security_boundary() -> None:
    surface = {"version": "1.0", "createSurface": {"surfaceId": "opt-1"}}
    npc.stage_ephemeral_optimizer_surface("call-opt-single-use", surface)
    first = npc.pop_ephemeral_optimizer_surface("call-opt-single-use")
    second = npc.pop_ephemeral_optimizer_surface("call-opt-single-use")
    assert first == surface
    assert second is None


@pytest.mark.asyncio
async def test_get_market_movers_is_public_zero_pii_grounded_bounded_and_rejects_bool_or_nonfinite(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert list(inspect.signature(fmt.get_market_movers).parameters) == ["view"]
    monkeypatch.setenv("HUSSH_POD_MODE", "1")

    # _positive_float rejects bool, NaN, and Inf.
    assert fmt._positive_float(True) is None
    assert fmt._positive_float(False) is None
    assert fmt._positive_float(math.nan) is None
    assert fmt._positive_float(math.inf) is None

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
                {
                    "symbol": "BOOLBAD",
                    "company_name": "Bad Bool Price",
                    "price": True,
                    "change_pct": True,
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
    assert [row["ticker"] for row in res["gainers"]] == ["RLAY"]
    assert res["gainers"][0]["price"] == 12.46
    assert res["losers"][0]["ticker"] == "XYZ"
    assert "google_search" in res["grounding_rule"]

    # Auto-projected A2UI card carries real rows immediately without injecting suggestedFollowUps.
    surfaces = nco.project_post_tool_a2ui_surfaces("get_market_movers", res)
    assert len(surfaces) == 1
    dm = surfaces[0]["createSurface"]["dataModel"]
    assert dm["surfaceKind"] == "market_movers"
    assert dm["market"]["topGainer"] == "RLAY"
    assert dm["market"]["topLoser"] == "XYZ"
    assert "suggestedFollowUps" not in dm

    # morphy_a2ui rejects bool and non-finite prices/deltas cleanly.
    bad_surface = a2ui.build_market_movers_surface(
        gainers=[{"ticker": "BAD", "name": "Bad", "price": True, "change_pct": math.nan}]
    )
    assert bad_surface["createSurface"]["dataModel"]["market"]["gainersRows"] == [
        ["BAD", "Bad", "--", "--"]
    ]

    # Outer timeout bounds hung movers fetches cleanly.
    async def slow_inner(_view: str) -> dict:
        await asyncio.sleep(5)
        return {"status": "ok"}

    monkeypatch.setattr(fmt, "_MOVERS_OUTER_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(fmt, "_load_market_movers_inner", slow_inner)
    timed_out = await fmt.get_market_movers("movers")
    assert timed_out["status"] == "unavailable"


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
    assert any("big tech" in p["title"].lower() for p in opt["plans"])


def test_a2ui_surface_fixes_cost_basis_four_indices_and_no_card_tier_jargon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:

    # 1. Portfolio overview uses "Cost basis" bound to /portfolio/costBasisValue instead of "Invested".
    port = a2ui.build_finance_portfolio_surface(section="holdings")
    metrics = next(
        c for c in port["createSurface"]["components"] if c["component"] == "MetricStrip"
    )
    labels = [item["label"] for item in metrics["items"]]
    assert "Cost basis" in labels
    assert "Invested" not in labels
    cost_item = next(item for item in metrics["items"] if item["label"] == "Cost basis")
    assert cost_item["value"] == {"@path": "/portfolio/costBasisValue"}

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


def test_session_healer_and_timed_before_model_preserve_idless_synthetic_responses() -> None:
    """End-to-end callback chain: heal_unanswered_function_calls_before_model + timed_one_before_model."""
    from hushh_mcp.one_adk import agui_turn_timing

    # 1. Standard Gemini call.id=None orphan followed by a new user turn.
    contents = [
        genai_types.Content(
            role="user", parts=[genai_types.Part.from_text(text="Check my portfolio")]
        ),
        genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id=None, name="read_portfolio_context", args={"section": "holdings"}
                    )
                )
            ],
        ),
        genai_types.Content(
            role="user", parts=[genai_types.Part.from_text(text="Now show my top 5 holdings")]
        ),
    ]
    req = SimpleNamespace(contents=contents, config=None)
    cb_ctx = SimpleNamespace(invocation_id="inv-heal-1", state={})

    agent_tree.heal_unanswered_function_calls_before_model(cb_ctx, req)
    agui_turn_timing.timed_one_before_model(cb_ctx, req)

    assert [c.role for c in req.contents] == ["user", "model", "user", "model", "user"]
    healed_frs = [p.function_response for p in req.contents[2].parts if p.function_response]
    assert len(healed_frs) == 1
    assert healed_frs[0].name == "read_portfolio_context"
    assert healed_frs[0].response["status"] == "interrupted_read"

    # 2. Historical call with truthy call.id paired with a response whose id was stripped (None).
    ided_call = genai_types.Part(
        function_call=genai_types.FunctionCall(
            id="call-42", name="get_market_quotes", args={"tickers": ["NVDA"]}
        )
    )
    idless_resp = genai_types.Part.from_function_response(
        name="get_market_quotes", response={"status": "ok", "quotes": []}
    )
    req_mixed = SimpleNamespace(
        contents=[
            genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="Quote NVDA")]),
            genai_types.Content(role="model", parts=[ided_call]),
            genai_types.Content(role="user", parts=[idless_resp]),
            genai_types.Content(role="model", parts=[genai_types.Part.from_text(text="NVDA $120")]),
            genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="And AAPL?")]),
        ],
        config=None,
    )
    agent_tree.heal_unanswered_function_calls_before_model(cb_ctx, req_mixed)
    agui_turn_timing.timed_one_before_model(cb_ctx, req_mixed)

    assert [c.role for c in req_mixed.contents] == ["user", "model", "user", "model", "user"]
    repaired_fr = req_mixed.contents[2].parts[0].function_response
    assert repaired_fr.name == "get_market_quotes"
    assert repaired_fr.id == "call-42"
    assert repaired_fr.response == {"status": "ok", "quotes": []}


@pytest.mark.asyncio
async def test_trailing_orphan_with_dynamic_context_and_club_queued_input_never_emits_consecutive_users(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Trailing orphan + timed_one_before_model + inject_dynamic_turn_context + club_queued_input."""
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import agui_turn_timing, queued_input

    reg = queued_input.QueuedInputRegistry()
    monkeypatch.setattr(queued_input, "registry", reg)
    monkeypatch.setattr(
        agent_tree, "_one_dynamic_turn_context", lambda _ctx: "Current time: 2026-12-16"
    )

    session_service = SimpleNamespace(append_event=AsyncMock(return_value=None))
    invocation = SimpleNamespace(
        invocation_id="inv-queue-heal",
        branch="",
        session_service=session_service,
        session=SimpleNamespace(events=[]),
    )

    # Subcase A: [user, model(fc(id=None))] + 2 queued messages drained by club_queued_input.
    req_a = SimpleNamespace(
        contents=[
            genai_types.Content(
                role="user", parts=[genai_types.Part.from_text(text="Analyze my holdings")]
            ),
            genai_types.Content(
                role="model",
                parts=[
                    genai_types.Part(
                        function_call=genai_types.FunctionCall(
                            id=None, name="read_portfolio_context", args={"section": "holdings"}
                        )
                    )
                ],
            ),
        ],
        config=None,
    )
    cb_a = SimpleNamespace(
        invocation_id="inv-queue-heal",
        state={"temp:hussh:split_dynamic_context": True},
        _invocation_context=invocation,
    )
    async with queued_input.run_scope("owner-1", "thread-1", "run-a", accepting=True):
        reg.enqueue("owner-1", "thread-1", "client-msg-0001", "Also check AAPL")
        reg.enqueue("owner-1", "thread-1", "client-msg-0002", "And show dividend yield")
        agent_tree.heal_unanswered_function_calls_before_model(cb_a, req_a)
        agui_turn_timing.timed_one_before_model(cb_a, req_a)
        agent_tree.inject_dynamic_turn_context_before_model(cb_a, req_a)
        await queued_input.club_queued_input(cb_a, req_a)

    roles_a = [c.role for c in req_a.contents]
    assert roles_a == ["user", "model", "user", "model", "user"]
    assert all(roles_a[i] != roles_a[i + 1] for i in range(len(roles_a) - 1))
    assert req_a.contents[2].parts[0].function_response.name == "read_portfolio_context"
    tail_texts = [p.text for p in req_a.contents[-1].parts if getattr(p, "text", None)]
    assert tail_texts == ["Also check AAPL", "And show dividend yield"]

    # Subcase B: [model(fc(id=None))] with NO earlier plain user turn + dynamic fallback + queued input.
    req_b = SimpleNamespace(
        contents=[
            genai_types.Content(
                role="model",
                parts=[
                    genai_types.Part(
                        function_call=genai_types.FunctionCall(
                            id=None, name="read_portfolio_context", args={"section": "holdings"}
                        )
                    )
                ],
            ),
        ],
        config=None,
    )
    cb_b = SimpleNamespace(
        invocation_id="inv-queue-heal-b",
        state={"temp:hussh:split_dynamic_context": True},
        _invocation_context=invocation,
    )
    async with queued_input.run_scope("owner-1", "thread-2", "run-b", accepting=True):
        reg.enqueue("owner-1", "thread-2", "client-msg-0003", "Continue please")
        agent_tree.heal_unanswered_function_calls_before_model(cb_b, req_b)
        agui_turn_timing.timed_one_before_model(cb_b, req_b)
        agent_tree.inject_dynamic_turn_context_before_model(cb_b, req_b)
        await queued_input.club_queued_input(cb_b, req_b)

    roles_b = [c.role for c in req_b.contents]
    assert roles_b == ["model", "user", "model", "user"]
    assert all(roles_b[i] != roles_b[i + 1] for i in range(len(roles_b) - 1))
    assert any("Continue please" in (p.text or "") for p in req_b.contents[-1].parts)


@pytest.mark.asyncio
async def test_parallel_a2ui_and_followups_consent_block_merge_and_post_read_admission() -> None:
    """Real merge_parallel_function_response_events blocks skip_summarization on consent-answer turns
    and admits ordinary post-read Mail/Calendar/Drive turns even when suggest_follow_ups runs first.
    """
    from google.adk.flows.llm_flows.functions import merge_parallel_function_response_events

    from hushh_mcp.one_adk.consent_continuation import STATE_CONSENT_CONTINUATION
    from hushh_mcp.one_adk.feed_attention import STATE_FEED_ATTENTION
    from hushh_mcp.one_adk.receipt_client_tools import STATE_RECEIPT_PRIVATE

    a2ui_tool = a2ui_toolset.build_morphy_a2ui_presenter_tool()
    a2ui_args = {"component": "SavedPortfolio", "section": "holdings"}
    a2ui_call = genai_types.FunctionCall(
        id="c-a2ui-consent", name=a2ui_toolset.A2UI_TOOL_NAME, args=a2ui_args
    )
    follow_call = genai_types.FunctionCall(
        id="c-follow-consent",
        name=fus.FOLLOW_UP_TOOL_NAME,
        args={"suggestions": ["Review sector split", "Check losing holdings"]},
    )
    model_event = Event(
        id="evt-m-consent",
        invocation_id="inv-consent",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part.from_text(text="Alice shared her schedule summary."),
                genai_types.Part(function_call=a2ui_call),
                genai_types.Part(function_call=follow_call),
            ],
        ),
    )

    # 1. Consent-answer turn: _before_one_tool blocks A2UI while admitting suggest_follow_ups.
    #    can_admit_a2ui_sidecar_call must reject so suggest_follow_ups never sets skip_summarization=True.
    consent_state: dict = {
        erb.STATE_EXECUTION_SURFACE: "typed_chat",
        a2ui_toolset.STATE_NATIVE_VISUAL_CHAT: True,
        STATE_USER_ID: "owner-1",
        "hussh:consent_token": "tok-1",
        STATE_CONSENT_CONTINUATION: {"bundleId": "b-1", "outcome": "granted"},
    }
    a2ui_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-a2ui-consent",
        invocation_id="inv-consent",
        user_id="owner-1",
        state=dict(consent_state),
        actions=EventActions(),
        session=SimpleNamespace(events=[model_event]),
    )
    blocked_resp = agent_tree._before_one_tool(a2ui_tool, a2ui_args, a2ui_ctx)
    assert blocked_resp is not None and blocked_resp["status"] == "blocked"
    erb.after_external_read_tool(a2ui_tool, a2ui_args, a2ui_ctx, blocked_resp)
    assert a2ui_ctx.actions.skip_summarization is False

    follow_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-follow-consent",
        invocation_id="inv-consent",
        user_id="owner-1",
        state=dict(consent_state),
        actions=EventActions(),
        session=SimpleNamespace(events=[model_event]),
    )
    follow_tool = SimpleNamespace(name=fus.FOLLOW_UP_TOOL_NAME, func=fus.suggest_follow_ups)
    assert agent_tree._before_one_tool(follow_tool, {}, follow_ctx) is None
    follow_resp = await fus.suggest_follow_ups(
        ["Review sector split", "Check losing holdings"], follow_ctx
    )
    assert follow_resp["status"] == "ignored"
    assert follow_ctx.actions.skip_summarization is not True

    a2ui_event = Event(
        invocation_id="inv-consent",
        author="one",
        actions=a2ui_ctx.actions,
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name=a2ui_toolset.A2UI_TOOL_NAME, response=blocked_resp
                )
            ],
        ),
    )
    follow_event = Event(
        invocation_id="inv-consent",
        author="one",
        actions=follow_ctx.actions,
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name=fus.FOLLOW_UP_TOOL_NAME, response=follow_resp
                )
            ],
        ),
    )
    merged_ab = merge_parallel_function_response_events([a2ui_event, follow_event])
    merged_ba = merge_parallel_function_response_events([follow_event, a2ui_event])
    assert merged_ab.actions.skip_summarization is not True
    assert merged_ba.actions.skip_summarization is not True

    # Verify all remaining _before_one_tool / before_external_read_tool blocks reject co-admission.
    base_state = {
        erb.STATE_EXECUTION_SURFACE: "typed_chat",
        a2ui_toolset.STATE_NATIVE_VISUAL_CHAT: True,
        STATE_USER_ID: "owner-1",
        "hussh:consent_token": "tok-1",
    }
    for extra in (
        {erb.STATE_CHAT_INSPECTION: "inv-blk"},
        {STATE_RECEIPT_PRIVATE: ["inv-blk"]},
        {STATE_FEED_ATTENTION: {"itemId": "f-1"}},
        {erb.STATE_PROBE_UNTRUSTED: "inv-blk"},
        {erb.STATE_RECEIPT_HANDBACK: "inv-blk"},
    ):
        blk_ctx = SimpleNamespace(
            agent_name="one",
            invocation_id="inv-blk",
            state={**base_state, **extra},
        )
        assert a2ui_toolset.can_admit_a2ui_sidecar_call(a2ui_args, blk_ctx) is False

    # 2. Ordinary post-read Mail/Calendar/Drive turn (STATE_EXTERNAL_READ active, no narrow block):
    #    suggest_follow_ups running FIRST admits sibling send_a2ui_json_to_client!
    post_read_state = {**base_state, erb.STATE_EXTERNAL_READ: "inv-read"}
    read_model_event = Event(
        id="evt-m-read",
        invocation_id="inv-read",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part.from_text(
                    text="Your inbox shows a dividend notice; holdings below."
                ),
                genai_types.Part(function_call=follow_call),
                genai_types.Part(function_call=a2ui_call),
            ],
        ),
    )
    follow_read_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-follow-consent",
        invocation_id="inv-read",
        user_id="owner-1",
        state=dict(post_read_state),
        actions=EventActions(),
        session=SimpleNamespace(events=[read_model_event]),
    )
    follow_read_resp = await fus.suggest_follow_ups(
        ["Review sector split", "Check losing holdings"], follow_read_ctx
    )
    assert follow_read_resp["status"] == "shown"
    assert follow_read_ctx.actions.skip_summarization is True

    a2ui_read_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-a2ui-consent",
        invocation_id="inv-read",
        user_id="owner-1",
        state=dict(post_read_state),
        actions=EventActions(),
        session=SimpleNamespace(events=[read_model_event]),
    )
    assert agent_tree._before_one_tool(a2ui_tool, a2ui_args, a2ui_read_ctx) is None
    a2ui_read_resp = a2ui_toolset.send_a2ui_json_to_client(
        a2ui_read_ctx, component="SavedPortfolio", section="holdings"
    )
    assert a2ui_read_resp["status"] == "card_offered"

    merged_read = merge_parallel_function_response_events(
        [
            Event(
                invocation_id="inv-read",
                author="one",
                actions=follow_read_ctx.actions,
                content=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_function_response(
                            name=fus.FOLLOW_UP_TOOL_NAME, response=follow_read_resp
                        )
                    ],
                ),
            ),
            Event(
                invocation_id="inv-read",
                author="one",
                actions=a2ui_read_ctx.actions,
                content=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_function_response(
                            name=a2ui_toolset.A2UI_TOOL_NAME, response=a2ui_read_resp
                        )
                    ],
                ),
            ),
        ]
    )
    assert merged_read.actions.skip_summarization is True


def test_sealed_a2ui_plus_reaction_keeps_newest_turn_answered_after_without_message_reactions() -> (
    None
):
    """Sealed send_a2ui_json_to_client + react_to_message stays answered after stripping reactions."""
    from google.adk.sessions import Session

    from hushh_mcp.one_adk.message_reactions import (
        REACTION_TOOL_NAME,
        react_to_message,
        without_message_reactions,
    )

    state: dict = {
        erb.STATE_EXECUTION_SURFACE: "typed_chat",
        a2ui_toolset.STATE_NATIVE_VISUAL_CHAT: True,
        STATE_USER_ID: "owner-1",
        "hussh:consent_token": "tok-1",
    }
    a2ui_call = genai_types.FunctionCall(
        id="c-a2ui-r",
        name=a2ui_toolset.A2UI_TOOL_NAME,
        args={"component": "SavedPortfolio", "section": "holdings"},
    )
    react_call = genai_types.FunctionCall(
        id="c-react-r",
        name=REACTION_TOOL_NAME,
        args={"emoji": "👍"},
    )
    user_event = Event(
        id="evt-u-r",
        invocation_id="inv-r",
        author="user",
        content=genai_types.Content(
            role="user", parts=[genai_types.Part.from_text(text="Show my holdings")]
        ),
    )
    model_event = Event(
        id="evt-m-r",
        invocation_id="inv-r",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part.from_text(text="Here is your holdings snapshot."),
                genai_types.Part(function_call=a2ui_call),
                genai_types.Part(function_call=react_call),
            ],
        ),
    )
    a2ui_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-a2ui-r",
        invocation_id="inv-r",
        state=state,
        actions=EventActions(),
        session=SimpleNamespace(events=[user_event, model_event]),
    )
    a2ui_res = a2ui_toolset.send_a2ui_json_to_client(
        a2ui_ctx, component="SavedPortfolio", section="holdings"
    )
    assert a2ui_res["status"] == "card_offered"

    react_ctx = SimpleNamespace(
        agent_name="one",
        function_call_id="c-react-r",
        invocation_id="inv-r",
        state=state,
        actions=EventActions(),
        session=SimpleNamespace(events=[user_event, model_event]),
    )
    react_res = react_to_message("👍", react_ctx)
    assert react_res["status"] == "shown"
    assert react_ctx.actions.skip_summarization is True

    resp_event = Event(
        id="evt-resp-r",
        invocation_id="inv-r",
        author="one",
        actions=EventActions(skip_summarization=True),
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name=a2ui_toolset.A2UI_TOOL_NAME, response=a2ui_res
                ),
                genai_types.Part.from_function_response(
                    name=REACTION_TOOL_NAME, response=react_res
                ),
            ],
        ),
    )
    session = Session(
        id="sess-react-a2ui",
        app_name="one",
        user_id="owner-1",
        state={},
        events=[user_event, model_event, resp_event],
    )
    sealed = without_message_reactions(erp.durable_external_read_projection(session))
    sealed_final = sealed.events[-1]
    remaining_names = [r.name for r in sealed_final.get_function_responses()]
    assert remaining_names == [a2ui_toolset.A2UI_TOOL_NAME]
    assert tc.newest_turn_answered(sealed.events) is True
    assert tc.successful_answer_completion(sealed_final, sealed.events) is True

    # Negative control: live (unsealed) lone send_a2ui_json_to_client without skip_summarization is not final.
    unsealed_lone = Event(
        id="evt-lone",
        invocation_id="inv-r",
        author="one",
        actions=EventActions(),
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name=a2ui_toolset.A2UI_TOOL_NAME, response=a2ui_res
                )
            ],
        ),
    )
    assert tc.newest_turn_answered([user_event, model_event, unsealed_lone]) is False


def test_advisor_review_brief_surface_uses_default_access_and_fee_terms_when_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Empty access_terms / fee_confirmation_terms fall back to non-empty defaults."""
    surfaces = nco.project_post_tool_a2ui_surfaces(
        "prepare_advisor_review_brief",
        {
            "status": "draft_ready",
            "advisor": {"name": "Arthur Vance, CFP", "crd": "123456"},
            "brief": {
                "focus_topics": ["losing_holdings"],
                "consent_will_share": ["Portfolio summary"],
                "consent_will_not_share": ["Account passwords"],
                "access_terms": "",
                "fee_confirmation_terms": "   ",
                "questions_to_confirm": ["How are fees billed?"],
            },
        },
    )
    assert len(surfaces) == 1
    kv_list = next(
        c for c in surfaces[0]["createSurface"]["components"] if c["component"] == "KeyValueList"
    )
    access_row = next(r for r in kv_list["rows"] if r["label"] == "Access & fees")
    assert "Read-only access for 7 days, revocable at any time." in access_row["value"]
    assert "Advisor fee confirmed in writing" in access_row["value"]


@pytest.mark.asyncio
async def test_trailing_adk_request_confirmation_and_out_of_order_mixed_id_siblings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Round-3 proof: trailing adk_request_confirmation maintains alternation and out-of-order mixed-ID siblings preserve both IDs."""
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import agui_turn_timing, queued_input, tool_history

    reg = queued_input.QueuedInputRegistry()
    monkeypatch.setattr(queued_input, "registry", reg)
    monkeypatch.setattr(
        agent_tree, "_one_dynamic_turn_context", lambda _ctx: "Current time: 2026-12-16"
    )

    session_service = SimpleNamespace(append_event=AsyncMock(return_value=None))
    invocation = SimpleNamespace(
        invocation_id="inv-confirm-orphan",
        branch="",
        session_service=session_service,
        session=SimpleNamespace(events=[]),
    )

    # 1. Trailing orphaned adk_request_confirmation (status="aborted_in_prior_turn")
    #    followed by inject_dynamic_turn_context_before_model + club_queued_input.
    req_confirm = SimpleNamespace(
        contents=[
            genai_types.Content(
                role="model",
                parts=[
                    genai_types.Part(
                        function_call=genai_types.FunctionCall(
                            id=None,
                            name="adk_request_confirmation",
                            args={"hint": "Approve portfolio share"},
                        )
                    )
                ],
            )
        ],
        config=None,
    )
    cb_confirm = SimpleNamespace(
        invocation_id="inv-confirm-orphan",
        state={"temp:hussh:split_dynamic_context": True},
        _invocation_context=invocation,
    )
    async with queued_input.run_scope("owner-1", "thread-confirm", "run-c", accepting=True):
        reg.enqueue("owner-1", "thread-confirm", "client-msg-confirm-1", "Cancel that, check SPY")
        agent_tree.heal_unanswered_function_calls_before_model(cb_confirm, req_confirm)
        agui_turn_timing.timed_one_before_model(cb_confirm, req_confirm)
        agent_tree.inject_dynamic_turn_context_before_model(cb_confirm, req_confirm)
        await queued_input.club_queued_input(cb_confirm, req_confirm)

    roles = [c.role for c in req_confirm.contents]
    assert roles == ["model", "user", "model", "user"]
    assert all(roles[i] != roles[i + 1] for i in range(len(roles) - 1))
    healed_fr = req_confirm.contents[1].parts[0].function_response
    assert healed_fr.name == "adk_request_confirmation"
    assert healed_fr.response["status"] == "aborted_in_prior_turn"
    # Dynamic context was NOT appended directly into the function_response turn.
    assert len(req_confirm.contents[1].parts) == 1
    assert any("Cancel that, check SPY" in (p.text or "") for p in req_confirm.contents[-1].parts)

    # 2. Out-of-order mixed-ID sibling responses: [fr(id=None, "foo"), fr(id="c1", "foo")]
    #    for calls (c1, c2) must assign c2 to the ID-less response and keep explicit c1!
    c1 = genai_types.Part(function_call=genai_types.FunctionCall(id="c1", name="foo", args={}))
    c2 = genai_types.Part(function_call=genai_types.FunctionCall(id="c2", name="foo", args={}))
    fr_idless = genai_types.Part.from_function_response(name="foo", response={"result": "from_c2"})
    fr_c1 = genai_types.Part.from_function_response(name="foo", response={"result": "from_c1"})
    fr_c1.function_response.id = "c1"
    mixed_contents = [
        genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="Run both")]),
        genai_types.Content(role="model", parts=[c1, c2]),
        genai_types.Content(role="user", parts=[fr_idless, fr_c1]),
        genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="Summarize")]),
    ]
    normalized, invalid_count, _ = tool_history.normalize_tool_results(mixed_contents)
    assert invalid_count == 0
    resp_parts = [p.function_response for p in normalized[2].parts if p.function_response]
    assert [(r.id, r.response["result"]) for r in resp_parts] == [
        ("c2", "from_c2"),
        ("c1", "from_c1"),
    ]

    # 3. Negative control: ID-less historical call paired with a mismatched ID'd response
    #    must be healed by heal_unanswered_function_calls because normalize_tool_results
    #    drops any response whose id is not in pending.
    idless_call = genai_types.Part(
        function_call=genai_types.FunctionCall(id=None, name="get_market_quotes", args={})
    )
    stray_ided_resp = genai_types.Part.from_function_response(
        name="get_market_quotes", response={"status": "ok"}
    )
    stray_ided_resp.function_response.id = "stray-id"
    req_mismatch = SimpleNamespace(
        contents=[
            genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="Quote SPY")]),
            genai_types.Content(role="model", parts=[idless_call]),
            genai_types.Content(role="user", parts=[stray_ided_resp]),
            genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="Next")]),
        ],
        config=None,
    )
    agent_tree.heal_unanswered_function_calls_before_model(cb_confirm, req_mismatch)
    agui_turn_timing.timed_one_before_model(cb_confirm, req_mismatch)
    assert [c.role for c in req_mismatch.contents] == ["user", "model", "user", "model", "user"]
    kept_frs = [p.function_response for p in req_mismatch.contents[2].parts if p.function_response]
    assert len(kept_frs) == 1
    assert kept_frs[0].id is None
    assert kept_frs[0].response["status"] == "interrupted_read"


def test_uat_live_qa_fixes_bonds_copy_india_status_staleness_and_mojibake() -> None:
    from api.routes.finance import market_insights

    # 1. Zero-bond portfolios say "in cash", never "in cash or bonds".
    step_no_bonds, _ = fdt._first_money_steps(
        {"single_stock_pct": 80.0, "etf_pct": 16.4, "bond_pct": 0.0},
        top_symbol="VOO",
        top_weight=17.2,
        cash_pct=3.6,
        losers=[],
        is_stale=False,
        observation_date="2026-11-30",
    )
    assert "in cash." in step_no_bonds["text"]
    assert "bonds" not in step_no_bonds["text"].lower()

    step_with_bonds, _ = fdt._first_money_steps(
        {"single_stock_pct": 80.0, "etf_pct": 12.0, "bond_pct": 2.5},
        top_symbol="VOO",
        top_weight=17.2,
        cash_pct=3.5,
        losers=[],
        is_stale=False,
        observation_date="2026-11-30",
    )
    assert "in cash or bonds." in step_with_bonds["text"]

    # 2. Mojibake from third-party news feeds is repaired cleanly.
    assert market_insights._repair_mojibake("Thursdayâ€™s surge") == "Thursday’s surge"
    assert market_insights._repair_mojibake("Clean headline") == "Clean headline"

    # 3. Stale prior-day / weekend market status is rejected for NSE.
    assert market_insights._market_status_is_stale_for_exchange(
        {"value": "Closed (weekend)", "as_of": "2020-01-05T10:00:00Z"},
        "NS",
    )
