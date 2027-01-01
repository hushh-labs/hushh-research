# consent-protocol/api/routes/account.py
"""
Account API Routes
==================

Endpoints for account lifecycle management.

Routes:
    POST /api/account/welcome - One-time first-account welcome to verified email
    GET /api/account/identity - Read the current owner's saved account identity
    POST /api/account/identity/refresh - Refresh backend identity shadow from Firebase Auth
    POST /api/account/phone/claim - Claim a Firebase-verified phone for the signed-in actor
    GET /api/account/email-aliases - List verified/pending account email aliases
    POST /api/account/email-aliases/verification/start - Start alias verification
    POST /api/account/email-aliases/verification/confirm - Confirm alias verification
    DELETE /api/account/delete - Delete account and user-owned data after vault unlock
    POST /api/account/delete-lost-vault - Delete after fresh identity and linked-phone proof
    POST /api/account/reset/prepare - Check a reset can run and issue its confirmation proof
    POST /api/account/reset - Erase the vault and data, keep the sign-in
    GET /api/account/reset/{operation_id} - Read a completed reset after a lost response
    GET /api/account/export - Export encrypted account data bundle

Security:
    Identity refresh and phone claim require Firebase auth.
    Email aliases, ordinary delete, and export require VAULT_OWNER token.
    Lost-vault deletion requires fresh federated reauthentication and, when a
    verified phone was linked before the request, a matching fresh phone proof.
"""

import asyncio
import base64
import hmac
import logging
import os
import re
import time
from typing import Any, Literal, cast
from uuid import UUID

from anyio import CancelScope, fail_after
from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, StreamingResponse
from google.auth.exceptions import TransportError
from google.auth.transport.requests import Request as GoogleAuthRequest
from google.oauth2 import id_token as google_id_token
from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, field_validator

from api.middleware import (
    require_firebase_auth,
    require_firebase_auth_read_only,
    require_vault_owner_token,
)
from api.middlewares.observability import request_trace_span
from api.middlewares.rate_limit import get_trusted_forwarded_client_ip, limiter
from api.routes.account_cloud_cleanup import AccountCloudCleanupRequest, account_cloud_cleanup
from api.routes.account_legal_acceptance import router as legal_acceptance_router
from api.routes.account_lost_vault import router as lost_vault_router
from api.routes.account_phone_recovery import DeviceActionConfirmRequest
from api.routes.account_phone_recovery import router as phone_recovery_router
from api.routes.account_registration import router as registration_router
from api.utils.firebase_admin import get_firebase_auth_app
from api.utils.firebase_auth import (
    carries_review_mint,
    current_auth_lane,
    refuse_foreign_review_mint,
    verify_account_cleanup_bearer,
    verify_account_cleanup_status_bearer,
    verify_firebase_principal,
)
from hushh_mcp.services import account_firebase_mutations
from hushh_mcp.services import account_reset_proof as reset_proof
from hushh_mcp.services.account_deletion_cleanup_stall import report_paused_drain
from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionLifecycleService,
    CleanupIntentKind,
    account_deletion_phone_digest,
    drain_account_deletion_cleanup_with_report,
)
from hushh_mcp.services.account_export_stream import AccountExportBusy, AccountExportStream
from hushh_mcp.services.account_generation_service import (
    AccountGenerationRefused,
    AccountGenerationService,
    AccountPrincipal,
)
from hushh_mcp.services.account_reset_cleanup import MAX_BANK_CONNECTIONS
from hushh_mcp.services.account_service import (
    PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE as PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE,
)
from hushh_mcp.services.account_service import (
    PERSONAL_AGENT_DEPROVISION_REQUIRED_MESSAGE as PERSONAL_AGENT_DEPROVISION_REQUIRED_MESSAGE,
)
from hushh_mcp.services.account_service import (
    AccountService,
)
from hushh_mcp.services.actor_identity_service import (
    ActorIdentityAliasError,
    ActorIdentityPhoneClaimConflictError,
    ActorIdentityService,
    ActorIdentitySyncUnavailableError,
)
from hushh_mcp.services.desktop_sign_in_service import DESKTOP_SESSION_CLAIM
from hushh_mcp.services.phone_test_transport import (
    _SIMULATION_PHONE_PREFIX as _SIMULATION_PHONE_PREFIX,
)
from hushh_mcp.services.phone_test_transport import (
    _configured_dev_phone_test_code as _configured_dev_phone_test_code,
)
from hushh_mcp.services.phone_test_transport import (
    _configured_dev_phone_test_numbers as _configured_dev_phone_test_numbers,
)
from hushh_mcp.services.phone_test_transport import (
    _configured_phone_test_code as _configured_phone_test_code,
)
from hushh_mcp.services.phone_test_transport import (
    _configured_phone_test_numbers as _configured_phone_test_numbers,
)
from hushh_mcp.services.phone_test_transport import (
    _normalize_phone_number,
    _require_phone_verification_owner,
    create_phone_test_challenge,
    validate_phone_test_confirmation,
)
from hushh_mcp.services.phone_test_transport import (
    _phone_test_enabled as _phone_test_enabled,
)
from hushh_mcp.services.phone_test_transport import (
    _phone_test_expected_code as _phone_test_expected_code,
)
from hushh_mcp.services.signup_welcome_email_service import (
    deliver_first_account_welcome,
    unsubscribe_welcome_followups,
)
from hushh_mcp.services.support_email_service import get_support_email_service
from hushh_mcp.services.trusted_device_service import (
    TrustedDeviceError,
    TrustedDeviceService,
    trusted_devices_enabled,
)
from hushh_mcp.types import AgentID, UserID

_DEFAULT_GET_SUPPORT_EMAIL_SERVICE = get_support_email_service

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/account", tags=["Account"])
# Terms and Privacy acceptance lives in its own module, mounted under this prefix.
router.include_router(legal_acceptance_router)
router.include_router(lost_vault_router)
router.include_router(phone_recovery_router)
router.include_router(registration_router)


@router.get("/deletion-cleanup")
async def account_deletion_cleanup_status(
    response: Response,
    authorization: str | None = Header(None),
    operation_id: UUID | None = Query(None),
):
    """Discover only this identity's durable cleanup, including after refresh."""
    from hushh_mcp.services import account_deletion_provider_journal as journal

    response.headers["Cache-Control"] = "private, no-store"
    selected = str(operation_id) if operation_id is not None else None
    identity = await run_in_threadpool(
        verify_account_cleanup_status_bearer, authorization, operation_id=selected
    )
    operation = await run_in_threadpool(
        journal.inspect_for_identity, identity, operation_id=selected
    )
    if operation["retry_after_seconds"] is not None:
        response.headers["Retry-After"] = str(operation["retry_after_seconds"])
    return {"operation": operation}


class AccountCleanupContinuation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    operation_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    inventory_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    accept_local_erasure: bool = False


@router.post("/deletion-cleanup/continue")
async def continue_account_deletion_cleanup(
    payload: AccountCleanupContinuation,
    response: Response,
    authorization: str | None = Header(None),
):
    """Confirm local-only erasure or retry safe work for the exact inventory."""
    from hushh_mcp.services import account_deletion_provider_journal as journal

    response.headers["Cache-Control"] = "private, no-store"
    try:
        operation_id = str(UUID(payload.operation_id))
    except ValueError:
        raise HTTPException(
            status_code=422, detail={"code": "ACCOUNT_CLEANUP_OPERATION_INVALID"}
        ) from None
    identity = await run_in_threadpool(
        verify_account_cleanup_bearer, authorization, operation_id=operation_id
    )
    try:
        await run_in_threadpool(
            journal.authorize_continuation,
            identity,
            operation_id=operation_id,
            inventory_sha256=payload.inventory_sha256,
            accept_local_erasure=payload.accept_local_erasure,
        )
    except journal.CleanupOperationNotFound:
        raise HTTPException(status_code=404, detail={"code": "ACCOUNT_CLEANUP_NOT_FOUND"}) from None
    except journal.ProviderCleanupNotReady:
        raise HTTPException(
            status_code=409, detail={"code": "ACCOUNT_CLEANUP_REVIEW_REQUIRED"}
        ) from None
    return {
        "operation": await run_in_threadpool(
            journal.inspect_for_identity, identity, operation_id=operation_id
        )
    }


_WELCOME_NO_STORE_HEADERS = {
    "Cache-Control": "private, no-store, max-age=0",
    "Pragma": "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
}


def _validate_welcome_unsubscribe_body(content_type: str, raw_body: bytes) -> tuple[bool, int]:
    """Validate RFC 8058 or explicit JSON unsubscribe POST payload.

    Returns `(is_valid, error_status)`.
    """
    import json
    from urllib.parse import parse_qsl

    if "\r" in content_type or "\n" in content_type:
        return False, 400
    normalized_type = content_type.split(";", 1)[0].strip().lower()
    if not raw_body:
        return False, 400

    if normalized_type == "application/json":
        try:
            text = raw_body.decode("utf-8")
            parsed = json.loads(text)
        except (UnicodeDecodeError, ValueError):
            return False, 400
        if (
            not isinstance(parsed, dict)
            or set(parsed.keys()) != {"action"}
            or parsed.get("action") != "unsubscribe"
        ):
            return False, 400
        return True, 200

    if normalized_type == "application/x-www-form-urlencoded":
        try:
            text = raw_body.decode("utf-8")
        except UnicodeDecodeError:
            return False, 400
        pairs = parse_qsl(text, keep_blank_values=True)
        if len(pairs) != 1:
            return False, 400
        key, val = pairs[0]
        if (key == "List-Unsubscribe" and val == "One-Click") or (
            key == "action" and val == "unsubscribe"
        ):
            return True, 200
        return False, 400

    if normalized_type == "multipart/form-data":
        from email.parser import BytesParser
        from email.policy import HTTP

        try:
            header_bytes = f"Content-Type: {content_type}\r\n\r\n".encode("latin-1")
            msg = BytesParser(policy=HTTP).parsebytes(header_bytes + raw_body)
            if not msg.is_multipart():
                return False, 400
            parts = list(msg.iter_parts())
            if len(parts) != 1:
                return False, 400
            part = parts[0]
            if part.is_multipart() or part.get_content_maintype() != "text":
                return False, 400
            if part.get_param("name", header="content-disposition") != "List-Unsubscribe":
                return False, 400
            raw_value = part.get_content()
            if not isinstance(raw_value, str):
                return False, 400
            return (True, 200) if raw_value.strip() == "One-Click" else (False, 400)
        except Exception:
            return False, 400

    return False, 415


