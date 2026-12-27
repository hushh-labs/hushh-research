"""Context-aware Lifecycle & Unfinished-Work Reminder Email Engine.

Drives calm, high-signal, privacy-preserving reminder emails across Hussh One's
non-message subagents while strictly preventing inbox spam:
- Hard exclusion of Message Agent (`messages`, `circle_chat`, `direct_message`)
  and Feed notifications at both SQL and Python layers.
- Server-Authoritative Location triggers (`LOC-1..LOC-4`):
  - `location.checkin_expired` (`LOC-1a`): completes automatic check-out when a
    Nearby Check-In timer ends and invites the owner to leave a private star
    rating (*"How was your visit at <Place>?"* -> `/one/location?action=ratings`),
    transiently resolving ONLY the public venue display label in RAM at send time
    and suppressing `SENSITIVE_PLACE_TYPES` (medical, shelter, worship, legal,
    funeral) so sensitive venues are never emailed or persisted in plaintext.
  - `location.share_checkin_expired` (`LOC-1b`): lets the owner know their timed
    Circle check-in wrapped up automatically on schedule (`/one/location/check-in`).
  - `location.share_expired_recipient` (`LOC-2`): notifies a live-location
    recipient ONLY after natural `expires_at` expiry (NEVER when revoked early!)
    and ONLY if the recipient actually viewed the share (`/one/location?action=ask`).
  - `location.access_request_pending` (`LOC-3`): unanswered location/extension
    request pending >= 15 min (`/one/location?section=approvals&requestId=...`).
  - `location.circle_invite_pending` (`LOC-4`): pending Circle membership
    invitation unanswered >= 15 min (`/one/location?view=people`).
- Server-Authoritative Cross-Subagent triggers (each guarded with `to_regclass`):
  - `files.share_request_pending`: pending Drive document share request (`/one/files`).
  - `consent.scope_proposal_pending`: pending sharing proposal (`/one/consent`).
  - `consent.answer_request_pending`: private question awaiting owner review (`/one/consent`).
  - `connect.advisor_review_pending`: pending client portfolio review (`/one/connect`).
  - `wallet.card_request_pending`: pending Wallet card request (`/one/wallet`).
  - `calendar.hold_expiring`: tentative calendar hold expiring within 6h (`/one/calendar`).
- Tier-B Zero-PII Checkpoint evaluator covering half-cooked work across all
  10 allowed subagents (Location, Mail, Calendar, Finance, Files, Consent,
  Connect, Wallet, Memory, Career).
- Anti-spam invariants:
  - Strict zero-trust opt-in: missing preference rows equal disabled (`FALSE`)
    for both Tier 3 (action/request reminders) and Tier 4 (post-visit ratings,
    check-in wrap-ups, workflow checkpoints, and discovery guides).
  - Deterministic entity deduplication (`UNIQUE(owner_user_id, dedup_key)`).
  - Pre-send live state re-verification inside the claim transaction.
  - Hard rolling 24h ceiling across all subagents (max 2 non-urgent emails and
    max 3 total emails per 24h), 30-minute urgent burst spacing, user-local
    timezone quiet hours (`22:00` to `08:00` local, ONLY when explicitly enabled
    with a valid IANA timezone), per-subagent 6h cooldown for non-urgent items,
    30m discovery-guide de-confliction, 5m active-user suppression, and smart
    multi-item coalescing (2+ normal items -> 1 combined email).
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
from typing import Any, Literal
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from db.connection import get_pool
from hushh_mcp.operons.location.place_rating_policy import SENSITIVE_PLACE_TYPES
from hushh_mcp.operons.location.policy import format_duration_label
from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionLifecycleService,
    account_deletion_user_hash,
)
from hushh_mcp.services.omnichannel_notification_engine import (
    check_push_first_email_deconflict,
    normalize_iana_timezone,
)
from hushh_mcp.services.one_email_collection_templates import (
    CoalescedReminderItem,
    RenderedLifecycleEmail,
    attach_rendered_email_bodies,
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

# Anti-spam & strict opt-in policy constants (Issue #10554)
DAILY_NON_URGENT_CAP = 2
DAILY_TOTAL_CAP = 3
URGENT_MIN_SPACING_MINUTES = 30
QUIET_HOURS_START_HOUR = 22
QUIET_HOURS_END_HOUR = 8
SUBAGENT_COOLDOWN_HOURS = 6
DISCOVERY_DECONFLICT_MINUTES = 30
ACTIVE_SESSION_GRACE_MINUTES = 5
ACTIVE_SESSION_DEFER_MINUTES = 10
CHECKIN_EXPIRE_GRACE_MINUTES = 2
SHARE_EXPIRE_GRACE_MINUTES = 2
LOCATION_LOOKBACK_HOURS = 4
REQUEST_PENDING_WAIT_MINUTES = 15
PENDING_REQUEST_MIN_EXPIRY_MINUTES = 15
CALENDAR_HOLD_REMIND_WINDOW_HOURS = 6
_MAX_TOKEN_CLOCK_SKEW_SECONDS = 300

TIER3_ACTION_TRIGGERS: frozenset[str] = frozenset(
    {
        "location.access_request_pending",
        "location.circle_invite_pending",
        "files.share_request_pending",
        "files.query_request_pending",
        "consent.scope_proposal_pending",
        "consent.answer_request_pending",
        "connect.advisor_review_pending",
        "wallet.card_request_pending",
        "calendar.hold_expiring",
    }
)

TIER4_NUDGE_TRIGGERS: frozenset[str] = frozenset(
    {
        "location.checkin_expired",
        "location.share_checkin_expired",
        "location.share_expired_recipient",
    }
)

_LIFECYCLE_UNSUB_RE = re.compile(
    r"^lifecycle\.([0-9a-f]{64})\.([1-9][0-9]{6,15})\.(0|[0-9a-f]{32})\.([a-z0-9]{3,20})\.([0-9a-f]{64})$"
)
_HEADER_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")


def classify_trigger_tier(trigger_key: str) -> Literal["tier3", "tier4"]:
    """Map any lifecycle reminder trigger to Tier 3 (actionables) or Tier 4 (nudges)."""
    if str(trigger_key or "").strip() in TIER3_ACTION_TRIGGERS:
        return "tier3"
    return "tier4"


def _row_get(row: Any, key: str, default: Any = None) -> Any:
    if row is None:
        return default
    if isinstance(row, dict):
        return row.get(key, default)
    try:
        return row[key]
    except (KeyError, IndexError, TypeError):
        return default


def _sanitize_header_text(value: str | None) -> str:
    """Strip CR, LF, and all ASCII control characters so headers stay strictly RFC-safe."""
    cleaned = _HEADER_CTRL_RE.sub(" ", str(value or ""))
    return " ".join(cleaned.split()).strip()


def compute_quiet_hours_defer_until(
    *,
    quiet_hours_enabled: bool,
    time_zone: str | None,
    now: datetime,
) -> datetime | None:
    """Return UTC wake time (`08:00` local) if `now` falls in `22:00..08:00` local quiet hours.

    Evaluated ONLY when `quiet_hours_enabled` is explicitly True and `time_zone`
    is a non-empty valid IANA zone. Never defers on unset/implicit UTC.
    """
    if not quiet_hours_enabled:
        return None
    tz_name = normalize_iana_timezone(time_zone) or ""
    if not tz_name:
        return None
    try:
        tz = ZoneInfo(tz_name)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return None
    utc_now = now.astimezone(timezone.utc) if now.tzinfo else now.replace(tzinfo=timezone.utc)
    local_now = utc_now.astimezone(tz)
    if local_now.hour >= QUIET_HOURS_START_HOUR:
        wake_date = local_now.date() + timedelta(days=1)
    elif local_now.hour < QUIET_HOURS_END_HOUR:
        wake_date = local_now.date()
    else:
        return None
    local_wake = datetime(
        wake_date.year,
        wake_date.month,
        wake_date.day,
        QUIET_HOURS_END_HOUR,
        0,
        0,
        tzinfo=tz,
    )
    return local_wake.astimezone(timezone.utc)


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
        "body": "You started reviewing a role application in One Career. Jump back in whenever you're ready.",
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
        "body": "You paused a portfolio review in One Finance. Pick it back up whenever you have a minute.",
        "context_label": "REVIEW PAUSED",
        "context_detail": "Continue where you left off in One Finance.",
        "cta_label": "Resume Finance Review",
        "digest_summary": "Continue your paused Finance review.",
    },
    ("mail", "unsent_draft"): {
        "subject": "You left a reply draft waiting in One Mail.",
        "preheader": "Review and send whenever you're ready.",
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
        "body": "You started importing your memory into One and paused before saving. Review and confirm whenever you're ready.",
        "context_label": "IMPORT READY",
        "context_detail": "Your imported Memory notes are waiting for review.",
        "cta_label": "Review Memory Import",
        "digest_summary": "Review and save your imported Memory notes.",
    },
    ("wallet", "card_draft_pending"): {
        "subject": "Your Wallet card draft is waiting in One.",
        "preheader": "Finish saving your card whenever you're ready.",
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
    ("finance", "funding_trade_pending"): {
        "subject": "Your Finance funding step is ready to finish.",
        "preheader": "Pick up right where you paused in One Finance.",
        "headline": "Finish your funding step.",
        "body": "You started a funding or trade review in One Finance and paused before confirming.",
        "context_label": "ACTION PAUSED",
        "context_detail": "Review and finish your paused step in One Finance.",
        "cta_label": "Open Finance",
        "digest_summary": "Finish your paused Finance funding step.",
    },
    ("mail", "followup_review_pending"): {
        "subject": "Your Mail follow-ups are ready for a quick check.",
        "preheader": "Review open email follow-ups whenever you're ready.",
        "headline": "Review your Mail follow-ups.",
        "body": "You paused reviewing open follow-ups in One Mail. Jump back in anytime to wrap them up.",
        "context_label": "FOLLOW-UPS WAITING",
        "context_detail": "Your Mail follow-up review is ready where you left off.",
        "cta_label": "Open Mail",
        "digest_summary": "Review your paused Mail follow-ups.",
    },
    ("calendar", "event_draft_pending"): {
        "subject": "Your Calendar schedule draft is waiting in One.",
        "preheader": "Confirm or adjust your timing whenever you're ready.",
        "headline": "Finish scheduling your event.",
        "body": "You started setting up a meeting or schedule update in One Calendar and paused before confirming.",
        "context_label": "SCHEDULE PAUSED",
        "context_detail": "Continue scheduling where you left off in One Calendar.",
        "cta_label": "Open Calendar",
        "digest_summary": "Finish your paused Calendar scheduling step.",
    },
    ("consent", "access_review_pending"): {
        "subject": "Your Privacy & Access review is waiting in One.",
        "preheader": "Review and confirm access on your terms.",
        "headline": "Finish your access review.",
        "body": "You paused an access review in One Privacy & Access. Nothing changes until you confirm.",
        "context_label": "ACCESS REVIEW",
        "context_detail": "Continue reviewing access settings in One.",
        "cta_label": "Open Privacy & Access",
        "digest_summary": "Finish your paused Privacy & Access review.",
    },
    ("connect", "advisor_onboarding_pending"): {
        "subject": "Your Advisor setup is ready to finish in One.",
        "preheader": "Pick up right where you left off in One Advisor.",
        "headline": "Finish your Advisor setup.",
        "body": "You started setting up your Advisor profile or review in One and paused before finishing.",
        "context_label": "SETUP PAUSED",
        "context_detail": "Continue where you left off in One Advisor.",
        "cta_label": "Open Advisor",
        "digest_summary": "Finish your paused Advisor setup.",
    },
    ("memory", "memory_review_pending"): {
        "subject": "Your Memory updates are ready to review in One.",
        "preheader": "Confirm what belongs in your private Vault.",
        "headline": "Review your Memory updates.",
        "body": "You started reviewing saved Memory items in One and paused before confirming.",
        "context_label": "REVIEW PAUSED",
        "context_detail": "Your private Memory review is waiting where you left off.",
        "cta_label": "Open Memory",
        "digest_summary": "Finish reviewing your private Memory updates.",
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
    """Return whether lifecycle reminder sweeps/drains are enabled on this lane.

    Explicit ``ONE_LIFECYCLE_REMINDERS_ENABLED`` overrides the lane default.
    When unset, defaults to ``False`` on ``production`` (staged opt-in activation)
    and ``True`` on ``dev`` / ``uat``; fails closed on unknown lanes.
    """
    raw = os.getenv("ONE_LIFECYCLE_REMINDERS_ENABLED")
    if raw is not None and raw.strip() != "":
        return raw.strip().lower() not in {"0", "false", "off", "no"}
    try:
        from api.utils.firebase_auth import current_auth_lane

        lane = str(current_auth_lane() or "").strip().lower()
    except Exception:
        return False
    return lane in {"dev", "uat"}


def enabled_lifecycle_subagents() -> frozenset[str]:
    raw = str(os.getenv("ONE_LIFECYCLE_REMINDERS_SUBAGENTS", "*")).strip().lower()
    if raw in {"*", "all"}:
        return frozenset(ALLOWED_LIFECYCLE_SUBAGENTS)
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


_VALID_UNSUB_SCOPES: frozenset[str] = frozenset({"all", "tier3", "tier4"}) | frozenset(
    ALLOWED_LIFECYCLE_SUBAGENTS
)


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
    if norm_scope not in _VALID_UNSUB_SCOPES:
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
    if scope not in _VALID_UNSUB_SCOPES:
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


async def _suppress_pending_outbox_for_scope(conn: Any, *, user_id: str, scope: str) -> None:
    """Explicitly suppress matching pending outbox rows inside the active transaction."""
    if not await _table_exists(conn, "public.one_lifecycle_email_outbox"):
        return
    if scope == "all":
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'suppressed',
                   suppress_reason = 'opted_out',
                   updated_at = NOW()
             WHERE owner_user_id = $1 AND status = 'pending'
            """,
            user_id,
            timeout=5,
        )
    elif scope == "tier3":
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'suppressed',
                   suppress_reason = 'tier3_opted_out',
                   updated_at = NOW()
             WHERE owner_user_id = $1
               AND status = 'pending'
               AND trigger_key = ANY($2::text[])
            """,
            user_id,
            sorted(TIER3_ACTION_TRIGGERS),
            timeout=5,
        )
    elif scope == "tier4":
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'suppressed',
                   suppress_reason = 'tier4_opted_out',
                   updated_at = NOW()
             WHERE owner_user_id = $1
               AND status = 'pending'
               AND (
                 trigger_key = ANY($2::text[])
                 OR trigger_key LIKE 'checkpoint.%'
               )
            """,
            user_id,
            sorted(TIER4_NUDGE_TRIGGERS),
            timeout=5,
        )
    else:
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_outbox
               SET status = 'suppressed',
                   suppress_reason = 'subagent_muted',
                   updated_at = NOW()
             WHERE owner_user_id = $1
               AND status = 'pending'
               AND subagent_key = $2
            """,
            user_id,
            scope,
            timeout=5,
        )


async def unsubscribe_lifecycle_reminders(token: str) -> dict[str, Any]:
    """Honor a 1-click lifecycle reminder unsubscribe token with stale-link protection."""
    claims = parse_lifecycle_unsubscribe_token(token)
    user_hash = f"sha256:{claims['owner_hash']}"
    scope = str(claims["scope"])
    token_gen: UUID | None = claims["generation"]
    issued_at: datetime = claims["issued_at"]

    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        lookup = await conn.fetchrow(
            "SELECT user_id FROM public.one_lifecycle_email_preferences WHERE user_hash = $1",
            user_hash,
            timeout=5,
        )
        if not lookup:
            return {
                "version": 1,
                "unsubscribed": True,
                "revoked": False,
                "alreadyDisabled": True,
                "scope": scope,
            }
        user_id = str(lookup["user_id"])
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

        # Canonical advisory lock order: 448 -> 476 (never 476 -> 448)
        has_attempt_prefs = scope in {"all", "tier4"} and await _table_exists(
            conn, "public.one_attempt_email_preferences"
        )
        if has_attempt_prefs:
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 448))",
                user_id,
                timeout=5,
            )
        await conn.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 476))",
            user_id,
            timeout=5,
        )

        row = await conn.fetchrow(
            "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_id = $1 FOR UPDATE",
            user_id,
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

        action_on = bool(_row_get(row, "action_reminders_enabled", _row_get(row, "enabled", False)))
        nudges_on = bool(
            _row_get(row, "nudges_and_guides_enabled", _row_get(row, "enabled", False))
        )
        scope_currently_on = (
            action_on
            if scope == "tier3"
            else nudges_on
            if scope == "tier4"
            else bool(row["enabled"] or action_on or nudges_on)
        )

        # Stale-link fence: if user explicitly re-enabled AFTER this token was minted,
        # ignore the older link so a delayed unsubscribe cannot cancel a newer opt-in.
        chosen_at = _row_get(row, "chosen_at")
        if token_gen is not None and row["generation"] != token_gen and scope_currently_on:
            return {
                "version": 1,
                "unsubscribed": True,
                "revoked": False,
                "staleTokenIgnored": True,
                "scope": scope,
            }
        if chosen_at is not None and scope_currently_on and chosen_at > issued_at:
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
                   SET enabled = FALSE,
                       action_reminders_enabled = FALSE,
                       nudges_and_guides_enabled = FALSE,
                       revision = revision + 1,
                       updated_at = NOW()
                 WHERE user_id = $1
                   AND (enabled OR action_reminders_enabled OR nudges_and_guides_enabled)
                RETURNING revision
                """,
                user_id,
                timeout=5,
            )
            revoked = updated is not None
        elif scope == "tier3":
            updated = await conn.fetchrow(
                """
                UPDATE public.one_lifecycle_email_preferences
                   SET action_reminders_enabled = FALSE,
                       enabled = nudges_and_guides_enabled,
                       revision = revision + 1,
                       updated_at = NOW()
                 WHERE user_id = $1
                   AND action_reminders_enabled
                RETURNING revision
                """,
                user_id,
                timeout=5,
            )
            revoked = updated is not None
        elif scope == "tier4":
            updated = await conn.fetchrow(
                """
                UPDATE public.one_lifecycle_email_preferences
                   SET nudges_and_guides_enabled = FALSE,
                       enabled = action_reminders_enabled,
                       revision = revision + 1,
                       updated_at = NOW()
                 WHERE user_id = $1
                   AND nudges_and_guides_enabled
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

        await _suppress_pending_outbox_for_scope(conn, user_id=user_id, scope=scope)

        if has_attempt_prefs:
            attempt_updated = await conn.fetchrow(
                """
                UPDATE public.one_attempt_email_preferences
                   SET enabled = FALSE,
                       revision = revision + 1,
                       chosen_at = NOW()
                 WHERE user_id = $1 AND enabled
                RETURNING revision
                """,
                user_id,
                timeout=5,
            )
            if attempt_updated is not None:
                revoked = True
            if await _table_exists(conn, "public.one_attempt_email_outbox"):
                await conn.execute(
                    """
                    UPDATE public.one_attempt_email_outbox
                       SET status = 'suppressed'
                     WHERE user_id = $1 AND status = 'pending'
                    """,
                    user_id,
                    timeout=5,
                )

    return {"version": 1, "unsubscribed": True, "revoked": revoked, "scope": scope}


def _public_preference(row: Any | None) -> dict[str, Any]:
    """Zero-trust opt-in representation: missing preference row is strictly FALSE."""
    if row is None:
        return {
            "enabled": False,
            "actionRemindersEnabled": False,
            "nudgesAndGuidesEnabled": False,
            "quietHoursEnabled": False,
            "timeZone": None,
            "mutedSubagents": [],
            "revision": 0,
            "generation": None,
            "deliveryBlocked": False,
        }
    blocked = bool(_row_get(row, "delivery_blocked", False))
    action_on = bool(_row_get(row, "action_reminders_enabled", False)) and not blocked
    nudges_on = bool(_row_get(row, "nudges_and_guides_enabled", False)) and not blocked
    raw_tz = _row_get(row, "time_zone")
    tz_val = str(raw_tz).strip() if raw_tz and str(raw_tz).strip() else None
    return {
        "enabled": bool(action_on or nudges_on),
        "actionRemindersEnabled": action_on,
        "nudgesAndGuidesEnabled": nudges_on,
        "quietHoursEnabled": bool(_row_get(row, "quiet_hours_enabled", False)) and bool(tz_val),
        "timeZone": tz_val,
        "mutedSubagents": list(_row_get(row, "muted_subagents") or []),
        "revision": int(_row_get(row, "revision", 0) or 0),
        "generation": str(row["generation"]) if _row_get(row, "generation") else None,
        "deliveryBlocked": blocked,
    }


async def get_lifecycle_email_preference(user_id: str) -> dict[str, Any]:
    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        if user_id not in await AccountDeletionLifecycleService.active_projection_user_ids(
            conn, user_ids=[user_id]
        ):
            raise PermissionError("Account unavailable")
        row = None
        if await _table_exists(conn, "public.one_lifecycle_email_preferences"):
            row = await conn.fetchrow(
                "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_id = $1",
                user_id,
                timeout=5,
            )
    return _public_preference(row)


def _validate_iana_timezone(time_zone: str | None, *, required: bool = False) -> str | None:
    """Strictly validate an IANA timezone name; raise ValueError (HTTP 400) on invalid input."""
    if time_zone is None or not str(time_zone).strip():
        if required:
            raise ValueError(
                "A valid local IANA time zone is required when quiet hours are enabled"
            )
        return None
    candidate = str(time_zone).strip()
    if len(candidate) > 64 or _HEADER_CTRL_RE.search(candidate):
        raise ValueError("Invalid IANA time zone")
    try:
        ZoneInfo(candidate)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        raise ValueError(f"Invalid IANA time zone: {candidate}") from None
    return candidate


async def update_lifecycle_email_preference(
    user_id: str,
    *,
    enabled: bool | None = None,
    action_reminders_enabled: bool | None = None,
    nudges_and_guides_enabled: bool | None = None,
    quiet_hours_enabled: bool | None = None,
    time_zone: str | None = None,
    time_zone_provided: bool = False,
    muted_subagents: list[str] | None = None,
    expected_revision: int | None = None,
) -> dict[str, Any]:
    from hushh_mcp.services import marketing_preferences

    # Validate explicit timezone up front so invalid IANA names (or quietHoursEnabled=True
    # explicitly clearing timeZone to None) always return 400 before touching Postgres.
    validated_tz: str | None = None
    if time_zone is not None and str(time_zone).strip() != "":
        validated_tz = _validate_iana_timezone(time_zone, required=False)
    if quiet_hours_enabled is True and time_zone_provided and validated_tz is None:
        _validate_iana_timezone(None, required=True)

    clean_muted: list[str] | None = None
    if muted_subagents is not None:
        clean_muted = []
        for raw in muted_subagents:
            key = normalize_subagent_key(raw)
            if key not in clean_muted:
                clean_muted.append(key)

    enabling_any = bool(
        action_reminders_enabled is True
        or nudges_and_guides_enabled is True
        or (
            enabled is True
            and action_reminders_enabled is None
            and nudges_and_guides_enabled is None
        )
    )
    # Turning ON requires a verified account email; turning OFF always works offline.
    recipient = await marketing_preferences.verified_recipient(user_id) if enabling_any else None
    recipient_email_hash = recipient["email_hash"] if recipient else None

    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        if user_id not in await AccountDeletionLifecycleService.active_projection_user_ids(
            conn, user_ids=[user_id]
        ):
            raise PermissionError("Account unavailable")

        # Canonical advisory lock order: 448 -> 476
        has_attempt_prefs = await _table_exists(conn, "public.one_attempt_email_preferences")
        if has_attempt_prefs:
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 448))", user_id, timeout=5
            )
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
        current_rev = int(current["revision"]) if current else 0
        if expected_revision is not None and int(expected_revision) != current_rev:
            raise marketing_preferences.PreferenceConflict(
                "Email preferences changed; refresh and choose again"
            )

        prev_action = bool(_row_get(current, "action_reminders_enabled", False))
        prev_nudges = bool(_row_get(current, "nudges_and_guides_enabled", False))
        if action_reminders_enabled is None and nudges_and_guides_enabled is None:
            if enabled is not None:
                next_action = bool(enabled)
                next_nudges = bool(enabled)
            else:
                next_action = prev_action
                next_nudges = prev_nudges
        else:
            next_action = (
                bool(action_reminders_enabled)
                if action_reminders_enabled is not None
                else prev_action
            )
            next_nudges = (
                bool(nudges_and_guides_enabled)
                if nudges_and_guides_enabled is not None
                else prev_nudges
            )

        next_enabled = bool(next_action or next_nudges)
        if current and current["delivery_blocked"] and next_enabled:
            raise PermissionError("Email delivery is held due to bounce or complaint")

        next_quiet = (
            bool(quiet_hours_enabled)
            if quiet_hours_enabled is not None
            else bool(_row_get(current, "quiet_hours_enabled", False))
        )
        prev_tz = _row_get(current, "time_zone")
        if time_zone_provided or time_zone is not None:
            next_tz = validated_tz
        else:
            next_tz = str(prev_tz).strip() if prev_tz and str(prev_tz).strip() else None

        if next_quiet:
            next_tz = _validate_iana_timezone(next_tz, required=True)

        next_muted = (
            clean_muted
            if clean_muted is not None
            else list(_row_get(current, "muted_subagents") or [])
        )
        address_hash = recipient_email_hash or (
            _row_get(current, "email_hash") if current else None
        )

        next_revision = current_rev + 1
        renewed = (
            (next_action and not prev_action)
            or (next_nudges and not prev_nudges)
            or (
                next_enabled
                and current is not None
                and address_hash is not None
                and _row_get(current, "email_hash") != address_hash
            )
        )
        next_gen = uuid4() if (renewed or current is None) else current["generation"]
        row = await conn.fetchrow(
            """
            INSERT INTO public.one_lifecycle_email_preferences (
              user_id, enabled, action_reminders_enabled, nudges_and_guides_enabled,
              quiet_hours_enabled, time_zone, muted_subagents,
              revision, generation, email_hash, chosen_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8, $9, $10, NOW(), NOW())
            ON CONFLICT (user_id) DO UPDATE SET
              enabled = EXCLUDED.enabled,
              action_reminders_enabled = EXCLUDED.action_reminders_enabled,
              nudges_and_guides_enabled = EXCLUDED.nudges_and_guides_enabled,
              quiet_hours_enabled = EXCLUDED.quiet_hours_enabled,
              time_zone = EXCLUDED.time_zone,
              muted_subagents = EXCLUDED.muted_subagents,
              revision = EXCLUDED.revision,
              generation = EXCLUDED.generation,
              email_hash = COALESCE(EXCLUDED.email_hash, one_lifecycle_email_preferences.email_hash),
              chosen_at = CASE
                WHEN $11 THEN NOW()
                ELSE COALESCE(one_lifecycle_email_preferences.chosen_at, NOW())
              END,
              updated_at = NOW()
            RETURNING *
            """,
            user_id,
            next_enabled,
            next_action,
            next_nudges,
            next_quiet,
            next_tz,
            next_muted,
            next_revision,
            next_gen,
            address_hash,
            bool(renewed),
            timeout=5,
        )

        # Immediately suppress pending outbox rows for any disabled tier inside the same tx
        if not next_enabled:
            await _suppress_pending_outbox_for_scope(conn, user_id=user_id, scope="all")
        else:
            if not next_action:
                await _suppress_pending_outbox_for_scope(conn, user_id=user_id, scope="tier3")
            if not next_nudges:
                await _suppress_pending_outbox_for_scope(conn, user_id=user_id, scope="tier4")

        # Sync Tier 4 discovery guides (one_attempt_email_preferences) with nudges_and_guides_enabled
        if has_attempt_prefs:
            if not next_nudges:
                await conn.execute(
                    """
                    UPDATE public.one_attempt_email_preferences
                       SET enabled = FALSE, revision = revision + 1, chosen_at = NOW()
                     WHERE user_id = $1 AND enabled
                    """,
                    user_id,
                    timeout=5,
                )
                if await _table_exists(conn, "public.one_attempt_email_outbox"):
                    await conn.execute(
                        """
                        UPDATE public.one_attempt_email_outbox
                           SET status = 'suppressed'
                         WHERE user_id = $1 AND status = 'pending'
                        """,
                        user_id,
                        timeout=5,
                    )
            elif address_hash and await _table_exists(conn, "public.one_product_activity_epochs"):
                epoch = await conn.fetchval(
                    """
                    INSERT INTO public.one_product_activity_epochs(user_id)
                    VALUES ($1)
                    ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
                    RETURNING generation
                    """,
                    user_id,
                    timeout=5,
                )
                await conn.execute(
                    """
                    INSERT INTO public.one_attempt_email_preferences
                      (user_id, enabled, revision, generation, activity_generation,
                       email_hash, disclosure_version, consent_at)
                    VALUES ($1, TRUE, 1, $2, $3, $4, 'one-attempt-email-v1', NOW())
                    ON CONFLICT (user_id) DO UPDATE SET
                      enabled = CASE WHEN one_attempt_email_preferences.delivery_blocked THEN FALSE ELSE TRUE END,
                      revision = CASE WHEN one_attempt_email_preferences.delivery_blocked
                                      THEN one_attempt_email_preferences.revision
                                      ELSE one_attempt_email_preferences.revision + 1 END,
                      generation = CASE WHEN one_attempt_email_preferences.delivery_blocked
                                        THEN one_attempt_email_preferences.generation
                                        ELSE EXCLUDED.generation END,
                      activity_generation = CASE WHEN one_attempt_email_preferences.delivery_blocked
                                                 THEN one_attempt_email_preferences.activity_generation
                                                 ELSE EXCLUDED.activity_generation END,
                      email_hash = CASE WHEN one_attempt_email_preferences.delivery_blocked
                                        THEN one_attempt_email_preferences.email_hash
                                        ELSE EXCLUDED.email_hash END,
                      consent_at = CASE WHEN one_attempt_email_preferences.delivery_blocked
                                        THEN one_attempt_email_preferences.consent_at
                                        ELSE NOW() END,
                      chosen_at = NOW()
                    """,
                    user_id,
                    uuid4(),
                    epoch,
                    address_hash,
                    timeout=5,
                )
    return _public_preference(row)


async def _get_opted_in_lifecycle_preference_row(
    conn: Any,
    *,
    user_id: str,
    email_hash: str,
) -> tuple[Any | None, str]:
    """Zero-trust opt-in lookup: NEVER auto-enrolls a missing preference row.

    Returns ``(pref_row, suppress_reason)``. Missing row -> ``(None, "not_opted_in")``.
    """
    existing = await conn.fetchrow(
        "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_id = $1 FOR UPDATE",
        user_id,
        timeout=5,
    )
    if existing is None:
        return None, "not_opted_in"
    if _row_get(existing, "delivery_blocked", False):
        return None, "delivery_blocked"
    action_on = bool(_row_get(existing, "action_reminders_enabled", False))
    nudges_on = bool(_row_get(existing, "nudges_and_guides_enabled", False))
    if not (action_on or nudges_on):
        return None, "opted_out"
    if _row_get(existing, "email_hash") != email_hash:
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
    return existing, ""


async def _ensure_lifecycle_preference_row(
    conn: Any,
    *,
    user_id: str,
    email_hash: str,
) -> Any | None:
    """Back-compatible wrapper enforcing strict opt-in (never auto-enrolls absent rows)."""
    pref_row, _reason = await _get_opted_in_lifecycle_preference_row(
        conn, user_id=user_id, email_hash=email_hash
    )
    return pref_row


def _decrypt_visit_place(visit_row: dict[str, Any]) -> dict[str, Any]:
    """Lazily load visit-place decryption so module import stays env-independent."""
    from hushh_mcp.services.one_location_place_rating_service import (
        _decrypt_visit_place as decrypt_fn,
    )

    return dict(decrypt_fn(visit_row))


def resolve_safe_visit_place_info(visit_row: dict[str, Any] | None) -> tuple[str | None, bool]:
    """Transiently decrypt `one_location_nearby_visits` in RAM for post-visit emails.

    Returns ``(place_label, is_sensitive)``:
    - Flags `is_sensitive=True` for `SENSITIVE_PLACE_TYPES` (medical, shelter,
      worship, legal, funeral) so sensitive visits are never emailed or persisted
      in plaintext.
    - Fails closed (`place_label=None`, generic subject `"How was your recent visit?"`)
      whenever structured `category` is blank/missing so uncategorized or sensitive
      venues never leak into email subject lines.
    - Strips CR, LF, and ASCII control characters from any label before it can
      enter email headers.
    - Never reads or returns GPS coordinates or provider place IDs.
    """
    if not visit_row:
        return None, False
    try:
        payload = _decrypt_visit_place(dict(visit_row))
    except Exception:
        logger.debug("lifecycle_reminder.visit_place_decrypt_unavailable", exc_info=True)
        return None, False
    category = str(payload.get("category") or "").strip().lower()
    if category in SENSITIVE_PLACE_TYPES:
        return None, True
    if not category:
        return None, False
    label = _sanitize_header_text(str(payload.get("label") or ""))
    if not label or len(label) > 96:
        return None, False
    if re.search(r"\b(kai|nav)\b", label, flags=re.IGNORECASE):
        return None, False
    return label, False


def resolve_safe_visit_place_label(visit_row: dict[str, Any] | None) -> str | None:
    """Return ONLY the non-sensitive public venue display label, or None."""
    label, _is_sensitive = resolve_safe_visit_place_info(visit_row)
    return label


async def _table_exists(conn: Any, qualified_name: str) -> bool:
    return bool(
        await conn.fetchval(
            "SELECT to_regclass($1) IS NOT NULL",
            qualified_name,
            timeout=5,
        )
    )


async def _fetch_display_names(conn: Any, user_ids: list[str] | set[str]) -> dict[str, str]:
    """Batch-resolve display names from ``public.actor_identity_cache`` safely.

    ``public.actor_profiles`` does not store ``display_name``; display names live
    in ``public.actor_identity_cache`` (migration 084+). Guarded by
    ``_table_exists`` and isolated so a missing cache table never aborts sweeps.
    """
    unique_ids = sorted({str(uid).strip() for uid in user_ids if uid and str(uid).strip()})
    if not unique_ids:
        return {}
    try:
        if not await _table_exists(conn, "public.actor_identity_cache"):
            return {}
        rows = await conn.fetch(
            """
            SELECT user_id, display_name
              FROM public.actor_identity_cache
             WHERE user_id = ANY($1::text[])
               AND display_name IS NOT NULL
            """,
            unique_ids,
            timeout=5,
        )
        return {
            str(r["user_id"]): str(r["display_name"]).strip()
            for r in rows
            if r.get("display_name") and str(r["display_name"]).strip()
        }
    except Exception:  # noqa: BLE001
        logger.warning("lifecycle_reminder.display_name_lookup_failed", exc_info=True)
        return {}


async def _sweep_location_candidates(conn: Any, now: datetime) -> list[LifecycleCandidate]:
    """Sweep authoritative Location tables for LOC-1..LOC-4 due reminder candidates."""
    candidates: list[LifecycleCandidate] = []
    grace_cutoff = now - timedelta(minutes=CHECKIN_EXPIRE_GRACE_MINUTES)
    lookback_floor = now - timedelta(hours=LOCATION_LOOKBACK_HOURS)

    # LOC-1a: Nearby Check-In auto-checkout completion + post-visit rating follow-up.
    # Because Nearby Check-In automatically checks out when its timer completes,
    # ensure overdue active rows are cleanly expired (NULLing all 7 anchor columns
    # and closing the encrypted visit row) and invite the owner to rate their visit
    # ONLY if they haven't already rated it.
    try:
        if await _table_exists(
            conn, "public.one_location_nearby_presences"
        ) and await _table_exists(conn, "public.one_location_nearby_visits"):
            auto_expired_rows = await conn.fetch(
                """
                WITH due AS MATERIALIZED (
                  SELECT id, owner_user_id, checked_in_at, expires_at, rating_visit_id
                    FROM public.one_location_nearby_presences
                   WHERE status = 'active'
                     AND expires_at <= $1
                   ORDER BY expires_at ASC, id ASC
                   LIMIT 50
                   FOR UPDATE SKIP LOCKED
                )
                UPDATE public.one_location_nearby_presences p
                   SET status = 'expired',
                       anchor_ciphertext = NULL,
                       anchor_iv = NULL,
                       anchor_tag = NULL,
                       anchor_algorithm = NULL,
                       anchor_key_id = NULL,
                       anchor_cell_epoch = NULL,
                       anchor_cell_token = NULL,
                       version = p.version + 1,
                       updated_at = NOW()
                  FROM due
                 WHERE p.id = due.id
                RETURNING p.id, due.owner_user_id, due.checked_in_at, due.expires_at,
                          due.rating_visit_id
                """,
                now,
                timeout=5,
            )
            for exp in auto_expired_rows:
                if exp.get("rating_visit_id") is not None:
                    await conn.execute(
                        """
                        UPDATE public.one_location_nearby_visits
                           SET ended_at = COALESCE(ended_at, $2),
                               updated_at = NOW()
                         WHERE id = $1
                           AND owner_user_id = $3
                           AND ended_at IS NULL
                        """,
                        exp["rating_visit_id"],
                        exp["expires_at"],
                        exp["owner_user_id"],
                        timeout=5,
                    )
                else:
                    await conn.execute(
                        """
                        UPDATE public.one_location_nearby_visits
                           SET ended_at = COALESCE(ended_at, $2),
                               updated_at = NOW()
                         WHERE owner_user_id = $1
                           AND ended_at IS NULL
                           AND checked_in_at BETWEEN $3 - INTERVAL '5 minutes'
                                                 AND $3 + INTERVAL '5 minutes'
                        """,
                        exp["owner_user_id"],
                        exp["expires_at"],
                        exp["checked_in_at"],
                        timeout=5,
                    )

            nearby_rows = await conn.fetch(
                """
                SELECT p.id AS presence_id, p.owner_user_id, p.checked_in_at, p.expires_at,
                       v.id AS visit_id, v.expires_at AS visit_expires_at
                  FROM public.one_location_nearby_presences p
                  JOIN LATERAL (
                    SELECT v.id, v.expires_at, v.rated_at, v.checked_in_at, v.ended_at
                      FROM public.one_location_nearby_visits v
                     WHERE v.owner_user_id = p.owner_user_id
                       AND (
                         (p.rating_visit_id IS NOT NULL AND v.id = p.rating_visit_id)
                         OR v.checked_in_at BETWEEN p.checked_in_at - INTERVAL '5 minutes'
                                                AND p.checked_in_at + INTERVAL '5 minutes'
                         OR (
                           v.ended_at IS NOT NULL
                           AND v.ended_at BETWEEN p.expires_at - INTERVAL '5 minutes'
                                              AND p.expires_at + INTERVAL '5 minutes'
                         )
                       )
                     ORDER BY (p.rating_visit_id IS NOT NULL AND v.id = p.rating_visit_id) DESC,
                              (v.ended_at IS NOT NULL
                               AND v.ended_at BETWEEN p.expires_at - INTERVAL '5 minutes'
                                                  AND p.expires_at + INTERVAL '5 minutes') DESC,
                              COALESCE(v.ended_at, v.checked_in_at) DESC
                     LIMIT 1
                  ) v ON TRUE
                 WHERE p.checked_out_at IS NULL
                   AND p.expires_at <= $1
                   AND p.expires_at >= $2
                   AND v.rated_at IS NULL
                   AND v.expires_at > $3
                 ORDER BY p.expires_at ASC
                 LIMIT 50
                """,
                grace_cutoff,
                lookback_floor,
                now,
                timeout=5,
            )
            for row in nearby_rows:
                duration_mins = max(
                    15,
                    int(round((row["expires_at"] - row["checked_in_at"]).total_seconds() / 60.0)),
                )
                visit_id = str(row["visit_id"])
                candidates.append(
                    LifecycleCandidate(
                        owner_user_id=str(row["owner_user_id"]),
                        subagent_key="location",
                        trigger_key="location.checkin_expired",
                        entity_id=visit_id,
                        entity_revision=1,
                        priority="urgent",
                        due_at=row["expires_at"] + timedelta(minutes=CHECKIN_EXPIRE_GRACE_MINUTES),
                        expires_at=min(
                            row["visit_expires_at"],
                            row["expires_at"] + timedelta(hours=LOCATION_LOOKBACK_HOURS),
                        ),
                        resume_path="/one/location?action=ratings",
                        payload_safe={
                            "visit_id": visit_id,
                            "presence_id": str(row["presence_id"]),
                            "duration_minutes": duration_mins,
                            "event_started_at": row["checked_in_at"].isoformat(),
                        },
                    )
                )
    except Exception:  # noqa: BLE001
        logger.warning(
            "lifecycle_reminder.sweep_failed trigger=location.checkin_expired", exc_info=True
        )

    # LOC-1b & LOC-2: Circle Check-In share grants & naturally expired incoming live shares
    if await _table_exists(conn, "public.one_location_share_grants"):
        try:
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
                        resume_path="/one/location/check-in",
                        payload_safe={
                            "duration_minutes": duration_mins,
                            "event_started_at": row["created_at"].isoformat(),
                        },
                    )
                )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=location.share_checkin_expired",
                exc_info=True,
            )

        # LOC-2: Incoming live location share naturally expired (NEVER if revoked early!)
        try:
            share_grace_cutoff = now - timedelta(minutes=SHARE_EXPIRE_GRACE_MINUTES)
            share_rows = await conn.fetch(
                """
                SELECT g.id, g.owner_user_id, g.recipient_user_id, g.duration_hours,
                       g.created_at, g.expires_at
                  FROM public.one_location_share_grants g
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
            sender_names = await _fetch_display_names(
                conn, [str(r["owner_user_id"]) for r in share_rows]
            )
            for row in share_rows:
                duration_mins = max(15, int(round(float(row["duration_hours"] or 1.0) * 60.0)))
                grant_id = str(row["id"])
                sender_name = sender_names.get(str(row["owner_user_id"]))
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
                        resume_path="/one/location?action=ask",
                        payload_safe={
                            "grant_id": grant_id,
                            "sender_first_name": _first_name_safe(sender_name),
                            "duration_minutes": duration_mins,
                            "event_started_at": row["created_at"].isoformat(),
                        },
                    )
                )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=location.share_expired_recipient",
                exc_info=True,
            )

    # LOC-3: Incoming location access / extension request unanswered >= 15 min
    req_cutoff = now - timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES)
    req_floor = now - timedelta(hours=24)
    try:
        if await _table_exists(conn, "public.one_location_access_requests"):
            req_rows = await conn.fetch(
                """
                SELECT r.id, r.owner_user_id, r.requester_user_id, r.requested_at
                  FROM public.one_location_access_requests r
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
            requester_names = await _fetch_display_names(
                conn, [str(r["requester_user_id"]) for r in req_rows]
            )
            for row in req_rows:
                req_id = str(row["id"])
                req_name = requester_names.get(str(row["requester_user_id"]))
                candidates.append(
                    LifecycleCandidate(
                        owner_user_id=str(row["owner_user_id"]),
                        subagent_key="location",
                        trigger_key="location.access_request_pending",
                        entity_id=req_id,
                        entity_revision=1,
                        priority="normal",
                        due_at=row["requested_at"]
                        + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                        expires_at=row["requested_at"] + timedelta(hours=24),
                        resume_path=f"/one/location?section=approvals&requestId={req_id}",
                        payload_safe={
                            "request_id": req_id,
                            "requester_first_name": _first_name_safe(
                                req_name, fallback="Someone in your circle"
                            ),
                            "event_started_at": row["requested_at"].isoformat(),
                        },
                    )
                )
    except Exception:  # noqa: BLE001
        logger.warning(
            "lifecycle_reminder.sweep_failed trigger=location.access_request_pending", exc_info=True
        )

    # LOC-4: Pending Circle membership invitation unanswered >= 15 min
    min_expiry = now + timedelta(minutes=PENDING_REQUEST_MIN_EXPIRY_MINUTES)
    try:
        if await _table_exists(conn, "public.one_location_circle_member_invites"):
            invite_rows = await conn.fetch(
                """
                SELECT i.id, i.inviter_user_id, i.invitee_user_id, i.created_at, i.expires_at
                  FROM public.one_location_circle_member_invites i
                 WHERE i.status = 'pending'
                   AND i.responded_at IS NULL
                   AND i.cancelled_at IS NULL
                   AND i.created_at <= $1
                   AND i.created_at >= $2
                   AND i.expires_at > $3
                 ORDER BY i.created_at ASC
                 LIMIT 50
                """,
                req_cutoff,
                req_floor,
                min_expiry,
                timeout=5,
            )
            inviter_names = await _fetch_display_names(
                conn, [str(r["inviter_user_id"]) for r in invite_rows]
            )
            for row in invite_rows:
                invite_id = str(row["id"])
                inviter_name = inviter_names.get(str(row["inviter_user_id"]))
                candidates.append(
                    LifecycleCandidate(
                        owner_user_id=str(row["invitee_user_id"]),
                        subagent_key="location",
                        trigger_key="location.circle_invite_pending",
                        entity_id=invite_id,
                        entity_revision=1,
                        priority="normal",
                        due_at=row["created_at"] + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                        expires_at=row["expires_at"],
                        resume_path="/one/location?view=people",
                        payload_safe={
                            "invite_id": invite_id,
                            "inviter_first_name": _first_name_safe(
                                inviter_name, fallback="Your connection"
                            ),
                            "event_started_at": row["created_at"].isoformat(),
                        },
                    )
                )
    except Exception:  # noqa: BLE001
        logger.warning(
            "lifecycle_reminder.sweep_failed trigger=location.circle_invite_pending", exc_info=True
        )

    return candidates


async def _sweep_cross_subagent_candidates(
    conn: Any, now: datetime, *, allowed_subagents: frozenset[str]
) -> list[LifecycleCandidate]:
    """Sweep authoritative pending-action tables across all non-message subagents.

    Every table read is guarded by ``_table_exists`` and isolated in its own
    try/except block for rolling-deploy safety and zero-PII hygiene.
    """
    candidates: list[LifecycleCandidate] = []
    req_cutoff = now - timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES)
    req_floor = now - timedelta(hours=48)
    min_expiry = now + timedelta(minutes=PENDING_REQUEST_MIN_EXPIRY_MINUTES)

    # FILES: Incoming Drive document share requests awaiting owner review
    if "files" in allowed_subagents:
        try:
            if await _table_exists(conn, "public.drive_share_requests"):
                rows = await conn.fetch(
                    """
                    SELECT r.request_id, r.user_id, r.recipient_user_id,
                           r.revision, r.created_at, r.expires_at
                      FROM public.drive_share_requests r
                     WHERE r.status IN ('pending', 'review_ready')
                       AND r.created_at <= $1
                       AND r.created_at >= $2
                       AND r.expires_at > $3
                     ORDER BY r.created_at ASC
                     LIMIT 50
                    """,
                    req_cutoff,
                    req_floor,
                    min_expiry,
                    timeout=5,
                )
                req_names = await _fetch_display_names(
                    conn, [str(r["recipient_user_id"]) for r in rows]
                )
                for row in rows:
                    req_id = str(row["request_id"])
                    req_name = req_names.get(str(row["recipient_user_id"]))
                    candidates.append(
                        LifecycleCandidate(
                            owner_user_id=str(row["user_id"]),
                            subagent_key="files",
                            trigger_key="files.share_request_pending",
                            entity_id=req_id,
                            entity_revision=max(1, int(row["revision"] or 0) + 1),
                            priority="normal",
                            due_at=row["created_at"]
                            + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                            expires_at=row["expires_at"],
                            resume_path="/one/files",
                            payload_safe={
                                "request_id": req_id,
                                "requester_first_name": _first_name_safe(
                                    req_name, fallback="Someone you know"
                                ),
                                "event_started_at": row["created_at"].isoformat(),
                            },
                        )
                    )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=files.share_request_pending", exc_info=True
            )

        # FILES: Incoming Drive live query requests ("Ask about files") awaiting owner approval
        try:
            if await _table_exists(conn, "public.drive_live_query_requests"):
                q_rows = await conn.fetch(
                    """
                    SELECT r.request_id, r.user_id, r.requester_user_id,
                           r.revision, r.created_at, r.expires_at
                      FROM public.drive_live_query_requests r
                     WHERE r.status = 'pending'
                       AND r.decided_at IS NULL
                       AND r.created_at <= $1
                       AND r.created_at >= $2
                       AND r.expires_at > $3
                     ORDER BY r.created_at ASC
                     LIMIT 50
                    """,
                    req_cutoff,
                    req_floor,
                    min_expiry,
                    timeout=5,
                )
                q_names = await _fetch_display_names(
                    conn, [str(r["requester_user_id"]) for r in q_rows]
                )
                for row in q_rows:
                    req_id = str(row["request_id"])
                    req_name = q_names.get(str(row["requester_user_id"]))
                    candidates.append(
                        LifecycleCandidate(
                            owner_user_id=str(row["user_id"]),
                            subagent_key="files",
                            trigger_key="files.query_request_pending",
                            entity_id=req_id,
                            entity_revision=max(1, int(row["revision"] or 0)),
                            priority="normal",
                            due_at=row["created_at"]
                            + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                            expires_at=row["expires_at"],
                            resume_path="/one/files",
                            payload_safe={
                                "request_id": req_id,
                                "requester_first_name": _first_name_safe(
                                    req_name, fallback="Someone you know"
                                ),
                                "event_started_at": row["created_at"].isoformat(),
                            },
                        )
                    )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=files.query_request_pending", exc_info=True
            )

    # CONSENT: Pending connection scope proposals & private answer requests
    if "consent" in allowed_subagents:
        try:
            if await _table_exists(conn, "public.connection_scope_proposals"):
                rows = await conn.fetch(
                    """
                    SELECT p.id, p.direction, p.owner_user_id, p.receiver_user_id,
                           p.created_at, p.expires_at
                      FROM public.connection_scope_proposals p
                     WHERE p.status = 'pending'
                       AND p.resolved_at IS NULL
                       AND p.created_at <= $1
                       AND p.created_at >= $2
                       AND p.expires_at > $3
                     ORDER BY p.created_at ASC
                     LIMIT 50
                    """,
                    req_cutoff,
                    req_floor,
                    min_expiry,
                    timeout=5,
                )
                counterpart_ids = [
                    str(r["receiver_user_id"])
                    if str(r["direction"]) == "requested"
                    else str(r["owner_user_id"])
                    for r in rows
                ]
                counterpart_names = await _fetch_display_names(conn, counterpart_ids)
                for row in rows:
                    is_requested = str(row["direction"]) == "requested"
                    target_user_id = (
                        str(row["owner_user_id"]) if is_requested else str(row["receiver_user_id"])
                    )
                    counterpart_id = (
                        str(row["receiver_user_id"]) if is_requested else str(row["owner_user_id"])
                    )
                    prop_id = str(row["id"])
                    candidates.append(
                        LifecycleCandidate(
                            owner_user_id=target_user_id,
                            subagent_key="consent",
                            trigger_key="consent.scope_proposal_pending",
                            entity_id=prop_id,
                            entity_revision=1,
                            priority="normal",
                            due_at=row["created_at"]
                            + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                            expires_at=row["expires_at"],
                            resume_path="/one/consent",
                            payload_safe={
                                "proposal_id": prop_id,
                                "counterpart_first_name": _first_name_safe(
                                    counterpart_names.get(counterpart_id),
                                    fallback="Your connection",
                                ),
                                "event_started_at": row["created_at"].isoformat(),
                            },
                        )
                    )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=consent.scope_proposal_pending",
                exc_info=True,
            )

        try:
            if await _table_exists(conn, "public.pkm_answer_requests"):
                rows = await conn.fetch(
                    """
                    SELECT r.request_id, r.owner_user_id, r.requester_user_id,
                           r.created_at, r.expires_at
                      FROM public.pkm_answer_requests r
                     WHERE r.status IN ('awaiting_owner', 'awaiting_owner_engagement')
                       AND r.approved_at IS NULL
                       AND r.declined_at IS NULL
                       AND r.cancelled_at IS NULL
                       AND r.created_at <= $1
                       AND r.created_at >= $2
                       AND (r.expires_at IS NULL OR r.expires_at > $3)
                     ORDER BY r.created_at ASC
                     LIMIT 50
                    """,
                    req_cutoff,
                    req_floor,
                    min_expiry,
                    timeout=5,
                )
                req_names = await _fetch_display_names(
                    conn, [str(r["requester_user_id"]) for r in rows]
                )
                for row in rows:
                    req_id = str(row["request_id"])
                    exp = row["expires_at"] or (row["created_at"] + timedelta(hours=72))
                    candidates.append(
                        LifecycleCandidate(
                            owner_user_id=str(row["owner_user_id"]),
                            subagent_key="consent",
                            trigger_key="consent.answer_request_pending",
                            entity_id=req_id,
                            entity_revision=1,
                            priority="normal",
                            due_at=row["created_at"]
                            + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                            expires_at=exp,
                            resume_path="/one/consent",
                            payload_safe={
                                "request_id": req_id,
                                "requester_first_name": _first_name_safe(
                                    req_names.get(str(row["requester_user_id"])),
                                    fallback="Someone in One",
                                ),
                                "event_started_at": row["created_at"].isoformat(),
                            },
                        )
                    )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=consent.answer_request_pending",
                exc_info=True,
            )

    # CONNECT / ADVISOR: Pending portfolio review requests waiting for advisor response
    if "connect" in allowed_subagents:
        try:
            if await _table_exists(conn, "public.advisor_review_requests"):
                rows = await conn.fetch(
                    """
                    SELECT r.id, r.advisor_user_id, r.owner_user_id,
                           r.plan_revision, r.created_at, r.expires_at
                      FROM public.advisor_review_requests r
                     WHERE r.status = 'pending'
                       AND r.accepted_at IS NULL
                       AND r.created_at <= $1
                       AND r.created_at >= $2
                       AND r.expires_at > $3
                     ORDER BY r.created_at ASC
                     LIMIT 50
                    """,
                    req_cutoff,
                    req_floor,
                    min_expiry,
                    timeout=5,
                )
                owner_names = await _fetch_display_names(
                    conn, [str(r["owner_user_id"]) for r in rows]
                )
                for row in rows:
                    req_id = str(row["id"])
                    candidates.append(
                        LifecycleCandidate(
                            owner_user_id=str(row["advisor_user_id"]),
                            subagent_key="connect",
                            trigger_key="connect.advisor_review_pending",
                            entity_id=req_id,
                            entity_revision=max(1, int(row["plan_revision"] or 0) + 1),
                            priority="normal",
                            due_at=row["created_at"]
                            + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                            expires_at=row["expires_at"],
                            resume_path="/one/connect",
                            payload_safe={
                                "request_id": req_id,
                                "client_first_name": _first_name_safe(
                                    owner_names.get(str(row["owner_user_id"])),
                                    fallback="A client",
                                ),
                                "event_started_at": row["created_at"].isoformat(),
                            },
                        )
                    )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=connect.advisor_review_pending",
                exc_info=True,
            )

    # WALLET: Pending card share requests awaiting target approval
    if "wallet" in allowed_subagents:
        try:
            if await _table_exists(conn, "public.wallet_card_requests"):
                rows = await conn.fetch(
                    """
                    SELECT r.id, r.target_user_id, r.requester_user_id,
                           r.created_at, r.expires_at
                      FROM public.wallet_card_requests r
                     WHERE r.status = 'pending'
                       AND r.resolved_at IS NULL
                       AND r.created_at <= $1
                       AND r.created_at >= $2
                       AND r.expires_at > $3
                     ORDER BY r.created_at ASC
                     LIMIT 50
                    """,
                    req_cutoff,
                    req_floor,
                    min_expiry,
                    timeout=5,
                )
                req_names = await _fetch_display_names(
                    conn, [str(r["requester_user_id"]) for r in rows]
                )
                for row in rows:
                    req_id = str(row["id"])
                    candidates.append(
                        LifecycleCandidate(
                            owner_user_id=str(row["target_user_id"]),
                            subagent_key="wallet",
                            trigger_key="wallet.card_request_pending",
                            entity_id=req_id,
                            entity_revision=1,
                            priority="normal",
                            due_at=row["created_at"]
                            + timedelta(minutes=REQUEST_PENDING_WAIT_MINUTES),
                            expires_at=row["expires_at"],
                            resume_path="/one/wallet",
                            payload_safe={
                                "request_id": req_id,
                                "requester_first_name": _first_name_safe(
                                    req_names.get(str(row["requester_user_id"])),
                                    fallback="Your connection",
                                ),
                                "event_started_at": row["created_at"].isoformat(),
                            },
                        )
                    )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=wallet.card_request_pending", exc_info=True
            )

    # CALENDAR: Active tentative busy holds expiring within 6 hours
    if "calendar" in allowed_subagents:
        try:
            if await _table_exists(conn, "public.calendar_holds"):
                hold_window_end = now + timedelta(hours=CALENDAR_HOLD_REMIND_WINDOW_HOURS)
                rows = await conn.fetch(
                    """
                    SELECT hold_id, user_id, created_at, expires_at
                      FROM public.calendar_holds
                     WHERE state = 'active'
                       AND settled_at IS NULL
                       AND confirmed_event_id IS NULL
                       AND expires_at > $1
                       AND expires_at <= $2
                     ORDER BY expires_at ASC
                     LIMIT 50
                    """,
                    min_expiry,
                    hold_window_end,
                    timeout=5,
                )
                for row in rows:
                    hold_id = str(row["hold_id"])
                    candidates.append(
                        LifecycleCandidate(
                            owner_user_id=str(row["user_id"]),
                            subagent_key="calendar",
                            trigger_key="calendar.hold_expiring",
                            entity_id=hold_id,
                            entity_revision=1,
                            priority="normal",
                            due_at=now,
                            expires_at=row["expires_at"],
                            resume_path="/one/calendar",
                            payload_safe={
                                "hold_id": hold_id,
                                "event_started_at": row["created_at"].isoformat(),
                            },
                        )
                    )
        except Exception:  # noqa: BLE001
            logger.warning(
                "lifecycle_reminder.sweep_failed trigger=calendar.hold_expiring", exc_info=True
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
    payload = _as_json_dict(row["payload_safe"])

    if trigger == "location.checkin_expired":
        visit_id = str(payload.get("visit_id") or entity_id)
        if await _table_exists(conn, "public.one_location_nearby_visits"):
            visit = await conn.fetchrow(
                """
                SELECT rated_at, checked_in_at, expires_at, ended_at
                  FROM public.one_location_nearby_visits
                 WHERE id = CAST($1 AS UUID) AND owner_user_id = $2
                """,
                visit_id,
                owner_id,
                timeout=5,
            )
            if visit is None:
                return False, "visit_missing"
            if visit["rated_at"] is not None:
                return False, "already_rated"
            if visit["expires_at"] <= now:
                return False, "visit_expired"
            if await _table_exists(conn, "public.one_location_place_ratings"):
                already_rated = await conn.fetchval(
                    """
                    SELECT EXISTS(
                      SELECT 1 FROM public.one_location_place_ratings
                       WHERE author_user_id = $1 AND source_visit_id = CAST($2 AS UUID)
                    )
                    """,
                    owner_id,
                    visit_id,
                    timeout=5,
                )
                if already_rated:
                    return False, "already_rated"
            if await _table_exists(conn, "public.one_location_nearby_presences"):
                presence = await conn.fetchrow(
                    """
                    SELECT status, checked_out_at, checked_in_at, expires_at, rating_visit_id
                      FROM public.one_location_nearby_presences
                     WHERE owner_user_id = $1
                    """,
                    owner_id,
                    timeout=5,
                )
                if presence is not None:
                    visit_ended_at = _row_get(visit, "ended_at")
                    presence_visit_id = _row_get(presence, "rating_visit_id")
                    same_visit = (
                        (presence_visit_id is not None and str(presence_visit_id) == visit_id)
                        or abs((presence["checked_in_at"] - visit["checked_in_at"]).total_seconds())
                        <= 300
                        or (
                            visit_ended_at is not None
                            and abs((presence["expires_at"] - visit_ended_at).total_seconds())
                            <= 300
                        )
                        or (
                            visit_ended_at is not None
                            and presence["checked_out_at"] is not None
                            and abs((presence["checked_out_at"] - visit_ended_at).total_seconds())
                            <= 300
                        )
                    )
                    if same_visit and presence["checked_out_at"] is not None:
                        return False, "already_checked_out"
                    if (
                        same_visit
                        and presence["status"] == "active"
                        and presence["expires_at"] > now
                    ):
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

    if trigger == "location.circle_invite_pending":
        invite = await conn.fetchrow(
            """
            SELECT status, responded_at, cancelled_at, expires_at
              FROM public.one_location_circle_member_invites
             WHERE id = CAST($1 AS UUID) AND invitee_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if (
            invite is None
            or invite["status"] != "pending"
            or invite["responded_at"] is not None
            or invite["cancelled_at"] is not None
        ):
            return False, "invite_already_resolved"
        if invite["expires_at"] <= now:
            return False, "invite_expired"
        return True, None

    if trigger == "files.share_request_pending":
        req = await conn.fetchrow(
            """
            SELECT status, expires_at
              FROM public.drive_share_requests
             WHERE request_id = CAST($1 AS UUID) AND user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if req is None or req["status"] not in {"pending", "review_ready"}:
            return False, "drive_request_resolved"
        if req["expires_at"] <= now:
            return False, "drive_request_expired"
        return True, None

    if trigger == "files.query_request_pending":
        qreq = await conn.fetchrow(
            """
            SELECT status, decided_at, expires_at
              FROM public.drive_live_query_requests
             WHERE request_id = CAST($1 AS UUID) AND user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if qreq is None or qreq["status"] != "pending" or qreq["decided_at"] is not None:
            return False, "drive_query_resolved"
        if qreq["expires_at"] <= now:
            return False, "drive_query_expired"
        return True, None

    if trigger == "consent.scope_proposal_pending":
        prop = await conn.fetchrow(
            """
            SELECT status, resolved_at, expires_at
              FROM public.connection_scope_proposals
             WHERE id = CAST($1 AS UUID)
               AND (owner_user_id = $2 OR receiver_user_id = $2)
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if prop is None or prop["status"] != "pending" or prop["resolved_at"] is not None:
            return False, "proposal_resolved"
        if prop["expires_at"] <= now:
            return False, "proposal_expired"
        return True, None

    if trigger == "consent.answer_request_pending":
        ans = await conn.fetchrow(
            """
            SELECT status, approved_at, declined_at, cancelled_at, expires_at
              FROM public.pkm_answer_requests
             WHERE request_id = CAST($1 AS UUID) AND owner_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if (
            ans is None
            or ans["status"] not in {"awaiting_owner", "awaiting_owner_engagement"}
            or ans["approved_at"] is not None
            or ans["declined_at"] is not None
            or ans["cancelled_at"] is not None
        ):
            return False, "answer_request_resolved"
        if ans["expires_at"] is not None and ans["expires_at"] <= now:
            return False, "answer_request_expired"
        return True, None

    if trigger == "connect.advisor_review_pending":
        rev = await conn.fetchrow(
            """
            SELECT status, accepted_at, expires_at
              FROM public.advisor_review_requests
             WHERE id = CAST($1 AS UUID) AND advisor_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if rev is None or rev["status"] != "pending" or rev["accepted_at"] is not None:
            return False, "advisor_review_resolved"
        if rev["expires_at"] <= now:
            return False, "advisor_review_expired"
        return True, None

    if trigger == "wallet.card_request_pending":
        wreq = await conn.fetchrow(
            """
            SELECT status, resolved_at, expires_at
              FROM public.wallet_card_requests
             WHERE id = CAST($1 AS UUID) AND target_user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if wreq is None or wreq["status"] != "pending" or wreq["resolved_at"] is not None:
            return False, "wallet_request_resolved"
        if wreq["expires_at"] <= now:
            return False, "wallet_request_expired"
        return True, None

    if trigger == "calendar.hold_expiring":
        hold = await conn.fetchrow(
            """
            SELECT state, settled_at, confirmed_event_id, expires_at
              FROM public.calendar_holds
             WHERE hold_id = $1 AND user_id = $2
            """,
            entity_id,
            owner_id,
            timeout=5,
        )
        if (
            hold is None
            or hold["state"] != "active"
            or hold["settled_at"] is not None
            or hold["confirmed_event_id"] is not None
        ):
            return False, "calendar_hold_settled"
        if hold["expires_at"] <= now:
            return False, "calendar_hold_expired"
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


async def _count_owner_24h_delivered_emails(
    conn: Any,
    *,
    owner_id: str,
    now: datetime,
) -> tuple[int, int]:
    """Count `(total_24h, non_urgent_24h)` accepted emails across all subagents in the last 24h.

    Coalesced rows share one `provider_id` and count as 1 delivered email. Also
    includes accepted Tier 4 discovery guides in `one_attempt_email_outbox` so
    all optional Tier 3/4 emails share the same global 24h ceiling.
    """
    window_start = now - timedelta(hours=24)
    lifecycle_row = await conn.fetchrow(
        """
        SELECT COUNT(DISTINCT COALESCE(provider_id, id::text)) AS total_cnt,
               COUNT(DISTINCT COALESCE(provider_id, id::text))
                 FILTER (WHERE priority <> 'urgent') AS non_urgent_cnt
          FROM public.one_lifecycle_email_outbox
         WHERE owner_user_id = $1
           AND status = 'accepted'
           AND accepted_at >= $2
        """,
        owner_id,
        window_start,
        timeout=5,
    )
    total_cnt = int(_row_get(lifecycle_row, "total_cnt", 0) or 0)
    non_urgent_cnt = int(_row_get(lifecycle_row, "non_urgent_cnt", 0) or 0)

    if await _table_exists(conn, "public.one_attempt_email_outbox"):
        discovery_cnt = int(
            await conn.fetchval(
                """
                SELECT COUNT(*)
                  FROM public.one_attempt_email_outbox
                 WHERE user_id = $1
                   AND status = 'accepted'
                   AND accepted_at >= $2
                """,
                owner_id,
                window_start,
                timeout=5,
            )
            or 0
        )
        total_cnt += discovery_cnt
        non_urgent_cnt += discovery_cnt

    return total_cnt, non_urgent_cnt


async def _check_owner_anti_spam_guards(
    conn: Any,
    *,
    owner_id: str,
    subagent_key: str,
    priority: str,
    pref_row: Any,
    now: datetime,
    trigger_key: str | None = None,
    budget_24h: tuple[int, int] | None = None,
    dedup_key: str | None = None,
) -> tuple[str, datetime | None, str | None]:
    """Evaluate strict opt-in & anti-spam guardrails:
    1. Explicit Tier 3 / Tier 4 opt-in verification.
    2. Per-subagent mute check.
    3. Hard rolling 24h ceiling across all subagents (max 2 non-urgent, max 3 total).
    4. 30-minute urgent burst spacing.
    5. User-local IANA timezone quiet hours (22:00..08:00 local, ONLY when enabled
       with an explicit valid IANA zone).
    6. Per-subagent 6h cooldown for non-urgent items.
    7. 30-minute discovery-guide de-confliction.
    8. 5-minute active-session grace (defer 10m).

    Returns ``(decision, defer_until, suppress_reason)`` where decision is one of
    ``"send"``, ``"defer"``, or ``"suppress"``.
    """
    if trigger_key:
        tier = classify_trigger_tier(trigger_key)
        if tier == "tier3" and not bool(_row_get(pref_row, "action_reminders_enabled", False)):
            return "suppress", None, "tier3_opted_out"
        if tier == "tier4" and not bool(_row_get(pref_row, "nudges_and_guides_enabled", False)):
            return "suppress", None, "tier4_opted_out"

    muted = set(_row_get(pref_row, "muted_subagents") or [])
    if subagent_key in muted:
        return "suppress", None, "subagent_muted"

    # 1. Hard rolling 24h cap across ALL subagents (max 2 non-urgent, max 3 total)
    total_24h, non_urgent_24h = (
        budget_24h
        if budget_24h is not None
        else await _count_owner_24h_delivered_emails(conn, owner_id=owner_id, now=now)
    )
    if total_24h >= DAILY_TOTAL_CAP:
        return "suppress", None, "daily_total_cap"
    if priority != "urgent" and non_urgent_24h >= DAILY_NON_URGENT_CAP:
        return "suppress", None, "daily_non_urgent_cap"

    # 2. Urgent burst spacing (minimum 30 minutes between urgent sends)
    if priority == "urgent":
        last_urgent_at = await conn.fetchval(
            """
            SELECT MAX(accepted_at)
              FROM public.one_lifecycle_email_outbox
             WHERE owner_user_id = $1
               AND priority = 'urgent'
               AND status = 'accepted'
               AND accepted_at >= $2
            """,
            owner_id,
            now - timedelta(minutes=URGENT_MIN_SPACING_MINUTES),
            timeout=5,
        )
        if last_urgent_at is not None:
            defer_until = max(
                now + timedelta(minutes=1),
                last_urgent_at + timedelta(minutes=URGENT_MIN_SPACING_MINUTES),
            )
            return "defer", defer_until, None

    # 3. User-local IANA timezone quiet hours (22:00..08:00 local) for non-urgent items
    if priority != "urgent":
        quiet_wake = compute_quiet_hours_defer_until(
            quiet_hours_enabled=bool(_row_get(pref_row, "quiet_hours_enabled", False)),
            time_zone=_row_get(pref_row, "time_zone"),
            now=now,
        )
        if quiet_wake is not None:
            return "defer", quiet_wake, None

    # 4. Per-subagent cooldown (6h) for non-urgent items (other subagents stay unblocked)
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

    # 5. Discovery-guide de-confliction (30m) for non-urgent items
    if priority != "urgent":
        has_attempt_outbox = await _table_exists(conn, "public.one_attempt_email_outbox")
        if has_attempt_outbox:
            last_discovery_at = await conn.fetchval(
                """
                SELECT MAX(accepted_at)
                  FROM public.one_attempt_email_outbox
                 WHERE user_id = $1
                   AND status = 'accepted'
                   AND accepted_at >= $2
                """,
                owner_id,
                now - timedelta(minutes=DISCOVERY_DECONFLICT_MINUTES),
                timeout=5,
            )
            if last_discovery_at is not None:
                defer_until = max(
                    now + timedelta(minutes=1),
                    last_discovery_at + timedelta(minutes=DISCOVERY_DECONFLICT_MINUTES),
                )
                return "defer", defer_until, None

    # 6. Active-session grace (5m): if user is actively in the app, defer 10m
    if await _table_exists(conn, "public.one_product_activity_observations"):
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

    # 7. Push-First -> Email-Fallback de-confliction (45m unopened window)
    if dedup_key:
        push_decision, push_defer_until = await check_push_first_email_deconflict(
            conn,
            owner_user_id=owner_id,
            dedup_key=dedup_key,
            now=now,
        )
        if push_decision == "suppress_clicked":
            return "suppress", None, "push_clicked"
        if push_decision == "defer_grace" and push_defer_until is not None:
            return "defer", push_defer_until, None

    return "send", None, None


def _build_reminder_copy(
    *,
    subagent_key: str,
    trigger_key: str,
    payload_safe: dict[str, Any],
    place_label: str | None = None,
) -> dict[str, str]:
    """Generate safe, human-warm ASCII copy for any lifecycle reminder trigger."""
    duration_text = _format_minutes_label(payload_safe.get("duration_minutes"))
    adj_duration = _format_minutes_adjective(payload_safe.get("duration_minutes"))
    clean_place = _sanitize_header_text(place_label) if place_label else ""

    if trigger_key == "location.checkin_expired":
        if clean_place:
            return {
                "subject": f"How was your visit at {clean_place}?",
                "preheader": f"Your {adj_duration} check-in wrapped up automatically. Share a quick rating.",
                "headline": f"How was {clean_place}?",
                "body": (
                    f"Your {adj_duration} check-in at {clean_place} wrapped up automatically. "
                    "Share a quick star rating while it is still fresh. Your rating stays private to you and helps improve nearby places."
                ),
                "context_label": "VISIT WRAPPED UP",
                "context_detail": f"{clean_place} - Auto-checked out after {duration_text}",
                "cta_label": "Rate Your Visit",
                "digest_summary": f"Share a quick star rating for your visit at {clean_place}.",
            }
        return {
            "subject": "How was your recent visit?",
            "preheader": f"Your {adj_duration} check-in wrapped up automatically. Share a quick rating.",
            "headline": "How was your visit?",
            "body": (
                f"Your {adj_duration} check-in wrapped up automatically. "
                "Open Place Ratings whenever you are ready to leave a quick star rating. Your rating stays private to you."
            ),
            "context_label": "VISIT WRAPPED UP",
            "context_detail": f"Auto-checked out after {duration_text}",
            "cta_label": "Rate Your Visit",
            "digest_summary": "Share a quick star rating for your recent check-in.",
        }

    if trigger_key == "location.share_checkin_expired":
        return {
            "subject": f"Your {adj_duration} circle check-in has wrapped up.",
            "preheader": "Your live check-in ended automatically. Check in again anytime.",
            "headline": "Your check-in wrapped up.",
            "body": (
                f"Your {adj_duration} circle check-in ended automatically on schedule, so your live location is no longer shared. "
                "Still out or heading somewhere next? Start a fresh check-in anytime."
            ),
            "context_label": "CHECK-IN ENDED",
            "context_detail": f"Ended automatically after {duration_text}",
            "cta_label": "Open Check-In",
            "digest_summary": f"Your {adj_duration} circle check-in ended automatically.",
        }

    if trigger_key == "location.share_expired_recipient":
        sender = _sanitize_header_text(
            str(payload_safe.get("sender_first_name") or "Your connection")
        )
        return {
            "subject": f"{sender}'s live location share just ended.",
            "preheader": "Ask for a little more time if you still need it.",
            "headline": "Need a little more time?",
            "body": (
                f"{sender}'s {adj_duration} live location share has ended. "
                "If you are still meeting up or coordinating, you can request a bit more time in one tap."
            ),
            "context_label": "SHARE EXPIRED",
            "context_detail": f"{sender}'s {adj_duration} live location share ended",
            "cta_label": "Ask for More Time",
            "digest_summary": f"{sender}'s live location share ended. Request more time if needed.",
        }

    if trigger_key == "location.access_request_pending":
        requester = _sanitize_header_text(
            str(payload_safe.get("requester_first_name") or "Someone in your circle")
        )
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
            "digest_summary": f"Reply to {requester}'s pending location request.",
        }

    if trigger_key == "location.circle_invite_pending":
        inviter = _sanitize_header_text(
            str(payload_safe.get("inviter_first_name") or "Your connection")
        )
        return {
            "subject": f"{inviter} invited you to join their Circle.",
            "preheader": "Accept or decline on your terms in One Location.",
            "headline": "You're invited to a Circle.",
            "body": (
                f"{inviter} invited you to join their Circle in One Location. "
                "Nothing is shared until you choose to accept."
            ),
            "context_label": "CIRCLE INVITATION",
            "context_detail": f"{inviter} invited you to join their Circle",
            "cta_label": "Review Invitation",
            "digest_summary": f"Review {inviter}'s pending Circle invitation.",
        }

    if trigger_key == "files.share_request_pending":
        requester = _sanitize_header_text(
            str(payload_safe.get("requester_first_name") or "Someone you know")
        )
        return {
            "subject": f"{requester} requested access to your documents.",
            "preheader": "Review and choose what to share in One Files.",
            "headline": "A document request is waiting.",
            "body": (
                f"{requester} asked to view documents in One Files. "
                "Review the request on your terms. Nothing is shared without your approval."
            ),
            "context_label": "DOCUMENT REQUEST",
            "context_detail": f"{requester} is waiting for your document review",
            "cta_label": "Review Request",
            "digest_summary": f"Review {requester}'s pending document share request.",
        }

    if trigger_key == "files.query_request_pending":
        requester = _sanitize_header_text(
            str(payload_safe.get("requester_first_name") or "Someone you know")
        )
        return {
            "subject": f"{requester} asked a question about your documents.",
            "preheader": "Review and allow or decline on your terms in One Files.",
            "headline": "A file question is waiting.",
            "body": (
                f"{requester} sent a question about your documents in One Files. "
                "Nothing is read or answered until you review and approve it."
            ),
            "context_label": "DOCUMENT QUESTION",
            "context_detail": f"{requester} is waiting for your approval",
            "cta_label": "Review Question",
            "digest_summary": f"Review {requester}'s pending document question.",
        }

    if trigger_key == "consent.scope_proposal_pending":
        counterpart = _sanitize_header_text(
            str(payload_safe.get("counterpart_first_name") or "Your connection")
        )
        return {
            "subject": f"{counterpart} sent a sharing request in One.",
            "preheader": "Review the exact scope before approving or declining.",
            "headline": "A sharing request is waiting.",
            "body": (
                f"{counterpart} sent a data-sharing proposal in One Privacy & Access. "
                "Inspect the exact scope and decide whether to approve or decline."
            ),
            "context_label": "ACCESS REQUEST",
            "context_detail": f"{counterpart} sent a sharing proposal for your review",
            "cta_label": "Review Access",
            "digest_summary": f"Review {counterpart}'s pending sharing proposal.",
        }

    if trigger_key == "consent.answer_request_pending":
        requester = _sanitize_header_text(
            str(payload_safe.get("requester_first_name") or "Someone in One")
        )
        return {
            "subject": f"{requester} sent a private question request.",
            "preheader": "Review the scope and approve or decline in One.",
            "headline": "A private request needs your review.",
            "body": (
                f"{requester} sent a question for your private agent in One. "
                "Nothing is answered or shared until you review and approve it."
            ),
            "context_label": "PRIVATE REQUEST",
            "context_detail": f"{requester} is waiting for your approval",
            "cta_label": "Review Request",
            "digest_summary": f"Review {requester}'s pending private question request.",
        }

    if trigger_key == "connect.advisor_review_pending":
        client = _sanitize_header_text(str(payload_safe.get("client_first_name") or "A client"))
        return {
            "subject": f"{client} requested a portfolio review in One.",
            "preheader": "Open Advisor to review and respond on your terms.",
            "headline": "A client review request is waiting.",
            "body": (
                f"{client} submitted a portfolio review request in One Advisor. "
                "Open Advisor to inspect the request and choose whether to accept."
            ),
            "context_label": "ADVISOR REQUEST",
            "context_detail": f"{client} requested a portfolio review",
            "cta_label": "Open Advisor",
            "digest_summary": f"Review {client}'s pending portfolio review request.",
        }

    if trigger_key == "wallet.card_request_pending":
        requester = _sanitize_header_text(
            str(payload_safe.get("requester_first_name") or "Your connection")
        )
        return {
            "subject": f"{requester} asked for your Wallet card.",
            "preheader": "Choose whether to share or decline in One Wallet.",
            "headline": "A Wallet card request is waiting.",
            "body": (
                f"{requester} requested access to a card in One Wallet. "
                "Open Wallet to review the request and share only what you choose."
            ),
            "context_label": "WALLET REQUEST",
            "context_detail": f"{requester} requested access to your Wallet card",
            "cta_label": "Open Wallet",
            "digest_summary": f"Review {requester}'s pending Wallet card request.",
        }

    if trigger_key == "calendar.hold_expiring":
        return {
            "subject": "Your tentative calendar hold is expiring soon.",
            "preheader": "Confirm the slot or let it release automatically in One Calendar.",
            "headline": "Confirm or release your calendar hold.",
            "body": (
                "A temporary meeting hold you set in One Calendar is due to expire soon. "
                "Open Calendar to confirm the time or let the slot release automatically."
            ),
            "context_label": "HOLD EXPIRING SOON",
            "context_detail": "Your temporary meeting hold expires within a few hours",
            "cta_label": "Open Calendar",
            "digest_summary": "Confirm or release your expiring Calendar hold.",
        }

    if trigger_key.startswith("checkpoint."):
        wf_kind = str(payload_safe.get("workflow_kind") or "")
        spec = _CHECKPOINT_COPY_CATALOG.get((subagent_key, wf_kind))
        if spec:
            return spec

    section = _SUBAGENT_SECTION_LABELS.get(subagent_key, "One")
    return {
        "subject": f"Pick up where you left off in One {section}.",
        "preheader": f"Your {section} task is waiting whenever you're ready.",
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

    safe_subject = _sanitize_header_text(rendered.subject) or "Update from One"
    safe_to = _sanitize_header_text(envelope_to)
    safe_unsub = _sanitize_header_text(unsubscribe_url)

    msg = EmailMessage()
    msg["From"] = f"hussh One <{_ONE_SENDER_EMAIL}>"
    msg["Reply-To"] = _ONE_SENDER_EMAIL
    msg["To"] = safe_to
    msg["Subject"] = safe_subject
    msg["List-Unsubscribe"] = f"<{safe_unsub}>"
    msg["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
    attach_rendered_email_bodies(
        msg,
        text_body=rendered.text_body,
        html_body=rendered.html_body,
        inline_assets=rendered.inline_assets,
    )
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
            await _sweep_cross_subagent_candidates(
                conn, current_time, allowed_subagents=active_subagents
            )
        )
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
            pref_row, pref_suppress_reason = await _get_opted_in_lifecycle_preference_row(
                conn, user_id=target_owner_id, email_hash=email_hash
            )
            if pref_row is None:
                await conn.execute(
                    """
                    UPDATE public.one_lifecycle_email_outbox
                       SET status = 'suppressed',
                           suppress_reason = $2,
                           updated_at = NOW()
                     WHERE id = ANY($1::uuid[]) AND status = 'pending'
                    """,
                    [r["id"] for r in owner_rows],
                    pref_suppress_reason or "not_opted_in",
                    timeout=5,
                )
                counts["suppressed"] += len(owner_rows)
                continue

            budget_24h = await _count_owner_24h_delivered_emails(
                conn, owner_id=target_owner_id, now=current_time
            )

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
                decision, defer_until, suppress_reason = await _check_owner_anti_spam_guards(
                    conn,
                    owner_id=target_owner_id,
                    subagent_key=str(row["subagent_key"]),
                    priority=str(row["priority"]),
                    pref_row=pref_row,
                    now=current_time,
                    trigger_key=str(row["trigger_key"]),
                    budget_24h=budget_24h,
                    dedup_key=str(_row_get(row, "dedup_key") or "") or None,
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

                # Transiently resolve safe public venue name ONLY in RAM for LOC-1a;
                # suppress post-visit rating emails completely for sensitive venues
                # (hospitals, clinics, worship, legal, funeral, shelters) and fail
                # closed to generic copy whenever category is missing/unknown.
                place_label: str | None = None
                if str(row["trigger_key"]) == "location.checkin_expired":
                    visit_id = str(payload.get("visit_id") or row["entity_id"])
                    visit_row = await conn.fetchrow(
                        """
                        SELECT owner_user_id, place_ciphertext, place_iv, place_tag,
                               place_algorithm, place_key_id
                          FROM public.one_location_nearby_visits
                         WHERE id = CAST($1 AS UUID) AND owner_user_id = $2
                        """,
                        visit_id,
                        target_owner_id,
                        timeout=5,
                    )
                    place_label, is_sensitive = resolve_safe_visit_place_info(
                        dict(visit_row) if visit_row else None
                    )
                    if is_sensitive:
                        await conn.execute(
                            """
                            UPDATE public.one_lifecycle_email_outbox
                               SET status = 'suppressed',
                                   suppress_reason = 'sensitive_place_suppressed',
                                   updated_at = NOW()
                             WHERE id = $1 AND status = 'pending'
                            """,
                            row["id"],
                            timeout=5,
                        )
                        counts["suppressed"] += 1
                        continue

                if str(row["priority"]) == "urgent":
                    actionable_urgent.append((row, place_label))
                else:
                    actionable_normal.append((row, place_label))

        if pref_row is None:
            continue

        total_24h, non_urgent_24h = budget_24h
        sent_in_tick = 0

        # Deliver at most ONE urgent reminder per tick; defer any remaining urgent
        # reminders by 30m increments so urgent bursts are strictly spaced.
        if actionable_urgent:
            first_row, first_place = actionable_urgent[0]
            if total_24h + sent_in_tick < DAILY_TOTAL_CAP:
                sent_ok = await _claim_and_deliver_single(
                    pool=pool,
                    row=first_row,
                    place_label=first_place,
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
                    sent_in_tick += 1
                elif sent_ok == "uncertain":
                    counts["uncertain"] += 1
                    sent_in_tick += 1
                elif sent_ok == "skipped":
                    counts["skipped"] += 1
            if len(actionable_urgent) > 1:
                async with pool.acquire(timeout=5) as conn:
                    for idx, (extra_row, _extra_place) in enumerate(actionable_urgent[1:], start=1):
                        defer_at = current_time + timedelta(
                            minutes=URGENT_MIN_SPACING_MINUTES * idx
                        )
                        await conn.execute(
                            """
                            UPDATE public.one_lifecycle_email_outbox
                               SET due_at = GREATEST(due_at, $2), updated_at = NOW()
                             WHERE id = $1 AND status = 'pending'
                            """,
                            extra_row["id"],
                            defer_at,
                            timeout=5,
                        )
                        counts["deferred"] += 1

        # Deliver normal reminders (coalesce 2+ into ONE email) only if 24h cap allows
        if actionable_normal:
            if (
                total_24h + sent_in_tick >= DAILY_TOTAL_CAP
                or non_urgent_24h >= DAILY_NON_URGENT_CAP
            ):
                cap_reason = (
                    "daily_total_cap"
                    if total_24h + sent_in_tick >= DAILY_TOTAL_CAP
                    else "daily_non_urgent_cap"
                )
                async with pool.acquire(timeout=5) as conn:
                    await conn.execute(
                        """
                        UPDATE public.one_lifecycle_email_outbox
                           SET status = 'suppressed',
                               suppress_reason = $2,
                               updated_at = NOW()
                         WHERE id = ANY($1::uuid[]) AND status = 'pending'
                        """,
                        [r["id"] for r, _ in actionable_normal],
                        cap_reason,
                        timeout=5,
                    )
                counts["suppressed"] += len(actionable_normal)
            elif len(actionable_normal) >= 2:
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
            else:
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

    if any(counts.values()):
        logger.info(
            "lifecycle_reminder.drain_completed swept=%s sent=%s coalesced=%s deferred=%s suppressed=%s uncertain=%s skipped=%s",
            counts["swept"],
            counts["sent"],
            counts["coalesced"],
            counts["deferred"],
            counts["suppressed"],
            counts["uncertain"],
            counts["skipped"],
        )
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
    unsub_scope = classify_trigger_tier(trigger_key)
    unsub_token = build_lifecycle_unsubscribe_token(
        owner_id,
        generation=pref_row["generation"],
        scope=unsub_scope,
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

    digest_tiers = {
        classify_trigger_tier(str(row["trigger_key"]))
        for row, _ in items
        if row["id"] in claimed_id_set
    }
    coalesced_unsub_scope = next(iter(digest_tiers)) if len(digest_tiers) == 1 else "all"
    unsub_token = build_lifecycle_unsubscribe_token(
        owner_id,
        generation=pref_row["generation"],
        scope=coalesced_unsub_scope,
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
