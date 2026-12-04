"""Context-aware Lifecycle & Unfinished-Work Reminder Email Engine.

Drives calm, high-signal, privacy-preserving reminder emails across Hussh One's
non-message subagents while strictly preventing inbox spam:
- Hard exclusion of Message Agent (`messages`, `circle_chat`, `direct_message`)
  and Feed notifications at both SQL and Python layers.
- Phase 1 Server-Authoritative Location triggers (`LOC-1..LOC-5`):
  - `location.checkin_expired` (`LOC-1a` / `LOC-1b`): reminds owners who forgot
    to check out after their check-in duration ended, transiently resolving the
    public venue name from `one_location_nearby_visits` in RAM at send time
    while automatically redacting `SENSITIVE_PLACE_TYPES` and never persisting
    plaintext place names or coordinates in the outbox.
  - `location.share_expired_recipient` (`LOC-2`): notifies a live-location
    recipient ONLY after natural `expires_at` expiry (NEVER when revoked early!)
    and ONLY if the recipient actually viewed the share.
  - `location.access_request_pending` (`LOC-3`): unanswered location/extension
    request pending >= 15 min.
  - `location.chat_plan_unconfirmed` (`LOC-4`): unconfirmed Location action plan.
  - `location.invite_expiring` (`LOC-5`): unclaimed Location invite expiring soon.
- Tier-B Zero-PII Checkpoint evaluator covering half-cooked work across all
  10 allowed subagents (Career, Finance, Mail, Calendar, Files, Consent,
  Connect, Wallet, Memory, Location).
- Anti-spam invariants:
  - Deterministic entity deduplication (`UNIQUE(owner_user_id, dedup_key)`).
  - Pre-send live state re-verification inside the claim transaction.
  - Rolling 24h global cap (`2` normal / `3` hard ceiling with urgent cues),
    6h per-subagent cooldown, 30m discovery-guide de-confliction, 5m active-user
    suppression, timezone-aware quiet hours (22:00–08:00 local for normal items),
    and smart multi-item coalescing (2+ normal items -> 1 combined email).
  - Crash-safe claim-before-send (`sending` -> `accepted` | `uncertain`; never
    retries ambiguous provider outcomes).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from typing import Any
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from db.connection import get_pool
from hushh_mcp.operons.location.place_rating_policy import SENSITIVE_PLACE_TYPES
from hushh_mcp.operons.location.policy import format_duration_label
from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionLifecycleService,
    account_deletion_user_hash,
)
from hushh_mcp.services.one_email_collection_templates import (
    CoalescedReminderItem,
    RenderedLifecycleEmail,
    render_coalesced_lifecycle_reminder_email,
    render_lifecycle_reminder_email,
)
from hushh_mcp.services.one_workflow_checkpoints_service import (
    ALLOWED_LIFECYCLE_SUBAGENTS,
    BLOCKED_LIFECYCLE_SUBAGENTS,
    normalize_resume_path,
    normalize_subagent_key,
)
from hushh_mcp.services.signup_welcome_email_service import (
    _ONE_SENDER_EMAIL,
    get_signup_welcome_email_service,
    resolve_one_public_origin,
    welcome_unsubscribe_authority,
)
from hushh_mcp.services.subagent_discovery_email_service import (
    OwnerIdentityLookupUnavailableError,
    _resolve_owner_verified_email,
)
from hushh_mcp.services.support_email_service import (
    SupportEmailConfig,
    SupportEmailDeliveryUncertainError,
    SupportEmailNotConfiguredError,
    SupportEmailSendError,
)

logger = logging.getLogger(__name__)

# Anti-spam policy constants (approved defaults)
DAILY_NORMAL_CAP = 2
DAILY_HARD_CAP = 3
SUBAGENT_COOLDOWN_HOURS = 6
DISCOVERY_DECONFLICT_MINUTES = 30
ACTIVE_SESSION_GRACE_MINUTES = 5
ACTIVE_SESSION_DEFER_MINUTES = 10
QUIET_HOURS_START = 22  # 10:00 PM local
QUIET_HOURS_END = 8  # 8:00 AM local
URGENT_QUIET_BYPASS_MAX_AGE_HOURS = 3
CHECKIN_EXPIRE_GRACE_MINUTES = 2
SHARE_EXPIRE_GRACE_MINUTES = 2
LOCATION_LOOKBACK_HOURS = 4
REQUEST_PENDING_WAIT_MINUTES = 15
PLAN_PENDING_WAIT_MINUTES = 15
_MAX_TOKEN_CLOCK_SKEW_SECONDS = 300

_LIFECYCLE_UNSUB_RE = re.compile(
    r"^lifecycle\.([0-9a-f]{64})\.([1-9][0-9]{6,15})\.(0|[0-9a-f]{32})\.([a-z]{3,20})\.([0-9a-f]{64})$"
)

_SUBAGENT_SECTION_LABELS: dict[str, str] = {
    "location": "Location",
    "mail": "Mail",
    "calendar": "Calendar",
    "finance": "Finance",
    "files": "Documents",
    "consent": "Privacy & Access",
    "connect": "Advisor",
    "wallet": "Wallet",
    "memory": "Memory",
    "career": "Career",
}

_CHECKPOINT_COPY_CATALOG: dict[tuple[str, str], dict[str, str]] = {
    ("career", "resume_review_pending"): {
        "subject": "Your parsed resume draft is waiting in One.",
        "preheader": "Review and save it to your private Career notes.",
        "headline": "Finish saving your resume draft.",
        "body": "You parsed a resume draft in One Career and paused before saving it to your private Vault.",
        "context_label": "UNSAVED DRAFT",
        "context_detail": "Your Career resume draft is ready for a quick review.",
        "cta_label": "Review Resume Draft",
        "digest_summary": "Review and save your parsed resume draft.",
    },
    ("career", "application_draft_pending"): {
        "subject": "Your role application review is ready to finish.",
        "preheader": "Pick up where you left off in One Career.",
        "headline": "Continue your role application.",
        "body": "You started reviewing a role application in One Career — jump back in whenever you’re ready.",
        "context_label": "APPLICATION PAUSED",
        "context_detail": "Your role application review is waiting where you left off.",
        "cta_label": "Continue Application",
        "digest_summary": "Continue your paused Career role application.",
    },
    ("finance", "import_review_pending"): {
        "subject": "Your portfolio import is waiting for a quick review.",
        "preheader": "Confirm and save it to your private Vault.",
        "headline": "Finish your portfolio import.",
        "body": "Your portfolio import is parsed and ready for your review before saving to your private Vault.",
        "context_label": "IMPORT PAUSED",
        "context_detail": "Review and save your portfolio import in One Finance.",
        "cta_label": "Resume Import",
        "digest_summary": "Review and save your paused portfolio import.",
    },
    ("finance", "optimize_draft_pending"): {
        "subject": "Pick up your portfolio review in One.",
        "preheader": "Your Finance review is waiting where you left off.",
        "headline": "Continue your portfolio review.",
        "body": "You paused a portfolio review in One Finance — pick it back up whenever you have a minute.",
        "context_label": "REVIEW PAUSED",
        "context_detail": "Continue where you left off in One Finance.",
        "cta_label": "Resume Finance Review",
        "digest_summary": "Continue your paused Finance review.",
    },
    ("mail", "unsent_draft"): {
        "subject": "You left a reply draft waiting in One Mail.",
        "preheader": "Review and send whenever you’re ready.",
        "headline": "Finish your email draft.",
        "body": "You started drafting a reply in One Mail and left before sending. Open it to review, edit, or discard.",
        "context_label": "UNSENT DRAFT",
        "context_detail": "Your reply draft is waiting in One Mail.",
        "cta_label": "Open Draft",
        "digest_summary": "Review or send your unsent Mail reply draft.",
    },
    ("memory", "import_review_pending"): {
        "subject": "Your imported memory notes are ready to save.",
        "preheader": "Review what One prepared before saving to your Vault.",
        "headline": "Finish your Memory import.",
        "body": "You started importing your memory into One and paused before saving. Review and confirm whenever you’re ready.",
        "context_label": "IMPORT READY",
        "context_detail": "Your imported Memory notes are waiting for review.",
        "cta_label": "Review Memory Import",
        "digest_summary": "Review and save your imported Memory notes.",
    },
    ("wallet", "card_draft_pending"): {
        "subject": "Your Wallet card draft is waiting in One.",
        "preheader": "Finish saving your card whenever you’re ready.",
        "headline": "Finish saving your Wallet card.",
        "body": "You started setting up a card in One Wallet and left before saving.",
        "context_label": "CARD DRAFT",
        "context_detail": "Your Wallet card draft is paused where you left off.",
        "cta_label": "Open Wallet",
        "digest_summary": "Finish saving your paused Wallet card draft.",
    },
    ("files", "review_pending"): {
        "subject": "Your document review is waiting in One.",
        "preheader": "Pick up your staged file action where you left off.",
        "headline": "Finish your document review.",
        "body": "Your document share or review is staged and waiting for your final confirmation in One Files.",
        "context_label": "DOCUMENT REVIEW",
        "context_detail": "Pick up your staged review in One Files.",
        "cta_label": "Open Documents",
        "digest_summary": "Finish your staged Documents review.",
    },
}


@dataclass(frozen=True, slots=True)
class LifecycleCandidate:
    owner_user_id: str
    subagent_key: str
    trigger_key: str
    entity_id: str
    entity_revision: int
    priority: str  # "urgent" | "normal"
    due_at: datetime
    expires_at: datetime
    resume_path: str
    payload_safe: dict[str, Any]


def lifecycle_reminders_enabled() -> bool:
    raw = str(os.getenv("ONE_LIFECYCLE_REMINDERS_ENABLED", "true")).strip().lower()
    return raw not in {"0", "false", "off", "no"}


def enabled_lifecycle_subagents() -> frozenset[str]:
    raw = str(os.getenv("ONE_LIFECYCLE_REMINDERS_SUBAGENTS", "location")).strip().lower()
    if raw in {"*", "all"}:
        return ALLOWED_LIFECYCLE_SUBAGENTS
    parsed = {part.strip() for part in raw.split(",") if part.strip()}
    return frozenset(item for item in parsed if item in ALLOWED_LIFECYCLE_SUBAGENTS)


def _as_json_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    if isinstance(value, str) and value.strip():
        try:
            parsed = json.loads(value)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            return {}
    return {}


def build_dedup_key(*, trigger_key: str, entity_id: str, entity_revision: int = 1) -> str:
    raw = f"{trigger_key.strip().lower()}:{entity_id.strip()}:{int(entity_revision)}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _first_name_safe(display_name: str | None, fallback: str = "Your connection") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9'\-\s]", "", str(display_name or "")).strip()
    if not cleaned:
        return fallback
    token = cleaned.split()[0][:32]
    if token.lower() in {"kai", "nav"}:
        return fallback
    return token


def _format_minutes_label(minutes: int | float | None) -> str:
    if minutes is None:
        return "recent"
    mins = max(1, int(round(float(minutes))))
    if mins % 60 == 0:
        hrs = mins // 60
        return "1 hour" if hrs == 1 else f"{hrs} hours"
    if mins < 60:
        return f"{mins} minutes"
    hrs_float = mins / 60.0
    return format_duration_label(hrs_float) or f"{mins} minutes"


def _format_minutes_adjective(minutes: int | float | None) -> str:
    if minutes is None:
        return "recent"
    mins = max(1, int(round(float(minutes))))
    if mins % 60 == 0:
        hrs = mins // 60
        return f"{hrs}-hour"
    if mins < 60:
        return f"{mins}-minute"
    return _format_minutes_label(minutes)


def _resolve_timezone(tz_name: str | None) -> ZoneInfo:
    if tz_name:
        try:
            return ZoneInfo(str(tz_name).strip())
        except (ZoneInfoNotFoundError, ValueError, OSError):
            pass
    return ZoneInfo("UTC")


def compute_quiet_hours_deferral(
    *,
    now: datetime,
    time_zone: str | None,
    quiet_hours_enabled: bool,
    priority: str,
    event_started_at: datetime | None,
) -> datetime | None:
    """Return deferred UTC timestamp if inside quiet hours, else None."""
    if not quiet_hours_enabled:
        return None
    if priority == "urgent" and event_started_at is not None:
        started = (
            event_started_at
            if event_started_at.tzinfo
            else event_started_at.replace(tzinfo=timezone.utc)
        )
        if (now - started) <= timedelta(hours=URGENT_QUIET_BYPASS_MAX_AGE_HOURS):
            return None

    tz = _resolve_timezone(time_zone)
    local_now = now.astimezone(tz)
    hour = local_now.hour
    if QUIET_HOURS_END <= hour < QUIET_HOURS_START:
        return None

    next_morning_date = (
        local_now.date() + timedelta(days=1) if hour >= QUIET_HOURS_START else local_now.date()
    )
    wake_local = datetime(
        next_morning_date.year,
        next_morning_date.month,
        next_morning_date.day,
        QUIET_HOURS_END,
        30,
        0,
        tzinfo=tz,
    )
    return wake_local.astimezone(timezone.utc)


def build_lifecycle_unsubscribe_token(
    owner_id: str,
    *,
    generation: UUID | str | None = None,
    scope: str = "all",
    issued_at_us: int | None = None,
) -> str:
    """Mint a lane-pinned, generation-fenced 1-click unsubscribe token for lifecycle reminders."""
    lane, secret = welcome_unsubscribe_authority()
    cleaned_owner = str(owner_id or "").strip()
    if not 1 <= len(cleaned_owner) <= 128:
        raise ValueError("Invalid application owner ID")
    norm_scope = str(scope or "all").strip().lower()
    if norm_scope != "all" and norm_scope not in ALLOWED_LIFECYCLE_SUBAGENTS:
        raise ValueError("Invalid unsubscribe scope")
    owner_hash = account_deletion_user_hash(cleaned_owner).removeprefix("sha256:")
    stamp_us = int(time.time() * 1_000_000) if issued_at_us is None else int(issued_at_us)
    gen_hex = UUID(str(generation)).hex if generation else "0"
    payload = f"{owner_hash}.{stamp_us}.{gen_hex}.{norm_scope}"
    signature = hmac.new(
        secret.encode("utf-8"),
        f"lifecycle-email-unsubscribe.{lane}.{payload}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return f"lifecycle.{payload}.{signature}"


def parse_lifecycle_unsubscribe_token(token: str) -> dict[str, Any]:
    lane, secret = welcome_unsubscribe_authority()
    cleaned = str(token or "").strip()
    match = _LIFECYCLE_UNSUB_RE.fullmatch(cleaned)
    if not match:
        raise ValueError("Invalid unsubscribe link")
    owner_hash, stamp_us_text, gen_hex, scope, signature = match.groups()
    if scope != "all" and scope not in ALLOWED_LIFECYCLE_SUBAGENTS:
        raise ValueError("Invalid unsubscribe link")
    stamp_us = int(stamp_us_text)
    max_allowed_us = (int(time.time()) + _MAX_TOKEN_CLOCK_SKEW_SECONDS) * 1_000_000 + 999_999
    if stamp_us > max_allowed_us:
        raise ValueError("Invalid unsubscribe link")
    payload = f"{owner_hash}.{stamp_us}.{gen_hex}.{scope}"
    expected = hmac.new(
        secret.encode("utf-8"),
        f"lifecycle-email-unsubscribe.{lane}.{payload}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(signature, expected):
        raise ValueError("Invalid unsubscribe link")
    return {
        "owner_hash": owner_hash,
        "issued_at": datetime.fromtimestamp(stamp_us / 1_000_000, tz=timezone.utc),
        "generation": None if gen_hex == "0" else UUID(hex=gen_hex),
        "scope": scope,
    }


async def unsubscribe_lifecycle_reminders(token: str) -> dict[str, Any]:
    """Honor a 1-click lifecycle reminder unsubscribe token with stale-link protection."""
    claims = parse_lifecycle_unsubscribe_token(token)
    user_hash = f"sha256:{claims['owner_hash']}"
    scope = str(claims["scope"])
    token_gen: UUID | None = claims["generation"]
    issued_at: datetime = claims["issued_at"]

    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        row = await conn.fetchrow(
            "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_hash = $1 FOR UPDATE",
            user_hash,
            timeout=5,
        )
        if not row:
            return {
                "version": 1,
                "unsubscribed": True,
                "revoked": False,
                "alreadyDisabled": True,
                "scope": scope,
            }
        user_id = str(row["user_id"])
        active_ids = await AccountDeletionLifecycleService.active_projection_user_ids(
            conn, user_ids=[user_id]
        )
        if user_id not in active_ids:
            return {
                "version": 1,
                "unsubscribed": True,
                "revoked": False,
                "alreadyDisabled": True,
                "scope": scope,
            }

        # Stale-link fence: if user explicitly re-enabled AFTER this token was minted,
        # ignore the older link (matches Ankit's P1 re-opt-in invariant).
        chosen_at = row["chosen_at"]
        if token_gen is not None and row["generation"] != token_gen and row["enabled"]:
            return {
                "version": 1,
                "unsubscribed": True,
                "revoked": False,
                "staleTokenIgnored": True,
                "scope": scope,
            }
        if chosen_at is not None and row["enabled"] and chosen_at > issued_at:
            return {
                "version": 1,
                "unsubscribed": True,
                "revoked": False,
                "staleTokenIgnored": True,
                "scope": scope,
            }

        revoked = False
        if scope == "all":
            updated = await conn.fetchrow(
                """
                UPDATE public.one_lifecycle_email_preferences
                   SET enabled = FALSE, revision = revision + 1,
                       chosen_at = NOW(), updated_at = NOW()
                 WHERE user_id = $1 AND enabled
                RETURNING revision
                """,
                user_id,
                timeout=5,
            )
            revoked = updated is not None
        else:
            updated = await conn.fetchrow(
                """
                UPDATE public.one_lifecycle_email_preferences
                   SET muted_subagents = ARRAY(
                         SELECT DISTINCT x FROM unnest(array_append(muted_subagents, $2)) AS x
                       ),
                       revision = revision + 1,
                       chosen_at = NOW(),
                       updated_at = NOW()
                 WHERE user_id = $1
                   AND NOT ($2 = ANY(muted_subagents))
                RETURNING revision
                """,
                user_id,
                scope,
                timeout=5,
            )
            revoked = updated is not None
    return {"version": 1, "unsubscribed": True, "revoked": revoked, "scope": scope}


def _public_preference(row: Any | None, *, marketing_disabled: bool = False) -> dict[str, Any]:
    if row is None:
        return {
            "enabled": not marketing_disabled,
            "quietHoursEnabled": True,
            "timeZone": "UTC",
            "mutedSubagents": [],
            "revision": 0,
            "generation": None,
            "deliveryBlocked": False,
        }
    return {
        "enabled": bool(row["enabled"]) and not bool(row["delivery_blocked"]),
        "quietHoursEnabled": bool(row["quiet_hours_enabled"]),
        "timeZone": str(row["time_zone"] or "UTC"),
        "mutedSubagents": list(row["muted_subagents"] or []),
        "revision": int(row["revision"]),
        "generation": str(row["generation"]),
        "deliveryBlocked": bool(row["delivery_blocked"]),
    }


async def get_lifecycle_email_preference(user_id: str) -> dict[str, Any]:
    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        if user_id not in await AccountDeletionLifecycleService.active_projection_user_ids(
            conn, user_ids=[user_id]
        ):
            raise PermissionError("Account unavailable")
        row = await conn.fetchrow(
            "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_id = $1",
            user_id,
            timeout=5,
        )
        marketing_disabled = False
        has_mkt = bool(
            await conn.fetchval(
                "SELECT to_regclass('public.one_marketing_preferences') IS NOT NULL",
                timeout=5,
            )
        )
        if has_mkt:
            mkt = await conn.fetchrow(
                "SELECT enabled FROM public.one_marketing_preferences WHERE user_id = $1",
                user_id,
                timeout=5,
            )
            marketing_disabled = bool(mkt is not None and not mkt["enabled"])
    return _public_preference(row, marketing_disabled=marketing_disabled)


async def update_lifecycle_email_preference(
    user_id: str,
    *,
    enabled: bool,
    quiet_hours_enabled: bool = True,
    time_zone: str | None = None,
    muted_subagents: list[str] | None = None,
) -> dict[str, Any]:
    norm_tz = "UTC"
    if time_zone:
        candidate_tz = str(time_zone).strip()[:64]
        try:
            ZoneInfo(candidate_tz)
            norm_tz = candidate_tz
        except (ZoneInfoNotFoundError, ValueError, OSError):
            norm_tz = "UTC"

    clean_muted: list[str] = []
    if muted_subagents:
        for raw in muted_subagents:
            key = normalize_subagent_key(raw)
            if key not in clean_muted:
                clean_muted.append(key)

    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        if user_id not in await AccountDeletionLifecycleService.active_projection_user_ids(
            conn, user_ids=[user_id]
        ):
            raise PermissionError("Account unavailable")
        await conn.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 476))", user_id, timeout=5
        )
        await conn.execute(
            "INSERT INTO public.actor_profiles(user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
            user_id,
            timeout=5,
        )
        current = await conn.fetchrow(
            "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_id = $1 FOR UPDATE",
            user_id,
            timeout=5,
        )
        if current and current["delivery_blocked"] and enabled:
            raise PermissionError("Email delivery is held due to bounce or complaint")
        next_revision = (int(current["revision"]) + 1) if current else 1
        renewed = enabled and (current is None or not current["enabled"])
        next_gen = uuid4() if (renewed or current is None) else current["generation"]
        row = await conn.fetchrow(
            """
            INSERT INTO public.one_lifecycle_email_preferences (
              user_id, enabled, quiet_hours_enabled, time_zone, muted_subagents,
              revision, generation, chosen_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5::text[], $6, $7, NOW(), NOW())
            ON CONFLICT (user_id) DO UPDATE SET
              enabled = EXCLUDED.enabled,
              quiet_hours_enabled = EXCLUDED.quiet_hours_enabled,
              time_zone = EXCLUDED.time_zone,
              muted_subagents = EXCLUDED.muted_subagents,
              revision = EXCLUDED.revision,
              generation = EXCLUDED.generation,
              chosen_at = NOW(),
              updated_at = NOW()
            RETURNING *
            """,
            user_id,
            bool(enabled),
            bool(quiet_hours_enabled),
            norm_tz,
            clean_muted,
            next_revision,
            next_gen,
            timeout=5,
        )
    return _public_preference(row)


async def _ensure_lifecycle_preference_row(
    conn: Any,
    *,
    user_id: str,
    email_hash: str,
) -> Any | None:
    """Auto-enroll verified active users ON by default unless explicitly opted out."""
    existing = await conn.fetchrow(
        "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_id = $1 FOR UPDATE",
        user_id,
        timeout=5,
    )
    if existing is not None:
        if not existing["enabled"] or existing["delivery_blocked"]:
            return None
        if existing["email_hash"] != email_hash:
            existing = await conn.fetchrow(
                """
                UPDATE public.one_lifecycle_email_preferences
                   SET email_hash = $2, updated_at = NOW()
                 WHERE user_id = $1
                RETURNING *
                """,
                user_id,
                email_hash,
                timeout=5,
            )
        return existing

    # Respect any existing global opt-out or hard bounce before auto-enrolling.
    has_mkt = bool(
        await conn.fetchval(
            "SELECT to_regclass('public.one_marketing_preferences') IS NOT NULL",
            timeout=5,
        )
    )
    if has_mkt:
        mkt = await conn.fetchrow(
            "SELECT enabled FROM public.one_marketing_preferences WHERE user_id = $1",
            user_id,
            timeout=5,
        )
        if mkt is not None and not mkt["enabled"]:
            return None
    has_attempt = bool(
        await conn.fetchval(
            "SELECT to_regclass('public.one_attempt_email_preferences') IS NOT NULL",
            timeout=5,
        )
    )
    if has_attempt:
        attempt = await conn.fetchrow(
            "SELECT enabled, delivery_blocked FROM public.one_attempt_email_preferences WHERE user_id = $1",
            user_id,
            timeout=5,
        )
        if attempt is not None and (attempt["delivery_blocked"] or not attempt["enabled"]):
            return None

    # Reuse known user timezone if available from Calendar follow-ups monitor.
    tz_val: Any = None
    has_cal_monitor = bool(
        await conn.fetchval(
            "SELECT to_regclass('public.calendar_email_followup_monitors') IS NOT NULL",
            timeout=5,
        )
    )
    if has_cal_monitor:
        tz_val = await conn.fetchval(
            """
            SELECT time_zone FROM public.calendar_email_followup_monitors
             WHERE user_id = $1 AND time_zone IS NOT NULL
             ORDER BY updated_at DESC LIMIT 1
            """,
            user_id,
            timeout=5,
        )
    norm_tz = str(tz_val or "UTC").strip()[:64] or "UTC"
    await conn.execute(
        "INSERT INTO public.actor_profiles(user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING",
        user_id,
        timeout=5,
    )
    return await conn.fetchrow(
        """
        INSERT INTO public.one_lifecycle_email_preferences (
          user_id, enabled, quiet_hours_enabled, time_zone,
          muted_subagents, revision, generation, email_hash, chosen_at, updated_at
        ) VALUES ($1, TRUE, TRUE, $2, '{}'::text[], 1, $3, $4, NOW(), NOW())
        ON CONFLICT (user_id) DO UPDATE SET
          email_hash = COALESCE(one_lifecycle_email_preferences.email_hash, EXCLUDED.email_hash),
          updated_at = NOW()
        RETURNING *
        """,
        user_id,
        norm_tz,
        uuid4(),
        email_hash,
        timeout=5,
    )


def _decrypt_visit_place(visit_row: dict[str, Any]) -> dict[str, Any]:
    """Lazily load visit-place decryption so module import stays env-independent."""
    from hushh_mcp.services.one_location_place_rating_service import (
        _decrypt_visit_place as decrypt_fn,
    )

    return dict(decrypt_fn(visit_row))


def resolve_safe_visit_place_label(visit_row: dict[str, Any] | None) -> str | None:
    """Transiently decrypt `one_location_nearby_visits` in RAM for owner check-in emails.

    - Extracts ONLY the public venue display label (`label`).
    - Automatically returns None for `SENSITIVE_PLACE_TYPES` (medical, shelter,
      worship, etc.) so sensitive venues never appear in plaintext SMTP bodies.
    - Never reads or returns GPS coordinates or provider place IDs.
    """
    if not visit_row:
        return None
    try:
        payload = _decrypt_visit_place(dict(visit_row))
    except Exception:
        logger.debug("lifecycle_reminder.visit_place_decrypt_unavailable", exc_info=True)
        return None
    category = str(payload.get("category") or "").strip().lower()
    if category and category in SENSITIVE_PLACE_TYPES:
        return None
    label = str(payload.get("label") or "").strip()
    if not label or len(label) > 96:
        return None
    if re.search(r"\b(kai|nav)\b", label, flags=re.IGNORECASE):
        return None
    return label


async def _sweep_location_candidates(conn: Any, now: datetime) -> list[LifecycleCandidate]:
    """Sweep authoritative Location tables for LOC-1..LOC-5 due reminder candidates."""
    candidates: list[LifecycleCandidate] = []
    grace_cutoff = now - timedelta(minutes=CHECKIN_EXPIRE_GRACE_MINUTES)
    lookback_floor = now - timedelta(hours=LOCATION_LOOKBACK_HOURS)

    # LOC-1a: Nearby Check-In expired without checkout
    nearby_rows = await conn.fetch(
        """
        SELECT p.id, p.owner_user_id, p.version, p.checked_in_at, p.expires_at,
               (
                 SELECT v.id
                   FROM public.one_location_nearby_visits v
                  WHERE v.owner_user_id = p.owner_user_id
                    AND v.checked_in_at BETWEEN p.checked_in_at - INTERVAL '5 minutes'
                                            AND p.checked_in_at + INTERVAL '5 minutes'
                  ORDER BY v.checked_in_at DESC
                  LIMIT 1
               ) AS visit_id
          FROM public.one_location_nearby_presences p
         WHERE p.checked_out_at IS NULL
           AND p.expires_at <= $1
           AND p.expires_at >= $2
         ORDER BY p.expires_at ASC
         LIMIT 50
        """,
        grace_cutoff,
        lookback_floor,
        timeout=5,
    )
    for row in nearby_rows:
        duration_mins = max(
            15,
            int(round((row["expires_at"] - row["checked_in_at"]).total_seconds() / 60.0)),
        )
        candidates.append(
            LifecycleCandidate(
                owner_user_id=str(row["owner_user_id"]),
                subagent_key="location",
                trigger_key="location.checkin_expired",
                entity_id=str(row["id"]),
                entity_revision=int(row["version"] or 1),
                priority="urgent",
                due_at=row["expires_at"] + timedelta(minutes=CHECKIN_EXPIRE_GRACE_MINUTES),
                expires_at=row["expires_at"] + timedelta(hours=LOCATION_LOOKBACK_HOURS),
                resume_path="/one/location/check-in?resume=checkout",
                payload_safe={
                    "visit_id": str(row["visit_id"]) if row["visit_id"] else None,
                    "duration_minutes": duration_mins,
                    "event_started_at": row["checked_in_at"].isoformat(),
                },
            )
        )

    # LOC-1b: Circle Check-In share grant finished without early stop
    checkin_grant_rows = await conn.fetch(
        """
        SELECT g.id, g.owner_user_id, g.duration_hours, g.created_at, g.expires_at
          FROM public.one_location_share_grants g
         WHERE COALESCE(g.metadata->>'share_kind', '') = 'check_in'
           AND g.revoked_at IS NULL
           AND g.expires_at <= $1
           AND g.expires_at >= $2
           AND NOT EXISTS (
             SELECT 1 FROM public.one_location_share_grants newer
              WHERE newer.owner_user_id = g.owner_user_id
                AND COALESCE(newer.metadata->>'share_kind', '') = 'check_in'
                AND newer.created_at > g.created_at
                AND newer.revoked_at IS NULL
           )
         ORDER BY g.expires_at ASC
         LIMIT 50
        """,
        grace_cutoff,
        lookback_floor,
        timeout=5,
    )
    for row in checkin_grant_rows:
        duration_mins = max(15, int(round(float(row["duration_hours"] or 1.0) * 60.0)))
        candidates.append(
            LifecycleCandidate(
                owner_user_id=str(row["owner_user_id"]),
                subagent_key="location",
                trigger_key="location.share_checkin_expired",
                entity_id=str(row["id"]),
                entity_revision=1,
                priority="urgent",
                due_at=row["expires_at"] + timedelta(minutes=CHECKIN_EXPIRE_GRACE_MINUTES),
                expires_at=row["expires_at"] + timedelta(hours=LOCATION_LOOKBACK_HOURS),
                resume_path="/one/location/check-in?resume=checkout",
                payload_safe={
                    "duration_minutes": duration_mins,
                    "event_started_at": row["created_at"].isoformat(),
                },
            )
        )

    # LOC-2: Incoming live location share naturally expired (NEVER if revoked early!)
    share_grace_cutoff = now - timedelta(minutes=SHARE_EXPIRE_GRACE_MINUTES)
    share_rows = await conn.fetch(
        """
        SELECT g.id, g.owner_user_id, g.recipient_user_id, g.duration_hours,
               g.created_at, g.expires_at,
               ap.display_name AS sender_display_name
          FROM public.one_location_share_grants g
          LEFT JOIN public.actor_profiles ap ON ap.user_id = g.owner_user_id
         WHERE COALESCE(g.metadata->>'share_kind', 'share') = 'share'
           AND g.revoked_at IS NULL
           AND g.status <> 'revoked'
           AND g.expires_at <= $1
           AND g.expires_at >= $2
           AND EXISTS (
             SELECT 1 FROM public.one_location_events e
              WHERE e.owner_user_id = g.owner_user_id
                AND e.recipient_user_id = g.recipient_user_id
                AND e.event_type = 'location_share_viewed'
                AND e.created_at >= g.created_at - INTERVAL '1 minute'
           )
           AND NOT EXISTS (
             SELECT 1 FROM public.one_location_share_grants newer
              WHERE newer.owner_user_id = g.owner_user_id
                AND newer.recipient_user_id = g.recipient_user_id
                AND newer.status = 'active'
                AND newer.revoked_at IS NULL
                AND newer.expires_at > NOW()
           )
         ORDER BY g.expires_at ASC
         LIMIT 50
        """,
        share_grace_cutoff,
        lookback_floor,
        timeout=5,
    )
    for row in share_rows:
        duration_mins = max(15, int(round(float(row["duration_hours"] or 1.0) * 60.0)))
        grant_id = str(row["id"])
        candidates.append(
            LifecycleCandidate(
                owner_user_id=str(row["recipient_user_id"]),
                subagent_key="location",
                trigger_key="location.share_expired_recipient",
                entity_id=grant_id,
                entity_revision=1,
                priority="urgent",
                due_at=row["expires_at"] + timedelta(minutes=SHARE_EXPIRE_GRACE_MINUTES),
                expires_at=row["expires_at"] + timedelta(hours=LOCATION_LOOKBACK_HOURS),
                resume_path=f"/one/location?section=shared&grantId={grant_id}&action=ask",
                payload_safe={
                    "grant_id": grant_id,
                    "sender_first_name": _first_name_safe(row["sender_display_name"]),
                    "duration_minutes": duration_mins,
                    "event_started_at": row["created_at"].isoformat(),
                },
            )
        )

    # LOC-3: Incoming location access / extension request unanswered >= 15 min
    req_cutoff = now - timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES)
    req_floor = now - timedelta(hours=24)
    req_rows = await conn.fetch(
        """
        SELECT r.id, r.owner_user_id, r.requester_user_id, r.requested_at,
               ap.display_name AS requester_display_name
          FROM public.one_location_access_requests r
          LEFT JOIN public.actor_profiles ap ON ap.user_id = r.requester_user_id
         WHERE r.status = 'pending'
           AND r.resolved_at IS NULL
           AND r.requested_at <= $1
           AND r.requested_at >= $2
         ORDER BY r.requested_at ASC
         LIMIT 50
        """,
        req_cutoff,
        req_floor,
        timeout=5,
    )
    for row in req_rows:
        req_id = str(row["id"])
        candidates.append(
            LifecycleCandidate(
                owner_user_id=str(row["owner_user_id"]),
                subagent_key="location",
                trigger_key="location.access_request_pending",
                entity_id=req_id,
                entity_revision=1,
                priority="normal",
                due_at=row["requested_at"] + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                expires_at=row["requested_at"] + timedelta(hours=24),
                resume_path=f"/one/location?section=approvals&requestId={req_id}",
                payload_safe={
                    "request_id": req_id,
                    "requester_first_name": _first_name_safe(
                        row["requester_display_name"], fallback="Someone in your circle"
                    ),
                    "event_started_at": row["requested_at"].isoformat(),
                },
            )
        )

    # LOC-4: Half-cooked Location voice/chat action plan left unconfirmed
    plan_cutoff = now - timedelta(minutes=PLAN_PENDING_WAIT_MINUTES)
    plan_min_expiry = now + timedelta(minutes=10)
    plan_rows = await conn.fetch(
        """
        SELECT id, user_id, action, created_at, expires_at
          FROM public.one_location_chat_plans
         WHERE executed_at IS NULL
           AND receipt IS NULL
           AND created_at <= $1
           AND expires_at >= $2
         ORDER BY created_at ASC
         LIMIT 50
        """,
        plan_cutoff,
        plan_min_expiry,
        timeout=5,
    )
    for row in plan_rows:
        plan_id = str(row["id"])
        candidates.append(
            LifecycleCandidate(
                owner_user_id=str(row["user_id"]),
                subagent_key="location",
                trigger_key="location.chat_plan_unconfirmed",
                entity_id=plan_id,
                entity_revision=1,
                priority="normal",
                due_at=row["created_at"] + timedelta(minutes=PLAN_PENDING_WAIT_MINUTES),
                expires_at=row["expires_at"],
                resume_path=f"/one/location?planId={plan_id}",
                payload_safe={
                    "plan_id": plan_id,
                    "event_started_at": row["created_at"].isoformat(),
                },
            )
        )

    return candidates


async def _sweep_checkpoint_candidates(
    conn: Any, now: datetime, *, allowed_subagents: frozenset[str]
) -> list[LifecycleCandidate]:
    """Sweep Tier-B zero-PII unfinished-work checkpoints across enabled subagents."""
    if not allowed_subagents:
        return []
    rows = await conn.fetch(
        """
        SELECT id, owner_user_id, subagent_key, workflow_kind, entity_ref,
               resume_path, metadata_safe, started_at, remind_after, expires_at
          FROM public.one_workflow_resume_checkpoints
         WHERE completed_at IS NULL
           AND dismissed_at IS NULL
           AND remind_after <= $1
           AND expires_at > $1
           AND subagent_key = ANY($2::text[])
         ORDER BY remind_after ASC
         LIMIT 50
        """,
        now,
        sorted(allowed_subagents),
        timeout=5,
    )
    candidates: list[LifecycleCandidate] = []
    for row in rows:
        subagent = normalize_subagent_key(row["subagent_key"])
        workflow_kind = str(row["workflow_kind"])
        meta = _as_json_dict(row["metadata_safe"])
        meta["workflow_kind"] = workflow_kind
        meta["event_started_at"] = row["started_at"].isoformat()
        candidates.append(
            LifecycleCandidate(
                owner_user_id=str(row["owner_user_id"]),
                subagent_key=subagent,
                trigger_key=f"checkpoint.{subagent}.{workflow_kind}",
                entity_id=str(row["id"]),
                entity_revision=1,
                priority="normal",
                due_at=row["remind_after"],
                expires_at=row["expires_at"],
                resume_path=normalize_resume_path(row["resume_path"]),
                payload_safe=meta,
            )
        )
    return candidates


async def enqueue_lifecycle_candidates(conn: Any, candidates: list[LifecycleCandidate]) -> int:
    """Idempotently persist candidate rows into `one_lifecycle_email_outbox`."""
    inserted = 0
    for item in candidates:
        if item.subagent_key in BLOCKED_LIFECYCLE_SUBAGENTS:
            raise ValueError(f"Blocked subagent cannot be enqueued: {item.subagent_key}")
        subagent = normalize_subagent_key(item.subagent_key)
        resume_path = normalize_resume_path(item.resume_path)
        dedup_key = build_dedup_key(
            trigger_key=item.trigger_key,
            entity_id=item.entity_id,
            entity_revision=item.entity_revision,
        )
        res = await conn.fetchval(
            """
            INSERT INTO public.one_lifecycle_email_outbox (
              owner_user_id, subagent_key, trigger_key, entity_id, entity_revision,
              dedup_key, priority, due_at, expires_at, resume_path, payload_safe
            ) VALUES (
              $1, $2, $3, $4, $5,
              $6, $7, $8, $9, $10, $11::jsonb
            )
            ON CONFLICT (owner_user_id, dedup_key) DO NOTHING
            RETURNING id
            """,
            item.owner_user_id,
            subagent,
            item.trigger_key,
            item.entity_id,
            int(item.entity_revision),
            dedup_key,
            item.priority,
            item.due_at,
            item.expires_at,
            resume_path,
            json.dumps(item.payload_safe),
            timeout=5,
        )
        if res is not None:
            inserted += 1
    return inserted


async def _verify_still_actionable(conn: Any, row: Any, now: datetime) -> tuple[bool, str | None]:
    """Live pre-send state re-verification against authoritative source tables."""
    trigger = str(row["trigger_key"])
    owner_id = str(row["owner_user_id"])
    entity_id = str(row["entity_id"])

    if trigger == "location.checkin_expired":
        presence = await conn.fetchrow(
            """
            SELECT checked_out_at, version, expires_at
              FROM public.one_location_nearby_presences
             WHERE id = CAST($1 AS UUID) AND owner_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if presence is None or presence["checked_out_at"] is not None:
            return False, "already_checked_out"
        if int(presence["version"] or 1) > int(row["entity_revision"] or 1):
            return False, "checkin_renewed"
        if presence["expires_at"] > now:
            return False, "checkin_extended"
        return True, None

    if trigger == "location.share_checkin_expired":
        grant = await conn.fetchrow(
            """
            SELECT revoked_at, status, expires_at
              FROM public.one_location_share_grants
             WHERE id = CAST($1 AS UUID) AND owner_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if grant is None or grant["revoked_at"] is not None or grant["status"] == "revoked":
            return False, "checkin_stopped"
        if grant["expires_at"] > now:
            return False, "checkin_extended"
        return True, None

    if trigger == "location.share_expired_recipient":
        grant = await conn.fetchrow(
            """
            SELECT owner_user_id, recipient_user_id, revoked_at, status, expires_at
              FROM public.one_location_share_grants
             WHERE id = CAST($1 AS UUID) AND recipient_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if grant is None or grant["revoked_at"] is not None or grant["status"] == "revoked":
            return False, "share_revoked_by_owner"
        if grant["expires_at"] > now:
            return False, "share_extended"
        has_newer = await conn.fetchval(
            """
            SELECT EXISTS(
              SELECT 1 FROM public.one_location_share_grants
               WHERE owner_user_id = $1 AND recipient_user_id = $2
                 AND status = 'active' AND revoked_at IS NULL AND expires_at > $3
            )
            """,
            grant["owner_user_id"],
            owner_id,
            now,
            timeout=5,
        )
        if has_newer:
            return False, "newer_share_active"
        return True, None

    if trigger == "location.access_request_pending":
        status_val = await conn.fetchval(
            """
            SELECT status FROM public.one_location_access_requests
             WHERE id = CAST($1 AS UUID) AND owner_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if status_val != "pending":
            return False, "request_already_resolved"
        return True, None

    if trigger == "location.chat_plan_unconfirmed":
        plan = await conn.fetchrow(
            """
            SELECT executed_at, receipt, expires_at
              FROM public.one_location_chat_plans
             WHERE id = CAST($1 AS UUID) AND user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if plan is None or plan["executed_at"] is not None or plan["receipt"] is not None:
            return False, "plan_already_executed"
        if plan["expires_at"] <= now:
            return False, "plan_expired"
        return True, None

    if trigger.startswith("checkpoint."):
        cp = await conn.fetchrow(
            """
            SELECT completed_at, dismissed_at, expires_at
              FROM public.one_workflow_resume_checkpoints
             WHERE id = CAST($1 AS UUID) AND owner_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if cp is None or cp["completed_at"] is not None or cp["dismissed_at"] is not None:
            return False, "checkpoint_resolved"
        if cp["expires_at"] <= now:
            return False, "checkpoint_expired"
        return True, None

    return True, None


async def _check_owner_anti_spam_guards(
    conn: Any,
    *,
    owner_id: str,
    subagent_key: str,
    priority: str,
    pref_row: Any,
    event_started_at: datetime | None,
    now: datetime,
) -> tuple[str, datetime | None, str | None]:
    """Evaluate anti-spam & quiet-hours guardrails.

    Returns ``(decision, defer_until, suppress_reason)`` where decision is one of
    ``"send"``, ``"defer"``, or ``"suppress"``.
    """
    muted = set(pref_row["muted_subagents"] or [])
    if subagent_key in muted:
        return "suppress", None, "subagent_muted"

    # 1. Rolling 24h global budget
    sent_24h = int(
        await conn.fetchval(
            """
            SELECT COUNT(*) FROM public.one_lifecycle_email_outbox
             WHERE owner_user_id = $1
               AND status = 'accepted'
               AND accepted_at >= $2
            """,
            owner_id,
            now - timedelta(hours=24),
            timeout=5,
        )
        or 0
    )
    cap = DAILY_HARD_CAP if priority == "urgent" else DAILY_NORMAL_CAP
    if sent_24h >= cap:
        return "suppress", None, "daily_cap_reached"

    # 2. Per-subagent cooldown (6h) for non-urgent items
    if priority != "urgent":
        recent_subagent = await conn.fetchval(
            """
            SELECT EXISTS(
              SELECT 1 FROM public.one_lifecycle_email_outbox
               WHERE owner_user_id = $1
                 AND subagent_key = $2
                 AND status = 'accepted'
                 AND accepted_at >= $3
            )
            """,
            owner_id,
            subagent_key,
            now - timedelta(hours=SUBAGENT_COOLDOWN_HOURS),
            timeout=5,
        )
        if recent_subagent:
            return "suppress", None, "subagent_cooldown"

    # 3. Discovery-guide de-confliction (30m) for non-urgent items
    if priority != "urgent":
        has_attempt_outbox = bool(
            await conn.fetchval(
                "SELECT to_regclass('public.one_attempt_email_outbox') IS NOT NULL",
                timeout=5,
            )
        )
        if has_attempt_outbox:
            recent_discovery = await conn.fetchval(
                """
                SELECT EXISTS(
                  SELECT 1 FROM public.one_attempt_email_outbox
                   WHERE user_id = $1
                     AND status = 'accepted'
                     AND accepted_at >= $2
                )
                """,
                owner_id,
                now - timedelta(minutes=DISCOVERY_DECONFLICT_MINUTES),
                timeout=5,
            )
            if recent_discovery:
                return "defer", now + timedelta(minutes=DISCOVERY_DECONFLICT_MINUTES), None

    # 4. Active-session grace (5m): if user is actively in the app, defer 10m
    has_observations = bool(
        await conn.fetchval(
            "SELECT to_regclass('public.one_product_activity_observations') IS NOT NULL",
            timeout=5,
        )
    )
    if has_observations:
        active_recently = await conn.fetchval(
            """
            SELECT EXISTS(
              SELECT 1 FROM public.one_product_activity_observations
               WHERE user_id = $1
                 AND observed_at >= $2
            )
            """,
            owner_id,
            now - timedelta(minutes=ACTIVE_SESSION_GRACE_MINUTES),
            timeout=5,
        )
        if active_recently:
            return "defer", now + timedelta(minutes=ACTIVE_SESSION_DEFER_MINUTES), None

    # 5. Timezone-aware quiet hours
    quiet_until = compute_quiet_hours_deferral(
        now=now,
        time_zone=str(pref_row["time_zone"] or "UTC"),
        quiet_hours_enabled=bool(pref_row["quiet_hours_enabled"]),
        priority=priority,
        event_started_at=event_started_at,
    )
    if quiet_until is not None:
        return "defer", quiet_until, None

    return "send", None, None


def _build_reminder_copy(
    *,
    subagent_key: str,
    trigger_key: str,
    payload_safe: dict[str, Any],
    place_label: str | None = None,
) -> dict[str, str]:
    """Generate safe, human-warm copy for any lifecycle reminder trigger."""
    duration_text = _format_minutes_label(payload_safe.get("duration_minutes"))

    if trigger_key in {"location.checkin_expired", "location.share_checkin_expired"}:
        if place_label:
            return {
                "subject": f"Still at {place_label}?",
                "preheader": f"Your {duration_text} check-in just wrapped up.",
                "headline": "Did you forget to check out?",
                "body": (
                    f"You recently checked in at {place_label} for {duration_text}. "
                    "Your check-in duration just finished — let One know if you’re still there or ready to check out."
                ),
                "context_label": "CHECK-IN ENDED",
                "context_detail": f"{place_label} · {duration_text} check-in",
                "cta_label": "Open Check-In",
                "digest_summary": f"Confirm check-out or extend your check-in at {place_label}.",
            }
        return {
            "subject": "Still checked in?",
            "preheader": f"Your {duration_text} check-in just wrapped up.",
            "headline": "Did you forget to check out?",
            "body": (
                f"You recently checked in for {duration_text}. "
                "Your check-in duration just finished — let One know if you’re still there or ready to check out."
            ),
            "context_label": "CHECK-IN ENDED",
            "context_detail": f"{duration_text.capitalize()} check-in window finished",
            "cta_label": "Open Check-In",
            "digest_summary": "Confirm check-out or extend your recent check-in.",
        }

    if trigger_key == "location.share_expired_recipient":
        sender = str(payload_safe.get("sender_first_name") or "Your connection")
        adj_duration = _format_minutes_adjective(payload_safe.get("duration_minutes"))
        return {
            "subject": f"{sender}’s live location share just ended.",
            "preheader": "Ask for a little more time if you still need it.",
            "headline": "Need a little more time?",
            "body": (
                f"{sender}’s {adj_duration} live location share has ended. "
                "If you’re still meeting up or coordinating, you can request a bit more time in one tap."
            ),
            "context_label": "SHARE EXPIRED",
            "context_detail": f"{sender}’s {adj_duration} live location share ended",
            "cta_label": "Ask for More Time",
            "digest_summary": f"{sender}’s live location share ended — request more time if needed.",
        }

    if trigger_key == "location.access_request_pending":
        requester = str(payload_safe.get("requester_first_name") or "Someone in your circle")
        return {
            "subject": f"{requester} asked to view your location.",
            "preheader": "Approve or decline on your terms in One.",
            "headline": "A location request is waiting.",
            "body": (
                f"{requester} sent a location request that is still waiting for your reply. "
                "You decide whether to share and for how long."
            ),
            "context_label": "PENDING REQUEST",
            "context_detail": f"{requester} is waiting on your location reply",
            "cta_label": "Review Request",
            "digest_summary": f"Reply to {requester}’s pending location request.",
        }

    if trigger_key == "location.chat_plan_unconfirmed":
        return {
            "subject": "Finish your location update in One.",
            "preheader": "Your planned location action is ready to confirm.",
            "headline": "Ready to confirm?",
            "body": (
                "You started a location action in One and paused before confirming. "
                "Open Location to finish or dismiss it anytime."
            ),
            "context_label": "ACTION PAUSED",
            "context_detail": "Your Location action is waiting for confirmation",
            "cta_label": "Open Location",
            "digest_summary": "Confirm or dismiss your paused Location action.",
        }

    if trigger_key.startswith("checkpoint."):
        wf_kind = str(payload_safe.get("workflow_kind") or "")
        spec = _CHECKPOINT_COPY_CATALOG.get((subagent_key, wf_kind))
        if spec:
            return spec

    section = _SUBAGENT_SECTION_LABELS.get(subagent_key, "One")
    return {
        "subject": f"Pick up where you left off in One {section}.",
        "preheader": f"Your {section} task is waiting whenever you’re ready.",
        "headline": "Pick up where you left off.",
        "body": f"You left a {section} task in progress in One. Jump back in right where you paused.",
        "context_label": f"{section.upper()} PAUSED",
        "context_detail": f"Continue your paused {section} task in One",
        "cta_label": f"Open {section}",
        "digest_summary": f"Continue your paused {section} task.",
    }


def _build_email_message(
    *,
    rendered: RenderedLifecycleEmail,
    to_email: str,
    unsubscribe_url: str,
    delivery_mode: str | None = None,
    test_to_email: str | None = None,
) -> EmailMessage:
    lane, _ = welcome_unsubscribe_authority()
    cfg = SupportEmailConfig.from_env()
    effective_mode = delivery_mode or cfg.delivery_mode
    effective_test_to = test_to_email if test_to_email is not None else cfg.test_to_email
    if effective_mode == "test":
        if not effective_test_to or "@" not in effective_test_to:
            raise SupportEmailNotConfiguredError(
                "SUPPORT_EMAIL_TEST_TO is required when SUPPORT_EMAIL_MODE=test."
            )
        envelope_to = effective_test_to
    else:
        if lane not in {"production", "uat"}:
            raise SupportEmailNotConfiguredError(
                "Live lifecycle reminder delivery is restricted to UAT and Production."
            )
        envelope_to = to_email

    msg = EmailMessage()
    msg["From"] = f"Hussh One <{_ONE_SENDER_EMAIL}>"
    msg["Reply-To"] = _ONE_SENDER_EMAIL
    msg["To"] = envelope_to
    msg["Subject"] = rendered.subject
    msg["List-Unsubscribe"] = f"<{unsubscribe_url}>"
    msg["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
    msg.set_content(rendered.text_body)
    msg.add_alternative(rendered.html_body, subtype="html")
    return msg


async def _send_raw_email(msg: EmailMessage, *, access_token: str | None = None) -> str:
    sender = get_signup_welcome_email_service()
    token = access_token or await asyncio.to_thread(sender._get_access_token)
    encoded_raw = base64.urlsafe_b64encode(msg.as_bytes()).decode("utf-8")
    return await asyncio.to_thread(
        sender.send_prepared_raw,
        encoded_raw=encoded_raw,
        access_token=token,
    )


async def drain_lifecycle_reminders(
    *,
    owner_id: str | None = None,
    limit: int = 20,
    app: Any = None,
    now: datetime | None = None,
) -> dict[str, int]:
    """Bounded sweep + guard evaluation + coalescing + crash-safe send drain."""
    counts = {
        "swept": 0,
        "sent": 0,
        "coalesced": 0,
        "deferred": 0,
        "suppressed": 0,
        "uncertain": 0,
        "skipped": 0,
    }
    if not lifecycle_reminders_enabled():
        return counts

    try:
        lane, _ = welcome_unsubscribe_authority()
    except PermissionError:
        return counts

    cfg = SupportEmailConfig.from_env()
    if cfg.delivery_mode != "test" and lane not in {"production", "uat"}:
        return counts
    if cfg.delivery_mode == "test" and (not cfg.test_to_email or "@" not in cfg.test_to_email):
        return counts

    current_time = now or datetime.now(timezone.utc)
    active_subagents = enabled_lifecycle_subagents()
    pool = await get_pool()

    # Phase 1: Bounded sweep & idempotent enqueue
    async with pool.acquire(timeout=5) as conn:
        if not await conn.fetchval(
            "SELECT to_regclass('public.one_lifecycle_email_outbox') IS NOT NULL",
            timeout=5,
        ):
            return counts

        # Expire stale pending rows and mark stale sending leases uncertain
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'uncertain', updated_at = NOW()
             WHERE id IN (
               SELECT id FROM public.one_lifecycle_email_outbox
                WHERE status = 'sending' AND claimed_at < $1
                ORDER BY claimed_at, id LIMIT 100
             )
            """,
            current_time - timedelta(minutes=2),
            timeout=5,
        )
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'suppressed', suppress_reason = 'expired', updated_at = NOW()
             WHERE id IN (
               SELECT id FROM public.one_lifecycle_email_outbox
                WHERE status = 'pending' AND expires_at <= $1
                ORDER BY expires_at, id LIMIT 100
             )
            """,
            current_time,
            timeout=5,
        )

        candidates: list[LifecycleCandidate] = []
        if "location" in active_subagents:
            candidates.extend(await _sweep_location_candidates(conn, current_time))
        candidates.extend(
            await _sweep_checkpoint_candidates(
                conn, current_time, allowed_subagents=active_subagents
            )
        )
        if owner_id:
            candidates = [c for c in candidates if c.owner_user_id == owner_id]
        counts["swept"] = await enqueue_lifecycle_candidates(conn, candidates)

        # Fetch bounded batch of due pending rows
        bounded_limit = max(1, min(int(limit), 50))
        if owner_id:
            due_rows = await conn.fetch(
                """
                SELECT * FROM public.one_lifecycle_email_outbox
                 WHERE status = 'pending'
                   AND owner_user_id = $1
                   AND due_at <= $2
                   AND expires_at > $2
                 ORDER BY CASE WHEN priority = 'urgent' THEN 0 ELSE 1 END, due_at ASC, id ASC
                 LIMIT $3
                """,
                owner_id,
                current_time,
                bounded_limit,
                timeout=5,
            )
        else:
            due_rows = await conn.fetch(
                """
                SELECT * FROM public.one_lifecycle_email_outbox
                 WHERE status = 'pending'
                   AND due_at <= $1
                   AND expires_at > $1
                 ORDER BY CASE WHEN priority = 'urgent' THEN 0 ELSE 1 END, due_at ASC, id ASC
                 LIMIT $2
                """,
                current_time,
                bounded_limit,
                timeout=5,
            )

    if not due_rows:
        return counts

    # Acquire Gmail OAuth access token up front so missing credentials skip cleanly
    # without claiming/marking rows uncertain.
    sender = get_signup_welcome_email_service()
    try:
        access_token = await asyncio.to_thread(sender._get_access_token)
    except SupportEmailNotConfiguredError:
        counts["skipped"] += len(due_rows)
        return counts
    except Exception:
        logger.warning("lifecycle_reminder.token_unavailable", exc_info=True)
        counts["skipped"] += len(due_rows)
        return counts

    origin = resolve_one_public_origin()
    manage_url = f"{origin}/one/profile/account#email-updates"

    # Group by owner so we can coalesce 2+ normal items cleanly into 1 email
    by_owner: dict[str, list[Any]] = defaultdict(list)
    for r in due_rows:
        by_owner[str(r["owner_user_id"])].append(r)

    for target_owner_id, owner_rows in by_owner.items():
        try:
            verified_email, _display_name = await _resolve_owner_verified_email(
                target_owner_id, app=app
            )
        except OwnerIdentityLookupUnavailableError:
            counts["skipped"] += len(owner_rows)
            continue

        if not verified_email:
            async with pool.acquire(timeout=5) as conn:
                await conn.execute(
                    """
                    UPDATE public.one_lifecycle_email_outbox
                       SET status = 'suppressed', suppress_reason = 'no_verified_email', updated_at = NOW()
                     WHERE id = ANY($1::uuid[]) AND status = 'pending'
                    """,
                    [r["id"] for r in owner_rows],
                    timeout=5,
                )
            counts["suppressed"] += len(owner_rows)
            continue

        to_email = str(verified_email)
        email_hash = hashlib.sha256(to_email.strip().lower().encode("utf-8")).hexdigest()

        actionable_urgent: list[tuple[Any, str | None]] = []
        actionable_normal: list[tuple[Any, str | None]] = []
        pref_row: Any | None = None

        async with pool.acquire(timeout=5) as conn, conn.transaction():
            active_ids = await AccountDeletionLifecycleService.active_projection_user_ids(
                conn, user_ids=[target_owner_id]
            )
            if target_owner_id not in active_ids:
                await conn.execute(
                    """
                    UPDATE public.one_lifecycle_email_outbox
                       SET status = 'suppressed', suppress_reason = 'account_inactive', updated_at = NOW()
                     WHERE id = ANY($1::uuid[]) AND status = 'pending'
                    """,
                    [r["id"] for r in owner_rows],
                    timeout=5,
                )
                counts["suppressed"] += len(owner_rows)
                continue

            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 476))",
                target_owner_id,
                timeout=5,
            )
            pref_row = await _ensure_lifecycle_preference_row(
                conn, user_id=target_owner_id, email_hash=email_hash
            )
            if pref_row is None:
                await conn.execute(
                    """
                    UPDATE public.one_lifecycle_email_outbox
                       SET status = 'suppressed', suppress_reason = 'opted_out', updated_at = NOW()
                     WHERE id = ANY($1::uuid[]) AND status = 'pending'
                    """,
                    [r["id"] for r in owner_rows],
                    timeout=5,
                )
                counts["suppressed"] += len(owner_rows)
                continue

            for row in owner_rows:
                still_open, resolve_reason = await _verify_still_actionable(conn, row, current_time)
                if not still_open:
                    await conn.execute(
                        """
                        UPDATE public.one_lifecycle_email_outbox
                           SET status = 'suppressed', suppress_reason = $2, updated_at = NOW()
                         WHERE id = $1 AND status = 'pending'
                        """,
                        row["id"],
                        resolve_reason or "resolved_before_send",
                        timeout=5,
                    )
                    counts["suppressed"] += 1
                    continue

                payload = _as_json_dict(row["payload_safe"])
                started_raw = payload.get("event_started_at")
                started_dt = (
                    datetime.fromisoformat(started_raw)
                    if isinstance(started_raw, str) and started_raw
                    else None
                )
                decision, defer_until, suppress_reason = await _check_owner_anti_spam_guards(
                    conn,
                    owner_id=target_owner_id,
                    subagent_key=str(row["subagent_key"]),
                    priority=str(row["priority"]),
                    pref_row=pref_row,
                    event_started_at=started_dt,
                    now=current_time,
                )
                if decision == "suppress":
                    await conn.execute(
                        """
                        UPDATE public.one_lifecycle_email_outbox
                           SET status = 'suppressed', suppress_reason = $2, updated_at = NOW()
                         WHERE id = $1 AND status = 'pending'
                        """,
                        row["id"],
                        suppress_reason or "anti_spam_guard",
                        timeout=5,
                    )
                    counts["suppressed"] += 1
                    continue
                if decision == "defer" and defer_until is not None:
                    await conn.execute(
                        """
                        UPDATE public.one_lifecycle_email_outbox
                           SET due_at = GREATEST(due_at, $2), updated_at = NOW()
                         WHERE id = $1 AND status = 'pending'
                        """,
                        row["id"],
                        defer_until,
                        timeout=5,
                    )
                    counts["deferred"] += 1
                    continue

                # Transiently resolve safe public venue name ONLY in RAM for LOC-1a
                place_label: str | None = None
                if str(row["trigger_key"]) == "location.checkin_expired" and payload.get(
                    "visit_id"
                ):
                    visit_row = await conn.fetchrow(
                        """
                        SELECT owner_user_id, place_ciphertext, place_iv, place_tag,
                               place_algorithm, place_key_id
                          FROM public.one_location_nearby_visits
                         WHERE id = CAST($1 AS UUID) AND owner_user_id = $2
                        """,
                        str(payload["visit_id"]),
                        target_owner_id,
                        timeout=5,
                    )
                    place_label = resolve_safe_visit_place_label(
                        dict(visit_row) if visit_row else None
                    )

                if str(row["priority"]) == "urgent":
                    actionable_urgent.append((row, place_label))
                else:
                    actionable_normal.append((row, place_label))

        if pref_row is None:
            continue

        # Deliver urgent reminders individually (at most 1 per drain tick per owner)
        for row, place_label in actionable_urgent[:1]:
            sent_ok = await _claim_and_deliver_single(
                pool=pool,
                row=row,
                place_label=place_label,
                owner_id=target_owner_id,
                to_email=to_email,
                email_hash=email_hash,
                pref_row=pref_row,
                origin=origin,
                manage_url=manage_url,
                access_token=access_token,
            )
            if sent_ok == "accepted":
                counts["sent"] += 1
            elif sent_ok == "uncertain":
                counts["uncertain"] += 1
            elif sent_ok == "skipped":
                counts["skipped"] += 1

        # Deliver normal reminders: coalesce 2+ into ONE summary email!
        if len(actionable_normal) >= 2:
            outcome = await _claim_and_deliver_coalesced(
                pool=pool,
                items=actionable_normal,
                owner_id=target_owner_id,
                to_email=to_email,
                email_hash=email_hash,
                pref_row=pref_row,
                origin=origin,
                manage_url=manage_url,
                access_token=access_token,
            )
            if outcome == "accepted":
                counts["sent"] += 1
                counts["coalesced"] += len(actionable_normal)
            elif outcome == "uncertain":
                counts["uncertain"] += len(actionable_normal)
            elif outcome == "skipped":
                counts["skipped"] += len(actionable_normal)
        elif len(actionable_normal) == 1:
            row, place_label = actionable_normal[0]
            outcome = await _claim_and_deliver_single(
                pool=pool,
                row=row,
                place_label=place_label,
                owner_id=target_owner_id,
                to_email=to_email,
                email_hash=email_hash,
                pref_row=pref_row,
                origin=origin,
                manage_url=manage_url,
                access_token=access_token,
            )
            if outcome == "accepted":
                counts["sent"] += 1
            elif outcome == "uncertain":
                counts["uncertain"] += 1
            elif outcome == "skipped":
                counts["skipped"] += 1

    return counts


async def _claim_and_deliver_single(
    *,
    pool: Any,
    row: Any,
    place_label: str | None,
    owner_id: str,
    to_email: str,
    email_hash: str,
    pref_row: Any,
    origin: str,
    manage_url: str,
    access_token: str | None = None,
) -> str:
    claim_id = uuid4()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        claimed = await conn.fetchrow(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'sending',
                   claim_id = $2,
                   claimed_at = NOW(),
                   permission_generation = $3,
                   permission_revision = $4,
                   recipient_hash = $5,
                   updated_at = NOW()
             WHERE id = $1 AND status = 'pending'
            RETURNING id
            """,
            row["id"],
            claim_id,
            pref_row["generation"],
            pref_row["revision"],
            email_hash,
            timeout=5,
        )
        if claimed is None:
            return "skipped"

    payload = _as_json_dict(row["payload_safe"])
    subagent_key = str(row["subagent_key"])
    trigger_key = str(row["trigger_key"])
    copy = _build_reminder_copy(
        subagent_key=subagent_key,
        trigger_key=trigger_key,
        payload_safe=payload,
        place_label=place_label,
    )
    unsub_token = build_lifecycle_unsubscribe_token(
        owner_id,
        generation=pref_row["generation"],
        scope="all",
    )
    unsubscribe_url = f"{origin}/email/unsubscribe/{unsub_token}"
    rendered = render_lifecycle_reminder_email(
        subagent_key=subagent_key,
        trigger_key=trigger_key,
        subject=copy["subject"],
        preheader=copy["preheader"],
        headline=copy["headline"],
        body=copy["body"],
        context_label=copy["context_label"],
        context_detail=copy["context_detail"],
        cta_label=copy["cta_label"],
        cta_path=str(row["resume_path"]),
        one_origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsubscribe_url,
    )
    msg = _build_email_message(
        rendered=rendered, to_email=to_email, unsubscribe_url=unsubscribe_url
    )

    try:
        provider_id = await _send_raw_email(msg, access_token=access_token)
    except SupportEmailDeliveryUncertainError:
        logger.warning(
            "lifecycle_reminder.send_uncertain owner=%s trigger=%s",
            account_deletion_user_hash(owner_id)[:16],
            trigger_key,
            exc_info=True,
        )
        async with pool.acquire(timeout=5) as conn:
            await conn.execute(
                """
                UPDATE public.one_lifecycle_email_outbox
                   SET status = 'uncertain', updated_at = NOW()
                 WHERE id = $1 AND claim_id = $2
                """,
                row["id"],
                claim_id,
                timeout=5,
            )
        return "uncertain"
    except (SupportEmailNotConfiguredError, SupportEmailSendError):
        logger.warning(
            "lifecycle_reminder.send_not_submitted owner=%s trigger=%s",
            account_deletion_user_hash(owner_id)[:16],
            trigger_key,
            exc_info=True,
        )
        async with pool.acquire(timeout=5) as conn:
            await conn.execute(
                """
                UPDATE public.one_lifecycle_email_outbox
                   SET status = 'pending', claim_id = NULL, claimed_at = NULL, updated_at = NOW()
                 WHERE id = $1 AND claim_id = $2 AND status = 'sending' AND provider_id IS NULL
                """,
                row["id"],
                claim_id,
                timeout=5,
            )
        return "skipped"

    async with pool.acquire(timeout=5) as conn:
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'accepted',
                   provider_id = $3,
                   accepted_at = NOW(),
                   updated_at = NOW()
             WHERE id = $1 AND claim_id = $2
            """,
            row["id"],
            claim_id,
            provider_id,
            timeout=5,
        )
    return "accepted"


async def _claim_and_deliver_coalesced(
    *,
    pool: Any,
    items: list[tuple[Any, str | None]],
    owner_id: str,
    to_email: str,
    email_hash: str,
    pref_row: Any,
    origin: str,
    manage_url: str,
    access_token: str | None = None,
) -> str:
    claim_id = uuid4()
    row_ids = [r["id"] for r, _ in items]
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        claimed_rows = await conn.fetch(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'sending',
                   claim_id = $2,
                   claimed_at = NOW(),
                   permission_generation = $3,
                   permission_revision = $4,
                   recipient_hash = $5,
                   updated_at = NOW()
             WHERE id = ANY($1::uuid[]) AND status = 'pending'
            RETURNING id
            """,
            row_ids,
            claim_id,
            pref_row["generation"],
            pref_row["revision"],
            email_hash,
            timeout=5,
        )
        claimed_id_set = {r["id"] for r in claimed_rows}
        if not claimed_id_set:
            return "skipped"

    digest_items: list[CoalescedReminderItem] = []
    for row, place_label in items:
        if row["id"] not in claimed_id_set:
            continue
        subagent_key = str(row["subagent_key"])
        copy = _build_reminder_copy(
            subagent_key=subagent_key,
            trigger_key=str(row["trigger_key"]),
            payload_safe=_as_json_dict(row["payload_safe"]),
            place_label=place_label,
        )
        digest_items.append(
            CoalescedReminderItem(
                subagent_key=subagent_key,
                section_label=_SUBAGENT_SECTION_LABELS.get(subagent_key, "One"),
                summary=copy["digest_summary"],
                cta_path=str(row["resume_path"]),
            )
        )

    unsub_token = build_lifecycle_unsubscribe_token(
        owner_id,
        generation=pref_row["generation"],
        scope="all",
    )
    unsubscribe_url = f"{origin}/email/unsubscribe/{unsub_token}"
    rendered = render_coalesced_lifecycle_reminder_email(
        items=digest_items,
        one_origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsubscribe_url,
    )
    msg = _build_email_message(
        rendered=rendered, to_email=to_email, unsubscribe_url=unsubscribe_url
    )

    try:
        provider_id = await _send_raw_email(msg, access_token=access_token)
    except SupportEmailDeliveryUncertainError:
        async with pool.acquire(timeout=5) as conn:
            await conn.execute(
                """
                UPDATE public.one_lifecycle_email_outbox
                   SET status = 'uncertain', updated_at = NOW()
                 WHERE id = ANY($1::uuid[]) AND claim_id = $2
                """,
                list(claimed_id_set),
                claim_id,
                timeout=5,
            )
        return "uncertain"
    except (SupportEmailNotConfiguredError, SupportEmailSendError):
        async with pool.acquire(timeout=5) as conn:
            await conn.execute(
                """
                UPDATE public.one_lifecycle_email_outbox
                   SET status = 'pending', claim_id = NULL, claimed_at = NULL, updated_at = NOW()
                 WHERE id = ANY($1::uuid[]) AND claim_id = $2 AND status = 'sending' AND provider_id IS NULL
                """,
                list(claimed_id_set),
                claim_id,
                timeout=5,
            )
        return "skipped"

    async with pool.acquire(timeout=5) as conn:
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'accepted',
                   provider_id = $3,
                   accepted_at = NOW(),
                   updated_at = NOW()
             WHERE id = ANY($1::uuid[]) AND claim_id = $2
            """,
            list(claimed_id_set),
            claim_id,
            provider_id,
            timeout=5,
        )
    return "accepted"
