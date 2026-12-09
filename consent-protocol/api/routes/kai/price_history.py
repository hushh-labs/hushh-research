"""Bounded public stock history, separate from a person's holdings and spot quote."""

import math
import re
from datetime import datetime, timezone
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query

from api.middleware import require_firebase_auth, verify_user_id_match
from api.middlewares.rate_limit import consume_shared_rate_limit_budget
from hushh_mcp.market_data.history import (
    LISTING_TRANSITIONS,
    UnsupportedHistoryListing,
    fetch_daily_history,
)
from hushh_mcp.market_data.ports import MarketDataUnavailable
from hushh_mcp.services.market_provider_telemetry import (
    degraded_provider_resources,
    finish_provider_call_counts,
    start_provider_call_counts,
)
from hushh_mcp.services.symbol_master_service import get_symbol_master_service

router = APIRouter()


class _IncompleteHistory(MarketDataUnavailable):
    """Keep an individual observed close while preserving an older complete cached chart."""

    def __init__(self, value: dict[str, Any]) -> None:
        super().__init__("insufficient_observations")
        self.value = value


@router.get("/market/history/{user_id}")
async def get_stock_price_history(
    user_id: Annotated[str, Path(min_length=1, max_length=128)],
    symbol: Annotated[str, Query(pattern=r"^[A-Z][A-Z0-9.&-]{0,15}$")],
    firebase_uid: str = Depends(require_firebase_auth),
    market: Literal["US", "IN"] = "US",
) -> dict[str, Any]:
    """Observed month of daily closes; never synthesize intraday observations."""
    verify_user_id_match(firebase_uid, user_id)
    from hushh_mcp.market_data.india_market import NSE_LARGE_CAPS

    metadata = get_symbol_master_service().get_ticker_metadata(symbol) if market == "US" else None
    if market == "IN" and symbol not in NSE_LARGE_CAPS:
        raise HTTPException(status_code=422, detail="Select a supported NSE stock.")
    exchange = str((metadata or {}).get("exchange") or "").strip().upper()
    if exchange and exchange not in {
        "NASDAQ",
        "NYSE",
        "AMEX",
        "NYSE AMERICAN",
        "NYSE ARCA",
        "CBOE",
        "BATS",
        "NEW YORK STOCK EXCHANGE",
        "NEW YORK STOCK EXCHANGE, INC.",
        "NASDAQ GLOBAL MARKET",
        "NASDAQ GLOBAL SELECT MARKET",
        "NASDAQ CAPITAL MARKET",
    }:
        raise HTTPException(status_code=422, detail="Select a supported US-listed stock.")
    verify_listing = market == "US" and not exchange
    if verify_listing:
        # Unknown symbols are limited to plain US ticker and share-class syntax.
        # Exact instrument, exchange and currency are verified on the chart response.
        if not re.fullmatch(r"[A-Z]{1,5}(?:[.-][AB])?", symbol):
            raise HTTPException(status_code=422, detail="Select a supported US-listed stock.")
    provider_symbol = (
        str(metadata.get("ticker") or symbol).strip().upper()
        if market == "US" and metadata
        else symbol
    )
    if market == "US" and "." in provider_symbol:
        provider_symbol = provider_symbol.replace(".", "-")
    transition = LISTING_TRANSITIONS.get(provider_symbol) if market == "US" else None
    start = (
        datetime.fromisoformat(transition[0]).replace(tzinfo=timezone.utc).timestamp()
        if transition
        else 0
    )
    # Use the existing shared L1/L2 owner, including its per-key single flight.
    from .market_insights import _get_or_refresh_public_module

    async def load() -> dict[str, Any]:
        if verify_listing and not consume_shared_rate_limit_budget(
            limit_value="30/minute", scope="kai-history-listing-verification", key=firebase_uid
        ):
            raise HTTPException(status_code=429, detail="Too many stock history requests.")
        token = start_provider_call_counts()
        try:
            if market == "IN":
                from hushh_mcp.operons.kai.fetchers import _fetch_yahoo_quotes

                rows = await _fetch_yahoo_quotes([symbol + ".NS"], range_period="1mo")
                row = rows[0] if rows else {}
                history = {
                    "points": row.get("sparkline_points") or [],
                    "retrieved_at": row.get("fetched_at"),
                    "source": row.get("source"),
                }
            else:
                history = await fetch_daily_history(
                    provider_symbol, require_us_listing=verify_listing
                )
            if degraded_provider_resources():
                raise RuntimeError("Provider history is cached after a failed refresh")
        finally:
            finish_provider_call_counts(token)
        points = [
            {"t": float(point["t"]), "p": float(point["p"])}
            for point in history.get("points", [])
            if all(
                isinstance(point.get(key), (int, float))
                and not isinstance(point[key], bool)
                and math.isfinite(point[key])
                and point[key] > 0
                for key in ("t", "p")
            )
            and point["t"] >= start
        ][-32:]
        snapshot = {
            "points": points,
            "retrieved_at": history.get("retrieved_at"),
            "source": history.get("source"),
        }
        if len(points) < 2:
            raise _IncompleteHistory(snapshot)
        return snapshot

    unavailable_reason = None
    cache_prefix = "india_stock_history" if market == "IN" else "stock_history"
    # Entries written before listing verification or a known transition cannot attest either.
    cache_version = "verified" if verify_listing else "v1"
    if transition:
        cache_version += ":" + transition[0]
    try:
        value, stale, _, _, cached = await _get_or_refresh_public_module(
            key=f"{cache_prefix}:{cache_version}:{provider_symbol}:1mo",
            fresh_ttl_seconds=120,
            stale_ttl_seconds=7 * 24 * 60 * 60,
            fetcher=load,
            warm_source="stock_history",
            serve_stale_while_revalidate=False,
        )
    except UnsupportedHistoryListing as exc:
        raise HTTPException(status_code=422, detail="Select a supported US-listed stock.") from exc
    except HTTPException:
        raise
    except _IncompleteHistory as exc:
        value, stale, cached = exc.value, False, False
        unavailable_reason = "insufficient_observations"
    except Exception as exc:
        value, stale, cached = {"points": [], "retrieved_at": None}, True, False
        unavailable_reason = (
            "insufficient_observations"
            if isinstance(exc, MarketDataUnavailable) and str(exc) == "insufficient_observations"
            else "provider_unavailable"
        )
    return {
        "symbol": symbol,
        "currency": "INR" if market == "IN" else "USD",
        "interval": "1d",
        "points": value["points"],
        "retrieved_at": value["retrieved_at"],
        "stale": stale,
        "cached": cached,
        "source": value.get("source"),
        "history_basis": "current_listing" if transition else "provider_continuity",
        "listing_start_date": transition[0] if transition else None,
        "listing_start_source": transition[1] if transition else None,
        "unavailable_reason": unavailable_reason,
        "unavailable": len(value["points"]) < 2,
    }
