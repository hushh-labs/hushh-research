"""Gmail transport & authority adapter for Stage-4 on-demand receipt deep resolution."""

from __future__ import annotations

import asyncio
import base64
import binascii
import hmac
import re
from collections.abc import Awaitable, Callable, Sequence
from email.utils import parseaddr
from functools import partial
from typing import Any

import httpx

from hushh_mcp.agents.email.runtime import (
    EMAIL_RECEIPT_DEEP_RESOLVER_SCHEMA,
    EMAIL_RECEIPT_OCR_SCHEMA,
    load_email_subagent,
)
from hushh_mcp.operons.mail.receipt_deep_resolver import (
    DEFAULT_RESOLVER_TIMEOUT_SECONDS,
    DeepResolveOutcome,
    deep_resolver_enabled,
    run_receipt_attachment_ocr,
    run_receipt_deep_resolver,
)
from hushh_mcp.operons.mail.receipt_resolver_tools import (
    GMAIL_BYTE_BUDGET,
    MAX_ATTACHMENT_BYTES,
    ReceiptResolverPorts,
    ResolverAttachmentRef,
    ResolverToolSession,
)
from hushh_mcp.operons.mail.text_hygiene import normalize_clean_text
from hushh_mcp.services.drive_document_processor import IsolatedDocumentParser
from hushh_mcp.services.gmail_message_text import MessageTextError, cap_utf8, message_text
from hushh_mcp.services.gmail_receipt_documents import html_fallback, resolvable_attachments
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.google_drive_adapter import DriveReadError

_ATTACHMENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,2048}$")
_PROVIDER_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,200}$")


def _extract_body_excerpt(payload: Any, limit: int = 3_000) -> str:
    try:
        body = message_text(payload, preserve_tables=True)
        if len(body.strip()) < 200:
            html = html_fallback(payload, preserve_tables=True)
            if html and html != body:
                body = "\n\n".join(filter(None, (body, html)))
        return cap_utf8(body, limit)[0]
    except MessageTextError:
        return ""


def _build_attachment_refs(payload: Any) -> tuple[ResolverAttachmentRef, ...]:
    return tuple(
        ResolverAttachmentRef(
            index=entry["index"],
            filename=entry["filename"],
            mime_type=entry["mime_type"],
            size=entry["size"],
            attachment_id=entry.get("attachment_id"),
            inline_data=entry.get("inline_data"),
        )
        for entry in resolvable_attachments(payload)
    )


def _header_value(message: dict[str, Any], name: str) -> str:
    headers = (message.get("payload") or {}).get("headers") or []
    wanted = name.lower()
    for header in headers:
        if isinstance(header, dict) and str(header.get("name") or "").lower() == wanted:
            return str(header.get("value") or "")
    return ""


