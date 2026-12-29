# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Canonical GICS sector resolution for One Finance portfolio context & analytics.

Mirrors ``hushh-webapp/lib/kai/sector-classification.ts`` so One Chat sector
allocation answers match ``/one/kai/portfolio/allocation`` to the penny.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import Any

from hushh_mcp.one_adk.live_portfolio_valuation import classify_holding_asset_bucket

_CASH_SYMBOLS: frozenset[str] = frozenset(
    {"CASH", "USD", "SPAXX", "VMFXX", "SWVXX", "FDRXX", "MMF", "SGOV", "BIL"}
)

_CURATED_GICS_SECTORS: dict[str, str] = {
    # Broad & style equity ETFs
    "VTI": "Broad Market ETF",
    "VOO": "Broad Market ETF",
    "SPY": "Broad Market ETF",
    "IVV": "Broad Market ETF",
    "QQQ": "Broad Market ETF",
    "QQQM": "Broad Market ETF",
    "VT": "Broad Market ETF",
    "IWM": "Broad Market ETF",
    "DIA": "Broad Market ETF",
    "SCHB": "Broad Market ETF",
    "ITOT": "Broad Market ETF",
    "NIFTYBEES": "Broad Market ETF",
    "SCHD": "Dividend Equity ETF",
    "VYM": "Dividend Equity ETF",
    "VIG": "Dividend Equity ETF",
    "VXUS": "International Equity ETF",
    "VEA": "International Equity ETF",
    "VWO": "Emerging Markets ETF",
    "EWZ": "International Equity ETF",
    "EFA": "International Equity ETF",
    "EEM": "Emerging Markets ETF",
    "VUG": "Growth Equity ETF",
    "VTV": "Value Equity ETF",
    "CAMYX": "Broad Market ETF",
    "MIPTX": "Broad Market ETF",
    "NHX105509": "Broad Market ETF",
    # Bond ETFs
    "BND": "Fixed Income",
    "AGG": "Fixed Income",
    "TLT": "Fixed Income",
    "SHY": "Fixed Income",
    "IEF": "Fixed Income",
    "LQD": "Fixed Income",
    "HYG": "Fixed Income",
    "TIP": "Fixed Income",
    # Technology
    "AAPL": "Technology",
    "MSFT": "Technology",
    "NVDA": "Technology",
    "AVGO": "Technology",
    "ORCL": "Technology",
    "CRM": "Technology",
    "ADBE": "Technology",
    "AMD": "Technology",
    "INTC": "Technology",
    "CSCO": "Technology",
    "IBM": "Technology",
    "QCOM": "Technology",
    "TXN": "Technology",
    "NOW": "Technology",
    "INTU": "Technology",
    "AMAT": "Technology",
    "MU": "Technology",
    "LRCX": "Technology",
    "KLAC": "Technology",
    "SNPS": "Technology",
    "CDNS": "Technology",
    "PLTR": "Technology",
    "PANW": "Technology",
    "CRWD": "Technology",
    "SNOW": "Technology",
    "SHOP": "Technology",
    "ACN": "Technology",
    "UBER": "Technology",
    "TCS": "Technology",
    "INFY": "Technology",
    "WIPRO": "Technology",
    "HCLTECH": "Technology",
    "TECHM": "Technology",
    # Communication Services
    "GOOGL": "Communication Services",
    "GOOG": "Communication Services",
    "META": "Communication Services",
    "NFLX": "Communication Services",
    "DIS": "Communication Services",
    "CMCSA": "Communication Services",
    "TMUS": "Communication Services",
    "VZ": "Communication Services",
    "T": "Communication Services",
    "SPOT": "Communication Services",
    # Consumer Discretionary
    "AMZN": "Consumer Discretionary",
    "TSLA": "Consumer Discretionary",
    "CCL": "Consumer Discretionary",
    "RCL": "Consumer Discretionary",
    "NCLH": "Consumer Discretionary",
    "HD": "Consumer Discretionary",
    "MCD": "Consumer Discretionary",
    "NKE": "Consumer Discretionary",
    "SBUX": "Consumer Discretionary",
    "LOW": "Consumer Discretionary",
    "TJX": "Consumer Discretionary",
    "BKNG": "Consumer Discretionary",
    "ABNB": "Consumer Discretionary",
    "MAR": "Consumer Discretionary",
    "CMG": "Consumer Discretionary",
    "LULU": "Consumer Discretionary",
    "GM": "Consumer Discretionary",
    "F": "Consumer Discretionary",
    "BABA": "Consumer Discretionary",
    "JD": "Consumer Discretionary",
    "PDD": "Consumer Discretionary",
    "MELI": "Consumer Discretionary",
    # Consumer Staples
    "WMT": "Consumer Staples",
    "COST": "Consumer Staples",
    "PG": "Consumer Staples",
    "KO": "Consumer Staples",
    "PEP": "Consumer Staples",
    "PM": "Consumer Staples",
    "MO": "Consumer Staples",
    "CL": "Consumer Staples",
    "MDLZ": "Consumer Staples",
    "TGT": "Consumer Staples",
    "EL": "Consumer Staples",
    # Health Care
    "LLY": "Health Care",
    "UNH": "Health Care",
    "JNJ": "Health Care",
    "ABBV": "Health Care",
    "MRK": "Health Care",
    "TMO": "Health Care",
    "ABT": "Health Care",
    "PFE": "Health Care",
    "DHR": "Health Care",
    "AMGN": "Health Care",
    "ISRG": "Health Care",
    "GILD": "Health Care",
    "VRTX": "Health Care",
    "CVS": "Health Care",
    "BMY": "Health Care",
    "ZTS": "Health Care",
    # Financials
    "BRK.B": "Financials",
    "BRK-B": "Financials",
    "BRK.A": "Financials",
    "BRK-A": "Financials",
    "JPM": "Financials",
    "V": "Financials",
    "MA": "Financials",
    "BAC": "Financials",
    "WFC": "Financials",
    "GS": "Financials",
    "MS": "Financials",
    "BLK": "Financials",
    "SCHW": "Financials",
    "AXP": "Financials",
    "C": "Financials",
    "CB": "Financials",
    "COF": "Financials",
    "SPGI": "Financials",
    "PYPL": "Financials",
    "SBSI": "Financials",
    "HDFCBANK": "Financials",
    "ICICIBANK": "Financials",
    "SBIN": "Financials",
    # Energy
    "XOM": "Energy",
    "CVX": "Energy",
    "COP": "Energy",
    "SLB": "Energy",
    "EOG": "Energy",
    "MPC": "Energy",
    "PSX": "Energy",
    "VLO": "Energy",
    "RELIANCE": "Energy",
    # Industrials
    "CAT": "Industrials",
    "GE": "Industrials",
    "HON": "Industrials",
    "UNP": "Industrials",
    "RTX": "Industrials",
    "LMT": "Industrials",
    "NOC": "Industrials",
    "GD": "Industrials",
    "DE": "Industrials",
    "UPS": "Industrials",
    "FDX": "Industrials",
    "BA": "Industrials",
    "WM": "Industrials",
    "ETN": "Industrials",
    "MMM": "Industrials",
    # Utilities
    "NEE": "Utilities",
    "SO": "Utilities",
    "DUK": "Utilities",
    "D": "Utilities",
    "AEP": "Utilities",
    # Real Estate
    "AMT": "Real Estate",
    "PLD": "Real Estate",
    "CCI": "Real Estate",
    "EQIX": "Real Estate",
    "SPG": "Real Estate",
    "O": "Real Estate",
    # Materials
    "LIN": "Materials",
    "APD": "Materials",
    "SHW": "Materials",
    "FCX": "Materials",
    "NEM": "Materials",
    "AA": "Materials",
}

