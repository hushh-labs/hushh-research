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
    assert (
        state_invalid[a2ui_toolset.STATE_A2UI_SIDECAR_OUTCOMES]["c-bad-a2ui"] == "blocked"
    )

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
        assert tc.successful_answer_completion(bad_resp, [user_event, model_event, bad_resp]) is False


def test_encode_native_chat_output_preserves_three_follow_ups_normalizes_and_never_injects_on_surfaces(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")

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


def test_heal_unanswered_function_calls_covers_stripped_ids_partial_aborts_immutability_and_outcomes() -> None:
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
        pct.STATE_PLAID_PENDING: {"call-stale": {"operation": "read_plaid_mirror", "issued_at": 1e12}},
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
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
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
