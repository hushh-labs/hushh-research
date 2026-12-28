"""Kai market insights routes: cached, provider-backed market overview, degrading gracefully."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import math
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from time import time
from typing import Annotated, Any, Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

import httpx
from fastapi import APIRouter, Depends, HTTPException, Path, Query, status
from fastapi.encoders import jsonable_encoder

from api.middleware import require_firebase_auth, verify_user_id_match
from hushh_mcp.market_data import india_market
from hushh_mcp.market_data.fx_rate import fetch_usd_inr_rate
from hushh_mcp.market_data.http_pool import market_http_client
from hushh_mcp.market_data.india_market import assemble_india_payload, load_india_home
from hushh_mcp.market_data.movers import (
    MIN_MOVERS,
    MOVERS_REFRESH_SECONDS,
    assemble_movers,
    complete_movers,
    mover_refresh_regressed,
    observation_time,
    select_movers,
    stale_movers,
)
from hushh_mcp.market_data.yahoo_chart import yahoo_listing_symbol
from hushh_mcp.operons.finance.fetchers import (
    _fetch_yahoo_quotes,
    _provider_in_cooldown,
    fetch_market_company_facts,
    fetch_market_data,
    fetch_market_data_batch,
    fetch_market_news,
    fetch_market_session_history,
    fetch_yahoo_finance_news,
)
from hushh_mcp.services import market_insights_cache as _market_insights_cache_module
from hushh_mcp.services.fmp_call_budget import is_budget_critical, record_fmp_call
from hushh_mcp.services.market_cache_store import get_market_cache_store_service
from hushh_mcp.services.market_insights_cache import market_insights_cache
from hushh_mcp.services.market_news_images import (
    article_image_url,
    enrich_market_news_images,
    publisher_logo_url,
)
from hushh_mcp.services.market_provider_telemetry import record_provider_request
from hushh_mcp.services.market_refresh_policy import (
    seconds_until_us_market_open,
    us_market_is_open,
)
from hushh_mcp.services.owner_placement_guard import hub_content_owner
from hushh_mcp.services.personal_knowledge_model_service import get_pkm_service
from hushh_mcp.services.renaissance_service import TIER_WEIGHTS, get_renaissance_service
from hushh_mcp.services.ria_iam_service import RIAIAMService
from hushh_mcp.services.symbol_master_service import get_symbol_master_service

from . import _shared_last_close as shared_last_close
from ._company_facts import read_company_facts
from ._market_presentation import (
    market_home_response,
    overlay_index_rows,
    quote_observation_fields,
    recommendation_from_target,
    resolve_public_module,
    stock_preview_quote,
)
from ._public_market_cache import PublicModuleCache

logger = logging.getLogger(__name__)

router = APIRouter()

# Bounded path-parameter alias (CWE-400: uncontrolled resource consumption).
_UserId = Annotated[str, Path(min_length=1, max_length=128)]

HOME_FRESH_TTL_SECONDS = 600
HOME_STALE_TTL_SECONDS = 1800

QUOTES_FRESH_TTL_SECONDS = 600
QUOTES_STALE_TTL_SECONDS = 1800
US_MOVERS_KEY = "movers:v2:us"
MOVERS_FRESH_TTL_SECONDS = MOVERS_REFRESH_SECONDS
MOVERS_STALE_TTL_SECONDS = 1800
SECTORS_FRESH_TTL_SECONDS = 600
SECTORS_STALE_TTL_SECONDS = 1800
NEWS_FRESH_TTL_SECONDS = 300
NEWS_STALE_TTL_SECONDS = 1800
SPARKLINES_FRESH_TTL_SECONDS = 600
SPARKLINES_STALE_TTL_SECONDS = 1800
RECOMMENDATION_FRESH_TTL_SECONDS = 600
RECOMMENDATION_STALE_TTL_SECONDS = 1800
FINANCIAL_SUMMARY_FRESH_TTL_SECONDS = 600
FINANCIAL_SUMMARY_STALE_TTL_SECONDS = 1800

DEFAULT_SYMBOLS = ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL"]
DEFAULT_PICK_SOURCE_ID = "default"
QUOTE_SYMBOL_ALIASES: dict[str, str] = {
    "BRKA": "BRK-A",
    "BRKB": "BRK-B",
    "CMCS1": "CMCSA",
}
WATCHLIST_MAX = 8
NEWS_SYMBOL_MAX = 3
NEWS_ROWS_MAX = 12
NEWS_ROWS_PER_SYMBOL_MAX = 2
NEWS_FEED_ROWS_MAX = 75
NEWS_FEED_PAGE_DEFAULT = 12
NEWS_FEED_PAGE_MAX = 20
NEWS_FEED_CURSOR_MAX_LENGTH = 512
QUOTE_FANOUT_CONCURRENCY = 4
RECOMMENDATION_FANOUT_CONCURRENCY = 4
NEWS_FANOUT_CONCURRENCY = 2
PROVIDER_COOLDOWN_BY_STATUS: dict[int, int] = {
    400: 20 * 60,
    401: 15 * 60,
    402: 15 * 60,
    403: 10 * 60,
    404: 20 * 60,
    429: 5 * 60,
}
FMP_GLOBAL_COOLDOWN_KEY = "fmp:global"
VIX_SERIES_KEY = "macro:vix"
VIX_SERIES_MAX_AGE_SECONDS = 24 * 60 * 60

SECTOR_ETF_MAP: dict[str, str] = {
    "Technology": "XLK",
    "Financials": "XLF",
    "Energy": "XLE",
    "Consumer Discretionary": "XLY",
    "Industrials": "XLI",
    "Health Care": "XLV",
    "Consumer Staples": "XLP",
    "Utilities": "XLU",
    "Materials": "XLB",
    "Real Estate": "XLRE",
    "Communication Services": "XLC",
}
_MARKET_REFRESH_TASK: asyncio.Task | None = None
_MARKET_REFRESH_LOCK_KEY = 8_625_401

# Region-aware market status configuration.
#
# Finnhub /stock/market-status accepts an `exchange` code. We map a client's
# IANA timezone to a primary exchange so the "Live market" status reflects the
# user's region instead of always assuming US. US remains the explicit default
# when the timezone is unknown or unmapped. VIX and other macro signals stay
# US-based (shared cache); only the market-status row is region-specific.
DEFAULT_EXCHANGE = "US"

# Per-exchange schedule fallback used when the live provider is unavailable.
# Times are local exchange opens/closes in minutes from midnight, with the
# exchange's IANA timezone. Kept intentionally small and conservative; the live
# provider is the source of truth, this only degrades gracefully.
EXCHANGE_SCHEDULE: dict[str, dict[str, Any]] = {
    "US": {"tz": "America/New_York", "open": 9 * 60 + 30, "close": 16 * 60, "label": "US"},
    "L": {"tz": "Europe/London", "open": 8 * 60, "close": 16 * 60 + 30, "label": "London"},
    "F": {"tz": "Europe/Berlin", "open": 9 * 60, "close": 17 * 60 + 30, "label": "Frankfurt"},
    "PA": {"tz": "Europe/Paris", "open": 9 * 60, "close": 17 * 60 + 30, "label": "Paris"},
    "T": {"tz": "Asia/Tokyo", "open": 9 * 60, "close": 15 * 60, "label": "Tokyo"},
    "HK": {"tz": "Asia/Hong_Kong", "open": 9 * 60 + 30, "close": 16 * 60, "label": "Hong Kong"},
    "SS": {"tz": "Asia/Shanghai", "open": 9 * 60 + 30, "close": 15 * 60, "label": "Shanghai"},
    "NS": {"tz": "Asia/Kolkata", "open": 9 * 60 + 15, "close": 15 * 60 + 30, "label": "India"},
    "AX": {"tz": "Australia/Sydney", "open": 10 * 60, "close": 16 * 60, "label": "Australia"},
    "TO": {"tz": "America/Toronto", "open": 9 * 60 + 30, "close": 16 * 60, "label": "Toronto"},
    "SA": {"tz": "America/Sao_Paulo", "open": 10 * 60, "close": 17 * 60, "label": "Sao Paulo"},
}

# IANA timezone -> Finnhub exchange code. Only the most common zones are mapped;
# anything unmapped falls back to the US default.
_TIMEZONE_EXCHANGE_MAP: dict[str, str] = {
    "America/New_York": "US",
    "America/Detroit": "US",
    "America/Chicago": "US",
    "America/Denver": "US",
    "America/Los_Angeles": "US",
    "America/Phoenix": "US",
    "America/Anchorage": "US",
    "America/Toronto": "TO",
    "America/Vancouver": "TO",
    "America/Sao_Paulo": "SA",
    "Europe/London": "L",
    "Europe/Dublin": "L",
    "Europe/Lisbon": "L",
    "Europe/Berlin": "F",
    "Europe/Zurich": "F",
    "Europe/Vienna": "F",
    "Europe/Amsterdam": "F",
    "Europe/Madrid": "PA",
    "Europe/Paris": "PA",
    "Europe/Brussels": "PA",
    "Asia/Tokyo": "T",
    "Asia/Hong_Kong": "HK",
    "Asia/Shanghai": "SS",
    "Asia/Kolkata": "NS",
    "Asia/Calcutta": "NS",
    "Australia/Sydney": "AX",
    "Australia/Melbourne": "AX",
}

MARKET_STATUS_FRESH_TTL_SECONDS = 600
MARKET_STATUS_STALE_TTL_SECONDS = 1800

# Market-hours-aware refresh policy.
#
# The flat 600s fresh TTL above is the baseline. During US regular trading
# hours, price-sensitive modules (quotes, home, movers, sectors, market status)
# should feel live, so their fresh window is tightened. Outside regular hours
# prices barely move, so the fresh window is relaxed to avoid refreshing the
# whole payload aggressively when there is nothing new to fetch. Non
# price-sensitive modules (news, recommendation, financial summary) are not
# tightened during the open and are relaxed the most when closed.
#
# The stale TTL (serve-stale-while-revalidate ceiling) is left unchanged so
# graceful degradation behavior is unaffected; only the fresh window moves.
MARKET_PRICE_SENSITIVE_PREFIXES = (
    "quotes:",
    "indices:",
    "picks:",
    "home:",
    "movers:",
    "sectors:",
    "macro:",
    "sparklines:",
    "market_status:",
    "market-status:",
)
# Home also contains news/filings, so only its price submodules are cache-only.
MARKET_PRICE_REFRESH_PREFIXES = ("quotes:", "movers:", "sectors:", "macro:", "sparklines:")
# Modules that should stay relatively static and never tighten on the open.
MARKET_LOW_VOLATILITY_PREFIXES = (
    "recommendation:",
    "financial_summary:",
)
# Fresh TTL when US markets are open (price-sensitive modules feel live).
MARKET_OPEN_FRESH_TTL_SECONDS = 120
# Fresh TTL when US markets are closed (price-sensitive modules relax).
MARKET_CLOSED_FRESH_TTL_SECONDS = 1800
# Fresh TTL when closed for low-volatility modules (most relaxed).
MARKET_CLOSED_LOW_VOLATILITY_FRESH_TTL_SECONDS = 3600


def _us_market_is_open(now: datetime | None = None) -> bool:
    """Offline XNYS regular session, including holidays and early closes."""
    return us_market_is_open(now)


def _market_aware_fresh_ttl(key: str, base_fresh_ttl_seconds: int) -> int:
    """Scale a module's fresh TTL by market hours and price sensitivity.

    Returns the base TTL unchanged for keys that are neither price-sensitive nor
    low-volatility, so any future module keeps its caller-provided behavior.
    """
    if key == US_MOVERS_KEY and _us_market_is_open():
        return MOVERS_FRESH_TTL_SECONDS
    if key.startswith(MARKET_LOW_VOLATILITY_PREFIXES):
        if _us_market_is_open():
            return base_fresh_ttl_seconds
        return max(base_fresh_ttl_seconds, MARKET_CLOSED_LOW_VOLATILITY_FRESH_TTL_SECONDS)
    if key.startswith(MARKET_PRICE_SENSITIVE_PREFIXES):
        if _us_market_is_open():
            return min(base_fresh_ttl_seconds, MARKET_OPEN_FRESH_TTL_SECONDS)
        return max(base_fresh_ttl_seconds, MARKET_CLOSED_FRESH_TTL_SECONDS)
    return base_fresh_ttl_seconds


def _exchange_for_timezone(tz_name: str | None) -> str:
    """Map a client IANA timezone to a Finnhub exchange code (US default)."""
    if not tz_name:
        return DEFAULT_EXCHANGE
    cleaned = tz_name.strip()
    if not cleaned:
        return DEFAULT_EXCHANGE
    mapped = _TIMEZONE_EXCHANGE_MAP.get(cleaned)
    if mapped and mapped in EXCHANGE_SCHEDULE:
        return mapped
    return DEFAULT_EXCHANGE


def _normalize_exchange(exchange: str | None) -> str:
    """Validate an explicit exchange code, falling back to US default."""
    if not exchange:
        return DEFAULT_EXCHANGE
    code = exchange.strip().upper()
    return code if code in EXCHANGE_SCHEDULE else DEFAULT_EXCHANGE


def _empty_market_home_payload(
    *,
    user_id: str,
    requested_watchlist_symbols: list[str],
    filtered_symbols: list[dict[str, Any]],
    stale_reason: str,
    provider_status: dict[str, str] | None = None,
    market_mode: str = "personalized",
) -> dict[str, Any]:
    status_map = provider_status or {"home": "failed"}
    generated_at = _now_iso()
    is_personalized = market_mode == "personalized"
    return {
        "layout_version": "kai_home_v2",
        "user_id": user_id,
        "generated_at": generated_at,
        "stale": True,
        "stale_reason": stale_reason,
        "cache_age_seconds": 0,
        "provider_status": status_map,
        "hero": {
            "total_value": None,
            "day_change_value": None,
            "day_change_pct": None,
            "sparkline_points": [],
            "as_of": generated_at,
            "source_tags": ["Unavailable"],
            "degraded": True,
            "holdings_count": 0 if is_personalized else None,
            "portfolio_value_bucket": None,
        },
        "watchlist": [],
        "pick_sources": [_default_pick_source()],
        "active_pick_source": DEFAULT_PICK_SOURCE_ID,
        "pick_rows": [],
        "renaissance_list": [],
        "movers": {
            "gainers": [],
            "losers": [],
            "active": [],
            "as_of": generated_at,
            "source_tags": ["Unavailable"],
            "degraded": True,
        },
        "sector_rotation": [],
        "news_tape": [],
        "signals": [],
        "meta": {
            "stale": True,
            "stale_reason": stale_reason,
            "provider_status": status_map,
            "cache_age_seconds": 0,
            "cache_tier": "live",
            "cache_hit": False,
            "warm_source": "request",
            "market_mode": market_mode,
            "baseline_cache_tier": "live" if not is_personalized else None,
            "personalized_cache_tier": "live" if is_personalized else None,
            "provider_cooldowns": market_insights_cache.provider_cooldown_snapshot(),
            "symbol_quality": {
                "requested_count": len(requested_watchlist_symbols),
                "accepted_count": 0,
                "filtered_count": len(filtered_symbols),
            },
            "filtered_symbols": filtered_symbols,
        },
        # Backward compatibility fields.
        "market_overview": [],
        "spotlights": [],
        "themes": [],
    }


def _default_pick_source() -> dict[str, Any]:
    return {
        "id": DEFAULT_PICK_SOURCE_ID,
        "label": "Default list",
        "kind": "default",
        "state": "ready",
        "is_default": True,
        "share_status": None,
        "share_origin": "default",
        "share_granted_at": None,
    }


def _normalize_pick_source(value: str | None) -> str:
    normalized = str(value or "").strip()
    if not normalized:
        return DEFAULT_PICK_SOURCE_ID
    if normalized.lower() == DEFAULT_PICK_SOURCE_ID:
        return DEFAULT_PICK_SOURCE_ID
    if normalized.startswith("ria:"):
        return normalized
    return DEFAULT_PICK_SOURCE_ID


def _repair_quote_symbol(symbol: str | None) -> tuple[str, bool]:
    normalized = str(symbol or "").strip().upper()
    if not normalized:
        return "", False

    alias_target = QUOTE_SYMBOL_ALIASES.get(normalized)
    if alias_target:
        return alias_target, True

    dotted = normalized.replace(".", "-")
    if dotted != normalized:
        return dotted, True

    return normalized, False


def _pick_source_roster_signature(ria_sources: list[dict[str, Any]]) -> str:
    if not ria_sources:
        return "none"

    parts: list[str] = []
    for item in ria_sources:
        artifact_identity = (
            str(item.get("artifact_id") or "").strip() or str(item.get("upload_id") or "").strip()
        )
        parts.append(
            ":".join(
                [
                    str(item.get("id") or "").strip(),
                    str(item.get("state") or "").strip(),
                    str(item.get("share_status") or "").strip(),
                    artifact_identity,
                    str(item.get("source_data_version") or "").strip(),
                    str(item.get("artifact_updated_at") or "").strip(),
                ]
            )
        )
    return "|".join(sorted(parts))


def _market_home_cache_key(
    *,
    user_id: str,
    canonical_watchlist_key: str,
    days_back: int,
    active_pick_source: str,
    roster_signature: str,
    personalized: bool,
    exchange: str = DEFAULT_EXCHANGE,
) -> str:
    exchange_code = _normalize_exchange(exchange)
    exchange_suffix = "" if exchange_code == DEFAULT_EXCHANGE else f":x={exchange_code}"
    if not personalized:
        return (
            f"home:v6:baseline:{canonical_watchlist_key}:{days_back}:{DEFAULT_PICK_SOURCE_ID}"
            f"{exchange_suffix}"
        )
    return (
        f"home:v6:{user_id}:{canonical_watchlist_key}:{days_back}:{active_pick_source}:"
        f"{roster_signature}{exchange_suffix}"
    )


async def _resolve_pick_source_rows(
    user_id: str,
    active_pick_source: str,
    *,
    ria_sources: list[dict[str, Any]] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
    renaissance_service = get_renaissance_service()
    default_rows = await renaissance_service.get_all_investable()
    sources = [_default_pick_source()]
    ria_iam = RIAIAMService()

    if ria_sources is None:
        try:
            ria_sources = await ria_iam.list_investor_pick_sources(user_id)
        except Exception as exc:
            logger.debug(
                "[Kai Market] investor pick sources unavailable for %s: %s",
                user_id,
                type(exc).__name__,
            )
            ria_sources = []

    if ria_sources:
        sources.extend(ria_sources)

    if active_pick_source != DEFAULT_PICK_SOURCE_ID:
        try:
            resolved = await ria_iam.resolve_investor_pick_source(user_id, active_pick_source)
            package = resolved.get("package") if resolved else None
            ria_rows = package.get("top_picks") if isinstance(package, dict) else None
            if isinstance(ria_rows, list) and resolved:
                canonical_source = {
                    key: value
                    for key, value in resolved.items()
                    if key not in {"package", "snapshot"}
                }
                sources = [
                    source
                    for source in sources
                    if str(source.get("id") or "") != canonical_source["id"]
                ]
                sources.append(canonical_source)
                return ria_rows, sources, str(canonical_source["id"])
        except Exception as exc:
            logger.debug(
                "[Kai Market] pick source %s unavailable for %s: %s",
                active_pick_source,
                user_id,
                type(exc).__name__,
            )

    return default_rows, sources, DEFAULT_PICK_SOURCE_ID


def _finnhub_api_key() -> str:
    return (os.getenv("FINNHUB_API_KEY") or "").strip()


def _pmp_api_key() -> str:
    return (os.getenv("PMP_API_KEY") or os.getenv("FMP_API_KEY") or "").strip()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _safe_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        out = float(value)
        return out
    try:
        text = str(value).strip().replace(",", "")
        if not text:
            return None
        return float(text)
    except Exception:
        return None


def _parse_percent_points(value: Any) -> float | None:
    """Parse a provider percentage expressed in percentage points.

    FMP's mover endpoints can return either a JSON number (``1.25``) or a
    percent-suffixed string (``"1.25%"``). The public ``change_pct`` contract
    is always percentage points, never a ratio and never a currency delta.
    """
    if isinstance(value, str):
        value = value.strip().replace(",", "")
        if value.endswith("%"):
            value = value[:-1].strip()
    parsed = _safe_float(value)
    return parsed if parsed is not None and math.isfinite(parsed) else None


def _safe_int(value: Any) -> int | None:
    out = _safe_float(value)
    if out is None:
        return None
    try:
        return int(out)
    except Exception:
        return None


def _pick_row_value(row: Any, key: str, default: Any = None) -> Any:
    if isinstance(row, dict):
        value = row.get(key, default)
        return default if value is None else value
    value = getattr(row, key, default)
    return default if value is None else value


def _count_screening_rows(screening_sections: list[dict[str, Any]] | None) -> int:
    if not isinstance(screening_sections, list):
        return 0
    total = 0
    for section in screening_sections:
        if not isinstance(section, dict):
            continue
        rows = section.get("rows")
        if isinstance(rows, list):
            total += len(rows)
    return total


def _is_recommendation_gap_text(detail: str | None) -> bool:
    text = str(detail or "").strip().lower()
    if not text:
        return True
    return text in {
        "no live recommendation feed available.",
        "recommendation unavailable.",
        "target consensus unavailable.",
    }


def _quote_session_phrase(quote: dict[str, Any] | None) -> str:
    if not isinstance(quote, dict):
        return "in the latest session"
    is_closed = str(quote.get("market_state") or "").strip().lower() == "closed"
    is_stale = bool(quote.get("is_stale") or quote.get("degraded"))
    raw_as_of = str(quote.get("quoted_at") or quote.get("as_of") or "").strip()
    if raw_as_of:
        try:
            parsed = datetime.fromisoformat(raw_as_of.replace("Z", "+00:00")).astimezone(
                timezone.utc
            )
            today_utc = datetime.now(timezone.utc).date()
            if parsed.date() != today_utc or is_closed or is_stale:
                return f"on {parsed.strftime('%b')} {parsed.day}"
        except ValueError:
            pass
    if is_closed or is_stale:
        return "in the latest session"
    return "today"


def _fallback_recommendation_from_quote(
    symbol: str, quote: dict[str, Any] | None
) -> dict[str, Any]:
    change_pct = _safe_float((quote or {}).get("change_percent"))
    session_phrase = _quote_session_phrase(quote)
    if change_pct is None:
        return {
            "signal": "HOLD",
            "detail": "Using a neutral stance while analyst consensus refreshes.",
            "source": "Momentum Fallback",
            "degraded": True,
        }
    if change_pct >= 1.5:
        return {
            "signal": "BUY",
            "detail": f"{symbol} showed positive momentum {session_phrase} while analyst consensus refreshes.",
            "source": "Momentum Fallback",
            "degraded": True,
        }
    if change_pct <= -1.5:
        return {
            "signal": "REDUCE",
            "detail": f"{symbol} was under pressure {session_phrase} while analyst consensus refreshes.",
            "source": "Momentum Fallback",
            "degraded": True,
        }
    return {
        "signal": "HOLD",
        "detail": f"{symbol} is trading near a neutral range while analyst consensus refreshes.",
        "source": "Momentum Fallback",
        "degraded": True,
    }


def _recommendation_bias_from_tier(tier: str | None) -> str:
    normalized = str(tier or "").strip().upper()
    if normalized == "ACE":
        return "STRONG_BUY"
    if normalized == "KING":
        return "BUY"
    if normalized == "QUEEN":
        return "HOLD_TO_BUY"
    if normalized == "JACK":
        return "HOLD"
    return "NEUTRAL"


def _spotlight_rank(row: dict[str, Any]) -> tuple[int, float]:
    score = 0
    if not bool(row.get("degraded")):
        score += 3
    recommendation = str(row.get("recommendation") or "").upper().strip()
    if recommendation == "BUY":
        score += 3
    elif recommendation == "REDUCE":
        score += 2
    elif recommendation == "HOLD":
        score += 1

    detail = str(row.get("recommendation_detail") or "").strip()
    if detail and not _is_recommendation_gap_text(detail):
        score += 2

    headline = str(row.get("headline") or "").strip()
    if headline:
        score += 2

    if _safe_float(row.get("price")) is not None:
        score += 1

    return score, abs(_safe_float(row.get("change_pct")) or 0.0)


def _spotlight_confidence(row: dict[str, Any]) -> float:
    confidence = 0.45
    if not bool(row.get("degraded")):
        confidence += 0.2

    recommendation = str(row.get("recommendation") or "").upper().strip()
    if recommendation == "BUY":
        confidence += 0.12
    elif recommendation == "REDUCE":
        confidence += 0.1
    elif recommendation == "HOLD":
        confidence += 0.06

    detail = str(row.get("recommendation_detail") or "").strip()
    if detail and not _is_recommendation_gap_text(detail):
        confidence += 0.08

    if str(row.get("headline") or "").strip():
        confidence += 0.06

    change_abs = abs(_safe_float(row.get("change_pct")) or 0.0)
    if change_abs >= 2.5:
        confidence += 0.08
    elif change_abs >= 1.0:
        confidence += 0.04

    return round(max(0.35, min(0.95, confidence)), 2)


def _spotlight_story(row: dict[str, Any]) -> str:
    recommendation = str(row.get("recommendation") or "HOLD").upper().strip()
    detail = str(row.get("recommendation_detail") or "").strip()
    if detail and not _is_recommendation_gap_text(detail):
        return detail

    symbol = str(row.get("symbol") or "This name").strip() or "This name"
    change_pct = _safe_float(row.get("change_pct"))
    session_phrase = _quote_session_phrase(row)
    momentum = (
        f" ({change_pct:+.2f}% {session_phrase})"
        if isinstance(change_pct, float) and not (change_pct != change_pct)
        else ""
    )

    if recommendation == "BUY":
        return f"{symbol} shows positive momentum{momentum} while consensus updates refresh."
    if recommendation == "REDUCE":
        return f"{symbol} is showing downside pressure{momentum}; monitor risk closely."
    return f"{symbol} is range-bound{momentum} with a neutral near-term setup."


def _scheduled_market_status_fallback(exchange: str = DEFAULT_EXCHANGE) -> dict[str, Any]:
    code = _normalize_exchange(exchange)
    schedule = EXCHANGE_SCHEDULE.get(code, EXCHANGE_SCHEDULE[DEFAULT_EXCHANGE])
    region_label = str(schedule.get("label") or code)
    try:
        local_now = datetime.now(ZoneInfo(str(schedule["tz"])))
        weekday = local_now.weekday()
        minutes_now = local_now.hour * 60 + local_now.minute
        open_minutes = int(schedule["open"])
        close_minutes = int(schedule["close"])

        if code == "US":
            from hushh_mcp.services.market_refresh_policy import us_market_is_open

            value = (
                "Open (regular hours)"
                if us_market_is_open(local_now)
                else "Closed (exchange calendar)"
            )
        elif weekday >= 5:
            value = "Closed (weekend)"
        elif minutes_now < open_minutes:
            value = "Closed (pre-market)"
        elif minutes_now >= close_minutes:
            value = "Closed (after-hours)"
        else:
            value = "Open (regular hours)"

        as_of = local_now.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        return {
            "label": "Market Status",
            "value": value,
            "delta_pct": None,
            "as_of": as_of,
            "source": f"{region_label} Session Schedule",
            "degraded": True,
            "exchange": code,
        }
    except Exception:
        return {
            "label": "Market Status",
            "value": "Status delayed",
            "delta_pct": None,
            "as_of": None,
            "source": "Unavailable",
            "degraded": True,
            "exchange": code,
        }


def _normalize_symbols(raw: str | None) -> list[str]:
    if not raw:
        return DEFAULT_SYMBOLS
    parts = [part.strip().upper() for part in raw.split(",")]
    out: list[str] = []
    for part in parts:
        if not part:
            continue
        if len(part) > 10:
            continue
        if part not in out:
            out.append(part)
        if len(out) >= WATCHLIST_MAX:
            break
    return out or DEFAULT_SYMBOLS


def _select_news_symbols(raw_symbols: str | None) -> list[str]:
    """Return the bounded, provider-safe symbol set for a public news bundle."""
    symbol_master = get_symbol_master_service()
    selected: list[str] = []
    for raw_symbol in _normalize_symbols(raw_symbols):
        classification = symbol_master.classify(raw_symbol)
        if not classification.tradable:
            continue
        symbol = str(classification.symbol or "").strip().upper()
        if symbol and symbol not in selected:
            selected.append(symbol)
        if len(selected) >= NEWS_SYMBOL_MAX:
            break
    return selected or DEFAULT_SYMBOLS[:NEWS_SYMBOL_MAX]


def _market_news_image_url(article: dict[str, Any]) -> str | None:
    for key in ("image_url", "urlToImage", "image"):
        image = article_image_url(article.get(key))
        if image:
            return image
    return None


def _market_news_publisher_logo(article: dict[str, Any]) -> str | None:
    source = article.get("source")
    publisher = source.get("url") if isinstance(source, dict) else None
    source_name = str(source.get("name") or "").strip() if isinstance(source, dict) else None
    return publisher_logo_url(publisher, source_name=source_name) or publisher_logo_url(
        article.get("url"), source_name=source_name
    )


def _market_news_feed_cache_key(symbols: list[str], days_back: int) -> str:
    canonical_symbols = ",".join(sorted(set(symbols)))
    return f"news_feed:v6:{canonical_symbols}:{days_back}"


def _market_news_snapshot_id(rows: list[dict[str, Any]]) -> str:
    encoded = json.dumps(
        rows,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:24]


def _encode_market_news_cursor(snapshot_id: str, offset: int) -> str:
    payload = json.dumps(
        {"v": 1, "s": snapshot_id, "o": max(0, int(offset))},
        separators=(",", ":"),
    ).encode("utf-8")
    return base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")


def _decode_market_news_cursor(cursor: str | None) -> tuple[str, int] | None:
    value = str(cursor or "").strip()
    if not value:
        return None
    if len(value) > NEWS_FEED_CURSOR_MAX_LENGTH:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Invalid cursor",
        )
    try:
        padded = value + ("=" * (-len(value) % 4))
        decoded = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
        payload = json.loads(decoded)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Invalid cursor",
        ) from exc
    if (
        not isinstance(payload, dict)
        or payload.get("v") != 1
        or not isinstance(payload.get("s"), str)
        or not isinstance(payload.get("o"), int)
        or int(payload["o"]) < 0
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Invalid cursor",
        )
    return str(payload["s"]), int(payload["o"])


def _news_published_at(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        return ""
    cleaned = value.strip()
    try:
        stamp = datetime.fromisoformat(cleaned.replace("Z", "+00:00"))
    except ValueError:
        try:
            stamp = parsedate_to_datetime(cleaned)
        except (TypeError, ValueError):
            return ""
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    else:
        stamp = stamp.astimezone(timezone.utc)
    if stamp.year < 2000:
        return ""
    return stamp.isoformat()


_NEWS_TICKER_ALIASES: dict[str, tuple[str, ...]] = {
    "AAPL": ("apple", "iphone", "ipad", "macbook", "tim cook"),
    "NVDA": ("nvidia", "jensen huang", "geforce", "blackwell", "cuda"),
    "MSFT": ("microsoft", "azure", "satya nadella", "xbox", "copilot"),
    "AMZN": ("amazon", "aws", "prime video", "andy jassy"),
    "GOOGL": ("google", "alphabet", "youtube", "waymo", "deepmind"),
    "GOOG": ("google", "alphabet", "youtube", "waymo", "deepmind"),
    "META": ("meta platforms", "facebook", "instagram", "whatsapp", "mark zuckerberg"),
    "TSLA": ("tesla", "elon musk", "cybertruck", "supercharger"),
    "BRK.B": ("berkshire", "berkshire hathaway", "warren buffett"),
    "BRK-B": ("berkshire", "berkshire hathaway", "warren buffett"),
    "JNJ": ("johnson & johnson", "johnson and johnson"),
    "COST": ("costco",),
    "JPM": ("jpmorgan", "jp morgan", "jamie dimon", "chase bank"),
    "XOM": ("exxon", "exxonmobil", "exxon mobil"),
    "CVX": ("chevron",),
    "VOO": ("vanguard s&p 500", "s&p 500 etf"),
    "SPY": ("spdr s&p 500", "s&p 500 etf"),
    "QQQ": ("invesco qqq", "nasdaq 100", "nasdaq-100"),
    "SCHD": ("schwab u.s. dividend", "schwab us dividend"),
    "AMD": ("advanced micro devices", "lisa su"),
    "INTC": ("intel",),
    "NFLX": ("netflix",),
    "DIS": ("disney", "walt disney"),
    "WMT": ("walmart",),
    "UNH": ("unitedhealth", "united health"),
    "BAC": ("bank of america",),
    "BA": ("boeing",),
    "ORCL": ("oracle",),
    "CRM": ("salesforce",),
    "AVGO": ("broadcom",),
    "V": ("visa",),
    "MA": ("mastercard",),
    "KO": ("coca-cola", "coca cola"),
    "PEP": ("pepsico", "pepsi"),
    "PG": ("procter & gamble", "procter and gamble"),
    "LLY": ("eli lilly", "lilly"),
}


def _text_mentions_symbol(text: str, symbol: str) -> bool:
    clean_sym = str(symbol or "").strip().upper()
    if not clean_sym or not text:
        return False
    lowered = text.lower()
    # Explicit $TICKER or uppercase/word-boundary ticker match (avoid false positives on short English words like "V" or "A")
    if len(clean_sym) >= 2:
        if re.search(rf"(?<![A-Za-z0-9]){re.escape(clean_sym)}(?![A-Za-z0-9])", text):
            return True
    elif re.search(rf"\${re.escape(clean_sym)}(?![A-Za-z0-9])", text):
        return True
    for alias in _NEWS_TICKER_ALIASES.get(clean_sym, ()):
        if re.search(rf"(?<![a-z0-9]){re.escape(alias)}(?![a-z0-9])", lowered):
            return True
    return False


def _resolve_news_article_symbol(
    *,
    requested_symbol: str,
    title: str,
    summary: str,
    allowed_symbols: set[str] | None = None,
) -> str | None:
    """Verify the article genuinely belongs to requested_symbol or re-attribute to the primary headline match."""
    clean_req = str(requested_symbol or "").strip().upper()
    if not clean_req or clean_req in {"MARKET", "GENERAL", "NEWS", "MACRO"}:
        return clean_req or "MARKET"

    # Match headline first (strongest signal), then summary.
    if _text_mentions_symbol(title, clean_req):
        return clean_req

    # Check if the headline explicitly focuses on a different well-known ticker
    headline_other_matches: list[str] = []
    for candidate in _NEWS_TICKER_ALIASES:
        if candidate == clean_req:
            continue
        if _text_mentions_symbol(title, candidate):
            headline_other_matches.append(candidate)

    if _text_mentions_symbol(summary, clean_req):
        # If the headline is exclusively about another allowed symbol (e.g. Amazon article
        # inside MSFT's upstream feed), attribute to the headline's primary stock instead.
        if headline_other_matches:
            for alt in headline_other_matches:
                if allowed_symbols is None or alt in allowed_symbols:
                    return alt
        return clean_req

    # Neither headline nor summary mentions requested_symbol: only keep if headline directly
    # matches another requested/owned symbol, otherwise drop unrelated ticker noise (e.g. RMX Industries).
    if headline_other_matches and allowed_symbols:
        for alt in headline_other_matches:
            if alt in allowed_symbols:
                return alt
    return None


def _normalize_market_news_rows(
    rows: list[dict[str, Any]],
    *,
    symbol: str,
    allowed_symbols: set[str] | None = None,
    require_symbol_relevance: bool = False,
    max_age_days: int = 14,
) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    generic_fallback: list[dict[str, Any]] = []
    now_dt = datetime.fromtimestamp(_market_insights_cache_module.time.time(), tz=timezone.utc)
    cutoff = now_dt - timedelta(days=max(1, int(max_age_days)))
    for article in rows:
        if not isinstance(article, dict):
            continue
        title = _repair_mojibake(str(article.get("title") or "").strip())
        url = str(article.get("url") or "").strip()
        if not title or not url:
            continue
        published_at = _news_published_at(article.get("publishedAt"))
        if published_at:
            try:
                parsed_pub = datetime.fromisoformat(published_at.replace("Z", "+00:00"))
                if parsed_pub.tzinfo is None:
                    parsed_pub = parsed_pub.replace(tzinfo=timezone.utc)
                if parsed_pub < cutoff:
                    continue
            except ValueError:
                published_at = ""
        summary = _repair_mojibake(str(article.get("description") or "").strip())
        resolved_symbol = _resolve_news_article_symbol(
            requested_symbol=symbol,
            title=title,
            summary=summary,
            allowed_symbols=allowed_symbols,
        )
        source = article.get("source")
        source_name = str(source.get("name") or "").strip() if isinstance(source, dict) else ""
        row_payload = {
            "symbol": resolved_symbol or (str(symbol or "").strip().upper() or "MARKET"),
            "title": title,
            "summary": summary or None,
            "url": url,
            "published_at": published_at,
            "source_name": source_name or "Market news",
            "source_logo_url": _market_news_publisher_logo(article),
            "provider": str(article.get("provider") or "unknown"),
            "image_url": _market_news_image_url(article),
            "image_thumbnail_url": _market_news_image_url(
                {"image_url": article.get("image_thumbnail_url")}
            ),
            "sentiment_hint": None,
            "degraded": False,
        }
        if not resolved_symbol:
            if require_symbol_relevance:
                # Keep generic entity-free updates only as a last-resort fallback when
                # an entire feed has zero ticker-matched rows (e.g. closed-market stubs),
                # while always rejecting unrelated named tickers/companies (e.g. RMX, SpaceX).
                has_unrelated_ticker = bool(re.search(r"\b[A-Z]{2,5}\b", title))
                has_other_company = any(
                    _text_mentions_symbol(title, cand) for cand in _NEWS_TICKER_ALIASES
                )
                if not has_unrelated_ticker and not has_other_company:
                    generic_fallback.append(row_payload)
                continue
        normalized.append(row_payload)
    if normalized:
        return normalized
    return generic_fallback


def _canonical_market_news_url(raw_url: str) -> str:
    """Normalize only tracking noise; preserve the publisher and article path."""
    try:
        parts = urlsplit(raw_url.strip())
    except ValueError:
        return raw_url.strip()
    query = urlencode(
        sorted(
            (key, value)
            for key, value in parse_qsl(parts.query, keep_blank_values=True)
            if not key.lower().startswith("utm_") and key.lower() not in {"fbclid", "gclid"}
        )
    )
    return urlunsplit(
        (parts.scheme.lower(), parts.netloc.lower(), parts.path.rstrip("/"), query, "")
    )


def _round_robin_market_news_rows(
    rows: list[dict[str, Any]],
    *,
    symbols: list[str],
    limit: int,
    per_symbol_cap: int | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Deduplicate public stories and fairly interleave the requested symbols."""
    buckets: dict[str, list[dict[str, Any]]] = {symbol: [] for symbol in symbols}
    seen_urls: set[str] = set()
    seen_headlines: set[str] = set()
    duplicate_count = 0
    for row in sorted(
        rows,
        key=lambda item: str(item.get("published_at") or ""),
        reverse=True,
    ):
        symbol = str(row.get("symbol") or "").strip().upper()
        title = " ".join(str(row.get("title") or "").lower().split())
        url = _canonical_market_news_url(str(row.get("url") or ""))
        if not symbol or symbol not in buckets or not title or not url:
            continue
        if title in seen_headlines or url in seen_urls:
            duplicate_count += 1
            continue
        seen_headlines.add(title)
        seen_urls.add(url)
        buckets[symbol].append({**row, "url": url})

    # The visible viewport may show only three cards. Ordering buckets by each
    # symbol's newest valid story prevents the first holdings in a portfolio
    # from permanently owning those slots while preserving round-robin caps.
    ordered_symbols = sorted(
        symbols,
        key=lambda symbol: str((buckets.get(symbol) or [{}])[0].get("published_at") or ""),
        reverse=True,
    )
    selected: list[dict[str, Any]] = []
    depth = 0
    while len(selected) < limit:
        added = False
        for symbol in ordered_symbols:
            bucket = buckets.get(symbol) or []
            if per_symbol_cap is not None and depth >= per_symbol_cap:
                continue
            if depth >= len(bucket):
                continue
            selected.append(bucket[depth])
            added = True
            if len(selected) >= limit:
                break
        if not added:
            break
        depth += 1
    return selected, duplicate_count


