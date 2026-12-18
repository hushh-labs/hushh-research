import pytest

from hushh_mcp.agents.finance.debate_engine import DebateEngine
from hushh_mcp.agents.finance.fundamental_agent import FundamentalInsight
from hushh_mcp.agents.finance.sentiment_agent import SentimentInsight
from hushh_mcp.agents.finance.valuation_agent import ValuationInsight


def _fundamental(recommendation: str = "buy", confidence: float = 0.5) -> FundamentalInsight:
    return FundamentalInsight(
        summary="Revenue quality and cash generation support the upside case.",
        key_metrics={},
        quant_metrics={},
        business_moat="durable",
        financial_resilience="healthy",
        growth_efficiency="improving",
        bull_case="cash generation",
        bear_case="valuation risk",
        sources=["fundamental"],
        confidence=confidence,
        recommendation=recommendation,
    )


def _sentiment(recommendation: str = "bearish", confidence: float = 0.5) -> SentimentInsight:
    return SentimentInsight(
        summary="Recent news flow and near-term catalysts are negative.",
        sentiment_score=-0.6,
        key_catalysts=["negative news"],
        news_highlights=[],
        sources=["sentiment"],
        confidence=confidence,
        recommendation=recommendation,
    )


def _valuation(recommendation: str = "overvalued", confidence: float = 0.5) -> ValuationInsight:
    return ValuationInsight(
        summary="Multiples look stretched against peers.",
        valuation_metrics={},
        peer_comparison={},
        price_targets={},
        sources=["valuation"],
        confidence=confidence,
        recommendation=recommendation,
    )


@pytest.mark.asyncio
async def test_low_confidence_conflict_adds_deterministic_summary_without_boosting_confidence(
    monkeypatch,
):
    async def fail_if_called(*args, **kwargs):
        raise AssertionError("conflict handling must not add another LLM call")

    monkeypatch.setattr(
        "hushh_mcp.agents.finance.debate_engine.stream_gemini_response",
        fail_if_called,
    )

    engine = DebateEngine()
    result = await engine._build_consensus(
        _fundamental(),
        _sentiment(),
        _valuation(),
    )

    assert result.consensus_reached is False
    assert result.confidence == pytest.approx(0.5)
    assert any(opinion.startswith("Conflict evidence:") for opinion in result.dissenting_opinions)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw_score", "expected_score"),
    [("8.5", 8.5), ("12", 10)],
)
async def test_agent_turn_accepts_fractional_and_bounded_impact_scores(
    monkeypatch,
    raw_score,
    expected_score,
):
    async def stream(*_args, **_kwargs):
        yield {
            "type": "token",
            "text": (
                '<portfolio_impact type="opportunity" magnitude="high" '
                f'score="{raw_score}">Portfolio impact</portfolio_impact>'
            ),
        }

    async def no_sleep(*_args, **_kwargs):
        return None

    monkeypatch.setattr(
        "hushh_mcp.agents.finance.debate_engine.stream_gemini_response",
        stream,
    )
    monkeypatch.setattr(
        "hushh_mcp.agents.finance.debate_engine.asyncio.sleep",
        no_sleep,
    )

    engine = DebateEngine()
    engine.insights = {"fundamental": _fundamental()}
    events = [
        event
        async for event in engine._stream_agent_turn(
            2,
            "fundamental",
            "challenge_positions",
            {},
        )
    ]

    impact = next(
        event
        for event in events
        if event["event"] == "insight_extracted" and event["data"]["type"] == "impact"
    )
    assert impact["data"]["score"] == expected_score


