"""Read and assess one owner's selected mail inside their private agent."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import traceback
from typing import Literal

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ValidationError

from api.routes.one.pod_todo_sources import _admit, _door, _refuse, private_workspace_model
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.mail_email_images import EmailImages, email_images
from hushh_mcp.services.mail_overview import MailOverviewError
from hushh_mcp.services.pod_mail_followups import (
    AccountSelection,
    BriefSelection,
    Document,
    Draft,
    InboxPage,
    OpenMessage,
    RecentSelection,
    Reconcile,
    Search,
    Selection,
    Source,
    Track,
    Tracked,
    run_mail,
)

router = APIRouter(prefix="/api/one/pod", route_class=PrivateNoStoreRoute)


MailOperation = Literal[
    "brief",
    "recent",
    "people",
    "inbox",
    "account",
    "search",
    "overview-search",
    "thread",
    "open",
    "track",
    "check",
    "draft",
    "document",
    "reconcile",
    "images",
]
REQUEST_TYPES: dict[MailOperation, type[BaseModel]] = {
    "brief": BriefSelection,
    "recent": RecentSelection,
    "people": Selection,
    "inbox": InboxPage,
    "account": AccountSelection,
    "search": Search,
    "overview-search": Search,
    "thread": Source,
    "open": OpenMessage,
    "track": Track,
    "check": Tracked,
    "draft": Draft,
    "document": Document,
    "reconcile": Reconcile,
    "images": EmailImages,
}


async def mail_followups(
    operation: MailOperation,
    request: Request,
    authorization: str | None = Header(default=None),
    x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    *,
    cached_only: bool = False,
):
    try:
        async with asyncio.timeout(45):
            door = await _door(x_consent_token, authorization)
            owner = await _admit(door)

            async def check():
                if await _admit(door) != owner:
                    raise _refuse(403, "POD_OWNER_CHANGED")

            data = bytearray()
            async for chunk in request.stream():
                if len(data) + len(chunk) > 32768:
                    raise _refuse(413, "MAIL_REQUEST_TOO_LARGE")
                data.extend(chunk)
            try:
                selection = REQUEST_TYPES[operation].model_validate_json(data)
            except ValidationError:
                raise _refuse(422, "INVALID_MAIL_REQUEST") from None

            if isinstance(selection, EmailImages):
                images = await email_images(selection.urls)
                await check()
                return JSONResponse(
                    {"images": images}, headers={"Cache-Control": "private, no-store"}
                )

            async def free_time(day: str, zone: str):
                from api.routes.one.pod_calendar_schedule import FreeTime, run_free_time

                result = await run_free_time(
                    FreeTime(date=day, time_zone=zone, all_windows=True), **door
                )
                return result["windows"]

            wants_stream = request.headers.get("accept") == "text/event-stream"
            stream = operation == "brief" and wants_stream
            if operation == "draft" and wants_stream:
                # The draft is written while the owner watches: stages and words as they happen, then
                # the same answer a plain request returns. Admission has already happened above.
                return StreamingResponse(
                    draft_events(
                        lambda: run_mail(
                            operation,
                            selection,
                            owner=owner,
                            free_time=free_time,
                            check=check,
                            consent_token=door["consent_token"],
                            model_factory=private_workspace_model,
                        )
                    ),
                    media_type="text/event-stream",
                    headers={"Cache-Control": "private, no-store", "X-Accel-Buffering": "no"},
                )
            result = await run_mail(
                operation,
                selection,
                owner=owner,
                check=check,
                consent_token=door["consent_token"],
                model_factory=private_workspace_model,
                cached_only=cached_only,
                **({"free_time": free_time} if operation == "draft" else {}),
                **({"progressive": True} if stream else {}),
            )
            if stream:
                return StreamingResponse(brief_events(result), media_type="text/event-stream")
            return JSONResponse(result, headers={"Cache-Control": "private, no-store"})
    except HTTPException:
        raise
    except MailOverviewError as exc:
        logging.getLogger(__name__).warning(
            "private_mail_read operation=%s code=%s", operation, exc.code
        )
        raise _refuse(exc.status_code, exc.code) from None
    except TimeoutError:
        logging.getLogger(__name__).warning(
            "private_mail_read operation=%s code=deadline", operation
        )
        raise _refuse(503, "MAIL_FOLLOWUP_UNAVAILABLE") from None
    except GmailMetadataError as exc:
        if exc.code == "retryable":
            logging.getLogger(__name__).warning(
                "private_mail_read operation=%s code=provider_unavailable", operation
            )
            raise _refuse(503, "MAIL_FOLLOWUP_UNAVAILABLE") from None
        raise _refuse(409, "MAIL_" + exc.code.upper()) from None
    except GmailDeliveryError as exc:
        # The email cannot be answered from here, such as one the owner sent to themselves. Asking again changes nothing.
        raise _refuse(exc.status_code, exc.code) from None
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "private_mail_read operation=%s code=unexpected %s", operation, _failure_of(exc)
        )
        raise _refuse(503, "MAIL_FOLLOWUP_UNAVAILABLE") from None


def _failure_of(exc: BaseException) -> str:
    """Where an unexpected failure came from, so it can be found and fixed: the kinds of error that
    led to it and the code line it was raised at. Never its message, which can hold mail or names."""
    kinds: list[str] = []
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen and len(kinds) < 4:
        seen.add(id(current))
        kinds.append(type(current).__name__)
        current = current.__cause__ or current.__context__
    frames = traceback.extract_tb(exc.__traceback__)
    where = ""
    if frames:
        last = frames[-1]
        where = f"{os.path.basename(last.filename)}:{last.name}:{last.lineno}"
    return f"error={'<-'.join(kinds)} at={where}"


async def brief_events(batches):
    try:
        async for batch in batches:
            yield f"event: brief\ndata: {json.dumps(batch)}\n\n"
    except Exception as exc:
        code = "MAIL_FOLLOWUP_UNAVAILABLE"
        if isinstance(exc, GmailMetadataError):
            code = "MAIL_" + exc.code.upper()
        elif isinstance(exc, MailOverviewError):
            code = exc.code
        elif isinstance(exc, HTTPException) and exc.status_code in {401, 403, 409}:
            code = "MAIL_CONNECTION_CHANGED"
        logging.getLogger(__name__).warning(
            "private_mail_read operation=brief_stream code=%s %s",
            code,
            _failure_of(exc) if code == "MAIL_FOLLOWUP_UNAVAILABLE" else "",
        )
        yield f"event: error\ndata: {json.dumps({'code': code})}\n\n"
    finally:
        await batches.aclose()


_DRAFT_STREAM_SECONDS = 100


def _error_code(exc: BaseException) -> str:
    if isinstance(exc, GmailMetadataError):
        return "MAIL_" + str(exc.code).upper()
    if isinstance(exc, MailOverviewError):
        return str(exc.code)
    if isinstance(exc, HTTPException) and exc.status_code in {401, 403, 409}:
        return "MAIL_CONNECTION_CHANGED"
    return "MAIL_FOLLOWUP_UNAVAILABLE"


async def draft_events(run):
    """One draft as it is written: `stage` events (reading, writing, reviewing), `text` events (the
    words so far), then `draft` with the finished answer, or `error`. A cancelled stream cancels the
    work; nothing is kept for a draft that was never finished."""
    from hushh_mcp.services import pod_mail_draft as drafting

    queue: asyncio.Queue[tuple[str, dict]] = asyncio.Queue()

    def progress(kind: str, data: dict) -> None:
        queue.put_nowait((kind, data))

    async def work():
        token = drafting.bind_progress(progress)
        try:
            return await run()
        finally:
            drafting.release_progress(token)

    started = time.monotonic()
    marks: dict[str, int] = {}

    def elapsed() -> int:
        return int(round((time.monotonic() - started) * 1000))

    task = asyncio.create_task(work())
    task.add_done_callback(lambda _: queue.put_nowait(("done", {})))
    try:
        yield 'event: stage\ndata: {"stage":"reading"}\n\n'
        async with asyncio.timeout(_DRAFT_STREAM_SECONDS):
            while True:
                kind, data = await queue.get()
                if kind == "done":
                    answer = task.result()
                    # Where the time went, as this pod saw it, so the owner's screen can show the same numbers.
                    marks["total"] = elapsed()
                    yield f"event: stage\ndata: {json.dumps({'stage': 'ready', 'ms': marks})}\n\n"
                    yield f"event: draft\ndata: {json.dumps(answer)}\n\n"
                    return
                if kind == "stage" and data.get("stage") == "writing":
                    marks.setdefault("reading", elapsed())
                elif kind == "stage" and data.get("stage") == "reviewing":
                    marks["firstWrite"] = elapsed()
                elif kind == "text":
                    marks.setdefault("firstWords", elapsed())
                yield f"event: {kind}\ndata: {json.dumps(data)}\n\n"
    except Exception as exc:
        code = _error_code(exc)
        logging.getLogger(__name__).warning(
            "private_mail_read operation=draft_stream code=%s %s",
            code,
            _failure_of(exc) if code == "MAIL_FOLLOWUP_UNAVAILABLE" else "",
        )
        yield f"event: error\ndata: {json.dumps({'code': code})}\n\n"
    finally:
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


def register(operation: MailOperation, *, cached_only: bool = False) -> None:
    async def handle(
        request: Request,
        authorization: str | None = Header(default=None),
        x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    ):
        return await mail_followups(
            operation, request, authorization, x_consent_token, cached_only=cached_only
        )

    prefix = "/read-only" if cached_only else ""
    router.add_api_route(
        prefix + "/gmail/followups/" + operation,
        handle,
        methods=["POST"],
        name=("read_only_" if cached_only else "") + "mail_followup_" + operation,
    )


for operation in REQUEST_TYPES:
    register(operation)

register("account", cached_only=True)
register("inbox", cached_only=True)
