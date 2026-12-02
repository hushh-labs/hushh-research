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
import html
import logging
import os
import re
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from datetime import datetime, timezone
from email.message import EmailMessage
from typing import Any

import requests
from requests.adapters import HTTPAdapter
from requests.exceptions import RequestException

from hushh_mcp.services import account_firebase_mutations as _afm_module
from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionLifecycleService,
    account_deletion_user_hash,
)
from hushh_mcp.services.plg_read_secrets import secret_in_use
from hushh_mcp.services.support_email_service import (
    SupportEmailConfig,
    SupportEmailDeliveryUncertainError,
    SupportEmailNotConfiguredError,
    SupportEmailSendError,
)

_CANONICAL_DB_MUTATION_RUNNER = _afm_module.run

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
    "SECRET_KEY",
    "VAULT_DATA_KEY",
    "VAULT_ENCRYPTION_KEY",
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


def build_welcome_unsubscribe_token(
    owner_id: str,
    *,
    issued_at: int | None = None,
) -> str:
    """Mint a lane/project-pinned, timestamp-fenced opt-out token for `owner_id`."""
    lane, secret = welcome_unsubscribe_authority()
    cleaned_owner = str(owner_id or "").strip()
    if not 1 <= len(cleaned_owner) <= 128:
        raise ValueError("Invalid application owner ID")
    stamp = int(time.time()) if issued_at is None else int(issued_at)
    if not 1 <= stamp <= 9_999_999_999:
        raise ValueError("Invalid unsubscribe timestamp")
    owner_hash = account_deletion_user_hash(cleaned_owner).removeprefix("sha256:")
    payload = f"{owner_hash}.{stamp}"
    signature = hmac.new(
        secret.encode("utf-8"),
        f"welcome-email-unsubscribe.{lane}.{payload}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return f"welcome.{payload}.{signature}"


def verify_welcome_unsubscribe_token(token: str) -> tuple[str, datetime]:
    """Validate token and return `(owner_hash_hex, issued_at_utc)`.

    Raises `PermissionError` when lane secret authority is unconfigured (503)
    and `ValueError` when the token format, timestamp, or HMAC is invalid (400).
    """
    lane, secret = welcome_unsubscribe_authority()
    cleaned = str(token or "").strip()
    if not re.fullmatch(r"welcome\.[0-9a-f]{64}\.[1-9][0-9]{0,9}\.[0-9a-f]{64}", cleaned):
        raise ValueError("Invalid unsubscribe link")
    _, owner_hash, stamp_text, signature = cleaned.split(".")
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
    return owner_hash, datetime.fromtimestamp(stamp, tz=timezone.utc)


async def unsubscribe_welcome_followups(token: str) -> dict[str, Any]:
    """Handle 1-click One-domain opt-out with owner hash + issued-at consent fence.

    Database or pool failures are intentionally never swallowed so callers
    surface `503` instead of a false-positive `200`.
    """
    from db.connection import get_pool

    owner_hash, issued_at = verify_welcome_unsubscribe_token(token)
    pool = await get_pool()
    async with pool.acquire(timeout=5) as conn, conn.transaction():
        row = await conn.fetchrow(
            "SELECT user_id FROM one_marketing_preferences WHERE user_hash=$1",
            f"sha256:{owner_hash}",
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
        changed = await conn.fetchrow(
            """UPDATE one_marketing_preferences
               SET enabled=FALSE, revision=revision+1, chosen_at=NOW(), surface='email_link'
               WHERE user_id=$1 AND enabled AND consent_at <= $2
               RETURNING revision""",
            uid,
            issued_at,
            timeout=5,
        )
    return {"version": 1, "unsubscribed": True, "revoked": changed is not None}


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
    mark_url = html.escape(f"{one_origin}/brand/hushh-mark.png", quote=True)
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
                    <img src="{mark_url}" alt="Hussh One" width="28" height="28" style="display:inline-block;vertical-align:middle;border:0;border-radius:7px;" />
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
        delivery_mode: str | None = None,
        test_to_email: str | None = None,
    ) -> EmailMessage:
        recipient = str(to_email or "").strip()
        if not recipient or "@" not in recipient:
            raise ValueError("A verified recipient email is required")

        try:
            lane, _ = welcome_unsubscribe_authority()
            one_origin = resolve_one_public_origin(lane)
            unsub_token = build_welcome_unsubscribe_token(user_id, issued_at=issued_at)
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
            subject = "[TEST] Welcome to Hussh One — your private AI workspace is ready"
        else:
            if lane not in {"production", "uat"}:
                raise SupportEmailNotConfiguredError(
                    "Live welcome email delivery is restricted to UAT and Production."
                )
            envelope_to = recipient
            subject = "Welcome to Hussh One — your private AI workspace is ready"

        unsubscribe_url = f"{one_origin}/email/unsubscribe/{unsub_token}"

        msg = EmailMessage()
        msg["To"] = envelope_to
        msg["From"] = f"Hussh One <{_ONE_SENDER_EMAIL}>"
        msg["Reply-To"] = _ONE_SENDER_EMAIL
        msg["Subject"] = subject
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

    def prepare_delivery(
        self,
        *,
        to_email: str,
        user_id: str,
        display_name: str | None = None,
        issued_at: int | None = None,
    ) -> tuple[str, str]:
        """Validate secret/lane/sender configuration and return `(encoded_raw, access_token)`."""
        email_message = self.build_message(
            to_email=to_email,
            user_id=user_id,
            display_name=display_name,
            issued_at=issued_at,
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
    ) -> str:
        encoded, access_token = self.prepare_delivery(
            to_email=to_email,
            user_id=user_id,
            display_name=display_name,
            issued_at=issued_at,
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


def _has_prior_welcome_claim_in_db(owner_id: str) -> bool:
    """Check durable Postgres `account_firebase_mutations` receipt under advisory lock."""
    from sqlalchemy import text

    from db.db_client import get_db_connection

    owner_hash = account_deletion_user_hash(owner_id)
    with get_db_connection() as conn:
        conn.execute(text("SET LOCAL statement_timeout='3000ms'"))
        conn.execute(text("SET LOCAL lock_timeout='2000ms'"))
        installed = conn.execute(
            text("SELECT to_regclass('public.account_firebase_mutations') IS NOT NULL")
        ).scalar_one()
        if installed is not True:
            return False
        conn.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:owner,449))"),
            {"owner": owner_hash},
        )
        return bool(
            conn.execute(
                text(
                    "SELECT EXISTS("
                    "SELECT 1 FROM public.account_firebase_mutations "
                    "WHERE owner_hash=:owner AND purpose='welcome_marker' "
                    "AND state IN ('dispatched','succeeded','uncertain')"
                    ")"
                ),
                {"owner": owner_hash},
            ).scalar_one()
        )


