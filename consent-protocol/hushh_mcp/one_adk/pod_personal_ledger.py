# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Zero-migration encrypted Personal Ledger for Agent One (savings, bills, and orders).

Persists owner-scoped savings entries, managed bill rules with deterministic >20%
spike anomaly detection, and restaurant/grocery/occasion order memory inside the
pod's encrypted hash-chained ``PodCommitLog`` with sealed incremental checkpoints
(``pod_fold_checkpoint.PERSONAL_LEDGER_KEY``), and gracefully falls back to
owner-isolated in-memory state in unit tests or non-pod environments.
"""

from __future__ import annotations

import asyncio
import copy
import math
import secrets
import time
from collections.abc import Awaitable, Callable
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Literal, Protocol
from weakref import WeakKeyDictionary

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset
from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.connector_chat_tools import prepare_bill_payment
from hushh_mcp.one_adk.core_files_tools import contains_secret_span
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.pod_log_replay import PodLogCursor

POD_PERSONAL_LEDGER_EVENT_KIND = "pod_personal_ledger_v1"
ONE_SUBSCRIPTION_MONTHLY_USD = 10.0
BILL_ANOMALY_THRESHOLD_PCT = 20.0

SavingsCategory = Literal["duplicate_cut", "penalty_avoided", "leakage_stopped"]
BillFrequency = Literal["monthly", "quarterly", "annual"]
OrderPreferenceKind = Literal["restaurant", "grocery", "occasion", "order"]

_VALID_SAVINGS_CATEGORIES: frozenset[str] = frozenset(
    {"duplicate_cut", "penalty_avoided", "leakage_stopped"}
)
_VALID_BILL_FREQUENCIES: frozenset[str] = frozenset({"monthly", "quarterly", "annual"})
_VALID_ORDER_KINDS: frozenset[str] = frozenset({"restaurant", "grocery", "occasion", "order"})
_MONTHLY_DIVISORS: dict[str, float] = {
    "monthly": 1.0,
    "quarterly": 3.0,
    "annual": 12.0,
}

_MAX_TEXT_CHARS = 300
_MAX_MERCHANT_CHARS = 120
_MAX_ITEMS_PER_PREFERENCE = 40
_MAX_SAVINGS_ENTRIES = 1_000
_MAX_BILL_RULES = 500
_MAX_ORDER_PREFERENCES = 1_000

CHECKPOINT_INTERVAL = 64
_CHECKPOINT_MAX_BYTES = 2 * 1024 * 1024


def _empty_ledger_state() -> dict[str, Any]:
    return {
        "savings": [],
        "bill_rules": {},
        "order_preferences": [],
    }


def _merchant_key(merchant: str) -> str:
    return " ".join(str(merchant or "").strip().lower().split())


def _clean_text(raw: Any, *, max_len: int = _MAX_TEXT_CHARS) -> str:
    return " ".join(str(raw or "").split()).strip()[:max_len]


def _today_utc_iso() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def _valid_date_iso(raw: str) -> str:
    cleaned = _clean_text(raw, max_len=32)
    if not cleaned:
        return ""
    if len(cleaned) >= 10:
        candidate = cleaned[:10]
        try:
            datetime.strptime(candidate, "%Y-%m-%d")
            return candidate
        except ValueError:
            pass
    return cleaned


def _compute_bill_anomaly(
    *,
    amount_usd: float,
    previous_amount_usd: float | None,
) -> tuple[float, bool]:
    """Deterministic >20% spike anomaly detector using integer cents to avoid float drift."""
    if previous_amount_usd is None or previous_amount_usd <= 0:
        return 0.0, False
    current_cents = round(amount_usd * 100)
    prev_cents = round(previous_amount_usd * 100)
    if prev_cents <= 0:
        return 0.0, False
    pct = round(((current_cents - prev_cents) / prev_cents) * 100.0, 2)
    # Strictly greater than 20%: current_cents * 100 > prev_cents * 120
    is_anomaly = current_cents * 100 > prev_cents * 120
    return pct, is_anomaly


def _sanitize_order_items(raw_items: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_items, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw_items[:_MAX_ITEMS_PER_PREFERENCE]:
        if isinstance(item, str):
            name = _clean_text(item, max_len=140)
            if name and not contains_secret_span(name):
                out.append({"name": name, "quantity": 1})
        elif isinstance(item, dict):
            name = _clean_text(item.get("name") or item.get("item") or "", max_len=140)
            if not name or contains_secret_span(name):
                continue
            entry: dict[str, Any] = {"name": name}
            raw_qty = item.get("quantity", 1)
            try:
                qty = int(raw_qty)
                if qty < 1 or qty > 999:
                    qty = 1
            except (TypeError, ValueError):
                qty = 1
            entry["quantity"] = qty
            raw_price = item.get("price_usd")
            if raw_price is not None:
                try:
                    price = float(raw_price)
                    if math.isfinite(price) and 0 <= price <= 100_000:
                        entry["price_usd"] = round(price, 2)
                except (TypeError, ValueError):
                    pass
            raw_notes = _clean_text(item.get("notes") or "", max_len=160)
            if raw_notes and not contains_secret_span(raw_notes):
                entry["notes"] = raw_notes
            out.append(entry)
    return out


def _apply_ledger_event(state: dict[str, Any], payload: dict[str, Any]) -> None:
    """Apply a single validated personal ledger event onto mutable owner state."""
    op = payload.get("op")
    if op == "record_savings":
        entry = payload.get("entry")
        if not isinstance(entry, dict):
            return
        savings = state.setdefault("savings", [])
        if len(savings) >= _MAX_SAVINGS_ENTRIES:
            del savings[0]
        savings.append(copy.deepcopy(entry))
        return

    if op == "upsert_bill_rule":
        rule = payload.get("rule")
        if not isinstance(rule, dict):
            return
        key = _merchant_key(str(rule.get("merchant_key") or rule.get("merchant") or ""))
        if not key:
            return
        rules = state.setdefault("bill_rules", {})
        if key not in rules and len(rules) >= _MAX_BILL_RULES:
            return
        rules[key] = copy.deepcopy(rule)
        return

    if op == "record_order_preference":
        pref = payload.get("preference")
        if not isinstance(pref, dict):
            return
        prefs = state.setdefault("order_preferences", [])
        if len(prefs) >= _MAX_ORDER_PREFERENCES:
            del prefs[0]
        prefs.append(copy.deepcopy(pref))


def _decode_checkpoint(state: Any, _cursor: PodLogCursor) -> dict[str, Any]:
    """Strict checkpoint decoder: any malformed shape triggers a full verified log fold."""
    if not isinstance(state, dict):
        raise ValueError("personal ledger state must be a dict")
    if set(state.keys()) != {"savings", "bill_rules", "order_preferences"}:
        raise ValueError("personal ledger checkpoint keys invalid")
    if (
        not isinstance(state["savings"], list)
        or not isinstance(state["bill_rules"], dict)
        or not isinstance(state["order_preferences"], list)
    ):
        raise ValueError("personal ledger checkpoint field types invalid")
    return copy.deepcopy(state)


class PodPersonalLedgerPort(Protocol):
    """Owner-scoped storage boundary for the encrypted Personal Ledger inside a pod."""

    async def read_state(self, owner_id: str) -> dict[str, Any]: ...

    async def append_event(
        self, owner_id: str, op: str, data: dict[str, Any]
    ) -> dict[str, Any]: ...


_personal_ledger_port: ContextVar[PodPersonalLedgerPort | None] = ContextVar(
    "pod_personal_ledger_port", default=None
)


@contextmanager
def pod_personal_ledger_scope(port: PodPersonalLedgerPort | None):
    """Bind a request-scoped encrypted Personal Ledger port for a single pod turn."""
    token = _personal_ledger_port.set(port)
    try:
        yield
    finally:
        _personal_ledger_port.reset(token)


def active_personal_ledger_port() -> PodPersonalLedgerPort | None:
    return _personal_ledger_port.get()


_ledger_snapshots: WeakKeyDictionary[Any, tuple[str, PodLogCursor, bytes]] = WeakKeyDictionary()


@dataclass
class _CheckpointSlot:
    owner: str
    generation: Any
    saved_seq: int


_ledger_checkpoints: WeakKeyDictionary[Any, _CheckpointSlot] = WeakKeyDictionary()

# Graceful owner-isolated in-memory fallback for unit tests and non-pod runtimes.
_FALLBACK_LEDGER_STATE: dict[str, dict[str, Any]] = {}


def clear_personal_ledger_state(owner_id: str | None = None) -> None:
    """Reset in-memory fallback ledger state (used in tests or owner teardown)."""
    if owner_id is None:
        _FALLBACK_LEDGER_STATE.clear()
        return
    _FALLBACK_LEDGER_STATE.pop(owner_id, None)


class PodCommitLogPersonalLedgerStore:
    """PodPersonalLedgerPort persisted to the pod's encrypted hash-chained commit log."""

    def __init__(
        self,
        log: Any,
        require_access: Callable[[], Awaitable[None]] | None = None,
    ) -> None:
        self._log = log
        self._require_access = require_access
        self._lock = asyncio.Lock()
        self._states: dict[str, dict[str, Any]] = {}

    async def _admit(self) -> None:
        if self._require_access is not None:
            await self._require_access()
        await self._log.require_open()

    async def _load_checkpoint(self, owner: str) -> tuple[str, PodLogCursor, bytes] | None:
        hushh_id = getattr(self._log, "_owner_id", None)
        store = getattr(self._log, "_store", None)
        if not hushh_id or not callable(getattr(store, "put_if_generation", None)):
            return None
        loaded = await pod_fold_checkpoint.load(
            self._log,
            key=pod_fold_checkpoint.PERSONAL_LEDGER_KEY,
            owner=owner,
            hushh_id=hushh_id,
            max_bytes=_CHECKPOINT_MAX_BYTES,
            decode=_decode_checkpoint,
        )
        _ledger_checkpoints[self._log] = _CheckpointSlot(
            owner, loaded.generation, loaded.cursor.seq if loaded.cursor else 0
        )
        if loaded.cursor is None:
            return None
        return owner, loaded.cursor, self._log._seal(loaded.state)

    async def _save_checkpoint(
        self, owner: str, cursor: PodLogCursor, state: dict[str, Any]
    ) -> None:
        slot = _ledger_checkpoints.get(self._log)
        if (
            slot is None
            or slot.owner != owner
            or slot.generation is None
            or (slot.saved_seq and cursor.seq - slot.saved_seq < CHECKPOINT_INTERVAL)
        ):
            return
        generation, slot.generation = slot.generation, None
        written = await pod_fold_checkpoint.save(
            self._log,
            key=pod_fold_checkpoint.PERSONAL_LEDGER_KEY,
            owner=owner,
            hushh_id=self._log._owner_id,
            cursor=cursor,
            state=state,
            generation=generation,
            max_bytes=_CHECKPOINT_MAX_BYTES,
        )
        if written is not None:
            slot.generation, slot.saved_seq = written, cursor.seq

    async def _sync_locked(self, owner: str) -> dict[str, Any]:
        snapshot = _ledger_snapshots.get(self._log)
        if snapshot is not None and snapshot[0] != owner:
            snapshot = None
        if snapshot is None:
            snapshot = await self._load_checkpoint(owner)
        anchor = snapshot[1] if snapshot else None
        matching, cursor = await pod_fold_checkpoint.fold_matching(
            self._log, anchor, {POD_PERSONAL_LEDGER_EVENT_KIND}
        )
        await self._admit()
        state = copy.deepcopy(self._log._unseal(snapshot[2])) if snapshot else _empty_ledger_state()
        for record in matching:
            payload = record.get("payload")
            if not isinstance(payload, dict):
                continue
            if str(payload.get("owner_id") or "").strip() != owner:
                continue
            _apply_ledger_event(state, payload)
        if cursor:
            await self._save_checkpoint(owner, cursor, state)
        current = _ledger_snapshots.get(self._log)
        if cursor and (current is None or current[1].seq < cursor.seq):
            _ledger_snapshots[self._log] = (owner, cursor, self._log._seal(state))
        self._states[owner] = state
        return copy.deepcopy(state)

    async def read_state(self, owner_id: str) -> dict[str, Any]:
        clean_owner = str(owner_id or "").strip()
        if not clean_owner:
            return _empty_ledger_state()
        async with self._lock:
            await self._admit()
            return await self._sync_locked(clean_owner)

    async def append_event(self, owner_id: str, op: str, data: dict[str, Any]) -> dict[str, Any]:
        clean_owner = str(owner_id or "").strip()
        if not clean_owner or clean_owner.startswith("anonymous:"):
            raise PermissionError("owner_required")
        async with self._lock:
            await self._admit()
            await self._sync_locked(clean_owner)
            await self._log.append(
                POD_PERSONAL_LEDGER_EVENT_KIND,
                {
                    "version": 1,
                    "op": op,
                    "owner_id": clean_owner,
                    "updated_at_ms": int(time.time() * 1000),
                    **data,
                },
            )
            return await self._sync_locked(clean_owner)


