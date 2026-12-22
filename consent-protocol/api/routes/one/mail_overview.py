"""Browser-facing reads for the Mail Overview: recent mail, search, exact open, reply source.

Every route authenticates the vault owner, admits only a Shared owner through the
hub content guard, resolves the connected Mail account on the server and refuses
(never falls back) when the browser's expected account is not that account. The
contract lives in ``hushh_mcp.services.mail_overview``.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncGenerator
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.encoders import jsonable_encoder
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from hushh_mcp.services import mail_overview, mail_overview_brief
from hushh_mcp.services.gmail_mailbox_portrait import MailboxPortrait, get_mailbox_portrait
from hushh_mcp.services.gmail_receipts_service import GmailApiError, get_gmail_receipts_service
from hushh_mcp.services.mail_overview import MailOverviewError
from hushh_mcp.services.owner_placement_guard import hub_content_owner

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/mail/overview", tags=["One Mail Overview"])

# The Google account the browser last saw, as the connection status reports it.
_ExpectedAccount = Field(default=None, min_length=1, max_length=256)


class _Request(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_account: str | None = _ExpectedAccount


class MailboxPortraitRequest(_Request):
    expected_account: str = Field(min_length=1, max_length=256)


class BriefRequest(_Request):
    history_days: Literal[7, 30, 90] | None = None

    @model_validator(mode="after")
    def _explicit_choice(self):
        if self.history_days is not None and (
            not self.expected_account or self.scan_window_days is not None
        ):
            raise ValueError("A history choice requires a specific mailbox")
        return self

    # Rollout compatibility for already-open tabs and newer clients talking to older hubs.
    scan_window_days: Literal[1, 7, 30, 90] | None = None

    @field_validator("scan_window_days", "history_days", mode="before")
    @classmethod
    def _a_whole_number(cls, value: Any) -> Any:
        if value is not None and type(value) is not int:
            raise ValueError("scan_window_days must be a whole number")
        return value


class RecentRequest(_Request):
    limit: int = Field(default=mail_overview.DEFAULT_RECENT_ROWS, ge=1, le=mail_overview.ROW_LIMIT)


class SearchRequest(_Request):
    # An explicit query, never the empty string: nothing here turns "search" into "recent".
    query: str = Field(min_length=1, max_length=512)
    limit: int = Field(default=mail_overview.ROW_LIMIT, ge=1, le=mail_overview.ROW_LIMIT)


class SourceRequest(_Request):
    source_id: str = Field(pattern=mail_overview.SOURCE_ID_PATTERN)


def _owner(token_data: dict[str, Any]) -> str:
    return str(token_data.get("user_id") or "").strip()


def _http(exc: MailOverviewError) -> HTTPException:
    return HTTPException(
        status_code=exc.status_code, detail={"code": exc.code, "message": exc.message}
    )


def _no_store(response: Response) -> None:
    # Mail content: never cached by a proxy or a shared cache.
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Pragma"] = "no-cache"


@router.post("/mailbox-portrait")
async def mailbox_portrait(
    payload: MailboxPortraitRequest,
    response: Response,
    token_data: dict[str, Any] = Depends(hub_content_owner),
) -> MailboxPortrait | None:
    """Read the connected Shared mailbox owner's display identity."""
    _no_store(response)
    try:
        return await get_mailbox_portrait(
            get_gmail_receipts_service(),
            user_id=_owner(token_data),
            expected_account=payload.expected_account,
        )
    except GmailApiError:
        # Placement or grant changed while the optional portrait was loading.
        return None


@router.post("/brief")
async def brief(
    payload: BriefRequest,
    response: Response,
    token_data: dict[str, Any] = Depends(hub_content_owner),
) -> dict[str, Any]:
    """What needs the owner and what changed, each item verified against the mail it cites."""
    _no_store(response)
    try:
        result: dict[str, Any] = await mail_overview_brief.build_brief(
            gmail=get_gmail_receipts_service(),
            user_id=_owner(token_data),
            consent_token=str(token_data.get("token") or ""),
            expected_account=payload.expected_account,
            scan_window_days=payload.scan_window_days,
            history_days=payload.history_days,
        )
        return result
    except MailOverviewError as exc:
        logger.warning("one.mail_overview.brief_failed code=%s", exc.code)
        raise _http(exc) from None


# A quiet stretch longer than this is filled with a heartbeat so no proxy closes a slow read.
_HEARTBEAT_SECONDS = 10


def _frame(event: str, payload: dict[str, Any]) -> bytes:
    """One named, self-describing SSE frame."""
    body = json.dumps(jsonable_encoder({"event": event, **payload}), separators=(",", ":"))
    return f"event: {event}\ndata: {body}\n\n".encode()


