# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Pod-scoped ADK BaseToolset for owner Earnings, Request Pricing, and Payouts.

Reads strictly through the Hub's signed, sealed ``earnings`` owner feed in
Private Pod mode. Pricing changes are confirmation-gated inline proposals with
typed client directives and never mutate tariffs silently.
"""

from __future__ import annotations

import asyncio
import math
import secrets
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Protocol

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset
from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.runtime_settings import pod_mode

MAX_REQUEST_PRICE_USD = 10_000.0


class EarningsReadPort(Protocol):
    """Owner-scoped read boundary for earnings summary, pricing rules, and payout history."""

    async def read_earnings(self, owner_id: str) -> dict[str, Any]: ...


class OwnerFeedEarningsPort:
    """EarningsReadPort backed by the Hub's signed, sealed 'earnings' owner feed."""

    def __init__(self, client: Any = None) -> None:
        self._client = client

    def _resolve_client(self) -> Any:
        if self._client is None:
            from hushh_mcp.services.pod_owner_feed_client import owner_feed_client

            resolved = owner_feed_client()
        elif callable(self._client) and not hasattr(self._client, "read"):
            resolved = self._client()
        else:
            resolved = self._client
        if resolved is None:
            raise RuntimeError("Earnings owner feed client is unavailable.")
        return resolved

    async def read_earnings(self, owner_id: str) -> dict[str, Any]:
        clean_owner = str(owner_id or "").strip()
        if not clean_owner:
            raise PermissionError("Earnings owner is required.")
        client = self._resolve_client()
        projection = await asyncio.to_thread(client.read, "earnings", clean_owner)
        if not isinstance(projection, dict):
            raise RuntimeError("Earnings owner feed projection is invalid.")
        return projection


_earnings_port: ContextVar[EarningsReadPort | None] = ContextVar("pod_earnings_port", default=None)


@contextmanager
def pod_earnings_scope(*, earnings_port: EarningsReadPort | None = None):
    """Bind a request-scoped EarningsReadPort for one pod turn."""
    token = _earnings_port.set(earnings_port)
    try:
        yield
    finally:
        _earnings_port.reset(token)


def _clean_text(value: object, *, limit: int) -> str:
    text = " ".join(str(value or "").split()).strip()
    return "".join(ch for ch in text if ch.isprintable())[:limit].strip()


def _format_usd(cents: int) -> str:
    sign = "-" if cents < 0 else ""
    return f"{sign}${abs(cents) / 100:,.2f}"


def _admit_owner(tool_context: ToolContext) -> tuple[str | None, dict[str, Any] | None]:
    state = getattr(tool_context, "state", None)
    if state is None:
        return None, {
            "status": "blocked",
            "code": "EARNINGS_AUTH_REQUIRED",
            "message": "Earnings and pricing tools require an authenticated chat session.",
        }
    if state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return None, {
            "status": "blocked",
            "code": "EARNINGS_TYPED_ONLY",
            "message": "Earnings and pricing tools are available only in typed chat.",
        }
    owner = str(state.get(STATE_USER_ID) or "").strip()
    if not owner or owner.startswith("anonymous:"):
        return None, {
            "status": "blocked",
            "code": "EARNINGS_OWNER_REQUIRED",
            "message": "Sign in as the owner to review earnings or update request pricing.",
        }
    ctx_user = getattr(tool_context, "user_id", None)
    if ctx_user is not None and str(ctx_user) != owner:
        return None, {
            "status": "blocked",
            "code": "EARNINGS_OWNER_MISMATCH",
            "message": "Owner mismatch for Earnings request.",
        }
    return owner, None


async def _load_earnings_state(owner_id: str) -> dict[str, Any]:
    port = _earnings_port.get()
    if port is not None:
        return await port.read_earnings(owner_id)
    if pod_mode():
        return await OwnerFeedEarningsPort().read_earnings(owner_id)
    from hushh_mcp.services.pod_data_door import _read_earnings, project_earnings_state

    return dict(project_earnings_state(await _read_earnings(owner_id)))


