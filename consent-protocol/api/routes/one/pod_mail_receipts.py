"""Explicit owner-session receipt reads from one selected private mailbox."""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Literal

from fastapi import APIRouter, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from api.routes.one.pod_commands import _admitted
from api.routes.one.pod_session import verified_session
from api.routes.one.pod_turn import _require_enabled
from hushh_mcp.operons.mail.category_contract import (
    MAX_OWNER_OVERRIDES,
    MAX_OWNER_VOCABULARY,
    ReceiptIconHint,
)
from hushh_mcp.services.gmail_receipt_notice_service import (
    GmailReceiptNoticeService,
    _run_notice_gene,
)
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.mail_receipt_month import receipts_since
from hushh_mcp.services.pod_gmail_doorbell import GmailDoorbellUnavailable, pod_gmail_doorbell
from hushh_mcp.services.pod_mail_receipts import (
    PodReceiptConnection,
    owner_receipt_service,
    sealed_month,
)
from hushh_mcp.services.pod_session_authority import PodSessionRefused

router = APIRouter(prefix="/connectors/gmail/accounts", tags=["personal-agent"])
# One owner per pod. Serialize all mailbox scans under the same admitted owner
# budget; an account adapter must never open a hub DB advisory-lock session.
_SCANS = asyncio.Lock()
_RESOLVE_SEMAPHORE = asyncio.Semaphore(2)
_SCAN_IN_PROGRESS_DETAIL = {"detail": {"code": "GMAIL_RECEIPT_SCAN_IN_PROGRESS"}}
_RESOLVE_BUSY_DETAIL = {"detail": {"code": "GMAIL_RECEIPT_RESOLVE_BUSY"}}
_CREDENTIAL_UUID_PATTERN = r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$"
# Refuse to launch fresh LLM receipt extraction if queueing behind pod admission
# already consumed so much of the 150s outer deadline that extraction would abort
# mid-flight and waste upstream model tokens.
_ADMISSION_TIMEOUT_SECONDS = 150.0
_MIN_REMAINING_SCAN_BUDGET_SECONDS = 30.0
_monotonic = time.monotonic


class PriorNotice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(min_length=1, max_length=80)
    kind: str = Field(default="", max_length=30)
    provider: str = Field(default="", max_length=60)
    headline: str = Field(default="", max_length=100)


