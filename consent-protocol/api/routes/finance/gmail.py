"""Kai Gmail receipts connector routes.

Canonical attach points
-----------------------
api.routes.finance.gmail.gmail_status   -> GET /gmail/status/{user_id}
api.routes.finance.gmail.gmail_receipts -> GET /gmail/receipts/{user_id}
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from sqlalchemy.exc import OperationalError as SqlalchemyOperationalError

from api.middleware import require_firebase_auth, verify_user_id_match
from hushh_mcp.consent.token import validate_token_with_db
from hushh_mcp.constants import ConsentScope
from hushh_mcp.operons.mail.category_contract import (
    CATEGORY_MIN_CONFIDENCE,
    MAX_OWNER_OVERRIDES,
    MAX_OWNER_VOCABULARY,
    ReceiptIconHint,
    normalize_dynamic_category,
)
from hushh_mcp.operons.mail.currency import is_valid_receipt_currency
from hushh_mcp.services.gmail_live_receipts_service import get_gmail_live_receipts_service
from hushh_mcp.services.gmail_receipt_cutover import GmailReceiptStorageCutoverError
from hushh_mcp.services.gmail_receipt_notice_service import get_gmail_receipt_notice_service
from hushh_mcp.services.gmail_receipts_service import GmailApiError, get_gmail_receipts_service
from hushh_mcp.services.owner_placement_guard import hub_content_firebase, hub_content_owner
from hushh_mcp.services.receipt_memory_service import get_receipt_memory_preview_service

logger = logging.getLogger(__name__)

router = APIRouter(tags=["Kai Gmail"])


class GmailConnectStartRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=256)
    redirect_uri: str | None = Field(default=None, max_length=2048)
    login_hint: str | None = Field(default=None, max_length=512)
    include_granted_scopes: bool = False
    purpose: Literal["read", "send", "compose", "modify", "settings", "full"] = "read"


class GmailNativeConnectStartRequest(BaseModel):
    purpose: Literal["read", "send", "compose", "modify"] = "read"


class GmailConnectCompleteRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=256)
    code: str = Field(min_length=1, max_length=512)
    state: str = Field(min_length=1, max_length=512)
    redirect_uri: str | None = Field(default=None, max_length=2048)


class GmailNativeConnectCompleteRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=256)
    server_auth_code: str = Field(min_length=1, max_length=2048)


class GmailDisconnectRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=256)


class GmailSyncRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=256)


class GmailReconcileRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=256)


class GmailReceiptMemoryPreviewRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=128)
    force_refresh: bool = False


_MAX_LIVE_RECEIPTS_PER_PAGE = 24
_MAX_LIVE_SCAN_MESSAGES = _MAX_LIVE_RECEIPTS_PER_PAGE * 50
_RESOLVE_GLOBAL_LIMIT = 8
_RESOLVE_PER_OWNER_LIMIT = 2
_RESOLVE_GLOBAL_SEMAPHORE = asyncio.Semaphore(_RESOLVE_GLOBAL_LIMIT)
_RESOLVE_OWNER_ACTIVE: dict[str, int] = {}


class GmailOwnerMerchantOverride(BaseModel):
    model_config = ConfigDict(extra="forbid")

    merchant: str = Field(min_length=1, max_length=100)
    category: str = Field(min_length=2, max_length=40)
    icon_hint: ReceiptIconHint | None = None


class GmailLiveReceiptScanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)
    user_id: str = Field(min_length=1, max_length=128)
    page: int = Field(default=1, ge=1, le=50)
    per_page: int = Field(default=6, ge=1, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    cursor: str | None = Field(default=None, max_length=8192)
    checkpoint: str | None = Field(default=None, max_length=8192)
    incremental: bool = False
    account_key: str | None = Field(default=None, max_length=256)
    owner_category_vocabulary: list[str] = Field(
        default_factory=list, max_length=MAX_OWNER_VOCABULARY
    )
    owner_merchant_overrides: list[GmailOwnerMerchantOverride] = Field(
        default_factory=list, max_length=MAX_OWNER_OVERRIDES
    )


class GmailLiveReceiptDetailRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    invoice_index: int | None = Field(default=None, ge=0, le=1, strict=True)

    account_id: str = Field(default="default", min_length=1, max_length=128)
    user_id: str = Field(min_length=1, max_length=128)
    source_id: str = Field(min_length=1, max_length=340)


class GmailLiveReceiptResolveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_id: str = Field(min_length=1, max_length=128)
    source_id: str = Field(min_length=1, max_length=340)
    account_id: str | None = Field(default=None, min_length=1, max_length=128)
    owner_category_vocabulary: list[str] = Field(
        default_factory=list, max_length=MAX_OWNER_VOCABULARY
    )
    owner_merchant_overrides: list[GmailOwnerMerchantOverride] = Field(
        default_factory=list, max_length=MAX_OWNER_OVERRIDES
    )


class GmailReceiptNoticePrior(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    kind: str = Field(default="", max_length=30)
    provider: str = Field(default="", max_length=60)
    headline: str = Field(default="", max_length=100)


class GmailReceiptNoticeRequest(BaseModel):
    """The receipts the device holds for one mailbox, as sealed routing keys only."""

    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)
    user_id: str = Field(min_length=1, max_length=128)
    account_key: str = Field(min_length=1, max_length=256)
    receipt_keys: list[str] = Field(min_length=1, max_length=40)
    prior: list[GmailReceiptNoticePrior] = Field(default_factory=list, max_length=12)

    @field_validator("receipt_keys")
    @classmethod
    def _bounded_keys(cls, keys: list[str]) -> list[str]:
        if any(not 1 <= len(key) <= 340 for key in keys):
            raise ValueError("receipt key length")
        return keys


class GmailReceiptNoticeSourceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    account_id: str = Field(default="default", min_length=1, max_length=128)
    user_id: str = Field(min_length=1, max_length=128)
    account_key: str = Field(min_length=1, max_length=256)
    open_key: str = Field(min_length=1, max_length=340)


class GmailReceiptIdentifier(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["order", "invoice", "receipt", "pnr", "payment"]
    value: str = Field(min_length=1, max_length=100)


class GmailLiveReceiptSourceEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["merchant", "category", "amount", "document", "status", "recurrence", "attention"]
    text: str = Field(min_length=3, max_length=240)


class GmailLiveReceiptLineItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    description: str = Field(min_length=1, max_length=120)
    quantity: int | float | None = Field(default=None, gt=0, le=10_000)
    amount_decimal: str | None = Field(
        default=None, max_length=16, pattern=r"^\d{1,12}(?:\.\d{1,3})?$"
    )

    @field_validator("description")
    @classmethod
    def _plain_description(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned or re.search(
            r"https?://|www\.|mailto:|@|[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]",
            cleaned,
            re.I,
        ):
            raise ValueError("Line item description must be plain text.")
        return cleaned


class GmailLiveReceiptItem(BaseModel):
    """Normalized, evidence-backed receipt returned only to its authorized owner."""

    model_config = ConfigDict(extra="forbid")

    id: int
    invoice_pdf_count: int = Field(default=0, ge=0, le=2)
    owner_settlement: Literal["paid", "refunded", "paid_unpriced", "refunded_unpriced"] | None = (
        None
    )
    source_id: str = Field(min_length=1, max_length=340)
    event_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    durable_source_ref: str | None = Field(
        default=None, max_length=315, pattern=r"^grs1_[A-Za-z0-9_-]{39,310}$"
    )
    receipt_key: str = Field(min_length=1, max_length=340)
    source_kind: Literal["gmail_live"]
    category: str | None = Field(default=None, min_length=2, max_length=40)
    icon_hint: ReceiptIconHint | None = None
    category_confidence: float | None = Field(default=None, ge=CATEGORY_MIN_CONFIDENCE, le=1)

    @field_validator("category")
    @classmethod
    def _validate_category(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = normalize_dynamic_category(value)
        if normalized is None:
            raise ValueError("Invalid receipt category.")
        return normalized

    gmail_message_id: str = Field(min_length=1, max_length=200)
    gmail_thread_id: str | None = Field(default=None, max_length=200)
    merchant_name: str | None = Field(default=None, max_length=200)
    merchant_domain: str | None = Field(default=None, max_length=253)
    sender_domain: str | None = Field(default=None, max_length=253)
    from_name: str | None = Field(default=None, max_length=200)
    from_email: str | None = Field(default=None, max_length=320)
    order_id: str | None = Field(default=None, max_length=80)
    amount: float | None = Field(default=None, ge=0)
    amount_decimal: str | None = Field(
        default=None, max_length=16, pattern=r"^\d{1,12}(?:\.\d{1,3})?$"
    )
    currency: str | None = Field(default=None, max_length=3)
    line_items: list[GmailLiveReceiptLineItem] = Field(default_factory=list, max_length=25)
    extraction_tier: Literal["tier0_structured", "tier1_adk_fast", "tier2_adk_deep"] | None = None
    amount_document_format: Literal["docx", "txt"] | None = None
    amount_provenance: (
        Literal[
            "structured_jsonld",
            "pdf_attachment",
            "email_body",
            "subject",
            "thread",
            "attachment_ocr",
        ]
        | None
    ) = None
    resolvable_signals: list[Literal["thread_context", "attachment_ocr", "merchant_peers"]] = Field(
        default_factory=list, max_length=3
    )
    receipt_date: str | None = Field(default=None, max_length=64)
    gmail_internal_date: str | None = Field(default=None, max_length=64)
    subject: str | None = Field(default=None, max_length=1_000)
    preview: str | None = Field(default=None, max_length=2_000)
    snippet: str | None = Field(default=None, max_length=2_000)
    classification_confidence: float = Field(ge=0, le=1)
    classification_source: Literal["agent"]
    event_type: Literal["purchase", "fulfillment", "refund", "cancellation", "unknown"]
    status: (
        Literal[
            "paid",
            "overdue",
            "refunded",
            "cancelled",
            "trial",
            "delivered",
            "payment_failed",
            "suspended",
            "renewal_due",
        ]
        | None
    ) = None
    recurrence: Literal["recurring", "one_time", "unknown"] = "unknown"
    attention_state: Literal["none", "needs_attention", "coming_up", "needs_review"] = "none"
    attention_reason: (
        Literal["overdue", "payment_failed", "suspended", "renewal_due", "low_confidence"] | None
    ) = None
    attention_is_prediction: bool = False
    attention_date: str | None = Field(default=None, max_length=64)
    identifier_kind: Literal["order", "invoice", "receipt", "pnr"] | None = None
    identifier_value: str | None = Field(default=None, max_length=100)
    short_detail: str | None = Field(default=None, max_length=120)
    cleaned_preview: str | None = Field(default=None, max_length=420)
    document_kind: (
        Literal[
            "invoice",
            "receipt",
            "payment_confirmation",
            "order_confirmation",
            "booking",
            "fulfillment",
        ]
        | None
    ) = None
    identifiers: list[GmailReceiptIdentifier] = Field(default_factory=list, max_length=9)
    transaction_date: str | None = Field(default=None, max_length=64)
    source_evidence: list[GmailLiveReceiptSourceEvidence] = Field(
        default_factory=list, max_length=8
    )

    @field_validator("currency")
    @classmethod
    def _validate_currency(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not is_valid_receipt_currency(value, allow_ambiguous_dollar=True):
            raise ValueError("Unsupported ISO-4217 currency code.")
        return value


class GmailLiveReceiptRejectionCounts(BaseModel):
    model_config = ConfigDict(extra="forbid")

    missing_receipt_signal: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    extractor_not_receipt: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)


class GmailLiveReceiptEvidenceCounts(BaseModel):
    model_config = ConfigDict(extra="forbid")

    gmail_category: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    subject_signal: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    body_signal: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    verified_merchant: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    order_candidate: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    total_candidate: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)


class GmailLiveReceiptCoverage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Literal["gmail_live"]
    listed_count: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    candidate_count: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    matched_count: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    pages_scanned: int = Field(ge=1, le=50)
    max_messages: int = Field(ge=1, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    max_pages: int = Field(ge=1, le=50)
    max_scan_messages: int = Field(default=300, ge=1, le=_MAX_LIVE_SCAN_MESSAGES)
    window_start: str | None = None
    window_end: str | None = None
    reached_limit: bool
    query_scope: Literal["receipt_signals_all_mail_except_spam_trash"]
    rejection_counts: GmailLiveReceiptRejectionCounts
    evidence_counts: GmailLiveReceiptEvidenceCounts
    # Candidates the model could not assess inside the page budget. They are
    # outside candidate_count and are replayed by next_cursor.
    deferred_count: int = Field(default=0, ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)


class GmailLiveReceiptScanResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sync_mode: Literal["bootstrap", "delta"] = "bootstrap"
    checkpoint: str | None = Field(default=None, max_length=8192)
    unavailable_events: list[str] = Field(
        default_factory=list, max_length=_MAX_LIVE_RECEIPTS_PER_PAGE
    )
    deferred_events: list[str] = Field(default_factory=list, max_length=_MAX_LIVE_RECEIPTS_PER_PAGE)
    items: list[GmailLiveReceiptItem]
    page: int = Field(ge=1, le=50)
    per_page: int = Field(ge=1, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    returned_count: int = Field(ge=0, le=_MAX_LIVE_RECEIPTS_PER_PAGE)
    has_more: bool
    coverage: GmailLiveReceiptCoverage
    next_cursor: str | None = Field(default=None, max_length=8192)


class GmailLiveReceiptExcerpt(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["email_excerpt"]
    label: Literal["Email preview"]
    text: str = Field(min_length=1, max_length=4_000)
    truncated: bool


class ReceiptInvoicePdf(BaseModel):
    model_config = ConfigDict(extra="forbid")

    index: int = Field(ge=0, le=1)
    base64: str = Field(min_length=8, max_length=2_796_204, repr=False)


class GmailLiveReceiptDetailResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    invoice_pdf: ReceiptInvoicePdf | None = None

    item: GmailLiveReceiptItem
    email_excerpt: GmailLiveReceiptExcerpt | None
    source_evidence: list[GmailLiveReceiptSourceEvidence] = Field(
        default_factory=list, max_length=8
    )


class GmailLiveReceiptResolveResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    status: Literal["resolved", "unchanged", "unavailable"]
    item: GmailLiveReceiptItem | None = None
    tools_used: list[str] = Field(default_factory=list, max_length=8)
    reason_code: Literal[
        "resolved", "disabled", "no_new_evidence", "multimodal_unsupported", "timeout", "busy"
    ]


def _service():
    return get_gmail_receipts_service()


def _receipt_memory_service():
    return get_receipt_memory_preview_service()


def _live_receipts_service():
    return get_gmail_live_receipts_service()


def _live_receipt_owner(
    *, firebase_uid: str, token_data: dict[str, Any], requested_user_id: str
) -> str:
    token_owner = str(token_data.get("user_id") or "").strip()
    if (
        not requested_user_id
        or requested_user_id != firebase_uid
        or requested_user_id != token_owner
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "GMAIL_RECEIPT_OWNER_REQUIRED",
                "message": "Receipt access requires the current vault owner.",
            },
            headers={"Cache-Control": "private, no-store", "Pragma": "no-cache"},
        )
    return requested_user_id


async def _await_live_receipt_scan(
    *, request: Request, operation: Awaitable[dict[str, Any]]
) -> dict[str, Any]:
    """Cancel only the receipt scan when its HTTP caller disconnects."""

    task = asyncio.create_task(operation)
    try:
        while True:
            done, _pending = await asyncio.wait({task}, timeout=0.25)
            if done:
                return task.result()
            if await request.is_disconnected():
                task.cancel()
                await asyncio.wait({task}, timeout=2.0)
                raise HTTPException(
                    status_code=499,
                    detail={
                        "code": "GMAIL_RECEIPT_SCAN_CANCELLED",
                        "message": "The receipt scan request was cancelled.",
                    },
                )
    finally:
        if not task.done():
            task.cancel()
            task.add_done_callback(
                lambda completed: None if completed.cancelled() else completed.exception()
            )
        elif not task.cancelled():
            task.exception()


async def _revalidate_live_receipt_access(*, token_data: dict[str, Any], owner: str) -> None:
    await hub_content_owner(token_data)
    raw_token = str(token_data.get("token") or "").strip()
    if not raw_token:
        raise GmailApiError(
            "Open your private vault before loading receipts.",
            status_code=401,
            code="GMAIL_RECEIPT_VAULT_REQUIRED",
        )
    valid, _reason, token = await validate_token_with_db(raw_token, ConsentScope.VAULT_OWNER)
    if not valid or token is None or str(token.user_id) != owner:
        raise GmailApiError(
            "Receipt access changed. Open your private vault and try again.",
            status_code=401,
            code="GMAIL_RECEIPT_VAULT_REQUIRED",
        )


def _live_receipt_http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, GmailApiError):
        code = exc.code or "GMAIL_RECEIPT_UNAVAILABLE"
        safe_messages = {
            "GMAIL_NOT_CONNECTED": "Connect Gmail before loading receipts.",
            "GMAIL_READ_PERMISSION_REQUIRED": (
                "Reconnect Gmail to grant email reading permission."
            ),
            "GMAIL_REAUTH_REQUIRED": "Reconnect Gmail before loading receipts.",
            "GMAIL_CONNECTION_CHANGED": (
                "The Gmail connection changed. Retry the receipt request."
            ),
            "GMAIL_RECEIPT_SCAN_IN_PROGRESS": (
                "A receipt scan is already running for this account."
            ),
            "GMAIL_RECEIPT_NOT_FOUND": "The selected receipt is not available.",
            "GMAIL_RECEIPT_VAULT_REQUIRED": ("Open your private vault before loading receipts."),
            "GMAIL_RECEIPT_SCAN_TIMEOUT": ("The Gmail receipt scan timed out. Please try again."),
            "GMAIL_RECEIPT_DETAIL_TIMEOUT": (
                "The Gmail receipt detail timed out. Please try again."
            ),
            "GMAIL_PROVIDER_UNAVAILABLE": ("Gmail is temporarily unavailable. Please try again."),
            "GMAIL_RECEIPT_RESPONSE_TOO_LARGE": (
                "The bounded Gmail receipt response was too large."
            ),
            "GMAIL_RECEIPT_INVALID_RESPONSE": ("Gmail returned an invalid receipt response."),
            "GMAIL_RECEIPT_CHECKPOINT_EXPIRED": "Saved Mail progress expired. Saved receipts are safe.",
            "GMAIL_RECEIPT_ACCOUNT_CHANGED": "The Mail account changed. Reopen Mail to continue.",
            "GMAIL_RECEIPT_CURSOR_EXPIRED": ("Receipt continuation expired. Start a new scan."),
            "GMAIL_RECEIPT_CONTRACT_MISMATCH": (
                "Receipt sync could not validate its response. Please try again later."
            ),
            "GMAIL_RECEIPT_EXTRACTION_INVALID": ("Receipt extraction returned an invalid result."),
            "GMAIL_RECEIPT_EXTRACTION_UNVERIFIED": (
                "Receipt extraction could not be verified from the message."
            ),
            "GMAIL_RECEIPT_EXTRACTION_UNAVAILABLE": (
                "Receipt extraction is temporarily unavailable."
            ),
            "GMAIL_RECEIPT_EXTRACTION_TIMEOUT": ("Receipt extraction timed out. Please try again."),
            "GMAIL_RECEIPT_NOTICE_TIMEOUT": "One couldn't finish checking in time.",
            "GMAIL_RECEIPT_NOTICE_UNAVAILABLE": "One can't check right now.",
            "GMAIL_RECEIPT_NOTICE_INVALID": "One got an unusable answer.",
            "GMAIL_RECEIPT_NOTICE_IN_PROGRESS": "One is already checking.",
            "GMAIL_RECEIPT_RESOLVE_BUSY": "Deep receipt resolution is busy. Please try again shortly.",
        }
        return HTTPException(
            status_code=503
            if code == "GMAIL_PROVIDER_UNAVAILABLE"
            else max(400, min(599, int(exc.status_code))),
            detail={
                "code": code if code in safe_messages else "GMAIL_RECEIPT_UNAVAILABLE",
                "message": safe_messages.get(
                    code,
                    "Receipts are temporarily unavailable. Please try again.",
                ),
                "retryable": code
                in {
                    "GMAIL_CONNECTION_CHANGED",
                    "GMAIL_RECEIPT_SCAN_IN_PROGRESS",
                    "GMAIL_RECEIPT_RESOLVE_BUSY",
                    "GMAIL_PROVIDER_UNAVAILABLE",
                    "GMAIL_RECEIPT_SCAN_TIMEOUT",
                    "GMAIL_RECEIPT_DETAIL_TIMEOUT",
                    "GMAIL_RECEIPT_EXTRACTION_UNAVAILABLE",
                    "GMAIL_RECEIPT_EXTRACTION_TIMEOUT",
                    "GMAIL_RECEIPT_NOTICE_TIMEOUT",
                    "GMAIL_RECEIPT_NOTICE_UNAVAILABLE",
                    "GMAIL_RECEIPT_NOTICE_IN_PROGRESS",
                },
            },
            headers={"Cache-Control": "private, no-store", "Pragma": "no-cache"},
        )
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail={
            "code": "GMAIL_RECEIPT_UNAVAILABLE",
            "message": "Receipts are temporarily unavailable. Please try again.",
            "retryable": False,
        },
        headers={"Cache-Control": "private, no-store", "Pragma": "no-cache"},
    )


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Pragma"] = "no-cache"


_DEPENDENCY_ERROR_PATTERNS = (
    "connection refused",
    "server closed the connection unexpectedly",
    "could not connect to server",
    "timed out",
    "timeout",
    "headers timeout",
    "db operation failed",
    "psycopg2.operationalerror",
    "sqlalchemy.exc.operationalerror",
)


def _iter_exception_chain(exc: BaseException):
    current: BaseException | None = exc
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        current = current.__cause__ or current.__context__


def _is_dependency_unavailable_error(exc: Exception) -> bool:
    for current in _iter_exception_chain(exc):
        if current.__class__.__name__ == "DatabaseExecutionError":
            return True
        if isinstance(current, SqlalchemyOperationalError):
            return True
        if isinstance(current, (ConnectionError, OSError, TimeoutError)):
            return True
        message = str(current).strip().lower()
        if message and any(pattern in message for pattern in _DEPENDENCY_ERROR_PATTERNS):
            return True
    return False


def _temporary_unavailable_message(operation: str) -> str:
    if operation == "status":
        return "We couldn't check your Gmail connection right now. Please try again in a moment."
    if operation == "sync":
        return "We couldn't start Gmail sync right now. Please try again in a moment."
    if operation == "receipts":
        return "We couldn't load your receipts right now. Please try again in a moment."
    if operation == "receipts_memory_preview":
        return "We couldn't create your shopping summary right now. Please try again in a moment."
    if operation == "connect_start":
        return "We couldn't start Gmail connect right now. Please try again in a moment."
    if operation == "connect_complete":
        return "We couldn't finish Gmail connect right now. Please try again in a moment."
    if operation == "disconnect":
        return "We couldn't disconnect Gmail right now. Please try again in a moment."
    if operation == "reconcile":
        return "We couldn't refresh your Gmail connection right now. Please try again in a moment."
    if operation == "sync_run":
        return "We couldn't load Gmail sync details right now. Please try again in a moment."
    if operation == "receipts_memory_artifact":
        return "We couldn't load your shopping summary right now. Please try again in a moment."
    if operation == "webhook":
        return "We couldn't process the Gmail webhook right now. Please try again in a moment."
    return "Gmail is temporarily unavailable. Please try again in a moment."


def _to_http_exception(exc: Exception, *, operation: str) -> HTTPException:
    from hushh_mcp.services.google_connection_service import (  # noqa: PLC0415
        GoogleConnectionError,
    )
    from hushh_mcp.services.google_connector_transition_store import (  # noqa: PLC0415
        TransitionRefused,
    )

    if isinstance(exc, GoogleConnectionError):
        code = exc.reason_code or "GMAIL_CONNECTOR_ERROR"
        status_code = exc.status_code if exc.status_code >= 400 else status.HTTP_409_CONFLICT
        return HTTPException(
            status_code=status_code,
            detail={
                "code": code,
                **({"reason_code": exc.reason_code} if exc.reason_code else {}),
                "message": str(exc),
                "retryable": False,
            },
        )
    if isinstance(exc, TransitionRefused):
        return HTTPException(
            status_code=exc.status,
            detail={
                "code": exc.code,
                "message": "Use your private agent to connect Google.",
                "retryable": False,
            },
        )
    if isinstance(exc, GmailReceiptStorageCutoverError):
        return HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "GMAIL_RECEIPT_STORAGE_MIGRATION",
                "message": str(exc),
                "retryable": False,
            },
        )
    if _is_dependency_unavailable_error(exc):
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "code": "GMAIL_CONNECTOR_TEMPORARILY_UNAVAILABLE",
                "message": _temporary_unavailable_message(operation),
                "retryable": True,
            },
        )
    if isinstance(exc, GmailApiError):
        detail: dict[str, Any] = {
            "code": exc.code or "GMAIL_CONNECTOR_ERROR",
            "message": str(exc),
        }
        if exc.payload:
            detail["payload"] = exc.payload
        status_code = exc.status_code if exc.status_code >= 400 else 500
        return HTTPException(status_code=status_code, detail=detail)
    return HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail={
            "code": "GMAIL_CONNECTOR_UNEXPECTED",
            "message": _temporary_unavailable_message(operation),
        },
    )


@router.post("/gmail/connect/start")
async def gmail_connect_start(
    payload: GmailConnectStartRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, payload.user_id)
    try:
        return await _service().start_connect(
            user_id=payload.user_id,
            redirect_uri=payload.redirect_uri,
            login_hint=payload.login_hint,
            include_granted_scopes=payload.include_granted_scopes,
            purpose=payload.purpose,
        )
    except Exception as exc:
        logger.exception("kai.gmail.connect_start_failed user_id=%s", payload.user_id)
        raise _to_http_exception(exc, operation="connect_start") from exc


@router.post("/gmail/connect/complete")
async def gmail_connect_complete(
    payload: GmailConnectCompleteRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, payload.user_id)
    try:
        return await _service().complete_connect(
            user_id=payload.user_id,
            code=payload.code,
            state=payload.state,
            redirect_uri=payload.redirect_uri,
        )
    except Exception as exc:
        logger.exception("kai.gmail.connect_complete_failed user_id=%s", payload.user_id)
        raise _to_http_exception(exc, operation="connect_complete") from exc


@router.post("/gmail/connect/native/start")
async def gmail_native_connect_start(
    payload: GmailNativeConnectStartRequest | None = None,
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        return await _service().start_native_connect(
            purpose=payload.purpose if payload else "read",
            user_id=firebase_uid,
        )
    except Exception as exc:
        logger.exception("kai.gmail.native_connect_start_failed user_id=%s", firebase_uid)
        raise _to_http_exception(exc, operation="connect_start") from exc


@router.post("/gmail/connect/native/complete")
async def gmail_native_connect_complete(
    payload: GmailNativeConnectCompleteRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, payload.user_id)
    try:
        return await _service().complete_native_connect(
            user_id=payload.user_id,
            server_auth_code=payload.server_auth_code,
        )
    except Exception as exc:
        logger.exception("kai.gmail.native_connect_complete_failed user_id=%s", payload.user_id)
        raise _to_http_exception(exc, operation="connect_complete") from exc


@router.get("/gmail/status/{user_id}")
async def gmail_status(
    user_id: str = Path(..., min_length=1, max_length=128),
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, user_id)
    try:
        return await _service().get_status(user_id=user_id)
    except Exception as exc:
        logger.exception("kai.gmail.status_failed user_id=%s", user_id)
        raise _to_http_exception(exc, operation="status") from exc


@router.post("/gmail/disconnect")
async def gmail_disconnect(
    payload: GmailDisconnectRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, payload.user_id)
    try:
        return await _service().disconnect(user_id=payload.user_id)
    except Exception as exc:
        logger.exception("kai.gmail.disconnect_failed user_id=%s", payload.user_id)
        raise _to_http_exception(exc, operation="disconnect") from exc


@router.post("/gmail/sync")
async def gmail_sync(
    payload: GmailSyncRequest,
    firebase_uid: str = Depends(hub_content_firebase),
):
    verify_user_id_match(firebase_uid, payload.user_id)
    try:
        result = await _service().queue_sync(
            user_id=payload.user_id,
            trigger_source="manual",
        )
        return result
    except Exception as exc:
        logger.exception("kai.gmail.sync_failed user_id=%s", payload.user_id)
        raise _to_http_exception(exc, operation="sync") from exc


@router.post("/gmail/reconcile")
async def gmail_reconcile(
    payload: GmailReconcileRequest,
    firebase_uid: str = Depends(hub_content_firebase),
):
    verify_user_id_match(firebase_uid, payload.user_id)
    try:
        return await _service().reconcile_connection(
            user_id=payload.user_id,
            allow_queue_catchup=True,
        )
    except Exception as exc:
        logger.exception("kai.gmail.reconcile_failed user_id=%s", payload.user_id)
        raise _to_http_exception(exc, operation="reconcile") from exc


@router.get("/gmail/sync/{run_id}")
async def gmail_sync_run(
    run_id: str,
    user_id: str = Query(..., min_length=1, max_length=128),
    firebase_uid: str = Depends(hub_content_firebase),
):
    verify_user_id_match(firebase_uid, user_id)
    try:
        run = await _service().get_sync_run(run_id=run_id, user_id=user_id)
        if run is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={
                    "code": "GMAIL_SYNC_RUN_NOT_FOUND",
                    "message": "No Gmail sync run found for this user.",
                    "run_id": run_id,
                },
            )
        return {"run": run}
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception("kai.gmail.sync_run_failed user_id=%s run_id=%s", user_id, run_id)
        raise _to_http_exception(exc, operation="sync_run") from exc


@router.get("/gmail/receipts/{user_id}")
async def gmail_receipts(
    user_id: str = Path(..., min_length=1, max_length=128),
    page: int = Query(1, ge=1, le=1_000),
    per_page: int = Query(25, ge=1, le=100),
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """Ensures VAULT_OWNER consent scope is verified before accessing PII artifacts."""
    verify_user_id_match(firebase_uid, user_id)
    if token_data["user_id"] != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User ID does not match token",
        )
    try:
        return await _service().list_receipts(
            user_id=user_id,
            page=page,
            per_page=per_page,
        )
    except Exception as exc:
        logger.exception("kai.gmail.receipts_failed user_id=%s", user_id)
        raise _to_http_exception(exc, operation="receipts") from exc


@router.post("/gmail/receipts/scan", response_model=GmailLiveReceiptScanResponse)
async def gmail_live_receipt_scan(
    payload: GmailLiveReceiptScanRequest,
    request: Request,
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """Read one bounded Gmail receipt page without touching the legacy cache."""

    owner = _live_receipt_owner(
        firebase_uid=firebase_uid,
        token_data=token_data,
        requested_user_id=payload.user_id,
    )
    _no_store(response)

    async def require_current_access() -> None:
        # Admission can wait for a bounded lock session. Revalidate after that
        # wait, before any Gmail/model read, as well as before publishing.
        await _revalidate_live_receipt_access(token_data=token_data, owner=owner)

    try:
        result = await _await_live_receipt_scan(
            request=request,
            operation=_live_receipts_service().scan(
                user_id=owner,
                consent_token=str(token_data.get("token") or ""),
                require_access=require_current_access,
                page=payload.page,
                per_page=payload.per_page,
                cursor=payload.cursor,
                **({"account_id": payload.account_id} if payload.account_id != "default" else {}),
                **({"expected_account": payload.account_key} if payload.account_key else {}),
                **(
                    {
                        "checkpoint": payload.checkpoint,
                        "incremental": True,
                    }
                    if payload.incremental or payload.checkpoint
                    else {}
                ),
                **(
                    {"owner_category_vocabulary": payload.owner_category_vocabulary}
                    if payload.owner_category_vocabulary
                    else {}
                ),
                **(
                    {
                        "owner_merchant_overrides": [
                            item.model_dump(exclude_none=True)
                            for item in payload.owner_merchant_overrides
                        ]
                    }
                    if payload.owner_merchant_overrides
                    else {}
                ),
            ),
        )
        try:
            GmailLiveReceiptScanResponse.model_validate(result)
        except ValidationError as exc:
            # FastAPI's own response_model validation runs after this handler
            # returns, outside every except block above, so a shape mismatch
            # here would otherwise surface as an opaque, unclassified 500 that
            # the frontend cannot distinguish from a dependency crash and
            # therefore will not retry. Validate explicitly, inside the
            # handler's own try/except, so it becomes the same classified,
            # retried-by-neither-side error every other extraction defect in
            # this route already produces. Field locations only: `errors()`
            # entries also carry the rejected value, which can be the
            # owner's own receipt content.
            field_paths = [".".join(str(part) for part in error["loc"]) for error in exc.errors()]
            logger.warning(
                "kai.gmail.live_receipt_scan_invalid_response request_id=%s fields=%s",
                getattr(request.state, "request_id", ""),
                field_paths,
            )
            raise GmailApiError(
                "Receipt sync could not validate its response. Please try again later.",
                status_code=500,
                code="GMAIL_RECEIPT_CONTRACT_MISMATCH",
            ) from None
        coverage = result.get("coverage") if isinstance(result, dict) else None
        logger.info(
            "kai.gmail.live_receipt_scan_completed page=%s returned_count=%s "
            "listed_count=%s candidate_count=%s matched_count=%s has_more=%s "
            "missing_signal_count=%s model_rejected_count=%s",
            payload.page,
            result.get("returned_count") if isinstance(result, dict) else None,
            coverage.get("listed_count") if isinstance(coverage, dict) else None,
            coverage.get("candidate_count") if isinstance(coverage, dict) else None,
            coverage.get("matched_count") if isinstance(coverage, dict) else None,
            result.get("has_more") if isinstance(result, dict) else None,
            (
                coverage.get("rejection_counts", {}).get("missing_receipt_signal")
                if isinstance(coverage, dict) and isinstance(coverage.get("rejection_counts"), dict)
                else None
            ),
            (
                coverage.get("rejection_counts", {}).get("extractor_not_receipt")
                if isinstance(coverage, dict) and isinstance(coverage.get("rejection_counts"), dict)
                else None
            ),
        )
        return result
    except HTTPException:
        raise
    except Exception as exc:
        safe_error = _live_receipt_http_error(exc)
        logger.warning(
            "kai.gmail.live_receipt_scan_failed request_id=%s error=%s receipt_error=%s provider_status=%s",
            getattr(request.state, "request_id", ""),
            type(exc).__name__,
            safe_error.detail["code"],
            exc.provider_status_code
            if isinstance(exc, GmailApiError)
            and isinstance(exc.provider_status_code, int)
            and 400 <= exc.provider_status_code <= 599
            else None,
        )
        raise safe_error from None


@router.post("/gmail/receipts/detail", response_model=GmailLiveReceiptDetailResponse)
async def gmail_live_receipt_detail(
    payload: GmailLiveReceiptDetailRequest,
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """Read only the selected receipt from the currently connected Gmail account."""

    owner = _live_receipt_owner(
        firebase_uid=firebase_uid,
        token_data=token_data,
        requested_user_id=payload.user_id,
    )
    _no_store(response)
    access_check_count = 0

    async def require_current_access() -> None:
        nonlocal access_check_count
        access_check_count += 1
        if access_check_count == 1:
            return
        await _revalidate_live_receipt_access(token_data=token_data, owner=owner)

    try:
        result = await _live_receipts_service().detail(
            user_id=owner,
            source_id=payload.source_id,
            **(
                {"invoice_index": payload.invoice_index}
                if payload.invoice_index is not None
                else {}
            ),
            consent_token=str(token_data.get("token") or ""),
            require_access=require_current_access,
            **({"account_id": payload.account_id} if payload.account_id != "default" else {}),
        )
        logger.info(
            "kai.gmail.live_receipt_detail_completed has_excerpt=%s",
            bool(result.get("email_excerpt")) if isinstance(result, dict) else False,
        )
        return result
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("kai.gmail.live_receipt_detail_failed error=%s", type(exc).__name__)
        raise _live_receipt_http_error(exc) from None


async def _acquire_resolve_slot(owner: str) -> None:
    owner_active = _RESOLVE_OWNER_ACTIVE.get(owner, 0)
    if owner_active >= _RESOLVE_PER_OWNER_LIMIT or _RESOLVE_GLOBAL_SEMAPHORE.locked():
        raise GmailApiError(
            "Deep receipt resolution is busy. Please try again shortly.",
            status_code=503,
            code="GMAIL_RECEIPT_RESOLVE_BUSY",
        )
    # Cooperative single-loop atomicity: acquire() decrements synchronously when unlocked.
    await _RESOLVE_GLOBAL_SEMAPHORE.acquire()
    _RESOLVE_OWNER_ACTIVE[owner] = owner_active + 1


def _release_resolve_slot(owner: str) -> None:
    remaining = _RESOLVE_OWNER_ACTIVE.get(owner, 0) - 1
    if remaining > 0:
        _RESOLVE_OWNER_ACTIVE[owner] = remaining
    else:
        _RESOLVE_OWNER_ACTIVE.pop(owner, None)
    _RESOLVE_GLOBAL_SEMAPHORE.release()


@router.post("/gmail/receipts/resolve", response_model=GmailLiveReceiptResolveResponse)
async def gmail_live_receipt_resolve(
    payload: GmailLiveReceiptResolveRequest,
    request: Request,
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """On-demand Stage-4 ADK deep resolution for one selected receipt."""

    owner = _live_receipt_owner(
        firebase_uid=firebase_uid,
        token_data=token_data,
        requested_user_id=payload.user_id,
    )
    _no_store(response)

    async def require_current_access() -> None:
        await _revalidate_live_receipt_access(token_data=token_data, owner=owner)

    acquired = False
    try:
        await _acquire_resolve_slot(owner)
        acquired = True
        account = payload.account_id or "default"
        result = await _await_live_receipt_scan(
            request=request,
            operation=_live_receipts_service().resolve(
                user_id=owner,
                source_id=payload.source_id,
                consent_token=str(token_data.get("token") or ""),
                require_access=require_current_access,
                **({"account_id": account} if account != "default" else {}),
                **(
                    {"owner_category_vocabulary": payload.owner_category_vocabulary}
                    if payload.owner_category_vocabulary
                    else {}
                ),
                **(
                    {
                        "owner_merchant_overrides": [
                            item.model_dump(exclude_none=True)
                            for item in payload.owner_merchant_overrides
                        ]
                    }
                    if payload.owner_merchant_overrides
                    else {}
                ),
            ),
        )
        GmailLiveReceiptResolveResponse.model_validate(result)
        logger.info(
            "kai.gmail.live_receipt_resolve_completed status=%s reason_code=%s tools=%d",
            result.get("status") if isinstance(result, dict) else None,
            result.get("reason_code") if isinstance(result, dict) else None,
            len(result.get("tools_used") or []) if isinstance(result, dict) else 0,
        )
        return result
    except HTTPException:
        raise
    except ValidationError:
        raise _live_receipt_http_error(
            GmailApiError(
                "Receipt deep resolution could not validate its response.",
                status_code=500,
                code="GMAIL_RECEIPT_CONTRACT_MISMATCH",
            )
        ) from None
    except Exception as exc:
        logger.warning("kai.gmail.live_receipt_resolve_failed error=%s", type(exc).__name__)
        raise _live_receipt_http_error(exc) from None
    finally:
        if acquired:
            _release_resolve_slot(owner)


@router.post("/gmail/receipts/notice")
async def gmail_receipt_notice(
    payload: GmailReceiptNoticeRequest,
    request: Request,
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """Ask One what, if anything, the owner's receipts and provider mail call for.

    Read-only: the answer is a list of source-quoted findings validated in code.
    Nothing is cancelled, paid, sent or stored on the server.
    """

    owner = _live_receipt_owner(
        firebase_uid=firebase_uid,
        token_data=token_data,
        requested_user_id=payload.user_id,
    )
    _no_store(response)

    async def require_current_access() -> None:
        await _revalidate_live_receipt_access(token_data=token_data, owner=owner)

    try:
        return await get_gmail_receipt_notice_service().analyze(
            user_id=owner,
            consent_token=str(token_data.get("token") or ""),
            require_access=require_current_access,
            **({"account_id": payload.account_id} if payload.account_id != "default" else {}),
            receipt_keys=payload.receipt_keys,
            expected_account=payload.account_key,
            prior=[item.model_dump() for item in payload.prior],
        )
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning(
            "kai.gmail.receipt_notice_failed request_id=%s error=%s code=%s",
            getattr(request.state, "request_id", ""),
            type(exc).__name__,
            exc.code if isinstance(exc, GmailApiError) else None,
        )
        raise _live_receipt_http_error(exc) from None


@router.post("/gmail/receipts/notice/source")
async def gmail_receipt_notice_source(
    payload: GmailReceiptNoticeSourceRequest,
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """Open the one email behind a finding, read fresh from the owner's own mailbox."""

    owner = _live_receipt_owner(
        firebase_uid=firebase_uid,
        token_data=token_data,
        requested_user_id=payload.user_id,
    )
    _no_store(response)

    async def require_current_access() -> None:
        await _revalidate_live_receipt_access(token_data=token_data, owner=owner)

    try:
        return await get_gmail_receipt_notice_service().source(
            user_id=owner,
            key=payload.open_key,
            require_access=require_current_access,
            **({"account_id": payload.account_id} if payload.account_id != "default" else {}),
            expected_account=payload.account_key,
        )
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("kai.gmail.receipt_notice_source_failed error=%s", type(exc).__name__)
        raise _live_receipt_http_error(exc) from None


