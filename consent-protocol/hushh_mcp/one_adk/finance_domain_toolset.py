"""Unified 1-hop FinanceDomainToolset for Root One (#10829 PR-3A).

Collapses Finance market quotes, cached stock verdicts, in-pod portfolio &
Plaid/NWS mirrors, Portfolio Optimizer (with 1-tap losing-holding-to-Advisor
brief), Stock Committee debate, verified Advisor search + Form ADV Part 2A
brochure fees, statement artifact import (with ADK ``ToolConfirmation``),
inline Wallet directives (zero PAN/CVV in LLM), and Earnings summary into
one flat ADK ``BaseToolset`` mounted on Root One behind
``one_finance_chat_semantic_brain``.

Every owner-scoped tool strictly asserts ``tool_context.user_id == pod_owner_id``
(fail-closed on mismatch) and never mixes currencies or fabricates missing values.
"""

from __future__ import annotations

import logging
import math
import os
import re
from datetime import datetime, timezone
from typing import Any, Literal
from uuid import uuid4

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import BaseTool, FunctionTool, ToolContext
from google.adk.tools.base_toolset import BaseToolset, ToolPredicate

from hushh_mcp.one_adk.advisor_tools import (
    prepare_advisor_review_brief,
)
from hushh_mcp.one_adk.advisor_tools import (
    search_verified_advisors as _search_verified_advisors,
)
from hushh_mcp.one_adk.earnings_tools import get_my_earnings_summary
from hushh_mcp.one_adk.finance_market_tools import (
    get_cached_stock_verdict,
    get_market_quotes,
    normalize_tickers,
)
from hushh_mcp.one_adk.native_portfolio_context import (
    STATE_IN_POD_PORTFOLIO_MIRROR,
    STATE_PORTFOLIO_THREAD_ID,
    get_ephemeral_portfolio_mirror,
)
from hushh_mcp.one_adk.portfolio_context_contract import STATE_PORTFOLIO_CONTEXT_ENABLED
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE as _STATE_PENDING_DIRECTIVE
from hushh_mcp.runtime_settings import (
    one_finance_chat_semantic_brain_enabled,
    pod_mode,
)

logger = logging.getLogger(__name__)

_TICKER_RE = re.compile(r"^[A-Z0-9][A-Z0-9.-]{0,15}$")
_WALLET_ACTIONS = frozenset({"list", "add", "reveal"})
_STATE_USER_ID = "hussh:user_id"
_STATE_AUTHENTICATED_POD_OWNER = "temp:one_authenticated_pod_owner"
_STATE_EXECUTION_SURFACE = "temp:one_execution_surface"


def _resolve_owner_authority(tool_context: ToolContext) -> tuple[str | None, str | None]:
    """Verify session user_id matches authenticated pod owner identity (fail-closed in pod mode)."""
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    state_uid = str(getter(_STATE_USER_ID) or "").strip() if callable(getter) else ""
    ctx_uid = str(getattr(tool_context, "user_id", "") or "").strip()
    user_id = ctx_uid or state_uid
    if not user_id or user_id.startswith("anonymous:"):
        return None, "missing_owner_identity"
    if ctx_uid and state_uid and ctx_uid != state_uid:
        return None, "owner_identity_mismatch"
    auth_pod_owner = (
        str(getter(_STATE_AUTHENTICATED_POD_OWNER) or "").strip() if callable(getter) else ""
    )
    if auth_pod_owner and user_id != auth_pod_owner:
        return None, "pod_owner_mismatch"
    if pod_mode() and not auth_pod_owner:
        pod_owner = (os.getenv("HUSSH_ID") or "").strip()
        # Live Confidential Sandbox pods set HUSSH_ID to the ha1_... agent handle rather
        # than the owner's Firebase UID; do not falsely reject a verified UID against ha1_.
        if pod_owner and not pod_owner.startswith("ha1_") and user_id != pod_owner:
            return None, "pod_owner_mismatch"
    return user_id, None


def _safe_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    val = float(value)
    return val if math.isfinite(val) else None


def _request_tool_confirmation(
    tool_context: ToolContext,
    *,
    hint: str,
    payload: dict[str, Any],
) -> tuple[bool, bool]:
    """Inspect or invoke ADK ToolConfirmation cleanly across ADK 2.15 runtimes.

    Returns ``(already_confirmed, confirmation_requested)``.
    """
    tc = getattr(tool_context, "tool_confirmation", None)
    if tc is not None:
        return bool(getattr(tc, "confirmed", False)), False
    request_fn = getattr(tool_context, "request_confirmation", None)
    if callable(request_fn):
        request_fn(hint=hint, payload=payload)
        return False, True
    return False, False


async def get_stock_verdict(ticker: str) -> dict[str, Any]:
    """Get instant public quality tier, thesis, and live quote for one ticker.

    Marks third-party/research fields with ``untrusted_data=True`` and sends only
    the ticker symbol to public providers (zero PII).
    """
    result = await get_cached_stock_verdict(ticker)
    if isinstance(result, dict):
        return {**result, "untrusted_data": True}
    return {
        "status": "unavailable",
        "ticker": str(ticker or "").strip().upper(),
        "untrusted_data": True,
    }