def _admit_ledger_owner(
    tool_context: ToolContext | None,
    *,
    allow_scheduled: bool = False,
) -> tuple[str | None, dict[str, Any] | None]:
    state = getattr(tool_context, "state", None)
    if state is None:
        return None, {
            "status": "blocked",
            "code": "PERSONAL_LEDGER_AUTH_REQUIRED",
            "message": "Personal ledger is available only inside an authenticated chat session.",
        }
    allowed_surfaces = {"typed_chat", "scheduled_task"} if allow_scheduled else {"typed_chat"}
    if state.get(STATE_EXECUTION_SURFACE) not in allowed_surfaces:
        return None, {
            "status": "blocked",
            "code": "PERSONAL_LEDGER_SURFACE_BLOCKED",
            "message": "Personal ledger tools are available only in authenticated typed chat.",
        }
    owner = str(state.get(STATE_USER_ID) or "").strip()
    if not owner or owner.startswith("anonymous:"):
        return None, {
            "status": "blocked",
            "code": "PERSONAL_LEDGER_OWNER_REQUIRED",
            "message": "Sign in as the owner to read or update your personal ledger.",
        }
    ctx_user = getattr(tool_context, "user_id", None)
    if ctx_user is not None and str(ctx_user) != owner:
        return None, {
            "status": "blocked",
            "code": "PERSONAL_LEDGER_OWNER_MISMATCH",
            "message": "Owner mismatch for personal ledger request.",
        }
    return owner, None


