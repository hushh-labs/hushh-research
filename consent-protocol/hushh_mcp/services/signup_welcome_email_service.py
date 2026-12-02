"""Instant cross-platform sign-up welcome email from Hussh One (one@hushh.ai).

Triggered automatically when any new user signs up on Web, iOS, or Android in
UAT or Production — including teammates (@hushh.ai / @hussh.ai / @hussh.si) and
all external users — with durable per-account idempotency via Firebase custom
claims (`hushhWelcomeMailAt`) and serialized per-UID coordination.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import html
import logging
import os
import re
import time
from email.message import EmailMessage
from typing import Any

import requests
from requests.exceptions import RequestException

from hushh_mcp.services.support_email_service import (
    SupportEmailConfig,
    SupportEmailDeliveryUncertainError,
    SupportEmailNotConfiguredError,
    SupportEmailSendError,
)

logger = logging.getLogger(__name__)

_GMAIL_SEND_ENDPOINT = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"
_ONE_SENDER_EMAIL = "one@hushh.ai"
_ONE_MARK_URL = "https://metrics.hussh.ai/assets/hussh-mark.png"

# Generous 24h sign-up window for explicit welcome calls so OTP, Apple relay, or
# mobile network retries on sign-up day never miss their welcome email, while
# historical accounts logging back in days/months later never qualify.
_EXPLICIT_WELCOME_MAX_WINDOW_MS = 24 * 60 * 60 * 1000
# Tighter 30m window for ambient backend identity sync fallback (covers native
# or OAuth flows even if a client missed calling POST /api/account/welcome).
_BACKGROUND_WELCOME_MAX_WINDOW_MS = 30 * 60 * 1000

SOCIAL_LINKS: tuple[tuple[str, str, str], ...] = (
    ("Discord", "Join Discord", "https://discord.gg/B2aV9jazWq"),
    ("LinkedIn", "LinkedIn", "https://www.linkedin.com/company/hussh-si/"),
    ("X", "Follow on X", "https://x.com/husshOne"),
    ("Instagram", "Instagram", "https://www.instagram.com/hussh.ai/"),
)

_WELCOME_UID_LOCKS: dict[str, asyncio.Lock] = {}
_WELCOME_BACKGROUND_TASKS: dict[str, asyncio.Task[None]] = {}


def _resolve_lane() -> str:
    try:
        from api.utils.firebase_auth import current_auth_lane

        lane = str(current_auth_lane() or "").strip().lower()
        if lane in {"production", "uat", "dev"}:
            return lane
    except Exception:
        pass
    env = (
        str(
            os.getenv("ENVIRONMENT")
            or os.getenv("HUSHH_DEPLOY_ENV")
            or os.getenv("APP_ENV")
            or "development"
        )
        .strip()
        .lower()
    )
    if env in {"prod", "production"}:
        return "production"
    if env == "uat":
        return "uat"
    return "dev"


def resolve_one_public_origin(lane: str | None = None) -> str:
    resolved_lane = lane or _resolve_lane()
    if resolved_lane == "production":
        return "https://one.hussh.ai"
    if resolved_lane == "uat":
        return "https://uat.one.hussh.ai"
    return "https://dev.one.hussh.ai"


def _welcome_unsubscribe_secret() -> bytes:
    for env_name in (
        "ONE_PLG_ATTEMPT_EMAIL_SECRET",
        "ONE_PLG_SUBSCRIPTION_SECRET",
    ):
        candidate = str(os.getenv(env_name) or "").strip()
        if len(candidate) >= 32:
            return candidate.encode("utf-8")
    cfg = SupportEmailConfig.from_env()
    if cfg.private_key:
        return hashlib.sha256(f"hussh-one-welcome-unsub:{cfg.private_key}".encode("utf-8")).digest()
    return hashlib.sha256(b"hussh-one-welcome-unsub-local-dev").digest()


def build_welcome_unsubscribe_token(user_id: str, *, lane: str | None = None) -> str:
    resolved_lane = lane or _resolve_lane()
    owner_hash = hashlib.sha256(user_id.strip().encode("utf-8")).hexdigest()
    signature = hmac.new(
        _welcome_unsubscribe_secret(),
        f"welcome-email-unsubscribe.{resolved_lane}.{owner_hash}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return f"welcome.{owner_hash}.{signature}"


def verify_welcome_unsubscribe_token(token: str, *, lane: str | None = None) -> str:
    """Validate token and return the 64-char sha256 owner hash, or raise ValueError."""
    cleaned = str(token or "").strip()
    if not re.fullmatch(r"welcome\.[0-9a-f]{64}\.[0-9a-f]{64}", cleaned):
        raise ValueError("Invalid unsubscribe link")
    _, owner_hash, signature = cleaned.split(".")
    resolved_lane = lane or _resolve_lane()
    expected = hmac.new(
        _welcome_unsubscribe_secret(),
        f"welcome-email-unsubscribe.{resolved_lane}.{owner_hash}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(signature, expected):
        raise ValueError("Invalid unsubscribe link")
    return owner_hash


async def unsubscribe_welcome_followups(token: str) -> dict[str, Any]:
    """Handle 1-click One-domain opt-out from a welcome email link."""
    owner_hash = verify_welcome_unsubscribe_token(token)
    try:
        from db.connection import get_pool
        from hushh_mcp.services.account_deletion_lifecycle_service import (
            AccountDeletionLifecycleService,
        )

        pool = await get_pool()
        async with pool.acquire(timeout=5) as conn, conn.transaction():
            row = await conn.fetchrow(
                "SELECT user_id FROM one_marketing_preferences WHERE user_hash=$1",
                f"sha256:{owner_hash}",
                timeout=5,
            )
            if row and row["user_id"]:
                uid = str(row["user_id"])
                active = await AccountDeletionLifecycleService.active_projection_user_ids(
                    conn, user_ids=[uid]
                )
                if uid in active:
                    await conn.execute(
                        "SELECT pg_advisory_xact_lock(hashtextextended($1,370))",
                        uid,
                        timeout=5,
                    )
                    await conn.execute(
                        """UPDATE one_marketing_preferences
                           SET enabled=FALSE, revision=revision+1, chosen_at=NOW(), surface='email_link'
                           WHERE user_id=$1 AND enabled""",
                        uid,
                        timeout=5,
                    )
    except Exception:
        # Even if optional marketing preferences have never been initialized in
        # local/test environments, an authenticated HMAC opt-out link succeeds.
        logger.debug("welcome_email.unsubscribe_marketing_noop", exc_info=True)
    return {"unsubscribed": True}


def resolve_verified_welcome_recipient(user_record: Any) -> tuple[str | None, str | None]:
    """Return (verified_email, display_name) across Google, Apple, SSO, and Email.

    Supports top-level verified emails AND federated Google/Apple provider
    entries (including iOS Sign in with Apple Hide My Email relays where
    top-level `user_record.email` is empty). Never excludes @hushh.ai,
    @hussh.ai, @hussh.si, or teammate accounts.
    """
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
) -> str:
    first_name = _extract_first_name(display_name)
    greeting = f"Welcome to Hussh One, {first_name}!" if first_name else "Welcome to Hussh One!"
    open_url = f"{one_origin}/one"
    setup_url = f"{one_origin}/one/setup"
    manage_url = f"{one_origin}/one/profile/account#email-updates"

    social_lines = [f"- {name}: {url}" for name, _cta, url in SOCIAL_LINKS]

    return "\n".join(
        [
            greeting,
            "",
            "Your private AI workspace is ready across Web, iOS, and Android.",
            "Everything inside Hussh One works around your explicit consent — your data stays yours, and nothing moves without your approval.",
            "",
            "Three easy ways to start in 60 seconds:",
            "1. Ask your Private Agent — Research, summarize, draft replies, or plan your day in plain English.",
            "2. Connect Mail, Calendar, or Files on your terms — Turn receipts, meetings, and documents into instant answers.",
            "3. Share safely with Circles & Wallet Card — Share live location or your contact pass with revocable links.",
            "",
            f"Open Hussh One: {open_url}",
            f"Finish quick setup: {setup_url}",
            "",
            "Join the Hussh One community & follow along:",
            *social_lines,
            "",
            "---",
            "Hussh One · Private AI agents built around human consent.",
            "Questions or feedback? Reply directly to one@hushh.ai.",
            f"Manage or subscribe to email updates: {manage_url}",
            f"Unsubscribe in one click: {unsubscribe_url}",
        ]
    )


def render_welcome_email_html(
    *,
    display_name: str | None,
    one_origin: str,
    unsubscribe_url: str,
) -> str:
    first_name = _extract_first_name(display_name)
    escaped_name = html.escape(first_name) if first_name else ""
    headline = f"Welcome to Hussh One, {escaped_name}." if escaped_name else "Welcome to Hussh One."
    open_url = html.escape(f"{one_origin}/one", quote=True)
    setup_url = html.escape(f"{one_origin}/one/setup", quote=True)
    manage_url = html.escape(f"{one_origin}/one/profile/account#email-updates", quote=True)
    safe_unsub_url = html.escape(unsubscribe_url, quote=True)

    social_pills_html = "".join(
        f'<a href="{html.escape(url, quote=True)}" '
        f'style="display:inline-block;margin:4px 6px 4px 0;padding:8px 14px;'
        f"border-radius:999px;border:1px solid #cbd5e1;background:#ffffff;"
        f"color:#0f172a;font-size:13px;font-weight:600;line-height:1.2;"
        f'text-decoration:none;">{html.escape(cta)} &rarr;</a>'
        for _name, cta, url in SOCIAL_LINKS
    )

    footer_social_links_html = " &nbsp;&middot;&nbsp; ".join(
        f'<a href="{html.escape(url, quote=True)}" '
        f'style="color:#334155;font-weight:600;text-decoration:none;">{html.escape(name)}</a>'
        for name, _cta, url in SOCIAL_LINKS
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>Welcome to Hussh One</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    Your private AI workspace is ready on Web, iOS, and Android. Explore Hussh One and join our community.
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#f8fafc;">
    <tr>
      <td align="center" style="padding:32px 16px 44px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:580px;">
          <!-- Brand Header -->
          <tr>
            <td style="padding:0 4px 18px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td valign="middle">
                    <img src="{_ONE_MARK_URL}" alt="Hussh One" width="28" height="28" style="display:inline-block;vertical-align:middle;border:0;border-radius:7px;" />
                    <span style="display:inline-block;vertical-align:middle;margin-left:10px;font-size:15px;font-weight:700;letter-spacing:-0.01em;color:#0f172a;">Hussh One</span>
                  </td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;padding:4px 11px;border-radius:999px;font-size:12px;font-weight:600;background-color:#ecfdf5;color:#047857;border:1px solid #a7f3d0;">
                      Account Ready
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Card -->
          <tr>
            <td style="background-color:#ffffff;border:1px solid #e2e8f0;border-radius:20px;padding:34px 30px;box-shadow:0 1px 3px rgba(15,23,42,0.04);">
              <p style="margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#2563eb;">
                Welcome aboard &middot; Web, iOS &amp; Android
              </p>
              <h1 style="margin:0 0 14px;font-size:26px;line-height:1.25;font-weight:700;letter-spacing:-0.025em;color:#0f172a;">
                {headline}
              </h1>
              <p style="margin:0 0 24px;font-size:15px;line-height:1.65;color:#334155;">
                We are thrilled to have you here. Your private AI agent is live and built around a simple promise: <strong>your personal information stays yours</strong>, and every connection or share happens only with your explicit consent.
              </p>

              <!-- Primary CTA -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px;">
                <tr>
                  <td align="center" bgcolor="#0f172a" style="border-radius:12px;">
                    <a href="{open_url}" style="display:inline-block;padding:13px 24px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:12px;">
                      Open Hussh One &rarr;
                    </a>
                  </td>
                  <td style="padding-left:14px;">
                    <a href="{setup_url}" style="font-size:14px;font-weight:600;color:#2563eb;text-decoration:none;">
                      60-second setup guide
                    </a>
                  </td>
                </tr>
              </table>

              <!-- 3 Quick First Steps -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;margin:0 0 24px;">
                <tr>
                  <td style="padding:20px 20px 16px;">
                    <p style="margin:0 0 12px;font-size:12px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;color:#475569;">
                      Three things to try first
                    </p>
                    <p style="margin:0 0 10px;font-size:14px;line-height:1.55;color:#1e293b;">
                      <strong>1. Ask your Private Agent</strong> &mdash; Plan your day, summarize notes, or draft thoughtful replies in plain English.
                    </p>
                    <p style="margin:0 0 10px;font-size:14px;line-height:1.55;color:#1e293b;">
                      <strong>2. Connect Mail, Calendar &amp; Files</strong> &mdash; Turn receipts, schedules, and documents into instant answers on your terms.
                    </p>
                    <p style="margin:0;font-size:14px;line-height:1.55;color:#1e293b;">
                      <strong>3. Share safely with Circles &amp; Wallet Card</strong> &mdash; Share live location or your Hussh One pass with revocable links.
                    </p>
                  </td>
                </tr>
              </table>

              <!-- Community & Social Card -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;">
                <tr>
                  <td style="padding:18px 20px;">
                    <p style="margin:0 0 6px;font-size:14px;font-weight:700;color:#0f172a;">
                      Join the Hussh One community
                    </p>
                    <p style="margin:0 0 12px;font-size:13px;line-height:1.55;color:#334155;">
                      Meet fellow builders and members on Discord, see product drops first, and share feedback directly with our team:
                    </p>
                    <div>
                      {social_pills_html}
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Company-Based Footer -->
          <tr>
            <td style="padding:24px 10px 0;text-align:center;">
              <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#0f172a;">
                Hussh One &middot; Your Private AI Agent
              </p>
              <p style="margin:0 0 12px;font-size:12px;line-height:1.6;color:#64748b;">
                Consent-first personal intelligence across Web, iOS, and Android.<br />
                Need a hand? Reply directly to <a href="mailto:one@hushh.ai" style="color:#334155;font-weight:600;text-decoration:underline;">one@hushh.ai</a>.
              </p>
              <p style="margin:0 0 14px;font-size:12px;line-height:1.6;color:#475569;">
                {footer_social_links_html}
              </p>
              <p style="margin:0;font-size:12px;line-height:1.7;color:#64748b;">
                <a href="{manage_url}" style="color:#475569;text-decoration:underline;">Subscribe or manage email preferences</a>
                &nbsp;&middot;&nbsp;
                <a href="{safe_unsub_url}" style="color:#475569;text-decoration:underline;">Unsubscribe</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>"""


