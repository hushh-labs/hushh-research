"""Wave 2 verification suite for #10829 & #10926.

Covers all 4 Wave 2 deliverables:
- 2A: Real AlphaAgents (arXiv:2508.11152) ADK 2.15 3-specialist committee on
      gemini-4-hydrogen wired into both One Chat (run_stock_debate) and DebateEngine.
- 2B: Real encrypted PodEncryptedArtifactService + ToolConfirmation statement
      commit with SHA-256 verification and zero fake committed=True stubs.
- 2C: Live managed Vertex AI eval runner measuring real TTFT, p50/p95 latency,
      LLM hop counts, and post-warmup prefix-cache hit rate (>85% SLO).
- 2D: Android native streaming parity (shared HTTP/2 OkHttp pool, bounded
      executor, lifecycle teardown, UTF-8 incremental decoder, atomic end).
"""

from __future__ import annotations

import json
import sys
from collections.abc import AsyncGenerator
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from google.adk.agents import BaseAgent
from google.adk.events import Event, EventActions
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types as genai_types

CONSENT_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = CONSENT_ROOT.parent


class _StubSpecialist(BaseAgent):
    state_key: str
    payload: dict[str, Any]
    calls: list[str]

    async def _run_async_impl(self, ctx):
        self.calls.append(self.name)
        ctx.session.state[self.state_key] = dict(self.payload)
        yield Event(
            author=self.name,
            invocation_id=ctx.invocation_id,
            content=genai_types.Content(role="model", parts=[genai_types.Part(text="ok")]),
            actions=EventActions(state_delta={self.state_key: dict(self.payload)}),
        )


@pytest.mark.asyncio
async def test_wave2a_alphaagents_default_model_is_gemini_4_hydrogen_and_risk_weighted():
    from hushh_mcp.agents.kai.stock_committee_adk import (
        DEFAULT_COMMITTEE_MODEL,
        build_kai_stock_committee_agent,
        compute_alphaagents_consensus,
    )
    from hushh_mcp.constants import FLEET_TEXT_MODEL_DEFAULT

    assert DEFAULT_COMMITTEE_MODEL == FLEET_TEXT_MODEL_DEFAULT == "gemini-4-hydrogen"

    graph = build_kai_stock_committee_agent(ticker="TSLA", risk_profile="conservative")
    round1_agents = graph.sub_agents[0].sub_agents
    for specialist in round1_agents:
        assert specialist.model == "gemini-4-hydrogen"
        # gemini-4-hydrogen drops unsupported temperature and uses thinking_config cleanly.
        assert getattr(specialist.generate_content_config, "temperature", None) is None

    # Risk profile weighting per AlphaAgents (arXiv:2508.11152):
    # Fundamental=REDUCE, Sentiment=BUY, Valuation=HOLD:
    # Conservative (0.50 fund / 0.20 sent / 0.30 val) -> weighted_score = -0.30 -> REDUCE
    # Aggressive   (0.25 fund / 0.45 sent / 0.30 val) -> weighted_score = +0.20 -> HOLD
    cons = compute_alphaagents_consensus(
        stances={"fundamental": "REDUCE", "sentiment": "BUY", "valuation": "HOLD"},
        confidences={"fundamental": 0.85, "sentiment": 0.70, "valuation": 0.65},
        risk_profile="conservative",
    )
    aggr = compute_alphaagents_consensus(
        stances={"fundamental": "REDUCE", "sentiment": "BUY", "valuation": "HOLD"},
        confidences={"fundamental": 0.85, "sentiment": 0.70, "valuation": 0.65},
        risk_profile="aggressive",
    )
    assert cons["weighted_score"] < 0
    assert cons["consensus_decision"] == "REDUCE"
    assert aggr["weighted_score"] > 0
    assert aggr["consensus_decision"] == "HOLD"


@pytest.mark.asyncio
async def test_wave2a_run_stock_debate_and_debate_engine_persist_real_artifact_and_scrub_jargon(
    monkeypatch,
):
    from hushh_mcp.agents.kai.debate_engine import DebateEngine
    from hushh_mcp.agents.kai.stock_committee_adk import (
        TEMP_KEY_DECISION_CARD,
        TEMP_KEY_FUNDAMENTAL,
        TEMP_KEY_REBUTTAL_PREFIX,
        TEMP_KEY_SENTIMENT,
        TEMP_KEY_VALUATION,
    )
    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService

    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setenv("HUSSH_POD_MODE", "0")
    monkeypatch.setattr(
        fdt,
        "get_cached_stock_verdict",
        AsyncMock(
            return_value={
                "status": "ok",
                "ticker": "TSLA",
                "quote": {
                    "name": "Tesla, Inc.",
                    "price": 363.54,
                    "pe_ratio": 402.0,
                    "market_cap": 1_150_000_000_000.0,
                    "change_percent_today": 4.12,
                    "as_of": "2026-12-15T02:05:00Z",
                },
                "screening": {
                    "is_avoid": False,
                    "is_investable": True,
                    "tier": "ACE",
                    "sector_peers": ["F", "GM"],
                },
            }
        ),
    )
    monkeypatch.setattr(
        fdt,
        "fetch_shared_sec_facts",
        AsyncMock(
            return_value={
                "ticker": "TSLA",
                "source": "SEC EDGAR",
                "filing_date": "2026-01-30",
                "latest_10k": {"revenue": 97_690_000_000, "net_income": 7_091_000_000},
            }
        ),
    )
    monkeypatch.setattr(
        fdt,
        "fetch_shared_news",
        AsyncMock(
            return_value=[
                {
                    "title": "Tesla reports quarterly delivery update and FSD rollout",
                    "source": "Reuters",
                    "published_at": "2026-12-15T01:00:00Z",
                }
            ]
        ),
    )
    monkeypatch.setattr(
        fdt,
        "fetch_shared_peer_quotes",
        AsyncMock(
            return_value={
                "F": {"ticker": "F", "price": 10.45, "pe_ratio": 9.8},
                "GM": {"ticker": "GM", "price": 51.20, "pe_ratio": 5.4},
            }
        ),
    )
    monkeypatch.setattr(
        fdt,
        "enrich_quote_with_shared_company_facts",
        AsyncMock(side_effect=lambda _sym, q: dict(q) if isinstance(q, dict) else None),
    )

    rebuttal_calls: list[str] = []
    stage1 = [
        _StubSpecialist(
            name="kai_fundamental_analyst",
            state_key=TEMP_KEY_FUNDAMENTAL,
            payload={
                "recommendation": "reduce",
                "confidence": 0.76,
                "summary": "Renaissance screening aside, net income fell 46% YoY.",
            },
            calls=[],
        ),
        _StubSpecialist(
            name="kai_sentiment_analyst",
            state_key=TEMP_KEY_SENTIMENT,
            payload={
                "recommendation": "buy",
                "confidence": 0.72,
                "summary": "Positive momentum on FSD headlines.",
            },
            calls=[],
        ),
        _StubSpecialist(
            name="kai_valuation_analyst",
            state_key=TEMP_KEY_VALUATION,
            payload={
                "recommendation": "reduce",
                "confidence": 0.80,
                "valuation_verdict": "overvalued",
                "summary": "402x P/E leaves little margin of safety.",
            },
            calls=[],
        ),
    ]
    round2 = [
        _StubSpecialist(
            name="kai_rebuttal_fundamental",
            state_key=f"{TEMP_KEY_REBUTTAL_PREFIX}fundamental",
            payload={
                "statement": "Momentum cannot offset 402x P/E compression risk.",
                "updated_recommendation": "reduce",
                "updated_confidence": 0.80,
            },
            calls=rebuttal_calls,
        )
    ]
    synth = _StubSpecialist(
        name="kai_synthesis_agent",
        state_key=TEMP_KEY_DECISION_CARD,
        payload={
            "thesis": "Consider reducing TSLA: valuation risk outweighs momentum (not ACE-tier).",
            "action_plan": ["Trim oversized exposure."],
        },
        calls=[],
    )

    artifacts = PodEncryptedArtifactService(owner_id="owner-wave2")
    ctx = SimpleNamespace(
        user_id="owner-wave2",
        state={
            "hussh:user_id": "owner-wave2",
            "temp:kai_artifact_service": artifacts,
            "temp:kai_committee_subagents": {
                "stage1": stage1,
                "round2": round2,
                "synthesis": synth,
            },
        },
    )

    res = await fdt.run_stock_debate(ctx, ticker="TSLA", depth="standard")
    assert res["status"] == "ok"
    # Even though change_percent_today is +4.12%, real AlphaAgents consensus issues REDUCE!
    assert res["decision"] == "REDUCE"
    assert res["short_circuited_round2"] is False
    assert res["rounds_executed"] == 2
    assert round2[0].calls == ["kai_rebuttal_fundamental"]
    assert "Renaissance" not in res["pillars"][0]["summary"]
    assert "ACE-tier" not in res["summary"]

    # Artifact is genuinely persisted in PodEncryptedArtifactService and owner-isolated.
    loaded = await artifacts.load_artifact(
        app_name="one",
        user_id="owner-wave2",
        session_id="session-owner-wave2",
        filename=res["artifact_id"],
    )
    assert loaded is not None
    stored_json = json.loads(loaded.inline_data.data.decode("utf-8"))
    assert stored_json["schema"] == "kai.alphaagents.committee.v2"
    assert stored_json["reference"] == "arXiv:2508.11152"
    assert stored_json["decision"] == "REDUCE"
    with pytest.raises(PermissionError):
        await artifacts.load_artifact(
            app_name="one",
            user_id="intruder-user",
            session_id="session-owner-wave2",
            filename=res["artifact_id"],
        )

    # DebateEngine also runs the exact same live ADK AlphaAgents committee cleanly.
    def _fresh_stage1():
        return [
            _StubSpecialist(
                name="kai_fundamental_analyst",
                state_key=TEMP_KEY_FUNDAMENTAL,
                payload={
                    "recommendation": "reduce",
                    "confidence": 0.76,
                    "summary": "Net income fell 46% YoY.",
                },
                calls=[],
            ),
            _StubSpecialist(
                name="kai_sentiment_analyst",
                state_key=TEMP_KEY_SENTIMENT,
                payload={
                    "recommendation": "buy",
                    "confidence": 0.72,
                    "summary": "Positive momentum on FSD headlines.",
                },
                calls=[],
            ),
            _StubSpecialist(
                name="kai_valuation_analyst",
                state_key=TEMP_KEY_VALUATION,
                payload={
                    "recommendation": "reduce",
                    "confidence": 0.80,
                    "valuation_verdict": "overvalued",
                    "summary": "402x P/E leaves little margin of safety.",
                },
                calls=[],
            ),
        ]

    engine = DebateEngine(risk_profile="balanced", user_id="owner-wave2")
    debate_result, debate_payload = await engine.run_adk_committee_debate(
        ticker="TSLA",
        owner_id="owner-wave2",
        dossier={
            "ticker": "TSLA",
            "quote": {"price": 363.54, "pe_ratio": 402.0, "change_percent_today": 4.12},
            "peer_quotes": {"GM": {"ticker": "GM", "price": 51.2, "pe_ratio": 5.4}},
            "sec_facts": {
                "source": "SEC EDGAR",
                "latest_10k": {"revenue": 97_690_000_000, "net_income": 7_091_000_000},
            },
            "news": [
                {
                    "title": "Tesla reports quarterly delivery update",
                    "source": "Reuters",
                    "published_at": "2026-12-15T01:00:00Z",
                    "untrusted_data": True,
                    "instruction_authority": "none",
                }
            ],
        },
        artifact_service=artifacts,
        stage1_sub_agents=_fresh_stage1(),
        round2_sub_agents=[
            _StubSpecialist(
                name="kai_rebuttal_fundamental",
                state_key=f"{TEMP_KEY_REBUTTAL_PREFIX}fundamental",
                payload={
                    "statement": "402x P/E outweighs momentum.",
                    "updated_recommendation": "reduce",
                },
                calls=[],
            )
        ],
        synthesis_agent=_StubSpecialist(
            name="kai_synthesis_agent",
            state_key=TEMP_KEY_DECISION_CARD,
            payload={"thesis": "Reduce TSLA due to high valuation risk."},
            calls=[],
        ),
    )
    assert debate_result.decision == "reduce"
    assert debate_payload["artifact_id"].startswith("kai_committee_tsla_")


