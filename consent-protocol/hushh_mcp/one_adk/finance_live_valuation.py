# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Price saved holdings at live public quotes before chat reasons about gains.

A statement records each holding's value and gain on its closing date. Chat
used those figures as if they were current: on UAT (21 Dec) it offered META
at -$7,250 as a tax loss while the Finance screen showed it up $29,645. The
Finance screen prices each holding as shares times the live price against cost
basis (hushh-webapp/lib/finance/holding-verdict.ts); this module applies the
same math on the agent so every chat portfolio answer reads one valuation.

Only ticker symbols leave the agent (the same public quote read as
get_market_quotes). A holding without shares, without a quote, or quoted in a
different currency keeps its statement figures, and the result says how many
holdings were priced live.
"""

from __future__ import annotations

import asyncio
import logging
import math
import time
from datetime import UTC, datetime
from typing import Any

from hushh_mcp.one_adk import finance_market_tools as market
from hushh_mcp.runtime_settings import pod_mode

logger = logging.getLogger(__name__)

LIVE_QUOTE_TIMEOUT_SECONDS = 4.0
MAX_LIVE_SYMBOLS = 100
_LIVE_QUOTE_CHUNK_SIZE = 50
_QUOTE_TTL_SECONDS = 60.0
_QUOTES: dict[str, tuple[float, dict[str, Any]]] = {}

VALUATION_KEY = "valuation"
_CASH_EQUIVALENT_SYMBOLS: frozenset[str] = frozenset(
    {"CASH", "USD", "SPAXX", "VMFXX", "SWVXX", "FDRXX", "MMF", "FCASH", "CORE", "SWGXX", "SPRXX"}
)


def _is_cash_equivalent_row(row: dict[str, Any], symbol: str) -> bool:
    """Never look up cash sweep rows (e.g. CASH -> NASDAQ:CASH Pathward Financial) as live equities."""
    if row.get("is_cash_equivalent") is True:
        return True
    if symbol in _CASH_EQUIVALENT_SYMBOLS:
        return True
    hint = " ".join(
        str(row.get(k) or "")
        for k in ("asset_bucket", "asset_type", "asset_class", "sector", "name")
    ).lower()
    if any(tok in hint for tok in ("cash & cash", "money market", "cash equivalent", "u s dollar")):
        return True
    return False


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


async def _fetch_quote_payload(symbols: list[str]) -> dict[str, Any]:
    if pod_mode():
        payload: Any = await market._fetch_hub_public_quotes(symbols, live=True)
    else:
        payload = await market.fetch_market_data_batch(symbols, market.PUBLIC_MARKET_AUDIENCE, None)
    return payload if isinstance(payload, dict) else {}


async def live_quotes(symbols: list[str]) -> dict[str, dict[str, Any]]:
    """Latest public quote per symbol; a symbol without one is simply absent."""
    now = time.monotonic()
    found: dict[str, dict[str, Any]] = {}
    missing: list[str] = []
    for symbol in dict.fromkeys(symbols):
        turn_cached = market.get_turn_quote_snapshot(symbol)
        if turn_cached is not None:
            found[symbol] = turn_cached
            continue
        cached = _QUOTES.get(symbol)
        if cached is not None and now - cached[0] < _QUOTE_TTL_SECONDS:
            found[symbol] = cached[1]
            market.remember_turn_quote_snapshot(symbol, cached[1])
        else:
            missing.append(symbol)
    missing = missing[:MAX_LIVE_SYMBOLS]
    if not missing:
        return found
    for offset in range(0, len(missing), _LIVE_QUOTE_CHUNK_SIZE):
        chunk = missing[offset : offset + _LIVE_QUOTE_CHUNK_SIZE]
        try:
            payload = await asyncio.wait_for(
                _fetch_quote_payload(chunk), timeout=LIVE_QUOTE_TIMEOUT_SECONDS
            )
        except Exception as exc:  # noqa: BLE001 - statement figures stand without quotes
            logger.info("finance.live_quotes_unavailable reason=%s", type(exc).__name__)
            continue
        if not isinstance(payload, dict):
            continue
        for symbol in chunk:
            row = market._quote_row(symbol, payload.get(symbol))
            if row is not None:
                _QUOTES[symbol] = (now, row)
                market.remember_turn_quote_snapshot(symbol, row)
                found[symbol] = row
    return found


def clear_live_quotes_for_tests() -> None:
    _QUOTES.clear()


def _normalize_currency(currency: Any) -> str | None:
    ccy = str(currency or "").strip().upper()
    return ccy or None


def _format_currency(value: float | None, currency: str | None = None) -> str | None:
    if value is None or not math.isfinite(value):
        return None
    ccy = _normalize_currency(currency)
    if not ccy:
        return None
    sign = "-" if value < 0 else ""
    amt = f"{abs(value):,.2f}"
    if ccy == "USD":
        return f"{sign}${amt}"
    if ccy == "INR":
        return f"{sign}₹{amt}"
    return f"{sign}{ccy} {amt}"


def _with_formatted_market_value(
    row: dict[str, Any], *, fallback_currency: str | None = None
) -> dict[str, Any]:
    mv = _number(row.get("market_value"))
    if mv is None:
        return row
    ccy = _normalize_currency(row.get("currency")) or _normalize_currency(fallback_currency)
    formatted = _format_currency(mv, ccy)
    if formatted is None or row.get("formatted_market_value") == formatted:
        return row
    return {**row, "formatted_market_value": formatted}


def _priced(
    row: dict[str, Any],
    quote: dict[str, Any],
    *,
    gain_key: str,
    pct_key: str,
    fallback_currency: str | None = None,
) -> dict[str, Any] | None:
    shares = _number(row.get("quantity"))
    price = _number(quote.get("price"))
    if shares is None or shares <= 0 or price is None or price <= 0:
        return None
    held_in = _normalize_currency(row.get("currency")) or _normalize_currency(fallback_currency)
    quoted_in = _normalize_currency(quote.get("currency"))
    if held_in and quoted_in and held_in != quoted_in:
        return None
    statement_value = _number(row.get("market_value"))
    statement_price = _number(row.get("unit_price")) or _number(row.get("price"))
    if statement_price is None and statement_value is not None and shares > 0:
        statement_price = statement_value / shares
    # Stock-split / unadjusted cost-basis sanity guard matching frontend repricing:
    # if live quote diverges <28% (4:1/10:1/20:1 forward split) or >8x (extreme reverse split)
    # of statement unit price, preserve statement valuation so unadjusted split lots never
    # fabricate fake crashes while allowing genuine multi-bagger rallies.
    if statement_price is not None and statement_price > 0:
        ratio = price / statement_price
        if ratio < 0.28 or ratio > 8.0:
            return None
    statement_gain = _number(row.get(gain_key))
    cost = _number(row.get("cost_basis"))
    if (cost is None or cost <= 0) and statement_value is not None and statement_gain is not None:
        derived = statement_value - statement_gain
        cost = derived if derived > 0 else None
    value = round(shares * price, 2)
    gain = round(value - cost, 2) if cost is not None and cost > 0 else None
    ccy = held_in or quoted_in
    formatted = _format_currency(value, ccy)
    daily_change = _number(quote.get("change_percent_today"))
    out: dict[str, Any] = {
        **row,
        "market_value": value,
        gain_key: gain,
        pct_key: round(gain / cost * 100.0, 2) if gain is not None and cost else None,
        "live_price": round(price, 4),
        "statement_market_value": statement_value,
        "statement_" + gain_key: statement_gain,
    }
    if daily_change is not None:
        out["change_percent_today"] = round(daily_change, 2)
    if isinstance(quote.get("as_of"), str) and quote["as_of"]:
        out["price_as_of"] = quote["as_of"]
    if formatted is not None:
        out["formatted_market_value"] = formatted
    else:
        out.pop("formatted_market_value", None)
    if quote.get("is_stale") is True:
        out["quote_is_stale"] = True
    if quote.get("market_state"):
        out["quote_market_state"] = quote["market_state"]
    if isinstance(quote.get("session_disclosure"), str) and quote["session_disclosure"]:
        out["session_disclosure"] = quote["session_disclosure"]
    return out


def _is_already_live_priced_row(row: dict[str, Any]) -> bool:
    """Return True when the browser already repriced this row with exact live quotes."""
    if str(row.get("price_basis") or "").strip().lower() != "live":
        return False
    mv = _number(row.get("market_value"))
    return mv is not None and mv > 0


async def _price_rows(
    rows: list[Any],
    *,
    symbol_key: str,
    gain_key: str,
    pct_key: str,
    fallback_currency: str | None = None,
) -> tuple[list[Any], dict[str, Any]]:
    already_live_count = 0
    eligible_pairs: list[tuple[float, str]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        sym = str(row.get(symbol_key) or "").strip().upper()
        if not sym or _is_cash_equivalent_row(row, sym):
            continue
        if _is_already_live_priced_row(row):
            already_live_count += 1
            continue
        if (_number(row.get("quantity")) or 0) > 0:
            mv_rank = _number(row.get("market_value")) or 0.0
            eligible_pairs.append((mv_rank, sym))
    eligible_pairs.sort(key=lambda item: item[0], reverse=True)
    eligible = [sym for _, sym in eligible_pairs]
    quotes = await live_quotes(eligible) if eligible else {}
    priced_rows: list[Any] = []
    value_change = 0.0
    priced = already_live_count
    total_eligible = already_live_count + len(eligible)
    for row in rows:
        if isinstance(row, dict) and _is_already_live_priced_row(row):
            priced_rows.append(
                _with_formatted_market_value(row, fallback_currency=fallback_currency)
            )
            continue
        sym = str(row.get(symbol_key) or "").strip().upper() if isinstance(row, dict) else ""
        quote = (
            quotes.get(sym)
            if isinstance(row, dict) and sym and not _is_cash_equivalent_row(row, sym)
            else None
        )
        updated = (
            _priced(
                row,
                quote,
                gain_key=gain_key,
                pct_key=pct_key,
                fallback_currency=fallback_currency,
            )
            if quote
            else None
        )
        if updated is None:
            priced_rows.append(
                _with_formatted_market_value(row, fallback_currency=fallback_currency)
                if isinstance(row, dict)
                else row
            )
            continue
        priced += 1
        if updated["statement_market_value"] is not None:
            value_change += updated["market_value"] - updated["statement_market_value"]
        priced_rows.append(updated)
    as_of = max((str(q.get("as_of") or "") for q in quotes.values()), default="")
    stale_quotes = any(bool(q.get("is_stale")) for q in quotes.values())
    quote_values = list(quotes.values())
    shared_disclosure = market._shared_session_disclosure(quote_values)
    valuation: dict[str, Any] = {
        "basis": "live"
        if priced and priced == total_eligible
        else "mixed"
        if priced
        else "statement",
        "priced_live": priced,
        "holdings_with_shares": total_eligible,
        "prices_as_of": as_of or datetime.now(UTC).isoformat(timespec="seconds"),
        "value_change": round(value_change, 2),
        "number_consistency_rule": (
            "Copy each holding's exact market_value / formatted_market_value verbatim into both "
            "prose and tables. Never multiply rounded price by shares or re-round in prose."
        ),
    }
    if stale_quotes:
        valuation["quotes_stale"] = True
    if shared_disclosure:
        valuation["session_disclosure"] = shared_disclosure
    if valuation["basis"] == "mixed":
        unpriced = max(0, total_eligible - priced)
        valuation["mixed_basis_disclosure"] = (
            f"Mixed valuation: {priced} of {total_eligible} holdings use live/latest quotes "
            f"while {unpriced} use statement prices. State this mix clearly rather than quoting "
            "the combined total as a pure live-market figure."
        )
    return priced_rows, valuation


def _shifted_total(total: Any, change: float) -> float | None:
    parsed = _number(total)
    return round(parsed + change, 2) if parsed is not None and change else parsed


async def mark_mirror_live(mirror: dict[str, Any]) -> dict[str, Any]:
    """A normalized Finance mirror with holdings priced live where possible."""
    if not isinstance(mirror, dict) or isinstance(mirror.get(VALUATION_KEY), dict):
        return mirror
    holdings = mirror.get("holdings")
    if not isinstance(holdings, list) or not holdings:
        return mirror
    rows, valuation = await _price_rows(
        holdings,
        symbol_key="symbol",
        gain_key="unrealized_gain_loss",
        pct_key="unrealized_gain_loss_pct",
        fallback_currency=_normalize_currency(mirror.get("currency")),
    )
    rows.sort(
        key=lambda item: (
            1
            if isinstance(item, dict)
            and _is_cash_equivalent_row(item, str(item.get("symbol") or "").strip().upper())
            else 0,
            -(_number(item.get("market_value")) or 0.0) if isinstance(item, dict) else 0.0,
        )
    )
    return {
        **mirror,
        "holdings": rows,
        "total_value": _shifted_total(mirror.get("total_value"), valuation["value_change"]),
        VALUATION_KEY: valuation,
    }


async def mark_portfolio_read_live(result: dict[str, Any]) -> dict[str, Any]:
    """A validated read_portfolio_context holdings result, priced live where possible.

    Runs after the read is validated and before its values reach the model.
    Other sections carry no per-holding prices and are returned unchanged.
    """
    if (
        not isinstance(result, dict)
        or result.get("status") != "ok"
        or isinstance(result.get(VALUATION_KEY), dict)
    ):
        return result
    holdings = result.get("holdings")
    if not isinstance(holdings, dict) or not isinstance(holdings.get("positions"), list):
        return result
    rows, valuation = await _price_rows(
        holdings["positions"],
        symbol_key="ticker",
        gain_key="unrealized_gain",
        pct_key="unrealized_gain_pct",
        fallback_currency=(
            _normalize_currency(result.get("currency"))
            or _normalize_currency(holdings.get("currency"))
        ),
    )
    rows.sort(
        key=lambda item: (
            1
            if isinstance(item, dict)
            and _is_cash_equivalent_row(
                item, str(item.get("ticker") or item.get("symbol") or "").strip().upper()
            )
            else 0,
            -(_number(item.get("market_value")) or 0.0) if isinstance(item, dict) else 0.0,
        )
    )
    return {
        **result,
        "holdings": {**holdings, "positions": rows},
        "total_value": _shifted_total(result.get("total_value"), valuation["value_change"]),
        VALUATION_KEY: valuation,
    }


__all__ = [
    "LIVE_QUOTE_TIMEOUT_SECONDS",
    "VALUATION_KEY",
    "clear_live_quotes_for_tests",
    "live_quotes",
    "mark_mirror_live",
    "mark_portfolio_read_live",
]