_GENERIC_SECTORS: frozenset[str] = frozenset(
    {
        "equity",
        "equities",
        "stock",
        "stocks",
        "etf",
        "etfs",
        "fund",
        "mutual fund",
        "cash",
        "other",
        "other equity",
        "unknown",
        "unclassified",
    }
)


def _finite_positive(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    parsed = float(value)
    return parsed if math.isfinite(parsed) and parsed > 0 else None


def resolve_canonical_gics_sector(
    symbol: str | None,
    *,
    name: str | None = None,
    reported_sector: str | None = None,
) -> str:
    """Resolve canonical GICS sector for a ticker, preventing generic/corrupted tags."""
    raw_sym = str(symbol or "").strip().upper()
    if raw_sym:
        stripped = raw_sym[:-3] if raw_sym.endswith((".NS", ".BO")) else raw_sym
        for candidate in (
            raw_sym,
            raw_sym.replace(".", "-"),
            raw_sym.replace("-", "."),
            stripped,
        ):
            if candidate in _CURATED_GICS_SECTORS:
                return _CURATED_GICS_SECTORS[candidate]
    cleaned_reported = str(reported_sector or "").strip()
    if cleaned_reported and cleaned_reported.lower() not in _GENERIC_SECTORS:
        return cleaned_reported
    if raw_sym:
        try:
            from hushh_mcp.services.symbol_master_service import get_symbol_master_service

            enriched_sector, _, _, _ = get_symbol_master_service().enrich_holding(
                symbol=raw_sym,
                sector=None,
                industry=None,
            )
            cleaned_enriched = str(enriched_sector or "").strip()
            if cleaned_enriched and cleaned_enriched.lower() not in _GENERIC_SECTORS:
                return cleaned_enriched
        except Exception:  # noqa: BLE001
            pass
    hint = str(name or "").strip().lower()
    if any(tok in hint for tok in ("s&p 500", "sp 500", "total stock market", "index 500")):
        return "Broad Market ETF"
    if any(
        tok in hint for tok in ("brazil", "international", "emerging", "global", "eafe", "msci")
    ):
        return "International Equity ETF"
    if any(tok in hint for tok in ("bancshares", "bank", "financial", "insurance", "capital")):
        return "Financials"
    if "dividend" in hint and "etf" in hint:
        return "Dividend Equity ETF"
    return "Other Equity"


def compute_canonical_sector_breakdown(
    positions: Sequence[Mapping[str, Any]],
) -> dict[str, Any] | None:
    """Group strictly equity positions by canonical GICS sector matching Finance Allocation UI."""
    buckets: dict[str, dict[str, Any]] = {}
    equity_total = 0.0
    for row in positions:
        if not isinstance(row, Mapping):
            continue
        sym = str(row.get("ticker") or row.get("symbol") or "").strip().upper()
        if not sym or bool(row.get("is_cash_equivalent")) or sym in _CASH_SYMBOLS:
            continue
        if classify_holding_asset_bucket(row) != "Equities":
            continue
        mv = _finite_positive(row.get("market_value"))
        if mv is None:
            continue
        sector = resolve_canonical_gics_sector(
            sym,
            name=str(row.get("name") or "") or None,
            reported_sector=str(row.get("sector") or "") or None,
        )
        if sector == "Fixed Income":
            continue
        equity_total += mv
        entry = buckets.setdefault(
            sector, {"sector": sector, "market_value": 0.0, "holding_count": 0, "tickers": []}
        )
        entry["market_value"] += mv
        entry["holding_count"] += 1
        if sym not in entry["tickers"]:
            entry["tickers"].append(sym)
    if equity_total <= 0 or not buckets:
        return None
    ranked = sorted(buckets.values(), key=lambda item: item["market_value"], reverse=True)
    sectors = [
        {
            "sector": item["sector"],
            "market_value": round(item["market_value"], 2),
            "equity_weight_pct": round((item["market_value"] / equity_total) * 100.0, 1),
            "holding_count": item["holding_count"],
            "tickers": item["tickers"][:12],
        }
        for item in ranked
    ]
    return {
        "equity_total": round(equity_total, 2),
        "denominator_basis": "equities_only",
        "sector_count": len(sectors),
        "sectors": sectors,
    }


__all__ = [
    "compute_canonical_sector_breakdown",
    "resolve_canonical_gics_sector",
]