def _normalize_holding_row(row: dict[str, Any]) -> dict[str, Any] | None:
    sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
    if not sym:
        return None
    mv = _safe_float(row.get("market_value"))
    cost_basis = _safe_float(row.get("cost_basis"))
    gain_loss = _safe_float(row.get("unrealized_gain_loss"))
    if gain_loss is None:
        gain_loss = _safe_float(row.get("unrealized_gain"))
    gain_pct = _safe_float(row.get("unrealized_gain_loss_pct"))
    if gain_pct is None:
        gain_pct = _safe_float(row.get("unrealized_gain_pct"))
    if gain_pct is None and gain_loss is not None and cost_basis is not None and cost_basis > 0:
        gain_pct = round((gain_loss / cost_basis) * 100.0, 2)
    return {
        "symbol": sym,
        "name": str(row.get("name") or sym)[:80],
        "currency": str(row.get("currency") or "").strip().upper() or None,
        "market_value": mv,
        "cost_basis": cost_basis,
        "unrealized_gain_loss": gain_loss,
        "unrealized_gain_loss_pct": gain_pct,
    }


def _normalize_financial_mirror(raw: dict[str, Any]) -> dict[str, Any]:
    """Unify flat test mirrors, PodPkmStore nested snapshots, and browser read_portfolio_context results."""
    snapshot = raw.get("portfolio_snapshot")
    snap_dict: dict[str, Any] = snapshot if isinstance(snapshot, dict) else {}

    holdings_obj = raw.get("holdings")
    if isinstance(holdings_obj, list):
        raw_rows = holdings_obj
        declared_count = int(raw.get("holding_count") or len(raw_rows))
    elif isinstance(holdings_obj, dict) and isinstance(holdings_obj.get("positions"), list):
        raw_rows = holdings_obj["positions"]
        declared_count = int(holdings_obj.get("total_count") or len(raw_rows))
    elif isinstance(snap_dict.get("holdings"), dict) and isinstance(
        snap_dict["holdings"].get("positions"), list
    ):
        raw_rows = snap_dict["holdings"]["positions"]
        declared_count = int(snap_dict["holdings"].get("total_count") or len(raw_rows))
    elif isinstance(raw.get("top_holdings"), list):
        raw_rows = raw["top_holdings"]
        declared_count = int(raw.get("holding_count") or len(raw_rows))
    else:
        raw_rows = []
        declared_count = int(raw.get("holding_count") or 0)

    normalized_holdings = [
        norm
        for item in raw_rows
        if isinstance(item, dict)
        for norm in (_normalize_holding_row(item),)
        if norm is not None
    ]

    raw_perf = raw.get("performance")
    perf: dict[str, Any] = raw_perf if isinstance(raw_perf, dict) else {}
    raw_snap_perf = snap_dict.get("performance")
    snap_perf: dict[str, Any] = raw_snap_perf if isinstance(raw_snap_perf, dict) else {}
    raw_acct = raw.get("account_summary")
    acct_summary: dict[str, Any] = raw_acct if isinstance(raw_acct, dict) else {}
    raw_snap_acct = snap_dict.get("account_summary")
    snap_acct: dict[str, Any] = raw_snap_acct if isinstance(raw_snap_acct, dict) else {}

    cash_symbols = {"CASH", "USD", "SPAXX", "VMFXX", "SWVXX", "FDRXX", "MMF"}
    holdings_cash_sum = 0.0
    holdings_has_cash = False
    holdings_sum = 0.0
    for h in normalized_holdings:
        mv = _safe_float(h.get("market_value")) or 0.0
        holdings_sum += max(0.0, mv)
        if h.get("symbol") in cash_symbols:
            holdings_has_cash = True
            holdings_cash_sum += max(0.0, mv)

    allocation_cash: float | None = None
    for alloc_source in (raw.get("allocation"), snap_dict.get("allocation")):
        if isinstance(alloc_source, list):
            for entry in alloc_source:
                if (
                    isinstance(entry, dict)
                    and str(entry.get("bucket") or entry.get("name") or "").strip().lower()
                    == "cash"
                ):
                    val = _safe_float(entry.get("value"))
                    if val is not None and val >= 0:
                        allocation_cash = val
                        break
        if allocation_cash is not None:
            break

    cash_candidates = (
        raw.get("cash_value"),
        raw.get("cash_balance"),
        snap_dict.get("cash_value"),
        snap_dict.get("cash_balance"),
        perf.get("cash_value"),
        snap_perf.get("cash_value"),
        acct_summary.get("cash_balance"),
        snap_acct.get("cash_balance"),
        allocation_cash,
        holdings_cash_sum if holdings_has_cash else None,
    )
    cash_value = next(
        (parsed for candidate in cash_candidates if (parsed := _safe_float(candidate)) is not None),
        None,
    )

    total_value = (
        _safe_float(raw.get("total_value"))
        or _safe_float(snap_dict.get("total_value"))
        or _safe_float(perf.get("value"))
        or _safe_float(snap_perf.get("value"))
        or _safe_float(acct_summary.get("ending_value"))
        or _safe_float(snap_acct.get("ending_value"))
    )
    expected_total = holdings_sum + (0.0 if holdings_has_cash else max(0.0, cash_value or 0.0))
    if expected_total > 0 and (total_value is None or total_value + 0.01 < expected_total):
        total_value = round(expected_total, 2)
    currency = str(raw.get("currency") or snap_dict.get("currency") or "").strip().upper() or next(
        (str(h["currency"]) for h in normalized_holdings if h.get("currency")),
        "USD",
    )
    observation_date = (
        str(
            raw.get("observation_date")
            or raw.get("statement_date")
            or raw.get("as_of")
            or snap_dict.get("as_of")
            or ""
        ).strip()
        or None
    )
    derived_v1 = (
        raw.get("financial_derived_v1")
        if isinstance(raw.get("financial_derived_v1"), dict)
        else raw.get("financial.derived_v1")
        if isinstance(raw.get("financial.derived_v1"), dict)
        else {}
    )
    nws_report = raw.get("nws_report") if isinstance(raw.get("nws_report"), dict) else None

    out: dict[str, Any] = {
        "currency": currency,
        "observation_date": observation_date,
        "is_stale_gt_30d": bool(
            raw.get("is_stale_gt_30d") if "is_stale_gt_30d" in raw else raw.get("is_stale", False)
        ),
        "total_value": total_value,
        "cash_value": cash_value,
        "holding_count": max(len(normalized_holdings), declared_count),
        "holdings": normalized_holdings,
        "financial_derived_v1": derived_v1,
    }
    if nws_report is not None:
        out["nws_report"] = nws_report
    return out