@router.post("/welcome")
@limiter.limit("6/minute")
async def send_first_account_welcome(
    request: Request,
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Best-effort first-account welcome from one@hushh.ai; routine sign-ins skip."""
    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    app = get_firebase_auth_app()
    if app is None:
        raise HTTPException(
            status_code=503,
            detail={"code": "ACCOUNT_LOOKUP_UNAVAILABLE"},
            headers=_WELCOME_NO_STORE_HEADERS,
        )
    legacy_sender = (
        get_support_email_service()
        if get_support_email_service is not _DEFAULT_GET_SUPPORT_EMAIL_SERVICE
        else None
    )
    try:
        return await deliver_first_account_welcome(
            firebase_uid,
            app=app,
            legacy_notice_sender=legacy_sender,
            mutation_runner=account_firebase_mutations.run,
            set_welcome_claims_fn=account_firebase_mutations.set_welcome_claims,
        )
    except Exception as exc:
        logger.warning("account_welcome.identity_unavailable")
        raise HTTPException(
            status_code=503,
            detail={"code": "ACCOUNT_LOOKUP_UNAVAILABLE"},
            headers=_WELCOME_NO_STORE_HEADERS,
        ) from exc


class SubagentTouchPayload(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    subagent: str = Field(min_length=1, max_length=256)


@router.post("/subagent-touch", include_in_schema=False)
@limiter.limit("30/minute")
async def record_account_subagent_touch(
    request: Request,
    payload: SubagentTouchPayload,
    response: Response,
    uid: str = Depends(require_firebase_auth_read_only),
):
    """Durably enqueue the owner's 1-minute first-use discovery email for `subagent`."""
    from hushh_mcp.services.subagent_discovery_email_service import record_subagent_touch

    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    app = get_firebase_auth_app()
    if app is None:
        return {"queued": False, "reason": "identity_unavailable"}
    try:
        return await asyncio.wait_for(
            record_subagent_touch(uid, payload.subagent, app=app),
            timeout=10,
        )
    except Exception:
        logger.warning("subagent_touch.failed")
        return {"queued": False, "reason": "temporarily_unavailable"}


@router.post("/subagent-email/settle", include_in_schema=False)
@limiter.limit("20/minute")
async def settle_account_subagent_email(
    request: Request,
    response: Response,
    uid: str = Depends(require_firebase_auth_read_only),
):
    """Settle any due (`>=60s`) subagent discovery email for the signed-in owner."""
    from hushh_mcp.services.subagent_discovery_email_service import drain_due_subagent_emails

    response.headers["Cache-Control"] = "private, no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    app = get_firebase_auth_app()
    if app is None:
        return {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 0}
    try:
        return await asyncio.wait_for(
            drain_due_subagent_emails(owner_id=uid, limit=5, app=app),
            timeout=20,
        )
    except Exception:
        logger.warning("subagent_settle.failed")
        return {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 0}


@router.post("/welcome/unsubscribe", include_in_schema=False)
@limiter.limit("20/minute", key_func=get_trusted_forwarded_client_ip)
async def unsubscribe_welcome_email(request: Request, token: str = ""):
    """RFC 8058 & One-domain 1-click opt-out for welcome follow-up preferences."""
    if not token or len(token) > 256:
        raise HTTPException(
            status_code=400, detail="Invalid unsubscribe link", headers=_WELCOME_NO_STORE_HEADERS
        )
    declared_len = request.headers.get("content-length")
    if declared_len is not None:
        if not declared_len.isdigit() or int(declared_len) > 512:
            raise HTTPException(
                status_code=413, detail="Request too large", headers=_WELCOME_NO_STORE_HEADERS
            )
    chunks = bytearray()
    async for chunk in request.stream():
        chunks.extend(chunk)
        if len(chunks) > 512:
            raise HTTPException(
                status_code=413, detail="Request too large", headers=_WELCOME_NO_STORE_HEADERS
            )
    valid_body, err_status = _validate_welcome_unsubscribe_body(
        request.headers.get("content-type", ""), bytes(chunks)
    )
    if not valid_body:
        raise HTTPException(
            status_code=err_status,
            detail="Unsupported media type" if err_status == 415 else "Invalid unsubscribe request",
            headers=_WELCOME_NO_STORE_HEADERS,
        )
    try:
        result = await asyncio.wait_for(unsubscribe_welcome_followups(token), timeout=10)
    except ValueError:
        raise HTTPException(
            status_code=400, detail="Invalid unsubscribe link", headers=_WELCOME_NO_STORE_HEADERS
        ) from None
    except Exception:
        raise HTTPException(
            status_code=503, detail="Unsubscribe not confirmed", headers=_WELCOME_NO_STORE_HEADERS
        ) from None
    return JSONResponse(result, headers=_WELCOME_NO_STORE_HEADERS)


_FIREBASE_PHONE_LOOKUP_TIMEOUT_SECONDS = 3.0
_CLEANUP_INTENT_SETTLEMENT_TIMEOUT_SECONDS = 5.0
_FIREBASE_REVOCATION_CHECK_TIMEOUT_SECONDS = 9.0
_LOCAL_FIREBASE_REVOCATION_CHECK_TIMEOUT_SECONDS = 20.0
_CLEANUP_OIDC_HTTP_TIMEOUT_SECONDS = 4.0
_CLEANUP_OIDC_VERIFY_TIMEOUT_SECONDS = 5.0
_LOST_VAULT_REAUTH_MAX_AGE_SECONDS = 300
_LOST_VAULT_REAUTH_FUTURE_SKEW_SECONDS = 60
_LOST_VAULT_IDENTITY_TIMEOUT_SECONDS = 9.0
_LOST_VAULT_PROVIDER_IDS = frozenset({"google.com", "apple.com"})


def _session_status_auth_timeout_seconds() -> float:
    """Keep the deployed liveness bound tight while allowing local UAT access."""
    environment = str(os.getenv("ENVIRONMENT") or "").strip().lower()
    if environment in {"development", "dev", "local", "local-uatdb"}:
        return _LOCAL_FIREBASE_REVOCATION_CHECK_TIMEOUT_SECONDS
    return _FIREBASE_REVOCATION_CHECK_TIMEOUT_SECONDS


def _verify_account_deletion_cleanup_oidc_token(token: str, audience: str) -> dict[str, Any]:
    """Verify Google OIDC with a hard timeout on the certificate fetch."""
    google_request = GoogleAuthRequest()

    def _bounded_google_request(*args, **kwargs):
        kwargs["timeout"] = _CLEANUP_OIDC_HTTP_TIMEOUT_SECONDS
        return google_request(*args, **kwargs)

    return cast(
        dict[str, Any],
        google_id_token.verify_oauth2_token(token, _bounded_google_request, audience),
    )


async def _require_account_deletion_cleanup_auth(request: Request) -> None:
    """Authenticate the external durable cleanup scheduler with Google OIDC."""
    audience = str(os.getenv("ACCOUNT_DELETION_CLEANUP_AUDIENCE") or "").strip()
    service_account = (
        str(os.getenv("ACCOUNT_DELETION_CLEANUP_SERVICE_ACCOUNT_EMAIL") or "").strip().lower()
    )
    if not audience or not service_account:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ACCOUNT_DELETION_CLEANUP_OIDC_MISSING",
                "message": "Account deletion cleanup is not configured.",
            },
        )

    authorization = str(request.headers.get("authorization") or "").strip()
    token = authorization.removeprefix("Bearer ").strip()
    if not authorization.startswith("Bearer ") or not token or len(token) > 8192:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "ACCOUNT_DELETION_CLEANUP_UNAUTHORIZED",
                "message": "Account deletion cleanup is not authorized.",
            },
        )

    try:
        claims = await asyncio.wait_for(
            run_in_threadpool(
                _verify_account_deletion_cleanup_oidc_token,
                token,
                audience,
            ),
            timeout=_CLEANUP_OIDC_VERIFY_TIMEOUT_SECONDS,
        )
    except (TimeoutError, TransportError):
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ACCOUNT_DELETION_CLEANUP_OIDC_UNAVAILABLE",
                "message": "Account deletion cleanup authentication is temporarily unavailable.",
            },
            headers={"Retry-After": "5"},
        ) from None
    except Exception:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "ACCOUNT_DELETION_CLEANUP_UNAUTHORIZED",
                "message": "Account deletion cleanup is not authorized.",
            },
        ) from None

    email = str(claims.get("email") or "").strip().lower()
    if email != service_account or claims.get("email_verified") is not True:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "ACCOUNT_DELETION_CLEANUP_UNAUTHORIZED",
                "message": "Account deletion cleanup is not authorized.",
            },
        )


@router.post("/deletion-cleanup/drain")
async def drain_account_deletion_cleanup(
    response: Response,
    limit: int = Query(default=25, ge=1, le=100),
    _authorized: None = Depends(_require_account_deletion_cleanup_auth),
):
    """Bounded Cloud Scheduler drain for durable Firebase cleanup intents.

    A release pause stays HTTP 200 (activation requires a 2xx scheduler
    attempt) but is reported, so it is never mistaken for an idle drain.
    """
    response.headers["Cache-Control"] = "private, no-store"
    try:
        report = await drain_account_deletion_cleanup_with_report(limit=limit)
    except Exception as exc:
        logger.exception(
            "account_deletion.cleanup_scheduler_failed error=%s",
            type(exc).__name__,
        )
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ACCOUNT_DELETION_CLEANUP_UNAVAILABLE",
                "message": "Account deletion cleanup is temporarily unavailable.",
            },
        ) from None
    if report.paused_reason is not None:
        await report_paused_drain(report.paused_reason)
    if len(os.getenv("ONE_PLG_WELCOME_EMAIL_SECRET", "")) >= 32:
        try:
            from hushh_mcp.services.subagent_discovery_email_service import (
                drain_due_subagent_emails,
            )

            await asyncio.wait_for(drain_due_subagent_emails(limit=10), timeout=18)
        except Exception:  # noqa: BLE001
            logger.debug("subagent_email.opportunistic_cleanup_drain_skipped", exc_info=True)
        try:
            from hushh_mcp.services.one_lifecycle_reminder_service import (
                drain_lifecycle_reminders,
            )

            await asyncio.wait_for(
                drain_lifecycle_reminders(limit=10, app=get_firebase_auth_app()),
                timeout=12,
            )
        except Exception:  # noqa: BLE001
            logger.warning("lifecycle_reminder.opportunistic_cleanup_drain_skipped", exc_info=True)
    logger.info(
        "account_deletion.cleanup_scheduler_completed settled=%s limit=%s paused_reason=%s",
        report.settled,
        limit,
        report.paused_reason,
    )
    return {
        "success": True,
        "settled": report.settled,
        "limit": limit,
        "paused": report.paused_reason is not None,
        "paused_reason": report.paused_reason,
    }


@router.post("/subagent-email/drain", include_in_schema=False)
async def drain_subagent_discovery_emails_route(
    response: Response,
    limit: int = Query(default=15, ge=1, le=50),
    _authorized: None = Depends(_require_account_deletion_cleanup_auth),
):
    """Bounded OIDC Cloud Scheduler sweep for due (`>=60s`) subagent discovery emails."""
    from hushh_mcp.services.subagent_discovery_email_service import drain_due_subagent_emails

    response.headers["Cache-Control"] = "private, no-store"
    app = get_firebase_auth_app()
    counts = await drain_due_subagent_emails(limit=limit, app=app)
    return {"success": True, **counts}


async def _require_session_status_auth(
    authorization: str | None = Header(None, description="Bearer token with Firebase ID token"),
) -> AccountPrincipal:
    try:
        # This lifecycle probe keeps the global revoked/disabled-token
        # guarantee explicit and adds an endpoint-level request budget. The
        # shared verifier deduplicates and bounds the remote Firebase lookup.
        return await asyncio.wait_for(
            run_in_threadpool(
                verify_firebase_principal,
                authorization,
                check_revoked=True,
            ),
            timeout=_session_status_auth_timeout_seconds(),
        )
    except HTTPException as exc:
        headers = dict(exc.headers or {})
        headers["Cache-Control"] = "private, no-store"
        raise HTTPException(
            status_code=exc.status_code,
            detail=exc.detail,
            headers=headers,
        ) from None
    except TimeoutError:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "AUTH_ACCOUNT_STATUS_UNAVAILABLE",
                "message": "Unable to verify account status. Please retry.",
            },
            headers={"Cache-Control": "private, no-store", "Retry-After": "3"},
        ) from None


@router.get("/session-status")
async def get_account_session_status(
    response: Response,
    principal: AccountPrincipal = Depends(_require_session_status_auth),
):
    """Read-only liveness probe after the auth dependency's lifecycle check."""
    response.headers["Cache-Control"] = "private, no-store"
    return {
        "active": True,
        "firebase_uid": principal.firebase_uid,
        "owner_id": principal.owner_id,
        "account_generation": principal.generation,
    }


class TrustedDeviceAuthorizationRequest(BaseModel):
    redirect_uri: str = Field(min_length=8, max_length=2048)
    code_challenge: str = Field(min_length=43, max_length=128)
    code_challenge_method: Literal["S256"] = "S256"
    device_public_key: str = Field(min_length=80, max_length=2048)
    device_name: str = Field(min_length=1, max_length=100)
    platform: Literal["macos", "windows", "linux"]
    state: str = Field(min_length=16, max_length=512)
    replaces_device_id: str | None = Field(default=None, min_length=24, max_length=96)
    vault_handoff_public_key: str | None = Field(default=None, min_length=40, max_length=64)

    @field_validator("vault_handoff_public_key")
    @classmethod
    def validate_vault_handoff_public_key(cls, value: str | None) -> str | None:
        if value is None:
            return None
        try:
            decoded = base64.b64decode(value, validate=True)
        except (ValueError, TypeError) as exc:
            raise ValueError("vault_handoff_public_key must be base64.") from exc
        if len(decoded) != 32:
            raise ValueError("vault_handoff_public_key must be a 32-byte X25519 key.")
        return value


class TrustedDeviceExchangeRequest(BaseModel):
    code: str = Field(min_length=20, max_length=256)
    code_verifier: str = Field(min_length=43, max_length=128)


class TrustedDeviceSelfEnrollRequest(BaseModel):
    device_public_key: str = Field(alias="devicePublicKey", min_length=80, max_length=2048)
    device_name: str = Field(alias="deviceName", min_length=1, max_length=100)
    platform: Literal["web", "ios", "android"]

    model_config = ConfigDict(populate_by_name=True)