@pytest.mark.asyncio
async def test_authenticated_agent_turn_uses_manifest_adk_debate_gene(monkeypatch):
    async def fail_if_legacy_stream(*args, **kwargs):
        raise AssertionError("authenticated debate must not use the legacy stream")

    async def adk_statement(**kwargs):
        assert kwargs["user_id"] == "user-1"
        assert kwargs["consent_token"] == "owner-token"
        return '<analysis><claim id="c1" type="fact" confidence="0.8">Grounded</claim></analysis>'

    monkeypatch.setattr(
        "hushh_mcp.agents.finance.debate_engine.stream_gemini_response",
        fail_if_legacy_stream,
    )
    monkeypatch.setattr(
        "hushh_mcp.agents.finance.debate_engine.run_kai_debate_turn",
        adk_statement,
    )

    engine = DebateEngine(user_id="user-1", consent_token="owner-token")  # noqa: S106 - test fixture token
    engine.insights = {"fundamental": _fundamental()}
    events = [
        event
        async for event in engine._stream_agent_turn(
            2,
            "fundamental",
            "challenge_positions",
            {},
        )
    ]

    token_events = [event for event in events if event["event"] == "agent_token"]
    assert token_events
    assert "Grounded" in token_events[0]["data"]["text"]
    assert events[-1]["event"] == "agent_complete"


@pytest.mark.asyncio
async def test_agent_turn_ignores_malformed_optional_impact_without_aborting(
    monkeypatch,
):
    async def stream(*_args, **_kwargs):
        yield {
            "type": "token",
            "text": (
                '<portfolio_impact type="risk" magnitude="medium" '
                'score="high">Portfolio impact</portfolio_impact>'
            ),
        }

    async def no_sleep(*_args, **_kwargs):
        return None

    monkeypatch.setattr(
        "hushh_mcp.agents.finance.debate_engine.stream_gemini_response",
        stream,
    )
    monkeypatch.setattr(
        "hushh_mcp.agents.finance.debate_engine.asyncio.sleep",
        no_sleep,
    )

    engine = DebateEngine()
    engine.insights = {"fundamental": _fundamental()}
    events = [
        event
        async for event in engine._stream_agent_turn(
            2,
            "fundamental",
            "challenge_positions",
            {},
        )
    ]

    assert not any(
        event["event"] == "insight_extracted" and event["data"]["type"] == "impact"
        for event in events
    )
    assert events[-1]["event"] == "agent_complete"


