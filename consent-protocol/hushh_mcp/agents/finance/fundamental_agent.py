"""
Agent Kai — Fundamental Agent (ADK Compliant)

Analyzes 10-K/10-Q SEC filings and financial fundamentals.
Extended from HushhAgent for consent enforcement.

Key Responsibilities:
- Business fundamentals analysis (via operons)
- Financial health assessment
- Long-term viability evaluation
- Competitive positioning review

Future: Attention Marketplace integration for premium data sources.
"""

import asyncio
import logging
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from hushh_mcp.constants import GEMINI_MODEL

logger = logging.getLogger(__name__)


@dataclass
class FundamentalInsight:
    """Fundamental analysis insight with sources and confidence."""

    summary: str
    key_metrics: Dict[str, Any]
    quant_metrics: Dict[str, Any]
    business_moat: str
    financial_resilience: str
    growth_efficiency: str
    bull_case: str
    bear_case: str
    sources: List[str]
    confidence: float
    recommendation: str  # "buy", "hold", "reduce"
    analysis_degraded: bool = False


class FundamentalAgent:
    """
    Fundamental Agent - Analyzes company fundamentals.

    Lightweight orchestrator backing Kai's native ADK 2.15 stock committee.
    All consent validation happens in the operons via tools.
    """

    def __init__(self, processing_mode: str = "hybrid"):
        self.agent_id = "fundamental"
        self.processing_mode = processing_mode
        self.color = "#3b82f6"  # Blue
        self.name = "Fundamental Agent"
        self.model = GEMINI_MODEL
        self.system_prompt = (
            "You are a Fundamental Analyst focused on SEC filings, business moat, and cash flow. "
            "Your job is to analyze company financials, business models, and long-term viability."
        )
        self.required_scopes = ["agent.kai.fundamental"]

    async def analyze(
        self,
        ticker: str,
        user_id: str,
        consent_token: str,
        context: Optional[Dict[str, Any]] = None,
    ) -> FundamentalInsight:
        """
        Perform fundamental analysis using operons.

        This agent is a LIGHTWEIGHT ORCHESTRATOR.
        All business logic and consent validation is in the operons.

        Args:
            ticker: Stock ticker symbol (e.g., "AAPL")
            user_id: User ID for audit logging
            consent_token: Consent token (validated by operons)

        Returns:
            FundamentalInsight with analysis results
        """
        logger.info(f"[Fundamental] Orchestrating analysis for {ticker}")

        # Step 1: Fetch SEC filings and market context concurrently
        from hushh_mcp.operons.finance import fetchers as kai_fetchers
        from hushh_mcp.operons.finance.fetchers import (
            RealtimeDataUnavailable,
            fetch_market_company_facts,
            fetch_market_data,
            fetch_sec_filings,
        )
        from hushh_mcp.services.market_refresh_policy import MarketPriceRefreshPaused

        sec_filings = None
        sec_unavailable_reason: str | None = None
        market_data: dict[str, Any] = {}

        async def _load_market_context() -> dict[str, Any]:
            try:
                quote = await fetch_market_data(
                    ticker=ticker, user_id=user_id, consent_token=consent_token
                )
                return dict(quote) if isinstance(quote, dict) else {}
            except (MarketPriceRefreshPaused, RealtimeDataUnavailable) as market_error:
                logger.warning(
                    "[Fundamental] Proceeding with SEC filings for %s without live quote: %s",
                    ticker,
                    market_error,
                )
                return {
                    "ticker": ticker.upper(),
                    "market_state": "closed"
                    if isinstance(market_error, MarketPriceRefreshPaused)
                    else "unavailable",
                    "is_stale": True,
                    "source": "SEC EDGAR (quote unavailable off-hours)",
                    "fallback_reason": (
                        "US markets are currently closed and no cached close price is available"
                        if isinstance(market_error, MarketPriceRefreshPaused)
                        else getattr(market_error, "detail", str(market_error))
                    ),
                }

        is_live_market_fetcher = (
            getattr(kai_fetchers.fetch_market_data, "__module__", "") == kai_fetchers.__name__
            and getattr(kai_fetchers.fetch_market_company_facts, "__module__", "")
            == kai_fetchers.__name__
        )

        async def _load_company_facts() -> dict[str, Any] | None:
            if not (is_live_market_fetcher and self.processing_mode == "hybrid"):
                return None
            try:
                facts = await fetch_market_company_facts(ticker)
                return facts if isinstance(facts, dict) else None
            except Exception as facts_err:
                logger.debug(
                    "[Fundamental] Company facts enrichment skipped for %s: %s", ticker, facts_err
                )
                return None

        sec_outcome, market_outcome = await asyncio.gather(
            fetch_sec_filings(ticker=ticker, user_id=user_id, consent_token=consent_token),
            _load_market_context(),
            return_exceptions=True,
        )

        if isinstance(sec_outcome, PermissionError):
            logger.error(f"[Fundamental] External data access denied: {sec_outcome}")
            raise sec_outcome
        if isinstance(sec_outcome, RealtimeDataUnavailable):
            logger.warning(
                "[Fundamental] Realtime dependency unavailable for %s: source=%s detail=%s",
                ticker,
                sec_outcome.source,
                sec_outcome.detail,
            )
            raise sec_outcome
        if isinstance(sec_outcome, ValueError):
            sec_unavailable_reason = str(sec_outcome)
            logger.warning(
                "[Fundamental] SEC filing data unavailable for %s; using market-structure fallback: %s",
                ticker,
                sec_unavailable_reason,
            )
        elif isinstance(sec_outcome, BaseException):
            raise sec_outcome
        else:
            sec_filings = sec_outcome

        if isinstance(market_outcome, dict):
            market_data = market_outcome
        elif isinstance(market_outcome, PermissionError):
            raise market_outcome

        needs_facts = market_data.get("market_cap") in (None, 0) or market_data.get("pe_ratio") in (
            None,
            0,
        )
        facts_outcome = await _load_company_facts() if needs_facts else None

        # Enrich price-only quotes (which lack market_cap/P/E/P/B) with 24h-cached company facts.
        if isinstance(facts_outcome, dict):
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
                "52w_low",
                "52w_high",
                "dividend_yield",
                "debt_to_equity",
            ):
                val = facts_outcome.get(field)
                if val is not None and (market_data.get(field) in (None, 0, "", "Unknown")):
                    market_data[field] = val

        # Step 2: Gemini Deep Analysis (HYBRID v2)
        from hushh_mcp.operons.finance.calculators import calculate_quant_metrics
        from hushh_mcp.operons.finance.llm import (
            analyze_stock_with_gemini,
            get_gemini_unavailable_reason,
            is_gemini_ready,
        )

        quant_metrics = calculate_quant_metrics(sec_filings) if sec_filings else {}

        gemini_analysis = None
        if self.processing_mode == "hybrid" and sec_filings:
            # Retry logic (Max 2 attempts)
            if not is_gemini_ready():
                logger.warning(
                    "[Fundamental] Gemini unavailable, using deterministic analysis: %s",
                    get_gemini_unavailable_reason(),
                )
            for attempt in range(2):
                try:
                    gemini_analysis = await analyze_stock_with_gemini(
                        ticker=ticker,
                        user_id=user_id,
                        consent_token=consent_token,
                        sec_data=sec_filings,
                        market_data=market_data,
                        quant_metrics=quant_metrics,
                        user_context=context,
                    )
                    break  # Success
                except Exception as e:
                    logger.warning(
                        f"[Fundamental] Gemini analysis failed (attempt {attempt + 1}/2): {e}"
                    )
                    if attempt == 1:
                        logger.warning(
                            "[Fundamental] Max retries reached. Falling back to deterministic."
                        )

        # Step 3: Traditional Analysis (Fallback or baseline metrics)
        from hushh_mcp.operons.finance.analysis import analyze_fundamentals

        is_etf_fund = False
        if sec_filings:
            analysis = analyze_fundamentals(
                ticker=ticker,
                user_id=user_id,
                sec_filings=sec_filings,
                consent_token=consent_token,
            )
        elif self._is_etf_or_fund_security(ticker, market_data):
            is_etf_fund = True
            analysis = self._build_etf_fund_analysis(
                ticker=ticker,
                market_data=market_data,
            )
        else:
            analysis = self._build_market_only_analysis(
                ticker=ticker,
                market_data=market_data,
                sec_unavailable_reason=sec_unavailable_reason,
            )

        # Step 4: Merge results (Prefer Deep Gemini Report)
        if gemini_analysis and "error" not in gemini_analysis:
            logger.info(f"[Fundamental] Integrating Deep Gemini Report for {ticker}")
            return _deep_fundamental_insight(
                gemini_analysis,
                analysis,
                quant_metrics,
                sec_filings,
                self._format_sources(sec_filings),
            )

        # Step 5: Format as FundamentalInsight (Fallback or ETF/Index Fund Structure)
        return FundamentalInsight(
            summary=analysis["summary"],
            key_metrics=analysis["key_metrics"],
            quant_metrics=quant_metrics,
            business_moat=analysis.get("business_moat", "N/A (Deterministic Mode)"),
            financial_resilience=analysis.get("financial_resilience", "N/A (Deterministic Mode)"),
            growth_efficiency=analysis.get("growth_efficiency", "N/A (Deterministic Mode)"),
            bull_case=analysis.get("bull_case", "N/A"),
            bear_case=analysis.get("bear_case", "N/A"),
            confidence=analysis["confidence"],
            recommendation=analysis["recommendation"],
            sources=analysis.get("sources", self._format_sources(sec_filings)),
            analysis_degraded=not is_etf_fund,
        )

    _KNOWN_ETF_FUND_SYMBOLS = frozenset(
        {
            "SPY",
            "VOO",
            "VTI",
            "IVV",
            "QQQ",
            "QQQM",
            "DIA",
            "IWM",
            "SCHD",
            "VEA",
            "VWO",
            "VXUS",
            "BND",
            "AGG",
            "TLT",
            "GLD",
            "SLV",
            "ARKK",
            "XLF",
            "XLK",
            "XLE",
            "XLV",
            "XLY",
            "XLP",
            "XLI",
            "XLU",
            "XLB",
            "XLRE",
            "XLC",
            "SPYD",
            "SPYG",
            "SPYV",
            "VFIAX",
            "VTSAX",
            "FXAIX",
            "SWPPX",
        }
    )

    def _is_etf_or_fund_security(self, ticker: str, market_data: Dict[str, Any]) -> bool:
        """Detect broad ETFs and index/mutual funds that do not file corporate 10-K reports."""
        sym = str(ticker or "").strip().upper()
        if sym in self._KNOWN_ETF_FUND_SYMBOLS:
            return True
        quote_type = str(
            market_data.get("quote_type") or market_data.get("asset_type") or ""
        ).lower()
        if any(token in quote_type for token in ("etf", "mutual", "index", "fund")):
            return True
        descriptor = " ".join(
            str(market_data.get(field) or "")
            for field in ("company_name", "name", "sector", "industry")
        ).lower()
        return any(
            token in descriptor
            for token in (" etf", "etf ", "index fund", "mutual fund", "broad market etf", "spdr ")
        )

    def _build_etf_fund_analysis(
        self,
        ticker: str,
        market_data: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Structured, plain-English fundamental overview tailored to ETFs and index funds."""
        price = market_data.get("price")
        change_percent = market_data.get("change_percent")
        if change_percent is None:
            change_percent = market_data.get("change_pct")
        dividend_yield = market_data.get("dividend_yield")
        high_52w = market_data.get("52w_high")
        low_52w = market_data.get("52w_low")
        display_name = str(
            market_data.get("company_name") or market_data.get("name") or ticker
        ).strip()
        source = market_data.get("source") or market_data.get("provider") or "Live market data"

        range_note = ""
        if isinstance(price, (int, float)) and isinstance(high_52w, (int, float)) and high_52w > 0:
            pct_from_high = ((float(price) - float(high_52w)) / float(high_52w)) * 100.0
            range_note = f" Trading {abs(pct_from_high):.1f}% {'below' if pct_from_high < 0 else 'above'} its 52-week high."
        div_note = ""
        if isinstance(dividend_yield, (int, float)) and dividend_yield > 0:
            yield_pct = (
                float(dividend_yield) * 100.0 if dividend_yield < 0.25 else float(dividend_yield)
            )
            div_note = f" Current dividend yield is around {yield_pct:.2f}%."

        return {
            "summary": (
                f"{display_name} ({ticker}) is a pooled fund/ETF evaluated by index diversification, "
                f"liquidity, and market trend rather than single-company 10-K filings.{range_note}{div_note}"
            ),
            "key_metrics": {
                "price": price,
                "change_percent": change_percent,
                "dividend_yield": dividend_yield,
                "52w_high": high_52w,
                "52w_low": low_52w,
                "security_structure": "ETF / Index Fund",
            },
            "confidence": 0.68,
            "recommendation": "hold",
            "business_moat": (
                "Broad diversification across constituent securities reduces single-company earnings risk."
            ),
            "financial_resilience": (
                "Fund liquidity and index rebalancing provide steady core portfolio exposure."
            ),
            "growth_efficiency": (
                "Returns track the underlying benchmark minus fund expenses rather than individual corporate margins."
            ),
            "bull_case": (
                f"{ticker} offers diversified market exposure and lower single-stock risk as a core holding."
            ),
            "bear_case": (
                f"{ticker} remains fully exposed to broad market pullbacks and top-index-weight concentration."
            ),
            "sources": [source, "ETF / Index Fund structural review"],
        }

    def _build_market_only_analysis(
        self,
        ticker: str,
        market_data: Dict[str, Any],
        sec_unavailable_reason: str | None = None,
    ) -> Dict[str, Any]:
        """Fallback for symbols that do not have usable SEC operating-company filings."""
        price = market_data.get("price")
        change_percent = market_data.get("change_percent")
        if change_percent is None:
            change_percent = market_data.get("change_pct")
        market_cap = market_data.get("market_cap")
        pe_ratio = market_data.get("pe_ratio")
        source = market_data.get("source") or market_data.get("provider") or "Market data fallback"
        reason = sec_unavailable_reason or "SEC filing data unavailable for this symbol."

        return {
            "summary": (
                f"{ticker} is being evaluated with Kai's market-structure fallback because "
                f"operating-company SEC filings were not available. {reason}"
            ),
            "key_metrics": {
                "price": price,
                "change_percent": change_percent,
                "market_cap": market_cap,
                "pe_ratio": pe_ratio,
                "fallback_reason": reason,
            },
            "confidence": 0.35,
            "recommendation": "hold",
            "business_moat": "Not assessed from SEC filings for this security type.",
            "financial_resilience": "Unavailable because SEC operating-company data is not present.",
            "growth_efficiency": "Unavailable because SEC operating-company data is not present.",
            "bull_case": (
                f"{ticker} still has live market data and can participate in portfolio construction "
                "even when filing-based analysis is limited."
            ),
            "bear_case": (
                f"{ticker} lacks the filing depth Kai expects for a full fundamental equity review, "
                "so conviction remains limited."
            ),
            "sources": [source, "PKM financial holdings context"],
        }

    def _format_sources(self, sec_filings: Dict[str, Any] | None) -> List[str]:
        """Format SEC filing sources for display."""
        if not sec_filings:
            return ["Market data fallback", "PKM financial holdings context"]
        ticker = sec_filings.get("ticker", "N/A")
        filing_date = sec_filings.get("filing_date", "N/A")

        return [
            f"{ticker} 10-K Annual Report ({filing_date})",
            "SEC EDGAR Database",
            "Financial statement analysis",
        ]


# Export singleton for use in KaiAgent orchestration
fundamental_agent = FundamentalAgent()


def _deep_fundamental_insight(
    gemini_analysis, analysis, quant_metrics, sec_filings, formatted_sources
):
    return FundamentalInsight(
        summary=gemini_analysis.get("summary", analysis["summary"]),
        key_metrics=analysis["key_metrics"],
        quant_metrics=quant_metrics,
        business_moat=gemini_analysis.get("business_moat", "No moat analysis available."),
        financial_resilience=gemini_analysis.get(
            "financial_resilience", "No resilience analysis available."
        ),
        growth_efficiency=gemini_analysis.get(
            "growth_efficiency", "No efficiency analysis available."
        ),
        bull_case=gemini_analysis.get("bull_case", "No bull case provided."),
        bear_case=gemini_analysis.get("bear_case", "No bear case provided."),
        confidence=gemini_analysis.get("confidence", analysis["confidence"]),
        recommendation=gemini_analysis.get("recommendation", analysis["recommendation"]),
        sources=formatted_sources + ["Gemini Senior Analyst Report"],
        analysis_degraded=bool(
            sec_filings and sec_filings.get("latest_10k", {}).get("headline_stale")
        ),
    )
