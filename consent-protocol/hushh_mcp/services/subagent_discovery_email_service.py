"""Strict Tier 4 opt-in 1-minute Subagent Discovery Email service (One Email Collection).

Requires explicit Tier 4 opt-in (`one_lifecycle_email_preferences.nudges_and_guides_enabled = TRUE`)
before queueing or sending any subagent discovery guide. Never auto-enrolls
missing preference rows into marketing updates or discovery guides.

Uses the installed `one_attempt_email_preferences` and `one_attempt_email_outbox`
PostgreSQL tables (`450` / `451`), preserving all cryptographically pinned
account-reset and account-erasure triggers, and enforces the shared 24h email
ceiling and user-local IANA quiet hours from `one_lifecycle_reminder_service`.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import os
import re
import time
from datetime import datetime, timezone
from email.message import EmailMessage
from typing import Any
from uuid import UUID, uuid4

from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionLifecycleService,
)
from hushh_mcp.services.one_email_collection_templates import (
    TemplateKey,
    attach_rendered_email_bodies,
    render_collection_email,
)
from hushh_mcp.services.signup_welcome_email_service import (
    _ONE_SENDER_EMAIL,
    build_welcome_unsubscribe_token,
    get_signup_welcome_email_service,
    resolve_one_public_origin,
    resolve_verified_welcome_recipient,
    welcome_unsubscribe_authority,
)
from hushh_mcp.services.support_email_service import (
    SupportEmailConfig,
    SupportEmailDeliveryUncertainError,
    SupportEmailNotConfiguredError,
    SupportEmailSendError,
)

logger = logging.getLogger(__name__)

FIRST_TOUCH_ACTION_PREFIX = "subagent.first_touch:"
SUBAGENT_DELAY_SECONDS = 60
_DISCLOSURE_ATTEMPT = "one-attempt-email-v1"
_DISCLOSURE_MARKETING = "one-email-updates-v1"

# Background in-process wakeup tasks (kept referenced so GC cannot collect early)
_PENDING_TIMERS: set[asyncio.Task[Any]] = set()

_TEMPLATE_TO_AGENT_ID: dict[TemplateKey, str] = {
    "feature_finance": "agent_kai",
    "feature_mail": "agent_email",
    "feature_location": "agent_location",
    "feature_calendar": "agent_calendar",
    "feature_memory": "agent_personal_information",
    "feature_wallet": "agent_wallet",
    "feature_advisor": "agent_connections",
    "feature_consent": "agent_nav",
    "feature_career": "agent_career",
    "feature_files": "agent_files",
    "product_highlights": "agent_one",
    "welcome_option_a": "agent_one",
    "welcome_option_b": "agent_one",
    "gentle_reminder": "agent_one",
}

_VALID_SUBAGENT_TEMPLATE_KEYS: frozenset[TemplateKey] = frozenset(
    {
        "feature_finance",
        "feature_mail",
        "feature_location",
        "feature_calendar",
        "feature_memory",
        "feature_wallet",
        "feature_advisor",
        "feature_consent",
        "feature_career",
        "feature_files",
        "product_highlights",
    }
)


def resolve_subagent_template_key(raw: str | None) -> TemplateKey | None:
    """Map a route path, subagent slug, `agent_id`, or `action_id` to a `TemplateKey`."""
    if not raw:
        return None
    token = str(raw).strip().lower()
    if not token or len(token) > 256:
        return None

    if token.startswith(FIRST_TOUCH_ACTION_PREFIX):
        suffix = token.removeprefix(FIRST_TOUCH_ACTION_PREFIX).strip()
        for candidate in _VALID_SUBAGENT_TEMPLATE_KEYS:
            if candidate == suffix:
                return candidate
        return None

    # Strip query/hash for URL or pathname inputs
    clean_path = token.split("?", 1)[0].split("#", 1)[0].rstrip("/")

    # Direct slug / template matches
    direct_map: dict[str, TemplateKey] = {
        "finance": "feature_finance",
        "feature_finance": "feature_finance",
        "kai": "feature_finance",
        "agent_kai": "feature_finance",
        "agent_portfolio_import": "feature_finance",
        "portfolio": "feature_finance",
        "mail": "feature_mail",
        "email": "feature_mail",
        "gmail": "feature_mail",
        "feature_mail": "feature_mail",
        "agent_email": "feature_mail",
        "location": "feature_location",
        "feature_location": "feature_location",
        "agent_location": "feature_location",
        "calendar": "feature_calendar",
        "feature_calendar": "feature_calendar",
        "agent_calendar": "feature_calendar",
        "memory": "feature_memory",
        "pkm": "feature_memory",
        "personal_information": "feature_memory",
        "feature_memory": "feature_memory",
        "agent_personal_information": "feature_memory",
        "agent_pkm_structure": "feature_memory",
        "agent_memory_intent": "feature_memory",
        "agent_memory_merge": "feature_memory",
        "agent_memory_segmentation": "feature_memory",
        "wallet": "feature_wallet",
        "cards": "feature_wallet",
        "feature_wallet": "feature_wallet",
        "agent_wallet": "feature_wallet",
        "advisor": "feature_advisor",
        "advisors": "feature_advisor",
        "connect": "feature_advisor",
        "connections": "feature_advisor",
        "ria": "feature_advisor",
        "marketplace": "feature_advisor",
        "feature_advisor": "feature_advisor",
        "agent_connections": "feature_advisor",
        "consent": "feature_consent",
        "access": "feature_consent",
        "privacy": "feature_consent",
        "kyc": "feature_consent",
        "feature_consent": "feature_consent",
        "agent_nav": "feature_consent",
        "agent_kyc": "feature_consent",
        "career": "feature_career",
        "feature_career": "feature_career",
        "agent_career": "feature_career",
        "files": "feature_files",
        "documents": "feature_files",
        "feature_files": "feature_files",
        "agent_files": "feature_files",
        "agent_documents": "feature_files",
        "highlights": "product_highlights",
        "product_highlights": "product_highlights",
        "agent_one": "product_highlights",
        "chat:agent_one": "product_highlights",
    }
    if clean_path in direct_map:
        return direct_map[clean_path]

    # Route prefix mappings (Web, iOS Capacitor, Android Capacitor)
    route_prefixes: tuple[tuple[tuple[str, ...], TemplateKey], ...] = (
        (
            ("/one/finance", "/one/kai", "/kai", "/one/setup/finance", "/one/setup/kai"),
            "feature_finance",
        ),
        (
            (
                "/one/email",
                "/one/gmail",
                "/one/profile/gmail",
                "/one/setup/email",
                "/one/setup/gmail",
            ),
            "feature_mail",
        ),
        (("/one/location", "/one/pkm/location", "/one/setup/location"), "feature_location"),
        (("/one/calendar", "/one/tasks", "/one/todos", "/one/setup/calendar"), "feature_calendar"),
        (
            ("/one/pkm", "/one/profile/my-data", "/one/profile/world-model", "/one/profile/pkm"),
            "feature_memory",
        ),
        (("/one/wallet", "/one/wallet-card"), "feature_wallet"),
        (
            (
                "/one/connect",
                "/one/marketplace",
                "/marketplace",
                "/one/messages",
                "/one/setup/ria",
                "/one/setup/connections",
            ),
            "feature_advisor",
        ),
        (("/one/consent", "/consents", "/one/kyc"), "feature_consent"),
        (("/one/career",), "feature_career"),
        (("/one/files", "/one/documents"), "feature_files"),
    )
    for prefixes, mapped in route_prefixes:
        if any(clean_path == p or clean_path.startswith(f"{p}/") for p in prefixes):
            return mapped

    # Action / tool / observation prefix mappings
    action_body = clean_path.removeprefix("observation:")
    prefix_rules: tuple[tuple[tuple[str, ...], TemplateKey], ...] = (
        (
            (
                "chat:agent_kai",
                "agent:agent_kai",
                "tool:agent_kai:",
                "runtime-tool:agent_kai",
                "kai.",
                "finance.",
                "portfolio_",
                " portfolio.",
                "analysis_",
                "market_",
                "recommendation_",
                "import_",
            ),
            "feature_finance",
        ),
        (
            (
                "chat:agent_email",
                "agent:agent_email",
                "tool:agent_email:",
                "runtime-tool:agent_email",
                "gmail",
                "email.",
                "mail.",
                "hushh_mail_",
            ),
            "feature_mail",
        ),
        (
            (
                "chat:agent_location",
                "agent:agent_location",
                "tool:agent_location:",
                "runtime-tool:agent_location",
                "location.",
                "route.one_location",
                "one_location_",
            ),
            "feature_location",
        ),
        (
            (
                "agent:agent_calendar",
                "tool:agent_calendar:",
                "runtime-tool:agent_calendar",
                "calendar.",
                "one_calendar_",
            ),
            "feature_calendar",
        ),
        (
            (
                "chat:agent_personal_information",
                "agent:agent_personal_information",
                "tool:agent_personal_information:",
                "runtime-tool:agent_personal_information",
                "pkm.",
                "memory.",
                "one_memory_",
                "profile.world_model.",
            ),
            "feature_memory",
        ),
        (
            (
                "agent:agent_wallet",
                "tool:agent_wallet:",
                "runtime-tool:agent_wallet",
                "wallet.",
                "one_wallet_",
            ),
            "feature_wallet",
        ),
        (
            (
                "agent:agent_connections",
                "tool:agent_connections:",
                "runtime-tool:agent_connections",
                "connect_",
                "connect.",
                "ria_",
                "ria.",
            ),
            "feature_advisor",
        ),
        (
            (
                "agent:agent_nav",
                "tool:agent_nav:",
                "agent:agent_kyc",
                "tool:agent_kyc:",
                "consent_",
                "consent.",
                "kyc.",
                "one_kyc_",
            ),
            "feature_consent",
        ),
        (
            (
                "agent:agent_career",
                "tool:agent_career:",
                "career_",
                "career.",
                "one_career_",
            ),
            "feature_career",
        ),
        (
            (
                "agent:agent_files",
                "tool:agent_files:",
                "agent:agent_documents",
                "tool:agent_documents:",
                "files.",
                "drive_",
                "one_document_request_",
            ),
            "feature_files",
        ),
        (
            ("chat:agent_one", "agent:agent_one", "tool:agent_one:"),
            "product_highlights",
        ),
    )
    for prefixes, mapped in prefix_rules:
        if any(action_body.startswith(p.strip()) for p in prefixes):
            return mapped

    return None


def build_subagent_attempt_key(template_key: TemplateKey) -> str:
    return hashlib.sha256(f"subagent-first-v1:{template_key}".encode("utf-8")).hexdigest()


def _email_hash(email: str) -> str:
    return hashlib.sha256(email.strip().lower().encode("utf-8")).hexdigest()


class OwnerIdentityLookupUnavailableError(RuntimeError):
    """Transient identity or generation lookup unavailability; keep outbox work retryable."""


async def _resolve_owner_verified_email(
    owner_id: str,
    *,
    app: Any | None = None,
) -> tuple[str | None, str | None]:
    """Resolve `(verified_email, display_name)` or raise `OwnerIdentityLookupUnavailableError`."""
    from firebase_admin import auth as firebase_auth
    from starlette.concurrency import run_in_threadpool

    from api.utils.firebase_admin import get_firebase_auth_app
    from hushh_mcp.services.account_generation_service import AccountGenerationRefused
    from hushh_mcp.services.one_owner_admission import firebase_uid_for_owner_read

    firebase_app = app if app is not None else get_firebase_auth_app()
    if firebase_app is None:
        raise OwnerIdentityLookupUnavailableError("Firebase auth app unavailable")

    if re.fullmatch(r"acct_[0-9a-f]{32}", owner_id) or (
        os.getenv("ACCOUNT_GENERATION_ADMISSION_ENABLED", "").strip().lower() == "true"
    ):
        try:
            identity_uid = await run_in_threadpool(firebase_uid_for_owner_read, owner_id)
        except AccountGenerationRefused as exc:
            reason = str(exc.args[0] if exc.args else exc)
            if reason in {"account_retired", "generation_binding_missing"}:
                return None, None
            raise OwnerIdentityLookupUnavailableError(
                "Owner generation lookup unavailable"
            ) from exc
        except Exception as exc:
            raise OwnerIdentityLookupUnavailableError("Owner identity mapping unavailable") from exc
    else:
        identity_uid = owner_id

    try:
        person = await run_in_threadpool(firebase_auth.get_user, identity_uid, app=firebase_app)
    except firebase_auth.UserNotFoundError:
        return None, None
    except Exception as exc:
        raise OwnerIdentityLookupUnavailableError("Firebase identity lookup unavailable") from exc

    return resolve_verified_welcome_recipient(person)


async def ensure_default_subagent_email_enrollment(
    owner_id: str,
    *,
    verified_email: str,
) -> dict[str, Any]:
    """Verify explicit Tier 4 opt-in for `owner_id` (NEVER auto-enrolls absent rows).

    Under the strict 4-tier Email vs Push policy (#10554):
    - Missing preference row strictly evaluates to ``enrolled = False``.
    - Never creates or enables rows in ``one_marketing_preferences``.
    - Requires explicit ``one_lifecycle_email_preferences.nudges_and_guides_enabled = TRUE``
      (when the lifecycle table is installed) or an already-opted-in
      ``one_attempt_email_preferences`` row, and never overrides a bounce/block.
    """
    from db.connection import get_pool

    cleaned_owner = str(owner_id or "").strip()
    cleaned_email = str(verified_email or "").strip().lower()
    if not 1 <= len(cleaned_owner) <= 128 or not cleaned_email or "@" not in cleaned_email:
        return {"enrolled": False, "reason": "invalid_identity"}

    addr_hash = _email_hash(cleaned_email)

    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        has_attempt_table = await conn.fetchval(
            "SELECT to_regclass('public.one_attempt_email_preferences') IS NOT NULL",
            timeout=5,
        )
        if not has_attempt_table:
            return {"enrolled": False, "reason": "schema_unavailable"}

        active = await AccountDeletionLifecycleService.active_projection_user_ids(
            conn, user_ids=[cleaned_owner]
        )
        if cleaned_owner not in active:
            return {"enrolled": False, "reason": "account_unavailable"}

        # Canonical advisory lock order: 448 -> 476
        await conn.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 448))",
            cleaned_owner,
            timeout=5,
        )
        has_lifecycle_table = bool(
            await conn.fetchval(
                "SELECT to_regclass('public.one_lifecycle_email_preferences') IS NOT NULL",
                timeout=5,
            )
        )
        lifecycle_row = None
        if has_lifecycle_table:
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 476))",
                cleaned_owner,
                timeout=5,
            )
            lifecycle_row = await conn.fetchrow(
                "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_id=$1 FOR UPDATE",
                cleaned_owner,
                timeout=5,
            )

        current = await conn.fetchrow(
            "SELECT * FROM one_attempt_email_preferences WHERE user_id=$1 FOR UPDATE",
            cleaned_owner,
            timeout=5,
        )

        # Zero-trust Tier 4 gate: missing row or disabled flag -> never enroll.
        if has_lifecycle_table:
            if lifecycle_row is None:
                return {"enrolled": False, "reason": "not_opted_in"}
            if lifecycle_row["delivery_blocked"] or not bool(
                lifecycle_row["nudges_and_guides_enabled"]
            ):
                return {"enrolled": False, "reason": "opted_out_or_blocked"}
        else:
            if current is None or not current["enabled"] or current["delivery_blocked"]:
                return {"enrolled": False, "reason": "not_opted_in"}

        if current is not None and current["delivery_blocked"]:
            return {"enrolled": False, "reason": "opted_out_or_blocked"}

        # Owner explicitly opted into Tier 4: ensure FK parent & epoch exist and sync attempt pref.
        await conn.execute(
            "INSERT INTO actor_profiles(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",
            cleaned_owner,
            timeout=5,
        )
        epoch = await conn.fetchval(
            """INSERT INTO one_product_activity_epochs(user_id)
               VALUES($1)
               ON CONFLICT(user_id) DO UPDATE SET user_id=EXCLUDED.user_id
               RETURNING generation""",
            cleaned_owner,
            timeout=5,
        )

        if current is None:
            current = await conn.fetchrow(
                """INSERT INTO one_attempt_email_preferences
                   (user_id, enabled, revision, generation, activity_generation,
                    email_hash, disclosure_version, consent_at)
                   VALUES($1, TRUE, 1, $2, $3, $4, $5, NOW())
                   RETURNING *""",
                cleaned_owner,
                uuid4(),
                epoch,
                addr_hash,
                _DISCLOSURE_ATTEMPT,
                timeout=5,
            )
        elif (
            not current["enabled"]
            or current["activity_generation"] != epoch
            or current["email_hash"] != addr_hash
        ):
            current = await conn.fetchrow(
                """UPDATE one_attempt_email_preferences
                   SET enabled=TRUE,
                       activity_generation=$2,
                       email_hash=$3,
                       revision=revision+1,
                       chosen_at=NOW()
                   WHERE user_id=$1
                   RETURNING *""",
                cleaned_owner,
                epoch,
                addr_hash,
                timeout=5,
            )

        return {
            "enrolled": True,
            "marketing_generation": None,
            "permission_generation": current["generation"],
            "permission_revision": int(current["revision"]),
            "activity_generation": current["activity_generation"],
            "email_hash": str(current["email_hash"]),
            "consent_at": current["consent_at"],
        }


def _schedule_in_process_wakeup(owner_id: str, delay_seconds: float = 61.0) -> None:
    """Schedule a best-effort in-process wakeup after 61s on warm Cloud Run instances."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return

    async def _wakeup() -> None:
        try:
            await asyncio.sleep(delay_seconds)
            await drain_due_subagent_emails(owner_id=owner_id, limit=5)
        except Exception:  # noqa: BLE001
            logger.debug("subagent_email.wakeup_skipped", exc_info=True)

    task = loop.create_task(_wakeup())
    _PENDING_TIMERS.add(task)
    task.add_done_callback(_PENDING_TIMERS.discard)


async def record_subagent_touch(
    owner_id: str,
    subagent_or_action: str,
    *,
    app: Any | None = None,
    schedule_timer: bool = True,
) -> dict[str, Any]:
    """Durably enqueue the owner's first discovery email for `subagent_or_action`."""
    from db.connection import get_pool

    cleaned_owner = str(owner_id or "").strip()
    if not 1 <= len(cleaned_owner) <= 128:
        return {"queued": False, "reason": "invalid_owner"}

    template_key = resolve_subagent_template_key(subagent_or_action)
    if template_key is None or template_key not in _VALID_SUBAGENT_TEMPLATE_KEYS:
        return {"queued": False, "reason": "unmapped_subagent"}

    lane = ""
    try:
        lane, _ = welcome_unsubscribe_authority()
    except PermissionError:
        return {"queued": False, "reason": "authority_unavailable"}

    cfg = SupportEmailConfig.from_env()
    if cfg.delivery_mode != "test" and lane not in {"production", "uat"}:
        return {"queued": False, "reason": "lane_disabled"}

    try:
        verified_email, _display_name = await _resolve_owner_verified_email(cleaned_owner, app=app)
    except OwnerIdentityLookupUnavailableError:
        return {"queued": False, "reason": "identity_lookup_unavailable"}
    if not verified_email:
        return {"queued": False, "reason": "verified_email_required"}

    enrollment = await ensure_default_subagent_email_enrollment(
        cleaned_owner, verified_email=verified_email
    )
    if not enrollment.get("enrolled"):
        return {"queued": False, "reason": str(enrollment.get("reason") or "not_enrolled")}

    attempt_key = build_subagent_attempt_key(template_key)
    action_id = f"{FIRST_TOUCH_ACTION_PREFIX}{template_key}"
    agent_id = _TEMPLATE_TO_AGENT_ID[template_key]

    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        active = await AccountDeletionLifecycleService.active_projection_user_ids(
            conn, user_ids=[cleaned_owner]
        )
        if cleaned_owner not in active:
            return {"queued": False, "reason": "account_unavailable"}

        await conn.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 448))",
            cleaned_owner,
            timeout=5,
        )
        has_lifecycle = bool(
            await conn.fetchval(
                "SELECT to_regclass('public.one_lifecycle_email_preferences') IS NOT NULL",
                timeout=5,
            )
        )
        if has_lifecycle:
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 476))",
                cleaned_owner,
                timeout=5,
            )
            tier4_pref = await conn.fetchrow(
                "SELECT nudges_and_guides_enabled, delivery_blocked FROM public.one_lifecycle_email_preferences WHERE user_id=$1",
                cleaned_owner,
                timeout=5,
            )
            if (
                tier4_pref is None
                or tier4_pref["delivery_blocked"]
                or not bool(tier4_pref["nudges_and_guides_enabled"])
            ):
                return {"queued": False, "reason": "not_opted_in"}

        inserted_row = await conn.fetchrow(
            """INSERT INTO one_attempt_email_outbox
               (user_id, activity_generation, attempt_key, permission_generation,
                permission_revision, recipient_hash, agent_id, action_id, phase, observed_at)
               SELECT $1, p.activity_generation, $2, p.generation, p.revision,
                      p.email_hash, $3, $4, 'returned', NOW()
               FROM one_attempt_email_preferences p
               JOIN one_product_activity_epochs e ON e.user_id = p.user_id
               WHERE p.user_id=$1
                 AND p.enabled
                 AND NOT p.delivery_blocked
                 AND p.activity_generation = e.generation
               ON CONFLICT(user_id, activity_generation, attempt_key) DO NOTHING
               RETURNING id, activity_generation, permission_generation""",
            cleaned_owner,
            attempt_key,
            agent_id,
            action_id,
            timeout=5,
        )
        if inserted_row is None:
            existing_row = await conn.fetchrow(
                """SELECT o.id, o.activity_generation, o.permission_generation
                   FROM one_attempt_email_outbox o
                   JOIN one_product_activity_epochs e
                     ON e.user_id = o.user_id AND e.generation = o.activity_generation
                   WHERE o.user_id=$1 AND o.attempt_key=$2""",
                cleaned_owner,
                attempt_key,
                timeout=5,
            )
            if existing_row is None:
                return {"queued": False, "reason": "opted_out_or_blocked"}
            return {
                "queued": False,
                "reason": "already_recorded_for_subagent",
                "templateKey": template_key,
                "activityGeneration": str(existing_row["activity_generation"]),
                "permissionGeneration": str(existing_row["permission_generation"]),
            }

    if schedule_timer:
        _schedule_in_process_wakeup(cleaned_owner, delay_seconds=float(SUBAGENT_DELAY_SECONDS + 1))

    return {
        "queued": True,
        "deliveryId": str(inserted_row["id"]),
        "templateKey": template_key,
        "deliverAfterSeconds": SUBAGENT_DELAY_SECONDS,
        "activityGeneration": str(inserted_row["activity_generation"]),
        "permissionGeneration": str(inserted_row["permission_generation"]),
    }


