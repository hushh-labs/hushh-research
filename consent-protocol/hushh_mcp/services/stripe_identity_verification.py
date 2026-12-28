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
from enum import Enum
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
from hushh_mcp.one_adk.identity_verification_contract import failure_details, safe_failure_code
from hushh_mcp.runtime_settings import get_app_runtime_settings
from hushh_mcp.services.stripe_mode import stripe_environment

_SESSION_ID = re.compile(r"vs_[A-Za-z0-9]+")
_DOCUMENT_TYPES = ("driving_license", "id_card", "passport")
_EVENT_PREFIX = "identity.verification_session."
_STATES = frozenset({"requires_input", "processing", "verified", "canceled"})
_UAT_PROJECT = "hushh-pda-uat"
_KEY_ENV = "STRIPE_IDENTITY_SECRET_KEY"
_SIGNING_SECRET_ENV = "STRIPE_IDENTITY_WEBHOOK_SECRET"  # noqa: S105
_uat_credential_lock = Lock()
_UAT_LIVE_KEY = "STRIPE_IDENTITY_UAT_LIVE_SECRET_KEY"
_UAT_ORIGIN = "https://uat.one.hussh.ai"
_uat_key = ""
_uat_credential_refresh_at = 0.0


class IdentityVerificationError(RuntimeError):
    def __init__(self, code: str, status_code: int) -> None:
        super().__init__(code)
        self.code = code
        self.status_code = status_code


@dataclass(frozen=True)
class IdentityConfig:
    key: str = field(repr=False)
    webhook_secret: str | None = field(repr=False)
    mode: str
    return_url: str

    @property
    def live(self) -> bool:
        return self.mode == "live"

    @property
    def shared_uat(self) -> bool:
        # Only identity_config()'s shared UAT branch runs live without a webhook secret.
        return self.live and self.webhook_secret is None


def _read_uat_live_key() -> str:
    with secretmanager.SecretManagerServiceClient() as client:
        return (
            client.access_secret_version(
                request={
                    "name": f"projects/{_UAT_PROJECT}/secrets/{_UAT_LIVE_KEY}/versions/latest"
                },
                retry=None,
                timeout=3,
            )
            .payload.data.decode()
            .strip()
        )


def _uat_live_key() -> str:
    global _uat_key, _uat_credential_refresh_at
    with _uat_credential_lock:
        if monotonic() >= _uat_credential_refresh_at:
            try:
                _uat_key = _read_uat_live_key()
            except (GoogleAPICallError, GoogleAuthError, UnicodeError):
                _uat_key = ""
            _uat_credential_refresh_at = monotonic() + (300 if _uat_key else 30)
        return _uat_key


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

    origin = get_app_runtime_settings().app_frontend_origin.rstrip("/")
    if shared_uat:
        key = await asyncio.to_thread(_uat_live_key)
        if not key.startswith("rk_live_") or origin != _UAT_ORIGIN:
            raise IdentityVerificationError("identity_unavailable", 503)
        return IdentityConfig(
            key, None, "live", f"{origin}/one/identity-verification?stripe_return=1"
        )

    mode = "live" if production else "test"
    key = os.getenv(_KEY_ENV, "").strip()
    webhook_secret = os.getenv(_SIGNING_SECRET_ENV, "").strip()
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
    if not isinstance(status, str) or status not in _STATES:
        raise IdentityVerificationError("identity_provider_unavailable", 503)
    if status == "requires_input":
        error = data.get("last_error")
        if error is None:
            return status, None
        return status, safe_failure_code(error.get("code") if isinstance(error, dict) else None)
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
        if document.get("issuing_country") != "US" or id_number.get("id_number_type") != "us_ssn":
            return "requires_input", "country_not_supported"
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


async def _bound_session(
    client: stripe.StripeClient, session_id: str
) -> stripe.identity.VerificationSession:
    session = await client.v1.identity.verification_sessions.retrieve_async(session_id)
    if getattr(session, "id", None) != session_id:
        raise IdentityVerificationError("identity_session_mismatch", 503)
    return session


