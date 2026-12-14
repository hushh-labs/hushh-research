"""
Public batch market quotes.

    GET /api/market/quotes?symbols=AAPL,MSFT,BRK-B

WHY THIS EXISTS. Market quotes are public provider data — `fetch_market_data` says exactly that,
the L1/L2 cache key carries no user, and `fetch_market_data_batch` takes `consent_token=None`. The
data layer was always common; only the doors onto it were user-scoped, so the Hushh Tech marquee
had no way in and grew its own Yahoo client instead. Two implementations of one cache is the thing
worth removing, so this is the shared door: one warm cache serving both Cloud Run services.

WHAT IT REUSES, rather than restating:

  - `_get_or_refresh_public_module` for the read order — L1 memory (MarketInsightsCache), then L2
    Postgres (`kai_market_cache_entries`), then live providers with write-through to both. L2 is
    what makes this genuinely shared: two services, and every instance of each, warm the same rows.
  - The `quotes:` key prefix, already registered in MARKET_PRICE_SENSITIVE_PREFIXES, so the fresh
    window is 120s while the US session is scheduled open and 1800s when it is closed. The cadence
    is not restated here; it is inherited.
  - `fetch_market_data_batch` for the provider ladder and its cooldowns.

No consent token, deliberately and narrowly: this returns prices for symbols the caller names and
nothing derived from anyone's holdings, picks or vault. It is the same public posture as
`/api/tickers/search`. Anything user-shaped stays on the authenticated routes where it belongs.
"""

import hashlib
import logging
import math
from datetime import datetime, timezone
from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, Query

from api.routes.kai._market_presentation import quote_observation_fields
from api.routes.kai.market_insights import _get_or_refresh_public_module
from hushh_mcp.market_data.ports import MarketDataRequest
from hushh_mcp.operons.kai.fetchers import fetch_market_data_batch
from hushh_mcp.services.market_cache_store import get_market_cache_store_service
from hushh_mcp.services.market_provider_cache import _resolve_closed_shared_quote_fallback
from hushh_mcp.services.market_refresh_policy import MarketPriceRefreshPaused
from hushh_mcp.types import UserID

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/market", tags=["Market (Public)"])

# A public endpoint that fans out per symbol is an amplifier if it is unbounded. The Hushh Tech
# marquee asks for 27.
MAX_SYMBOLS = 50

# Anything longer is not a ticker. Bounds the work before any of it reaches a provider.
MAX_SYMBOL_LENGTH = 16

# Audit identity for the shared path. There is no person behind a marquee render, and passing a
# real user id would imply one.
PUBLIC_AUDIENCE = UserID("public-market-quotes")

# The fetcher applies the market-aware window itself; these are the outer bounds handed to the
# module cache. Stale is generous on purpose — serving a quote a few minutes old beats serving a
# blank strip when a provider is in cooldown.
FRESH_TTL_SECONDS = 120
LIVE_FRESH_TTL_SECONDS = 2
STALE_TTL_SECONDS = 3_600


def finite_number(value: Any) -> float | None:
    return (
        float(value)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
        else None
    )


def normalize_symbols(raw: str) -> list[str]:
    """Upper-case, de-duplicated, order-preserving, and bounded.

    Order is preserved so the caller's strip renders in the order it asked for, and the cache key
    below sorts separately — two callers asking for the same set in different orders should share
    one cache entry rather than warming two.
    """
    seen: dict[str, None] = {}
    for chunk in str(raw or "").split(","):
        symbol = chunk.strip().upper()
        if not symbol or len(symbol) > MAX_SYMBOL_LENGTH:
            continue
        # Letters, digits, and the separators real tickers use: BRK-B, 2222.SR, 601939.SS.
        if not all(char.isalnum() or char in {".", "-", "^", "="} for char in symbol):
            continue
        seen.setdefault(symbol, None)
    return list(seen)[:MAX_SYMBOLS]


def quotes_cache_key(symbols: list[str], *, live: bool = False) -> str:
    """A stable key for a symbol set, under the price-sensitive `quotes:` prefix.

    Hashed rather than joined: the raw list would make a key hundreds of characters long, and the
    cache key is a Postgres primary key.
    """
    digest = hashlib.sha256(",".join(sorted(symbols)).encode("utf-8")).hexdigest()[:32]
    tier = "live" if live else "batch"
    return f"quotes:public:{tier}:{digest}"


