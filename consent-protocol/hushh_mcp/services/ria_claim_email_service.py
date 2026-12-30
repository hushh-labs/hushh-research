"""Work-email verification code delivery for RIA claim upgrades.

Modeled on ``kai_invite_email_service``: Gmail API via Workspace delegation
from ``one@hushh.ai`` (``SupportEmailConfig``), test/live recipient
redirection, serialized through ``EmailDeliveryQueueService``. Delivery is
best-effort by contract — ``queue_claim_verification_email`` never raises, so
a mail fault can never fail the claim endpoint that triggered it.
"""

from __future__ import annotations

import base64
import logging
from dataclasses import dataclass
from email.message import EmailMessage

from google.auth.transport.requests import AuthorizedSession
from google.oauth2 import service_account

from hushh_mcp.runtime_settings import get_app_runtime_settings
from hushh_mcp.services.email_delivery_queue_service import (
    get_email_delivery_queue_service,
)
from hushh_mcp.services.one_email_collection_templates import (
    HUSSH_SITE_URL,
    attach_rendered_email_bodies,
    render_transactional_ria_verification_html,
)
from hushh_mcp.services.support_email_service import (
    SupportEmailConfig,
    SupportEmailNotConfiguredError,
    SupportEmailSendError,
)

logger = logging.getLogger(__name__)

_GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send"
_GMAIL_SEND_ENDPOINT = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"


def _clean_text(value: str | None) -> str:
    return (value or "").strip()


@dataclass(frozen=True)
class RIAClaimEmailDelivery:
    accepted: bool
    message_id: str | None
    recipient: str
    intended_recipient: str
    delivery_mode: str
    from_email: str


class RIAClaimEmailService:
    """Send the work-email verification code from the ``one@hushh.ai`` mailbox."""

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
                "Claim verification email is not configured. Provide SUPPORT_EMAIL_* settings "
                "or a service account JSON that can send Gmail through Workspace delegation."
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
            return str(cfg.test_to_email)
        return target_email

    def _build_subject(self) -> str:
        prefix = "[TEST] " if self.config.delivery_mode == "test" else ""
        return f"{prefix}Your hussh verification code"

    def _build_plain_text(
        self,
        *,
        verification_code: str,
        firm_name: str | None,
        recipient: str,
        intended_recipient: str,
    ) -> str:
        lines = [
            f"Your verification code: {verification_code}",
            "",
            "Enter it on your hussh profile to verify your work email"
            + (f" at {firm_name}." if firm_name else "."),
            "",
            "If you didn't request this, ignore this email.",
            "",
            "hussh · one · super intelligence labs",
            f"{HUSSH_SITE_URL} · Every person owns their information.",
        ]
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

    def _build_html(self, *, verification_code: str, firm_name: str | None) -> str:
        origin = get_app_runtime_settings().app_frontend_origin or "https://one.hussh.ai"
        return render_transactional_ria_verification_html(
            verification_code=verification_code,
            firm_name=firm_name,
            one_origin=origin,
            asset_mode="cid",
        ).html_body

    def send_verification_code(
        self,
        *,
        target_email: str,
        verification_code: str,
        firm_name: str | None = None,
    ) -> RIAClaimEmailDelivery:
        if not _clean_text(target_email):
            raise SupportEmailSendError("Verification email requires a target email address.")
        if not _clean_text(verification_code):
            raise SupportEmailSendError("Verification email requires a code.")

        cfg = self.config
        intended_recipient = target_email.strip().lower()
        recipient = self._effective_recipient(intended_recipient)
        origin = get_app_runtime_settings().app_frontend_origin or "https://one.hussh.ai"

        message = EmailMessage()
        message["To"] = recipient
        message["From"] = f"hussh One <{cfg.from_email}>"
        message["Subject"] = self._build_subject()
        if cfg.from_email:
            message["Reply-To"] = cfg.from_email

        plain_text = self._build_plain_text(
            verification_code=verification_code,
            firm_name=firm_name,
            recipient=recipient,
            intended_recipient=intended_recipient,
        )
        rendered_html = render_transactional_ria_verification_html(
            verification_code=verification_code,
            firm_name=firm_name,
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
            # Never log the code itself; the recipient is enough to triage.
            logger.exception("ria_claim_email.transport_failed recipient=%s", recipient)
            raise SupportEmailSendError(
                "Claim verification email authorization failed. Verify Workspace Gmail "
                f"delegation for `{cfg.delegated_user}` and the service account client."
            ) from exc

        try:
            payload = response.json()
        except Exception:
            payload = {}

        if response.status_code >= 400:
            logger.error(
                "ria_claim_email.send_failed status=%s recipient=%s payload=%s",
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
                detail_message
                or f"Claim verification email failed with status {response.status_code}"
            )

        message_id = payload.get("id") if isinstance(payload, dict) else None
        return RIAClaimEmailDelivery(
            accepted=True,
            message_id=message_id if isinstance(message_id, str) else None,
            recipient=recipient,
            intended_recipient=intended_recipient,
            delivery_mode=cfg.delivery_mode,
            from_email=cfg.from_email,
        )


_ria_claim_email_service: RIAClaimEmailService | None = None


def get_ria_claim_email_service() -> RIAClaimEmailService:
    global _ria_claim_email_service
    if _ria_claim_email_service is None:
        _ria_claim_email_service = RIAClaimEmailService()
    return _ria_claim_email_service


async def queue_claim_verification_email(
    *,
    target_email: str,
    verification_code: str,
    firm_name: str | None = None,
) -> dict[str, str]:
    """Enqueue the code email. Best-effort: returns a status dict, never raises."""
    email_service = get_ria_claim_email_service()
    if not email_service.config.configured:
        logger.warning("ria_claim_email.not_configured")
        return {"delivery_status": "failed", "reason": "not_configured"}
    if not _clean_text(verification_code):
        logger.warning("ria_claim_email.missing_code")
        return {"delivery_status": "failed", "reason": "missing_code"}
    try:
        await get_email_delivery_queue_service().enqueue(
            kind="invite_email",
            send_callable=lambda: email_service.send_verification_code(
                target_email=target_email,
                verification_code=verification_code,
                firm_name=firm_name,
            ),
            context={"purpose": "ria_claim_email_code"},
        )
    except Exception as exc:  # noqa: BLE001 - delivery must never fail the request
        logger.warning("ria_claim_email.enqueue_failed error=%s", type(exc).__name__)
        return {"delivery_status": "failed", "reason": "enqueue_failed"}
    return {"delivery_status": "queued"}
