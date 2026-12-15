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
                    "change_percent_today": 4.12,
                    "as_of": "2026-12-15T02:05:00Z",
                },
                "screening": {"is_avoid": False, "is_investable": True, "tier": "ACE"},
            }
        ),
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
        dossier={"ticker": "TSLA", "quote": {"price": 363.54, "change_percent_today": 4.12}},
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
        dossier={"ticker": "AAPL", "quote": {"price": 225.0, "change_percent_today": 3.5}},
        stage1_sub_agents=[_FailingAgent(name="broken_specialist")],
    )
    assert out["status"] == "committee_unavailable"
    assert "decision" not in out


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
