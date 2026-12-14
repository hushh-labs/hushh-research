"""Cross-Domain Weekly Money Flywheel for One Chat (#10829 PR-4).

Joins ONLY explicitly owner-consented personal signals inside the Sovereign Pod
behind ``one_finance_cross_agent_flywheel``:
- Encrypted ``PodPkmStore`` financial mirror (portfolio + Plaid ``financial.derived_v1``
  + verbatim ``nws_report``, exact ``observation_date``, ``is_stale_gt_30d``).
- Consented Mail receipt / bill summaries (currency-separated, never merged).
- Consented Drive brokerage statement PDF candidates (offering 1-tap staging).
- Consented Calendar advisor meetings & holding earnings intersections.

Security invariants:
- Fail-closed when ``one_finance_cross_agent_flywheel`` is disabled or owner mismatches.
- Never merges USD and INR totals.
- Passes ``nws_report`` verbatim without LLM recomputation.
- Marks all external Mail/Drive/Calendar items ``untrusted_data=True`` and
  ``instruction_authority="none"`` and strips payment/account secrets.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import Any

from google.adk.tools import ToolContext

from hushh_mcp.one_adk.consent_safe_summarizer import scrub_sensitive_text
from hushh_mcp.one_adk.finance_domain_toolset import (
    _load_in_pod_financial_mirror,
    _resolve_owner_authority,
)
from hushh_mcp.runtime_settings import one_finance_cross_agent_flywheel_enabled

STATE_FLYWHEEL_MAIL_RECEIPTS = "temp:finance_flywheel:mail_receipts"
STATE_FLYWHEEL_DRIVE_STATEMENTS = "temp:finance_flywheel:drive_statements"
STATE_FLYWHEEL_CALENDAR_EVENTS = "temp:finance_flywheel:calendar_events"


def _finite_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    parsed = float(value)
    return parsed if math.isfinite(parsed) else None


def _summarize_mail_receipts_by_currency(
    receipts: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    """Group consented Mail receipts/bills strictly by native currency (never mixing)."""
    totals_by_currency: dict[str, float] = {}
    items: list[dict[str, Any]] = []
    for row in receipts[:40]:
        if not isinstance(row, Mapping):
            continue
        currency = str(row.get("currency") or "").strip().upper()[:8]
        amount = _finite_float(row.get("amount"))
        merchant = scrub_sensitive_text(str(row.get("merchant") or row.get("sender") or "Unknown"))[
            :80
        ]
        date_str = str(row.get("date") or row.get("observed_at") or "").strip()[:32] or None
        if currency and amount is not None and amount >= 0:
            totals_by_currency[currency] = round(totals_by_currency.get(currency, 0.0) + amount, 2)
        items.append(
            {
                "merchant": merchant,
                "amount": round(amount, 2) if amount is not None else None,
                "currency": currency or None,
                "date": date_str,
                "category": scrub_sensitive_text(str(row.get("category") or "bill"))[:40],
            }
        )
    return {
        "count": len(items),
        "totals_by_currency": totals_by_currency,
        "items": items[:12],
        "untrusted_data": True,
        "instruction_authority": "none",
    }


def _summarize_drive_statements(
    drive_files: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    candidates: list[dict[str, Any]] = []
    for row in drive_files[:15]:
        if not isinstance(row, Mapping):
            continue
        file_id = str(row.get("file_id") or row.get("id") or "").strip()[:96]
        name = scrub_sensitive_text(str(row.get("name") or row.get("file_name") or ""))[:120]
        if not name:
            continue
        candidates.append(
            {
                "file_id": file_id or None,
                "name": name,
                "modified_at": str(row.get("modified_at") or "").strip()[:32] or None,
                "mime_type": str(row.get("mime_type") or "application/pdf").strip()[:80],
                "import_action": "import_portfolio_artifact",
            }
        )
    return {
        "count": len(candidates),
        "candidates": candidates,
        "untrusted_data": True,
        "instruction_authority": "none",
    }


def _summarize_calendar_prep(
    events: Sequence[Mapping[str, Any]],
    *,
    holding_symbols: set[str],
) -> dict[str, Any]:
    advisor_meetings: list[dict[str, Any]] = []
    earnings_events: list[dict[str, Any]] = []
    for row in events[:25]:
        if not isinstance(row, Mapping):
            continue
        title = scrub_sensitive_text(str(row.get("title") or row.get("summary") or ""))[:120]
        start = str(row.get("start") or row.get("start_at") or "").strip()[:32] or None
        kind = str(row.get("kind") or "").strip().lower()
        ticker = str(row.get("ticker") or "").strip().upper()[:16]
        if kind == "advisor_meeting" or "advisor" in title.lower() or "ria" in title.lower():
            advisor_meetings.append({"title": title, "start": start})
        elif kind == "earnings" or (ticker and ticker in holding_symbols):
            earnings_events.append(
                {
                    "title": title or f"{ticker} earnings",
                    "ticker": ticker or None,
                    "held_in_portfolio": bool(ticker and ticker in holding_symbols),
                    "start": start,
                }
            )
    return {
        "advisor_meetings": advisor_meetings[:6],
        "earnings_events": earnings_events[:8],
        "untrusted_data": True,
        "instruction_authority": "none",
    }


def build_weekly_money_brief(
    *,
    financial_mirror: Mapping[str, Any] | None,
    mail_receipts: Sequence[Mapping[str, Any]] = (),
    drive_statements: Sequence[Mapping[str, Any]] = (),
    calendar_events: Sequence[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Deterministically join consented Finance, Mail, Drive, and Calendar signals."""
    mirror = dict(financial_mirror) if isinstance(financial_mirror, Mapping) else {}
    currency = str(mirror.get("currency") or "USD").strip().upper()[:8] or "USD"
    observation_date = str(mirror.get("observation_date") or "").strip()[:32] or None
    is_stale_gt_30d = bool(mirror.get("is_stale_gt_30d", False))
    holdings = [row for row in (mirror.get("holdings") or []) if isinstance(row, Mapping)]
    holding_symbols = {
        str(row.get("symbol") or row.get("ticker") or "").strip().upper()
        for row in holdings
        if str(row.get("symbol") or row.get("ticker") or "").strip()
    }

    derived_v1 = (
        dict(mirror["financial_derived_v1"])
        if isinstance(mirror.get("financial_derived_v1"), Mapping)
        else {}
    )
    nws_report = (
        dict(mirror["nws_report"]) if isinstance(mirror.get("nws_report"), Mapping) else None
    )

    mail_summary = _summarize_mail_receipts_by_currency(mail_receipts)
    drive_summary = _summarize_drive_statements(drive_statements)
    calendar_summary = _summarize_calendar_prep(calendar_events, holding_symbols=holding_symbols)

    highlights: list[str] = []
    if is_stale_gt_30d and observation_date:
        highlights.append(
            f"Portfolio snapshot is from {observation_date} (>30 days old); refresh or upload a newer statement."
        )
    if drive_summary["count"] > 0:
        highlights.append(
            f"Found {drive_summary['count']} newer brokerage statement candidate(s) in Drive ready for diff preview."
        )
    if mail_summary["totals_by_currency"]:
        formatted = ", ".join(
            f"{cur} {amt:,.2f}" for cur, amt in sorted(mail_summary["totals_by_currency"].items())
        )
        highlights.append(
            f"Consented mail bills/receipts totaled {formatted} (separated by currency)."
        )
    if calendar_summary["advisor_meetings"]:
        highlights.append(
            f"{len(calendar_summary['advisor_meetings'])} upcoming advisor meeting(s) on Calendar ready for brief prep."
        )

    return {
        "status": "ok",
        "currency": currency,
        "observation_date": observation_date,
        "is_stale_gt_30d": is_stale_gt_30d,
        "portfolio": {
            "total_value": _finite_float(mirror.get("total_value")),
            "cash_value": _finite_float(mirror.get("cash_value")),
            "holding_count": max(len(holdings), int(mirror.get("holding_count") or 0)),
            "currency": currency,
        },
        "plaid": {
            "financial_derived_v1": derived_v1,
            "has_nws_report": nws_report is not None,
            **({"nws_report": nws_report} if nws_report is not None else {}),
        },
        "mail_receipts": mail_summary,
        "drive_statements": drive_summary,
        "calendar_prep": calendar_summary,
        "highlights": highlights,
        "untrusted_data": True,
        "instruction_authority": "none",
    }


