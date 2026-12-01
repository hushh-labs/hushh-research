"""Direct owner-pod browser API. No runtime or receipts are constructed here."""

from __future__ import annotations

from dataclasses import asdict
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import StreamingResponse
from fastapi.routing import APIRoute
from pydantic import Field, model_validator

from api.routes.one.pod_session import verified_session
from hushh_mcp.services.pod_browser.contracts import BrowserAction, BrowserRefused, StrictContract
from hushh_mcp.services.pod_browser.delivery import BrowserDelivery
from hushh_mcp.services.pod_browser.information import InformationField
from hushh_mcp.services.pod_browser.task_contracts import (
    BrowserCapability,
    BrowserOwnerAccess,
    BrowserTaskReceipt,
    BrowserTaskRequest,
    BrowserTaskSnapshot,
)
from hushh_mcp.services.pod_browser.task_runtime import BrowserTaskRuntime
from hushh_mcp.services.pod_session_authority import (
    ROLE_APP,
    SCOPE_BROWSER_CONTROL,
    SCOPE_BROWSER_INVOKE,
    SCOPE_BROWSER_OBSERVE,
    PodSessionRefused,
)
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmissionRefused, pod_incarnation


def no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store, private"
    response.headers["Pragma"] = "no-cache"


class PrivateBrowserRoute(APIRoute):
    validation_refusal_code = "BROWSER_REQUEST_INVALID"

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def private_handler(request: Request):
            try:
                return await handler(request)
            except RequestValidationError:
                # Default FastAPI errors echo input, which can be a password.
                raise HTTPException(422, detail={"code": self.validation_refusal_code}) from None

        return private_handler


router = APIRouter(
    prefix="/api/one/pod/browser",
    tags=["personal-agent"],
    dependencies=[Depends(no_store)],
    route_class=PrivateBrowserRoute,
)


async def owner_access(
    request: Request, authorization: str | None, scope: str, *, bind_runtime: bool = True
) -> BrowserOwnerAccess:
    authority, claims = verified_session(authorization, role=ROLE_APP, scope=scope)
    erasure_epoch = authority.epoch if not bind_runtime else None
    if not bind_runtime and claims.get("epoch") != erasure_epoch:
        raise refusal(BrowserRefused("BROWSER_OWNER_REFUSED"))
    if authority.environment not in {"dev", "development", "uat"}:
        raise refusal(BrowserRefused("BROWSER_ENVIRONMENT_UNAVAILABLE"))
    wire_env: Literal["development", "uat"] = (
        "uat" if authority.environment == "uat" else "development"
    )
    incarnation = pod_incarnation()
    if "/tasks/" in request.url.path:
        if request.headers.get("X-Browser-Pod-Incarnation") != incarnation:
            raise refusal(BrowserRefused("BROWSER_INCARNATION_CHANGED"))

    async def check() -> None:
        try:
            current_authority, current_claims = verified_session(
                authorization, role=ROLE_APP, scope=scope
            )
            if (
                current_authority is not authority
                or current_claims != claims
                or pod_incarnation() != incarnation
                or (not bind_runtime and authority.epoch != erasure_epoch)
            ):
                raise BrowserRefused("BROWSER_OWNER_REFUSED")
            await authority.require_held()
        except (PodSessionRefused, HTTPException):
            # Long-running tasks receive stable codes, never bearer/identity details.
            raise BrowserRefused("BROWSER_OWNER_REFUSED") from None

    try:
        await check()
    except BrowserRefused as exc:
        raise refusal(exc) from None
    access = BrowserOwnerAccess(
        owner_id=str(claims["user_id"]),
        pod_id=str(claims["hushh_id"]),
        incarnation=incarnation,
        expires_at=int(claims["exp"]),
        check=check,
        environment=wire_env,
    )
    if bind_runtime:
        from hushh_mcp.services.pod_browser.composition import bind_browser_owner

        await bind_browser_owner(request.app, access)
    return access


async def invoking(
    request: Request, authorization: str | None = Header(default=None)
) -> BrowserOwnerAccess:
    return await owner_access(request, authorization, SCOPE_BROWSER_INVOKE)


async def observing(
    request: Request, authorization: str | None = Header(default=None)
) -> BrowserOwnerAccess:
    return await owner_access(request, authorization, SCOPE_BROWSER_OBSERVE)


async def controlling(
    request: Request, authorization: str | None = Header(default=None)
) -> BrowserOwnerAccess:
    return await owner_access(request, authorization, SCOPE_BROWSER_CONTROL)


InvokeOwner = Annotated[BrowserOwnerAccess, Depends(invoking)]
ObserveOwner = Annotated[BrowserOwnerAccess, Depends(observing)]
ControlOwner = Annotated[BrowserOwnerAccess, Depends(controlling)]


