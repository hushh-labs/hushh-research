"""Pinned read-only ADK FunctionTools for Stage-4 on-demand receipt deep resolution.

Zero imports from ``hushh_mcp.agents``, ``hushh_mcp.tools``, ``hushh_mcp.services``, or ``db``.
Every Gmail read is bound strictly to the server-pinned target receipt so the model can
never pass arbitrary thread IDs, attachment IDs, or mailbox queries.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from google.adk.tools import FunctionTool

from hushh_mcp.operons.mail.merchant_domain import resolve_sender_domain_hint

ResolvableSignal = Literal["thread_context", "attachment_ocr", "merchant_peers"]

MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024
MAX_ATTACHMENTS = 4
MAX_THREAD_MESSAGES = 4
MAX_MERCHANT_PEERS = 3
PER_TOOL_TIMEOUT_SECONDS = 8.0
GMAIL_BYTE_BUDGET = 6 * 1024 * 1024
_MAX_EXCERPT_CHARS = 3_000
_MIN_PDF_TEXT_CHARS = 20
_FENCE_RE = re.compile(r"UNTRUSTED_EMAIL_DATA", re.IGNORECASE)
_THREAD_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,200}$")


def detect_allowed_attachment_mime(content: bytes) -> str | None:
    """Validate magic bytes strictly for PDF, PNG, JPEG, or WebP up to 3 MB."""
    if not isinstance(content, (bytes, bytearray)) or not (
        0 < len(content) <= MAX_ATTACHMENT_BYTES
    ):
        return None
    raw = bytes(content)
    if raw.startswith(b"%PDF-"):
        return "application/pdf"
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def compute_resolvable_signals(
    *,
    amount: float | None,
    attention_state: str | None,
    attention_reason: str | None,
    gmail_thread_id: str | None,
    has_resolvable_attachment: bool,
    category: str | None,
    merchant_name: str | None,
    sender_domain_role: str | None,
) -> list[ResolvableSignal]:
    """Derive deterministic UI/resolver affordance hints for one receipt item."""
    signals: list[ResolvableSignal] = []
    needs_amount_or_review = (
        amount is None or attention_state == "needs_review" or attention_reason == "low_confidence"
    )
    valid_thread = isinstance(gmail_thread_id, str) and bool(
        _THREAD_ID_RE.fullmatch(gmail_thread_id.strip())
    )
    if needs_amount_or_review and valid_thread:
        signals.append("thread_context")
    if needs_amount_or_review and has_resolvable_attachment:
        signals.append("attachment_ocr")
    missing_category = (
        not isinstance(category, str)
        or not category.strip()
        or (category.strip().casefold() == "uncategorized")
    )
    missing_merchant = not isinstance(merchant_name, str) or not merchant_name.strip()
    if (missing_category or missing_merchant) and sender_domain_role == "direct_candidate":
        signals.append("merchant_peers")
    return signals


def _sanitize_text(value: Any, limit: int = _MAX_EXCERPT_CHARS) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = _FENCE_RE.sub("UNTRUSTED_EMAIL_TEXT", value.replace("\x00", " "))
    return " ".join(cleaned.split())[:limit]


@dataclass(frozen=True)
class ResolverAttachmentRef:
    """Server-pinned attachment descriptor exposed to the resolver strictly by index."""

    index: int
    filename: str
    mime_type: str
    size: int
    attachment_id: str | None = None
    inline_data: str | None = None


@dataclass(frozen=True)
class ReceiptResolverPorts:
    """Injected Gmail, PDF, OCR, and authority ports for Stage-4 pinned tools."""

    require_access: Callable[[], Awaitable[None]]
    fetch_thread_siblings: Callable[[str, str, int, list[int]], Awaitable[list[dict[str, Any]]]]
    fetch_attachment_bytes: Callable[[str, ResolverAttachmentRef, list[int]], Awaitable[bytes]]
    parse_pdf_text: Callable[[bytes], Awaitable[str]]
    ocr_attachment: Callable[[bytes, str], Awaitable[dict[str, Any]]]
    fetch_merchant_peers: Callable[[str, str, int, list[int]], Awaitable[list[dict[str, Any]]]]


@dataclass
class ResolverToolSession:
    """Request-scoped pinned receipt boundary and accumulated retrieved evidence."""

    target_message_id: str
    gmail_thread_id: str | None
    sender_domain: str | None
    sender_domain_role: str | None
    attachments: tuple[ResolverAttachmentRef, ...] = ()
    byte_budget: list[int] = field(default_factory=lambda: [GMAIL_BYTE_BUDGET])
    tools_used: list[str] = field(default_factory=list)
    multimodal_unsupported: bool = False
    evidence_pools: dict[str, list[str]] = field(
        default_factory=lambda: {
            "thread": [],
            "pdf_attachment": [],
            "attachment_ocr": [],
            "peer": [],
        }
    )

    def mark_tool(self, name: str) -> None:
        if name not in self.tools_used:
            self.tools_used.append(name)

    def add_evidence(self, pool: str, text: str) -> None:
        clean = _sanitize_text(text, limit=6_000)
        if clean and pool in self.evidence_pools:
            self.evidence_pools[pool].append(clean)


async def _run_read_thread(
    session: ResolverToolSession, ports: ReceiptResolverPorts, max_messages: int
) -> dict[str, Any]:
    if not session.gmail_thread_id or not _THREAD_ID_RE.fullmatch(session.gmail_thread_id):
        return {"status": "unavailable", "reason": "no_thread_id", "messages": []}
    capped = max(1, min(MAX_THREAD_MESSAGES, int(max_messages)))
    await ports.require_access()
    try:
        async with asyncio.timeout(PER_TOOL_TIMEOUT_SECONDS):
            siblings = await ports.fetch_thread_siblings(
                session.gmail_thread_id,
                session.target_message_id,
                capped,
                session.byte_budget,
            )
    except TimeoutError:
        return {"status": "timeout", "messages": []}
    session.mark_tool("read_same_thread_messages")
    bounded: list[dict[str, Any]] = []
    for entry in (siblings or [])[:capped]:
        if not isinstance(entry, dict):
            continue
        subj = _sanitize_text(entry.get("subject"), 300)
        snippet = _sanitize_text(entry.get("snippet"), 500)
        excerpt = _sanitize_text(entry.get("excerpt") or entry.get("body"), _MAX_EXCERPT_CHARS)
        date = _sanitize_text(entry.get("date"), 64)
        from_domain = _sanitize_text(entry.get("sender_domain"), 120)
        for piece in (subj, snippet, excerpt):
            if piece:
                session.add_evidence("thread", piece)
        bounded.append(
            {
                "subject": subj,
                "date": date,
                "sender_domain": from_domain,
                "snippet": snippet,
                "excerpt": excerpt,
            }
        )
    return {"status": "ok", "count": len(bounded), "messages": bounded}


async def _run_ocr_on_bytes(
    session: ResolverToolSession,
    ports: ReceiptResolverPorts,
    raw_bytes: bytes,
    mime_type: str,
) -> dict[str, Any]:
    try:
        async with asyncio.timeout(PER_TOOL_TIMEOUT_SECONDS):
            ocr = await ports.ocr_attachment(raw_bytes, mime_type)
    except TimeoutError:
        return {"status": "timeout"}
    if not isinstance(ocr, dict):
        return {"status": "unavailable"}
    if ocr.get("status") == "multimodal_unsupported":
        session.multimodal_unsupported = True
        return {"status": "multimodal_unsupported"}
    if ocr.get("status") != "ok":
        return {"status": str(ocr.get("status") or "unavailable")}
    extracted_text = _sanitize_text(ocr.get("extracted_text"), 4_000)
    amount_quote = _sanitize_text(ocr.get("amount_quote"), 240)
    merchant_name = _sanitize_text(ocr.get("merchant_name"), 120)
    for piece in (extracted_text, amount_quote, merchant_name):
        if piece:
            session.add_evidence("attachment_ocr", piece)
    return {
        "status": "ok",
        "source": "attachment_ocr",
        "extracted_text": extracted_text,
        "merchant_name": merchant_name or None,
        "amount_value": ocr.get("amount_value"),
        "currency_code": ocr.get("currency_code"),
        "amount_quote": amount_quote or None,
        "transaction_date": _sanitize_text(ocr.get("transaction_date"), 64) or None,
        "line_items": ocr.get("line_items") if isinstance(ocr.get("line_items"), list) else [],
    }


async def _run_read_attachment(
    session: ResolverToolSession, ports: ReceiptResolverPorts, attachment_index: int
) -> dict[str, Any]:
    if isinstance(attachment_index, bool) or not isinstance(attachment_index, int):
        return {"status": "rejected", "reason": "invalid_attachment_index"}
    if not (0 <= attachment_index < min(len(session.attachments), MAX_ATTACHMENTS)):
        return {"status": "rejected", "reason": "attachment_index_out_of_range"}
    ref = session.attachments[attachment_index]
    if ref.size <= 0 or ref.size > MAX_ATTACHMENT_BYTES:
        return {"status": "rejected", "reason": "attachment_too_large"}
    await ports.require_access()
    try:
        async with asyncio.timeout(PER_TOOL_TIMEOUT_SECONDS):
            raw_bytes = await ports.fetch_attachment_bytes(
                session.target_message_id, ref, session.byte_budget
            )
    except TimeoutError:
        return {"status": "timeout"}
    if not raw_bytes or len(raw_bytes) > MAX_ATTACHMENT_BYTES:
        return {"status": "rejected", "reason": "attachment_too_large"}
    detected_mime = detect_allowed_attachment_mime(raw_bytes)
    if detected_mime is None:
        return {"status": "rejected", "reason": "unsupported_attachment_type"}
    session.mark_tool("read_receipt_attachment")
    if detected_mime == "application/pdf":
        try:
            async with asyncio.timeout(PER_TOOL_TIMEOUT_SECONDS):
                pdf_text = _sanitize_text(await ports.parse_pdf_text(raw_bytes), 6_000)
        except TimeoutError:
            pdf_text = ""
        if len(pdf_text) >= _MIN_PDF_TEXT_CHARS:
            session.add_evidence("pdf_attachment", pdf_text)
            return {
                "status": "ok",
                "source": "pdf_attachment",
                "mime_type": detected_mime,
                "text": pdf_text,
            }
        # Scanned PDF without extractable text falls through to bounded multimodal OCR.
        return await _run_ocr_on_bytes(session, ports, raw_bytes, "application/pdf")
    return await _run_ocr_on_bytes(session, ports, raw_bytes, detected_mime)


async def _run_read_peers(
    session: ResolverToolSession, ports: ReceiptResolverPorts, limit: int
) -> dict[str, Any]:
    hint = resolve_sender_domain_hint(session.sender_domain)
    if (
        session.sender_domain_role != "direct_candidate"
        or hint.role != "direct_candidate"
        or not hint.registrable_domain
    ):
        return {"status": "refused", "reason": "non_direct_sender_domain", "peers": []}
    capped = max(1, min(MAX_MERCHANT_PEERS, int(limit)))
    pinned_query = f"from:{hint.registrable_domain} newer_than:180d -in:spam -in:trash"
    await ports.require_access()
    try:
        async with asyncio.timeout(PER_TOOL_TIMEOUT_SECONDS):
            peers = await ports.fetch_merchant_peers(
                pinned_query, session.target_message_id, capped, session.byte_budget
            )
    except TimeoutError:
        return {"status": "timeout", "peers": []}
    session.mark_tool("read_batch_merchant_peers")
    bounded: list[dict[str, Any]] = []
    for entry in (peers or [])[:capped]:
        if not isinstance(entry, dict):
            continue
        subj = _sanitize_text(entry.get("subject"), 240)
        from_name = _sanitize_text(entry.get("from_name"), 120)
        snippet = _sanitize_text(entry.get("snippet"), 400)
        for piece in (subj, from_name, snippet):
            if piece:
                session.add_evidence("peer", piece)
        bounded.append(
            {
                "subject": subj,
                "from_name": from_name,
                "sender_domain": hint.registrable_domain,
                "snippet": snippet,
            }
        )
    return {"status": "ok", "count": len(bounded), "peers": bounded}


def build_pinned_resolver_tools(
    session: ResolverToolSession, ports: ReceiptResolverPorts
) -> list[FunctionTool]:
    """Build the 3 read-only ADK FunctionTools pinned strictly to ``session``."""

    async def read_same_thread_messages(max_messages: int = 4) -> dict[str, Any]:
        """Read up to 4 sibling messages in this receipt's pinned Gmail thread."""
        return await _run_read_thread(session, ports, max_messages)

    async def read_receipt_attachment(attachment_index: int = 0) -> dict[str, Any]:
        """Read one discovered PDF or image attachment by 0-based index (0..3)."""
        return await _run_read_attachment(session, ports, attachment_index)

    async def read_batch_merchant_peers(limit: int = 3) -> dict[str, Any]:
        """Read up to 3 recent peer emails from the same direct merchant domain."""
        return await _run_read_peers(session, ports, limit)

    return [
        FunctionTool(read_same_thread_messages),
        FunctionTool(read_receipt_attachment),
        FunctionTool(read_batch_merchant_peers),
    ]


__all__ = [
    "GMAIL_BYTE_BUDGET",
    "MAX_ATTACHMENTS",
    "MAX_ATTACHMENT_BYTES",
    "MAX_MERCHANT_PEERS",
    "MAX_THREAD_MESSAGES",
    "PER_TOOL_TIMEOUT_SECONDS",
    "ReceiptResolverPorts",
    "ResolvableSignal",
    "ResolverAttachmentRef",
    "ResolverToolSession",
    "build_pinned_resolver_tools",
    "compute_resolvable_signals",
    "detect_allowed_attachment_mime",
]