@router.get("/gmail/nudges/{user_id}")
async def gmail_nudges(
    user_id: str = Path(..., min_length=1, max_length=128),
    limit: int = Query(10, ge=1, le=50),
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """Derive inbox flashcard nudges ("Needs a reply") from the connected Gmail
    account. Reuses the receipts gmail.readonly connection — no new scope. Verifies
    VAULT_OWNER consent before any inbox access."""
    verify_user_id_match(firebase_uid, user_id)
    if token_data["user_id"] != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User ID does not match token",
        )
    try:
        return await _service().list_nudges(user_id=user_id, limit=limit)
    except Exception as exc:
        logger.exception("kai.gmail.nudges_failed user_id=%s", user_id)
        raise _to_http_exception(exc, operation="nudges") from exc


@router.post("/gmail/receipts-memory/preview")
async def gmail_receipts_memory_preview(
    payload: GmailReceiptMemoryPreviewRequest,
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """Ensures VAULT_OWNER consent scope is verified before accessing PII artifacts."""
    verify_user_id_match(firebase_uid, payload.user_id)
    if token_data["user_id"] != payload.user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User ID does not match token",
        )
    try:
        return await _receipt_memory_service().build_preview(
            user_id=payload.user_id,
            force_refresh=payload.force_refresh,
            consent_token=str(token_data.get("token") or ""),
        )
    except Exception as exc:
        logger.exception("kai.gmail.receipts_memory_preview_failed user_id=%s", payload.user_id)
        raise _to_http_exception(exc, operation="receipts_memory_preview") from exc


