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
    greeting = f"We're glad you're here, {first_name}." if first_name else "We're glad you're here."
    open_url = f"{one_origin}/one"
    mail_url = f"{one_origin}/one/email"
    calendar_url = f"{one_origin}/one/calendar"
    finance_url = f"{one_origin}/one/kai"
    location_url = f"{one_origin}/one/location"
    privacy_url = f"{one_origin}/privacy"
    manage_url = f"{one_origin}/one/profile/account#email-updates"

    social_lines = [f"- {name}: {url}" for name, _cta, url in SOCIAL_LINKS]

    return "\n".join(
        [
            "Hussh",
            "",
            greeting,
            "Welcome to One, your private Agent for everyday life.",
            "",
            f"Open One: {open_url}",
            "",
            "A GOOD PLACE TO START",
            f"- Mail (Draft a reply): {mail_url}",
            f"- Calendar (Plan your week): {calendar_url}",
            f"- Finance (Review spending): {finance_url}",
            f"- Location (Share safely): {location_url}",
            "",
            "Join our Discord community & follow Hussh:",
            *social_lines,
            "",
            "---",
            f"Privacy: {privacy_url}",
            f"Manage emails: {manage_url}",
            f"Unsubscribe: {unsubscribe_url}",
            "Hussh One · Hushh Technologies Inc. · Reply to one@hushh.ai",
        ]
    )


