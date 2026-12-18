# hushh_mcp/operons/finance/llm.py

"""
Kai LLM Operons - Powered by Gemini
Processes financial data through the configured Gemini model for analysis.
"""

import asyncio
import json
import logging
import os
import time
from typing import Any, AsyncGenerator, Dict, List, Optional

# Gemini SDK (google-genai only).
try:
    from google import genai  # type: ignore
    from google.genai import types  # type: ignore

    GEMINI_AVAILABLE = True
except ImportError:
    GEMINI_AVAILABLE = False
    genai = None  # type: ignore
    types = None  # type: ignore
    logging.warning("⚠️ google-genai SDK not found. Kai LLM operons are unavailable.")

from hushh_mcp.agents.finance.runtime import run_kai_analyst_turn, run_kai_synthesis_turn
from hushh_mcp.consent.token import validate_token
from hushh_mcp.constants import (
    GEMINI_MODEL,
    KAI_LLM_MAX_OUTPUT_TOKENS_DEFAULT,
    KAI_LLM_TEMPERATURE,
    KAI_LLM_THINKING_ENABLED,
    KAI_LLM_THINKING_LEVEL,
    KAI_SYNTHESIS_MAX_OUTPUT_TOKENS,
    ConsentScope,
)
from hushh_mcp.runtime_providers import (
    ManagedGeminiRuntimeBinding,
    build_generate_content_config,
)
from hushh_mcp.types import UserID

from .valuation_prompt import valuation_prompt

logger = logging.getLogger(__name__)

# Configure Gemini Client (Vertex-only path).
# Explicit fail-fast configuration checks avoid silent runtime fallbacks.
_gemini_client = None
_gemini_unavailable_reason: Optional[str] = None
_gemini_model_name = ""
_gemini_use_vertex = True
_gemini_project = ""
_gemini_project_source: Optional[str] = None
_gemini_location = "global"


def _stream_concurrency_limit() -> int:
    raw = (os.getenv("KAI_GEMINI_STREAM_CONCURRENCY") or "4").strip()
    try:
        return max(1, int(raw))
    except Exception:
        return 4


_gemini_stream_semaphore = asyncio.Semaphore(_stream_concurrency_limit())


def _is_retryable_stream_error(error: Exception | str) -> bool:
    message = str(error).lower()
    markers = ("429", "too many requests", "resource_exhausted", "quota", "rate limit")
    return any(marker in message for marker in markers)


def _is_truthy(raw_value: str) -> bool:
    return raw_value.strip().lower() in {"1", "true", "yes", "on"}


def _resolve_vertex_mode() -> bool:
    # Vertex compatibility branch when the managed Azure policy is not selected.
    raw_value = os.getenv("GOOGLE_GENAI_USE_VERTEXAI", "true")
    return _is_truthy(raw_value)


def _initialize_gemini_client(force: bool = False) -> None:
    """Initialize managed text from the selected Azure or Vertex policy."""
    global _gemini_client
    global _gemini_unavailable_reason
    global _gemini_model_name
    global _gemini_use_vertex
    global _gemini_project
    global _gemini_project_source
    global _gemini_location

    if _gemini_client is not None and not force:
        return

    _gemini_client = None
    _gemini_unavailable_reason = None
    _gemini_model_name = GEMINI_MODEL
    _gemini_use_vertex = _resolve_vertex_mode()
    binding = None
    try:
        from hushh_mcp.runtime_providers.managed_azure import ManagedAzureBinding

        azure = ManagedAzureBinding.from_environment()
        if azure is not None:
            from hushh_mcp.runtime_providers import build_managed_runtime_client

            _gemini_client = build_managed_runtime_client("gemini")
            _gemini_use_vertex = False
            _gemini_project = ""
            _gemini_project_source = "managed_azure_policy"
            _gemini_location = "azure-global"
            logger.info("[Kai LLM] Managed Azure text client initialized")
            return
        binding = ManagedGeminiRuntimeBinding.from_environment()
        _gemini_project = binding.project
        _gemini_project_source = "managed_runtime_binding"
        _gemini_location = binding.primary_location
    except Exception as binding_err:
        _gemini_project = ""
        _gemini_project_source = None
        _gemini_location = ""
        _gemini_unavailable_reason = f"LLM_VERTEX_BINDING_INVALID: {binding_err}"

    if _gemini_unavailable_reason:
        pass
    elif not GEMINI_AVAILABLE:
        _gemini_unavailable_reason = "LLM_SDK_MISSING: install google-genai"
    elif not _gemini_model_name:
        _gemini_unavailable_reason = "LLM_MODEL_MISSING: GEMINI_MODEL is empty"
    elif not _gemini_use_vertex:
        _gemini_unavailable_reason = (
            "LLM_VERTEX_DISABLED: GOOGLE_GENAI_USE_VERTEXAI must be true for Kai operons"
        )
    elif not _gemini_project:
        _gemini_unavailable_reason = (
            "LLM_VERTEX_PROJECT_MISSING: set GOOGLE_CLOUD_PROJECT for workload ADC"
        )
    elif not _gemini_location:
        _gemini_unavailable_reason = "LLM_VERTEX_LOCATION_MISSING: set GOOGLE_CLOUD_LOCATION"
    else:
        try:
            if binding is None:
                raise RuntimeError("Managed Gemini runtime binding is unavailable")
            _gemini_client = binding.build_direct_client(model=_gemini_model_name)
            logger.info(
                "[Kai LLM] Vertex client initialized (project=%s, location=%s, model=%s, source=%s)",
                _gemini_project,
                _gemini_location,
                _gemini_model_name,
                _gemini_project_source or "unknown",
            )
            return
        except Exception as init_err:
            _gemini_unavailable_reason = f"LLM_VERTEX_INIT_FAILED: {init_err}"

    if _gemini_unavailable_reason:
        logger.error("[Kai LLM] %s", _gemini_unavailable_reason)


