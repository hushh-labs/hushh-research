# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Reconciled usage ledger, unified monthly allowance, phone gate, and 24h PAYG guard.

Implements the production-scale economics and abuse controls for One:
1. Generous recurring calendar-month included allowance per verified user
   (configured via ``ONE_MONTHLY_ALLOWANCE_USD`` in deployment config),
   tracked atomically via pre-turn reserve + post-turn settlement across both
   text chat and Live Voice.
2. Exact billing reconciliation keyed by
   ``(usage_day, project, model, billing_lane, sku)`` separating reserved
   Helium GSU (``gsu_dedicated``), incremental text PAYG overflow
   (``payg_spillover``), Live Voice I/O (``live_voice_payg``), and
   owner-funded keys (``owner_byok``) so internal logs match cloud bills.
3. Upfront unique verified phone number gate for new Private Agent allocation
   (opt-in via ``ONE_USAGE_PHONE_GATE_ENABLED``, defaulting to ``false``),
   preserving governed reviewer/test bypasses and never blocking server-verified
   emergency/SOS safety flows.
4. Catastrophic rolling 24-hour global incremental PAYG spillover ceiling
   (configured via ``ONE_SPILLOVER_24H_CEILING_USD`` in private deployment
   config; ``0.0`` / unset disables the global ceiling) with structured alerts
   at 50%/75%/90%/100% + hourly burn-rate spikes that pauses ONLY runaway PAYG
   overflow (``ONE_HIGH_DEMAND``) when ``ONE_USAGE_ENFORCEMENT_MODE=enforce``
   (default ``observe``) while keeping reserved Helium GSU traffic flowing cleanly.
"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import re
import threading
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal

logger = logging.getLogger(__name__)

MICROUSD_PER_USD = 1_000_000

BillingLane = Literal["gsu_dedicated", "payg_spillover", "live_voice_payg", "owner_byok"]
UsageSurface = Literal["text_chat", "live_voice", "tool_narration", "background"]

ONE_HIGH_DEMAND_CODE = "ONE_HIGH_DEMAND"
ONE_ALLOWANCE_EXHAUSTED_CODE = "ONE_ALLOWANCE_EXHAUSTED"
PHONE_NOT_VERIFIED_CODE = "PHONE_NOT_VERIFIED"
PHONE_NOT_UNIQUE_CODE = "PHONE_NOT_UNIQUE"
ONE_VOICE_ALREADY_ACTIVE_CODE = "ONE_VOICE_ALREADY_ACTIVE"

# Neutral placeholder defaults; real production thresholds are configured
# strictly via private deployment environment variables.
DEFAULT_MONTHLY_ALLOWANCE_USD = 10.0
DEFAULT_SPILLOVER_24H_CEILING_USD = 0.0  # 0.0 = disabled unless set in private deployment config
DEFAULT_SPILLOVER_HOURLY_SPIKE_USD = 0.0  # 0.0 = disabled unless set in private deployment config
DEFAULT_VOICE_RAPID_DRAIN_WINDOW_MINUTES = 15
DEFAULT_VOICE_RAPID_DRAIN_PCT = 15.0
DEFAULT_TEXT_RESERVE_MICROUSD = 50_000  # $0.05 optimistic pre-turn reserve
DEFAULT_VOICE_RESERVE_MICROUSD = 150_000  # $0.15 optimistic Live Voice reserve

PCM16_16K_BYTES_PER_SECOND = 32_000
PCM16_24K_BYTES_PER_SECOND = 48_000

# Blended Helium rate ($3.00 / 1M blended tokens) for approximate remaining token display.
_APPROX_BLENDED_MICROUSD_PER_1M_TOKENS = 3_000_000

_E164_RE = re.compile(r"^[+][1-9][0-9]{1,14}$")
_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})
_FALSE_VALUES = frozenset({"0", "false", "no", "off"})

PAYG_SPILLOVER_LANES: frozenset[str] = frozenset({"payg_spillover", "live_voice_payg"})
ALL_BILLING_LANES: frozenset[str] = frozenset(
    {"gsu_dedicated", "payg_spillover", "live_voice_payg", "owner_byok"}
)

HIGH_DEMAND_PUBLIC_MESSAGE = (
    "One is experiencing high demand right now. Try again shortly, "
    "or connect your own AI key to continue uninterrupted."
)
ALLOWANCE_EXHAUSTED_PUBLIC_MESSAGE = (
    "You have used this month's included One allowance. "
    "Connect your own AI key to keep going right away, or wait for your monthly reset."
)
RAPID_VOICE_DRAIN_PUBLIC_MESSAGE = (
    "Live Voice is using your monthly allowance quickly. "
    "Switch to text chat anytime to stretch it further."
)