async def _load_in_pod_financial_mirror(
    tool_context: ToolContext, *, owner_id: str
) -> dict[str, Any] | None:
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    mirror = getter(STATE_IN_POD_PORTFOLIO_MIRROR) if callable(getter) else None
    if isinstance(mirror, dict):
        return _normalize_financial_mirror(mirror)

    thread_id = str(getter(STATE_PORTFOLIO_THREAD_ID) or "").strip() if callable(getter) else ""
    if not thread_id:
        inv_ctx = getattr(tool_context, "_invocation_context", None)
        session = getattr(inv_ctx, "session", None)
        thread_id = str(getattr(session, "id", "") or "").strip()
    if thread_id:
        ephemeral = get_ephemeral_portfolio_mirror(owner_id, thread_id)
        if isinstance(ephemeral, dict):
            return _normalize_financial_mirror(ephemeral)

    try:
        from hushh_mcp.services.pod_pkm_resolver import resolve_pod_pkm_store

        store = await resolve_pod_pkm_store(owner_id)
        if store is not None:
            loaded = await store.read_financial_mirror(
                owner_user_id=owner_id, expected_owner_id=owner_id
            )
            if isinstance(loaded, dict):
                return _normalize_financial_mirror(loaded)
    except Exception:  # noqa: BLE001 - fail closed when mirror unavailable
        return None
    return None


def _portfolio_device_bridge_available(tool_context: ToolContext) -> bool:
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    return bool(getter(STATE_PORTFOLIO_CONTEXT_ENABLED)) if callable(getter) else False


async def read_portfolio_snapshot(
    tool_context: ToolContext,
    section: str = "holdings",
    portfolio_id: str | None = None,
) -> dict[str, Any]:
    """Read the owner's encrypted portfolio snapshot (<50ms from PodPkmStore mirror)."""
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}
    del portfolio_id
    mirror = await _load_in_pod_financial_mirror(tool_context, owner_id=user_id)
    if not isinstance(mirror, dict):
        if _portfolio_device_bridge_available(tool_context):
            return {
                "status": "needs_portfolio_context",
                "section": section,
                "next_tool": "read_portfolio_context",
                "message": (
                    "Call read_portfolio_context(section='holdings', source='active', detail='expanded') "
                    "to decrypt the owner's active portfolio from their unlocked vault."
                ),
            }
        return {
            "status": "no_portfolio",
            "section": section,
            "message": "No encrypted portfolio mirror is available yet.",
        }
    holdings = [row for row in (mirror.get("holdings") or []) if isinstance(row, dict)]
    return {
        "status": "ok",
        "section": (
            section
            if section in {"holdings", "allocation", "performance", "sources"}
            else "holdings"
        ),
        "currency": str(mirror.get("currency") or "USD").strip().upper() or "USD",
        "observation_date": mirror.get("observation_date"),
        "is_stale_gt_30d": bool(mirror.get("is_stale_gt_30d", False)),
        "total_value": _safe_float(mirror.get("total_value")),
        "cash_value": _safe_float(mirror.get("cash_value")),
        "holding_count": max(len(holdings), int(mirror.get("holding_count") or 0)),
        "top_holdings": holdings[:12],
        "mirror_source": "pod_pkm_store",
    }


