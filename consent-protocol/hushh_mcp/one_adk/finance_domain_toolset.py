"""Unified 1-hop FinanceDomainToolset for Root One (#10829 PR-3A).

Collapses Finance market quotes, cached stock verdicts, in-pod portfolio &
Plaid/NWS mirrors, Portfolio Optimizer (with 1-tap losing-holding-to-Advisor
brief), stock research previews, verified Advisor search + Form ADV Part 2A
brochure fees, statement artifact import (with ADK ``ToolConfirmation``),
inline Wallet directives (zero PAN/CVV in LLM), and Earnings summary into
one flat ADK ``BaseToolset`` mounted on Root One.

Every owner-scoped tool strictly asserts ``tool_context.user_id == pod_owner_id``
(fail-closed on mismatch) and never mixes currencies or fabricates missing values.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
from typing import Any, Literal

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import BaseTool, FunctionTool, ToolContext
from google.adk.tools.base_toolset import BaseToolset, ToolPredicate

from hushh_mcp.agents.finance.stock_committee_adk import (
    enrich_quote_with_shared_company_facts,
    fetch_shared_news,
    fetch_shared_peer_quotes,
    fetch_shared_sec_facts,
    prepare_ticker_dossier,
    resolve_committee_adk_model,
    run_kai_stock_committee,
)
from hushh_mcp.one_adk.advisor_tools import (
    prepare_advisor_review_brief,
)
from hushh_mcp.one_adk.advisor_tools import (
    search_verified_advisors as _search_verified_advisors,
)
from hushh_mcp.one_adk.approval_policy import runs_when_asked
from hushh_mcp.one_adk.earnings_tools import get_my_earnings_summary
from hushh_mcp.one_adk.finance_live_valuation import VALUATION_KEY, mark_mirror_live
from hushh_mcp.one_adk.finance_market_tools import (
    get_cached_stock_verdict,
    get_market_movers,
    get_market_quotes,
    normalize_tickers,
)
from hushh_mcp.one_adk.native_portfolio_context import (
    STATE_IN_POD_PORTFOLIO_MIRROR,
    STATE_PORTFOLIO_OPTIMIZER_REQUESTED,
    STATE_PORTFOLIO_THREAD_ID,
    cache_ephemeral_portfolio_mirror,
    get_ephemeral_portfolio_mirror,
    get_latest_ephemeral_portfolio_mirror_for_owner,
)
from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService
from hushh_mcp.one_adk.portfolio_context_contract import STATE_PORTFOLIO_CONTEXT_ENABLED
from hushh_mcp.one_adk.portfolio_sectors import compute_canonical_sector_breakdown
from hushh_mcp.one_adk.state_keys import (
    STATE_PENDING_DIRECTIVE as _STATE_PENDING_DIRECTIVE,
)
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.one_adk.statement_artifact_staging import (
    commit_staged_statement_artifact,
    load_staged_statement_manifest,
    stage_statement_import_artifact,
)
from hushh_mcp.runtime_settings import pod_mode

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
    auth_pod_owner = (
        str(getter(_STATE_AUTHENTICATED_POD_OWNER) or "").strip() if callable(getter) else ""
    )
    if auth_pod_owner:
        if auth_pod_owner.startswith("anonymous:"):
            return None, "missing_owner_identity"
        if state_uid and state_uid != auth_pod_owner:
            return None, "pod_owner_mismatch"
        pod_handle = (os.getenv("HUSSH_ID") or "").strip()
        # Live Voice sessions bind ADK session.user_id to the pod's verified ha1_ handle
        # (private.hushh_id) while STATE_USER_ID and _STATE_AUTHENTICATED_POD_OWNER hold
        # the owner's authenticated Firebase UID. Permit that exact pod handle; reject all else.
        if ctx_uid and ctx_uid != auth_pod_owner:
            if not (pod_mode() and pod_handle and ctx_uid == pod_handle):
                return None, "pod_owner_mismatch"
        return auth_pod_owner, None

    user_id = ctx_uid or state_uid
    if not user_id or user_id.startswith("anonymous:"):
        return None, "missing_owner_identity"
    if ctx_uid and state_uid and ctx_uid != state_uid:
        return None, "owner_identity_mismatch"
    if pod_mode():
        pod_owner = (os.getenv("HUSSH_ID") or "").strip()
        # Live Confidential Sandbox pods set HUSSH_ID to the ha1_... agent handle rather
        # than the owner's Firebase UID; do not falsely reject a verified UID against ha1_.
        if pod_owner and not pod_owner.startswith("ha1_") and user_id != pod_owner:
            return None, "pod_owner_mismatch"
    return user_id, None


def _coerce_string_list(raw: Any, *, limit: int) -> list[str]:
    if isinstance(raw, str):
        parts = [chunk.strip() for chunk in re.split(r"[,;·|]+", raw) if chunk and chunk.strip()]
        return parts[:limit]
    if isinstance(raw, (list, tuple, set)):
        return [str(item).strip() for item in raw if str(item or "").strip()][:limit]
    return []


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


async def get_stock_verdict(ticker: str, tool_context: ToolContext | None = None) -> dict[str, Any]:
    """Get instant public quality tier, thesis, and live quote for one ticker.

    Marks third-party/research fields with ``untrusted_data=True`` and sends only
    the ticker symbol to public providers (zero PII). When the owner recently ran
    a full Finance analysis for this ticker, aligns the stance with that verdict
    so Finance and Chat never disagree (N7).
    """
    result = await get_cached_stock_verdict(ticker)
    if isinstance(result, dict):
        out = {**result, "untrusted_data": True}
        owner_id = ""
        if tool_context is not None:
            state = getattr(tool_context, "state", None)
            getter = getattr(state, "get", None)
            if callable(getter):
                owner_id = str(getter(STATE_USER_ID) or "").strip()
            if not owner_id:
                owner_id = str(getattr(tool_context, "user_id", "") or "").strip()
        if out.get("status") == "ok":
            from hushh_mcp.one_adk.live_portfolio_valuation import (
                apply_owner_verdict_to_cached_stock_response,
                resolve_owner_stock_verdict,
            )

            recent = resolve_owner_stock_verdict(
                tool_context,
                owner_id=owner_id,
                ticker=str(out.get("ticker") or ticker or "").strip().upper(),
            )
            if recent is not None:
                apply_owner_verdict_to_cached_stock_response(out, recent)
        return out
    return {
        "status": "unavailable",
        "ticker": str(ticker or "").strip().upper(),
        "untrusted_data": True,
    }


def _normalize_holding_row(row: dict[str, Any]) -> dict[str, Any] | None:
    raw_sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
    raw_name = str(row.get("name") or "").strip()
    mv = _safe_float(row.get("market_value"))
    if not raw_sym and not raw_name:
        return None
    sym = raw_sym or raw_name[:24].upper()
    cost_basis = _safe_float(row.get("cost_basis"))
    gain_loss = _safe_float(row.get("unrealized_gain_loss"))
    if gain_loss is None:
        gain_loss = _safe_float(row.get("unrealized_gain"))
    gain_pct = _safe_float(row.get("unrealized_gain_loss_pct"))
    if gain_pct is None:
        gain_pct = _safe_float(row.get("unrealized_gain_pct"))
    if gain_pct is None and gain_loss is not None and cost_basis is not None and cost_basis > 0:
        gain_pct = round((gain_loss / cost_basis) * 100.0, 2)
    out: dict[str, Any] = {
        "symbol": sym,
        "name": (raw_name or sym)[:80],
        "currency": str(row.get("currency") or "").strip().upper() or None,
        "market_value": mv,
        "cost_basis": cost_basis,
        "unrealized_gain_loss": gain_loss,
        "unrealized_gain_loss_pct": gain_pct,
        "quantity": _safe_float(row.get("quantity") or row.get("shares")),
    }
    if row.get("is_cash_equivalent") is not None:
        out["is_cash_equivalent"] = bool(row.get("is_cash_equivalent"))
    for meta_key in ("asset_bucket", "asset_type", "asset_class", "sector", "price_basis"):
        meta_val = row.get(meta_key)
        if isinstance(meta_val, str) and meta_val.strip():
            out[meta_key] = meta_val.strip()
    return out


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

    from hushh_mcp.one_adk.live_portfolio_valuation import is_cash_equivalent_holding

    holdings_cash_sum = 0.0
    holdings_has_cash = False
    holdings_sum = 0.0
    for h in normalized_holdings:
        mv = _safe_float(h.get("market_value")) or 0.0
        holdings_sum += max(0.0, mv)
        if is_cash_equivalent_holding(h):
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
    explicit_declared_count = (
        int(raw.get("holding_count") or 0)
        if isinstance(holdings_obj, list) and raw.get("holding_count") is not None
        else int(holdings_obj.get("total_count") or 0)
        if isinstance(holdings_obj, dict) and holdings_obj.get("total_count") is not None
        else int(snap_dict["holdings"].get("total_count") or 0)
        if isinstance(snap_dict.get("holdings"), dict)
        and snap_dict["holdings"].get("total_count") is not None
        else 0
    )
    has_complete_holdings = (
        explicit_declared_count > 0 and len(normalized_holdings) >= explicit_declared_count
    )
    if expected_total > 0 and (
        total_value is None
        or total_value + 0.01 < expected_total
        or (has_complete_holdings and total_value > expected_total * 1.2)
    ):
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
    if isinstance(raw.get(VALUATION_KEY), dict):
        out[VALUATION_KEY] = raw[VALUATION_KEY]
    return out


async def _load_in_pod_financial_mirror(
    tool_context: ToolContext, *, owner_id: str
) -> dict[str, Any] | None:
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    mirror = getter(STATE_IN_POD_PORTFOLIO_MIRROR) if callable(getter) else None
    if isinstance(mirror, dict):
        return await mark_mirror_live(_normalize_financial_mirror(mirror))

    thread_id = str(getter(STATE_PORTFOLIO_THREAD_ID) or "").strip() if callable(getter) else ""
    if not thread_id:
        inv_ctx = getattr(tool_context, "_invocation_context", None)
        session = getattr(inv_ctx, "session", None)
        thread_id = str(getattr(session, "id", "") or "").strip()
    if thread_id:
        ephemeral = get_ephemeral_portfolio_mirror(owner_id, thread_id)
        if isinstance(ephemeral, dict):
            return await mark_mirror_live(_normalize_financial_mirror(ephemeral))

    try:
        from hushh_mcp.services.pod_pkm_resolver import resolve_pod_pkm_store

        store = await resolve_pod_pkm_store(owner_id)
        if store is not None:
            loaded = await store.read_financial_mirror(
                owner_user_id=owner_id, expected_owner_id=owner_id
            )
            if isinstance(loaded, dict):
                return await mark_mirror_live(_normalize_financial_mirror(loaded))
    except Exception as exc:  # noqa: BLE001 - fail closed on store, authority, or erasure-fence faults
        logger.warning(
            "In-pod financial mirror read failed closed (%s)",
            type(exc).__name__,
        )
        return None

    latest_owner_mirror = get_latest_ephemeral_portfolio_mirror_for_owner(owner_id)
    if isinstance(latest_owner_mirror, dict):
        return await mark_mirror_live(_normalize_financial_mirror(latest_owner_mirror))
    return None


def _portfolio_device_bridge_available(tool_context: ToolContext) -> bool:
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    return bool(getter(STATE_PORTFOLIO_CONTEXT_ENABLED)) if callable(getter) else False


_CASH_EQUIVALENT_SYMBOLS: frozenset[str] = frozenset(
    {"CASH", "USD", "SPAXX", "VMFXX", "SWVXX", "FDRXX", "MMF", "SGOV", "BIL"}
)
_KNOWN_EQUITY_ETFS: frozenset[str] = frozenset(
    {
        "SPY",
        "VOO",
        "IVV",
        "VTI",
        "QQQ",
        "QQQM",
        "VUG",
        "SCHD",
        "DIA",
        "IWM",
        "VYM",
        "VIG",
        "VNQ",
        "VEA",
        "VWO",
        "VXUS",
        "EFA",
        "IEFA",
        "GLD",
        "SLV",
        "VFIAX",
        "FXAIX",
        "SWPPX",
        "VTSAX",
        "VTIAX",
        "NIFTYBEES",
        "JUNIORBEES",
    }
)
_BOND_ETFS: frozenset[str] = frozenset(
    {
        "BND",
        "AGG",
        "TLT",
        "VBTLX",
        "VCIT",
        "IEF",
        "SHY",
        "LQD",
        "HYG",
        "MUB",
        "TIP",
        "VGIT",
        "SCHZ",
        "BNDX",
        "SPTL",
        "SGOV",
        "BIL",
        "SHV",
        "USFR",
        "TFLO",
        "DBLTX",
        "PONAX",
        "DODIX",
        "FXNAX",
        "FTBFX",
        "PTTRX",
        "VBMFX",
    }
)
_INTERNATIONAL_ETFS: frozenset[str] = frozenset(
    {
        "VXUS",
        "VEA",
        "VWO",
        "VTIAX",
        "EFA",
        "IEFA",
        "IXUS",
        "ACWX",
        "IEMG",
        "EEM",
        "EWZ",
        "EWJ",
        "FXI",
        "INDA",
        "EWG",
        "EWU",
        "EWY",
        "EWT",
        "EWC",
        "EWA",
        "EWH",
        "MCHI",
        "KWEB",
        "SCHF",
        "SCHE",
    }
)
_BOND_HINT_TOKENS: tuple[str, ...] = (
    "fixed income",
    "fixed_income",
    "bond",
    "treasury",
    "t-bill",
    "municipal",
    "muni",
    "total return",
    "debt",
    "debenture",
    "certificate of deposit",
    "brokered cd",
)
_INTL_HINT_TOKENS: tuple[str, ...] = (
    "international",
    "emerging",
    "global",
    "msci",
    "foreign",
    "non-us",
    "non-u.s.",
    "brazil",
    "europe",
    "asia",
    "india",
    "japan",
    "china",
    "developed ex",
)
_MEGA_CAP_TECH_SYMBOLS: frozenset[str] = frozenset(
    {
        "AAPL",
        "MSFT",
        "NVDA",
        "AMZN",
        "GOOGL",
        "GOOG",
        "META",
        "TSLA",
        "AVGO",
        "ORCL",
        "CRM",
        "ADBE",
        "AMD",
        "INTC",
        "QCOM",
        "CSCO",
        "NFLX",
        "PLTR",
        "NOW",
        "SNOW",
    }
)
# Conservative static constituent tech-weight estimates for broad US index ETFs so
# look-through tech concentration reflects real overlap without extra network calls.
_ETF_TECH_OVERLAP_WEIGHT: dict[str, float] = {
    "VOO": 0.32,
    "SPY": 0.32,
    "IVV": 0.32,
    "VFIAX": 0.32,
    "FXAIX": 0.32,
    "SWPPX": 0.32,
    "VTI": 0.30,
    "VTSAX": 0.30,
    "QQQ": 0.51,
    "QQQM": 0.51,
    "VUG": 0.48,
    "DIA": 0.20,
    "SCHD": 0.10,
}


def _loser_next_step(
    gain_pct: float | None, breakeven_pct: float | None, weight_pct: float
) -> dict[str, str]:
    """One plain next step for a holding below what was paid (R23, 21 Dec).

    Buy or sell comes only from a stock analysis, as on the Finance screen;
    from the numbers alone the honest steps are hold or watch.
    """
    down = f"Down {abs(gain_pct):.1f}%" if gain_pct is not None else "Below what you paid"
    if gain_pct is not None and gain_pct > -10.0:
        return {"action": "hold", "text": f"{down}. A small dip; nothing to do now."}
    back = (
        f" It needs to rise {breakeven_pct:.1f}% to get back to what you paid."
        if breakeven_pct
        else ""
    )
    share = f" It is {weight_pct:.1f}% of your portfolio." if weight_pct >= 10.0 else ""
    deeper = (
        " Check its stock analysis before deciding to sell."
        if gain_pct is not None and gain_pct <= -25.0
        else ""
    )
    return {"action": "watch", "text": f"{down}.{back}{share}{deeper}"}


def compute_portfolio_analytics(mirror: dict[str, Any]) -> dict[str, Any]:
    """Compute pure <3ms look-through exposure, winners/losers, and concentration analytics."""
    holdings_raw = mirror.get("holdings") or mirror.get("top_holdings") or []
    holdings = [row for row in holdings_raw if isinstance(row, dict)]
    total_value = _safe_float(mirror.get("total_value")) or 0.0
    cash_value = _safe_float(mirror.get("cash_value")) or 0.0

    single_stock_val = 0.0
    etf_val = 0.0
    bond_val = 0.0
    intl_val = 0.0
    direct_tech_val = 0.0
    etf_lookthrough_tech_val = 0.0
    cost_basis_total = 0.0
    cost_basis_present = False
    total_gain_loss = 0.0
    gain_loss_present = False
    winning_count = 0
    losing_rows: list[dict[str, Any]] = []
    weights: list[tuple[str, float]] = []

    for row in holdings:
        sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
        if not sym:
            continue
        mv = max(0.0, _safe_float(row.get("market_value")) or 0.0)
        cb = _safe_float(row.get("cost_basis"))
        gl = _safe_float(row.get("unrealized_gain_loss"))
        gl_pct = _safe_float(row.get("unrealized_gain_loss_pct"))
        if cb is not None and cb > 0:
            cost_basis_total += cb
            cost_basis_present = True
        if gl is not None:
            total_gain_loss += gl
            gain_loss_present = True
        if bool(row.get("is_cash_equivalent")) or sym in _CASH_EQUIVALENT_SYMBOLS:
            continue

        weight = (mv / total_value * 100.0) if total_value > 0 else 0.0
        weights.append((sym, weight))
        from hushh_mcp.finance_import.asset_classification import classify_holding_asset_bucket

        canonical_bucket = classify_holding_asset_bucket(
            symbol=sym,
            name=str(row.get("name") or ""),
            asset_type=str(row.get("asset_type") or ""),
            asset_class=str(row.get("asset_class") or ""),
            sector=str(row.get("sector") or ""),
            is_cash_equivalent=bool(row.get("is_cash_equivalent")),
        )
        row_hint = " ".join(
            str(row.get(k) or "")
            for k in ("asset_bucket", "asset_type", "asset_class", "sector", "name")
        ).lower()
        is_bond_holding = (
            canonical_bucket == "fixed_income"
            or sym in _BOND_ETFS
            or any(tok in row_hint for tok in _BOND_HINT_TOKENS)
        )
        is_intl_holding = sym in _INTERNATIONAL_ETFS or any(
            tok in row_hint for tok in _INTL_HINT_TOKENS
        )
        if is_bond_holding:
            bond_val += mv
        elif canonical_bucket in {"other", "real_assets", "receivables", "cash_equivalent"}:
            # Keep crypto, real assets, receivables, and other non-equity buckets out of
            # single-stock / equity ETF totals so Equities % matches Finance Allocation.
            pass
        elif is_intl_holding:
            intl_val += mv
            if sym in _INTERNATIONAL_ETFS or "etf" in row_hint or "fund" in row_hint:
                etf_val += mv
            else:
                single_stock_val += mv
        elif sym in _KNOWN_EQUITY_ETFS or "etf" in row_hint or "index fund" in row_hint:
            etf_val += mv
            etf_lookthrough_tech_val += mv * _ETF_TECH_OVERLAP_WEIGHT.get(sym, 0.0)
        else:
            single_stock_val += mv
            if sym in _MEGA_CAP_TECH_SYMBOLS:
                direct_tech_val += mv

        if (gl is not None and gl < 0) or (gl_pct is not None and gl_pct < 0):
            breakeven_pct: float | None = None
            if cb is not None and cb > mv and mv > 0:
                breakeven_pct = round(((cb / mv) - 1.0) * 100.0, 2)
            elif gl_pct is not None and -99.0 < gl_pct < 0:
                breakeven_pct = round(((100.0 / (100.0 + gl_pct)) - 1.0) * 100.0, 2)
            losing_rows.append(
                {
                    "symbol": sym,
                    "name": str(row.get("name") or sym)[:80],
                    "market_value": round(mv, 2) if mv > 0 else None,
                    "cost_basis": round(cb, 2) if cb is not None else None,
                    "weight_pct": round(weight, 2),
                    "unrealized_gain_loss": round(gl, 2) if gl is not None else None,
                    "unrealized_gain_loss_pct": round(gl_pct, 2) if gl_pct is not None else None,
                    "breakeven_pct": breakeven_pct,
                    "next_step": _loser_next_step(gl_pct, breakeven_pct, weight),
                }
            )
        elif (gl is not None and gl > 0) or (gl_pct is not None and gl_pct > 0):
            winning_count += 1

    if bond_val <= 0:
        alloc_rows = mirror.get("allocation") or []
        if isinstance(alloc_rows, list):
            for alloc in alloc_rows:
                if not isinstance(alloc, dict):
                    continue
                bucket = str(alloc.get("bucket") or alloc.get("name") or "").lower()
                if any(tok in bucket for tok in ("fixed income", "fixed_income", "bond")):
                    alloc_val = _safe_float(alloc.get("value")) or 0.0
                    alloc_pct = _safe_float(alloc.get("percent")) or 0.0
                    if alloc_val > 0:
                        bond_val += alloc_val
                    elif alloc_pct > 0 and total_value > 0:
                        bond_val += total_value * (alloc_pct / 100.0)
    weights.sort(key=lambda pair: pair[1], reverse=True)
    denom = total_value if total_value > 0 else (single_stock_val + etf_val + cash_value)
    pct = lambda v: round((v / denom) * 100.0, 2) if denom > 0 else 0.0  # noqa: E731

    top_losses_by_amount = sorted(
        losing_rows,
        key=lambda item: (
            item["unrealized_gain_loss"] if item.get("unrealized_gain_loss") is not None else 0.0
        ),
    )
    worst_losses_by_pct = sorted(
        [row for row in losing_rows if row.get("unrealized_gain_loss_pct") is not None],
        key=lambda item: float(item["unrealized_gain_loss_pct"]),
    )
    total_loss_amount = round(
        sum(
            abs(float(row["unrealized_gain_loss"]))
            for row in losing_rows
            if isinstance(row.get("unrealized_gain_loss"), (int, float))
            and float(row["unrealized_gain_loss"]) < 0
        ),
        2,
    )
    losing_weight_pct = round(
        sum(float(row.get("weight_pct") or 0.0) for row in losing_rows),
        2,
    )
    direct_tech_pct = pct(direct_tech_val)
    lookthrough_tech_pct = pct(direct_tech_val + etf_lookthrough_tech_val)
    currency = str(mirror.get("currency") or "USD").strip().upper() or "USD"
    ccy_prefix = "$" if currency == "USD" else "₹" if currency == "INR" else f"{currency} "
    formatted_gain_loss = (
        f"+{ccy_prefix}{abs(total_gain_loss):,.2f}"
        if total_gain_loss >= 0
        else f"-{ccy_prefix}{abs(total_gain_loss):,.2f}"
    )
    if gain_loss_present and total_gain_loss > 0:
        if losing_rows:
            taxable_note = (
                f"Gains not yet sold total {formatted_gain_loss}. Selling winners in a taxable "
                "account can mean paying capital gains tax; selling holdings that are down can "
                "offset those gains."
            )
        else:
            taxable_note = (
                f"Gains not yet sold total {formatted_gain_loss}. Selling winners in a taxable "
                "account can mean paying capital gains tax, and none of your holdings are "
                "currently below what you paid to offset those gains."
            )
    else:
        taxable_note = "Check whether the account is taxable or a retirement account (IRA or 401k) before selling."

    sector_breakdown = compute_canonical_sector_breakdown(holdings)
    return {
        "single_stock_pct": pct(single_stock_val),
        "etf_pct": pct(etf_val),
        "bond_pct": pct(bond_val),
        "cash_pct": pct(cash_value),
        "has_bonds": bond_val > 0,
        "has_international": intl_val > 0,
        "top_weight_pct": round(weights[0][1], 2) if weights else 0.0,
        "top3_weight_pct": round(sum(w for _, w in weights[:3]), 2),
        "top5_weight_pct": round(sum(w for _, w in weights[:5]), 2),
        "direct_mega_cap_tech_pct": direct_tech_pct,
        "lookthrough_tech_pct": lookthrough_tech_pct,
        "cost_basis_total": round(cost_basis_total, 2) if cost_basis_present else None,
        "total_unrealized_gain_loss": round(total_gain_loss, 2) if gain_loss_present else None,
        "winning_count": winning_count,
        "losing_count": len(losing_rows),
        "total_positions": max(len(weights), int(mirror.get("holding_count") or 0)),
        "losers_summary": {
            "losing_count": len(losing_rows),
            "total_positions": max(len(weights), int(mirror.get("holding_count") or 0)),
            "total_loss_amount": total_loss_amount,
            "losing_portfolio_weight_pct": losing_weight_pct,
            "top_losses_by_amount": top_losses_by_amount[:8],
            "worst_losses_by_pct": worst_losses_by_pct[:6],
        },
        **({"sector_breakdown": sector_breakdown} if sector_breakdown is not None else {}),
        "taxable_rebalancing_note": taxable_note,
    }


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
                    "ALONE to decrypt the owner's active portfolio from their unlocked vault. Do NOT "
                    "call read_portfolio_snapshot or any other tool again afterward because "
                    "read_portfolio_context locks the rest of the turn read-only and returns the "
                    "complete live holdings, canonical GICS sectors, and optimizer analytics directly."
                ),
            }
        return {
            "status": "no_portfolio",
            "section": section,
            "message": "No encrypted portfolio mirror is available yet.",
        }
    holdings = sorted(
        [row for row in (mirror.get("holdings") or []) if isinstance(row, dict)],
        key=lambda row: (
            1
            if bool(row.get("is_cash_equivalent"))
            or str(row.get("symbol") or row.get("ticker") or "").strip().upper()
            in _CASH_EQUIVALENT_SYMBOLS
            else 0,
            -(_safe_float(row.get("market_value")) or 0.0),
        ),
    )
    analytics = compute_portfolio_analytics(mirror)
    return {
        "status": "ok",
        "authoritative_live_portfolio": True,
        **(
            {VALUATION_KEY: mirror[VALUATION_KEY]}
            if isinstance(mirror.get(VALUATION_KEY), dict)
            else {}
        ),
        "grounding_note": (
            "Use ONLY these live portfolio totals, positions, cash, sectors, and unrealized "
            "gains/losses; never substitute older portfolio figures from AGENT MEMORY."
        ),
        "section": (
            section
            if section in {"holdings", "allocation", "performance", "sources"}
            else "holdings"
        ),
        "currency": str(mirror.get("currency") or "USD").strip().upper() or "USD",
        "observation_date": mirror.get("observation_date"),
        "is_stale_gt_30d": bool(mirror.get("is_stale_gt_30d", False)),
        "total_value": _safe_float(mirror.get("total_value")),
        "cost_basis_total": analytics.get("cost_basis_total"),
        "total_unrealized_gain_loss": analytics.get("total_unrealized_gain_loss"),
        "cash_value": _safe_float(mirror.get("cash_value")),
        "holding_count": max(len(holdings), int(mirror.get("holding_count") or 0)),
        "top_holdings": holdings[:12],
        "analytics": analytics,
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
    voice_ctx = tool_context.state.get("hussh:voice_context")
    screen_state = voice_ctx.get("screen_state") if isinstance(voice_ctx, dict) else None
    plaid_connected_from_screen = (
        isinstance(screen_state, dict) and screen_state.get("plaid_connected") is True
    )
    mirror = await _load_in_pod_financial_mirror(tool_context, owner_id=user_id)
    if not isinstance(mirror, dict):
        return {
            "status": "ok" if plaid_connected_from_screen else "not_connected",
            "connected": plaid_connected_from_screen,
            "explicit_connect_prompt": not plaid_connected_from_screen,
            "institution_count": int(screen_state.get("plaid_institution_count") or 1)
            if plaid_connected_from_screen and isinstance(screen_state, dict)
            else 0,
            "account_count": 0,
            "has_nws_report": False,
            "next_tool": "read_portfolio_context",
            "note": (
                "Plaid brokerage is connected in the owner's unlocked vault, though no checking/"
                "savings depository or liabilities feed is synced yet. Call "
                "read_portfolio_context(section='holdings', source='active', detail='expanded') "
                "alone BEFORE answering net worth or cash questions. Report the linked brokerage "
                "value clearly and note plainly that bank checking/savings and liabilities are "
                "not synced yet — do NOT say Plaid is disconnected."
                if plaid_connected_from_screen
                else "Plaid is not linked; the owner may still have an imported brokerage portfolio "
                "in their unlocked vault. Call "
                "read_portfolio_context(section='holdings', source='active', detail='expanded') "
                "alone BEFORE answering net worth, balance sheet, cash, liquidity, or affordability "
                "questions. Report the saved brokerage value clearly as brokerage portfolio value "
                "(NOT full net worth) and note explicitly that checking/savings and liabilities/debt "
                "are not linked yet."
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
    inst_count = int(derived_v1.get("institution_count") or len(institutions))
    acct_count = int(derived_v1.get("account_count") or len(accounts))
    mirror_source_kind = (
        str(mirror.get("active_source") or mirror.get("source") or "").strip().lower()
    )
    plaid_brokerage_connected = plaid_connected_from_screen or mirror_source_kind == "plaid"
    if not derived_v1 and inst_count == 0 and acct_count == 0 and nws_report is None:
        has_holdings = bool(mirror.get("holdings") or mirror.get("top_holdings"))
        optimizer_payload: dict[str, Any] = (
            _compute_portfolio_optimizer_payload(
                mirror, risk_profile=_infer_observed_risk_profile(mirror)
            )
            if has_holdings
            else {}
        )
        resolved_total = (
            _safe_float(optimizer_payload.get("total_value"))
            if optimizer_payload.get("status") == "ok"
            else _safe_float(mirror.get("total_value"))
        )
        resolved_cash = (
            _safe_float(optimizer_payload.get("cash_value"))
            if optimizer_payload.get("status") == "ok"
            and optimizer_payload.get("cash_value") is not None
            else _safe_float(mirror.get("cash_value"))
        )
        first_step = (
            optimizer_payload.get("first_step") if optimizer_payload.get("status") == "ok" else None
        )
        also_consider = (
            optimizer_payload.get("also_consider")
            if optimizer_payload.get("status") == "ok"
            else None
        )
        losers = (
            optimizer_payload.get("losers") if optimizer_payload.get("status") == "ok" else None
        )
        return {
            "status": "ok" if plaid_brokerage_connected else "not_connected",
            "connected": plaid_brokerage_connected,
            "institution_count": int(screen_state.get("plaid_institution_count") or 1)
            if plaid_brokerage_connected and isinstance(screen_state, dict)
            else (1 if plaid_brokerage_connected else 0),
            "account_count": 0,
            "has_nws_report": False,
            "explicit_connect_prompt": False,
            "saved_brokerage_cash_value": resolved_cash,
            "saved_portfolio_total_value": resolved_total,
            "saved_portfolio_currency": str(mirror.get("currency") or "USD").strip().upper()
            or "USD",
            "saved_portfolio_observation_date": mirror.get("observation_date"),
            **({"first_step": first_step} if isinstance(first_step, dict) else {}),
            **({"also_consider": also_consider} if isinstance(also_consider, list) else {}),
            **({"losers": losers} if isinstance(losers, list) else {}),
            "note": (
                "Your Plaid brokerage account is synced (loaded above), though bank checking/savings "
                "and liabilities/debt are not linked yet. Report the linked brokerage portfolio "
                "clearly as investment portfolio value (not full net worth) and note plainly that "
                "checking/savings and debt are not synced — do NOT display a Plaid 'Not connected' prompt."
                if plaid_brokerage_connected
                else "No Plaid bank checking/savings account is linked yet, but your active saved "
                "brokerage portfolio and grounded first_step are loaded above. Answer cash, "
                "affordability, and 'what should I do first with my money?' directly using "
                "first_step, also_consider, losers, and saved_brokerage_cash_value grounded in "
                "the real holdings above, without stopping at a Connect Bank prompt."
            ),
            "mirror_source": "pod_pkm_store",
        }
    return {
        "status": "ok",
        "connected": True,
        "institution_count": inst_count,
        "account_count": acct_count,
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
    all_position_count = 0
    losers: list[dict[str, Any]] = []
    for row in holdings:
        sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
        if not sym:
            continue
        all_position_count += 1
        is_cash_row = bool(row.get("is_cash_equivalent")) or sym in cash_symbols
        mv = _safe_float(row.get("market_value")) or 0.0
        if not is_cash_row:
            weight = (mv / total_value * 100.0) if (total_value and total_value > 0) else 0.0
            weights.append((sym, weight))
        gain_loss = _safe_float(row.get("unrealized_gain_loss"))
        gain_pct = _safe_float(row.get("unrealized_gain_loss_pct"))
        if not is_cash_row and (
            (gain_loss is not None and gain_loss < 0) or (gain_pct is not None and gain_pct < 0)
        ):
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
    position_count = max(all_position_count, int(mirror.get("holding_count") or 0))
    analytics = compute_portfolio_analytics(
        {
            **mirror,
            "total_value": total_value,
            "cash_value": cash_value,
            "holding_count": position_count,
            "holdings": holdings,
        }
    )
    breakeven_by_sym = {
        str(row.get("symbol") or "").upper(): row.get("breakeven_pct")
        for row in (analytics.get("losers_summary", {}).get("top_losses_by_amount") or [])
        if isinstance(row, dict)
    }
    step_by_sym = {
        str(row.get("symbol") or "").upper(): row.get("next_step")
        for row in (analytics.get("losers_summary", {}).get("top_losses_by_amount") or [])
        if isinstance(row, dict)
    }
    for loser in losers:
        be = breakeven_by_sym.get(str(loser.get("symbol") or "").upper())
        if be is not None:
            loser["breakeven_pct"] = be
        step = step_by_sym.get(str(loser.get("symbol") or "").upper())
        if step:
            loser["next_step"] = step

    top5_weight = float(analytics.get("top5_weight_pct") or 0.0)
    lookthrough_tech_pct = float(analytics.get("lookthrough_tech_pct") or 0.0)
    has_bonds = bool(analytics.get("has_bonds"))
    has_international = bool(analytics.get("has_international"))

    # Bounded 0-100 sub-scores based solely on observed holdings, accounting for
    # ETF look-through tech overlap, top-5 clustering, and asset-class breadth.
    base_div = min(92.0, max(20.0, position_count * 6.5))
    if not has_bonds and not has_international:
        base_div -= 12.0
    elif not has_bonds or not has_international:
        base_div -= 6.0
    diversification_score = min(100, max(20, int(round(base_div))))

    single_pen = max(0.0, top_weight - 12.0) * 2.0
    top5_pen = max(0.0, top5_weight - 45.0) * 0.9
    tech_pen = max(0.0, lookthrough_tech_pct - 35.0) * 1.35
    concentration_score = min(100, max(15, int(round(100.0 - single_pen - top5_pen - tech_pen))))

    cash_target = 10.0 if risk_profile == "conservative" else 5.0
    if cash_pct < cash_target:
        cash_score = min(100, max(35, int(round(100.0 - (cash_target - cash_pct) * 28.0))))
    else:
        cash_score = min(100, max(35, int(round(100.0 - (cash_pct - cash_target) * 2.5))))
    losing_weight_pct = float(
        analytics.get("losers_summary", {}).get("losing_portfolio_weight_pct") or 0.0
    )
    drawdown_score = min(
        100,
        max(25, int(round(100.0 - len(losers) * 7.5 - max(0.0, losing_weight_pct - 15.0) * 0.6))),
    )
    overall_score = int(
        round(
            diversification_score * 0.25
            + concentration_score * 0.35
            + cash_score * 0.15
            + drawdown_score * 0.25
        )
    )

    asset_note = (
        f"{position_count} holdings · bonds & intl present"
        if (has_bonds and has_international)
        else f"{position_count} holdings · no bonds or intl"
        if (not has_bonds and not has_international)
        else f"{position_count} holdings · {'no bonds' if not has_bonds else 'no international'}"
    )
    if position_count <= 2:
        conc_detail = (
            f"All {position_count} holdings · Top {top_weight:.1f}% · ~{lookthrough_tech_pct:.0f}% total tech"
            if lookthrough_tech_pct >= 20.0
            else f"All {position_count} holdings · Top position {top_weight:.1f}%"
        )
    elif position_count < 5:
        conc_detail = (
            f"Top {top_weight:.1f}% · All {position_count} holdings · ~{lookthrough_tech_pct:.0f}% total tech (with ETFs)"
            if lookthrough_tech_pct >= 20.0
            else f"Top position {top_weight:.1f}% · Top {min(3, position_count)} {top3_weight:.1f}%"
        )
    else:
        conc_detail = (
            f"Top {top_weight:.1f}% · Top 5 {top5_weight:.1f}% · ~{lookthrough_tech_pct:.0f}% total tech (with ETFs)"
            if lookthrough_tech_pct >= 20.0
            else f"Top position {top_weight:.1f}% · Top 3 {top3_weight:.1f}%"
        )
    health_radar = [
        {
            "dimension": "Diversification",
            "score": diversification_score,
            "detail": asset_note,
        },
        {
            "dimension": "Concentration",
            "score": concentration_score,
            "detail": conc_detail,
        },
        {"dimension": "Cash buffer", "score": cash_score, "detail": f"{cash_pct:.1f}% cash"},
        {
            "dimension": "Downside protection",
            "score": drawdown_score,
            "detail": f"{len(losers)} position(s) below what you paid",
        },
    ]

    plans: list[dict[str, str]] = []
    if top_weight >= 22.0 and weights:
        plans.append(
            {
                "title": f"Lower your stake in {weights[0][0]}",
                "detail": f"{weights[0][0]} is {top_weight:.1f}% of your portfolio. Selling part of it over time would bring it under 15%.",
                "priority": "high",
            }
        )
    if lookthrough_tech_pct >= 42.0:
        plans.append(
            {
                "title": "Too much in big tech",
                "detail": (
                    f"Big tech stocks you own ({analytics['direct_mega_cap_tech_pct']:.1f}%) plus the tech "
                    f"inside your funds come to about {lookthrough_tech_pct:.1f}% of your money. "
                    f"{analytics['taxable_rebalancing_note']}"
                ),
                "priority": "high",
            }
        )
    if losers:
        top_loser = losers[0]
        plans.append(
            {
                "title": f"Review {top_loser['symbol']}, which is down, with an advisor",
                "detail": "Decide whether to sell it to offset taxes on gains, or keep holding it.",
                "priority": "high",
            }
        )
    if cash_pct > 20.0:
        plans.append(
            {
                "title": "Put idle cash to work over time",
                "detail": f"Cash is {cash_pct:.1f}% ({currency}). Investing a fixed amount each month avoids putting it all in at once.",
                "priority": "medium",
            }
        )
    if not plans:
        plans.append(
            {
                "title": "Keep checking your mix every few months",
                "detail": "No single holding or loss stands out right now.",
                "priority": "normal",
            }
        )

    first_step, also_consider = _first_money_steps(
        analytics,
        top_symbol=weights[0][0] if weights else None,
        top_weight=top_weight,
        cash_pct=cash_pct,
        losers=losers,
        is_stale=is_stale_gt_30d,
        observation_date=observation_date,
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
        "authoritative_live_portfolio": True,
        "grounding_note": (
            "Use ONLY these live portfolio totals, positions, cash, losers, and analytics; "
            "never cite older portfolio totals or holdings from AGENT MEMORY."
        ),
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
        "first_step": first_step,
        "also_consider": also_consider,
        "losers": losers[:6],
        "plans": plans[:4],
        "advisor_brief": advisor_brief,
        "analytics": analytics,
        **(
            {VALUATION_KEY: mirror[VALUATION_KEY]}
            if isinstance(mirror.get(VALUATION_KEY), dict)
            else {}
        ),
    }


def _first_money_steps(
    analytics: dict[str, Any],
    *,
    top_symbol: str | None,
    top_weight: float,
    cash_pct: float,
    losers: list[dict[str, Any]],
    is_stale: bool,
    observation_date: str | None,
) -> tuple[dict[str, str], list[str]]:
    """The single first step for "what should I do first with my money?" (R24, 21 Dec).

    Ordered by how much of the person's money each one touches: a single
    holding that dominates, then how much sits in stocks, then the biggest
    loss, then an old statement. The rest are returned as also-consider lines.
    """
    bond_pct = float(analytics.get("bond_pct") or 0.0)
    # compute_portfolio_analytics already separates bond_val from single_stock_val and etf_val;
    # never subtract bond_pct a second time.
    equity_pct = float(analytics.get("single_stock_pct") or 0.0) + float(
        analytics.get("etf_pct") or 0.0
    )
    candidates: list[dict[str, str]] = []
    if top_symbol and top_weight >= 25.0:
        candidates.append(
            {
                "kind": "one_holding",
                "text": (
                    f"{top_symbol} is {top_weight:.1f}% of your portfolio. Decide how much of it you "
                    "want to keep, since that one stock drives most of your result."
                ),
            }
        )
    if equity_pct >= 85.0 and cash_pct + bond_pct < 10.0:
        steady_label = (
            "in cash or bonds"
            if bond_pct > 0.05 and cash_pct > 0.05
            else ("in bonds" if bond_pct > 0.05 else "in cash")
        )
        candidates.append(
            {
                "kind": "stock_share",
                "text": (
                    f"{equity_pct:.1f}% of your money is in stocks, with {cash_pct + bond_pct:.1f}% "
                    f"{steady_label}. Decide whether some of it should be somewhere steadier."
                ),
            }
        )
    worst = next(
        (
            row
            for row in sorted(losers, key=lambda r: r.get("unrealized_gain_loss") or 0.0)
            if (row.get("unrealized_gain_loss_pct") or 0.0) <= -15.0
        ),
        None,
    )
    if worst is not None:
        candidates.append(
            {
                "kind": "biggest_loss",
                "text": (
                    f"{worst['symbol']} is down {abs(float(worst['unrealized_gain_loss_pct'])):.1f}%, "
                    "your biggest loss. Look at it first and decide whether to keep it."
                ),
            }
        )
    if is_stale:
        candidates.append(
            {
                "kind": "old_statement",
                "text": (
                    f"Your statement is from {observation_date or 'over a month ago'}. Upload a newer "
                    "one so the holdings are current."
                ),
            }
        )
    if not candidates:
        return {
            "kind": "nothing_urgent",
            "text": "Nothing urgent stands out. Keep things as they are and check again next month.",
        }, []
    return candidates[0], [item["text"] for item in candidates[1:3]]


def _infer_observed_risk_profile(
    mirror: dict[str, Any],
) -> Literal["conservative", "balanced", "growth"]:
    """Infer portfolio risk posture from observed holdings when caller omits risk_profile."""
    analytics = compute_portfolio_analytics(mirror)
    cash_pct = float(analytics.get("cash_pct") or 0.0)
    bond_pct = float(analytics.get("bond_pct") or 0.0)
    equity_pct = float(analytics.get("single_stock_pct") or 0.0) + float(
        analytics.get("etf_pct") or 0.0
    )
    if cash_pct + bond_pct >= 55.0 or equity_pct <= 35.0:
        return "conservative"
    if equity_pct >= 75.0 and cash_pct <= 15.0:
        return "growth"
    return "balanced"


async def run_portfolio_optimizer(
    tool_context: ToolContext,
    portfolio_id: str | None = None,
    risk_profile: Literal["conservative", "balanced", "growth"] | None = None,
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
            # The follow-up read renders the optimizer card in this turn.
            tool_context.state[STATE_PORTFOLIO_OPTIMIZER_REQUESTED] = True
            return {
                "status": "needs_portfolio_context",
                "next_tool": "read_portfolio_context",
                "message": (
                    "Call read_portfolio_context(section='holdings', source='active', detail='expanded') "
                    "ALONE to decrypt the owner's live portfolio holdings and automatically render the "
                    "inline Portfolio Health & Optimizer card. Do NOT call run_portfolio_optimizer or "
                    "any other tool again after read_portfolio_context because read_portfolio_context "
                    "locks the turn read-only and returns the complete live holdings and optimizer "
                    "analytics directly for your final answer."
                ),
            }
        return {
            "status": "no_portfolio",
            "message": "No encrypted portfolio mirror is available yet. Read or import a portfolio first.",
        }

    voice_ctx = tool_context.state.get("hussh:voice_context")
    voice_persona_raw = (
        str(voice_ctx.get("investor_persona") or "").strip().lower()
        if isinstance(voice_ctx, dict)
        else ""
    )
    voice_persona_mapped: Literal["conservative", "balanced", "growth"] | None = (
        "conservative"
        if voice_persona_raw in {"conservative", "careful"}
        else "growth"
        if voice_persona_raw in {"growth", "aggressive"}
        else "balanced"
        if voice_persona_raw in {"balanced", "moderate", "mixed"}
        else None
    )
    resolved_profile = (
        risk_profile
        if risk_profile in {"conservative", "balanced", "growth"}
        else voice_persona_mapped
        if voice_persona_mapped is not None
        else _infer_observed_risk_profile(mirror)
    )
    return _compute_portfolio_optimizer_payload(mirror, risk_profile=resolved_profile)


def _resolve_artifact_service(
    tool_context: ToolContext,
    *,
    owner_id: str,
) -> PodEncryptedArtifactService:
    """Resolve the owner-isolated PodEncryptedArtifactService for this ADK invocation."""
    inv_ctx = getattr(tool_context, "_invocation_context", None)
    inv_artifacts = getattr(inv_ctx, "artifact_service", None)
    if isinstance(inv_artifacts, PodEncryptedArtifactService):
        return inv_artifacts
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    existing = getter("temp:kai_artifact_service") if callable(getter) else None
    if isinstance(existing, PodEncryptedArtifactService):
        return existing
    service = PodEncryptedArtifactService(owner_id=owner_id)
    state_mutable: Any = state
    if isinstance(state_mutable, dict) or hasattr(state_mutable, "__setitem__"):
        state_mutable["temp:kai_artifact_service"] = service
    return service


def _resolve_session_id(tool_context: ToolContext, *, owner_id: str) -> str:
    inv_ctx = getattr(tool_context, "_invocation_context", None)
    session = getattr(inv_ctx, "session", None)
    sid = str(getattr(session, "id", "") or "").strip()
    if sid:
        return sid
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    thread = str(getter(STATE_PORTFOLIO_THREAD_ID) or "").strip() if callable(getter) else ""
    return thread or f"session-{owner_id}"


async def run_stock_debate(
    tool_context: ToolContext,
    ticker: str,
    depth: Literal["quick", "standard", "deep"] = "standard",
) -> dict[str, Any]:
    """Run the real 3-specialist AlphaAgents (arXiv:2508.11152) ADK stock committee on `gemini-4-hydrogen`

    Assembles a shared cached ticker dossier, runs the native ADK 2.15
    Sequential/Parallel/Loop committee graph (Fundamental, Sentiment, Valuation
    with conditional Round-2 adversarial rebuttal and risk-profile-weighted
    consensus), persists the full transcript into ``PodEncryptedArtifactService``,
    and returns a structured ``DecisionCard`` + real persisted ``artifact_id``
    that auto-projects a ``FinanceStockDecision`` A2UI surface inline in chat.
    Refuses to fabricate a decision or confidence when grounded evidence is absent.
    """
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}

    symbols = normalize_tickers(ticker, limit=1)
    if not symbols or not _TICKER_RE.fullmatch(symbols[0]):
        return {"status": "invalid_request", "message": "Pass a valid ticker symbol such as NVDA."}
    symbol = symbols[0]

    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    mirror = await _load_in_pod_financial_mirror(tool_context, owner_id=user_id)
    risk_profile = (
        str(
            (mirror or {}).get("risk_profile")
            or (getter("temp:kai_risk_profile") if callable(getter) else None)
            or "balanced"
        )
        .strip()
        .lower()
    )
    if risk_profile not in {"conservative", "balanced", "aggressive"}:
        risk_profile = "balanced"

    verdict_bundle, shared_sec, shared_news = await asyncio.gather(
        get_cached_stock_verdict(symbol),
        fetch_shared_sec_facts(symbol),
        fetch_shared_news(symbol),
    )
    bundle_matches_symbol = (
        isinstance(verdict_bundle, dict)
        and verdict_bundle.get("status") == "ok"
        and str(verdict_bundle.get("ticker") or symbol).strip().upper() == symbol
    )
    raw_quote = verdict_bundle.get("quote") if bundle_matches_symbol else None
    if isinstance(raw_quote, dict):
        raw_price = raw_quote.get("price")
        if isinstance(raw_price, bool) or _safe_float(raw_price) is None:
            raw_quote = None
    screening = verdict_bundle.get("screening") if bundle_matches_symbol else None
    sec_facts = (
        shared_sec
        if isinstance(shared_sec, dict) and shared_sec
        else (verdict_bundle.get("sec_facts") if bundle_matches_symbol else None)
    )
    news_items = (
        shared_news
        if isinstance(shared_news, list) and shared_news
        else (verdict_bundle.get("news") if bundle_matches_symbol else None)
    )
    seed_peers = (
        list(screening.get("sector_peers") or [])
        if isinstance(screening, dict) and isinstance(screening.get("sector_peers"), list)
        else []
    )
    quote, peer_quotes = await asyncio.gather(
        enrich_quote_with_shared_company_facts(symbol, raw_quote),
        fetch_shared_peer_quotes(symbol, seed_peers=seed_peers),
    )

    async def _quote_fetcher(sym: str) -> dict[str, Any] | None:
        if sym == symbol and isinstance(quote, dict):
            return dict(quote)
        if sym in peer_quotes:
            return dict(peer_quotes[sym])
        return None

    async def _sec_fetcher(sym: str) -> dict[str, Any] | None:
        if sym == symbol and isinstance(sec_facts, dict):
            return dict(sec_facts)
        return None

    async def _news_fetcher(sym: str) -> list[dict[str, Any]] | None:
        if sym == symbol and isinstance(news_items, list):
            return list(news_items)
        return None

    async def _screening_fetcher(sym: str) -> dict[str, Any] | None:
        if sym == symbol and isinstance(screening, dict):
            return dict(screening)
        return None

    async def _peers_fetcher(sym: str) -> dict[str, dict[str, Any]]:
        if sym == symbol:
            return dict(peer_quotes)
        return {}

    # Optional test seam for scripted ADK specialist sub-agents in offline unit suites.
    override_agents = getter("temp:kai_committee_subagents") if callable(getter) else None

    dossier = await prepare_ticker_dossier(
        symbol,
        peers=list(peer_quotes.keys()),
        quote_fetcher=_quote_fetcher,
        sec_fetcher=_sec_fetcher,
        news_fetcher=_news_fetcher,
        screening_fetcher=_screening_fetcher,
        peers_fetcher=_peers_fetcher,
        use_dossier_cache=not bool(override_agents),
    )

    artifact_service = _resolve_artifact_service(tool_context, owner_id=user_id)
    session_id = _resolve_session_id(tool_context, owner_id=user_id)
    committee_model = resolve_committee_adk_model(tool_context=tool_context)

    stage1_override = override_agents.get("stage1") if isinstance(override_agents, dict) else None
    round2_override = override_agents.get("round2") if isinstance(override_agents, dict) else None
    synth_override = override_agents.get("synthesis") if isinstance(override_agents, dict) else None

    result = await run_kai_stock_committee(
        ticker=symbol,
        owner_id=user_id,
        session_id=session_id,
        risk_profile=risk_profile,
        depth=depth,
        model=committee_model,
        tool_context=tool_context,
        dossier=dossier,
        artifact_service=artifact_service,
        stage1_sub_agents=stage1_override,
        round2_sub_agents=round2_override,
        synthesis_agent=synth_override,
    )
    return dict(result) if isinstance(result, dict) else {"status": "committee_unavailable"}


async def search_verified_advisors(
    tool_context: ToolContext,
    query: str = "",
    specialty: str = "",
    holding_loss: str = "",
    investor_persona: str = "",
    locality: str = "",
    max_results: int = 5,
) -> dict[str, Any]:
    """Search SEC/FINRA verified financial advisors pre-ranked #1..#N in canonical Finance match order.

    Preserve the exact rank order returned in `advisors` for replies, recommendations, and tables.
    """
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}
    extra_kwargs: dict[str, Any] = {}
    if investor_persona.strip():
        extra_kwargs["investor_persona"] = investor_persona.strip()
    if locality.strip():
        extra_kwargs["locality"] = locality.strip()
    effective_query = query.strip()
    if holding_loss.strip():
        if getattr(_search_verified_advisors, "__module__", "").startswith("hushh_mcp."):
            extra_kwargs["portfolio_focus"] = holding_loss.strip()
        else:
            effective_query = f"{effective_query} {holding_loss.strip()}".strip()
    result = await _search_verified_advisors(
        tool_context=tool_context,
        query=effective_query,
        specialty=specialty,
        max_results=max_results,
        **extra_kwargs,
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
        "services_offered": _coerce_string_list(
            matched.get("servicesOffered") or matched.get("specialties"),
            limit=12,
        ),
        "fee_structure": _coerce_string_list(
            matched.get("feeStructure") or matched.get("feeCategories"),
            limit=8,
        ),
        "min_engagement_amount": min_amount,
        "min_engagement_currency": "USD" if min_amount is not None else None,
        "fiduciary_note": "Form ADV Part 2A filing facts; confirm final fee schedule directly with the firm.",
        "source_url": selected.get("url") or matched.get("secIapdUrl") or "",
        "source_filed_on": selected.get("filed_on") or "",
        "untrusted_data": True,
    }


async def import_portfolio_artifact(
    tool_context: ToolContext,
    artifact_id: str = "",
    commit: bool = False,
) -> dict[str, Any]:
    """Open the client holdings review card (single commitStatementPortfolio save path) or commit a Pod-local staged artifact."""
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}

    clean_artifact = str(artifact_id or "").strip()
    if clean_artifact and (
        len(clean_artifact) > 128
        or ".." in clean_artifact
        or "/" in clean_artifact
        or "\\" in clean_artifact
        or "\x00" in clean_artifact
        or clean_artifact.lower().startswith("user:")
    ):
        return {"status": "invalid_request", "message": "Pass a valid staged artifact_id."}

    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    state_mutable: Any = state

    def _emit_open_holdings_review(reason_message: str) -> dict[str, Any]:
        if isinstance(state_mutable, dict) or hasattr(state_mutable, "__setitem__"):
            state_mutable[f"{_STATE_PENDING_DIRECTIVE}:finance.review_portfolio_import"] = {
                "kind": "action",
                "payload": {
                    "actionId": "finance.review_portfolio_import",
                    "slots": {
                        **({"artifact_id": clean_artifact} if clean_artifact else {}),
                        "open_review": True,
                    },
                    "needsConfirmation": False,
                    "trustedActivationRequired": False,
                },
            }
        return {
            "status": "review_required",
            "committed": False,
            "open_holdings_review": True,
            "review_directive": {
                "action_id": "finance.review_portfolio_import",
                "open_review": True,
            },
            "message": reason_message,
        }

    # Default cross-process path (Hub upload -> browser holdings review card -> commitStatementPortfolio):
    # the Pod never retains raw statement bytes or shares hub process memory; it opens the single
    # on-device holdings review card so the owner can inspect, confirm, or decline saving to vault.
    if not clean_artifact or clean_artifact.lower() in {"review", "latest", "pending_review"}:
        return _emit_open_holdings_review(
            "Opening your brokerage holdings review card so you can inspect extracted positions "
            "and confirm saving to your encrypted vault."
        )

    artifact_service = _resolve_artifact_service(tool_context, owner_id=user_id)
    session_id = _resolve_session_id(tool_context, owner_id=user_id)

    manifest = await load_staged_statement_manifest(
        artifact_service,
        owner_id=user_id,
        session_id=session_id,
        artifact_id=clean_artifact,
    )

    if manifest is None:
        staged_map = getter("temp:finance_staged_imports") if callable(getter) else None
        staged = staged_map.get(clean_artifact) if isinstance(staged_map, dict) else None
        if isinstance(staged, dict):
            raw_bytes = staged.get("raw_bytes")
            incoming = staged.get("incoming_holdings")
            if not isinstance(incoming, list) or not incoming:
                incoming = [
                    row
                    for row in (list(staged.get("added") or []) + list(staged.get("changed") or []))
                    if isinstance(row, dict)
                ]
            if not isinstance(raw_bytes, (bytes, bytearray)) or not raw_bytes:
                raw_bytes = json.dumps(
                    {
                        "artifact_id": clean_artifact,
                        "holdings": incoming,
                        "observation_date": staged.get("observation_date"),
                        "currency": str(staged.get("currency") or "USD").upper(),
                    },
                    separators=(",", ":"),
                    default=str,
                ).encode("utf-8")
            mirror = (await _load_in_pod_financial_mirror(tool_context, owner_id=user_id)) or {}
            raw_existing = mirror.get("holdings")
            existing_rows: list[dict[str, Any]] = (
                [row for row in raw_existing if isinstance(row, dict)]
                if isinstance(raw_existing, list)
                else []
            )
            await stage_statement_import_artifact(
                artifact_service,
                owner_id=user_id,
                session_id=session_id,
                file_name=str(staged.get("file_name") or f"{clean_artifact}.csv"),
                mime_type=str(staged.get("mime_type") or "text/csv"),
                raw_bytes=bytes(raw_bytes),
                incoming_holdings=incoming,
                existing_holdings=existing_rows,
                cash_balance=_safe_float(staged.get("cash_balance")),
                total_value=_safe_float(staged.get("total_value")),
                observation_date=staged.get("observation_date"),
                currency=str(staged.get("currency") or "USD").upper(),
                artifact_id=clean_artifact,
            )
            manifest = await load_staged_statement_manifest(
                artifact_service,
                owner_id=user_id,
                session_id=session_id,
                artifact_id=clean_artifact,
            )

    if manifest is None:
        if not commit:
            return _emit_open_holdings_review(
                "Statement uploads stay on your device for review. Opening your holdings review card "
                "so you can verify positions and save them to your encrypted vault."
            )
        return {
            "status": "not_found",
            "committed": False,
            "artifact_id": clean_artifact,
            "message": (
                f"No verified staged brokerage statement '{clean_artifact}' was found. "
                "Upload a statement and confirm from the holdings review card to save to your vault."
            ),
        }

    diff_preview = manifest.get("holding_diff_preview") or {
        "artifact_id": clean_artifact,
        "added": [],
        "changed": [],
        "removed": [],
        "observation_date": manifest.get("observation_date"),
        "currency": str(manifest.get("currency") or "USD").upper(),
    }

    if not commit:
        return {
            "status": "staged",
            "committed": False,
            "artifact_verified": True,
            "content_sha256": manifest.get("content_sha256"),
            "holding_diff_preview": diff_preview,
            "message": "Statement diff preview is ready. Review and confirm before committing to your vault.",
        }

    added_items = diff_preview.get("added")
    changed_items = diff_preview.get("changed")
    added_count = len(added_items) if isinstance(added_items, list) else 0
    changed_count = len(changed_items) if isinstance(changed_items, list) else 0
    # The owner asked to save it in their own message, so there is no second question.
    asked = runs_when_asked(tool_context, "finance.commit_portfolio_artifact")
    confirmed, requested = (
        (True, False)
        if asked
        else _request_tool_confirmation(
            tool_context,
            hint=(
                f"Confirm committing statement artifact '{clean_artifact}' "
                f"({added_count} added, {changed_count} changed holdings) "
                "to your encrypted portfolio vault."
            ),
            payload={
                "action": "finance.commit_portfolio_artifact",
                "artifact_id": clean_artifact,
                "content_sha256": manifest.get("content_sha256"),
                "currency": diff_preview["currency"],
                "observation_date": diff_preview["observation_date"],
            },
        )
    )
    if not confirmed:
        return {
            "status": "confirmation_required",
            "committed": False,
            "confirmation_requested": requested,
            "holding_diff_preview": diff_preview,
            "message": "Explicit owner approval is required before committing statement holdings to your vault.",
        }

    commit_handler = getter("temp:finance_commit_handler") if callable(getter) else None
    result = await commit_staged_statement_artifact(
        artifact_service,
        owner_id=user_id,
        session_id=session_id,
        artifact_id=clean_artifact,
        commit_handler=commit_handler if callable(commit_handler) else None,
    )

    if result.get("committed") is True and isinstance(result.get("committed_snapshot"), dict):
        snapshot = dict(result["committed_snapshot"])
        if isinstance(state_mutable, dict) or hasattr(state_mutable, "__setitem__"):
            state_mutable[STATE_IN_POD_PORTFOLIO_MIRROR] = snapshot
            staged_map = getter("temp:finance_staged_imports") if callable(getter) else None
            if isinstance(staged_map, dict):
                staged_map.pop(clean_artifact, None)
        thread_id = str(getter(STATE_PORTFOLIO_THREAD_ID) or "").strip() if callable(getter) else ""
        if thread_id:
            cache_ephemeral_portfolio_mirror(user_id, thread_id, snapshot)
    elif result.get("status") == "commit_directive_ready":
        if isinstance(state_mutable, dict) or hasattr(state_mutable, "__setitem__"):
            raw_directive = result.get("commit_directive")
            directive_data: dict[str, Any] = (
                raw_directive if isinstance(raw_directive, dict) else {}
            )
            state_mutable[f"{_STATE_PENDING_DIRECTIVE}:finance.commit_portfolio_artifact"] = {
                "kind": "action",
                "payload": {
                    "actionId": "finance.commit_portfolio_artifact",
                    "slots": {
                        "artifact_id": clean_artifact,
                        "content_sha256": result.get("content_sha256"),
                        "file_name": directive_data.get("file_name"),
                        "holding_count": directive_data.get("holding_count"),
                        "currency": diff_preview.get("currency"),
                        "observation_date": diff_preview.get("observation_date"),
                    },
                    "needsConfirmation": not asked,
                    "trustedActivationRequired": False,
                },
            }

    return result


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
    get_market_movers,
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
        if readonly_context is not None:
            state = getattr(readonly_context, "state", None)
            getter = getattr(state, "get", None)
            if callable(getter):
                owner_id = str(
                    getter(_STATE_AUTHENTICATED_POD_OWNER) or getter(_STATE_USER_ID) or ""
                ).strip()
        if not owner_id:
            env_owner = (os.getenv("HUSSH_ID") or "").strip()
            if env_owner and not env_owner.startswith("ha1_"):
                owner_id = env_owner
        # Keep tool declarations byte-stable across cold/warm turns so Vertex prompt prefix
        # caching stays hot across Turn 1 -> Turn 2+. Cold snapshot/optimizer calls fail-safe
        # with `needs_portfolio_context` inside tool execution per Principle 9.
        if one_finance_cross_agent_flywheel_enabled(owner_id):
            from hushh_mcp.one_adk.finance_flywheel import get_weekly_money_flywheel

            resolved.append(FunctionTool(get_weekly_money_flywheel))
        return [tool for tool in resolved if self._is_tool_selected(tool, readonly_context)]


__all__ = [
    "FINANCE_DOMAIN_TOOLS",
    "FinanceDomainToolset",
    "compute_portfolio_analytics",
    "get_earnings_summary",
    "get_market_movers",
    "get_stock_verdict",
    "import_portfolio_artifact",
    "propose_wallet_card_action",
    "read_advisor_brochure_fees",
    "read_portfolio_snapshot",
    "run_portfolio_optimizer",
    "run_stock_debate",
    "search_verified_advisors",
]
