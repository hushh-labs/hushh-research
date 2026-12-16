"""Owner-bound state for the Stripe-hosted US profile verification flow.

Session creation and webhook signature verification follow Stripe's MIT-licensed
Identity Python redirect sample, adapted to Hussh's account and storage boundaries.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime
from threading import Lock
from time import monotonic
from typing import Any
from urllib.parse import urlsplit

import asyncpg
import stripe
from google.api_core.exceptions import GoogleAPICallError
from google.auth.exceptions import GoogleAuthError
from google.cloud import secretmanager

from db.connection import get_pool
from hushh_mcp.runtime_settings import get_app_runtime_settings
from hushh_mcp.services.stripe_mode import stripe_environment

_SESSION_ID = re.compile(r"vs_[A-Za-z0-9]+")
_DOCUMENT_TYPES = ("driving_license", "id_card", "passport")
_LAST_ERRORS = {
    "abandoned",
    "consent_declined",
    "country_not_supported",
    "document_expired",
    "document_type_not_supported",
    "document_unverified_other",
    "id_number_insufficient_document_data",
    "id_number_mismatch",
    "id_number_unverified_other",
    "selfie_document_missing_photo",
    "selfie_face_mismatch",
    "selfie_manipulated",
    "selfie_unverified_other",
}
_EVENT_PREFIX = "identity.verification_session."
_STATES = frozenset({"requires_input", "processing", "verified", "canceled"})
_UAT_PROJECT = "hushh-pda-uat"
_KEY_ENV = "STRIPE_IDENTITY_SECRET_KEY"
_SIGNING_SECRET_ENV = "STRIPE_IDENTITY_WEBHOOK_SECRET"  # noqa: S105
_uat_credential_lock = Lock()
_uat_credentials: tuple[str, str] = ("", "")
_uat_credential_refresh_at = 0.0


class IdentityVerificationError(RuntimeError):
    def __init__(self, code: str, status_code: int) -> None:
        super().__init__(code)
        self.code = code
        self.status_code = status_code


@dataclass(frozen=True)
class IdentityConfig:
    key: str = field(repr=False)
    webhook_secret: str = field(repr=False)
    mode: str
    return_url: str

    @property
    def live(self) -> bool:
        return self.mode == "live"


def _read_uat_credentials() -> tuple[str, str]:
    with secretmanager.SecretManagerServiceClient() as client:
        key, webhook_secret = (
            client.access_secret_version(
                request={"name": f"projects/{_UAT_PROJECT}/secrets/{name}/versions/latest"},
                retry=None,
                timeout=3,
            )
            .payload.data.decode()
            .strip()
            for name in (_KEY_ENV, _SIGNING_SECRET_ENV)
        )
    return key, webhook_secret


def _uat_test_credentials() -> tuple[str, str]:
    global _uat_credentials, _uat_credential_refresh_at
    with _uat_credential_lock:
        if monotonic() >= _uat_credential_refresh_at:
            try:
                _uat_credentials = _read_uat_credentials()
            except (GoogleAPICallError, GoogleAuthError, UnicodeError):
                _uat_credentials = ("", "")
            _uat_credential_refresh_at = monotonic() + (300 if all(_uat_credentials) else 30)
        return _uat_credentials


async def identity_config() -> IdentityConfig:
    enabled = os.getenv("STRIPE_IDENTITY_ENABLED", "").strip().lower()
    deploy_environment = stripe_environment()
    production = "production" in {deploy_environment, os.getenv("ENVIRONMENT", "").strip().lower()}
    shared_uat = (
        enabled in {"", "true"}
        and not production
        and deploy_environment == "uat"
        and os.getenv("GOOGLE_CLOUD_PROJECT") == _UAT_PROJECT
        and os.getenv("K_SERVICE") == "consent-protocol"
    )
    if enabled != "true" and not shared_uat:
        raise IdentityVerificationError("identity_unavailable", 404)

    mode = "live" if production else "test"
    key = os.getenv(_KEY_ENV, "").strip()
    webhook_secret = os.getenv(_SIGNING_SECRET_ENV, "").strip()
    origin = get_app_runtime_settings().app_frontend_origin.rstrip("/")
    if shared_uat and not key and not webhook_secret:
        key, webhook_secret = await asyncio.to_thread(_uat_test_credentials)
    parsed = urlsplit(origin)
    local = parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1"}
    if (
        not key.startswith((f"rk_{mode}_", f"sk_{mode}_"))
        or not webhook_secret.startswith("whsec_")
        or not parsed.hostname
        or (parsed.scheme != "https" and not (local and not production))
        or parsed.username
        or parsed.password
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        raise IdentityVerificationError("identity_unavailable", 503)
    return IdentityConfig(
        key, webhook_secret, mode, f"{origin}/one/identity-verification?stripe_return=1"
    )


@asynccontextmanager
async def _stripe_client(cfg: IdentityConfig) -> AsyncIterator[stripe.StripeClient]:
    http = stripe.HTTPXClient(timeout=8)
    try:
        yield stripe.StripeClient(cfg.key, http_client=http, max_network_retries=0)
    except stripe.StripeError:
        raise IdentityVerificationError("identity_provider_unavailable", 503) from None
    finally:
        await http.close_async()


def _check_session(session: dict[str, Any], cfg: IdentityConfig) -> None:
    options = (session.get("options") or {}).get("document") or {}
    if (
        not _SESSION_ID.fullmatch(str(session.get("id", "")))
        or session.get("livemode") is not cfg.live
        or session.get("type") != "document"
        or options.get("require_matching_selfie") is not True
        or options.get("require_id_number") is not True
    ):
        raise IdentityVerificationError("identity_session_mismatch", 503)


async def _stripe_state(
    session: stripe.identity.VerificationSession, cfg: IdentityConfig, client: stripe.StripeClient
) -> tuple[str, str | None]:
    data = session.to_dict()
    if (data.get("redaction") or {}).get("status"):
        return "canceled", None
    _check_session(data, cfg)
    status = data.get("status")
    if status not in _STATES:
        raise IdentityVerificationError("identity_provider_unavailable", 503)
    if status == "requires_input":
        error = (data.get("last_error") or {}).get("code")
        return status, error if error in _LAST_ERRORS else (
            "verification_failed" if error else None
        )
    if status == "verified":
        report_id = data.get("last_verification_report")
        if not isinstance(report_id, str) or not report_id.startswith("vr_"):
            raise IdentityVerificationError("identity_provider_unavailable", 503)
        # Only country, type, and check outcomes are used. No report is persisted or returned.
        report = (await client.v1.identity.verification_reports.retrieve_async(report_id)).to_dict()
        document = report.get("document") or {}
        id_number = report.get("id_number") or {}
        if (
            report.get("livemode") is not cfg.live
            or report.get("verification_session") != session.id
            or document.get("status") != "verified"
            or (report.get("selfie") or {}).get("status") != "verified"
            or id_number.get("status") != "verified"
        ):
            raise IdentityVerificationError("identity_report_mismatch", 503)
        if document.get("issuing_country") != "US":
            return "requires_input", "document_country_not_supported"
        if id_number.get("id_number_type") != "us_ssn":
            return "requires_input", "id_number_type_not_supported"
        if document.get("type") not in _DOCUMENT_TYPES:
            return "requires_input", "document_type_not_supported"
    return status, None


async def _save(
    conn: asyncpg.Connection, uid: str, session_id: str, mode: str, status: str, error: str | None
) -> None:
    result = await conn.execute(
        """
        UPDATE public.actor_profiles
        SET stripe_identity_session_id = $2, stripe_identity_mode = $3,
            stripe_identity_status = $4, stripe_identity_error_code = $5,
            stripe_identity_verified_at = CASE WHEN $4 = 'verified'
                THEN COALESCE(stripe_identity_verified_at, now()) ELSE NULL END
        WHERE user_id = $1 AND NOT public.account_provider_cleanup_pending(user_id)
        """,
        uid,
        session_id,
        mode,
        status,
        error,
    )
    if result != "UPDATE 1":
        raise IdentityVerificationError("profile_required", 409)


async def _has_repeated_failures(session_id: str, cfg: IdentityConfig) -> bool:
    try:
        # History is supplementary to the saved status. Bound the provider read
        # and keep report contents in memory for this request only.
        async with asyncio.timeout(2), _stripe_client(cfg) as client:
            reports = await client.v1.identity.verification_reports.list_async(
                {"verification_session": session_id, "limit": 2}
            )
    except (IdentityVerificationError, TimeoutError):
        return False
    failed_reports = set()
    for item in reports.data:
        report = item.to_dict()
        report_id = report.get("id")
        if (
            not isinstance(report_id, str)
            or not report_id.startswith("vr_")
            or report.get("livemode") is not cfg.live
            or report.get("verification_session") != session_id
        ):
            continue
        if any(
            (report.get(check) or {}).get("status") == "unverified"
            for check in ("document", "selfie", "id_number")
        ):
            failed_reports.add(report_id)
    return len(failed_reports) >= 2


async def verification_status(
    uid: str, cfg: IdentityConfig
) -> dict[str, str | datetime | bool | None]:
    row = await (await get_pool()).fetchrow(
        """
        SELECT stripe_identity_status AS status, stripe_identity_error_code AS error_code,
               stripe_identity_verified_at AS verified_at, stripe_identity_session_id AS session_id
        FROM public.actor_profiles
        WHERE user_id = $1 AND stripe_identity_mode = $2
          AND NOT public.account_provider_cleanup_pending(user_id)
        """,
        uid,
        cfg.mode,
    )
    status = row["status"] if row else "not_started"
    error = row["error_code"] if row else None
    repeated_failures = False
    if (
        row
        and status == "requires_input"
        and error
        and error not in {"abandoned", "consent_declined"}
        and _SESSION_ID.fullmatch(row["session_id"] or "")
    ):
        repeated_failures = await _has_repeated_failures(row["session_id"], cfg)
    return {
        "status": status,
        "errorCode": error,
        "verifiedAt": row["verified_at"] if row else None,
        "repeatedFailures": repeated_failures,
    }


async def start_verification(uid: str, cfg: IdentityConfig) -> str | None:
    pool = await get_pool()
    async with pool.acquire() as conn, conn.transaction(), _stripe_client(cfg) as client:
        row = await conn.fetchrow(
            """
            SELECT stripe_identity_mode AS mode, stripe_identity_session_id AS session_id,
                   stripe_identity_status AS status, stripe_identity_error_code AS error_code
            FROM public.actor_profiles
            WHERE user_id = $1 AND NOT public.account_provider_cleanup_pending(user_id)
            FOR UPDATE
            """,
            uid,
        )
        if row is None:
            raise IdentityVerificationError("profile_required", 409)
        if row["mode"] not in (None, cfg.mode):
            raise IdentityVerificationError("identity_unavailable", 503)
        sessions = client.v1.identity.verification_sessions
        previous_id = row["session_id"]
        if previous_id:
            previous = await sessions.retrieve_async(previous_id)
            status, error = await _stripe_state(previous, cfg, client)
            if status != row["status"] or error != row["error_code"]:
                await _save(conn, uid, previous_id, cfg.mode, status, error)
            if status in {"processing", "verified"}:
                return None
            if status == "requires_input" and previous.status == "requires_input":
                if await conn.fetchval("SELECT public.account_provider_cleanup_pending($1)", uid):
                    raise IdentityVerificationError("profile_required", 409)
                return _hosted_url(previous)

        # Stripe deduplicates a retry if creation succeeds before the local write commits.
        attempt = hashlib.sha256(f"{cfg.mode}:{uid}:{previous_id or 'first'}".encode()).hexdigest()
        session = await sessions.create_async(
            {
                "type": "document",
                "return_url": cfg.return_url,
                "options": {
                    "document": {
                        "allowed_types": list(_DOCUMENT_TYPES),
                        "require_matching_selfie": True,
                        "require_id_number": True,
                    }
                },
            },
            options={"idempotency_key": f"hussh-identity-{attempt}"},
        )
        _check_session(session.to_dict(), cfg)
        url = _hosted_url(session)
        await _save(conn, uid, session.id, cfg.mode, "requires_input", None)
        return url


def _hosted_url(session: stripe.identity.VerificationSession) -> str:
    url = session.to_dict().get("url") or ""
    parsed = urlsplit(url)
    if (
        session.status != "requires_input"
        or parsed.scheme != "https"
        or parsed.netloc != "verify.stripe.com"
    ):
        raise IdentityVerificationError("identity_provider_unavailable", 503)
    return url


async def receive_webhook(payload: bytes, signature: str, cfg: IdentityConfig) -> None:
    try:
        event = stripe.Webhook.construct_event(payload, signature, cfg.webhook_secret).to_dict()
    except (ValueError, stripe.SignatureVerificationError):
        raise IdentityVerificationError("invalid_signature", 400) from None
    event_name = event.get("type") or ""
    if not event_name.startswith(_EVENT_PREFIX):
        return
    event_type = event_name.removeprefix(_EVENT_PREFIX)
    if event_type not in (_STATES | {"redacted"}) or event.get("livemode") is not cfg.live:
        return
    obj = (event.get("data") or {}).get("object") or {}
    session_id = str(obj.get("id", ""))
    if obj.get("object") != "identity.verification_session" or not _SESSION_ID.fullmatch(
        session_id
    ):
        return

    pool = await get_pool()
    async with pool.acquire() as conn, conn.transaction():
        row = await conn.fetchrow(
            """
            SELECT user_id, stripe_identity_status AS status, stripe_identity_error_code AS error_code
            FROM public.actor_profiles
            WHERE stripe_identity_session_id = $1 AND stripe_identity_mode = $2
              AND NOT public.account_provider_cleanup_pending(user_id)
            FOR UPDATE
            """,
            session_id,
            cfg.mode,
        )
        if row is None:
            return
        if event_type == "redacted":
            status, error = "canceled", None
        else:
            # Read the provider's current state so duplicate or out-of-order events cannot regress it.
            async with _stripe_client(cfg) as client:
                remote = await client.v1.identity.verification_sessions.retrieve_async(session_id)
                status, error = await _stripe_state(remote, cfg, client)
        if status != row["status"] or error != row["error_code"]:
            await _save(conn, row["user_id"], session_id, cfg.mode, status, error)