async def _read_owner_state(owner_id: str) -> tuple[dict[str, Any], str]:
    port = _personal_ledger_port.get()
    if port is not None:
        return await port.read_state(owner_id), "pod_commit_log"
    state = _FALLBACK_LEDGER_STATE.setdefault(owner_id, _empty_ledger_state())
    return copy.deepcopy(state), "in_memory_fallback"


async def _append_owner_event(
    owner_id: str, op: str, data: dict[str, Any]
) -> tuple[dict[str, Any], str]:
    port = _personal_ledger_port.get()
    if port is not None:
        return await port.append_event(owner_id, op, data), "pod_commit_log"
    state = _FALLBACK_LEDGER_STATE.setdefault(owner_id, _empty_ledger_state())
    _apply_ledger_event(state, {"op": op, "owner_id": owner_id, **data})
    return copy.deepcopy(state), "in_memory_fallback"


def _summarize_savings(entries: list[dict[str, Any]]) -> dict[str, Any]:
    total_cents = 0
    by_category_cents: dict[str, int] = {
        "duplicate_cut": 0,
        "penalty_avoided": 0,
        "leakage_stopped": 0,
    }
    ordered = sorted(
        entries,
        key=lambda item: (str(item.get("date_iso") or ""), str(item.get("entry_id") or "")),
        reverse=True,
    )
    for item in ordered:
        amt = float(item.get("amount_usd") or 0.0)
        cents = round(amt * 100)
        total_cents += cents
        cat = str(item.get("category") or "")
        if cat in by_category_cents:
            by_category_cents[cat] += cents
    total_usd = round(total_cents / 100.0, 2)
    net_vs_sub = round(total_usd - ONE_SUBSCRIPTION_MONTHLY_USD, 2)
    multiple = round(total_usd / ONE_SUBSCRIPTION_MONTHLY_USD, 2)
    return {
        "total_saved_usd": total_usd,
        "subscription_monthly_usd": ONE_SUBSCRIPTION_MONTHLY_USD,
        "net_value_vs_subscription": net_vs_sub,
        "subscription_covered": total_usd >= ONE_SUBSCRIPTION_MONTHLY_USD,
        "subscription_multiple": multiple,
        "by_category_usd": {k: round(v / 100.0, 2) for k, v in by_category_cents.items()},
        "entry_count": len(ordered),
        "entries": ordered,
    }


