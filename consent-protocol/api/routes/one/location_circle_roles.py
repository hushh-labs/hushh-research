"""Named Circle member admin role controls.

Kept in its own router (same ``/api/one/location`` prefix) so the legacy
``workflow.setup.location`` contract, which is derived from
``api.routes.one.location``, does not acquire new executors.
"""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict

from api.middleware import require_vault_owner_token
from api.middlewares.rate_limit import RateLimits, limiter
from api.routes.one.location import (
    _circle_service,
    _CircleId,
    _CircleMemberUserId,
    _handle_error,
    _set_private_no_store,
    _user_id,
)

router = APIRouter(prefix="/api/one", tags=["One Location"])


class UpdateCircleMemberRoleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role: Literal["admin", "member"]


@router.patch("/location/circles/{circle_id}/members/{member_user_id}/role")
@limiter.limit(RateLimits.ONE_LOCATION_CIRCLE_MUTATION)
def update_named_location_circle_member_role(
    request: Request,
    response: Response,
    circle_id: _CircleId,
    member_user_id: _CircleMemberUserId,
    payload: UpdateCircleMemberRoleRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    del request
    _set_private_no_store(response)
    try:
        return _circle_service().set_member_role(
            owner_user_id=_user_id(token_data),
            circle_id=circle_id,
            member_user_id=member_user_id,
            role=payload.role,
        )
    except Exception as exc:
        raise _handle_error(exc) from exc
