"""Tier-0 Schema.org JSON-LD extractor for HTML receipt MIME parts.

Pure bacterial gene (0 LLM calls, ~0.5 ms CPU): parses <script type="application/ld+json">
strictly as untrusted JSON before HTML stripping with hard CWE-400 bounds. Never executes
JavaScript, never fetches remote @context URLs, and never skips semantic classification.
"""

from __future__ import annotations

import base64
import binascii
import codecs
import json
import math
import re
from decimal import Decimal
from email.message import Message
from html.parser import HTMLParser
from typing import Any

from hushh_mcp.operons.mail.currency import detect_quote_currencies, normalize_currency_code
from hushh_mcp.operons.mail.money_normalizer import (
    extract_numeric_candidates_from_quote,
    format_canonical_decimal,
    parse_model_amount_value,
)
from hushh_mcp.operons.mail.text_hygiene import normalize_clean_text

MAX_JSONLD_BLOCKS = 8
MAX_JSONLD_BLOCK_BYTES = 32 * 1024
MAX_JSONLD_TOTAL_BYTES = 64 * 1024
MAX_JSONLD_DEPTH = 10
MAX_JSONLD_LINE_ITEMS = 25
MAX_HTML_PART_BYTES = 512 * 1024
_MAX_MIME_PARTS = 200
_MAX_MIME_DEPTH = 12

ALLOWED_SCHEMA_TYPES: frozenset[str] = frozenset(
    {
        "Order",
        "Invoice",
        "FlightReservation",
        "LodgingReservation",
        "ParcelDelivery",
    }
)

_LINK_OR_EMAIL_RE = re.compile(r"https?://|www\.|mailto:|@", re.IGNORECASE)
_QTY_STRING_RE = re.compile(r"^\d{1,5}(?:\.\d{1,3})?$")


