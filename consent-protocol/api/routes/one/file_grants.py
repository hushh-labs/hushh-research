# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Live File Grant routes for listing active grants and publishing CAS revisions."""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response

from api.middleware import require_firebase_auth, require_firebase_auth_read_only
from hushh_mcp.services.live_file_grant_service import (
    LiveFileGrantError,
    LiveFileGrantService,
)

router = APIRouter(prefix="/api/one/file-grants", tags=["One Live File Grants"])

_STATUS = {
    "grant_unavailable": 404,
    "shared_object_unavailable": 404,
    "grant_not_active": 409,
    "grant_not_live": 409,
    "revision_conflict": 409,
    "dek_rotation_required": 409,
    "grant_expired": 410,
    "shared_object_expired": 410,
    "payload_too_large": 413,
    "invalid_share_mode": 422,
    "invalid_revision": 422,
    "invalid_dek_epoch": 422,
    "invalid_shared_object": 422,
    "invalid_envelope": 422,
    "invalid_vault_blob": 422,
    "recipient_limit_exceeded": 429,
}

_DETAIL = {
    "grant_unavailable": "This file grant is unavailable.",
    "shared_object_unavailable": "The uploaded encrypted file object is unavailable.",
    "grant_not_active": "This file grant is no longer active.",
    "grant_not_live": "Snapshot shares are immutable and cannot publish revisions.",
    "revision_conflict": "A newer revision already exists. Refresh before publishing.",
    "dek_rotation_required": "A peer was revoked; rotate the encryption key before publishing.",
    "grant_expired": "This file grant has expired.",
    "shared_object_expired": "The uploaded encrypted file object has expired.",
    "payload_too_large": "File exceeds the maximum encrypted share size (25 MB).",
    "recipient_limit_exceeded": "Maximum recipient limit reached for this shared object.",
}


def _http(error: Exception) -> HTTPException:
    code = str(error) if isinstance(error, LiveFileGrantError) else ""
    status = _STATUS.get(code, 503)
    detail = _DETAIL.get(code, "Could not update file grant right now.")
    return HTTPException(
        status_code=status,
        detail=detail,
        headers={"Cache-Control": "private, no-store"},
    )


def _grants() -> LiveFileGrantService:
    return LiveFileGrantService()


@router.get("")
async def list_owner_live_file_grants(
    response: Response,
    source_file_id: str | None = Query(default=None),
    owner_user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """List this owner's active `live` file grants (optionally filtered by Private File ID)."""
    response.headers["Cache-Control"] = "private, no-store"
    items = await _grants().list_owner_live_grants(
        owner_user_id=owner_user_id,
        source_file_id=source_file_id,
    )
    return {"grants": items}


@router.get("/by-request/{request_id}")
async def get_file_grant_for_request(
    request_id: UUID,
    response: Response,
    actor_user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """Read grant revision status for an authenticated owner or requester."""
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return dict(
            await _grants().get_for_request(
                actor_user_id=actor_user_id,
                request_id=str(request_id),
            )
        )
    except Exception as error:
        raise _http(error) from None


@router.post("/{grant_id}/revisions")
async def publish_file_grant_revision(
    grant_id: UUID,
    response: Response,
    body: dict[str, Any] = Body(...),
    owner_user_id: str = Depends(require_firebase_auth),
) -> dict[str, Any]:
    """Publish a monotonic CAS revision (`Rev N -> Rev N+1`) with DEK rotation checks."""
    response.headers["Cache-Control"] = "private, no-store"
    raw_rev = body.get("expectedRevision")
    raw_epoch = body.get("dekEpoch", 1)
    raw_env = body.get("envelope")
    raw_blob = body.get("vaultBlobRef")
    raw_obj = body.get("sharedObjectId")
    if isinstance(raw_rev, bool) or not isinstance(raw_rev, int):
        raise _http(LiveFileGrantError("invalid_revision"))
    if isinstance(raw_epoch, bool) or not isinstance(raw_epoch, int):
        raise _http(LiveFileGrantError("invalid_dek_epoch"))
    if not isinstance(raw_env, dict):
        raise _http(LiveFileGrantError("invalid_envelope"))
    if not isinstance(raw_blob, dict):
        raise _http(LiveFileGrantError("invalid_vault_blob"))
    try:
        return dict(
            await _grants().publish_revision(
                owner_user_id=owner_user_id,
                grant_id=str(grant_id),
                expected_revision=raw_rev,
                dek_epoch=raw_epoch,
                vault_blob_ref=raw_blob,
                envelope=raw_env,
                shared_object_id=str(raw_obj) if raw_obj is not None else None,
            )
        )
    except Exception as error:
        raise _http(error) from None