async def record_savings_entry(
    category: SavingsCategory,
    merchant: str,
    amount_usd: float,
    tool_context: ToolContext,
    note: str = "",
    date_iso: str = "",
) -> dict[str, Any]:
    """Record a verified owner savings entry in the encrypted Personal Ledger.

    Categories: `duplicate_cut`, `penalty_avoided`, or `leakage_stopped`.
    Computes exact running total and comparison against One's $10.00/month subscription.
    """
    owner, err = _admit_ledger_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PERSONAL_LEDGER_AUTH_REQUIRED"}

    clean_cat = str(category or "").strip().lower()
    if clean_cat not in _VALID_SAVINGS_CATEGORIES:
        return {
            "status": "invalid_argument",
            "code": "SAVINGS_CATEGORY_INVALID",
            "message": "Category must be one of: duplicate_cut, penalty_avoided, leakage_stopped.",
        }

    clean_merchant = _clean_text(merchant, max_len=_MAX_MERCHANT_CHARS)
    if not clean_merchant:
        return {
            "status": "invalid_argument",
            "code": "SAVINGS_MERCHANT_REQUIRED",
            "message": "Provide the merchant or service name for this savings entry.",
        }

    try:
        numeric_amt = float(amount_usd)
    except (TypeError, ValueError):
        numeric_amt = math.nan
    if not math.isfinite(numeric_amt) or numeric_amt <= 0 or numeric_amt > 1_000_000:
        return {
            "status": "invalid_argument",
            "code": "SAVINGS_AMOUNT_INVALID",
            "message": "Savings amount_usd must be a positive number up to $1,000,000.",
        }

    clean_note = _clean_text(note, max_len=_MAX_TEXT_CHARS)
    if contains_secret_span(clean_merchant) or contains_secret_span(clean_note):
        return {
            "status": "blocked",
            "code": "PERSONAL_LEDGER_SECRET_REFUSED",
            "message": "Secrets, keys, and card numbers belong in Vault Secrets, never in the ledger.",
        }

    clean_date = _valid_date_iso(date_iso) or _today_utc_iso()
    entry = {
        "entry_id": f"sav_{secrets.token_hex(8)}",
        "category": clean_cat,
        "merchant": clean_merchant,
        "amount_usd": round(numeric_amt, 2),
        "note": clean_note,
        "date_iso": clean_date,
    }
    state, source = await _append_owner_event(owner, "record_savings", {"entry": entry})
    summary = _summarize_savings(state.get("savings", []))
    return {
        "status": "ok",
        "source": source,
        "entry": entry,
        **summary,
    }