async def erasing(
    request: Request, authorization: str | None = Header(default=None)
) -> BrowserOwnerAccess:
    return await owner_access(request, authorization, SCOPE_BROWSER_CONTROL, bind_runtime=False)


EraseOwner = Annotated[BrowserOwnerAccess, Depends(erasing)]


def refusal(exc: BrowserRefused) -> HTTPException:
    if exc.code == "BROWSER_TASK_NOT_FOUND":
        status = 404
    elif exc.code in {"BROWSER_OWNER_REFUSED", "BROWSER_BINDING_REFUSED"}:
        status = 403
    elif exc.code in {
        "BROWSER_FRAME_NOT_READY",
        "BROWSER_OWNER_APPROVAL_REQUIRED",
        "BROWSER_LOGIN_CAPTURE_UNAVAILABLE",
    }:
        status = 409
    elif any(
        word in exc.code
        for word in ("CHANGED", "CONFLICT", "REPLAY", "ACTIVE", "RECOVERY_REQUIRES_OWNER")
    ):
        status = 409
    else:
        status = 503
    return HTTPException(status_code=status, detail={"code": exc.code})


def runtime(request: Request) -> BrowserTaskRuntime:
    installed = getattr(request.app.state, "browser_task_runtime", None)
    if not isinstance(installed, BrowserTaskRuntime):
        raise refusal(BrowserRefused("BROWSER_CLOUD_GATE_UNAVAILABLE"))
    return installed


class CreateTask(StrictContract):
    request_id: str = Field(pattern=r"^[a-zA-Z0-9_-]{8,128}$")
    goal: str = Field(min_length=1, max_length=4096, repr=False)
    allowed_origins: list[str] = Field(default_factory=list, max_length=20, repr=False)
    fields: list[InformationField] = Field(default_factory=list, max_length=16)
    start_paused: bool = False

    def task_request(self) -> BrowserTaskRequest:
        try:
            return BrowserTaskRequest(
                request_id=self.request_id,
                goal=self.goal,
                allowed_origins=tuple(self.allowed_origins),
                fields=tuple(self.fields),
                start_paused=self.start_paused,
            )
        except ValueError:
            raise HTTPException(422, detail={"code": "BROWSER_TASK_REQUEST_INVALID"}) from None


class ControlRequest(StrictContract):
    operation: Literal["takeover", "halt", "resume", "cancel"]
    control_epoch: int = Field(ge=1)


class InputRequest(BrowserAction):
    # FastAPI validates parsed JSON arrays; the execution contract uses tuples.
    keys: list[str] = Field(default_factory=list, max_length=4)

    def action(self) -> BrowserAction:
        values = self.model_dump(exclude_unset=True)
        if "keys" in values:
            values["keys"] = tuple(values["keys"])
        return BrowserAction.model_validate(values)


class ReviewRequest(StrictContract):
    review_id: str = Field(min_length=1, max_length=128)
    receipt: str = Field(pattern=r"^[A-Za-z0-9_-]{32,128}$", repr=False)


class SessionRequest(StrictContract):
    operation: Literal["remember", "restore", "forget"]
    origin: str = Field(min_length=1, max_length=4096, repr=False)
    account_id: str = Field(min_length=1, max_length=256, repr=False)


class ForgetSessionsRequest(StrictContract):
    sec_id: str = Field(pattern=r"^sec_[a-f0-9]{16}$")
    origins: list[Annotated[str, Field(max_length=2048)]] = Field(
        min_length=1, max_length=16, repr=False
    )

    @model_validator(mode="after")
    def exact_origins(self):
        from hushh_mcp.services.pod_browser.session_erasure import exact_session_selection

        try:
            exact_session_selection(self.sec_id, self.origins)
        except BrowserRefused:
            raise ValueError("Exact public origins required") from None
        return self


class CredentialUseRequest(StrictContract):
    operation_id: str = Field(pattern=r"^[A-Za-z0-9_-]{8,128}$")
    handle: str = Field(pattern=r"^sec_[a-f0-9]{16}$")
    control_epoch: int = Field(ge=1)


class CredentialPrepareRequest(CredentialUseRequest):
    record_revision: int = Field(ge=1)
    source_content_revision: int = Field(ge=1)
    source_manifest_revision: int = Field(ge=1)
    remember_session: bool = False


class TransientCredentialUseRequest(CredentialUseRequest):
    envelope: dict = Field(repr=False)


class ClaimedCapturedLoginResponse(StrictContract):
    origin: str = Field(min_length=8, max_length=2048, repr=False)
    username: str = Field(min_length=1, max_length=512, repr=False)
    password: str = Field(min_length=1, max_length=4096, repr=False)


