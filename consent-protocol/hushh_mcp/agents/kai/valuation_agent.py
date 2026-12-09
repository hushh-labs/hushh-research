"""
Agent Kai — Valuation Agent (ADK Compliant)

Performs quantitative analysis using deterministic financial calculators.

Key Responsibilities:
- P/E ratios and multiples calculation
- Returns analysis
- Volatility measurement
- Relative valuation vs peers
"""

import asyncio
import logging
import math
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from hushh_mcp.agents.base_agent import HushhAgent
from hushh_mcp.constants import GEMINI_MODEL
from hushh_mcp.services.market_refresh_policy import MarketPriceRefreshPaused

logger = logging.getLogger(__name__)


@dataclass
class ValuationInsight:
    """Valuation analysis insight."""

    summary: str
    valuation_metrics: Dict[str, float]
    peer_comparison: Dict[str, Any]
    price_targets: Dict[str, float]
    sources: List[str]
    confidence: float
    recommendation: str  # "overvalued", "fair", "undervalued"
    market_snapshot: Dict[str, Any] | None = None
    analysis_degraded: bool = False
    peer_ranking: str | None = None
    price_target_consensus: Dict[str, Any] | None = None


class ValuationAgent(HushhAgent):
    """
    Valuation Agent - Performs quantitative valuation analysis.

    ADK-compliant implementation that uses tools with proper consent validation.

    Calculates financial metrics, compares to peers, and determines
    whether the stock is overvalued, fairly valued, or undervalued.
    """

    def __init__(self, processing_mode: str = "hybrid"):
        self.agent_id = "valuation"
        self.processing_mode = processing_mode
        self.color = "#10b981"

        # Initialize with proper ADK parameters
        super().__init__(
            name="Valuation Agent",
            model=GEMINI_MODEL,  # Standardized model
            system_prompt="""
            You are a Valuation Expert focused on fair value, multiples, and DCF analysis.
            Your job is to calculate financial metrics, compare with peers, and determine if a stock is overvalued or undervalued.
            """,
            required_scopes=["agent.kai.valuation"],
        )

    async def analyze(
        self,
        ticker: str,
        user_id: str,
        consent_token: str,
        context: Optional[Dict[str, Any]] = None,
    ) -> ValuationInsight:
        """
        Perform valuation analysis using Gemini + operons.

        Args:
            ticker: Stock ticker symbol (e.g., "AAPL")
            user_id: User ID for audit logging
            consent_token: Consent token for market data access
            context: Optional user context for personalization

        Returns:
            ValuationInsight with analysis results
        """
        if not consent_token:
            raise PermissionError("Valuation analysis requires a consent token")

        logger.info("[Valuation] Orchestrating analysis for %s (user=[redacted])", ticker)

        # Operon 1: Fetch market data (with consent check)
        from hushh_mcp.operons.kai.fetchers import (
            RealtimeDataUnavailable,
            fetch_market_data,
            fetch_peer_data,
            fetch_price_target_consensus,
        )

        try:
            market_data, consensus, peer_data = await _valuation_measurements(
                ticker,
                user_id,
                consent_token,
                fetch_market_data,
                fetch_price_target_consensus,
                fetch_peer_data,
                RealtimeDataUnavailable,
            )
        except PermissionError as e:
            logger.error(f"[Valuation] Market data access denied: {e}")
            raise
        except RealtimeDataUnavailable as e:
            logger.warning(
                "[Valuation] Realtime market dependency unavailable for %s; using fallback: %s",
                ticker,
                e.detail,
            )
            return self._build_market_unavailable_fallback(ticker=ticker, detail=e.detail)
        except Exception as e:
            logger.error(f"[Valuation] Data fetch failed: {e}")
            raise
        if market_data.get("quote_unavailable"):
            insight = self._build_market_unavailable_fallback(ticker, "quote unavailable")
            insight.price_targets = _provider_price_targets(consensus)
            insight.price_target_consensus = _provider_target_metadata(consensus)
            return insight

        # Operon 2: Gemini Deep Valuation Analysis
        from hushh_mcp.operons.kai.llm import (
            analyze_valuation_with_gemini,
            get_gemini_unavailable_reason,
            is_gemini_ready,
        )

        gemini_analysis = None
        if self.processing_mode == "hybrid" and consent_token:
            if not is_gemini_ready():
                logger.warning(
                    "[Valuation] Gemini unavailable, using deterministic analysis: %s",
                    get_gemini_unavailable_reason(),
                )
            for attempt in range(2):
                try:
                    gemini_analysis = await analyze_valuation_with_gemini(
                        ticker=ticker,
                        user_id=user_id,
                        consent_token=consent_token,
                        market_data=market_data,
                        peer_data=peer_data,
                        user_context=context,
                    )
                    _validate_consensus_targets(gemini_analysis, consensus)
                    break
                except Exception as e:
                    gemini_analysis = None
                    logger.warning(
                        f"[Valuation] Gemini analysis failed (attempt {attempt + 1}/2): {e}"
                    )
                    if attempt == 1:
                        logger.warning(
                            "[Valuation] Max retries reached. Falling back to deterministic."
                        )

        # Use Gemini results if available
        if gemini_analysis and "error" not in gemini_analysis:
            logger.info(f"[Valuation] Using Gemini analysis for {ticker}")
            return _deep_valuation_insight(ticker, gemini_analysis, market_data)

        # Fallback: Deterministic analysis
        logger.info(f"[Valuation] Using deterministic analysis for {ticker}")
        from hushh_mcp.operons.kai.analysis import analyze_valuation

        try:
            # Call the operon directly without tools (deterministic)
            analysis = analyze_valuation(
                ticker=ticker,
                user_id=user_id,
                market_data=market_data,
                peer_data=peer_data,
                consent_token=consent_token,
            )

            return _deterministic_valuation_insight(ticker, analysis, market_data)
        except Exception as e:
            logger.error(f"[Valuation] Deterministic analysis failed: {e}")
            raise

    def _build_market_unavailable_fallback(self, ticker: str, detail: str) -> ValuationInsight:
        """Fallback when the symbol cannot be priced reliably in realtime."""
        return ValuationInsight(
            summary=(
                f"Realtime quote coverage was unavailable for {ticker}, so Kai is returning a "
                "low-confidence valuation placeholder instead of a hard failure."
            ),
            valuation_metrics={"fallback": 1.0},
            peer_comparison={"status": "unavailable", "detail": detail},
            price_targets={},
            sources=["Valuation fallback", "Realtime quote unavailable"],
            confidence=0.2,
            recommendation="fair",
            analysis_degraded=True,
        )