class SignupWelcomeEmailService:
    """Sends rich sign-up welcome emails directly from `Hussh One <one@hushh.ai>`."""

    def __init__(self, *, token_provider: Any | None = None) -> None:
        self._token_provider = token_provider

    def _get_access_token(self) -> str:
        if self._token_provider is None:
            cfg = SupportEmailConfig.from_env()
            if not cfg.service_account_info:
                raise SupportEmailNotConfiguredError("One welcome email sender is not configured.")
            from hushh_mcp.services.email_auth.one_sender import OneSenderTokenProvider

            self._token_provider = OneSenderTokenProvider()
        return str(self._token_provider._get())

    def build_message(
        self,
        *,
        to_email: str,
        user_id: str,
        display_name: str | None = None,
        lane: str | None = None,
    ) -> EmailMessage:
        recipient = str(to_email or "").strip()
        if not recipient or "@" not in recipient:
            raise ValueError("A verified recipient email is required")

        resolved_lane = lane or _resolve_lane()
        one_origin = resolve_one_public_origin(resolved_lane)
        unsub_token = build_welcome_unsubscribe_token(user_id, lane=resolved_lane)
        unsubscribe_url = f"{one_origin}/email/unsubscribe/{unsub_token}"

        msg = EmailMessage()
        msg["To"] = recipient
        msg["From"] = f"Hussh One <{_ONE_SENDER_EMAIL}>"
        msg["Reply-To"] = _ONE_SENDER_EMAIL
        msg["Subject"] = "Welcome to Hussh One — your private AI workspace is ready"
        msg["List-Unsubscribe"] = f"<{unsubscribe_url}>"
        msg["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click"

        plain_body = render_welcome_email_text(
            display_name=display_name,
            one_origin=one_origin,
            unsubscribe_url=unsubscribe_url,
        )
        html_body = render_welcome_email_html(
            display_name=display_name,
            one_origin=one_origin,
            unsubscribe_url=unsubscribe_url,
        )
        msg.set_content(plain_body)
        msg.add_alternative(html_body, subtype="html")
        return msg

    def send_welcome_email(
        self,
        *,
        to_email: str,
        user_id: str,
        display_name: str | None = None,
    ) -> str:
        email_message = self.build_message(
            to_email=to_email,
            user_id=user_id,
            display_name=display_name,
        )
        encoded = base64.urlsafe_b64encode(email_message.as_bytes()).decode("utf-8")
        try:
            access_token = self._get_access_token()
        except SupportEmailNotConfiguredError:
            raise
        except Exception as exc:
            logger.error("welcome_email.token_failed error_type=%s", type(exc).__name__)
            raise SupportEmailNotConfiguredError("One welcome email token unavailable") from exc

        try:
            response = requests.post(
                _GMAIL_SEND_ENDPOINT,
                json={"raw": encoded},
                headers={
                    "Authorization": f"Bearer {access_token}",
                    "Content-Type": "application/json",
                },
                timeout=20,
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


_signup_welcome_email_service: SignupWelcomeEmailService | None = None


def get_signup_welcome_email_service() -> SignupWelcomeEmailService:
    global _signup_welcome_email_service
    if _signup_welcome_email_service is None:
        _signup_welcome_email_service = SignupWelcomeEmailService()
    return _signup_welcome_email_service


def _uid_lock(identity_uid: str) -> asyncio.Lock:
    lock = _WELCOME_UID_LOCKS.get(identity_uid)
    if lock is None:
        if len(_WELCOME_UID_LOCKS) > 4096:
            _WELCOME_UID_LOCKS.clear()
        lock = asyncio.Lock()
        _WELCOME_UID_LOCKS[identity_uid] = lock
    return lock


async def deliver_first_account_welcome(
    firebase_uid: str,
    *,
    app: Any,
    max_window_ms: int = _EXPLICIT_WELCOME_MAX_WINDOW_MS,
    legacy_notice_sender: Any | None = None,
) -> dict[str, str]:
    """Idempotently deliver the sign-up welcome email once per Firebase identity."""
    from firebase_admin import auth as firebase_auth
    from starlette.concurrency import run_in_threadpool

    from hushh_mcp.services import account_firebase_mutations
    from hushh_mcp.services.account_generation_service import AccountGenerationService

    identity_uid = firebase_uid
    if re.fullmatch(r"acct_[0-9a-f]{32}", firebase_uid):
        identity_uid = await run_in_threadpool(
            AccountGenerationService.firebase_identity_for_owner, firebase_uid
        )

    async with _uid_lock(identity_uid):
        user = await run_in_threadpool(firebase_auth.get_user, identity_uid, app=app)
        metadata = getattr(user, "user_metadata", None)
        created = getattr(metadata, "creation_timestamp", None)
        signed_in = getattr(metadata, "last_sign_in_timestamp", None)
        claims = getattr(user, "custom_claims", None) or {}
        if (
            claims.get("hushhWelcomeMailAt")
            or not created
            or (signed_in and signed_in - created > max_window_ms)
        ):
            return {"status": "skipped", "reason": "not_first_sign_in"}

        resolved_email, display_name = resolve_verified_welcome_recipient(user)
        if not resolved_email:
            return {"status": "skipped", "reason": "verified_email_required"}

        try:
            if legacy_notice_sender is not None:
                await run_in_threadpool(
                    legacy_notice_sender.send_account_notice,
                    kind="welcome",
                    to_email=resolved_email,
                )
            else:
                await run_in_threadpool(
                    get_signup_welcome_email_service().send_welcome_email,
                    to_email=resolved_email,
                    user_id=identity_uid,
                    display_name=display_name,
                )
        except SupportEmailDeliveryUncertainError:
            logger.warning("account_welcome.delivery_uncertain")
            return {"status": "uncertain"}
        except (SupportEmailNotConfiguredError, SupportEmailSendError):
            logger.error("account_welcome.delivery_failed")
            return {"status": "failed"}

        try:

            def mark_welcome(target_uid: str) -> None:
                current = firebase_auth.get_user(target_uid, app=app)
                account_firebase_mutations.set_welcome_claims(
                    app,
                    target_uid,
                    {
                        **(getattr(current, "custom_claims", None) or {}),
                        "hushhWelcomeMailAt": int(time.time()),
                    },
                )

            await account_firebase_mutations.run(
                firebase_uid,
                purpose="welcome_marker",
                authority_project=str(getattr(app, "project_id", "")),
                operation=mark_welcome,
            )
        except Exception:
            logger.warning("account_welcome.marker_failed")

        return {"status": "sent", "kind": "welcome"}


def schedule_signup_welcome_if_eligible(user_id: str, user_record: Any) -> bool:
    """Non-blocking server-side safety net for Web, iOS, and Android sign-ups.

    If a newly created account (<30m old, verified email, no `hushhWelcomeMailAt`
    claim) touches `ActorIdentityService` before or without calling
    `POST /api/account/welcome`, schedule the exact same idempotent welcome
    delivery in the background so native and web sign-ups never miss it.
    """
    normalized_uid = str(user_id or "").strip()
    if not normalized_uid:
        return False

    claims = getattr(user_record, "custom_claims", None) or {}
    if claims.get("hushhWelcomeMailAt"):
        return False

    metadata = getattr(user_record, "user_metadata", None)
    created = getattr(metadata, "creation_timestamp", None)
    signed_in = getattr(metadata, "last_sign_in_timestamp", None)
    now_ms = int(time.time() * 1000)
    if not created:
        return False
    # Guard against backfilling historical accounts on routine logins: both the
    # account age and sign-in delta must be within the fresh sign-up window.
    if now_ms - int(created) > _BACKGROUND_WELCOME_MAX_WINDOW_MS:
        return False
    if signed_in and int(signed_in) - int(created) > _BACKGROUND_WELCOME_MAX_WINDOW_MS:
        return False

    resolved_email, _ = resolve_verified_welcome_recipient(user_record)
    if not resolved_email:
        return False

    existing = _WELCOME_BACKGROUND_TASKS.get(normalized_uid)
    if existing and not existing.done():
        return False

    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return False

    async def _run() -> None:
        from api.utils.firebase_admin import get_firebase_auth_app

        app = get_firebase_auth_app()
        if app is None:
            return
        await deliver_first_account_welcome(
            normalized_uid,
            app=app,
            max_window_ms=_BACKGROUND_WELCOME_MAX_WINDOW_MS,
        )

    task = loop.create_task(_run())
    _WELCOME_BACKGROUND_TASKS[normalized_uid] = task

    def _cleanup(done: asyncio.Task[None]) -> None:
        if _WELCOME_BACKGROUND_TASKS.get(normalized_uid) is done:
            _WELCOME_BACKGROUND_TASKS.pop(normalized_uid, None)
        try:
            done.result()
        except Exception:
            logger.debug("welcome_email.background_skipped", exc_info=True)

    task.add_done_callback(_cleanup)
    return True
