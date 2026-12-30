# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Hub-only One monthly usage allowance and reconciled billing status routes."""

from __future__ import annotations

import os
from datetime import date
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from api.middleware import require_firebase_auth_read_only
from api.middlewares.rate_limit import RateLimits, limiter
from hushh_mcp.services.one_usage_allowance_service import get_usage_allowance_service

router = APIRouter(prefix="/api/one/usage", tags=["One usage"])


def _reconciliation_operator_allowed(user_id: str) -> bool:
    raw = str(os.getenv("ONE_USAGE_RECONCILIATION_OPERATOR_UIDS") or "").strip()
    allowed = {item.strip() for item in raw.split(",") if item.strip()}
    reviewer_uid = str(os.getenv("REVIEWER_UID") or "").strip()
    if reviewer_uid:
        allowed.add(reviewer_uid)
    return bool(user_id and user_id in allowed)


async def _owner_uses_byok(user_id: str) -> bool:
    """Observe whether the caller's personal agent currently runs on owner-funded AI."""
    try:
        from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

        row = await PersonalAgentRegistryRepo().get(user_id)
        if not isinstance(row, dict):
            return False
        mode = str(row.get("model_credential_mode") or "").strip().lower()
        return mode in {"user_adc", "owner_byok", "byok", "owner_key"}
    except Exception:  # noqa: BLE001 - optional hint only; never block allowance read
        return False


@router.get("/allowance")
@limiter.limit(RateLimits.AGENT_CHAT)
async def get_one_usage_allowance(
    request: Request,
    user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """Return the caller's unified monthly allowance meter (text + Live Voice)."""
    del request
    owner_byok = await _owner_uses_byok(user_id)
    return dict(
        await get_usage_allowance_service().get_allowance_status(user_id, owner_byok=owner_byok)
    )


@router.get("")
@limiter.limit(RateLimits.AGENT_CHAT)
async def get_one_usage_summary(
    request: Request,
    user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """Alias for ``GET /api/one/usage/allowance``."""
    del request
    owner_byok = await _owner_uses_byok(user_id)
    return dict(
        await get_usage_allowance_service().get_allowance_status(user_id, owner_byok=owner_byok)
    )


@router.get("/reconciliation")
@limiter.limit(RateLimits.AGENT_CHAT)
async def get_one_usage_reconciliation(
    request: Request,
    usage_day: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    user_id: str = Depends(require_firebase_auth_read_only),
) -> dict[str, Any]:
    """Operator-only aggregate reconciliation by (day, project, model, billing_lane, sku)."""
    del request
    if not _reconciliation_operator_allowed(user_id):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "USAGE_RECONCILIATION_FORBIDDEN",
                "message": "Operator access required.",
            },
        )
    parsed_day = date.fromisoformat(usage_day) if usage_day else None
    return dict(await get_usage_allowance_service().get_reconciliation_report(usage_day=parsed_day))