_ORIGINAL_FETCH_MARKET_NEWS = fetch_market_news


async def _fetch_yahoo_news_in_window(symbol: str, days_back: int) -> list[dict[str, Any]]:
    now = datetime.now(timezone.utc)
    cutoff = now - timedelta(days=days_back)
    articles = await fetch_yahoo_finance_news(symbol, news_count=12)
    return [
        item
        for item in articles
        if isinstance(item, dict)
        and (published := observation_time(item.get("publishedAt") or item.get("published_at")))
        is not None
        and cutoff <= published <= now
    ]


async def _fetch_enriched_symbol_news(
    symbol: str,
    *,
    user_id: str,
    consent_token: str | None,
    days_back: int,
) -> tuple[list[dict[str, Any]], str]:
    """Fetch and image-enrich public news for one symbol with shared L1 singleflight reuse.

    Market Home and All News (/market/news) share the per-symbol cache so
    navigating from Home to All News does not cold-refetch headlines and photos.
    When tests monkeypatch ``fetch_market_news``, caching is bypassed to keep
    unit test doubles isolated.
    """
    from hushh_mcp.services.market_refresh_policy import provider_news_cache_ttl_seconds

    use_symbol_cache = fetch_market_news is _ORIGINAL_FETCH_MARKET_NEWS
    sym_cache_key = f"news_sym:v2:{symbol}:{days_back}"
    fresh_ttl = max(NEWS_FRESH_TTL_SECONDS, provider_news_cache_ttl_seconds())

    async def _load_one() -> list[dict[str, Any]]:
        used_yahoo_fallback = False
        try:
            articles = await fetch_market_news(
                symbol,
                user_id,
                consent_token,
                days_back=days_back,
            )
        except Exception as exc:
            if use_symbol_cache and not isinstance(exc, PermissionError):
                fallback = await _fetch_yahoo_news_in_window(symbol, days_back)
                if fallback:
                    return fallback
            raise
        resolved = list(articles or [])
        if not resolved and use_symbol_cache:
            resolved = await _fetch_yahoo_news_in_window(symbol, days_back)
            used_yahoo_fallback = True
        if resolved and not used_yahoo_fallback:
            resolved = await enrich_market_news_images(symbol, resolved)
        return resolved

    if not use_symbol_cache:
        try:
            direct_rows = await _load_one()
        except Exception as exc:
            logger.debug("[Kai Market] news failed for %s: %s", symbol, type(exc).__name__)
            return [], _provider_status_from_exception(exc)
        return direct_rows, ("ok" if direct_rows else "partial")

    try:
        cached = await market_insights_cache.get_or_refresh(
            sym_cache_key,
            fresh_ttl_seconds=fresh_ttl,
            stale_ttl_seconds=max(NEWS_STALE_TTL_SECONDS, fresh_ttl * 2),
            fetcher=_load_one,
            serve_stale_while_revalidate=True,
        )
        resolved_rows = cached.value if isinstance(cached.value, list) else []
        return resolved_rows, ("ok" if resolved_rows else "partial")
    except Exception as exc:
        logger.debug(
            "[Kai Market] news failed for %s: %s",
            symbol,
            type(exc).__name__,
        )
        return [], _provider_status_from_exception(exc)


