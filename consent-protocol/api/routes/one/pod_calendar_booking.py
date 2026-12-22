"""Owner-local consent and machine-only guest booking doors."""

import json
import os

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from api.routes.one._connector_guards import require_one_calendar_enabled
from api.routes.one.pod_migration import _require_hub_caller
from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from api.routes.one.pod_session import _refuse, authority_or_503
from hushh_mcp.one_adk.pod_connector_tools import calendar_booking_request
from hushh_mcp.services.calendar_booking_links import OwnerRequest
from hushh_mcp.services.calendar_pod_booking import (
    MACHINE_PATH,
    OPERATIONS,
    Approval,
    GrantAccess,
    PodBookingGrants,
    Redemption,
    SlotQuery,
    proof_audience,
)
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.pod_config import resolve_pod_config
from hushh_mcp.services.pod_memory_service import _resolve_log
from hushh_mcp.services.pod_owner_cloud import (
    personal_sandbox_workspace_runtime,
    pod_owner_user_id,
)
from hushh_mcp.services.pod_role import PodRoleRefused, require_serving_role
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT, PodSessionRefused
from hushh_mcp.services.scheduler_identity import SchedulerIdentity

router = APIRouter(prefix=MACHINE_PATH, dependencies=[Depends(require_one_calendar_enabled)])


async def _body(request: Request) -> dict:
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 24000:
            raise HTTPException(413)
        raw.extend(chunk)
    try:
        body = json.loads(raw)
        if isinstance(body, dict):
            return body
    except (ValueError, UnicodeError):
        pass
    raise HTTPException(422, detail="Invalid booking request")


def _result(body: dict) -> JSONResponse:
    return JSONResponse(body, headers={"Cache-Control": "private, no-store"})


def _service() -> PodBookingGrants:
    if not personal_sandbox_workspace_runtime() or not (owner := pod_owner_user_id()):
        raise HTTPException(404)
    return PodBookingGrants(owner, _resolve_log())


async def _owner_identity(authorization: str | None, consent: str | None) -> str:
    door = await owner_local_door(consent, authorization, scope=SCOPE_POD_ACT, held=True)
    claims = await admit_owner_local(scope=SCOPE_POD_ACT, **door)
    return str(claims.get("user_id") or "")


@router.post("/owner-review")
async def owner_review(
    request: Request,
    authorization: str | None = Header(default=None),
    x_consent_token: str | None = Header(default=None),
) -> JSONResponse:
    owner = await _owner_identity(authorization, x_consent_token)
    if owner != _service().owner:
        raise HTTPException(403)
    try:
        query = OwnerRequest.model_validate(await _body(request))
        if query.action not in {"workspace", "review"} or query.schedule:
            raise HTTPException(403)
        result = await calendar_booking_request(owner, query, require_private=True)
        return _result(result)
    except GoogleConnectionError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.reason_code}) from None
    except ValueError:
        raise HTTPException(422, detail="Invalid booking review") from None


@router.post("/owner-grant")
async def owner_grant(
    request: Request,
    authorization: str | None = Header(default=None),
    x_consent_token: str | None = Header(default=None),
) -> JSONResponse:
    owner = await _owner_identity(authorization, x_consent_token)
    service = _service()
    if owner != service.owner:
        raise HTTPException(403)

    async def still_owner() -> None:
        if await _owner_identity(authorization, x_consent_token) != owner:
            raise HTTPException(403)

    try:
        body = Approval.model_validate(await _body(request))
        return _result({"capability": await service.approve(body, before_commit=still_owner)})
    except GoogleConnectionError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.reason_code}) from None
    except ValueError:
        raise HTTPException(422, detail="Invalid booking approval") from None


async def _guest_access(service: PodBookingGrants, pod_id: str) -> None:
    await require_serving_role()
    try:
        await authority_or_503().require_held()
    except PodSessionRefused as exc:
        raise _refuse(exc) from None
    if (
        service.log is None
        or (await resolve_pod_config(service.log, hushh_id=pod_id)).session_only_lockdown
    ):
        raise HTTPException(403)


@router.post("/{operation}")
async def machine_booking(
    operation: str,
    request: Request,
    x_hussh_hub_proof: str | None = Header(default=None),
) -> JSONResponse:
    if operation not in OPERATIONS:
        raise HTTPException(404)
    if not isinstance(getattr(request.state, "hub_identity", None), SchedulerIdentity):
        raise HTTPException(403)
    body = await _body(request)
    pod_id = (os.getenv("HUSSH_ID") or "").strip()
    if not pod_id:
        raise HTTPException(403)
    _require_hub_caller(x_hussh_hub_proof, audience=proof_audience(pod_id, operation, body))

    service = _service()
    try:
        await require_serving_role()
        if operation == "check":
            return _result({"digest": await service.check(GrantAccess.model_validate(body))})

        async def guest_access() -> None:
            await _guest_access(service, pod_id)

        await guest_access()
        if operation == "slots":
            result = await service.slots(SlotQuery.model_validate(body))
            await guest_access()
            return _result(result)
        return _result(
            await service.redeem(Redemption.model_validate(body), authorize=guest_access)
        )
    except PodRoleRefused as exc:
        raise HTTPException(409, detail={"code": exc.code}) from None
    except GoogleConnectionError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.reason_code}) from None
    except ValueError:
        raise HTTPException(422, detail="Invalid booking request") from None