_initialize_gemini_client()


def _gemini_unavailable_payload(default_message: str) -> Dict[str, Any]:
    message = _gemini_unavailable_reason or default_message
    return {"error": message, "fallback": True, "code": "GEMINI_UNAVAILABLE"}


def _require_gemini_ready() -> bool:
    if _gemini_client is None:
        _initialize_gemini_client()
    return bool(GEMINI_AVAILABLE and _gemini_client and _gemini_model_name)


def is_gemini_ready() -> bool:
    """Public readiness check for Kai agents/routes."""
    return _require_gemini_ready()


def get_gemini_unavailable_reason() -> Optional[str]:
    """Public diagnostic helper for richer error surfaces."""
    if _gemini_client is None and _gemini_unavailable_reason is None:
        _initialize_gemini_client()
    return _gemini_unavailable_reason


def build_kai_generation_config(types_module: Any, **kwargs: Any) -> Any:
    """Build config for the active Kai/One specialist text model."""
    active_model = _gemini_model_name or GEMINI_MODEL
    return build_generate_content_config(types_module, active_model, **kwargs)


async def agent_chat_model_call(
    contents: Any,
    config: Any,
    *,
    attempt_timeout_s: float = 10.0,
    total_timeout_s: float = 30.0,
) -> Any:
    """Shared non-streaming model call for specialist chat services.

    Tail-latency guard (Dean & Barroso, "The Tail at Scale"): individual
    generate_content requests occasionally stall far beyond the median
    (~1s observed vs 30s+ hangs). One long timeout converts that rare stall
    into a guaranteed user-facing failure. Instead, each attempt gets a
    short deadline and we retry within the total budget, so the p99 collapses
    toward median + one attempt deadline while the median path is untouched.

    Raises asyncio.TimeoutError when the total budget is exhausted, matching
    the single-shot behavior callers already handle.
    """
    if not _require_gemini_ready():
        raise RuntimeError(_gemini_unavailable_reason or "Gemini client unavailable")

    loop = asyncio.get_running_loop()
    deadline = loop.time() + total_timeout_s
    attempt = 0
    while True:
        attempt += 1
        remaining = deadline - loop.time()
        if remaining <= 0.05:
            raise asyncio.TimeoutError(
                f"agent model call exhausted {total_timeout_s}s budget after {attempt - 1} attempts"
            )
        try:
            return await asyncio.wait_for(
                _gemini_client.aio.models.generate_content(
                    model=_gemini_model_name,
                    contents=contents,
                    config=config,
                ),
                timeout=min(attempt_timeout_s, remaining),
            )
        except asyncio.TimeoutError:
            logger.warning(
                "agent_chat_model_call attempt %d timed out after %.1fs; retrying",
                attempt,
                min(attempt_timeout_s, remaining),
            )


async def _generate_content_text(
    *,
    prompt: str,
    timeout_seconds: float,
    max_output_tokens: int,
    response_mime_type: Optional[str] = None,
) -> str:
    if not _require_gemini_ready() or types is None:
        raise RuntimeError(_gemini_unavailable_reason or "Gemini client unavailable")

    config_kwargs: Dict[str, Any] = {
        "temperature": KAI_LLM_TEMPERATURE,
        "max_output_tokens": max_output_tokens,
    }
    if KAI_LLM_THINKING_ENABLED:
        thinking_level = getattr(types.ThinkingLevel, str(KAI_LLM_THINKING_LEVEL).upper(), None)
        if thinking_level is None:
            thinking_level = types.ThinkingLevel.HIGH
        config_kwargs["thinking_config"] = types.ThinkingConfig(
            include_thoughts=False,
            thinking_level=thinking_level,
        )
    if response_mime_type:
        config_kwargs["response_mime_type"] = response_mime_type

    response = await asyncio.wait_for(
        _gemini_client.aio.models.generate_content(
            model=_gemini_model_name,
            contents=prompt,
            config=build_generate_content_config(
                types,
                _gemini_model_name,
                **config_kwargs,
            ),
        ),
        timeout=timeout_seconds,
    )

    return (response.text or "").strip()


def _extract_json(text: str) -> Dict[str, Any]:
    """Robustly extract JSON from a string, handling markdown and noise."""
    text = text.strip()

    # 1. Try standard markdown code block removal
    if text.startswith("```json"):
        text = text[7:]
    if text.startswith("```"):
        text = text[3:]
    if text.endswith("```"):
        text = text[:-3]

    text = text.strip()

    # 2. Try identifying the first { and last }
    start = text.find("{")
    end = text.rfind("}")

    if start != -1 and end != -1 and end > start:
        text = text[start : end + 1]

    try:
        return json.loads(text)
    except json.JSONDecodeError:
        logger.warning(f"[Kai LLM] JSON parse failed on text: {text[:100]}...")
        return {}


