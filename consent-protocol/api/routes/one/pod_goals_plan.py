# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner-local Private Pod routes for Agent-Custody active Goals and Tasks projection.

Opens strictly through ``owner_local_door`` (this pod's app-role session, never
a hub-relayed consent token) so only the owner's unlocked device can view,
project, or clear their active Goals and Tasks plan in Private Pod Agent-Custody.
"""

from __future__ import annotations

import asyncio
import os
from contextlib import contextmanager
from typing import Any, Optional

from fastapi import APIRouter, Body, Header, HTTPException
from fastapi.responses import JSONResponse

from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services import pod_goals_projection as store
from hushh_mcp.services.pod_commit_log import PodLogConflict, PodLogFenced, PodLogTampered
from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id
from hushh_mcp.services.pod_session_authority import (
    SCOPE_PKM_READ,
    SCOPE_POD_CONFIG,
    PodSessionRefused,
)

router = APIRouter(
    prefix="/api/one/pod",
    tags=["personal-agent"],
    route_class=PrivateNoStoreRoute,
)


def _log() -> Any:
    from hushh_mcp.services.pod_memory_service import _resolve_log  # noqa: PLC0415

    return _resolve_log()


def _hushh_id() -> str:
    return (os.environ.get("HUSSH_ID") or "").strip()


@contextmanager
def _store_errors():
    try:
        yield
    except PodLogFenced as exc:
        raise HTTPException(status_code=410, detail={"code": "POD_LOG_FENCED"}) from exc
    except PodLogConflict as exc:
        raise HTTPException(status_code=409, detail={"code": "POD_LOG_CONFLICT"}) from exc
    except PodLogTampered as exc:
        raise HTTPException(
            status_code=503, detail={"code": "GOALS_PROJECTION_UNVERIFIED"}
        ) from exc
    except PodSessionRefused as exc:
        raise HTTPException(status_code=exc.status, detail={"code": exc.code}) from exc


def _refused(exc: store.GoalsProjectionValidationError) -> JSONResponse:
    status = (
        503
        if exc.code == "GOALS_PROJECTION_STORE_UNAVAILABLE"
        else 403
        if exc.code in {"GOALS_PROJECTION_OWNER_MISMATCH", "OWNER_IDENTITY_REQUIRED"}
        else 422
    )
    return JSONResponse(status_code=status, content={"code": exc.code, "message": exc.message})


async def _admit_owner(
    x_consent_token: Optional[str],
    authorization: Optional[str],
    *,
    scope: str,
    held: bool,
) -> str:
    door = await owner_local_door(x_consent_token, authorization, scope=scope, held=held)
    claims = await admit_owner_local(
        door.get("consent_token", ""),
        verifier=door.get("verifier"),
        session=door.get("session"),
        scope=scope,
    )
    owner = str(claims.get("user_id") or "").strip()
    expected_owner = pod_owner_user_id()
    if not owner or (expected_owner and owner != expected_owner):
        raise HTTPException(status_code=403, detail={"code": "POD_OWNER_CHANGED"})
    return owner


@router.get("/goals-plan")
async def get_pod_goals_plan(
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> Any:
    owner = await _admit_owner(x_consent_token, authorization, scope=SCOPE_PKM_READ, held=False)
    try:
        with _store_errors():
            state = await store.read_goals_snapshot(
                await asyncio.to_thread(_log),
                hushh_id=_hushh_id(),
                owner_user_id=owner,
            )
    except store.GoalsProjectionValidationError as exc:
        return _refused(exc)

    pod_cfg = state.config
    effective = state.plan or store.PodGoalsPlanPayload()
    return {
        "goals": [store.dump_projected_goal(g) for g in effective.goals],
        "tasks": [t.model_dump() for t in effective.tasks],
        "sourceUpdatedAt": effective.source_updated_at,
        "recordedAtMs": state.recorded_at_ms,
        "planRevision": state.revision,
        "sessionOnlyLockdown": pod_cfg.session_only_lockdown,
        "backgroundPrepEnabled": pod_cfg.background_prep_enabled,
        "masterVaultKeyLeavesDevice": False,
    }


def _legacy_base(current: store.GoalsSnapshot, body: dict[str, Any]) -> str:
    """Pin safe legacy edits to the exact snapshot checked for omissions."""
    incoming = store.validate_goals_plan_payload(body)
    previous = current.plan
    if current.cleared or (
        previous is not None
        and (
            {g.id for g in previous.goals} - {g.id for g in incoming.goals}
            or {t.id for t in previous.tasks} - {t.id for t in incoming.tasks}
        )
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "GOALS_PLAN_REVISION_REQUIRED",
                "message": (
                    "Update your app and refresh Goals before replacing this plan. "
                    "GET /api/one/pod/goals-plan, review the changes, then send its "
                    "planRevision as expected_plan_revision in the PUT."
                ),
            },
        )
    revision = current.revision
    if not isinstance(revision, str) or not revision:
        raise PodLogTampered("Missing Goals snapshot revision")
    return revision


@router.put("/goals-plan")
async def put_pod_goals_plan(
    payload: dict[str, Any] = Body(...),
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> Any:
    owner = await _admit_owner(x_consent_token, authorization, scope=SCOPE_POD_CONFIG, held=True)
    try:
        with _store_errors():
            body = dict(payload)
            expected = body.pop("expected_plan_revision", None)
            log = await asyncio.to_thread(_log)
            hushh_id = _hushh_id()
            if expected is None:
                current = await store.read_goals_snapshot(
                    log, hushh_id=hushh_id, owner_user_id=owner
                )
                expected = _legacy_base(current, body)
            state, appended = await store.save_goals_snapshot(
                log,
                hushh_id=hushh_id,
                owner_user_id=owner,
                payload=body,
                expected_revision=expected,
            )
            saved = state.require_plan()
    except store.GoalsProjectionValidationError as exc:
        return _refused(exc)

    pod_cfg = state.config
    return {
        "updated": appended,
        "goalsCount": len(saved.goals),
        "tasksCount": len(saved.tasks),
        "recordedAtMs": state.recorded_at_ms,
        "planRevision": state.revision,
        "sessionOnlyLockdown": pod_cfg.session_only_lockdown,
        "masterVaultKeyLeavesDevice": False,
    }


@router.delete("/goals-plan")
async def delete_pod_goals_plan(
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
) -> Any:
    owner = await _admit_owner(x_consent_token, authorization, scope=SCOPE_POD_CONFIG, held=True)
    try:
        with _store_errors():
            recorded_at_ms = await store.clear_pod_goals_projection(
                await asyncio.to_thread(_log),
                hushh_id=_hushh_id(),
                owner_user_id=owner,
            )
    except store.GoalsProjectionValidationError as exc:
        return _refused(exc)
    return {"cleared": True, "recordedAtMs": recorded_at_ms}
