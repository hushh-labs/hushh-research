"""Bounded public stock history, separate from a person's holdings and spot quote."""

import math
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query

from api.middleware import require_firebase_auth, verify_user_id_match
from hushh_mcp.market_data.history import fetch_daily_history
from hushh_mcp.market_data.ports import MarketDataUnavailable
from hushh_mcp.services.market_provider_telemetry import (
    degraded_provider_resources,
    finish_provider_call_counts,
    start_provider_call_counts,
)
from hushh_mcp.services.symbol_master_service import get_symbol_master_service

router = APIRouter()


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
    if market == "US" and (
        not metadata
        or str(metadata.get("exchange") or "").upper()
        not in {
            "NASDAQ",
            "NYSE",
            "AMEX",
            "NYSE AMERICAN",
            "NYSE ARCA",
            "CBOE",
            "BATS",
        }
    ):
        raise HTTPException(status_code=422, detail="Select a supported US-listed stock.")
    provider_symbol = (
        str(metadata.get("ticker") or symbol).strip().upper()
        if market == "US" and metadata
        else symbol
    )
    if market == "US" and "." in provider_symbol:
        provider_symbol = provider_symbol.replace(".", "-")
    # Use the existing shared L1/L2 owner, including its per-key single flight.
    from .market_insights import _get_or_refresh_public_module

    async def load() -> dict[str, Any]:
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
                history = await fetch_daily_history(provider_symbol)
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
        ][-32:]
        if len(points) < 2:
            raise RuntimeError("Observed history is unavailable")
        return {
            "points": points,
            "retrieved_at": history.get("retrieved_at"),
            "source": history.get("source"),
        }

    unavailable_reason = None
    try:
        value, stale, _, _, cached = await _get_or_refresh_public_module(
            key=f"{'india_stock_history' if market == 'IN' else 'stock_history'}:v1:{provider_symbol}:1mo",
            fresh_ttl_seconds=120,
            stale_ttl_seconds=7 * 24 * 60 * 60,
            fetcher=load,
            warm_source="stock_history",
            serve_stale_while_revalidate=False,
        )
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
        "unavailable_reason": unavailable_reason,
        "unavailable": len(value["points"]) < 2,
    }