def render_welcome_email_html(
    *,
    display_name: str | None,
    one_origin: str,
    unsubscribe_url: str,
) -> str:
    del display_name  # Visual layout intentionally keeps the crisp brand hero verbatim.
    mark_url = html.escape(f"{one_origin}/brand/hushh-mark.png", quote=True)
    spark_url = html.escape(f"{one_origin}/brand/welcome/spark.png", quote=True)
    hero_url = html.escape(f"{one_origin}/brand/welcome/hero.png", quote=True)
    icon_mail_url = html.escape(f"{one_origin}/brand/welcome/icon-mail.png", quote=True)
    icon_calendar_url = html.escape(f"{one_origin}/brand/welcome/icon-calendar.png", quote=True)
    icon_finance_url = html.escape(f"{one_origin}/brand/welcome/icon-finance.png", quote=True)
    icon_location_url = html.escape(f"{one_origin}/brand/welcome/icon-location.png", quote=True)
    icon_discord_url = html.escape(f"{one_origin}/brand/welcome/icon-discord.png", quote=True)
    icon_x_url = html.escape(f"{one_origin}/brand/welcome/icon-x.png", quote=True)
    icon_linkedin_url = html.escape(f"{one_origin}/brand/welcome/icon-linkedin.png", quote=True)
    icon_instagram_url = html.escape(f"{one_origin}/brand/welcome/icon-instagram.png", quote=True)

    open_url = html.escape(f"{one_origin}/one", quote=True)
    mail_url = html.escape(f"{one_origin}/one/email", quote=True)
    calendar_url = html.escape(f"{one_origin}/one/calendar", quote=True)
    finance_url = html.escape(f"{one_origin}/one/kai", quote=True)
    location_url = html.escape(f"{one_origin}/one/location", quote=True)
    privacy_url = html.escape(f"{one_origin}/privacy", quote=True)
    manage_url = html.escape(f"{one_origin}/one/profile/account#email-updates", quote=True)
    safe_unsub_url = html.escape(unsubscribe_url, quote=True)

    social_map = {name: url for name, _cta, url in SOCIAL_LINKS}
    discord_url = html.escape(social_map["Discord"], quote=True)
    x_url = html.escape(social_map["X"], quote=True)
    linkedin_url = html.escape(social_map["LinkedIn"], quote=True)
    instagram_url = html.escape(social_map["Instagram"], quote=True)

    feature_cards: tuple[tuple[str, str, str, str], ...] = (
        ("Mail", "Draft a reply", mail_url, icon_mail_url),
        ("Calendar", "Plan your week", calendar_url, icon_calendar_url),
        ("Finance", "Review spending", finance_url, icon_finance_url),
        ("Location", "Share safely", location_url, icon_location_url),
    )

    feature_cells_html = "".join(
        f'<td class="feature-col" width="25%" valign="top" style="padding:0 5px;">'
        f'<a href="{url}" style="display:block;text-decoration:none;background-color:#ffffff;'
        f"background-image:linear-gradient(180deg,#ffffff 0%,#f8faff 100%);"
        f"border:1px solid #e7eef9;border-radius:16px;padding:13px 6px 12px;text-align:center;"
        f'box-shadow:0 8px 20px rgba(30,64,175,0.06);">'
        f'<img src="{icon_url}" alt="{html.escape(title)}" width="32" height="32" '
        f'style="display:block;margin:0 auto 8px;border:0;" />'
        f'<div style="font-size:13.5px;font-weight:700;line-height:1.25;letter-spacing:-0.01em;'
        f'color:#16181f;margin:0 0 2px;">{html.escape(title)}</div>'
        f'<div style="font-size:11.5px;font-weight:500;line-height:1.3;color:#667085;margin:0;">'
        f"{html.escape(subtitle)}</div>"
        f"</a>"
        f"</td>"
        for title, subtitle, url, icon_url in feature_cards
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="x-apple-disable-message-reformatting" />
  <title>Welcome to Hussh One</title>
  <style>
    @media only screen and (max-width: 560px) {{
      .card-shell {{ border-radius: 22px !important; }}
      .hero-heading {{ font-size: 36px !important; line-height: 1.08 !important; }}
      .feature-grid {{ display: block !important; width: 100% !important; }}
      .feature-grid tr {{ display: block !important; font-size: 0 !important; }}
      .feature-col {{ display: inline-block !important; width: 50% !important; box-sizing: border-box !important; padding: 5px !important; vertical-align: top !important; }}
    }}
  </style>
</head>
<body style="margin:0;padding:0;background-color:#eaf1fe;background-image:linear-gradient(180deg,#e7effe 0%,#edf3fe 100%);color:#16181f;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Display','Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    We're glad you're here. Welcome to One, your private Agent for everyday life.
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#eaf1fe;background-image:linear-gradient(180deg,#e7effe 0%,#edf3fe 100%);">
    <tr>
      <td align="center" style="padding:28px 14px 36px;">
        <table role="presentation" class="card-shell" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px;background-color:#eff3fe;background-image:linear-gradient(180deg,#eef2fe 0%,#eff4fe 32%,#f8faff 64%,#f2f5fc 100%);border:1px solid #ffffff;border-radius:28px;box-shadow:0 22px 58px rgba(37,99,235,0.16),0 4px 18px rgba(15,23,42,0.04);overflow:hidden;">
          <!-- Top-Left Brand Lockup -->
          <tr>
            <td align="left" style="padding:26px 32px 2px;">
              <a href="{open_url}" style="text-decoration:none;color:#14171f;">
                <img src="{mark_url}" alt="Hussh" width="38" height="38" style="display:inline-block;vertical-align:middle;border:0;" />
                <span style="display:inline-block;vertical-align:middle;margin-left:9px;font-size:23px;font-weight:800;letter-spacing:-0.03em;line-height:1;color:#14171f;">Hussh</span>
              </a>
            </td>
          </tr>

          <!-- Centered Hero Headline + Spark Rays + Subtitle -->
          <tr>
            <td align="center" style="padding:2px 24px 0;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;">
                <tr>
                  <td align="center" valign="bottom" style="padding-left:34px;">
                    <h1 class="hero-heading" style="margin:0;font-size:46px;line-height:1.06;font-weight:800;letter-spacing:-0.038em;color:#16181f;">
                      We&rsquo;re glad
                    </h1>
                  </td>
                  <td align="left" valign="top" style="padding:0 0 18px 4px;width:34px;">
                    <img src="{spark_url}" alt="" width="30" height="30" style="display:block;border:0;margin-top:-10px;" />
                  </td>
                </tr>
              </table>
              <div class="hero-heading" style="margin:0;font-size:46px;line-height:1.06;font-weight:800;letter-spacing:-0.038em;color:#116af5;">
                you&rsquo;re here.
              </div>
              <p style="margin:14px auto 0;max-width:340px;font-size:16px;line-height:1.42;font-weight:500;color:#545d70;">
                Welcome to One, your private Agent<br />for everyday life.
              </p>
            </td>
          </tr>

          <!-- 3D Companion Hero Illustration -->
          <tr>
            <td align="center" style="padding:8px 0 4px;">
              <a href="{open_url}" style="text-decoration:none;display:block;">
                <img src="{hero_url}" alt="Hussh One private AI agent surrounded by Mail, Calendar, Finance, Location, and Wallet" width="600" style="display:block;width:100%;max-width:600px;height:auto;margin:0 auto;border:0;" />
              </a>
            </td>
          </tr>

          <!-- Primary Pill CTA -->
          <tr>
            <td align="center" style="padding:2px 24px 22px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                <tr>
                  <td align="center" bgcolor="#116af5" style="border-radius:999px;background-color:#116af5;background-image:linear-gradient(180deg,#1f86ff 0%,#085ce8 100%);box-shadow:0 10px 24px rgba(14,104,245,0.34);">
                    <a href="{open_url}" style="display:inline-block;padding:14px 62px;font-size:18px;font-weight:700;letter-spacing:-0.01em;line-height:1.2;color:#ffffff;text-decoration:none;border-radius:999px;">
                      Open One &nbsp;&rarr;
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Hairline Section Divider -->
          <tr>
            <td align="center" style="padding:0 29px 15px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td width="28%" style="border-top:1px solid #d9e2f2;font-size:1px;line-height:1px;">&nbsp;</td>
                  <td align="center" style="white-space:nowrap;padding:0 14px;font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#667085;">
                    A GOOD PLACE TO START
                  </td>
                  <td width="28%" style="border-top:1px solid #d9e2f2;font-size:1px;line-height:1px;">&nbsp;</td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- 4 Feature Starter Cards -->
          <tr>
            <td align="center" style="padding:0 24px 22px;">
              <table role="presentation" class="feature-grid" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  {feature_cells_html}
                </tr>
              </table>
            </td>
          </tr>

          <!-- Discord Community Pill -->
          <tr>
            <td align="center" style="padding:0 24px 20px;">
              <a href="{discord_url}" style="display:inline-block;padding:11px 28px;border-radius:999px;background-color:#e7eefc;border:1px solid #dce6fa;text-decoration:none;">
                <img src="{icon_discord_url}" alt="Discord" width="24" height="24" style="display:inline-block;vertical-align:middle;border:0;margin-right:10px;" />
                <span style="display:inline-block;vertical-align:middle;font-size:15px;font-weight:700;letter-spacing:-0.01em;color:#16181f;">Join our Discord community</span>
                <span style="display:inline-block;vertical-align:middle;margin-left:12px;font-size:17px;font-weight:500;color:#475467;">&rsaquo;</span>
              </a>
            </td>
          </tr>

          <!-- Social Icon Row -->
          <tr>
            <td align="center" style="padding:0 24px 16px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center">
                <tr>
                  <td style="padding:0 15px;">
                    <a href="{x_url}" style="text-decoration:none;display:inline-block;">
                      <img src="{icon_x_url}" alt="X" width="22" height="22" style="display:block;border:0;" />
                    </a>
                  </td>
                  <td style="padding:0 15px;">
                    <a href="{linkedin_url}" style="text-decoration:none;display:inline-block;">
                      <img src="{icon_linkedin_url}" alt="LinkedIn" width="22" height="22" style="display:block;border:0;" />
                    </a>
                  </td>
                  <td style="padding:0 15px;">
                    <a href="{instagram_url}" style="text-decoration:none;display:inline-block;">
                      <img src="{icon_instagram_url}" alt="Instagram" width="22" height="22" style="display:block;border:0;" />
                    </a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Clean Company & Preferences Footer -->
          <tr>
            <td align="center" style="padding:0 24px 28px;">
              <p style="margin:0;font-size:13px;line-height:1.5;color:#667085;">
                <a href="{privacy_url}" style="color:#667085;text-decoration:none;font-weight:500;">Privacy</a>
                &nbsp;&nbsp;&bull;&nbsp;&nbsp;
                <a href="{manage_url}" style="color:#667085;text-decoration:none;font-weight:500;">Manage emails</a>
                &nbsp;&nbsp;&bull;&nbsp;&nbsp;
                <a href="{safe_unsub_url}" style="color:#667085;text-decoration:none;font-weight:500;">Unsubscribe</a>
              </p>
              <p style="margin:9px 0 0;font-size:11px;line-height:1.5;color:#98a2b3;">
                Hussh One &middot; Hushh Technologies Inc. &middot; Reply to <a href="mailto:one@hushh.ai" style="color:#667085;text-decoration:none;">one@hushh.ai</a>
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