class OwnerMerchantOverride(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    merchant: str = Field(min_length=1, max_length=100)
    category: str = Field(min_length=2, max_length=40)
    icon_hint: ReceiptIconHint | None = None


class ReceiptRead(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    credential_id: str = Field(
        pattern=r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$"
    )
    page: int = Field(default=1, ge=1, le=50)
    per_page: int = Field(default=6, ge=1, le=24)
    cursor: str | None = Field(default=None, max_length=16384)
    checkpoint: str | None = Field(default=None, max_length=8192)
    incremental: bool = False
    receipt_keys: list[str] = Field(default_factory=list, max_length=40)
    prior: list[PriorNotice] = Field(default_factory=list, max_length=12)
    source_id: str | None = Field(default=None, max_length=1024)
    invoice_index: int | None = Field(default=None, ge=0, le=1)
    # When the month began where the owner is. Only "month" reads it.
    since: int | None = Field(default=None, ge=0, le=2**32)
    before: int | None = Field(default=None, ge=0, le=2**32)
    owner_category_vocabulary: list[str] = Field(
        default_factory=list, max_length=MAX_OWNER_VOCABULARY
    )
    owner_merchant_overrides: list[OwnerMerchantOverride] = Field(
        default_factory=list, max_length=MAX_OWNER_OVERRIDES
    )


class ReceiptResolveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    credential_id: str = Field(pattern=_CREDENTIAL_UUID_PATTERN)
    source_id: str = Field(min_length=1, max_length=1024)
    owner_category_vocabulary: list[str] = Field(
        default_factory=list, max_length=MAX_OWNER_VOCABULARY
    )
    owner_merchant_overrides: list[OwnerMerchantOverride] = Field(
        default_factory=list, max_length=MAX_OWNER_OVERRIDES
    )


async def _read_body(request: Request) -> ReceiptRead:
    raw = bytearray()
    try:
        async with asyncio.timeout(10):
            async for chunk in request.stream():
                raw.extend(chunk)
                if len(raw) > 49152:
                    raise HTTPException(413, detail="receipt request too large")
        body = ReceiptRead.model_validate_json(bytes(raw))
    except ValueError:
        raise HTTPException(422, detail={"code": "GMAIL_RECEIPT_INVALID_RESPONSE"}) from None
    except TimeoutError:
        raise HTTPException(408, detail="receipt request timed out") from None
    return body


async def _read_resolve_body(request: Request) -> ReceiptResolveRequest:
    raw = bytearray()
    try:
        async with asyncio.timeout(10):
            async for chunk in request.stream():
                raw.extend(chunk)
                if len(raw) > 49152:
                    raise HTTPException(413, detail="receipt resolve request too large")
        return ReceiptResolveRequest.model_validate_json(bytes(raw))
    except ValueError:
        raise HTTPException(422, detail={"code": "GMAIL_RECEIPT_INVALID_RESPONSE"}) from None
    except TimeoutError:
        raise HTTPException(408, detail="receipt resolve request timed out") from None


@router.get("/{account_id}/receipts/sync-hint")
async def receipt_sync_hint(
    account_id: str,
    credential_id: str = Query(..., pattern=_CREDENTIAL_UUID_PATTERN),
    authorization: str | None = Header(default=None),
):
    """Zero-plaintext doorbell sync hint for one connected private mailbox."""
    from hushh_mcp.services.pod_mail_accounts import ACCOUNT_ID

    _require_enabled()
    if not ACCOUNT_ID.fullmatch(account_id):
        raise HTTPException(404, detail="not found")
    authority, claims = verified_session(authorization, role="app", scope="pkm.read")
    try:
        await authority.require_held()
    except PodSessionRefused as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from None
    try:
        PodReceiptConnection(claims["user_id"], account_id, credential_id).current()
        hint = await pod_gmail_doorbell().get_receipt_sync_hint(
            account_id=account_id, credential_id=credential_id
        )
    except GmailApiError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"detail": {"code": exc.code}},
            headers={"Cache-Control": "private, no-store"},
        )
    except GmailDoorbellUnavailable:
        return JSONResponse(
            status_code=409,
            content={"detail": {"code": "GMAIL_CONNECTION_CHANGED"}},
            headers={"Cache-Control": "private, no-store"},
        )
    try:
        await authority.require_held()
    except PodSessionRefused as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from None
    return JSONResponse(hint, headers={"Cache-Control": "private, no-store"})