@pytest.mark.asyncio
async def test_pr3b_native_adk_stock_committee_short_circuit_and_artifact_staging():
    """PR-3B: ADK SequentialAgent/ParallelAgent/LoopAgent graph, >=0.65 escalate, 7d SEC cache, PodEncryptedArtifactService."""
    from google.adk.agents import BaseAgent, LoopAgent, ParallelAgent, SequentialAgent
    from google.adk.events import Event
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types as genai_types

    from hushh_mcp.agents.base_agent import HushhAgent as LegacyStubAgent
    from hushh_mcp.agents.finance.fundamental_agent import FundamentalAgent
    from hushh_mcp.agents.finance.sentiment_agent import SentimentAgent
    from hushh_mcp.agents.finance.stock_committee_adk import (
        SEC_EXTRACTED_FACTS_TTL_SECONDS,
        TEMP_KEY_CONSENSUS,
        TEMP_KEY_DECISION_CARD,
        TEMP_KEY_FUNDAMENTAL,
        TEMP_KEY_SENTIMENT,
        TEMP_KEY_SHORT_CIRCUIT,
        TEMP_KEY_VALUATION,
        build_kai_stock_committee_agent,
        persist_committee_dossier_artifact,
        prepare_ticker_dossier,
    )
    from hushh_mcp.agents.finance.valuation_agent import ValuationAgent
    from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService
    from hushh_mcp.one_adk.statement_artifact_staging import stage_statement_import_artifact

    # 1. Specialist orchestrators no longer inherit fake agents/base_agent.py stub.
    assert not issubclass(FundamentalAgent, LegacyStubAgent)
    assert not issubclass(SentimentAgent, LegacyStubAgent)
    assert not issubclass(ValuationAgent, LegacyStubAgent)

    # 2. Default graph shape matches Sequential -> Parallel -> Loop(max=1) -> Synthesis.
    default_graph = build_kai_stock_committee_agent(ticker="NVDA", model="gemini-2.5-flash")
    assert isinstance(default_graph, SequentialAgent)
    assert isinstance(default_graph.sub_agents[0], ParallelAgent)
    assert isinstance(default_graph.sub_agents[1], LoopAgent)
    assert default_graph.sub_agents[1].max_iterations == 1

    # 3. Deterministic ADK Runner proof: unanimous >=0.65 escalates & skips Round 2; split runs Round 2.
    class _StubSpecialist(BaseAgent):
        state_key: str
        payload: dict
        counter: list
        seen_state: dict = {}

        async def _run_async_impl(self, ctx):
            from google.adk.events import EventActions

            self.counter.append(self.name)
            self.seen_state.update(dict(ctx.session.state))
            ctx.session.state[self.state_key] = dict(self.payload)
            self.seen_state[self.state_key] = dict(self.payload)
            yield Event(
                author=self.name,
                invocation_id=ctx.invocation_id,
                content=genai_types.Content(role="model", parts=[genai_types.Part(text="ok")]),
                actions=EventActions(state_delta={self.state_key: dict(self.payload)}),
            )

    async def _run_committee(stances: tuple[str, str, str], conf: float):
        r2_calls: list[str] = []
        synth_calls: list[str] = []
        synth_seen_state: dict[str, object] = {}
        r1 = [
            _StubSpecialist(
                name="stub_fund",
                state_key=TEMP_KEY_FUNDAMENTAL,
                payload={"recommendation": stances[0], "confidence": conf},
                counter=[],
                seen_state={},
            ),
            _StubSpecialist(
                name="stub_sent",
                state_key=TEMP_KEY_SENTIMENT,
                payload={"recommendation": stances[1], "confidence": conf},
                counter=[],
                seen_state={},
            ),
            _StubSpecialist(
                name="stub_val",
                state_key=TEMP_KEY_VALUATION,
                payload={"recommendation": stances[2], "confidence": conf},
                counter=[],
                seen_state={},
            ),
        ]
        r2 = [
            _StubSpecialist(
                name="stub_r2_fund",
                state_key="temp:kai:rebuttal:fundamental",
                payload={"statement": "rebuttal"},
                counter=r2_calls,
                seen_state={},
            )
        ]
        synth = _StubSpecialist(
            name="stub_synth",
            state_key=TEMP_KEY_DECISION_CARD,
            payload={"thesis": "Synthesized decision"},
            counter=synth_calls,
            seen_state=synth_seen_state,
        )
        graph = build_kai_stock_committee_agent(
            ticker="NVDA",
            stage1_sub_agents=r1,
            round2_sub_agents=r2,
            synthesis_agent=synth,
        )
        sessions = InMemorySessionService()
        await sessions.create_session(app_name="kai_test", user_id="owner-1", session_id="s1")
        runner = Runner(agent=graph, app_name="kai_test", session_service=sessions)
        async for _ in runner.run_async(
            user_id="owner-1",
            session_id="s1",
            new_message=genai_types.Content(
                role="user", parts=[genai_types.Part(text="Analyze NVDA")]
            ),
        ):
            pass
        final_session = await sessions.get_session(
            app_name="kai_test", user_id="owner-1", session_id="s1"
        )
        # ADK 2.15 keeps temp:kai:* invocation-scoped so durable session storage stays lean.
        assert not any(k.startswith("temp:kai:") for k in final_session.state)
        return synth.seen_state, list(r2[0].counter), list(synth.counter)

    # Unanimous high conviction -> escalates out of LoopAgent, 0 Round-2 calls!
    unanimous_state, r2_unanimous, synth_unanimous = await _run_committee(
        ("buy", "bullish", "undervalued"), 0.82
    )
    assert unanimous_state[TEMP_KEY_SHORT_CIRCUIT] is True
    assert unanimous_state[TEMP_KEY_CONSENSUS]["consensus_decision"] == "BUY"
    assert r2_unanimous == []
    assert synth_unanimous == ["stub_synth"]
    assert unanimous_state[TEMP_KEY_DECISION_CARD]["thesis"] == "Synthesized decision"

    # Split stances -> LoopAgent runs Round-2 rebuttal exactly once!
    split_state, r2_split, synth_split = await _run_committee(
        ("buy", "bearish", "overvalued"), 0.80
    )
    assert split_state[TEMP_KEY_SHORT_CIRCUIT] is False
    assert r2_split == ["stub_r2_fund"]
    assert synth_split == ["stub_synth"]

    # 4. Shared ticker dossier caches SEC EDGAR facts for 7 days and fetches peer quotes in parallel.
    sec_calls: list[str] = []
    quote_calls: list[str] = []

    async def _fake_sec(sym: str):
        sec_calls.append(sym)
        return {"revenue_b": 130.5, "fcf_b": 60.2}

    async def _fake_quote(sym: str):
        quote_calls.append(sym)
        return {"ticker": sym, "price": 127.95}

    dossier1 = await prepare_ticker_dossier(
        "NVDA",
        peers=["AMD", "AVGO"],
        quote_fetcher=_fake_quote,
        sec_fetcher=_fake_sec,
        now_ts=1000.0,
    )
    dossier2 = await prepare_ticker_dossier(
        "NVDA",
        peers=["AMD", "AVGO"],
        quote_fetcher=_fake_quote,
        sec_fetcher=_fake_sec,
        now_ts=1000.0 + SEC_EXTRACTED_FACTS_TTL_SECONDS - 60,
    )
    assert dossier1["sec_cache_hit"] is False
    assert dossier2["sec_cache_hit"] is True
    assert sec_calls == ["NVDA"]
    assert set(dossier1["peer_quotes"].keys()) == {"AMD", "AVGO"}

    # 5. PodEncryptedArtifactService stores committee dossier + statement bytes with owner isolation.
    artifact_service = PodEncryptedArtifactService(owner_id="owner-1")
    art_name, art_ver = await persist_committee_dossier_artifact(
        artifact_service,
        owner_id="owner-1",
        session_id="s1",
        ticker="NVDA",
        dossier_payload={"decision": "BUY", "ticker": "NVDA"},
    )
    assert art_name.startswith("kai_committee_nvda_") and art_ver == 0

    staged = await stage_statement_import_artifact(
        artifact_service,
        owner_id="owner-1",
        session_id="s1",
        file_name="schwab_dec_2026.csv",
        mime_type="text/csv",
        raw_bytes=b"Symbol,Quantity,Market Value\nNVDA,25,3198.75\nMSFT,10,4404.50\n",
        existing_holdings=[
            {"symbol": "NVDA", "quantity": 20, "market_value": 2500.0, "currency": "USD"},
            {"symbol": "JNJ", "quantity": 5, "market_value": 800.0, "currency": "USD"},
        ],
        incoming_holdings=[
            {"symbol": "NVDA", "quantity": 25, "market_value": 3198.75, "currency": "USD"},
            {"symbol": "MSFT", "quantity": 10, "market_value": 4404.50, "currency": "USD"},
        ],
        observation_date="2026-12-12",
        currency="USD",
    )
    diff = staged["holding_diff_preview"]
    assert diff["added_count"] == 1 and diff["added"][0]["symbol"] == "MSFT"
    assert diff["changed_count"] == 1 and diff["changed"][0]["symbol"] == "NVDA"
    assert diff["removed_count"] == 1 and diff["removed"][0]["symbol"] == "JNJ"
    assert diff["observation_date"] == "2026-12-12" and diff["currency"] == "USD"

    # Negative control: foreign user cannot stage artifacts into owner-1's service.
    with pytest.raises(PermissionError):
        await stage_statement_import_artifact(
            artifact_service,
            owner_id="attacker-uid",
            session_id="s1",
            file_name="evil.csv",
            mime_type="text/csv",
            raw_bytes=b"x",
            incoming_holdings=[],
        )