class TrustedDevicePruneWebRequest(BaseModel):
    keep_device_id: str | None = Field(default=None, alias="keepDeviceId", max_length=120)

    model_config = ConfigDict(populate_by_name=True)


class TrustedDeviceVaultHandoffRequest(BaseModel):
    vault_handoff_wrapped_key: str = Field(min_length=40, max_length=64)
    vault_handoff_iv: str = Field(min_length=16, max_length=24)
    vault_handoff_tag: str = Field(min_length=20, max_length=32)
    vault_handoff_sender_public_key: str = Field(min_length=40, max_length=64)
    vault_handoff_alg: Literal["X25519-AES256-GCM"]
    vault_handoff_vault_key_hash: str = Field(pattern=r"^[a-f0-9]{64}$")
    vault_handoff_wrapper_id: str = Field(min_length=1, max_length=128)
    vault_handoff_rp_id: str = Field(min_length=1, max_length=253)

    @field_validator(
        "vault_handoff_wrapped_key",
        "vault_handoff_iv",
        "vault_handoff_tag",
        "vault_handoff_sender_public_key",
    )
    @classmethod
    def validate_handoff_base64(cls, value: str, info: ValidationInfo) -> str:
        try:
            decoded = base64.b64decode(value, validate=True)
        except (ValueError, TypeError) as exc:
            raise ValueError("Vault handoff fields must be base64.") from exc
        expected_lengths = {
            "vault_handoff_wrapped_key": 32,
            "vault_handoff_iv": 12,
            "vault_handoff_tag": 16,
            "vault_handoff_sender_public_key": 32,
        }
        expected_length = expected_lengths.get(info.field_name or "")
        if expected_length is None or len(decoded) != expected_length:
            raise ValueError("Vault handoff fields have an invalid byte length.")
        return value


async def _trusted_device_guard(user_id: str | None = None) -> None:
    # user_id is retained for call-site compatibility; enrollment no longer
    # depends on per-account rollout membership.
    del user_id
    if not trusted_devices_enabled():
        raise HTTPException(
            status_code=404,
            detail={
                "code": "TRUSTED_DEVICE_DISABLED",
                "message": "Trusted-device authorization is not enabled.",
            },
        )
    # Enrollment is open to every signed-in account once the feature is enabled.
    # The remaining controls still apply per request: the kill switch above, the
    # browser-session identity check in _verify_browser_enrollment_identity, the
    # verified-email requirement enforced at exchange, and the PKCE-bound
    # one-time code. The former per-account rollout allowlist has been removed.
    return


def _raise_trusted_device_error(exc: TrustedDeviceError) -> None:
    raise HTTPException(
        status_code=exc.status_code,
        detail={"code": exc.code, "message": exc.message},
    ) from exc


async def _browser_enrollment_claims(
    authorization: str | None, *, approves_device: bool = False
) -> dict[str, Any]:
    """Reject a device-minted Firebase session from approving another device."""
    raw_header = str(authorization or "").strip()
    if not raw_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Invalid Firebase ID token")
    raw_token = raw_header.removeprefix("Bearer ").strip()
    try:
        from firebase_admin import auth as firebase_auth

        claims: dict[str, Any] = await run_in_threadpool(
            firebase_auth.verify_id_token,
            raw_token,
            app=get_firebase_auth_app(),
            check_revoked=True,
        )
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Invalid Firebase ID token") from exc
    if refuse_foreign_review_mint(claims):
        raise HTTPException(status_code=401, detail="Invalid Firebase ID token")
    if carries_review_mint(claims):
        # The device token minted at exchange cannot inherit the review-mint
        # lane claim, so a review session must not be able to create one: it
        # would turn a lane-confined session into an unconfined sign-in.
        raise HTTPException(
            status_code=403,
            detail={
                "code": "TRUSTED_DEVICE_REVIEW_SESSION_REFUSED",
                "message": "A review session cannot approve a trusted device.",
            },
        )
    if (claims.get("firebase") or {}).get("sign_in_provider") == "phone":
        raise HTTPException(
            status_code=403,
            detail={
                "code": "AUTH_INDEPENDENT_SIGN_IN_REQUIRED",
                "message": "Sign in with Google or Apple before approving a device.",
            },
        )
    if str(claims.get("trusted_device_id") or "").strip():
        raise HTTPException(
            status_code=403,
            detail={
                "code": "TRUSTED_DEVICE_BROWSER_APPROVAL_REQUIRED",
                "message": "Approve a trusted device from your signed-in browser session.",
            },
        )
    if approves_device and claims.get(DESKTOP_SESSION_CLAIM):
        # A desktop session came from one browser approval and must not chain
        # into approving others. It may still enroll its own installation.
        raise HTTPException(
            status_code=403,
            detail={
                "code": "DESKTOP_SESSION_BROWSER_APPROVAL_REQUIRED",
                "message": "Approve this from One in your browser.",
            },
        )
    return claims


async def _browser_claims_owner(claims: dict[str, Any]) -> str:
    if os.getenv("ACCOUNT_GENERATION_ADMISSION_ENABLED", "").strip().lower() == "true":
        try:
            principal = await run_in_threadpool(
                AccountGenerationService.resolve_verified_identity, claims, lane=current_auth_lane()
            )
            return principal.owner_id
        except AccountGenerationRefused:
            raise HTTPException(status_code=401, detail="Invalid Firebase ID token") from None
        except Exception:
            raise HTTPException(
                status_code=503, detail={"code": "AUTH_SESSION_STATUS_UNAVAILABLE"}
            ) from None
    return str(claims.get("uid") or claims.get("sub") or "").strip()


async def _verify_browser_enrollment_identity(
    authorization: str | None, *, approves_device: bool = False
) -> str:
    claims = await _browser_enrollment_claims(authorization, approves_device=approves_device)
    return await _browser_claims_owner(claims)


async def _verified_account_email(user_id: str) -> str:
    """Return the server-verified display identity for a trusted device.

    Hermes stores this value locally only to make an already-authorized account
    recognizable.  It is intentionally obtained from Firebase after the
    one-time code is consumed; a browser query parameter or client-supplied
    label must never become identity authority.
    """
    app = get_firebase_auth_app()
    if app is None:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "FIREBASE_ADMIN_UNAVAILABLE",
                "message": "Verified account identity is unavailable.",
            },
        )
    try:
        from firebase_admin import auth as firebase_auth

        identity_uid = user_id
        if re.fullmatch(r"acct_[0-9a-f]{32}", user_id):
            identity_uid = await run_in_threadpool(
                AccountGenerationService.firebase_identity_for_owner, user_id
            )
        record = await run_in_threadpool(firebase_auth.get_user, identity_uid, app=app)
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "TRUSTED_DEVICE_ACCOUNT_LOOKUP_FAILED",
                "message": "Verified account identity is unavailable.",
            },
        ) from exc
    email = str(getattr(record, "email", "") or "").strip()
    if not email or not bool(getattr(record, "email_verified", False)):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "TRUSTED_DEVICE_VERIFIED_EMAIL_REQUIRED",
                "message": "A verified email address is required to connect a trusted device.",
            },
        )
    return email


async def _verified_account_phone(user_id: str) -> None:
    """Require the same durable phone admission claim as One's browser flow."""
    identity = (await ActorIdentityService().get_many([user_id])).get(user_id) or {}
    if identity.get("phone_verified") is not True:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "TRUSTED_DEVICE_VERIFIED_PHONE_REQUIRED",
                "message": "A verified phone number is required to connect a trusted device.",
            },
        )


@router.post("/trusted-device-authorizations")
async def create_trusted_device_authorization(
    payload: TrustedDeviceAuthorizationRequest,
    firebase_uid: str = Depends(require_firebase_auth),
    authorization: str | None = Header(None, alias="Authorization"),
):
    """Approve a PKCE-bound Hermes installation for the signed-in account."""
    await _trusted_device_guard(firebase_uid)
    # Fail before persisting an authorization/device record when the account
    # cannot later be shown as a verified local identity in Hermes.
    await _verified_account_email(firebase_uid)
    await _verified_account_phone(firebase_uid)
    browser_uid = await _verify_browser_enrollment_identity(authorization, approves_device=True)
    if browser_uid != firebase_uid:
        raise HTTPException(status_code=401, detail="Invalid Firebase ID token")
    from hushh_mcp.services.pod_binding_contract import CROSS_PLATFORM_DESKTOP_PLATFORMS

    pod_row = None
    if payload.platform in CROSS_PLATFORM_DESKTOP_PLATFORMS:
        from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

        pod_row = await PersonalAgentRegistryRepo().get(firebase_uid)
    try:
        device_authorization = await run_in_threadpool(
            TrustedDeviceService().create_authorization,
            user_id=firebase_uid,
            redirect_uri=payload.redirect_uri,
            code_challenge=payload.code_challenge,
            device_public_key=payload.device_public_key,
            device_name=payload.device_name,
            platform=payload.platform,
            state=payload.state,
            replaces_device_id=payload.replaces_device_id,
            pod_row=pod_row,
        )
    except TrustedDeviceError as exc:
        _raise_trusted_device_error(exc)
    return {
        "authorization_id": device_authorization.authorization_id,
        "device_id": device_authorization.device_id,
        "redirect_uri": device_authorization.redirect_uri,
        "redirect_url": device_authorization.redirect_url,
        "expires_at": device_authorization.expires_at,
        "replaces_device_id": device_authorization.replaces_device_id,
        # This public key is validated and echoed from the authenticated
        # approval request. The browser may use it to seal the locally
        # unlocked vault key directly to Hermes; the server never receives the
        # resulting plaintext.
        "vault_handoff_public_key": payload.vault_handoff_public_key,
    }


@router.post("/trusted-devices/self-enroll")
async def trusted_device_self_enroll(
    payload: TrustedDeviceSelfEnrollRequest,
    firebase_uid: str = Depends(require_firebase_auth),
    authorization: str | None = Header(None, alias="Authorization"),
):
    """Enroll this signed-in app installation without granting Puppy authority."""
    await _trusted_device_guard(firebase_uid)
    browser_uid = await _verify_browser_enrollment_identity(authorization)
    if browser_uid != firebase_uid:
        raise HTTPException(status_code=401, detail="Invalid Firebase ID token")
    try:
        return await run_in_threadpool(
            TrustedDeviceService().self_enroll,
            user_id=firebase_uid,
            device_public_key=payload.device_public_key,
            device_name=payload.device_name,
            platform=payload.platform,
        )
    except TrustedDeviceError as exc:
        _raise_trusted_device_error(exc)


@router.post("/trusted-devices/prune-web")
async def trusted_device_prune_web(
    payload: TrustedDevicePruneWebRequest | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
    authorization: str | None = Header(None, alias="Authorization"),
):
    """Revoke dormant web browser sessions while leaving linked computers/apps intact."""
    browser_uid = await _verify_browser_enrollment_identity(authorization)
    if browser_uid != firebase_uid:
        raise HTTPException(status_code=401, detail="Invalid Firebase ID token")
    keep_device_id = payload.keep_device_id if payload is not None else None
    try:
        return await run_in_threadpool(
            TrustedDeviceService().prune_web_devices,
            user_id=firebase_uid,
            keep_device_id=keep_device_id,
        )
    except TrustedDeviceError as exc:
        _raise_trusted_device_error(exc)


@router.post("/trusted-device-authorizations/{authorization_id}/vault-handoff")
async def attach_trusted_device_vault_handoff(
    authorization_id: str,
    payload: TrustedDeviceVaultHandoffRequest,
    firebase_uid: str = Depends(require_firebase_auth),
    authorization: str | None = Header(None, alias="Authorization"),
):
    """Attach ciphertext for atomic delivery through the PKCE exchange."""
    await _trusted_device_guard(firebase_uid)
    browser_uid = await _verify_browser_enrollment_identity(authorization, approves_device=True)
    if browser_uid != firebase_uid:
        raise HTTPException(status_code=401, detail="Invalid Firebase ID token")
    try:
        await run_in_threadpool(
            TrustedDeviceService().attach_vault_handoff,
            authorization_id=authorization_id,
            user_id=firebase_uid,
            handoff=payload.model_dump(),
        )
    except TrustedDeviceError as exc:
        _raise_trusted_device_error(exc)
    return {"attached": True}


