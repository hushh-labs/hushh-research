"""Authenticated lifecycle reminder preferences, zero-PII workflow checkpoints, and OIDC drain."""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_firebase_auth_read_only
from api.routes.account import _require_account_deletion_cleanup_auth
from api.utils.firebase_admin import get_firebase_auth_app
from hushh_mcp.services.marketing_preferences import (
    PreferenceConflict,
    VerifiedEmailRequired,
)
from hushh_mcp.services.one_lifecycle_reminder_service import (
    drain_lifecycle_reminders,
    get_lifecycle_email_preference,
    update_lifecycle_email_preference,
)
from hushh_mcp.services.one_workflow_checkpoints_service import (
    resolve_workflow_checkpoint,
    upsert_workflow_checkpoint,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one", tags=["One Lifecycle Reminders"])
NO_STORE = {"Cache-Control": "private, no-store, max-age=0", "Pragma": "no-cache"}


class LifecycleEmailPreferencePatch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    enabled: bool | None = None
    actionRemindersEnabled: bool | None = None
    nudgesAndGuidesEnabled: bool | None = None
    quietHoursEnabled: bool | None = None
    timeZone: str | None = Field(default=None, max_length=64)
    mutedSubagents: list[str] | None = Field(default=None, max_length=12)
    expectedRevision: int | None = Field(default=None, ge=0)


class WorkflowCheckpointAction(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    action: Literal["upsert", "complete", "dismiss"] = "upsert"
    subagentKey: str = Field(min_length=2, max_length=32)
    workflowKind: str = Field(min_length=3, max_length=96)
    entityRef: str = Field(min_length=1, max_length=128)
    resumePath: str | None = Field(default=None, min_length=4, max_length=256)
    remindAfterMinutes: int = Field(default=120, ge=5, le=10_080)
    ttlMinutes: int = Field(default=1_440, ge=30, le=20_160)
    metadataSafe: dict[str, Any] | None = None


@router.get("/lifecycle-email-preferences")
async def read_lifecycle_email_preferences(
    uid: str = Depends(require_firebase_auth_read_only),
):
    """Read the owner's action & expiry reminder email preference."""
    try:
        result = await asyncio.wait_for(get_lifecycle_email_preference(uid), timeout=15)
    except PermissionError:
        raise HTTPException(403, "Account unavailable", headers=NO_STORE) from None
    except Exception:
        logger.warning("lifecycle_reminder.read_pref_failed", exc_info=True)
        raise HTTPException(503, "Reminder preferences unavailable", headers=NO_STORE) from None
    return JSONResponse(result, headers=NO_STORE)


@router.patch("/lifecycle-email-preferences")
async def patch_lifecycle_email_preferences(
    body: LifecycleEmailPreferencePatch,
    uid: str = Depends(require_firebase_auth_read_only),
):
    """Update the owner's action & expiry reminder email preference."""
    try:
        result = await asyncio.wait_for(
            update_lifecycle_email_preference(
                uid,
                enabled=body.enabled,
                action_reminders_enabled=body.actionRemindersEnabled,
                nudges_and_guides_enabled=body.nudgesAndGuidesEnabled,
                quiet_hours_enabled=body.quietHoursEnabled,
                time_zone=body.timeZone,
                time_zone_provided="timeZone" in body.model_fields_set,
                muted_subagents=body.mutedSubagents,
                expected_revision=body.expectedRevision,
            ),
            timeout=15,
        )
    except VerifiedEmailRequired as exc:
        raise HTTPException(
            409,
            {"code": "verified_email_required", "message": str(exc)},
            headers=NO_STORE,
        ) from None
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
        logger.warning("lifecycle_reminder.update_pref_failed", exc_info=True)
        raise HTTPException(
            503, "Reminder preference could not be updated", headers=NO_STORE
        ) from None
    return JSONResponse(result, headers=NO_STORE)


@router.post("/workflow-checkpoints")
async def mutate_workflow_checkpoint(
    body: WorkflowCheckpointAction,
    uid: str = Depends(require_firebase_auth_read_only),
):
    """Record, complete, or dismiss a zero-PII incomplete-work checkpoint."""
    try:
        if body.action == "upsert":
            if not body.resumePath:
                raise ValueError("resumePath is required for action='upsert'")
            result = await asyncio.wait_for(
                upsert_workflow_checkpoint(
                    owner_user_id=uid,
                    subagent_key=body.subagentKey,
                    workflow_kind=body.workflowKind,
                    entity_ref=body.entityRef,
                    resume_path=body.resumePath,
                    remind_after_minutes=body.remindAfterMinutes,
                    ttl_minutes=body.ttlMinutes,
                    metadata_safe=body.metadataSafe,
                ),
                timeout=15,
            )
            return JSONResponse({"checkpoint": result}, headers=NO_STORE)
        result = await asyncio.wait_for(
            resolve_workflow_checkpoint(
                owner_user_id=uid,
                subagent_key=body.subagentKey,
                workflow_kind=body.workflowKind,
                entity_ref=body.entityRef,
                action=body.action,
            ),
            timeout=15,
        )
        return JSONResponse(result, headers=NO_STORE)
    except ValueError as exc:
        raise HTTPException(400, str(exc), headers=NO_STORE) from None
    except PermissionError:
        raise HTTPException(403, "Account unavailable", headers=NO_STORE) from None
    except Exception:
        logger.warning("lifecycle_reminder.checkpoint_failed", exc_info=True)
        raise HTTPException(503, "Checkpoint update unavailable", headers=NO_STORE) from None


@router.post("/lifecycle-reminders/drain", include_in_schema=False)
async def drain_lifecycle_reminders_route(
    response: Response,
    limit: int = Query(default=20, ge=1, le=50),
    _authorized: None = Depends(_require_account_deletion_cleanup_auth),
):
    """Bounded OIDC Cloud Scheduler sweep and delivery drain for lifecycle reminders."""
    response.headers.update(NO_STORE)
    app = get_firebase_auth_app()
    try:
        counts = await asyncio.wait_for(
            drain_lifecycle_reminders(limit=limit, app=app),
            timeout=45,
        )
    except Exception:
        logger.warning("lifecycle_reminder.drain_failed", exc_info=True)
        raise HTTPException(
            503, "Lifecycle reminder drain temporarily unavailable", headers=NO_STORE
        ) from None
    return {"success": True, **counts}