def _eligibility_failure_reason(user: Any, *, now_ms: int, max_window_ms: int) -> str | None:
    if getattr(user, "disabled", False):
        return "account_disabled"
    claims = getattr(user, "custom_claims", None) or {}
    if claims.get("hushhWelcomeMailAt"):
        return "not_first_sign_in"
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

    if re.fullmatch(r"acct_[0-9a-f]{32}", cleaned_owner):
        identity_uid = await run_in_threadpool(firebase_uid_for_owner_read, cleaned_owner)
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
            user, now_ms=current_now_ms, max_window_ms=max_window_ms
        )
        if ineligible:
            return {"status": "skipped", "reason": ineligible}

        resolved_email, display_name = resolve_verified_welcome_recipient(user)
        if not resolved_email:
            return {"status": "skipped", "reason": "verified_email_required"}

        prepared_raw: str | None = None
        prepared_token: str | None = None
        if legacy_notice_sender is None:
            lane = _resolve_lane()
            cfg = SupportEmailConfig.from_env()
            if cfg.delivery_mode != "test" and lane not in {"production", "uat"}:
                return {"status": "skipped", "reason": "lane_disabled"}
            try:
                prepared_raw, prepared_token = await run_in_threadpool(
                    get_signup_welcome_email_service().prepare_delivery,
                    to_email=resolved_email,
                    user_id=cleaned_owner,
                    display_name=display_name,
                    issued_at=max(1, current_now_ms // 1000),
                )
            except (SupportEmailNotConfiguredError, SupportEmailSendError):
                logger.error("account_welcome.prepare_failed")
                return {"status": "failed"}

        if uses_canonical_db_runner:
            if await run_in_threadpool(_has_prior_welcome_claim_in_db, cleaned_owner):
                return {"status": "skipped", "reason": "not_first_sign_in"}

        def claim_welcome(target_uid: str) -> None:
            current = firebase_auth.get_user(target_uid, app=app)
            if getattr(current, "disabled", False):
                raise account_firebase_mutations.FirebaseMutationRejected("account_disabled")
            current_claims = getattr(current, "custom_claims", None) or {}
            if current_claims.get("hushhWelcomeMailAt"):
                raise account_firebase_mutations.FirebaseMutationRejected("welcome_already_claimed")
            effective_set_claims(
                app,
                target_uid,
                {
                    **current_claims,
                    "hushhWelcomeMailAt": max(1, current_now_ms // 1000),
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

        try:
            if legacy_notice_sender is not None:
                await run_in_threadpool(
                    legacy_notice_sender.send_account_notice,
                    kind="welcome",
                    to_email=resolved_email,
                )
            else:
                if prepared_raw is None or prepared_token is None:
                    return {"status": "failed"}
                await run_in_threadpool(
                    get_signup_welcome_email_service().send_prepared_raw,
                    encoded_raw=prepared_raw,
                    access_token=prepared_token,
                )
        except SupportEmailDeliveryUncertainError:
            logger.warning("account_welcome.delivery_uncertain")
            return {"status": "uncertain"}
        except (SupportEmailNotConfiguredError, SupportEmailSendError):
            logger.error("account_welcome.delivery_failed")
            return {"status": "failed"}

        return {"status": "sent", "kind": "welcome"}