class SaveDownload(StrictContract):
    name: str = Field(min_length=1, max_length=255, repr=False)
    parent: str = Field(default="root", pattern=r"^(?:root|[a-f0-9]{32})$")
    confirmed: Literal[True]


@router.get("/capability", response_model=BrowserCapability)
async def browser_capability(request: Request, owner: ObserveOwner):
    installed = getattr(request.app.state, "browser_task_runtime", None)
    if not isinstance(installed, BrowserTaskRuntime):
        return BrowserCapability(
            available=False,
            code=getattr(request.app.state, "browser_unavailable_code", None)
            or "BROWSER_CLOUD_GATE_UNAVAILABLE",
            owner_id=owner.owner_id,
            pod_id=owner.pod_id,
            incarnation=owner.incarnation,
            environment=owner.environment,
        )
    try:
        await installed.require_owner(owner)
        return installed.capability()
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/tasks", response_model=BrowserTaskSnapshot, status_code=202)
async def create_task(request: Request, body: CreateTask, owner: InvokeOwner):
    try:
        return await runtime(request).start(owner, body.task_request())
    except BrowserRefused as exc:
        raise refusal(exc) from None
    except PodUpgradeAdmissionRefused:
        raise refusal(BrowserRefused("BROWSER_DRAINING")) from None


@router.post("/worker")
async def browser_worker(
    request: Request, body: BrowserDelivery, authorization: str | None = Header(default=None)
):
    import asyncio

    from hushh_mcp.services.pod_files.jobs import worker_origin
    from hushh_mcp.services.pod_role import require_serving_role
    from hushh_mcp.services.pod_worker_binding import WorkerBindingRefused, gcp_worker_binding
    from hushh_mcp.services.scheduler_identity import (
        SchedulerIdentityError,
        verify_scheduler_request,
    )

    try:
        worker = gcp_worker_binding(capability="browser")
        await asyncio.to_thread(
            verify_scheduler_request,
            authorization_header=authorization,
            audience=worker_origin(),
            allowed_emails=(worker.service_account,),
        )
        from hushh_mcp.services.pod_browser.composition import hold_browser_delivery

        return await hold_browser_delivery(
            request.app, body.model_dump(mode="json"), check=require_serving_role
        )
    except (SchedulerIdentityError, WorkerBindingRefused):
        raise HTTPException(403, detail={"code": "BROWSER_TASK_DELIVERY_REFUSED"}) from None
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.get("/tasks", response_model=list[BrowserTaskReceipt])
async def list_tasks(request: Request, owner: ObserveOwner):
    installed = getattr(request.app.state, "browser_task_runtime", None)
    if not isinstance(installed, BrowserTaskRuntime):
        return []
    try:
        return await installed.list_tasks(owner)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.get("/tasks/{task_id}", response_model=BrowserTaskSnapshot)
async def task_status(request: Request, task_id: str, owner: ObserveOwner):
    try:
        return await runtime(request).read(owner, task_id)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.get("/tasks/{task_id}/events")
async def task_events(request: Request, task_id: str, owner: ObserveOwner):
    installed = runtime(request)
    try:
        initial = await installed.read(owner, task_id)
    except BrowserRefused as exc:
        raise refusal(exc) from None

    async def event_stream():
        first = True
        try:
            async for snapshot in installed.watch_events(owner, task_id):
                if await request.is_disconnected():
                    return
                if first:
                    first = False
                    payload = (snapshot or initial).model_dump_json()
                    yield f"event: snapshot\ndata: {payload}\n\n"
                    continue
                if snapshot is None:
                    yield ": keepalive\n\n"
                    continue
                yield f"event: snapshot\ndata: {snapshot.model_dump_json()}\n\n"
        except BrowserRefused:
            return

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store, private",
            "Pragma": "no-cache",
            "X-Accel-Buffering": "no",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/tasks/{task_id}/frame")
async def task_frame(request: Request, task_id: str, owner: ObserveOwner):
    try:
        snapshot, frame = await runtime(request).frame(owner, task_id)
        return Response(
            frame.png,
            media_type="image/png",
            headers={
                "Cache-Control": "no-store, private",
                "Pragma": "no-cache",
                "X-Content-Type-Options": "nosniff",
                "X-Browser-Control-Epoch": str(snapshot.control_epoch),
                "X-Browser-Pod-Incarnation": snapshot.binding.incarnation,
                "X-Browser-Task-Id": snapshot.binding.task_id,
                "X-Browser-Pod-Id": snapshot.binding.pod_id,
                "X-Browser-Sequence": str(frame.sequence),
                "X-Browser-Next-Sequence": str(snapshot.next_sequence),
                "X-Browser-Revision": str(snapshot.revision),
                "X-Browser-Width": str(frame.width),
                "X-Browser-Height": str(frame.height),
            },
        )
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/tasks/{task_id}/control", response_model=BrowserTaskSnapshot)
async def task_control(request: Request, task_id: str, body: ControlRequest, owner: ControlOwner):
    try:
        return await runtime(request).control(owner, task_id, body.operation, body.control_epoch)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/tasks/{task_id}/input", response_model=BrowserTaskSnapshot, status_code=202)