class UsageAllowanceError(Exception):
    """Typed refusal for allowance, spillover ceiling, or phone-gate checks."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int = 429,
        retryable: bool = False,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.retryable = retryable
        self.details = dict(details or {})

    def to_http_detail(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        payload.update(self.details)
        return payload


class PhoneVerificationRequiredError(UsageAllowanceError):
    """Raised when a user attempts agent or starter-allowance allocation without a unique phone."""

    def __init__(
        self,
        *,
        code: str = PHONE_NOT_VERIFIED_CODE,
        message: str = "A verified unique phone number is required before setting up your private agent.",
    ) -> None:
        super().__init__(code=code, message=message, status_code=409, retryable=False)


@dataclass(frozen=True)
class UsageConfig:
    monthly_allowance_microusd: int
    spillover_24h_ceiling_microusd: int
    spillover_hourly_spike_microusd: int
    voice_rapid_drain_window_minutes: int
    voice_rapid_drain_pct: float
    phone_gate_enabled: bool
    enforcement_mode: Literal["observe", "enforce"]
    default_text_billing_lane: BillingLane

    @classmethod
    def from_environment(cls) -> UsageConfig:
        monthly_usd = _positive_float("ONE_MONTHLY_ALLOWANCE_USD", DEFAULT_MONTHLY_ALLOWANCE_USD)
        ceiling_usd = _non_negative_float(
            "ONE_SPILLOVER_24H_CEILING_USD", DEFAULT_SPILLOVER_24H_CEILING_USD
        )
        hourly_spike_default = (
            max(1.0, ceiling_usd / 12.0)
            if ceiling_usd > 0.0
            else DEFAULT_SPILLOVER_HOURLY_SPIKE_USD
        )
        hourly_spike_usd = _non_negative_float(
            "ONE_SPILLOVER_HOURLY_SPIKE_USD",
            hourly_spike_default,
        )
        drain_window = _positive_int(
            "ONE_VOICE_RAPID_DRAIN_WINDOW_MINUTES", DEFAULT_VOICE_RAPID_DRAIN_WINDOW_MINUTES
        )
        drain_pct = _positive_float("ONE_VOICE_RAPID_DRAIN_PCT", DEFAULT_VOICE_RAPID_DRAIN_PCT)
        phone_gate_raw = str(os.getenv("ONE_USAGE_PHONE_GATE_ENABLED") or "false").strip().lower()
        phone_gate = phone_gate_raw in _TRUE_VALUES
        mode_raw = str(os.getenv("ONE_USAGE_ENFORCEMENT_MODE") or "observe").strip().lower()
        mode: Literal["observe", "enforce"] = "enforce" if mode_raw == "enforce" else "observe"
        default_lane = resolve_default_text_billing_lane()
        return cls(
            monthly_allowance_microusd=max(1, round(monthly_usd * MICROUSD_PER_USD)),
            spillover_24h_ceiling_microusd=max(0, round(ceiling_usd * MICROUSD_PER_USD)),
            spillover_hourly_spike_microusd=max(0, round(hourly_spike_usd * MICROUSD_PER_USD)),
            voice_rapid_drain_window_minutes=drain_window,
            voice_rapid_drain_pct=min(100.0, max(1.0, drain_pct)),
            phone_gate_enabled=phone_gate,
            enforcement_mode=mode,
            default_text_billing_lane=default_lane,
        )


@dataclass(frozen=True)
class SpilloverAlertEvent:
    alert_key: str
    alert_kind: Literal[
        "threshold_50",
        "threshold_75",
        "threshold_90",
        "ceiling_tripped",
        "hourly_burn_spike",
    ]
    rolling_24h_microusd: int
    ceiling_microusd: int
    hourly_burn_microusd: int
    created_at_iso: str


@dataclass(frozen=True)
class SpilloverGuardStatus:
    rolling_24h_microusd: int
    ceiling_microusd: int
    hourly_burn_microusd: int
    hourly_spike_microusd: int
    utilization_pct: float
    ceiling_tripped: bool
    emitted_alerts: tuple[SpilloverAlertEvent, ...] = ()


@dataclass(frozen=True)
class ReserveResult:
    admitted: bool
    reservation_id: str | None
    billing_lane: BillingLane
    sku: str
    reserved_microusd: int
    remaining_microusd: int
    allowance_microusd: int
    code: str | None = None
    message: str | None = None
    retryable: bool = False
    bypass_reason: str | None = None


@dataclass(frozen=True)
class SettlementResult:
    reservation_id: str
    already_settled: bool
    billing_lane: BillingLane
    sku: str
    settled_microusd: int
    incremental_payg_microusd: int
    remaining_pct: float
    rapid_voice_drain: bool
    high_demand_active: bool
    emitted_alerts: tuple[SpilloverAlertEvent, ...] = ()


@dataclass(frozen=True)
class PhoneGateVerdict:
    admitted: bool
    verified: bool
    phone_e164: str | None
    bypass_reason: str | None = None
    refusal_code: str | None = None


def _positive_float(env_name: str, default: float) -> float:
    raw = str(os.getenv(env_name) or "").strip()
    if not raw:
        return default
    try:
        parsed = float(raw)
        return parsed if math.isfinite(parsed) and parsed > 0 else default
    except ValueError:
        return default


def _non_negative_float(env_name: str, default: float) -> float:
    raw = str(os.getenv(env_name) or "").strip()
    if not raw:
        return default
    try:
        parsed = float(raw)
        return parsed if math.isfinite(parsed) and parsed >= 0 else default
    except ValueError:
        return default


def _is_missing_usage_table_error(exc: BaseException) -> bool:
    """Return True when Postgres reports that parked migration 991 tables do not exist yet."""
    for candidate in (exc, getattr(exc, "orig", None), getattr(exc, "__cause__", None)):
        if candidate is None:
            continue
        code = str(getattr(candidate, "pgcode", None) or getattr(candidate, "sqlstate", None) or "")
        if code == "42P01":
            return True
        cls_name = type(candidate).__name__
        if cls_name in {"UndefinedTable", "UndefinedTableError"}:
            return True
        msg = str(candidate).lower()
        if ("does not exist" in msg or "no such table" in msg) and (
            "one_usage_" in msg or "relation" in msg
        ):
            return True
    return False


async def has_active_server_sos_incident(user_id: str, *, db: Any = None) -> bool:
    """Return True ONLY when server-side SOS records confirm an active incident for ``user_id``.

    Strictly server-derived: never consults client request flags or UI hints, and
    fails closed to ``False`` when no active SOS incident exists or the database
    is unavailable.
    """
    uid = str(user_id or "").strip()
    if not uid:
        return False
    if db is None and os.getenv("PYTEST_CURRENT_TEST"):
        return False

    def _query_sync() -> bool:
        client = db
        if client is None:
            from db.db_client import get_db

            client = get_db()
        result = client.execute_raw(
            """
            SELECT 1 AS active
            FROM public.one_location_share_grants
            WHERE owner_user_id = :owner_user_id
              AND status = 'active'
              AND (expires_at IS NULL OR expires_at > NOW())
              AND (
                COALESCE(metadata->>'share_kind', '') = 'sos'
                OR (
                  COALESCE(metadata->>'share_kind', '') = ''
                  AND COALESCE(metadata->>'reason', '') IN ('sos', 'sos_panic')
                )
                OR COALESCE(metadata->>'reason', '') = 'emergency_override'
              )
            LIMIT 1
            """,
            {"owner_user_id": uid},
        )
        return bool(getattr(result, "data", None))

    try:
        return bool(await asyncio.to_thread(_query_sync))
    except Exception:  # noqa: BLE001 - fail closed: never grant SOS exemption on storage error
        return False


def _positive_int(env_name: str, default: int) -> int:
    raw = str(os.getenv(env_name) or "").strip()
    if not raw:
        return default
    try:
        parsed = int(raw)
        return parsed if parsed > 0 else default
    except ValueError:
        return default


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(UTC)
    if now.tzinfo is None:
        return now.replace(tzinfo=UTC)
    return now.astimezone(UTC)


def month_period_start(now: datetime | None = None) -> date:
    ts = _utc_now(now)
    return date(ts.year, ts.month, 1)


def next_month_reset_iso(now: datetime | None = None) -> str:
    start = month_period_start(now)
    if start.month == 12:
        nxt = datetime(start.year + 1, 1, 1, tzinfo=UTC)
    else:
        nxt = datetime(start.year, start.month + 1, 1, tzinfo=UTC)
    return nxt.isoformat().replace("+00:00", "Z")


def _is_production_environment() -> bool:
    for env_key in ("HUSHH_DEPLOY_ENV", "ENVIRONMENT"):
        val = str(os.getenv(env_key) or "").strip().lower()
        if val in {"prod", "production"}:
            return True
    return False


def resolve_default_text_billing_lane() -> BillingLane:
    """Resolve whether managed text traffic defaults to dedicated GSU or PAYG spillover."""
    explicit = str(os.getenv("ONE_DEFAULT_TEXT_BILLING_LANE") or "").strip().lower()
    if explicit in {"gsu_dedicated", "payg_spillover"}:
        return explicit  # type: ignore[return-value]
    gsu_flag = str(os.getenv("VERTEX_GSU_PROVISIONED_THROUGHPUT") or "").strip().lower()
    if gsu_flag in _TRUE_VALUES:
        return "gsu_dedicated"
    if gsu_flag in _FALSE_VALUES:
        return "payg_spillover"
    # Dedicated Helium GSU is our primary production text lane; overflow traffic
    # explicitly tags payg_spillover from Vertex traffic_type or header metadata.
    return "gsu_dedicated"


def normalize_billing_lane(
    value: str | None,
    *,
    surface: UsageSurface = "text_chat",
    owner_byok: bool = False,
) -> BillingLane:
    if owner_byok:
        return "owner_byok"
    raw = str(value or "").strip().lower()
    if raw in ALL_BILLING_LANES:
        return raw  # type: ignore[return-value]
    if raw in {"dedicated", "provisioned", "provisioned_throughput", "gsu"}:
        return "gsu_dedicated"
    if raw in {"shared", "on_demand", "payg", "spillover", "overflow"}:
        return "live_voice_payg" if surface == "live_voice" else "payg_spillover"
    if surface == "live_voice":
        return "live_voice_payg"
    return resolve_default_text_billing_lane()


def resolve_model_family(model_id: str | None) -> str:
    normalized = str(model_id or "").strip().lower()
    if "carbon" in normalized:
        return "gemini-4-carbon"
    if "helium" in normalized:
        return "gemini-helium"
    if "hydrogen" in normalized:
        return "gemini-4-hydrogen"
    if "realtime" in normalized or "gpt-" in normalized:
        return "azure-realtime"
    if "live" in normalized or "native-audio" in normalized:
        return "gemini-live"
    return normalized[:48] or "gemini-helium"


def resolve_billing_sku(
    *,
    model: str | None,
    billing_lane: BillingLane,
    surface: UsageSurface = "text_chat",
    provider: str = "vertex",
) -> str:
    """Build a bounded, canonical SKU label matching cloud-billing reconciliation buckets."""
    family = resolve_model_family(model)
    safe_provider = "azure" if "azure" in str(provider or "").lower() else "vertex"
    if billing_lane == "owner_byok":
        return f"owner_byok.{family}.exempt"
    if billing_lane == "live_voice_payg" or surface == "live_voice":
        return f"{safe_provider}.{family}.live_voice_payg.audio_io"
    if billing_lane == "gsu_dedicated":
        return f"{safe_provider}.{family}.gsu_dedicated.text"
    return f"{safe_provider}.{family}.payg_spillover.text"


# Exact USD per 1M token pricing (mirrors agui_turn_timing._MODEL_PRICES for text).
_TEXT_RATES_PER_1M: dict[str, tuple[float, float, float]] = {
    # (uncached_input_usd, cached_input_usd, output_plus_thoughts_usd)
    "gemini-helium": (1.50, 0.075, 7.50),
    "gemini-4-hydrogen": (1.50, 0.075, 7.50),
    "gemini-4-carbon": (4.00, 0.20, 20.00),
}

# Exact Live Voice I/O rates (USD per 1M tokens) covering BOTH input AND output
# audio and text so internal metering never undercounts output audio (which is 4x
# input cost on Vertex Gemini Live and 2x on Azure Realtime).
_LIVE_VOICE_RATES_PER_1M: dict[str, tuple[float, float, float, float, float, float]] = {
    # (audio_in_usd, audio_out_usd, text_in_usd, text_out_usd, in_tok_per_s, out_tok_per_s)
    "vertex": (3.00, 12.00, 0.50, 2.00, 25.0, 25.0),
    "azure_openai": (32.00, 64.00, 4.00, 16.00, 10.0, 20.0),
}


def estimate_text_cost_microusd(
    *,
    model_id: str | None,
    prompt_tokens: int,
    cached_tokens: int,
    output_tokens: int,
    thoughts_tokens: int,
) -> int:
    """Compute exact text turn cost in integer micro-USD."""
    family = resolve_model_family(model_id)
    in_rate, cached_rate, out_rate = _TEXT_RATES_PER_1M.get(
        family, _TEXT_RATES_PER_1M["gemini-helium"]
    )
    clamped_prompt = max(0, int(prompt_tokens))
    clamped_cached = min(clamped_prompt, max(0, int(cached_tokens)))
    uncached_prompt = max(0, clamped_prompt - clamped_cached)
    billed_output = max(0, int(output_tokens)) + max(0, int(thoughts_tokens))
    # USD / 1M tokens * tokens * 1M microUSD / USD == rate * tokens!
    microusd = (
        (uncached_prompt * in_rate) + (clamped_cached * cached_rate) + (billed_output * out_rate)
    )
    return max(0, round(microusd))


def estimate_live_voice_cost_microusd(
    *,
    provider: str = "vertex",
    audio_in_seconds: float = 0.0,
    audio_out_seconds: float = 0.0,
    audio_in_tokens: int = 0,
    audio_out_tokens: int = 0,
    text_in_tokens: int = 0,
    text_out_tokens: int = 0,
) -> tuple[int, int, int]:
    """Compute full bidirectional Live Voice cost in micro-USD.

    Meters BOTH input and output audio AND text. Takes the max of provider-reported
    audio tokens and PCM-duration-derived audio tokens so missing provider fields
    can never silently underbill output speech.

    Returns ``(total_microusd, billed_audio_in_tokens, billed_audio_out_tokens)``.
    """
    key = "azure_openai" if "azure" in str(provider or "").lower() else "vertex"
    audio_in_rate, audio_out_rate, text_in_rate, text_out_rate, in_tps, out_tps = (
        _LIVE_VOICE_RATES_PER_1M[key]
    )
    measured_in_tokens = math.ceil(max(0.0, float(audio_in_seconds)) * in_tps)
    measured_out_tokens = math.ceil(max(0.0, float(audio_out_seconds)) * out_tps)
    billed_audio_in = max(max(0, int(audio_in_tokens)), measured_in_tokens)
    billed_audio_out = max(max(0, int(audio_out_tokens)), measured_out_tokens)
    billed_text_in = max(0, int(text_in_tokens))
    billed_text_out = max(0, int(text_out_tokens))
    microusd = (
        (billed_audio_in * audio_in_rate)
        + (billed_audio_out * audio_out_rate)
        + (billed_text_in * text_in_rate)
        + (billed_text_out * text_out_rate)
    )
    return max(0, round(microusd)), billed_audio_in, billed_audio_out


def is_governed_reviewer_bypass(
    user_id: str,
    *,
    identity: dict[str, Any] | None = None,
) -> str | None:
    """Return the governed bypass reason if this caller is an authorized reviewer/test lane."""
    uid = str(user_id or "").strip()
    if not uid:
        return None
    reviewer_uid = str(os.getenv("REVIEWER_UID") or "").strip()
    if reviewer_uid and uid == reviewer_uid:
        return "reviewer_uid"
    if isinstance(identity, dict):
        if str(identity.get("source") or "").strip() == "reviewer_allowlist_claim":
            return "reviewer_allowlist_claim"
        email = str(identity.get("email") or "").strip().lower()
        if email:
            from hushh_mcp.services.reviewer_onboarding_allowlist import _load_allowlist

            allowlist = _load_allowlist()
            if allowlist is not None and allowlist.resolve_email(email):
                return "reviewer_onboarding_allowlist"
    if not _is_production_environment():
        if str(os.getenv("HUSSH_TEST_BYPASS_PHONE_GATE") or "").strip().lower() in _TRUE_VALUES:
            return "test_bypass_phone_gate"
    return None


async def verify_unique_phone_for_allocation(
    user_id: str,
    *,
    identity_service: Any = None,
    require_uniqueness_lookup: bool = True,
) -> PhoneGateVerdict:
    """Enforce verified unique phone ownership before agent or starter-allowance allocation.

    Preserves governed reviewer/test bypasses while blocking unverified or
    duplicate-phone microVM and token farming for ordinary public users.
    """
    uid = str(user_id or "").strip()
    if not uid:
        return PhoneGateVerdict(
            admitted=False,
            verified=False,
            phone_e164=None,
            refusal_code=PHONE_NOT_VERIFIED_CODE,
        )

    cfg = UsageConfig.from_environment()
    if not cfg.phone_gate_enabled:
        return PhoneGateVerdict(
            admitted=True, verified=False, phone_e164=None, bypass_reason="phone_gate_disabled"
        )

    # Check UID-level reviewer / non-prod test bypass before hitting identity DB.
    early_bypass = is_governed_reviewer_bypass(uid)
    if early_bypass is not None:
        return PhoneGateVerdict(
            admitted=True, verified=True, phone_e164=None, bypass_reason=early_bypass
        )

    actor = identity_service
    if actor is None:
        from hushh_mcp.services.actor_identity_service import ActorIdentityService

        actor = ActorIdentityService()

    identities = await actor.get_many([uid])
    identity = (identities or {}).get(uid) if isinstance(identities, dict) else None

    identity_bypass = is_governed_reviewer_bypass(uid, identity=identity)
    if identity_bypass is not None:
        phone_val = str((identity or {}).get("phone_number") or "").strip() or None
        return PhoneGateVerdict(
            admitted=True, verified=True, phone_e164=phone_val, bypass_reason=identity_bypass
        )

    if not isinstance(identity, dict) or identity.get("phone_verified") is not True:
        return PhoneGateVerdict(
            admitted=False,
            verified=False,
            phone_e164=None,
            refusal_code=PHONE_NOT_VERIFIED_CODE,
        )

    phone = str(identity.get("phone_number") or "").strip()
    if not phone or not _E164_RE.fullmatch(phone):
        return PhoneGateVerdict(
            admitted=False,
            verified=False,
            phone_e164=None,
            refusal_code=PHONE_NOT_VERIFIED_CODE,
        )

    if require_uniqueness_lookup:
        holders_fn = getattr(actor, "find_verified_phone_holders", None)
        if callable(holders_fn):
            holders = await holders_fn(phone)
            other_holders = {
                str(holder).strip()
                for holder in (holders or ())
                if str(holder).strip() and str(holder).strip() != uid
            }
            if other_holders:
                return PhoneGateVerdict(
                    admitted=False,
                    verified=False,
                    phone_e164=phone,
                    refusal_code=PHONE_NOT_UNIQUE_CODE,
                )
        else:
            can_claim_fn = getattr(actor, "can_claim_test_phone", None)
            if callable(can_claim_fn):
                try:
                    unique_owner = await can_claim_fn(user_id=uid, phone_number=phone)
                except Exception:  # noqa: BLE001 - DB unique index (198) remains authoritative
                    unique_owner = True
                if unique_owner is False:
                    return PhoneGateVerdict(
                        admitted=False,
                        verified=False,
                        phone_e164=phone,
                        refusal_code=PHONE_NOT_UNIQUE_CODE,
                    )

    return PhoneGateVerdict(admitted=True, verified=True, phone_e164=phone)


async def require_verified_unique_phone(
    user_id: str,
    *,
    identity_service: Any = None,
) -> PhoneGateVerdict:
    """Assert unique verified phone or raise :class:`PhoneVerificationRequiredError` (409)."""
    verdict = await verify_unique_phone_for_allocation(user_id, identity_service=identity_service)
    if verdict.admitted:
        return verdict
    if verdict.refusal_code == PHONE_NOT_UNIQUE_CODE:
        raise PhoneVerificationRequiredError(
            code=PHONE_NOT_UNIQUE_CODE,
            message="This phone number is already linked to another active One account.",
        )
    raise PhoneVerificationRequiredError(
        code=PHONE_NOT_VERIFIED_CODE,
        message="A verified phone is required to provision the agent.",
    )


# ---------------------------------------------------------------------------
# Storage backends (Postgres atomic SQL + bounded in-memory test/fallback store)
# ---------------------------------------------------------------------------


@dataclass
class _MemAccount:
    user_id: str
    period_month: date
    allowance_microusd: int
    reserved_microusd: int = 0
    settled_microusd: int = 0
    text_settled_microusd: int = 0
    voice_settled_microusd: int = 0
    text_tokens_total: int = 0
    voice_audio_in_seconds: int = 0
    voice_audio_out_seconds: int = 0
    voice_rapid_drain_warned_at: datetime | None = None
    phone_verified_at: datetime | None = None


@dataclass
class _MemLedgerRow:
    reservation_id: str
    user_id: str
    period_month: date
    usage_day: date
    surface: UsageSurface
    project: str
    model: str
    billing_lane: BillingLane
    sku: str
    status: Literal["reserved", "settled", "released", "expired"]
    reserved_microusd: int
    settled_microusd: int = 0
    incremental_payg_microusd: int = 0
    prompt_tokens: int = 0
    cached_tokens: int = 0
    output_tokens: int = 0
    thoughts_tokens: int = 0
    audio_in_seconds: int = 0
    audio_out_seconds: int = 0
    audio_in_tokens: int = 0
    audio_out_tokens: int = 0
    is_emergency: bool = False
    created_at: datetime = datetime.now(UTC)
    settled_at: datetime | None = None


@dataclass
class _MemReconciliationBucket:
    usage_day: date
    project: str
    model: str
    billing_lane: BillingLane
    sku: str
    turns_count: int = 0
    prompt_tokens: int = 0
    cached_tokens: int = 0
    output_tokens: int = 0
    thoughts_tokens: int = 0
    audio_in_seconds: int = 0
    audio_out_seconds: int = 0
    settled_microusd: int = 0
    incremental_payg_microusd: int = 0


_MAX_MEM_LEDGER_ROWS = 20_000


class _InMemoryLedgerBackend:
    """Thread-safe atomic in-memory ledger used in unit tests and offline mode."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._accounts: dict[tuple[str, date], _MemAccount] = {}
        self._ledger: dict[str, _MemLedgerRow] = {}
        self._reconciliation: dict[tuple[date, str, str, str, str], _MemReconciliationBucket] = {}
        self._alerts: dict[str, SpilloverAlertEvent] = {}
        self._active_voice_sockets: dict[str, tuple[str, float]] = {}

    def reset(self) -> None:
        with self._lock:
            self._accounts.clear()
            self._ledger.clear()
            self._reconciliation.clear()
            self._alerts.clear()
            self._active_voice_sockets.clear()

    def _prune_locked(self, now: datetime) -> None:
        if len(self._ledger) < _MAX_MEM_LEDGER_ROWS:
            return
        cutoff = now - timedelta(hours=36)
        stale_ids = [
            rid
            for rid, row in self._ledger.items()
            if row.status != "reserved" and row.created_at < cutoff
        ]
        for rid in stale_ids[: max(1, len(self._ledger) - (_MAX_MEM_LEDGER_ROWS // 2))]:
            self._ledger.pop(rid, None)

    def _account_locked(self, user_id: str, period: date, allowance_microusd: int) -> _MemAccount:
        key = (user_id, period)
        acc = self._accounts.get(key)
        if acc is None:
            acc = _MemAccount(
                user_id=user_id,
                period_month=period,
                allowance_microusd=allowance_microusd,
            )
            self._accounts[key] = acc
        return acc

    def rolling_payg_spend(self, now: datetime) -> tuple[int, int]:
        """Return ``(rolling_24h_microusd, rolling_1h_microusd)`` across PAYG lanes."""
        cutoff_24h = now - timedelta(hours=24)
        cutoff_1h = now - timedelta(hours=1)
        total_24h = 0
        total_1h = 0
        with self._lock:
            for row in self._ledger.values():
                if row.billing_lane not in PAYG_SPILLOVER_LANES:
                    continue
                if row.status == "released" or row.status == "expired":
                    continue
                amount = (
                    row.incremental_payg_microusd
                    if row.status == "settled"
                    else row.reserved_microusd
                )
                if row.created_at >= cutoff_24h:
                    total_24h += amount
                if row.created_at >= cutoff_1h:
                    total_1h += amount
        return total_24h, total_1h

    def record_alert_if_new(self, alert: SpilloverAlertEvent) -> bool:
        with self._lock:
            if alert.alert_key in self._alerts:
                return False
            self._alerts[alert.alert_key] = alert
            return True

    def list_alerts(self) -> list[SpilloverAlertEvent]:
        with self._lock:
            return list(self._alerts.values())

    def reserve(
        self,
        *,
        user_id: str,
        now: datetime,
        allowance_microusd: int,
        surface: UsageSurface,
        project: str,
        model: str,
        billing_lane: BillingLane,
        sku: str,
        estimated_microusd: int,
        is_emergency: bool,
        phone_verified_at: datetime | None,
        skip_balance_check: bool = False,
    ) -> tuple[bool, str | None, int, int, int]:
        period = month_period_start(now)
        reservation_id = f"res_{uuid.uuid4().hex}"
        with self._lock:
            self._prune_locked(now)
            acc = self._account_locked(user_id, period, allowance_microusd)
            if phone_verified_at and acc.phone_verified_at is None:
                acc.phone_verified_at = phone_verified_at
            used = acc.settled_microusd + acc.reserved_microusd
            remaining = max(0, acc.allowance_microusd - used)
            if billing_lane == "owner_byok" or is_emergency or skip_balance_check:
                # Never block owner BYOK, server-verified SOS, or post-hoc settlement rows.
                reserve_amt = 0
            else:
                if remaining <= 0:
                    return False, None, 0, 0, acc.allowance_microusd
                reserve_amt = min(max(1, estimated_microusd), remaining)
                acc.reserved_microusd += reserve_amt
                remaining = max(
                    0, acc.allowance_microusd - (acc.settled_microusd + acc.reserved_microusd)
                )
            row = _MemLedgerRow(
                reservation_id=reservation_id,
                user_id=user_id,
                period_month=period,
                usage_day=now.date(),
                surface=surface,
                project=project,
                model=model,
                billing_lane=billing_lane,
                sku=sku,
                status="reserved",
                reserved_microusd=reserve_amt,
                is_emergency=is_emergency,
                created_at=now,
            )
            self._ledger[reservation_id] = row
            return True, reservation_id, reserve_amt, remaining, acc.allowance_microusd

    def settle(
        self,
        *,
        reservation_id: str,
        now: datetime,
        settled_microusd: int,
        incremental_payg_microusd: int,
        billing_lane: BillingLane | None,
        model: str | None,
        project: str | None,
        sku: str | None,
        prompt_tokens: int,
        cached_tokens: int,
        output_tokens: int,
        thoughts_tokens: int,
        audio_in_seconds: int,
        audio_out_seconds: int,
        audio_in_tokens: int,
        audio_out_tokens: int,
        drain_window_minutes: int,
        drain_pct_threshold: float,
    ) -> tuple[_MemLedgerRow | None, bool, _MemAccount | None, bool]:
        with self._lock:
            row = self._ledger.get(reservation_id)
            if row is None:
                return None, False, None, False
            acc = self._accounts.get((row.user_id, row.period_month))
            if row.status != "reserved":
                rapid = self._is_rapid_voice_drain_locked(
                    row.user_id, now, acc, drain_window_minutes, drain_pct_threshold
                )
                return row, True, acc, rapid
            if billing_lane is not None:
                row.billing_lane = billing_lane
            if model is not None:
                row.model = model
            if project is not None:
                row.project = project
            if sku is not None:
                row.sku = sku
            row.status = "settled"
            row.settled_microusd = max(0, settled_microusd)
            row.incremental_payg_microusd = max(0, incremental_payg_microusd)
            row.prompt_tokens = max(0, prompt_tokens)
            row.cached_tokens = max(0, cached_tokens)
            row.output_tokens = max(0, output_tokens)
            row.thoughts_tokens = max(0, thoughts_tokens)
            row.audio_in_seconds = max(0, audio_in_seconds)
            row.audio_out_seconds = max(0, audio_out_seconds)
            row.audio_in_tokens = max(0, audio_in_tokens)
            row.audio_out_tokens = max(0, audio_out_tokens)
            row.settled_at = now
            if acc is not None:
                acc.reserved_microusd = max(0, acc.reserved_microusd - row.reserved_microusd)
                if row.billing_lane != "owner_byok":
                    acc.settled_microusd += row.settled_microusd
                    if row.surface == "live_voice" or row.billing_lane == "live_voice_payg":
                        acc.voice_settled_microusd += row.settled_microusd
                    else:
                        acc.text_settled_microusd += row.settled_microusd
                acc.text_tokens_total += row.prompt_tokens + row.output_tokens + row.thoughts_tokens
                acc.voice_audio_in_seconds += row.audio_in_seconds
                acc.voice_audio_out_seconds += row.audio_out_seconds

            bucket_key = (row.usage_day, row.project, row.model, row.billing_lane, row.sku)
            bucket = self._reconciliation.get(bucket_key)
            if bucket is None:
                bucket = _MemReconciliationBucket(
                    usage_day=row.usage_day,
                    project=row.project,
                    model=row.model,
                    billing_lane=row.billing_lane,
                    sku=row.sku,
                )
                self._reconciliation[bucket_key] = bucket
            bucket.turns_count += 1
            bucket.prompt_tokens += row.prompt_tokens
            bucket.cached_tokens += row.cached_tokens
            bucket.output_tokens += row.output_tokens
            bucket.thoughts_tokens += row.thoughts_tokens
            bucket.audio_in_seconds += row.audio_in_seconds
            bucket.audio_out_seconds += row.audio_out_seconds
            bucket.settled_microusd += row.settled_microusd
            bucket.incremental_payg_microusd += row.incremental_payg_microusd

            rapid = self._is_rapid_voice_drain_locked(
                row.user_id, now, acc, drain_window_minutes, drain_pct_threshold
            )
            if rapid and acc is not None:
                acc.voice_rapid_drain_warned_at = now
            return row, False, acc, rapid

    def release(self, reservation_id: str, now: datetime) -> bool:
        with self._lock:
            row = self._ledger.get(reservation_id)
            if row is None or row.status != "reserved":
                return False
            row.status = "released"
            row.settled_at = now
            acc = self._accounts.get((row.user_id, row.period_month))
            if acc is not None:
                acc.reserved_microusd = max(0, acc.reserved_microusd - row.reserved_microusd)
            return True

    def _is_rapid_voice_drain_locked(
        self,
        user_id: str,
        now: datetime,
        acc: _MemAccount | None,
        window_minutes: int,
        pct_threshold: float,
    ) -> bool:
        if acc is None or acc.allowance_microusd <= 0:
            return False
        cutoff = now - timedelta(minutes=window_minutes)
        recent_voice = sum(
            r.settled_microusd
            for r in self._ledger.values()
            if r.user_id == user_id
            and r.status == "settled"
            and (r.surface == "live_voice" or r.billing_lane == "live_voice_payg")
            and (r.settled_at or r.created_at) >= cutoff
        )
        pct = (recent_voice / acc.allowance_microusd) * 100.0
        return pct >= pct_threshold

    def snapshot_account(
        self,
        *,
        user_id: str,
        now: datetime,
        allowance_microusd: int,
        drain_window_minutes: int,
        drain_pct_threshold: float,
    ) -> tuple[_MemAccount, bool]:
        period = month_period_start(now)
        with self._lock:
            acc = self._account_locked(user_id, period, allowance_microusd)
            rapid = self._is_rapid_voice_drain_locked(
                user_id, now, acc, drain_window_minutes, drain_pct_threshold
            )
            return acc, rapid

    def reconciliation_rows(self, usage_day: date | None = None) -> list[dict[str, Any]]:
        with self._lock:
            rows = []
            for bucket in self._reconciliation.values():
                if usage_day is not None and bucket.usage_day != usage_day:
                    continue
                rows.append(
                    {
                        "usageDay": bucket.usage_day.isoformat(),
                        "project": bucket.project,
                        "model": bucket.model,
                        "billingLane": bucket.billing_lane,
                        "sku": bucket.sku,
                        "turnsCount": bucket.turns_count,
                        "promptTokens": bucket.prompt_tokens,
                        "cachedTokens": bucket.cached_tokens,
                        "outputTokens": bucket.output_tokens,
                        "thoughtsTokens": bucket.thoughts_tokens,
                        "audioInSeconds": bucket.audio_in_seconds,
                        "audioOutSeconds": bucket.audio_out_seconds,
                        "settledUsd": round(bucket.settled_microusd / MICROUSD_PER_USD, 6),
                        "incrementalPaygUsd": round(
                            bucket.incremental_payg_microusd / MICROUSD_PER_USD, 6
                        ),
                    }
                )
            rows.sort(
                key=lambda r: (
                    r["usageDay"],
                    r["project"],
                    r["model"],
                    r["billingLane"],
                    r["sku"],
                )
            )
            return rows

    def acquire_voice_socket(
        self,
        user_id: str,
        session_id: str,
        *,
        ttl_seconds: float,
        now_mono: float,
        force_preempt: bool = False,
    ) -> bool:
        with self._lock:
            existing = self._active_voice_sockets.get(user_id)
            if existing is not None and not force_preempt:
                existing_sid, expires_at = existing
                if existing_sid != session_id and expires_at > now_mono:
                    return False
            self._active_voice_sockets[user_id] = (session_id, now_mono + ttl_seconds)
            return True

    def heartbeat_voice_socket(
        self, user_id: str, session_id: str, *, ttl_seconds: float, now_mono: float
    ) -> None:
        with self._lock:
            existing = self._active_voice_sockets.get(user_id)
            if existing is not None and existing[0] == session_id:
                self._active_voice_sockets[user_id] = (session_id, now_mono + ttl_seconds)

    def release_voice_socket(self, user_id: str, session_id: str) -> None:
        with self._lock:
            existing = self._active_voice_sockets.get(user_id)
            if existing is not None and existing[0] == session_id:
                self._active_voice_sockets.pop(user_id, None)

    def force_release_voice_socket(self, user_id: str) -> None:
        with self._lock:
            self._active_voice_sockets.pop(user_id, None)


class _PostgresLedgerBackend:
    """Atomic Postgres backend over parked migration 991 tables."""

    def __init__(self, db: Any) -> None:
        self._db = db

    def _exec(self, sql: str, params: dict[str, Any]) -> list[dict[str, Any]]:
        result = self._db.execute_raw(sql, params)
        return list(result.data or [])

    def _one(self, sql: str, params: dict[str, Any]) -> dict[str, Any] | None:
        rows = self._exec(sql, params)
        return rows[0] if rows else None

    def ensure_account(self, user_id: str, period: date, allowance_microusd: int) -> None:
        self._exec(
            """
            INSERT INTO public.one_usage_allowance_accounts (
                user_id, period_month, allowance_microusd
            )
            VALUES (:user_id, :period_month, :allowance_microusd)
            ON CONFLICT (user_id, period_month) DO NOTHING
            """,
            {
                "user_id": user_id,
                "period_month": period,
                "allowance_microusd": allowance_microusd,
            },
        )

    def rolling_payg_spend(self, now: datetime) -> tuple[int, int]:
        row = self._one(
            """
            SELECT
                COALESCE(SUM(
                    CASE
                        WHEN created_at >= :cutoff_24h THEN
                            CASE WHEN status = 'settled' THEN incremental_payg_microusd
                                 ELSE reserved_microusd END
                        ELSE 0
                    END
                ), 0) AS rolling_24h,
                COALESCE(SUM(
                    CASE
                        WHEN created_at >= :cutoff_1h THEN
                            CASE WHEN status = 'settled' THEN incremental_payg_microusd
                                 ELSE reserved_microusd END
                        ELSE 0
                    END
                ), 0) AS rolling_1h
            FROM public.one_usage_allowance_ledger
            WHERE billing_lane IN ('payg_spillover', 'live_voice_payg')
              AND status IN ('reserved', 'settled')
              AND created_at >= :cutoff_24h
            """,
            {
                "cutoff_24h": now - timedelta(hours=24),
                "cutoff_1h": now - timedelta(hours=1),
            },
        )
        return int((row or {}).get("rolling_24h") or 0), int((row or {}).get("rolling_1h") or 0)

    def record_alert_if_new(self, alert: SpilloverAlertEvent) -> bool:
        row = self._one(
            """
            INSERT INTO public.one_usage_spillover_alerts (
                alert_key, alert_kind, rolling_24h_microusd, ceiling_microusd, hourly_burn_microusd
            )
            VALUES (
                :alert_key, :alert_kind, :rolling_24h_microusd, :ceiling_microusd, :hourly_burn_microusd
            )
            ON CONFLICT (alert_key) DO NOTHING
            RETURNING alert_key
            """,
            {
                "alert_key": alert.alert_key,
                "alert_kind": alert.alert_kind,
                "rolling_24h_microusd": alert.rolling_24h_microusd,
                "ceiling_microusd": alert.ceiling_microusd,
                "hourly_burn_microusd": alert.hourly_burn_microusd,
            },
        )
        return row is not None

    def reserve(
        self,
        *,
        user_id: str,
        now: datetime,
        allowance_microusd: int,
        surface: UsageSurface,
        project: str,
        model: str,
        billing_lane: BillingLane,
        sku: str,
        estimated_microusd: int,
        is_emergency: bool,
        phone_verified_at: datetime | None,
        skip_balance_check: bool = False,
    ) -> tuple[bool, str | None, int, int, int]:
        period = month_period_start(now)
        self.ensure_account(user_id, period, allowance_microusd)
        reservation_id = f"res_{uuid.uuid4().hex}"
        if billing_lane == "owner_byok" or is_emergency or skip_balance_check:
            row = self._one(
                """
                SELECT allowance_microusd, reserved_microusd, settled_microusd
                FROM public.one_usage_allowance_accounts
                WHERE user_id = :user_id AND period_month = :period_month
                """,
                {"user_id": user_id, "period_month": period},
            )
            allow = int((row or {}).get("allowance_microusd") or allowance_microusd)
            used = int((row or {}).get("settled_microusd") or 0) + int(
                (row or {}).get("reserved_microusd") or 0
            )
            remaining = max(0, allow - used)
            reserve_amt = 0
        else:
            updated = self._one(
                """
                WITH target AS (
                    SELECT
                        user_id,
                        period_month,
                        LEAST(
                            :est,
                            GREATEST(0, allowance_microusd - settled_microusd - reserved_microusd)
                        ) AS delta_microusd
                    FROM public.one_usage_allowance_accounts
                    WHERE user_id = :user_id
                      AND period_month = :period_month
                    FOR UPDATE
                )
                UPDATE public.one_usage_allowance_accounts AS acc
                SET reserved_microusd = acc.reserved_microusd + target.delta_microusd,
                    phone_verified_at = COALESCE(acc.phone_verified_at, :phone_verified_at),
                    updated_at = NOW()
                FROM target
                WHERE acc.user_id = target.user_id
                  AND acc.period_month = target.period_month
                  AND target.delta_microusd > 0
                RETURNING
                    acc.allowance_microusd,
                    acc.reserved_microusd,
                    acc.settled_microusd,
                    target.delta_microusd AS reserved_delta
                """,
                {
                    "user_id": user_id,
                    "period_month": period,
                    "est": max(1, int(estimated_microusd)),
                    "phone_verified_at": phone_verified_at,
                },
            )
            if updated is None:
                return False, None, 0, 0, allowance_microusd
            allow = int(updated["allowance_microusd"])
            remaining = max(
                0, allow - int(updated["settled_microusd"]) - int(updated["reserved_microusd"])
            )
            reserve_amt = int(updated["reserved_delta"])

        self._exec(
            """
            INSERT INTO public.one_usage_allowance_ledger (
                reservation_id, user_id, period_month, usage_day, surface,
                project, model, billing_lane, sku, status, reserved_microusd, is_emergency
            )
            VALUES (
                :reservation_id, :user_id, :period_month, :usage_day, :surface,
                :project, :model, :billing_lane, :sku, 'reserved', :reserved_microusd, :is_emergency
            )
            """,
            {
                "reservation_id": reservation_id,
                "user_id": user_id,
                "period_month": period,
                "usage_day": now.date(),
                "surface": surface,
                "project": project,
                "model": model,
                "billing_lane": billing_lane,
                "sku": sku,
                "reserved_microusd": reserve_amt,
                "is_emergency": is_emergency,
            },
        )
        return True, reservation_id, reserve_amt, remaining, allow

    def settle(
        self,
        *,
        reservation_id: str,
        now: datetime,
        settled_microusd: int,
        incremental_payg_microusd: int,
        billing_lane: BillingLane | None,
        model: str | None,
        project: str | None,
        sku: str | None,
        prompt_tokens: int,
        cached_tokens: int,
        output_tokens: int,
        thoughts_tokens: int,
        audio_in_seconds: int,
        audio_out_seconds: int,
        audio_in_tokens: int,
        audio_out_tokens: int,
        drain_window_minutes: int,
        drain_pct_threshold: float,
    ) -> tuple[dict[str, Any] | None, bool, dict[str, Any] | None, bool]:
        settled_row = self._one(
            """
            UPDATE public.one_usage_allowance_ledger
            SET status = 'settled',
                billing_lane = COALESCE(:billing_lane, billing_lane),
                model = COALESCE(:model, model),
                project = COALESCE(:project, project),
                sku = COALESCE(:sku, sku),
                settled_microusd = :settled_microusd,
                incremental_payg_microusd = :incremental_payg_microusd,
                prompt_tokens = :prompt_tokens,
                cached_tokens = :cached_tokens,
                output_tokens = :output_tokens,
                thoughts_tokens = :thoughts_tokens,
                audio_in_seconds = :audio_in_seconds,
                audio_out_seconds = :audio_out_seconds,
                audio_in_tokens = :audio_in_tokens,
                audio_out_tokens = :audio_out_tokens,
                settled_at = :settled_at
            WHERE reservation_id = :reservation_id
              AND status = 'reserved'
            RETURNING *
            """,
            {
                "reservation_id": reservation_id,
                "billing_lane": billing_lane,
                "model": model,
                "project": project,
                "sku": sku,
                "settled_microusd": max(0, settled_microusd),
                "incremental_payg_microusd": max(0, incremental_payg_microusd),
                "prompt_tokens": max(0, prompt_tokens),
                "cached_tokens": max(0, cached_tokens),
                "output_tokens": max(0, output_tokens),
                "thoughts_tokens": max(0, thoughts_tokens),
                "audio_in_seconds": max(0, audio_in_seconds),
                "audio_out_seconds": max(0, audio_out_seconds),
                "audio_in_tokens": max(0, audio_in_tokens),
                "audio_out_tokens": max(0, audio_out_tokens),
                "settled_at": now,
            },
        )
        if settled_row is None:
            existing = self._one(
                "SELECT * FROM public.one_usage_allowance_ledger WHERE reservation_id = :id",
                {"id": reservation_id},
            )
            if existing is None:
                return None, False, None, False
            acc = self._one(
                """
                SELECT * FROM public.one_usage_allowance_accounts
                WHERE user_id = :user_id AND period_month = :period_month
                """,
                {
                    "user_id": existing["user_id"],
                    "period_month": existing["period_month"],
                },
            )
            return existing, True, acc, False

        is_voice = (
            settled_row["surface"] == "live_voice"
            or settled_row["billing_lane"] == "live_voice_payg"
        )
        charge = (
            0
            if settled_row["billing_lane"] == "owner_byok"
            else int(settled_row["settled_microusd"])
        )
        acc = self._one(
            """
            UPDATE public.one_usage_allowance_accounts
            SET reserved_microusd = GREATEST(0, reserved_microusd - :reserved_microusd),
                settled_microusd = settled_microusd + :charge,
                text_settled_microusd = text_settled_microusd + :text_charge,
                voice_settled_microusd = voice_settled_microusd + :voice_charge,
                text_tokens_total = text_tokens_total + :tokens_total,
                voice_audio_in_seconds = voice_audio_in_seconds + :audio_in_seconds,
                voice_audio_out_seconds = voice_audio_out_seconds + :audio_out_seconds,
                updated_at = NOW()
            WHERE user_id = :user_id AND period_month = :period_month
            RETURNING *
            """,
            {
                "user_id": settled_row["user_id"],
                "period_month": settled_row["period_month"],
                "reserved_microusd": int(settled_row["reserved_microusd"]),
                "charge": charge,
                "text_charge": 0 if is_voice else charge,
                "voice_charge": charge if is_voice else 0,
                "tokens_total": int(settled_row["prompt_tokens"])
                + int(settled_row["output_tokens"])
                + int(settled_row["thoughts_tokens"]),
                "audio_in_seconds": int(settled_row["audio_in_seconds"]),
                "audio_out_seconds": int(settled_row["audio_out_seconds"]),
            },
        )
        self._exec(
            """
            INSERT INTO public.one_usage_reconciliation_daily (
                usage_day, project, model, billing_lane, sku,
                turns_count, prompt_tokens, cached_tokens, output_tokens, thoughts_tokens,
                audio_in_seconds, audio_out_seconds, settled_microusd, incremental_payg_microusd
            )
            VALUES (
                :usage_day, :project, :model, :billing_lane, :sku,
                1, :prompt_tokens, :cached_tokens, :output_tokens, :thoughts_tokens,
                :audio_in_seconds, :audio_out_seconds, :settled_microusd, :incremental_payg_microusd
            )
            ON CONFLICT (usage_day, project, model, billing_lane, sku)
            DO UPDATE SET
                turns_count = public.one_usage_reconciliation_daily.turns_count + 1,
                prompt_tokens = public.one_usage_reconciliation_daily.prompt_tokens + EXCLUDED.prompt_tokens,
                cached_tokens = public.one_usage_reconciliation_daily.cached_tokens + EXCLUDED.cached_tokens,
                output_tokens = public.one_usage_reconciliation_daily.output_tokens + EXCLUDED.output_tokens,
                thoughts_tokens = public.one_usage_reconciliation_daily.thoughts_tokens + EXCLUDED.thoughts_tokens,
                audio_in_seconds = public.one_usage_reconciliation_daily.audio_in_seconds + EXCLUDED.audio_in_seconds,
                audio_out_seconds = public.one_usage_reconciliation_daily.audio_out_seconds + EXCLUDED.audio_out_seconds,
                settled_microusd = public.one_usage_reconciliation_daily.settled_microusd + EXCLUDED.settled_microusd,
                incremental_payg_microusd = public.one_usage_reconciliation_daily.incremental_payg_microusd + EXCLUDED.incremental_payg_microusd,
                updated_at = NOW()
            """,
            {
                "usage_day": settled_row["usage_day"],
                "project": settled_row["project"],
                "model": settled_row["model"],
                "billing_lane": settled_row["billing_lane"],
                "sku": settled_row["sku"],
                "prompt_tokens": int(settled_row["prompt_tokens"]),
                "cached_tokens": int(settled_row["cached_tokens"]),
                "output_tokens": int(settled_row["output_tokens"]),
                "thoughts_tokens": int(settled_row["thoughts_tokens"]),
                "audio_in_seconds": int(settled_row["audio_in_seconds"]),
                "audio_out_seconds": int(settled_row["audio_out_seconds"]),
                "settled_microusd": int(settled_row["settled_microusd"]),
                "incremental_payg_microusd": int(settled_row["incremental_payg_microusd"]),
            },
        )
        rapid = self._check_rapid_voice_drain(
            str(settled_row["user_id"]),
            now,
            int((acc or {}).get("allowance_microusd") or 0),
            drain_window_minutes,
            drain_pct_threshold,
        )
        return settled_row, False, acc, rapid

    def release(self, reservation_id: str, now: datetime) -> bool:
        released = self._one(
            """
            UPDATE public.one_usage_allowance_ledger
            SET status = 'released', settled_at = :now
            WHERE reservation_id = :reservation_id AND status = 'reserved'
            RETURNING user_id, period_month, reserved_microusd
            """,
            {"reservation_id": reservation_id, "now": now},
        )
        if released is None:
            return False
        self._exec(
            """
            UPDATE public.one_usage_allowance_accounts
            SET reserved_microusd = GREATEST(0, reserved_microusd - :reserved_microusd),
                updated_at = NOW()
            WHERE user_id = :user_id AND period_month = :period_month
            """,
            {
                "user_id": released["user_id"],
                "period_month": released["period_month"],
                "reserved_microusd": int(released["reserved_microusd"]),
            },
        )
        return True

    def _check_rapid_voice_drain(
        self,
        user_id: str,
        now: datetime,
        allowance_microusd: int,
        window_minutes: int,
        pct_threshold: float,
    ) -> bool:
        if allowance_microusd <= 0:
            return False
        row = self._one(
            """
            SELECT COALESCE(SUM(settled_microusd), 0) AS recent_voice
            FROM public.one_usage_allowance_ledger
            WHERE user_id = :user_id
              AND status = 'settled'
              AND (surface = 'live_voice' OR billing_lane = 'live_voice_payg')
              AND COALESCE(settled_at, created_at) >= :cutoff
            """,
            {
                "user_id": user_id,
                "cutoff": now - timedelta(minutes=window_minutes),
            },
        )
        recent = int((row or {}).get("recent_voice") or 0)
        return ((recent / allowance_microusd) * 100.0) >= pct_threshold

    def snapshot_account(
        self,
        *,
        user_id: str,
        now: datetime,
        allowance_microusd: int,
        drain_window_minutes: int,
        drain_pct_threshold: float,
    ) -> tuple[dict[str, Any], bool]:
        period = month_period_start(now)
        self.ensure_account(user_id, period, allowance_microusd)
        row = self._one(
            """
            SELECT * FROM public.one_usage_allowance_accounts
            WHERE user_id = :user_id AND period_month = :period_month
            """,
            {"user_id": user_id, "period_month": period},
        ) or {
            "user_id": user_id,
            "period_month": period,
            "allowance_microusd": allowance_microusd,
            "reserved_microusd": 0,
            "settled_microusd": 0,
            "text_settled_microusd": 0,
            "voice_settled_microusd": 0,
            "text_tokens_total": 0,
            "voice_audio_in_seconds": 0,
            "voice_audio_out_seconds": 0,
        }
        rapid = self._check_rapid_voice_drain(
            user_id,
            now,
            int(row["allowance_microusd"]),
            drain_window_minutes,
            drain_pct_threshold,
        )
        return row, rapid

    def reconciliation_rows(self, usage_day: date | None = None) -> list[dict[str, Any]]:
        if usage_day is not None:
            raw_rows = self._exec(
                """
                SELECT usage_day, project, model, billing_lane, sku,
                       turns_count, prompt_tokens, cached_tokens, output_tokens, thoughts_tokens,
                       audio_in_seconds, audio_out_seconds, settled_microusd, incremental_payg_microusd
                FROM public.one_usage_reconciliation_daily
                WHERE usage_day = :usage_day
                ORDER BY usage_day, project, model, billing_lane, sku
                """,
                {"usage_day": usage_day},
            )
        else:
            raw_rows = self._exec(
                """
                SELECT usage_day, project, model, billing_lane, sku,
                       turns_count, prompt_tokens, cached_tokens, output_tokens, thoughts_tokens,
                       audio_in_seconds, audio_out_seconds, settled_microusd, incremental_payg_microusd
                FROM public.one_usage_reconciliation_daily
                WHERE usage_day >= CURRENT_DATE - INTERVAL '30 days'
                ORDER BY usage_day DESC, project, model, billing_lane, sku
                """,
                {},
            )
        return [
            {
                "usageDay": str(r["usage_day"]),
                "project": str(r["project"]),
                "model": str(r["model"]),
                "billingLane": str(r["billing_lane"]),
                "sku": str(r["sku"]),
                "turnsCount": int(r["turns_count"]),
                "promptTokens": int(r["prompt_tokens"]),
                "cachedTokens": int(r["cached_tokens"]),
                "outputTokens": int(r["output_tokens"]),
                "thoughtsTokens": int(r["thoughts_tokens"]),
                "audioInSeconds": int(r["audio_in_seconds"]),
                "audioOutSeconds": int(r["audio_out_seconds"]),
                "settledUsd": round(int(r["settled_microusd"]) / MICROUSD_PER_USD, 6),
                "incrementalPaygUsd": round(
                    int(r["incremental_payg_microusd"]) / MICROUSD_PER_USD, 6
                ),
            }
            for r in raw_rows
        ]


# ---------------------------------------------------------------------------
# Public service facade
# ---------------------------------------------------------------------------


class OneUsageAllowanceService:
    """Authoritative reconciled usage, allowance, spillover guard, and voice lease service."""

    def __init__(
        self,
        *,
        db: Any = None,
        use_memory: bool | None = None,
        clock: Callable[[], datetime] | None = None,
        alert_observer: Callable[[SpilloverAlertEvent], None] | None = None,
    ) -> None:
        self._db = db
        self._use_memory = use_memory
        self._clock = clock or (lambda: datetime.now(UTC))
        self._alert_observer = alert_observer
        self._memory = _InMemoryLedgerBackend()
        self._postgres_fallback_warned = False

    def _now(self, now: datetime | None = None) -> datetime:
        return _utc_now(now or self._clock())

    def _resolve_backend(self) -> _InMemoryLedgerBackend | _PostgresLedgerBackend:
        if self._db is not None:
            return _PostgresLedgerBackend(self._db)
        if self._use_memory is True:
            return self._memory
        storage_env = str(os.getenv("ONE_USAGE_LEDGER_STORAGE") or "").strip().lower()
        if storage_env == "memory":
            return self._memory
        if self._use_memory is None and os.getenv("PYTEST_CURRENT_TEST"):
            return self._memory
        try:
            from db.db_client import get_db

            return _PostgresLedgerBackend(get_db())
        except Exception:  # noqa: BLE001 - safe fallback before migration or in offline dev
            if not self._postgres_fallback_warned:
                self._postgres_fallback_warned = True
                logger.warning("one_usage.ledger_db_unavailable_fallback_memory")
            return self._memory

    def _run_with_fallback(self, fn: Callable[[Any], Any]) -> Any:
        backend = self._resolve_backend()
        try:
            return fn(backend)
        except Exception as exc:  # noqa: BLE001 - never break runtime if parked migration 991 is pending
            if isinstance(backend, _PostgresLedgerBackend) and (
                _is_missing_usage_table_error(exc) or self._db is None
            ):
                if not self._postgres_fallback_warned:
                    self._postgres_fallback_warned = True
                    event_name = (
                        "one_usage.ledger_tables_missing_fallback_memory"
                        if _is_missing_usage_table_error(exc)
                        else "one_usage.ledger_query_fallback_memory"
                    )
                    logger.warning("%s err=%s", event_name, type(exc).__name__)
                return fn(self._memory)
            raise

    def evaluate_spillover_guard(self, *, now: datetime | None = None) -> SpilloverGuardStatus:
        """Evaluate rolling 24h incremental PAYG spend and emit structured threshold alerts."""
        ts = self._now(now)
        cfg = UsageConfig.from_environment()
        rolling_24h, rolling_1h = self._run_with_fallback(lambda b: b.rolling_payg_spend(ts))
        ceiling = cfg.spillover_24h_ceiling_microusd
        ceiling_enabled = ceiling > 0
        utilization_pct = round((rolling_24h / ceiling) * 100.0, 2) if ceiling_enabled else 0.0
        ceiling_tripped = ceiling_enabled and rolling_24h >= ceiling

        day_key = ts.date().isoformat()
        hour_key = ts.strftime("%Y-%m-%dT%H")
        candidates: list[
            tuple[
                str,
                Literal[
                    "threshold_50",
                    "threshold_75",
                    "threshold_90",
                    "ceiling_tripped",
                    "hourly_burn_spike",
                ],
            ]
        ] = []
        if ceiling_enabled:
            if utilization_pct >= 50.0:
                candidates.append((f"{day_key}:threshold_50", "threshold_50"))
            if utilization_pct >= 75.0:
                candidates.append((f"{day_key}:threshold_75", "threshold_75"))
            if utilization_pct >= 90.0:
                candidates.append((f"{day_key}:threshold_90", "threshold_90"))
            if ceiling_tripped:
                candidates.append((f"{day_key}:ceiling_tripped", "ceiling_tripped"))
        if (
            cfg.spillover_hourly_spike_microusd > 0
            and rolling_1h >= cfg.spillover_hourly_spike_microusd
        ):
            candidates.append((f"{hour_key}:hourly_burn_spike", "hourly_burn_spike"))

        emitted: list[SpilloverAlertEvent] = []
        for alert_key, alert_kind in candidates:
            event = SpilloverAlertEvent(
                alert_key=alert_key,
                alert_kind=alert_kind,
                rolling_24h_microusd=rolling_24h,
                ceiling_microusd=ceiling,
                hourly_burn_microusd=rolling_1h,
                created_at_iso=ts.isoformat().replace("+00:00", "Z"),
            )

            def _record(backend: Any, alert_event: SpilloverAlertEvent = event) -> bool:
                return bool(backend.record_alert_if_new(alert_event))

            is_new = bool(self._run_with_fallback(_record))
            if is_new:
                emitted.append(event)
                logger.warning(
                    "one_usage.spillover_alert kind=%s rolling_24h_usd=%.2f ceiling_usd=%.2f "
                    "utilization_pct=%.1f hourly_burn_usd=%.2f",
                    event.alert_kind,
                    event.rolling_24h_microusd / MICROUSD_PER_USD,
                    event.ceiling_microusd / MICROUSD_PER_USD,
                    utilization_pct,
                    event.hourly_burn_microusd / MICROUSD_PER_USD,
                )
                if self._alert_observer is not None:
                    self._alert_observer(event)

        return SpilloverGuardStatus(
            rolling_24h_microusd=rolling_24h,
            ceiling_microusd=ceiling,
            hourly_burn_microusd=rolling_1h,
            hourly_spike_microusd=cfg.spillover_hourly_spike_microusd,
            utilization_pct=utilization_pct,
            ceiling_tripped=ceiling_tripped,
            emitted_alerts=tuple(emitted),
        )

    async def reserve_turn(
        self,
        *,
        user_id: str,
        surface: UsageSurface,
        project: str,
        model: str,
        billing_lane: BillingLane | str | None = None,
        provider: str = "vertex",
        estimated_microusd: int | None = None,
        owner_byok: bool = False,
        is_emergency: bool = False,
        require_verified_phone: bool = True,
        identity_service: Any = None,
        now: datetime | None = None,
    ) -> ReserveResult:
        """Atomically verify eligibility, spillover ceiling, and reserve monthly allowance."""
        ts = self._now(now)
        cfg = UsageConfig.from_environment()
        lane = normalize_billing_lane(billing_lane, surface=surface, owner_byok=owner_byok)
        sku = resolve_billing_sku(
            model=model, billing_lane=lane, surface=surface, provider=provider
        )
        est = (
            (
                DEFAULT_VOICE_RESERVE_MICROUSD
                if surface == "live_voice"
                else DEFAULT_TEXT_RESERVE_MICROUSD
            )
            if estimated_microusd is None
            else max(0, int(estimated_microusd))
        )

        if lane == "owner_byok":
            admitted, res_id, reserved, remaining, allow = await asyncio.to_thread(
                self._run_with_fallback,
                lambda b: b.reserve(
                    user_id=user_id,
                    now=ts,
                    allowance_microusd=cfg.monthly_allowance_microusd,
                    surface=surface,
                    project=project or "owner_byok",
                    model=model or "owner_byok",
                    billing_lane="owner_byok",
                    sku=sku,
                    estimated_microusd=0,
                    is_emergency=is_emergency,
                    phone_verified_at=None,
                ),
            )
            return ReserveResult(
                admitted=admitted,
                reservation_id=res_id,
                billing_lane="owner_byok",
                sku=sku,
                reserved_microusd=reserved,
                remaining_microusd=remaining,
                allowance_microusd=allow,
                bypass_reason="owner_byok",
            )

        phone_verified_at: datetime | None = None
        if require_verified_phone and not is_emergency:
            verdict = await verify_unique_phone_for_allocation(
                user_id, identity_service=identity_service
            )
            if not verdict.admitted and cfg.enforcement_mode == "enforce":
                code = verdict.refusal_code or PHONE_NOT_VERIFIED_CODE
                msg = (
                    "This phone number is already linked to another active One account."
                    if code == PHONE_NOT_UNIQUE_CODE
                    else "Verify your phone number to unlock your monthly One allowance."
                )
                return ReserveResult(
                    admitted=False,
                    reservation_id=None,
                    billing_lane=lane,
                    sku=sku,
                    reserved_microusd=0,
                    remaining_microusd=0,
                    allowance_microusd=cfg.monthly_allowance_microusd,
                    code=code,
                    message=msg,
                    retryable=False,
                )
            if verdict.verified:
                phone_verified_at = ts

        # Catastrophic rolling 24h emergency spillover guard: pauses ONLY runaway PAYG
        # overflow while keeping reserved Helium GSU (`gsu_dedicated`) and safety/SOS flowing.
        if lane in PAYG_SPILLOVER_LANES and not is_emergency:
            spillover = await asyncio.to_thread(self.evaluate_spillover_guard, now=ts)
            if spillover.ceiling_tripped and cfg.enforcement_mode == "enforce":
                return ReserveResult(
                    admitted=False,
                    reservation_id=None,
                    billing_lane=lane,
                    sku=sku,
                    reserved_microusd=0,
                    remaining_microusd=0,
                    allowance_microusd=cfg.monthly_allowance_microusd,
                    code=ONE_HIGH_DEMAND_CODE,
                    message=HIGH_DEMAND_PUBLIC_MESSAGE,
                    retryable=True,
                )

        admitted, res_id, reserved, remaining, allow = await asyncio.to_thread(
            self._run_with_fallback,
            lambda b: b.reserve(
                user_id=user_id,
                now=ts,
                allowance_microusd=cfg.monthly_allowance_microusd,
                surface=surface,
                project=project or "unknown",
                model=model or "gemini-helium",
                billing_lane=lane,
                sku=sku,
                estimated_microusd=est,
                is_emergency=is_emergency,
                phone_verified_at=phone_verified_at,
            ),
        )
        if not admitted and cfg.enforcement_mode == "enforce":
            return ReserveResult(
                admitted=False,
                reservation_id=None,
                billing_lane=lane,
                sku=sku,
                reserved_microusd=0,
                remaining_microusd=0,
                allowance_microusd=allow,
                code=ONE_ALLOWANCE_EXHAUSTED_CODE,
                message=ALLOWANCE_EXHAUSTED_PUBLIC_MESSAGE,
                retryable=False,
            )
        bypass: str | None = None
        if is_emergency:
            bypass = "sos_exempt"
        elif not admitted:
            bypass = "observe_mode"
        return ReserveResult(
            admitted=True,
            reservation_id=res_id,
            billing_lane=lane,
            sku=sku,
            reserved_microusd=reserved,
            remaining_microusd=remaining,
            allowance_microusd=allow,
            bypass_reason=bypass,
        )

    def settle_turn_sync(
        self,
        *,
        reservation_id: str | None = None,
        user_id: str | None = None,
        surface: UsageSurface = "text_chat",
        project: str | None = None,
        model: str | None = None,
        billing_lane: BillingLane | str | None = None,
        provider: str = "vertex",
        owner_byok: bool = False,
        is_emergency: bool = False,
        prompt_tokens: int = 0,
        cached_tokens: int = 0,
        output_tokens: int = 0,
        thoughts_tokens: int = 0,
        audio_in_seconds: float = 0.0,
        audio_out_seconds: float = 0.0,
        audio_in_tokens: int = 0,
        audio_out_tokens: int = 0,
        actual_microusd: int | None = None,
        now: datetime | None = None,
    ) -> SettlementResult | None:
        """Synchronously settle exact post-turn cost (safe from TurnTiming.log or async)."""
        ts = self._now(now)
        cfg = UsageConfig.from_environment()
        lane = normalize_billing_lane(billing_lane, surface=surface, owner_byok=owner_byok)
        sku = resolve_billing_sku(
            model=model, billing_lane=lane, surface=surface, provider=provider
        )

        # If caller had no pre-turn reservation (e.g. post-hoc TurnTiming settlement
        # or periodic Live Voice incremental slice), create a zero-reserve ledger row first.
        res_id = reservation_id
        if not res_id:
            if not user_id:
                return None
            _, res_id, _, _, _ = self._run_with_fallback(
                lambda b: b.reserve(
                    user_id=user_id,
                    now=ts,
                    allowance_microusd=cfg.monthly_allowance_microusd,
                    surface=surface,
                    project=project or "unknown",
                    model=model or "gemini-helium",
                    billing_lane=lane,
                    sku=sku,
                    estimated_microusd=0,
                    is_emergency=is_emergency,
                    phone_verified_at=None,
                    skip_balance_check=True,
                )
            )
            if not res_id:
                return None

        billed_audio_in_tok = max(0, int(audio_in_tokens))
        billed_audio_out_tok = max(0, int(audio_out_tokens))
        if lane == "owner_byok":
            settled = 0
        elif actual_microusd is not None:
            settled = max(0, int(actual_microusd))
        elif surface == "live_voice" or lane == "live_voice_payg":
            settled, billed_audio_in_tok, billed_audio_out_tok = estimate_live_voice_cost_microusd(
                provider=provider,
                audio_in_seconds=audio_in_seconds,
                audio_out_seconds=audio_out_seconds,
                audio_in_tokens=audio_in_tokens,
                audio_out_tokens=audio_out_tokens,
                text_in_tokens=prompt_tokens,
                text_out_tokens=output_tokens + thoughts_tokens,
            )
        else:
            settled = estimate_text_cost_microusd(
                model_id=model,
                prompt_tokens=prompt_tokens,
                cached_tokens=cached_tokens,
                output_tokens=output_tokens,
                thoughts_tokens=thoughts_tokens,
            )

        incremental_payg = settled if lane in PAYG_SPILLOVER_LANES else 0

        row, already_settled, acc, rapid_drain = self._run_with_fallback(
            lambda b: b.settle(
                reservation_id=res_id,
                now=ts,
                settled_microusd=settled,
                incremental_payg_microusd=incremental_payg,
                billing_lane=lane,
                model=model,
                project=project,
                sku=sku,
                prompt_tokens=prompt_tokens,
                cached_tokens=cached_tokens,
                output_tokens=output_tokens,
                thoughts_tokens=thoughts_tokens,
                audio_in_seconds=math.ceil(max(0.0, float(audio_in_seconds))),
                audio_out_seconds=math.ceil(max(0.0, float(audio_out_seconds))),
                audio_in_tokens=billed_audio_in_tok,
                audio_out_tokens=billed_audio_out_tok,
                drain_window_minutes=cfg.voice_rapid_drain_window_minutes,
                drain_pct_threshold=cfg.voice_rapid_drain_pct,
            )
        )
        if row is None:
            return None

        spillover = self.evaluate_spillover_guard(now=ts)
        allow = _acc_int(acc, "allowance_microusd", cfg.monthly_allowance_microusd)
        used = _acc_int(acc, "settled_microusd", 0) + _acc_int(acc, "reserved_microusd", 0)
        remaining_pct = (
            round(max(0.0, min(100.0, ((allow - used) / allow) * 100.0)), 1) if allow > 0 else 0.0
        )
        final_lane = _row_str(row, "billing_lane", lane)
        final_sku = _row_str(row, "sku", sku)
        return SettlementResult(
            reservation_id=res_id,
            already_settled=already_settled,
            billing_lane=final_lane,  # type: ignore[arg-type]
            sku=final_sku,
            settled_microusd=_row_int(row, "settled_microusd", settled),
            incremental_payg_microusd=_row_int(row, "incremental_payg_microusd", incremental_payg),
            remaining_pct=remaining_pct,
            rapid_voice_drain=rapid_drain,
            high_demand_active=spillover.ceiling_tripped,
            emitted_alerts=spillover.emitted_alerts,
        )

    async def settle_turn(self, **kwargs: Any) -> SettlementResult | None:
        return await asyncio.to_thread(self.settle_turn_sync, **kwargs)

    def release_reservation_sync(self, reservation_id: str, *, now: datetime | None = None) -> bool:
        ts = self._now(now)
        return bool(self._run_with_fallback(lambda b: b.release(reservation_id, ts)))

    async def release_reservation(
        self, reservation_id: str, *, now: datetime | None = None
    ) -> bool:
        return await asyncio.to_thread(self.release_reservation_sync, reservation_id, now=now)

    async def get_allowance_status(
        self,
        user_id: str,
        *,
        identity_service: Any = None,
        owner_byok: bool = False,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        """Build the unified mascot-pane monthly allowance snapshot for ``user_id``."""
        ts = self._now(now)
        cfg = UsageConfig.from_environment()
        acc, rapid_drain = await asyncio.to_thread(
            self._run_with_fallback,
            lambda b: b.snapshot_account(
                user_id=user_id,
                now=ts,
                allowance_microusd=cfg.monthly_allowance_microusd,
                drain_window_minutes=cfg.voice_rapid_drain_window_minutes,
                drain_pct_threshold=cfg.voice_rapid_drain_pct,
            ),
        )
        spillover = await asyncio.to_thread(self.evaluate_spillover_guard, now=ts)

        phone_verified = True
        if cfg.phone_gate_enabled:
            try:
                verdict = await verify_unique_phone_for_allocation(
                    user_id, identity_service=identity_service, require_uniqueness_lookup=False
                )
                phone_verified = verdict.admitted
            except Exception:  # noqa: BLE001 - status read must stay resilient
                phone_verified = _acc_val(acc, "phone_verified_at") is not None

        allow = max(1, _acc_int(acc, "allowance_microusd", cfg.monthly_allowance_microusd))
        settled = _acc_int(acc, "settled_microusd", 0)
        reserved = _acc_int(acc, "reserved_microusd", 0)
        used = max(0, settled + reserved)
        remaining = max(0, allow - used)
        remaining_pct = round(max(0.0, min(100.0, (remaining / allow) * 100.0)), 1)
        used_pct = round(max(0.0, min(100.0, 100.0 - remaining_pct)), 1)
        exhausted = remaining <= 0 and not owner_byok

        text_settled = _acc_int(acc, "text_settled_microusd", 0)
        voice_settled = _acc_int(acc, "voice_settled_microusd", 0)
        voice_in_s = _acc_int(acc, "voice_audio_in_seconds", 0)
        voice_out_s = _acc_int(acc, "voice_audio_out_seconds", 0)
        tokens_remaining_approx = int(
            (remaining / _APPROX_BLENDED_MICROUSD_PER_1M_TOKENS) * 1_000_000
        )

        if owner_byok:
            status_label = "own_key"
        elif spillover.ceiling_tripped:
            status_label = "high_demand"
        elif exhausted:
            status_label = "exhausted"
        elif remaining_pct <= 20.0:
            status_label = "low"
        else:
            status_label = "healthy"

        return {
            "periodMonth": month_period_start(ts).strftime("%Y-%m"),
            "resetAt": next_month_reset_iso(ts),
            "remainingPct": 100.0 if owner_byok else remaining_pct,
            "usedPct": 0.0 if owner_byok else used_pct,
            "exhausted": exhausted,
            "tokensRemainingApprox": tokens_remaining_approx,
            "allowanceStatus": status_label,
            "highDemandActive": spillover.ceiling_tripped and not owner_byok,
            "highDemandCode": ONE_HIGH_DEMAND_CODE
            if (spillover.ceiling_tripped and not owner_byok)
            else None,
            "highDemandMessage": HIGH_DEMAND_PUBLIC_MESSAGE
            if (spillover.ceiling_tripped and not owner_byok)
            else None,
            "rapidVoiceDrain": rapid_drain and not owner_byok,
            "rapidVoiceDrainMessage": RAPID_VOICE_DRAIN_PUBLIC_MESSAGE
            if (rapid_drain and not owner_byok)
            else None,
            "phoneVerified": phone_verified,
            "upgradeHref": "/one/profile/preferences/gemini",
            "breakdown": {
                "textPctOfAllowance": round(min(100.0, (text_settled / allow) * 100.0), 1),
                "voicePctOfAllowance": round(min(100.0, (voice_settled / allow) * 100.0), 1),
                "voiceMinutesUsed": round((voice_in_s + voice_out_s) / 60.0, 1),
            },
        }

    async def get_reconciliation_report(
        self,
        *,
        usage_day: date | None = None,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        """Return cloud-bill reconciliation buckets and rolling 24h PAYG guard posture."""
        ts = self._now(now)
        rows = await asyncio.to_thread(
            self._run_with_fallback, lambda b: b.reconciliation_rows(usage_day)
        )
        spillover = await asyncio.to_thread(self.evaluate_spillover_guard, now=ts)
        return {
            "generatedAt": ts.isoformat().replace("+00:00", "Z"),
            "spilloverGuard": {
                "rolling24hUsd": round(spillover.rolling_24h_microusd / MICROUSD_PER_USD, 6),
                "ceilingUsd": round(spillover.ceiling_microusd / MICROUSD_PER_USD, 2),
                "hourlyBurnUsd": round(spillover.hourly_burn_microusd / MICROUSD_PER_USD, 6),
                "hourlySpikeUsd": round(spillover.hourly_spike_microusd / MICROUSD_PER_USD, 2),
                "utilizationPct": spillover.utilization_pct,
                "ceilingTripped": spillover.ceiling_tripped,
            },
            "buckets": rows,
        }

    # --- Single active Live Voice socket guard (bounded TTL lease) -----------

    def acquire_voice_socket(
        self,
        user_id: str,
        session_id: str,
        *,
        ttl_seconds: float = 120.0,
        force_preempt: bool = False,
    ) -> bool:
        import time

        return self._memory.acquire_voice_socket(
            user_id,
            session_id,
            ttl_seconds=ttl_seconds,
            now_mono=time.monotonic(),
            force_preempt=force_preempt,
        )

    def heartbeat_voice_socket(
        self, user_id: str, session_id: str, *, ttl_seconds: float = 120.0
    ) -> None:
        import time

        self._memory.heartbeat_voice_socket(
            user_id, session_id, ttl_seconds=ttl_seconds, now_mono=time.monotonic()
        )

    def release_voice_socket(self, user_id: str, session_id: str) -> None:
        self._memory.release_voice_socket(user_id, session_id)

    def force_release_voice_socket(self, user_id: str) -> None:
        self._memory.force_release_voice_socket(user_id)

    def reset_for_tests(self) -> None:
        self._memory.reset()


def _acc_val(acc: Any, key: str) -> Any:
    if acc is None:
        return None
    if isinstance(acc, dict):
        return acc.get(key)
    return getattr(acc, key, None)


def _acc_int(acc: Any, key: str, default: int) -> int:
    val = _acc_val(acc, key)
    return int(val) if val is not None else default


def _row_int(row: Any, key: str, default: int) -> int:
    val = _acc_val(row, key)
    return int(val) if val is not None else default


def _row_str(row: Any, key: str, default: str) -> str:
    val = _acc_val(row, key)
    return str(val) if val else default


_SERVICE_LOCK = threading.Lock()
_DEFAULT_SERVICE: OneUsageAllowanceService | None = None


def get_usage_allowance_service() -> OneUsageAllowanceService:
    global _DEFAULT_SERVICE
    with _SERVICE_LOCK:
        if _DEFAULT_SERVICE is None:
            _DEFAULT_SERVICE = OneUsageAllowanceService()
        return _DEFAULT_SERVICE


def set_usage_allowance_service(service: OneUsageAllowanceService | None) -> None:
    """Attach or reset the process usage allowance singleton (primarily for tests)."""
    global _DEFAULT_SERVICE
    with _SERVICE_LOCK:
        _DEFAULT_SERVICE = service