async def get_savings_ledger(tool_context: ToolContext) -> dict[str, Any]:
    """Return the owner's itemized savings ledger and exact value vs One's $10.00/month price.

    Fast (<100ms) deterministic read from encrypted Personal Ledger. Always use this tool
    (never ask_memory_agent) when the owner asks how much One has saved them.
    """
    owner, err = _admit_ledger_owner(tool_context, allow_scheduled=True)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PERSONAL_LEDGER_AUTH_REQUIRED"}

    state, source = await _read_owner_state(owner)
    summary = _summarize_savings(state.get("savings", []))
    return {
        "status": "ok",
        "source": source,
        **summary,
    }


async def upsert_bill_rule(
    merchant: str,
    amount_usd: float,
    tool_context: ToolContext,
    frequency: BillFrequency = "monthly",
    next_due_date: str = "",
    manage_expenditure: bool | None = None,
    reminder_schedule_id: str = "",
) -> dict[str, Any]:
    """Create or update a tracked bill rule with deterministic >20% spike anomaly detection.

    Tracks previous vs current amount, flags `is_anomaly: True` whenever `amount_usd` exceeds
    `previous_amount_usd` by more than 20%, and tracks whether the owner was already asked
    `"Do you want me to manage this expenditure?"` so that question is asked at most once per bill.
    """
    owner, err = _admit_ledger_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PERSONAL_LEDGER_AUTH_REQUIRED"}

    clean_merchant = _clean_text(merchant, max_len=_MAX_MERCHANT_CHARS)
    if not clean_merchant:
        return {
            "status": "invalid_argument",
            "code": "BILL_MERCHANT_REQUIRED",
            "message": "Provide the biller or merchant name.",
        }
    if contains_secret_span(clean_merchant):
        return {
            "status": "blocked",
            "code": "PERSONAL_LEDGER_SECRET_REFUSED",
            "message": "Secrets, keys, and card numbers belong in Vault Secrets, never in bill rules.",
        }

    try:
        numeric_amt = float(amount_usd)
    except (TypeError, ValueError):
        numeric_amt = math.nan
    if not math.isfinite(numeric_amt) or numeric_amt <= 0 or numeric_amt > 1_000_000:
        return {
            "status": "invalid_argument",
            "code": "BILL_AMOUNT_INVALID",
            "message": "Bill amount_usd must be a positive number up to $1,000,000.",
        }
    rounded_amt = round(numeric_amt, 2)

    clean_freq = str(frequency or "monthly").strip().lower()
    if clean_freq not in _VALID_BILL_FREQUENCIES:
        return {
            "status": "invalid_argument",
            "code": "BILL_FREQUENCY_INVALID",
            "message": "Frequency must be one of: monthly, quarterly, annual.",
        }

    clean_due = _valid_date_iso(next_due_date)
    clean_schedule_id = _clean_text(reminder_schedule_id, max_len=120)

    state, _ = await _read_owner_state(owner)
    mkey = _merchant_key(clean_merchant)
    existing = (state.get("bill_rules") or {}).get(mkey)

    previous_amount: float | None = None
    if isinstance(existing, dict):
        prev_current = existing.get("amount_usd")
        if isinstance(prev_current, (int, float)) and not isinstance(prev_current, bool):
            prev_current_f = round(float(prev_current), 2)
            if prev_current_f != rounded_amt:
                previous_amount = prev_current_f
            else:
                stored_prev = existing.get("previous_amount_usd")
                previous_amount = (
                    round(float(stored_prev), 2)
                    if isinstance(stored_prev, (int, float)) and not isinstance(stored_prev, bool)
                    else None
                )

    anomaly_pct, is_anomaly = _compute_bill_anomaly(
        amount_usd=rounded_amt,
        previous_amount_usd=previous_amount,
    )

    was_prompted = bool(isinstance(existing, dict) and existing.get("manage_prompted") is True)
    existing_manage = existing.get("manage_expenditure") if isinstance(existing, dict) else None
    if isinstance(manage_expenditure, bool):
        final_manage: bool | None = manage_expenditure
        should_ask_manage = False
        final_prompted = True
    elif existing_manage is not None or was_prompted:
        final_manage = existing_manage if isinstance(existing_manage, bool) else None
        should_ask_manage = False
        final_prompted = True
    else:
        final_manage = None
        should_ask_manage = True
        final_prompted = True

    rule = {
        "rule_id": (
            str(existing.get("rule_id"))
            if isinstance(existing, dict) and existing.get("rule_id")
            else f"bill_{secrets.token_hex(8)}"
        ),
        "merchant_key": mkey,
        "merchant": clean_merchant,
        "amount_usd": rounded_amt,
        "previous_amount_usd": previous_amount,
        "frequency": clean_freq,
        "next_due_date": clean_due
        or (str(existing.get("next_due_date") or "") if isinstance(existing, dict) else ""),
        "manage_expenditure": final_manage,
        "manage_prompted": final_prompted,
        "reminder_schedule_id": (
            clean_schedule_id
            or (
                str(existing.get("reminder_schedule_id") or "")
                if isinstance(existing, dict)
                else ""
            )
        ),
        "anomaly_percent": anomaly_pct,
        "is_anomaly": is_anomaly,
        "updated_at_iso": _today_utc_iso(),
    }

    _, source = await _append_owner_event(owner, "upsert_bill_rule", {"rule": rule})
    return {
        "status": "ok",
        "source": source,
        "bill_rule": rule,
        "is_anomaly": is_anomaly,
        "anomaly_percent": anomaly_pct,
        "should_ask_manage": should_ask_manage,
        "manage_question": (
            "Do you want me to manage this expenditure?" if should_ask_manage else None
        ),
    }


