"""Regression tests for Issue #11458 Batch 1: continuous chat history and Wave 0 P0 fixes."""

from __future__ import annotations

import inspect
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event, EventActions
from google.adk.sessions import Session
from google.genai import types as genai_types

from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXTERNAL_READ,
    STATE_PROBE_UNTRUSTED,
    before_external_read_tool,
)
from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
from hushh_mcp.one_adk.history_projection import project_conversation_history
from hushh_mcp.one_adk.location_chat_proposal import (
    LOCATION_CHAT_INSTRUCTION,
    LOCATION_CHAT_TYPED_INSTRUCTION,
)
from hushh_mcp.one_adk.morphy_a2ui import (
    build_finance_portfolio_surface,
    build_portfolio_optimizer_surface,
    build_stock_decision_surface,
    build_stock_preview_surface,
)
from hushh_mcp.one_adk.morphy_a2ui_toolset import _scrub_surface_for_encrypted_history
from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.one_adk.tool_scoping import (
    LOAD_TOOLS_TOOL_NAME,
    SKILL_TOOL_FAMILIES,
    load_tools,
)
from hushh_mcp.one_adk.unfinished_turn import (
    UNFINISHED_TURN_MARKER,
    close_unfinished_turns_before_model,
)
from hushh_mcp.runtime_providers.factory import model_family_operational_hint
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission


def test_durable_projection_preserves_saved_portfolio_surface_for_portfolio_context_turn() -> None:
    """BE-1: SavedPortfolio A2UI card survives durable projection on read_portfolio_context turns."""
    surface = build_finance_portfolio_surface(section="holdings", surface_id="surf_port_1")
    session = Session(
        id="conv-1",
        app_name="one",
        user_id="owner-1",
        events=[
            Event(
                id="ev-user",
                invocation_id="inv-port-1",
                author="user",
                content=genai_types.Content(
                    role="user", parts=[genai_types.Part(text="Show my portfolio")]
                ),
            ),
            Event(
                id="ev-call",
                invocation_id="inv-port-1",
                author="one",
                content=genai_types.Content(
                    role="model",
                    parts=[
                        genai_types.Part(
                            function_call=genai_types.FunctionCall(
                                id="c-port",
                                name="read_portfolio_context",
                                args={"section": "holdings"},
                            )
                        )
                    ],
                ),
            ),
            Event(
                id="ev-resp",
                invocation_id="inv-port-1",
                author="one",
                content=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part(
                            function_response=genai_types.FunctionResponse(
                                id="c-port",
                                name="read_portfolio_context",
                                response={
                                    "status": "ok",
                                    "holdings": {"positions": [{"ticker": "NVDA"}]},
                                },
                            )
                        )
                    ],
                ),
            ),
            Event(
                id="ev-card",
                invocation_id="inv-port-1",
                author="one",
                content=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part(
                            function_response=genai_types.FunctionResponse(
                                id="c-a2ui",
                                name="send_a2ui_json_to_client",
                                response={
                                    "status": "card_offered",
                                    "validated_a2ui_json": [surface],
                                },
                            )
                        )
                    ],
                ),
            ),
            Event(
                id="ev-ans",
                invocation_id="inv-port-1",
                author="one",
                content=genai_types.Content(
                    role="model",
                    parts=[genai_types.Part(text="Here is your portfolio worth $123,456.")],
                ),
            ),
        ],
    )
    projected = durable_external_read_projection(session)
    dumped = projected.model_dump_json()
    # The finished answer persists in the owner's encrypted session (#11535). The raw tool
    # result behind it stays redacted, and the PII-free finance_portfolio card persists.
    assert "Here is your portfolio worth $123,456." in dumped
    assert "NVDA" not in dumped
    assert "surf_port_1" in dumped
    assert "finance_portfolio" in dumped


