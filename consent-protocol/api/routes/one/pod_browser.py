"""Direct owner-pod browser API. No runtime or receipts are constructed here."""

from __future__ import annotations

from dataclasses import asdict
from typing import Annotated, Literal

from fastapi import (
    APIRouter,
    Depends,
    Header,
    HTTPException,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.exceptions import RequestValidationError
from fastapi.responses import StreamingResponse
from fastapi.routing import APIRoute
from pydantic import Field, model_validator

from api.routes.one.pod_session import verified_session
from hushh_mcp.services.pod_browser.contracts import (
    BrowserAction,
    BrowserRefused,
    BrowserTabInfo,
    StrictContract,
)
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
    spawn_new: bool = False
    linked_request_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{8,128}$")
    conversation_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_.:-]{1,256}$")

    def task_request(self) -> BrowserTaskRequest:
        try:
            return BrowserTaskRequest(
                request_id=self.request_id,
                goal=self.goal,
                allowed_origins=tuple(self.allowed_origins),
                fields=tuple(self.fields),
                start_paused=self.start_paused,
                spawn_new=self.spawn_new,
                linked_request_id=self.linked_request_id,
                conversation_id=self.conversation_id,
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


class ReleaseControlRequest(StrictContract):
    control_epoch: int = Field(ge=1)


class SessionExportRequest(StrictContract):
    site_domain: str = Field(min_length=3, max_length=253)
    remember: bool = False
    account_id: str = Field(default="default", min_length=1, max_length=256)
    origin: str | None = Field(default=None, min_length=8, max_length=4096)


@router.get("/tasks/{task_id}/tabs", response_model=list[BrowserTabInfo])
async def task_tabs(request: Request, task_id: str, owner: ObserveOwner):
    try:
        return list(await runtime(request).refresh_tabs(owner, task_id))
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/tasks/{task_id}/release-control", response_model=BrowserTaskSnapshot)
async def release_task_control(
    request: Request, task_id: str, body: ReleaseControlRequest, owner: ControlOwner
):
    """Hand the browser to One: an unfinished task continues, a finished one waits on standby."""
    try:
        return await runtime(request).control(owner, task_id, "resume", body.control_epoch)
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.post("/tasks/{task_id}/session/export")
async def export_task_site_session(
    request: Request, task_id: str, body: SessionExportRequest, owner: ControlOwner
):
    """Inspect or remember encrypted cookies filtered to one approved eTLD+1 site domain."""
    installed = runtime(request)
    try:
        summary = await installed.export_site_session_summary(
            owner, task_id, site_domain=body.site_domain
        )
        if body.remember and body.origin:
            await installed.session(owner, task_id, "remember", body.origin, body.account_id)
            summary["remembered"] = True
        return summary
    except BrowserRefused as exc:
        raise refusal(exc) from None


@router.websocket("/tasks/{task_id}/stream")
async def task_frame_stream(websocket: WebSocket, task_id: str):
    """Push live binary PNG frames + JSON metadata over WebSocket with fail-closed auth.

    Browser WebSocket clients cannot attach custom HTTP headers on upgrade, so
    this endpoint supports either Authorization/X-Browser-Pod-Incarnation upgrade
    headers OR an immediate first-message JSON auth frame:
    ``{"type":"auth","token":"Bearer ...","incarnation":"..."}``.
    """
    import asyncio
    import json

    await websocket.accept()
    auth_header = websocket.headers.get("authorization")
    incarnation_header = websocket.headers.get("x-browser-pod-incarnation")
    if not auth_header or not incarnation_header:
        try:
            raw_hello = await asyncio.wait_for(websocket.receive_text(), timeout=5.0)
            hello = json.loads(raw_hello)
            if not isinstance(hello, dict) or hello.get("type") != "auth":
                await websocket.close(code=1008, reason="Auth handshake required")
                return
            token_val = str(hello.get("token") or "").strip()
            auth_header = (
                token_val
                if token_val.lower().startswith("bearer ")
                else f"Bearer {token_val}"
                if token_val
                else None
            )
            incarnation_header = str(hello.get("incarnation") or "").strip() or None
        except Exception:
            await websocket.close(code=1008, reason="Auth handshake timeout")
            return

    incarnation = pod_incarnation()
    if incarnation_header != incarnation:
        await websocket.close(code=1008, reason="BROWSER_INCARNATION_CHANGED")
        return
    try:
        authority, claims = verified_session(
            auth_header, role=ROLE_APP, scope=SCOPE_BROWSER_OBSERVE
        )
        if authority.environment not in {"dev", "development", "uat"}:
            await websocket.close(code=1008, reason="BROWSER_ENVIRONMENT_UNAVAILABLE")
            return
        wire_env: Literal["development", "uat"] = (
            "uat" if authority.environment == "uat" else "development"
        )

        async def _check() -> None:
            cur_auth, cur_claims = verified_session(
                auth_header, role=ROLE_APP, scope=SCOPE_BROWSER_OBSERVE
            )
            if (
                cur_auth is not authority
                or cur_claims != claims
                or pod_incarnation() != incarnation
            ):
                raise BrowserRefused("BROWSER_OWNER_REFUSED")
            await authority.require_held()

        await _check()
        owner = BrowserOwnerAccess(
            owner_id=str(claims["user_id"]),
            pod_id=str(claims["hushh_id"]),
            incarnation=incarnation,
            expires_at=int(claims["exp"]),
            check=_check,
            environment=wire_env,
        )
        installed = getattr(websocket.app.state, "browser_task_runtime", None)
        if not isinstance(installed, BrowserTaskRuntime):
            await websocket.close(code=1011, reason="BROWSER_CLOUD_GATE_UNAVAILABLE")
            return
        await installed.read(owner, task_id)
    except (PodSessionRefused, BrowserRefused, HTTPException):
        await websocket.close(code=1008, reason="BROWSER_OWNER_REFUSED")
        return

    send_lock = asyncio.Lock()

    async def _push_frames() -> None:
        last_seq = -1
        async for snap in installed.watch_events(owner, task_id):
            if snap is None:
                async with send_lock:
                    await websocket.send_text('{"type":"keepalive"}')
                continue
            try:
                frame_snap, frame = await installed.frame(owner, task_id)
            except BrowserRefused:
                async with send_lock:
                    await websocket.send_text(
                        json.dumps(
                            {
                                "type": "snapshot",
                                "phase": snap.phase,
                                "control_owner": snap.control_owner,
                                "control_epoch": snap.control_epoch,
                                "revision": snap.revision,
                                "pause_reason": snap.pause_reason,
                                "tabs": [t.model_dump(mode="json") for t in snap.tabs],
                            }
                        )
                    )
                continue
            if frame.sequence == last_seq:
                continue
            last_seq = frame.sequence
            async with send_lock:
                await websocket.send_text(
                    json.dumps(
                        {
                            "type": "frame_meta",
                            "mime": "image/png",
                            "sequence": frame.sequence,
                            "next_sequence": frame_snap.next_sequence,
                            "revision": frame_snap.revision,
                            "width": frame.width,
                            "height": frame.height,
                            "phase": frame_snap.phase,
                            "control_owner": frame_snap.control_owner,
                            "control_epoch": frame_snap.control_epoch,
                            "pause_reason": frame_snap.pause_reason,
                            "url": frame.url,
                            "tabs": [t.model_dump(mode="json") for t in frame_snap.tabs],
                            "cursor": frame.cursor,
                            "focused_input": (
                                frame.focused_input.model_dump(mode="json")
                                if frame.focused_input is not None
                                else None
                            ),
                            "interactive_regions": [
                                r.model_dump(mode="json") for r in frame.interactive_regions
                            ],
                        }
                    )
                )
                await websocket.send_bytes(frame.png)

    async def _push_screencast() -> None:
        sc_state_fn = getattr(installed, "screencast_state", None)
        if not callable(sc_state_fn):
            await asyncio.Future()
            return
        last_sc_seq = 0
        sc_event = asyncio.Event()
        registered_set = None
        try:
            while True:
                await _check()
                snap = await installed.read(owner, task_id)
                if snap.phase in {"completed", "unavailable", "outcome_uncertain", "cancelled"}:
                    return
                sc_tuple, obs_set = await sc_state_fn(owner, task_id)
                if isinstance(obs_set, set) and obs_set is not registered_set:
                    if registered_set is not None:
                        registered_set.discard(sc_event)
                    obs_set.add(sc_event)
                    registered_set = obs_set
                if (
                    sc_tuple is not None
                    and not snap.credential_entry_active
                    and int(sc_tuple[0]) > last_sc_seq
                ):
                    sc_seq, sc_w, sc_h, jpeg_bytes = sc_tuple
                    last_sc_seq = int(sc_seq)
                    cur_seq = max(0, snap.next_sequence - 1)
                    async with send_lock:
                        await websocket.send_text(
                            json.dumps(
                                {
                                    "type": "frame_meta",
                                    "mime": "image/jpeg",
                                    "screencast_seq": last_sc_seq,
                                    "sequence": cur_seq,
                                    "next_sequence": snap.next_sequence,
                                    "revision": snap.revision,
                                    "width": int(sc_w),
                                    "height": int(sc_h),
                                    "phase": snap.phase,
                                    "control_owner": snap.control_owner,
                                    "control_epoch": snap.control_epoch,
                                    "pause_reason": snap.pause_reason,
                                    "tabs": [t.model_dump(mode="json") for t in snap.tabs],
                                }
                            )
                        )
                        await websocket.send_bytes(jpeg_bytes)
                sc_event.clear()
                try:
                    await asyncio.wait_for(sc_event.wait(), timeout=0.25)
                except TimeoutError:
                    continue
        finally:
            if registered_set is not None:
                registered_set.discard(sc_event)

    async def _control_owner_access() -> BrowserOwnerAccess:
        ctrl_auth, ctrl_claims = verified_session(
            auth_header, role=ROLE_APP, scope=SCOPE_BROWSER_CONTROL
        )
        if ctrl_auth is not authority or ctrl_claims != claims or pod_incarnation() != incarnation:
            raise BrowserRefused("BROWSER_OWNER_REFUSED")
        await ctrl_auth.require_held()
        return BrowserOwnerAccess(
            owner_id=str(ctrl_claims["user_id"]),
            pod_id=str(ctrl_claims["hushh_id"]),
            incarnation=incarnation,
            expires_at=int(ctrl_claims["exp"]),
            check=_check,
            environment=wire_env,
        )

    async def _listen_client() -> None:
        probe_fn = getattr(installed, "probe_cursor", None)
        while True:
            raw_msg = await websocket.receive_text()
            if len(raw_msg) > 16384:
                continue
            try:
                msg = json.loads(raw_msg)
            except Exception:
                continue
            if not isinstance(msg, dict):
                continue
            msg_type = msg.get("type")
            if msg_type == "hover":
                if not callable(probe_fn):
                    continue
                raw_x = msg.get("x")
                raw_y = msg.get("y")
                if (
                    type(raw_x) is not int
                    or type(raw_y) is not int
                    or not (0 <= raw_x <= 1919 and 0 <= raw_y <= 1079)
                ):
                    continue
                await _check()
                probed = await probe_fn(owner, task_id, raw_x, raw_y)
                if probed is None:
                    continue
                cursor, focused = probed
                async with send_lock:
                    await websocket.send_text(
                        json.dumps(
                            {
                                "type": "cursor_meta",
                                "cursor": cursor,
                                "focused_input": (
                                    focused.model_dump(mode="json") if focused is not None else None
                                ),
                            }
                        )
                    )
            elif msg_type == "input":
                req_id = msg.get("req_id")
                raw_action = msg.get("action")
                if (
                    not isinstance(req_id, str)
                    or not (1 <= len(req_id) <= 64)
                    or not isinstance(raw_action, dict)
                ):
                    continue
                try:
                    ctrl_owner = await _control_owner_access()
                    parsed_action = InputRequest.model_validate(raw_action).action()
                    snap = await installed.submit_input(ctrl_owner, task_id, parsed_action)
                    async with send_lock:
                        await websocket.send_text(
                            json.dumps(
                                {
                                    "type": "input_ack",
                                    "req_id": req_id,
                                    "snapshot": json.loads(snap.model_dump_json()),
                                }
                            )
                        )
                except BrowserRefused as exc:
                    async with send_lock:
                        await websocket.send_text(
                            json.dumps({"type": "input_err", "req_id": req_id, "code": exc.code})
                        )
                except Exception:
                    async with send_lock:
                        await websocket.send_text(
                            json.dumps(
                                {
                                    "type": "input_err",
                                    "req_id": req_id,
                                    "code": "BROWSER_REQUEST_INVALID",
                                }
                            )
                        )

    push_task = asyncio.create_task(_push_frames())
    sc_task = asyncio.create_task(_push_screencast())
    listen_task = asyncio.create_task(_listen_client())
    try:
        done, pending = await asyncio.wait(
            {push_task, sc_task, listen_task}, return_when=asyncio.FIRST_COMPLETED
        )
        for p in pending:
            p.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        for d in done:
            exc = d.exception()
            if exc is not None and not isinstance(exc, (WebSocketDisconnect, BrowserRefused)):
                raise exc
    except (WebSocketDisconnect, BrowserRefused):
        return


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