@router.get("/gmail/receipts-memory/artifacts/{artifact_id}")
async def gmail_receipts_memory_artifact(
    artifact_id: str,
    user_id: str = Query(..., min_length=1, max_length=128),
    firebase_uid: str = Depends(require_firebase_auth),
    token_data: dict = Depends(hub_content_owner),
):
    """Ensures VAULT_OWNER consent scope is verified before accessing PII artifacts."""
    verify_user_id_match(firebase_uid, user_id)
    if token_data["user_id"] != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="User ID does not match token",
        )
    try:
        artifact = _receipt_memory_service().get_artifact(
            artifact_id=artifact_id,
            user_id=user_id,
        )
        if artifact is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={
                    "code": "GMAIL_RECEIPT_MEMORY_ARTIFACT_NOT_FOUND",
                    "message": "No receipt-memory artifact found for this user.",
                    "artifact_id": artifact_id,
                },
            )
        return artifact
    except HTTPException:
        raise
    except Exception as exc:
        logger.exception(
            "kai.gmail.receipts_memory_artifact_failed user_id=%s artifact_id=%s",
            user_id,
            artifact_id,
        )
        raise _to_http_exception(exc, operation="receipts_memory_artifact") from exc


@router.post("/gmail/webhook")
async def gmail_webhook(request: Request):
    headers = {key.lower(): value for key, value in request.headers.items()}
    try:
        payload = await request.json()
    except Exception as exc:
        logger.warning("kai.gmail.webhook.invalid_json: %s", exc)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "GMAIL_WEBHOOK_INVALID_JSON",
                "message": "Webhook payload is not valid JSON.",
            },
        ) from exc

    if not isinstance(payload, dict):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "GMAIL_WEBHOOK_INVALID_PAYLOAD",
                "message": "Webhook payload must be a JSON object.",
            },
        )

    try:
        return await _service().handle_push_notification(payload, headers=headers)
    except Exception as exc:
        logger.exception("kai.gmail.webhook_failed")
        raise _to_http_exception(exc, operation="webhook") from exc