def _clean_plain(value: Any, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    text = normalize_clean_text(value)
    if not text or _LINK_OR_EMAIL_RE.search(text):
        return None
    return text[:limit]


def _clean_date(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    text = normalize_clean_text(value)
    if not text or len(text) > 64 or _LINK_OR_EMAIL_RE.search(text):
        return None
    return text


def _depth_within_limit(node: Any, limit: int = MAX_JSONLD_DEPTH) -> bool:
    stack: list[tuple[Any, int]] = [(node, 0)]
    visited = 0
    while stack:
        current, depth = stack.pop()
        visited += 1
        if depth > limit or visited > 2_000:
            return False
        if isinstance(current, dict):
            for child in current.values():
                if isinstance(child, (dict, list)):
                    stack.append((child, depth + 1))
        elif isinstance(current, list):
            for child in current:
                if isinstance(child, (dict, list)):
                    stack.append((child, depth + 1))
    return True


def _schema_type_name(raw_type: Any) -> str | None:
    candidates = raw_type if isinstance(raw_type, list) else [raw_type]
    for entry in candidates:
        if not isinstance(entry, str):
            continue
        tail = entry.rsplit("/", 1)[-1].rsplit(":", 1)[-1].strip()
        if tail in ALLOWED_SCHEMA_TYPES:
            return tail
    return None


class _JsonLdScriptExtractor(HTMLParser):
    """Collect raw text inside <script type="application/ld+json"> with hard CWE-400 caps."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.blocks: list[str] = []
        self._in_jsonld = False
        self._current: list[str] = []
        self._current_bytes = 0
        self._total_bytes = 0
        self._oversized = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() != "script" or len(self.blocks) >= MAX_JSONLD_BLOCKS:
            return
        script_type = next(
            (
                str(value or "").split(";", 1)[0].strip().lower()
                for name, value in attrs
                if name.lower() == "type"
            ),
            "",
        )
        if script_type == "application/ld+json":
            self._in_jsonld = True
            self._current = []
            self._current_bytes = 0
            self._oversized = False

    def handle_data(self, data: str) -> None:
        if not self._in_jsonld or self._oversized:
            return
        chunk_bytes = len(data.encode("utf-8"))
        if (
            self._current_bytes + chunk_bytes > MAX_JSONLD_BLOCK_BYTES
            or self._total_bytes + chunk_bytes > MAX_JSONLD_TOTAL_BYTES
        ):
            self._oversized = True
            self._current = []
            return
        self._current.append(data)
        self._current_bytes += chunk_bytes

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() != "script" or not self._in_jsonld:
            return
        self._in_jsonld = False
        if not self._oversized and self._current:
            raw = "".join(self._current).strip()
            if raw:
                self.blocks.append(raw)
                self._total_bytes += self._current_bytes
        self._current = []
        self._current_bytes = 0
        self._oversized = False


def _extract_merchant(node: dict[str, Any]) -> str | None:
    for key in ("merchant", "provider", "seller", "broker", "organization", "carrier"):
        entity = node.get(key)
        if isinstance(entity, dict):
            name = _clean_plain(entity.get("name"), 100)
            if name:
                return name
        elif isinstance(entity, str):
            name = _clean_plain(entity, 100)
            if name:
                return name
    reservation_for = node.get("reservationFor")
    if isinstance(reservation_for, dict):
        for nested in ("airline", "provider", "lodgingBusiness"):
            entity = reservation_for.get(nested)
            if isinstance(entity, dict):
                name = _clean_plain(entity.get("name"), 100)
                if name:
                    return name
        name = _clean_plain(reservation_for.get("name"), 100)
        if name:
            return name
    return None


def _parse_jsonld_price(
    raw_price: Any, explicit_currency: str | None
) -> tuple[Decimal | None, str | None]:
    if raw_price is None or isinstance(raw_price, bool):
        return None, None
    amount = parse_model_amount_value(raw_price, currency=explicit_currency)
    if amount is not None and explicit_currency:
        return amount, explicit_currency
    if not isinstance(raw_price, str) or not raw_price.strip():
        return None, None
    cleaned = normalize_clean_text(raw_price, limit=120)
    if not cleaned:
        return None, None
    quote_codes, has_bare_dollar, _has_yen, _has_krona = detect_quote_currencies(cleaned)
    effective_currency: str | None = explicit_currency
    if effective_currency:
        if quote_codes and effective_currency not in quote_codes:
            return None, None
    elif len(quote_codes) == 1:
        effective_currency = next(iter(quote_codes))
    elif has_bare_dollar and not quote_codes:
        effective_currency = "$"
    else:
        return None, None
    nums = extract_numeric_candidates_from_quote(cleaned, currency=effective_currency)
    if len(nums) == 1:
        return nums[0], effective_currency
    return None, None


def _extract_price(node: dict[str, Any]) -> tuple[str | None, str | None]:
    parent_currency = normalize_currency_code(node.get("priceCurrency") or node.get("currency"))
    # Check MonetaryAmount / PriceSpecification sub-objects first (Invoice.totalPaymentDue, etc.)
    for container_key in ("totalPaymentDue", "minimumPaymentDue", "priceSpecification"):
        sub = node.get(container_key)
        if isinstance(sub, dict):
            sub_currency = normalize_currency_code(sub.get("priceCurrency") or sub.get("currency"))
            currency_hint = sub_currency or parent_currency
            raw_sub_amount = sub.get("price") if sub.get("price") is not None else sub.get("value")
            amount, resolved_currency = _parse_jsonld_price(raw_sub_amount, currency_hint)
            if resolved_currency and amount is not None:
                formatted = format_canonical_decimal(amount, resolved_currency)
                if formatted is not None:
                    return formatted, resolved_currency
    raw_price = node.get("totalPrice") if node.get("totalPrice") is not None else node.get("price")
    amount, resolved_currency = _parse_jsonld_price(raw_price, parent_currency)
    if resolved_currency and amount is not None:
        formatted = format_canonical_decimal(amount, resolved_currency)
        if formatted is not None:
            return formatted, resolved_currency
    return None, None


def _parse_jsonld_quantity(raw_qty: Any) -> int | float | None:
    if isinstance(raw_qty, bool) or raw_qty is None:
        return None
    if isinstance(raw_qty, str):
        cleaned = raw_qty.strip()
        if not _QTY_STRING_RE.fullmatch(cleaned):
            return None
        parsed = float(cleaned)
    elif isinstance(raw_qty, (int, float)):
        parsed = float(raw_qty)
    else:
        return None
    if not math.isfinite(parsed) or not 0 < parsed <= 10_000:
        return None
    return int(parsed) if parsed.is_integer() else round(parsed, 3)


def _extract_line_items(node: dict[str, Any], default_currency: str | None) -> list[dict[str, Any]]:
    raw_offers = node.get("acceptedOffer") or node.get("orderedItem") or node.get("referencesOrder")
    if isinstance(raw_offers, dict):
        entries = [raw_offers]
    elif isinstance(raw_offers, list):
        entries = raw_offers
    else:
        return []
    items: list[dict[str, Any]] = []
    for entry in entries:
        if len(items) >= MAX_JSONLD_LINE_ITEMS or not isinstance(entry, dict):
            continue
        item_obj = entry.get("itemOffered") if isinstance(entry.get("itemOffered"), dict) else entry
        description = _clean_plain(
            item_obj.get("name") or entry.get("name") or entry.get("description"), 120
        )
        if not description:
            continue
        raw_qty = entry.get("eligibleQuantity")
        if isinstance(raw_qty, dict):
            raw_qty = raw_qty.get("value")
        if raw_qty is None:
            raw_qty = (
                entry.get("orderQuantity")
                if entry.get("orderQuantity") is not None
                else entry.get("quantity")
            )
        quantity = _parse_jsonld_quantity(raw_qty)
        item_curr = normalize_currency_code(entry.get("priceCurrency")) or default_currency
        item_dec, resolved_item_curr = _parse_jsonld_price(entry.get("price"), item_curr)
        amount_decimal = (
            format_canonical_decimal(item_dec, resolved_item_curr)
            if item_dec is not None and resolved_item_curr
            else None
        )
        items.append(
            {
                "description": description,
                "quantity": quantity,
                "amount_decimal": amount_decimal,
            }
        )
    return items


def _event(schema_type: str, node: dict[str, Any]) -> dict[str, str] | None:
    """The day this is about: when a parcel arrives, a flight leaves or a stay begins."""
    about = node.get("reservationFor")
    about = about if isinstance(about, dict) else {}
    if schema_type == "ParcelDelivery":
        kind, raw = "delivery", node.get("expectedArrivalUntil") or node.get("expectedArrivalFrom")
    elif schema_type == "FlightReservation":
        kind, raw = "event", about.get("departureTime")
    elif schema_type == "LodgingReservation":
        kind, raw = "event", node.get("checkinTime") or node.get("checkinDate")
    else:
        return None
    day = re.match(r"\d{4}-\d{2}-\d{2}", raw) if isinstance(raw, str) else None
    return {"kind": kind, "date": day[0]} if day else None


def _normalize_schema_entity(node: dict[str, Any]) -> dict[str, Any] | None:
    schema_type = _schema_type_name(node.get("@type"))
    if not schema_type:
        return None
    merchant_name = _extract_merchant(node)
    # Explicitly exclude trackingNumber / PII fields (billingAddress, underName, customer).
    order_number = _clean_plain(
        node.get("orderNumber") or node.get("confirmationNumber") or node.get("reservationId"),
        80,
    )
    order_date = _clean_date(
        node.get("orderDate")
        or node.get("paymentDueDate")
        or node.get("bookingTime")
        or node.get("checkinDate")
    )
    raw_status = (
        node.get("orderStatus") or node.get("paymentStatus") or node.get("reservationStatus")
    )
    order_status = (
        _clean_plain(raw_status.rsplit("/", 1)[-1], 60) if isinstance(raw_status, str) else None
    )
    total_price, price_currency = _extract_price(node)
    line_items = _extract_line_items(node, price_currency)
    if not any((merchant_name, order_number, total_price is not None, line_items)):
        return None

    quote_parts = [f"Schema.org {schema_type}"]
    if merchant_name:
        quote_parts.append(f"Merchant: {merchant_name}")
    if order_number:
        quote_parts.append(f"Order {order_number}")
    if total_price is not None and price_currency:
        quote_parts.append(f"Total: {price_currency} {total_price}")
    if order_status:
        quote_parts.append(f"Status: {order_status}")
    if order_date:
        quote_parts.append(f"Date: {order_date}")

    return {
        "schema_type": schema_type,
        "merchant_name": merchant_name,
        "order_number": order_number,
        "order_date": order_date,
        "order_status": order_status,
        "total_price": total_price,
        "price_currency": price_currency,
        "line_items": line_items,
        "raw_quote": " | ".join(quote_parts),
        "event": _event(schema_type, node),
    }


def _collect_schema_nodes(parsed: Any) -> list[dict[str, Any]]:
    items = parsed if isinstance(parsed, list) else [parsed]
    nodes: list[dict[str, Any]] = []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        graph = entry.get("@graph")
        if isinstance(graph, list):
            nodes.extend(node for node in graph if isinstance(node, dict))
        else:
            nodes.append(entry)
    return nodes


def extract_jsonld_from_html(markup: str) -> list[dict[str, Any]]:
    """Extract bounded, PII-stripped Schema.org receipt objects from raw HTML."""
    if not isinstance(markup, str) or len(markup) > MAX_HTML_PART_BYTES:
        return []
    if "ld+json" not in markup.lower():
        return []
    parser = _JsonLdScriptExtractor()
    try:
        parser.feed(markup)
        parser.close()
    except Exception:  # noqa: BLE001 - malformed HTML is ignored safely
        return []

    records: list[dict[str, Any]] = []
    for raw_block in parser.blocks:
        try:
            parsed = json.loads(raw_block)
        except (ValueError, RecursionError):
            continue
        if not _depth_within_limit(parsed):
            continue
        for node in _collect_schema_nodes(parsed):
            normalized = _normalize_schema_entity(node)
            if normalized is not None:
                records.append(normalized)
                if len(records) >= MAX_JSONLD_BLOCKS:
                    return records
    return records


def _part_charset(part: dict[str, Any]) -> str:
    headers = part.get("headers")
    if not isinstance(headers, list):
        return "utf-8"
    for header in headers:
        if (
            isinstance(header, dict)
            and str(header.get("name") or "").lower() == "content-type"
            and isinstance(header.get("value"), str)
        ):
            msg = Message()
            msg["content-type"] = header["value"][:512]
            charset = msg.get_content_charset() or "utf-8"
            try:
                codecs.lookup(charset)
                return charset
            except LookupError:
                return "utf-8"
    return "utf-8"


def _decode_html_part(part: dict[str, Any]) -> str:
    body = part.get("body")
    if not isinstance(body, dict):
        return ""
    data = body.get("data")
    if not isinstance(data, str) or not data or len(data) > (MAX_HTML_PART_BYTES * 4 // 3 + 8):
        return ""
    try:
        raw = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))
    except (binascii.Error, ValueError):
        return ""
    if len(raw) > MAX_HTML_PART_BYTES:
        return ""
    return raw.decode(_part_charset(part), errors="replace")


def extract_jsonld_from_payload(payload: Any) -> list[dict[str, Any]]:
    """Walk MIME parts of one Gmail payload and extract bounded Schema.org receipt records."""
    if not isinstance(payload, dict):
        return []
    found: list[dict[str, Any]] = []
    stack: list[tuple[Any, int]] = [(payload, 0)]
    visited = 0
    while stack and visited < _MAX_MIME_PARTS and len(found) < MAX_JSONLD_BLOCKS:
        part, depth = stack.pop()
        visited += 1
        if not isinstance(part, dict) or depth > _MAX_MIME_DEPTH:
            continue
        children = part.get("parts")
        if isinstance(children, list):
            stack.extend((child, depth + 1) for child in reversed(children[:_MAX_MIME_PARTS]))
            continue
        if part.get("filename"):
            continue
        if str(part.get("mimeType") or "").lower() == "text/html":
            markup = _decode_html_part(part)
            if markup:
                for entry in extract_jsonld_from_html(markup):
                    found.append(entry)
                    if len(found) >= MAX_JSONLD_BLOCKS:
                        break
    return found


def jsonld_evidence_text(records: list[dict[str, Any]]) -> str:
    """Render structured JSON-LD records into compact, quoteable plain text."""
    lines: list[str] = []
    for record in records:
        raw_quote = record.get("raw_quote")
        if isinstance(raw_quote, str) and raw_quote:
            lines.append(raw_quote)
        for item in record.get("line_items") or []:
            if not isinstance(item, dict):
                continue
            desc = item.get("description")
            if not isinstance(desc, str) or not desc:
                continue
            parts = [desc]
            if item.get("quantity") is not None:
                parts.append(f"qty {item['quantity']}")
            if item.get("amount_decimal"):
                parts.append(str(item["amount_decimal"]))
            lines.append(" - " + " | ".join(parts))
    return "\n".join(lines)


__all__ = [
    "ALLOWED_SCHEMA_TYPES",
    "MAX_HTML_PART_BYTES",
    "MAX_JSONLD_BLOCKS",
    "MAX_JSONLD_BLOCK_BYTES",
    "MAX_JSONLD_DEPTH",
    "MAX_JSONLD_LINE_ITEMS",
    "MAX_JSONLD_TOTAL_BYTES",
    "extract_jsonld_from_html",
    "extract_jsonld_from_payload",
    "jsonld_evidence_text",
]
