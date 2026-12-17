"""
Agent Kai — Main Orchestrator (ADK Compliant)

Main entry point for Kai analysis. Coordinates all agents, debate, and decision generation.

This is the "conductor" that brings everything together:
1. Validate consent
2. Instantiate 3 agents
3. Run parallel analysis
4. Orchestrate debate
5. Generate decision card
6. Encrypt and store
"""

import asyncio
import logging
import math
from datetime import datetime
from typing import Any, Dict, Optional

from hushh_mcp.agents.base_agent import HushhAgent
from hushh_mcp.consent.token import validate_token
from hushh_mcp.constants import GEMINI_MODEL, ConsentScope

from .config import ANALYSIS_TIMEOUT, ProcessingMode, RiskProfile
from .debate_engine import DebateEngine
from .decision_generator import DecisionCard, DecisionGenerator
from .fundamental_agent import FundamentalAgent, FundamentalInsight
from .sentiment_agent import SentimentAgent, SentimentInsight
from .stock_committee_adk import (
    enrich_quote_with_shared_company_facts,
    fetch_shared_news,
    fetch_shared_peer_quotes,
    fetch_shared_sec_facts,
    prepare_ticker_dossier,
)
from .valuation_agent import ValuationAgent, ValuationInsight

logger = logging.getLogger(__name__)