async def _brief_stream(
    *,
    request: Request,
    payload: BriefRequest,
    owner: str,
    consent_token: str,
) -> AsyncGenerator[bytes, None]:
    """The same verified brief as ``POST /brief``, announced step by step while it is built.

    Frames: ``stage`` (a step and at most a count, never mail content), then exactly one ``result``
    (the brief) or ``error`` (the same status, code and message the plain route would have answered).
    """
    events: asyncio.Queue[tuple[str, dict[str, Any]]] = asyncio.Queue()

    async def on_stage(stage: str, detail: dict[str, Any]) -> None:
        await events.put(("stage", {"stage": stage, **detail}))

    async def run() -> None:
        try:
            result: dict[str, Any] = await mail_overview_brief.build_brief(
                gmail=get_gmail_receipts_service(),
                user_id=owner,
                consent_token=consent_token,
                expected_account=payload.expected_account,
                scan_window_days=payload.scan_window_days,
                history_days=payload.history_days,
                on_stage=on_stage,
            )
        except asyncio.CancelledError:
            raise
        except MailOverviewError as exc:
            logger.warning("one.mail_overview.brief_failed code=%s", exc.code)
            await events.put(
                ("error", {"status": exc.status_code, "code": exc.code, "message": exc.message})
            )
        except Exception as exc:  # noqa: BLE001 - after the stream starts only public copy is sent
            logger.warning("one.mail_overview.brief_failed error=%s", type(exc).__name__)
            await events.put(
                (
                    "error",
                    {
                        "status": 503,
                        "code": "BRIEF_UNAVAILABLE",
                        "message": "One can't check your mail right now. Try again.",
                    },
                )
            )
        else:
            await events.put(("result", {"brief": result}))

    task = asyncio.create_task(run())
    try:
        # The owner sees the first line at once, before Gmail is asked anything.
        yield _frame("stage", {"stage": "connecting"})
        while True:
            if await request.is_disconnected():
                return
            try:
                event, body = await asyncio.wait_for(events.get(), timeout=_HEARTBEAT_SECONDS)
            except TimeoutError:
                yield _frame("heartbeat", {})
                continue
            yield _frame(event, body)
            if event in {"result", "error"}:
                return
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@router.post("/brief/stream")
async def brief_stream(
    request: Request,
    payload: BriefRequest,
    token_data: dict[str, Any] = Depends(hub_content_owner),
) -> StreamingResponse:
    """``POST /brief`` with progress: the owner's wait is narrated instead of blank."""
    return StreamingResponse(
        _brief_stream(
            request=request,
            payload=payload,
            owner=_owner(token_data),
            consent_token=str(token_data.get("token") or ""),
        ),
        media_type="text/event-stream",
        headers={
            # Mail content: never cached by a proxy or a shared cache, never buffered or rewritten.
            "Cache-Control": "private, no-store, no-cache, no-transform",
            "Pragma": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/completed")
async def completed(
    payload: _Request,
    response: Response,
    token_data: dict[str, Any] = Depends(hub_content_owner),
) -> dict[str, Any]:
    """Confirmed sends only: a recorded successful send found in the connected mailbox."""
    _no_store(response)
    try:
        result: dict[str, Any] = await mail_overview_brief.completed_items(
            gmail=get_gmail_receipts_service(),
            user_id=_owner(token_data),
            expected_account=payload.expected_account,
        )
        return result
    except MailOverviewError as exc:
        logger.warning("one.mail_overview.completed_failed code=%s", exc.code)
        raise _http(exc) from None


@router.post("/recent")
async def recent_mail(
    payload: RecentRequest,
    response: Response,
    token_data: dict[str, Any] = Depends(hub_content_owner),
) -> dict[str, Any]:
    _no_store(response)
    try:
        result: dict[str, Any] = await mail_overview.list_messages(
            gmail=get_gmail_receipts_service(),
            user_id=_owner(token_data),
            query="",
            limit=payload.limit,
            expected_account=payload.expected_account,
        )
        return result
    except MailOverviewError as exc:
        logger.warning("one.mail_overview.recent_failed code=%s", exc.code)
        raise _http(exc) from None


@router.post("/search")
async def search_mail(
    payload: SearchRequest,
    response: Response,
    token_data: dict[str, Any] = Depends(hub_content_owner),
) -> dict[str, Any]:
    _no_store(response)
    try:
        result: dict[str, Any] = await mail_overview.list_messages(
            gmail=get_gmail_receipts_service(),
            user_id=_owner(token_data),
            query=payload.query,
            limit=payload.limit,
            expected_account=payload.expected_account,
        )
        return result
    except MailOverviewError as exc:
        # The query is mail-derived input: only the failure code is ever logged.
        logger.warning("one.mail_overview.search_failed code=%s", exc.code)
        raise _http(exc) from None


@router.post("/open")
async def open_mail(
    payload: SourceRequest,
    response: Response,
    token_data: dict[str, Any] = Depends(hub_content_owner),
) -> dict[str, Any]:
    _no_store(response)
    try:
        result: dict[str, Any] = await mail_overview.open_message(
            gmail=get_gmail_receipts_service(),
            user_id=_owner(token_data),
            source_id=payload.source_id,
            expected_account=payload.expected_account,
        )
        return result
    except MailOverviewError as exc:
        logger.warning("one.mail_overview.open_failed code=%s", exc.code)
        raise _http(exc) from None


@router.post("/reply-source")
async def reply_source(
    payload: SourceRequest,
    response: Response,
    token_data: dict[str, Any] = Depends(hub_content_owner),
) -> dict[str, Any]:
    _no_store(response)
    try:
        result: dict[str, Any] = await mail_overview.prepare_reply(
            gmail=get_gmail_receipts_service(),
            user_id=_owner(token_data),
            source_id=payload.source_id,
            expected_account=payload.expected_account,
        )
        return result
    except MailOverviewError as exc:
        logger.warning("one.mail_overview.reply_source_failed code=%s", exc.code)
        raise _http(exc) from None