def _decode_attachment_b64(data: Any) -> bytes:
    if not isinstance(data, str) or not data or len(data) > (MAX_ATTACHMENT_BYTES * 4 // 3 + 8):
        return b""
    try:
        raw = base64.b64decode(data + "=" * (-len(data) % 4), altchars=b"-_", validate=True)
    except (binascii.Error, ValueError):
        return b""
    return raw if 0 < len(raw) <= MAX_ATTACHMENT_BYTES else b""


def _sender_domain_from_header(raw_from: str) -> str:
    _display, addr = parseaddr(raw_from[:2_048])
    cleaned = addr.strip().lower()
    if cleaned.count("@") != 1:
        return ""
    return cleaned.rsplit("@", 1)[1].rstrip(".")[:120]


def _sender_display_name(raw_from: str) -> str:
    display, _addr = parseaddr(raw_from[:2_048])
    cleaned = normalize_clean_text(display, limit=120)
    if not cleaned or "@" in cleaned:
        return ""
    return cleaned


async def _fetch_thread_siblings(
    live: Any,
    client: httpx.AsyncClient,
    authority: Any,
    thread_id: str,
    target_message_id: str,
    max_messages: int,
    byte_budget: list[int],
) -> list[dict[str, Any]]:
    payload = await live._get(
        client=client,
        authority=authority,
        path=f"/threads/{thread_id}",
        params={
            "format": "full",
            "fields": "id,messages(id,threadId,internalDate,labelIds,snippet,payload)",
        },
        budget=byte_budget,
    )
    messages = payload.get("messages") if isinstance(payload, dict) else None
    if not isinstance(messages, list):
        return []
    siblings: list[dict[str, Any]] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        mid = str(msg.get("id") or "")
        if (
            not mid
            or mid == target_message_id
            or (set(msg.get("labelIds") or []) & {"SPAM", "TRASH"})
        ):
            continue
        siblings.append(
            {
                "subject": _header_value(msg, "subject"),
                "date": _header_value(msg, "date"),
                "sender_domain": _sender_domain_from_header(_header_value(msg, "from")),
                "snippet": str(msg.get("snippet") or ""),
                "excerpt": _extract_body_excerpt(msg.get("payload")),
            }
        )
        if len(siblings) >= max_messages:
            break
    return siblings


async def _fetch_attachment_bytes(
    live: Any,
    client: httpx.AsyncClient,
    authority: Any,
    message_id: str,
    ref: ResolverAttachmentRef,
    byte_budget: list[int],
) -> bytes:
    data = ref.inline_data
    if not data:
        if not ref.attachment_id or not _ATTACHMENT_ID_RE.fullmatch(ref.attachment_id):
            return b""
        fetched = await live._get(
            client=client,
            authority=authority,
            path=f"/messages/{message_id}/attachments/{ref.attachment_id}",
            params={},
            budget=byte_budget,
        )
        data = fetched.get("data") if isinstance(fetched, dict) else None
    return _decode_attachment_b64(data)


async def _parse_pdf_text(content: bytes) -> str:
    try:
        parsed = await IsolatedDocumentParser().parse(content=content, mime_type="application/pdf")
        return "\n\n".join(parsed.pages).strip()
    except (DriveReadError, ValueError, RuntimeError, OSError):
        return ""


async def _fetch_merchant_peers(
    live: Any,
    client: httpx.AsyncClient,
    authority: Any,
    query: str,
    target_message_id: str,
    limit: int,
    byte_budget: list[int],
) -> list[dict[str, Any]]:
    listing = await live._get(
        client=client,
        authority=authority,
        path="/messages",
        params={
            "q": query,
            "maxResults": max(1, min(limit + 1, 6)),
            "includeSpamTrash": "false",
            "fields": "messages(id,threadId)",
        },
        budget=byte_budget,
    )
    found = listing.get("messages") if isinstance(listing, dict) else None
    if not isinstance(found, list):
        return []
    peer_ids = [
        str(item["id"])
        for item in found
        if isinstance(item, dict)
        and isinstance(item.get("id"), str)
        and _PROVIDER_ID_RE.fullmatch(item["id"])
        and item["id"] != target_message_id
    ][:limit]
    peers: list[dict[str, Any]] = []
    for mid in peer_ids:
        msg = await live._get(
            client=client,
            authority=authority,
            path=f"/messages/{mid}",
            params={
                "format": "metadata",
                "metadataHeaders": ["From", "Subject", "Date"],
                "fields": "id,snippet,payload/headers",
            },
            budget=byte_budget,
        )
        peers.append(
            {
                "subject": _header_value(msg, "subject"),
                "from_name": _sender_display_name(_header_value(msg, "from")),
                "snippet": str(msg.get("snippet") or ""),
            }
        )
    return peers


def _build_ports(
    *,
    live: Any,
    client: httpx.AsyncClient,
    authority: Any,
    require_access: Callable[[], Awaitable[None]],
    user_id: str,
    consent_token: str,
    ocr_model: Any | None,
) -> ReceiptResolverPorts:
    async def ocr_attachment(content: bytes, mime_type: str) -> dict[str, Any]:
        return await run_receipt_attachment_ocr(
            content=content,
            mime_type=mime_type,
            ocr_gene=load_email_subagent("agent_email_receipt_ocr"),
            output_schema=EMAIL_RECEIPT_OCR_SCHEMA,
            user_id=user_id,
            consent_token=consent_token,
            model=ocr_model,
        )

    return ReceiptResolverPorts(
        require_access=require_access,
        fetch_thread_siblings=partial(_fetch_thread_siblings, live, client, authority),
        fetch_attachment_bytes=partial(_fetch_attachment_bytes, live, client, authority),
        parse_pdf_text=_parse_pdf_text,
        ocr_attachment=ocr_attachment,
        fetch_merchant_peers=partial(_fetch_merchant_peers, live, client, authority),
    )


def _resolve_target_message(live: Any, authority: Any, source_id: str) -> tuple[str, bool]:
    sealed_locator = source_id.startswith("grs1_")
    message_id = (
        live._open_locator(authority, source_id)
        if sealed_locator
        else live._message_id_from_source(source_id)
    )
    if not message_id or (
        not sealed_locator
        and not hmac.compare_digest(source_id, live._source_id(authority, message_id))
    ):
        raise GmailApiError(
            "The selected receipt is not available for this Gmail connection.",
            status_code=404,
            code="GMAIL_RECEIPT_NOT_FOUND",
        )
    return message_id, sealed_locator


async def _load_base_receipt(
    *,
    live: Any,
    client: httpx.AsyncClient,
    authority: Any,
    gmail_message_id: str,
    source_id: str,
    sealed_locator: bool,
    consent_token: str,
    budget: list[int],
    owner_category_vocabulary: Sequence[str],
    owner_merchant_overrides: Sequence[dict[str, str]],
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    messages = await live._fetch_messages(
        client=client, authority=authority, message_ids=[gmail_message_id], budget=budget
    )
    projected = await live._project_messages(
        messages=messages,
        authority=authority,
        consent_token=consent_token,
        owner_category_vocabulary=owner_category_vocabulary,
        owner_merchant_overrides=owner_merchant_overrides,
    )
    if len(projected) != 1 or projected[0][0] is None:
        raise GmailApiError(
            "The selected message is not a verified receipt.",
            status_code=404,
            code="GMAIL_RECEIPT_NOT_FOUND",
        )
    base_item_raw, base_evidence, _reason = projected[0]
    base_item = dict(base_item_raw)
    base_item["source_evidence"] = base_item.pop("_source_evidence", [])
    if sealed_locator:
        base_item["source_id"] = source_id
        base_item["receipt_key"] = source_id
    return messages[0], base_item, base_evidence


async def _run_with_client(
    *,
    live: Any,
    client: httpx.AsyncClient,
    authority: Any,
    gmail_message_id: str,
    source_id: str,
    sealed_locator: bool,
    user_id: str,
    consent_token: str,
    require_access: Callable[[], Awaitable[None]],
    budget: list[int],
    owner_category_vocabulary: Sequence[str],
    owner_merchant_overrides: Sequence[dict[str, str]],
    timeout_seconds: float,
) -> DeepResolveOutcome:
    target_msg, base_item, base_evidence = await _load_base_receipt(
        live=live,
        client=client,
        authority=authority,
        gmail_message_id=gmail_message_id,
        source_id=source_id,
        sealed_locator=sealed_locator,
        consent_token=consent_token,
        budget=budget,
        owner_category_vocabulary=owner_category_vocabulary,
        owner_merchant_overrides=owner_merchant_overrides,
    )
    session = ResolverToolSession(
        target_message_id=gmail_message_id,
        gmail_thread_id=base_item.get("gmail_thread_id"),
        sender_domain=base_evidence.get("sender_domain"),
        sender_domain_role=base_evidence.get("sender_domain_role"),
        attachments=_build_attachment_refs(target_msg.get("payload")),
        byte_budget=budget,
    )
    ports = _build_ports(
        live=live,
        client=client,
        authority=authority,
        require_access=require_access,
        user_id=user_id,
        consent_token=consent_token,
        ocr_model=live._model,
    )
    return await run_receipt_deep_resolver(
        resolver_gene=load_email_subagent("agent_email_receipt_deep_resolver"),
        output_schema=EMAIL_RECEIPT_DEEP_RESOLVER_SCHEMA,
        base_item=base_item,
        base_evidence=base_evidence,
        session=session,
        ports=ports,
        user_id=user_id,
        consent_token=consent_token,
        owner_category_vocabulary=owner_category_vocabulary,
        owner_merchant_overrides=owner_merchant_overrides,
        model=live._model,
        timeout_seconds=timeout_seconds,
    )


async def resolve_live_receipt(
    live: Any,
    *,
    user_id: str,
    source_id: str,
    consent_token: str,
    require_access: Callable[[], Awaitable[None]],
    account_id: str = "default",
    expected_account: str | None = None,
    owner_category_vocabulary: Sequence[str] = (),
    owner_merchant_overrides: Sequence[dict[str, str]] = (),
    timeout_seconds: float = DEFAULT_RESOLVER_TIMEOUT_SECONDS,
) -> dict[str, Any]:
    """Resolve missing or low-confidence receipt fields on demand with strict isolation."""
    await require_access()
    if not deep_resolver_enabled():
        return DeepResolveOutcome(
            status="unavailable", item=None, tools_used=[], reason_code="disabled"
        ).to_dict()
    authority = await live._authority(
        user_id=user_id, require_access=require_access, account_id=account_id
    )
    if expected_account is not None and authority.account != expected_account:
        raise GmailApiError(
            "The Mail account changed. Reopen Mail to continue.",
            status_code=409,
            code="GMAIL_RECEIPT_ACCOUNT_CHANGED",
        )
    gmail_message_id, sealed_locator = _resolve_target_message(live, authority, source_id)
    try:
        async with asyncio.timeout(timeout_seconds + 5.0):
            async with httpx.AsyncClient(
                transport=live._transport,
                http2=live._transport is None,
                timeout=10,
                follow_redirects=False,
            ) as client:
                outcome = await _run_with_client(
                    live=live,
                    client=client,
                    authority=authority,
                    gmail_message_id=gmail_message_id,
                    source_id=source_id,
                    sealed_locator=sealed_locator,
                    user_id=user_id,
                    consent_token=consent_token,
                    require_access=require_access,
                    budget=[GMAIL_BYTE_BUDGET],
                    owner_category_vocabulary=owner_category_vocabulary,
                    owner_merchant_overrides=owner_merchant_overrides,
                    timeout_seconds=timeout_seconds,
                )
    except TimeoutError:
        return DeepResolveOutcome(
            status="unavailable", item=None, tools_used=[], reason_code="timeout"
        ).to_dict()
    await live._require_current(authority=authority, require_access=require_access)
    return outcome.to_dict()


__all__ = ["resolve_live_receipt"]