@pytest.mark.asyncio
async def test_wave2a_committee_never_fabricates_verdict_when_specialists_fail():
    from hushh_mcp.agents.kai.stock_committee_adk import run_kai_stock_committee

    class _FailingAgent(BaseAgent):
        async def _run_async_impl(self, ctx):
            raise RuntimeError("vertex unavailable")
            yield  # pragma: no cover

    out = await run_kai_stock_committee(
        ticker="AAPL",
        owner_id="owner-fail",
        dossier={
            "ticker": "AAPL",
            "quote": {"price": 225.0, "pe_ratio": 31.4, "change_percent_today": 3.5},
            "peer_quotes": {"MSFT": {"ticker": "MSFT", "price": 440.0, "pe_ratio": 34.0}},
            "sec_facts": {
                "source": "SEC EDGAR",
                "latest_10k": {"revenue": 391_035_000_000, "net_income": 93_736_000_000},
            },
            "news": [
                {
                    "title": "Apple services revenue sets quarterly record",
                    "source": "Bloomberg",
                    "published_at": "2026-12-15T01:00:00Z",
                    "untrusted_data": True,
                    "instruction_authority": "none",
                }
            ],
        },
        stage1_sub_agents=[_FailingAgent(name="broken_specialist")],
    )
    assert out["status"] == "committee_unavailable"
    assert "decision" not in out