@router.post("/trusted-device-authorizations/exchange")
async def exchange_trusted_device_authorization(payload: TrustedDeviceExchangeRequest):
    """Consume a one-time PKCE code and mint a Firebase custom token."""
    await _trusted_device_guard()
    try:
        device = await run_in_threadpool(
            TrustedDeviceService().exchange_authorization,
            code=payload.code,
            code_verifier=payload.code_verifier,
        )
    except TrustedDeviceError as exc:
        _raise_trusted_device_error(exc)

    app = get_firebase_auth_app()
    if app is None:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "FIREBASE_ADMIN_UNAVAILABLE",
                "message": "Identity token issuance is unavailable.",
            },
        )
    try:
        from firebase_admin import auth as firebase_auth

        account_email = await _verified_account_email(str(device["user_id"]))
        identity_uid, binding = await run_in_threadpool(
            AccountGenerationService.custom_session_binding,
            str(device["user_id"]),
            lane=current_auth_lane(),
        )
        custom_token = await run_in_threadpool(
            firebase_auth.create_custom_token,
            identity_uid,
            {**binding, "trusted_device_id": device["device_id"]},
            app=app,
        )
    except Exception:
        logger.exception("trusted_device.custom_token_failed")
        raise HTTPException(
            status_code=500,
            detail={
                "code": "TRUSTED_DEVICE_TOKEN_ISSUANCE_FAILED",
                "message": "The trusted-device identity token could not be issued.",
            },
        )
    token = custom_token.decode("utf-8") if isinstance(custom_token, bytes) else str(custom_token)
    response: dict[str, Any] = {
        "firebase_custom_token": token,
        "device_id": device["device_id"],
        "user_id": device["user_id"],
        "account_email": account_email,
        "replaced_device_id": device.get("replaced_device_id"),
    }
    if device.get("vault_handoff"):
        response.update(
            authorization_id=device.get("authorization_id"),
            authorization_expires_at=device.get("authorization_expires_at"),
            vault_handoff=device.get("vault_handoff"),
        )
    return response


@router.get("/trusted-devices")
async def list_trusted_devices(firebase_uid: str = Depends(require_firebase_auth)):
    # Recovery remains available after rollout is disabled or membership is
    # removed. The authenticated user can only list their own device records.
    devices = await run_in_threadpool(TrustedDeviceService().list_devices, user_id=firebase_uid)
    from hushh_mcp.services.device_action_service import pending_for_owner

    return {"devices": devices, "pending_revocations": await pending_for_owner(firebase_uid)}


class PodBindingIssueRequest(BaseModel):
    puppy_inference: bool = Field(default=False, alias="puppyInference")


class PuppyAccessRequest(BaseModel):
    enabled: bool


class PuppyModelSelectionRequest(BaseModel):
    request_id: str = Field(alias="requestId", min_length=8, max_length=80)
    model: str = Field(min_length=1, max_length=120)
    catalog_version: str = Field(alias="catalogVersion", min_length=64, max_length=64)
    expected_version: int = Field(alias="expectedVersion", ge=0, strict=True)


class PuppyModelSelectionAck(BaseModel):
    id: str = Field(min_length=8, max_length=80)
    version: int = Field(ge=1, strict=True)
    result: Literal["applied", "refused"]
    reason: str = Field(default="", max_length=40)
    proof: str = Field(min_length=1, max_length=2048)


@router.get("/trusted-devices/{device_id}/pod-binding")
async def read_pod_binding(
    device_id: str,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Read this owner's current signed binding for one active trusted device."""
    await _trusted_device_guard(firebase_uid)
    from hushh_mcp.services.pod_binding_service import PodBindingError, PodBindingService

    try:
        binding = await PodBindingService().latest(user_id=firebase_uid, device_id=device_id)
    except PodBindingError as exc:
        raise HTTPException(
            status_code=exc.status,
            detail={"code": exc.code, "message": exc.message},
        ) from exc
    if binding is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "POD_BINDING_NOT_ISSUED", "message": "No active pod binding exists."},
        )
    return binding


@router.post("/trusted-devices/{device_id}/pod-binding")
async def issue_pod_binding(
    device_id: str,
    payload: PodBindingIssueRequest = Body(default_factory=PodBindingIssueRequest),
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Issue a higher-version binding for this owner and their selected pod."""
    await _trusted_device_guard(firebase_uid)
    from hushh_mcp.services.pod_binding_service import PodBindingError, PodBindingService

    try:
        return await PodBindingService().issue(
            user_id=firebase_uid,
            device_id=device_id,
            puppy_inference=payload.puppy_inference,
        )
    except PodBindingError as exc:
        raise HTTPException(
            status_code=exc.status,
            detail={"code": exc.code, "message": exc.message},
        ) from exc


class PodTombstoneRequest(BaseModel):
    intent: dict[str, Any]
    signature: str = Field(min_length=1, max_length=2048)


@router.post("/trusted-devices/{device_id}/pod-tombstone")
async def courier_pod_tombstone(
    device_id: str,
    payload: PodTombstoneRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Queue the app-signed owner intent; this endpoint cannot mint revocations."""
    from hushh_mcp.services.pod_binding_service import PodBindingError, PodBindingService

    try:
        return await PodBindingService().courier_tombstone(
            user_id=firebase_uid,
            device_id=device_id,
            intent=payload.intent,
            signature=payload.signature,
        )
    except PodBindingError as exc:
        raise HTTPException(
            status_code=exc.status,
            detail={"code": exc.code, "message": exc.message},
        ) from exc


@router.get("/trusted-devices/{device_id}/puppy-access")
async def get_puppy_access(
    device_id: str,
    token_data: dict = Depends(require_vault_owner_token),
):
    from hushh_mcp.services.pod_binding_service import PodBindingError, PodBindingService

    try:
        return await PodBindingService().get_puppy_access(
            user_id=token_data["user_id"], device_id=device_id
        )
    except PodBindingError as exc:
        raise HTTPException(
            status_code=exc.status, detail={"code": exc.code, "message": exc.message}
        ) from exc


@router.put("/trusted-devices/{device_id}/puppy-access")
async def set_puppy_access(
    device_id: str,
    payload: PuppyAccessRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    """Only a vault-unlocked owner may grant or withdraw Puppy inference."""
    from hushh_mcp.services.pod_binding_service import PodBindingError, PodBindingService

    try:
        return await PodBindingService().set_puppy_access(
            user_id=token_data["user_id"], device_id=device_id, enabled=payload.enabled
        )
    except PodBindingError as exc:
        raise HTTPException(
            status_code=exc.status, detail={"code": exc.code, "message": exc.message}
        ) from exc


@router.post("/trusted-devices/{device_id}/puppy-activation")
async def activate_puppy(device_id: str, token_data: dict = Depends(require_vault_owner_token)):
    from hushh_mcp.services.pod_binding_service import PodBindingError
    from hushh_mcp.services.puppy_activation import request_activation

    try:
        return await request_activation(token_data["user_id"], device_id)
    except PodBindingError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code, "message": exc.message}) from None


@router.get("/trusted-devices/{device_id}/puppy-model-selection")
async def read_puppy_model_selection(
    device_id: str,
    token_data: dict = Depends(require_vault_owner_token),
):
    """Read the owner's last device-default command and its observed outcome."""
    from hushh_mcp.services.pod_binding_service import PodBindingError
    from hushh_mcp.services.puppy_model_selection import PuppyModelSelectionService

    try:
        return await PuppyModelSelectionService().read(
            user_id=token_data["user_id"],
            device_id=device_id,
        )
    except PodBindingError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code, "message": exc.message}) from None


@router.post("/trusted-devices/{device_id}/puppy-model-selection")
async def request_puppy_model_selection(
    device_id: str,
    payload: PuppyModelSelectionRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    """Queue one exact owner-approved local model; only the device may apply it."""
    from hushh_mcp.services.pod_binding_service import PodBindingError
    from hushh_mcp.services.puppy_model_selection import PuppyModelSelectionService

    try:
        return await PuppyModelSelectionService().request(
            user_id=token_data["user_id"],
            device_id=device_id,
            request_id=payload.request_id,
            model=payload.model,
            catalog_version=payload.catalog_version,
            expected_version=payload.expected_version,
        )
    except PodBindingError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code, "message": exc.message}) from None


@router.post("/trusted-devices/{device_id}/puppy-model-selection/ack")
async def acknowledge_puppy_model_selection(
    device_id: str,
    payload: PuppyModelSelectionAck,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """A signed receipt from the enrolled device key; Firebase alone is insufficient."""
    from hushh_mcp.services.pod_binding_service import PodBindingError
    from hushh_mcp.services.puppy_model_selection import PuppyModelSelectionService

    try:
        return await PuppyModelSelectionService().acknowledge(
            user_id=firebase_uid,
            device_id=device_id,
            request_id=payload.id,
            version=payload.version,
            result=payload.result,
            reason=payload.reason,
            proof=payload.proof,
        )
    except PodBindingError as exc:
        raise HTTPException(exc.status, detail={"code": exc.code, "message": exc.message}) from None


@router.post("/trusted-devices/{device_id}/puppy-inference-grant")
async def issue_puppy_inference_grant(
    device_id: str,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Issue the short-lived compatibility relay capability for an active BYOC pod."""
    await _trusted_device_guard(firebase_uid)
    from hushh_mcp.consent.token import issue_token
    from hushh_mcp.constants import ConsentScope
    from hushh_mcp.services.compute_backend import is_owner_cloud_target
    from hushh_mcp.services.consent_db import ConsentDBService
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    try:
        row = await PersonalAgentRegistryRepo().get(firebase_uid)
    except Exception:  # noqa: BLE001 - a failed lookup is never BYOC proof
        logger.warning("puppy.inference_placement_lookup_failed")
        raise HTTPException(
            status_code=503,
            detail={"code": "PUPPY_PLACEMENT_UNAVAILABLE", "message": "Pod status is unavailable."},
        ) from None
    metadata = row.get("backend_metadata") if isinstance(row, dict) else None
    pod_url = str((metadata or {}).get("url") or "").strip() if isinstance(metadata, dict) else ""
    if (
        not isinstance(row, dict)
        or not is_owner_cloud_target(row.get("deployment_target"))
        or str(row.get("status") or "").strip() != "provisioned"
        or not pod_url.startswith("https://")
        or not str(row.get("pod_key_id") or "").strip()
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "PUPPY_REQUIRES_BYOC_POD",
                "message": "Puppy inference requires an active pod in your own Google Cloud project.",
            },
        )
    if not await run_in_threadpool(
        TrustedDeviceService().is_active_device,
        user_id=firebase_uid,
        device_id=device_id,
    ):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "TRUSTED_DEVICE_NOT_ACTIVE",
                "message": "The trusted device is not active.",
            },
        )

    from hushh_mcp.services.pod_binding_service import PodBindingService

    if not PodBindingService.puppy_access_approved(row, device_id):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "PUPPY_OWNER_APPROVAL_REQUIRED",
                "message": "The owner has not enabled Puppy access for this device and pod.",
            },
        )

    scope = ConsentScope.CAP_PUPPY_INFERENCE.value
    agent_id = f"device:{device_id}"
    token = issue_token(
        user_id=UserID(firebase_uid),
        agent_id=AgentID(agent_id),
        scope=scope,
        expires_in_ms=15 * 60 * 1000,
    )
    try:
        await ConsentDBService().insert_event(
            user_id=firebase_uid,
            agent_id=agent_id,
            scope=scope,
            action="CONSENT_GRANTED",
            token_id=token.token,
            expires_at=token.expires_at,
            scope_description="Puppy inference through the owner's BYOC pod",
            metadata={
                "grant_kind": "puppy_inference",
                "deployment_target": str(row.get("deployment_target") or "").strip(),
            },
        )
    except Exception:  # noqa: BLE001 - never return an unrecorded inference capability
        from hushh_mcp.consent.token import revoke_token

        revoke_token(token.token)
        logger.warning("puppy.inference_grant_record_failed")
        raise HTTPException(
            status_code=503,
            detail={
                "code": "PUPPY_GRANT_UNAVAILABLE",
                "message": "Puppy inference access is unavailable.",
            },
        ) from None
    return {
        "device_id": device_id,
        "scope": scope,
        "token": token.token,
        "expires_at": token.expires_at,
    }


@router.get("/trusted-devices/{device_id}/status")
async def trusted_device_status(
    device_id: str,
    firebase_uid: str = Depends(require_firebase_auth),
    afterActivationId: str | None = None,
):
    if afterActivationId is not None:
        from hushh_mcp.services.puppy_activation import wait_for_activation

        return await wait_for_activation(
            firebase_uid, device_id, afterActivationId, _read_trusted_device_status
        )
    return await _read_trusted_device_status(device_id, firebase_uid)


async def _read_trusted_device_status(device_id: str, firebase_uid: str):
    """Own-device liveness read for the native Hermes runtime.

    Firebase-authed: the device keeps a user-level Firebase session after
    revoke, so a device-token gate would be unreachable exactly when the answer
    is 'revoked'. Fail-closed: a DB error is a 503, never a defaulted 'active'.
    Grants nothing; every vault call still gates on the device-bound owner token
    re-checked against is_trusted_device_active.
    """
    try:
        status = await run_in_threadpool(
            TrustedDeviceService().device_status,
            user_id=firebase_uid,
            device_id=device_id,
        )
    except Exception:
        logger.exception("trusted_device.status_lookup_failed")
        raise HTTPException(
            status_code=503,
            detail={
                "code": "TRUSTED_DEVICE_STATUS_UNAVAILABLE",
                "message": "Trusted-device status is temporarily unavailable.",
            },
        ) from None
    if status is None:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "TRUSTED_DEVICE_UNKNOWN",
                "message": "No such trusted device for this account.",
            },
        )
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
    from hushh_mcp.services.puppy_activation import current_activation

    hint = None
    if status.get("status") == "active":
        try:
            row = await PersonalAgentRegistryRepo().get(firebase_uid)
            hint = current_activation(row, device_id) if row else None
        except Exception:
            # A wake hint is advisory. Failure cannot imply revocation or widen a grant.
            pass
    selection = None
    if status.get("status") == "active":
        try:
            from hushh_mcp.services.puppy_model_selection import PuppyModelSelectionService

            selection = await PuppyModelSelectionService().pending(
                user_id=firebase_uid,
                device_id=device_id,
            )
        except Exception:
            # A control-command lookup cannot turn a valid device status into
            # a false revocation. The next poll retries; owner read shows expiry.
            logger.warning("trusted_device.puppy_model_selection_unavailable")
    return {
        **status,
        "server_time_ms": int(time.time() * 1000),
        "puppyActivation": hint,
        "puppyModelSelection": selection,
    }


@router.post("/trusted-devices/{device_id}/seal-ack")
async def trusted_device_seal_ack(
    device_id: str,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Advisory seal confirmation from the native runtime after a remote revoke.

    Firebase-authed only, with NO device signature: the device P-256 key is
    zeroized during seal, so a post-seal signature is unsatisfiable and a static
    one would be replayable. The ack is device-reported telemetry, never proof
    of sealing and never authorization. The server stamps its own sealed_at, can
    only stamp an already-revoked row, and enforcement never consults sealed_at.
    """
    try:
        result = await run_in_threadpool(
            TrustedDeviceService().seal_device,
            user_id=firebase_uid,
            device_id=device_id,
        )
    except Exception:
        logger.exception("trusted_device.seal_ack_failed")
        raise HTTPException(
            status_code=503,
            detail={
                "code": "TRUSTED_DEVICE_STATUS_UNAVAILABLE",
                "message": "Trusted-device status is temporarily unavailable.",
            },
        ) from None
    if result is None:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "TRUSTED_DEVICE_UNKNOWN",
                "message": "No such trusted device for this account.",
            },
        )
    return result