def _provider_snapshot(quote: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "last_price": quote.get("price"),
        "observed_at": quote.get("quoted_at"),
        "change_pct": quote.get("change_percent"),
        "company_name": quote.get("company_name"),
        "sector": quote.get("sector"),
        "market_cap": quote.get("market_cap"),
        "pe_ratio": quote.get("pe_ratio"),
        "pb_ratio": quote.get("pb_ratio"),
        "source": quote.get("source"),
        "quote_delay_minutes": quote.get("quote_delay_minutes"),
        "is_stale": bool(quote.get("is_stale")),
        "stale_reason": quote.get("stale_reason"),
        "currency": str(quote.get("currency") or "USD"),
    }


# Export singleton for use in KaiAgent orchestration
valuation_agent = ValuationAgent()


def _provider_price_targets(consensus: dict[str, Any]) -> dict[str, float]:
    return {
        name: round(float(consensus[name]), 2)
        for name in ("conservative", "base_case", "optimistic")
        if consensus.get("status") == "available"
        and isinstance(consensus.get(name), (int, float))
        and not isinstance(consensus.get(name), bool)
        and math.isfinite(consensus[name])
        and consensus[name] > 0
    }


def _provider_target_metadata(consensus: dict[str, Any]) -> dict[str, Any] | None:
    if not _provider_price_targets(consensus):
        return None
    return {
        key: consensus[key]
        for key in ("source", "retrieved_at", "analyst_count", "base_case_basis", "currency")
        if consensus.get(key) is not None
    }


def _validate_consensus_targets(gemini_analysis, consensus):
    supplied_targets = _provider_price_targets(consensus)
    raw_targets = gemini_analysis.get("price_targets")
    cleaned_targets = {
        k: round(float(v), 2)
        for k, v in (raw_targets.items() if isinstance(raw_targets, dict) else [])
        if k in ("conservative", "base_case", "optimistic")
        and isinstance(v, (int, float))
        and not isinstance(v, bool)
        and math.isfinite(v)
        and v > 0
    }
    if not supplied_targets:
        if cleaned_targets:
            raise ValueError(
                "Valuation targets must be empty when provider consensus is unavailable"
            )
        gemini_analysis["price_targets"] = {}
        return

    # If Gemini returned targets within rounding tolerance or omitted an optional band,
    # normalize directly to the observed provider consensus rather than throwing away a
    # valid valuation report. Reject fabricated out-of-range targets.
    for key, val in cleaned_targets.items():
        expected = supplied_targets.get(key)
        if expected is None or abs(val - expected) > max(0.05, expected * 0.01):
            raise ValueError("Valuation targets must exactly match supplied provider consensus")
    gemini_analysis["price_targets"] = dict(supplied_targets)