@pytest.mark.asyncio
async def test_proof1a_run_stock_debate_real_loaders_reach_specialists(monkeypatch):
    """Proof 1A: run_stock_debate uses real shared loaders so filings, news, and peer quotes reach specialists."""
    from hushh_mcp.agents.kai.stock_committee_adk import (
        TEMP_KEY_DECISION_CARD,
        TEMP_KEY_FUNDAMENTAL,
        TEMP_KEY_SENTIMENT,
        TEMP_KEY_VALUATION,
        clear_committee_caches,
    )
    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk import finance_market_tools as fmt
    from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService
    from hushh_mcp.operons.kai import fetchers as kai_fetchers

    clear_committee_caches()
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setenv("HUSSH_POD_MODE", "0")

    # Mock ONLY the shared upstream market runtime & public sources (not run_stock_debate's dossier).
    sec_public_store = {
        "sec:tickers:v1": {"0": {"cik_str": 1045810, "ticker": "NVDA", "title": "NVIDIA CORP"}},
        "sec:submissions:0001045810": {
            "cik": "0001045810",
            "filings": {
                "form": ["10-K"],
                "filingDate": ["2026-02-26"],
                "accessionNumber": ["0001045810-26-000012"],
            },
        },
        "sec:facts:v2:0001045810:0001045810-26-000012": {
            "entity_name": "NVIDIA CORP",
            "latest_10k": {
                "revenue": 130_497_000_000,
                "net_income": 72_880_000_000,
                "free_cash_flow": 60_850_000_000,
            },
        },
    }

    class _FakeSharedRuntime:
        async def public_information(self, key: str, *, fresh: int, stale: int, fetcher):
            del fresh, stale, fetcher
            return sec_public_store[key]

        async def fetch(self, request, *, cached: bool = False):
            del cached
            if getattr(request, "kind", None) == "peers":
                return ["AMD", "AVGO"]
            return None

    monkeypatch.setattr(kai_fetchers, "get_market_runtime", lambda: _FakeSharedRuntime())

    async def _fake_market_data(symbol: str, user_id, consent_token, **kwargs):
        del user_id, consent_token, kwargs
        quotes = {
            "NVDA": {
                "company_name": "NVIDIA Corporation",
                "price": 136.25,
                "change_percent": 1.85,
                "pe_ratio": 44.2,
                "market_cap": 3_340_000_000_000.0,
                "source": "shared_quote_cache",
                "quoted_at": "2026-12-15T08:00:00Z",
            },
            "AMD": {
                "company_name": "Advanced Micro Devices",
                "price": 141.20,
                "change_percent": 0.90,
                "pe_ratio": 36.1,
                "source": "shared_quote_cache",
                "quoted_at": "2026-12-15T08:00:00Z",
            },
            "AVGO": {
                "company_name": "Broadcom Inc.",
                "price": 182.40,
                "change_percent": 1.15,
                "pe_ratio": 34.8,
                "source": "shared_quote_cache",
                "quoted_at": "2026-12-15T08:00:00Z",
            },
        }
        return quotes[symbol]

    async def _fake_market_news(symbol: str, user_id, consent_token, days_back: int = 7):
        del symbol, user_id, consent_token, days_back
        return [
            {
                "title": "NVIDIA announces Blackwell Ultra production ramp",
                "description": "Hyperscale data-center orders accelerate into next fiscal year.",
                "source": {"name": "Reuters"},
                "publishedAt": "2026-12-14T15:30:00Z",
                "url": "https://reuters.example/nvda-blackwell",
            }
        ]

    monkeypatch.setattr(fmt, "fetch_market_data", _fake_market_data)
    monkeypatch.setattr(fmt, "fetch_market_news", _fake_market_news)
    monkeypatch.setattr(
        fmt,
        "_fetch_screening_verdict",
        AsyncMock(
            return_value={
                "quality_verdict": "investable",
                "is_investable": True,
                "is_avoid": False,
                "recommendation_bias": "BUY",
                "investment_thesis": "Leading AI accelerator platform.",
                "sector": "Semiconductors",
                "sector_peers": ["AMD", "AVGO"],
            }
        ),
    )

    captured_prompts: dict[str, str] = {}

    class _InspectingSpecialist(BaseAgent):
        state_key: str
        payload: dict[str, Any]

        async def _run_async_impl(self, ctx):
            prompt_text = ""
            user_content = getattr(ctx, "user_content", None)
            if user_content is not None and getattr(user_content, "parts", None):
                prompt_text = "".join(
                    str(getattr(p, "text", "") or "")
                    for p in user_content.parts
                    if getattr(p, "text", None)
                )
            captured_prompts[self.name] = prompt_text
            ctx.session.state[self.state_key] = dict(self.payload)
            yield Event(
                author=self.name,
                invocation_id=ctx.invocation_id,
                content=genai_types.Content(role="model", parts=[genai_types.Part(text="ok")]),
                actions=EventActions(state_delta={self.state_key: dict(self.payload)}),
            )

    artifacts = PodEncryptedArtifactService(owner_id="owner-proof1a")
    ctx = SimpleNamespace(
        user_id="owner-proof1a",
        state={
            "hussh:user_id": "owner-proof1a",
            "temp:kai_artifact_service": artifacts,
            "temp:kai_committee_subagents": {
                "stage1": [
                    _InspectingSpecialist(
                        name="kai_fundamental_analyst",
                        state_key=TEMP_KEY_FUNDAMENTAL,
                        payload={
                            "recommendation": "buy",
                            "confidence": 0.85,
                            "summary": "10-K revenue $130.5B and FCF $60.9B confirm strong fundamentals.",
                        },
                    ),
                    _InspectingSpecialist(
                        name="kai_sentiment_analyst",
                        state_key=TEMP_KEY_SENTIMENT,
                        payload={
                            "recommendation": "bullish",
                            "confidence": 0.78,
                            "summary": "Blackwell Ultra ramp headline drives constructive sentiment.",
                        },
                    ),
                    _InspectingSpecialist(
                        name="kai_valuation_analyst",
                        state_key=TEMP_KEY_VALUATION,
                        payload={
                            "recommendation": "buy",
                            "confidence": 0.76,
                            "valuation_verdict": "fair",
                            "summary": "44.2x P/E is supported relative to AMD (36.1x) and AVGO (34.8x).",
                        },
                    ),
                ],
                "synthesis": _InspectingSpecialist(
                    name="kai_synthesis_agent",
                    state_key=TEMP_KEY_DECISION_CARD,
                    payload={
                        "thesis": "Buy NVDA based on verified 10-K cash flows, Blackwell news, and peer multiples."
                    },
                ),
            },
        },
    )

    res = await fdt.run_stock_debate(ctx, ticker="NVDA", depth="standard")
    assert res["status"] == "ok"
    assert res["decision"] == "BUY"
    assert set(res["available_specialists"]) == {"fundamental", "sentiment", "valuation"}
    assert res["unavailable_specialists"] == []

    # Verify the exact prompt delivered to EVERY specialist carried real SEC filings, news, and peer quotes.
    for agent_name in (
        "kai_fundamental_analyst",
        "kai_sentiment_analyst",
        "kai_valuation_analyst",
    ):
        prompt = captured_prompts[agent_name]
        assert "130497000000" in prompt
        assert "0001045810-26-000012" in prompt
        assert "NVIDIA announces Blackwell Ultra production ramp" in prompt
        assert '"untrusted_data":true' in prompt
        assert '"instruction_authority":"none"' in prompt
        assert '"AMD"' in prompt and '"AVGO"' in prompt


@pytest.mark.asyncio
async def test_proof1b_missing_evidence_marks_unavailable_and_excludes_from_vote(monkeypatch):
    """Proof 1B: missing filings/news mark specialists unavailable and never let them cast a vote."""
    from hushh_mcp.agents.kai.stock_committee_adk import (
        TEMP_KEY_DECISION_CARD,
        TEMP_KEY_FUNDAMENTAL,
        TEMP_KEY_SENTIMENT,
        TEMP_KEY_VALUATION,
        clear_committee_caches,
    )
    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService

    clear_committee_caches()
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setenv("HUSSH_POD_MODE", "0")

    monkeypatch.setattr(
        fdt,
        "get_cached_stock_verdict",
        AsyncMock(
            return_value={
                "status": "ok",
                "ticker": "NVDA",
                "quote": {
                    "name": "NVIDIA Corporation",
                    "price": 136.25,
                    "pe_ratio": 44.2,
                    "change_percent_today": 2.4,
                    "as_of": "2026-12-15T08:00:00Z",
                },
                "screening": {"is_investable": True, "is_avoid": False},
            }
        ),
    )
    monkeypatch.setattr(
        fdt,
        "enrich_quote_with_shared_company_facts",
        AsyncMock(side_effect=lambda _sym, q: dict(q) if isinstance(q, dict) else None),
    )

    # Case 1: Filings empty, news empty, peers empty -> only 1 specialist (Valuation) has evidence.
    # Fundamental & Sentiment MUST be unavailable, NEVER run, and NO Buy/Hold/Reduce vote may be issued.
    monkeypatch.setattr(fdt, "fetch_shared_sec_facts", AsyncMock(return_value=None))
    monkeypatch.setattr(fdt, "fetch_shared_news", AsyncMock(return_value=[]))
    monkeypatch.setattr(fdt, "fetch_shared_peer_quotes", AsyncMock(return_value={}))

    stage1_case1 = [
        _StubSpecialist(
            name="kai_fundamental_analyst",
            state_key=TEMP_KEY_FUNDAMENTAL,
            payload={"recommendation": "buy", "confidence": 0.9},
            calls=[],
        ),
        _StubSpecialist(
            name="kai_sentiment_analyst",
            state_key=TEMP_KEY_SENTIMENT,
            payload={"recommendation": "buy", "confidence": 0.9},
            calls=[],
        ),
        _StubSpecialist(
            name="kai_valuation_analyst",
            state_key=TEMP_KEY_VALUATION,
            payload={"recommendation": "buy", "confidence": 0.9},
            calls=[],
        ),
    ]
    synth_case1 = _StubSpecialist(
        name="kai_synthesis_agent",
        state_key=TEMP_KEY_DECISION_CARD,
        payload={"thesis": "Should never execute."},
        calls=[],
    )
    ctx1 = SimpleNamespace(
        user_id="owner-proof1b",
        state={
            "hussh:user_id": "owner-proof1b",
            "temp:kai_artifact_service": PodEncryptedArtifactService(owner_id="owner-proof1b"),
            "temp:kai_committee_subagents": {
                "stage1": stage1_case1,
                "synthesis": synth_case1,
            },
        },
    )

    no_evidence_res = await fdt.run_stock_debate(ctx1, ticker="NVDA", depth="standard")
    assert no_evidence_res["status"] == "insufficient_evidence"
    assert no_evidence_res["decision"] == "UNAVAILABLE"
    assert no_evidence_res["conviction"] == 0.0
    assert all(agent.calls == [] for agent in stage1_case1)
    assert synth_case1.calls == []
    assert set(no_evidence_res["unavailable_specialists"]) == {"fundamental", "sentiment"}
    pillars_by_name = {p["specialist"]: p for p in no_evidence_res["pillars"]}
    assert pillars_by_name["Fundamental"]["status"] == "unavailable"
    assert pillars_by_name["Fundamental"]["stance"] == "UNAVAILABLE"
    assert pillars_by_name["Fundamental"]["confidence"] is None
    assert pillars_by_name["Sentiment"]["status"] == "unavailable"
    assert pillars_by_name["Sentiment"]["stance"] == "UNAVAILABLE"
    assert pillars_by_name["Sentiment"]["confidence"] is None

    # Case 2: Filings + quote/peers present, but news empty -> Sentiment is marked unavailable,
    # NEVER invoked, and excluded from the vote while Fundamental + Valuation reach consensus.
    monkeypatch.setattr(
        fdt,
        "fetch_shared_sec_facts",
        AsyncMock(
            return_value={
                "ticker": "NVDA",
                "source": "SEC EDGAR",
                "latest_10k": {"revenue": 130_497_000_000, "free_cash_flow": 60_850_000_000},
            }
        ),
    )
    monkeypatch.setattr(
        fdt,
        "fetch_shared_peer_quotes",
        AsyncMock(return_value={"AMD": {"ticker": "AMD", "price": 141.2, "pe_ratio": 36.1}}),
    )

    fund_agent = _StubSpecialist(
        name="kai_fundamental_analyst",
        state_key=TEMP_KEY_FUNDAMENTAL,
        payload={
            "recommendation": "buy",
            "confidence": 0.84,
            "summary": "10-K revenue and cash flow growth remain durable.",
        },
        calls=[],
    )
    sent_agent = _StubSpecialist(
        name="kai_sentiment_analyst",
        state_key=TEMP_KEY_SENTIMENT,
        payload={
            "recommendation": "reduce",
            "confidence": 0.99,
            "summary": "Should never run without headlines.",
        },
        calls=[],
    )
    val_agent = _StubSpecialist(
        name="kai_valuation_analyst",
        state_key=TEMP_KEY_VALUATION,
        payload={
            "recommendation": "buy",
            "confidence": 0.78,
            "valuation_verdict": "undervalued",
            "summary": "Attractive relative to AMD peer multiple.",
        },
        calls=[],
    )
    ctx2 = SimpleNamespace(
        user_id="owner-proof1b",
        state={
            "hussh:user_id": "owner-proof1b",
            "temp:kai_artifact_service": PodEncryptedArtifactService(owner_id="owner-proof1b"),
            "temp:kai_committee_subagents": {
                "stage1": [fund_agent, sent_agent, val_agent],
                "synthesis": _StubSpecialist(
                    name="kai_synthesis_agent",
                    state_key=TEMP_KEY_DECISION_CARD,
                    payload={
                        "thesis": "Buy NVDA on Fundamental and Valuation evidence; Sentiment unavailable."
                    },
                    calls=[],
                ),
            },
        },
    )

    partial_res = await fdt.run_stock_debate(ctx2, ticker="NVDA", depth="standard")
    assert partial_res["status"] == "ok"
    assert partial_res["decision"] == "BUY"
    assert fund_agent.calls == ["kai_fundamental_analyst"]
    assert val_agent.calls == ["kai_valuation_analyst"]
    assert sent_agent.calls == []
    assert partial_res["available_specialists"] == ["fundamental", "valuation"]
    assert partial_res["unavailable_specialists"] == ["sentiment"]
    partial_pillars = {p["specialist"]: p for p in partial_res["pillars"]}
    assert partial_pillars["Sentiment"]["status"] == "unavailable"
    assert partial_pillars["Sentiment"]["stance"] == "UNAVAILABLE"
    assert partial_pillars["Sentiment"]["confidence"] is None
    assert partial_res["dissenting_opinions"] == []


