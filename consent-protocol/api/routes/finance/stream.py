# api/routes/finance/stream.py
"""
Kai SSE Streaming — Real-time Debate Analysis

Streams agent analysis and debate rounds to the frontend via Server-Sent Events.
Enables real-time visualization of the multi-agent debate process.
"""

import asyncio
import contextvars
import html
import logging
import math
import os
import re
import time
from datetime import datetime, timezone
from typing import Annotated, Any, AsyncGenerator, Callable, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from api.middleware import require_vault_owner_token as require_vault_owner_token
from api.middlewares.observability import get_request_id
from api.routes.finance._streaming import (
    STOCK_ANALYZE_TIMEOUT_SECONDS,
    CanonicalSSEStream,
)
from api.routes.finance.run_manager import KaiAnalyzeRunManager
from hushh_mcp.agents.finance.debate_engine import DebateEngine
from hushh_mcp.agents.finance.fundamental_agent import FundamentalInsight
from hushh_mcp.agents.finance.sentiment_agent import SentimentInsight
from hushh_mcp.agents.finance.stock_committee_adk import (
    ALL_SPECIALIST_DESKS,
    assess_committee_evidence,
    enrich_quote_with_shared_company_facts,
    fetch_shared_news,
    fetch_shared_peer_quotes,
    fetch_shared_sec_facts,
    normalize_risk_profile,
    normalize_specialist_stance,
    prepare_ticker_dossier,
)
from hushh_mcp.agents.finance.valuation_agent import ValuationInsight
from hushh_mcp.one_adk.live_portfolio_valuation import (
    apply_live_quote_to_holding,
    build_target_holding_live_position,
    compute_canonical_asset_allocation,
)
from hushh_mcp.operons.finance.fetchers import RealtimeDataUnavailable
from hushh_mcp.operons.finance.llm import (
    get_gemini_unavailable_reason,
    is_gemini_ready,
    stream_gemini_response,
)
from hushh_mcp.services.consent_db import ConsentDBService
from hushh_mcp.services.owner_placement_guard import hub_content_owner
from hushh_mcp.services.personal_knowledge_model_service import get_pkm_service
from hushh_mcp.services.renaissance_service import get_renaissance_service
from hushh_mcp.services.ria_iam_service import RIAIAMService
from hushh_mcp.services.symbol_master_service import get_symbol_master_service

from ._analysis_presentation import (
    _analysis_measurements,
    _collect_degraded_agents,
    _market_snapshot,
    _synthesis_recommendation,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["Kai Streaming"])
_TICKER_SYMBOL_RE = re.compile(r"^[A-Z][A-Z0-9.\-]{0,5}$")
_RUN_MANAGER = KaiAnalyzeRunManager()


async def shutdown_analyze_run_retention() -> None:
    """Stop the analyze owner's expiry worker during application shutdown."""
    await _RUN_MANAGER.stop_retention()


# ---------------------------------------------------------------------------
# Input bounds (CWE-400 — Uncontrolled Resource Consumption)
# Attach points:
#   GET  /api/kai/analyze/stream
#   GET  /api/kai/analyze/run/active
#   GET  /api/kai/analyze/run/{run_id}/stream
#   POST /api/kai/analyze/run/{run_id}/cancel
# ---------------------------------------------------------------------------
_USER_ID_MAX_LEN: int = 128
_TICKER_RAW_MAX_LEN: int = 20  # regex further constrains to <=6 after normalization
_RISK_PROFILE_MAX_LEN: int = 64
_DEBATE_SESSION_ID_MAX_LEN: int = 256
_RUN_ID_MAX_LEN: int = 128
_RIA_PICK_THESIS_MAX_LENGTH: int = 2000

RunId = Annotated[str, Path(min_length=1, max_length=_RUN_ID_MAX_LEN)]


def _normalize_ticker_or_422(raw_ticker: str) -> str:
    """Normalize ticker input and reject malformed symbols early."""
    ticker = str(raw_ticker or "").strip().upper()
    if not _TICKER_SYMBOL_RE.match(ticker):
        raise HTTPException(
            status_code=422,
            detail="Invalid ticker format. Expected 1-6 chars (A-Z, 0-9, . or -), starting with a letter.",
        )
    return ticker


_SUPPORTED_PUBLIC_ETFS = frozenset(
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
        "SCHB",
        "ITOT",
        "VT",
        "VXUS",
        "VEA",
        "VWO",
        "VUG",
        "VTV",
        "BND",
        "AGG",
        "TLT",
        "SHY",
        "IEF",
        "LQD",
        "HYG",
        "SGOV",
        "BIL",
        "GLD",
        "IAU",
        "SLV",
        "VNQ",
        "XLK",
        "XLF",
        "XLV",
        "XLE",
        "XLY",
        "XLP",
        "XLI",
        "XLU",
        "XLB",
        "XLRE",
        "XLC",
        "ARKK",
        "JEPI",
        "JEPQ",
        "DGRO",
        "VIG",
        "VYM",
        "RSP",
        "MDY",
        "VXF",
        "EFA",
        "EEM",
        "MUB",
        "TIP",
        "VCIT",
        "VCSH",
        "USMV",
        "MTUM",
        "QUAL",
        "SOXX",
        "SMH",
        "IGV",
        "IBB",
        "XBI",
        "KRE",
        "OIH",
        "USO",
        "UNG",
        "IBIT",
        "FBTC",
    }
)


_NON_TICKER_STT_WORDS = frozenset(
    {
        "A",
        "AN",
        "AND",
        "ARE",
        "BUY",
        "CAN",
        "CHECK",
        "FOR",
        "FROM",
        "HAVE",
        "HELP",
        "HOLD",
        "HOW",
        "IS",
        "IT",
        "ME",
        "MY",
        "NO",
        "NOT",
        "OF",
        "ON",
        "ONE",
        "OR",
        "OUR",
        "PLEASE",
        "PRICE",
        "SELL",
        "SHOW",
        "STOCK",
        "TEST",
        "THAT",
        "THE",
        "THIS",
        "TO",
        "WHAT",
        "WITH",
        "YES",
        "YOU",
        "YOUR",
    }
)


_PERSONA_LABEL_MAP = {
    "aggressive": "Growth-oriented",
    "conservative": "Careful",
    "balanced": "Balanced",
}


def _resolve_effective_risk_profile(
    *,
    preferences: Optional[Dict[str, Any]],
    financial_profile_summary: Optional[Dict[str, Any]],
    request_context: Optional[Dict[str, Any]],
    portfolio_allocation: Optional[Dict[str, Any]],
    request_risk_profile: Optional[str],
    existing_risk_profile: Optional[str] = None,
) -> tuple[str, str]:
    """Resolve Stock Analysis risk profile consistently with Portfolio's getEffectiveInvestingPersona.

    Schema-default ``balanced`` stored before a user answers persona questions must NOT
    override an inferred ``Growth-oriented`` (``aggressive``) or ``Careful`` (``conservative``)
    posture derived from real holdings.
    """
    prefs = preferences if isinstance(preferences, dict) else {}
    fin_summary = financial_profile_summary if isinstance(financial_profile_summary, dict) else {}
    req_ctx = request_context if isinstance(request_context, dict) else {}
    alloc = portfolio_allocation if isinstance(portfolio_allocation, dict) else {}

    drawdown = str(prefs.get("drawdown_response") or "").strip().lower()
    volatility = str(prefs.get("volatility_preference") or "").strip().lower()
    has_explicit_answers = bool(
        prefs.get("detailed_assessment_v1")
        or (drawdown and volatility)
        or (
            fin_summary.get("has_drawdown_response")
            and fin_summary.get("has_volatility_preference")
        )
    )

    stated_from_answers: Optional[str] = None
    if drawdown in {"reduce", "stay", "buy_more"} and volatility in {"small", "moderate", "large"}:
        d_score = {"reduce": 0, "stay": 1, "buy_more": 2}[drawdown]
        v_score = {"small": 0, "moderate": 1, "large": 2}[volatility]
        if abs(d_score - v_score) != 2:
            stated_from_answers = ("conservative", "balanced", "aggressive")[min(d_score, v_score)]

    explicit_pref_risk: Optional[str] = stated_from_answers
    if not explicit_pref_risk:
        for candidate in (
            prefs.get("risk_profile"),
            fin_summary.get("risk_profile"),
            existing_risk_profile,
        ):
            raw = str(candidate or "").strip().lower()
            if not raw:
                continue
            normalized = normalize_risk_profile(raw)
            if has_explicit_answers or normalized != "balanced":
                explicit_pref_risk = normalized
                break

    inferred_portfolio_risk: Optional[str] = None
    eq_pct = _safe_float(alloc.get("equities"))
    cash_pct = _safe_float(alloc.get("cash")) or 0.0
    fi_pct = _safe_float(alloc.get("fixed_income")) or 0.0
    if (eq_pct is not None and eq_pct > 0) or (cash_pct + fi_pct) > 0:
        if (cash_pct + fi_pct) >= 55.0 or (eq_pct is not None and eq_pct <= 35.0):
            inferred_portfolio_risk = "conservative"
        elif eq_pct is not None and eq_pct >= 75.0:
            inferred_portfolio_risk = "aggressive"
        else:
            inferred_portfolio_risk = "balanced"

    req_persona_raw = str(req_ctx.get("investor_persona_label") or "").strip()
    is_mixed_persona = "mixed" in req_persona_raw.lower()
    req_persona_norm = normalize_risk_profile(req_persona_raw) if req_persona_raw else None
    raw_req_risk = str(request_risk_profile or "").strip()
    req_risk_norm = normalize_risk_profile(raw_req_risk) if raw_req_risk else None

    if is_mixed_persona:
        return "balanced", "Mixed preferences"
    if explicit_pref_risk:
        resolved = explicit_pref_risk
    elif req_persona_norm and req_persona_norm != "balanced":
        resolved = req_persona_norm
    elif req_risk_norm and req_risk_norm != "balanced":
        resolved = req_risk_norm
    elif inferred_portfolio_risk:
        resolved = inferred_portfolio_risk
    else:
        resolved = req_risk_norm or "balanced"

    resolved_norm = normalize_risk_profile(resolved)
    return resolved_norm, _PERSONA_LABEL_MAP.get(resolved_norm, "Balanced")


def _require_known_ticker_or_422(ticker: str) -> str:
    """Validate ticker symbols while admitting ALL real tradable security types.

    Supports US equities, ADRs, share classes (BRK.B / BRK-B), ALL ETFs (SPY,
    VOO, QQQ, sector/bond/commodity/international ETFs), 5-letter mutual funds
    (VFIAX, FXAIX, VTSAX), REITs, and NSE/BSE Indian securities (.NS / .BO),
    while still rejecting misheard English STT tokens (e.g. "YOUR") and cash/sweep rows.
    """
    from hushh_mcp.market_data.india_market import NSE_LARGE_CAPS
    from hushh_mcp.services.ticker_cache import ticker_cache

    if ticker in _NON_TICKER_STT_WORDS:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "ANALYZE_TICKER_UNKNOWN",
                "message": (
                    f"'{ticker}' is not a recognized ticker symbol. "
                    "Check the spelling or say the company name."
                ),
                "ticker": ticker,
            },
        )

    if ticker in _SUPPORTED_PUBLIC_ETFS or ticker in NSE_LARGE_CAPS:
        return ticker

    # Admit Indian NSE/BSE listed tickers (e.g. RELIANCE.NS, TCS.BO)
    if ticker.endswith((".NS", ".BO")):
        return ticker

    # Admit 5-letter US mutual fund tickers (e.g. VFIAX, FXAIX, VTSAX, SWPPX)
    if len(ticker) == 5 and ticker.isalpha() and ticker.endswith("X"):
        return ticker

    symbol_master = get_symbol_master_service()
    classification = symbol_master.classify(ticker)
    if classification.reason == "symbol_master_match":
        if not classification.tradable:
            raise HTTPException(
                status_code=422,
                detail={
                    "code": "ANALYZE_TICKER_NOT_TRADABLE",
                    "message": f"'{ticker}' is a known identifier but not a tradable security.",
                    "ticker": ticker,
                },
            )
        return ticker
    if classification.reason in {"trade_action_token", "cash_equivalent"}:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "ANALYZE_TICKER_UNKNOWN",
                "message": f"'{ticker}' is not an analyzable security symbol.",
                "ticker": ticker,
            },
        )
    # Allow dot/dash share-class variants (e.g. BRK.B vs BRK-B) if master has either form.
    for alt in (ticker.replace(".", "-"), ticker.replace("-", ".")):
        if alt != ticker:
            alt_cls = symbol_master.classify(alt)
            if alt_cls.reason == "symbol_master_match" and alt_cls.tradable:
                return ticker
    # For valid US ETFs/ADRs/newly-listed tickers absent from SEC EDGAR company tables,
    # admit 2-5 char valid US ticker formats that are not English stopwords so every
    # ETF, REIT, ADR, or user-imported holding can be analyzed end to end.
    if re.fullmatch(r"[A-Z]{2,5}(?:[.-][AB])?", ticker):
        return ticker
    if ticker_cache.loaded:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "ANALYZE_TICKER_UNKNOWN",
                "message": (
                    f"'{ticker}' is not a recognized ticker symbol. "
                    "Check the spelling or say the company name."
                ),
                "ticker": ticker,
            },
        )
    logger.warning(
        "stream.ticker_gate_unverifiable ticker=%s reason=%s (ticker cache empty)",
        ticker,
        classification.reason,
    )
    return ticker