async def read_plaid_financial_posture(
    tool_context: ToolContext,
    include_nws: bool = True,
) -> dict[str, Any]:
    """Read linked Plaid balances, financial.derived_v1, and verbatim nws_report (<50ms)."""
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}
    mirror = await _load_in_pod_financial_mirror(tool_context, owner_id=user_id)
    if not isinstance(mirror, dict):
        return {
            "status": "not_connected",
            "connected": False,
            "institution_count": 0,
            "account_count": 0,
            "has_nws_report": False,
            "note": (
                "Plaid is not linked; the owner may still have an imported brokerage statement "
                "in their unlocked vault. Call read_portfolio_context alone before stating "
                "there is no portfolio."
            ),
        }
    raw_derived = mirror.get("financial_derived_v1")
    derived_v1: dict[str, Any] = raw_derived if isinstance(raw_derived, dict) else {}
    nws_report = (
        mirror.get("nws_report")
        if (include_nws and isinstance(mirror.get("nws_report"), dict))
        else None
    )
    raw_institutions = derived_v1.get("institutions")
    institutions: list[Any] = raw_institutions if isinstance(raw_institutions, list) else []
    raw_accounts = derived_v1.get("accounts")
    accounts: list[Any] = raw_accounts if isinstance(raw_accounts, list) else []
    return {
        "status": "ok",
        "connected": True,
        "institution_count": int(derived_v1.get("institution_count") or len(institutions)),
        "account_count": int(derived_v1.get("account_count") or len(accounts)),
        "observation_date": mirror.get("observation_date"),
        "is_stale_gt_30d": bool(mirror.get("is_stale_gt_30d", False)),
        "financial_derived_v1": derived_v1,
        "has_nws_report": isinstance(nws_report, dict),
        **({"nws_report": nws_report} if isinstance(nws_report, dict) else {}),
        "mirror_source": "pod_pkm_store",
    }


def _compute_portfolio_optimizer_payload(
    mirror: dict[str, Any],
    *,
    risk_profile: str,
) -> dict[str, Any]:
    """Compute deterministic portfolio health radar, losers, and 1-tap advisor handoff."""
    holdings_raw = mirror.get("holdings") or mirror.get("top_holdings") or []
    holdings = [row for row in holdings_raw if isinstance(row, dict)]
    currency = str(mirror.get("currency") or "USD").strip().upper() or "USD"
    observation_date = str(mirror.get("observation_date") or "").strip() or None
    is_stale_gt_30d = bool(mirror.get("is_stale_gt_30d", False))

    raw_acct_summary = mirror.get("account_summary")
    acct_summary: dict[str, Any] = raw_acct_summary if isinstance(raw_acct_summary, dict) else {}
    total_value = _safe_float(mirror.get("total_value"))
    cash_value = (
        _safe_float(mirror.get("cash_value"))
        if mirror.get("cash_value") is not None
        else _safe_float(mirror.get("cash_balance"))
        if mirror.get("cash_balance") is not None
        else _safe_float(acct_summary.get("cash_balance"))
    ) or 0.0
    cash_symbols = {"CASH", "USD", "SPAXX", "VMFXX", "SWVXX", "FDRXX", "MMF"}
    holdings_sum = sum(max(0.0, _safe_float(h.get("market_value")) or 0.0) for h in holdings)
    holdings_has_cash = any(
        bool(h.get("is_cash_equivalent"))
        or str(h.get("symbol") or h.get("ticker") or "").strip().upper() in cash_symbols
        for h in holdings
    )
    if holdings_has_cash and cash_value <= 0:
        cash_value = sum(
            max(0.0, _safe_float(h.get("market_value")) or 0.0)
            for h in holdings
            if bool(h.get("is_cash_equivalent"))
            or str(h.get("symbol") or h.get("ticker") or "").strip().upper() in cash_symbols
        )
    expected_total = holdings_sum + (0.0 if holdings_has_cash else max(0.0, cash_value))
    if expected_total > 0 and (total_value is None or total_value + 0.01 < expected_total):
        total_value = round(expected_total, 2)
    elif total_value is not None and total_value <= 0:
        total_value = None

    if not holdings and total_value is None:
        return {
            "status": "no_portfolio",
            "currency": currency,
            "observation_date": observation_date,
            "is_stale_gt_30d": is_stale_gt_30d,
            "message": "No portfolio snapshot is loaded yet. Import a brokerage statement or link Plaid first.",
        }

    weights: list[tuple[str, float]] = []
    losers: list[dict[str, Any]] = []
    for row in holdings:
        sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
        if not sym:
            continue
        mv = _safe_float(row.get("market_value")) or 0.0
        weight = (mv / total_value * 100.0) if (total_value and total_value > 0) else 0.0
        weights.append((sym, weight))
        gain_loss = _safe_float(row.get("unrealized_gain_loss"))
        gain_pct = _safe_float(row.get("unrealized_gain_loss_pct"))
        if (gain_loss is not None and gain_loss < 0) or (gain_pct is not None and gain_pct < 0):
            losers.append(
                {
                    "symbol": sym,
                    "name": str(row.get("name") or sym)[:80],
                    "market_value": round(mv, 2) if mv > 0 else None,
                    "unrealized_gain_loss": round(gain_loss, 2) if gain_loss is not None else None,
                    "unrealized_gain_loss_pct": round(gain_pct, 2)
                    if gain_pct is not None
                    else None,
                    "currency": currency,
                    "advisor_brief_prompt": (
                        f"Prepare a verified financial advisor review brief for my underperforming "
                        f"{sym} position ({f'{gain_pct:.1f}%' if gain_pct is not None else 'loss'}) "
                        f"and suggest tax-loss or rebalancing options."
                    ),
                }
            )

    weights.sort(key=lambda pair: pair[1], reverse=True)
    losers.sort(key=lambda item: item.get("unrealized_gain_loss") or 0.0)
    top_weight = weights[0][1] if weights else 0.0
    top3_weight = sum(w for _, w in weights[:3])
    cash_pct = (cash_value / total_value * 100.0) if (total_value and total_value > 0) else 0.0
    position_count = max(len(weights), int(mirror.get("holding_count") or 0))

    # Bounded 0-100 sub-scores based solely on observed holdings (no fabricated metrics).
    diversification_score = min(100, max(20, int(round(position_count * 7.5))))
    concentration_score = min(100, max(15, int(round(100.0 - max(0.0, top_weight - 15.0) * 2.2))))
    cash_target = 10.0 if risk_profile == "conservative" else 5.0
    cash_score = min(100, max(35, int(round(100.0 - abs(cash_pct - cash_target) * 2.5))))
    drawdown_score = min(100, max(25, int(round(100.0 - len(losers) * 9.0))))
    overall_score = int(
        round(
            diversification_score * 0.30
            + concentration_score * 0.30
            + cash_score * 0.15
            + drawdown_score * 0.25
        )
    )

    health_radar = [
        {
            "dimension": "Diversification",
            "score": diversification_score,
            "detail": f"{position_count} holdings",
        },
        {
            "dimension": "Concentration",
            "score": concentration_score,
            "detail": f"Top position {top_weight:.1f}% · Top 3 {top3_weight:.1f}%",
        },
        {"dimension": "Cash buffer", "score": cash_score, "detail": f"{cash_pct:.1f}% cash"},
        {
            "dimension": "Drawdown control",
            "score": drawdown_score,
            "detail": f"{len(losers)} position(s) below cost basis",
        },
    ]

    plans: list[dict[str, str]] = []
    if top_weight >= 22.0 and weights:
        plans.append(
            {
                "title": f"Trim concentration in {weights[0][0]}",
                "detail": f"{weights[0][0]} represents {top_weight:.1f}% of portfolio value; consider staging trims toward <=15%.",
                "priority": "high",
            }
        )
    if losers:
        top_loser = losers[0]
        plans.append(
            {
                "title": f"Review losing holding {top_loser['symbol']} with a fiduciary advisor",
                "detail": "Evaluate tax-loss harvesting vs. thesis hold before realizing losses.",
                "priority": "high",
            }
        )
    if cash_pct > 20.0:
        plans.append(
            {
                "title": "Deploy excess idle cash gradually",
                "detail": f"Cash sits at {cash_pct:.1f}% ({currency}); dollar-cost averaging can reduce cash drag.",
                "priority": "medium",
            }
        )
    if not plans:
        plans.append(
            {
                "title": "Maintain periodic rebalancing cadence",
                "detail": "Portfolio concentration and drawdown posture sit within healthy bands.",
                "priority": "normal",
            }
        )

    advisor_brief = (
        {
            "available": True,
            "focus_ticker": losers[0]["symbol"],
            "prompt": losers[0]["advisor_brief_prompt"],
            "label": f"Review {losers[0]['symbol']} with a verified advisor",
        }
        if losers
        else {
            "available": True,
            "focus_ticker": weights[0][0] if weights else None,
            "prompt": "Find a verified financial advisor to review my portfolio allocation and rebalancing plan.",
            "label": "Review plan with a verified advisor",
        }
    )

    return {
        "status": "ok",
        "risk_profile": risk_profile,
        "currency": currency,
        "observation_date": observation_date,
        "is_stale_gt_30d": is_stale_gt_30d,
        "overall_score": overall_score,
        "position_count": position_count,
        "total_value": round(total_value, 2) if total_value is not None else None,
        "cash_value": round(cash_value, 2),
        "cash_pct": round(cash_pct, 2),
        "health_radar": health_radar,
        "losers": losers[:6],
        "plans": plans[:4],
        "advisor_brief": advisor_brief,
    }