async def _get_market_news_feed_page(
    *,
    user_id: str,
    symbols: list[str],
    days_back: int,
    cursor: str | None,
    limit: int,
    consent_token: str | None,
) -> dict[str, Any]:
    """Slice one cached public-news snapshot. Provider work never happens per page."""
    cache_key = _market_news_feed_cache_key(symbols, days_back)

    async def fetch_news_bundle() -> dict[str, Any]:
        statuses: dict[str, str] = {}
        rows: list[dict[str, Any]] = []
        semaphore = asyncio.Semaphore(NEWS_FANOUT_CONCURRENCY)

        async def fetch_symbol_news(
            symbol: str,
        ) -> tuple[str, list[dict[str, Any]], str]:
            async with semaphore:
                articles, status_value = await _fetch_enriched_symbol_news(
                    symbol,
                    user_id=user_id,
                    consent_token=consent_token,
                    days_back=days_back,
                )
                return symbol, articles, status_value

        allowed_feed_symbols = {str(sym).strip().upper() for sym in symbols if sym}
        for symbol, articles, status_value in await asyncio.gather(
            *(fetch_symbol_news(symbol) for symbol in symbols)
        ):
            statuses[f"news:{symbol}"] = status_value
            rows.extend(
                _normalize_market_news_rows(
                    articles,
                    symbol=symbol,
                    allowed_symbols=allowed_feed_symbols,
                    require_symbol_relevance=True,
                )
            )

        deduped, duplicate_count = _round_robin_market_news_rows(
            rows,
            symbols=symbols,
            limit=NEWS_FEED_ROWS_MAX,
        )
        # The short Market preview balances subjects; All News is a time-ordered feed.
        deduped.sort(key=lambda row: row.get("published_at") or "", reverse=True)
        return {
            "rows": deduped,
            "provider_status": statuses,
            "generated_at": _now_iso(),
            "coverage": {
                "requested_symbol_count": len(symbols),
                "represented_symbol_count": len({str(row.get("symbol") or "") for row in deduped}),
                "duplicate_count": duplicate_count,
            },
        }

    news_value, stale, age_seconds, cache_tier, cache_hit = await _get_or_refresh_public_module(
        key=cache_key,
        fresh_ttl_seconds=NEWS_FRESH_TTL_SECONDS,
        stale_ttl_seconds=NEWS_STALE_TTL_SECONDS,
        fetcher=fetch_news_bundle,
        warm_source="request",
    )
    bundle = news_value if isinstance(news_value, dict) else {}
    rows = bundle.get("rows") if isinstance(bundle.get("rows"), list) else []
    snapshot_id = _market_news_snapshot_id(rows)
    decoded_cursor = _decode_market_news_cursor(cursor)
    offset = 0
    if decoded_cursor:
        cursor_snapshot_id, offset = decoded_cursor
        if cursor_snapshot_id != snapshot_id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Market news refreshed. Start again to see the latest headlines.",
            )

    page_limit = min(max(1, int(limit)), NEWS_FEED_PAGE_MAX)
    items = rows[offset : offset + page_limit]
    next_offset = offset + len(items)
    has_more = next_offset < len(rows)
    return {
        "items": items,
        "next_cursor": (_encode_market_news_cursor(snapshot_id, next_offset) if has_more else None),
        "has_more": has_more,
        "snapshot_id": snapshot_id,
        "generated_at": str(bundle.get("generated_at") or _now_iso()),
        "stale": bool(stale),
        "cache": {
            "tier": cache_tier,
            "age_seconds": max(0, int(age_seconds)),
            "hit": bool(cache_hit),
        },
        "provider_status": (
            bundle.get("provider_status") if isinstance(bundle.get("provider_status"), dict) else {}
        ),
    }


def _provider_status_from_exception(exc: Exception) -> str:
    if isinstance(exc, httpx.HTTPStatusError):
        code = exc.response.status_code if exc.response is not None else 0
        if code in {401, 402, 403, 429}:
            return "partial"
    return "failed"


def _provider_cooldown_seconds(status_code: int | None) -> int:
    if status_code is None:
        return 0
    return PROVIDER_COOLDOWN_BY_STATUS.get(int(status_code), 0)


def _coerce_consent_token(raw: Any) -> str:
    if isinstance(raw, str):
        token = raw.strip()
        if token:
            return token
    token_attr = getattr(raw, "token", None)
    if isinstance(token_attr, str) and token_attr.strip():
        return token_attr.strip()
    if isinstance(raw, dict):
        nested = raw.get("token")
        if isinstance(nested, str) and nested.strip():
            return nested.strip()
    return ""


def _summary_count(summary: dict[str, Any] | None) -> int:
    if not isinstance(summary, dict):
        return 0
    for key in ("attribute_count", "holdings_count", "item_count"):
        value = summary.get(key)
        parsed = _safe_int(value)
        if parsed is not None:
            return max(0, parsed)
    return 0


def _cache_tier_rank(value: str) -> int:
    if value == "live":
        return 3
    if value == "postgres":
        return 2
    return 1


def _merge_cache_tier(current: str, candidate: str) -> str:
    if _cache_tier_rank(candidate) > _cache_tier_rank(current):
        return candidate
    return current


async def _get_or_refresh_public_module(
    *,
    key: str,
    fresh_ttl_seconds: int,
    stale_ttl_seconds: int,
    fetcher: Any,
    warm_source: str = "request",
    serve_stale_while_revalidate: bool = True,
) -> tuple[Any, bool, int, str, bool]:
    return await PublicModuleCache(
        cache=market_insights_cache,
        get_store=get_market_cache_store_service,
        clock=time,
        is_open=_us_market_is_open,
        fresh_ttl=_market_aware_fresh_ttl,
        safe_float=_safe_float,
        refresh_prefixes=MARKET_PRICE_REFRESH_PREFIXES,
        sensitive_prefixes=MARKET_PRICE_SENSITIVE_PREFIXES,
        last_close_prefixes=(*shared_last_close.LAST_CLOSE_PREFIXES, "movers:"),
        shared_refresh_keys=frozenset(
            {
                US_MOVERS_KEY,
                shared_last_close.INDEX_LAST_CLOSE_KEY,
                INDIA_MOVERS_KEY,
                INDIA_INDICES_KEY,
            }
        ),
        index_keys=frozenset({shared_last_close.INDEX_LAST_CLOSE_KEY, INDIA_INDICES_KEY}),
    ).read(
        key=key,
        fresh_ttl_seconds=fresh_ttl_seconds,
        stale_ttl_seconds=stale_ttl_seconds,
        fetcher=fetcher,
        warm_source=warm_source,
        serve_stale_while_revalidate=serve_stale_while_revalidate,
    )


