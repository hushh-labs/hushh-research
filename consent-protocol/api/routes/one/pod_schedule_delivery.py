"""Hub-only queue publication for signed Confidential Sandbox requests."""

from __future__ import annotations

from fastapi import APIRouter, Header, HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool

from api.routes.one.pod_identity_auth import verify_pod_request
from api.routes.one.pod_scheduled_tasks import PrivateScheduleRoute
from hushh_mcp.services.hosted_ace_placement import retained_hosted_ace_placement
from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
    FEED_WAKE_OFFER_PATH,
    OFFER_PATH,
    FeedWakeOffer,
    SandboxScheduleOffer,
    enqueue_feed_wake,
    enqueue_sandbox_schedule,
    normalize_sandbox_environment,
    sandbox_scheduled_delivery_enabled,
    sandbox_worker_email,
)
from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
from hushh_mcp.services.scheduled_run_notice import (
    NOTICE_PATH,
    ScheduledRunNotice,
    enqueue_scheduled_run_notice,
)

router = APIRouter(tags=["personal-agent"], route_class=PrivateScheduleRoute)


async def _verified_schedule_publisher(request: Request, authorization: str | None):
    registry = PersonalAgentRegistryRepo()
    verified = await verify_pod_request(request, authorization, owner_bound=True, registry=registry)
    if verified is None or not verified.signed or verified.standby:
        raise HTTPException(403, detail={"code": "SCHEDULE_PUBLISHER_REFUSED"})
    row = await registry.get_by_hushh_id(verified.hushh_id)
    placement = retained_hosted_ace_placement(row)
    if (
        not row
        or row.get("status") != "provisioned"
        or row.get("pod_signing_key_id") != verified.key_id
        or placement is None
        or placement.hushh_id != verified.hushh_id
    ):
        raise HTTPException(403, detail={"code": "SCHEDULE_PLACEMENT_REFUSED"})
    return verified, row, placement


@router.post(OFFER_PATH, status_code=204)
async def offer_sandbox_schedule(
    request: Request, body: SandboxScheduleOffer, authorization: str | None = Header(default=None)
) -> Response:
    try:
        sandbox_worker_email()
    except ScheduleRefused as exc:
        raise HTTPException(503, detail={"code": exc.code}) from None
    _, _, placement = await _verified_schedule_publisher(request, authorization)
    try:
        await run_in_threadpool(enqueue_sandbox_schedule, body, placement=placement)
    except ScheduleRefused as exc:
        status = 409 if exc.code == "SCHEDULE_DELIVERY_REFUSED" else 503
        raise HTTPException(status, detail={"code": exc.code}) from None
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.post(FEED_WAKE_OFFER_PATH, status_code=204)
async def offer_feed_wake(
    request: Request, body: FeedWakeOffer, authorization: str | None = Header(default=None)
) -> Response:
    """Book the owner's next For you morning run. Only a due time crosses this door."""
    try:
        sandbox_worker_email()
    except ScheduleRefused as exc:
        raise HTTPException(503, detail={"code": exc.code}) from None
    _, _, placement = await _verified_schedule_publisher(request, authorization)
    try:
        await run_in_threadpool(enqueue_feed_wake, body, placement=placement)
    except ScheduleRefused as exc:
        status = 409 if exc.code == "SCHEDULE_DELIVERY_REFUSED" else 503
        raise HTTPException(status, detail={"code": exc.code}) from None
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.post(NOTICE_PATH, status_code=204)
async def publish_scheduled_run_notice(
    request: Request, body: ScheduledRunNotice, authorization: str | None = Header(default=None)
) -> Response:
    lane = normalize_sandbox_environment()
    if not sandbox_scheduled_delivery_enabled(lane):
        raise HTTPException(404, detail={"code": "SCHEDULE_NOTICE_UNAVAILABLE"})
    verified, row, placement = await _verified_schedule_publisher(request, authorization)
    if normalize_sandbox_environment(placement.environment) != lane or not row.get("user_id"):
        raise HTTPException(403, detail={"code": "SCHEDULE_NOTICE_PLACEMENT_REFUSED"})
    try:
        await run_in_threadpool(
            enqueue_scheduled_run_notice,
            body,
            user_id=row["user_id"],
            pod_id=verified.hushh_id,
            key_id=verified.key_id,
        )
    except ScheduleRefused as exc:
        raise HTTPException(409, detail={"code": exc.code}) from None
    return Response(status_code=204, headers={"Cache-Control": "no-store"})