async def analyze_stock_with_gemini(
    ticker: str,
    user_id: UserID,
    consent_token: str,
    sec_data: Dict[str, Any],
    market_data: Optional[Dict[str, Any]] = None,
    sentiment_data: Optional[List[Dict[str, Any]]] = None,
    quant_metrics: Optional[Dict[str, Any]] = None,
    user_context: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Operon: Deep financial analysis using Gemini-2.0-flash.

    Validates: agent.kai.analyze
    Context: All available specialist data (SEC, Market, Sentiment, Quant Trends)
    """
    # 1. Validate Consent
    valid, reason, token = validate_token(consent_token, ConsentScope("agent.kai.analyze"))

    if not valid:
        logger.error(f"[Gemini Operon] Permission denied: {reason}")
        raise PermissionError(f"Gemini analysis denied: {reason}")

    logger.info(f"[Gemini Operon] Starting deep analyst session for {ticker}")

    # 2. Build Rich Context (Trends + Fundamentals)
    latest_10k = sec_data.get("latest_10k", {})

    # Extract User Context (Personalization) — tolerant to missing keys (backward compatible).
    user_context = user_context or {}

    def _safe_list(val: Any) -> List[Any]:
        return val if isinstance(val, list) else []

    def _safe_dict(val: Any) -> Dict[str, Any]:
        return val if isinstance(val, dict) else {}

    def _tickers_from_holdings(val: Any) -> List[str]:
        out: List[str] = []
        for h in _safe_list(val):
            if isinstance(h, dict):
                t = h.get("ticker") or h.get("symbol")
                if isinstance(t, str) and t.strip():
                    out.append(t.strip().upper())
        return out

    # Strategy
    risk = user_context.get("risk_tolerance") or user_context.get("risk_profile") or "Balanced"
    style = _safe_list(user_context.get("investment_style"))
    time_horizon = user_context.get("time_horizon") or "Unknown"
    turnover = user_context.get("portfolio_turnover") or "Unknown"

    # Identity / scale
    firm = user_context.get("firm") or "—"
    title = user_context.get("title") or "—"
    investor_type = user_context.get("investor_type") or "—"
    aum_b = user_context.get("aum_billions")

    # Portfolio footprint
    holdings = user_context.get("top_holdings")
    holdings_tickers = _tickers_from_holdings(holdings)
    sector_exposure = _safe_dict(user_context.get("sector_exposure"))
    recent_buys = _safe_list(user_context.get("recent_buys"))
    recent_sells = _safe_list(user_context.get("recent_sells"))

    # Insider
    is_insider = bool(user_context.get("is_insider"))
    insider_ticker = user_context.get("insider_company_ticker") or "—"

    # Provenance (optional)
    last_13f_date = user_context.get("last_13f_date") or "—"
    last_form4_date = user_context.get("last_form4_date") or "—"

    personalization = f"""
    --- INVESTOR PROFILE (AUDIENCE) ---
    Name: {user_context.get("name", "—")}
    Firm/Title: {firm} / {title}
    Investor Type: {investor_type}
    Risk Tolerance: {risk}
    Time Horizon: {time_horizon}
    Portfolio Turnover: {turnover}
    AUM (B): {aum_b if aum_b is not None else "—"}

    Investment Style: {style if style else "—"}
    Current Holdings (tickers): {holdings_tickers if holdings_tickers else "—"}
    Sector Exposure (if provided): {sector_exposure if sector_exposure else "—"}
    Recent Buys/Sells: {recent_buys if recent_buys else "—"} / {recent_sells if recent_sells else "—"}

    Insider: {is_insider} (company: {insider_ticker})
    Data Freshness (optional): last_13F={last_13f_date}, last_Form4={last_form4_date}

    INSTRUCTION: Tailor your \"Bull Case\" and \"Bear Case\" specifically for this profile.
    - If Conservative: penalize high volatility, leverage, weak FCF conversion; prioritize downside protection.
    - If Aggressive/Growth: allow higher multiples if durability + growth are supported by SEC numbers; prioritize upside capture.
    - If Time Horizon is short: emphasize near-term catalysts + downside risk.
    - If Turnover is low: emphasize moat durability + long-run compounding.
    - Use sector exposure/holdings to avoid redundant bets and highlight concentration risks.
    """

    def _fmt_usd(val: Any) -> str:
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return f"${val:,.0f}"
        return "unavailable"

    def _fmt_ratio(numerator: Any, denominator: Any, suffix: str = "x") -> str:
        if (
            isinstance(numerator, (int, float))
            and not isinstance(numerator, bool)
            and isinstance(denominator, (int, float))
            and not isinstance(denominator, bool)
            and denominator != 0
        ):
            val = (numerator / denominator) * (100.0 if suffix == "%" else 1.0)
            return f"{val:.2f}{suffix}"
        return "unavailable"

    total_assets = latest_10k.get("total_assets")
    total_liabilities = latest_10k.get("total_liabilities")
    current_assets = latest_10k.get("current_assets")
    current_liabilities = latest_10k.get("current_liabilities")
    long_term_debt = latest_10k.get("long_term_debt")
    equity = latest_10k.get("equity")
    revenue_val = latest_10k.get("revenue")
    op_inc_val = latest_10k.get("operating_income")
    net_inc_val = latest_10k.get("net_income")
    fcf_val = latest_10k.get("free_cash_flow")
    mcap_val = market_data.get("market_cap") if market_data else None
    pe_val = market_data.get("pe_ratio") if market_data else None
    pb_val = market_data.get("pb_ratio") if market_data else None
    div_val = market_data.get("dividend_yield") if market_data else None
    dte_val = market_data.get("debt_to_equity") if market_data else None

    context = f"""
    --- SENIOR ANALYST TERMINAL ({ticker}) ---
    Company: {sec_data.get("entity_name", (market_data or {}).get("company_name") or ticker)}
    Filing Period End: {latest_10k.get("period_end") or "unavailable"}
    {personalization}
    
    [Income & Cash Flow (Latest 10-K)]
    Revenue: {_fmt_usd(revenue_val)}
    Operating Income: {_fmt_usd(op_inc_val)} (Operating Margin: {_fmt_ratio(op_inc_val, revenue_val, "%")})
    Net Income: {_fmt_usd(net_inc_val)} (Net Margin: {_fmt_ratio(net_inc_val, revenue_val, "%")})
    Operating Cash Flow: {_fmt_usd(latest_10k.get("operating_cash_flow"))}
    Free Cash Flow: {_fmt_usd(fcf_val)} (FCF Margin: {_fmt_ratio(fcf_val, revenue_val, "%")})
    R&D Investment: {_fmt_usd(latest_10k.get("research_and_development"))}

    [Balance Sheet (Latest 10-K)]
    Total Assets: {_fmt_usd(total_assets)}
    Total Liabilities: {_fmt_usd(total_liabilities)}
    Current Assets / Current Liabilities: {_fmt_usd(current_assets)} / {_fmt_usd(current_liabilities)} (Current Ratio: {_fmt_ratio(current_assets, current_liabilities, "x")})
    Long-Term Debt: {_fmt_usd(long_term_debt)}
    Stockholders' Equity: {_fmt_usd(equity)}
    Long-Term Debt / Equity (10-K): {_fmt_ratio(long_term_debt, equity, "x")} | Total Debt / Equity (Market): {f"{dte_val:.2f}x" if isinstance(dte_val, (int, float)) else "unavailable"}
    
    [3-Year Quant Trends]
    Revenue Trend: {quant_metrics.get("revenue_trend_data") if quant_metrics else "N/A"}
    Net Income Trend: {quant_metrics.get("net_income_trend_data") if quant_metrics else "N/A"}
    OCF Trend: {quant_metrics.get("ocf_trend_data") if quant_metrics else "N/A"}
    R&D Trend: {quant_metrics.get("rnd_trend_data") if quant_metrics else "N/A"}
    
    [Efficiency Ratios]
    Revenue CAGR (3Y): {format(quant_metrics["revenue_cagr_3y"] * 100, ".2f") if quant_metrics and quant_metrics.get("revenue_cagr_3y") is not None else "unavailable"}%
    Revenue Growth (YoY): {format(quant_metrics["revenue_growth_yoy"] * 100, ".2f") if quant_metrics and quant_metrics.get("revenue_growth_yoy") is not None else "unavailable"}%
    Net Income Growth (YoY): {format(quant_metrics["net_income_growth_yoy"] * 100, ".2f") if quant_metrics and quant_metrics.get("net_income_growth_yoy") is not None else "unavailable"}%
    
    --- MARKET & VALUATION SNAPSHOT ---
    Current Price: {market_data.get("price", "N/A") if market_data else "N/A"}
    Market Cap: {_fmt_usd(mcap_val) if isinstance(mcap_val, (int, float)) and mcap_val > 0 else "unavailable"}
    P/E Ratio: {f"{pe_val:.2f}x" if isinstance(pe_val, (int, float)) and pe_val > 0 else "unavailable"} | P/B Ratio: {f"{pb_val:.2f}x" if isinstance(pb_val, (int, float)) and pb_val > 0 else "unavailable"}
    Dividend Yield: {f"{div_val * 100:.2f}%" if isinstance(div_val, (int, float)) and div_val > 0 else "unavailable"}
    FCF Yield: {_fmt_ratio(fcf_val, mcap_val, "%") if isinstance(mcap_val, (int, float)) and mcap_val > 0 else "unavailable"}
    Sector: {market_data.get("sector", "Unknown") if market_data else "Unknown"}
    """

    system_instruction = """
You are a **Senior Quant Analyst** at a Top-Tier Hedge Fund.
Your mission is to perform a high-conviction, data-driven "Earnings Quality & Moat Audit".

### HUSHH CORE PRINCIPLES
- **Explain with Receipts**: Every claim must be backed by the SEC numbers provided.
- **Data Integrity**: If numbers don't add up (e.g., Net Income > OCF), flag it as a quality issue.
- **Institutional Rigor**: No generic advice. Be specific.

### REPORT STRUCTURE (Strict JSON)
- `business_moat`: (String) Depth of the "castle moat". Use Revenue CAGR and R&D trends to justify if the moat is expanding or shrinking.
- `financial_resilience`: (String) Audit the balance sheet. Evaluate the relationship between OCF and Net Income. Is the cash real?
- `growth_efficiency`: (String) Capital allocation audit. Are they getting a good return on their R&D spend? 
- `bull_case`: (String) Upside based on compounding or inflection points.
- `bear_case`: (String) Hard risks (e.g., growth slowing vs high R&D cost).
- `summary`: (String) 1-paragraph institutional summary.
- `confidence`: (Float 0.0-1.0)
- `recommendation`: (String: "buy", "hold", "reduce")

### OPERATIONAL RULES
- Use Billions ($B) for all monetary values.
- Keep language clear for everyday investors while preserving institutional rigor.
- If data is missing (N/A), use your knowledge of the sector to explain what that missing piece usually signifies for a company like this.
- DO NOT use markdown formatting inside the JSON strings.
"""

    # 3. Call Gemini
    try:
        analysis = await run_kai_analyst_turn(
            gene_id="agent_kai_fundamental",
            prompt=f"{system_instruction}\n\nCONTEXT DATA:\n{context}",
            user_id=str(user_id),
            consent_token=consent_token,
            timeout_seconds=60.0,
        )

        # Fallback to defaults if keys missing to prevent "N/A"
        analysis.setdefault("bull_case", "Growth potential through market expansion.")
        analysis.setdefault("bear_case", "Risks include competitive pressure and macro headwinds.")

        logger.info(f"[Gemini Operon] Deep Fundamental Report success for {ticker}")
        return analysis

    except asyncio.TimeoutError:
        logger.warning(
            f"[Gemini Operon] Gemini timed out for {ticker}; falling back to deterministic analysis"
        )
        return {"error": "Gemini timeout", "fallback": True}
    except Exception as e:
        logger.error(f"[Gemini Operon] Error calling Gemini: {e}")
        return {"error": str(e), "fallback": True}


async def analyze_sentiment_with_gemini(
    ticker: str,
    user_id: UserID,
    consent_token: str,
    news_articles: List[Dict[str, Any]],
    market_data: Optional[Dict[str, Any]] = None,
    user_context: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Operon: Sentiment analysis using Gemini-2.0-flash.

    Analyzes news articles and market sentiment for investment signals.
    """
    # 1. Validate Consent
    valid, reason, token = validate_token(consent_token, ConsentScope("agent.kai.analyze"))

    if not valid:
        logger.error(f"[Gemini Sentiment] Permission denied: {reason}")
        raise PermissionError(f"Sentiment analysis denied: {reason}")

    logger.info(f"[Gemini Sentiment] Analyzing sentiment for {ticker}")

    # 2. Build Context from news articles
    news_context = (
        "\n".join(
            [
                f"- [{a.get('source', {}).get('name', 'Unknown')}] {a.get('title', 'No title')}: {a.get('description', '')[:200]}"
                for a in news_articles[:10]
            ]
        )
        if news_articles
        else "No recent news available."
    )

    user_risk = (
        (user_context.get("risk_tolerance") or user_context.get("risk_profile") or "Balanced")
        if user_context
        else "Balanced"
    )

    context = f"""
    --- SENTIMENT ANALYSIS TERMINAL ({ticker}) ---
    
    [Recent News Articles]
    {news_context}

    [Market Snapshot]
    Current Price: {market_data.get("price", "N/A") if market_data else "N/A"}
    Day Change %: {market_data.get("change_percent", market_data.get("change_pct", "N/A")) if market_data else "N/A"}
    Volume: {market_data.get("volume", "N/A") if market_data else "N/A"}
    Market Cap: {market_data.get("market_cap", "N/A") if market_data else "N/A"}
    Sector: {market_data.get("sector", "Unknown") if market_data else "Unknown"}
    
    [Investor Profile]
    Risk Tolerance: {user_risk}
    """

    system_instruction = """
You are a **Market Sentiment Analyst** specializing in news-driven momentum signals.

Analyze the provided news articles and assess market sentiment for this stock.

### REPORT STRUCTURE (Strict JSON)
- `summary`: (String) 1-paragraph summary of current market sentiment
- `sentiment_score`: (Float -1.0 to 1.0) Overall sentiment (-1=very bearish, 0=neutral, 1=very bullish)
- `key_catalysts`: (List[String]) Top 3-5 near-term catalysts or events driving sentiment
- `momentum_signal`: (String) "positive", "neutral", or "negative" momentum
- `confidence`: (Float 0.0-1.0)
- `recommendation`: (String: "bullish", "neutral", "bearish")

### RULES
- Focus on actionable insights, not generic observations
- Weight recent news more heavily
- Identify both positive and negative signals
- Use plain investor language and avoid internal system jargon
- DO NOT use markdown inside JSON strings
"""

    # 3. Call Gemini
    try:
        analysis = await run_kai_analyst_turn(
            gene_id="agent_kai_sentiment",
            prompt=f"{system_instruction}\n\nCONTEXT:\n{context}",
            user_id=str(user_id),
            consent_token=consent_token,
            timeout_seconds=45.0,
        )
        logger.info(f"[Gemini Sentiment] Analysis complete for {ticker}")
        return analysis

    except asyncio.TimeoutError:
        logger.warning(f"[Gemini Sentiment] Timed out for {ticker}")
        return {"error": "Gemini timeout", "fallback": True}
    except Exception as e:
        logger.error(f"[Gemini Sentiment] Error: {e}")
        return {"error": str(e), "fallback": True}


async def analyze_valuation_with_gemini(
    ticker: str,
    user_id: UserID,
    consent_token: str,
    market_data: Dict[str, Any],
    peer_data: Optional[List[Dict[str, Any]]] = None,
    user_context: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Operon: Valuation analysis using Gemini-2.0-flash.

    Performs relative and intrinsic valuation analysis.
    """
    # 1. Validate Consent
    valid, reason, token = validate_token(consent_token, ConsentScope("agent.kai.analyze"))

    if not valid:
        logger.error(f"[Gemini Valuation] Permission denied: {reason}")
        raise PermissionError(f"Valuation analysis denied: {reason}")

    logger.info(f"[Gemini Valuation] Analyzing valuation for {ticker}")

    # 3. Call Gemini
    try:
        analysis = await run_kai_analyst_turn(
            gene_id="agent_kai_valuation",
            prompt=valuation_prompt(ticker, market_data, peer_data, user_context),
            user_id=str(user_id),
            consent_token=consent_token,
            timeout_seconds=45.0,
        )
        logger.info(f"[Gemini Valuation] Analysis complete for {ticker}")
        return analysis

    except asyncio.TimeoutError:
        logger.warning(f"[Gemini Valuation] Timed out for {ticker}")
        return {"error": "Gemini timeout", "fallback": True}
    except Exception as e:
        logger.error(f"[Gemini Valuation] Error: {e}")
        return {"error": str(e), "fallback": True}


async def synthesize_debate_recommendation_card(
    *,
    ticker: str,
    risk_profile: str,
    user_context: Dict[str, Any],
    renaissance_context: Dict[str, Any],
    fundamental_payload: Dict[str, Any],
    sentiment_payload: Dict[str, Any],
    valuation_payload: Dict[str, Any],
    debate_payload: Dict[str, Any],
    highlights: List[Dict[str, Any]],
    user_id: Optional[str] = None,
    consent_token: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Build a rich post-debate synthesis card using Gemini.

    Returns strict JSON fields for frontend decision-card rendering.
    """
    sanitized_screening = {
        k: v
        for k, v in (renaissance_context or {}).items()
        if str(k).lower() not in {"tier", "renaissance_tier", "badge", "rank_tier"}
    }
    synthesis_prompt = f"""
You are Kai Chief Investment Strategist.
You are given finalized multi-agent debate artifacts for {ticker}.

Your task: produce a concise, plain-English synthesis that explicitly fuses:
1) Specialist debate outputs,
2) User portfolio context,
3) Quantitative screening signals.

Return STRICT JSON with keys:
- thesis: string (2-3 plain-English sentences explaining what the company does well or where it is struggling, what the investor should do, and what to watch, without leading with valuation jargon like P/E or EV/EBITDA)
- key_drivers: string[] (3-4 specific, evidence-backed bullish drivers in plain English with exact numbers when supplied)
- key_risks: string[] (3-4 concrete downside risks in plain English with exact numbers when supplied)
- action_plan: string[] (3-4 direct, actionable steps stating clearly what an existing holder vs prospective buyer should do now)
- watchlist_triggers: string[] (3-4 measurable price, earnings, margin, or business triggers that would flip the call to BUY or REDUCE)
- horizon_fit: string (1 clear sentence on how this fits the investor's horizon, style, and risk tolerance)

Constraints:
- No markdown.
- NEVER mention internal model/screening names or tier labels such as "Renaissance", "ACE", "KING", "QUEEN", "JACK", "CORE", or "STRONG_BUY" anywhere in your response. Use everyday investor language instead.
- No generic filler or vague hedging ("after 2 rounds of analysis..."). Give the investor a direct, crystal-clear answer.
- Use plain everyday investor language first; explain any metric in simple terms.
- Must include at least one concrete user-context personalization (holdings/risk/horizon/style) and portfolio impact statement when supplied.
- If a screening signal conflicts with the committee decision, state the risk-control framing clearly in plain words.
- Keep each bullet <= 140 chars.

INPUT:
risk_profile={risk_profile}
user_context={json.dumps(user_context, default=str)[:2400]}
screening_signals={json.dumps(sanitized_screening, default=str)[:1200]}
fundamental={json.dumps(fundamental_payload, default=str)[:2200]}
sentiment={json.dumps(sentiment_payload, default=str)[:1400]}
valuation={json.dumps(valuation_payload, default=str)[:1600]}
debate={json.dumps(debate_payload, default=str)[:1400]}
highlights={json.dumps(highlights[:8], default=str)[:1200]}
"""

    try:
        has_user_id = bool(str(user_id or "").strip())
        has_consent_token = bool(str(consent_token or "").strip())
        if has_user_id != has_consent_token:
            raise ValueError("Kai synthesis authority requires both user_id and consent_token")
        if has_user_id and has_consent_token:
            parsed = await run_kai_synthesis_turn(
                prompt=synthesis_prompt,
                user_id=str(user_id),
                consent_token=str(consent_token),
                timeout_seconds=25.0,
            )
        else:
            if not _require_gemini_ready():
                return _gemini_unavailable_payload("Gemini synthesis unavailable")
            text = await _generate_content_text(
                prompt=synthesis_prompt,
                timeout_seconds=25.0,
                max_output_tokens=KAI_SYNTHESIS_MAX_OUTPUT_TOKENS,
                response_mime_type="application/json",
            )
            parsed = _extract_json(text)
        if not parsed:
            raise ValueError("Empty synthesis JSON")
        return parsed
    except Exception as err:
        logger.warning("[Kai LLM] Debate synthesis failed for %s: %s", ticker, err)
        return {
            "error": f"LLM_SYNTHESIS_FAILED: {err}",
            "fallback": True,
        }


# ============================================================================
# STREAMING GENERATORS - Real-time Token Streaming
# ============================================================================


async def stream_gemini_response(
    prompt: str,
    agent_name: str = "gemini",
    timeout: float = 60.0,
) -> AsyncGenerator[Dict[str, Any], None]:
    """
    Generic streaming generator for Gemini responses.

    Yields events:
    - {"type": "token", "text": "..."} for each token chunk
    - {"type": "complete", "text": "full response"} when done
    - {"type": "error", "message": "..."} on error

    The timeout is a total wall-clock budget. The provider must also produce
    its first event and each subsequent event within bounded idle windows so a
    stalled iterator cannot leave the debate UI open forever.
    """
    if not _require_gemini_ready():
        logger.error("[Gemini Streaming] No client configured: %s", _gemini_unavailable_reason)
        yield {
            "type": "error",
            "message": "The analysis service is temporarily unavailable.",
        }
        return

    logger.info(f"[Gemini Streaming] Starting stream for {agent_name}")

    # Use ASYNC streaming to prevent blocking the event loop.
    if types is None:
        yield {
            "type": "error",
            "message": "Gemini streaming unavailable (google.genai.types missing)",
        }
        return

    config_kwargs: Dict[str, Any] = {
        "temperature": KAI_LLM_TEMPERATURE,
        "max_output_tokens": KAI_LLM_MAX_OUTPUT_TOKENS_DEFAULT,
    }
    if KAI_LLM_THINKING_ENABLED:
        thinking_level = getattr(types.ThinkingLevel, str(KAI_LLM_THINKING_LEVEL).upper(), None)
        if thinking_level is None:
            thinking_level = types.ThinkingLevel.HIGH
        config_kwargs["thinking_config"] = types.ThinkingConfig(
            # Debate progress comes from authored phase events. Do not spend
            # output bandwidth generating hidden chain-of-thought text.
            include_thoughts=False,
            thinking_level=thinking_level,
        )
    config = build_generate_content_config(types, _gemini_model_name, **config_kwargs)

    max_attempts = 3
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.001, timeout)
    started_at = time.perf_counter()
    for attempt in range(1, max_attempts + 1):
        stream = None
        try:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise asyncio.TimeoutError
            # Queueing consumes the same operation budget as provider work.
            await asyncio.wait_for(_gemini_stream_semaphore.acquire(), timeout=remaining)
            try:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise asyncio.TimeoutError
                first_event_timeout = min(15.0, remaining)
                stream = await asyncio.wait_for(
                    _gemini_client.aio.models.generate_content_stream(
                        model=_gemini_model_name,
                        contents=prompt,
                        config=config,
                    ),
                    timeout=first_event_timeout,
                )

                full_text = ""
                token_count = 0
                response_started_at: Optional[float] = None

                while True:
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        raise asyncio.TimeoutError
                    idle_timeout = min(
                        15.0 if response_started_at is None else 20.0,
                        remaining,
                    )
                    try:
                        chunk = await asyncio.wait_for(anext(stream), timeout=idle_timeout)
                    except StopAsyncIteration:
                        break
                    try:
                        emitted = False
                        saw_structured_parts = False
                        if hasattr(chunk, "candidates") and chunk.candidates:
                            for candidate in chunk.candidates:
                                content = getattr(candidate, "content", None)
                                parts = getattr(content, "parts", None) or []
                                saw_structured_parts = saw_structured_parts or bool(parts)
                                for part in parts:
                                    text_value = getattr(part, "text", None)
                                    if not text_value:
                                        continue
                                    is_thought = bool(getattr(part, "thought", False))
                                    if is_thought:
                                        # Internal model reasoning is never part of the
                                        # user-visible debate transcript or parser input.
                                        continue
                                    token_count += 1
                                    full_text += str(text_value)
                                    emitted = True
                                    if response_started_at is None:
                                        response_started_at = time.perf_counter()
                                    if token_count % 10 == 0:
                                        logger.info(
                                            "[Gemini Streaming] Token #%s for %s",
                                            token_count,
                                            agent_name,
                                        )
                                    yield {
                                        "type": "token",
                                        "text": str(text_value),
                                        "agent": agent_name,
                                        "token_source": "response",
                                    }

                        if not emitted and not saw_structured_parts:
                            chunk_text = chunk.text if hasattr(chunk, "text") else ""
                            if chunk_text:
                                token_count += 1
                                full_text += str(chunk_text)
                                if response_started_at is None:
                                    response_started_at = time.perf_counter()
                                if token_count % 10 == 0:
                                    logger.info(
                                        "[Gemini Streaming] Token #%s for %s",
                                        token_count,
                                        agent_name,
                                    )
                                yield {
                                    "type": "token",
                                    "text": str(chunk_text),
                                    "agent": agent_name,
                                    "token_source": "response",
                                }
                    except Exception as e:
                        logger.warning("[Gemini Streaming] Skipped chunk for %s: %s", agent_name, e)
                        continue

            finally:
                _gemini_stream_semaphore.release()

            elapsed_ms = round((time.perf_counter() - started_at) * 1000)
            first_response_ms = (
                round((response_started_at - started_at) * 1000)
                if response_started_at is not None
                else None
            )
            yield {
                "type": "complete",
                "text": full_text,
                "agent": agent_name,
            }
            logger.info(
                "[Gemini Streaming] Complete for %s (chunks=%s, first_response_ms=%s, "
                "elapsed_ms=%s, attempts=%s)",
                agent_name,
                token_count,
                first_response_ms,
                elapsed_ms,
                attempt,
            )
            return
        except asyncio.TimeoutError:
            logger.warning(
                "[Gemini Streaming] Deadline exceeded for %s (attempt=%s/%s)",
                agent_name,
                attempt,
                max_attempts,
            )
            yield {
                "type": "error",
                "message": "Streaming analysis timed out.",
                "agent": agent_name,
            }
            return
        except Exception as e:
            retryable = _is_retryable_stream_error(e)
            if retryable and attempt < max_attempts:
                delay_seconds = min(6.0, 2.0**attempt)
                logger.warning(
                    "[Gemini Streaming] Retryable error for %s (attempt %s/%s): %s. Retrying in %.1fs",
                    agent_name,
                    attempt,
                    max_attempts,
                    e,
                    delay_seconds,
                )
                await asyncio.sleep(delay_seconds)
                continue

            logger.error("[Gemini Streaming] Error for %s: %s", agent_name, e, exc_info=True)
            yield {
                "type": "error",
                "message": "Streaming analysis encountered an internal error.",
                "agent": agent_name,
            }
            return
        finally:
            close = getattr(stream, "aclose", None)
            if callable(close):
                try:
                    await close()
                except Exception:
                    logger.debug(
                        "[Gemini Streaming] Provider stream close failed for %s",
                        agent_name,
                        exc_info=True,
                    )


async def analyze_fundamental_streaming(
    ticker: str,
    user_id: UserID,
    consent_token: str,
    sec_data: Dict[str, Any],
    market_data: Optional[Dict[str, Any]] = None,
    quant_metrics: Optional[Dict[str, Any]] = None,
    user_context: Optional[Dict[str, Any]] = None,
) -> AsyncGenerator[Dict[str, Any], None]:
    """
    Streaming version of fundamental analysis.
    Yields tokens in real-time as Gemini generates them.
    """
    # 1. Validate Consent
    valid, reason, token = validate_token(consent_token, ConsentScope("agent.kai.analyze"))

    if not valid:
        logger.warning(
            "[Fundamental Streaming] Consent validation failed for %s: %s", ticker, reason
        )
        yield {
            "type": "error",
            "message": "Consent token is invalid or insufficient for this operation.",
        }
        return

    if not _require_gemini_ready():
        logger.warning("[Fundamental Streaming] Gemini not ready for %s", ticker)
        yield {"type": "error", "message": "The analysis service is temporarily unavailable."}
        return

    logger.info("[Fundamental Streaming] Starting for %s", ticker)

    # Build context (same as non-streaming version)
    latest_10k = sec_data.get("latest_10k", {})
    user_context = user_context or {}

    risk = user_context.get("risk_tolerance") or user_context.get("risk_profile") or "Balanced"

    context = f"""
    --- SENIOR ANALYST TERMINAL ({ticker}) ---
    Company: {sec_data.get("entity_name", ticker)}
    Risk Profile: {risk}
    
    [Current Fundamentals]
    Revenue: ${format(latest_10k["revenue"], ",") if latest_10k.get("revenue") is not None else "unavailable"}
    Net Income: ${format(latest_10k["net_income"], ",") if latest_10k.get("net_income") is not None else "unavailable"}
    Operating Cash Flow: ${format(latest_10k["operating_cash_flow"], ",") if latest_10k.get("operating_cash_flow") is not None else "unavailable"}
    Free Cash Flow: ${format(latest_10k["free_cash_flow"], ",") if latest_10k.get("free_cash_flow") is not None else "unavailable"}
    
    [3-Year Quant Trends]
    Revenue Trend: {quant_metrics.get("revenue_trend_data") if quant_metrics else "N/A"}
    
    --- MARKET DATA ---
    Current Price: {market_data.get("price", "N/A") if market_data else "N/A"}
    Market Cap: {market_data.get("market_cap", "N/A") if market_data else "N/A"}
    """

    system_instruction = """
You are a Senior Quant Analyst performing a deep fundamental analysis.

Provide your analysis in a conversational, thinking-out-loud style.
Walk through your reasoning step by step.

Cover:
1. Business moat assessment
2. Financial health audit  
3. Growth efficiency review
4. Bull case and bear case
5. Final recommendation (buy/hold/reduce) with confidence

Be specific and cite the numbers provided.
"""

    prompt = f"{system_instruction}\n\nCONTEXT DATA:\n{context}"

    # Stream the response
    async for event in stream_gemini_response(prompt, agent_name="fundamental"):
        yield event