@router.post("/{account_id}/receipts/resolve")
async def receipt_resolve(
    account_id: str,
    request: Request,
    authorization: str | None = Header(default=None),
):
    """On-demand Stage-4 ADK deep resolution isolated from the page-scan lock."""
    from hushh_mcp.services.pod_mail_accounts import ACCOUNT_ID

    _require_enabled()
    initial, _ = verified_session(authorization, role="app", scope="pkm.read")
    try:
        await initial.require_held()
    except PodSessionRefused as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from None
    body = await _read_resolve_body(request)
    if _RESOLVE_SEMAPHORE.locked():
        return JSONResponse(
            status_code=503,
            content=_RESOLVE_BUSY_DETAIL,
            headers={"Cache-Control": "private, no-store"},
        )
    async with _admitted(authorization, request) as claims:
        if not ACCOUNT_ID.fullmatch(account_id):
            raise HTTPException(404, detail="not found")
        authority, _ = verified_session(authorization, role="app", scope="pkm.read")

        async def require_access():
            current, current_claims = verified_session(authorization, role="app", scope="pkm.read")
            if current is not authority or current_claims != claims:
                raise HTTPException(403, detail="owner session changed")
            try:
                await current.require_held()
            except PodSessionRefused as exc:
                raise HTTPException(exc.status, detail={"code": exc.code}) from None

        try:
            connection = PodReceiptConnection(claims["user_id"], account_id, body.credential_id)
            service, current = owner_receipt_service(connection, require_access)
            await current()
            if _RESOLVE_SEMAPHORE.locked():
                return JSONResponse(
                    status_code=503,
                    content=_RESOLVE_BUSY_DETAIL,
                    headers={"Cache-Control": "private, no-store"},
                )
            # Cooperative single-loop atomicity: acquire() decrements synchronously when unlocked.
            await _RESOLVE_SEMAPHORE.acquire()
            try:
                async with asyncio.timeout(30):
                    result = await service.resolve(
                        user_id=claims["user_id"],
                        source_id=body.source_id,
                        consent_token="pod-owner-receipts",  # noqa: S106 -- invocation label
                        require_access=current,
                        expected_account=account_id,
                        owner_category_vocabulary=body.owner_category_vocabulary,
                        owner_merchant_overrides=[
                            item.model_dump(exclude_none=True)
                            for item in body.owner_merchant_overrides
                        ],
                    )
            finally:
                _RESOLVE_SEMAPHORE.release()
            await current()
            return JSONResponse(result, headers={"Cache-Control": "private, no-store"})
        except TimeoutError:
            return JSONResponse(
                status_code=200,
                content={
                    "status": "unavailable",
                    "item": None,
                    "tools_used": [],
                    "reason_code": "timeout",
                },
                headers={"Cache-Control": "private, no-store"},
            )
        except GmailApiError as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={"detail": {"code": exc.code}},
                headers={"Cache-Control": "private, no-store"},
            )


