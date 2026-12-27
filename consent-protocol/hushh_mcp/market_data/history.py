"""Observed daily bars for an explicitly opened stock detail, never spot quotes."""

import math
from datetime import datetime, timezone
from typing import Any

from .ports import MarketDataRequest, MarketDataUnavailable
from .runtime import get_market_runtime


class UnsupportedHistoryListing(MarketDataUnavailable):
    """The requested US listing could not be confirmed."""


# Effective date for this symbol and security, not its predecessor's IPO date.
# This reference only trims price history; it never establishes eligibility.
LISTING_TRANSITIONS = {
    "AGXI": ("2026-12-02", "https://www.nasdaqtrader.com/TraderNews.aspx?id=ECA2026-889"),
}


def require_us_equity_listing(listing: dict[str, Any], symbol: str) -> None:
    if not all(listing.get(key) for key in ("ticker", "currency", "instrument_type", "exchange")):
        raise MarketDataUnavailable("listing_verification_unavailable")
    if (
        listing.get("ticker") != symbol
        or listing.get("currency") != "USD"
        or listing.get("instrument_type") not in {"EQUITY", "ETF", "MUTUALFUND", "TRUST", "FUND"}
        or listing.get("exchange")
        not in {
            "NMS",
            "NGM",
            "NCM",
            "NYQ",
            "NYS",
            "NAS",
            "ASE",
            "PCX",
            "BTS",
            "BATS",
            "ARCA",
            "MUTF",
            "NASDAQ",
            "NYSE",
            "AMEX",
            "NYSE AMERICAN",
            "NYSE ARCA",
            "CBOE",
        }
    ):
        raise UnsupportedHistoryListing("unsupported_us_listing")


def daily_history_max_points(days_back: int) -> int:
    """Derive the maximum number of observed daily points for a requested window."""
    return 260 if int(days_back) >= 365 else 32


def daily_history_snapshot(
    points: list[dict[str, Any]],
    *,
    source: str,
    allow_single: bool = False,
    max_points: int = 32,
) -> dict[str, Any]:
    observed = {
        float(point["t"]): float(point["p"])
        for point in points
        if all(
            isinstance(point.get(key), (int, float))
            and not isinstance(point[key], bool)
            and math.isfinite(point[key])
            and point[key] > 0
            for key in ("t", "p")
        )
    }
    if not observed or (len(observed) == 1 and not allow_single):
        raise MarketDataUnavailable("insufficient_observations")
    return {
        "points": [
            {"t": timestamp, "p": observed[timestamp]}
            for timestamp in sorted(observed)[-max(2, int(max_points)) :]
        ],
        "source": source,
        "retrieved_at": datetime.now(timezone.utc).isoformat(),
    }


async def fetch_daily_history(
    symbol: str, *, require_us_listing: bool = False, days_back: int = 30
) -> dict[str, Any]:
    # The history route's existing public L1/L2 cache owns freshness and single
    # flight. Do not create a second cache or enter the live-price refresh scope.
    snapshot: dict[str, Any] = await get_market_runtime().fetch(
        MarketDataRequest(
            "daily_history",
            (symbol,),
            days_back=max(1, int(days_back)),
            require_us_listing=require_us_listing,
        ),
        cached=False,
    )
    if require_us_listing:
        require_us_equity_listing(snapshot.get("listing") or {}, symbol)
    return snapshot