def _require_stream_owner_token(
    *,
    user_id: str,
    token_data: dict,
) -> str:
    """Bind a canonically validated owner capability to the requested owner.

    ``require_vault_owner_token`` (under ``hub_content_owner``) is the authority for
    signature, scope, revocation and account lifecycle. Keeping only the owner match here
    stops this module growing a second auth path that drifts from the 401/423/503 contract.
    """
    if str(token_data.get("user_id") or "") != user_id:
        raise HTTPException(status_code=403, detail="Token user mismatch")

    consent_token = str(token_data.get("token") or "").strip()
    if not consent_token:
        # Defensive only: the canonical dependency always returns the raw
        # validated token. Never begin a downstream run without it.
        raise HTTPException(
            status_code=401,
            detail="Token validation failed.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return consent_token


# ============================================================================
# MODELS
# ============================================================================


class StreamAnalyzeRequest(BaseModel):
    """Request for streaming analysis."""

    user_id: str = Field(..., min_length=1, max_length=_USER_ID_MAX_LEN)
    ticker: str = Field(..., min_length=1, max_length=_TICKER_RAW_MAX_LEN)
    risk_profile: str = Field(default="balanced", max_length=_RISK_PROFILE_MAX_LEN)
    context: Optional[Dict[str, Any]] = None
    run_id: Optional[str] = Field(default=None, max_length=_RUN_ID_MAX_LEN)
    resume_cursor: Optional[int] = Field(default=0, ge=0)
    # Present => start the session's resumable run and stream it in THIS
    # response (409 when the session already has one, as /analyze/run/start).
    # See ``analyze_stream_post`` for why the start and the first attach must
    # share one request.
    debate_session_id: Optional[str] = Field(
        default=None, min_length=1, max_length=_DEBATE_SESSION_ID_MAX_LEN
    )
    pick_source: Optional[str] = Field(default=None, max_length=_RUN_ID_MAX_LEN)


class StartAnalyzeRunRequest(BaseModel):
    """Request to create or attach to a session-locked analysis run."""

    user_id: str = Field(..., min_length=1, max_length=_USER_ID_MAX_LEN)
    debate_session_id: str = Field(..., min_length=1, max_length=_DEBATE_SESSION_ID_MAX_LEN)
    ticker: str = Field(..., min_length=1, max_length=_TICKER_RAW_MAX_LEN)
    risk_profile: str = Field(default="balanced", max_length=_RISK_PROFILE_MAX_LEN)
    context: Optional[Dict[str, Any]] = None
    pick_source: Optional[str] = Field(default=None, max_length=_RUN_ID_MAX_LEN)


# ============================================================================
# SSE EVENT HELPERS (sse_starlette format)
# ============================================================================

_stream_ctx: contextvars.ContextVar[CanonicalSSEStream | None] = contextvars.ContextVar(
    "kai_stream_ctx",
    default=None,
)
_stream_activity_ctx: contextvars.ContextVar[Callable[[], None] | None] = contextvars.ContextVar(
    "kai_stream_activity_ctx",
    default=None,
)


def create_event(event_type: str, data: dict, *, terminal: bool = False) -> dict[str, str]:
    """Create one canonical SSE event frame."""
    ctx = _stream_ctx.get()
    if ctx is None:
        ctx = CanonicalSSEStream("stock_analyze")
        _stream_ctx.set(ctx)
    frame = ctx.event(event_type, data, terminal=terminal)
    activity_callback = _stream_activity_ctx.get()
    if activity_callback is not None:
        activity_callback()
    return frame


def _safe_round(value: Any, fallback: int) -> int:
    if isinstance(value, int) and value in (1, 2):
        return value
    if isinstance(value, str) and value.isdigit() and int(value) in (1, 2):
        return int(value)
    return fallback


def _normalize_analyze_event_payload(
    event_name: str,
    payload: dict[str, Any],
    *,
    default_round: int,
    default_phase: str,
) -> dict[str, Any]:
    """Attach explicit round/phase metadata so frontend never infers state."""
    normalized = dict(payload)
    if event_name in {"agent_start", "agent_token", "agent_complete", "agent_error"}:
        round_value = _safe_round(normalized.get("round"), default_round)
        phase_value = normalized.get("phase")
        if not isinstance(phase_value, str) or not phase_value:
            phase_value = "debate" if round_value == 2 else "analysis"
        normalized["round"] = round_value
        normalized["phase"] = phase_value
    elif event_name in {"debate_round", "round_start"}:
        fallback_round = default_round if event_name == "round_start" else 2
        round_value = _safe_round(normalized.get("round"), fallback_round)
        normalized["round"] = round_value
        normalized.setdefault("phase", "debate" if round_value == 2 else "analysis")
    elif event_name == "kai_thinking":
        normalized.setdefault("phase", default_phase)
        normalized.setdefault("round", default_round)
    elif event_name == "insight_extracted":
        normalized.setdefault("phase", default_phase)
        normalized.setdefault("round", default_round)
    return normalized


def _is_retryable_rate_limit_error(error: Exception | str) -> bool:
    message = str(error).lower()
    markers = (
        "429",
        "too many requests",
        "rate limit",
        "resource_exhausted",
        "quota",
    )
    return any(marker in message for marker in markers)


def _pre_agent_streaming_enabled() -> bool:
    raw = str(os.getenv("KAI_STREAM_PRE_AGENT_THINKING", "false")).strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _clean_display_text(value: Any) -> str:
    """Structurally normalize display text without rewriting English prose or collapsing paragraphs."""
    text = str(value or "")
    if not text:
        return ""
    cleaned = html.unescape(text).replace("\r\n", "\n").replace("\r", "\n")
    lines = [re.sub(r"[ \t]{2,}", " ", line).strip() for line in cleaned.split("\n")]
    normalized = "\n".join(lines)
    normalized = re.sub(r"\n{3,}", "\n\n", normalized)
    return normalized.strip()


def _clean_debate_highlights(highlights: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {**item, "content": _clean_display_text(item.get("content"))} for item in highlights[:20]
    ]


def _humanize_fallback_reason(error: Exception) -> str:
    raw = str(error or "").strip()
    lowered = raw.lower()
    if "market_closed_no_cached_price" in lowered or "market_closed_no_price_refresh" in lowered:
        return "US markets are closed and no prior session quote is cached yet"
    if "yahoo_quote_fast_timeout" in lowered or "timeout" in lowered:
        return "live market provider timed out"
    if "cooldown" in lowered or "rate limit" in lowered or "429" in lowered:
        return "live market provider is temporarily rate-limited"
    if not raw or re.fullmatch(r"[a-z0-9_]+", raw):
        return "live provider temporarily unavailable"
    return _clean_display_text(raw)


def _user_owns_symbol(full_user_context: dict[str, Any], ticker: str) -> bool | None:
    normalized = str(ticker or "").strip().upper()
    if not normalized:
        return None
    variants = {normalized, normalized.replace(".", "-"), normalized.replace("-", ".")}
    holdings = full_user_context.get("holdings")
    summary = full_user_context.get("holdings_summary")
    rows = holdings if isinstance(holdings, list) else summary
    if not isinstance(rows, list):
        return None
    for row in rows:
        if not isinstance(row, dict):
            continue
        sym = str(row.get("symbol") or "").strip().upper()
        if sym not in variants:
            continue
        qty = _safe_float(row.get("quantity")) or 0.0
        mv = _safe_float(row.get("market_value")) or 0.0
        if qty > 0 or mv > 0:
            return True
    count = _safe_int(full_user_context.get("holdings_count"))
    if (count is None and isinstance(holdings, list)) or (count is not None and len(rows) >= count):
        return False
    return None


def _build_fallback_fundamental_insight(ticker: str, error: Exception) -> FundamentalInsight:
    message = _humanize_fallback_reason(error)
    return FundamentalInsight(
        summary=(
            f"Fundamental inputs are limited for {ticker} ({message}). "
            "Using a conservative baseline while live coverage recovers."
        ),
        key_metrics={},
        quant_metrics={},
        business_moat="Unavailable during this run",
        financial_resilience="Unavailable during this run",
        growth_efficiency="Unavailable during this run",
        bull_case="No reliable bull case from live providers in this run.",
        bear_case="Data gap increases uncertainty for downside analysis.",
        sources=["deterministic_fallback"],
        confidence=0.25,
        recommendation="hold",
        analysis_degraded=True,
    )


def _build_fallback_sentiment_insight(ticker: str, error: Exception) -> SentimentInsight:
    message = _humanize_fallback_reason(error)
    return SentimentInsight(
        summary=(
            f"Sentiment coverage is limited for {ticker} ({message}). "
            "Using a neutral baseline until live headlines recover."
        ),
        sentiment_score=0.0,
        key_catalysts=[],
        news_highlights=[],
        sources=["deterministic_fallback"],
        confidence=0.25,
        recommendation="neutral",
        analysis_degraded=True,
    )


def _build_fallback_valuation_insight(ticker: str, error: Exception) -> ValuationInsight:
    message = _humanize_fallback_reason(error)
    return ValuationInsight(
        summary=(
            f"Valuation coverage is limited for {ticker} ({message}). "
            "Using a fair-value baseline until peer quotes recover."
        ),
        valuation_metrics={},
        peer_comparison={},
        price_targets={},
        sources=["deterministic_fallback"],
        confidence=0.25,
        recommendation="fair",
        analysis_degraded=True,
    )


def _leading_sentence(text: str) -> str:
    return re.split(r"(?<=[.!?])\s+", text, maxsplit=1)[0]


def _build_deterministic_synthesis(
    *,
    ticker: str,
    risk_profile: str,
    fundamental_insight: Any,
    sentiment_insight: Any,
    valuation_insight: Any,
    debate_result: Any,
    renaissance_context: dict[str, Any],
) -> dict[str, Any]:
    """Build a crisp, investor-ready synthesis card whenever LLM synthesis times out."""
    decision = str(getattr(debate_result, "decision", "hold") or "hold").upper()
    fund_summary = _clean_display_text(getattr(fundamental_insight, "summary", "") or "")
    sent_summary = _clean_display_text(getattr(sentiment_insight, "summary", "") or "")
    val_summary = _clean_display_text(getattr(valuation_insight, "summary", "") or "")
    bull = _clean_display_text(getattr(fundamental_insight, "bull_case", "") or "")
    bear = _clean_display_text(getattr(fundamental_insight, "bear_case", "") or "")
    action_intro = (
        f"Buy {ticker} selectively if it fits your risk budget."
        if decision == "BUY"
        else f"Consider trimming {ticker} to manage downside risk."
        if decision == "REDUCE"
        else f"Hold {ticker} if you already own shares; wait for a clearer setup before adding."
    )
    thesis_parts = [action_intro]
    if fund_summary:
        thesis_parts.append(_leading_sentence(fund_summary))
    if val_summary and "unavailable" not in val_summary.lower():
        thesis_parts.append(_leading_sentence(val_summary))

    key_drivers = [
        item[:140]
        for item in [
            bull,
            *(getattr(sentiment_insight, "key_catalysts", None) or [])[:2],
        ]
        if isinstance(item, str) and item.strip()
    ]
    key_risks = [
        item[:140]
        for item in [
            bear,
            *(getattr(debate_result, "dissenting_opinions", None) or [])[:2],
        ]
        if isinstance(item, str) and item.strip()
    ]
    if decision == "BUY":
        action_plan = [
            f"Compare {ticker}'s valuation with the evidence for further growth.",
            "Review how a larger position would affect portfolio concentration.",
            "Watch the next earnings report for changes to the investment case.",
        ]
    elif decision == "REDUCE":
        action_plan = [
            f"Review how much of the portfolio is exposed to {ticker}.",
            "Compare the downside risks with your tolerance for losses.",
            "Watch for earnings stabilization and improvements in valuation.",
        ]
    else:
        action_plan = [
            f"Review the current case for {ticker} against your portfolio plan.",
            "Watch for a stronger valuation discount or a change in earnings.",
        ]

    watchlist_triggers = []
    if decision != "BUY":
        watchlist_triggers.append("Reassess the upside if earnings improve or valuation falls.")
    if decision != "REDUCE":
        watchlist_triggers.append("Reassess the downside if cash flow weakens or leverage rises.")
    if sent_summary:
        watchlist_triggers.append(f"Sentiment check: {sent_summary[:115]}")

    return {
        "thesis": " ".join(thesis_parts).strip(),
        "key_drivers": key_drivers[:5],
        "key_risks": key_risks[:5],
        "action_plan": action_plan,
        "watchlist_triggers": watchlist_triggers[:4],
        "horizon_fit": f"Aligned with a {risk_profile} investor profile using available fundamental, sentiment, and valuation signals.",
        "fallback": True,
    }


def _build_short_recommendation(
    decision: str,
    confidence: float,
    final_statement: str,
    degraded_agents: list[str],
) -> str:
    confidence_pct = max(0, min(100, int(round(confidence * 100))))
    first_sentence = _leading_sentence(final_statement.strip()).rstrip(".")
    if not first_sentence:
        first_sentence = "Review this holding against your goals before making a change"
    suffix = ""
    if degraded_agents:
        suffix = f" (Limited data from {', '.join(sorted(set(degraded_agents)))}.)"
    text = f"{decision.upper()} ({confidence_pct}% confidence): {first_sentence}.{suffix}".strip()
    return text[:320]


def _normalize_advisor_screening_criteria(
    sections: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    if not isinstance(sections, list):
        return []
    normalized: list[dict[str, Any]] = []
    for section in sections:
        if not isinstance(section, dict):
            continue
        section_key = str(section.get("section") or "").strip()
        rows = section.get("rows")
        if not section_key or not isinstance(rows, list):
            continue
        normalized.append(
            {
                "section": section_key,
                "rows": [
                    {
                        "title": str(row.get("title") or "").strip(),
                        "detail": str(row.get("detail") or "").strip(),
                        "value_text": str(row.get("value_text") or "").strip() or None,
                    }
                    for row in rows
                    if isinstance(row, dict)
                ],
            }
        )
    return normalized


def _recommendation_bias_from_advisor_tier(tier: str | None) -> str | None:
    normalized = str(tier or "").strip().upper()
    if normalized == "ACE":
        return "STRONG_BUY"
    if normalized == "KING":
        return "BUY"
    if normalized == "QUEEN":
        return "HOLD_TO_BUY"
    if normalized == "JACK":
        return "HOLD"
    return None


def _normalize_ria_pick_thesis_text(value: Any) -> str | None:
    text = str(value or "").strip()
    return text[:_RIA_PICK_THESIS_MAX_LENGTH] if text else None


def _build_authorized_advisor_thesis_source(
    *,
    pick_source: str,
    source_label: str | None,
    advisor_row: dict[str, Any] | None,
    source_snapshot: dict[str, Any] | None,
) -> dict[str, Any] | None:
    if not isinstance(advisor_row, dict):
        return None
    existing = advisor_row.get("advisor_thesis")
    existing_thesis = existing if isinstance(existing, dict) else {}
    thesis_text = _normalize_ria_pick_thesis_text(
        existing_thesis.get("text") or advisor_row.get("investment_thesis")
    )
    if not thesis_text:
        return None
    ticker = str(advisor_row.get("ticker") or "").strip().upper()
    updated_at = str(
        existing_thesis.get("updated_at")
        or (source_snapshot or {}).get("source_data_version")
        or ""
    ).strip()
    authored_by_user_id = str(existing_thesis.get("authored_by_user_id") or "").strip()
    return {
        "kind": "advisor_thesis",
        "label": source_label or "Linked RIA picks",
        "source_id": pick_source,
        **({"ticker": ticker} if ticker else {}),
        "text": thesis_text,
        "authored_by_user_id": authored_by_user_id or None,
        "updated_at": updated_at or None,
        "source": "ria_picks_editor",
        "relationship_id": (source_snapshot or {}).get("relationship_id"),
        "share_grant_id": (source_snapshot or {}).get("share_grant_id"),
        "artifact_id": (source_snapshot or {}).get("artifact_id"),
    }


def _build_advisor_thesis_structured_source(
    advisor_thesis_source: dict[str, Any] | None,
) -> dict[str, Any] | None:
    if not isinstance(advisor_thesis_source, dict):
        return None
    ticker = str(advisor_thesis_source.get("ticker") or "").strip().upper()
    return {
        "label": advisor_thesis_source.get("label") or "Linked RIA picks",
        "url": None,
        "kind": "advisor_thesis",
        "source_id": advisor_thesis_source.get("source_id"),
        **({"ticker": ticker} if ticker else {}),
        "updated_at": advisor_thesis_source.get("updated_at"),
        "relationship_id": advisor_thesis_source.get("relationship_id"),
        "share_grant_id": advisor_thesis_source.get("share_grant_id"),
        "artifact_id": advisor_thesis_source.get("artifact_id"),
    }


async def _merge_ria_pick_package_context(
    *,
    ticker: str,
    pick_source: str | None,
    pick_source_label: str | None = None,
    pick_source_snapshot: dict[str, Any] | None = None,
    pick_package: dict[str, Any] | None,
    renaissance_context: dict[str, Any],
) -> dict[str, Any]:
    """Merge a run-start RIA Picks snapshot without reauthorizing mid-run."""
    normalized_source = str(pick_source or "").strip()
    if not normalized_source.startswith("ria:"):
        return renaissance_context
    package = pick_package if isinstance(pick_package, dict) else None
    if package is None:
        return renaissance_context

    normalized_ticker = str(ticker or "").strip().upper()
    top_rows = package.get("top_picks") if isinstance(package, dict) else []
    avoid_rows = package.get("avoid_rows") if isinstance(package, dict) else []
    screening_sections = package.get("screening_sections") if isinstance(package, dict) else []
    advisor_top_row = next(
        (
            row
            for row in top_rows
            if isinstance(row, dict)
            and str(row.get("ticker") or "").strip().upper() == normalized_ticker
        ),
        None,
    )
    advisor_avoid_row = next(
        (
            row
            for row in avoid_rows
            if isinstance(row, dict)
            and str(row.get("ticker") or "").strip().upper() == normalized_ticker
        ),
        None,
    )
    merged_context = dict(renaissance_context)
    source_label = str(pick_source_label or "").strip() or None
    source_snapshot = pick_source_snapshot if isinstance(pick_source_snapshot, dict) else {}
    if advisor_top_row:
        advisor_thesis_source = _build_authorized_advisor_thesis_source(
            pick_source=normalized_source,
            source_label=source_label,
            advisor_row=advisor_top_row,
            source_snapshot=source_snapshot,
        )
        merged_context["tier"] = advisor_top_row.get("tier") or merged_context.get("tier")
        merged_context["conviction_weight"] = (
            advisor_top_row.get("conviction_weight")
            if advisor_top_row.get("conviction_weight") is not None
            else merged_context.get("conviction_weight")
        )
        if advisor_thesis_source:
            merged_context["advisor_thesis"] = advisor_thesis_source
        merged_context["sector"] = advisor_top_row.get("sector") or merged_context.get("sector")
        merged_context["recommendation_bias"] = (
            advisor_top_row.get("recommendation_bias")
            or _recommendation_bias_from_advisor_tier(advisor_top_row.get("tier"))
            or merged_context.get("recommendation_bias")
        )
        merged_context["is_investable"] = True
    if advisor_avoid_row:
        merged_context["is_avoid"] = True
        merged_context["avoid_reason"] = advisor_avoid_row.get(
            "why_avoid"
        ) or advisor_avoid_row.get("reason")
    normalized_screening = _normalize_advisor_screening_criteria(screening_sections)
    if normalized_screening:
        merged_context["screening_criteria"] = normalized_screening
    investor_debate_thesis = str(package.get("investor_debate_thesis") or "").strip()[:2000]
    merged_context["advisor_pick_package"] = {
        "source": normalized_source,
        "label": source_label,
        "top_picks_count": len(top_rows) if isinstance(top_rows, list) else 0,
        "avoid_count": len(avoid_rows) if isinstance(avoid_rows, list) else 0,
        "screening_section_count": len(normalized_screening),
        "package_note": package.get("package_note") if isinstance(package, dict) else None,
        # This remains in the live, authorized run context only. Do not add it
        # to source lineage, run checkpoints, event payloads, or history.
        "investor_debate_thesis": investor_debate_thesis or None,
    }
    return merged_context


async def _canonicalize_pick_source_context(
    *,
    user_id: str,
    context: dict[str, Any] | None,
    requested_source: str | None = None,
) -> dict[str, Any]:
    """Resolve a browser source selector into server-authoritative provenance.

    Labels, kinds, relationship identifiers, and package content supplied by a
    browser are discarded. The selected source is resolved once at run start;
    the authorized package stays only in the live run context so a later
    revocation blocks new runs while an already-authorized worker can finish.
    """
    next_context = dict(context or {})
    candidate = str(requested_source or next_context.get("pick_source") or "default").strip()
    for key in (
        "pick_source",
        "pick_source_label",
        "pick_source_kind",
        "pick_source_snapshot",
        "_kai_authorized_pick_package",
        "advisor_thesis",
    ):
        next_context.pop(key, None)

    resolved = await RIAIAMService().resolve_investor_pick_source(user_id, candidate)
    if resolved is None:
        resolved = await RIAIAMService().resolve_investor_pick_source(user_id, "default")
    if resolved is None:  # Defensive: the canonical default is always available.
        raise HTTPException(status_code=503, detail="Market source resolution is unavailable.")

    source_id = str(resolved.get("id") or "default")
    source_kind = str(resolved.get("kind") or "default")
    source_label = str(resolved.get("label") or "Default list")
    resolved_snapshot = resolved.get("snapshot")
    source_snapshot = {
        key: value
        for key, value in (resolved_snapshot if isinstance(resolved_snapshot, dict) else {}).items()
        if key
        in {
            "source_id",
            "label",
            "kind",
            "relationship_id",
            "share_grant_id",
            "connection_scope_proposal_id",
            "artifact_id",
            "source_data_version",
            "source_manifest_revision",
        }
    }
    next_context.update(
        {
            "pick_source": source_id,
            "pick_source_label": source_label,
            "pick_source_kind": source_kind,
            # Bounded, server-derived lineage for public run state and the
            # terminal checkpoint. Never retain the authorized package here.
            "pick_source_snapshot": source_snapshot,
        }
    )
    package = resolved.get("package")
    if source_kind == "ria" and isinstance(package, dict):
        next_context["_kai_authorized_pick_package"] = package
        next_context["pick_source_snapshot"] = {
            **source_snapshot,
            "label": source_label,
        }
    return next_context


def _extract_summary_count(summary: dict[str, Any] | None) -> int:
    if not isinstance(summary, dict):
        return 0
    for key in ("attribute_count", "holdings_count", "item_count"):
        value = summary.get(key)
        if isinstance(value, bool) or value is None:
            continue
        if isinstance(value, int):
            return max(0, value)
        if isinstance(value, float):
            if value != value:
                continue
            return max(0, int(value))
        if isinstance(value, str):
            text = value.strip()
            if not text:
                continue
            try:
                return max(0, int(float(text)))
            except Exception:
                continue
    return 0


def _now_utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _safe_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        out = float(value)
        return out if math.isfinite(out) else None
    try:
        text = str(value).strip().replace(",", "")
        if not text:
            return None
        out = float(text)
        return out if math.isfinite(out) else None
    except Exception:
        return None


def _safe_int(value: Any) -> int | None:
    parsed = _safe_float(value)
    if parsed is None:
        return None
    return int(parsed)


def _is_cash_equivalent_context_row(row: dict[str, Any]) -> bool:
    symbol = str(row.get("symbol") or "").strip().upper()
    if symbol in {"CASH", "MMF", "SWEEP", "QACDS"}:
        return True
    name = str(row.get("name") or row.get("description") or "").strip().lower()
    asset_type = str(row.get("asset_type") or "").strip().lower()
    hints = ("cash", "money market", "sweep", "core position", "deposit")
    return any(hint in name for hint in hints) or any(hint in asset_type for hint in hints)


def _context_row_analyze_eligibility(row: dict[str, Any]) -> tuple[bool, str]:
    listing_status = str(row.get("security_listing_status") or "").strip().lower()
    symbol_kind = str(row.get("symbol_kind") or "").strip().lower()
    symbol = str(row.get("symbol") or "").strip().upper()
    is_sec_common_equity = bool(row.get("is_sec_common_equity_ticker"))
    is_cash_equivalent = bool(row.get("is_cash_equivalent")) or _is_cash_equivalent_context_row(row)

    if is_cash_equivalent or listing_status == "cash_or_sweep":
        return False, "excluded_cash"
    if symbol in _SUPPORTED_PUBLIC_ETFS or listing_status == "non_sec_common_equity":
        return True, "eligible_etf_or_fund"
    if (
        is_sec_common_equity
        or listing_status == "sec_common_equity"
        or symbol_kind == "us_common_equity_ticker"
    ):
        return True, "eligible_sec_common_equity"
    if _TICKER_SYMBOL_RE.match(symbol):
        return True, "eligible_listed_security"
    return False, "excluded_missing_equity_classification"


def _looks_non_equity_from_ticker_metadata(
    *,
    symbol: str,
    title: str,
    sector_primary: str,
    industry_primary: str,
    sic_description: str,
) -> tuple[bool, str]:
    if symbol in _SUPPORTED_PUBLIC_ETFS:
        return False, "eligible_etf_or_fund"

    combined = " ".join(
        [
            str(title or "").strip().lower(),
            str(sector_primary or "").strip().lower(),
            str(industry_primary or "").strip().lower(),
            str(sic_description or "").strip().lower(),
        ]
    )

    if any(term in combined for term in ("money market", "cash", "sweep")):
        return True, "excluded_cash"

    return False, "eligible_sec_common_equity"


def _resolve_symbol_eligibility(
    *,
    ticker: str,
    request_context: dict[str, Any],
) -> dict[str, Any]:
    symbol = str(ticker or "").strip().upper()
    if not symbol:
        return {
            "symbol_eligibility": False,
            "eligibility_reason": "excluded_missing_equity_classification",
            "eligibility_source": "request_symbol",
        }

    holdings = request_context.get("holdings")
    if isinstance(holdings, list):
        for row in holdings:
            if not isinstance(row, dict):
                continue
            row_symbol = str(row.get("symbol") or "").strip().upper()
            if row_symbol != symbol:
                continue
            eligible, reason = _context_row_analyze_eligibility(row)
            return {
                "symbol_eligibility": eligible,
                "eligibility_reason": reason,
                "eligibility_source": "portfolio",
            }

    if symbol in _SUPPORTED_PUBLIC_ETFS:
        return {
            "symbol_eligibility": True,
            "eligibility_reason": "eligible_etf_or_fund",
            "eligibility_source": "supported_etf_catalog",
        }

    symbol_master = get_symbol_master_service()
    metadata = symbol_master.get_ticker_metadata(symbol) or {}
    classification = symbol_master.classify(symbol)
    if not classification.tradable:
        return {
            "symbol_eligibility": False,
            "eligibility_reason": "excluded_missing_equity_classification",
            "eligibility_source": "ticker_master",
        }

    non_equity, reason = _looks_non_equity_from_ticker_metadata(
        symbol=symbol,
        title=str(metadata.get("title") or ""),
        sector_primary=str(metadata.get("sector_primary") or ""),
        industry_primary=str(metadata.get("industry_primary") or ""),
        sic_description=str(metadata.get("sic_description") or ""),
    )
    if non_equity:
        return {
            "symbol_eligibility": False,
            "eligibility_reason": reason,
            "eligibility_source": "ticker_master",
        }

    return {
        "symbol_eligibility": True,
        "eligibility_reason": "eligible_sec_common_equity",
        "eligibility_source": "ticker_master",
    }


def _build_canonical_portfolio_context(
    holdings: list[dict[str, Any]],
    *,
    target_ticker: str | None = None,
    extra_cash_value: float | None = None,
    receivables_value: float | None = None,
    explicit_allocation: Any = None,
) -> dict[str, Any]:
    cleaned = [row for row in holdings if isinstance(row, dict)]
    non_cash = [row for row in cleaned if not _is_cash_equivalent_context_row(row)]
    investable = [
        row
        for row in non_cash
        if _TICKER_SYMBOL_RE.match(str(row.get("symbol") or "").strip().upper())
        and _context_row_analyze_eligibility(row)[0]
    ]

    investable_symbols: list[str] = []
    for row in investable:
        symbol = str(row.get("symbol") or "").strip().upper()
        if symbol and symbol not in investable_symbols:
            investable_symbols.append(symbol)

    allocation = compute_canonical_asset_allocation(
        cleaned,
        cash_value=extra_cash_value,
        receivables_value=receivables_value,
        explicit_allocation=explicit_allocation,
    )
    total_value = allocation["total_value"] or sum(
        _safe_float(row.get("market_value")) or 0.0 for row in cleaned
    )
    cash_value = allocation["value_by_bucket"].get("cash", 0.0)
    losers = sum(
        1 for row in investable if (_safe_float(row.get("unrealized_gain_loss")) or 0.0) < 0
    )
    winners = sum(
        1 for row in investable if (_safe_float(row.get("unrealized_gain_loss")) or 0.0) > 0
    )
    estimated_annual_income = sum(
        _safe_float(row.get("estimated_annual_income")) or 0.0 for row in cleaned
    )

    sorted_rows = sorted(
        cleaned,
        key=lambda row: _safe_float(row.get("market_value")) or 0.0,
        reverse=True,
    )
    summary_rows = sorted_rows[:64]
    clean_target = str(target_ticker or "").strip().upper()
    if clean_target and not any(
        str(r.get("symbol") or r.get("ticker") or "").strip().upper() == clean_target
        for r in summary_rows
    ):
        for row in cleaned:
            if str(row.get("symbol") or row.get("ticker") or "").strip().upper() == clean_target:
                summary_rows.append(row)
                break

    return {
        "holdings_summary": summary_rows,
        "holdings_count": len(cleaned),
        "non_cash_holdings_count": len(non_cash),
        "investable_holdings_count": len(investable),
        "cash_positions_count": len(cleaned) - len(non_cash),
        "eligible_symbols": investable_symbols[:64],
        "cash_value": round(cash_value, 2),
        "total_value": round(total_value, 2),
        "asset_allocation": allocation,
        "asset_allocation_pct": allocation["pct_by_bucket"],
        "estimated_annual_income": round(estimated_annual_income, 2),
        "losers_count": losers,
        "winners_count": winners,
    }


def _reconcile_validated_portfolio_counts_and_allocation(
    *,
    full_user_context: dict[str, Any],
    request_context: dict[str, Any],
    request_holdings: list[dict[str, Any]],
    extra_cash_hint: float | None = None,
    receivables_hint: float | None = None,
) -> None:
    """Reconcile validated full-portfolio counts and asset-class weights against any 64-row sample."""
    portfolio_snapshot_dict = full_user_context.get("portfolio_snapshot")
    if not isinstance(portfolio_snapshot_dict, dict):
        portfolio_snapshot_dict = {
            "holdings_count": int(full_user_context.get("holdings_count") or 0),
            "non_cash_holdings_count": int(full_user_context.get("non_cash_holdings_count") or 0),
            "cash_positions_count": int(full_user_context.get("cash_positions_count") or 0),
        }
        full_user_context["portfolio_snapshot"] = portfolio_snapshot_dict

    sample_rows_count = len(request_holdings)
    sample_total_count = int(portfolio_snapshot_dict.get("holdings_count") or sample_rows_count)
    sample_non_cash_count = int(portfolio_snapshot_dict.get("non_cash_holdings_count") or 0)
    sample_cash_count = int(portfolio_snapshot_dict.get("cash_positions_count") or 0)
    requested_holdings_count = _safe_int(request_context.get("holdings_count"))

    request_debate_context = request_context.get("debate_context")
    validated_non_cash: int | None = None
    validated_total_holdings: int | None = None
    validated_cash_positions: int | None = None
    validated_equity_pct: float | None = None
    validated_fi_pct: float | None = None
    validated_real_assets_pct: float | None = None
    validated_cash_pct: float | None = None
    validated_other_pct: float | None = None
    validated_total_val: float | None = None
    validated_cash_val: float | None = None
    validated_real_asset_val: float | None = None
    if isinstance(request_debate_context, dict):
        full_user_context["debate_context"] = request_debate_context
        snapshot = request_debate_context.get("portfolio_snapshot")
        if isinstance(snapshot, dict):
            validated_non_cash = _safe_int(snapshot.get("non_cash_holdings_count"))
            validated_total_holdings = _safe_int(snapshot.get("holdings_count"))
            validated_cash_positions = _safe_int(snapshot.get("cash_positions_count"))
            validated_equity_pct = _safe_float(snapshot.get("equity_allocation_pct"))
            validated_fi_pct = _safe_float(snapshot.get("fixed_income_allocation_pct"))
            validated_real_assets_pct = _safe_float(snapshot.get("real_assets_allocation_pct"))
            validated_cash_pct = _safe_float(snapshot.get("cash_allocation_pct"))
            validated_other_pct = _safe_float(snapshot.get("other_allocation_pct"))
            validated_total_val = _safe_float(snapshot.get("total_value"))
            validated_cash_val = _safe_float(snapshot.get("cash_balance"))
            validated_real_asset_val = _safe_float(snapshot.get("real_asset_value"))

    for rich_key in (
        "account_summary",
        "asset_allocation",
        "income_summary",
        "realized_gain_loss",
        "quality_report_v2",
    ):
        value = request_context.get(rich_key)
        if isinstance(value, dict) or (rich_key == "asset_allocation" and isinstance(value, list)):
            full_user_context[rich_key] = value

    total_value_context = _safe_float(request_context.get("total_value"))
    if total_value_context is not None:
        full_user_context["total_value"] = total_value_context
    elif validated_total_val is not None and validated_total_val > 0:
        full_user_context["total_value"] = validated_total_val

    cash_balance_context = _safe_float(request_context.get("cash_balance"))
    if cash_balance_context is not None:
        full_user_context["cash_balance"] = cash_balance_context
    elif validated_cash_val is not None:
        full_user_context["cash_balance"] = validated_cash_val

    # Keep validated full-portfolio counts consistent across total, non-cash, cash, and sample.
    # request_context["holdings_count"] is cash-inclusive across the finance routes, so keep it
    # strictly as a floor on effective_total_count rather than inflating non-cash holdings.
    effective_non_cash_count = max(
        sample_non_cash_count,
        validated_non_cash if validated_non_cash is not None and validated_non_cash > 0 else 0,
    )
    effective_cash_count = max(
        sample_cash_count,
        validated_cash_positions
        if validated_cash_positions is not None and validated_cash_positions >= 0
        else 0,
    )
    effective_total_count = max(
        sample_total_count,
        validated_total_holdings
        if validated_total_holdings is not None and validated_total_holdings > 0
        else 0,
        requested_holdings_count
        if requested_holdings_count is not None and requested_holdings_count > 0
        else 0,
        effective_non_cash_count + effective_cash_count,
    )

    if effective_total_count > 0:
        full_user_context["holdings_count"] = effective_total_count
    portfolio_snapshot_dict["sample_holdings_count"] = sample_rows_count
    portfolio_snapshot_dict["holdings_count"] = effective_total_count
    portfolio_snapshot_dict["non_cash_holdings_count"] = effective_non_cash_count
    portfolio_snapshot_dict["cash_positions_count"] = effective_cash_count
    if full_user_context.get("total_value") is not None:
        portfolio_snapshot_dict["total_value"] = full_user_context["total_value"]
    if full_user_context.get("cash_balance") is not None:
        portfolio_snapshot_dict["cash_balance"] = full_user_context["cash_balance"]
        portfolio_snapshot_dict["cash_value"] = full_user_context["cash_balance"]

    is_truncated_sample = (
        effective_total_count > sample_total_count
        or effective_non_cash_count > sample_non_cash_count
    )
    if is_truncated_sample:
        explicit_full_alloc = None
        if request_context.get("asset_allocation") is not None:
            parsed_explicit = compute_canonical_asset_allocation(
                [],
                explicit_allocation=request_context.get("asset_allocation"),
            )
            if parsed_explicit["total_value"] > 0:
                explicit_full_alloc = parsed_explicit["pct_by_bucket"]

        if explicit_full_alloc is not None:
            full_user_context["portfolio_allocation"] = explicit_full_alloc
        elif any(
            pct is not None
            for pct in (
                validated_equity_pct,
                validated_fi_pct,
                validated_real_assets_pct,
                validated_cash_pct,
                validated_other_pct,
            )
        ):
            denom_total = _safe_float(full_user_context.get("total_value")) or validated_total_val
            eff_cash_val = (
                _safe_float(full_user_context.get("cash_balance"))
                if full_user_context.get("cash_balance") is not None
                else validated_cash_val
            )
            eq_pct = round(max(0.0, validated_equity_pct or 0.0), 2)
            fi_pct = round(max(0.0, validated_fi_pct or 0.0), 2)
            if validated_real_assets_pct is not None:
                ra_pct = round(max(0.0, validated_real_assets_pct), 2)
            elif denom_total and denom_total > 0 and validated_real_asset_val is not None:
                ra_pct = round(max(0.0, (validated_real_asset_val / denom_total) * 100.0), 2)
            else:
                ra_pct = 0.0
            if validated_cash_pct is not None:
                cash_pct = round(max(0.0, validated_cash_pct), 2)
            elif denom_total and denom_total > 0 and eff_cash_val is not None:
                cash_pct = round(max(0.0, (eff_cash_val / denom_total) * 100.0), 2)
            else:
                cash_pct = 0.0
            if validated_other_pct is not None:
                other_pct = round(max(0.0, validated_other_pct), 2)
            else:
                other_pct = round(max(0.0, 100.0 - eq_pct - fi_pct - ra_pct - cash_pct), 2)
            full_user_context["portfolio_allocation"] = {
                "equities": eq_pct,
                "cash": cash_pct,
                "fixed_income": fi_pct,
                "real_assets": ra_pct,
                "receivables": 0.0,
                "other": other_pct,
            }

    canonical_alloc_pct = full_user_context.get("portfolio_allocation")
    if not isinstance(canonical_alloc_pct, dict) or not any(
        (_safe_float(v) or 0.0) > 0 for v in canonical_alloc_pct.values()
    ):
        fallback_alloc = compute_canonical_asset_allocation(
            request_holdings,
            cash_value=cash_balance_context
            if cash_balance_context is not None
            else extra_cash_hint,
            receivables_value=receivables_hint,
            explicit_allocation=request_context.get("asset_allocation"),
        )
        if fallback_alloc["total_value"] > 0:
            full_user_context["portfolio_allocation"] = fallback_alloc["pct_by_bucket"]

    resolved_alloc_pct = (
        full_user_context.get("portfolio_allocation")
        if isinstance(full_user_context.get("portfolio_allocation"), dict)
        else {}
    )
    full_user_context["portfolio_facts"] = {
        "total_holdings_count": effective_total_count,
        "non_cash_holdings_count": effective_non_cash_count,
        "sample_holdings_count": sample_rows_count,
        "cash_positions_count": effective_cash_count,
        "total_value": full_user_context.get("total_value")
        or portfolio_snapshot_dict.get("total_value"),
        "cash_balance": full_user_context.get("cash_balance")
        if full_user_context.get("cash_balance") is not None
        else portfolio_snapshot_dict.get("cash_value"),
        "asset_allocation_pct": resolved_alloc_pct,
        "is_100_percent_equities": bool(
            (_safe_float(resolved_alloc_pct.get("equities")) or 0.0) >= 99.5
            and (_safe_float(resolved_alloc_pct.get("cash")) or 0.0) <= 0.1
            and (_safe_float(resolved_alloc_pct.get("fixed_income")) or 0.0) <= 0.1
            and (_safe_float(resolved_alloc_pct.get("real_assets")) or 0.0) <= 0.1
            and (_safe_float(resolved_alloc_pct.get("receivables")) or 0.0) <= 0.1
            and (_safe_float(resolved_alloc_pct.get("other")) or 0.0) <= 0.1
        ),
    }


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _pick_first_numeric(source: dict[str, Any] | None, keys: tuple[str, ...]) -> float | None:
    if not isinstance(source, dict):
        return None
    for key in keys:
        parsed = _safe_float(source.get(key))
        if parsed is not None:
            return parsed
    return None


def _derive_market_trend(sentiment_score: float | None, decision: str) -> tuple[str, float]:
    base_score = 5.0
    if sentiment_score is not None:
        base_score = _clamp((sentiment_score + 1.0) * 5.0, 0.0, 10.0)
    decision_bias = {
        "buy": 0.6,
        "hold": 0.0,
        "reduce": -0.6,
        "sell": -0.6,
    }.get((decision or "").strip().lower(), 0.0)
    score = _clamp(base_score + decision_bias, 0.0, 10.0)
    if score >= 6.4:
        label = "Bullish"
    elif score <= 3.6:
        label = "Bearish"
    else:
        label = "Neutral"
    return label, round(score, 2)


def _derive_fair_value(
    *,
    price_targets: dict[str, Any] | None,
    valuation_metrics: dict[str, Any] | None,
    valuation_recommendation: str,
    provider_snapshot: dict[str, Any] | None = None,
    price_target_consensus: dict[str, Any] | None = None,
) -> tuple[str, float | None, float | None]:
    current_price = _safe_float(provider_snapshot.get("last_price")) if provider_snapshot else None
    quote_currency = str((provider_snapshot or {}).get("currency") or "").strip().upper()
    target_currency = str((price_target_consensus or {}).get("currency") or "").strip().upper()
    if quote_currency and target_currency and quote_currency != target_currency:
        return "Unavailable", None, None
    target_price = _pick_first_numeric(
        price_targets,
        (
            "base_case",
            "base",
            "fair_value",
            "consensus",
            "target",
        ),
    )
    gap_pct: float | None = None
    if current_price and current_price > 0 and target_price is not None and target_price > 0:
        gap_pct = ((target_price - current_price) / current_price) * 100.0
        score = _clamp(5.0 + (gap_pct / 4.0), 0.0, 10.0)
    else:
        return "Unavailable", None, None

    val_rec = (
        str(valuation_recommendation or "").strip().lower().replace("-", "_").replace(" ", "_")
    )

    if val_rec in {"overvalued", "reduce", "sell", "bearish", "avoid"}:
        score = min(score, 3.6)
        label = "Overvalued"
    elif val_rec in {"hold", "fair", "fairly_valued", "neutral", "in_line"}:
        score = max(4.2, min(score, 5.8))
        label = "Fairly Valued"
    elif val_rec in {"undervalued", "buy", "strong_buy", "accumulate", "bullish"}:
        score = max(score, 6.4)
        label = "Undervalued"
    elif score >= 6.2:
        label = "Undervalued"
    elif score <= 3.8:
        label = "Overvalued"
    else:
        label = "Fairly Valued"
    return label, round(score, 2), (round(gap_pct, 2) if gap_pct is not None else None)


def _derive_company_strength_score(
    *,
    fundamental_confidence: float | None,
    valuation_confidence: float | None,
    debate_confidence: float,
    sentiment_score: float | None,
    fair_value_score: float,
    market_trend_score: float,
) -> float:
    fundamental_score = (
        _clamp(fundamental_confidence * 10.0, 0.0, 10.0)
        if fundamental_confidence is not None
        else 5.0
    )
    valuation_score = (
        _clamp(valuation_confidence * 10.0, 0.0, 10.0)
        if valuation_confidence is not None
        else fair_value_score
    )
    sentiment_component = (
        _clamp((sentiment_score + 1.0) * 5.0, 0.0, 10.0)
        if sentiment_score is not None
        else market_trend_score
    )
    debate_score = _clamp(debate_confidence * 10.0, 0.0, 10.0)
    blended = (
        (fundamental_score * 0.40)
        + (valuation_score * 0.20)
        + (sentiment_component * 0.20)
        + (debate_score * 0.20)
    )
    return round(_clamp(blended, 0.0, 10.0), 2)


def _derive_market_snapshot(
    *,
    valuation_metrics: dict[str, Any] | None,
    price_targets: dict[str, Any] | None,
    analysis_updated_at: str,
) -> dict[str, Any]:
    candidate_fields = (
        ("current_price", valuation_metrics, "valuation_metrics.current_price"),
        ("price", valuation_metrics, "valuation_metrics.price"),
        ("market_price", price_targets, "price_targets.market_price"),
        ("current_price", price_targets, "price_targets.current_price"),
        ("current", price_targets, "price_targets.current"),
    )
    for key, source, source_label in candidate_fields:
        if not isinstance(source, dict):
            continue
        parsed = _safe_float(source.get(key))
        if parsed is not None:
            return {
                "last_price": round(parsed, 4),
                "observed_at": analysis_updated_at,
                "source": source_label,
            }
    return {
        "last_price": None,
        "observed_at": analysis_updated_at,
        "source": "unavailable",
    }


def _validate_pkm_context_requirements(
    full_user_context: dict[str, Any],
) -> list[str]:
    missing: list[str] = []
    request_context = (
        full_user_context.get("request_context")
        if isinstance(full_user_context.get("request_context"), dict)
        else {}
    )

    request_holdings = request_context.get("holdings")
    canonical_holdings = full_user_context.get("holdings")
    holdings_summary = full_user_context.get("holdings_summary")
    holdings_count = _safe_int(full_user_context.get("holdings_count"))
    has_holdings = (
        (isinstance(request_holdings, list) and len(request_holdings) > 0)
        or (isinstance(canonical_holdings, list) and len(canonical_holdings) > 0)
        or (isinstance(holdings_summary, list) and len(holdings_summary) > 0)
        or (holdings_count is not None and holdings_count > 0)
    )
    if not has_holdings:
        missing.append("pkm_holdings")

    debate_context = request_context.get("debate_context")
    if not isinstance(debate_context, dict):
        debate_context = (
            full_user_context.get("debate_context")
            if isinstance(full_user_context.get("debate_context"), dict)
            else {}
        )
    if not isinstance(debate_context, dict):
        missing.append("pkm_debate_context")
        return missing

    portfolio_snapshot = debate_context.get("portfolio_snapshot")
    if not isinstance(portfolio_snapshot, dict):
        portfolio_snapshot = (
            full_user_context.get("portfolio_snapshot")
            if isinstance(full_user_context.get("portfolio_snapshot"), dict)
            else {}
        )
    if not isinstance(portfolio_snapshot, dict) or len(portfolio_snapshot) == 0:
        missing.append("pkm_portfolio_snapshot")

    coverage = debate_context.get("coverage")
    if not isinstance(coverage, dict) or len(coverage) == 0:
        missing.append("pkm_coverage")

    return missing


def _validate_renaissance_context_requirements(
    renaissance_context: dict[str, Any],
    renaissance_lookup_error: Exception | None,
) -> list[str]:
    missing: list[str] = []
    if renaissance_lookup_error is not None:
        missing.append("renaissance_context_lookup")
        return missing

    if not isinstance(renaissance_context, dict) or not renaissance_context:
        missing.append("renaissance_context_payload")
        return missing

    if "is_investable" not in renaissance_context:
        missing.append("renaissance_investable_flag")

    return missing


def _build_renaissance_comparison(renaissance_context: dict[str, Any]) -> dict[str, Any]:
    tier = renaissance_context.get("tier")
    is_investable = bool(renaissance_context.get("is_investable"))
    is_avoid = bool(renaissance_context.get("is_avoid"))
    recommendation_bias = renaissance_context.get("recommendation_bias")

    if is_avoid:
        status = "avoid"
        comparison_label = "Renaissance avoid"
    elif is_investable:
        status = "investable"
        comparison_label = f"Renaissance investable ({tier})" if tier else "Renaissance investable"
    elif renaissance_context.get("is_investable") is False:
        status = "outside_universe"
        comparison_label = "Outside Renaissance investable universe"
    else:
        status = "unknown"
        comparison_label = "Renaissance status unavailable"

    return {
        "status": status,
        "tier": tier,
        "is_investable": is_investable,
        "is_avoid": is_avoid,
        "comparison_label": comparison_label,
        "recommendation_bias": recommendation_bias,
    }


async def stream_agent_thinking(
    agent_name: str,
    ticker: str,
    prompt_context: str,
    request: Request,
    *,
    round_number: int,
    phase: str,
) -> AsyncGenerator[dict, None]:
    """
    Stream thinking tokens for an agent analysis.
    Yields agent_token events that the frontend can display in real-time.
    """
    logger.info("[Kai Stream] Starting stream_agent_thinking for %s", agent_name)
    token_count = 0
    stream_error_message: Optional[str] = None
    buffered_token_events: list[dict[str, Any]] = []
    stream_completed = False
    try:
        async for event in stream_gemini_response(
            prompt=f"""You are a {agent_name} analyst. Briefly think through your analysis approach for {ticker}.
            
Context: {prompt_context}

Think step by step in 2-3 sentences about what you'll analyze and why it matters.""",
            agent_name=agent_name.lower(),
        ):
            if event.get("type") == "token":
                token_count += 1
                logger.info(
                    "[Kai Stream] Token #%d for %s: %s...",
                    token_count,
                    agent_name,
                    event.get("text", "")[:30],
                )
                buffered_token_events.append(
                    {
                        "agent": agent_name.lower(),
                        "text": event.get("text", ""),
                        "type": "token",
                        "token_source": event.get("token_source", "response"),
                        "round": round_number,
                        "phase": phase,
                    }
                )
            elif event.get("type") == "error":
                stream_error_message = str(event.get("message") or "unknown stream error")
                logger.error(
                    "[Kai Stream] Gemini error for %s: %s", agent_name, stream_error_message
                )
            elif event.get("type") == "complete":
                stream_completed = True
                logger.info(
                    "[Kai Stream] Streaming complete for %s, total tokens: %d",
                    agent_name,
                    token_count,
                )

            # Check if client disconnected after each token
            if await request.is_disconnected():
                logger.info(
                    "[Kai Stream] Client disconnected during %s streaming, stopping...", agent_name
                )
                return

        if stream_completed and not stream_error_message:
            for token_payload in buffered_token_events:
                yield create_event("agent_token", token_payload)
                if await request.is_disconnected():
                    return

        if stream_error_message:
            fallback_text = (
                "Live commentary is temporarily unavailable. "
                "Continuing analysis so your recommendation still completes."
            )
            fallback_words = fallback_text.split()
            for idx, word in enumerate(fallback_words):
                token_text = f"{word} " if idx < len(fallback_words) - 1 else word
                yield create_event(
                    "agent_token",
                    {
                        "agent": agent_name.lower(),
                        "text": token_text,
                        "type": "token",
                        "token_source": "fallback",
                        "round": round_number,
                        "phase": phase,
                    },
                )
                if await request.is_disconnected():
                    return
                await asyncio.sleep(0.01)
    except Exception as e:
        logger.error("[Kai Stream] Streaming error for %s: %s", agent_name, e, exc_info=True)
        # Non-fatal - analysis will continue without streaming


# ============================================================================
# ADK STOCK COMMITTEE STREAM HELPERS
# ============================================================================


async def _load_stream_committee_dossier(
    ticker: str,
    *,
    user_id: str,
    consent_token: str,
    renaissance_context: Dict[str, Any],
) -> Dict[str, Any]:
    """Assemble shared cached filings, news, quotes, ratios, and peer quotes for the stream committee."""
    from api.routes.market_quotes import resolve_public_market_quote
    from hushh_mcp.one_adk.finance_market_tools import get_cached_stock_verdict

    async def _load_live_public_quote() -> dict[str, Any] | None:
        try:
            row = await resolve_public_market_quote(ticker, live=True)
            return dict(row) if isinstance(row, dict) else None
        except Exception:  # noqa: BLE001 - fall back cleanly to verdict bundle quote
            return None

    verdict_bundle, live_public_quote, shared_sec, shared_news = await asyncio.gather(
        get_cached_stock_verdict(ticker),
        _load_live_public_quote(),
        fetch_shared_sec_facts(
            ticker,
            user_id=user_id,
            consent_token=consent_token,
        ),
        fetch_shared_news(
            ticker,
            user_id=user_id,
            consent_token=consent_token,
        ),
    )
    raw_quote_candidate = verdict_bundle.get("quote") if isinstance(verdict_bundle, dict) else None
    raw_quote = dict(raw_quote_candidate) if isinstance(raw_quote_candidate, dict) else None
    # Keep analysis narrative aligned to the exact same live public quote shown on
    # Stocks list, Quick View, and Analysis header (N5 single-price parity).
    # Preserve non-price fundamentals from raw_quote, but ALWAYS pair price, change,
    # timestamp, source, currency, and market_state exclusively from the adopted quote.
    _PAIRED_QUOTE_OBSERVATION_KEYS = frozenset(
        {
            "price",
            "last_price",
            "change_percent",
            "change_percent_today",
            "change_pct",
            "as_of",
            "observed_at",
            "quoted_at",
            "fetched_at",
            "source",
            "currency",
            "market_state",
            "is_stale",
            "stale",
            "delayed",
        }
    )
    if isinstance(live_public_quote, dict):
        live_price_val = live_public_quote.get("price")
        if (
            isinstance(live_price_val, (int, float))
            and not isinstance(live_price_val, bool)
            and math.isfinite(live_price_val)
            and live_price_val > 0
        ):
            merged_quote = {
                key: value
                for key, value in (raw_quote or {}).items()
                if key not in _PAIRED_QUOTE_OBSERVATION_KEYS
            }
            merged_quote["ticker"] = ticker
            merged_price = round(float(live_price_val), 2)
            merged_quote["price"] = merged_price
            merged_quote["last_price"] = merged_price
            live_chg = live_public_quote.get("change_percent")
            if live_chg is None:
                live_chg = live_public_quote.get("change_pct")
            if (
                isinstance(live_chg, (int, float))
                and not isinstance(live_chg, bool)
                and math.isfinite(live_chg)
            ):
                rounded_chg = round(float(live_chg), 4)
                merged_quote["change_percent_today"] = rounded_chg
                merged_quote["change_pct"] = rounded_chg
            # Never treat fetch wall-clock (`fetched_at`) as a market observation timestamp.
            live_as_of = (
                live_public_quote.get("quoted_at")
                or live_public_quote.get("as_of")
                or live_public_quote.get("observed_at")
            )
            if live_as_of:
                merged_quote["as_of"] = str(live_as_of)[:40]
                merged_quote["observed_at"] = str(live_as_of)[:40]
            live_source = str(live_public_quote.get("source") or "").strip()
            if live_source:
                merged_quote["source"] = live_source
            if live_public_quote.get("currency"):
                merged_quote["currency"] = str(live_public_quote["currency"]).strip().upper()[:8]
            if live_public_quote.get("market_state"):
                merged_quote["market_state"] = (
                    str(live_public_quote["market_state"]).strip().lower()[:24]
                )
            merged_quote["is_stale"] = bool(live_public_quote.get("is_stale", False))
            raw_quote = merged_quote
    verdict_screening = (
        verdict_bundle.get("screening") if isinstance(verdict_bundle, dict) else None
    )
    merged_screening: Dict[str, Any] = {}
    if isinstance(verdict_screening, dict):
        merged_screening.update(verdict_screening)
    # Server-authorized RIA renaissance_context takes precedence over default screening.
    if isinstance(renaissance_context, dict):
        for key, value in renaissance_context.items():
            if value not in (None, "", []):
                merged_screening[key] = value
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
        list(merged_screening.get("sector_peers") or [])
        if isinstance(merged_screening.get("sector_peers"), list)
        else []
    )
    quote, peer_quotes = await asyncio.gather(
        enrich_quote_with_shared_company_facts(ticker, raw_quote),
        fetch_shared_peer_quotes(
            ticker,
            seed_peers=seed_peers,
            user_id=user_id,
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
        if sym == ticker and merged_screening:
            return dict(merged_screening)
        return None

    async def _peers_fetcher(sym: str) -> dict[str, dict[str, Any]]:
        if sym == ticker:
            return dict(peer_quotes)
        return {}

    dossier = await prepare_ticker_dossier(
        ticker,
        peers=list(peer_quotes.keys()),
        quote_fetcher=_quote_fetcher,
        sec_fetcher=_sec_fetcher,
        news_fetcher=_news_fetcher,
        screening_fetcher=_screening_fetcher,
        peers_fetcher=_peers_fetcher,
        use_dossier_cache=False,
    )
    return dict(dossier)


async def _await_with_cancel(
    coro: Any,
    *,
    check_disconnected: Callable[[], Any],
    timeout: float,
) -> tuple[Any, bool]:
    """Run an awaitable while polling for cooperative cancellation or client disconnect."""
    task = coro if isinstance(coro, asyncio.Task) else asyncio.create_task(coro)
    deadline = asyncio.get_running_loop().time() + max(0.1, float(timeout))
    try:
        while not task.done():
            if await check_disconnected():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
                return None, True
            remaining = deadline - asyncio.get_running_loop().time()
            if remaining <= 0:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
                raise asyncio.TimeoutError()
            await asyncio.wait({task}, timeout=min(0.1, remaining))
        return task.result(), False
    except BaseException:
        if not task.done():
            task.cancel()
            try:
                await task
            except BaseException:
                pass
        raise


def _insights_from_stream_committee(
    *,
    committee_payload: Dict[str, Any],
    dossier: Dict[str, Any],
) -> tuple[FundamentalInsight, SentimentInsight, ValuationInsight]:
    """Map ADK committee payload + dossier into typed streaming specialist insights."""
    pillars_by_desk: dict[str, dict[str, Any]] = {}
    for row in committee_payload.get("pillars") or []:
        if isinstance(row, dict):
            desk = str(row.get("specialist") or "").strip().lower()
            if desk:
                pillars_by_desk[desk] = row

    fund_p = pillars_by_desk.get("fundamental", {})
    sent_p = pillars_by_desk.get("sentiment", {})
    val_p = pillars_by_desk.get("valuation", {})

    raw_sec_facts = dossier.get("sec_facts")
    sec_facts: dict[str, Any] = raw_sec_facts if isinstance(raw_sec_facts, dict) else {}
    raw_quote = dossier.get("quote")
    quote: dict[str, Any] = raw_quote if isinstance(raw_quote, dict) else {}
    raw_peer_quotes = dossier.get("peer_quotes")
    peer_quotes: dict[str, Any] = raw_peer_quotes if isinstance(raw_peer_quotes, dict) else {}
    raw_news_items = dossier.get("news")
    news_items: list[Any] = raw_news_items if isinstance(raw_news_items, list) else []

    def _rec(pillar: dict[str, Any], round1_entry: dict[str, Any] | None = None) -> str:
        if str(pillar.get("status") or "").lower() == "unavailable":
            return "unavailable"
        if isinstance(round1_entry, dict):
            r1_stance = normalize_specialist_stance(round1_entry)
            if r1_stance is not None:
                return r1_stance.lower()
        raw = str(pillar.get("stance") or "").strip().lower()
        return raw if raw in {"buy", "hold", "reduce"} else "unavailable"

    def _conf(pillar: dict[str, Any]) -> float:
        val = pillar.get("confidence")
        return float(val) if isinstance(val, (int, float)) and not isinstance(val, bool) else 0.0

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
        recommendation=_rec(fund_p, r1_fund),
        analysis_degraded=fund_degraded,
    )

    sent_stance = _rec(sent_p, r1_sent)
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
    if "price" in val_metrics:
        val_metrics["current_price"] = val_metrics["price"]
    val_stance = _rec(val_p, r1_val)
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
    price_targets: dict[str, float] = {}
    target_price = quote.get("analyst_target_price")
    if (
        isinstance(target_price, (int, float))
        and not isinstance(target_price, bool)
        and target_price > 0
    ):
        price_targets["base_case"] = float(target_price)
    market_snapshot_raw = dict(quote) if quote else None
    if market_snapshot_raw:
        if "price" in market_snapshot_raw and "last_price" not in market_snapshot_raw:
            market_snapshot_raw["last_price"] = market_snapshot_raw["price"]
        if (
            "change_percent_today" in market_snapshot_raw
            and market_snapshot_raw.get("change_pct") is None
        ):
            market_snapshot_raw["change_pct"] = market_snapshot_raw["change_percent_today"]
        if not market_snapshot_raw.get("observed_at"):
            upstream_obs = market_snapshot_raw.get("as_of") or market_snapshot_raw.get("quoted_at")
            if upstream_obs:
                market_snapshot_raw["observed_at"] = str(upstream_obs)[:40]
    quote_source = str(quote.get("source") or "").strip() if quote else ""
    valuation = ValuationInsight(
        summary=str(r1_val.get("summary") or val_p.get("summary") or ""),
        valuation_metrics=val_metrics,
        peer_comparison={sym: dict(data) for sym, data in peer_quotes.items()},
        price_targets=price_targets,
        sources=[quote_source] if quote_source else [],
        confidence=_conf(val_p),
        recommendation=val_rec,
        market_snapshot=market_snapshot_raw,
        analysis_degraded=val_degraded,
    )
    return fundamental, sentiment, valuation


def _build_stage1_agent_complete_payload(
    *,
    desk: str,
    raw_desk: Dict[str, Any],
    dossier: Dict[str, Any],
) -> Dict[str, Any]:
    """Build a complete Stage-1 specialist payload preserving metrics, targets, and sources.

    Missing `recommendation` or `confidence` values are omitted rather than defaulted
    so live specialist cards never fabricate a synthetic "hold" or 65% score.
    """
    raw_sec_facts = dossier.get("sec_facts")
    sec_facts: dict[str, Any] = raw_sec_facts if isinstance(raw_sec_facts, dict) else {}
    raw_quote = dossier.get("quote")
    quote: dict[str, Any] = raw_quote if isinstance(raw_quote, dict) else {}
    raw_peer_quotes = dossier.get("peer_quotes")
    peer_quotes: dict[str, Any] = raw_peer_quotes if isinstance(raw_peer_quotes, dict) else {}
    raw_news_items = dossier.get("news")
    news_items: list[Any] = raw_news_items if isinstance(raw_news_items, list) else []

    summary = str(
        raw_desk.get("summary") or raw_desk.get("thesis") or raw_desk.get("rationale") or ""
    ).strip()[:600]

    raw_conf = _safe_float(raw_desk.get("confidence"))
    if raw_conf is not None and raw_conf > 1.0:
        raw_conf = raw_conf / 100.0
    valid_conf = raw_conf if raw_conf is not None and 0.0 <= raw_conf <= 1.0 else None

    stance = normalize_specialist_stance(raw_desk)
    stance_lower = stance.lower() if stance is not None else None

    payload: dict[str, Any] = {
        "agent": desk,
        "status": "available",
        "summary": summary,
        "analysis_degraded": False,
        "round": 1,
        "phase": "analysis",
    }
    if valid_conf is not None:
        payload["confidence"] = valid_conf

    if desk == "fundamental":
        if stance_lower in {"buy", "hold", "reduce"}:
            payload["recommendation"] = stance_lower
        raw_sources = raw_desk.get("sources")
        sources = (
            [str(s).strip() for s in raw_sources if str(s or "").strip()]
            if isinstance(raw_sources, list) and raw_sources
            else ([str(sec_facts.get("source") or "SEC EDGAR")] if sec_facts else [])
        )
        payload.update(
            {
                "key_metrics": dict(sec_facts.get("latest_10k") or {})
                if isinstance(sec_facts.get("latest_10k"), dict)
                else {},
                "quant_metrics": dict(raw_desk.get("quant_metrics") or {})
                if isinstance(raw_desk.get("quant_metrics"), dict)
                else {},
                "business_moat": str(raw_desk.get("business_moat") or ""),
                "financial_resilience": str(raw_desk.get("financial_resilience") or ""),
                "growth_efficiency": str(raw_desk.get("growth_efficiency") or ""),
                "bull_case": str(raw_desk.get("bull_case") or ""),
                "bear_case": str(raw_desk.get("bear_case") or ""),
                "sources": sources,
            }
        )
    elif desk == "sentiment":
        sent_rec = (
            "bullish"
            if stance_lower == "buy"
            else "bearish"
            if stance_lower == "reduce"
            else "neutral"
            if stance_lower == "hold"
            else None
        )
        if sent_rec is not None:
            payload["recommendation"] = sent_rec
        raw_sent_score = _safe_float(raw_desk.get("sentiment_score"))
        raw_catalysts = raw_desk.get("key_catalysts")
        catalysts = (
            [str(c) for c in raw_catalysts if str(c or "").strip()]
            if isinstance(raw_catalysts, list)
            else []
        )
        raw_sources = raw_desk.get("sources")
        sources = (
            [str(s).strip() for s in raw_sources if str(s or "").strip()]
            if isinstance(raw_sources, list) and raw_sources
            else sorted(
                {
                    str(item.get("source") or "").strip()
                    for item in news_items
                    if isinstance(item, dict) and str(item.get("source") or "").strip()
                }
            )
        )
        payload.update(
            {
                "sentiment_score": raw_sent_score if raw_sent_score is not None else 0.0,
                "key_catalysts": catalysts,
                "sources": sources,
            }
        )
    elif desk == "valuation":
        explicit_verdict = str(raw_desk.get("valuation_verdict") or "").strip().lower()
        val_rec = explicit_verdict or (
            "undervalued"
            if stance_lower == "buy"
            else "overvalued"
            if stance_lower == "reduce"
            else "fair"
            if stance_lower == "hold"
            else None
        )
        if val_rec is not None:
            payload["recommendation"] = val_rec
        val_metrics: dict[str, float] = {}
        for metric_key in ("price", "pe_ratio", "forward_pe", "pb_ratio", "market_cap"):
            raw_val = quote.get(metric_key)
            if isinstance(raw_val, (int, float)) and not isinstance(raw_val, bool):
                val_metrics[metric_key] = float(raw_val)
        if "price" in val_metrics:
            val_metrics["current_price"] = val_metrics["price"]
        price_targets: dict[str, float] = {}
        raw_pt = raw_desk.get("price_targets")
        if isinstance(raw_pt, dict):
            for k, v in raw_pt.items():
                fv = _safe_float(v)
                if fv is not None and fv > 0:
                    price_targets[str(k)] = fv
        target_price = quote.get("analyst_target_price")
        if (
            "base_case" not in price_targets
            and isinstance(target_price, (int, float))
            and not isinstance(target_price, bool)
            and target_price > 0
        ):
            price_targets["base_case"] = float(target_price)
        quote_source = str(quote.get("source") or "").strip() if quote else ""
        raw_sources = raw_desk.get("sources")
        sources = (
            [str(s).strip() for s in raw_sources if str(s or "").strip()]
            if isinstance(raw_sources, list) and raw_sources
            else ([quote_source] if quote_source else [])
        )
        payload.update(
            {
                "valuation_metrics": val_metrics,
                "peer_comparison": {sym: dict(data) for sym, data in peer_quotes.items()},
                "peer_ranking": raw_desk.get("peer_ranking")
                if isinstance(raw_desk.get("peer_ranking"), list)
                else [],
                "price_targets": price_targets,
                "sources": sources,
            }
        )
    return payload


# ============================================================================
# STREAMING GENERATOR
# ============================================================================


async def analyze_stream_generator(
    ticker: str,
    user_id: str,
    consent_token: str,
    risk_profile: str,
    context: Optional[Dict[str, Any]],
    request: Request,
) -> AsyncGenerator[dict, None]:
    """
    Generator for streaming Kai analysis via SSE.

    Yields events:
    - kai_thinking: Streaming tokens showing Kai's reasoning
    - agent_start: Agent begins analysis
    - agent_complete: Agent finished with insight
    - round_start: Debate round begins
    - debate_round: Each round of debate with agent statements
    - decision: Final decision card
    - error: Any errors
    """

    # Create disconnection event to signal DebateEngine when client disconnects
    disconnection_event = asyncio.Event()

    async def check_disconnected() -> bool:
        """Check if client disconnected and log for debugging."""
        is_disconnected = await request.is_disconnected()
        if is_disconnected:
            logger.info("[Kai Stream] Client disconnected, stopping processing...")
            disconnection_event.set()  # Signal DebateEngine to stop
        return is_disconnected

    logger.info("[Kai Stream] Starting analysis for %s - user %s", ticker, user_id)

    from hushh_mcp.services.market_provider_telemetry import (
        finish_provider_call_counts,
        start_provider_call_counts,
    )

    provider_calls_token = start_provider_call_counts()
    stream_token = _stream_ctx.set(CanonicalSSEStream("stock_analyze"))
    stream_ctx = _stream_ctx.get()
    stream_id = stream_ctx.stream_id if stream_ctx is not None else None
    loop = asyncio.get_running_loop()
    last_activity_at = loop.time()
    llm_calls_count = 0
    provider_calls_count = 0
    retry_counts: dict[str, int] = {"fundamental": 0, "sentiment": 0, "valuation": 0}
    pre_agent_thinking_enabled = _pre_agent_streaming_enabled()
    analysis_mode = "full_stream" if pre_agent_thinking_enabled else "lean_stream"
    symbol_eligibility = False
    eligibility_reason = "excluded_missing_equity_classification"
    eligibility_source = "request_symbol"

    def mark_stream_activity() -> None:
        nonlocal last_activity_at
        last_activity_at = loop.time()

    activity_token = _stream_activity_ctx.set(mark_stream_activity)

    def remaining_timeout() -> float:
        idle_seconds = loop.time() - last_activity_at
        remaining = STOCK_ANALYZE_TIMEOUT_SECONDS - idle_seconds
        if remaining <= 0:
            raise asyncio.TimeoutError(
                f"Analyze stream inactive for {STOCK_ANALYZE_TIMEOUT_SECONDS}s"
            )
        return remaining

    try:
        yield create_event(
            "start",
            {
                "phase": "analysis",
                "round": 1,
                "progress_pct": 1,
                "message": f"Starting Kai analysis stream for {ticker}.",
            },
        )
        yield create_event(
            "kai_thinking",
            {
                "phase": "analysis",
                "round": 1,
                "message": "Preparing PKM context and Renaissance universe signals...",
                "tokens": ["Connecting", "to", "context", "layers", "and", "screening", "data."],
            },
        )

        # The endpoint canonicalizes the selected source before invoking this
        # generator. Keep the package snapshot out of the general request
        # context (and therefore out of prompts/logs); it is only consumed by
        # the narrow Renaissance merge below.
        request_context: Dict[str, Any] = dict(context) if isinstance(context, dict) else {}
        authorized_pick_package = request_context.pop("_kai_authorized_pick_package", None)
        eligibility = _resolve_symbol_eligibility(ticker=ticker, request_context=request_context)
        symbol_eligibility = bool(eligibility.get("symbol_eligibility"))
        eligibility_reason = str(
            eligibility.get("eligibility_reason") or "excluded_missing_equity_classification"
        )
        eligibility_source = str(eligibility.get("eligibility_source") or "request_symbol")
        if not symbol_eligibility:
            yield create_event(
                "error",
                {
                    "code": "ANALYZE_NOT_ELIGIBLE_FOR_ALPHAAGENTS",
                    "message": (
                        "Selected symbol is not eligible for equity-only AlphaAgents analysis. "
                        "Choose an SEC common equity holding."
                    ),
                    "ticker": ticker,
                    "symbol_eligibility": symbol_eligibility,
                    "eligibility_reason": eligibility_reason,
                    "eligibility_source": eligibility_source,
                },
                terminal=True,
            )
            return
        if not is_gemini_ready():
            yield create_event(
                "warning",
                {
                    "phase": "analysis",
                    "round": 1,
                    "code": "LLM_STREAM_UNAVAILABLE",
                    "retryable": False,
                    "message": get_gemini_unavailable_reason()
                    or "Gemini streaming unavailable. Continuing with deterministic fallback.",
                },
            )

        # =========================================================================
        # 1. FETCH FULL CONTEXT (The Omniscient Backend)
        # =========================================================================

        # A + B. Pull Renaissance + PKM context in parallel.
        renaissance_service = get_renaissance_service()
        pkm_service = get_pkm_service()
        context_results = await asyncio.wait_for(
            asyncio.gather(
                renaissance_service.get_analysis_context(ticker),
                pkm_service.get_index_v2(user_id),
                return_exceptions=True,
            ),
            timeout=remaining_timeout(),
        )
        renaissance_result, wm_result = context_results

        renaissance_lookup_error: Exception | None = (
            renaissance_result if isinstance(renaissance_result, Exception) else None
        )
        if renaissance_lookup_error is not None:
            logger.warning(
                "[Kai Stream] Renaissance context lookup failed for %s: %s",
                ticker,
                renaissance_lookup_error,
            )
            renaissance_context: Dict[str, Any] = {}
        else:
            renaissance_context = renaissance_result if isinstance(renaissance_result, dict) else {}

        if isinstance(wm_result, Exception):
            logger.warning("[Kai Stream] PKM fetch failed for %s: %s", user_id, wm_result)
            wm_index = None
        else:
            wm_index = wm_result

        request_pick_source = str(request_context.get("pick_source") or "").strip() or None
        if request_pick_source:
            renaissance_context = await _merge_ria_pick_package_context(
                ticker=ticker,
                pick_source=request_pick_source,
                pick_source_label=str(request_context.get("pick_source_label") or "").strip()
                or None,
                pick_source_snapshot=(
                    request_context.get("pick_source_snapshot")
                    if isinstance(request_context.get("pick_source_snapshot"), dict)
                    else None
                ),
                pick_package=(
                    authorized_pick_package if isinstance(authorized_pick_package, dict) else None
                ),
                renaissance_context=renaissance_context,
            )

        full_user_context: Dict[str, Any] = {
            "risk_profile": risk_profile,
            "risk_tolerance": risk_profile,
            "holdings_summary": [],
            "holdings_count": 0,
            "goals": [],
            "learned_attributes": [],
            "preferences": {},
            "user_name": request_context.get("name")
            or request_context.get("display_name")
            or request_context.get("user_name")
            or "Investor",
            "request_context": request_context,
            # These values came from the server resolver, not the browser.
            "pick_source": request_pick_source,
            "pick_source_label": str(request_context.get("pick_source_label") or "").strip()
            or None,
            "pick_source_kind": str(request_context.get("pick_source_kind") or "").strip() or None,
            "pick_source_snapshot": (
                request_context.get("pick_source_snapshot")
                if isinstance(request_context.get("pick_source_snapshot"), dict)
                else None
            ),
        }

        request_holdings = request_context.get("holdings")
        extra_cash_hint = _safe_float(request_context.get("cash_balance"))
        if extra_cash_hint is None and isinstance(request_context.get("account_summary"), dict):
            extra_cash_hint = _safe_float(request_context["account_summary"].get("cash_balance"))
        receivables_hint = _safe_float(request_context.get("receivables_value"))
        if isinstance(request_holdings, list):
            canonical_portfolio_context = _build_canonical_portfolio_context(
                request_holdings,
                target_ticker=ticker,
                extra_cash_value=extra_cash_hint,
                receivables_value=receivables_hint,
                explicit_allocation=request_context.get("asset_allocation"),
            )
            full_user_context["holdings_summary"] = canonical_portfolio_context["holdings_summary"]
            full_user_context["holdings_count"] = canonical_portfolio_context["holdings_count"]
            full_user_context["portfolio_allocation"] = canonical_portfolio_context[
                "asset_allocation_pct"
            ]
            full_user_context["portfolio_snapshot"] = {
                "holdings_count": canonical_portfolio_context["holdings_count"],
                "non_cash_holdings_count": canonical_portfolio_context["non_cash_holdings_count"],
                "investable_holdings_count": canonical_portfolio_context[
                    "investable_holdings_count"
                ],
                "cash_positions_count": canonical_portfolio_context["cash_positions_count"],
                "cash_value": canonical_portfolio_context["cash_value"],
                "cash_balance": canonical_portfolio_context["cash_value"],
                "total_value": canonical_portfolio_context["total_value"],
                "estimated_annual_income": canonical_portfolio_context["estimated_annual_income"],
                "losers_count": canonical_portfolio_context["losers_count"],
                "winners_count": canonical_portfolio_context["winners_count"],
            }
            full_user_context["eligible_symbols"] = canonical_portfolio_context["eligible_symbols"]

        _reconcile_validated_portfolio_counts_and_allocation(
            full_user_context=full_user_context,
            request_context=request_context,
            request_holdings=request_holdings if isinstance(request_holdings, list) else [],
            extra_cash_hint=extra_cash_hint,
            receivables_hint=receivables_hint,
        )

        if wm_index and wm_index.domain_summaries:
            # Extract Financial Context
            fin_summary = wm_index.domain_summaries.get("financial", {})
            summary_holdings_count = _extract_summary_count(
                fin_summary if isinstance(fin_summary, dict) else {}
            )
            if int(full_user_context.get("holdings_count") or 0) <= 0:
                full_user_context["holdings_count"] = max(
                    int(full_user_context.get("holdings_count") or 0),
                    summary_holdings_count,
                )

            requested_allocation = request_context.get("asset_allocation")
            if isinstance(full_user_context.get("portfolio_allocation"), dict) and any(
                (_safe_float(v) or 0.0) > 0
                for v in full_user_context["portfolio_allocation"].values()
            ):
                pass
            elif isinstance(requested_allocation, dict):
                full_user_context["portfolio_allocation"] = requested_allocation
            else:
                full_user_context["portfolio_allocation"] = {
                    "equities": fin_summary.get("equities_pct", 0),
                    "cash": fin_summary.get("cash_pct", 0),
                    "fixed_income": fin_summary.get("bonds_pct", 0),
                }
            if isinstance(full_user_context.get("portfolio_facts"), dict):
                full_user_context["portfolio_facts"]["total_holdings_count"] = max(
                    int(full_user_context["portfolio_facts"].get("total_holdings_count") or 0),
                    int(full_user_context.get("holdings_count") or 0),
                )
                full_user_context["portfolio_facts"]["asset_allocation_pct"] = full_user_context[
                    "portfolio_allocation"
                ]
            full_user_context["financial_summary"] = fin_summary

            # Extract financial profile summary flags (stored from onboarding preferences flow)
            financial_profile_summary = {
                "profile_completed": fin_summary.get("profile_completed"),
                "risk_profile": fin_summary.get("risk_profile"),
                "risk_score": fin_summary.get("risk_score"),
                "has_investment_horizon": fin_summary.get("has_investment_horizon"),
                "has_drawdown_response": fin_summary.get("has_drawdown_response"),
                "has_volatility_preference": fin_summary.get("has_volatility_preference"),
            }
            full_user_context["financial_profile_summary"] = {
                key: value
                for key, value in financial_profile_summary.items()
                if value not in (None, "")
            }

            # Extract Learned Attributes (across all domains)
            # In a real implementation, we might filter for relevant ones
            # For now, we pass the raw domain summaries
            full_user_context["domain_summaries"] = wm_index.domain_summaries

        # Merge frontend-provided preference hints (decrypted client-side context where available).
        preference_container = {}
        if isinstance(request_context.get("preferences"), dict):
            preference_container.update(request_context.get("preferences", {}))
        if isinstance(request_context.get("financial_profile"), dict):
            profile = request_context.get("financial_profile", {})
            preference_container.update(
                {
                    "investment_horizon": profile.get("investment_horizon"),
                    "investment_style": profile.get("investment_style"),
                    "risk_profile": profile.get("risk_profile"),
                }
            )
        if "investment_horizon" in request_context:
            preference_container["investment_horizon"] = request_context.get("investment_horizon")
        if "investment_style" in request_context:
            preference_container["investment_style"] = request_context.get("investment_style")
        full_user_context["preferences"] = {
            key: value for key, value in preference_container.items() if value not in (None, "")
        }
        resolved_risk_tolerance, resolved_persona_label = _resolve_effective_risk_profile(
            preferences=full_user_context["preferences"],
            financial_profile_summary=full_user_context.get("financial_profile_summary"),
            request_context=request_context,
            portfolio_allocation=full_user_context.get("portfolio_allocation"),
            request_risk_profile=risk_profile,
            existing_risk_profile=full_user_context.get("risk_profile"),
        )
        full_user_context["risk_profile"] = resolved_risk_tolerance
        full_user_context["risk_tolerance"] = resolved_risk_tolerance
        full_user_context["investor_persona_label"] = resolved_persona_label
        if isinstance(full_user_context.get("portfolio_facts"), dict):
            full_user_context["portfolio_facts"]["investor_persona"] = resolved_persona_label

        pkm_missing = _validate_pkm_context_requirements(full_user_context)
        renaissance_missing = _validate_renaissance_context_requirements(
            renaissance_context,
            renaissance_lookup_error,
        )
        require_portfolio_context = bool(request_context.get("require_portfolio_context"))
        is_cold_start_public_only = "pkm_holdings" in pkm_missing and not require_portfolio_context
        enforced_pkm_missing = [] if is_cold_start_public_only else pkm_missing
        missing_requirements = sorted(set(enforced_pkm_missing + renaissance_missing))
        context_integrity = {
            "pkm_context_present": not bool(pkm_missing),
            "renaissance_context_present": not bool(renaissance_missing),
            "personalization_tier": (
                "public_only" if is_cold_start_public_only else "portfolio_personalized"
            ),
            "missing_pkm_signals": pkm_missing,
            "missing_requirements": missing_requirements,
        }
        if missing_requirements:
            yield create_event(
                "error",
                {
                    "code": "ANALYZE_CONTEXT_REQUIRED",
                    "message": (
                        "Analysis requires both PKM portfolio context "
                        "and Renaissance screening context."
                    ),
                    "ticker": ticker,
                    "missing_requirements": missing_requirements,
                    "context_integrity": context_integrity,
                },
                terminal=True,
            )
            return
        renaissance_comparison = _build_renaissance_comparison(renaissance_context)

        # Yield thinking event about context retrieval
        yield create_event(
            "kai_thinking",
            {
                "text": f"Analyzing {ticker} with {renaissance_context.get('tier', 'Standard')} Tier context...",
                "phase": "analysis",
                "round": 1,
            },
        )

        # =========================================================================
        # 2. INITIALIZE ENGINE WITH INJECTED DATA
        # =========================================================================

        # Use resolved_risk_tolerance (respecting inferred Growth-oriented persona when prefs are unset)
        normalized_risk_profile = normalize_risk_profile(resolved_risk_tolerance)

        debate_engine = DebateEngine(
            risk_profile=normalized_risk_profile,
            disconnection_event=disconnection_event,
            user_context=full_user_context,
            renaissance_context=renaissance_context,
            user_id=user_id,
            consent_token=consent_token,
        )

        # =========================================================================
        # 3. ADK ALPHAAGENTS STOCK COMMITTEE (Streaming with Cancel & Resume)
        # =========================================================================

        degraded_agents: list[str] = []

        # Kai thinking - orchestration reasoning
        yield create_event(
            "kai_thinking",
            {
                "phase": "analysis",
                "round": 1,
                "message": f"Checking company health, recent news, and fair value for {ticker}...",
                "tokens": [
                    "Checking",
                    "company",
                    "health,",
                    "recent",
                    "news,",
                    "and",
                    "fair",
                    "value.",
                ],
            },
        )
        if await check_disconnected():
            return

        yield create_event(
            "kai_thinking",
            {
                "phase": "analysis",
                "round": 1,
                "message": "Loading shared cached SEC filings, recent news, ratios, and peer quotes...",
                "tokens": [
                    "Fundamental:",
                    "SEC",
                    "filings,",
                    "financial",
                    "ratios.",
                    "Sentiment:",
                    "news,",
                    "catalysts.",
                    "Valuation:",
                    "multiples,",
                    "peer",
                    "quotes.",
                ],
            },
        )

        # Emit agent starts before the concurrent provider work begins so the stream
        # contract still reflects real analysis start, not work that already completed.
        yield create_event(
            "agent_start",
            {
                "agent": "fundamental",
                "agent_name": "Fundamental Agent",
                "color": "#3b82f6",
                "message": f"Analyzing SEC filings for {ticker}...",
                "round": 1,
                "phase": "analysis",
            },
        )
        yield create_event(
            "agent_start",
            {
                "agent": "sentiment",
                "agent_name": "Sentiment Agent",
                "color": "#8b5cf6",
                "message": f"Analyzing market sentiment for {ticker}...",
                "round": 1,
                "phase": "analysis",
            },
        )
        yield create_event(
            "agent_start",
            {
                "agent": "valuation",
                "agent_name": "Valuation Agent",
                "color": "#10b981",
                "message": f"Calculating valuation metrics for {ticker}...",
                "round": 1,
                "phase": "analysis",
            },
        )

        provider_calls_count += 3
        dossier, canceled_during_load = await _await_with_cancel(
            _load_stream_committee_dossier(
                ticker,
                user_id=user_id,
                consent_token=consent_token,
                renaissance_context=renaissance_context,
            ),
            check_disconnected=check_disconnected,
            timeout=remaining_timeout(),
        )
        if canceled_during_load or dossier is None:
            return

        # Reprice the target holding(s) against the live dossier quote so neither the
        # committee specialists nor the chair ever argue from stale statement P&L (N3).
        live_quote_for_target = dossier.get("quote") if isinstance(dossier, dict) else None
        if isinstance(live_quote_for_target, dict) and live_quote_for_target.get("price"):
            raw_holdings_source = (
                request_holdings
                if isinstance(request_holdings, list) and request_holdings
                else full_user_context.get("holdings_summary")
            )
            all_holdings_for_target: list[dict[str, Any]] = (
                [row for row in raw_holdings_source if isinstance(row, dict)]
                if isinstance(raw_holdings_source, list)
                else []
            )
            target_live_pos = build_target_holding_live_position(
                ticker, all_holdings_for_target, live_quote_for_target
            )
            if target_live_pos is not None:
                full_user_context["target_holding_live_position"] = target_live_pos
            existing_summary = full_user_context.get("holdings_summary")
            if isinstance(existing_summary, list):
                full_user_context["holdings_summary"] = [
                    (
                        apply_live_quote_to_holding(row, live_quote_for_target)
                        if isinstance(row, dict)
                        and str(row.get("symbol") or row.get("ticker") or "").strip().upper()
                        == ticker
                        else row
                    )
                    for row in existing_summary
                ]
            debate_engine.user_context = full_user_context

        evidence = assess_committee_evidence(dossier)
        available_desks = [d for d in ALL_SPECIALIST_DESKS if evidence[d]["available"]]
        unavailable_desks = [d for d in ALL_SPECIALIST_DESKS if not evidence[d]["available"]]
        if len(available_desks) < 2:
            for desk in unavailable_desks:
                degraded_agents.append(desk)
                yield create_event(
                    "agent_complete",
                    {
                        "agent": desk,
                        "status": "unavailable",
                        "summary": evidence[desk]["reason"],
                        "recommendation": "unavailable",
                        "confidence": 0.0,
                        "analysis_degraded": True,
                        "round": 1,
                        "phase": "analysis",
                    },
                )
            yield create_event(
                "error",
                {
                    "code": "COMMITTEE_INSUFFICIENT_EVIDENCE",
                    "message": (
                        f"Cannot complete stock committee debate for {ticker}: "
                        f"insufficient verified evidence ({', '.join(unavailable_desks)} unavailable)."
                    ),
                    "ticker": ticker,
                    "available_specialists": available_desks,
                    "unavailable_specialists": unavailable_desks,
                    "evidence_status": evidence,
                    "retryable": True,
                },
                terminal=True,
            )
            return

        llm_calls_count += len(available_desks) + 1
        streamed_stage1_desks: set[str] = set()
        try:
            advisor_thesis_input = (
                renaissance_context.get("advisor_thesis")
                if isinstance(renaissance_context, dict)
                and isinstance(renaissance_context.get("advisor_thesis"), dict)
                else None
            )
            stage_queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()

            async def _on_stage_event(ev: dict[str, Any]) -> None:
                await stage_queue.put(ev)

            committee_task = asyncio.create_task(
                debate_engine.run_adk_committee_debate(
                    ticker=ticker,
                    owner_id=user_id,
                    session_id=f"kai-stream:{stream_id or user_id}",
                    dossier=dossier,
                    user_context=full_user_context,
                    advisor_thesis=advisor_thesis_input,
                    on_stage_event=_on_stage_event,
                )
            )
            committee_task.add_done_callback(lambda _t: stage_queue.put_nowait(None))

            while True:
                if await check_disconnected():
                    committee_task.cancel()
                    try:
                        await committee_task
                    except BaseException:
                        pass
                    return
                if remaining_timeout() <= 0:
                    committee_task.cancel()
                    try:
                        await committee_task
                    except BaseException:
                        pass
                    raise asyncio.TimeoutError()
                try:
                    stage_ev = await asyncio.wait_for(
                        stage_queue.get(),
                        timeout=min(0.35, max(0.05, remaining_timeout())),
                    )
                except asyncio.TimeoutError:
                    if committee_task.done():
                        break
                    continue
                if stage_ev is None:
                    break
                if stage_ev.get("kind") == "stage1_complete":
                    desk = str(stage_ev.get("desk") or "").strip().lower()
                    raw_desk = stage_ev.get("payload")
                    if (
                        desk in {"fundamental", "sentiment", "valuation"}
                        and desk not in streamed_stage1_desks
                        and isinstance(raw_desk, dict)
                    ):
                        streamed_stage1_desks.add(desk)
                        yield create_event(
                            "agent_complete",
                            _build_stage1_agent_complete_payload(
                                desk=desk,
                                raw_desk=raw_desk,
                                dossier=dossier,
                            ),
                        )

            committee_outcome, canceled_during_committee = await _await_with_cancel(
                committee_task,
                check_disconnected=check_disconnected,
                timeout=remaining_timeout(),
            )
        except RealtimeDataUnavailable as committee_err:
            detail_text = str(getattr(committee_err, "detail", "") or committee_err)
            err_code = (
                "COMMITTEE_INSUFFICIENT_EVIDENCE"
                if "insufficient" in detail_text.lower()
                else "COMMITTEE_UNAVAILABLE"
            )
            yield create_event(
                "error",
                {
                    "code": err_code,
                    "message": detail_text
                    or f"Stock committee analysis for {ticker} is temporarily unavailable.",
                    "ticker": ticker,
                    "dependency": getattr(committee_err, "source", "stock_committee"),
                    "available_specialists": available_desks,
                    "unavailable_specialists": unavailable_desks,
                    "evidence_status": evidence,
                    "retryable": True,
                },
                terminal=True,
            )
            return

        if canceled_during_committee or committee_outcome is None:
            return

        debate_result, committee_payload = committee_outcome
        fundamental_insight, sentiment_insight, valuation_insight = _insights_from_stream_committee(
            committee_payload=committee_payload,
            dossier=dossier,
        )
        for unavailable_desk in committee_payload.get("unavailable_specialists") or []:
            if unavailable_desk not in degraded_agents:
                degraded_agents.append(str(unavailable_desk))

        # Emit per-specialist Round-1 completion events in canonical order for any desk not already
        # streamed live during Stage 1, preserving an exact 3-event Round-1 contract.
        if "fundamental" not in streamed_stage1_desks:
            yield create_event(
                "agent_complete",
                {
                    "agent": "fundamental",
                    "status": "unavailable"
                    if fundamental_insight.analysis_degraded
                    else "available",
                    "summary": fundamental_insight.summary,
                    "recommendation": fundamental_insight.recommendation,
                    "confidence": fundamental_insight.confidence,
                    "key_metrics": fundamental_insight.key_metrics,
                    "quant_metrics": fundamental_insight.quant_metrics,
                    "business_moat": fundamental_insight.business_moat,
                    "financial_resilience": fundamental_insight.financial_resilience,
                    "growth_efficiency": fundamental_insight.growth_efficiency,
                    "bull_case": fundamental_insight.bull_case,
                    "bear_case": fundamental_insight.bear_case,
                    "sources": fundamental_insight.sources,
                    "analysis_degraded": fundamental_insight.analysis_degraded,
                    "round": 1,
                    "phase": "analysis",
                },
            )
        if "sentiment" not in streamed_stage1_desks:
            yield create_event(
                "agent_complete",
                {
                    "agent": "sentiment",
                    "status": "unavailable" if sentiment_insight.analysis_degraded else "available",
                    "summary": sentiment_insight.summary,
                    "recommendation": sentiment_insight.recommendation,
                    "confidence": sentiment_insight.confidence,
                    "sentiment_score": sentiment_insight.sentiment_score,
                    "key_catalysts": sentiment_insight.key_catalysts,
                    "sources": sentiment_insight.sources,
                    "analysis_degraded": sentiment_insight.analysis_degraded,
                    "round": 1,
                    "phase": "analysis",
                },
            )
        if "valuation" not in streamed_stage1_desks:
            yield create_event(
                "agent_complete",
                {
                    "agent": "valuation",
                    "status": "unavailable" if valuation_insight.analysis_degraded else "available",
                    "summary": valuation_insight.summary,
                    "recommendation": valuation_insight.recommendation,
                    "confidence": valuation_insight.confidence,
                    "valuation_metrics": valuation_insight.valuation_metrics,
                    "peer_comparison": valuation_insight.peer_comparison,
                    "peer_ranking": valuation_insight.peer_ranking,
                    "price_targets": valuation_insight.price_targets,
                    "sources": valuation_insight.sources,
                    "analysis_degraded": valuation_insight.analysis_degraded,
                    "round": 1,
                    "phase": "analysis",
                },
            )

        if await check_disconnected():
            return

        # =====================================================================
        # PHASE 2: Committee Consensus & Debate Progress Events
        # =====================================================================
        rounds_executed = int(committee_payload.get("rounds_executed") or 1)
        short_circuited = bool(committee_payload.get("short_circuited_round2"))
        debate_highlights: list[dict[str, Any]] = []

        yield create_event(
            "kai_thinking",
            {
                "phase": "round1",
                "round": 1,
                "message": "Combining company health, recent news, and valuation into a plain-English verdict...",
                "tokens": [
                    "Weighing",
                    "research",
                    "checks",
                    "under",
                    resolved_persona_label.lower(),
                    "profile.",
                ],
            },
        )
        yield create_event(
            "round_start",
            {
                "round": 1,
                "phase": "round1",
                "message": "Initial research checks complete.",
            },
        )
        round1_statements = (
            dict(debate_result.rounds[0].agent_statements)
            if debate_result.rounds
            else {
                "fundamental": fundamental_insight.summary,
                "sentiment": sentiment_insight.summary,
                "valuation": valuation_insight.summary,
            }
        )
        yield create_event(
            "debate_round",
            {
                "round": 1,
                "phase": "round1",
                "agent_statements": round1_statements,
                "short_circuited_round2": short_circuited,
            },
        )

        if rounds_executed >= 2:
            raw_r2 = committee_payload.get("round2_rebuttals")
            r2_map: dict[str, Any] = raw_r2 if isinstance(raw_r2, dict) else {}
            raw_r1 = committee_payload.get("round1")
            r1_map: dict[str, Any] = raw_r1 if isinstance(raw_r1, dict) else {}
            pillars_by_desk: dict[str, dict[str, Any]] = {
                str(row.get("specialist") or "").strip().lower(): row
                for row in (committee_payload.get("pillars") or [])
                if isinstance(row, dict) and str(row.get("specialist") or "").strip()
            }
            desk_insights: dict[str, Any] = {
                "fundamental": fundamental_insight,
                "sentiment": sentiment_insight,
                "valuation": valuation_insight,
            }

            def _finite_confidence(raw: Any) -> float | None:
                if isinstance(raw, bool) or not isinstance(raw, (int, float)):
                    return None
                parsed = float(raw)
                if not math.isfinite(parsed):
                    return None
                if 1.0 < parsed <= 100.0:
                    parsed = parsed / 100.0
                return max(0.0, min(1.0, parsed))

            agent_meta = {
                "fundamental": ("Fundamental Agent", "#3b82f6"),
                "sentiment": ("Sentiment Agent", "#8b5cf6"),
                "valuation": ("Valuation Agent", "#10b981"),
            }
            yield create_event(
                "round_start",
                {
                    "round": 2,
                    "phase": "debate",
                    "message": "Double-checking valuation and key risks...",
                },
            )
            round2_statements: dict[str, str] = {}
            for desk in ("fundamental", "sentiment", "valuation"):
                reb = r2_map.get(desk)
                if not isinstance(reb, dict):
                    continue
                reb_text = str(reb.get("statement") or reb.get("summary") or "").strip()
                if not reb_text:
                    continue
                round2_statements[desk] = reb_text
                desk_name, desk_color = agent_meta[desk]
                yield create_event(
                    "agent_start",
                    {
                        "agent": desk,
                        "agent_name": desk_name,
                        "color": desk_color,
                        "message": f"{desk_name} challenging peer assumptions for {ticker}...",
                        "round": 2,
                        "phase": "debate",
                    },
                )
                r1_entry = r1_map.get(desk)
                r1_dict: dict[str, Any] = r1_entry if isinstance(r1_entry, dict) else {}
                pillar = pillars_by_desk.get(desk, {})
                insight = desk_insights[desk]

                resolved_rec = (
                    normalize_specialist_stance(reb.get("updated_recommendation"))
                    or normalize_specialist_stance(r1_dict)
                    or normalize_specialist_stance(pillar.get("stance"))
                    or normalize_specialist_stance(getattr(insight, "recommendation", None))
                )
                reb_rec = resolved_rec.lower() if resolved_rec else None

                reb_conf = _finite_confidence(reb.get("updated_confidence"))
                if reb_conf is None:
                    reb_conf = _finite_confidence(r1_dict.get("confidence"))
                if reb_conf is None:
                    reb_conf = _finite_confidence(pillar.get("confidence"))
                if reb_conf is None and not getattr(insight, "analysis_degraded", False):
                    reb_conf = _finite_confidence(getattr(insight, "confidence", None))

                yield create_event(
                    "agent_complete",
                    {
                        "agent": desk,
                        "status": "available",
                        "summary": reb_text,
                        "recommendation": reb_rec,
                        "confidence": reb_conf,
                        "analysis_degraded": False,
                        "round": 2,
                        "phase": "debate",
                    },
                )
            yield create_event(
                "debate_round",
                {
                    "round": 2,
                    "phase": "debate",
                    "agent_statements": round2_statements,
                    "short_circuited_round2": False,
                },
            )

        if await check_disconnected():
            return

        # =====================================================================
        # FINAL DECISION EVENT
        # =====================================================================

        # Kai thinking - final reasoning
        yield create_event(
            "kai_thinking",
            {
                "phase": "decision",
                "round": rounds_executed,
                "message": "Synthesizing final recommendation from AlphaAgents committee...",
                "tokens": [
                    "Weighting",
                    "evidenced",
                    "votes",
                    "by",
                    resolved_persona_label.lower(),
                    "investor",
                    "profile.",
                ],
            },
        )
        _collect_degraded_agents(
            degraded_agents, fundamental_insight, sentiment_insight, valuation_insight
        )
        analysis_degraded = bool(degraded_agents)
        fully_degraded = {"fundamental", "sentiment", "valuation"}.issubset(degraded_agents)
        if analysis_degraded:
            analysis_mode = "degraded"

        if debate_result.consensus_reached:
            yield create_event(
                "kai_thinking",
                {
                    "phase": "decision",
                    "round": rounds_executed,
                    "message": "Consensus reached across evidenced committee specialists.",
                    "tokens": ["Unanimous", "agreement:", debate_result.decision.upper()],
                },
            )
        elif not fully_degraded:
            dissenting_agent_opinions = [
                item
                for item in (debate_result.dissenting_opinions or [])
                if not str(item).strip().lower().startswith("conflict evidence:")
            ]
            dissent_count = len(dissenting_agent_opinions)
            decision_label = (
                "Provisional recommendation"
                if analysis_degraded
                else "Split decision"
                if dissent_count >= 2
                else "Majority decision"
            )
            yield create_event(
                "kai_thinking",
                {
                    "phase": "decision",
                    "round": rounds_executed,
                    "message": (
                        f"{decision_label} with {dissent_count} dissenting opinion"
                        f"{'' if dissent_count == 1 else 's'}."
                    ),
                    "tokens": [
                        decision_label,
                        ":",
                        debate_result.decision.upper(),
                        "with",
                        "dissent",
                        "noted.",
                    ],
                },
            )

        committee_summary = str(committee_payload.get("summary") or debate_result.final_statement)
        try:
            from hushh_mcp.one_adk.live_portfolio_valuation import record_recent_committee_verdict

            record_recent_committee_verdict(
                owner_id=user_id,
                ticker=ticker,
                decision=str(debate_result.decision or ""),
                summary=committee_summary,
                price=_safe_float(
                    (dossier.get("quote") or {}).get("price")
                    if isinstance(dossier, dict) and isinstance(dossier.get("quote"), dict)
                    else None
                ),
                confidence=_safe_float(getattr(debate_result, "confidence", None)),
            )
        except Exception:  # noqa: BLE001 - best-effort cross-surface verdict sync
            pass
        raw_synth = committee_payload.get("synthesis")
        synth_map: dict[str, Any] = raw_synth if isinstance(raw_synth, dict) else {}
        persisted_artifact_id = (
            committee_payload.get("artifact_id")
            if committee_payload.get("artifact_persisted")
            else None
        )
        distinct_short_rec = str(synth_map.get("short_recommendation") or "").strip()
        synthesis_payload: Dict[str, Any] = {
            "thesis": str(synth_map.get("thesis") or committee_summary),
            "short_recommendation": (
                distinct_short_rec
                if distinct_short_rec
                and distinct_short_rec.lower()
                != str(synth_map.get("thesis") or committee_summary).strip().lower()
                else ""
            ),
            "key_drivers": list(
                synth_map.get("key_drivers") or committee_payload.get("key_drivers") or []
            ),
            "key_risks": list(
                synth_map.get("key_risks") or committee_payload.get("key_risks") or []
            ),
            "action_plan": list(
                synth_map.get("action_plan") or committee_payload.get("action_plan") or []
            ),
            "watchlist_triggers": list(
                synth_map.get("watchlist_triggers")
                or committee_payload.get("watchlist_triggers")
                or []
            ),
            "horizon_fit": synth_map.get("horizon_fit") or committee_payload.get("horizon_fit"),
            **({"committee_artifact_id": persisted_artifact_id} if persisted_artifact_id else {}),
            "model_used": committee_payload.get("model_used"),
        }
        short_recommendation = _synthesis_recommendation(
            synthesis_payload, debate_result, degraded_agents, _build_short_recommendation
        )
        (
            market_trend_label,
            market_trend_score,
            fair_value_label,
            fair_value_score,
            fair_value_gap_pct,
            company_strength_score,
        ) = _analysis_measurements(
            fundamental_insight,
            sentiment_insight,
            valuation_insight,
            debate_result,
            _safe_float,
            _derive_market_trend,
            _derive_fair_value,
            _derive_company_strength_score,
        )
        analysis_updated_at = _now_utc_iso()
        market_snapshot = _market_snapshot(valuation_insight.market_snapshot)

        pkm_context = {
            "risk_profile": full_user_context.get("risk_profile"),
            "preferences": full_user_context.get("preferences", {}),
            "holdings_count": int(
                full_user_context.get("holdings_count")
                or len(full_user_context.get("holdings_summary", []) or [])
            ),
            "portfolio_allocation": full_user_context.get("portfolio_allocation", {}),
            "has_domain_summaries": bool(full_user_context.get("domain_summaries")),
        }

        pick_source = str(full_user_context.get("pick_source") or "").strip() or None
        pick_source_label = str(full_user_context.get("pick_source_label") or "").strip() or None
        pick_source_kind = str(full_user_context.get("pick_source_kind") or "").strip() or None
        structured_sources = [
            {
                "label": source,
                "url": None,
                "kind": "provider",
            }
            for source in list(
                set(
                    fundamental_insight.sources
                    + sentiment_insight.sources
                    + valuation_insight.sources
                )
            )
            if isinstance(source, str) and source.strip()
        ]
        structured_sources.append(
            {
                "label": "AlphaAgents paper",
                "paper_title": "AlphaAgents",
                "url": "https://arxiv.org/pdf/2508.11152",
                "kind": "paper",
            }
        )
        advisor_thesis_source = (
            renaissance_context.get("advisor_thesis")
            if isinstance(renaissance_context.get("advisor_thesis"), dict)
            else None
        )
        if advisor_thesis_source:
            structured_advisor_source = _build_advisor_thesis_structured_source(
                advisor_thesis_source
            )
            if structured_advisor_source:
                structured_sources.append(structured_advisor_source)

        # Build raw_card structure
        owns_position = _user_owns_symbol(
            {
                "holdings": request_holdings,
                "holdings_summary": full_user_context.get("holdings_summary"),
                "holdings_count": (
                    full_user_context.get("holdings_count")
                    if isinstance(request_holdings, list)
                    or full_user_context.get("holdings_summary")
                    else None
                ),
            },
            ticker,
        )
        resolved_company_name = (
            str(
                (market_snapshot or {}).get("company_name")
                or (renaissance_context or {}).get("company_name")
                or ""
            ).strip()
            or None
        )
        raw_card = {
            "company_name": resolved_company_name,
            "owns_position": owns_position,
            "fundamental_insight": {
                "summary": _clean_display_text(fundamental_insight.summary),
                "business_moat": _clean_display_text(fundamental_insight.business_moat),
                "financial_resilience": _clean_display_text(
                    fundamental_insight.financial_resilience
                ),
                "growth_efficiency": _clean_display_text(fundamental_insight.growth_efficiency),
                "bull_case": _clean_display_text(fundamental_insight.bull_case),
                "bear_case": _clean_display_text(fundamental_insight.bear_case),
            },
            "sentiment_insight": {
                "summary": _clean_display_text(sentiment_insight.summary),
                "recommendation": sentiment_insight.recommendation,
                "sentiment_score": sentiment_insight.sentiment_score,
                "key_catalysts": [
                    _clean_display_text(item) for item in (sentiment_insight.key_catalysts or [])
                ],
            },
            "valuation_insight": {
                "summary": _clean_display_text(valuation_insight.summary),
                "recommendation": valuation_insight.recommendation,
                "price_targets": valuation_insight.price_targets,
            },
            "quant_metrics": fundamental_insight.quant_metrics,
            "key_metrics": {
                "fundamental": fundamental_insight.key_metrics,
                "sentiment": {
                    "sentiment_score": sentiment_insight.sentiment_score,
                    "catalyst_count": len(sentiment_insight.key_catalysts)
                    if sentiment_insight.key_catalysts
                    else 0,
                },
                "valuation": valuation_insight.valuation_metrics,
            },
            "price_targets": valuation_insight.price_targets,
            "price_target_consensus": valuation_insight.price_target_consensus,
            "all_sources": list(
                set(
                    fundamental_insight.sources
                    + sentiment_insight.sources
                    + valuation_insight.sources
                )
            ),
            "structured_sources": structured_sources,
            "risk_persona_alignment": (
                None
                if fully_degraded
                else f"The analysis weighs the available evidence using your {resolved_persona_label.lower()} investor profile."
            ),
            "debate_digest": _clean_display_text(debate_result.final_statement),
            "consensus_reached": debate_result.consensus_reached,
            "dissenting_opinions": [
                _clean_display_text(item) for item in (debate_result.dissenting_opinions or [])
            ],
            "debate_highlights": _clean_debate_highlights(debate_highlights),
            "pkm_context": pkm_context,
            "context_integrity": context_integrity,
            "renaissance_comparison": renaissance_comparison,
            "renaissance_tier": renaissance_context.get("tier"),
            "renaissance_score": float(renaissance_context.get("conviction_weight", 0.0) or 0.0)
            * 100.0,
            "renaissance_context": {
                "tier": renaissance_context.get("tier"),
                "tier_description": renaissance_context.get("tier_description"),
                "conviction_weight": renaissance_context.get("conviction_weight"),
                "investment_thesis": renaissance_context.get("investment_thesis"),
                "fcf_billions": renaissance_context.get("fcf_billions"),
                "sector": renaissance_context.get("sector"),
                "sector_peers": renaissance_context.get("sector_peers", []),
                "recommendation_bias": renaissance_context.get("recommendation_bias"),
                "is_investable": renaissance_context.get("is_investable"),
                "is_avoid": renaissance_context.get("is_avoid"),
                "avoid_reason": renaissance_context.get("avoid_reason"),
                "screening_criteria": renaissance_context.get("screening_criteria"),
            },
            "alphaagents_trace": {
                "paper": "arXiv:2508.11152v1",
                "paper_title": "AlphaAgents",
                "paper_url": "https://arxiv.org/pdf/2508.11152",
                "protocol": "adk_alphaagents_committee",
                "rounds_executed": rounds_executed,
                "short_circuited_round2": short_circuited,
                "turns_per_agent": rounds_executed,
                "consensus_method": "weighted_vote_by_risk_profile",
                "consensus_threshold": 0.65,
                "consensus_reached": debate_result.consensus_reached,
                "model_used": committee_payload.get("model_used"),
                "artifact_id": committee_payload.get("artifact_id"),
                "available_specialists": list(committee_payload.get("available_specialists") or []),
                "unavailable_specialists": list(
                    committee_payload.get("unavailable_specialists") or []
                ),
            },
            "llm_synthesis": synthesis_payload,
            "company_strength_score": company_strength_score,
            "market_trend_label": market_trend_label,
            "market_trend_score": market_trend_score,
            "fair_value_label": fair_value_label,
            "fair_value_score": fair_value_score,
            "fair_value_gap_pct": fair_value_gap_pct,
            "analysis_updated_at": analysis_updated_at,
            "market_snapshot": market_snapshot,
            "short_recommendation": short_recommendation,
            "analysis_degraded": analysis_degraded,
            "degraded_agents": sorted(set(degraded_agents)),
            "stream_diagnostics": {
                "stream_id": stream_id,
                "llm_calls_count": llm_calls_count,
                "provider_calls_count": provider_calls_count,
                "retry_counts": retry_counts,
                "analysis_mode": analysis_mode,
            },
            "symbol_eligibility": symbol_eligibility,
            "eligibility_reason": eligibility_reason,
            "eligibility_source": eligibility_source,
            "pick_source": pick_source,
            "pick_source_label": pick_source_label,
            "pick_source_kind": pick_source_kind,
            "pick_source_snapshot": (
                full_user_context.get("pick_source_snapshot")
                if isinstance(full_user_context.get("pick_source_snapshot"), dict)
                else None
            ),
        }

        yield create_event(
            "decision",
            {
                "ticker": ticker,
                "decision": debate_result.decision,
                "confidence": debate_result.confidence,
                "consensus_reached": debate_result.consensus_reached,
                "agent_votes": debate_result.agent_votes,
                "dissenting_opinions": debate_result.dissenting_opinions,
                "final_statement": debate_result.final_statement,
                "fundamental_summary": fundamental_insight.summary,
                "sentiment_summary": sentiment_insight.summary,
                "valuation_summary": valuation_insight.summary,
                "company_strength_score": company_strength_score,
                "market_trend_label": market_trend_label,
                "market_trend_score": market_trend_score,
                "fair_value_label": fair_value_label,
                "fair_value_score": fair_value_score,
                "fair_value_gap_pct": fair_value_gap_pct,
                "analysis_updated_at": analysis_updated_at,
                "market_snapshot": market_snapshot,
                "short_recommendation": short_recommendation,
                "analysis_degraded": analysis_degraded,
                "degraded_agents": sorted(set(degraded_agents)),
                "stream_id": stream_id,
                "llm_calls_count": llm_calls_count,
                "provider_calls_count": provider_calls_count,
                "retry_counts": retry_counts,
                "analysis_mode": analysis_mode,
                "symbol_eligibility": symbol_eligibility,
                "eligibility_reason": eligibility_reason,
                "eligibility_source": eligibility_source,
                "pick_source": pick_source,
                "pick_source_label": pick_source_label,
                "pick_source_kind": pick_source_kind,
                "pick_source_snapshot": (
                    full_user_context.get("pick_source_snapshot")
                    if isinstance(full_user_context.get("pick_source_snapshot"), dict)
                    else None
                ),
                "context_integrity": context_integrity,
                "renaissance_comparison": renaissance_comparison,
                "committee_artifact_id": committee_payload.get("artifact_id"),
                "available_specialists": list(committee_payload.get("available_specialists") or []),
                "unavailable_specialists": list(
                    committee_payload.get("unavailable_specialists") or []
                ),
                "raw_card": raw_card,
                "round": rounds_executed,
                "phase": "decision",
            },
            terminal=True,
        )

        logger.info("[Kai Stream] Analysis complete for %s: %s", ticker, debate_result.decision)

    except asyncio.TimeoutError:
        logger.warning(
            "[Kai Stream] Inactivity timeout (%ss) reached for %s",
            STOCK_ANALYZE_TIMEOUT_SECONDS,
            ticker,
        )
        yield create_event(
            "error",
            {
                "code": "ANALYZE_TIMEOUT",
                "message": (
                    f"Analysis stream paused without activity for {STOCK_ANALYZE_TIMEOUT_SECONDS}s."
                ),
                "ticker": ticker,
            },
            terminal=True,
        )
    except Exception as e:
        logger.exception("[Kai Stream] Error during analysis: %s", e)
        yield create_event(
            "error",
            {
                "code": "ANALYZE_STREAM_FAILED",
                "message": "Analysis failed. Please try again.",
                "ticker": ticker,
            },
            terminal=True,
        )
    finally:
        _stream_activity_ctx.reset(activity_token)
        _stream_ctx.reset(stream_token)
        finish_provider_call_counts(provider_calls_token)


def _create_sse_response(generator: AsyncGenerator[dict, None]) -> EventSourceResponse:
    async def _instrumented() -> AsyncGenerator[dict, None]:
        started = time.perf_counter()
        event_count = 0
        saw_terminal = False
        request_id = get_request_id() or "unknown"
        logger.info(
            "stream.lifecycle_start stream=kai_analyze request_id=%s",
            request_id,
        )
        try:
            async for frame in generator:
                event_count += 1
                data = frame.get("data") if isinstance(frame, dict) else None
                if isinstance(data, str) and '"terminal":true' in data.replace(" ", "").lower():
                    saw_terminal = True
                yield frame
        finally:
            duration_ms = round((time.perf_counter() - started) * 1000, 2)
            logger.info(
                "stream.lifecycle_end stream=kai_analyze request_id=%s duration_ms=%s event_count=%s terminal=%s",
                request_id,
                duration_ms,
                event_count,
                saw_terminal,
            )

    return EventSourceResponse(
        _instrumented(),
        ping=15,
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
            "Access-Control-Allow-Origin": "*",
        },
    )


def _parse_cursor(cursor: Optional[int]) -> int:
    if cursor is None:
        return 0
    try:
        parsed = int(cursor)
    except Exception as exc:  # pragma: no cover - guard
        raise HTTPException(status_code=422, detail="cursor must be an integer") from exc
    if parsed < 0:
        raise HTTPException(status_code=422, detail="cursor must be >= 0")
    return parsed


def _stream_factory(
    ticker: str,
    user_id: str,
    consent_token: str,
    risk_profile: str,
    context: Optional[Dict[str, Any]],
    request: Request,
) -> AsyncGenerator[dict, None]:
    return analyze_stream_generator(
        ticker=ticker,
        user_id=user_id,
        consent_token=consent_token,
        risk_profile=risk_profile,
        context=context,
        request=request,
    )


# ============================================================================
# SSE ENDPOINTS
# ============================================================================


@router.get("/analyze/stream")
async def analyze_stream(
    request: Request,
    ticker: str = Query(min_length=1, max_length=_TICKER_RAW_MAX_LEN),
    user_id: str = Query(min_length=1, max_length=_USER_ID_MAX_LEN),
    risk_profile: str = Query(default="balanced", max_length=_RISK_PROFILE_MAX_LEN),
    token_data: dict = Depends(hub_content_owner),
):
    """
    SSE endpoint for streaming Kai analysis.

    Streams real-time updates as each agent completes analysis
    and during the multi-agent debate process.

    Events:
    - agent_start: Agent begins analysis
    - agent_complete: Agent finished with insight summary
    - agent_error: Agent encountered an error
    - debate_start: Debate phase begins
    - debate_round: Each round of agent debate
    - decision: Final decision card
    - error: Fatal error
    """
    ticker = _normalize_ticker_or_422(ticker)

    consent_token = _require_stream_owner_token(user_id=user_id, token_data=token_data)
    # Membership gate runs after auth so unauthenticated callers cannot probe
    # which symbols exist.
    ticker = _require_known_ticker_or_422(ticker)

    # Log operation for audit trail (shows what vault.owner token was used for)
    consent_service = ConsentDBService()
    await consent_service.log_operation(
        user_id=user_id,
        operation="kai.analyze",
        target=ticker,
        metadata={"risk_profile": risk_profile, "endpoint": "stream/analyze"},
    )

    logger.info("[Kai Stream] SSE connection opened for %s - user %s", ticker, user_id)

    return _create_sse_response(
        analyze_stream_generator(
            ticker=ticker,
            user_id=user_id,
            consent_token=consent_token,
            risk_profile=risk_profile,
            context=None,
            request=request,
        )
    )


@router.post("/analyze/stream")
async def analyze_stream_post(
    request: Request,
    body: StreamAnalyzeRequest,
    token_data: dict = Depends(hub_content_owner),
):
    """
    POST version of streaming analysis (allows context in body).
    Also supports streaming an existing resumable run via run_id.
    """
    ticker = _normalize_ticker_or_422(body.ticker)

    consent_token = _require_stream_owner_token(
        user_id=body.user_id,
        token_data=token_data,
    )

    if not body.run_id:
        # Resume requests attach to an already-validated run; only fresh
        # analysis starts go through the symbol-master membership gate. Runs
        # after auth so unauthenticated callers cannot probe symbol existence.
        ticker = _require_known_ticker_or_422(ticker)

    if body.run_id:
        run = await _RUN_MANAGER.get_run(body.run_id)
        if run is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "code": "ANALYZE_RUN_NOT_FOUND",
                    "message": "No run found for requested run_id.",
                    "run_id": body.run_id,
                },
            )
        if run.user_id != body.user_id:
            raise HTTPException(status_code=403, detail="Token user mismatch")

        start_cursor = _parse_cursor(body.resume_cursor)
        # A run held by another process is followed, not replayed from a local
        # buffer; its cursor only numbers the terminal frame past what the
        # client has seen, so the stale-cursor 410 does not apply.
        if not getattr(run, "is_durable_replay", False) and start_cursor > run.latest_cursor:
            raise HTTPException(
                status_code=410,
                detail={
                    "code": "ANALYZE_RUN_RESUME_EXPIRED",
                    "message": "Requested cursor is beyond buffered events.",
                    "run_id": run.run_id,
                    "latest_cursor": run.latest_cursor,
                },
            )
        return _create_sse_response(
            _RUN_MANAGER.stream_run_events(
                run=run,
                start_cursor=start_cursor,
                request=request,
            )
        )

    if body.debate_session_id:
        # Start-and-attach. The live run exists only in the memory of the
        # process that created it, and production serves each instance with
        # several worker processes behind several instances. A start followed
        # by a separate GET .../stream therefore lands on a process that never
        # saw the run and 404s -- on UAT that was every debate. Streaming the
        # run from the request that created it pins the first attach to the
        # owning process, the same way POST /portfolio/import/stream does.
        _state, run = await _start_analyze_run(
            user_id=body.user_id,
            debate_session_id=body.debate_session_id,
            ticker=ticker,
            risk_profile=body.risk_profile,
            context=body.context,
            pick_source=body.pick_source,
            consent_token=consent_token,
            endpoint="stream/analyze",
        )
        return _create_sse_response(
            _RUN_MANAGER.stream_run_events(
                run=run,
                start_cursor=0,
                request=request,
            )
        )

    # Log operation for audit trail (shows what vault.owner token was used for)
    consent_service = ConsentDBService()
    await consent_service.log_operation(
        user_id=body.user_id,
        operation="kai.analyze",
        target=ticker,
        metadata={
            "risk_profile": body.risk_profile,
            "endpoint": "stream/analyze",
            "has_context": body.context is not None,
        },
    )

    return _create_sse_response(
        analyze_stream_generator(
            ticker=ticker,
            user_id=body.user_id,
            consent_token=consent_token,
            risk_profile=body.risk_profile,
            context=await _canonicalize_pick_source_context(
                user_id=body.user_id,
                context=body.context,
            ),
            request=request,
        )
    )