def _heartbeat_snapshot(body: Any) -> dict[str, Any]:
    """Read the telemetry out of a heartbeat body, flat or wrapped.

    The route deliberately does NOT validate the body with a typed model. The
    heartbeat is advisory telemetry whose one load-bearing effect is stamping
    ``last_heartbeat_at``, and the service allow-list (``_safe_heartbeat``)
    already keeps only known scalar fields, truncates text and drops
    out-of-range numbers. A typed model with bounds in front of it turned one
    over-long value into a 422 for the WHOLE beat: a 121-character model id
    made every push fail, the device read as gone in One while it was healthy,
    and the failure was silent because telemetry never raises on the device.
    Sanitising per field costs that field; rejecting per request costs the
    signal.

    Two body shapes are read. Hermes builds from 2026-08-28 (when the
    heartbeat first shipped) to 2026-09-03 posted the snapshot wrapped as
    ``{"heartbeat": {...}}``; later builds post it flat. Top-level keys win
    over the wrapped block on a shared key, and only one level is unwrapped.
    A body that is not an object is an empty reading, which still stamps the
    beat: liveness is the signal, the fields are extras.
    """
    if not isinstance(body, dict):
        return {}
    wrapped = body.get("heartbeat")
    inner = (
        {key: value for key, value in wrapped.items() if key != "heartbeat"}
        if isinstance(wrapped, dict)
        else {}
    )
    flat = {key: value for key, value in body.items() if key != "heartbeat"}
    return {**inner, **flat}


@router.post("/trusted-devices/{device_id}/heartbeat")
async def trusted_device_heartbeat(
    device_id: str,
    payload: Any = Body(default=None),
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Liveness heartbeat from a running trusted device.

    Answers "is this agent reachable right now?", which last_synced_at cannot:
    that column only advances when the device pulls the sync channel, so a
    running-but-idle agent reads as stale.

    Firebase-authed, matching the own-device status read: the device keeps a
    user-level session, and a heartbeat grants nothing, so it needs no device
    signature. Purely advisory telemetry -- the server stamps its own timestamp,
    updates only an active row so a revoked device can never appear live, and
    enforcement never consults it. Trust stays decided by status and
    is_trusted_device_active.
    """
    snapshot = _heartbeat_snapshot(payload)
    try:
        await run_in_threadpool(
            TrustedDeviceService().record_heartbeat,
            user_id=firebase_uid,
            device_id=device_id,
            snapshot=snapshot,
        )
    except Exception:
        logger.exception("trusted_device.heartbeat_failed")
        raise HTTPException(
            status_code=503,
            detail={
                "code": "TRUSTED_DEVICE_STATUS_UNAVAILABLE",
                "message": "Trusted-device status is temporarily unavailable.",
            },
        ) from None
    return {"recorded": True, "server_time_ms": int(time.time() * 1000)}


@router.post("/trusted-devices/{device_id}/challenge")
async def create_trusted_device_challenge(
    device_id: str,
    firebase_uid: str = Depends(require_firebase_auth),
):
    await _trusted_device_guard(firebase_uid)
    try:
        return await run_in_threadpool(
            TrustedDeviceService().create_challenge,
            user_id=firebase_uid,
            device_id=device_id,
        )
    except TrustedDeviceError as exc:
        _raise_trusted_device_error(exc)


@router.delete("/trusted-devices/{device_id}")
async def revoke_trusted_device(
    device_id: str,
    payload: Any = Body(default=None),
    firebase_uid: str = Depends(require_firebase_auth),
    authorization: str | None = Header(None),
):
    from api.routes.account_phone_recovery import require_recovery_signin
    from hushh_mcp.services import device_action_service
    from hushh_mcp.services.phone_recovery_state import refuse

    try:
        payload = DeviceActionConfirmRequest.model_validate(payload)
    except ValueError:
        # Never reflect a rejected OTP/JWT through FastAPI validation details.
        raise refuse("DEVICE_ACTION_PROOF_REQUIRED", 403)
    await require_recovery_signin(authorization, firebase_uid)
    return await device_action_service.confirm(
        firebase_uid,
        device_id,
        str(payload.operation_id),
        phone_id_token=payload.phone_id_token,
        test_code=payload.test_code,
        revoke=_revoke_trusted_device,
    )


async def _revoke_trusted_device(device_id: str, firebase_uid: str):
    from api.routes.account_device_revocation import revoke

    return await revoke(
        device_id,
        firebase_uid,
        devices=TrustedDeviceService(),
        run=run_in_threadpool,
        logger=logger,
    )


async def _settle_trusted_device_revocation(device_id: str, firebase_uid: str):
    from api.routes.account_device_revocation import settle

    return await settle(
        device_id,
        firebase_uid,
        devices=TrustedDeviceService(),
        run=run_in_threadpool,
        logger=logger,
    )


class IdentityRefreshRequest(BaseModel):
    verified_phone_number: str | None = Field(default=None, pattern=r"^\+[1-9][0-9]{6,14}$")


@router.get("/identity")
async def read_account_identity(
    response: Response,
    owner_id: str = Depends(require_firebase_auth_read_only),
):
    """Read the admitted owner's committed identity without provider sync or writes."""
    response.headers["Cache-Control"] = "private, no-store"
    try:
        identities = await ActorIdentityService().get_many([owner_id])
    except Exception as exc:
        logger.warning("account.identity.read_unavailable error=%s", type(exc).__name__)
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ACCOUNT_IDENTITY_UNAVAILABLE",
                "message": "Account details are temporarily unavailable. Please retry.",
            },
            headers={"Cache-Control": "private, no-store"},
        ) from None
    return {"success": True, "user_id": owner_id, "identity": identities.get(owner_id)}


@router.post("/identity/refresh")
async def refresh_account_identity(
    firebase_uid: str = Depends(require_firebase_auth),
    force: bool = True,
    require_success: bool = False,
    request: IdentityRefreshRequest | None = Body(default=None),
):
    """Refresh the backend account identity shadow from Firebase Auth.

    When ``force`` is false the cached identity shadow is returned if it is
    fresh, avoiding a synchronous Firebase Auth round-trip and DB upsert. This
    keeps cached callers (such as the phone-mandate guard) fast while
    callers that need guaranteed freshness keep the default forced refresh.
    """
    if request and request.verified_phone_number is not None:
        try:
            identity = await ActorIdentityService().finalize_verified_phone_from_firebase(
                firebase_uid, request.verified_phone_number
            )
        except ActorIdentityPhoneClaimConflictError:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "PHONE_ALREADY_VERIFIED",
                    "message": "This phone is verified for another account.",
                },
            ) from None
        except ValueError:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "PHONE_VERIFICATION_CHANGED",
                    "message": "The verified phone changed. Please retry.",
                },
            ) from None
        except Exception as exc:
            logger.warning(
                "account.identity.phone_finalize_unavailable error=%s", type(exc).__name__
            )
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "IDENTITY_PROVIDER_UNAVAILABLE",
                    "message": "Account verification is temporarily unavailable. Please retry.",
                },
            ) from None
    elif require_success:
        try:
            identity = await ActorIdentityService().sync_from_firebase(
                firebase_uid, force=True, require_success=True
            )
            if identity is None:
                raise ActorIdentitySyncUnavailableError()
        except Exception as exc:
            logger.warning("account.identity.refresh_unavailable error=%s", type(exc).__name__)
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "IDENTITY_PROVIDER_UNAVAILABLE",
                    "message": "Account verification is temporarily unavailable. Please retry.",
                },
            ) from None
    else:
        identity = await ActorIdentityService().sync_from_firebase(firebase_uid, force=force)
    return {
        "success": True,
        "user_id": firebase_uid,
        "identity": identity,
    }


class DisplayNameUpdateRequest(BaseModel):
    display_name: str = Field(min_length=1, max_length=120)