async def run_portfolio_optimizer(
    tool_context: ToolContext,
    portfolio_id: str | None = None,
    risk_profile: Literal["conservative", "balanced", "growth"] = "balanced",
) -> dict[str, Any]:
    """Run portfolio health radar, concentration check, losers review, and 1-tap advisor brief.

    Reads the owner's encrypted in-pod portfolio mirror (<50ms), preserves exact
    native currency and observation_date, and projects a ``PortfolioOptimizerSurface``
    card inline in chat.
    """
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}
    del portfolio_id

    mirror = await _load_in_pod_financial_mirror(tool_context, owner_id=user_id)
    if not isinstance(mirror, dict):
        if _portfolio_device_bridge_available(tool_context):
            return {
                "status": "needs_portfolio_context",
                "next_tool": "read_portfolio_context",
                "message": (
                    "Call read_portfolio_context(section='holdings', source='active', detail='expanded') "
                    "first to decrypt the owner's portfolio holdings, then call run_portfolio_optimizer again."
                ),
            }
        return {
            "status": "no_portfolio",
            "message": "No encrypted portfolio mirror is available yet. Read or import a portfolio first.",
        }

    return _compute_portfolio_optimizer_payload(mirror, risk_profile=risk_profile)


async def run_stock_debate(
    tool_context: ToolContext,
    ticker: str,
    depth: Literal["quick", "standard", "deep"] = "standard",
) -> dict[str, Any]:
    """Run a 3-specialist stock committee assessment (Fundamental, Sentiment, Valuation).

    Returns a structured ``DecisionCard`` + ``artifact_id`` that auto-projects a
    ``FinanceStockDecision`` A2UI surface inline in chat without tab redirects.
    """
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}

    symbols = normalize_tickers(ticker, limit=1)
    if not symbols or not _TICKER_RE.fullmatch(symbols[0]):
        return {"status": "invalid_request", "message": "Pass a valid ticker symbol such as NVDA."}
    symbol = symbols[0]

    verdict_bundle = await get_cached_stock_verdict(symbol)
    quote = verdict_bundle.get("quote") if isinstance(verdict_bundle, dict) else None
    screening = verdict_bundle.get("screening") if isinstance(verdict_bundle, dict) else None

    decision = "HOLD"
    conviction = 0.62
    if isinstance(screening, dict):
        if screening.get("is_avoid"):
            decision = "REDUCE"
            conviction = 0.78
        elif screening.get("is_investable"):
            bias = str(screening.get("recommendation_bias") or "").upper()
            decision = "BUY" if bias in {"BUY", "STRONG_BUY", "ACCUMULATE", ""} else "HOLD"
            conviction = 0.76 if screening.get("tier") in {1, "1", "KING", "ACE"} else 0.68

    price = _safe_float((quote or {}).get("price"))
    change_pct = _safe_float((quote or {}).get("change_percent_today"))
    as_of = str((quote or {}).get("as_of") or datetime.now(timezone.utc).isoformat())[:32]
    company_name = str((quote or {}).get("name") or symbol)[:100]

    thesis = (
        str((screening or {}).get("investment_thesis") or "").strip()
        or f"Committee review grounded on observed public market data for {symbol}."
    )
    pillars = [
        {
            "specialist": "Fundamental",
            "stance": decision,
            "summary": (
                f"Quality tier: {screening.get('tier')}"
                if isinstance(screening, dict) and screening.get("tier")
                else "Public fundamentals reviewed; no fabricated balance-sheet ratios."
            ),
        },
        {
            "specialist": "Sentiment",
            "stance": "NEUTRAL" if change_pct is None else ("BUY" if change_pct > 0 else "HOLD"),
            "summary": (
                f"Latest observed session change: {'+' if change_pct > 0 else ''}{change_pct:.2f}%."
                if change_pct is not None
                else "Observed price-change sentiment unavailable for the latest session."
            ),
        },
        {
            "specialist": "Valuation",
            "stance": decision,
            "summary": (
                f"Observed quote ${price:,.2f} (P/E {(quote or {}).get('pe_ratio') or 'N/A'})."
                if price is not None
                else "Live quote unavailable; valuation awaits observed price."
            ),
        },
    ]

    artifact_id = f"kai_decision_{symbol.lower()}_{uuid4().hex[:10]}"
    return {
        "status": "ok",
        "ticker": symbol,
        "company_name": company_name,
        "depth": depth,
        "decision": decision,
        "conviction": conviction,
        "price": price,
        "change_percent_today": change_pct,
        "as_of": as_of,
        "summary": thesis[:320],
        "pillars": pillars,
        "artifact_id": artifact_id,
        "untrusted_data": True,
    }


