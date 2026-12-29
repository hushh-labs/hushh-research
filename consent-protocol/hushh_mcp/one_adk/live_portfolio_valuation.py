# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Canonical live-quote portfolio valuation, asset-bucket allocation, and plain loser guidance.

Shared single source of truth used by Finance stock committee streaming, One Chat
portfolio tools, and the portfolio optimizer so stale statement prices are never
reported as current gainers, losers, or tax-loss harvest candidates when live
market quotes are available.
"""

from __future__ import annotations

import asyncio
import math
import re
import threading
import time
from collections.abc import Mapping, Sequence
from typing import Any

ASSET_BUCKETS: tuple[str, ...] = (
    "Equities",
    "Cash",
    "Fixed Income",
    "Real Assets",
    "Receivables",
    "Other",
)

CASH_EQUIVALENT_SYMBOLS: frozenset[str] = frozenset(
    {
        "CASH",
        "USD",
        "SPAXX",
        "VMFXX",
        "SWVXX",
        "FDRXX",
        "FZFXX",
        "MMF",
        "SGOV",
        "BIL",
        "USFR",
        "SHV",
        "TFLO",
        "SNSXX",
        "TTTXX",
    }
)

FIXED_INCOME_SYMBOLS: frozenset[str] = frozenset(
    {
        "BND",
        "AGG",
        "TLT",
        "SHY",
        "IEF",
        "IEI",
        "LQD",
        "HYG",
        "JNK",
        "TIP",
        "STIP",
        "VTIP",
        "VBTLX",
        "VCIT",
        "VCSH",
        "VCLT",
        "VGIT",
        "VGSH",
        "VGLT",
        "MUB",
        "VTEB",
        "SCHZ",
        "BNDX",
        "EMB",
        "BSV",
        "BIV",
        "BLV",
        "IGSB",
        "IGIB",
        "MBB",
        "GOVT",
        "SPTL",
        "SPTS",
        "FLOT",
        "JPST",
        "MINT",
        "NEAR",
    }
)

REAL_ASSET_SYMBOLS: frozenset[str] = frozenset(
    {
        "VNQ",
        "VNQI",
        "SCHH",
        "IYR",
        "XLRE",
        "REM",
        "RWO",
        "GLD",
        "GLDM",
        "IAU",
        "SGOL",
        "AAAU",
        "SLV",
        "PPLT",
        "GSG",
        "DBC",
        "PDBC",
        "COMT",
        "USO",
        "UNG",
        "PAVE",
        "IGF",
        "NFRA",
    }
)

CRYPTO_SYMBOLS: frozenset[str] = frozenset(
    {
        "BTC",
        "BTC-USD",
        "ETH",
        "ETH-USD",
        "SOL",
        "SOL-USD",
        "XRP",
        "ADA",
        "DOGE",
        "AVAX",
        "MATIC",
        "LTC",
        "BCH",
        "USDT",
        "USDC",
        "WBTC",
        "IBIT",
        "FBTC",
        "GBTC",
        "ETHE",
        "BITO",
    }
)

KNOWN_EQUITY_SECTORS: frozenset[str] = frozenset(
    {
        "technology",
        "information technology",
        "healthcare",
        "health care",
        "financials",
        "financial services",
        "consumer discretionary",
        "consumer cyclical",
        "consumer staples",
        "consumer defensive",
        "communication services",
        "industrials",
        "energy",
        "materials",
        "basic materials",
        "utilities",
        "broad market etf",
        "dividend equity etf",
        "international equity etf",
        "emerging markets etf",
        "growth equity etf",
        "value equity etf",
        "other equity",
    }
)

_TICKER_RE = re.compile(r"^[A-Z0-9][A-Z0-9.\-]{0,15}$")


def _is_known_curated_equity_symbol(symbol: str) -> bool:
    if not symbol:
        return False
    try:
        from hushh_mcp.one_adk.portfolio_sectors import _CURATED_GICS_SECTORS
    except Exception:  # noqa: BLE001
        return False
    stripped = symbol[:-3] if symbol.endswith((".NS", ".BO")) else symbol
    for candidate in (
        symbol,
        symbol.replace(".", "-"),
        symbol.replace("-", "."),
        stripped,
    ):
        sector = _CURATED_GICS_SECTORS.get(candidate)
        if sector and sector != "Fixed Income":
            return True
    return False


def _finite_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    parsed = float(value)
    return parsed if math.isfinite(parsed) else None


def _positive_float(value: Any) -> float | None:
    parsed = _finite_float(value)
    return parsed if parsed is not None and parsed > 0 else None


_CRYPTO_TEXT_RE = re.compile(
    r"\b(?:crypto|cryptocurrency|bitcoin|ethereum|digital\s+asset|stablecoin)\b"
)
_CASH_TEXT_RE = re.compile(r"\b(?:cash|money\s+market|sweep|liquidity|t-bill|t\s+bill)\b")
_RECEIVABLES_TEXT_RE = re.compile(r"\b(?:receivables?|accrued|pending|dividend\s+payable)\b")
_FIXED_INCOME_TEXT_RE = re.compile(
    r"\b(?:fixed[\s_]+income|bonds?|treasury|treasuries|municipal|muni|debt|corporate\s+note|cd|certificate\s+of\s+deposit)\b"
)
_REAL_ASSETS_TEXT_RE = re.compile(
    r"\b(?:real[\s_]+assets?|real\s+estate|reits?|commodit(?:y|ies)|precious\s+metals?|gold|silver|infrastructure|energy\s+trust)\b"
)
_EQUITIES_TEXT_RE = re.compile(
    r"\b(?:equit(?:y|ies)|stocks?|common|adrs?|etfs?|index[\s_]+funds?|mutual[\s_]+funds?)\b"
)


def _normalize_bucket_label(raw: Any) -> str | None:
    text = str(raw or "").strip().lower()
    if not text:
        return None
    if text in KNOWN_EQUITY_SECTORS:
        return "Equities"
    if _CRYPTO_TEXT_RE.search(text):
        return "Other"
    if _CASH_TEXT_RE.search(text):
        return "Cash"
    if _RECEIVABLES_TEXT_RE.search(text):
        return "Receivables"
    if _FIXED_INCOME_TEXT_RE.search(text):
        return "Fixed Income"
    if _REAL_ASSETS_TEXT_RE.search(text):
        return "Real Assets"
    if _EQUITIES_TEXT_RE.search(text):
        return "Equities"
    if text == "other":
        return "Other"
    return None


def is_cash_equivalent_holding(row: Mapping[str, Any]) -> bool:
    """Return True when a holding represents cash, sweep, or money-market liquidity."""
    if bool(row.get("is_cash_equivalent")):
        return True
    sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
    if sym in CASH_EQUIVALENT_SYMBOLS:
        return True
    for field in ("asset_bucket", "asset_type", "asset_class", "category"):
        if _normalize_bucket_label(row.get(field)) == "Cash":
            return True
    name = str(row.get("name") or "").strip().lower()
    return any(tok in name for tok in ("money market", "cash sweep", "cash & sweep", "us dollar"))


def classify_holding_asset_bucket(row: Mapping[str, Any]) -> str:
    """Classify a holding into one of the 6 canonical Finance Allocation buckets.

    Requires positive equity evidence for ``Equities`` so crypto and unknown /
    unclassified holdings map cleanly to ``Other`` instead of inflating equities.
    """
    if bool(row.get("is_cash_equivalent")):
        return "Cash"

    sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
    if sym in CASH_EQUIVALENT_SYMBOLS:
        return "Cash"
    if sym in CRYPTO_SYMBOLS:
        return "Other"
    if sym in FIXED_INCOME_SYMBOLS:
        return "Fixed Income"
    if sym in REAL_ASSET_SYMBOLS:
        return "Real Assets"

    name = str(row.get("name") or "").strip()
    by_name = _normalize_bucket_label(name) if name else None
    if by_name is not None and by_name != "Equities":
        return by_name

    # Check explicit non-equity classifications before generic ETF/equity labels.
    explicit_labels: list[str] = []
    for field in ("asset_bucket", "asset_class", "asset_type", "category", "sector"):
        normalized = _normalize_bucket_label(row.get(field))
        if normalized is not None:
            if normalized != "Equities":
                return normalized
            explicit_labels.append(normalized)

    if explicit_labels or by_name == "Equities":
        return "Equities"

    listing_status = str(row.get("security_listing_status") or "").strip().lower()
    symbol_kind = str(row.get("symbol_kind") or "").strip().lower()
    if (
        bool(row.get("is_sec_common_equity_ticker"))
        or listing_status == "sec_common_equity"
        or symbol_kind in {"us_common_equity_ticker", "fund_or_etf_ticker"}
        or _is_known_curated_equity_symbol(sym)
    ):
        return "Equities"

    return "Other"


def _extract_quote_price(live_quote: Mapping[str, Any] | None) -> float | None:
    if not isinstance(live_quote, Mapping):
        return None
    for key in ("price", "last_price", "current_price", "close"):
        parsed = _positive_float(live_quote.get(key))
        if parsed is not None:
            return parsed
    return None


def _extract_quote_change_pct(live_quote: Mapping[str, Any] | None) -> float | None:
    if not isinstance(live_quote, Mapping):
        return None
    for key in ("change_pct", "change_percent", "change_percent_today"):
        parsed = _finite_float(live_quote.get(key))
        if parsed is not None:
            return round(parsed, 2)
    return None


def apply_live_quote_to_holding(
    row: Mapping[str, Any],
    live_quote: Mapping[str, Any] | None,
) -> dict[str, Any]:
    """Reprice one holding row against a verified live quote without losing statement metadata."""
    out = dict(row)
    sym = str(out.get("symbol") or out.get("ticker") or "").strip().upper()
    bucket = classify_holding_asset_bucket(out)
    out.setdefault("asset_bucket", bucket)

    stmt_mv = _finite_float(out.get("market_value"))
    stmt_price = _positive_float(out.get("price") or out.get("unit_price"))
    stmt_gl = _finite_float(out.get("unrealized_gain_loss"))
    if stmt_gl is None:
        stmt_gl = _finite_float(out.get("unrealized_gain"))
    stmt_gl_pct = _finite_float(out.get("unrealized_gain_loss_pct"))
    if stmt_gl_pct is None:
        stmt_gl_pct = _finite_float(out.get("unrealized_gain_pct"))

    out.setdefault("statement_market_value", stmt_mv)
    out.setdefault("statement_price", stmt_price)
    out.setdefault("statement_unrealized_gain_loss", stmt_gl)
    out.setdefault("statement_unrealized_gain_loss_pct", stmt_gl_pct)

    live_price = _extract_quote_price(live_quote)
    if bucket in {"Cash", "Receivables"} or live_price is None or not sym:
        out["price_basis"] = out.get("price_basis") or "statement"
        return out

    row_ccy = str(out.get("currency") or "").strip().upper()
    quote_ccy = str((live_quote or {}).get("currency") or "").strip().upper()
    if row_ccy and quote_ccy and row_ccy != quote_ccy:
        out["price_basis"] = out.get("price_basis") or "statement"
        return out

    quantity = _positive_float(out.get("quantity") or out.get("shares"))
    if quantity is None and stmt_mv is not None and stmt_mv > 0 and stmt_price is not None:
        quantity = stmt_mv / stmt_price

    cost_basis = _positive_float(out.get("cost_basis"))
    if cost_basis is None and stmt_mv is not None and stmt_gl is not None:
        derived_cb = stmt_mv - stmt_gl
        if derived_cb > 0:
            cost_basis = round(derived_cb, 2)
    elif (
        cost_basis is None
        and stmt_mv is not None
        and stmt_mv > 0
        and stmt_gl_pct is not None
        and stmt_gl_pct > -99.0
    ):
        derived_cb = stmt_mv / (1.0 + stmt_gl_pct / 100.0)
        if derived_cb > 0:
            cost_basis = round(derived_cb, 2)

    live_mv: float | None = None
    if quantity is not None:
        live_mv = round(quantity * live_price, 2)
    elif stmt_mv is not None and stmt_mv > 0 and stmt_price is not None:
        live_mv = round(stmt_mv * (live_price / stmt_price), 2)

    if live_mv is None:
        out["price_basis"] = out.get("price_basis") or "statement"
        return out

    live_gl: float | None = None
    live_gl_pct: float | None = None
    if cost_basis is not None and cost_basis > 0:
        live_gl = round(live_mv - cost_basis, 2)
        live_gl_pct = round((live_gl / cost_basis) * 100.0, 2)
        out["cost_basis"] = round(cost_basis, 2)

    avg_cost = (
        round(cost_basis / quantity, 4)
        if (cost_basis is not None and quantity is not None and quantity > 0)
        else None
    )
    change_pct = _extract_quote_change_pct(live_quote)
    as_of = (
        str(
            (live_quote or {}).get("quoted_at")
            or (live_quote or {}).get("as_of")
            or (live_quote or {}).get("observed_at")
            or ""
        ).strip()
        or None
    )

    out["price"] = round(live_price, 4)
    out["unit_price"] = round(live_price, 4)
    out["live_price"] = round(live_price, 4)
    if quantity is not None:
        out["quantity"] = round(quantity, 6)
    if avg_cost is not None:
        out["average_cost"] = avg_cost
    out["market_value"] = live_mv
    out["live_market_value"] = live_mv
    if live_gl is not None:
        out["unrealized_gain_loss"] = live_gl
        out["unrealized_gain"] = live_gl
        out["live_unrealized_gain_loss"] = live_gl
    if live_gl_pct is not None:
        out["unrealized_gain_loss_pct"] = live_gl_pct
        out["unrealized_gain_pct"] = live_gl_pct
        out["live_unrealized_gain_loss_pct"] = live_gl_pct
    if change_pct is not None:
        out["live_change_pct"] = change_pct
    out["price_basis"] = "live"
    if as_of:
        out["price_as_of"] = as_of
    return out


def compute_canonical_asset_allocation(
    holdings: Sequence[Mapping[str, Any]],
    *,
    cash_value: float | None = None,
    receivables_value: float | None = None,
    explicit_allocation: Any = None,
) -> dict[str, Any]:
    """Compute accurate 5-bucket allocation across all holdings, cash, and receivables.

    Accepts either dict-shaped or list-shaped ``explicit_allocation`` hints while
    reconciling directly against all holdings so mixed portfolios are never labeled
    as 100% equities.
    """
    bucket_values: dict[str, float] = {bucket: 0.0 for bucket in ASSET_BUCKETS}
    holdings_has_cash = False
    holdings_has_receivables = False

    for row in holdings:
        if not isinstance(row, Mapping):
            continue
        mv = _positive_float(row.get("market_value"))
        if mv is None:
            continue
        bucket = classify_holding_asset_bucket(row)
        bucket_values[bucket] = bucket_values.get(bucket, 0.0) + mv
        if bucket == "Cash":
            holdings_has_cash = True
        elif bucket == "Receivables":
            holdings_has_receivables = True

    if cash_value is not None and cash_value > 0 and not holdings_has_cash:
        bucket_values["Cash"] += float(cash_value)
    if receivables_value is not None and receivables_value > 0 and not holdings_has_receivables:
        bucket_values["Receivables"] += float(receivables_value)

    total = sum(bucket_values.values())

    # If holdings were empty or had no market values, normalize explicit_allocation (dict or list).
    if total <= 0 and explicit_allocation is not None:
        if isinstance(explicit_allocation, list):
            for entry in explicit_allocation:
                if not isinstance(entry, Mapping):
                    continue
                explicit_bucket = _normalize_bucket_label(
                    entry.get("bucket") or entry.get("name") or entry.get("label")
                )
                if explicit_bucket is None:
                    continue
                val = _positive_float(entry.get("value"))
                pct = _positive_float(entry.get("percent") or entry.get("pct"))
                if val is not None:
                    bucket_values[explicit_bucket] += val
                elif pct is not None:
                    bucket_values[explicit_bucket] += pct
        elif isinstance(explicit_allocation, Mapping):
            for raw_key, raw_val in explicit_allocation.items():
                explicit_bucket = _normalize_bucket_label(raw_key)
                if explicit_bucket is None:
                    continue
                if isinstance(raw_val, Mapping):
                    num = _positive_float(
                        raw_val.get("value") or raw_val.get("pct") or raw_val.get("percent")
                    )
                else:
                    num = _positive_float(raw_val)
                if num is not None:
                    bucket_values[explicit_bucket] += num
        total = sum(bucket_values.values())

    key_map = {
        "Equities": "equities",
        "Cash": "cash",
        "Fixed Income": "fixed_income",
        "Real Assets": "real_assets",
        "Receivables": "receivables",
        "Other": "other",
    }
    pct_by_key: dict[str, float] = {}
    value_by_key: dict[str, float] = {}
    buckets_list: list[dict[str, Any]] = []
    for bucket in ASSET_BUCKETS:
        val = round(bucket_values.get(bucket, 0.0), 2)
        pct = round((val / total) * 100.0, 1) if total > 0 else 0.0
        snake = key_map[bucket]
        pct_by_key[snake] = pct
        value_by_key[snake] = val
        if val > 0:
            buckets_list.append({"bucket": bucket, "value": val, "percent": pct})

    return {
        "total_value": round(total, 2),
        "pct_by_bucket": pct_by_key,
        "value_by_bucket": value_by_key,
        "buckets": buckets_list,
    }


def apply_live_quotes_to_holdings(
    holdings: Sequence[Mapping[str, Any]],
    quotes_by_symbol: Mapping[str, Mapping[str, Any]],
    *,
    extra_cash_value: float = 0.0,
    receivables_value: float = 0.0,
) -> dict[str, Any]:
    """Reprice an entire holdings sequence against a live quotes map and recompute totals."""
    normalized_quotes = {
        str(k).strip().upper(): v
        for k, v in (quotes_by_symbol or {}).items()
        if isinstance(v, Mapping) and str(k).strip()
    }
    repriced: list[dict[str, Any]] = []
    live_count = 0
    statement_count = 0

    for row in holdings:
        if not isinstance(row, Mapping):
            continue
        sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
        quote = normalized_quotes.get(sym) if sym else None
        updated = apply_live_quote_to_holding(row, quote)
        if updated.get("price_basis") == "live":
            live_count += 1
        else:
            statement_count += 1
        repriced.append(updated)

    allocation = compute_canonical_asset_allocation(
        repriced,
        cash_value=extra_cash_value if extra_cash_value > 0 else None,
        receivables_value=receivables_value if receivables_value > 0 else None,
    )
    return {
        "holdings": repriced,
        "live_priced_count": live_count,
        "statement_priced_count": statement_count,
        "has_live_pricing": live_count > 0,
        "total_value": allocation["total_value"],
        "cash_value": allocation["value_by_bucket"].get("cash", 0.0),
        "asset_allocation": allocation,
        "asset_allocation_pct": allocation["pct_by_bucket"],
    }


def build_target_holding_live_position(
    ticker: str,
    holdings: Sequence[Mapping[str, Any]],
    live_quote: Mapping[str, Any] | None,
) -> dict[str, Any] | None:
    """Build the authoritative live position summary for one analyzed ticker if owned."""
    clean_ticker = str(ticker or "").strip().upper()
    if not clean_ticker:
        return None
    matches = [
        row
        for row in holdings
        if isinstance(row, Mapping)
        and str(row.get("symbol") or row.get("ticker") or "").strip().upper() == clean_ticker
    ]
    if not matches:
        return None

    repriced_rows = [apply_live_quote_to_holding(row, live_quote) for row in matches]
    total_qty = sum(
        _positive_float(r.get("quantity") or r.get("shares")) or 0.0 for r in repriced_rows
    )
    total_mv = sum(_finite_float(r.get("market_value")) or 0.0 for r in repriced_rows)
    total_cb = sum(_positive_float(r.get("cost_basis")) or 0.0 for r in repriced_rows)
    stmt_mv = sum(_finite_float(r.get("statement_market_value")) or 0.0 for r in repriced_rows)

    live_price = _extract_quote_price(live_quote)
    price_basis = (
        "live" if any(r.get("price_basis") == "live" for r in repriced_rows) else "statement"
    )
    avg_cost = round(total_cb / total_qty, 4) if total_cb > 0 and total_qty > 0 else None
    live_gl = round(total_mv - total_cb, 2) if total_cb > 0 else None
    live_gl_pct = (
        round((live_gl / total_cb) * 100.0, 2) if (live_gl is not None and total_cb > 0) else None
    )

    if live_gl is None:
        gl_vals = [
            val
            for r in repriced_rows
            if (val := _finite_float(r.get("unrealized_gain_loss"))) is not None
        ]
        if gl_vals:
            live_gl = round(sum(gl_vals), 2)
    if live_gl_pct is None and len(repriced_rows) == 1:
        live_gl_pct = _finite_float(repriced_rows[0].get("unrealized_gain_loss_pct"))

    stmt_gl = None
    stmt_gl_vals = [
        val
        for r in repriced_rows
        if (val := _finite_float(r.get("statement_unrealized_gain_loss"))) is not None
    ]
    if stmt_gl_vals:
        stmt_gl = round(sum(stmt_gl_vals), 2)
    stmt_gl_pct = (
        round((stmt_gl / total_cb) * 100.0, 2)
        if (stmt_gl is not None and total_cb > 0)
        else (
            _finite_float(repriced_rows[0].get("statement_unrealized_gain_loss_pct"))
            if len(repriced_rows) == 1
            else None
        )
    )

    return {
        "symbol": clean_ticker,
        "owned": True,
        "price_basis": price_basis,
        "shares": round(total_qty, 6) if total_qty > 0 else None,
        "average_cost": avg_cost,
        "cost_basis": round(total_cb, 2) if total_cb > 0 else None,
        "live_price": round(live_price, 4) if live_price is not None else None,
        "live_market_value": round(total_mv, 2) if total_mv > 0 else None,
        "live_unrealized_gain_loss": live_gl,
        "live_unrealized_gain_loss_pct": live_gl_pct,
        "is_currently_profitable": (live_gl > 0) if live_gl is not None else None,
        "statement_price": _positive_float(repriced_rows[0].get("statement_price")),
        "statement_market_value": round(stmt_mv, 2) if stmt_mv > 0 else None,
        "statement_unrealized_gain_loss": stmt_gl,
        "statement_unrealized_gain_loss_pct": stmt_gl_pct,
        "as_of": (
            (live_quote or {}).get("quoted_at")
            or (live_quote or {}).get("as_of")
            or (live_quote or {}).get("observed_at")
        ),
    }


def plain_loser_action(
    row: Mapping[str, Any],
    *,
    is_investable: bool | None = None,
    is_avoid: bool | None = None,
) -> dict[str, str]:
    """Return a plain-English per-holding action (Sell / Hold / Watch) for a losing position."""
    sym = str(row.get("symbol") or row.get("ticker") or "this holding").strip().upper()
    gl_pct = _finite_float(row.get("unrealized_gain_loss_pct"))
    if gl_pct is None:
        gl_pct = _finite_float(row.get("unrealized_gain_pct"))
    weight_pct = _finite_float(row.get("weight_pct")) or 0.0
    price_basis = str(row.get("price_basis") or "statement").lower()
    basis_note = "at live prices" if price_basis == "live" else "on your saved statement"

    if is_avoid:
        return {
            "action": "Sell",
            "reason": f"{sym} failed quality checks and sits at a loss {basis_note}; exit or harvest the loss if it is in a taxable account.",
        }
    if gl_pct is not None and gl_pct <= -25.0:
        return {
            "action": "Sell",
            "reason": f"{sym} is down {abs(gl_pct):.1f}% {basis_note}; review selling to harvest the loss or redeploy into a stronger core holding.",
        }
    if is_investable:
        return {
            "action": "Hold",
            "reason": f"{sym} still meets quality checks despite being down {abs(gl_pct):.1f}% {basis_note}; hold while watching earnings."
            if gl_pct is not None
            else f"{sym} still meets quality checks; hold while tracking fundamentals.",
        }
    if gl_pct is not None and gl_pct <= -10.0 or weight_pct >= 5.0:
        return {
            "action": "Watch",
            "reason": f"{sym} is down {abs(gl_pct):.1f}% {basis_note}; watch next earnings closely and consider selling if the thesis weakens."
            if gl_pct is not None
            else f"{sym} is a meaningful losing position; watch closely before adding more.",
        }
    return {
        "action": "Hold",
        "reason": f"{sym} has a modest unrealized loss {basis_note}; hold for now and revisit during your next rebalance.",
    }


async def fetch_live_quotes_map_for_holdings(
    holdings: Sequence[Mapping[str, Any]],
    *,
    max_symbols: int = 80,
    timeout_seconds: float = 4.0,
) -> dict[str, dict[str, Any]]:
    """Fetch bounded live public quotes for non-cash holdings; degrades cleanly to {}."""
    ranked: list[tuple[float, str]] = []
    seen: set[str] = set()
    for row in holdings:
        if not isinstance(row, Mapping):
            continue
        if is_cash_equivalent_holding(row):
            continue
        if classify_holding_asset_bucket(row) == "Receivables":
            continue
        sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
        if not sym or sym in seen or not _TICKER_RE.fullmatch(sym):
            continue
        seen.add(sym)
        mv = _positive_float(row.get("market_value")) or 0.0
        ranked.append((mv, sym))

    if not ranked:
        return {}
    ranked.sort(key=lambda pair: pair[0], reverse=True)
    symbols = [sym for _, sym in ranked[: max(1, int(max_symbols))]]

    try:
        from hushh_mcp.one_adk.finance_market_tools import MAX_QUOTE_TICKERS, get_market_quotes
    except Exception:  # noqa: BLE001
        return {}

    chunk_size = max(1, int(MAX_QUOTE_TICKERS))
    chunks = [symbols[i : i + chunk_size] for i in range(0, len(symbols), chunk_size)]

    async def _fetch_chunk(chunk: list[str]) -> list[dict[str, Any]]:
        try:
            res = await asyncio.wait_for(get_market_quotes(chunk), timeout=timeout_seconds)
            rows = res.get("quotes") if isinstance(res, Mapping) else None
            return (
                [dict(item) for item in rows if isinstance(item, Mapping)]
                if isinstance(rows, list)
                else []
            )
        except Exception:  # noqa: BLE001
            return []

    chunk_results = await asyncio.gather(*(_fetch_chunk(chunk) for chunk in chunks))
    out: dict[str, dict[str, Any]] = {}
    for rows in chunk_results:
        for quote in rows:
            sym = str(quote.get("ticker") or quote.get("symbol") or "").strip().upper()
            if sym and _extract_quote_price(quote) is not None:
                out[sym] = quote
    return out


_RECENT_COMMITTEE_VERDICT_TTL_SECONDS = 1800.0
_RECENT_COMMITTEE_VERDICTS_LOCK = threading.RLock()
_RECENT_COMMITTEE_VERDICTS: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}


def _canonical_plain_stance(raw: Any) -> str | None:
    clean = str(raw or "").strip().upper()
    if clean in {"BUY", "STRONG_BUY"}:
        return "BUY"
    if clean in {"HOLD", "WATCH"}:
        return "HOLD"
    if clean in {"SELL", "REDUCE", "AVOID"}:
        return "SELL"
    return None


def _parse_iso_epoch(raw: str | None) -> int | None:
    text = str(raw or "").strip()
    if not text:
        return None
    try:
        from datetime import datetime, timezone

        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp())
    except ValueError:
        return None


def record_recent_committee_verdict(
    *,
    owner_id: str,
    ticker: str,
    decision: str,
    summary: str = "",
    price: float | None = None,
    confidence: float | None = None,
    updated_at: str | None = None,
) -> None:
    """Cache the latest completed Finance committee verdict in-process for same-worker parity.

    Never writes personal verdicts into any shared/public cache; durable cross-worker
    alignment is served from the owner's encrypted saved decisions on the client.
    When ``updated_at`` is supplied (e.g. from client-mirrored ``saved_stock_verdicts``),
    uses the parsed source epoch and refuses to overwrite a fresher cached verdict or
    reset its TTL.
    """
    clean_owner = str(owner_id or "").strip()
    clean_ticker = str(ticker or "").strip().upper()
    stance = _canonical_plain_stance(decision)
    if not clean_owner or not clean_ticker or not stance:
        return
    now = time.monotonic()
    if updated_at is None:
        recorded_epoch = int(time.time())
    else:
        parsed_epoch = _parse_iso_epoch(updated_at)
        recorded_epoch = parsed_epoch if parsed_epoch is not None else 0
    payload = {
        "ticker": clean_ticker,
        "stance": stance,
        "raw_decision": str(decision or "").strip().upper(),
        "summary": str(summary or "").strip()[:320],
        "price": _finite_float(price),
        "confidence": _finite_float(confidence),
        "recorded_at_epoch": recorded_epoch,
        **({"updated_at": str(updated_at).strip()[:40]} if str(updated_at or "").strip() else {}),
    }
    with _RECENT_COMMITTEE_VERDICTS_LOCK:
        existing = _RECENT_COMMITTEE_VERDICTS.get((clean_owner, clean_ticker))
        if existing is not None:
            existing_ts, existing_payload = existing
            if (now - existing_ts) <= _RECENT_COMMITTEE_VERDICT_TTL_SECONDS:
                existing_epoch = int(existing_payload.get("recorded_at_epoch") or 0)
                if existing_epoch > 0 and recorded_epoch < existing_epoch:
                    return
        if len(_RECENT_COMMITTEE_VERDICTS) >= 512:
            expired = [
                k
                for k, (ts, _) in _RECENT_COMMITTEE_VERDICTS.items()
                if (now - ts) > _RECENT_COMMITTEE_VERDICT_TTL_SECONDS
            ]
            for k in expired:
                _RECENT_COMMITTEE_VERDICTS.pop(k, None)
        _RECENT_COMMITTEE_VERDICTS[(clean_owner, clean_ticker)] = (now, payload)


def get_recent_committee_verdict(*, owner_id: str, ticker: str) -> dict[str, Any] | None:
    clean_owner = str(owner_id or "").strip()
    clean_ticker = str(ticker or "").strip().upper()
    if not clean_owner or not clean_ticker:
        return None
    now = time.monotonic()
    with _RECENT_COMMITTEE_VERDICTS_LOCK:
        entry = _RECENT_COMMITTEE_VERDICTS.get((clean_owner, clean_ticker))
        if entry is None:
            return None
        if (now - entry[0]) > _RECENT_COMMITTEE_VERDICT_TTL_SECONDS:
            _RECENT_COMMITTEE_VERDICTS.pop((clean_owner, clean_ticker), None)
            return None
        return dict(entry[1])


def resolve_owner_stock_verdict(
    tool_context: Any,
    *,
    owner_id: str,
    ticker: str,
) -> dict[str, Any] | None:
    """Resolve the owner's authoritative saved Finance analysis verdict for one ticker.

    Compares the owner's vault-decrypted saved decisions attached to the current turn's
    sanitized context against the in-process committee verdict cache and returns whichever
    is fresher by parsed timestamp (never letting a stale client cache override a newer
    in-pod completed analysis).
    """
    clean_ticker = str(ticker or "").strip().upper()
    if not clean_ticker:
        return None
    turn_verdict: dict[str, Any] | None = None
    turn_epoch = 0
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    if callable(getter):
        voice_ctx = getter("hussh:voice_context")
        if isinstance(voice_ctx, dict):
            saved_map = voice_ctx.get("saved_stock_verdicts")
            if isinstance(saved_map, dict):
                entry = saved_map.get(clean_ticker)
                if isinstance(entry, dict):
                    stance = _canonical_plain_stance(entry.get("decision") or entry.get("stance"))
                    if stance:
                        updated_at = str(entry.get("updated_at") or "").strip()[:40]
                        turn_epoch = _parse_iso_epoch(updated_at) or 0
                        turn_verdict = {
                            "ticker": clean_ticker,
                            "stance": stance,
                            "decision": stance,
                            "summary": str(entry.get("summary") or "").strip()[:240],
                            "updated_at": updated_at,
                            "recorded_at_epoch": turn_epoch,
                            "source": "owner_saved_finance_analysis",
                        }
    cached_verdict = (
        get_recent_committee_verdict(owner_id=owner_id, ticker=clean_ticker) if owner_id else None
    )
    if turn_verdict is not None and cached_verdict is not None:
        cached_epoch = int(cached_verdict.get("recorded_at_epoch") or 0)
        if cached_epoch > turn_epoch:
            return cached_verdict
        return turn_verdict
    return turn_verdict or cached_verdict


def apply_owner_verdict_to_cached_stock_response(
    tool_response: dict[str, Any],
    recent: dict[str, Any] | None,
) -> bool:
    """Align a get_cached_stock_verdict response with the owner's saved Finance analysis.

    Reconciles stance, headline, screening bias, and plain_wording_rule so One Chat's
    streamed prose can never contradict the embedded stock card (e.g. prose saying
    'Buy AMZN' / 'Why It Is a Buy' while the card shows 'Hold').
    """
    if not isinstance(tool_response, dict) or tool_response.get("status") != "ok":
        return False
    if not isinstance(recent, dict):
        return False
    sym = str(tool_response.get("ticker") or recent.get("ticker") or "").strip().upper()
    if not sym:
        return False
    raw_dec = str(recent.get("stance") or recent.get("decision") or "").strip().upper()
    plain_dec = _canonical_plain_stance(raw_dec)
    if plain_dec not in {"BUY", "HOLD", "SELL"}:
        return False
    title_dec = plain_dec.title()
    summary_text = str(recent.get("summary") or "").strip()
    raw_updated = str(recent.get("updated_at") or "").strip()
    saved_date = raw_updated[:10] if len(raw_updated) >= 10 else ""
    if not saved_date:
        rec_epoch = recent.get("recorded_at_epoch")
        if isinstance(rec_epoch, (int, float)) and rec_epoch > 0:
            from datetime import datetime, timezone

            saved_date = datetime.fromtimestamp(int(rec_epoch), tz=timezone.utc).strftime(
                "%Y-%m-%d"
            )

    screening = tool_response.get("screening")
    live_is_avoid = isinstance(screening, dict) and bool(screening.get("is_avoid"))
    live_avoid_reason = (
        str(screening.get("avoid_reason") or "").strip()[:200]
        if isinstance(screening, dict)
        else ""
    )

    prelim = dict(tool_response.get("preliminary_decision") or {})
    prelim["stance"] = plain_dec
    prelim["basis"] = "recent_finance_analysis"
    if saved_date:
        prelim["saved_verdict_date"] = saved_date
    date_clause = f" (saved {saved_date})" if saved_date else ""
    if summary_text:
        prelim["action_headline"] = f"{title_dec} {sym}{date_clause}. {summary_text[:220]}"
    else:
        prelim["action_headline"] = (
            f"{title_dec} {sym} based on your latest saved Finance stock analysis{date_clause}."
        )
    forbidden_phrases: list[str] = []
    if plain_dec != "BUY":
        forbidden_phrases.extend([f"'Buy {sym}'", "'Why It Is a Buy'"])
    if plain_dec != "HOLD":
        forbidden_phrases.extend([f"'Hold {sym}'", "'Why It Is a Hold'"])
    if plain_dec != "SELL":
        forbidden_phrases.extend([f"'Sell {sym}'", "'Why It Is a Sell'"])
    forbidden_text = ", ".join(forbidden_phrases)
    avoid_warning_clause = ""
    if live_is_avoid and plain_dec != "SELL":
        warning_text = (
            live_avoid_reason
            or "Live public screening currently flags this ticker with an avoid warning."
        )
        prelim["live_screening_warning"] = warning_text
        avoid_warning_clause = (
            f" IMPORTANT LIVE WARNING: Live screening currently raises an avoid flag for {sym} "
            f"({warning_text}). You MUST prominently disclose this current live avoid warning "
            f"alongside the owner's saved {title_dec} analysis{date_clause} and recommend re-running "
            f"a fresh analysis."
        )
    prelim["plain_wording_rule"] = (
        f"AUTHORITATIVE OWNER ANALYSIS: The owner's latest completed Finance analysis for {sym} "
        f"is {plain_dec} ({title_dec}){date_clause}. You MUST lead directly with '{title_dec} {sym}' "
        f"and frame the reasoning around why it is a {title_dec}. NEVER write {forbidden_text}, or "
        f"any stance contradicting {plain_dec} — your prose MUST match the embedded {title_dec} "
        f"stock card.{avoid_warning_clause}"
    )
    prelim["disclaimer"] = (
        f"Aligned with your latest saved Finance stock analysis{date_clause} "
        "(not personal financial advice)."
    )
    tool_response["preliminary_decision"] = prelim

    if isinstance(screening, dict):
        # Preserve live is_avoid / avoid_reason untouched so an older saved Buy/Hold
        # can never suppress a current risk warning; align only recommendation_bias.
        aligned_screening = dict(screening)
        aligned_screening["recommendation_bias"] = plain_dec
        tool_response["screening"] = aligned_screening

    tool_response["recent_finance_verdict"] = recent
    return True


__all__ = [
    "ASSET_BUCKETS",
    "CASH_EQUIVALENT_SYMBOLS",
    "FIXED_INCOME_SYMBOLS",
    "REAL_ASSET_SYMBOLS",
    "apply_live_quote_to_holding",
    "apply_live_quotes_to_holdings",
    "apply_owner_verdict_to_cached_stock_response",
    "build_target_holding_live_position",
    "classify_holding_asset_bucket",
    "compute_canonical_asset_allocation",
    "fetch_live_quotes_map_for_holdings",
    "get_recent_committee_verdict",
    "is_cash_equivalent_holding",
    "plain_loser_action",
    "record_recent_committee_verdict",
    "resolve_owner_stock_verdict",
    "record_recent_committee_verdict",
]