@router.patch("/identity/display-name")
async def update_account_display_name(
    request: DisplayNameUpdateRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Change the person's display name at Firebase Auth and re-sync the shadow.

    Validated (2-60 chars, no control characters, no links or handles); the
    response carries the refreshed identity like ``/identity/refresh``.
    """
    service = ActorIdentityService()
    try:
        identity = await service.update_display_name(firebase_uid, request.display_name)
    except ValueError as exc:
        raise HTTPException(
            status_code=422, detail={"code": "DISPLAY_NAME_INVALID", "message": str(exc)}
        ) from None
    except account_firebase_mutations.FirebaseMutationTransportError:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "DISPLAY_NAME_OUTCOME_UNCERTAIN",
                "message": "We couldn't confirm the name change. Refresh your profile before trying again.",
            },
        ) from None
    except RuntimeError as exc:
        raise HTTPException(
            status_code=503, detail={"code": "IDENTITY_PROVIDER_UNAVAILABLE", "message": str(exc)}
        ) from None
    except Exception as exc:  # noqa: BLE001 - provider SDK errors are opaque
        logger.warning("account.display_name.update_failed error=%s", type(exc).__name__)
        raise HTTPException(
            status_code=502,
            detail={
                "code": "DISPLAY_NAME_UPDATE_FAILED",
                "message": "Could not update the display name.",
            },
        ) from None
    identity = dict(identity or {})
    shadow_sync = str(identity.pop("shadow_sync", "synced") or "synced")
    display_name = str(identity.get("display_name") or "").strip() or None
    if shadow_sync == "pending":
        # The provider committed; the shadow has not caught up. Do not hand the
        # client a partial row to cache (it would drop phone/email it already
        # knows); ``identity: null`` makes it re-fetch, and ``display_name``
        # carries the value the provider now holds.
        identity = None
    return {
        "success": True,
        "user_id": firebase_uid,
        "identity": identity or None,
        "display_name": display_name,
        "shadow_sync": shadow_sync,
    }


class AvatarUploadRequest(BaseModel):
    image_data_url: str = Field(min_length=32, max_length=600_000)


# Client uploads a small, already-resized (~256px) image as a data URL.
_AVATAR_DATA_URL_PATTERN = re.compile(r"^data:image/(png|jpe?g|webp);base64,")
_AVATAR_MAX_DECODED_BYTES = 300 * 1024


@router.post("/avatar")
async def upload_account_avatar(
    request: AvatarUploadRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Store an app-owned avatar override for the signed-in actor.

    The stored data URL takes precedence over the Firebase photo on reads and
    survives Firebase identity syncs.
    """
    data_url = request.image_data_url.strip()
    if not _AVATAR_DATA_URL_PATTERN.match(data_url):
        raise HTTPException(
            status_code=400,
            detail={
                "code": "AVATAR_INVALID_DATA_URL",
                "message": "Avatar must be a PNG, JPEG, or WebP image data URL.",
            },
        )

    encoded_payload = data_url.split(",", 1)[1]
    try:
        decoded = base64.b64decode(encoded_payload, validate=True)
    except (ValueError, TypeError) as exc:
        raise HTTPException(
            status_code=400,
            detail={
                "code": "AVATAR_INVALID_BASE64",
                "message": "Avatar image data is not valid base64.",
            },
        ) from exc

    if len(decoded) > _AVATAR_MAX_DECODED_BYTES:
        raise HTTPException(
            status_code=413,
            detail={
                "code": "AVATAR_TOO_LARGE",
                "message": "Avatar image exceeds the 300KB limit.",
            },
        )

    identity = await ActorIdentityService().set_custom_photo_url(
        firebase_uid, request.image_data_url
    )
    if not identity:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "AVATAR_PERSISTENCE_UNAVAILABLE",
                "message": "Avatar was accepted but could not be persisted.",
            },
        )
    return {"success": True, "identity": identity}


@router.delete("/avatar")
async def delete_account_avatar(
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Clear the app-owned avatar override, reverting to the Firebase photo."""
    identity = await ActorIdentityService().set_custom_photo_url(firebase_uid, None)
    if not identity:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "AVATAR_PERSISTENCE_UNAVAILABLE",
                "message": "Avatar removal could not be persisted.",
            },
        )
    return {"success": True, "identity": identity}


class DeleteAccountRequest(BaseModel):
    target: Literal["investor", "ria", "both"] = Field(
        default="both",
        description="Delete only the investor persona, only the RIA persona, or the full account.",
    )
    cleanup: AccountCloudCleanupRequest | None = None
    continuation_id: UUID | None = None
    reviewed_cloud_plan_sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class EmailAliasVerificationStartRequest(BaseModel):
    email: str = Field(min_length=3, max_length=320)


class EmailAliasVerificationConfirmRequest(BaseModel):
    email: str = Field(min_length=3, max_length=320)
    verification_code: str = Field(min_length=1, max_length=64)


class PhoneClaimRequest(BaseModel):
    phone_id_token: str = Field(min_length=1, max_length=20_000)
    expected_user_id: str | None = Field(default=None, min_length=1, max_length=128)


class PhoneTransferPrepareRequest(PhoneClaimRequest):
    expected_user_id: str = Field(min_length=1, max_length=128)


class PhoneTransferConfirmRequest(PhoneTransferPrepareRequest):
    transfer_id: UUID
    confirmed: Literal[True]


class UatPhoneTestStartRequest(BaseModel):
    phone_number: str = Field(min_length=3, max_length=32)


class UatPhoneTestConfirmRequest(BaseModel):
    phone_number: str = Field(min_length=3, max_length=32)
    verification_code: str = Field(min_length=1, max_length=16)
    verification_id: str = Field(min_length=1, max_length=256)
    expected_user_id: str | None = Field(default=None, min_length=1, max_length=128)


def _raise_alias_error(exc: ActorIdentityAliasError) -> None:
    raise HTTPException(
        status_code=exc.status_code,
        detail={"code": exc.code, "message": str(exc)},
    ) from exc


async def _verify_phone_claim_id_token(
    raw_token: str, *, transfer: bool = False, proof_metadata: dict | None = None
) -> tuple[str, str | None]:
    from api.utils.phone_claim_proof import verify_phone_claim_id_token

    return await verify_phone_claim_id_token(
        raw_token,
        app_factory=get_firebase_auth_app,
        run_in_threadpool=run_in_threadpool,
        refuse_foreign_review_mint=refuse_foreign_review_mint,
        transfer=transfer,
        proof_metadata=proof_metadata,
    )


@router.post("/phone/transfer/prepare")
async def prepare_phone_transfer(
    payload: PhoneTransferPrepareRequest, firebase_uid: str = Depends(require_firebase_auth)
):
    from hushh_mcp.services.phone_transfer_service import prepare

    _require_phone_verification_owner(payload.expected_user_id, firebase_uid)
    proof: dict = {}
    phone, uid = await _verify_phone_claim_id_token(
        payload.phone_id_token, transfer=True, proof_metadata=proof
    )
    if not uid:
        raise HTTPException(status_code=401, detail={"code": "INVALID_PHONE_ID_TOKEN"})
    return await prepare(
        firebase_uid,
        phone,
        proof["event"],
        uid,
        get_firebase_auth_app(),
        proof_valid_until=proof["valid_until"],
    )


@router.post("/phone/transfer/confirm")
async def confirm_phone_transfer(
    payload: PhoneTransferConfirmRequest, firebase_uid: str = Depends(require_firebase_auth)
):
    from hushh_mcp.services.phone_transfer_service import confirm

    _require_phone_verification_owner(payload.expected_user_id, firebase_uid)
    proof: dict = {}
    phone, uid = await _verify_phone_claim_id_token(
        payload.phone_id_token, transfer=True, proof_metadata=proof
    )
    if not uid:
        raise HTTPException(status_code=401, detail={"code": "INVALID_PHONE_ID_TOKEN"})
    return await confirm(
        firebase_uid, phone, proof["event"], uid, str(payload.transfer_id), get_firebase_auth_app()
    )


@router.get("/phone/transfer/{transfer_id}")
async def phone_transfer_status(
    transfer_id: UUID, firebase_uid: str = Depends(require_firebase_auth)
):
    from hushh_mcp.services.phone_transfer_service import status

    return await status(firebase_uid, str(transfer_id), get_firebase_auth_app())


async def _delete_firebase_auth_user(
    user_id: str,
    *,
    intent_kind: CleanupIntentKind = "full_account",
    expected_phone_digest: str | None = None,
) -> str:
    normalized_user_id = str(user_id or "").strip()
    if not normalized_user_id:
        return "skipped"
    lifecycle = AccountDeletionLifecycleService()
    cleanup_attempt = await lifecycle.delete_or_quarantine_firebase_identity(
        normalized_user_id,
        intent_kind=intent_kind,
        expected_phone_digest=expected_phone_digest,
    )
    try:
        updated = await asyncio.wait_for(
            run_in_threadpool(
                lifecycle.record_cleanup_outcome,
                user_id=normalized_user_id,
                attempt=cleanup_attempt,
                intent_kind=intent_kind,
                expected_phone_digest=expected_phone_digest,
            ),
            timeout=_CLEANUP_INTENT_SETTLEMENT_TIMEOUT_SECONDS,
        )
        if not updated:
            logger.info("account_deletion.cleanup_intent_settlement_stale")
    except Exception as exc:
        # The durable pending intent was committed atomically with erasure. If
        # settlement fails, the worker will reclaim it; never turn a completed
        # privacy deletion into a retryable client operation.
        logger.exception(
            "account_deletion.cleanup_intent_settlement_deferred error=%s",
            type(exc).__name__,
        )
    return cast(str, cleanup_attempt.outcome)


def _firebase_user_provider_ids(user_record: Any) -> set[str]:
    provider_data = getattr(user_record, "provider_data", None) or []
    provider_ids: set[str] = set()
    for provider in provider_data:
        provider_id = str(getattr(provider, "provider_id", "") or "").strip()
        if provider_id:
            provider_ids.add(provider_id)
    return provider_ids


def _is_safe_phone_only_firebase_user(user_record: Any, expected_phone: str) -> bool:
    phone_number = str(getattr(user_record, "phone_number", "") or "").strip()
    if phone_number != str(expected_phone or "").strip():
        return False

    email = str(getattr(user_record, "email", "") or "").strip()
    if email:
        return False

    provider_ids = _firebase_user_provider_ids(user_record)
    return not provider_ids or provider_ids.issubset({"phone"})


async def _prepare_safe_phone_session_cleanup_intent(
    *,
    uid: str | None,
    phone_number: str | None,
    protected_uid: str | None = None,
) -> str:
    """Persist cleanup for the exact verified UID; never infer it by phone."""
    normalized_uid = str(uid or "").strip()
    normalized_phone = str(phone_number or "").strip()
    normalized_protected_uid = str(protected_uid or "").strip()
    if not normalized_uid or not normalized_phone:
        return "skipped"
    if normalized_protected_uid and normalized_uid == normalized_protected_uid:
        return "protected_primary_uid"

    try:
        from firebase_admin import auth as firebase_auth

        firebase_app = get_firebase_auth_app()
        user_record = await asyncio.wait_for(
            run_in_threadpool(lambda: firebase_auth.get_user(normalized_uid, app=firebase_app)),
            timeout=_FIREBASE_PHONE_LOOKUP_TIMEOUT_SECONDS,
        )
        if not _is_safe_phone_only_firebase_user(user_record, normalized_phone):
            return "not_phone_only"
        expected_phone_digest = account_deletion_phone_digest(normalized_phone)
        cleanup_intent_persisted = await asyncio.wait_for(
            run_in_threadpool(
                AccountDeletionLifecycleService.record_pending_if_account_state_absent,
                user_id=normalized_uid,
                expected_phone_digest=expected_phone_digest,
            ),
            timeout=_CLEANUP_INTENT_SETTLEMENT_TIMEOUT_SECONDS,
        )
        return "pending" if cleanup_intent_persisted else "protected_existing_account"
    except Exception as exc:
        if exc.__class__.__name__ == "UserNotFoundError":
            return "not_found"
        logger.warning(
            "Safe phone-session cleanup intent failed error=%s",
            type(exc).__name__,
        )
        return "unavailable"


@router.get("/email-aliases")
async def list_email_aliases(token_data: dict = Depends(require_vault_owner_token)):
    """List account-owned verified email aliases."""
    user_id = token_data["user_id"]
    aliases = await ActorIdentityService().list_verified_email_aliases(user_id)
    return {"success": True, "user_id": user_id, "aliases": aliases}


@router.post("/email-aliases/verification/start")
async def start_email_alias_verification(
    payload: EmailAliasVerificationStartRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    """Start verification for an account-owned email alias."""
    user_id = token_data["user_id"]
    try:
        result = await ActorIdentityService().request_email_alias_verification(
            user_id=user_id,
            email=payload.email,
        )
    except ActorIdentityAliasError as exc:
        _raise_alias_error(exc)
    return {"success": True, "user_id": user_id, **result}


@router.post("/email-aliases/verification/confirm")
async def confirm_email_alias_verification(
    payload: EmailAliasVerificationConfirmRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    """Confirm an account-owned email alias verification code."""
    user_id = token_data["user_id"]
    try:
        alias = await ActorIdentityService().confirm_email_alias_verification(
            user_id=user_id,
            email=payload.email,
            verification_code=payload.verification_code,
        )
    except ActorIdentityAliasError as exc:
        _raise_alias_error(exc)
    return {"success": True, "user_id": user_id, "alias": alias}


async def _claim_phone_left_by_deleted_account(
    owner: str, phone_number: str, proof_uid: str, phone_id_token: str
) -> dict | None:
    """Claim a number whose only remaining sign-in belongs to a deleted account.

    Requires transfer-grade proof (fresh, real SMS). The ordinary writer still
    refuses every live holder, and no Firebase identity is changed.
    """
    from hushh_mcp.services.phone_holder_release import proof_identity_is_deleted
    from hushh_mcp.services.phone_transfer_authority import assert_real_sms_provider
    from hushh_mcp.services.phone_transfer_service import refuse

    try:
        if not await proof_identity_is_deleted(proof_uid):
            return None
    except Exception as exc:
        logger.warning("account.phone_claim.release_check_failed error=%s", type(exc).__name__)
        return None
    fresh_phone, fresh_uid = await _verify_phone_claim_id_token(phone_id_token, transfer=True)
    if fresh_phone != phone_number or fresh_uid != proof_uid:
        raise refuse("PHONE_TRANSFER_STALE", 401)
    await run_in_threadpool(assert_real_sms_provider, get_firebase_auth_app(), phone_number)
    try:
        identity = await ActorIdentityService().claim_verified_phone(
            user_id=owner, phone_number=phone_number
        )
    except ActorIdentityPhoneClaimConflictError:
        raise refuse("PHONE_TRANSFER_CONFIRMATION_REQUIRED") from None
    if not identity or identity.get("phone_verified") is not True:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "PHONE_CLAIM_PERSISTENCE_UNAVAILABLE",
                "message": "Phone verification was accepted but could not be persisted.",
            },
        )
    logger.info("Account phone claim released from a deleted account")
    return {
        "success": True,
        "user_id": owner,
        "identity": identity,
        "phone_verified": True,
        "phone_session_cleanup": "deleted_account",
    }


@router.post("/phone/claim")
async def claim_account_phone(
    payload: PhoneClaimRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Finalize a phone already linked to the signed-in Firebase identity."""
    _require_phone_verification_owner(payload.expected_user_id, firebase_uid)
    phone_number, phone_session_uid = await _verify_phone_claim_id_token(payload.phone_id_token)
    from hushh_mcp.services.phone_transfer_service import assert_claim_available, refuse

    await assert_claim_available(firebase_uid, phone_number)
    protected_identity = firebase_uid
    if re.fullmatch(r"acct_[0-9a-f]{32}", firebase_uid):
        try:
            protected_identity = await run_in_threadpool(
                AccountGenerationService.firebase_identity_for_owner, firebase_uid
            )
        except Exception:
            raise HTTPException(
                status_code=503, detail={"code": "ACCOUNT_IDENTITY_UNAVAILABLE"}
            ) from None
    if phone_session_uid and phone_session_uid != protected_identity:
        released = await _claim_phone_left_by_deleted_account(
            firebase_uid, phone_number, phone_session_uid, payload.phone_id_token
        )
        if released:
            return released
    phone_session_cleanup = await _prepare_safe_phone_session_cleanup_intent(
        uid=phone_session_uid,
        phone_number=phone_number,
        protected_uid=protected_identity,
    )
    if phone_session_cleanup == "unavailable":
        raise HTTPException(
            status_code=503,
            detail={
                "code": "PHONE_SESSION_CLEANUP_UNAVAILABLE",
                "message": "Phone verification could not be finalized safely. Please retry.",
            },
        )
    if phone_session_cleanup == "protected_existing_account":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "PHONE_SESSION_ACCOUNT_CONFLICT",
                "message": (
                    "This phone sign-in belongs to an existing account and cannot be "
                    "merged automatically. Sign in to that account or contact support."
                ),
            },
        )

    if phone_session_uid != protected_identity:
        if phone_session_cleanup == "pending" and phone_session_uid:
            await _delete_firebase_auth_user(
                phone_session_uid,
                intent_kind="phone_orphan",
                expected_phone_digest=account_deletion_phone_digest(phone_number),
            )
        raise HTTPException(
            status_code=409,
            detail={
                "code": "PHONE_VERIFICATION_CHANGED",
                "message": "Link this phone to your signed-in account and verify it again.",
                # The leftover phone-only sign-in is gone, so a fresh code can link.
                "session_released": phone_session_cleanup == "pending",
            },
        )

    try:
        identity = await ActorIdentityService().finalize_verified_phone_from_firebase(
            firebase_uid, phone_number
        )
    except ActorIdentityPhoneClaimConflictError:
        raise refuse("PHONE_TRANSFER_CONFIRMATION_REQUIRED") from None
    except ValueError:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "PHONE_VERIFICATION_CHANGED",
                "message": "The linked phone changed. Please verify it again.",
            },
        ) from None
    except ActorIdentitySyncUnavailableError:
        identity = None
    if not identity:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "PHONE_CLAIM_PERSISTENCE_UNAVAILABLE",
                "message": "Phone verification was accepted but could not be persisted.",
            },
        )

    logger.info("Account phone claim persisted user=%s", firebase_uid)
    return {
        "success": True,
        "user_id": firebase_uid,
        "identity": identity,
        "phone_verified": identity.get("phone_verified") is True,
        "phone_session_cleanup": phone_session_cleanup,
    }