async def verification_status(
    uid: str, cfg: IdentityConfig
) -> dict[str, str | datetime | bool | None]:
    query = """
        SELECT stripe_identity_session_id AS session_id, stripe_identity_status AS status,
               stripe_identity_error_code AS error_code, stripe_identity_verified_at AS verified_at
        FROM public.actor_profiles
        WHERE user_id = $1 AND stripe_identity_mode = $2
          AND NOT public.account_provider_cleanup_pending(user_id)
    """
    pool = await get_pool()
    if cfg.webhook_secret is None:
        # Fetch only this owner's bound session. The shared account also runs other Identity flows.
        async with pool.acquire() as conn, conn.transaction():
            row = await conn.fetchrow(query + " FOR UPDATE", uid, cfg.mode)
            if row and row["session_id"]:
                async with _stripe_client(cfg) as client:
                    remote = await _bound_session(client, row["session_id"])
                    status, error = await _stripe_state(remote, cfg, client)
                if (status, error) != (row["status"], row["error_code"]):
                    await _save(conn, uid, row["session_id"], cfg.mode, status, error)
                    row = await conn.fetchrow(query, uid, cfg.mode)
    else:
        row = await pool.fetchrow(query, uid, cfg.mode)
    status = row["status"] if row else "not_started"
    details = failure_details(status, row["error_code"] if row else None)
    return {
        "status": status,
        "errorCode": details["failure_code"],
        "verifiedAt": row["verified_at"] if row and status == "verified" else None,
        **details,
    }


class VerificationRefusal(Enum):
    RETRY_BLOCKED = "identity_retry_blocked"
    ALREADY_SUBMITTED = "identity_already_submitted"


async def start_verification(uid: str, cfg: IdentityConfig) -> str | VerificationRefusal:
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
        legacy_uat_session = cfg.webhook_secret is None and row["mode"] == "test"
        if row["mode"] not in (None, cfg.mode) and not legacy_uat_session:
            raise IdentityVerificationError("identity_unavailable", 503)
        sessions = client.v1.identity.verification_sessions
        previous_id = None if legacy_uat_session else row["session_id"]
        if previous_id:
            previous = await _bound_session(client, previous_id)
            status, error = await _stripe_state(previous, cfg, client)
            if status != row["status"] or error != row["error_code"]:
                await _save(conn, uid, previous_id, cfg.mode, status, error)
            if status in {"processing", "verified"}:
                return VerificationRefusal.ALREADY_SUBMITTED
            if status == "requires_input":
                details = failure_details(status, error)
                if error and not details["retryable"]:
                    # Return normally so the locked reconciliation commits.
                    return VerificationRefusal.RETRY_BLOCKED
                if details["can_resume_existing_session"] and previous.status == "requires_input":
                    if await conn.fetchval(
                        "SELECT public.account_provider_cleanup_pending($1)", uid
                    ):
                        raise IdentityVerificationError("profile_required", 409)
                    if previous.to_dict().get("url") is not None:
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
        data = session.to_dict()
        _check_session(data, cfg)
        if session.id == previous_id or data.get("redaction") or data.get("last_error") is not None:
            raise IdentityVerificationError("identity_session_mismatch", 503)
        url = _hosted_url(session)
        await _save(conn, uid, session.id, cfg.mode, "requires_input", None)
        return url


def _hosted_url(session: stripe.identity.VerificationSession) -> str:
    url = session.to_dict().get("url")
    if (
        not isinstance(url, str)
        or not url.startswith("https://verify.stripe.com/")
        or any(ord(c) < 33 or ord(c) == 127 for c in url)
        or session.status != "requires_input"
    ):
        raise IdentityVerificationError("identity_provider_unavailable", 503)
    return url


async def reset_verification(uid: str, cfg: IdentityConfig) -> None:
    """Shared UAT test reset: redact the owner's bound session, keep it as canceled.

    Keeping the redacted reference (rather than clearing it) makes the next start
    derive a new idempotency key from it, so Stripe opens a fresh session instead
    of replaying an earlier creation.
    """
    if not cfg.shared_uat:
        raise IdentityVerificationError("identity_reset_unavailable", 404)
    pool = await get_pool()
    async with pool.acquire() as conn, conn.transaction():
        row = await conn.fetchrow(
            """
            SELECT stripe_identity_session_id AS session_id
            FROM public.actor_profiles
            WHERE user_id = $1 AND stripe_identity_mode = $2
              AND NOT public.account_provider_cleanup_pending(user_id)
            FOR UPDATE
            """,
            uid,
            cfg.mode,
        )
        if row is None or not row["session_id"]:
            return
        async with _stripe_client(cfg) as client:
            session = await _bound_session(client, row["session_id"])
            data = session.to_dict()
            if not (data.get("redaction") or {}).get("status"):
                if data.get("status") == "processing":
                    # Stripe cannot redact while it is still reviewing.
                    raise IdentityVerificationError("identity_processing", 409)
                await client.v1.identity.verification_sessions.redact_async(row["session_id"])
        await _save(conn, uid, row["session_id"], cfg.mode, "canceled", None)


async def receive_webhook(payload: bytes, signature: str, cfg: IdentityConfig) -> None:
    if cfg.webhook_secret is None:
        raise IdentityVerificationError("identity_unavailable", 404)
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
                remote = await _bound_session(client, session_id)
                status, error = await _stripe_state(remote, cfg, client)
        if status != row["status"] or error != row["error_code"]:
            await _save(conn, row["user_id"], session_id, cfg.mode, status, error)
