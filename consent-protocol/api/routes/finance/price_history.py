"""Bounded public stock history, separate from a person's holdings and spot quote."""

import math
import re
import urllib.parse
from datetime import datetime, timezone
from typing import Annotated, Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Path, Query

from api.middleware import require_firebase_auth, verify_user_id_match
from api.middlewares.rate_limit import consume_shared_rate_limit_budget
from hushh_mcp.market_data.history import (
    LISTING_TRANSITIONS,
    UnsupportedHistoryListing,
    daily_history_max_points,
    fetch_daily_history,
    require_us_equity_listing,
)
from hushh_mcp.market_data.http_pool import market_http_client
from hushh_mcp.market_data.ports import MarketDataUnavailable
from hushh_mcp.market_data.yahoo_chart import add_chart_history, yahoo_listing_symbol
from hushh_mcp.services.market_provider_telemetry import (
    degraded_provider_resources,
    finish_provider_call_counts,
    record_provider_request,
    start_provider_call_counts,
)
from hushh_mcp.services.symbol_master_service import get_symbol_master_service

router = APIRouter()


class _IncompleteHistory(MarketDataUnavailable):
    """Keep an individual observed close while preserving an older complete cached chart."""

    def __init__(self, value: dict[str, Any]) -> None:
        super().__init__("insufficient_observations")
        self.value = value


async def _fetch_intraday_session_history(
    symbol: str, *, require_us_listing: bool = False
) -> dict[str, Any]:
    provider_ticker = yahoo_listing_symbol(symbol)
    timeout = httpx.Timeout(connect=4.0, read=6.0, write=8.0, pool=4.0)
    headers = {"User-Agent": "Hushh-Research/1.0 (eng@hush1one.com)"}
    async with market_http_client(
        profile="yahoo_chart",
        timeout=timeout,
        headers=headers,
        price_request_hook=record_provider_request,
        client_cls=httpx.AsyncClient,
    ) as client:
        res = await client.get(
            f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(provider_ticker)}",
            params={"range": "1d", "interval": "2m"},
        )
        if res.status_code == 404:
            if require_us_listing:
                raise UnsupportedHistoryListing("unsupported_us_listing")
            raise MarketDataUnavailable("insufficient_observations")
        res.raise_for_status()
        payload = res.json() or {}
        results = (payload.get("chart") or {}).get("result") or []
        if not results:
            if require_us_listing:
                raise UnsupportedHistoryListing("unsupported_us_listing")
            raise MarketDataUnavailable("insufficient_observations")
        chart = results[0]
        meta = chart.get("meta") or {}
        if require_us_listing:
            require_us_equity_listing(
                {
                    "ticker": str(meta.get("symbol") or "").strip().upper(),
                    "currency": str(meta.get("currency") or "").strip().upper(),
                    "instrument_type": str(meta.get("instrumentType") or "").strip().upper(),
                    "exchange": str(meta.get("exchangeName") or "").strip().upper(),
                },
                provider_ticker,
            )
        holder: dict[str, Any] = {}
        add_chart_history(holder, chart, "1d")
        points: list[dict[str, float]] = list(holder.get("sparkline_points") or [])
        spot_price = meta.get("regularMarketPrice")
        spot_time = meta.get("regularMarketTime")
        if (
            isinstance(spot_price, (int, float))
            and not isinstance(spot_price, bool)
            and math.isfinite(spot_price)
            and spot_price > 0
            and isinstance(spot_time, (int, float))
            and not isinstance(spot_time, bool)
            and math.isfinite(spot_time)
            and (not points or float(spot_time) >= points[-1]["t"])
        ):
            if points and float(spot_time) == points[-1]["t"]:
                points[-1] = {"t": float(spot_time), "p": float(spot_price)}
            else:
                points.append({"t": float(spot_time), "p": float(spot_price)})
        return {
            "points": points,
            "retrieved_at": datetime.now(timezone.utc).isoformat(),
            "source": "Yahoo Chart (Intraday)",
        }


@router.get("/market/history/{user_id}")
async def get_stock_price_history(
    user_id: Annotated[str, Path(min_length=1, max_length=128)],
    symbol: Annotated[str, Query(pattern=r"^[A-Z][A-Z0-9.&-]{0,15}$")],
    firebase_uid: str = Depends(require_firebase_auth),
    market: Literal["US", "IN"] = "US",
    period: Annotated[Literal["1d", "1mo", "1y"], Query()] = "1mo",
) -> dict[str, Any]:
    """Observed daily closes or real 1d intraday bars; never synthesize observations."""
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
        "ARCA",
        "PCX",
        "BTS",
        "NMS",
        "NGM",
        "NCM",
        "NYQ",
        "ASE",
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
        raise HTTPException(status_code=422, detail="Select a supported US-listed security.")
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
            if period == "1d":
                history = await _fetch_intraday_session_history(
                    f"{symbol}.NS" if market == "IN" else provider_symbol,
                    require_us_listing=verify_listing,
                )
            elif market == "IN":
                from hushh_mcp.operons.finance.fetchers import _fetch_yahoo_quotes

                rows = await _fetch_yahoo_quotes(
                    [symbol + ".NS"], range_period="1y" if period == "1y" else "1mo"
                )
                row = rows[0] if rows else {}
                history = {
                    "points": row.get("sparkline_points") or [],
                    "retrieved_at": row.get("fetched_at"),
                    "source": row.get("source"),
                }
            else:
                history = (
                    await fetch_daily_history(
                        provider_symbol,
                        require_us_listing=verify_listing,
                        days_back=365,
                    )
                    if period == "1y"
                    else await fetch_daily_history(
                        provider_symbol,
                        require_us_listing=verify_listing,
                    )
                )
            if degraded_provider_resources():
                raise RuntimeError("Provider history is cached after a failed refresh")
        finally:
            finish_provider_call_counts(token)
        max_points = (
            240 if period == "1d" else daily_history_max_points(365 if period == "1y" else 30)
        )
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
        ][-max_points:]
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
    cache_key = (
        f"quotes:{cache_prefix}:{cache_version}:{provider_symbol}:1d"
        if period == "1d"
        else f"{cache_prefix}:{cache_version}:{provider_symbol}:{period}"
    )
    try:
        value, stale, _, _, cached = await _get_or_refresh_public_module(
            key=cache_key,
            fresh_ttl_seconds=5 if period == "1d" else 120,
            stale_ttl_seconds=24 * 60 * 60 if period == "1d" else 7 * 24 * 60 * 60,
            fetcher=load,
            warm_source="stock_history_intraday" if period == "1d" else "stock_history",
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
        "interval": "2m" if period == "1d" else "1d",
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
