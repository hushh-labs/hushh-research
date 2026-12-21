"""Receipt-only MIME fallback; no credentials, persistence or remote URL reads."""

from __future__ import annotations

import re
from typing import Any

from hushh_mcp.operons.mail.currency import VALID_ISO4217_CODES, currency_matches_source
from hushh_mcp.services.drive_document_parser import DOCX
from hushh_mcp.services.gmail_message_text import message_text

MAX_PDF_BYTES = 2 * 1024 * 1024
MAX_RESOLVER_ATTACHMENT_BYTES = 3 * 1024 * 1024
_MAX_DOCUMENTS = 2
INVOICE_FORMATS = {DOCX: "docx", "text/plain": "txt", "application/pdf": "pdf"}
_MAX_RESOLVER_ATTACHMENTS = 4
_RESOLVER_MIME_MAP: dict[str, str] = {
    "application/pdf": "application/pdf",
    "image/png": "image/png",
    "image/jpeg": "image/jpeg",
    "image/jpg": "image/jpeg",
    "image/webp": "image/webp",
}
_RESOLVER_EXT_MAP: dict[str, str] = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}
_OPAQUE_PDF_ID = re.compile(r"\d{3,}")
_PRIMARY_PDF_WORDS = (
    "invoice",
    "receipt",
    "bill",
    "statement",
    "order",
    "ticket",
    "itinerary",
    "booking",
    "folio",
    "payment",
    "confirmation",
    "tax",
    "voucher",
    "summary",
)
_EXCLUDED_PDF_WORDS = (
    "advertisement",
    "advert",
    "promo",
    "flyer",
    "newsletter",
    "terms",
    "privacy",
    "policy",
    "brochure",
    "manual",
    "guide",
    "handbook",
    "catalog",
    "tnc",
)


def receipt_parts(payload: Any) -> list[dict[str, Any]]:
    """Bound traversal independently of the provider's advertised message size."""
    result = []
    stack = [(payload, 0)]
    while stack and len(result) < 200:
        part, depth = stack.pop()
        if not isinstance(part, dict) or depth > 12:
            continue
        result.append(part)
        children = part.get("parts")
        if isinstance(children, list):
            stack.extend((child, depth + 1) for child in reversed(children[:200]))
    return result


def html_fallback(payload: Any, *, preserve_tables: bool = True) -> str:
    parts = [
        part
        for part in receipt_parts(payload)
        if part.get("mimeType") == "text/html" and not part.get("filename")
    ]
    return message_text({"parts": parts}, preserve_tables=preserve_tables)


def pdf_candidates(
    payload: Any, *, allow_generic: bool = False, named_only: bool = False
) -> list[dict[str, Any]]:
    """Keep the original PDF-only indexing for explicitly requested previews."""
    return [
        body
        for _, body in invoice_candidates(
            payload, allow_generic=allow_generic, named_only=named_only, pdf_only=True
        )
    ]


def invoice_candidates(
    payload: Any, *, allow_generic: bool = False, named_only: bool = False, pdf_only: bool = False
) -> list[tuple[str, dict[str, Any]]]:
    # Admit only named Word and text invoices with matching MIME types. An
    # ordinary message body or a .txt signature must never be opened as an invoice.
    primary: list[tuple[str, dict[str, Any]]] = []
    fallback: list[tuple[str, dict[str, Any]]] = []
    for part in receipt_parts(payload):
        filename = str(part.get("filename") or "").strip().lower()
        mime = str(part.get("mimeType") or "").split(";", 1)[0].strip().lower()
        if mime in {"application/octet-stream", ""} and filename.endswith(".pdf"):
            mime = "application/pdf"
        if mime != "application/pdf" and (
            pdf_only
            or mime not in INVOICE_FORMATS
            or not filename.endswith("." + INVOICE_FORMATS[mime])
            or not any(word in filename for word in ("invoice", "receipt"))
        ):
            continue
        body = part.get("body")
        if not isinstance(body, dict) or any(word in filename for word in _EXCLUDED_PDF_WORDS):
            continue
        size = body.get("size")
        if size is None and isinstance(body.get("data"), str):
            size = len(body["data"].rstrip("=")) * 3 // 4
        if type(size) is not int or not 0 < size <= MAX_PDF_BYTES:
            continue
        if any(word in filename for word in _PRIMARY_PDF_WORDS):
            primary.append((mime, body))
        elif (
            mime == "application/pdf"
            and not named_only
            and (allow_generic or _OPAQUE_PDF_ID.search(filename))
        ):
            fallback.append((mime, body))
    return (primary + fallback)[:_MAX_DOCUMENTS]


def invoice_currency(text: str) -> str | None:
    """Only a unique, explicit currency header in this document can price a bare total."""
    codes = {code.upper() for code in re.findall(r"\bcurrency\s*:?\s*([a-z]{3})\b", text, re.I)}
    if len(codes) != 1:
        return None
    code = codes.pop()
    if code not in VALID_ISO4217_CODES or not currency_matches_source(code, "", text)[0]:
        return None
    return code


def invoice_excerpt(text: str) -> str:
    """Keep the header and final totals of long invoices inside the extraction budget."""
    raw = text.encode("utf-8")
    if len(raw) <= 8_000:
        return text
    # Never stitch partial amount tokens across the omitted middle of a document.
    head = raw[:3_800].decode("utf-8", "ignore").rpartition("\n")[0]
    if not head:
        head = raw[:3_800].decode("utf-8", "ignore").rpartition(" ")[0]
    tail = raw[-4_100:].decode("utf-8", "ignore").partition("\n")[2]
    if not tail:
        tail = raw[-4_100:].decode("utf-8", "ignore").partition(" ")[2]
    return f"{head}\n[… pages omitted …]\n{tail}"


def resolvable_attachments(payload: Any) -> list[dict[str, Any]]:
    """Discover up to 4 PDF/PNG/JPEG/WebP attachments <= 3 MB for on-demand deep resolution."""
    found: list[dict[str, Any]] = []
    for part in receipt_parts(payload):
        if len(found) >= _MAX_RESOLVER_ATTACHMENTS:
            break
        raw_filename = str(part.get("filename") or "").strip()
        lower_name = raw_filename.lower()
        body = part.get("body")
        if not isinstance(body, dict):
            continue
        raw_mime = str(part.get("mimeType") or "").split(";", 1)[0].strip().lower()
        mime = _RESOLVER_MIME_MAP.get(raw_mime)
        if mime is None and raw_mime in {"", "application/octet-stream"}:
            mime = next(
                (mapped for ext, mapped in _RESOLVER_EXT_MAP.items() if lower_name.endswith(ext)),
                None,
            )
        if mime is None:
            continue
        if mime == "application/pdf" and any(word in lower_name for word in _EXCLUDED_PDF_WORDS):
            continue
        size = body.get("size")
        inline_data = body.get("data") if isinstance(body.get("data"), str) else None
        attachment_id = (
            body.get("attachmentId") if isinstance(body.get("attachmentId"), str) else None
        )
        if not inline_data and not attachment_id:
            continue
        if type(size) is not int:
            size = (len(inline_data) * 3 // 4) if inline_data else 0
        if not (0 < size <= MAX_RESOLVER_ATTACHMENT_BYTES):
            continue
        found.append(
            {
                "index": len(found),
                "filename": raw_filename[:160] or f"attachment_{len(found)}",
                "mime_type": mime,
                "size": size,
                "attachment_id": attachment_id,
                "inline_data": inline_data,
            }
        )
    return found