def test_scrub_surface_preserves_optimizer_and_decision_surfaces_and_clean_copy() -> None:
    """BE-2 / F5: PortfolioOptimizerSurface and FinanceStockDecision survive history scrub."""
    optimizer = build_portfolio_optimizer_surface(
        overall_score=84,
        risk_profile="balanced",
        currency="INR",
        observation_date="2026-12-20",
        surface_id="surf_opt_1",
    )
    scrubbed_opt = _scrub_surface_for_encrypted_history(optimizer)
    assert scrubbed_opt is not None
    opt_dm = scrubbed_opt["createSurface"]["dataModel"]
    assert opt_dm["overallScore"] == 84
    assert opt_dm["riskProfile"] == "balanced"
    assert opt_dm["currency"] == "INR"
    assert opt_dm["observationDate"] == "2026-12-20"

    decision = build_stock_decision_surface(
        ticker="NVDA",
        decision="BUY",
        conviction=0.82,
        company_name="NVIDIA Corp",
        price_label="$142.50",
        change_label="+2.4%",
        as_of_label="2026-12-20",
        surface_id="surf_dec_1",
    )
    scrubbed_dec = _scrub_surface_for_encrypted_history(decision)
    assert scrubbed_dec is not None
    dec_dm = scrubbed_dec["createSurface"]["dataModel"]
    assert dec_dm["ticker"] == "NVDA"
    assert dec_dm["decision"] == "BUY"
    assert dec_dm["conviction"] == pytest.approx(0.82)
    assert dec_dm["companyName"] == "NVIDIA Corp"
    assert dec_dm["priceLabel"] == "$142.50"

    portfolio = build_finance_portfolio_surface(section="holdings", surface_id="surf_port_copy")
    scrubbed_port = _scrub_surface_for_encrypted_history(portfolio)
    assert scrubbed_port is not None
    port_dm = scrubbed_port["createSurface"]["dataModel"]["portfolio"]
    assert "Zero-knowledge" not in port_dm["coverageLabel"]
    assert port_dm["coverageLabel"] == "Private to your device"
    assert port_dm["asOfLabel"] == "Loaded from your vault"


def test_history_projection_folds_skip_summarization_cards_and_keeps_model_author() -> None:
    """BE-3: 2-pass invocation folding attaches trailing skip_summarization cards to prior answer."""
    ev_user = Event(
        id="u1",
        invocation_id="inv-loc-1",
        author="user",
        content=genai_types.Content(
            role="user", parts=[genai_types.Part(text="Share my location")]
        ),
    )
    ev_answer = Event(
        id="a1",
        invocation_id="inv-loc-1",
        author="model",  # non-"one" model author must still be preserved
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(text="Choose who you want to share your location with."),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="c-loc", name="propose_location_action", args={"action": "share_options"}
                    )
                ),
            ],
        ),
    )
    from hushh_mcp.one_adk.location_chat_proposal import (
        STATE_LOCATION_CHAT_CONVERSATION,
        propose_location_action,
    )

    real_proposal = propose_location_action(
        action="share_options",
        terms_check="as_requested",
        tool_context=SimpleNamespace(state={STATE_LOCATION_CHAT_CONVERSATION: True}),
    )
    assert real_proposal["status"] == "proposal_ready"
    ev_resp = Event(
        id="r1",
        invocation_id="inv-loc-1",
        author="one",
        actions=EventActions(skip_summarization=True),
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id="c-loc",
                        name="propose_location_action",
                        response=real_proposal,
                    )
                )
            ],
        ),
    )

    def _project_event(event: Event) -> tuple[str, dict | None]:
        texts = [
            p.text
            for p in (event.content.parts or [])
            if event.content and isinstance(p.text, str) and p.text.strip()
        ]
        if event.id == "r1":
            return "", {
                "kind": "structured_experience",
                "structuredExperiences": [{"id": "exp-1", "type": "one.a2ui_surface.v1"}],
            }
        return "\n".join(texts), None

    result = project_conversation_history(
        [ev_user, ev_answer, ev_resp],
        "conv-loc",
        50,
        project_event=_project_event,
    )
    assert len(result["messages"]) == 2
    assert result["messages"][0]["role"] == "user"
    assistant = result["messages"][1]
    assert assistant["id"] == "a1"
    assert assistant["role"] == "assistant"
    assert assistant["content"] == "Choose who you want to share your location with."
    assert assistant["metadata"]["locationChatProposal"]["action"] == "share_options"
    assert assistant["metadata"]["structuredExperiences"][0]["id"] == "exp-1"


def test_unfinished_turn_does_not_flag_completed_location_skip_summarization_turn() -> None:
    """BE-4: Completed skip_summarization location proposal is not marked unfinished."""
    events = [
        Event(
            id="u1",
            invocation_id="inv-1",
            author="user",
            content=genai_types.Content(
                role="user", parts=[genai_types.Part(text="Share location")]
            ),
        ),
        Event(
            id="r1",
            invocation_id="inv-1",
            author="one",
            actions=EventActions(skip_summarization=True),
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c1",
                            name="propose_location_action",
                            response={"status": "proposal_ready", "action": "share_options"},
                        )
                    )
                ],
            ),
        ),
        Event(
            id="u2",
            invocation_id="inv-2",
            author="user",
            content=genai_types.Content(
                role="user", parts=[genai_types.Part(text="With my circle")]
            ),
        ),
    ]
    ctx = SimpleNamespace(session=SimpleNamespace(events=events))
    llm_request = SimpleNamespace(
        contents=[
            genai_types.Content(role="user", parts=[genai_types.Part(text="Share location")]),
            genai_types.Content(role="user", parts=[genai_types.Part(text="With my circle")]),
        ]
    )
    close_unfinished_turns_before_model(ctx, llm_request)
    texts = [p.text for c in llm_request.contents for p in (c.parts or []) if p.text]
    assert UNFINISHED_TURN_MARKER not in texts