class KaiOrchestrator(HushhAgent):
    """
    Main Kai Orchestrator - Coordinates entire analysis pipeline.

    ADK-compliant implementation that orchestrates the 3 specialist agents.

    Usage:
        orchestrator = KaiOrchestrator(
            user_id="firebase_uid",
            risk_profile="balanced",
            processing_mode="hybrid"
        )
        decision_card = await orchestrator.analyze(
            ticker="AAPL",
            consent_token="HCT:..."
        )
    """

    def __init__(
        self,
        user_id: str,
        risk_profile: RiskProfile = "balanced",
        processing_mode: ProcessingMode = "hybrid",
    ):
        self.user_id = user_id
        self.risk_profile = risk_profile
        self.processing_mode = processing_mode

        # Initialize with proper ADK parameters
        super().__init__(
            name="Kai Orchestrator",
            model=GEMINI_MODEL,  # Standardized model
            system_prompt="""
            You are the Kai Orchestrator, coordinating 3 specialist agents:
            - Fundamental Analyst (blue)
            - Sentiment Analyst (purple) 
            - Valuation Expert (green)
            
            Your job is to orchestrate their analysis and generate a final investment decision.
            """,
            required_scopes=["agent.kai.analyze"],
        )

        # Instantiate components
        self.fundamental_agent = FundamentalAgent(processing_mode)
        self.sentiment_agent = SentimentAgent(processing_mode)
        self.valuation_agent = ValuationAgent(processing_mode)
        self.debate_engine = DebateEngine(risk_profile, user_id=user_id)
        self.decision_generator = DecisionGenerator(risk_profile)

        logger.info(
            f"[Kai] Orchestrator initialized - "
            f"User: {user_id}, Risk: {risk_profile}, Mode: {processing_mode}"
        )

    async def analyze(
        self,
        ticker: str,
        consent_token: str,
        context: Optional[Dict[str, Any]] = None,
    ) -> DecisionCard:
        """
        Perform complete investment analysis on a ticker.

        Args:
            ticker: Stock ticker symbol (e.g., "AAPL")
            consent_token: Valid consent token for agent.kai.analyze

        Returns:
            DecisionCard with complete analysis

        Raises:
            ValueError: If consent token is invalid
            TimeoutError: If analysis exceeds timeout
        """
        start_time = datetime.utcnow()
        logger.info(f"[Kai] Starting analysis for {ticker}")

        # Step 1: Validate consent
        await self._validate_consent(consent_token)

        clean_ticker = str(ticker or "").strip().upper()
        if not clean_ticker:
            raise ValueError("Ticker is required for Kai analysis")

        try:
            # Step 2: Load shared cached ticker dossier (quote, SEC filings, news, peers, screen)
            # and execute the live ADK AlphaAgents stock committee via DebateEngine.
            dossier = await asyncio.wait_for(
                self._load_committee_dossier(clean_ticker, consent_token),
                timeout=ANALYSIS_TIMEOUT,
            )
            self.debate_engine.consent_token = consent_token
            self.debate_engine.user_context = dict(context) if isinstance(context, dict) else {}
            debate_result, committee_payload = await asyncio.wait_for(
                self.debate_engine.run_adk_committee_debate(
                    ticker=clean_ticker,
                    owner_id=self.user_id,
                    session_id=f"kai-analyze:{self.user_id}",
                    dossier=dossier,
                ),
                timeout=ANALYSIS_TIMEOUT,
            )

            # Step 3: Map committee outputs into typed specialist insights & DecisionCard.
            fundamental, sentiment, valuation = self._insights_from_committee_payload(
                committee_payload=committee_payload,
                dossier=dossier,
            )
            decision_card = await self.decision_generator.generate_decision(
                ticker=clean_ticker,
                fundamental_insight=fundamental,
                sentiment_insight=sentiment,
                valuation_insight=valuation,
                debate_result=debate_result,
                user_id=self.user_id,
                consent_token=consent_token,
                processing_mode=self.processing_mode,
            )
            decision_card.key_metrics["committee"] = {
                "artifact_id": committee_payload.get("artifact_id"),
                "artifact_version": committee_payload.get("artifact_version"),
                "artifact_persisted": bool(committee_payload.get("artifact_persisted", False)),
                "model_used": committee_payload.get("model_used"),
                "available_specialists": list(committee_payload.get("available_specialists") or []),
                "unavailable_specialists": list(
                    committee_payload.get("unavailable_specialists") or []
                ),
                "short_circuited_round2": bool(committee_payload.get("short_circuited_round2")),
                "rounds_executed": int(committee_payload.get("rounds_executed") or 1),
            }

            # Step 4: Log completion
            duration = (datetime.utcnow() - start_time).total_seconds()
            logger.info(
                "[Kai] ADK committee analysis complete for %s in %.1fs (artifact=%s)",
                clean_ticker,
                duration,
                committee_payload.get("artifact_id"),
            )

            return decision_card

        except asyncio.TimeoutError:
            logger.error(f"[Kai] Analysis timeout for {ticker}")
            raise TimeoutError(f"Analysis exceeded {ANALYSIS_TIMEOUT}s timeout")
        except Exception as e:
            logger.error(f"[Kai] Analysis failed for {ticker}: {e}")
            raise

    async def _load_committee_dossier(
        self,
        ticker: str,
        consent_token: str,
    ) -> Dict[str, Any]:
        """Assemble real shared cached filings, news, quotes, and peer quotes for the committee."""
        from hushh_mcp.one_adk.finance_market_tools import get_cached_stock_verdict

        verdict_bundle, shared_sec, shared_news = await asyncio.gather(
            get_cached_stock_verdict(ticker),
            fetch_shared_sec_facts(
                ticker,
                user_id=self.user_id,
                consent_token=consent_token,
            ),
            fetch_shared_news(
                ticker,
                user_id=self.user_id,
                consent_token=consent_token,
            ),
        )
        raw_quote = verdict_bundle.get("quote") if isinstance(verdict_bundle, dict) else None
        screening = verdict_bundle.get("screening") if isinstance(verdict_bundle, dict) else None
        sec_facts = (
            shared_sec
            if isinstance(shared_sec, dict) and shared_sec
            else (verdict_bundle.get("sec_facts") if isinstance(verdict_bundle, dict) else None)
        )
        news_items = (
            shared_news
            if isinstance(shared_news, list) and shared_news
            else (verdict_bundle.get("news") if isinstance(verdict_bundle, dict) else None)
        )
        seed_peers = (
            list(screening.get("sector_peers") or [])
            if isinstance(screening, dict) and isinstance(screening.get("sector_peers"), list)
            else []
        )
        quote, peer_quotes = await asyncio.gather(
            enrich_quote_with_shared_company_facts(ticker, raw_quote),
            fetch_shared_peer_quotes(
                ticker,
                seed_peers=seed_peers,
                user_id=self.user_id,
                consent_token=consent_token,
            ),
        )

        async def _quote_fetcher(sym: str) -> dict[str, Any] | None:
            if sym == ticker and isinstance(quote, dict):
                return dict(quote)
            if sym in peer_quotes:
                return dict(peer_quotes[sym])
            return None

        async def _sec_fetcher(sym: str) -> dict[str, Any] | None:
            if sym == ticker and isinstance(sec_facts, dict):
                return dict(sec_facts)
            return None

        async def _news_fetcher(sym: str) -> list[dict[str, Any]] | None:
            if sym == ticker and isinstance(news_items, list):
                return list(news_items)
            return None

        async def _screening_fetcher(sym: str) -> dict[str, Any] | None:
            if sym == ticker and isinstance(screening, dict):
                return dict(screening)
            return None

        async def _peers_fetcher(sym: str) -> dict[str, dict[str, Any]]:
            if sym == ticker:
                return dict(peer_quotes)
            return {}

        return await prepare_ticker_dossier(
            ticker,
            peers=list(peer_quotes.keys()),
            quote_fetcher=_quote_fetcher,
            sec_fetcher=_sec_fetcher,
            news_fetcher=_news_fetcher,
            screening_fetcher=_screening_fetcher,
            peers_fetcher=_peers_fetcher,
            use_dossier_cache=False,
        )

    def _insights_from_committee_payload(
        self,
        *,
        committee_payload: Dict[str, Any],
        dossier: Dict[str, Any],
    ) -> tuple[FundamentalInsight, SentimentInsight, ValuationInsight]:
        """Convert ADK committee output into typed DecisionGenerator specialist insights."""
        pillars_by_desk: dict[str, dict[str, Any]] = {}
        for row in committee_payload.get("pillars") or []:
            if isinstance(row, dict):
                desk = str(row.get("specialist") or "").strip().lower()
                if desk:
                    pillars_by_desk[desk] = row

        fund_p = pillars_by_desk.get("fundamental", {})
        sent_p = pillars_by_desk.get("sentiment", {})
        val_p = pillars_by_desk.get("valuation", {})

        sec_facts = dossier.get("sec_facts") if isinstance(dossier.get("sec_facts"), dict) else {}
        quote = dossier.get("quote") if isinstance(dossier.get("quote"), dict) else {}
        peer_quotes = (
            dossier.get("peer_quotes") if isinstance(dossier.get("peer_quotes"), dict) else {}
        )
        news_items = dossier.get("news") if isinstance(dossier.get("news"), list) else []

        def _rec(pillar: dict[str, Any], default: str = "unavailable") -> str:
            if str(pillar.get("status") or "").lower() == "unavailable":
                return "unavailable"
            raw = str(pillar.get("stance") or "").strip().lower()
            return raw if raw in {"buy", "hold", "reduce"} else default

        def _conf(pillar: dict[str, Any]) -> float:
            val = pillar.get("confidence")
            return (
                float(val) if isinstance(val, (int, float)) and not isinstance(val, bool) else 0.0
            )

        fund_degraded = str(fund_p.get("status") or "").lower() == "unavailable"
        sent_degraded = str(sent_p.get("status") or "").lower() == "unavailable"
        val_degraded = str(val_p.get("status") or "").lower() == "unavailable"

        raw_round1 = committee_payload.get("round1")
        round1_map: dict[str, Any] = raw_round1 if isinstance(raw_round1, dict) else {}
        raw_r1_fund = round1_map.get("fundamental")
        r1_fund: dict[str, Any] = raw_r1_fund if isinstance(raw_r1_fund, dict) else {}
        raw_r1_sent = round1_map.get("sentiment")
        r1_sent: dict[str, Any] = raw_r1_sent if isinstance(raw_r1_sent, dict) else {}
        raw_r1_val = round1_map.get("valuation")
        r1_val: dict[str, Any] = raw_r1_val if isinstance(raw_r1_val, dict) else {}

        key_drivers = list(committee_payload.get("key_drivers") or [])
        key_risks = list(committee_payload.get("key_risks") or [])
        fundamental = FundamentalInsight(
            summary=str(r1_fund.get("summary") or fund_p.get("summary") or ""),
            key_metrics=dict(sec_facts.get("latest_10k") or {})
            if isinstance(sec_facts.get("latest_10k"), dict)
            else {},
            quant_metrics={},
            business_moat=str(r1_fund.get("business_moat") or ""),
            financial_resilience=str(r1_fund.get("financial_resilience") or ""),
            growth_efficiency=str(r1_fund.get("growth_efficiency") or ""),
            bull_case=str(r1_fund.get("bull_case") or (key_drivers[0] if key_drivers else "")),
            bear_case=str(r1_fund.get("bear_case") or (key_risks[0] if key_risks else "")),
            sources=[str(sec_facts.get("source") or "SEC EDGAR")] if sec_facts else [],
            confidence=_conf(fund_p),
            recommendation=_rec(fund_p),
            analysis_degraded=fund_degraded,
        )

        sent_stance = _rec(sent_p)
        sent_rec = (
            "bullish"
            if sent_stance == "buy"
            else "bearish"
            if sent_stance == "reduce"
            else "neutral"
            if sent_stance == "hold"
            else "unavailable"
        )
        raw_sent_score = r1_sent.get("sentiment_score")
        model_sent_score = (
            float(raw_sent_score)
            if isinstance(raw_sent_score, (int, float))
            and not isinstance(raw_sent_score, bool)
            and math.isfinite(float(raw_sent_score))
            else 0.0
        )
        raw_catalysts = r1_sent.get("key_catalysts")
        model_catalysts = (
            [str(c) for c in raw_catalysts if str(c or "").strip()]
            if isinstance(raw_catalysts, list)
            else []
        )
        raw_model_highlights = r1_sent.get("news_highlights")
        model_highlights = (
            [
                {
                    "title": str(item.get("title") or ""),
                    "source": str(item.get("source") or ""),
                    **({"impact": str(item.get("impact"))} if item.get("impact") else {}),
                }
                for item in raw_model_highlights[:5]
                if isinstance(item, dict) and str(item.get("title") or "").strip()
            ]
            if isinstance(raw_model_highlights, list)
            else []
        )
        sentiment = SentimentInsight(
            summary=str(r1_sent.get("summary") or sent_p.get("summary") or ""),
            sentiment_score=model_sent_score,
            key_catalysts=model_catalysts or key_drivers[:3],
            news_highlights=model_highlights
            or [
                {
                    "title": str(item.get("title") or ""),
                    "source": str(item.get("source") or ""),
                }
                for item in news_items[:5]
                if isinstance(item, dict)
            ],
            sources=sorted(
                {
                    str(item.get("source") or "").strip()
                    for item in news_items
                    if isinstance(item, dict) and str(item.get("source") or "").strip()
                }
            ),
            confidence=_conf(sent_p),
            recommendation=sent_rec,
            analysis_degraded=sent_degraded,
        )

        val_metrics: dict[str, float] = {}
        for metric_key in ("price", "pe_ratio", "forward_pe", "pb_ratio", "market_cap"):
            raw_val = quote.get(metric_key)
            if isinstance(raw_val, (int, float)) and not isinstance(raw_val, bool):
                val_metrics[metric_key] = float(raw_val)
        val_stance = _rec(val_p)
        val_rec = str(
            r1_val.get("valuation_verdict") or val_p.get("valuation_verdict") or ""
        ).strip().lower() or (
            "undervalued"
            if val_stance == "buy"
            else "overvalued"
            if val_stance == "reduce"
            else "fair"
            if val_stance == "hold"
            else "unavailable"
        )
        valuation = ValuationInsight(
            summary=str(r1_val.get("summary") or val_p.get("summary") or ""),
            valuation_metrics=val_metrics,
            peer_comparison={sym: dict(data) for sym, data in peer_quotes.items()},
            price_targets=(
                {"analyst_target": float(quote["analyst_target_price"])}
                if isinstance(quote.get("analyst_target_price"), (int, float))
                and not isinstance(quote.get("analyst_target_price"), bool)
                else {}
            ),
            sources=[str(quote.get("source") or "Market Data")] if quote else [],
            confidence=_conf(val_p),
            recommendation=val_rec,
            market_snapshot=dict(quote) if quote else None,
            analysis_degraded=val_degraded,
        )
        return fundamental, sentiment, valuation

    async def _validate_consent(self, consent_token: str):
        """Validate that the consent token allows access to Kai analysis."""
        valid, reason, payload = validate_token(
            consent_token, expected_scope=ConsentScope("agent.kai.analyze")
        )

        if not valid:
            raise ValueError(f"Invalid consent token: {reason}")

        if payload.user_id != self.user_id:
            raise ValueError("Token user mismatch")

    async def _run_agent_analysis(
        self, ticker: str, consent_token: str, context: Optional[Dict[str, Any]] = None
    ):
        """Run all 3 agents in parallel."""
        # Create tasks for parallel execution
        fundamental_task = self.fundamental_agent.analyze(
            ticker=ticker, user_id=self.user_id, consent_token=consent_token, context=context
        )

        sentiment_task = self.sentiment_agent.analyze(
            ticker=ticker, user_id=self.user_id, consent_token=consent_token, context=context
        )

        valuation_task = self.valuation_agent.analyze(
            ticker=ticker, user_id=self.user_id, consent_token=consent_token, context=context
        )

        # Execute in parallel and return results
        results = await asyncio.gather(
            fundamental_task, sentiment_task, valuation_task, return_exceptions=True
        )

        # Fix #411: collect ALL failures first so none are silently dropped.
        # The old loop raised on the first exception, making every subsequent
        # agent failure invisible in logs (e.g. auth errors behind network errors).
        exceptions = [(i, r) for i, r in enumerate(results) if isinstance(r, Exception)]
        if exceptions:
            for i, e in exceptions:
                logger.error(f"[Kai] Agent {i} failed: {e}")
            raise exceptions[0][1]  # raise first; all others are now logged

        return results


_kai_orchestrator: KaiOrchestrator | None = None


def get_kai_orchestrator(
    *,
    user_id: str = "default",
    risk_profile: RiskProfile = "balanced",
    processing_mode: ProcessingMode = "hybrid",
) -> KaiOrchestrator:
    """Return the compatibility orchestrator, constructing it on first use.

    The old module-level singleton constructed three legacy analyst objects and
    their provider configuration during import.  That made health checks and
    route discovery perform model-adjacent work before a request had supplied
    an owner or consent token.  Keep the convenience singleton, but make its
    lifecycle explicit and lazy.  Non-default callers still receive an
    isolated orchestrator, preserving the route's per-request risk profile.
    """
    global _kai_orchestrator
    if user_id != "default" or risk_profile != "balanced" or processing_mode != "hybrid":
        return KaiOrchestrator(
            user_id=user_id,
            risk_profile=risk_profile,
            processing_mode=processing_mode,
        )
    if _kai_orchestrator is None:
        _kai_orchestrator = KaiOrchestrator(
            user_id=user_id,
            risk_profile=risk_profile,
            processing_mode=processing_mode,
        )
    return _kai_orchestrator


__all__ = ["KaiOrchestrator", "get_kai_orchestrator"]