@router.post("/phone/uat-test/start")
async def start_uat_test_phone_verification(
    payload: UatPhoneTestStartRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Start an environment-gated fixed-code phone verification challenge."""
    phone_number = _normalize_phone_number(payload.phone_number)
    with request_trace_span("challenge"):
        challenge = create_phone_test_challenge(firebase_uid, phone_number)

    if challenge is None:
        return {
            "success": True,
            "eligible": False,
            "reason": "uat_phone_test_not_configured_or_not_allowlisted",
        }

    try:
        with request_trace_span("identity"):
            available = await ActorIdentityService().can_claim_test_phone(
                user_id=firebase_uid, phone_number=phone_number
            )
    except Exception as exc:
        logger.warning("Phone test ownership lookup unavailable error=%s", type(exc).__name__)
        raise HTTPException(
            status_code=503,
            detail={
                "code": "PHONE_TEST_IDENTITY_UNAVAILABLE",
                "message": "Phone verification is temporarily unavailable. Please retry.",
            },
        ) from None
    if not available:
        # Web can use real Firebase OTP; native stops before linking this
        # occupied test number. A shared fixed code is not possession.
        return {"success": True, "eligible": False, "reason": "phone_test_number_in_use"}

    return {
        "success": True,
        "eligible": True,
        "verification_id": challenge,
    }


@router.post("/phone/uat-test/confirm")
async def confirm_uat_test_phone_verification(
    payload: UatPhoneTestConfirmRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Persist an environment-gated fixed-code phone verification claim."""
    _require_phone_verification_owner(payload.expected_user_id, firebase_uid)
    phone_number = _normalize_phone_number(payload.phone_number)
    with request_trace_span("provider"):
        source = validate_phone_test_confirmation(
            firebase_uid,
            phone_number,
            payload.verification_id,
            payload.verification_code,
        )

    try:
        with request_trace_span("persist"):
            identity = await ActorIdentityService().claim_verified_phone(
                user_id=firebase_uid,
                phone_number=phone_number,
                source=source,
            )
    except ActorIdentityPhoneClaimConflictError:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "PHONE_TEST_NUMBER_IN_USE",
                "message": (
                    "This test phone number is already linked to another account. "
                    "Use a different test number or verify your own phone number."
                ),
            },
        ) from None
    if not identity:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "UAT_PHONE_TEST_PERSISTENCE_UNAVAILABLE",
                "message": "Phone verification was accepted but could not be persisted.",
            },
        )

    logger.info("Recorded phone transport claim persisted")
    return {
        "success": True,
        "user_id": firebase_uid,
        "identity": identity,
        "phone_verified": identity.get("phone_verified") is True,
    }


def _recent_federated_claims(
    authorization: str | None, expected_uid: str, *, require_recent: bool = True
) -> dict[str, Any]:
    """Require a fresh Google/Apple reauthentication of the current Firebase actor."""
    token = str(authorization or "").removeprefix("Bearer ").strip()
    if (
        not authorization
        or not authorization.startswith("Bearer ")
        or not token
        or len(token) > 20_000
    ):
        raise HTTPException(status_code=401, detail={"code": "ACCOUNT_DELETE_REAUTH_REQUIRED"})

    if re.fullmatch(r"acct_[0-9a-f]{32}", expected_uid):
        try:
            expected_uid = AccountGenerationService.firebase_identity_for_owner(expected_uid)
        except AccountGenerationRefused:
            raise HTTPException(
                status_code=401, detail={"code": "ACCOUNT_DELETE_REAUTH_REQUIRED"}
            ) from None
        except Exception:
            raise HTTPException(
                status_code=503, detail={"code": "ACCOUNT_DELETE_VERIFICATION_UNAVAILABLE"}
            ) from None
    try:
        from firebase_admin import auth as firebase_auth

        claims = firebase_auth.verify_id_token(
            token,
            app=get_firebase_auth_app(),
            check_revoked=False,  # require_firebase_auth_read_only already checked this exact bearer.
        )
    except Exception:
        raise HTTPException(
            status_code=401, detail={"code": "ACCOUNT_DELETE_REAUTH_REQUIRED"}
        ) from None

    firebase_claims = claims.get("firebase")
    provider = (
        str(firebase_claims.get("sign_in_provider") or "").strip()
        if isinstance(firebase_claims, dict)
        else ""
    )
    now = int(time.time())
    auth_time = claims.get("auth_time")
    if (
        refuse_foreign_review_mint(claims)
        or str(claims.get("uid") or claims.get("sub") or "") != expected_uid
        or provider not in _LOST_VAULT_PROVIDER_IDS
        or isinstance(auth_time, bool)
        or not isinstance(auth_time, (int, float))
        or (require_recent and auth_time < now - _LOST_VAULT_REAUTH_MAX_AGE_SECONDS)
        or (require_recent and auth_time > now + _LOST_VAULT_REAUTH_FUTURE_SKEW_SECONDS)
    ):
        raise HTTPException(status_code=401, detail={"code": "ACCOUNT_DELETE_REAUTH_REQUIRED"})
    return cast(dict[str, Any], claims)


async def _lost_vault_deletion_options(user_id: str) -> tuple[str | None, list[str]]:
    """Read the phone binding that existed before deletion; never accept a client number."""
    try:
        identities = await ActorIdentityService().get_many([user_id])
        identity = identities.get(user_id) or {}
        phone = (
            str(identity.get("phone_number") or "").strip()
            if identity.get("phone_verified") is True
            else ""
        )

        from firebase_admin import auth as firebase_auth

        identity_uid = user_id
        if re.fullmatch(r"acct_[0-9a-f]{32}", user_id):
            identity_uid = await run_in_threadpool(
                AccountGenerationService.firebase_identity_for_owner, user_id
            )
        firebase_user = await asyncio.wait_for(
            run_in_threadpool(firebase_auth.get_user, identity_uid, app=get_firebase_auth_app()),
            timeout=_LOST_VAULT_IDENTITY_TIMEOUT_SECONDS,
        )
        firebase_phone = str(getattr(firebase_user, "phone_number", None) or "").strip()
        if phone and firebase_phone and not hmac.compare_digest(phone, firebase_phone):
            raise HTTPException(
                status_code=409,
                detail={"code": "ACCOUNT_DELETE_PHONE_BINDING_CONFLICT"},
            )
        providers = sorted(_firebase_user_provider_ids(firebase_user) & _LOST_VAULT_PROVIDER_IDS)
        return phone or firebase_phone or None, providers
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("account.lost_vault_options_unavailable error=%s", type(exc).__name__)
        raise HTTPException(
            status_code=503,
            detail={"code": "ACCOUNT_DELETE_VERIFICATION_UNAVAILABLE"},
        ) from None