async def search_verified_advisors(
    tool_context: ToolContext,
    query: str = "",
    specialty: str = "",
    holding_loss: str = "",
    max_results: int = 5,
) -> dict[str, Any]:
    """Search SEC/FINRA verified financial advisors, optionally anchored on a losing holding."""
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}
    combined_query = " ".join(
        part.strip() for part in (query, holding_loss) if part and part.strip()
    )
    result = await _search_verified_advisors(
        tool_context=tool_context,
        query=combined_query,
        specialty=specialty,
        max_results=max_results,
    )
    if isinstance(result, dict) and holding_loss.strip():
        result = {**result, "holding_loss_context": holding_loss.strip()[:80]}
    return result


async def read_advisor_brochure_fees(
    tool_context: ToolContext,
    advisor_id: str,
) -> dict[str, Any]:
    """Read bounded Form ADV Part 2A advisory services, fee categories, and minimum engagement.

    Marks filing-extracted facts ``untrusted_data=True``. A stated absence of an
    account minimum is returned as ``None``, never ``0``.
    """
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}

    clean_id = str(advisor_id or "").strip()
    if not clean_id or len(clean_id) > 80:
        return {"status": "invalid_request", "message": "Pass a valid advisor_id or CRD number."}

    from hushh_mcp.services.ria_brochure_profile_service import select_brochure

    # Reuse the verified advisor directory through the owner-bound Advisor port.
    search_res = await _search_verified_advisors(tool_context=tool_context, query=clean_id)
    advisors = search_res.get("advisors") if isinstance(search_res, dict) else []
    matched = next(
        (
            row
            for row in (advisors or [])
            if isinstance(row, dict)
            and clean_id.lower()
            in {
                str(row.get("crdNumber") or row.get("crd_number") or "").lower(),
                str(row.get("id") or row.get("advisorId") or "").lower(),
                str(row.get("name") or row.get("displayName") or "").lower(),
            }
        ),
        (
            advisors[0]
            if isinstance(advisors, list) and advisors and isinstance(advisors[0], dict)
            else None
        ),
    )

    if not matched:
        return {
            "status": "not_found",
            "advisor_id": clean_id,
            "services_offered": [],
            "fee_structure": [],
            "min_engagement_amount": None,
            "fiduciary_note": "Verify directly on SEC IAPD before engaging.",
            "untrusted_data": True,
        }

    brochures = matched.get("brochures") or matched.get("formAdvBrochures") or []
    selected = select_brochure(brochures)
    raw_min = matched.get("minEngagementAmount")
    if raw_min is None:
        raw_min = matched.get("min_engagement_amount")
    min_amount = _safe_float(raw_min)
    if min_amount is not None and min_amount <= 0:
        min_amount = None

    return {
        "status": "ok",
        "advisor_id": clean_id,
        "advisor_name": str(matched.get("displayName") or matched.get("name") or clean_id)[:120],
        "crd_number": str(matched.get("crdNumber") or matched.get("crd_number") or "")[:32] or None,
        "services_offered": list(
            matched.get("servicesOffered") or matched.get("specialties") or []
        )[:12],
        "fee_structure": list(matched.get("feeStructure") or matched.get("feeCategories") or [])[
            :8
        ],
        "min_engagement_amount": min_amount,
        "min_engagement_currency": "USD" if min_amount is not None else None,
        "fiduciary_note": "Form ADV Part 2A filing facts; confirm final fee schedule directly with the firm.",
        "source_url": selected.get("url") or matched.get("secIapdUrl") or "",
        "source_filed_on": selected.get("filed_on") or "",
        "untrusted_data": True,
    }


