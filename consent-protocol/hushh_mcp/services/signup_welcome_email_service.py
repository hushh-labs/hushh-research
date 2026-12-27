"""Instant cross-platform sign-up welcome email from Hussh One (one@hushh.ai).

Triggered via authenticated self sign-up (`POST /api/account/welcome`) across
Web, iOS, Android, and Enterprise SSO in UAT and Production — including
teammates (@hushh.ai / @hussh.ai / @hussh.si) and all external users — with
fail-closed lane/project-pinned HMAC opt-out tokens, owner-bound timestamp
consent fencing, and claim-before-send durable deduplication.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import logging
import os
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timezone
from email.message import EmailMessage
from typing import Any, Literal
from uuid import UUID

import requests
from requests.adapters import HTTPAdapter
from requests.exceptions import RequestException

from hushh_mcp.services import account_firebase_mutations as _afm_module
from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionLifecycleService,
    account_deletion_user_hash,
)
from hushh_mcp.services.one_email_collection_templates import (
    attach_rendered_email_bodies,
    render_collection_email,
)
from hushh_mcp.services.plg_read_secrets import secret_in_use
from hushh_mcp.services.support_email_service import (
    SupportEmailConfig,
    SupportEmailDeliveryUncertainError,
    SupportEmailNotConfiguredError,
    SupportEmailSendError,
)

WelcomeVariant = Literal["welcome_option_a", "welcome_option_b"]
_CANONICAL_DB_MUTATION_RUNNER = _afm_module.run
_FALLBACK_SEQ_LOCK = threading.Lock()
_FALLBACK_WELCOME_SEQ = 0


def _next_fallback_welcome_variant() -> WelcomeVariant:
    global _FALLBACK_WELCOME_SEQ
    with _FALLBACK_SEQ_LOCK:
        variant: WelcomeVariant = (
            "welcome_option_a" if (_FALLBACK_WELCOME_SEQ % 2 == 0) else "welcome_option_b"
        )
        _FALLBACK_WELCOME_SEQ += 1
        return variant


logger = logging.getLogger(__name__)

WELCOME_SECRET_ENV = "ONE_PLG_WELCOME_EMAIL_SECRET"  # noqa: S105
_GMAIL_SEND_ENDPOINT = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"
_ONE_SENDER_EMAIL = "one@hushh.ai"

# Bounded 1-hour sign-up window: generous enough for OAuth / OTP / Apple relay
# settlement right after registration while strictly excluding historical
# accounts even when `last_sign_in_timestamp` is absent.
_EXPLICIT_WELCOME_MAX_WINDOW_MS = 60 * 60 * 1000
_MAX_FUTURE_CLOCK_SKEW_MS = 60 * 1000
_MAX_TOKEN_CLOCK_SKEW_SECONDS = 300
_MAX_IN_PROCESS_LOCKS = 1024

SOCIAL_LINKS: tuple[tuple[str, str, str], ...] = (
    ("Discord", "Join Discord", "https://discord.gg/B2aV9jazWq"),
    ("LinkedIn", "LinkedIn", "https://www.linkedin.com/company/hussh-si/"),
    ("X", "Follow on X", "https://x.com/husshOne"),
    ("Instagram", "Instagram", "https://www.instagram.com/hussh.ai/"),
)

_ISOLATED_SECRETS: tuple[str, ...] = (
    "APP_SIGNING_KEY",
    "VAULT_DATA_KEY",
    "ONE_PLG_ATTEMPT_EMAIL_SECRET",
    "ONE_PLG_EXPORT_SECRET",
    "ONE_PLG_AUDIENCE_SECRET",
    "ONE_PLG_UAT_AUDIENCE_SECRET",
    "ONE_PLG_UAT_EXPORT_SECRET",
    "ONE_PLG_DEV_EXPORT_SECRET",
    "ONE_PLG_SUBSCRIPTION_SECRET",
    "ONE_PLG_OWNER_EXPORT_SECRET",
)

_OWNER_LOCKS: OrderedDict[str, asyncio.Lock] = OrderedDict()


def _resolve_lane() -> str:
    try:
        from api.utils.firebase_auth import current_auth_lane

        lane = str(current_auth_lane() or "").strip().lower()
        if lane in {"production", "uat", "dev"}:
            return lane
    except Exception:
        return ""
    return ""


def resolve_one_public_origin(lane: str | None = None) -> str:
    resolved_lane = lane if lane is not None else _resolve_lane()
    if resolved_lane == "production":
        return "https://one.hussh.ai"
    if resolved_lane == "uat":
        return "https://uat.one.hussh.ai"
    if resolved_lane == "dev":
        return "https://dev.one.hussh.ai"
    raise PermissionError("Unsupported auth lane for welcome email")


def welcome_unsubscribe_authority() -> tuple[str, str]:
    """Return `(lane, secret)` or fail closed when unconfigured or shared."""
    from api.utils.firebase_auth import current_auth_lane

    lane = current_auth_lane()
    expected = {
        "production": "hushh-pda",
        "uat": "hushh-pda-uat",
        "dev": "hushh-pda-dev",
    }.get(lane)
    secret = os.getenv(WELCOME_SECRET_ENV, "")
    if (
        not expected
        or os.getenv("GOOGLE_CLOUD_PROJECT") != expected
        or not 32 <= len(secret) <= 512
        or any(not 33 <= ord(ch) <= 126 for ch in secret)
    ):
        raise PermissionError("Welcome unsubscribe authority unavailable")
    if secret_in_use(secret, _ISOLATED_SECRETS):
        raise PermissionError("Welcome unsubscribe authority unavailable")
    return lane, secret


@dataclass(frozen=True, slots=True)
class _WelcomeUnsubscribeClaims:
    owner_hash: str
    issued_at: datetime
    bound: bool
    marketing_generation: UUID | None
    attempt_generation: UUID | None


def build_welcome_unsubscribe_token(
    owner_id: str,
    *,
    issued_at: int | None = None,
    issued_at_us: int | None = None,
    marketing_generation: UUID | str | None = None,
    attempt_generation: UUID | str | None = None,
    enrollment_bound: bool = False,
) -> str:
    """Mint a lane/project-pinned, enrollment- and timestamp-fenced opt-out token."""
    lane, secret = welcome_unsubscribe_authority()
    cleaned_owner = str(owner_id or "").strip()
    if not 1 <= len(cleaned_owner) <= 128:
        raise ValueError("Invalid application owner ID")
    owner_hash = account_deletion_user_hash(cleaned_owner).removeprefix("sha256:")

    use_bound = (
        enrollment_bound
        or issued_at_us is not None
        or marketing_generation is not None
        or attempt_generation is not None
    )
    if use_bound:
        if issued_at_us is not None:
            stamp_us = int(issued_at_us)
        elif issued_at is not None:
            stamp_us = int(issued_at) * 1_000_000 + 999_999
        else:
            stamp_us = int(time.time() * 1_000_000)
        if not 1_000_000 <= stamp_us <= 9_999_999_999_999_999:
            raise ValueError("Invalid unsubscribe timestamp")
        mkt_hex = UUID(str(marketing_generation)).hex if marketing_generation else "0"
        att_hex = UUID(str(attempt_generation)).hex if attempt_generation else "0"
        payload = f"{owner_hash}.{stamp_us}.{mkt_hex}.{att_hex}"
    else:
        stamp = int(time.time()) if issued_at is None else int(issued_at)
        if not 1 <= stamp <= 9_999_999_999:
            raise ValueError("Invalid unsubscribe timestamp")
        payload = f"{owner_hash}.{stamp}"

    signature = hmac.new(
        secret.encode("utf-8"),
        f"welcome-email-unsubscribe.{lane}.{payload}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return f"welcome.{payload}.{signature}"


def _parse_welcome_unsubscribe_token(token: str) -> _WelcomeUnsubscribeClaims:
    lane, secret = welcome_unsubscribe_authority()
    cleaned = str(token or "").strip()

    legacy_match = re.fullmatch(
        r"welcome\.([0-9a-f]{64})\.([1-9][0-9]{0,9})\.([0-9a-f]{64})",
        cleaned,
    )
    if legacy_match:
        owner_hash, stamp_text, signature = legacy_match.groups()
        stamp = int(stamp_text)
        if stamp > int(time.time()) + _MAX_TOKEN_CLOCK_SKEW_SECONDS:
            raise ValueError("Invalid unsubscribe link")
        payload = f"{owner_hash}.{stamp}"
        expected = hmac.new(
            secret.encode("utf-8"),
            f"welcome-email-unsubscribe.{lane}.{payload}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(signature, expected):
            raise ValueError("Invalid unsubscribe link")
        return _WelcomeUnsubscribeClaims(
            owner_hash=owner_hash,
            issued_at=datetime.fromtimestamp(stamp, tz=timezone.utc),
            bound=False,
            marketing_generation=None,
            attempt_generation=None,
        )

    bound_match = re.fullmatch(
        r"welcome\.([0-9a-f]{64})\.([1-9][0-9]{6,15})\.(0|[0-9a-f]{32})\.(0|[0-9a-f]{32})\.([0-9a-f]{64})",
        cleaned,
    )
    if bound_match:
        owner_hash, stamp_us_text, mkt_hex, att_hex, signature = bound_match.groups()
        stamp_us = int(stamp_us_text)
        max_allowed_us = (int(time.time()) + _MAX_TOKEN_CLOCK_SKEW_SECONDS) * 1_000_000 + 999_999
        if stamp_us > max_allowed_us:
            raise ValueError("Invalid unsubscribe link")
        payload = f"{owner_hash}.{stamp_us}.{mkt_hex}.{att_hex}"
        expected = hmac.new(
            secret.encode("utf-8"),
            f"welcome-email-unsubscribe.{lane}.{payload}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(signature, expected):
            raise ValueError("Invalid unsubscribe link")
        return _WelcomeUnsubscribeClaims(
            owner_hash=owner_hash,
            issued_at=datetime.fromtimestamp(stamp_us / 1_000_000, tz=timezone.utc),
            bound=True,
            marketing_generation=None if mkt_hex == "0" else UUID(hex=mkt_hex),
            attempt_generation=None if att_hex == "0" else UUID(hex=att_hex),
        )

    raise ValueError("Invalid unsubscribe link")


def verify_welcome_unsubscribe_token(token: str) -> tuple[str, datetime]:
    """Validate token and return `(owner_hash_hex, issued_at_utc)`.

    Raises `PermissionError` when lane secret authority is unconfigured (503)
    and `ValueError` when the token format, timestamp, or HMAC is invalid (400).
    """
    claims = _parse_welcome_unsubscribe_token(token)
    return claims.owner_hash, claims.issued_at


async def unsubscribe_welcome_followups(token: str) -> dict[str, Any]:
    """Handle 1-click One-domain opt-out bound to exact enrollment generations + consent fence.

    Database or pool failures are intentionally never swallowed so callers
    surface `503` instead of a false-positive `200`.
    """
    if str(token or "").strip().startswith("lifecycle."):
        from hushh_mcp.services.one_lifecycle_reminder_service import (
            unsubscribe_lifecycle_reminders,
        )

        return await unsubscribe_lifecycle_reminders(token)

    from db.connection import get_pool

    claims = _parse_welcome_unsubscribe_token(token)
    owner_hash_prefixed = f"sha256:{claims.owner_hash}"
    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        row = await conn.fetchrow(
            "SELECT user_id FROM one_marketing_preferences WHERE user_hash=$1",
            owner_hash_prefixed,
            timeout=5,
        )
        has_attempt_prefs = bool(
            await conn.fetchval(
                "SELECT to_regclass('public.one_attempt_email_preferences') IS NOT NULL",
                timeout=5,
            )
        )
        if (not row or not row["user_id"]) and has_attempt_prefs:
            row = await conn.fetchrow(
                "SELECT user_id FROM one_attempt_email_preferences WHERE user_hash=$1",
                owner_hash_prefixed,
                timeout=5,
            )
        if not row or not row["user_id"]:
            return {"version": 1, "unsubscribed": True, "revoked": False}
        uid = str(row["user_id"])
        active = await AccountDeletionLifecycleService.active_projection_user_ids(
            conn, user_ids=[uid]
        )
        if uid not in active:
            return {"version": 1, "unsubscribed": True, "revoked": False}
        await conn.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,370))",
            uid,
            timeout=5,
        )
        changed_mkt = None
        if claims.bound:
            if claims.marketing_generation is not None:
                changed_mkt = await conn.fetchrow(
                    """UPDATE one_marketing_preferences
                       SET enabled=FALSE, revision=revision+1, chosen_at=NOW(), surface='email_link'
                       WHERE user_id=$1 AND enabled AND generation=$2 AND consent_at <= $3
                       RETURNING revision""",
                    uid,
                    claims.marketing_generation,
                    claims.issued_at,
                    timeout=5,
                )
        else:
            changed_mkt = await conn.fetchrow(
                """UPDATE one_marketing_preferences
                   SET enabled=FALSE, revision=revision+1, chosen_at=NOW(), surface='email_link'
                   WHERE user_id=$1 AND enabled AND consent_at <= $2
                   RETURNING revision""",
                uid,
                claims.issued_at,
                timeout=5,
            )

        changed_attempt = None
        if has_attempt_prefs:
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1,448))",
                uid,
                timeout=5,
            )
            if claims.bound:
                if claims.attempt_generation is not None:
                    changed_attempt = await conn.fetchrow(
                        """UPDATE one_attempt_email_preferences
                           SET enabled=FALSE, revision=revision+1, chosen_at=NOW()
                           WHERE user_id=$1 AND enabled AND generation=$2
                             AND (consent_at IS NULL OR consent_at <= $3)
                           RETURNING revision""",
                        uid,
                        claims.attempt_generation,
                        claims.issued_at,
                        timeout=5,
                    )
            else:
                changed_attempt = await conn.fetchrow(
                    """UPDATE one_attempt_email_preferences
                       SET enabled=FALSE, revision=revision+1, chosen_at=NOW()
                       WHERE user_id=$1 AND enabled AND (consent_at IS NULL OR consent_at <= $2)
                       RETURNING revision""",
                    uid,
                    claims.issued_at,
                    timeout=5,
                )
            if changed_attempt is not None and await conn.fetchval(
                "SELECT to_regclass('public.one_attempt_email_outbox') IS NOT NULL",
                timeout=5,
            ):
                await conn.execute(
                    "UPDATE one_attempt_email_outbox SET status='suppressed' WHERE user_id=$1 AND status='pending'",
                    uid,
                    timeout=5,
                )

        changed_lifecycle = None
        has_lifecycle_prefs = bool(
            await conn.fetchval(
                "SELECT to_regclass('public.one_lifecycle_email_preferences') IS NOT NULL",
                timeout=5,
            )
        )
        if has_lifecycle_prefs:
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1,476))",
                uid,
                timeout=5,
            )
            changed_lifecycle = await conn.fetchrow(
                """UPDATE public.one_lifecycle_email_preferences
                      SET nudges_and_guides_enabled = FALSE,
                          enabled = action_reminders_enabled,
                          revision = revision + 1,
                          chosen_at = NOW(),
                          updated_at = NOW()
                    WHERE user_id = $1
                      AND nudges_and_guides_enabled
                      AND (chosen_at IS NULL OR chosen_at <= $2)
                   RETURNING revision""",
                uid,
                claims.issued_at,
                timeout=5,
            )
            if changed_lifecycle is not None and await conn.fetchval(
                "SELECT to_regclass('public.one_lifecycle_email_outbox') IS NOT NULL",
                timeout=5,
            ):
                await conn.execute(
                    """UPDATE public.one_lifecycle_email_outbox
                          SET status = 'suppressed',
                              suppress_reason = 'tier4_opted_out',
                              updated_at = NOW()
                        WHERE owner_user_id = $1
                          AND status = 'pending'
                          AND (
                            trigger_key IN (
                              'location.checkin_expired',
                              'location.share_checkin_expired',
                              'location.share_expired_recipient'
                            )
                            OR trigger_key LIKE 'checkpoint.%'
                          )""",
                    uid,
                    timeout=5,
                )
    return {
        "version": 1,
        "unsubscribed": True,
        "revoked": (
            (changed_mkt is not None)
            or (changed_attempt is not None)
            or (changed_lifecycle is not None)
        ),
    }


def resolve_verified_welcome_recipient(user_record: Any) -> tuple[str | None, str | None]:
    """Return `(verified_email, display_name)` across Google, Apple, SSO, and Email.

    Supports top-level verified emails AND federated Google/Apple provider
    entries (including iOS Sign in with Apple Hide My Email relays where
    top-level `user_record.email` is empty). Never excludes @hushh.ai,
    @hussh.ai, @hussh.si, or teammate accounts.
    """
    if getattr(user_record, "disabled", False):
        return None, None

    from hushh_mcp.services.actor_identity_service import resolve_firebase_email

    resolved_email = str(resolve_firebase_email(user_record) or "").strip()
    if not resolved_email or "@" not in resolved_email:
        return None, None

    top_verified = bool(getattr(user_record, "email_verified", False))
    providers = getattr(user_record, "provider_data", None) or []
    federated_verified = any(
        str(getattr(entry, "provider_id", "") or "").strip().lower() in {"google.com", "apple.com"}
        and str(getattr(entry, "email", "") or "").strip().lower() == resolved_email.lower()
        for entry in providers
    )
    if not (top_verified or federated_verified):
        return None, None

    display_name = str(getattr(user_record, "display_name", "") or "").strip() or None
    return resolved_email, display_name


def _extract_first_name(display_name: str | None) -> str | None:
    if not display_name:
        return None
    cleaned = " ".join(display_name.split()).strip()
    if not cleaned or "@" in cleaned or "http" in cleaned.lower():
        return None
    first = cleaned.split(" ", 1)[0].strip(",. ")
    if 1 <= len(first) <= 32:
        return first
    return None


def render_welcome_email_text(
    *,
    display_name: str | None,
    one_origin: str,
    unsubscribe_url: str,
    variant: WelcomeVariant = "welcome_option_a",
) -> str:
    del display_name
    rendered = render_collection_email(
        variant,
        one_origin=one_origin,
        manage_url=f"{one_origin.rstrip('/')}/one/profile/account#email-updates",
        unsubscribe_url=unsubscribe_url,
    )
    return rendered.text_body


def render_welcome_email_html(
    *,
    display_name: str | None,
    one_origin: str,
    unsubscribe_url: str,
    variant: WelcomeVariant = "welcome_option_a",
) -> str:
    del display_name
    rendered = render_collection_email(
        variant,
        one_origin=one_origin,
        manage_url=f"{one_origin.rstrip('/')}/one/profile/account#email-updates",
        unsubscribe_url=unsubscribe_url,
    )
    return rendered.html_body


class SignupWelcomeEmailService:
    """Sends rich sign-up welcome emails directly from `Hussh One <one@hushh.ai>`."""

    def __init__(self, *, token_provider: Any | None = None) -> None:
        self._token_provider = token_provider
        self._init_lock = threading.Lock()

    def _get_access_token(self) -> str:
        with self._init_lock:
            if self._token_provider is None:
                cfg = SupportEmailConfig.from_env()
                if not cfg.service_account_info:
                    raise SupportEmailNotConfiguredError(
                        "One welcome email sender is not configured."
                    )
                from hushh_mcp.services.email_auth.one_sender import OneSenderTokenProvider

                self._token_provider = OneSenderTokenProvider()
            provider = self._token_provider
        return str(provider._get())

    def build_message(
        self,
        *,
        to_email: str,
        user_id: str,
        display_name: str | None = None,
        issued_at: int | None = None,
        issued_at_us: int | None = None,
        marketing_generation: UUID | str | None = None,
        attempt_generation: UUID | str | None = None,
        enrollment_bound: bool = False,
        delivery_mode: str | None = None,
        test_to_email: str | None = None,
        variant: WelcomeVariant = "welcome_option_a",
    ) -> EmailMessage:
        recipient = str(to_email or "").strip()
        if not recipient or "@" not in recipient:
            raise ValueError("A verified recipient email is required")

        try:
            lane, _ = welcome_unsubscribe_authority()
            one_origin = resolve_one_public_origin(lane)
            unsub_token = build_welcome_unsubscribe_token(
                user_id,
                issued_at=issued_at,
                issued_at_us=issued_at_us,
                marketing_generation=marketing_generation,
                attempt_generation=attempt_generation,
                enrollment_bound=enrollment_bound,
            )
        except PermissionError as exc:
            raise SupportEmailNotConfiguredError(
                "One welcome unsubscribe secret is not configured."
            ) from exc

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
                    "Live welcome email delivery is restricted to UAT and Production."
                )
            envelope_to = recipient

        unsubscribe_url = f"{one_origin}/email/unsubscribe/{unsub_token}"
        manage_url = f"{one_origin}/one/profile/account#email-updates"
        rendered = render_collection_email(
            variant,
            one_origin=one_origin,
            manage_url=manage_url,
            unsubscribe_url=unsubscribe_url,
        )
        del display_name

        msg = EmailMessage()
        msg["To"] = envelope_to
        msg["From"] = f"hussh One <{_ONE_SENDER_EMAIL}>"
        msg["Reply-To"] = _ONE_SENDER_EMAIL
        msg["Subject"] = rendered.subject
        msg["List-Unsubscribe"] = f"<{unsubscribe_url}>"
        msg["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"
        attach_rendered_email_bodies(
            msg,
            text_body=rendered.text_body,
            html_body=rendered.html_body,
            inline_assets=rendered.inline_assets,
        )
        return msg

    def prepare_delivery(
        self,
        *,
        to_email: str,
        user_id: str,
        display_name: str | None = None,
        issued_at: int | None = None,
        variant: WelcomeVariant = "welcome_option_a",
    ) -> tuple[str, str]:
        """Validate secret/lane/sender configuration and return `(encoded_raw, access_token)`."""
        email_message = self.build_message(
            to_email=to_email,
            user_id=user_id,
            display_name=display_name,
            issued_at=issued_at,
            variant=variant,
        )
        encoded = base64.urlsafe_b64encode(email_message.as_bytes()).decode("utf-8")
        try:
            access_token = self._get_access_token()
        except SupportEmailNotConfiguredError:
            raise
        except Exception as exc:
            logger.error("welcome_email.token_failed error_type=%s", type(exc).__name__)
            raise SupportEmailNotConfiguredError("One welcome email token unavailable") from exc
        return encoded, access_token

    def prepare_variant_deliveries(
        self,
        *,
        to_email: str,
        user_id: str,
        display_name: str | None = None,
        issued_at: int | None = None,
    ) -> tuple[dict[WelcomeVariant, str], str]:
        """Pre-render both Welcome Option A and Option B before claiming the DB sequence."""
        msg_a = self.build_message(
            to_email=to_email,
            user_id=user_id,
            display_name=display_name,
            issued_at=issued_at,
            variant="welcome_option_a",
        )
        msg_b = self.build_message(
            to_email=to_email,
            user_id=user_id,
            display_name=display_name,
            issued_at=issued_at,
            variant="welcome_option_b",
        )
        encoded_map: dict[WelcomeVariant, str] = {
            "welcome_option_a": base64.urlsafe_b64encode(msg_a.as_bytes()).decode("utf-8"),
            "welcome_option_b": base64.urlsafe_b64encode(msg_b.as_bytes()).decode("utf-8"),
        }
        try:
            access_token = self._get_access_token()
        except SupportEmailNotConfiguredError:
            raise
        except Exception as exc:
            logger.error("welcome_email.token_failed error_type=%s", type(exc).__name__)
            raise SupportEmailNotConfiguredError("One welcome email token unavailable") from exc
        return encoded_map, access_token

    def send_prepared_raw(self, *, encoded_raw: str, access_token: str) -> str:
        """Submit a pre-validated RFC822 payload over a redirect-free, env-isolated session."""
        try:
            with requests.Session() as session:
                session.trust_env = False
                session.mount("https://", HTTPAdapter(max_retries=0))
                session.mount("http://", HTTPAdapter(max_retries=0))
                response = session.post(
                    _GMAIL_SEND_ENDPOINT,
                    json={"raw": encoded_raw},
                    headers={
                        "Authorization": f"Bearer {access_token}",
                        "Content-Type": "application/json",
                    },
                    timeout=(5, 15),
                    allow_redirects=False,
                )
        except RequestException as exc:
            logger.warning("welcome_email.delivery_uncertain")
            raise SupportEmailDeliveryUncertainError(
                "Gmail delivery could not be confirmed"
            ) from exc
        except Exception as exc:
            logger.error("welcome_email.transport_failed error_type=%s", type(exc).__name__)
            raise SupportEmailSendError("Gmail send failed") from exc

        if response.status_code >= 500:
            logger.warning("welcome_email.delivery_uncertain status_class=5xx")
            raise SupportEmailDeliveryUncertainError("Gmail delivery could not be confirmed")
        if response.status_code < 200 or response.status_code >= 300:
            logger.error("welcome_email.send_failed status=%s", response.status_code)
            raise SupportEmailSendError(f"Gmail send failed with status {response.status_code}")

        try:
            payload = response.json()
        except Exception:
            payload = {}
        message_id = payload.get("id") if isinstance(payload, dict) else None
        if not isinstance(message_id, str) or not message_id:
            logger.warning("welcome_email.delivery_uncertain reason=missing_receipt")
            raise SupportEmailDeliveryUncertainError("Gmail delivery could not be confirmed")
        logger.info("welcome_email.sent")
        return message_id

    def send_welcome_email(
        self,
        *,
        to_email: str,
        user_id: str,
        display_name: str | None = None,
        issued_at: int | None = None,
        variant: WelcomeVariant = "welcome_option_a",
    ) -> str:
        encoded, access_token = self.prepare_delivery(
            to_email=to_email,
            user_id=user_id,
            display_name=display_name,
            issued_at=issued_at,
            variant=variant,
        )
        return self.send_prepared_raw(encoded_raw=encoded, access_token=access_token)


_signup_welcome_email_service: SignupWelcomeEmailService | None = None
_service_singleton_lock = threading.Lock()


def get_signup_welcome_email_service() -> SignupWelcomeEmailService:
    global _signup_welcome_email_service
    with _service_singleton_lock:
        if _signup_welcome_email_service is None:
            _signup_welcome_email_service = SignupWelcomeEmailService()
        return _signup_welcome_email_service


def _owner_lock(owner_id: str) -> asyncio.Lock:
    """Return per-owner in-process lock, evicting only unlocked oldest entries."""
    existing = _OWNER_LOCKS.get(owner_id)
    if existing is not None:
        _OWNER_LOCKS.move_to_end(owner_id)
        return existing
    if len(_OWNER_LOCKS) >= _MAX_IN_PROCESS_LOCKS:
        for candidate_key in list(_OWNER_LOCKS.keys()):
            candidate_lock = _OWNER_LOCKS[candidate_key]
            if not candidate_lock.locked():
                _OWNER_LOCKS.pop(candidate_key, None)
                if len(_OWNER_LOCKS) < _MAX_IN_PROCESS_LOCKS:
                    break
    lock = asyncio.Lock()
    _OWNER_LOCKS[owner_id] = lock
    return lock


def _read_active_replacement_generation_created_ms(owner_id: str) -> int | None:
    """Return active Start-Fresh replacement generation (`generation >= 1`) created_at in ms."""
    from sqlalchemy import text

    from db.db_client import get_db_connection

    with get_db_connection() as conn:
        conn.execute(text("SET LOCAL statement_timeout='5000ms'"))
        conn.execute(text("SET LOCAL lock_timeout='3000ms'"))
        installed = conn.execute(
            text("SELECT to_regclass('public.account_generations') IS NOT NULL")
        ).scalar_one()
        if installed is not True:
            return None
        row = (
            conn.execute(
                text(
                    """SELECT generation,
                              FLOOR(EXTRACT(EPOCH FROM created_at) * 1000)::bigint AS created_ms
                       FROM public.account_generations
                       WHERE owner_id = :owner_id
                         AND retired_at IS NULL
                       LIMIT 1"""
                ),
                {"owner_id": owner_id},
            )
            .mappings()
            .first()
        )
        if not row or int(row["generation"] or 0) < 1 or row["created_ms"] is None:
            return None
        return int(row["created_ms"])


def _welcome_already_marked_in_claims(
    claims: Mapping[str, Any],
    *,
    replacement_created_ms: int | None = None,
) -> bool:
    marked_at = claims.get("hushhWelcomeMailAt")
    if not marked_at:
        return False
    if replacement_created_ms is None:
        return True
    try:
        marked_s = int(marked_at)
    except (TypeError, ValueError):
        return True
    replacement_created_s = max(1, int(replacement_created_ms) // 1000)
    return marked_s >= replacement_created_s


def _eligibility_failure_reason(
    user: Any,
    *,
    now_ms: int,
    max_window_ms: int,
    replacement_created_ms: int | None = None,
) -> str | None:
    if getattr(user, "disabled", False):
        return "account_disabled"
    claims = getattr(user, "custom_claims", None) or {}
    if _welcome_already_marked_in_claims(claims, replacement_created_ms=replacement_created_ms):
        return "not_first_sign_in"
    if replacement_created_ms is not None:
        if (
            replacement_created_ms <= 0
            or now_ms - replacement_created_ms > max_window_ms
            or replacement_created_ms - now_ms > _MAX_FUTURE_CLOCK_SKEW_MS
        ):
            return "not_first_sign_in"
        return None
    metadata = getattr(user, "user_metadata", None)
    created = getattr(metadata, "creation_timestamp", None)
    signed_in = getattr(metadata, "last_sign_in_timestamp", None)
    if not isinstance(created, (int, float)) or created <= 0:
        return "not_first_sign_in"
    created_ms = int(created)
    if now_ms - created_ms > max_window_ms or created_ms - now_ms > _MAX_FUTURE_CLOCK_SKEW_MS:
        return "not_first_sign_in"
    if signed_in is not None:
        if not isinstance(signed_in, (int, float)) or int(signed_in) - created_ms > max_window_ms:
            return "not_first_sign_in"
    return None


async def deliver_first_account_welcome(
    owner_id: str,
    *,
    app: Any,
    max_window_ms: int = _EXPLICIT_WELCOME_MAX_WINDOW_MS,
    legacy_notice_sender: Any | None = None,
    mutation_runner: Callable[..., Any] | None = None,
    set_welcome_claims_fn: Callable[[Any, str, dict[str, Any]], None] | None = None,
    now_ms_fn: Callable[[], int] | None = None,
    generation_created_ms_lookup: Callable[[str], int | None] | None = None,
) -> dict[str, str]:
    """Claim `welcome_marker` durably first, then deliver once per application owner."""
    from firebase_admin import auth as firebase_auth
    from starlette.concurrency import run_in_threadpool

    from hushh_mcp.services import account_firebase_mutations
    from hushh_mcp.services.account_generation_service import AccountGenerationRefused
    from hushh_mcp.services.one_owner_admission import firebase_uid_for_owner_read

    cleaned_owner = str(owner_id or "").strip()
    if not 1 <= len(cleaned_owner) <= 128:
        return {"status": "skipped", "reason": "not_first_sign_in"}

    effective_runner = mutation_runner or account_firebase_mutations.run
    effective_set_claims = set_welcome_claims_fn or account_firebase_mutations.set_welcome_claims
    uses_canonical_db_runner = effective_runner is _CANONICAL_DB_MUTATION_RUNNER
    replacement_created_ms: int | None = None

    if re.fullmatch(r"acct_[0-9a-f]{32}", cleaned_owner):
        identity_uid = await run_in_threadpool(firebase_uid_for_owner_read, cleaned_owner)
        if generation_created_ms_lookup is not None:
            replacement_created_ms = await run_in_threadpool(
                generation_created_ms_lookup, cleaned_owner
            )
        elif uses_canonical_db_runner:
            try:
                replacement_created_ms = await run_in_threadpool(
                    _read_active_replacement_generation_created_ms, cleaned_owner
                )
            except Exception:
                logger.warning("account_welcome.generation_lookup_failed")
                return {"status": "uncertain"}
    elif legacy_notice_sender is None and (
        os.getenv("ACCOUNT_GENERATION_ADMISSION_ENABLED", "").strip().lower() == "true"
    ):
        try:
            identity_uid = await run_in_threadpool(firebase_uid_for_owner_read, cleaned_owner)
        except Exception:
            if uses_canonical_db_runner:
                raise
            identity_uid = cleaned_owner
    else:
        identity_uid = cleaned_owner

    async with _owner_lock(cleaned_owner):
        user = await run_in_threadpool(firebase_auth.get_user, identity_uid, app=app)
        current_now_ms = (
            int(now_ms_fn())
            if now_ms_fn is not None
            else (
                int(time.time() * 1000)
                if legacy_notice_sender is None
                else int(
                    getattr(getattr(user, "user_metadata", None), "creation_timestamp", 0) or 0
                )
            )
        )
        ineligible = _eligibility_failure_reason(
            user,
            now_ms=current_now_ms,
            max_window_ms=max_window_ms,
            replacement_created_ms=replacement_created_ms,
        )
        if ineligible:
            return {"status": "skipped", "reason": ineligible}

        resolved_email, display_name = resolve_verified_welcome_recipient(user)
        if not resolved_email:
            return {"status": "skipped", "reason": "verified_email_required"}

        prepared_variants: dict[WelcomeVariant, str] | None = None
        prepared_token: str | None = None
        if legacy_notice_sender is None:
            lane = _resolve_lane()
            cfg = SupportEmailConfig.from_env()
            if cfg.delivery_mode != "test" and lane not in {"production", "uat"}:
                return {"status": "skipped", "reason": "lane_disabled"}
            try:
                prepared_variants, prepared_token = await run_in_threadpool(
                    get_signup_welcome_email_service().prepare_variant_deliveries,
                    to_email=resolved_email,
                    user_id=cleaned_owner,
                    display_name=display_name,
                    issued_at=max(1, current_now_ms // 1000),
                )
            except (SupportEmailNotConfiguredError, SupportEmailSendError):
                logger.error("account_welcome.prepare_failed")
                return {"status": "failed"}

        chosen_variant: WelcomeVariant = "welcome_option_a"

        def claim_welcome(target_uid: str) -> None:
            nonlocal chosen_variant
            current = firebase_auth.get_user(target_uid, app=app)
            if getattr(current, "disabled", False):
                raise account_firebase_mutations.FirebaseMutationRejected("account_disabled")
            current_claims = getattr(current, "custom_claims", None) or {}
            if _welcome_already_marked_in_claims(
                current_claims, replacement_created_ms=replacement_created_ms
            ):
                raise account_firebase_mutations.FirebaseMutationRejected("welcome_already_claimed")
            db_variant = account_firebase_mutations.current_welcome_variant()
            chosen_variant = (
                db_variant if db_variant is not None else _next_fallback_welcome_variant()
            )
            marked_at_s = max(1, current_now_ms // 1000)
            if replacement_created_ms is not None:
                marked_at_s = max(marked_at_s, max(1, replacement_created_ms // 1000))
            effective_set_claims(
                app,
                target_uid,
                {
                    **current_claims,
                    "hushhWelcomeMailAt": marked_at_s,
                    "hushhWelcomeVariant": "A" if chosen_variant == "welcome_option_a" else "B",
                },
            )

        try:
            await effective_runner(
                cleaned_owner,
                purpose="welcome_marker",
                authority_project=str(getattr(app, "project_id", "") or "hushh-pda"),
                operation=claim_welcome,
            )
        except (
            account_firebase_mutations.FirebaseMutationRejected,
            AccountGenerationRefused,
        ):
            return {"status": "skipped", "reason": "not_first_sign_in"}
        except account_firebase_mutations.FirebaseMutationTransportError:
            logger.warning("account_welcome.claim_uncertain")
            return {"status": "uncertain"}
        except Exception as exc:
            # A concurrent insert hitting `account_firebase_mutations_unsettled`
            # means another worker already claimed this identity's welcome send.
            if (
                "account_firebase_mutations_unsettled" in str(exc)
                or "UniqueViolation" in type(exc).__name__
            ):
                return {"status": "skipped", "reason": "not_first_sign_in"}
            logger.warning("account_welcome.claim_failed error_type=%s", type(exc).__name__)
            return {"status": "uncertain"}

        # Strict opt-in policy (#10554): Tier 2 one-time signup welcome NEVER
        # auto-enrolls marketing updates or Tier 3/4 reminders.
        try:
            if legacy_notice_sender is not None:
                await run_in_threadpool(
                    legacy_notice_sender.send_account_notice,
                    kind="welcome",
                    to_email=resolved_email,
                )
            else:
                if prepared_variants is None or prepared_token is None:
                    return {"status": "failed"}
                selected_raw = prepared_variants.get(chosen_variant)
                if not selected_raw:
                    return {"status": "failed"}
                await run_in_threadpool(
                    get_signup_welcome_email_service().send_prepared_raw,
                    encoded_raw=selected_raw,
                    access_token=prepared_token,
                )
        except SupportEmailDeliveryUncertainError:
            logger.warning("account_welcome.delivery_uncertain")
            return {"status": "uncertain"}
        except (SupportEmailNotConfiguredError, SupportEmailSendError):
            logger.error("account_welcome.delivery_failed")
            return {"status": "failed"}

        return {"status": "sent", "kind": "welcome", "variant": chosen_variant}