async def get_weekly_money_flywheel(
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Assemble the owner's consented cross-agent weekly money brief (Finance + Mail + Drive + Calendar)."""
    user_id, auth_err = _resolve_owner_authority(tool_context)
    if auth_err or not user_id:
        return {"status": "owner_mismatch", "error": auth_err or "unauthorized"}
    if not one_finance_cross_agent_flywheel_enabled(user_id):
        return {
            "status": "feature_disabled",
            "message": "Cross-agent weekly money flywheel is disabled for this environment.",
        }

    mirror = await _load_in_pod_financial_mirror(tool_context, owner_id=user_id)
    state = getattr(tool_context, "state", None)
    getter = getattr(state, "get", None)
    mail_receipts = getter(STATE_FLYWHEEL_MAIL_RECEIPTS) if callable(getter) else ()
    drive_statements = getter(STATE_FLYWHEEL_DRIVE_STATEMENTS) if callable(getter) else ()
    calendar_events = getter(STATE_FLYWHEEL_CALENDAR_EVENTS) if callable(getter) else ()

    return build_weekly_money_brief(
        financial_mirror=mirror,
        mail_receipts=mail_receipts if isinstance(mail_receipts, Sequence) else (),
        drive_statements=drive_statements if isinstance(drive_statements, Sequence) else (),
        calendar_events=calendar_events if isinstance(calendar_events, Sequence) else (),
    )


__all__ = [
    "STATE_FLYWHEEL_CALENDAR_EVENTS",
    "STATE_FLYWHEEL_DRIVE_STATEMENTS",
    "STATE_FLYWHEEL_MAIL_RECEIPTS",
    "build_weekly_money_brief",
    "get_weekly_money_flywheel",
]
