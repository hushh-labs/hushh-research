"""Receipt-only MIME fallback; no credentials, persistence or remote URL reads."""

from __future__ import annotations

import re
from typing import Any

from hushh_mcp.services.gmail_message_text import message_text

MAX_PDF_BYTES = 2 * 1024 * 1024
_MAX_PDF_CANDIDATES = 2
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


def pdf_candidates(payload: Any) -> list[dict[str, Any]]:
    # A transport prefilter, not receipt classification. The dedicated extractor
    # must still establish transaction evidence from any parsed document.
    primary: list[dict[str, Any]] = []
    fallback: list[dict[str, Any]] = []
    for part in receipt_parts(payload):
        filename = str(part.get("filename") or "").lower()
        body = part.get("body")
        if (
            part.get("mimeType") != "application/pdf"
            or not isinstance(body, dict)
            or type(body.get("size")) is not int
            or not 0 < body["size"] <= MAX_PDF_BYTES
            or any(word in filename for word in _EXCLUDED_PDF_WORDS)
        ):
            continue
        if any(word in filename for word in _PRIMARY_PDF_WORDS):
            primary.append(body)
        elif _OPAQUE_PDF_ID.search(filename):
            fallback.append(body)
    return (primary + fallback)[:_MAX_PDF_CANDIDATES]