async def _valuation_measurements(
    ticker,
    user_id,
    consent_token,
    fetch_market_data,
    fetch_price_target_consensus,
    fetch_peer_data,
    unavailable_error,
):
    from hushh_mcp.operons.kai import fetchers as kai_fetchers

    async def fetch_optional_quote():
        try:
            return await fetch_market_data(ticker, user_id, consent_token)
        except (unavailable_error, MarketPriceRefreshPaused):
            return {"quote_unavailable": True}

    async def fetch_optional_consensus():
        try:
            result = await fetch_price_target_consensus(ticker, user_id, consent_token)
        except unavailable_error:
            return {}
        return result if isinstance(result, dict) else {}

    market_data_raw, consensus = await asyncio.gather(
        fetch_optional_quote(),
        fetch_optional_consensus(),
    )
    market_data = dict(market_data_raw) if isinstance(market_data_raw, dict) else {}
    market_data["target_consensus"] = consensus
    if market_data.get("quote_unavailable"):
        return market_data, consensus, []

    # Enrich price-only quotes (where Yahoo Chart sets pe_ratio/market_cap/pb_ratio to None)
    # with cached company valuation multiples so ValuationAgent can evaluate real ratios and
    # unlock peer comparison. Skip when tests monkeypatch fetch_market_data.
    is_live_quote_fetcher = (
        getattr(fetch_market_data, "__module__", "") == kai_fetchers.__name__
        and getattr(kai_fetchers.fetch_market_company_facts, "__module__", "")
        == kai_fetchers.__name__
    )
    has_pe = (
        isinstance(market_data.get("pe_ratio"), (int, float))
        and (market_data.get("pe_ratio") or 0) > 0
    )
    has_mcap = (
        isinstance(market_data.get("market_cap"), (int, float))
        and (market_data.get("market_cap") or 0) > 0
    )
    if is_live_quote_fetcher and (not has_pe or not has_mcap):
        try:
            facts = await kai_fetchers.fetch_market_company_facts(ticker)
            if isinstance(facts, dict):
                for field in (
                    "company_name",
                    "sector",
                    "industry",
                    "market_cap",
                    "pe_ratio",
                    "forward_pe",
                    "pb_ratio",
                    "ps_ratio",
                    "ev_ebitda",
                    "enterprise_value",
                    "52w_low",
                    "52w_high",
                    "dividend_yield",
                    "debt_to_equity",
                ):
                    val = facts.get(field)
                    if val is not None and market_data.get(field) in (None, 0, "", "Unknown"):
                        market_data[field] = val
        except Exception as facts_err:
            logger.debug(
                "[Valuation] Company facts enrichment skipped for %s: %s", ticker, facts_err
            )

    peer_data = []
    if isinstance(market_data.get("pe_ratio"), (int, float)) and market_data["pe_ratio"] > 0:
        try:
            peer_data = await fetch_peer_data(ticker, user_id, consent_token)
        except unavailable_error:
            market_data["peer_coverage"] = "unavailable"
    return market_data, consensus, peer_data


def _valuation_inputs_degraded(
    market_data: dict[str, Any], gemini_analysis: dict[str, Any]
) -> bool:
    """Return True only when Valuation genuinely lacked price or valuation anchors.

    Prior-close quotes (``is_stale`` outside market hours) and optional peer-group
    multiples (``peer_coverage == 'unavailable'``) must not downgrade a complete
    valuation when a real quote plus analyst targets or multiples are present.
    """
    if market_data.get("quote_unavailable"):
        return True
    price = market_data.get("price") or market_data.get("current_price")
    if not isinstance(price, (int, float)) or price <= 0:
        return True
    consensus = market_data.get("target_consensus") or {}
    targets = gemini_analysis.get("price_targets") or {}
    has_targets = any(
        isinstance(val, (int, float)) and val > 0
        for val in (
            consensus.get("target_mean"),
            consensus.get("target_median"),
            consensus.get("target_high"),
            consensus.get("target_low"),
            targets.get("base_case"),
            targets.get("conservative"),
            targets.get("optimistic"),
        )
    )
    has_multiples = any(
        isinstance(market_data.get(key), (int, float)) and market_data.get(key) > 0
        for key in ("pe_ratio", "forward_pe", "pb_ratio", "ps_ratio", "ev_ebitda")
    )
    return not (has_targets or has_multiples)


def _deep_valuation_insight(ticker, gemini_analysis, market_data):
    return ValuationInsight(
        summary=gemini_analysis.get("summary", f"Valuation analysis for {ticker}"),
        valuation_metrics=gemini_analysis.get("valuation_metrics", {}),
        peer_comparison=gemini_analysis.get("peer_comparison", {}),
        peer_ranking=gemini_analysis.get("peer_ranking"),
        price_targets=gemini_analysis.get("price_targets", {}),
        price_target_consensus=_provider_target_metadata(market_data.get("target_consensus") or {}),
        sources=gemini_analysis.get("sources", ["Gemini Valuation Analysis"]),
        confidence=gemini_analysis.get("confidence", 0.5),
        recommendation=gemini_analysis.get("recommendation", "fair"),
        market_snapshot=_provider_snapshot(market_data),
        analysis_degraded=_valuation_inputs_degraded(market_data, gemini_analysis),
    )


def _deterministic_valuation_insight(ticker, analysis, market_data):
    return ValuationInsight(
        summary=analysis.get("summary", f"Valuation analysis for {ticker}"),
        valuation_metrics=analysis.get("valuation_metrics", {}),
        peer_comparison=analysis.get("peer_comparison", {}),
        price_targets=_provider_price_targets(market_data.get("target_consensus") or {}),
        price_target_consensus=_provider_target_metadata(market_data.get("target_consensus") or {}),
        sources=analysis.get("sources", ["Deterministic Analysis"]),
        confidence=analysis.get("confidence", 0.5),
        recommendation=analysis.get("recommendation", "fair"),
        market_snapshot=_provider_snapshot(market_data),
        analysis_degraded=True,
    )