@pytest.mark.asyncio
async def test_native_chat_frames_emits_settling_for_skip_summarization_turn() -> None:
    """BE-5: skip_summarization turns emit event: settling with the visible answer messageId."""

    async def source():
        yield Event(
            id="ans-loc-1",
            invocation_id="inv-loc-1",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[
                    genai_types.Part(text="Choose who should see your location."),
                    genai_types.Part(
                        function_call=genai_types.FunctionCall(
                            id="call-1",
                            name="propose_location_action",
                            args={"action": "share_options"},
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="resp-loc-1",
            invocation_id="inv-loc-1",
            author="one",
            actions=EventActions(skip_summarization=True),
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="call-1",
                            name="propose_location_action",
                            response={
                                "status": "proposal_ready",
                                "id": "p-1",
                                "action": "share_options",
                                "conversation": True,
                            },
                        )
                    )
                ],
            ),
        )

    frames = [
        frame
        async for frame in native_chat_frames(
            source,
            owner_id="owner-1",
            conversation_id="conv-1",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="settling-skip-test",
            announce_start=True,
            location_chat_review=True,
        )
    ]
    assert b'event: settling\ndata: {"messageId":"ans-loc-1"}\n\n' in frames
    assert frames[-1] == b"event: done\ndata: {}\n\n"


def test_wave0_finance_location_model_and_scoping_fixes() -> None:
    """FIN-02, FIN-04, FIN-08, Location SMS parity, Helium hint, and load_tools boundary."""
    from hushh_mcp.one_adk import finance_market_tools

    # FIN-02: live finance fetcher module check (no retired kai module reference)
    src = inspect.getsource(finance_market_tools.get_cached_stock_verdict)
    assert "hushh_mcp.operons.finance.fetchers" in src
    assert "hushh_mcp.operons.kai.fetchers" not in src

    # FIN-04: finance-and-wallet skill unlocks finance_advisors and wallet families
    assert "finance_advisors" in SKILL_TOOL_FAMILIES["finance-and-wallet"]
    assert "wallet" in SKILL_TOOL_FAMILIES["finance-and-wallet"]
    assert '["calendar_read"]' in (load_tools.__doc__ or "")

    # FIN-08: Indian tickers infer INR currency and no stale Kai copy remains
    inr_surface = build_stock_preview_surface(ticker="RELIANCE.NS", price_label="Rs 2,950")
    assert inr_surface["createSurface"]["dataModel"]["currency"] == "INR"
    assert "multi-horizon Kai" not in str(inr_surface)

    # Retired 'ria' transfer instruction removed from finance agent.yaml prompt
    agent_yaml = (
        Path(__file__).resolve().parents[1] / "hushh_mcp" / "agents" / "finance" / "agent.yaml"
    ).read_text(encoding="utf-8")
    assert "transfer to 'ria'" not in agent_yaml.lower()
    assert "delegate to 'ria'" not in agent_yaml.lower()

    # Location SMS (Save My Soul) parity and zero em/en dashes
    for text in (LOCATION_CHAT_INSTRUCTION, LOCATION_CHAT_TYPED_INSTRUCTION):
        assert "\u2014" not in text
        assert "\u2013" not in text
        assert "never Save My Soul" not in text
    assert "SMS (Save My Soul)" in LOCATION_CHAT_TYPED_INSTRUCTION

    # Helium model family hint recognized
    assert model_family_operational_hint("helium-2.5-pro")

    # External read boundary exempts load_tools during active external read, still blocks untrusted probe
    fake_load_tools = SimpleNamespace(name=LOAD_TOOLS_TOOL_NAME)
    ctx_read = SimpleNamespace(
        invocation_id="inv-1",
        state={STATE_EXTERNAL_READ: "inv-1"},
    )
    assert before_external_read_tool(fake_load_tools, {}, ctx_read) is None

    ctx_probe = SimpleNamespace(
        invocation_id="inv-1",
        state={STATE_PROBE_UNTRUSTED: "inv-1"},
    )
    blocked = before_external_read_tool(fake_load_tools, {}, ctx_probe)
    assert blocked is not None and blocked["status"] == "blocked"