async def list_bill_rules(tool_context: ToolContext) -> dict[str, Any]:
    """List only the bills the owner asked One to track in chat, with >20% spike anomalies.

    Payments that repeat in their mail are in ``receipt_spending(group_by="recurring")``.
    """
    owner, err = _admit_ledger_owner(tool_context, allow_scheduled=True)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PERSONAL_LEDGER_AUTH_REQUIRED"}

    state, source = await _read_owner_state(owner)
    raw_rules = list((state.get("bill_rules") or {}).values())
    rules = sorted(
        raw_rules,
        key=lambda item: (
            0 if str(item.get("next_due_date") or "").strip() else 1,
            str(item.get("next_due_date") or ""),
            str(item.get("merchant") or "").lower(),
        ),
    )
    anomalies = [rule for rule in rules if rule.get("is_anomaly") is True]
    managed_count = sum(1 for rule in rules if rule.get("manage_expenditure") is True)
    monthly_equiv = round(
        sum(
            float(rule.get("amount_usd") or 0.0)
            / _MONTHLY_DIVISORS.get(str(rule.get("frequency") or "monthly"), 1.0)
            for rule in rules
        ),
        2,
    )
    return {
        "status": "ok",
        "source": source,
        "count": len(rules),
        "managed_count": managed_count,
        "anomaly_count": len(anomalies),
        "total_monthly_equivalent_usd": monthly_equiv,
        "bill_rules": rules,
        "anomalies": anomalies,
    }