async def _start_analyze_run(
    *,
    user_id: str,
    debate_session_id: str,
    ticker: str,
    risk_profile: str,
    context: Optional[Dict[str, Any]],
    pick_source: Optional[str],
    consent_token: str,
    endpoint: Optional[str] = None,
) -> tuple[str, Any]:
    """Audit and start a session-locked run; 409 when the session already has one.

    ``ticker`` must already be normalized and membership-gated by the caller.
    Shared by ``/analyze/run/start`` and the start-and-attach mode of
    ``POST /analyze/stream`` so both record the same audit operation and honor
    the same one-run-per-session lock.
    """
    consent_service = ConsentDBService()
    next_context = await _canonicalize_pick_source_context(
        user_id=user_id,
        context=context,
        requested_source=pick_source,
    )
    metadata: Dict[str, Any] = {
        "risk_profile": risk_profile,
        "debate_session_id": debate_session_id,
        "has_context": bool(next_context),
        "pick_source": next_context.get("pick_source"),
        "pick_source_kind": next_context.get("pick_source_kind"),
    }
    if endpoint:
        metadata["endpoint"] = endpoint
    await consent_service.log_operation(
        user_id=user_id,
        operation="kai.analyze.run.start",
        target=ticker,
        metadata=metadata,
    )
    state, run = await _RUN_MANAGER.start_or_get_active(
        user_id=user_id,
        debate_session_id=debate_session_id,
        ticker=ticker,
        risk_profile=risk_profile,
        context=next_context or None,
        consent_token=consent_token,
        generator_factory=_stream_factory,
    )
    if state == "active":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "ANALYZE_RUN_ALREADY_ACTIVE",
                "message": "A debate run is already active for this client session.",
                "active_run": run.to_public_dict(),
            },
        )
    return state, run


