"""Kai-branded investor invite email delivery for RIA relationship invites."""

from __future__ import annotations

import base64
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from email.message import EmailMessage

from google.auth.transport.requests import AuthorizedSession
from google.oauth2 import service_account

from hushh_mcp.runtime_settings import get_app_runtime_settings
from hushh_mcp.services.one_email_collection_templates import (
    HUSSH_SITE_URL,
    attach_rendered_email_bodies,
    render_transactional_advisor_invite_html,
)
from hushh_mcp.services.support_email_service import (
    SupportEmailConfig,
    SupportEmailNotConfiguredError,
    SupportEmailSendError,
)

logger = logging.getLogger(__name__)

_GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send"
_GMAIL_SEND_ENDPOINT = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"
_ONE_PRODUCT_URL = HUSSH_SITE_URL


def _clean_text(value: str | None) -> str:
    return (value or "").strip()


def _format_expiry(expires_at: datetime | str | None) -> str | None:
    if expires_at is None:
        return None
    if isinstance(expires_at, datetime):
        dt = expires_at
    else:
        try:
            dt = datetime.fromisoformat(str(expires_at).replace("Z", "+00:00"))
        except Exception:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%b %d, %Y at %I:%M %p UTC")


def _frontend_url() -> str:
    return get_app_runtime_settings().app_frontend_origin or "http://localhost:3000"


@dataclass(frozen=True)
class KaiInviteEmailDelivery:
    accepted: bool
    message_id: str | None
    recipient: str
    intended_recipient: str
    delivery_mode: str
    from_email: str


