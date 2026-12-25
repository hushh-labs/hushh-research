"""Authenticated Push Notification Preferences, Presence Heartbeat & OIDC Omnichannel Drain."""

from __future__ import annotations

import asyncio
import logging
import os
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from google.auth.exceptions import TransportError
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from api.middleware import require_firebase_auth_read_only
from api.routes.account import _verify_account_deletion_cleanup_oidc_token
from api.utils.firebase_admin import get_firebase_auth_app
from hushh_mcp.services.marketing_preferences import PreferenceConflict
from hushh_mcp.services.omnichannel_notification_engine import (
    background_push_disabled,
    get_push_notification_preferences,
    record_user_presence_heartbeat,
    update_push_notification_preferences,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one", tags=["One Omnichannel Push"])
internal_router = APIRouter(prefix="/api/internal/notifications", tags=["Internal Notifications"])
NO_STORE = {"Cache-Control": "private, no-store, max-age=0", "Pragma": "no-cache"}
_PUSH_OIDC_VERIFY_TIMEOUT_SECONDS = 5.0


async def _require_push_lifecycle_scheduler_auth(request: Request) -> None:
    """Authenticate the dedicated push lifecycle Cloud Scheduler job via Google OIDC."""
    audience = str(os.getenv("ONE_PUSH_LIFECYCLE_SCHEDULER_AUDIENCE") or "").strip()
    service_account = (
        str(os.getenv("ONE_PUSH_LIFECYCLE_SCHEDULER_SERVICE_ACCOUNT_EMAIL") or "").strip().lower()
    )
    if not audience or not service_account:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ONE_PUSH_LIFECYCLE_OIDC_MISSING",
                "message": "Push lifecycle scheduler authentication is not configured.",
            },
            headers=NO_STORE,
        )

    authorization = str(request.headers.get("authorization") or "").strip()
    token = authorization.removeprefix("Bearer ").strip()
    if not authorization.startswith("Bearer ") or not token or len(token) > 8192:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "ONE_PUSH_LIFECYCLE_UNAUTHORIZED",
                "message": "Push lifecycle drain is not authorized.",
            },
            headers=NO_STORE,
        )

    try:
        claims = await asyncio.wait_for(
            run_in_threadpool(
                _verify_account_deletion_cleanup_oidc_token,
                token,
                audience,
            ),
            timeout=_PUSH_OIDC_VERIFY_TIMEOUT_SECONDS,
        )
    except (TimeoutError, TransportError):
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ONE_PUSH_LIFECYCLE_OIDC_UNAVAILABLE",
                "message": "Push lifecycle authentication is temporarily unavailable.",
            },
            headers={**NO_STORE, "Retry-After": "5"},
        ) from None
    except Exception:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "ONE_PUSH_LIFECYCLE_UNAUTHORIZED",
                "message": "Push lifecycle drain is not authorized.",
            },
            headers=NO_STORE,
        ) from None

    email = str(claims.get("email") or "").strip().lower()
    if email != service_account or claims.get("email_verified") is not True:
        raise HTTPException(
            status_code=401,
            detail={
                "code": "ONE_PUSH_LIFECYCLE_UNAUTHORIZED",
                "message": "Push lifecycle drain is not authorized.",
            },
            headers=NO_STORE,
        )


class PushNotificationPreferencePatch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    messagesAndRequestsEnabled: bool | None = None
    agentActivityEnabled: bool | None = None
    dailyBriefEnabled: bool | None = None
    nudgesAndUnfinishedWorkEnabled: bool | None = None
    quietHoursEnabled: bool | None = None
    quietHoursStart: int | None = Field(default=None, ge=0, le=23)
    quietHoursEnd: int | None = Field(default=None, ge=0, le=23)
    timeZone: str | None = Field(default=None, max_length=64)
    mutedSubagents: list[str] | None = Field(default=None, max_length=14)
    expectedRevision: int | None = Field(default=None, ge=0)