@router.get("/quotes")
async def public_market_quotes(
    symbols: str = Query(
        ..., min_length=1, max_length=1_024, description="Comma-separated tickers"
    ),
    live: Annotated[
        bool,
        Query(description="Tighten open-session freshness for active live views"),
    ] = False,
) -> dict[str, Any]:
    requested = normalize_symbols(symbols)
    if not requested:
        raise HTTPException(status_code=400, detail="No valid ticker symbols were provided.")
    is_live = live is True

    async def load() -> dict[str, Any]:
        quotes = await fetch_market_data_batch(requested, PUBLIC_AUDIENCE, None)
        if not isinstance(quotes, dict) or not any(
            (finite_number((row or {}).get("price")) or 0) > 0
            for row in quotes.values()
            if isinstance(row, dict)
        ):
            # Keep the previous observed quote through a provider outage/cooldown.
            raise RuntimeError("public_quotes_unavailable")
        return {"quotes": quotes if isinstance(quotes, dict) else {}}

    cache_key = quotes_cache_key(requested, live=is_live)
    fresh_ttl = LIVE_FRESH_TTL_SECONDS if is_live else FRESH_TTL_SECONDS
    try:
        (
            payload,
            stale,
            age_seconds,
            cache_tier,
            cache_hit,
        ) = await _get_or_refresh_public_module(
            key=cache_key,
            fresh_ttl_seconds=fresh_ttl,
            stale_ttl_seconds=STALE_TTL_SECONDS,
            fetcher=load,
            warm_source="public_quotes_live" if is_live else "public_quotes",
        )
    except MarketPriceRefreshPaused:
        # When US markets are closed and this exact batch hash has never been cached,
        # replay last-close quotes already stored in shared picks/history caches
        # instead of failing with 503.
        replay_at = datetime.now(timezone.utc)
        fallback_quotes = await _resolve_closed_shared_quote_fallback(
            MarketDataRequest("quotes", tuple(requested)),
            key=cache_key,
            moment=replay_at,
            store=get_market_cache_store_service(),
        )
        if fallback_quotes is not None and fallback_quotes.value:
            payload = {"quotes": fallback_quotes.value}
            stale = True
            age_seconds = max(0, int(replay_at.timestamp() - fallback_quotes.cached_at))
            cache_tier = fallback_quotes.cache_tier
            cache_hit = True
        else:
            raise HTTPException(
                status_code=503, detail="Market quotes are temporarily unavailable."
            )
    except Exception:
        logger.error("market.public_quotes.error", exc_info=True)
        raise HTTPException(status_code=503, detail="Market quotes are temporarily unavailable.")

    resolved = payload.get("quotes") if isinstance(payload, dict) else {}
    resolved = resolved if isinstance(resolved, dict) else {}

    # The caller's order, and only symbols that actually resolved. A row with no price is omitted
    # rather than zero-filled: a rendered zero is indistinguishable from a real one.
    rows = [
        {
            "symbol": symbol,
            "price": float(resolved[symbol].get("price") or 0),
            "change_percent": finite_number(resolved[symbol].get("change_percent")) or 0,
            "change_pct": finite_number(resolved[symbol].get("change_percent")),
            **quote_observation_fields(resolved[symbol], stale=stale),
            "company_name": resolved[symbol].get("company_name") or symbol,
            "source": resolved[symbol].get("source") or "Unknown",
            **(
                {"sparkline": resolved[symbol]["sparkline"]}
                if isinstance(resolved[symbol].get("sparkline"), list)
                and len(resolved[symbol]["sparkline"]) >= 2
                else {}
            ),
            **(
                {"sparkline_points": resolved[symbol]["sparkline_points"]}
                if isinstance(resolved[symbol].get("sparkline_points"), list)
                and len(resolved[symbol]["sparkline_points"]) >= 2
                else {}
            ),
        }
        for symbol in requested
        if isinstance(resolved.get(symbol), dict)
        and (finite_number(resolved[symbol].get("price")) or 0) > 0
    ]

    return {
        "success": bool(rows),
        "quotes": rows,
        "count": len(rows),
        "requested": len(requested),
        "cache": {"tier": cache_tier, "hit": bool(cache_hit), "age_seconds": int(age_seconds)},
    }