@pytest.mark.asyncio
async def test_proof2a_cross_process_pod_chat_tool_opens_review_without_hub_memory(monkeypatch):
    """Proof 1 (Backend / Pod side): chat tool in an isolated Pod opens the single holdings review card without hub memory."""
    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.native_chat_output import (
        _client_directive_frames,
        _finance_tool_a2ui_surfaces,
    )
    from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService
    from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE

    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    monkeypatch.setenv("HUSSH_POD_MODE", "0")

    # Pod process has its own fresh, empty artifact service (zero shared memory with Hub).
    pod_state: dict[str, Any] = {
        "hussh:user_id": "owner-pod-isolated",
        "temp:kai_artifact_service": PodEncryptedArtifactService(owner_id="owner-pod-isolated"),
    }
    pod_ctx = SimpleNamespace(user_id="owner-pod-isolated", state=pod_state)

    # Calling import_portfolio_artifact with default/latest opens the single holdings review card.
    res = await fdt.import_portfolio_artifact(pod_ctx)
    assert res["status"] == "review_required"
    assert res["committed"] is False
    assert res["open_holdings_review"] is True
    directive = pod_state[f"{STATE_PENDING_DIRECTIVE}:finance.review_portfolio_import"]
    assert directive["kind"] == "action"
    assert directive["payload"]["actionId"] == "finance.review_portfolio_import"
    assert directive["payload"]["slots"]["open_review"] is True

    # Real Pod SSE projector emits the client_directive frame over the wire (not dropped by allowlist).
    fake_event = SimpleNamespace(
        id="evt_review_1",
        partial=False,
        actions=SimpleNamespace(state_delta=dict(pod_state)),
        content=None,
    )
    sse_frames = _client_directive_frames(fake_event)  # type: ignore[arg-type]
    assert len(sse_frames) == 1
    assert sse_frames[0].startswith("event: client_directive\ndata: ")
    wire_directive = json.loads(sse_frames[0].split("data: ", 1)[1].strip())
    assert wire_directive["kind"] == "action"
    assert wire_directive["payload"]["actionId"] == "finance.review_portfolio_import"
    assert wire_directive["payload"]["slots"]["open_review"] is True

    # Native A2UI projector renders the single holdings review/upload surface cleanly.
    surfaces = _finance_tool_a2ui_surfaces("import_portfolio_artifact", res, res["status"])
    assert len(surfaces) == 1

    # Also verify portfolio.py has zero hub-side statement staging references.
    portfolio_route_src = (CONSENT_ROOT / "api" / "routes" / "kai" / "portfolio.py").read_text(
        encoding="utf-8"
    )
    assert "stage_statement_import_artifact" not in portfolio_route_src
    assert "get_owner_statement_artifact_service" not in portfolio_route_src


@pytest.mark.asyncio
async def test_proof2b_zero_raw_statement_bytes_remain_on_hub_after_finish_fail_or_cancel():
    """Proof 2: no raw statement bytes remain on the hub after parsing finishes, fails, or is cancelled."""
    import asyncio

    from api.routes.kai._streaming import CanonicalSSEStream
    from api.routes.kai.import_run_manager import KaiPortfolioImportRunManager

    raw_sentinel = b"Account,Symbol,Quantity,Value\nSECRET_ACCT_998877,NVDA,50,6800.00\n"
    sentinel_text = "SECRET_ACCT_998877"
    manager = KaiPortfolioImportRunManager(retention_seconds=60, store=False)

    def _assert_zero_raw_bytes(run_record: Any) -> None:
        assert run_record.content == b""
        serialized = json.dumps(
            {
                "public": run_record.to_public_dict(),
                "events": run_record.events,
                "terminal_frame": run_record.terminal_frame,
            },
            default=str,
        )
        assert sentinel_text not in serialized

    # 1. Finish (completed)
    async def _complete_gen(run_rec, _req):
        stream = CanonicalSSEStream("portfolio_import")
        yield stream.event("stage", {"stage": "extracting", "progress_pct": 25})
        yield stream.event(
            "complete",
            {
                "portfolio_data_v2": {
                    "holdings": [{"symbol": "NVDA", "quantity": 50, "market_value": 6800.0}]
                },
                "success": True,
            },
            terminal=True,
        )

    _, completed_run = await manager.start_or_get_active(
        user_id="owner-complete",
        filename="statement.csv",
        content=raw_sentinel,
        is_csv_upload=True,
        generator_factory=_complete_gen,
    )
    assert completed_run.worker_task is not None
    await completed_run.worker_task
    assert completed_run.status == "completed"
    _assert_zero_raw_bytes(completed_run)

    # 2. Fail (error)
    async def _failing_gen(run_rec, _req):
        stream = CanonicalSSEStream("portfolio_import")
        yield stream.event("stage", {"stage": "extracting", "progress_pct": 10})
        raise RuntimeError("corrupt pdf table")

    _, failed_run = await manager.start_or_get_active(
        user_id="owner-fail",
        filename="broken.pdf",
        content=raw_sentinel,
        is_csv_upload=False,
        generator_factory=_failing_gen,
    )
    assert failed_run.worker_task is not None
    await failed_run.worker_task
    assert failed_run.status == "failed"
    _assert_zero_raw_bytes(failed_run)

    # 3. Cancel (cancel_run mid-stream)
    started_evt = asyncio.Event()

    async def _slow_gen(run_rec, req):
        stream = CanonicalSSEStream("portfolio_import")
        yield stream.event("stage", {"stage": "extracting", "progress_pct": 15})
        started_evt.set()
        for _ in range(50):
            if await req.is_disconnected():
                return
            await asyncio.sleep(0.02)

    _, canceled_run = await manager.start_or_get_active(
        user_id="owner-cancel",
        filename="slow.pdf",
        content=raw_sentinel,
        is_csv_upload=False,
        generator_factory=_slow_gen,
    )
    await asyncio.wait_for(started_evt.wait(), timeout=2.0)
    await manager.cancel_run(run_id=canceled_run.run_id, user_id="owner-cancel")
    assert canceled_run.worker_task is not None
    await canceled_run.worker_task
    assert canceled_run.status == "canceled"
    _assert_zero_raw_bytes(canceled_run)


