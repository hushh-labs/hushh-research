"""Signed metadata exports, manual preferences and separately keyed attempt-email worker."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import re
import time
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from api.middleware import require_firebase_auth_read_only
from api.utils.firebase_auth import current_auth_lane
from hushh_mcp.services import marketing_preferences, product_activity
from hushh_mcp.services.plg_audience import (
    AudienceCursorError,
    AudienceRequest,
    audience_page,
    uat_audience_secret,
)
from hushh_mcp.services.plg_customer_cohort import (
    CohortCursorError,
    CohortRequest,
    customer_cohort_page,
)
from hushh_mcp.services.plg_evidence import (
    PilotAccount,
    PilotRequest,
    owner_read_authority,
    session_owner_scope,
    snapshot,
)

from .attempt_email import router as attempt_email_router
from .marketing_preferences import router as marketing_preferences_router

router = APIRouter(prefix="/api/one/plg", tags=["One PLG integration"])
router.include_router(marketing_preferences_router)
router.include_router(attempt_email_router)
NO_STORE = {"Cache-Control": "private, no-store", "Pragma": "no-cache"}


class SubscriptionAck(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    accountHash: str = Field(pattern=r"^sha256:[a-f0-9]{64}$")
    revision: int = Field(ge=1, le=9_007_199_254_740_991)


class SubscriptionAcks(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    changes: list[SubscriptionAck] = Field(max_length=25)


class SubscriptionRevocation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    accountHash: str = Field(pattern=r"^sha256:[a-f0-9]{64}$")
    generation: UUID


class SubscriptionCheck(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    accountId: str = Field(min_length=1, max_length=128)
    generation: UUID
    emailHash: str = Field(pattern=r"^[a-f0-9]{64}$")
    revision: int = Field(ge=1, le=9_007_199_254_740_991)


class OwnerSnapshotAccount(PilotAccount):
    emailHash: str = Field(pattern=r"^[a-f0-9]{64}$")
    ownerEpoch: str = Field(pattern=r"^[a-f0-9]{64}$")


class OwnerReadCheck(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    accountId: str = Field(min_length=1, max_length=128)
    emailHash: str = Field(pattern=r"^[a-f0-9]{64}$")
    ownerEpoch: str = Field(pattern=r"^[a-f0-9]{64}$")


class OwnerRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    emailHash: str = Field(pattern=r"^[a-f0-9]{64}$")


class OwnerSnapshotRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    version: Literal[2]
    customerReporting: Literal[False]
    accounts: list[OwnerSnapshotAccount] = Field(min_length=1, max_length=1)


async def _subscription_request(request: Request, purpose: str):
    secret = os.getenv("ONE_PLG_SUBSCRIPTION_SECRET", "")
    if (
        os.getenv("ONE_PLG_SUBSCRIPTION_ENABLED") != "true"
        or os.getenv("GOOGLE_CLOUD_PROJECT") != "hushh-pda"
        or current_auth_lane() != "production"
        or len(secret) < 32
    ):
        raise HTTPException(404, "Subscription integration unavailable", headers=NO_STORE)
    return await _signed_body(request, secret=secret, purpose="subscriptions." + purpose)


@router.post("/subscriptions/pull", include_in_schema=False)
async def pull_subscription_changes(request: Request):
    raw = await _subscription_request(request, "pull")
    if raw != b"{}":
        raise HTTPException(400, "Invalid subscription request", headers=NO_STORE)
    try:
        result = await asyncio.wait_for(marketing_preferences.pending_changes(), timeout=55)
    except Exception:
        raise HTTPException(503, "Subscription projection unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


@router.post("/subscriptions/ack", include_in_schema=False)
async def acknowledge_subscription_changes(request: Request):
    raw = await _subscription_request(request, "ack")
    try:
        body = SubscriptionAcks.model_validate_json(raw)
        result = await asyncio.wait_for(
            marketing_preferences.acknowledge([(c.accountHash, c.revision) for c in body.changes]),
            timeout=20,
        )
    except ValidationError:
        raise HTTPException(400, "Invalid subscription acknowledgement", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(
            503, "Subscription acknowledgement unavailable", headers=NO_STORE
        ) from None
    return JSONResponse(result, headers=NO_STORE)


@router.post("/subscriptions/revoke", include_in_schema=False)
async def revoke_subscription_permission(request: Request):
    raw = await _subscription_request(request, "revoke")
    try:
        body = SubscriptionRevocation.model_validate_json(raw)
        result = await asyncio.wait_for(
            marketing_preferences.revoke_generation(body.accountHash, body.generation), timeout=20
        )
    except ValidationError:
        raise HTTPException(400, "Invalid subscription revocation", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "Subscription revocation unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


@router.post("/subscriptions/check", include_in_schema=False)
async def check_subscription_permission(request: Request):
    raw = await _subscription_request(request, "check")
    try:
        body = SubscriptionCheck.model_validate_json(raw)
        result = await asyncio.wait_for(
            marketing_preferences.current_permission(
                body.accountId, body.generation, body.emailHash, body.revision
            ),
            timeout=30,
        )
    except ValidationError:
        raise HTTPException(400, "Invalid subscription check", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "Subscription permission unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


class Observation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    generation: str = Field(min_length=36, max_length=36)
    operationId: str = Field(pattern=r"^[A-Za-z0-9_-]{16,64}$")
    actionId: str = Field(min_length=1, max_length=256)
    phase: Literal["started", "returned", "failed", "cancelled", "blocked"]
    result: Literal["success", "error", "expected_error"] | None = None
    surface: Literal["chat", "voice", "direct_ui"] | None = None


@router.get("/activity", include_in_schema=False)
async def activity_admission(uid: str = Depends(require_firebase_auth_read_only)):
    try:
        result = await run_in_threadpool(product_activity.admission, uid)
    except Exception:
        raise HTTPException(503, "Product observation unavailable", headers=NO_STORE) from None
    advertise_surface = (
        os.getenv("ONE_PLG_ACTIVITY_SURFACE_ADVERTISE") == "true"
        or os.getenv("ONE_METRICS_FEATURE_SURFACE_EXPORT") == "true"
    )
    return JSONResponse(
        {
            "enabled": result is not None,
            **(
                {
                    **result,
                    "resultVersion": 1,
                    **({"surfaceVersion": 1} if advertise_surface else {}),
                }
                if result
                else {}
            ),
        },
        headers=NO_STORE,
    )


@router.post("/activity", include_in_schema=False)
async def report_activity(request: Request, uid: str = Depends(require_firebase_auth_read_only)):
    if not product_activity.enabled_for(uid):
        raise HTTPException(404, "Product observation unavailable", headers=NO_STORE)
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 4000:
            raise HTTPException(413, "Request too large", headers=NO_STORE)
    try:
        payload = Observation.model_validate_json(body)
        UUID(payload.generation)

        def _record() -> bool:
            if payload.result is not None and payload.surface is not None:
                return bool(
                    product_activity.observe(
                        uid,
                        payload.generation,
                        payload.actionId,
                        payload.phase,
                        "client_reported",
                        payload.operationId,
                        event_result=payload.result,
                        surface=payload.surface,
                    )
                )
            if payload.result is not None:
                return bool(
                    product_activity.observe(
                        uid,
                        payload.generation,
                        payload.actionId,
                        payload.phase,
                        "client_reported",
                        payload.operationId,
                        event_result=payload.result,
                    )
                )
            if payload.surface is not None:
                return bool(
                    product_activity.observe(
                        uid,
                        payload.generation,
                        payload.actionId,
                        payload.phase,
                        "client_reported",
                        payload.operationId,
                        surface=payload.surface,
                    )
                )
            return bool(
                product_activity.observe(
                    uid,
                    payload.generation,
                    payload.actionId,
                    payload.phase,
                    "client_reported",
                    payload.operationId,
                )
            )

        recorded = await run_in_threadpool(_record)
    except (ValueError, ValidationError):
        raise HTTPException(400, "Invalid product observation", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "Product observation unavailable", headers=NO_STORE) from None
    if len(os.getenv("ONE_PLG_WELCOME_EMAIL_SECRET", "")) >= 32:
        try:
            from hushh_mcp.services.subagent_discovery_email_service import record_subagent_touch

            asyncio.create_task(record_subagent_touch(uid, payload.actionId))
        except Exception:  # noqa: BLE001
            pass
    return JSONResponse({"recorded": recorded}, headers=NO_STORE)


@router.post("/snapshot", include_in_schema=False)
async def export_snapshot(request: Request):
    secret = os.getenv("ONE_PLG_EXPORT_SECRET", "")
    allowed = {
        uid.strip() for uid in os.getenv("ONE_PLG_EXPORT_ACCOUNT_IDS", "").split(",") if uid.strip()
    }
    permission_cohort = os.getenv("ONE_PLG_SUBSCRIPTION_ENABLED") == "true"
    if (
        os.getenv("ONE_PLG_EXPORT_ENABLED") != "true"
        or os.getenv("GOOGLE_CLOUD_PROJECT") != "hushh-pda"
        or current_auth_lane() != "production"
        or len(secret) < 32
        or len(allowed) > 100
        or (not allowed and not permission_cohort)
    ):
        raise HTTPException(404, "PLG export unavailable", headers=NO_STORE)
    body = await _signed_body(request, secret=secret, purpose="snapshot")
    try:
        payload = PilotRequest.model_validate_json(body)
        if request.headers.get("x-plg-version") == "2":
            payload = payload.model_copy(update={"version": 2})
        if permission_cohort:
            allowed.update(
                await marketing_preferences.permitted_snapshot_accounts(
                    [account.accountId for account in payload.accounts]
                )
            )
        result = await asyncio.wait_for(
            snapshot(payload, allowed, datetime.now(timezone.utc)), timeout=25
        )
    except (ValueError, ValidationError):
        raise HTTPException(
            400, "Invalid pilot request or result limit exceeded", headers=NO_STORE
        ) from None
    except Exception:
        raise HTTPException(503, "Task evidence unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


def _nonproduction_export_scope(environment: Literal["dev", "uat"]):
    from hushh_mcp.services.plg_read_secrets import read_secret, secret_in_use

    prefix = environment.upper()
    secret_name = f"ONE_PLG_{prefix}_EXPORT_SECRET"
    secret = read_secret(secret_name)
    allowed = {
        uid.strip()
        for uid in os.getenv(f"ONE_PLG_ACTIVITY_{prefix}_ACCOUNT_IDS", "").split(",")
        if uid.strip()
    }
    if (
        os.getenv("ONE_PLG_ACTIVITY_EXPORT_ENABLED", os.getenv(f"ONE_PLG_{prefix}_EXPORT_ENABLED"))
        != "true"
        or os.getenv("ONE_PLG_ACTIVITY_ENABLED") != "true"
        or os.getenv(f"ONE_PLG_ACTIVITY_{prefix}_ENABLED") != "true"
        or os.getenv("ONE_PLG_ACTIVITY_ALL_REGISTERED") == "true"
        or os.getenv("GOOGLE_CLOUD_PROJECT") != f"hushh-pda-{environment}"
        or current_auth_lane() != environment
        or len(secret) < 32
        or secret_in_use(
            secret,
            (
                key
                for key in (
                    "ONE_PLG_EXPORT_SECRET",
                    "ONE_PLG_OWNER_EXPORT_SECRET",
                    "ONE_PLG_UAT_EXPORT_SECRET",
                    "ONE_PLG_DEV_EXPORT_SECRET",
                    "ONE_PLG_ATTEMPT_EMAIL_SECRET",
                    "ONE_PLG_AUDIENCE_SECRET",
                    "ONE_PLG_UAT_AUDIENCE_SECRET",
                    "ONE_PLG_SUBSCRIPTION_SECRET",
                    "ONE_PLG_WELCOME_EMAIL_SECRET",
                )
                if key != secret_name
            ),
        )
        or (environment == "dev" and not 1 <= len(allowed) <= 100)
        or (environment == "dev" and any(len(uid) > 128 for uid in allowed))
    ):
        raise HTTPException(404, "Own activity export unavailable", headers=NO_STORE)
    # None is UAT's registered-owner admission, not an unbounded snapshot grant.
    return secret, None if environment == "uat" else allowed


def _owner_export_scope(environment: Literal["dev", "uat", "production"]):
    from hushh_mcp.services.plg_read_secrets import secret_in_use

    if environment == "dev" or environment == "uat":
        return _nonproduction_export_scope(environment)
    secret = os.getenv("ONE_PLG_OWNER_EXPORT_SECRET", "")
    allowed = {
        uid.strip() for uid in os.getenv("ONE_PLG_OWNER_ACCOUNT_IDS", "").split(",") if uid.strip()
    }
    if (
        environment != "production"
        or current_auth_lane() != "production"
        or os.getenv("GOOGLE_CLOUD_PROJECT") != "hushh-pda"
        or os.getenv("ONE_PLG_OWNER_EXPORT_ENABLED") != "true"
        or os.getenv("ONE_PLG_ACTIVITY_ENABLED") != "true"
        or len(secret) < 32
        or not 1 <= len(allowed) <= 100
        or secret_in_use(
            secret,
            (
                "ONE_PLG_EXPORT_SECRET",
                "ONE_PLG_UAT_EXPORT_SECRET",
                "ONE_PLG_DEV_EXPORT_SECRET",
                "ONE_PLG_AUDIENCE_SECRET",
                "ONE_PLG_UAT_AUDIENCE_SECRET",
                "ONE_PLG_SUBSCRIPTION_SECRET",
                "ONE_PLG_ATTEMPT_EMAIL_SECRET",
                "ONE_PLG_WELCOME_EMAIL_SECRET",
            ),
        )
    ):
        raise HTTPException(404, "Own activity export unavailable", headers=NO_STORE)
    return secret, allowed


def _owner_purpose(action: str, environment: str):
    return (
        f"{action}-{environment}" if environment in {"dev", "uat"} else f"owner.production.{action}"
    )


async def _check_owner_permission(
    request: Request, environment: Literal["dev", "uat", "production"]
):
    secret, allowed = _owner_export_scope(environment)
    body = await _signed_body(
        request, secret=secret, purpose=_owner_purpose("permission", environment)
    )
    try:
        payload = OwnerReadCheck.model_validate_json(body)
        if allowed is not None and payload.accountId not in allowed:
            raise ValueError("Outside UAT cohort")
        result = await asyncio.wait_for(
            owner_read_authority(
                payload.accountId, payload.emailHash, payload.ownerEpoch, environment=environment
            ),
            timeout=30,
        )
    except (ValueError, ValidationError):
        raise HTTPException(400, "Invalid UAT permission request", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "UAT permission unavailable", headers=NO_STORE) from None
    return JSONResponse(
        {"environment": environment, "deliveryAuthorized": False, **result}, headers=NO_STORE
    )


async def _export_owner_scope(request: Request, environment: Literal["dev", "uat", "production"]):
    """Session-bound team read; this projection grants no send authority."""
    secret, allowed = _owner_export_scope(environment)
    body = await _signed_body(request, secret=secret, purpose=_owner_purpose("owner", environment))
    try:
        payload = OwnerRequest.model_validate_json(body)
        result = await asyncio.wait_for(
            session_owner_scope(
                allowed, payload.emailHash, datetime.now(timezone.utc), environment=environment
            ),
            timeout=30,
        )
    except (ValueError, ValidationError):
        raise HTTPException(400, "Invalid UAT owner request", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "UAT owner unavailable", headers=NO_STORE) from None
    return JSONResponse(
        {"environment": environment, "deliveryAuthorized": False, "scope": result}, headers=NO_STORE
    )


async def _export_owner_snapshot(
    request: Request, environment: Literal["dev", "uat", "production"]
):
    """Separate signed owner projection; never claim customer reporting."""
    secret, allowed = _owner_export_scope(environment)
    body = await _signed_body(
        request, secret=secret, purpose=_owner_purpose("snapshot", environment)
    )
    try:
        payload = OwnerSnapshotRequest.model_validate_json(body)
        account = payload.accounts[0]
        if allowed is not None and account.accountId not in allowed:
            raise ValueError("Invalid UAT evidence scope")
        check = (account.accountId, account.emailHash, account.ownerEpoch)
        before = await owner_read_authority(*check, environment=environment)
        if not before["allowed"] or before["ownerEpoch"] != account.ownerEpoch:
            raise ValueError("UAT authority changed")
        projection = PilotRequest(
            version=2,
            accounts=[
                PilotAccount(
                    accountId=account.accountId, journey=account.journey, since=account.since
                )
            ],
        )
        result = await asyncio.wait_for(
            snapshot(
                projection, {account.accountId}, datetime.now(timezone.utc), environment=environment
            ),
            timeout=25,
        )
        after = await owner_read_authority(*check, environment=environment)
        row = result["accounts"][0]
        if (
            after != before
            or row.get("deleted") is not False
            or not row.get("activity")
            or row["activity"].get("epoch") != account.ownerEpoch
        ):
            raise ValueError("UAT authority changed")
    except (ValueError, ValidationError):
        raise HTTPException(400, "Invalid UAT evidence request", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "UAT task evidence unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


@router.post("/permission-dev", include_in_schema=False)
async def check_dev_read_permission(request: Request):
    return await _check_owner_permission(request, "dev")


@router.post("/owner-dev", include_in_schema=False)
async def export_dev_owner_scope(request: Request):
    return await _export_owner_scope(request, "dev")


@router.post("/snapshot-dev", include_in_schema=False)
async def export_dev_snapshot(request: Request):
    return await _export_owner_snapshot(request, "dev")


@router.post("/permission-uat", include_in_schema=False)
async def check_uat_read_permission(request: Request):
    return await _check_owner_permission(request, "uat")


@router.post("/owner-uat", include_in_schema=False)
async def export_uat_owner_scope(request: Request):
    return await _export_owner_scope(request, "uat")


@router.post("/snapshot-uat", include_in_schema=False)
async def export_uat_snapshot(request: Request):
    return await _export_owner_snapshot(request, "uat")


@router.post("/permission-owner", include_in_schema=False)
async def check_production_owner_permission(request: Request):
    return await _check_owner_permission(request, "production")


@router.post("/owner", include_in_schema=False)
async def export_production_owner(request: Request):
    return await _export_owner_scope(request, "production")


@router.post("/snapshot-owner", include_in_schema=False)
async def export_production_owner_snapshot(request: Request):
    return await _export_owner_snapshot(request, "production")


@router.post("/audience", include_in_schema=False)
async def export_audience(request: Request):
    # Contact identity has a separate credential/purpose from measurement,
    # enrollment and delivery. Registering never opts anyone into mail.
    secret = os.getenv("ONE_PLG_AUDIENCE_SECRET", "")
    if (
        os.getenv("ONE_PLG_AUDIENCE_ENABLED") != "true"
        or os.getenv("GOOGLE_CLOUD_PROJECT") != "hushh-pda"
        or current_auth_lane() != "production"
        or len(secret) < 32
    ):
        raise HTTPException(404, "PLG audience unavailable", headers=NO_STORE)
    body = await _signed_body(request, secret=secret, purpose="audience")
    try:
        payload = AudienceRequest.model_validate_json(body)
        result = await asyncio.wait_for(
            audience_page(payload, secret, datetime.now(timezone.utc)), timeout=25
        )
    except (AudienceCursorError, ValidationError):
        raise HTTPException(400, "Invalid audience request", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "Audience evidence unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


@router.post("/audience-uat", include_in_schema=False)
async def export_uat_audience(request: Request):
    secret = uat_audience_secret()
    if secret is None:
        raise HTTPException(404, "UAT audience unavailable", headers=NO_STORE)
    body = await _signed_body(request, secret=secret, purpose="audience-uat")
    try:
        payload = AudienceRequest.model_validate_json(body)
        result = await asyncio.wait_for(
            audience_page(payload, secret, datetime.now(timezone.utc), environment="uat"),
            timeout=25,
        )
    except (AudienceCursorError, ValidationError):
        raise HTTPException(400, "Invalid audience request", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "UAT audience evidence unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


@router.post("/customer-cohort", include_in_schema=False)
async def export_customer_cohort(request: Request):
    secret = os.getenv("ONE_PLG_AUDIENCE_SECRET", "")
    if (
        os.getenv("ONE_PLG_AUDIENCE_ENABLED") != "true"
        or os.getenv("GOOGLE_CLOUD_PROJECT") != "hushh-pda"
        or current_auth_lane() != "production"
        or len(secret) < 32
    ):
        raise HTTPException(404, "Customer cohort unavailable", headers=NO_STORE)
    body = await _signed_body(request, secret=secret, purpose="customer-cohort")
    try:
        payload = CohortRequest.model_validate_json(body)
    except ValidationError:
        raise HTTPException(400, "Invalid customer cohort request", headers=NO_STORE) from None
    try:
        result = await asyncio.wait_for(
            customer_cohort_page(payload, secret, datetime.now(timezone.utc)), timeout=25
        )
    except CohortCursorError:
        raise HTTPException(400, "Invalid customer cohort cursor", headers=NO_STORE) from None
    except Exception:
        raise HTTPException(503, "Customer cohort unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


async def _signed_body(request: Request, *, secret: str, purpose: str) -> bytearray:
    timestamp = request.headers.get("x-plg-timestamp", "")
    signature = request.headers.get("x-plg-signature", "")
    if (
        not re.fullmatch(r"[0-9]{13}", timestamp)
        or abs(time.time() * 1000 - int(timestamp)) > 300_000
    ):
        raise HTTPException(401, "Invalid integration signature", headers=NO_STORE)
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 16_000:
            raise HTTPException(413, "Request too large", headers=NO_STORE)
    expected = hmac.new(
        secret.encode(), f"{purpose}\n{timestamp}\n".encode() + body, hashlib.sha256
    ).hexdigest()
    if not re.fullmatch(r"[a-f0-9]{64}", signature) or not hmac.compare_digest(signature, expected):
        raise HTTPException(401, "Invalid integration signature", headers=NO_STORE)
    return body