@router.post("/{account_id}/receipts/{operation}")
async def receipt_read(
    account_id: str,
    operation: Literal["scan", "month", "detail", "notice", "notice-source"],
    request: Request,
    authorization: str | None = Header(default=None),
):
    from hushh_mcp.services.pod_mail_accounts import ACCOUNT_ID

    _require_enabled()
    initial, _ = verified_session(authorization, role="app", scope="pkm.read")
    try:
        await initial.require_held()
    except PodSessionRefused as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from None
    # The admission disconnect watcher also consumes ASGI receive. Finish the
    # bounded body read before it starts, while rejecting non-owners first.
    body = await _read_body(request)
    if body.invoice_index is not None and operation != "detail":
        raise HTTPException(422, detail={"code": "GMAIL_RECEIPT_INVALID_RESPONSE"})
    now = datetime.now(timezone.utc)
    since = datetime.fromtimestamp(body.since, timezone.utc) if body.since is not None else None
    before = datetime.fromtimestamp(body.before, timezone.utc) if body.before is not None else None
    # Historical reads have an exclusive end. Never turn a lookback into an unbounded scan.
    if (
        (operation == "month") != (since is not None)
        or (
            before is not None
            and (since is None or before <= since or before > now + timedelta(days=1))
        )
        or (
            since is not None
            and (
                not timedelta(days=-1) <= now - since <= timedelta(days=367)
                or (before or now) - since > timedelta(days=33)
            )
        )
    ):
        raise HTTPException(422, detail={"code": "GMAIL_RECEIPT_INVALID_RESPONSE"})
    if operation == "scan" and _SCANS.locked():
        return JSONResponse(
            status_code=409,
            content=_SCAN_IN_PROGRESS_DETAIL,
            headers={"Cache-Control": "no-store"},
        )
    admission_started_at = _monotonic()
    async with _admitted(authorization, request) as claims:
        if not ACCOUNT_ID.fullmatch(account_id):
            raise HTTPException(404, detail="not found")
        authority, _ = verified_session(authorization, role="app", scope="pkm.read")

        async def require_access():
            current, current_claims = verified_session(authorization, role="app", scope="pkm.read")
            if current is not authority or current_claims != claims:
                raise HTTPException(403, detail="owner session changed")
            try:
                await current.require_held()
            except PodSessionRefused as exc:
                raise HTTPException(exc.status, detail={"code": exc.code}) from None

        try:
            connection = PodReceiptConnection(claims["user_id"], account_id, body.credential_id)
            # The month is added up by fixed rules, so it works without a model.
            service, current = owner_receipt_service(
                connection, require_access, uses_model=operation != "month"
            )
            await current()
            if operation == "scan":
                if _SCANS.locked():
                    raise GmailApiError(
                        "A Gmail receipt scan is already running for this mailbox.",
                        status_code=409,
                        code="GMAIL_RECEIPT_SCAN_IN_PROGRESS",
                    )
                elapsed = _monotonic() - admission_started_at
                remaining = _ADMISSION_TIMEOUT_SECONDS - elapsed
                if remaining < _MIN_REMAINING_SCAN_BUDGET_SECONDS:
                    raise GmailApiError(
                        "Receipt scanning is busy. Please try again shortly.",
                        status_code=503,
                        code="GMAIL_RECEIPT_SCAN_BUSY",
                    )
            async with _SCANS:
                async with asyncio.timeout(78 if operation == "notice" else 60):
                    if operation == "scan":
                        result = await service._scan_page(
                            user_id=claims["user_id"],
                            consent_token="pod-owner-receipts",  # noqa: S106 -- invocation label, not a credential
                            require_access=current,
                            page=body.page,
                            per_page=body.per_page,
                            cursor=body.cursor,
                            checkpoint=body.checkpoint,
                            incremental=body.incremental,
                            expected_account=account_id,
                            owner_category_vocabulary=body.owner_category_vocabulary,
                            owner_merchant_overrides=[
                                item.model_dump(exclude_none=True)
                                for item in body.owner_merchant_overrides
                            ],
                        )
                    elif since is not None:
                        result = await receipts_since(
                            service,
                            user_id=claims["user_id"],
                            account_id=account_id,
                            since=since,
                            before=before,
                            require_access=current,
                        )
                        result = await asyncio.to_thread(sealed_month, result, connection)
                    elif operation in {"notice", "notice-source"}:
                        notices = GmailReceiptNoticeService(
                            live=service, runner=partial(_run_notice_gene, model=service._model)
                        )
                        if operation == "notice-source" and body.source_id:
                            result = await notices.source(
                                user_id=claims["user_id"],
                                key=body.source_id,
                                require_access=current,
                                expected_account=account_id,
                            )
                        elif (
                            operation == "notice"
                            and body.receipt_keys
                            and all(1 <= len(key) <= 340 for key in body.receipt_keys)
                        ):
                            result = await notices.analyze(
                                user_id=claims["user_id"],
                                consent_token="pod-owner-receipts",  # noqa: S106
                                require_access=current,
                                receipt_keys=body.receipt_keys,
                                expected_account=account_id,
                                prior=[item.model_dump() for item in body.prior],
                            )
                        else:
                            raise HTTPException(
                                422, detail={"code": "GMAIL_RECEIPT_INVALID_RESPONSE"}
                            )
                    elif operation == "detail" and body.source_id:
                        result = await service.detail(
                            user_id=claims["user_id"],
                            source_id=body.source_id,
                            **(
                                {"invoice_index": body.invoice_index}
                                if body.invoice_index is not None
                                else {}
                            ),
                            consent_token="pod-owner-receipts",  # noqa: S106 -- invocation label, not a credential
                            require_access=current,
                        )
                    else:
                        raise HTTPException(422, detail={"code": "GMAIL_RECEIPT_INVALID_RESPONSE"})
            await current()
            return JSONResponse(result, headers={"Cache-Control": "no-store"})
        except TimeoutError:
            return JSONResponse(
                status_code=504,
                content={"detail": {"code": "GMAIL_PROVIDER_UNAVAILABLE"}},
                headers={"Cache-Control": "no-store"},
            )
        except GmailApiError as exc:
            return JSONResponse(
                status_code=exc.status_code,
                content={"detail": {"code": exc.code}},
                headers={"Cache-Control": "no-store"},
            )