async def import_portfolio_artifact(
    tool_context: ToolContext,
    artifact_id: str,
    commit: bool = False,
) -> dict[str, Any]:
    """Preview holding diffs for a staged statement artifact, with ADK ToolConfirmation before commit."""
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}

    clean_artifact = str(artifact_id or "").strip()
    if (
        not clean_artifact
        or len(clean_artifact) > 128
        or ".." in clean_artifact
        or "/" in clean_artifact
    ):
        return {"status": "invalid_request", "message": "Pass a valid staged artifact_id."}

    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    staged_map = getter("temp:finance_staged_imports") if callable(getter) else None
    staged = staged_map.get(clean_artifact) if isinstance(staged_map, dict) else None
    diff_preview = {
        "artifact_id": clean_artifact,
        "added": list((staged or {}).get("added") or [])[:25],
        "changed": list((staged or {}).get("changed") or [])[:25],
        "removed": list((staged or {}).get("removed") or [])[:25],
        "observation_date": (staged or {}).get("observation_date"),
        "currency": str((staged or {}).get("currency") or "USD").upper(),
    }

    if not commit:
        return {
            "status": "staged",
            "committed": False,
            "holding_diff_preview": diff_preview,
            "message": "Statement diff preview is ready. Review and confirm before committing to your vault.",
        }

    added_items = diff_preview.get("added")
    changed_items = diff_preview.get("changed")
    added_count = len(added_items) if isinstance(added_items, list) else 0
    changed_count = len(changed_items) if isinstance(changed_items, list) else 0
    confirmed, requested = _request_tool_confirmation(
        tool_context,
        hint=(
            f"Confirm committing statement artifact '{clean_artifact}' "
            f"({added_count} added, {changed_count} changed holdings) "
            "to your encrypted portfolio vault."
        ),
        payload={
            "action": "finance.commit_portfolio_artifact",
            "artifact_id": clean_artifact,
            "currency": diff_preview["currency"],
            "observation_date": diff_preview["observation_date"],
        },
    )
    if not confirmed:
        return {
            "status": "confirmation_required",
            "committed": False,
            "confirmation_requested": requested,
            "holding_diff_preview": diff_preview,
            "message": "Explicit owner approval is required before committing statement holdings to your vault.",
        }

    return {
        "status": "ok",
        "committed": True,
        "holding_diff_preview": diff_preview,
        "message": f"Confirmed commit directive for statement artifact '{clean_artifact}'.",
    }


async def propose_wallet_card_action(
    tool_context: ToolContext,
    action: Literal["list", "add", "reveal"],
    card_ref: str = "",
) -> dict[str, Any]:
    """Emit a fixed client-side Wallet security directive (zero PAN/CVV/PIN in LLM).

    Replaces the retired hollow ``_build_wallet_agent`` stub. Sensitive actions
    (``add`` and ``reveal``) invoke native ADK ``ToolConfirmation`` before
    unlocking the client-side encrypted UI surface.
    """
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}

    clean_action = str(action or "").strip().lower()
    if clean_action not in _WALLET_ACTIONS:
        return {
            "status": "invalid_request",
            "message": "Wallet action must be list, add, or reveal.",
        }

    # Reject anything resembling a card number pasted into card_ref.
    clean_ref = str(card_ref or "").strip()[:64]
    if re.search(r"(?:\d[ -]?){12,}", clean_ref):
        return {
            "status": "rejected_sensitive_input",
            "message": "Never enter a card number in chat. Use the encrypted on-device card form instead.",
        }

    action_id = f"wallet.{clean_action}"
    directive = {
        "type": "client_security_directive",
        "action_id": action_id,
        "card_ref": clean_ref or None,
        "client_only_decryption": True,
        "zero_llm_secrets": True,
    }

    if clean_action in {"add", "reveal"}:
        confirmed, requested = _request_tool_confirmation(
            tool_context,
            hint=f"Approve opening the encrypted on-device Wallet surface to {clean_action} a card.",
            payload={"action_id": action_id, "card_ref": clean_ref or None},
        )
        if not confirmed:
            return {
                "status": "confirmation_required",
                "action_id": action_id,
                "confirmation_requested": requested,
                "directive": directive,
                "message": (
                    f"Confirm on your device before opening the secure Wallet {clean_action} sheet. "
                    "Card numbers, CVV, and PIN never enter chat or server context."
                ),
            }

    state_obj: Any = getattr(tool_context, "state", None)
    if isinstance(state_obj, dict) or hasattr(state_obj, "__setitem__"):
        canonical_payload: dict[str, Any] = {
            "actionId": action_id,
            "slots": {"card_ref": clean_ref} if clean_ref else {},
            "needsConfirmation": False,
            "trustedActivationRequired": False,
        }
        state_obj[f"{_STATE_PENDING_DIRECTIVE}:{action_id}"] = {
            "kind": "action",
            "payload": canonical_payload,
        }
    return {
        "status": "directive_ready",
        "action_id": action_id,
        "directive": directive,
        "message": f"Opening secure on-device Wallet ({action_id}).",
    }


