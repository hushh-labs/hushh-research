"""Owner-local consent and machine-only guest booking doors."""

import json
import os

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from api.routes.one.pod_migration import _require_hub_caller
from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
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
from hushh_mcp.services.pod_role import require_serving_role
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT
from hushh_mcp.services.scheduler_identity import SchedulerIdentity

router = APIRouter(prefix=MACHINE_PATH)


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


@router.post("/owner-grant")
async def owner_grant(
    request: Request,
    authorization: str | None = Header(default=None),
    x_consent_token: str | None = Header(default=None),
) -> JSONResponse:
    async def owner_identity() -> str:
        door = await owner_local_door(
            x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True
        )
        claims = await admit_owner_local(scope=SCOPE_POD_ACT, **door)
        return str(claims.get("user_id") or "")

    owner = await owner_identity()
    service = _service()
    if owner != service.owner:
        raise HTTPException(403)

    async def still_owner() -> None:
        if await owner_identity() != owner:
            raise HTTPException(403)

    try:
        body = Approval.model_validate(await _body(request))
        return _result({"capability": await service.approve(body, before_commit=still_owner)})
    except GoogleConnectionError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.reason_code}) from None
    except ValueError:
        raise HTTPException(422, detail="Invalid booking approval") from None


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
        if operation == "inventory":
            if body:
                raise HTTPException(422)
            return _result({"accounts": await service.provider.inventory(service.owner)})
        if operation == "check":
            return _result({"digest": await service.check(GrantAccess.model_validate(body))})
        if (await resolve_pod_config(service.log, hushh_id=pod_id)).session_only_lockdown:
            raise HTTPException(403)
        if operation == "slots":
            return _result(await service.slots(SlotQuery.model_validate(body)))
        return _result(await service.redeem(Redemption.model_validate(body)))
    except GoogleConnectionError as exc:
        raise HTTPException(exc.status_code, detail={"code": exc.reason_code}) from None
    except ValueError:
        raise HTTPException(422, detail="Invalid booking request") from None