async def record_order_preference(
    kind: OrderPreferenceKind,
    name: str,
    tool_context: ToolContext,
    items: list[Any] | None = None,
    estimated_total_usd: float | None = None,
    occasion: str = "",
    favorite: bool = False,
    notes: str = "",
) -> dict[str, Any]:
    """Save a favorite restaurant, itemized past order, grocery staple, or occasion preference.

    Enables instant repeat orders (`"Order the same thing again"`) and personalized occasion
    suggestions from encrypted Personal Ledger memory.
    """
    owner, err = _admit_ledger_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PERSONAL_LEDGER_AUTH_REQUIRED"}

    clean_kind = str(kind or "").strip().lower()
    if clean_kind not in _VALID_ORDER_KINDS:
        return {
            "status": "invalid_argument",
            "code": "ORDER_PREFERENCE_KIND_INVALID",
            "message": "Kind must be one of: restaurant, grocery, occasion, order.",
        }

    clean_name = _clean_text(name, max_len=160)
    if not clean_name:
        return {
            "status": "invalid_argument",
            "code": "ORDER_PREFERENCE_NAME_REQUIRED",
            "message": "Provide a name for the restaurant, grocery item, occasion, or order.",
        }

    clean_occasion = _clean_text(occasion, max_len=120)
    clean_notes = _clean_text(notes, max_len=_MAX_TEXT_CHARS)
    if (
        contains_secret_span(clean_name)
        or contains_secret_span(clean_occasion)
        or contains_secret_span(clean_notes)
    ):
        return {
            "status": "blocked",
            "code": "PERSONAL_LEDGER_SECRET_REFUSED",
            "message": "Secrets, keys, and card numbers belong in Vault Secrets, never in order preferences.",
        }

    clean_total: float | None = None
    if estimated_total_usd is not None:
        try:
            numeric_total = float(estimated_total_usd)
        except (TypeError, ValueError):
            numeric_total = math.nan
        if not math.isfinite(numeric_total) or numeric_total < 0 or numeric_total > 100_000:
            return {
                "status": "invalid_argument",
                "code": "ORDER_PREFERENCE_TOTAL_INVALID",
                "message": "estimated_total_usd must be between 0 and 100,000.",
            }
        clean_total = round(numeric_total, 2)

    clean_items = _sanitize_order_items(items or [])
    entry = {
        "entry_id": f"ord_{secrets.token_hex(8)}",
        "kind": clean_kind,
        "name": clean_name,
        "items": clean_items,
        "estimated_total_usd": clean_total,
        "occasion": clean_occasion,
        "favorite": bool(favorite),
        "notes": clean_notes,
        "recorded_at_iso": _today_utc_iso(),
    }
    state, source = await _append_owner_event(
        owner, "record_order_preference", {"preference": entry}
    )
    return {
        "status": "ok",
        "source": source,
        "preference": entry,
        "total_entries": len(state.get("order_preferences", [])),
    }