async def _verify_lost_vault_phone_proof(token: str, expected_phone: str) -> None:
    """A fresh Firebase phone sign-in proves control of the already-linked number."""
    normalized_token = str(token or "").strip()
    if not normalized_token or len(normalized_token) > 20_000:
        raise HTTPException(status_code=401, detail={"code": "ACCOUNT_DELETE_PHONE_PROOF_REQUIRED"})
    try:
        from firebase_admin import auth as firebase_auth

        claims = await asyncio.wait_for(
            run_in_threadpool(
                firebase_auth.verify_id_token,
                normalized_token,
                app=get_firebase_auth_app(),
                check_revoked=True,
            ),
            timeout=_LOST_VAULT_IDENTITY_TIMEOUT_SECONDS,
        )
    except Exception:
        raise HTTPException(
            status_code=401, detail={"code": "ACCOUNT_DELETE_PHONE_PROOF_INVALID"}
        ) from None

    firebase_claims = claims.get("firebase")
    provider = (
        str(firebase_claims.get("sign_in_provider") or "").strip()
        if isinstance(firebase_claims, dict)
        else ""
    )
    now = int(time.time())
    auth_time = claims.get("auth_time")
    actual_phone = str(claims.get("phone_number") or "").strip()
    if (
        refuse_foreign_review_mint(claims)
        or provider != "phone"
        or not actual_phone
        or not hmac.compare_digest(actual_phone, expected_phone)
        or isinstance(auth_time, bool)
        or not isinstance(auth_time, (int, float))
        or auth_time < now - _LOST_VAULT_REAUTH_MAX_AGE_SECONDS
        or auth_time > now + _LOST_VAULT_REAUTH_FUTURE_SKEW_SECONDS
    ):
        raise HTTPException(status_code=401, detail={"code": "ACCOUNT_DELETE_PHONE_PROOF_INVALID"})


@router.get("/delete-lost-vault/options")
async def get_lost_vault_deletion_options(
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth_read_only),
):
    """Tell a signed-in owner which proofs are required without vault access."""
    response.headers["Cache-Control"] = "private, no-store"
    phone, providers = await _lost_vault_deletion_options(firebase_uid)
    return {
        "phone_available": phone is not None,
        "phone_hint": f"••{phone[-2:]}" if phone else None,
        "providers": providers,
    }


@router.delete("/delete")
async def delete_account(
    payload: DeleteAccountRequest | None = Body(default=None),
    token_data: dict = Depends(require_vault_owner_token),
    authorization: str | None = Header(None),
):
    """Delete an account or persona after vault unlock (VAULT_OWNER authority)."""
    user_id = token_data["user_id"]
    if payload and payload.continuation_id:
        from api.routes.account_phone_recovery import require_recovery_signin
        from hushh_mcp.services.phone_recovery_continuation import require_ready

        await require_recovery_signin(authorization, user_id)
        await require_ready(user_id, str(payload.continuation_id), action="delete")
    target = payload.target if payload else "both"
    if payload and payload.cleanup:
        if target != "both":
            raise HTTPException(status_code=422, detail={"code": "FULL_ACCOUNT_CLEANUP_REQUIRED"})
        return await account_cloud_cleanup(user_id, payload.cleanup)
    if payload and payload.reviewed_cloud_plan_sha256:
        if target != "both":
            raise HTTPException(status_code=422, detail={"code": "FULL_ACCOUNT_CLEANUP_REQUIRED"})
        return await _perform_account_deletion(
            user_id, target=target, reviewed_cloud_plan_sha256=payload.reviewed_cloud_plan_sha256
        )
    return await _perform_account_deletion(user_id, target=target)


def _files_erasure_pending_response(code: str | None) -> JSONResponse | None:
    messages = {
        "FILES_ERASURE_IN_PROGRESS": (
            "Files cleanup is still in progress. Account not deleted. Try again to continue."
        ),
        "FILES_ERASURE_WAITING_FOR_WRITES": (
            "An upload outcome is unverified. Account not deleted. Contact support before retrying."
        ),
    }
    message = messages.get(code or "")
    if message is None:
        return None
    return JSONResponse(
        status_code=409,
        content={"detail": message, "code": code},
    )


async def _delete_account_result(
    user_id: str,
    *,
    target: str,
    reviewed_inventory_sha256: str | None = None,
    accept_local_erasure: bool = False,
    reviewed_cloud_plan_sha256: str | None = None,
) -> dict[str, Any]:
    """Preserve the erasure service's result, including a definite pre-transaction failure."""
    service = AccountService()
    try:
        review_kwargs = (
            {
                "reviewed_inventory_sha256": reviewed_inventory_sha256,
                "accept_local_erasure": accept_local_erasure,
            }
            if reviewed_inventory_sha256 is not None or accept_local_erasure
            else {}
        )
        if reviewed_cloud_plan_sha256 is not None:
            review_kwargs["reviewed_cloud_plan_sha256"] = reviewed_cloud_plan_sha256
        return cast(
            dict[str, Any], await service.delete_account(user_id, target=target, **review_kwargs)
        )
    except Exception as exc:
        # Transaction failures are returned by the service. A raised exception
        # occurred before erasure, so preserve the existing retry-safe result.
        logger.error("account.delete_failed user=%s error=%s", user_id, type(exc).__name__)
        return {"success": False, "error": type(exc).__name__}


def _cleanup_provider_detail(value: object) -> dict[str, str]:
    if not isinstance(value, str):
        return {}
    provider = {"user_azure": "azure", "user_gcp": "gcp"}.get(value)
    return {"cleanupProvider": provider} if provider else {}


async def _perform_account_deletion(
    user_id: str,
    *,
    target: str,
    reviewed_inventory_sha256: str | None = None,
    accept_local_erasure: bool = False,
    reviewed_cloud_plan_sha256: str | None = None,
):
    """Shared erasure lifecycle. Authority is checked by the calling route."""
    logger.warning("⚠️ DELETE ACCOUNT REQUESTED for user %s target=%s", user_id, target)
    result = await _delete_account_result(
        user_id,
        target=target,
        reviewed_inventory_sha256=reviewed_inventory_sha256,
        accept_local_erasure=accept_local_erasure,
        **(
            {"reviewed_cloud_plan_sha256": reviewed_cloud_plan_sha256}
            if reviewed_cloud_plan_sha256 is not None
            else {}
        ),
    )

    if result.get("success") is True and result.get("cleanup_pending") is True:
        from hushh_mcp.services.account_cleanup_runtime import wake_cleanup_worker

        wake_cleanup_worker()  # Admission committed: erase now, not at the next tick.
        return JSONResponse(
            status_code=202,
            content=result,
            headers={"Cache-Control": "private, no-store", "Retry-After": "2"},
        )

    if not result["success"]:
        from api.utils.account_deletion_response import failure_response

        return failure_response(
            user_id,
            result,
            logger=logger,
            cleanup_provider_detail=_cleanup_provider_detail,
            files_pending=_files_erasure_pending_response,
        )

    if result.get("account_deleted") is True:
        details = result.get("details")
        if not isinstance(details, dict):
            details = {}
        firebase_auth_status = await _delete_firebase_auth_user(user_id)
        details["firebase_auth_user"] = firebase_auth_status
        # Fail-loud on Firebase identity cleanup: the encrypted account is already
        # gone, so we keep the 200, but expose whether the remaining identity was
        # safely quarantined or still needs urgent operator cleanup.
        if firebase_auth_status in {"quarantined", "quarantine_incomplete"}:
            details["firebase_auth_user_deletion_incomplete"] = True
        if firebase_auth_status == "quarantined":
            details["firebase_auth_user_quarantined"] = True
            logger.error(
                "Account deletion completed in DB but Firebase Auth identity remains "
                "quarantined for user=%s",
                user_id,
            )
        elif firebase_auth_status == "quarantine_incomplete":
            details["firebase_auth_user_quarantine_incomplete"] = True
            logger.critical(
                "Account deletion completed in DB but Firebase Auth identity quarantine "
                "is incomplete for user=%s",
                user_id,
            )
        result["details"] = details
        result["ready_to_start_fresh"] = firebase_auth_status in {"deleted", "not_found"}

    return result


_RESET_REFUSALS: dict[str, str] = {
    PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE: (
        "Remove your cloud setup before you reset your account."
    ),
    **{
        code: f"{message} Nothing was erased."
        for code, message in reset_proof.RESET_REFUSAL_MESSAGES.items()
    },
}


def _reset_response(result: dict[str, Any]) -> JSONResponse:
    """Keep the machine code, so the app can say what to do next."""
    headers = {"Cache-Control": "private, no-store"}
    if result.get("success"):
        return JSONResponse(content=result, headers=headers)
    code = str(result.get("error_code") or "")
    if code in _RESET_REFUSALS:
        content = {"detail": {"code": code, "message": _RESET_REFUSALS[code]}}
        return JSONResponse(status_code=409, content=content, headers=headers)
    content = {"detail": {"code": "ACCOUNT_RESET_FAILED", "message": "Account reset failed"}}
    return JSONResponse(status_code=500, content=content, headers=headers)


@router.post("/reset/prepare")
async def prepare_account_reset(token_data: dict = Depends(require_vault_owner_token)):
    """Check that a reset can run and issue its single-use confirmation proof."""
    return _reset_response(
        await run_in_threadpool(AccountService().prepare_reset, token_data["user_id"])
    )


@router.post("/reset")
async def reset_account(
    payload: Any = Body(None),
    token_data: dict = Depends(require_vault_owner_token),
):
    """
    Reset the logged-in user's One account to the state right after sign-up.

    Removes everything a deletion removes, including the vault, its unlock methods
    and the private agent, while keeping the sign-in and verified phone. The person
    creates a new vault password next.

    Requires a VAULT_OWNER token and the proof from ``/reset/prepare``. An older app
    sends no body and promises that the vault survives, so it is refused.
    """
    user_id = token_data["user_id"]
    body = payload if isinstance(payload, dict) else {}
    if body.get("confirmation") != reset_proof.RESET_CONFIRMATION:
        return _reset_response({"error_code": reset_proof.RESET_CONFIRMATION_REQUIRED})
    # From the vault being erased, which alone holds them. Never logged or stored.
    tokens = body.get("bank_access_tokens")
    sent = tokens if isinstance(tokens, list) else []
    bank_access_tokens = [
        token
        for token in sent
        if isinstance(token, str) and re.fullmatch(r"[A-Za-z0-9._-]{8,256}", token)
    ][:MAX_BANK_CONNECTIONS]
    # An entry that cannot be used is a bank that stays connected, so it is reported.
    banks_listed = body.get("banks_listed") is True and len(bank_access_tokens) == len(sent)
    logger.warning("Account reset requested for user %s", user_id)
    return _reset_response(
        await AccountService().reset_account(
            user_id,
            str(body.get("operation_id") or ""),
            bank_access_tokens=bank_access_tokens,
            banks_listed=banks_listed,
        )
    )


@router.get("/reset/{operation_id}")
async def read_account_reset(
    operation_id: UUID, user_id: str = Depends(require_firebase_auth_read_only)
):
    """Read a reset's receipt after a lost response.

    The reset ends the vault access that requested it, so this needs only the
    sign-in. It never starts or repeats a reset.
    """
    try:
        receipt = await run_in_threadpool(
            AccountService().read_reset_receipt, user_id, str(operation_id)
        )
    except Exception:
        logger.warning("account.reset_receipt_unavailable user=%s", user_id)
        return _reset_response({"error_code": reset_proof.RESET_BUSY})
    if receipt is None:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "ACCOUNT_RESET_NOT_COMPLETED",
                "message": "Your account was not reset.",
            },
        )
    return _reset_response(receipt)


class _AccountExportResponse(StreamingResponse):
    """Close the prepared snapshot even if headers fail or the client disconnects."""

    def __init__(self, stream: AccountExportStream) -> None:
        self._export = stream
        super().__init__(
            stream,
            media_type="application/json",
            headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
        )

    async def __call__(self, scope, receive, send) -> None:
        terminal_sent = False

        async def tracked_send(message):
            nonlocal terminal_sent
            await send(message)
            if message["type"] == "http.response.body" and not message.get("more_body", False):
                terminal_sent = True

        try:
            with fail_after(self._export.remaining_seconds):
                await super().__call__(scope, receive, tracked_send)
                if terminal_sent:
                    self._export.confirm_produced()
        except Exception as exc:
            logger.warning("account_export outcome=stream_failed error_type=%s", type(exc).__name__)
            raise RuntimeError("Account export interrupted") from None
        finally:
            with CancelScope(shield=True):
                await run_in_threadpool(self._export.close)


@router.get("/export")
async def export_account_data(token_data: dict = Depends(require_vault_owner_token)):
    """Stream the token owner's encrypted account bundle from one read-only snapshot."""
    service = AccountService()
    try:
        stream = await run_in_threadpool(service.prepare_export, token_data["user_id"])
    except AccountExportBusy:
        raise HTTPException(
            status_code=503, detail="Account export busy", headers={"Retry-After": "30"}
        ) from None
    except Exception as exc:
        # Database errors may contain private parameters; retain only their class.
        logger.warning("account_export outcome=prepare_failed error_type=%s", type(exc).__name__)
        raise HTTPException(status_code=500, detail="Account export failed") from None
    return _AccountExportResponse(stream)