class PresenceHeartbeatBody(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    timeZone: str | None = Field(default=None, max_length=64)
    touchedSubagent: str | None = Field(default=None, max_length=32)
    platform: Literal["web", "ios", "android"] | None = None


@router.get("/push-preferences")
async def read_push_preferences(
    uid: str = Depends(require_firebase_auth_read_only),
):
    """Read the owner's omnichannel push preferences, timezone, and registered devices."""
    try:
        result = await asyncio.wait_for(get_push_notification_preferences(uid), timeout=15)
    except PermissionError:
        raise HTTPException(403, "Account unavailable", headers=NO_STORE) from None
    except Exception:
        logger.warning("push_preferences.read_failed", exc_info=True)
        raise HTTPException(503, "Push preferences unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


@router.patch("/push-preferences")
async def patch_push_preferences(
    body: PushNotificationPreferencePatch,
    uid: str = Depends(require_firebase_auth_read_only),
):
    """Update the owner's omnichannel push preferences with optimistic revision locking."""
    try:
        result = await asyncio.wait_for(
            update_push_notification_preferences(
                uid,
                messages_and_requests_enabled=body.messagesAndRequestsEnabled,
                agent_activity_enabled=body.agentActivityEnabled,
                daily_brief_enabled=body.dailyBriefEnabled,
                nudges_and_unfinished_work_enabled=body.nudgesAndUnfinishedWorkEnabled,
                quiet_hours_enabled=body.quietHoursEnabled,
                quiet_hours_start=body.quietHoursStart,
                quiet_hours_end=body.quietHoursEnd,
                time_zone=body.timeZone,
                time_zone_provided="timeZone" in body.model_fields_set,
                muted_subagents=body.mutedSubagents,
                expected_revision=body.expectedRevision,
            ),
            timeout=15,
        )
    except PreferenceConflict as exc:
        raise HTTPException(
            409,
            {"code": "preference_conflict", "message": str(exc)},
            headers=NO_STORE,
        ) from None
    except ValueError as exc:
        raise HTTPException(400, str(exc), headers=NO_STORE) from None
    except PermissionError as exc:
        raise HTTPException(403, str(exc), headers=NO_STORE) from None
    except Exception:
        logger.warning("push_preferences.update_failed", exc_info=True)
        raise HTTPException(
            503, "Push preferences could not be updated", headers=NO_STORE
        ) from None
    return JSONResponse(result, headers=NO_STORE)


@router.post("/presence/heartbeat")
async def post_presence_heartbeat(
    body: PresenceHeartbeatBody,
    uid: str = Depends(require_firebase_auth_read_only),
):
    """Record debounced owner presence, sync auto-detected timezone, and reset win-back."""
    try:
        result = await asyncio.wait_for(
            record_user_presence_heartbeat(
                uid,
                time_zone=body.timeZone,
                touched_subagent=body.touchedSubagent,
                platform=body.platform,
            ),
            timeout=10,
        )
    except PermissionError:
        raise HTTPException(403, "Account unavailable", headers=NO_STORE) from None
    except Exception:
        logger.warning("push_presence.heartbeat_failed", exc_info=True)
        raise HTTPException(503, "Presence update unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


@internal_router.post("/lifecycle-drain", include_in_schema=False)
async def drain_omnichannel_lifecycle_route(
    response: Response,
    limit: int = Query(default=50, ge=1, le=200),
    _authorized: None = Depends(_require_push_lifecycle_scheduler_auth),
):
    """Dedicated OIDC 5-minute Cloud Scheduler sweep for daypart pushes, win-back, and email backup."""
    response.headers.update(NO_STORE)
    from hushh_mcp.services.one_daily_habit_push_service import (
        drain_daily_habit_and_checkpoint_pushes,
    )
    from hushh_mcp.services.one_inactivity_winback_service import drain_inactivity_winback_pushes
    from hushh_mcp.services.one_lifecycle_reminder_service import drain_lifecycle_reminders

    app = get_firebase_auth_app()
    habit_counts: dict[str, int] = {}
    winback_counts: dict[str, int] = {}
    email_counts: dict[str, int] = {}
    failed_drains: list[str] = []
    try:
        habit_counts = await asyncio.wait_for(
            drain_daily_habit_and_checkpoint_pushes(limit=limit),
            timeout=45,
        )
    except Exception:
        logger.warning("omnichannel_drain.habit_push_failed", exc_info=True)
        habit_counts = {"error": 1}
        failed_drains.append("habit_push")

    try:
        winback_counts = await asyncio.wait_for(
            drain_inactivity_winback_pushes(limit=limit),
            timeout=45,
        )
    except Exception:
        logger.warning("omnichannel_drain.winback_push_failed", exc_info=True)
        winback_counts = {"error": 1}
        failed_drains.append("winback_push")

    if background_push_disabled():
        email_counts = {"disabled": 1}
    else:
        try:
            email_counts = await asyncio.wait_for(
                drain_lifecycle_reminders(limit=min(limit, 50), app=app),
                timeout=45,
            )
        except Exception:
            logger.warning("omnichannel_drain.lifecycle_email_failed", exc_info=True)
            email_counts = {"error": 1}
            failed_drains.append("lifecycle_email")

    payload = {
        "success": len(failed_drains) == 0,
        "failed_drains": failed_drains,
        "habit_push": habit_counts,
        "winback_push": winback_counts,
        "lifecycle_email": email_counts,
    }
    if failed_drains:
        return JSONResponse(status_code=503, content=payload, headers=NO_STORE)
    return JSONResponse(status_code=200, content=payload, headers=NO_STORE)