async def get_my_earnings_summary(tool_context: ToolContext) -> dict[str, Any]:
    """Read the owner's recorded earnings balances, payout readiness, and separate research estimate."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "EARNINGS_AUTH_REQUIRED"}
    try:
        state = await _load_earnings_state(owner)
    except Exception:  # noqa: BLE001
        return {
            "status": "unavailable",
            "code": "EARNINGS_UNAVAILABLE",
            "message": "Your earnings summary is temporarily unavailable right now. Please try again in a moment.",
        }
    summary = dict(state.get("summary") or {})
    pending = int(summary.get("pendingCents") or 0)
    withdrawable = int(summary.get("withdrawableCents") or 0)
    withdrawing = int(summary.get("withdrawingCents") or 0)
    debt = int(summary.get("debtCents") or 0)
    currency = str(summary.get("currency") or "USD").upper()
    return {
        "status": "ok",
        "currency": currency,
        "pending_cents": pending,
        "pending_formatted": _format_usd(pending),
        "withdrawable_cents": withdrawable,
        "withdrawable_formatted": _format_usd(withdrawable),
        "withdrawing_cents": withdrawing,
        "withdrawing_formatted": _format_usd(withdrawing),
        "debt_cents": debt,
        "debt_formatted": _format_usd(debt),
        "payouts_enabled": bool(summary.get("payoutsEnabled")),
        "seller_status": str(summary.get("sellerStatus") or "not_onboarded"),
        "platform_status": str(summary.get("platformStatus") or "disabled"),
        "can_set_paid_tariff": bool(summary.get("canSetPaidTariff")),
        "can_set_free_tariff": bool(summary.get("canSetFreeTariff", True)),
        "review_href": str(summary.get("reviewHref") or "/one/profile/account"),
        "research_estimate": summary.get("estimate"),
    }


async def get_my_request_pricing(tool_context: ToolContext) -> dict[str, Any]:
    """List the owner's current per-scope request pricing rules and paid/free tariff capabilities."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "EARNINGS_AUTH_REQUIRED"}
    try:
        state = await _load_earnings_state(owner)
    except Exception:  # noqa: BLE001
        return {
            "status": "unavailable",
            "code": "EARNINGS_UNAVAILABLE",
            "message": "Your request pricing rules are temporarily unavailable right now.",
        }
    summary = dict(state.get("summary") or {})
    rules: list[dict[str, Any]] = []
    for row in state.get("pricing") or []:
        if not isinstance(row, dict):
            continue
        cents = int(row.get("priceCents") or 0)
        rules.append(
            {
                "scope_handle": row.get("scopeHandle"),
                "machine_scope": row.get("machineScope"),
                "label": row.get("label") or row.get("machineScope") or row.get("scopeHandle"),
                "price_cents": cents,
                "price_usd": round(cents / 100, 2),
                "price_formatted": "Free" if cents == 0 else _format_usd(cents),
                "currency": str(row.get("currency") or "USD").upper(),
                "base_duration_seconds": int(row.get("baseDurationSeconds") or 86400),
                "tariff_revision": int(row.get("tariffRevision") or 1),
            }
        )
    return {
        "status": "ok",
        "count": len(rules),
        "pricing_rules": rules,
        "can_set_paid_tariff": bool(summary.get("canSetPaidTariff")),
        "can_set_free_tariff": bool(summary.get("canSetFreeTariff", True)),
        "seller_status": str(summary.get("sellerStatus") or "not_onboarded"),
        "review_href": str(summary.get("reviewHref") or "/one/profile/account"),
    }