def build_subagent_email_message(
    *,
    template_key: TemplateKey,
    to_email: str,
    owner_id: str,
    issued_at: int | None = None,
    issued_at_us: int | None = None,
    marketing_generation: UUID | str | None = None,
    attempt_generation: UUID | str | None = None,
    enrollment_bound: bool = False,
    delivery_mode: str | None = None,
    test_to_email: str | None = None,
) -> EmailMessage:
    """Build an RFC822 MIME message for a One Email Collection subagent guide."""
    recipient = str(to_email or "").strip()
    if not recipient or "@" not in recipient:
        raise ValueError("A verified recipient email is required")

    try:
        lane, _ = welcome_unsubscribe_authority()
        one_origin = resolve_one_public_origin(lane)
        unsub_token = build_welcome_unsubscribe_token(
            owner_id,
            issued_at=issued_at,
            issued_at_us=issued_at_us,
            marketing_generation=marketing_generation,
            attempt_generation=attempt_generation,
            enrollment_bound=enrollment_bound,
        )
    except PermissionError as exc:
        raise SupportEmailNotConfiguredError(
            "One subagent unsubscribe secret is not configured."
        ) from exc

    cfg = SupportEmailConfig.from_env()
    effective_mode = delivery_mode or cfg.delivery_mode
    effective_test_to = test_to_email if test_to_email is not None else cfg.test_to_email

    unsubscribe_url = f"{one_origin}/email/unsubscribe/{unsub_token}"
    manage_url = f"{one_origin}/one/profile/account#email-updates"
    rendered = render_collection_email(
        template_key,
        one_origin=one_origin,
        manage_url=manage_url,
        unsubscribe_url=unsubscribe_url,
    )

    if effective_mode == "test":
        if not effective_test_to or "@" not in effective_test_to:
            raise SupportEmailNotConfiguredError(
                "SUPPORT_EMAIL_TEST_TO is required when SUPPORT_EMAIL_MODE=test."
            )
        envelope_to = effective_test_to
    else:
        if lane not in {"production", "uat"}:
            raise SupportEmailNotConfiguredError(
                "Live subagent email delivery is restricted to UAT and Production."
            )
        envelope_to = recipient
    subject = " ".join(re.sub(r"[\x00-\x1f\x7f]+", " ", rendered.subject).split()).strip()

    msg = EmailMessage()
    msg["To"] = envelope_to
    msg["From"] = f"hussh One <{_ONE_SENDER_EMAIL}>"
    msg["Reply-To"] = _ONE_SENDER_EMAIL
    msg["Subject"] = subject
    msg["List-Unsubscribe"] = f"<{unsubscribe_url}>"
    msg["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
    attach_rendered_email_bodies(
        msg,
        text_body=rendered.text_body,
        html_body=rendered.html_body,
        inline_assets=rendered.inline_assets,
    )
    return msg


async def drain_due_subagent_emails(
    *,
    owner_id: str | None = None,
    limit: int = 15,
    min_age_seconds: int = SUBAGENT_DELAY_SECONDS,
    app: Any | None = None,
) -> dict[str, int]:
    """Claim and send due (`>= 60s`) subagent discovery emails from `one@hushh.ai`."""
    from starlette.concurrency import run_in_threadpool

    from db.connection import get_pool

    bounded_limit = min(max(int(limit), 1), 50)
    bounded_age = max(int(min_age_seconds), 0)

    try:
        lane, _ = welcome_unsubscribe_authority()
    except PermissionError:
        return {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 0}

    cfg = SupportEmailConfig.from_env()
    if cfg.delivery_mode != "test" and lane not in {"production", "uat"}:
        return {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 0}

    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn:
        has_outbox = await conn.fetchval(
            "SELECT to_regclass('public.one_attempt_email_outbox') IS NOT NULL",
            timeout=5,
        )
        if not has_outbox:
            return {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 0}

        has_lifecycle_table = bool(
            await conn.fetchval(
                "SELECT to_regclass('public.one_lifecycle_email_preferences') IS NOT NULL",
                timeout=5,
            )
        )

        # Maintenance: retire ambiguous claims (>2m) and expired pending rows (>24h)
        await conn.execute(
            """UPDATE one_attempt_email_outbox SET status='uncertain'
               WHERE id IN (
                 SELECT id FROM one_attempt_email_outbox
                 WHERE status='sending' AND claimed_at < NOW() - INTERVAL '2 minutes'
                 ORDER BY claimed_at, id LIMIT 100
               )""",
            timeout=5,
        )
        await conn.execute(
            """UPDATE one_attempt_email_outbox SET status='suppressed'
               WHERE id IN (
                 SELECT id FROM one_attempt_email_outbox
                 WHERE status='pending' AND expires_at <= NOW()
                 ORDER BY expires_at, id LIMIT 100
               )""",
            timeout=5,
        )

        # Atomically lock, revalidate, and retire any pending legacy observation-trigger
        # rows under the exact worker + owner locks, preserving their original epoch,
        # permission generation/revision, and recipient fences without rebinding stale work.
        legacy_rows = await conn.fetch(
            """SELECT id, user_id
               FROM one_attempt_email_outbox
               WHERE status='pending'
                 AND action_id NOT LIKE 'subagent.first_touch:%'
               ORDER BY created_at, id
               LIMIT 40""",
            timeout=5,
        )
        for leg in legacy_rows:
            leg_id = leg["id"]
            leg_uid = str(leg["user_id"])
            async with conn.transaction():
                await conn.execute("SELECT pg_advisory_xact_lock(448, 1)", timeout=5)
                active_ids = await AccountDeletionLifecycleService.active_projection_user_ids(
                    conn, user_ids=[leg_uid]
                )
                if leg_uid not in active_ids:
                    await conn.execute(
                        "UPDATE one_attempt_email_outbox SET status='suppressed' WHERE id=$1 AND status='pending'",
                        leg_id,
                        timeout=5,
                    )
                    continue
                await conn.execute(
                    "SELECT pg_advisory_xact_lock(hashtextextended($1, 448))",
                    leg_uid,
                    timeout=5,
                )
                if has_lifecycle_table:
                    await conn.execute(
                        "SELECT pg_advisory_xact_lock(hashtextextended($1, 476))",
                        leg_uid,
                        timeout=5,
                    )
                locked = await conn.fetchrow(
                    """SELECT o.id, o.user_id, o.activity_generation,
                              o.permission_generation, o.permission_revision,
                              o.recipient_hash, o.agent_id, o.action_id,
                              o.observed_at, o.created_at, o.expires_at, o.status,
                              (o.expires_at > NOW()) AS unexpired,
                              p.enabled, p.delivery_blocked,
                              p.generation AS current_permission,
                              p.revision AS current_revision,
                              p.activity_generation AS pref_epoch,
                              p.email_hash AS current_email,
                              e.generation AS current_epoch
                       FROM one_attempt_email_outbox o
                       JOIN one_attempt_email_preferences p ON p.user_id = o.user_id
                       JOIN one_product_activity_epochs e ON e.user_id = o.user_id
                       WHERE o.id = $1 AND o.user_id = $2
                       FOR UPDATE OF o, p FOR SHARE OF e""",
                    leg_id,
                    leg_uid,
                    timeout=5,
                )
                if not locked or locked["status"] != "pending":
                    continue
                retired_id = await conn.fetchval(
                    "UPDATE one_attempt_email_outbox SET status='suppressed' WHERE id=$1 AND status='pending' RETURNING id",
                    leg_id,
                    timeout=5,
                )
                if retired_id is None:
                    continue

                tier4_opted_in = True
                if has_lifecycle_table:
                    lc_pref = await conn.fetchrow(
                        "SELECT nudges_and_guides_enabled, delivery_blocked FROM public.one_lifecycle_email_preferences WHERE user_id=$1",
                        leg_uid,
                        timeout=5,
                    )
                    tier4_opted_in = (
                        lc_pref is not None
                        and not lc_pref["delivery_blocked"]
                        and bool(lc_pref["nudges_and_guides_enabled"])
                    )

                mapped_key = resolve_subagent_template_key(
                    str(locked["action_id"])
                ) or resolve_subagent_template_key(str(locked["agent_id"]))

                fences_valid = (
                    mapped_key is not None
                    and mapped_key in _VALID_SUBAGENT_TEMPLATE_KEYS
                    and bool(locked["unexpired"])
                    and bool(locked["enabled"])
                    and not bool(locked["delivery_blocked"])
                    and tier4_opted_in
                    and locked["activity_generation"] == locked["current_epoch"]
                    and locked["pref_epoch"] == locked["current_epoch"]
                    and locked["permission_generation"] == locked["current_permission"]
                    and locked["permission_revision"] == locked["current_revision"]
                    and locked["recipient_hash"] == locked["current_email"]
                )
                if fences_valid and mapped_key is not None:
                    await conn.execute(
                        """INSERT INTO one_attempt_email_outbox
                           (user_id, activity_generation, attempt_key, permission_generation,
                            permission_revision, recipient_hash, agent_id, action_id,
                            phase, observed_at, created_at, expires_at)
                           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'returned', $9, $10, $11)
                           ON CONFLICT(user_id, activity_generation, attempt_key) DO NOTHING""",
                        leg_uid,
                        locked["activity_generation"],
                        build_subagent_attempt_key(mapped_key),
                        locked["permission_generation"],
                        locked["permission_revision"],
                        locked["recipient_hash"],
                        _TEMPLATE_TO_AGENT_ID[mapped_key],
                        f"{FIRST_TOUCH_ACTION_PREFIX}{mapped_key}",
                        locked["observed_at"],
                        locked["created_at"],
                        locked["expires_at"],
                        timeout=5,
                    )

        if owner_id:
            candidates = await conn.fetch(
                """SELECT id, user_id, action_id
                   FROM one_attempt_email_outbox
                   WHERE status='pending'
                     AND user_id=$1
                     AND action_id LIKE 'subagent.first_touch:%'
                     AND submission_attempts < 3
                     AND expires_at > NOW()
                     AND created_at <= NOW() - ($2 * INTERVAL '1 second')
                   ORDER BY created_at, id
                   LIMIT $3""",
                owner_id,
                bounded_age,
                bounded_limit,
                timeout=5,
            )
        else:
            candidates = await conn.fetch(
                """SELECT id, user_id, action_id
                   FROM one_attempt_email_outbox
                   WHERE status='pending'
                     AND action_id LIKE 'subagent.first_touch:%'
                     AND submission_attempts < 3
                     AND expires_at > NOW()
                     AND created_at <= NOW() - ($1 * INTERVAL '1 second')
                   ORDER BY created_at, id
                   LIMIT $2""",
                bounded_age,
                bounded_limit,
                timeout=5,
            )

    counts = {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 0}
    if not candidates:
        return counts

    sender = get_signup_welcome_email_service()

    for item in candidates:
        delivery_id: UUID = item["id"]
        uid = str(item["user_id"])
        template_key = resolve_subagent_template_key(str(item["action_id"]))
        if template_key is None:
            async with pool.acquire(timeout=5) as conn:
                await conn.execute(
                    "UPDATE one_attempt_email_outbox SET status='suppressed' WHERE id=$1 AND status='pending'",
                    delivery_id,
                    timeout=5,
                )
            counts["suppressed"] += 1
            continue

        try:
            verified_email, _name = await _resolve_owner_verified_email(uid, app=app)
        except OwnerIdentityLookupUnavailableError:
            counts["skipped"] += 1
            continue

        if not verified_email:
            async with pool.acquire(timeout=5) as conn:
                await conn.execute(
                    "UPDATE one_attempt_email_outbox SET status='suppressed' WHERE id=$1 AND status='pending'",
                    delivery_id,
                    timeout=5,
                )
            counts["suppressed"] += 1
            continue

        if cfg.delivery_mode == "test" and (not cfg.test_to_email or "@" not in cfg.test_to_email):
            counts["skipped"] += 1
            continue

        try:
            access_token = await run_in_threadpool(sender._get_access_token)
        except SupportEmailNotConfiguredError:
            counts["skipped"] += 1
            continue
        except Exception:
            logger.exception("subagent_email.token_failed")
            counts["skipped"] += 1
            continue

        claim_id = uuid4()
        claimed = False
        suppressed = False
        email_hash = _email_hash(verified_email)
        claimed_mkt_gen: UUID | None = None
        claimed_att_gen: UUID | None = None
        claimed_stamp_us: int = int(time.time() * 1_000_000)

        async with pool.acquire(timeout=5) as conn, conn.transaction():
            await conn.execute("SELECT pg_advisory_xact_lock(448, 1)", timeout=5)
            active = await AccountDeletionLifecycleService.active_projection_user_ids(
                conn, user_ids=[uid]
            )
            if uid not in active:
                await conn.execute(
                    "UPDATE one_attempt_email_outbox SET status='suppressed' WHERE id=$1 AND status='pending'",
                    delivery_id,
                    timeout=5,
                )
                suppressed = True
            else:
                await conn.execute(
                    "SELECT pg_advisory_xact_lock(hashtextextended($1, 448))",
                    uid,
                    timeout=5,
                )
                has_lifecycle = bool(
                    await conn.fetchval(
                        "SELECT to_regclass('public.one_lifecycle_email_preferences') IS NOT NULL",
                        timeout=5,
                    )
                )
                lifecycle_row = None
                if has_lifecycle:
                    await conn.execute(
                        "SELECT pg_advisory_xact_lock(hashtextextended($1, 476))",
                        uid,
                        timeout=5,
                    )
                    lifecycle_row = await conn.fetchrow(
                        "SELECT nudges_and_guides_enabled, delivery_blocked, quiet_hours_enabled, time_zone FROM public.one_lifecycle_email_preferences WHERE user_id=$1",
                        uid,
                        timeout=5,
                    )
                row = await conn.fetchrow(
                    """SELECT o.status, o.activity_generation,
                              o.permission_generation, o.permission_revision,
                              o.recipient_hash,
                              p.enabled, p.delivery_blocked,
                              p.generation AS current_permission,
                              p.revision AS current_revision,
                              p.activity_generation AS pref_epoch,
                              p.email_hash AS pref_email_hash,
                              p.consent_at AS pref_consent_at,
                              e.generation AS current_epoch
                       FROM one_attempt_email_outbox o
                       JOIN one_attempt_email_preferences p ON p.user_id = o.user_id
                       JOIN one_product_activity_epochs e ON e.user_id = o.user_id
                       WHERE o.id = $1 AND o.user_id = $2
                       FOR UPDATE OF o, p FOR SHARE OF e""",
                    delivery_id,
                    uid,
                    timeout=5,
                )
                tier4_blocked = has_lifecycle and (
                    lifecycle_row is None
                    or lifecycle_row["delivery_blocked"]
                    or not bool(lifecycle_row["nudges_and_guides_enabled"])
                )
                if not row or row["status"] != "pending":
                    pass
                elif (
                    not row["enabled"]
                    or row["delivery_blocked"]
                    or tier4_blocked
                    or row["activity_generation"] != row["current_epoch"]
                    or row["pref_epoch"] != row["current_epoch"]
                    or row["permission_generation"] != row["current_permission"]
                    or row["permission_revision"] != row["current_revision"]
                    or row["recipient_hash"] != row["pref_email_hash"]
                    or row["pref_email_hash"] != email_hash
                ):
                    await conn.execute(
                        "UPDATE one_attempt_email_outbox SET status='suppressed' WHERE id=$1",
                        delivery_id,
                        timeout=5,
                    )
                    suppressed = True
                else:
                    # Enforce shared global 24h cap and user-local IANA quiet hours
                    from hushh_mcp.services.one_lifecycle_reminder_service import (
                        DAILY_NON_URGENT_CAP,
                        DAILY_TOTAL_CAP,
                        _count_owner_24h_delivered_emails,
                        compute_quiet_hours_defer_until,
                    )

                    now_utc = datetime.now(timezone.utc)
                    quiet_wake = (
                        compute_quiet_hours_defer_until(
                            quiet_hours_enabled=bool(lifecycle_row["quiet_hours_enabled"]),
                            time_zone=lifecycle_row["time_zone"],
                            now=now_utc,
                        )
                        if lifecycle_row is not None
                        else None
                    )
                    if quiet_wake is not None:
                        pass
                    else:
                        total_24h, non_urgent_24h = (
                            await _count_owner_24h_delivered_emails(conn, owner_id=uid, now=now_utc)
                            if await conn.fetchval(
                                "SELECT to_regclass('public.one_lifecycle_email_outbox') IS NOT NULL",
                                timeout=5,
                            )
                            else (0, 0)
                        )
                        if total_24h >= DAILY_TOTAL_CAP or non_urgent_24h >= DAILY_NON_URGENT_CAP:
                            await conn.execute(
                                "UPDATE one_attempt_email_outbox SET status='suppressed' WHERE id=$1",
                                delivery_id,
                                timeout=5,
                            )
                            suppressed = True
                        else:
                            updated_id = await conn.fetchval(
                                """UPDATE one_attempt_email_outbox
                                   SET status='sending',
                                       claim_id=$2,
                                       claimed_at=NOW(),
                                       submission_attempts=submission_attempts+1
                                   WHERE id=$1 AND status='pending'
                                     AND submission_attempts < 3
                                     AND expires_at > NOW()
                                   RETURNING id""",
                                delivery_id,
                                claim_id,
                                timeout=5,
                            )
                            claimed = updated_id is not None
                            if claimed:
                                claimed_att_gen = row["current_permission"]
                                claimed_mkt_gen = None
                                if isinstance(row["pref_consent_at"], datetime):
                                    claimed_stamp_us = max(
                                        claimed_stamp_us,
                                        int(row["pref_consent_at"].timestamp() * 1_000_000) + 1,
                                    )

        if suppressed:
            counts["suppressed"] += 1
            continue
        if not claimed:
            counts["skipped"] += 1
            continue

        provider_id: str | None = None
        not_submitted = False
        try:
            mime_msg = build_subagent_email_message(
                template_key=template_key,
                to_email=verified_email,
                owner_id=uid,
                issued_at_us=claimed_stamp_us,
                marketing_generation=claimed_mkt_gen,
                attempt_generation=claimed_att_gen,
                enrollment_bound=True,
            )
            encoded_raw = base64.urlsafe_b64encode(mime_msg.as_bytes()).decode("utf-8")
            provider_id = await run_in_threadpool(
                sender.send_prepared_raw,
                encoded_raw=encoded_raw,
                access_token=access_token,
            )
        except SupportEmailDeliveryUncertainError:
            provider_id = None
        except (SupportEmailNotConfiguredError, SupportEmailSendError):
            not_submitted = True

        async with pool.acquire(timeout=5) as conn, conn.transaction():
            await conn.execute("SELECT pg_advisory_xact_lock(448, 1)", timeout=5)
            if not_submitted:
                await conn.execute(
                    """UPDATE one_attempt_email_outbox
                       SET status = CASE WHEN submission_attempts >= 3 THEN 'suppressed' ELSE 'pending' END,
                           claimed_at = NULL
                       WHERE id=$1 AND claim_id=$2 AND status='sending' AND provider_id IS NULL""",
                    delivery_id,
                    claim_id,
                    timeout=5,
                )
                counts["skipped"] += 1
            elif provider_id:
                await conn.execute(
                    """UPDATE one_attempt_email_outbox
                       SET status='accepted', provider_id=$3, accepted_at=NOW()
                       WHERE id=$1 AND claim_id=$2 AND status IN ('sending', 'uncertain')""",
                    delivery_id,
                    claim_id,
                    provider_id,
                    timeout=5,
                )
                counts["sent"] += 1
            else:
                await conn.execute(
                    """UPDATE one_attempt_email_outbox
                       SET status='uncertain'
                       WHERE id=$1 AND claim_id=$2 AND status='sending'""",
                    delivery_id,
                    claim_id,
                    timeout=5,
                )
                counts["uncertain"] += 1

    return counts