class KaiInviteEmailService:
    def __init__(self) -> None:
        self._config: SupportEmailConfig | None = None
        self._session: AuthorizedSession | None = None

    @property
    def config(self) -> SupportEmailConfig:
        if self._config is None:
            self._config = SupportEmailConfig.from_env()
        return self._config

    def _build_authorized_session(self) -> AuthorizedSession:
        cfg = self.config
        if not cfg.configured:
            raise SupportEmailNotConfiguredError(
                "Kai invite email is not configured. Provide SUPPORT_EMAIL_* settings or "
                "a service account JSON that can send Gmail through Workspace delegation."
            )
        if self._session is None:
            credentials = service_account.Credentials.from_service_account_info(
                cfg.service_account_info,
                scopes=[_GMAIL_SEND_SCOPE],
                subject=cfg.delegated_user,
            )
            self._session = AuthorizedSession(credentials)
        return self._session

    def _effective_recipient(self, target_email: str) -> str:
        cfg = self.config
        if cfg.delivery_mode == "test" and cfg.test_to_email:
            return cfg.test_to_email
        return target_email

    def _build_subject(self, advisor_name: str) -> str:
        prefix = "[TEST] " if self.config.delivery_mode == "test" else ""
        return f"{prefix}{advisor_name} invited you to connect on One"

    def _build_plain_text(
        self,
        *,
        advisor_name: str,
        firm_name: str | None,
        invite_url: str,
        expires_at: str | None,
        recipient: str,
        intended_recipient: str,
        target_display_name: str | None,
        reason: str | None,
    ) -> str:
        lines = [
            f"Hi {target_display_name or 'there'},",
            "",
            f"{advisor_name} invited you to connect on One.",
        ]
        if firm_name:
            lines.append(f"Firm: {firm_name}")
        if reason:
            lines.extend(["", f"Advisor note: {reason}"])
        lines.extend(
            [
                "",
                "What happens next:",
                "1. Open the invite link",
                "2. Sign in or create your One account",
                "3. Review the relationship and consent request inside the app",
                "",
                f"Open your invite: {invite_url}",
                f"Learn about One: {_ONE_PRODUCT_URL}",
            ]
        )
        if expires_at:
            lines.append(f"Invite expires: {expires_at}")
        lines.extend(
            [
                "",
                "hussh · one · super intelligence labs",
                f"{HUSSH_SITE_URL} · Every person owns their information.",
            ]
        )
        if recipient != intended_recipient:
            lines.extend(
                [
                    "",
                    f"Delivery mode: {self.config.delivery_mode}",
                    f"Actual recipient: {recipient}",
                    f"Intended recipient: {intended_recipient}",
                ]
            )
        return "\n".join(lines)

    def _build_html(
        self,
        *,
        advisor_name: str,
        firm_name: str | None,
        invite_url: str,
        expires_at: str | None,
        target_display_name: str | None,
        reason: str | None,
    ) -> str:
        rendered = render_transactional_advisor_invite_html(
            advisor_name=advisor_name,
            firm_name=firm_name,
            invite_url=invite_url,
            expires_at=expires_at,
            target_display_name=target_display_name,
            reason=reason,
            one_origin=_frontend_url(),
            asset_mode="cid",
        )
        return rendered.html_body

    def send_ria_invite(
        self,
        *,
        target_email: str,
        target_display_name: str | None,
        advisor_name: str,
        firm_name: str | None,
        invite_token: str,
        invite_path: str,
        expires_at: datetime | str | None,
        reason: str | None = None,
    ) -> KaiInviteEmailDelivery:
        if not _clean_text(target_email):
            raise SupportEmailSendError("Invite email requires a target email address.")

        cfg = self.config
        recipient = self._effective_recipient(target_email.strip().lower())
        origin = _frontend_url().rstrip("/")
        invite_url = f"{origin}{invite_path}"
        expiry_label = _format_expiry(expires_at)
        clean_advisor = advisor_name.strip() or "Your advisor"

        message = EmailMessage()
        message["To"] = recipient
        message["From"] = f"hussh One <{cfg.from_email}>"
        message["Subject"] = self._build_subject(clean_advisor)
        if cfg.from_email:
            message["Reply-To"] = cfg.from_email

        plain_text = self._build_plain_text(
            advisor_name=clean_advisor,
            firm_name=firm_name,
            invite_url=invite_url,
            expires_at=expiry_label,
            recipient=recipient,
            intended_recipient=target_email.strip().lower(),
            target_display_name=target_display_name,
            reason=reason,
        )
        rendered_html = render_transactional_advisor_invite_html(
            advisor_name=clean_advisor,
            firm_name=firm_name,
            invite_url=invite_url,
            expires_at=expiry_label,
            target_display_name=target_display_name,
            reason=reason,
            one_origin=origin,
            asset_mode="cid",
        )
        attach_rendered_email_bodies(
            message,
            text_body=plain_text,
            html_body=rendered_html.html_body,
            inline_assets=rendered_html.inline_assets,
        )

        encoded = base64.urlsafe_b64encode(message.as_bytes()).decode("utf-8")
        try:
            session = self._build_authorized_session()
            response = session.post(_GMAIL_SEND_ENDPOINT, json={"raw": encoded}, timeout=20)
        except SupportEmailNotConfiguredError:
            raise
        except Exception as exc:
            logger.exception(
                "kai_invite_email.transport_failed invite_token=%s recipient=%s",
                invite_token,
                recipient,
            )
            raise SupportEmailSendError(
                "Kai invite email authorization failed. Verify Workspace Gmail delegation for "
                f"`{cfg.delegated_user}` and the service account client."
            ) from exc

        try:
            payload = response.json()
        except Exception:
            payload = {}

        if response.status_code >= 400:
            logger.error(
                "kai_invite_email.send_failed invite_token=%s status=%s recipient=%s payload=%s",
                invite_token,
                response.status_code,
                recipient,
                payload,
            )
            detail_message = (
                payload.get("error", {}).get("message")
                if isinstance(payload, dict)
                and isinstance(payload.get("error"), dict)
                and isinstance(payload.get("error", {}).get("message"), str)
                else None
            )
            raise SupportEmailSendError(
                detail_message or f"Kai invite email failed with status {response.status_code}"
            )

        message_id = payload.get("id") if isinstance(payload, dict) else None
        return KaiInviteEmailDelivery(
            accepted=True,
            message_id=message_id if isinstance(message_id, str) else None,
            recipient=recipient,
            intended_recipient=target_email.strip().lower(),
            delivery_mode=cfg.delivery_mode,
            from_email=cfg.from_email,
        )


_kai_invite_email_service: KaiInviteEmailService | None = None


def get_kai_invite_email_service() -> KaiInviteEmailService:
    global _kai_invite_email_service
    if _kai_invite_email_service is None:
        _kai_invite_email_service = KaiInviteEmailService()
    return _kai_invite_email_service