async def list_my_payout_history(
    tool_context: ToolContext,
    limit: int = 10,
) -> dict[str, Any]:
    """List recent payout, withdrawal, and commercial settlement history for the owner."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "EARNINGS_AUTH_REQUIRED"}
    bounded_limit = max(1, min(int(limit or 10), 50))
    try:
        state = await _load_earnings_state(owner)
    except Exception:  # noqa: BLE001
        return {
            "status": "unavailable",
            "code": "EARNINGS_UNAVAILABLE",
            "message": "Your payout history is temporarily unavailable right now.",
        }
    rows = [r for r in (state.get("payoutHistory") or []) if isinstance(r, dict)][:bounded_limit]
    items = [
        {
            "id": row.get("id"),
            "kind": row.get("kind"),
            "status": row.get("status"),
            "amount_cents": int(row.get("amountCents") or 0),
            "amount_formatted": _format_usd(int(row.get("amountCents") or 0)),
            "gross_cents": int(row.get("grossCents") or 0),
            "currency": str(row.get("currency") or "USD").upper(),
            "direction": row.get("direction"),
            "created_at": row.get("createdAt"),
            "scope_label": row.get("scopeLabel"),
            "counterpart_label": row.get("counterpartLabel"),
        }
        for row in rows
    ]
    return {
        "status": "ok",
        "count": len(items),
        "payouts": items,
        "message": (
            "No payouts or settlements recorded yet."
            if not items
            else f"Found {len(items)} recorded payout or settlement item(s)."
        ),
    }


async def propose_request_pricing_update(
    scope_key: str,
    price_usd: float,
    tool_context: ToolContext,
    rationale: str = "",
) -> dict[str, Any]:
    """Stage a confirmation-gated proposal to update the owner's request pricing for one scope.

    Never changes pricing silently; requires explicit owner confirmation in the card.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "EARNINGS_AUTH_REQUIRED"}
    clean_scope = _clean_text(scope_key, limit=256)
    if not clean_scope:
        return {
            "status": "invalid_argument",
            "code": "PRICING_SCOPE_REQUIRED",
            "message": "Provide the scope key or name whose request pricing you want to update.",
        }
    if (
        isinstance(price_usd, bool)
        or not isinstance(price_usd, (int, float))
        or not math.isfinite(float(price_usd))
        or float(price_usd) < 0.0
        or float(price_usd) > MAX_REQUEST_PRICE_USD
    ):
        return {
            "status": "invalid_argument",
            "code": "PRICING_AMOUNT_INVALID",
            "message": f"Provide price_usd between $0.00 and ${MAX_REQUEST_PRICE_USD:,.2f}.",
        }

    price_cents = round(float(price_usd) * 100)
    clean_rationale = _clean_text(rationale, limit=300)

    previous_cents: int | None = None
    resolved_handle: str | None = None
    resolved_machine_scope: str | None = None
    can_set_paid = True
    try:
        state = await _load_earnings_state(owner)
        summary = state.get("summary") or {}
        can_set_paid = bool(summary.get("canSetPaidTariff", True))
        needle = clean_scope.lower()
        for row in state.get("pricing") or []:
            if not isinstance(row, dict):
                continue
            handle = str(row.get("scopeHandle") or "")
            mscope = str(row.get("machineScope") or "")
            label = str(row.get("label") or "")
            if needle in {handle.lower(), mscope.lower(), label.lower()} or (
                label and needle in label.lower()
            ):
                previous_cents = int(row.get("priceCents") or 0)
                resolved_handle = handle or None
                resolved_machine_scope = mscope or None
                break
    except Exception:  # noqa: BLE001
        pass

    onboarding_required = price_cents > 0 and not can_set_paid
    proposal_id = f"price_upd_{secrets.token_hex(10)}"
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "earnings.update_request_pricing",
            "type": "earnings.pricing_confirm",
            "proposalId": proposal_id,
            "scopeKey": clean_scope,
            "scopeHandle": resolved_handle,
            "machineScope": resolved_machine_scope,
            "previousPriceCents": previous_cents,
            "priceCents": price_cents,
            "priceUsd": round(price_cents / 100, 2),
            "currency": "USD",
            "rationale": clean_rationale,
            "sellerOnboardingRequired": onboarding_required,
            "needsConfirmation": True,
            "confirmLabel": "Confirm request pricing",
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:pricing_update"] = directive
    return {
        "status": "confirmation_required",
        "type": "earnings.pricing_proposal",
        "proposal_id": proposal_id,
        "scope_key": clean_scope,
        "scope_handle": resolved_handle,
        "machine_scope": resolved_machine_scope,
        "previous_price_cents": previous_cents,
        "previous_price_formatted": (
            ("Free" if previous_cents == 0 else _format_usd(previous_cents))
            if previous_cents is not None
            else None
        ),
        "new_price_cents": price_cents,
        "new_price_usd": round(price_cents / 100, 2),
        "new_price_formatted": "Free" if price_cents == 0 else _format_usd(price_cents),
        "rationale": clean_rationale,
        "seller_onboarding_required": onboarding_required,
        "applied": False,
        "confirm_label": "Confirm request pricing",
        "directive": directive,
        "message": (
            f"Ready to set request pricing for '{clean_scope}' to "
            f"{'Free' if price_cents == 0 else _format_usd(price_cents)} USD. "
            + (
                "Complete payout onboarding first before activating paid tariffs. "
                if onboarding_required
                else ""
            )
            + "Nothing changes until you confirm."
        ),
    }


EARNINGS_TOOLS: tuple[Any, ...] = (
    get_my_earnings_summary,
    get_my_request_pricing,
    list_my_payout_history,
    propose_request_pricing_update,
)


class EarningsToolset(BaseToolset):
    """Pod-scoped ADK BaseToolset exposing owner Earnings, Pricing, and Payout tools."""

    name: str = "earnings_and_pricing"

    def __init__(self) -> None:
        super().__init__()
        self._tools: tuple[BaseTool, ...] = tuple(FunctionTool(fn) for fn in EARNINGS_TOOLS)
        self.declared_tools: tuple[BaseTool, ...] = self._tools
        self.declared_names: tuple[str, ...] = tuple(tool.name for tool in self._tools)

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        if not pod_mode():
            return []
        if readonly_context is None:
            return list(self._tools)
        state = getattr(readonly_context, "state", None)
        getter = getattr(state, "get", None)
        if callable(getter):
            surface = getter(STATE_EXECUTION_SURFACE)
            if surface is not None and surface != "typed_chat":
                return []
        return list(self._tools)


__all__ = [
    "EARNINGS_TOOLS",
    "EarningsReadPort",
    "EarningsToolset",
    "MAX_REQUEST_PRICE_USD",
    "OwnerFeedEarningsPort",
    "get_my_earnings_summary",
    "get_my_request_pricing",
    "list_my_payout_history",
    "pod_earnings_scope",
    "propose_request_pricing_update",
]