@router.post("/analyze/run/start")
async def analyze_run_start(
    body: StartAnalyzeRunRequest,
    token_data: dict = Depends(hub_content_owner),
):
    """Start or attach to a session-locked background analyze run."""
    ticker = _normalize_ticker_or_422(body.ticker)

    consent_token = _require_stream_owner_token(
        user_id=body.user_id,
        token_data=token_data,
    )
    # Membership gate runs after auth so unauthenticated callers cannot probe
    # which symbols exist.
    ticker = _require_known_ticker_or_422(ticker)
    _state, run = await _start_analyze_run(
        user_id=body.user_id,
        debate_session_id=body.debate_session_id,
        ticker=ticker,
        risk_profile=body.risk_profile,
        context=body.context,
        pick_source=body.pick_source,
        consent_token=consent_token,
    )
    return {"run": run.to_public_dict()}


@router.get("/analyze/run/active")
async def analyze_run_active(
    user_id: str = Query(min_length=1, max_length=_USER_ID_MAX_LEN),
    debate_session_id: str = Query(min_length=1, max_length=_DEBATE_SESSION_ID_MAX_LEN),
    token_data: dict = Depends(hub_content_owner),
):
    """Get active run for a given user/session.

    Returns HTTP 200 with ``{"run": null}`` when no active run exists.
    """
    _require_stream_owner_token(user_id=user_id, token_data=token_data)
    run = await _RUN_MANAGER.get_active(user_id=user_id, debate_session_id=debate_session_id)
    return {"run": run.to_public_dict() if run else None}