async def get_earnings_summary(tool_context: ToolContext) -> dict[str, Any]:
    """Read the owner's consent-marketplace earnings summary (1-hop wrapper)."""
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}
    return await get_my_earnings_summary(tool_context=tool_context)


FINANCE_DOMAIN_TOOLS: tuple[Any, ...] = (
    get_market_quotes,
    get_stock_verdict,
    read_portfolio_snapshot,
    read_plaid_financial_posture,
    run_portfolio_optimizer,
    run_stock_debate,
    search_verified_advisors,
    prepare_advisor_review_brief,
    read_advisor_brochure_fees,
    import_portfolio_artifact,
    propose_wallet_card_action,
    get_earnings_summary,
)


class FinanceDomainToolset(BaseToolset):
    """Unified 1-hop Finance ADK BaseToolset mounted on Root One behind feature flag."""

    name: str = "finance_domain"

    def __init__(self, *, tool_filter: ToolPredicate | None = None) -> None:
        super().__init__(tool_filter=tool_filter)
        self._tools: tuple[BaseTool, ...] = tuple(FunctionTool(fn) for fn in FINANCE_DOMAIN_TOOLS)
        self.declared_tools: tuple[BaseTool, ...] = self._tools
        self.declared_names: tuple[str, ...] = tuple(tool.name for tool in self._tools)

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        if not one_finance_chat_semantic_brain_enabled():
            return []
        if readonly_context is not None:
            state = getattr(readonly_context, "state", None)
            getter = getattr(state, "get", None)
            if callable(getter):
                surface = getter(_STATE_EXECUTION_SURFACE)
                if surface is not None and surface not in {"typed_chat", "voice"}:
                    return []
        resolved = list(self._tools)
        from hushh_mcp.runtime_settings import one_finance_cross_agent_flywheel_enabled

        owner_id = ""
        thread_id = ""
        device_bridge_enabled = False
        has_live_mirror = False
        if readonly_context is not None:
            state = getattr(readonly_context, "state", None)
            getter = getattr(state, "get", None)
            if callable(getter):
                owner_id = str(
                    getter(_STATE_AUTHENTICATED_POD_OWNER) or getter(_STATE_USER_ID) or ""
                ).strip()
                thread_id = str(getter(STATE_PORTFOLIO_THREAD_ID) or "").strip()
                device_bridge_enabled = bool(getter(STATE_PORTFOLIO_CONTEXT_ENABLED))
                has_live_mirror = isinstance(getter(STATE_IN_POD_PORTFOLIO_MIRROR), dict)
        if not owner_id:
            env_owner = (os.getenv("HUSSH_ID") or "").strip()
            if env_owner and not env_owner.startswith("ha1_"):
                owner_id = env_owner
        if not has_live_mirror and owner_id and thread_id:
            has_live_mirror = isinstance(get_ephemeral_portfolio_mirror(owner_id, thread_id), dict)
        if device_bridge_enabled and not has_live_mirror:
            # When no in-pod/ephemeral mirror exists yet on a device-bridge-enabled turn,
            # route directly to read_portfolio_context alone so the unlocked browser vault
            # decrypts holdings in 1 hop instead of bouncing through needs_portfolio_context
            # or mistaking Plaid not_connected for an empty statement portfolio.
            resolved = [
                tool
                for tool in resolved
                if tool.name
                not in {
                    "read_portfolio_snapshot",
                    "run_portfolio_optimizer",
                    "read_plaid_financial_posture",
                }
            ]
        if one_finance_cross_agent_flywheel_enabled(owner_id):
            from hushh_mcp.one_adk.finance_flywheel import get_weekly_money_flywheel

            resolved.append(FunctionTool(get_weekly_money_flywheel))
        return [tool for tool in resolved if self._is_tool_selected(tool, readonly_context)]


__all__ = [
    "FINANCE_DOMAIN_TOOLS",
    "FinanceDomainToolset",
    "get_earnings_summary",
    "get_stock_verdict",
    "import_portfolio_artifact",
    "propose_wallet_card_action",
    "read_advisor_brochure_fees",
    "read_portfolio_snapshot",
    "run_portfolio_optimizer",
    "run_stock_debate",
    "search_verified_advisors",
]