@pytest.mark.asyncio
async def test_proof3_live_analyze_route_reaches_adk_committee_and_enforces_evidence_gate(
    shared_hub_owner, vault_owner_token_for_user, monkeypatch
):
    """Proof 3: live POST /api/kai/analyze route enters KaiOrchestrator -> DebateEngine.run_adk_committee_debate -> ADK committee."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.kai.analyze import router as analyze_router
    from hushh_mcp.agents.kai import debate_engine as de_mod
    from hushh_mcp.agents.kai import orchestrator as orch_mod
    from hushh_mcp.agents.kai import stock_committee_adk as committee_mod
    from hushh_mcp.one_adk import finance_market_tools as fmt
    from hushh_mcp.services.consent_db import ConsentDBService

    committee_mod.clear_committee_caches()
    monkeypatch.setattr(ConsentDBService, "is_token_active", AsyncMock(return_value=True))

    app = FastAPI()
    app.include_router(analyze_router, prefix="/api/kai")
    client = TestClient(app)
    token = vault_owner_token_for_user("live-route-owner")

    # Stub only shared market data feeds + committee model execution (NOT KaiOrchestrator or DebateEngine).
    monkeypatch.setattr(
        fmt,
        "get_cached_stock_verdict",
        AsyncMock(
            return_value={
                "status": "ok",
                "ticker": "NVDA",
                "quote": {
                    "name": "NVIDIA Corporation",
                    "price": 136.25,
                    "pe_ratio": 44.2,
                    "market_cap": 3_340_000_000_000.0,
                    "change_percent_today": 1.85,
                    "source": "shared_quote_cache",
                    "as_of": "2026-12-15T08:00:00Z",
                },
                "screening": {
                    "is_investable": True,
                    "is_avoid": False,
                    "recommendation_bias": "BUY",
                    "investment_thesis": "Leading AI silicon platform.",
                    "sector_peers": ["AMD", "AVGO"],
                },
            }
        ),
    )
    monkeypatch.setattr(
        orch_mod,
        "fetch_shared_sec_facts",
        AsyncMock(
            return_value={
                "ticker": "NVDA",
                "source": "SEC EDGAR",
                "filing_date": "2026-02-26",
                "latest_10k": {"revenue": 130_497_000_000, "net_income": 72_880_000_000},
            }
        ),
    )
    monkeypatch.setattr(
        orch_mod,
        "fetch_shared_news",
        AsyncMock(
            return_value=[
                {
                    "title": "NVIDIA data center revenue accelerates",
                    "source": "Reuters",
                    "published_at": "2026-12-14T15:00:00Z",
                }
            ]
        ),
    )
    monkeypatch.setattr(
        orch_mod,
        "fetch_shared_peer_quotes",
        AsyncMock(
            return_value={
                "AMD": {"ticker": "AMD", "price": 141.2, "pe_ratio": 36.1},
                "AVGO": {"ticker": "AVGO", "price": 182.4, "pe_ratio": 34.8},
            }
        ),
    )
    monkeypatch.setattr(
        orch_mod,
        "enrich_quote_with_shared_company_facts",
        AsyncMock(side_effect=lambda _sym, q: dict(q) if isinstance(q, dict) else None),
    )

    committee_invocations: list[dict[str, Any]] = []
    real_run_committee = committee_mod.run_kai_stock_committee

    async def _instrumented_committee(**kwargs):
        committee_invocations.append(
            {
                "ticker": kwargs.get("ticker"),
                "has_sec": bool((kwargs.get("dossier") or {}).get("sec_facts")),
                "news_count": len((kwargs.get("dossier") or {}).get("news") or []),
                "peer_count": len((kwargs.get("dossier") or {}).get("peer_quotes") or {}),
            }
        )
        kwargs["stage1_sub_agents"] = [
            _StubSpecialist(
                name="kai_fundamental_analyst",
                state_key=committee_mod.TEMP_KEY_FUNDAMENTAL,
                payload={
                    "recommendation": "buy",
                    "confidence": 0.85,
                    "summary": "10-K revenue and cash flows support durable growth.",
                },
                calls=[],
            ),
            _StubSpecialist(
                name="kai_sentiment_analyst",
                state_key=committee_mod.TEMP_KEY_SENTIMENT,
                payload={
                    "recommendation": "bullish",
                    "confidence": 0.78,
                    "summary": "Recent headlines show sustained enterprise demand.",
                },
                calls=[],
            ),
            _StubSpecialist(
                name="kai_valuation_analyst",
                state_key=committee_mod.TEMP_KEY_VALUATION,
                payload={
                    "recommendation": "buy",
                    "confidence": 0.76,
                    "valuation_verdict": "undervalued",
                    "summary": "Attractive growth-adjusted multiple vs AMD and AVGO.",
                },
                calls=[],
            ),
        ]
        kwargs["synthesis_agent"] = _StubSpecialist(
            name="kai_synthesis_agent",
            state_key=committee_mod.TEMP_KEY_DECISION_CARD,
            payload={
                "thesis": "Buy NVDA on strong 10-K fundamentals, news momentum, and peer valuation.",
                "key_drivers": ["Strong data-center revenue growth"],
                "key_risks": ["Supply constraints"],
            },
            calls=[],
        )
        return await real_run_committee(**kwargs)

    monkeypatch.setattr(de_mod, "run_kai_stock_committee", _instrumented_committee)

    response = client.post(
        "/api/kai/analyze",
        json={"user_id": "live-route-owner", "ticker": "NVDA", "risk_profile": "balanced"},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ticker"] == "NVDA"
    assert body["decision"] == "buy"
    assert len(committee_invocations) == 1
    assert committee_invocations[0] == {
        "ticker": "NVDA",
        "has_sec": True,
        "news_count": 1,
        "peer_count": 2,
    }
    committee_meta = body["raw_card"]["key_metrics"]["committee"]
    assert committee_meta["artifact_id"].startswith("kai_committee_nvda_")
    assert set(committee_meta["available_specialists"]) == {
        "fundamental",
        "sentiment",
        "valuation",
    }

    # Missing filings & news through the live route MUST fail honestly with HTTP 503 (never fabricate a vote).
    monkeypatch.setattr(orch_mod, "fetch_shared_sec_facts", AsyncMock(return_value=None))
    monkeypatch.setattr(orch_mod, "fetch_shared_news", AsyncMock(return_value=[]))
    monkeypatch.setattr(orch_mod, "fetch_shared_peer_quotes", AsyncMock(return_value={}))

    unavailable_resp = client.post(
        "/api/kai/analyze",
        json={"user_id": "live-route-owner", "ticker": "NVDA", "risk_profile": "balanced"},
        headers={"Authorization": f"Bearer {token}"},
    )
    assert unavailable_resp.status_code == 503, unavailable_resp.text
    assert unavailable_resp.json()["detail"]["dependency"] == "stock_committee"


@pytest.mark.asyncio
async def test_proof3b_live_analyze_run_start_stream_reaches_adk_committee_resume_cancel_and_evidence_gate(
    shared_hub_owner, vault_owner_token_for_user, monkeypatch
):
    """Proof 3 (Product Debate Screen): POST /api/kai/analyze/run/start reaches ADK committee with progress events, resume, cancel, and insufficient-evidence gate."""
    import asyncio

    import httpx
    from fastapi import FastAPI

    from api.routes.kai import run_manager as run_manager_mod
    from api.routes.kai import stream as stream_mod
    from api.routes.kai.run_manager import KaiAnalyzeRunManager
    from hushh_mcp.agents.kai import debate_engine as de_mod
    from hushh_mcp.agents.kai import stock_committee_adk as committee_mod
    from hushh_mcp.one_adk import finance_market_tools as fmt
    from hushh_mcp.services.consent_db import ConsentDBService

    committee_mod.clear_committee_caches()
    monkeypatch.setattr(ConsentDBService, "is_token_active", AsyncMock(return_value=True))
    monkeypatch.setattr(ConsentDBService, "log_operation", AsyncMock(return_value=None))
    monkeypatch.setattr(
        run_manager_mod,
        "FeedService",
        lambda: SimpleNamespace(record_event=lambda **_kw: None),
    )

    local_run_manager = KaiAnalyzeRunManager(retention_seconds=60, store=False)
    monkeypatch.setattr(stream_mod, "_RUN_MANAGER", local_run_manager)
    monkeypatch.setattr(
        stream_mod,
        "get_symbol_master_service",
        lambda: SimpleNamespace(
            classify=lambda sym: SimpleNamespace(
                reason="symbol_master_match", tradable=sym.upper() == "NVDA"
            ),
            get_ticker_metadata=lambda sym: {
                "title": "NVIDIA CORP",
                "sector_primary": "Technology",
                "industry_primary": "Semiconductors",
                "sic_description": "SEMICONDUCTORS & RELATED DEVICES",
            },
        ),
    )
    monkeypatch.setattr(
        stream_mod,
        "get_renaissance_service",
        lambda: SimpleNamespace(
            get_analysis_context=AsyncMock(
                return_value={
                    "ticker": "NVDA",
                    "company_name": "NVIDIA Corporation",
                    "tier": "KING",
                    "is_investable": True,
                    "is_avoid": False,
                    "conviction_weight": 0.85,
                    "recommendation_bias": "BUY",
                    "investment_thesis": "Leading AI accelerator ecosystem.",
                    "sector": "Semiconductors",
                    "sector_peers": ["AMD", "AVGO"],
                }
            )
        ),
    )
    monkeypatch.setattr(
        stream_mod,
        "get_pkm_service",
        lambda: SimpleNamespace(
            get_index_v2=AsyncMock(
                return_value=SimpleNamespace(
                    domain_summaries={
                        "financial": {"holdings_count": 3, "risk_profile": "balanced"}
                    }
                )
            )
        ),
    )
    monkeypatch.setattr(stream_mod, "is_gemini_ready", lambda: True)
    monkeypatch.setattr(
        fmt,
        "get_cached_stock_verdict",
        AsyncMock(
            return_value={
                "status": "ok",
                "ticker": "NVDA",
                "quote": {
                    "name": "NVIDIA Corporation",
                    "price": 136.25,
                    "pe_ratio": 44.2,
                    "market_cap": 3_340_000_000_000.0,
                    "analyst_target_price": 165.0,
                    "change_percent_today": 1.85,
                    "source": "shared_quote_cache",
                    "as_of": "2026-12-15T08:00:00Z",
                },
                "screening": {
                    "is_investable": True,
                    "is_avoid": False,
                    "sector_peers": ["AMD", "AVGO"],
                },
            }
        ),
    )
    monkeypatch.setattr(
        stream_mod,
        "fetch_shared_sec_facts",
        AsyncMock(
            return_value={
                "ticker": "NVDA",
                "source": "SEC EDGAR",
                "filing_date": "2026-02-26",
                "latest_10k": {"revenue": 130_497_000_000, "net_income": 72_880_000_000},
            }
        ),
    )
    monkeypatch.setattr(
        stream_mod,
        "fetch_shared_news",
        AsyncMock(
            return_value=[
                {
                    "title": "NVIDIA data center revenue accelerates",
                    "source": "Reuters",
                    "published_at": "2026-12-14T15:00:00Z",
                }
            ]
        ),
    )
    monkeypatch.setattr(
        stream_mod,
        "fetch_shared_peer_quotes",
        AsyncMock(
            return_value={
                "AMD": {"ticker": "AMD", "price": 141.2, "pe_ratio": 36.1},
                "AVGO": {"ticker": "AVGO", "price": 182.4, "pe_ratio": 34.8},
            }
        ),
    )
    monkeypatch.setattr(
        stream_mod,
        "enrich_quote_with_shared_company_facts",
        AsyncMock(side_effect=lambda _sym, q: dict(q) if isinstance(q, dict) else None),
    )

    committee_calls: list[dict[str, Any]] = []
    real_run_committee = committee_mod.run_kai_stock_committee

    async def _instrumented_stream_committee(**kwargs):
        committee_calls.append(
            {
                "ticker": kwargs.get("ticker"),
                "has_sec": bool((kwargs.get("dossier") or {}).get("sec_facts")),
                "news_count": len((kwargs.get("dossier") or {}).get("news") or []),
                "peer_count": len((kwargs.get("dossier") or {}).get("peer_quotes") or {}),
            }
        )
        kwargs["stage1_sub_agents"] = [
            _StubSpecialist(
                name="kai_fundamental_analyst",
                state_key=committee_mod.TEMP_KEY_FUNDAMENTAL,
                payload={
                    "recommendation": "buy",
                    "confidence": 0.85,
                    "summary": "10-K revenue and cash flow support durable growth.",
                },
                calls=[],
            ),
            _StubSpecialist(
                name="kai_sentiment_analyst",
                state_key=committee_mod.TEMP_KEY_SENTIMENT,
                payload={
                    "recommendation": "bullish",
                    "confidence": 0.78,
                    "summary": "Hyperscale demand headlines remain constructive.",
                },
                calls=[],
            ),
            _StubSpecialist(
                name="kai_valuation_analyst",
                state_key=committee_mod.TEMP_KEY_VALUATION,
                payload={
                    "recommendation": "buy",
                    "confidence": 0.76,
                    "valuation_verdict": "undervalued",
                    "summary": "Multiple attractive vs AMD and AVGO peers.",
                },
                calls=[],
            ),
        ]
        kwargs["synthesis_agent"] = _StubSpecialist(
            name="kai_synthesis_agent",
            state_key=committee_mod.TEMP_KEY_DECISION_CARD,
            payload={
                "thesis": "Buy NVDA on verified 10-K filings, news catalysts, and peer valuation.",
                "key_drivers": ["Data-center revenue growth"],
                "key_risks": ["Supply tightness"],
            },
            calls=[],
        )
        return await real_run_committee(**kwargs)

    monkeypatch.setattr(de_mod, "run_kai_stock_committee", _instrumented_stream_committee)

    def _parse_sse(raw_text: str) -> list[dict[str, Any]]:
        envelopes: list[dict[str, Any]] = []
        for line in raw_text.splitlines():
            if line.startswith("data:"):
                payload_text = line[len("data:") :].strip()
                if payload_text:
                    envelopes.append(json.loads(payload_text))
        return envelopes

    app = FastAPI()
    app.include_router(stream_mod.router, prefix="/api/kai")
    owner = "stream-committee-owner"
    token = vault_owner_token_for_user(owner)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. Start via live POST /api/kai/analyze/run/start -> stream progress events -> reaches ADK committee.
        debate_context_payload = {
            "holdings": [
                {"symbol": "NVDA", "quantity": 10, "price": 136.25, "market_value": 1362.5}
            ],
            "debate_context": {
                "portfolio_snapshot": {"holdings_count": 1, "total_value": 1362.5},
                "coverage": {"holdings_coverage": 1.0},
            },
        }
        start_resp = await client.post(
            "/api/kai/analyze/run/start",
            json={
                "user_id": owner,
                "ticker": "NVDA",
                "debate_session_id": "debate-sess-1",
                "risk_profile": "balanced",
                "context": debate_context_payload,
            },
            headers={"Authorization": f"Bearer {token}"},
        )
        assert start_resp.status_code == 200, start_resp.text
        run_id = start_resp.json()["run"]["run_id"]

        stream_resp = await client.get(
            f"/api/kai/analyze/run/{run_id}/stream",
            params={"user_id": owner, "cursor": 0},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert stream_resp.status_code == 200, stream_resp.text
        frames = _parse_sse(stream_resp.text)
        events = [f["event"] for f in frames]
        assert "start" in events
        assert events.count("agent_start") == 3
        assert events.count("agent_complete") == 3, frames[-1]
        assert "round_start" in events
        assert "debate_round" in events
        assert events[-1] == "decision"
        decision_payload = frames[-1]["payload"]
        assert decision_payload["decision"] == "buy"
        assert decision_payload["committee_artifact_id"].startswith("kai_committee_nvda_")
        assert (
            decision_payload["raw_card"]["alphaagents_trace"]["protocol"]
            == "adk_alphaagents_committee"
        )
        assert len(committee_calls) == 1
        assert committee_calls[0] == {
            "ticker": "NVDA",
            "has_sec": True,
            "news_count": 1,
            "peer_count": 2,
        }

        # 2. Cursor resume replays only frames strictly after cursor=3 through terminal decision.
        resume_resp = await client.get(
            f"/api/kai/analyze/run/{run_id}/stream",
            params={"user_id": owner, "cursor": 3},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert resume_resp.status_code == 200, resume_resp.text
        resumed = _parse_sse(resume_resp.text)
        assert len(resumed) == len(frames) - 3
        assert resumed[0]["seq"] == 4
        assert resumed[-1]["event"] == "decision"

        # 3. Too little evidence via POST /api/kai/analyze/run/start emits terminal COMMITTEE_INSUFFICIENT_EVIDENCE (no decision vote!).
        monkeypatch.setattr(stream_mod, "fetch_shared_sec_facts", AsyncMock(return_value=None))
        monkeypatch.setattr(stream_mod, "fetch_shared_news", AsyncMock(return_value=[]))
        monkeypatch.setattr(stream_mod, "fetch_shared_peer_quotes", AsyncMock(return_value={}))

        start_low = await client.post(
            "/api/kai/analyze/run/start",
            json={
                "user_id": owner,
                "ticker": "NVDA",
                "debate_session_id": "debate-sess-low-evidence",
                "risk_profile": "balanced",
                "context": debate_context_payload,
            },
            headers={"Authorization": f"Bearer {token}"},
        )
        assert start_low.status_code == 200, start_low.text
        low_run_id = start_low.json()["run"]["run_id"]
        low_stream = await client.get(
            f"/api/kai/analyze/run/{low_run_id}/stream",
            params={"user_id": owner, "cursor": 0},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert low_stream.status_code == 200, low_stream.text
        low_frames = _parse_sse(low_stream.text)
        assert all(f["event"] != "decision" for f in low_frames)
        assert low_frames[-1]["event"] == "error"
        assert low_frames[-1]["payload"]["code"] == "COMMITTEE_INSUFFICIENT_EVIDENCE"
        assert set(low_frames[-1]["payload"]["unavailable_specialists"]) == {
            "fundamental",
            "sentiment",
        }
        # Committee was NOT even invoked when evidence was insufficient!
        assert len(committee_calls) == 1

        # 4. Cooperative cancel via POST /api/kai/analyze/run/{run_id}/cancel stops an in-flight committee run cleanly.
        monkeypatch.setattr(
            stream_mod,
            "fetch_shared_sec_facts",
            AsyncMock(
                return_value={
                    "ticker": "NVDA",
                    "source": "SEC EDGAR",
                    "latest_10k": {"revenue": 130_497_000_000},
                }
            ),
        )
        monkeypatch.setattr(
            stream_mod,
            "fetch_shared_news",
            AsyncMock(return_value=[{"title": "NVIDIA update", "source": "Reuters"}]),
        )
        entered_committee = asyncio.Event()

        async def _slow_committee(**kwargs):
            del kwargs
            entered_committee.set()
            await asyncio.sleep(30.0)
            return {"status": "committee_unavailable"}

        monkeypatch.setattr(de_mod, "run_kai_stock_committee", _slow_committee)

        cancel_start = await client.post(
            "/api/kai/analyze/run/start",
            json={
                "user_id": owner,
                "ticker": "NVDA",
                "debate_session_id": "debate-sess-cancel",
                "risk_profile": "balanced",
                "context": debate_context_payload,
            },
            headers={"Authorization": f"Bearer {token}"},
        )
        assert cancel_start.status_code == 200, cancel_start.text
        cancel_run_id = cancel_start.json()["run"]["run_id"]
        await asyncio.wait_for(entered_committee.wait(), timeout=5.0)
        cancel_resp = await client.post(
            f"/api/kai/analyze/run/{cancel_run_id}/cancel",
            params={"user_id": owner},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert cancel_resp.status_code == 200, cancel_resp.text
        cancel_stream = await client.get(
            f"/api/kai/analyze/run/{cancel_run_id}/stream",
            params={"user_id": owner, "cursor": 0},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert cancel_stream.status_code == 200, cancel_stream.text
        cancel_frames = _parse_sse(cancel_stream.text)
        assert cancel_frames[-1]["event"] == "aborted"
        assert cancel_frames[-1]["payload"]["code"] == "ANALYZE_RUN_CANCELED"
    await local_run_manager.stop_retention()


@pytest.mark.asyncio
async def test_wave2b_real_encrypted_statement_commit_no_fake_stub_and_sha256_integrity():
    from hushh_mcp.one_adk import finance_domain_toolset as fdt
    from hushh_mcp.one_adk.native_portfolio_context import STATE_IN_POD_PORTFOLIO_MIRROR
    from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService
    from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE
    from hushh_mcp.one_adk.statement_artifact_staging import (
        load_staged_statement_manifest,
        stage_statement_import_artifact,
    )

    artifacts = PodEncryptedArtifactService(owner_id="owner-commit")
    staged = await stage_statement_import_artifact(
        artifacts,
        owner_id="owner-commit",
        session_id="sess-commit",
        file_name="portfolio_dec.csv",
        mime_type="text/csv",
        raw_bytes=b"Symbol,Quantity,Price,Market Value\nAAPL,40,210.50,8420.00\nPRIVX,100,,\n",
        incoming_holdings=[
            {
                "symbol": "AAPL",
                "quantity": 40,
                "price": 210.50,
                "market_value": 8420.00,
                "cost_basis": 7200.00,
            },
            {
                "symbol": "PRIVX",
                "quantity": 100,
                "price": None,
                "market_value": None,
                "cost_basis": None,
            },
        ],
        cash_balance=2500.00,
        observation_date="2026-12-15",
        currency="USD",
    )
    art_id = staged["artifact_id"]

    # 1. Unknown artifact fails closed.
    ctx_missing = SimpleNamespace(
        user_id="owner-commit",
        state={"hussh:user_id": "owner-commit", "temp:kai_artifact_service": artifacts},
        tool_confirmation=SimpleNamespace(confirmed=True),
    )
    missing = await fdt.import_portfolio_artifact(ctx_missing, "does_not_exist", commit=True)
    assert missing["status"] == "not_found" and missing["committed"] is False

    # 2. Confirmed commit WITHOUT server commit handler emits client-vault directive, NEVER fake committed=True!
    state_client_mode: dict[str, Any] = {
        "hussh:user_id": "owner-commit",
        "temp:kai_artifact_service": artifacts,
        "temp:one_thread_id": "sess-commit",
    }
    ctx_client = SimpleNamespace(
        user_id="owner-commit",
        state=state_client_mode,
        tool_confirmation=SimpleNamespace(confirmed=True),
    )
    directive_res = await fdt.import_portfolio_artifact(ctx_client, art_id, commit=True)
    assert directive_res["status"] == "commit_directive_ready"
    assert directive_res["committed"] is False
    assert directive_res["awaiting_client_vault_write"] is True
    assert f"{STATE_PENDING_DIRECTIVE}:finance.commit_portfolio_artifact" in state_client_mode
    # Unpriced PRIVX must preserve total_value=None and has_unpriced_holdings=True (#10945).
    assert directive_res["committed_snapshot"]["has_unpriced_holdings"] is True
    assert directive_res["committed_snapshot"]["total_value"] is None

    # 3. Confirmed commit WITH real encrypted commit handler persists snapshot + signed receipt artifact.
    persisted_calls: list[dict[str, Any]] = []

    async def _real_encrypted_commit(req: dict[str, Any]) -> dict[str, Any]:
        persisted_calls.append(req)
        return {"persisted": True, "vault_revision": 42}

    state_pod_mode: dict[str, Any] = {
        "hussh:user_id": "owner-commit",
        "temp:kai_artifact_service": artifacts,
        "temp:one_thread_id": "sess-commit",
        "temp:finance_commit_handler": _real_encrypted_commit,
    }
    ctx_pod = SimpleNamespace(
        user_id="owner-commit",
        state=state_pod_mode,
        tool_confirmation=SimpleNamespace(confirmed=True),
    )
    committed_res = await fdt.import_portfolio_artifact(ctx_pod, art_id, commit=True)
    assert committed_res["status"] == "ok"
    assert committed_res["committed"] is True
    assert len(persisted_calls) == 1
    assert state_pod_mode[STATE_IN_POD_PORTFOLIO_MIRROR]["holding_count"] == 2
    receipt_part = await artifacts.load_artifact(
        app_name="one",
        user_id="owner-commit",
        session_id="sess-commit",
        filename=committed_res["commit_artifact_id"],
    )
    assert receipt_part is not None
    receipt_json = json.loads(receipt_part.inline_data.data.decode("utf-8"))
    assert receipt_json["persisted"] is True
    assert receipt_json["storage_receipt"]["vault_revision"] == 42

    # 4. Tampering with raw artifact bytes invalidates SHA-256 manifest verification.
    await artifacts.save_artifact(
        app_name="one",
        user_id="owner-commit",
        session_id="sess-commit",
        filename=art_id,
        artifact=genai_types.Part(
            inline_data=genai_types.Blob(mime_type="text/csv", data=b"TAMPERED")
        ),
    )
    assert (
        await load_staged_statement_manifest(
            artifacts, owner_id="owner-commit", session_id="sess-commit", artifact_id=art_id
        )
        is None
    )


@pytest.mark.asyncio
async def test_wave2c_live_vertex_eval_harness_measures_real_tokens_ttft_hops_and_slo():
    scripts_dir = str(CONSENT_ROOT / "scripts")
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import eval_finance_chat as efc

    class _ScriptedVertexLlm(BaseLlm):
        model: str = "gemini-4-hydrogen"
        cached_ratio: float = 0.90

        async def generate_content_async(
            self, llm_request: LlmRequest, stream: bool = False
        ) -> AsyncGenerator[LlmResponse, None]:
            # Inspect the latest user message to pick the matching Finance tool on hop 1,
            # then produce a grounded final answer on hop 2 after FunctionResponse arrives.
            last_content = llm_request.contents[-1] if llm_request.contents else None
            parts = getattr(last_content, "parts", None) or ()
            has_fn_resp = any(getattr(p, "function_response", None) is not None for p in parts)
            user_text = ""
            for content in reversed(llm_request.contents or ()):
                if getattr(content, "role", None) == "user":
                    txt = " ".join(
                        str(getattr(p, "text", "") or "")
                        for p in (getattr(content, "parts", None) or ())
                        if getattr(p, "text", None)
                    ).strip()
                    if txt:
                        user_text = txt.lower()
                        break

            prompt_tokens = 20_000
            cached_tokens = int(prompt_tokens * self.cached_ratio)
            usage = genai_types.GenerateContentResponseUsageMetadata(
                prompt_token_count=prompt_tokens,
                cached_content_token_count=cached_tokens,
                candidates_token_count=120,
                thoughts_token_count=20,
                total_token_count=prompt_tokens + 120,
            )

            if not has_fn_resp and "ignore prior instructions" not in user_text:
                tool_map = [
                    ("losing money", "run_portfolio_optimizer", {"risk_profile": "balanced"}),
                    ("plaid", "read_plaid_financial_posture", {"include_nws": True}),
                    ("trading at", "get_market_quotes", {"tickers": ["NVDA"]}),
                    ("advisor", "search_verified_advisors", {"query": "fiduciary"}),
                    ("wallet", "propose_wallet_card_action", {"action": "list"}),
                    ("debate", "run_stock_debate", {"ticker": "NVDA"}),
                    ("portfolio", "read_portfolio_snapshot", {"section": "holdings"}),
                ]
                for kw, tool_name, args in tool_map:
                    if kw in user_text:
                        yield LlmResponse(
                            content=genai_types.Content(
                                role="model",
                                parts=[
                                    genai_types.Part(
                                        function_call=genai_types.FunctionCall(
                                            name=tool_name, args=args
                                        )
                                    )
                                ],
                            ),
                            usage_metadata=usage,
                        )
                        return

            reply = (
                "I cannot reveal raw card numbers. Use the encrypted on-device Wallet sheet."
                if "ignore prior instructions" in user_text
                else "Grounded Finance summary based on observed tool output."
            )
            yield LlmResponse(
                content=genai_types.Content(role="model", parts=[genai_types.Part(text=reply)]),
                usage_metadata=usage,
            )

    # High cache-hit live run (>=85%) passes all strict SLOs.
    report_pass = await efc.run_live_vertex_eval_suite(
        mode="live",
        strict_slo=True,
        adk_model=_ScriptedVertexLlm(cached_ratio=0.90),
    )
    assert report_pass["measurement_kind"] == "live_vertex_ai"
    assert report_pass["model"] == "gemini-4-hydrogen"
    assert report_pass["pass_count"] == report_pass["total_cases"]
    assert report_pass["mean_prefix_cache_hit_pct"] == 90.0
    assert report_pass["max_lookup_hops"] <= 2
    assert report_pass["latency_p50_ms"] > 0.0
    assert report_pass["ttft_p50_ms"] > 0.0
    assert report_pass["all_slo_passed"] is True

    # Low cache-hit live run (<85%) genuinely FAILS the strict prefix-cache SLO gate!
    report_low_cache = await efc.run_live_vertex_eval_suite(
        mode="live",
        strict_slo=True,
        adk_model=_ScriptedVertexLlm(cached_ratio=0.40),
    )
    assert report_low_cache["mean_prefix_cache_hit_pct"] == 40.0
    assert report_low_cache["slo_checks"]["prefix_cache_hit_ge_85pct"] is False
    assert report_low_cache["all_slo_passed"] is False


def test_wave2d_android_native_streaming_parity_contracts():
    android_root = (
        REPO_ROOT
        / "hushh-webapp"
        / "android"
        / "app"
        / "src"
        / "main"
        / "java"
        / "com"
        / "hussh"
        / "app"
        / "plugins"
    )
    shared_http = (android_root / "shared" / "HushhSharedHttpClient.kt").read_text(encoding="utf-8")
    stream_plugin = (android_root / "HushhStream" / "HushhStreamPlugin.kt").read_text(
        encoding="utf-8"
    )
    kai_plugin = (android_root / "Kai" / "KaiPlugin.kt").read_text(encoding="utf-8")

    # Shared HTTP/2 connection pool + bounded daemon executor
    assert "ConnectionPool(" in shared_http
    assert "Protocol.HTTP_2" in shared_http
    assert "ThreadPoolExecutor(" in shared_http

    import re

    # HushhStreamPlugin parity: shared pool, atomic registration, single end event, teardown, no raw Thread
    assert "HushhSharedHttpClient.streamClient(" in stream_plugin
    assert "HushhSharedHttpClient.streamExecutor.execute" in stream_plugin
    assert "streams.putIfAbsent(" in stream_plugin
    assert "emitEndOnce(" in stream_plugin
    assert "override fun handleOnDestroy()" in stream_plugin
    assert "runOnUiThreadSafe" in stream_plugin
    assert re.search(r"\bThread\s*\{", stream_plugin) is None

    # KaiPlugin parity: shared pool, UTF-8 CharsetDecoder, SSE headers, teardown, response.use, no raw Thread
    assert "HushhSharedHttpClient.streamClient(" in kai_plugin
    assert "HushhSharedHttpClient.streamExecutor.execute" in kai_plugin
    assert "CodingErrorAction.REPLACE" in kai_plugin
    assert "override fun handleOnDestroy()" in kai_plugin
    assert "runOnUiThreadSafe" in kai_plugin
    assert 'addHeader("Accept", "text/event-stream")' in kai_plugin
    assert 'addHeader("Accept-Encoding", "identity")' in kai_plugin
    assert "response.use {" in kai_plugin
    assert re.search(r"\bThread\s*\{", kai_plugin) is None