def _visible_pick_rows(
    rows: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split pick rows into quotable rows and the symbols the symbol master rejects."""
    symbol_master = get_symbol_master_service()
    visible: list[dict[str, Any]] = []
    hidden: list[dict[str, Any]] = []
    for stock in rows:
        input_symbol = str(_pick_row_value(stock, "ticker", "") or "").strip().upper()
        if not input_symbol:
            continue
        quote_symbol, alias_repaired = _repair_quote_symbol(input_symbol)
        classification = symbol_master.classify(quote_symbol)
        if not classification.tradable:
            hidden.append(
                {
                    "input_symbol": input_symbol,
                    "normalized_symbol": classification.symbol,
                    "reason": classification.reason,
                    "trust_tier": classification.trust_tier,
                    "filtered_out_reason": "unsupported_quote_symbol",
                }
            )
            continue
        visible.append(
            {
                "row": stock,
                "input_symbol": input_symbol,
                "quote_symbol": classification.symbol,
                "alias_repaired": alias_repaired or classification.symbol != input_symbol,
            }
        )
    return visible, hidden


def _pick_quote_symbols(visible: list[dict[str, Any]]) -> list[str]:
    """The pick list's own quote symbols: one stable list per pick list, indices excluded."""
    symbols = {str(item.get("quote_symbol") or "").strip() for item in visible}
    return sorted(symbols - {""} - set(shared_last_close.INDEX_SYMBOLS))


_CORE_BENCHMARK_WARM_SYMBOLS: tuple[str, ...] = ("SPY", "VOO", "QQQ", "DIA", "IWM")


async def _default_pick_symbols() -> list[str]:
    """Quote symbols of the default pick list plus core US benchmark ETFs kept warm by the refresher."""
    rows, _sources, _resolved = await _resolve_pick_source_rows(
        "startup", DEFAULT_PICK_SOURCE_ID, ria_sources=[]
    )
    pick_syms = _pick_quote_symbols(_visible_pick_rows(rows)[0])
    return list(dict.fromkeys([*pick_syms, *_CORE_BENCHMARK_WARM_SYMBOLS]))


def _shared_quotes() -> shared_last_close.SharedLastClose:
    # Built per call so the cache and provider functions below stay late-bound.
    return shared_last_close.SharedLastClose(
        read_module=_get_or_refresh_public_module,
        fetch_batch=fetch_market_data_batch,
        fetch_one=fetch_market_data,
        safe_float=_safe_float,
        now_iso=_now_iso,
        status_from_exception=_provider_status_from_exception,
        is_open=_us_market_is_open,
        pick_symbols=_default_pick_symbols,
        fresh_ttl_seconds=QUOTES_FRESH_TTL_SECONDS,
        stale_ttl_seconds=QUOTES_STALE_TTL_SECONDS,
        fanout=QUOTE_FANOUT_CONCURRENCY,
        logger=logger,
    )


def _recommendation_from_counts(payload: dict[str, Any]) -> tuple[str, str]:
    buy = int(payload.get("buy") or 0) + int(payload.get("strongBuy") or 0)
    sell = int(payload.get("sell") or 0) + int(payload.get("strongSell") or 0)
    hold = int(payload.get("hold") or 0)
    if buy > max(sell, hold):
        return "BUY", "Analyst momentum currently skews bullish."
    if sell > max(buy, hold):
        return "REDUCE", "Analyst revisions currently lean defensive."
    return "HOLD", "Analyst distribution is mixed to neutral."


async def _legacy_fetch_market_status(exchange: str = DEFAULT_EXCHANGE) -> dict[str, Any]:
    code = _normalize_exchange(exchange)
    api_key = _finnhub_api_key()
    if not api_key:
        return _scheduled_market_status_fallback(code)

    url = "https://finnhub.io/api/v1/stock/market-status"
    timeout = httpx.Timeout(connect=3.0, read=5.0, write=5.0, pool=3.0)
    async with httpx.AsyncClient(
        event_hooks={"request": [record_provider_request]}, timeout=timeout
    ) as client:
        res = await client.get(url, params={"exchange": code, "token": api_key})
        res.raise_for_status()
        payload = res.json() or {}
        is_open = bool(payload.get("isOpen"))
        session = str(payload.get("session") or "").strip() or "unknown"
        ts = payload.get("t")
        as_of = None
        if isinstance(ts, (int, float)) and ts > 0:
            as_of = (
                datetime.fromtimestamp(float(ts), tz=timezone.utc)
                .isoformat()
                .replace("+00:00", "Z")
            )
        session_lc = session.lower()
        if session_lc in {"regular", "regular hours"}:
            session_label = "regular hours"
        elif session_lc in {"premarket", "pre-market"}:
            session_label = "pre-market"
        elif session_lc in {"postmarket", "post-market"}:
            session_label = "after-hours"
        else:
            session_label = "regular hours" if is_open else "off-hours"
        value = f"{'Open' if is_open else 'Closed'} ({session_label})"
        return {
            "label": "Market Status",
            "value": value,
            "delta_pct": None,
            "as_of": as_of,
            "source": "Finnhub",
            "degraded": False,
            "exchange": code,
        }


def _repair_mojibake(value: str) -> str:
    """Repair common UTF-8-decoded-as-Latin1/CP1252 sequences from third-party news feeds."""
    if not value or not any(marker in value for marker in ("â€", "Ã", "Â")):
        return value
    fixed = value
    for bad, good in (
        ("â€™", "’"),
        ("â€˜", "‘"),
        ("â€œ", "“"),
        ("â€\x9d", "”"),
        ("â€”", " - "),
        ("â€“", "–"),
        ("â€¦", "..."),
        ("Â ", " "),
        ("Â", ""),
    ):
        if bad in fixed:
            fixed = fixed.replace(bad, good)
    return fixed


def _market_status_is_stale_for_exchange(status_payload: dict[str, Any], exchange: str) -> bool:
    code = _normalize_exchange(exchange)
    schedule = EXCHANGE_SCHEDULE.get(code, EXCHANGE_SCHEDULE[DEFAULT_EXCHANGE])
    try:
        tz = ZoneInfo(str(schedule["tz"]))
        local_now = datetime.now(tz)
    except Exception:
        return False
    value_lc = str(status_payload.get("value") or "").strip().lower()
    if "weekend" in value_lc and local_now.weekday() < 5:
        return True
    as_of_raw = str(status_payload.get("as_of") or "").strip()
    if as_of_raw:
        try:
            parsed = datetime.fromisoformat(as_of_raw.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            if parsed.astimezone(tz).date() != local_now.date():
                return True
        except ValueError:
            return False
    return False


async def _fetch_market_status_for_exchange(exchange: str) -> dict[str, Any]:
    """Cached, exchange-specific market status wrapped in provider_status shape.

    Used for non-default regions so VIX/macro stays shared (US) while the
    market-status row reflects the user's region. Reuses the same two-tier cache
    via _get_or_refresh_public_module.
    """
    code = _normalize_exchange(exchange)

    async def fetcher() -> dict[str, Any]:
        try:
            status_payload = await _fetch_market_status(code)
            provider = "partial" if status_payload.get("degraded") else "ok"
        except Exception as exc:
            logger.warning("[Kai Market] market status (%s) failed: %s", code, type(exc).__name__)
            status_payload = _scheduled_market_status_fallback(code)
            provider = _provider_status_from_exception(exc)
        return {
            "market_status": status_payload,
            "provider_status": {"market_status": provider},
        }

    value, _stale, _age, _tier, _hit = await _get_or_refresh_public_module(
        key=f"market_status:{code.lower()}",
        fresh_ttl_seconds=MARKET_STATUS_FRESH_TTL_SECONDS,
        stale_ttl_seconds=MARKET_STATUS_STALE_TTL_SECONDS,
        fetcher=fetcher,
    )
    if isinstance(value, dict) and isinstance(value.get("market_status"), dict):
        cached_status = value["market_status"]
        if not _market_status_is_stale_for_exchange(cached_status, code):
            return cached_status
    return _scheduled_market_status_fallback(code)


async def _fetch_vix_signal() -> dict[str, Any]:
    # Use the same public index adapter as the benchmark strip, never the
    # equity-only FMP plan whose rejection would cool down all stock quotes.
    quotes = await fetch_market_data_batch(["^VIX"], "market-public")
    quote = quotes.get("^VIX") or {}
    price = _safe_float(quote.get("price"))
    if price is not None and price > 0:
        market_insights_cache.append_series_point(VIX_SERIES_KEY, price)
        return {
            "label": "Volatility",
            "symbol": "^VIX",
            "value": price,
            "delta_pct": _safe_float(quote.get("change_percent")),
            "as_of": quote.get("quoted_at"),
            "source": quote.get("source") or "Yahoo Chart (Batch)",
            "degraded": bool(quote.get("is_stale")),
            "is_delayed": bool(quote.get("is_delayed")),
            "market_state": quote.get("market_state"),
        }

    cached_vix_points = market_insights_cache.get_series_points(
        VIX_SERIES_KEY,
        max_age_seconds=VIX_SERIES_MAX_AGE_SECONDS,
    )
    if cached_vix_points:
        _, last_price = cached_vix_points[-1]
        return {
            "label": "Volatility",
            "value": float(last_price),
            "delta_pct": None,
            "as_of": None,
            "source": "Cache (VIX)",
            "degraded": True,
        }

    return {
        "label": "Volatility",
        "value": None,
        "delta_pct": None,
        "as_of": None,
        "source": "Unavailable",
        "degraded": True,
    }


async def _fetch_macro_bundle() -> dict[str, Any]:
    statuses: dict[str, str] = {}

    async def safe_vix() -> tuple[dict[str, Any], str]:
        try:
            vix = await _fetch_vix_signal()
            return vix, "partial" if vix.get("degraded") else "ok"
        except Exception as exc:
            logger.warning("[Kai Market] volatility failed: %s", type(exc).__name__)
            fallback = {
                "label": "Volatility",
                "value": None,
                "delta_pct": None,
                "as_of": None,
                "source": "Unavailable",
                "degraded": True,
            }
            return fallback, _provider_status_from_exception(exc)

    async def safe_market_status() -> tuple[dict[str, Any], str]:
        try:
            market_status = await _fetch_market_status()
            return market_status, "partial" if market_status.get("degraded") else "ok"
        except Exception as exc:
            logger.warning("[Kai Market] market status failed: %s", type(exc).__name__)
            return _scheduled_market_status_fallback(), _provider_status_from_exception(exc)

    (vix, vix_status), (market_status, ms_status) = await asyncio.gather(
        safe_vix(), safe_market_status()
    )
    statuses["volatility"] = vix_status
    statuses["market_status"] = ms_status

    return {
        "vix": vix,
        "market_status": market_status,
        "provider_status": statuses,
    }


async def _legacy_fetch_recommendation(symbol: str, quote_price: float | None) -> dict[str, Any]:
    result = await _finnhub_recommendation(symbol)
    if result is not None:
        return result
    result = await _fmp_recommendation(symbol, quote_price)
    if result is not None:
        return result
    return {
        "signal": "HOLD",
        "detail": "Using a neutral stance while analyst consensus refreshes.",
        "source": "Fallback",
        "degraded": True,
    }


async def _finnhub_recommendation(symbol):
    finnhub_key = _finnhub_api_key()
    if finnhub_key:
        finnhub_cooldown_key = f"finnhub:recommendation:{symbol.upper()}"
        if market_insights_cache.is_provider_in_cooldown(finnhub_cooldown_key):
            finnhub_key = ""
    if finnhub_key:
        try:
            timeout = httpx.Timeout(connect=3.0, read=6.0, write=6.0, pool=3.0)
            async with httpx.AsyncClient(
                event_hooks={"request": [record_provider_request]}, timeout=timeout
            ) as client:
                res = await client.get(
                    "https://finnhub.io/api/v1/stock/recommendation",
                    params={"symbol": symbol, "token": finnhub_key},
                )
                if not res.is_success:
                    cooldown_seconds = _provider_cooldown_seconds(res.status_code)
                    if cooldown_seconds > 0:
                        market_insights_cache.mark_provider_cooldown(
                            f"finnhub:recommendation:{symbol.upper()}",
                            cooldown_seconds,
                        )
                if res.is_success:
                    rows = res.json() or []
                    if isinstance(rows, list) and rows:
                        latest = rows[0] or {}
                        signal, detail = _recommendation_from_counts(latest)
                        return {
                            "signal": signal,
                            "detail": detail,
                            "source": "Finnhub",
                            "degraded": False,
                        }
        except Exception as exc:
            logger.warning(
                "[Kai Market] recommendation(Finnhub) failed for %s: %r", symbol, type(exc).__name__
            )
            if isinstance(exc, httpx.HTTPStatusError):
                cooldown_seconds = _provider_cooldown_seconds(
                    exc.response.status_code if exc.response is not None else None
                )
                if cooldown_seconds > 0:
                    market_insights_cache.mark_provider_cooldown(
                        f"finnhub:recommendation:{symbol.upper()}",
                        cooldown_seconds,
                    )


async def _fmp_recommendation(symbol, quote_price):
    pmp_key = _pmp_api_key()
    if market_insights_cache.is_provider_in_cooldown(FMP_GLOBAL_COOLDOWN_KEY):
        pmp_key = ""
    if pmp_key and quote_price and quote_price > 0:
        pmp_cooldown_key = f"fmp:price-target-consensus:{symbol.upper()}"
        if market_insights_cache.is_provider_in_cooldown(pmp_cooldown_key):
            pmp_key = ""
    if pmp_key and quote_price and quote_price > 0:
        try:
            timeout = httpx.Timeout(connect=3.0, read=6.0, write=6.0, pool=3.0)
            async with httpx.AsyncClient(
                event_hooks={"request": [record_provider_request]}, timeout=timeout
            ) as client:
                res = await client.get(
                    "https://financialmodelingprep.com/stable/price-target-consensus",
                    params={"symbol": symbol, "apikey": pmp_key},
                )
                record_fmp_call(
                    endpoint="/stable/price-target-consensus", status_code=res.status_code
                )
                if not res.is_success:
                    cooldown_seconds = _provider_cooldown_seconds(res.status_code)
                    if cooldown_seconds > 0:
                        market_insights_cache.mark_provider_cooldown(
                            pmp_cooldown_key,
                            cooldown_seconds,
                        )
                        if res.status_code in {401, 402, 403, 429}:
                            market_insights_cache.mark_provider_cooldown(
                                FMP_GLOBAL_COOLDOWN_KEY,
                                cooldown_seconds,
                            )
                if res.is_success:
                    rows = res.json() or []
                    if isinstance(rows, list) and rows:
                        return recommendation_from_target(rows, quote_price, _safe_float)
        except Exception as exc:
            logger.warning(
                "[Kai Market] recommendation(PMP/FMP) failed for %s: %r", symbol, type(exc).__name__
            )
            if isinstance(exc, httpx.HTTPStatusError):
                cooldown_seconds = _provider_cooldown_seconds(
                    exc.response.status_code if exc.response is not None else None
                )
                if cooldown_seconds > 0:
                    market_insights_cache.mark_provider_cooldown(
                        pmp_cooldown_key,
                        cooldown_seconds,
                    )
                    if (exc.response.status_code if exc.response is not None else None) in {
                        401,
                        402,
                        403,
                        429,
                    }:
                        market_insights_cache.mark_provider_cooldown(
                            FMP_GLOBAL_COOLDOWN_KEY,
                            cooldown_seconds,
                        )


async def _fetch_finnhub_candles(symbol: str) -> list[dict[str, float]]:
    api_key = _finnhub_api_key()
    if not api_key:
        return []
    cooldown_key = f"finnhub:candles:{symbol.upper()}"
    if market_insights_cache.is_provider_in_cooldown(cooldown_key):
        return []

    now_ts = int(time())
    since = now_ts - (5 * 24 * 60 * 60)
    timeout = httpx.Timeout(connect=3.0, read=6.0, write=6.0, pool=3.0)
    async with httpx.AsyncClient(
        event_hooks={"request": [record_provider_request]}, timeout=timeout
    ) as client:
        try:
            res = await client.get(
                "https://finnhub.io/api/v1/stock/candle",
                params={
                    "symbol": symbol,
                    "resolution": "60",
                    "from": since,
                    "to": now_ts,
                    "token": api_key,
                },
            )
            res.raise_for_status()
            payload = res.json() or {}
        except httpx.HTTPStatusError as exc:
            status_code = exc.response.status_code if exc.response is not None else None
            cooldown_seconds = _provider_cooldown_seconds(status_code)
            if cooldown_seconds > 0:
                market_insights_cache.mark_provider_cooldown(cooldown_key, cooldown_seconds)
            if status_code in {401, 403, 429}:
                # Expected quota/plan constraints for candle data; fall back to cached/derived sparkline.
                logger.debug(
                    "[Kai Market] sparkline candles unavailable for %s (status=%s)",
                    symbol,
                    status_code,
                )
                return []
            raise

    status_code = str(payload.get("s") or "")
    if status_code.lower() != "ok":
        return []

    closes = payload.get("c") or []
    times = payload.get("t") or []
    out: list[dict[str, float]] = []
    for ts, close in zip(times, closes, strict=False):
        price = _safe_float(close)
        if price is None:
            continue
        out.append({"t": float(ts), "p": float(price)})

    if len(out) > 60:
        out = out[-60:]
    return out


async def _fetch_pmp_json(paths: list[str], params: dict[str, Any]) -> list[dict[str, Any]]:
    key = _pmp_api_key()
    if (
        market_insights_cache.is_provider_in_cooldown(FMP_GLOBAL_COOLDOWN_KEY)
        or _provider_in_cooldown("pmp:global")
        or is_budget_critical()
    ):
        key = ""
    if not key:
        return []

    timeout = httpx.Timeout(connect=3.0, read=6.0, write=6.0, pool=3.0)
    async with market_http_client(
        profile="pmp_fmp",
        timeout=timeout,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        for path in paths:
            cooldown_key = f"fmp:{path}"
            if market_insights_cache.is_provider_in_cooldown(cooldown_key):
                continue
            url = f"https://financialmodelingprep.com{path}"
            req_params = {**params, "apikey": key}
            try:
                res = await client.get(url, params=req_params)
                record_fmp_call(endpoint=path, status_code=res.status_code)
                if not res.is_success:
                    cooldown_seconds = _provider_cooldown_seconds(res.status_code)
                    if cooldown_seconds > 0:
                        market_insights_cache.mark_provider_cooldown(cooldown_key, cooldown_seconds)
                        if res.status_code in {401, 402, 403, 429}:
                            market_insights_cache.mark_provider_cooldown(
                                FMP_GLOBAL_COOLDOWN_KEY,
                                cooldown_seconds,
                            )
                            return []
                    continue
                payload = res.json() or []
                if isinstance(payload, list) and payload:
                    rows = [row for row in payload if isinstance(row, dict)]
                    if rows:
                        return rows
            except Exception as exc:
                logger.warning(
                    "[Kai Market] FMP endpoint failed: %s (%s)", path, type(exc).__name__
                )
                if isinstance(exc, httpx.HTTPStatusError):
                    cooldown_seconds = _provider_cooldown_seconds(
                        exc.response.status_code if exc.response is not None else None
                    )
                    if cooldown_seconds > 0:
                        market_insights_cache.mark_provider_cooldown(cooldown_key, cooldown_seconds)
                        if (exc.response.status_code if exc.response is not None else None) in {
                            401,
                            402,
                            403,
                            429,
                        }:
                            market_insights_cache.mark_provider_cooldown(
                                FMP_GLOBAL_COOLDOWN_KEY,
                                cooldown_seconds,
                            )
                            return []
                continue
    return []


def _normalize_mover_row(row: dict[str, Any], source: str) -> dict[str, Any] | None:
    if row.get("isEtf") is True or row.get("isFund") is True:
        return None
    symbol = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
    if not symbol:
        return None

    # `changes` is a currency delta on FMP mover payloads, not a percentage.
    # Do not ever coerce it into `change_pct`: downstream UI deliberately
    # renders this field with `%`, so that fallback turns a $ move into a false
    # return. Keep the public contract percentage-only and omit an unavailable
    # percentage rather than inventing one.
    change_pct = next(
        (
            parsed
            for key in ("changesPercentage", "changePercentage", "change_percent")
            if (parsed := _parse_percent_points(row.get(key))) is not None
        ),
        None,
    )

    return {
        "symbol": symbol,
        "company_name": str(row.get("name") or row.get("companyName") or symbol),
        "price": _safe_float(row.get("price")),
        "change": _safe_float(
            row.get("change") if row.get("change") is not None else row.get("changes")
        ),
        "change_pct": change_pct,
        "volume": _safe_int(row.get("volume")),
        "source_tags": [source],
        "degraded": False,
        "as_of": None,
    }


async def _legacy_fetch_symbol_price_series(symbol: str) -> list[float] | None:
    """Short recent daily close series for a single symbol via FMP's light
    EOD chart endpoint. Returns None (never a fabricated shape) when the
    provider has no data, is in cooldown, or the key is unavailable."""
    rows = await _fetch_pmp_json(
        ["/stable/historical-price-eod/light"],
        {"symbol": symbol},
    )
    if not rows:
        return None
    closes: list[tuple[str, float]] = []
    for row in rows:
        price = _safe_float(row.get("price") or row.get("close"))
        date_value = str(row.get("date") or "")
        if price is None or not date_value:
            continue
        closes.append((date_value, price))
    if not closes:
        return None
    closes.sort(key=lambda item: item[0])
    return [price for _, price in closes[-20:]]


async def _legacy_fetch_symbol_series_batch(symbols: list[str]) -> dict[str, list[float]]:
    """Bounded-concurrency mover sparkline loader with per-symbol caching.

    Uses keyless Yahoo 5-day chart series first so refreshing 24 movers does
    not burn 24 calls of the daily FMP quota, falling back to FMP EOD light
    only for symbols still missing and only when the FMP budget is healthy.
    """
    unique_symbols = sorted(
        {str(symbol).strip().upper() for symbol in symbols if str(symbol).strip()}
    )
    if not unique_symbols:
        return {}

    now_ts = time()
    results: dict[str, list[float]] = {}
    missing: list[str] = []
    for symbol in unique_symbols:
        cached_series = market_insights_cache.peek(f"sparkline_sym:v1:{symbol}")
        if (
            cached_series
            and (now_ts - cached_series.fetched_at) <= SPARKLINES_FRESH_TTL_SECONDS
            and isinstance(cached_series.value, list)
            and len(cached_series.value) >= 2
        ):
            results[symbol] = cached_series.value
        else:
            missing.append(symbol)

    if not missing:
        return results

    # Prefer keyless Yahoo 5d chart closes first to preserve paid FMP daily quota.
    try:
        yahoo_rows = await _fetch_yahoo_quotes(missing, range_period="5d")
        for row in yahoo_rows:
            sym = str(row.get("ticker") or "").strip().upper()
            series = row.get("sparkline")
            if sym and isinstance(series, list) and len(series) >= 2:
                cleaned = [float(p) for p in series if _safe_float(p) is not None]
                if len(cleaned) >= 2:
                    results[sym] = cleaned
                    market_insights_cache.seed_entry(f"sparkline_sym:v1:{sym}", cleaned, now_ts)
    except Exception as exc:
        logger.debug("[Kai Market] Yahoo mover sparkline batch skipped: %s", type(exc).__name__)

    still_missing = [sym for sym in missing if sym not in results]
    if not still_missing or is_budget_critical():
        return results

    semaphore = asyncio.Semaphore(6)

    async def fetch_one(symbol: str) -> None:
        async with semaphore:
            try:
                series = await _fetch_symbol_price_series(symbol)
            except Exception as exc:
                logger.debug(
                    "[Kai Market] price series unavailable for %s: %r", symbol, type(exc).__name__
                )
                series = None
            if series and len(series) >= 2:
                results[symbol] = series
                market_insights_cache.seed_entry(f"sparkline_sym:v1:{symbol}", series, now_ts)

    await asyncio.gather(*(fetch_one(symbol) for symbol in still_missing))
    return results


async def _legacy_fetch_movers_from_fmp() -> tuple[dict[str, Any], dict[str, str]]:
    gainers_rows: list[dict[str, Any]] = []
    losers_rows: list[dict[str, Any]] = []
    active_rows: list[dict[str, Any]] = []
    if not is_budget_critical():
        gainers_rows, losers_rows, active_rows = await asyncio.gather(
            _fetch_pmp_json(["/stable/biggest-gainers"], {}),
            _fetch_pmp_json(["/stable/biggest-losers"], {}),
            _fetch_pmp_json(["/stable/most-actives"], {}),
        )

    primary = {
        bucket: select_movers(
            [normalized for row in rows if (normalized := _normalize_mover_row(row, "PMP/FMP"))],
            bucket,
        )
        for bucket, rows in (
            ("gainers", gainers_rows),
            ("losers", losers_rows),
            ("active", active_rows),
        )
    }
    missing = [
        bucket
        for bucket, rows in primary.items()
        if len(rows) < (1 if bucket == "active" else MIN_MOVERS)
    ]
    fallback = {}
    if missing:
        from hushh_mcp.services.market_movers import fetch_mover_recovery

        fallback = await fetch_mover_recovery(missing)
    # Keep each published ranking from one source and one observed window.
    for bucket, rows in fallback.items():
        if len(rows) >= (1 if bucket == "active" else MIN_MOVERS):
            primary[bucket] = rows
    return assemble_movers(primary, {}, _now_iso())


async def _legacy_fetch_sector_rotation_from_fmp() -> tuple[list[dict[str, Any]], str]:
    # FMP's /stable/sector-performance-snapshot requires a `date` query param
    # (confirmed against the official docs); the endpoint returns an empty/
    # error payload without it. The snapshot lags real time (no data yet for
    # the current session on some days, none at all on weekends/holidays), so
    # walk back a few calendar days until one returns rows.
    rows: list[dict[str, Any]] = []
    resolved_date: str | None = None
    today = datetime.now(timezone.utc).date()
    for days_back in range(4):
        candidate_date = (today - timedelta(days=days_back)).isoformat()
        rows = await _fetch_pmp_json(
            ["/stable/sector-performance-snapshot"],
            {"date": candidate_date},
        )
        if rows:
            resolved_date = candidate_date
            break

    out: list[dict[str, Any]] = []
    for row in rows:
        sector = str(row.get("sector") or row.get("name") or "").strip()
        if not sector:
            continue
        out.append(
            {
                "sector": sector,
                "change_pct": _safe_float(
                    row.get("changesPercentage")
                    or row.get("changePercentage")
                    or row.get("averageChange")
                    or row.get("change")
                ),
                "as_of": resolved_date,
                "source_tags": ["PMP/FMP"],
                "degraded": False,
            }
        )

    return out[:10], ("ok" if out else "partial")


async def _fetch_sector_rotation_from_etf_quotes(
    user_id: str, consent_token: str | None
) -> tuple[list[dict[str, Any]], str]:
    rows: list[dict[str, Any]] = []
    failures = 0
    semaphore = asyncio.Semaphore(4)

    async def fetch_sector_quote(
        sector_name: str, etf_symbol: str
    ) -> tuple[str, dict[str, Any] | None]:
        async with semaphore:
            try:
                quote = await fetch_market_data(
                    etf_symbol,
                    user_id,
                    consent_token,
                    allow_slow_fallbacks=False,
                )
                return sector_name, quote or {}
            except Exception as exc:
                logger.debug(
                    "[Kai Market] sector ETF quote unavailable for %s (%s): %r",
                    sector_name,
                    etf_symbol,
                    type(exc).__name__,
                )
                return sector_name, None

    results = await asyncio.gather(
        *(fetch_sector_quote(sector, etf) for sector, etf in SECTOR_ETF_MAP.items())
    )
    for sector_name, quote in results:
        if not quote:
            failures += 1
            continue
        change_pct = _safe_float((quote or {}).get("change_percent"))
        if change_pct is None:
            failures += 1
            continue
        rows.append(
            {
                "sector": sector_name,
                "change_pct": change_pct,
                "as_of": (quote or {}).get("quoted_at")
                if isinstance((quote or {}).get("quoted_at"), str)
                else None,
                "source_tags": [str((quote or {}).get("source") or "Market ETF")],
                "degraded": False,
            }
        )

    rows.sort(key=lambda item: abs(float(item.get("change_pct") or 0)), reverse=True)
    if not rows:
        return [], "partial"

    # Mark partial when a material portion of sector feeds are missing.
    status = "ok" if failures <= max(1, len(SECTOR_ETF_MAP) // 3) else "partial"
    return rows[:10], status


async def _fetch_sector_rotation_snapshot(
    user_id: str, consent_token: str | None
) -> tuple[list[dict[str, Any]], str]:
    # Both periods use the same sector ETF basis. A week is five trading-session
    # returns, rather than an arbitrary seven-day news/history window.
    try:
        histories = await fetch_market_session_history(list(SECTOR_ETF_MAP.values()))
    except Exception as exc:
        logger.debug("[Kai Market] sector history unavailable: %s", type(exc).__name__)
        histories = {}
    rows = []
    us_tz = ZoneInfo("America/New_York")

    def to_date(point: dict[str, float]) -> str:
        return datetime.fromtimestamp(point["t"], tz=us_tz).date().isoformat()

    for sector, symbol in SECTOR_ETF_MAP.items():
        points = histories.get(symbol) or []
        if len(points) < 2:
            continue
        last = points[-1]

        rows.append(
            {
                "sector": sector,
                "symbol": symbol,
                "change_pct": (last["p"] / points[-2]["p"] - 1) * 100,
                "change_1w_pct": (last["p"] / points[-6]["p"] - 1) * 100
                if len(points) >= 6
                else None,
                "period_start_1d": to_date(points[-2]),
                "period_start_1w": to_date(points[-6]) if len(points) >= 6 else None,
                "period_end": to_date(last),
                "basis": "Sector ETF price return",
                "as_of": datetime.fromtimestamp(last["t"], tz=timezone.utc).isoformat(),
                "source_tags": ["Yahoo Finance", symbol],
                "degraded": False,
            }
        )
    if rows:
        return rows, "ok" if len(rows) == len(SECTOR_ETF_MAP) else "partial"
    rows, status = await _fetch_sector_rotation_from_etf_quotes(user_id, consent_token)
    if rows:
        for row in rows:
            row["basis"] = "Sector ETF daily return"
        return rows, status
    return await _fetch_sector_rotation_from_fmp()


def _fallback_sector_rotation_from_watchlist(
    watchlist: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    buckets: dict[str, list[float]] = {}
    for row in watchlist:
        sector = str(row.get("sector") or "").strip()
        change = _safe_float(row.get("change_pct"))
        if not sector or change is None:
            continue
        buckets.setdefault(sector, []).append(change)

    us_now = datetime.now(ZoneInfo("America/New_York"))
    session_day = us_now.date()
    while session_day.weekday() >= 5:
        session_day -= timedelta(days=1)
    period_end_iso = session_day.isoformat()
    out: list[dict[str, Any]] = []
    for sector, values in buckets.items():
        if not values:
            continue
        avg = sum(values) / len(values)
        out.append(
            {
                "sector": sector,
                "change_pct": round(avg, 3),
                "period_end": period_end_iso,
                "as_of": _now_iso(),
                "source_tags": ["Watchlist Fallback"],
                "degraded": True,
            }
        )

    out.sort(key=lambda item: abs(float(item.get("change_pct") or 0)), reverse=True)
    return out[:8]


def _index_metric(
    label: str, symbol: str, quote: dict[str, Any] | None, series: list[float] | None = None
) -> dict[str, Any]:
    quote = quote or {}
    return {
        "id": symbol.lower(),
        "label": label,
        "symbol": symbol,
        "value": _safe_float(quote.get("price")),
        "delta_pct": _safe_float(quote.get("change_percent")),
        "as_of": quote.get("quoted_at"),
        "retrieved_at": quote.get("fetched_at"),
        "is_delayed": bool(quote.get("is_delayed")),
        "quote_delay_minutes": quote.get("quote_delay_minutes"),
        "market_state": quote.get("market_state"),
        "source": str(quote.get("source") or "Unavailable"),
        "degraded": not quote or bool(quote.get("is_stale")),
        "sparkline": quote.get("sparkline") or series or None,
        "sparkline_points": quote.get("sparkline_points") if quote.get("sparkline") else None,
    }


def _build_market_overview(
    sp500_quote: dict[str, Any] | None,
    nasdaq_quote: dict[str, Any] | None,
    dow_quote: dict[str, Any] | None,
    russell_quote: dict[str, Any] | None,
    vix_payload: dict[str, Any],
    status_payload: dict[str, Any],
    sparklines: dict[str, list[float]] | None = None,
) -> list[dict[str, Any]]:
    sparklines = sparklines or {}

    out = [
        _index_metric("S&P 500", "^GSPC", sp500_quote, sparklines.get("^GSPC")),
        _index_metric("NASDAQ Composite", "^IXIC", nasdaq_quote, sparklines.get("^IXIC")),
        _index_metric("Dow Jones", "^DJI", dow_quote, sparklines.get("^DJI")),
        _index_metric("Russell 2000", "^RUT", russell_quote, sparklines.get("^RUT")),
        {
            "id": "volatility",
            "symbol": "^VIX",
            "label": vix_payload["label"],
            "value": vix_payload["value"],
            "delta_pct": vix_payload["delta_pct"],
            "as_of": vix_payload["as_of"],
            "source": vix_payload["source"],
            "degraded": bool(vix_payload.get("degraded")),
            "is_delayed": bool(vix_payload.get("is_delayed")),
            "market_state": vix_payload.get("market_state"),
        },
        {
            "id": "market_status",
            "label": status_payload["label"],
            "value": status_payload["value"],
            "delta_pct": status_payload["delta_pct"],
            "as_of": status_payload["as_of"],
            "source": status_payload["source"],
            "degraded": bool(status_payload.get("degraded")),
        },
    ]
    return out


def _build_signals(
    *,
    watchlist: list[dict[str, Any]],
    movers: dict[str, Any],
    vix_payload: dict[str, Any],
    source_tags: list[str],
) -> list[dict[str, Any]]:
    signals: list[dict[str, Any]] = []

    gainers = movers.get("gainers") or []
    losers = movers.get("losers") or []
    if gainers or losers:
        gainers_count = len(gainers)
        losers_count = len(losers)
        if gainers_count > losers_count:
            summary = "Breadth currently favors gainers over losers."
            title = "Positive Breadth"
        elif losers_count > gainers_count:
            summary = "Losses are dominating gainers across tracked names."
            title = "Defensive Breadth"
        else:
            summary = "Breadth is mixed across tracked names."
            title = "Mixed Breadth"
        signals.append(
            {
                "id": "breadth",
                "title": title,
                "summary": summary,
                "confidence": 0.68,
                "source_tags": source_tags,
                "degraded": bool(movers.get("degraded")),
            }
        )

    vix_value = _safe_float(vix_payload.get("value"))
    if vix_value is not None:
        if vix_value >= 25:
            summary = "Volatility regime is elevated; sizing discipline is critical."
            title = "High Volatility"
        elif vix_value <= 15:
            summary = "Volatility regime is relatively calm versus stress thresholds."
            title = "Calmer Volatility"
        else:
            summary = "Volatility is in a mid-range regime."
            title = "Moderate Volatility"
        signals.append(
            {
                "id": "volatility-regime",
                "title": title,
                "summary": summary,
                "confidence": 0.73,
                "source_tags": [str(vix_payload.get("source") or "Unknown")],
                "degraded": bool(vix_payload.get("degraded")),
            }
        )

    recommendation_counts: dict[str, int] = {"BUY": 0, "HOLD": 0, "REDUCE": 0, "NEUTRAL": 0}
    for row in watchlist:
        rec = str(row.get("recommendation") or "NEUTRAL").upper().strip()
        if rec in recommendation_counts:
            recommendation_counts[rec] += 1

    if watchlist:
        dominant = max(recommendation_counts.items(), key=lambda item: item[1])
        if dominant[1] > 0:
            supporting_rows = [
                row
                for row in watchlist
                if str(row.get("recommendation") or "NEUTRAL").upper().strip() == dominant[0]
            ]
            supporting_rows.sort(
                key=lambda row: (
                    0 if not bool(row.get("degraded")) else 1,
                    -abs(_safe_float(row.get("change_pct")) or 0),
                    str(row.get("symbol") or ""),
                )
            )
            supporting_items = [
                {
                    "symbol": str(row.get("symbol") or "").strip().upper(),
                    "company_name": str(
                        row.get("company_name") or row.get("symbol") or "Unknown"
                    ).strip(),
                }
                for row in supporting_rows[:4]
                if str(row.get("symbol") or "").strip()
            ]
            signals.append(
                {
                    "id": "recommendation-consensus",
                    "title": f"{dominant[0]} Tilt",
                    "summary": (
                        f"Watchlist consensus is {dominant[0].lower()} "
                        f"({dominant[1]}/{len(watchlist)} names)."
                    ),
                    "confidence": 0.64,
                    "source_tags": ["Finnhub", "PMP/FMP", "Fallback"],
                    "supporting_items": supporting_items,
                    "degraded": any(bool(row.get("degraded")) for row in watchlist),
                }
            )

    return signals[:4]


async def _build_sparkline_points(
    sp500_quote: dict[str, Any] | None,
) -> tuple[list[dict[str, float]], bool, list[str]]:
    # The same index response supplies actual intraday candles; no ETF history
    # or two-point interpolation may masquerade as index price history.
    quote = sp500_quote or {}
    points = quote.get("sparkline_points")
    if isinstance(points, list) and len(points) >= 2:
        return points, bool(quote.get("is_stale")), [str(quote.get("source") or "Yahoo Chart")]
    return [], True, ["Unavailable"]


async def _get_financial_summary(user_id: str) -> dict[str, Any]:
    try:
        pkm_service = get_pkm_service()
        index = await pkm_service.get_index_v2(user_id)
        if index is None:
            return {}
        return dict((index.domain_summaries or {}).get("financial") or {})
    except Exception as exc:
        logger.warning(
            "[Kai Market] financial summary unavailable for %s: %s", user_id, type(exc).__name__
        )
        return {}


def _market_refresh_enabled() -> bool:
    return str(os.getenv("KAI_MARKET_BACKGROUND_REFRESH", "true")).strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }


def _market_refresh_interval_seconds() -> int:
    raw = str(os.getenv("KAI_MARKET_REFRESH_INTERVAL_SECONDS", "600")).strip()
    try:
        base_interval = max(120, int(raw))
    except ValueError:
        base_interval = 600
    # Same open/closed split as _market_aware_fresh_ttl: refresh more often
    # while the market is actually moving, back off the background loop cadence
    # (not just individual TTLs) when it is closed, since there is nothing new
    # to warm outside regular hours. This is the loop-level half of the
    # market-hours-aware call budget; the fresh/stale TTLs above are the
    # per-module half.
    if _us_market_is_open():
        return base_interval
    return max(base_interval, MARKET_CLOSED_FRESH_TTL_SECONDS)


def _market_startup_warm_timeout_seconds() -> float:
    raw = str(os.getenv("KAI_MARKET_STARTUP_WARM_TIMEOUT_SECONDS", "20")).strip()
    try:
        value = float(raw)
    except ValueError:
        return 20.0
    return min(120.0, max(1.0, value))


async def _load_us_movers(warm_source: str, *, wait_for_refresh: bool = False):
    return await resolve_public_module(
        "movers",
        _get_or_refresh_public_module(
            key=US_MOVERS_KEY,
            fresh_ttl_seconds=MOVERS_FRESH_TTL_SECONDS,
            stale_ttl_seconds=MOVERS_STALE_TTL_SECONDS,
            fetcher=_fetch_movers_from_fmp,
            warm_source=warm_source,
            serve_stale_while_revalidate=not wait_for_refresh,
        ),
        lambda status_value: (
            {},
            {f"movers:{bucket}": status_value for bucket in ("gainers", "losers", "active")},
        ),
        _provider_status_from_exception,
        logger,
    )


def _us_mover_response(value: Any, stale: bool) -> tuple[dict[str, Any], dict[str, Any]]:
    pair = value if isinstance(value, (tuple, list)) else ({}, {})
    payload = pair[0] if len(pair) > 0 and isinstance(pair[0], dict) else {}
    statuses = pair[1] if len(pair) > 1 and isinstance(pair[1], dict) else {}
    payload = {
        **payload,
        "degraded": bool(payload.get("degraded")) or not complete_movers(payload),
    }
    return (stale_movers(payload) if stale else payload), statuses


async def _load_canonical_symbol_quotes(symbols: set[str]) -> dict[str, dict[str, Any]]:
    """Return freshest canonical quotes:sym:v1:{SYM} records across L1 and L2."""
    from hushh_mcp.services.market_provider_cache import _quote_observation_ts

    normalized = sorted(
        {str(sym or "").strip().upper() for sym in symbols if str(sym or "").strip()}
    )
    if not normalized:
        return {}

    best_by_symbol: dict[str, tuple[float, dict[str, Any]]] = {}
    keys_by_symbol = {sym: f"quotes:sym:v1:{sym}" for sym in normalized}

    for sym, sym_key in keys_by_symbol.items():
        l1_sym = market_insights_cache.peek(sym_key)
        if (
            l1_sym is not None
            and isinstance(l1_sym.value, dict)
            and (_safe_float(l1_sym.value.get("price")) or 0) > 0
        ):
            best_by_symbol[sym] = (_quote_observation_ts(l1_sym.value), dict(l1_sym.value))

    sym_store = get_market_cache_store_service()
    l2_entries: dict[str, Any] = {}
    if hasattr(sym_store, "get_entries"):
        try:
            l2_entries = await sym_store.get_entries(list(keys_by_symbol.values()))
        except Exception:  # noqa: BLE001
            l2_entries = {}
    elif hasattr(sym_store, "get_entry"):

        async def _safe_get(key: str) -> tuple[str, Any]:
            try:
                return key, await sym_store.get_entry(key)
            except Exception:  # noqa: BLE001
                return key, None

        fetched = await asyncio.gather(*(_safe_get(key) for key in keys_by_symbol.values()))
        l2_entries = {key: entry for key, entry in fetched if entry is not None}

    for sym, sym_key in keys_by_symbol.items():
        l2_sym = l2_entries.get(sym_key)
        if (
            l2_sym is not None
            and isinstance(l2_sym.payload, dict)
            and (_safe_float(l2_sym.payload.get("price")) or 0) > 0
        ):
            l2_obs = _quote_observation_ts(l2_sym.payload)
            current = best_by_symbol.get(sym)
            if current is None or l2_obs > current[0] + 0.5:
                best_by_symbol[sym] = (l2_obs, dict(l2_sym.payload))

    return {sym: row for sym, (_obs, row) in best_by_symbol.items()}


def _reconcile_row_list_from_canonical_quotes(
    rows: Any,
    canonical_by_symbol: dict[str, dict[str, Any]],
) -> list[Any] | None:
    """Monotonically upgrade cached pick/watchlist/spotlight rows from canonical quotes:sym:v1:{SYM}."""
    if not isinstance(rows, list) or not rows or not canonical_by_symbol:
        return None
    from hushh_mcp.services.market_provider_cache import _quote_observation_ts

    updated: list[Any] = []
    changed = False
    for item in rows:
        if not isinstance(item, dict):
            updated.append(item)
            continue
        sym_upper = str(item.get("quote_symbol") or item.get("symbol") or "").strip().upper()
        canonical = canonical_by_symbol.get(sym_upper) if sym_upper else None
        if not canonical:
            updated.append(item)
            continue
        canonical_price = _safe_float(canonical.get("price"))
        if canonical_price is None or canonical_price <= 0:
            updated.append(item)
            continue
        row_price = _safe_float(item.get("price"))
        row_obs = _quote_observation_ts(item)
        canonical_obs = _quote_observation_ts(canonical)
        if row_price is None or row_price <= 0 or canonical_obs > row_obs + 0.5:
            next_change = _safe_float(canonical.get("change_percent"))
            if next_change is None:
                next_change = _safe_float(canonical.get("change_pct"))
            next_row = {
                **item,
                "price": canonical_price,
                **({"change_pct": next_change} if next_change is not None else {}),
                **quote_observation_fields(canonical, "ok"),
            }
            updated.append(next_row)
            changed = True
        else:
            updated.append(item)
    return updated if changed else None


async def _overlay_us_priority_snapshots(payload: dict[str, Any], warm_source: str) -> None:
    index_read, movers_read = await asyncio.gather(
        _shared_quotes().load_indices(warm_source), _load_us_movers(warm_source)
    )
    quotes = index_read[0].get("quotes") or {}
    provider_status = {
        **(payload.get("provider_status") or {}),
        **(index_read[0].get("provider_status") or {}),
    }
    overview = payload.get("market_overview", [])
    latest = [
        _index_metric(
            row["label"],
            row["symbol"],
            {
                **quotes[row["symbol"]],
                "is_stale": index_read[1] or quotes[row["symbol"]].get("is_stale"),
            },
        )
        for row in overview
        if quotes.get(row.get("symbol"))
    ]
    payload["market_overview"] = overlay_index_rows(overview, latest)
    movers, statuses = _us_mover_response(movers_read[0], movers_read[1])
    saved_movers = payload.get("movers")
    now = datetime.fromtimestamp(time(), tz=timezone.utc)
    if any(movers.get(bucket) for bucket in ("gainers", "losers", "active")) and (
        not complete_movers(saved_movers)
        or (complete_movers(movers) and not mover_refresh_regressed(saved_movers, movers, now))
    ):
        payload["movers"] = movers
    # Reconcile cached pick_rows/renaissance_list/watchlist/spotlights against canonical
    # per-symbol quotes:sym:v1:{SYM} on home cache hits so Stocks List rows match Quick View
    # and One Chat to the penny even while the 30-minute closed-market home blob stays warm (N5).
    row_symbols: set[str] = set()
    for field_name in ("pick_rows", "renaissance_list", "watchlist", "spotlights"):
        entries = payload.get(field_name)
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if isinstance(entry, dict):
                sym_upper = (
                    str(entry.get("quote_symbol") or entry.get("symbol") or "").strip().upper()
                )
                if sym_upper:
                    row_symbols.add(sym_upper)
    if row_symbols:
        canonical_by_symbol = await _load_canonical_symbol_quotes(row_symbols)
        if canonical_by_symbol:
            for field_name in ("pick_rows", "renaissance_list", "watchlist", "spotlights"):
                reconciled = _reconcile_row_list_from_canonical_quotes(
                    payload.get(field_name),
                    canonical_by_symbol,
                )
                if reconciled is not None:
                    payload[field_name] = reconciled
    payload["provider_status"] = {**provider_status, **statuses}
    payload["meta"] = {**(payload.get("meta") or {}), "provider_status": payload["provider_status"]}


async def _refresh_public_market_modules_once() -> None:
    refresh_summary: list[str] = []

    if not _us_market_is_open():
        return

    # First and outside the FMP budget: the indices and the default pick list refresh
    # through one keyless batch each and are the last close served while closed, so a
    # slow or throttled module below must not cost the snapshots their refresh.
    if summary := await _shared_quotes().warm():
        refresh_summary.append(summary)

    _, stale, age_seconds, tier, cache_hit = await _load_us_movers("startup", wait_for_refresh=True)
    refresh_summary.append(
        f"movers:tier={tier},hit={str(cache_hit).lower()},stale={str(stale).lower()},age={age_seconds}s"
    )

    if is_budget_critical():
        # Preserve the remaining FMP budget. Movers can still use Yahoo recovery.
        logger.warning(
            "[Kai Market] background warm refresh skipped - FMP daily call budget critical"
        )
        return

    try:
        _, stale, age_seconds, tier, cache_hit = await _get_or_refresh_public_module(
            key="macro:v2:us",
            fresh_ttl_seconds=QUOTES_FRESH_TTL_SECONDS,
            stale_ttl_seconds=QUOTES_STALE_TTL_SECONDS,
            fetcher=_fetch_macro_bundle,
            warm_source="startup",
            serve_stale_while_revalidate=False,
        )
        refresh_summary.append(
            f"macro:tier={tier},hit={str(cache_hit).lower()},stale={str(stale).lower()},age={age_seconds}s"
        )
    except Exception as exc:
        logger.warning("[Kai Market] background macro refresh failed: %s", type(exc).__name__)

    try:
        _, stale, age_seconds, tier, cache_hit = await _get_or_refresh_public_module(
            key="sectors:v2:us",
            fresh_ttl_seconds=SECTORS_FRESH_TTL_SECONDS,
            stale_ttl_seconds=SECTORS_STALE_TTL_SECONDS,
            fetcher=lambda: _fetch_sector_rotation_snapshot("market-public", None),
            warm_source="startup",
            serve_stale_while_revalidate=False,
        )
        refresh_summary.append(
            f"sectors:tier={tier},hit={str(cache_hit).lower()},stale={str(stale).lower()},age={age_seconds}s"
        )
    except Exception as exc:
        logger.warning("[Kai Market] background sectors refresh failed: %s", type(exc).__name__)
    finally:
        try:
            await get_market_cache_store_service().delete_expired(max_rows=250)
        except Exception as exc:
            logger.debug("[Kai Market] L2 cleanup skipped: %s", type(exc).__name__)

    if refresh_summary:
        logger.debug("[Kai Market] warm refresh %s", " | ".join(refresh_summary))


async def _run_refresh_with_advisory_lock() -> None:
    try:
        acquired = await get_market_cache_store_service().try_with_advisory_lock(
            lock_key=_MARKET_REFRESH_LOCK_KEY,
            callback=_refresh_public_market_modules_once,
        )
        if not acquired:
            return
    except Exception as exc:
        logger.warning("[Kai Market] shared warmer lock unavailable: %s", type(exc).__name__)


async def _warm_shared_baseline_market_home_once() -> None:
    payload = await _get_market_insights_payload(
        user_id="startup",
        requested_watchlist_symbols=list(DEFAULT_SYMBOLS),
        filtered_symbols=[],
        watchlist_symbols=list(DEFAULT_SYMBOLS),
        days_back=7,
        active_pick_source=DEFAULT_PICK_SOURCE_ID,
        consent_token=None,
        personalized=False,
        warm_source="startup",
    )
    meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
    logger.debug(
        "[Kai Market] shared baseline warm tier=%s stale=%s age=%ss",
        meta.get("cache_tier") or "unknown",
        meta.get("stale"),
        meta.get("cache_age_seconds"),
    )


async def _market_refresh_loop() -> None:
    logger.info("[Kai Market] background refresh loop started")
    while True:
        try:
            if _us_market_is_open():
                await _run_refresh_with_advisory_lock()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning(
                "[Kai Market] background refresh cycle failed, will retry: %s", type(exc).__name__
            )
        interval = _market_refresh_interval_seconds()
        jitter_max = max(5.0, interval * 0.12)
        jitter_ms = int(jitter_max * 1000)
        cycle_jitter = (secrets.randbelow(jitter_ms + 1) / 1000.0) if jitter_ms > 0 else 0.0
        until_open = seconds_until_us_market_open()
        await asyncio.sleep(
            min(interval + cycle_jitter, until_open) if _us_market_is_open() else until_open
        )


def start_market_insights_background_refresh() -> None:
    global _MARKET_REFRESH_TASK
    if not _market_refresh_enabled():
        logger.info("[Kai Market] background refresh disabled by env")
        return
    if _MARKET_REFRESH_TASK and not _MARKET_REFRESH_TASK.done():
        return
    _MARKET_REFRESH_TASK = asyncio.create_task(_market_refresh_loop())


async def warm_market_insights_startup_once() -> None:
    if not _market_refresh_enabled():
        logger.info("[Kai Market] startup warm disabled by env")
        return
    timeout_seconds = _market_startup_warm_timeout_seconds()
    try:
        await asyncio.wait_for(_run_refresh_with_advisory_lock(), timeout=timeout_seconds)
    except TimeoutError:
        logger.warning(
            "[Kai Market] startup public module warm timed out after %ss", timeout_seconds
        )
    except Exception as exc:
        logger.warning("[Kai Market] startup public module warm failed: %s", type(exc).__name__)

    try:
        await asyncio.wait_for(_warm_shared_baseline_market_home_once(), timeout=timeout_seconds)
    except TimeoutError:
        logger.warning(
            "[Kai Market] startup baseline home warm timed out after %ss", timeout_seconds
        )
    except Exception as exc:
        logger.warning("[Kai Market] startup baseline home warm failed: %s", type(exc).__name__)


async def _get_market_insights_payload(
    *,
    user_id: str,
    requested_watchlist_symbols: list[str],
    filtered_symbols: list[dict[str, Any]],
    watchlist_symbols: list[str],
    days_back: int,
    active_pick_source: str,
    consent_token: str | None,
    personalized: bool,
    warm_source: str = "request",
    exchange: str = DEFAULT_EXCHANGE,
) -> dict[str, Any]:
    effective_exchange = _normalize_exchange(exchange)
    effective_pick_source = active_pick_source if personalized else DEFAULT_PICK_SOURCE_ID
    canonical_watchlist_key = ",".join(sorted(set(watchlist_symbols)))
    if personalized:
        try:
            ria_source_roster = await RIAIAMService().list_investor_pick_sources(user_id)
        except Exception as exc:
            logger.debug(
                "[Kai Market] source roster unavailable for %s: %s", user_id, type(exc).__name__
            )
            ria_source_roster = []
    else:
        ria_source_roster = []
    roster_signature = _pick_source_roster_signature(ria_source_roster)
    home_key = _market_home_cache_key(
        user_id=user_id,
        canonical_watchlist_key=canonical_watchlist_key,
        days_back=days_back,
        active_pick_source=effective_pick_source,
        roster_signature=roster_signature,
        personalized=personalized,
        exchange=effective_exchange,
    )

    async def build_payload() -> dict[str, Any]:
        provider_status: dict[str, str] = {}
        stale = False
        aggregated_cache_tier = "memory"
        aggregated_cache_hit = True

        (
            renaissance_rows_source,
            pick_sources,
            resolved_pick_source,
        ) = await _resolve_pick_source_rows(
            user_id,
            effective_pick_source,
            ria_sources=ria_source_roster if personalized else [],
        )
        visible_pick_rows_source, hidden_pick_symbols = _visible_pick_rows(renaissance_rows_source)
        # Index levels and the pick list come from shared last-close entries, never from
        # similarly named ETFs or this viewer's own bundle, so a cold viewer entry cannot
        # blank them. The viewer's own bundle keeps only the holdings outside both.
        shared = _shared_quotes()
        pick_symbols = _pick_quote_symbols(visible_pick_rows_source)
        symbol_set = sorted(
            set(watchlist_symbols) - set(pick_symbols) - set(shared_last_close.INDEX_SYMBOLS)
        )
        quotes_key = f"quotes:{','.join(symbol_set)}"

        async def safe_public_module(name, task, fallback_factory):
            return await resolve_public_module(
                name, task, fallback_factory, _provider_status_from_exception, logger
            )

        (
            quotes_read,
            (macro_value, macro_stale, _macro_age, macro_cache_tier, macro_cache_hit),
            (movers_value, movers_stale, _movers_age, movers_cache_tier, movers_cache_hit),
            (sectors_value, sectors_stale, _sectors_age, sectors_cache_tier, sectors_cache_hit),
            index_read,
            picks_read,
        ) = await asyncio.gather(
            safe_public_module(
                "quotes",
                _get_or_refresh_public_module(
                    key=quotes_key,
                    fresh_ttl_seconds=QUOTES_FRESH_TTL_SECONDS,
                    stale_ttl_seconds=QUOTES_STALE_TTL_SECONDS,
                    fetcher=lambda: shared.fetch_bundle(symbol_set, user_id, consent_token),
                    warm_source=warm_source,
                ),
                lambda status_value: {
                    "quotes": {},
                    "provider_status": {f"quote:{symbol}": status_value for symbol in symbol_set},
                    "generated_at": _now_iso(),
                },
            )
            if symbol_set
            else shared.nothing_to_read(),
            safe_public_module(
                "macro",
                _get_or_refresh_public_module(
                    key="macro:v2:us",
                    fresh_ttl_seconds=QUOTES_FRESH_TTL_SECONDS,
                    stale_ttl_seconds=QUOTES_STALE_TTL_SECONDS,
                    fetcher=_fetch_macro_bundle,
                    warm_source=warm_source,
                ),
                lambda status_value: {
                    "vix": {
                        "label": "Volatility",
                        "value": None,
                        "delta_pct": None,
                        "as_of": None,
                        "source": "Unavailable",
                        "degraded": True,
                    },
                    "market_status": _scheduled_market_status_fallback(),
                    "provider_status": {
                        "volatility": status_value,
                        "market_status": status_value,
                    },
                },
            ),
            _load_us_movers(warm_source),
            safe_public_module(
                "sectors",
                _get_or_refresh_public_module(
                    key="sectors:v2:us",
                    fresh_ttl_seconds=SECTORS_FRESH_TTL_SECONDS,
                    stale_ttl_seconds=SECTORS_STALE_TTL_SECONDS,
                    fetcher=lambda: _fetch_sector_rotation_snapshot(user_id, consent_token),
                    warm_source=warm_source,
                ),
                lambda status_value: ([], status_value),
            ),
            shared.load_indices(warm_source),
            shared.load_picks(pick_symbols, warm_source),
        )
        quote_bundle = shared_last_close.merge_quote_bundles(
            quotes_read[0], index_read[0], picks_read[0]
        )
        # Reconcile home/picks quotes against canonical per-symbol quotes:sym:v1:{SYM}
        # across both L1 and L2 so the Stocks List never starts behind Quick View or One Chat (N5).
        bundle_quotes = quote_bundle.get("quotes")
        if isinstance(bundle_quotes, dict) and bundle_quotes:
            from hushh_mcp.services.market_provider_cache import _quote_observation_ts

            candidate_syms = {
                str(sym).strip().upper()
                for sym, raw_q in bundle_quotes.items()
                if isinstance(raw_q, dict)
                and (_safe_float(raw_q.get("price")) or 0) > 0
                and str(sym).strip()
            }
            canonical_by_symbol = await _load_canonical_symbol_quotes(candidate_syms)
            for sym, raw_q in list(bundle_quotes.items()):
                if not isinstance(raw_q, dict) or (_safe_float(raw_q.get("price")) or 0) <= 0:
                    continue
                sym_upper = str(sym).strip().upper()
                best_row = canonical_by_symbol.get(sym_upper) if sym_upper else None
                if best_row is not None and (
                    _quote_observation_ts(best_row) > _quote_observation_ts(raw_q) + 0.5
                ):
                    bundle_quotes[sym] = {**raw_q, **best_row}
        quote_map = quote_bundle["quotes"]
        if index_read[1]:
            for symbol in shared_last_close.INDEX_SYMBOLS:
                if quote := quote_map.get(symbol):
                    quote_map[symbol] = {**quote, "is_stale": True}
        provider_status.update({str(k): str(v) for k, v in quote_bundle["provider_status"].items()})
        for _value, read_stale, _age, read_tier, read_hit in (quotes_read, index_read, picks_read):
            stale = stale or read_stale
            aggregated_cache_tier = _merge_cache_tier(aggregated_cache_tier, read_tier)
            aggregated_cache_hit = aggregated_cache_hit and read_hit
        sp500_quote = quote_map.get("^GSPC") if isinstance(quote_map, dict) else None
        nasdaq_quote = quote_map.get("^IXIC") if isinstance(quote_map, dict) else None
        dow_quote = quote_map.get("^DJI") if isinstance(quote_map, dict) else None
        russell_quote = quote_map.get("^RUT") if isinstance(quote_map, dict) else None
        quoted_watchlist_symbols = [
            s
            for s in watchlist_symbols
            if _safe_float((quote_map.get(s) or {}).get("price")) is not None
        ]
        watchlist_symbols_for_cards = (
            quoted_watchlist_symbols if quoted_watchlist_symbols else watchlist_symbols
        )
        macro_bundle = macro_value if isinstance(macro_value, dict) else {}
        vix_payload = (
            macro_bundle.get("vix")
            if isinstance(macro_bundle.get("vix"), dict)
            else {
                "label": "Volatility",
                "value": None,
                "delta_pct": None,
                "as_of": None,
                "source": "Unavailable",
                "degraded": True,
            }
        )
        status_payload = (
            macro_bundle.get("market_status")
            if isinstance(macro_bundle.get("market_status"), dict)
            else {
                "label": "Market Status",
                "value": "Unknown",
                "delta_pct": None,
                "as_of": None,
                "source": "Unavailable",
                "degraded": True,
            }
        )
        provider_status.update(
            {str(k): str(v) for k, v in (macro_bundle.get("provider_status") or {}).items()}
        )
        if effective_exchange != DEFAULT_EXCHANGE:
            # VIX/macro stays US-shared; override only the market-status row with
            # the user's region using its own cached, exchange-specific fetch.
            try:
                region_status = await _fetch_market_status_for_exchange(effective_exchange)
                if isinstance(region_status, dict):
                    status_payload = region_status
                    provider_status["market_status"] = (
                        "partial" if region_status.get("degraded") else "ok"
                    )
            except Exception as exc:
                logger.warning(
                    "[Kai Market] region status override failed for %s: %s",
                    effective_exchange,
                    type(exc).__name__,
                )
        stale = stale or macro_stale
        aggregated_cache_tier = _merge_cache_tier(aggregated_cache_tier, macro_cache_tier)
        aggregated_cache_hit = aggregated_cache_hit and macro_cache_hit
        watchlist_rows: list[dict[str, Any]] = []
        renaissance_rows: list[dict[str, Any]] = []
        rec_semaphore = asyncio.Semaphore(RECOMMENDATION_FANOUT_CONCURRENCY)

        async def build_watchlist_row(
            symbol: str,
        ) -> tuple[dict[str, Any], dict[str, str], bool, str, bool]:
            quote = quote_map.get(symbol) if isinstance(quote_map, dict) else None
            quote_price = _safe_float((quote or {}).get("price"))
            rec_key = f"recommendation:{symbol}"

            async def fetch_recommendation_bundle() -> dict[str, Any]:
                async with rec_semaphore:
                    recommendation = await _fetch_recommendation(symbol, quote_price)
                    status_value = "partial" if recommendation.get("degraded") else "ok"
                    return {
                        "recommendation": recommendation,
                        "status": status_value,
                        "provider_status": {f"recommendation:{symbol}": status_value},
                    }

            (
                rec_value,
                rec_stale,
                _rec_age_seconds,
                rec_cache_tier,
                rec_cache_hit,
            ) = await _get_or_refresh_public_module(
                key=rec_key,
                fresh_ttl_seconds=RECOMMENDATION_FRESH_TTL_SECONDS,
                stale_ttl_seconds=RECOMMENDATION_STALE_TTL_SECONDS,
                fetcher=fetch_recommendation_bundle,
                warm_source=warm_source,
            )
            rec_bundle = rec_value if isinstance(rec_value, dict) else {}
            recommendation = (
                rec_bundle.get("recommendation")
                if isinstance(rec_bundle.get("recommendation"), dict)
                else _fallback_recommendation_from_quote(symbol, quote)
            )
            if _is_recommendation_gap_text(recommendation.get("detail")):
                recommendation = _fallback_recommendation_from_quote(symbol, quote)
            row = {
                "symbol": symbol,
                "symbol_quality": "tradable_ticker",
                "company_name": str((quote or {}).get("company_name") or symbol),
                "price": quote_price,
                "change_pct": _safe_float((quote or {}).get("change_percent")),
                "volume": _safe_int((quote or {}).get("volume")),
                "market_cap": _safe_float((quote or {}).get("market_cap")),
                "sector": str((quote or {}).get("sector") or "").strip() or None,
                "recommendation": str(recommendation.get("signal") or "NEUTRAL"),
                "recommendation_detail": str(recommendation.get("detail") or "").strip() or None,
                "recommendation_source": str(recommendation.get("source") or "Fallback"),
                "source_tags": sorted(
                    set(
                        [
                            str((quote or {}).get("source") or "Unknown"),
                            str(recommendation.get("source") or "Fallback"),
                        ]
                    )
                ),
                "degraded": bool(not quote or recommendation.get("degraded") or rec_stale),
                "as_of": (
                    (quote or {}).get("quoted_at")
                    if isinstance((quote or {}).get("quoted_at"), str)
                    else None
                ),
            }
            return (
                row,
                {f"recommendation:{symbol}": str(rec_bundle.get("status") or "partial")},
                rec_stale,
                rec_cache_tier,
                rec_cache_hit,
            )

        # Bounded concurrent rescue for up to 6 missing pick quotes during open
        # market hours (never an unbounded serial loop across 148 symbols).
        rescue_candidates = [
            str(pick_row.get("quote_symbol") or pick_row.get("input_symbol") or "").strip().upper()
            for pick_row in visible_pick_rows_source
            if (
                str(pick_row.get("quote_symbol") or pick_row.get("input_symbol") or "")
                .strip()
                .upper()
                and not (
                    quote_map.get(
                        str(pick_row.get("quote_symbol") or pick_row.get("input_symbol") or "")
                        .strip()
                        .upper()
                    )
                    if isinstance(quote_map, dict)
                    else None
                )
                and str(
                    provider_status.get(
                        f"quote:{str(pick_row.get('quote_symbol') or pick_row.get('input_symbol') or '').strip().upper()}"
                    )
                    or "partial"
                )
                != "unsupported"
            )
        ]
        rescue_candidates = list(dict.fromkeys(rescue_candidates))[:6]

        async def _rescue_missing_pick_quotes() -> None:
            if (
                not rescue_candidates
                or not _us_market_is_open()
                or _provider_in_cooldown("yahoo_quote_fast:global")
            ):
                return
            rescue_sem = asyncio.Semaphore(4)

            async def _rescue_one(sym: str) -> None:
                async with rescue_sem:
                    try:
                        rescued_quote = await fetch_market_data(
                            sym, user_id, consent_token, allow_slow_fallbacks=True
                        )
                    except Exception as rescue_error:
                        logger.debug(
                            "[Kai Market] row rescue quote failed for %s: %s", sym, rescue_error
                        )
                        return
                    rescued_price = _safe_float((rescued_quote or {}).get("price"))
                    if rescued_price is not None:
                        provider_status[f"quote:{sym}"] = "ok"
                        if isinstance(quote_map, dict):
                            quote_map[sym] = rescued_quote or {}
                        market_insights_cache.append_series_point(f"quote:{sym}", rescued_price)

            await asyncio.gather(*(_rescue_one(sym) for sym in rescue_candidates))

        movers_payload, movers_status = _us_mover_response(movers_value, movers_stale)
        provider_status.update({str(k): str(v) for k, v in movers_status.items()})
        stale = stale or movers_stale
        aggregated_cache_tier = _merge_cache_tier(aggregated_cache_tier, movers_cache_tier)
        aggregated_cache_hit = aggregated_cache_hit and movers_cache_hit

        news_symbols = list(dict.fromkeys(watchlist_symbols_for_cards))[:NEWS_SYMBOL_MAX]
        news_key = f"news:v6:{','.join(sorted(set(news_symbols)))}:{days_back}"

        async def fetch_news_bundle() -> dict[str, Any]:
            rows: list[dict[str, Any]] = []
            statuses: dict[str, str] = {}
            semaphore = asyncio.Semaphore(NEWS_FANOUT_CONCURRENCY)

            async def fetch_symbol_news(symbol: str) -> tuple[str, list[dict[str, Any]], str]:
                async with semaphore:
                    articles, status_value = await _fetch_enriched_symbol_news(
                        symbol,
                        user_id=user_id,
                        consent_token=consent_token,
                        days_back=days_back,
                    )
                    return symbol, articles, status_value

            news_results = await asyncio.gather(
                *(fetch_symbol_news(symbol) for symbol in news_symbols)
            )
            degraded_news: list[str] = []
            allowed_news_symbols = {str(sym).strip().upper() for sym in news_symbols if sym}
            for symbol, articles, status_value in news_results:
                statuses[f"news:{symbol}"] = status_value
                if status_value not in {"ok", "partial"}:
                    degraded_news.append(f"{symbol}:{status_value}")
                rows.extend(
                    _normalize_market_news_rows(
                        articles[:8],
                        symbol=symbol,
                        allowed_symbols=allowed_news_symbols,
                        require_symbol_relevance=True,
                    )[:4]
                )
            if degraded_news:
                logger.warning(
                    "[Kai Market] news bundle degraded for %s symbols: %s",
                    len(degraded_news),
                    ", ".join(degraded_news[:6]),
                )

            deduped, duplicate_count = _round_robin_market_news_rows(
                rows,
                symbols=news_symbols,
                limit=NEWS_ROWS_MAX,
                per_symbol_cap=NEWS_ROWS_PER_SYMBOL_MAX,
            )
            return {
                "rows": deduped,
                "provider_status": statuses,
                "coverage": {
                    "requested_symbol_count": len(news_symbols),
                    "represented_symbol_count": len(
                        {str(row.get("symbol") or "") for row in deduped}
                    ),
                    "duplicate_count": duplicate_count,
                },
            }

        mover_symbols = [
            str(row.get("symbol") or "").strip().upper()
            for bucket in ("gainers", "losers", "active")
            for row in (movers_payload.get(bucket) or [])
            if isinstance(row, dict) and str(row.get("symbol") or "").strip()
        ]
        sparkline_symbol_set = sorted(
            {symbol for symbol in mover_symbols if not symbol.startswith("^")}
        )

        async def _load_financial_summary_if_personalized():
            if not personalized:
                return None
            return await market_insights_cache.get_or_refresh(
                f"financial-summary:{user_id}",
                fresh_ttl_seconds=FINANCIAL_SUMMARY_FRESH_TTL_SECONDS,
                stale_ttl_seconds=FINANCIAL_SUMMARY_STALE_TTL_SECONDS,
                fetcher=lambda: _get_financial_summary(user_id),
                serve_stale_while_revalidate=True,
            )

        # Execute watchlist recommendations, bounded pick rescue, news, mover
        # sparklines, and personalized PKM summary concurrently instead of serially.
        (
            watchlist_results,
            _,
            news_read,
            sparklines_read,
            financial_summary_cache,
        ) = await asyncio.gather(
            asyncio.gather(
                *(build_watchlist_row(symbol) for symbol in watchlist_symbols_for_cards)
            ),
            _rescue_missing_pick_quotes(),
            _get_or_refresh_public_module(
                key=news_key,
                fresh_ttl_seconds=NEWS_FRESH_TTL_SECONDS,
                stale_ttl_seconds=NEWS_STALE_TTL_SECONDS,
                fetcher=fetch_news_bundle,
                warm_source="request",
            ),
            _load_mover_sparklines(sparkline_symbol_set, warm_source=warm_source),
            _load_financial_summary_if_personalized(),
        )

        for row, status_map, row_stale, row_cache_tier, row_cache_hit in watchlist_results:
            watchlist_rows.append(row)
            provider_status.update(status_map)
            stale = stale or row_stale
            aggregated_cache_tier = _merge_cache_tier(aggregated_cache_tier, row_cache_tier)
            aggregated_cache_hit = aggregated_cache_hit and row_cache_hit

        for pick_row in visible_pick_rows_source:
            stock = pick_row["row"]
            input_symbol = str(pick_row.get("input_symbol") or "").strip().upper()
            quote_symbol = str(pick_row.get("quote_symbol") or input_symbol).strip().upper()
            alias_repaired = bool(pick_row.get("alias_repaired"))
            tier = str(_pick_row_value(stock, "tier", "") or "").strip().upper() or None
            quote = quote_map.get(quote_symbol) if isinstance(quote_map, dict) else None
            quote_source = str((quote or {}).get("source") or "").strip() or "Unknown"
            quote_status = str(provider_status.get(f"quote:{quote_symbol}") or "partial")
            renaissance_rows.append(
                {
                    "symbol": quote_symbol or input_symbol,
                    "input_symbol": input_symbol or None,
                    "quote_symbol": quote_symbol or None,
                    "company_name": str(
                        _pick_row_value(stock, "company_name", quote_symbol) or quote_symbol
                    ),
                    "sector": str(_pick_row_value(stock, "sector", "") or "").strip() or None,
                    "tier": tier,
                    "tier_rank": int(_pick_row_value(stock, "tier_rank", 0) or 0),
                    "conviction_weight": float(TIER_WEIGHTS.get(tier or "", 0.5)),
                    "recommendation_bias": _recommendation_bias_from_tier(tier),
                    "investment_thesis": str(
                        _pick_row_value(stock, "investment_thesis", "") or ""
                    ).strip()
                    or None,
                    "fcf_billions": _safe_float(_pick_row_value(stock, "fcf_billions")),
                    "price": _safe_float((quote or {}).get("price")),
                    "change_pct": _safe_float((quote or {}).get("change_percent")),
                    "volume": _safe_int((quote or {}).get("volume")),
                    "market_cap": _safe_float((quote or {}).get("market_cap")),
                    "source_tags": sorted(set(["Renaissance", quote_source])),
                    **quote_observation_fields(quote, quote_status),
                    "alias_repaired": alias_repaired,
                    "quote_provider": quote_source,
                    "filtered_out_reason": None,
                }
            )

        sectors_pair = (
            sectors_value if isinstance(sectors_value, (tuple, list)) else ([], "partial")
        )
        sector_rotation = (
            sectors_pair[0] if len(sectors_pair) > 0 and isinstance(sectors_pair[0], list) else []
        )
        sector_status = (
            str(sectors_pair[1])
            if len(sectors_pair) > 1 and isinstance(sectors_pair[1], str)
            else "partial"
        )

        if not sector_rotation:
            sector_rotation = _fallback_sector_rotation_from_watchlist(watchlist_rows)
            sector_status = "partial"
        provider_status["sectors"] = sector_status

        stale = stale or sectors_stale
        aggregated_cache_tier = _merge_cache_tier(aggregated_cache_tier, sectors_cache_tier)
        aggregated_cache_hit = aggregated_cache_hit and sectors_cache_hit

        (
            news_value,
            news_stale,
            _news_age_seconds,
            news_cache_tier,
            news_cache_hit,
        ) = news_read
        news_bundle = news_value if isinstance(news_value, dict) else {}
        news_tape = news_bundle.get("rows") if isinstance(news_bundle.get("rows"), list) else []
        news_coverage = (
            news_bundle.get("coverage") if isinstance(news_bundle.get("coverage"), dict) else {}
        )
        provider_status.update(
            {str(k): str(v) for k, v in (news_bundle.get("provider_status") or {}).items()}
        )
        stale = stale or news_stale
        aggregated_cache_tier = _merge_cache_tier(aggregated_cache_tier, news_cache_tier)
        aggregated_cache_hit = aggregated_cache_hit and news_cache_hit

        news_by_symbol: dict[str, dict[str, Any]] = {}
        for news in news_tape:
            if not isinstance(news, dict):
                continue
            symbol = str(news.get("symbol") or "").strip().upper()
            title = str(news.get("title") or "").strip()
            if not symbol or not title or symbol in news_by_symbol:
                continue
            news_by_symbol[symbol] = news

        (
            symbol_series_raw,
            sparklines_stale,
            _sparklines_age,
            sparklines_tier,
            sparklines_cache_hit,
        ) = sparklines_read
        symbol_series = symbol_series_raw if isinstance(symbol_series_raw, dict) else {}
        if sparkline_symbol_set:
            provider_status["sparklines"] = "ok" if symbol_series else "unavailable"
        stale = stale or sparklines_stale
        aggregated_cache_tier = _merge_cache_tier(aggregated_cache_tier, sparklines_tier)
        aggregated_cache_hit = aggregated_cache_hit and sparklines_cache_hit
        if symbol_series:
            for bucket in ("gainers", "losers", "active"):
                for row in movers_payload.get(bucket) or []:
                    if not isinstance(row, dict):
                        continue
                    series = symbol_series.get(str(row.get("symbol") or "").strip().upper())
                    row["sparkline"] = series or None

        market_overview = _build_market_overview(
            sp500_quote,
            nasdaq_quote,
            dow_quote,
            russell_quote,
            vix_payload,
            status_payload,
            sparklines=symbol_series,
        )

        sparkline_points, sparkline_degraded, sparkline_sources = await _build_sparkline_points(
            sp500_quote
        )

        financial_summary: dict[str, Any] = {}
        total_value = None
        holdings_count: int | None = None
        hero_degraded = False
        if personalized and financial_summary_cache is not None:
            financial_summary = (
                financial_summary_cache.value
                if isinstance(financial_summary_cache.value, dict)
                else {}
            )
            stale = stale or financial_summary_cache.stale
            total_value = _safe_float(
                financial_summary.get("total_value")
                or financial_summary.get("portfolio_total_value")
            )
            holdings_count = _summary_count(financial_summary)
            if holdings_count == 0:
                holdings_count = len([row for row in watchlist_rows if row.get("symbol")])
            hero_degraded = total_value is None

        hero = {
            "total_value": total_value,
            "day_change_value": None,
            "day_change_pct": None,
            "sparkline_points": sparkline_points,
            "as_of": (sp500_quote or {}).get("quoted_at")
            if isinstance((sp500_quote or {}).get("quoted_at"), str)
            else _now_iso(),
            "source_tags": sorted(
                set([*(sparkline_sources or []), *(["PKM"] if personalized else [])])
            ),
            "degraded": bool(hero_degraded or sparkline_degraded),
            "holdings_count": holdings_count,
            "portfolio_value_bucket": (
                financial_summary.get("portfolio_value_bucket") if personalized else None
            ),
        }

        signals = _build_signals(
            watchlist=watchlist_rows,
            movers=movers_payload,
            vix_payload=vix_payload,
            source_tags=["PMP/FMP", "Finnhub", "Fallback"],
        )

        spotlight_candidates: list[dict[str, Any]] = []
        for row in watchlist_rows:
            symbol = str(row.get("symbol") or "").strip().upper()
            related_news = news_by_symbol.get(symbol) or {}
            spotlight_candidates.append(
                {
                    **row,
                    "headline": str(related_news.get("title") or "").strip() or None,
                    "headline_url": str(related_news.get("url") or "").strip() or None,
                    "headline_source": str(related_news.get("source_name") or "").strip() or None,
                }
            )
        spotlight_candidates.sort(key=_spotlight_rank, reverse=True)
        spotlights = [
            {
                "symbol": row.get("symbol"),
                "company_name": row.get("company_name"),
                "price": row.get("price"),
                "change_pct": row.get("change_pct"),
                "recommendation": row.get("recommendation"),
                "recommendation_detail": row.get("recommendation_detail"),
                "recommendation_source": row.get("recommendation_source"),
                "story": _spotlight_story(row),
                "confidence": _spotlight_confidence(row),
                "headline": row.get("headline"),
                "headline_url": row.get("headline_url"),
                "headline_source": row.get("headline_source"),
                "source_tags": row.get("source_tags") or [],
                "as_of": row.get("as_of"),
                "degraded": bool(row.get("degraded")),
            }
            for row in spotlight_candidates[:2]
        ]

        themes = [
            {
                "title": str(item.get("sector") or "Unknown"),
                "subtitle": "Sector rotation",
                "symbol": str(item.get("sector") or "").upper()[:6],
                "change_pct": item.get("change_pct"),
                "headline": None,
                "source_tags": item.get("source_tags") or ["Fallback"],
                "degraded": bool(item.get("degraded")),
            }
            for item in sector_rotation[:3]
        ]

        generated_at = _now_iso()
        # Only core price/index/mover failures mark the entire Market Home stale.
        # Optional enrichments (sparklines, analyst recs, thin news, or a single
        # delisted pick) stay visible in provider_status without poisoning healthy
        # live quotes as stale.
        core_stale_statuses = [
            value
            for key, value in provider_status.items()
            if (
                key in {"quote:^GSPC", "quote:^IXIC", "quote:^DJI", "quote:^RUT", "market_status"}
                or key.startswith("movers:")
            )
        ]
        if any(value != "ok" for value in core_stale_statuses):
            stale = True
        provider_cooldowns = market_insights_cache.provider_cooldown_snapshot()
        if provider_cooldowns:
            stale = True

        payload: dict[str, Any] = {
            "layout_version": "kai_home_v2",
            "user_id": user_id,
            "generated_at": generated_at,
            "stale": stale,
            "provider_status": provider_status,
            "hero": hero,
            "watchlist": watchlist_rows,
            "pick_sources": pick_sources,
            "active_pick_source": resolved_pick_source,
            "pick_rows": renaissance_rows,
            "renaissance_list": renaissance_rows,
            "movers": movers_payload,
            "sector_rotation": sector_rotation,
            "news_tape": news_tape,
            "signals": signals,
            "meta": {
                "stale": stale,
                "provider_status": provider_status,
                "cache_age_seconds": 0,
                "cache_tier": aggregated_cache_tier,
                "cache_hit": aggregated_cache_hit,
                "warm_source": warm_source,
                "market_mode": "personalized" if personalized else "baseline",
                "baseline_cache_tier": None if personalized else aggregated_cache_tier,
                "personalized_cache_tier": aggregated_cache_tier if personalized else None,
                "provider_cooldowns": provider_cooldowns,
                "symbol_quality": {
                    "requested_count": len(requested_watchlist_symbols),
                    "accepted_count": len(watchlist_symbols),
                    "filtered_count": len(filtered_symbols) + len(hidden_pick_symbols),
                },
                "news_coverage": news_coverage,
                "filtered_symbols": [*filtered_symbols, *hidden_pick_symbols],
            },
            # Backward compatibility fields.
            "market_overview": market_overview,
            "spotlights": spotlights,
            "themes": themes,
        }
        return jsonable_encoder(payload)

    try:
        (
            home_value,
            home_stale,
            home_age_seconds,
            home_cache_tier,
            home_cache_hit,
        ) = await _get_or_refresh_public_module(
            key=home_key,
            fresh_ttl_seconds=HOME_FRESH_TTL_SECONDS,
            stale_ttl_seconds=HOME_STALE_TTL_SECONDS,
            fetcher=build_payload,
            warm_source=warm_source,
            serve_stale_while_revalidate=True,
        )
    except Exception as exc:
        logger.exception(
            "[Kai Market] home payload build failed for %s: %s", user_id, type(exc).__name__
        )
        empty = _empty_market_home_payload(
            user_id=user_id,
            requested_watchlist_symbols=requested_watchlist_symbols,
            filtered_symbols=filtered_symbols,
            stale_reason="home_payload_build_failed",
            provider_status={"home": _provider_status_from_exception(exc)},
            market_mode="personalized" if personalized else "baseline",
        )
        if effective_exchange == DEFAULT_EXCHANGE and not _us_market_is_open():
            empty["market_overview"] = [_scheduled_market_status_fallback(DEFAULT_EXCHANGE)]
        return empty

    if home_cache_hit and isinstance(home_value, dict):
        # Component updates are shared while a viewer's aggregate can still be warm.
        home_value = dict(home_value)
        await _overlay_us_priority_snapshots(home_value, warm_source)

    return market_home_response(
        home_value,
        home_stale,
        home_age_seconds,
        home_cache_tier,
        home_cache_hit,
        warm_source,
        personalized,
        effective_exchange == DEFAULT_EXCHANGE and not _us_market_is_open(),
        lambda: _scheduled_market_status_fallback(DEFAULT_EXCHANGE),
        market_insights_cache.provider_cooldown_snapshot,
        logger,
    )


@router.get("/market/company-facts/{user_id}")
async def get_market_company_facts(
    user_id: _UserId,
    symbols: str = Query(min_length=1, max_length=128),
    firebase_uid: str = Depends(require_firebase_auth),
    market: Literal["US", "IN"] | None = None,
) -> dict[str, Any]:
    """Authenticated public company information, never derived from a person's vault."""
    verify_user_id_match(firebase_uid, user_id)
    requested = list(
        dict.fromkeys(part.strip().upper() for part in symbols.split(",") if part.strip())
    )
    if (
        not requested
        or len(requested) > 8
        or any(
            not symbol.isascii()
            or len(symbol) > 16
            or not symbol[0].isalnum()
            or not all(
                char.isalnum() or char in (".-&" if market == "IN" else ".-") for char in symbol
            )
            for symbol in requested
        )
    ):
        raise HTTPException(status_code=400, detail="Provide up to eight valid stock symbols.")
    if market == "IN" and any(symbol not in india_market.NSE_LARGE_CAPS for symbol in requested):
        raise HTTPException(status_code=422, detail="Select a supported NSE stock.")
    if market == "US" and any("." in yahoo_listing_symbol(symbol) for symbol in requested):
        raise HTTPException(status_code=422, detail="Select a supported US-listed stock.")
    semaphore = asyncio.Semaphore(4)

    async def load(symbol: str) -> tuple[str, dict[str, Any]]:
        provider_symbol = f"{symbol}.NS" if market == "IN" else yahoo_listing_symbol(symbol)
        # Existing callers can also submit fully qualified symbols without a market.
        listing_market = market
        if listing_market is None:
            if provider_symbol.endswith(".NS"):
                listing_market = "IN"
            elif "." not in provider_symbol:
                listing_market = "US"
        identity = {"symbol": symbol, "market": listing_market, "provider_symbol": provider_symbol}

        async def fetch_facts() -> dict[str, Any]:
            # Hold the permit during provider work, including background stale refreshes.
            async with semaphore:
                return await fetch_market_company_facts(provider_symbol)

        try:
            value = await read_company_facts(
                f"company_facts:v2:{listing_market or 'qualified'}:{provider_symbol}",
                provider_symbol,
                _get_or_refresh_public_module,
                fetch_facts,
                market_insights_cache,
            )
            return symbol, {**value, **identity}
        except Exception:
            logger.debug("[Kai Market] company facts unavailable for %s", symbol)
            return symbol, {**identity, "unavailable": True}

    return {"facts": dict(await asyncio.gather(*(load(symbol) for symbol in requested)))}


USD_INR_FRESH_TTL_SECONDS = 6 * 60 * 60
# Long on purpose: a rate-limited provider keeps serving the last good rate for two weeks
# rather than dropping the India display mode back to dollars.
USD_INR_STALE_TTL_SECONDS = 14 * 24 * 60 * 60


async def _get_usd_inr_rate() -> dict[str, Any]:
    value, stale, age_seconds, *_ = await _get_or_refresh_public_module(
        key="fx:usd_inr:v1",
        fresh_ttl_seconds=USD_INR_FRESH_TTL_SECONDS,
        stale_ttl_seconds=USD_INR_STALE_TTL_SECONDS,
        fetcher=fetch_usd_inr_rate,
        warm_source="fx_usd_inr",
    )
    return {**value, "stale": stale, "cache_age_seconds": age_seconds}


@router.get("/market/fx/usd-inr/{user_id}")
async def get_market_usd_inr_rate(
    user_id: _UserId,
    firebase_uid: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Rupees per dollar for the India display mode, with the day it was quoted.

    Public market data, never derived from a person's vault. With no cached rate and the
    provider down it answers 503, so the client keeps showing dollars instead of a guess.
    """
    verify_user_id_match(firebase_uid, user_id)
    try:
        return await _get_usd_inr_rate()
    except Exception as exc:
        logger.warning("[Kai Market] USD/INR rate unavailable: %s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="Exchange rate unavailable.") from exc


INDIA_HOME_FRESH_TTL_SECONDS = 300
INDIA_HOME_STALE_TTL_SECONDS = 7 * 24 * 60 * 60
# Movers have their own cache entry so a rate-limited refresh never overwrites the last good
# list: the stale copy is served until a refresh succeeds.
INDIA_MOVERS_FRESH_TTL_SECONDS = 300
INDIA_MOVERS_STALE_TTL_SECONDS = 7 * 24 * 60 * 60


INDIA_MOVERS_KEY = "india_movers:v1"
INDIA_INDICES_KEY = "india_indices:v1"
INDIA_INDICES_FRESH_TTL_SECONDS = 120


async def _refresh_india_movers() -> dict[str, Any]:
    """Keep the last complete NSE ranking through thin or regressed refreshes."""
    value = await india_market.fetch_india_movers()
    previous: Any = market_insights_cache.peek(INDIA_MOVERS_KEY)
    previous_value = previous.value if previous else None
    if previous_value is None:
        try:
            entry = await get_market_cache_store_service().get_entry(INDIA_MOVERS_KEY)
            previous_value = entry.payload if entry else None
        except Exception:
            previous_value = None
    if isinstance(previous_value, dict):
        previous_time = observation_time(previous_value.get("as_of"))
        current_time = observation_time(value.get("as_of"))
        if previous_time and (current_time is None or current_time < previous_time):
            raise RuntimeError("india_movers_regressed_refresh")
        if (
            previous_value.get("universe_size", 0) >= india_market.INDIA_MOVERS_MIN_COVERAGE
            and complete_movers(previous_value)
            and value.get("degraded")
        ):
            raise RuntimeError("india_movers_incomplete_refresh")
    return value


async def _get_india_market_payload(user_id: str, days_back: int) -> dict[str, Any]:
    """India market view. Its cache key is outside every US-gated prefix on purpose:
    NSE hours never overlap the US session, so a US-closed pause would freeze it."""

    async def indices() -> dict[str, Any]:
        async def fetch() -> dict[str, Any]:
            rows = await india_market.fetch_india_indices()
            if not rows:
                raise RuntimeError("india_indices_empty")
            return {"quotes": rows}

        value, stale, *_ = await _get_or_refresh_public_module(
            key=INDIA_INDICES_KEY,
            fresh_ttl_seconds=INDIA_INDICES_FRESH_TTL_SECONDS,
            stale_ttl_seconds=INDIA_HOME_STALE_TTL_SECONDS,
            fetcher=fetch,
            warm_source="india_market",
        )
        return {
            symbol: {**row, "is_stale": stale or row.get("is_stale")}
            for symbol, row in value["quotes"].items()
        }

    async def movers() -> dict[str, Any]:
        value, stale, *_ = await _get_or_refresh_public_module(
            key=INDIA_MOVERS_KEY,
            fresh_ttl_seconds=INDIA_MOVERS_FRESH_TTL_SECONDS,
            stale_ttl_seconds=INDIA_MOVERS_STALE_TTL_SECONDS,
            fetcher=_refresh_india_movers,
            warm_source="india_market",
        )
        return stale_movers(value) if stale else dict(value)

    async def news() -> list[dict[str, Any]]:
        async def fetch() -> list[dict[str, Any]]:
            rows = await india_market.fetch_india_news(days_back)
            if not rows:
                raise RuntimeError("india_news_empty")
            return rows

        value, *_ = await _get_or_refresh_public_module(
            key=f"india_news:v1:{days_back}",
            fresh_ttl_seconds=300,
            stale_ttl_seconds=24 * 60 * 60,
            fetcher=fetch,
            warm_source="india_market",
        )
        return list(value)

    async def build() -> dict[str, Any]:
        loaded = await load_india_home(
            days_back,
            lambda: _fetch_market_status_for_exchange("NS"),
            lambda: _scheduled_market_status_fallback("NS"),
            movers,
            news,
            indices,
        )
        base = _empty_market_home_payload(
            user_id=user_id,
            requested_watchlist_symbols=[],
            filtered_symbols=[],
            stale_reason="india_home",
            market_mode="baseline",
        )
        return jsonable_encoder(assemble_india_payload(base, loaded))

    try:
        value, stale, age_seconds, cache_tier, cache_hit = await _get_or_refresh_public_module(
            key=f"india_home:v1:{days_back}",
            fresh_ttl_seconds=INDIA_HOME_FRESH_TTL_SECONDS,
            stale_ttl_seconds=INDIA_HOME_STALE_TTL_SECONDS,
            fetcher=build,
            warm_source="india_market",
        )
    except Exception as exc:
        logger.exception("[Kai Market] India home failed: %s", type(exc).__name__)
        empty = _empty_market_home_payload(
            user_id=user_id,
            requested_watchlist_symbols=[],
            filtered_symbols=[],
            stale_reason="india_home_failed",
            provider_status={"india_home": _provider_status_from_exception(exc)},
            market_mode="baseline",
        )
        empty["market"] = "IN"
        empty["market_overview"] = [_scheduled_market_status_fallback("NS")]
        return empty
    result = dict(value)
    if cache_hit:
        # Quotes, market status, news and movers advance independently of the cached aggregate.
        index_rows, mover_rows, news_rows, status_row = await asyncio.gather(
            indices(),
            movers(),
            news(),
            _fetch_market_status_for_exchange("NS"),
            return_exceptions=True,
        )
        fresh_status = (
            status_row
            if isinstance(status_row, dict)
            and not _market_status_is_stale_for_exchange(status_row, "NS")
            else _scheduled_market_status_fallback("NS")
        )
        overview_rows = list(result.get("market_overview", []))
        if isinstance(index_rows, dict):
            latest = [
                row
                for row in india_market.build_india_overview(index_rows, fresh_status)
                if row.get("symbol") in index_rows
            ]
            overview_rows = overlay_index_rows(overview_rows, latest)
        overview_rows = [row for row in overview_rows if row.get("label") != "Market Status"]
        result["market_overview"] = [*overview_rows, fresh_status]
        if isinstance(mover_rows, dict) and any(
            mover_rows.get(bucket) for bucket in ("gainers", "losers", "active")
        ):
            result["movers"] = mover_rows
        if isinstance(news_rows, list):
            result["news_tape"] = news_rows
    result["stale"] = bool(result.get("stale")) or stale
    result["meta"] = {
        **result.get("meta", {}),
        "stale": result["stale"],
        "cache_age_seconds": age_seconds,
        "cache_tier": cache_tier,
        "cache_hit": cache_hit,
    }
    return result


@router.get("/market/insights/baseline/{user_id}")
async def get_market_insights_baseline(
    user_id: _UserId,
    days_back: int = Query(default=7, ge=1, le=14),
    market: Literal["US", "IN"] = Query(
        default="US", description="Market view. IN is the India view (NIFTY, SENSEX)."
    ),
    firebase_uid: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    verify_user_id_match(firebase_uid, user_id)
    if market == "IN":
        return await _get_india_market_payload(user_id, days_back)

    requested_watchlist_symbols = list(DEFAULT_SYMBOLS)
    filtered_symbols: list[dict[str, Any]] = []
    watchlist_symbols = list(DEFAULT_SYMBOLS)

    return await _get_market_insights_payload(
        user_id=user_id,
        requested_watchlist_symbols=requested_watchlist_symbols,
        filtered_symbols=filtered_symbols,
        watchlist_symbols=watchlist_symbols,
        days_back=days_back,
        active_pick_source=DEFAULT_PICK_SOURCE_ID,
        consent_token=None,
        personalized=False,
    )


@router.get("/market/insights/{user_id}")
async def get_market_insights(
    user_id: _UserId,
    symbols: str | None = Query(
        default=None, max_length=512, description="CSV list of symbols, max 8"
    ),
    days_back: int = Query(default=7, ge=1, le=14),
    pick_source: str | None = Query(
        default=None,
        max_length=256,
        description="Active market picks source. Only the default source is live today.",
    ),
    tz: str | None = Query(
        default=None,
        max_length=64,
        description="Client IANA timezone (e.g. America/New_York) used to pick the regional exchange.",
    ),
    exchange: str | None = Query(
        default=None,
        max_length=8,
        description="Explicit Finnhub exchange code override (e.g. US, L, T). Falls back to tz/US.",
    ),
    token_data: dict = Depends(hub_content_owner),
) -> dict[str, Any]:
    if token_data["user_id"] != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User ID does not match token",
        )

    symbol_master = get_symbol_master_service()
    requested_watchlist_symbols = _normalize_symbols(symbols)
    filtered_symbols: list[dict[str, Any]] = []
    watchlist_symbols: list[str] = []
    for raw_symbol in requested_watchlist_symbols:
        classification = symbol_master.classify(raw_symbol)
        if classification.tradable:
            watchlist_symbols.append(classification.symbol)
            continue
        filtered_symbols.append(
            {
                "input_symbol": raw_symbol,
                "normalized_symbol": classification.symbol,
                "reason": classification.reason,
                "trust_tier": classification.trust_tier,
            }
        )
    if watchlist_symbols:
        watchlist_symbols = list(dict.fromkeys(watchlist_symbols))
    if not watchlist_symbols:
        watchlist_symbols = DEFAULT_SYMBOLS
    active_pick_source = _normalize_pick_source(pick_source)
    consent_token = _coerce_consent_token(token_data.get("token"))
    if not consent_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid consent token",
        )

    resolved_exchange = _normalize_exchange(exchange) if exchange else _exchange_for_timezone(tz)

    return await _get_market_insights_payload(
        user_id=user_id,
        requested_watchlist_symbols=requested_watchlist_symbols,
        filtered_symbols=filtered_symbols,
        watchlist_symbols=watchlist_symbols,
        days_back=days_back,
        active_pick_source=active_pick_source,
        consent_token=consent_token,
        personalized=True,
        exchange=resolved_exchange,
    )


@router.get("/market/news/baseline/{user_id}")
async def get_market_news_baseline(
    user_id: _UserId,
    days_back: int = Query(default=7, ge=1, le=14),
    cursor: str | None = Query(
        default=None,
        max_length=NEWS_FEED_CURSOR_MAX_LENGTH,
    ),
    limit: int = Query(
        default=NEWS_FEED_PAGE_DEFAULT,
        ge=1,
        le=NEWS_FEED_PAGE_MAX,
    ),
    firebase_uid: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Read one page from the shared baseline news snapshot without vault access."""
    verify_user_id_match(firebase_uid, user_id)
    return await _get_market_news_feed_page(
        user_id=user_id,
        symbols=DEFAULT_SYMBOLS[:NEWS_SYMBOL_MAX],
        days_back=days_back,
        cursor=cursor,
        limit=limit,
        consent_token=None,
    )


@router.get("/market/news/{user_id}")
async def get_market_news(
    user_id: _UserId,
    symbols: str | None = Query(
        default=None,
        max_length=512,
        description="CSV list of symbols used for the private market feed, max 3",
    ),
    days_back: int = Query(default=7, ge=1, le=14),
    cursor: str | None = Query(
        default=None,
        max_length=NEWS_FEED_CURSOR_MAX_LENGTH,
    ),
    limit: int = Query(
        default=NEWS_FEED_PAGE_DEFAULT,
        ge=1,
        le=NEWS_FEED_PAGE_MAX,
    ),
    token_data: dict = Depends(hub_content_owner),
    market: Literal["US", "IN"] = "US",
) -> dict[str, Any]:
    """Read one cursor page from a vault-owner's bounded market-news snapshot."""
    if token_data["user_id"] != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User ID does not match token",
        )
    consent_token = _coerce_consent_token(token_data.get("token"))
    if not consent_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid consent token",
        )
    if market == "IN":
        symbol = (symbols or "").strip().upper()
        if symbol not in india_market.NSE_LARGE_CAPS or cursor:
            raise HTTPException(status_code=422, detail="Select a supported NSE stock.")

        async def fetch_india_company_news() -> list[dict[str, Any]]:
            return await india_market.fetch_india_news(days_back, symbol=symbol)

        rows, stale, age, tier, hit = await _get_or_refresh_public_module(
            key=f"india_company_news:v1:{symbol}:{days_back}",
            fresh_ttl_seconds=300,
            stale_ttl_seconds=24 * 60 * 60,
            fetcher=fetch_india_company_news,
            warm_source="india_market",
        )
        return {
            "items": rows[:limit],
            "next_cursor": None,
            "has_more": False,
            "snapshot_id": f"india:{symbol}",
            "generated_at": _now_iso(),
            "stale": stale,
            "cache": {"tier": tier, "age_seconds": age, "hit": hit},
            "provider_status": {"india_news": "partial" if stale else "ok"},
        }
    return await _get_market_news_feed_page(
        user_id=user_id,
        symbols=_select_news_symbols(symbols),
        days_back=days_back,
        cursor=cursor,
        limit=limit,
        consent_token=consent_token,
    )


@router.get("/stock-preview/{user_id}")
async def get_stock_preview(
    user_id: _UserId,
    symbol: str = Query(..., min_length=1, max_length=20, description="Ticker symbol"),
    pick_source: str | None = Query(default=None, max_length=256),
    token_data: dict = Depends(hub_content_owner),
) -> dict[str, Any]:
    if token_data["user_id"] != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User ID does not match token",
        )

    consent_token = _coerce_consent_token(token_data.get("token"))
    if not consent_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid consent token",
        )

    repaired_symbol, _ = _repair_quote_symbol(symbol)
    classification = get_symbol_master_service().classify(repaired_symbol)
    normalized_symbol = classification.symbol
    active_pick_source = _normalize_pick_source(pick_source)
    pick_rows_source, pick_sources, resolved_pick_source = await _resolve_pick_source_rows(
        user_id,
        active_pick_source,
    )
    selected_source_meta = next(
        (
            source
            for source in pick_sources
            if str(source.get("id") or "").strip() == resolved_pick_source
        ),
        None,
    )

    quote_payload: dict[str, Any]
    try:
        quote_payload = await fetch_market_data(normalized_symbol, user_id, consent_token) or {}
    except Exception as exc:
        logger.warning(
            "[Kai Market] stock preview quote failed for %s: %s",
            normalized_symbol,
            type(exc).__name__,
        )
        quote_payload = {}

    matched_row: dict[str, Any] | None = None
    for row in pick_rows_source:
        candidate_symbol, _ = _repair_quote_symbol(_pick_row_value(row, "ticker", ""))
        if isinstance(row, dict):
            row_symbol = candidate_symbol
            if row_symbol != normalized_symbol:
                continue
            matched_row = row
            break

        row_symbol = candidate_symbol
        if row_symbol != normalized_symbol:
            continue
        matched_row = {
            "ticker": getattr(row, "ticker", None),
            "company_name": getattr(row, "company_name", None),
            "sector": getattr(row, "sector", None),
            "tier": getattr(row, "tier", None),
            "tier_rank": getattr(row, "tier_rank", None),
            "conviction_weight": getattr(row, "conviction_weight", None),
            "recommendation_bias": getattr(row, "recommendation_bias", None),
            "investment_thesis": getattr(row, "investment_thesis", None),
            "fcf_billions": getattr(row, "fcf_billions", None),
        }
        break

    advisor_summary: dict[str, Any] | None = None
    if resolved_pick_source.startswith("ria:"):
        resolved_ria_source = await RIAIAMService().resolve_investor_pick_source(
            user_id, resolved_pick_source
        )
        ria_package = (resolved_ria_source or {}).get("package") or {}
        top_picks = ria_package.get("top_picks") if isinstance(ria_package, dict) else []
        avoid_rows = ria_package.get("avoid_rows") if isinstance(ria_package, dict) else []
        screening_sections = (
            ria_package.get("screening_sections") if isinstance(ria_package, dict) else []
        )
        matched_avoid_row = (
            next(
                (
                    row
                    for row in avoid_rows
                    if _repair_quote_symbol(_pick_row_value(row, "ticker", ""))[0]
                    == normalized_symbol
                ),
                None,
            )
            if isinstance(avoid_rows, list)
            else None
        )
        has_screening_rows = _count_screening_rows(screening_sections) > 0
        selected_state = (
            str((selected_source_meta or {}).get("state") or "unavailable").strip() or "unavailable"
        )
        ticker_status = "not_listed"
        if selected_state == "pending":
            ticker_status = "pending"
        elif selected_state == "unavailable":
            ticker_status = "unavailable"
        elif matched_row:
            ticker_status = "included"
        elif matched_avoid_row:
            ticker_status = "excluded"
        elif has_screening_rows:
            ticker_status = "screened"
        advisor_summary = {
            "source_id": resolved_pick_source,
            "source_label": str((selected_source_meta or {}).get("label") or "Advisor list"),
            "kind": "ria",
            "state": selected_state,
            "package_note": str(ria_package.get("package_note") or "").strip() or None,
            "top_pick_count": len(top_picks) if isinstance(top_picks, list) else 0,
            "avoid_count": len(avoid_rows) if isinstance(avoid_rows, list) else 0,
            "screening_section_count": len(screening_sections)
            if isinstance(screening_sections, list)
            else 0,
            "screening_row_count": _count_screening_rows(screening_sections),
            "ticker_status": ticker_status,
            "avoid_reason": str(_pick_row_value(matched_avoid_row, "reason", "") or "").strip()
            or None,
            "resolved_with_fallback": resolved_pick_source != active_pick_source,
        }

    return {
        "symbol": normalized_symbol,
        "active_pick_source": resolved_pick_source,
        "pick_sources": pick_sources,
        "quote": stock_preview_quote(quote_payload, normalized_symbol, _safe_float, _safe_int),
        "list_match": {
            "in_list": bool(matched_row),
            "source_id": resolved_pick_source,
            "label": "On selected list" if matched_row else "Not on selected list",
            "company_name": matched_row.get("company_name") if matched_row else None,
            "sector": matched_row.get("sector") if matched_row else None,
            "tier": matched_row.get("tier") if matched_row else None,
            "tier_rank": matched_row.get("tier_rank") if matched_row else None,
            "conviction_weight": matched_row.get("conviction_weight") if matched_row else None,
            "recommendation_bias": matched_row.get("recommendation_bias") if matched_row else None,
            "investment_thesis": matched_row.get("investment_thesis") if matched_row else None,
            "fcf_billions": matched_row.get("fcf_billions") if matched_row else None,
        },
        "advisor_summary": advisor_summary,
    }


async def _fetch_market_status(exchange: str = DEFAULT_EXCHANGE):
    from hushh_mcp.services.market_data_provider import (
        MarketDataRequest,
        fetch_with_market_provider,
    )

    if _normalize_exchange(exchange) == DEFAULT_EXCHANGE and not _us_market_is_open():
        return _scheduled_market_status_fallback(DEFAULT_EXCHANGE)
    return await fetch_with_market_provider(
        MarketDataRequest("market_status", exchange=exchange),
        lambda: _legacy_fetch_market_status(exchange=exchange),
    )


async def _fetch_movers_from_fmp():
    from hushh_mcp.services.market_data_provider import (
        MarketDataRequest,
        fetch_with_market_provider,
    )

    return await fetch_with_market_provider(
        MarketDataRequest("movers"), lambda: _legacy_fetch_movers_from_fmp()
    )


async def _fetch_sector_rotation_from_fmp():
    from hushh_mcp.services.market_data_provider import (
        MarketDataRequest,
        fetch_with_market_provider,
    )

    return await fetch_with_market_provider(
        MarketDataRequest("sector_rotation"), lambda: _legacy_fetch_sector_rotation_from_fmp()
    )


async def _fetch_symbol_price_series(symbol: str):
    from hushh_mcp.services.market_data_provider import (
        MarketDataRequest,
        fetch_with_market_provider,
    )

    return await fetch_with_market_provider(
        MarketDataRequest("intraday", (symbol,)), lambda: _legacy_fetch_symbol_price_series(symbol)
    )


async def _load_mover_sparklines(
    symbols: list[str], *, warm_source: str
) -> tuple[Any, bool, int, str, bool]:
    if not symbols:
        # No optional module participates in the aggregate cache result.
        return {}, False, 0, "memory", True
    # Optional history must not discard usable quotes, movers or news when
    # a closed session has no saved series (or its provider fails while open).
    return await resolve_public_module(
        "sparklines",
        _get_or_refresh_public_module(
            key=f"sparklines:{','.join(symbols)}",
            fresh_ttl_seconds=SPARKLINES_FRESH_TTL_SECONDS,
            stale_ttl_seconds=SPARKLINES_STALE_TTL_SECONDS,
            fetcher=lambda: _fetch_symbol_series_batch(symbols),
            warm_source=warm_source,
            serve_stale_while_revalidate=True,
        ),
        lambda _status: {},
        _provider_status_from_exception,
        logger,
    )


async def _fetch_symbol_series_batch(symbols: list[str]):
    from hushh_mcp.services.market_data_provider import (
        MarketDataRequest,
        fetch_with_market_provider,
    )

    return await fetch_with_market_provider(
        MarketDataRequest("intraday", tuple(symbols)),
        lambda: _legacy_fetch_symbol_series_batch(symbols),
    )


async def _fetch_recommendation(symbol: str, quote_price: float | None) -> dict[str, Any]:
    from hushh_mcp.services.market_data_provider import (
        MarketDataRequest,
        fetch_with_market_provider,
    )

    return await fetch_with_market_provider(
        MarketDataRequest("recommendations", (symbol,)),
        lambda: _legacy_fetch_recommendation(symbol, quote_price),
    )