class MailStateRead(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    credential_id: str = Field(
        pattern=r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$"
    )


class MailStateEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    ciphertext: str = Field(min_length=4, max_length=350000, pattern=r"^[A-Za-z0-9+/]+={0,2}$")
    iv: str = Field(min_length=12, max_length=32, pattern=r"^[A-Za-z0-9+/]+={0,2}$")
    tag: str = Field(min_length=16, max_length=40, pattern=r"^[A-Za-z0-9+/]+={0,2}$")


class MailStateWrite(MailStateRead):
    expected_revision: int = Field(ge=0, le=2**31)
    sealed: MailStateEnvelope


@router.post("/{account_id}/state/{state}/{operation}")
async def private_mail_state(
    account_id: str,
    state: Literal["tracking", "topics", "receipt_prefs", "receipt_answers"],
    operation: Literal["read", "write"],
    request: Request,
    authorization: str | None = Header(default=None),
):
    from hushh_mcp.services import pod_connector_credentials as credentials
    from hushh_mcp.services.pod_commit_log import PodLogConflict
    from hushh_mcp.services.pod_mail_accounts import ACCOUNT_ID
    from hushh_mcp.services.pod_mail_private_state import latest_mail_state, save_mail_state
    from hushh_mcp.services.pod_memory_service import _resolve_log

    _require_enabled()
    if not ACCOUNT_ID.fullmatch(account_id):
        raise HTTPException(404, detail="not found")
    scope = "pod.act" if operation == "write" else "pkm.read"
    authority, claims = verified_session(authorization, role="app", scope=scope)
    try:
        await authority.require_held()
    except PodSessionRefused as exc:
        raise HTTPException(exc.status, detail={"code": exc.code}) from None
    raw = bytearray()
    try:
        async with asyncio.timeout(10):
            async for chunk in request.stream():
                if len(raw) + len(chunk) > 352000:
                    raise HTTPException(413, detail="Mail information is too large")
                raw.extend(chunk)
        body = (MailStateWrite if operation == "write" else MailStateRead).model_validate_json(raw)
    except ValueError:
        raise HTTPException(422, detail="Invalid Mail information") from None
    except TimeoutError:
        raise HTTPException(408, detail="Mail request timed out") from None

    async def current():
        active, current_claims = verified_session(authorization, role="app", scope=scope)
        if active is not authority or current_claims != claims:
            raise HTTPException(403, detail="owner session changed")
        try:
            await active.require_held()
        except PodSessionRefused as exc:
            raise HTTPException(exc.status, detail={"code": exc.code}) from None
        held = credentials.active_mail_account(account_id)
        if (
            not held
            or held.credential_id != body.credential_id
            or not credentials.connector_permissions(held)["capabilities"]["read"]
        ):
            raise HTTPException(409, detail={"code": "MAIL_CONNECTION_CHANGED"})

    await current()
    log = _resolve_log()
    if log is None:
        raise HTTPException(503, detail="Private storage is unavailable")
    binding = [claims["user_id"], account_id, body.credential_id, state]
    if isinstance(body, MailStateWrite):
        try:
            revision = await save_mail_state(
                log, binding, body.expected_revision, body.sealed.model_dump(), current
            )
        except PodLogConflict:
            raise HTTPException(409, detail={"code": "MAIL_STATE_CONFLICT"}) from None
        return JSONResponse({"revision": revision}, headers={"Cache-Control": "private, no-store"})
    result, _ = await latest_mail_state(log, binding)
    await current()
    return JSONResponse(result, headers={"Cache-Control": "private, no-store"})