async def task_input(request: Request, task_id: str, body: InputRequest, owner: ControlOwner):
    try:
        return await runtime(request).submit_input(owner, task_id, body.action())
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/tasks/{task_id}/review", response_model=BrowserTaskSnapshot)
async def task_review(request: Request, task_id: str, body: ReviewRequest, owner: ControlOwner):
    try:
        return await runtime(request).confirm_review(owner, task_id, body.review_id, body.receipt)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.get("/tasks/{task_id}/credentials")
async def task_credentials(request: Request, task_id: str, origin: str, owner: ControlOwner):
    try:
        return await runtime(request).credential_catalog(owner, task_id, origin)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post(
    "/tasks/{task_id}/credentials/use", response_model=BrowserTaskSnapshot, status_code=202
)
async def use_credential(
    request: Request, task_id: str, body: CredentialPrepareRequest, owner: ControlOwner
):
    try:
        return await runtime(request).prepare_credential(owner, task_id, **body.model_dump())
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post(
    "/tasks/{task_id}/credentials/transient", response_model=BrowserTaskSnapshot, status_code=202
)
async def use_transient_credential(
    request: Request, task_id: str, body: TransientCredentialUseRequest, owner: ControlOwner
):
    try:
        if len(str(body.envelope)) > 40000:
            raise BrowserRefused("BROWSER_CREDENTIAL_TRANSIENT_REFUSED")
        return await runtime(request).use_credential(
            owner,
            task_id,
            handle=body.handle,
            operation_id=body.operation_id,
            control_epoch=body.control_epoch,
            transient=(body.envelope, {}),
        )
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post(
    "/tasks/{task_id}/captured-login/claim",
    response_model=ClaimedCapturedLoginResponse,
)
async def claim_captured_login(request: Request, task_id: str, owner: ControlOwner):
    try:
        return await runtime(request).claim_captured_login(owner, task_id)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post(
    "/tasks/{task_id}/captured-login/dismiss",
    response_model=BrowserTaskSnapshot,
)
async def dismiss_captured_login(request: Request, task_id: str, owner: ControlOwner):
    try:
        return await runtime(request).dismiss_captured_login(owner, task_id)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/tasks/{task_id}/session")
async def task_session(request: Request, task_id: str, body: SessionRequest, owner: ControlOwner):
    try:
        return await runtime(request).session(
            owner, task_id, body.operation, body.origin, body.account_id
        )
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/sessions/forget")
async def forget_sessions(request: Request, body: ForgetSessionsRequest, owner: EraseOwner):
    from hushh_mcp.services.pod_browser.session_erasure import OwnerSessionCleanup

    cleanup = getattr(request.app.state, "browser_session_cleanup", None)
    if not isinstance(cleanup, OwnerSessionCleanup):
        raise refusal(BrowserRefused("BROWSER_RECOVERY_UNAVAILABLE"))

    async def fence(site):
        await owner.check()
        installed = getattr(request.app.state, "browser_task_runtime", None)
        if isinstance(installed, BrowserTaskRuntime):
            await installed.require_owner(owner)
            await installed.fence_live_contexts(site)
        await owner.check()

    try:
        await owner.check()
        installed = getattr(request.app.state, "browser_task_runtime", None)
        if isinstance(installed, BrowserTaskRuntime):
            await installed.require_owner(owner)
        receipt = await cleanup.forget(owner, sec_id=body.sec_id, origins=body.origins, fence=fence)
        await owner.check()
        return asdict(receipt)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/tasks/{task_id}/downloads/{download_id}")
async def save_browser_download(
    request: Request,
    task_id: str,
    download_id: str,
    body: SaveDownload,
    owner: ControlOwner,
    authorization: str | None = Header(default=None),
):
    from hushh_mcp.services.pod_browser.task_downloads import save_download
    from hushh_mcp.services.pod_files.contracts import FilesRefused

    async def check():
        await owner.check()
        for scope in ("files.read", "files.manage"):
            authority, claims = verified_session(authorization, role=ROLE_APP, scope=scope)
            if (str(claims["user_id"]), str(claims["hushh_id"])) != (owner.owner_id, owner.pod_id):
                raise BrowserRefused("BROWSER_OWNER_REFUSED")
            await authority.require_held()

    try:
        return await save_download(
            runtime(request),
            owner,
            task_id,
            download_id,
            name=body.name,
            parent=body.parent,
            check=check,
        )
    except BrowserRefused as exc:
        raise refusal(exc) from None
    except FilesRefused as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from None