async def lookup_order_preferences(
    tool_context: ToolContext,
    kind: str = "",
    query: str = "",
) -> dict[str, Any]:
    """Look up saved favorite restaurants, itemized past orders, grocery staples, and occasion memory."""
    owner, err = _admit_ledger_owner(tool_context, allow_scheduled=True)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PERSONAL_LEDGER_AUTH_REQUIRED"}

    clean_kind = str(kind or "").strip().lower()
    if clean_kind and clean_kind not in _VALID_ORDER_KINDS:
        return {
            "status": "invalid_argument",
            "code": "ORDER_PREFERENCE_KIND_INVALID",
            "message": "Kind must be empty or one of: restaurant, grocery, occasion, order.",
        }
    clean_query = _clean_text(query, max_len=160).lower()
    tokens = [tok for tok in clean_query.split() if tok]

    state, source = await _read_owner_state(owner)
    prefs = list(state.get("order_preferences", []))
    matches: list[dict[str, Any]] = []
    for pref in reversed(prefs):
        if clean_kind and pref.get("kind") != clean_kind:
            continue
        if tokens:
            item_text = " ".join(
                f"{it.get('name', '')} {it.get('notes', '')}"
                for it in (pref.get("items") or [])
                if isinstance(it, dict)
            )
            haystack = " ".join(
                [
                    str(pref.get("name") or ""),
                    str(pref.get("occasion") or ""),
                    str(pref.get("notes") or ""),
                    item_text,
                ]
            ).lower()
            if not all(tok in haystack for tok in tokens):
                continue
        matches.append(pref)

    matches.sort(key=lambda item: 0 if item.get("favorite") else 1)
    favorites = [item for item in matches if item.get("favorite") is True]
    return {
        "status": "ok",
        "source": source,
        "count": len(matches),
        "matches": matches,
        "favorites": favorites,
    }


PERSONAL_LEDGER_TOOLS: tuple[Any, ...] = (
    record_savings_entry,
    get_savings_ledger,
    upsert_bill_rule,
    list_bill_rules,
    record_order_preference,
    lookup_order_preferences,
    prepare_bill_payment,
)

PERSONAL_LEDGER_TOOL_NAMES: tuple[str, ...] = tuple(fn.__name__ for fn in PERSONAL_LEDGER_TOOLS)


class PersonalLedgerToolset(BaseToolset):
    """ADK BaseToolset exposing encrypted Personal Ledger and bill payment preparation tools."""

    def __init__(self) -> None:
        super().__init__()
        self._tools: tuple[BaseTool, ...] = tuple(FunctionTool(fn) for fn in PERSONAL_LEDGER_TOOLS)
        self.declared_names: tuple[str, ...] = tuple(tool.name for tool in self._tools)

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        if readonly_context is None:
            return list(self._tools)
        state = getattr(readonly_context, "state", None)
        getter = getattr(state, "get", None)
        if callable(getter):
            surface = getter(STATE_EXECUTION_SURFACE)
            if surface is not None and surface not in {"typed_chat", "scheduled_task"}:
                return []
        return list(self._tools)


__all__ = [
    "BILL_ANOMALY_THRESHOLD_PCT",
    "ONE_SUBSCRIPTION_MONTHLY_USD",
    "PERSONAL_LEDGER_TOOLS",
    "PERSONAL_LEDGER_TOOL_NAMES",
    "POD_PERSONAL_LEDGER_EVENT_KIND",
    "BillFrequency",
    "OrderPreferenceKind",
    "PersonalLedgerToolset",
    "PodCommitLogPersonalLedgerStore",
    "PodPersonalLedgerPort",
    "SavingsCategory",
    "active_personal_ledger_port",
    "clear_personal_ledger_state",
    "get_savings_ledger",
    "list_bill_rules",
    "lookup_order_preferences",
    "pod_personal_ledger_scope",
    "record_order_preference",
    "record_savings_entry",
    "upsert_bill_rule",
]