@router.get("/analyze/run/{run_id}/stream")
async def analyze_run_stream(
    request: Request,
    run_id: RunId,
    user_id: str = Query(min_length=1, max_length=_USER_ID_MAX_LEN),
    cursor: Optional[int] = 0,
    token_data: dict = Depends(hub_content_owner),
):
    """Replay buffered events (from cursor) and continue streaming live."""
    _require_stream_owner_token(user_id=user_id, token_data=token_data)
    run = await _RUN_MANAGER.get_run(run_id)
    if run is None or run.user_id != user_id:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "ANALYZE_RUN_NOT_FOUND",
                "message": "No run found for requested run_id.",
                "run_id": run_id,
            },
        )

    start_cursor = _parse_cursor(cursor)
    # A run held by another process is followed, not replayed from a local
    # buffer; its cursor only numbers the terminal frame past what the client
    # has seen, so the stale-cursor 410 does not apply.
    if not getattr(run, "is_durable_replay", False) and start_cursor > run.latest_cursor:
        raise HTTPException(
            status_code=410,
            detail={
                "code": "ANALYZE_RUN_RESUME_EXPIRED",
                "message": "Requested cursor is beyond buffered events.",
                "run_id": run.run_id,
                "latest_cursor": run.latest_cursor,
            },
        )

    return _create_sse_response(
        _RUN_MANAGER.stream_run_events(
            run=run,
            start_cursor=start_cursor,
            request=request,
        )
    )


@router.post("/analyze/run/{run_id}/cancel")
async def analyze_run_cancel(
    run_id: RunId,
    user_id: str = Query(min_length=1, max_length=_USER_ID_MAX_LEN),
    token_data: dict = Depends(hub_content_owner),
):
    """Cancel an active run."""
    _require_stream_owner_token(user_id=user_id, token_data=token_data)
    run = await _RUN_MANAGER.cancel_run(run_id=run_id, user_id=user_id)
    if run is None:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "ANALYZE_RUN_NOT_FOUND",
                "message": "No run found for requested run_id.",
                "run_id": run_id,
            },
        )
    return {"run": run.to_public_dict()}
