"""Import-safe receipt, invoice, deduplication, timezone & security header gene.

A pure bacterial gene: no network calls, no database access, no persistence,
and no secrets. All parsing, deduplication, currency-separated Decimal math,
owner-timezone formatting, and SPF/DKIM/DMARC header analysis run in-RAM on
ephemeral Gmail REST payloads and are discarded after the turn.
"""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Collection, Mapping, Sequence
from datetime import UTC, datetime
from decimal import Decimal, InvalidOperation
from email.utils import parseaddr
from itertools import combinations
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from hushh_mcp.services.email_authentication_results import (
    GMAIL_TRUSTED_AUTHSERV_IDS,
    GMAIL_TRUSTED_RECEIVER_SUFFIXES,
    count_trusted_tls_hops,
    dkim_alignment,
    read_auth_details,
    topmost_header,
)
from hushh_mcp.services.mail_receipt_forms import ordered_total

# ---------------------------------------------------------------------------
# Timezone formatting
# ---------------------------------------------------------------------------

_TZ_SHORT_NAMES: dict[str, str] = {
    "Asia/Kolkata": "IST",
    "Asia/Calcutta": "IST",
    "UTC": "UTC",
    "Etc/UTC": "UTC",
}


def resolve_owner_zone(timezone_name: str | None) -> tuple[ZoneInfo, str]:
    """Return a valid ZoneInfo and canonical zone name, falling back to UTC."""
    raw = str(timezone_name or "").strip()
    if raw:
        try:
            return ZoneInfo(raw), raw
        except (ZoneInfoNotFoundError, ValueError):
            pass
    return ZoneInfo("UTC"), "UTC"


def format_local_timestamp(
    value: datetime | str | None,
    timezone_name: str | None = "UTC",
) -> tuple[str | None, str | None, str | None]:
    """Convert a UTC/aware datetime or ISO string into owner-local strings.

    Returns ``(iso_local, display_local, date_iso_local)`` where:
    - ``iso_local``: ISO-8601 string with local offset (e.g. ``2026-11-22T22:31:00+05:30``)
    - ``display_local``: clean human timestamp (e.g. ``Nov 22, 2026, 22:31 IST``)
    - ``date_iso_local``: ``YYYY-MM-DD`` in owner's local calendar
    """
    if value is None:
        return None, None, None
    dt: datetime | None = None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, str) and value.strip():
        try:
            dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return value, value, None
    if dt is None:
        return None, None, None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    zone, zone_name = resolve_owner_zone(timezone_name)
    local_dt = dt.astimezone(zone)
    tz_abbr = _TZ_SHORT_NAMES.get(zone_name) or local_dt.tzname() or zone_name
    display = f"{local_dt:%b} {local_dt.day}, {local_dt:%Y}, {local_dt:%H:%M} {tz_abbr}"
    return local_dt.isoformat(), display, local_dt.date().isoformat()


# ---------------------------------------------------------------------------
# Duplicate delivery collapsing (fixes repeated mailing-list/alias deliveries)
# ---------------------------------------------------------------------------

_WHITESPACE_RE = re.compile(r"\s+")
_SUBJECT_PREFIX_RE = re.compile(r"^(?:(?:re|fwd|fw)\s*:\s*)+", re.IGNORECASE)


def _norm_key_text(value: Any) -> str:
    return _WHITESPACE_RE.sub(" ", str(value or "").strip().lower())


def collapse_duplicate_deliveries(
    items: Sequence[Mapping[str, Any]],
) -> tuple[list[int], int]:
    """Return surviving indices after collapsing identical alias/list deliveries.

    Two distinct Gmail messages (even with different ``threadId``s) delivered by
    the same sender with the exact same normalized subject within the same
    minute are collapsed to the first (newest/highest-ranked) occurrence.
    """
    seen: set[tuple[str, str, str, str]] = set()
    kept_indices: list[int] = []
    collapsed = 0
    for idx, item in enumerate(items):
        sender = _norm_key_text(item.get("sender_email") or item.get("sender"))
        subject = _norm_key_text(item.get("subject"))
        snippet = _norm_key_text(item.get("snippet"))[:120]
        received = str(item.get("received_at") or "").strip()
        # Minute-level bucket + normalized snippet catches identical mailing-list copies
        # delivered within seconds of each other while preserving distinct people sharing a
        # generic subject (e.g., "I want to connect") and distinct same-minute charges/alerts.
        minute_bucket = received[:16] if len(received) >= 16 else received
        dedup_key = (sender, subject, minute_bucket, snippet)
        if sender and subject and minute_bucket and dedup_key in seen:
            collapsed += 1
            continue
        if sender and subject and minute_bucket:
            seen.add(dedup_key)
        kept_indices.append(idx)
    return kept_indices, collapsed


# ---------------------------------------------------------------------------
# Receipt, invoice, refund & inward-remittance structured extraction
# ---------------------------------------------------------------------------

_CURRENCY_SYMBOL_MAP: dict[str, str] = {
    "$": "USD",
    "us$": "USD",
    "usd": "USD",
    "₹": "INR",
    "rs": "INR",
    "rs.": "INR",
    "inr": "INR",
    "€": "EUR",
    "eur": "EUR",
    "£": "GBP",
    "gbp": "GBP",
    "aed": "AED",
    "sgd": "SGD",
    "s$": "SGD",
    "cad": "CAD",
    "c$": "CAD",
    "aud": "AUD",
    "a$": "AUD",
    "¥": "JPY",
    "jpy": "JPY",
}

_AMOUNT_PREFIX_RE = re.compile(
    r"(?<![A-Za-z0-9])"
    r"(?P<cur>US\$|S\$|C\$|A\$|USD|INR|EUR|GBP|AED|SGD|CAD|AUD|JPY|Rs\.?|\$|₹|€|£|¥)"
    r"\s*(?P<num>\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)"
    r"(?:\s*(?P<cur_after>USD|INR|EUR|GBP|AED|SGD|CAD|AUD|JPY)\b)?",
    re.IGNORECASE,
)

_AMOUNT_SUFFIX_RE = re.compile(
    r"(?<![A-Za-z0-9.])"
    r"(?P<num>\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)"
    r"\s*(?P<cur>USD|INR|EUR|GBP|AED|SGD|CAD|AUD|JPY)\b",
    re.IGNORECASE,
)

_TOTAL_LABEL_RE = re.compile(
    r"(?:grand\s+total|total\s+paid|amount\s+paid|total\s+amount|total\s+due|amount\s+due|"
    r"balance\s+due|net\s+payable|you\s+paid|charged|amount\s+refunded|refund\s+amount|refunded|subtotal|total)"
    r"[\s:=#-]{0,8}"
    r"(?P<cur>US\$|S\$|C\$|A\$|USD|INR|EUR|GBP|AED|SGD|CAD|AUD|JPY|Rs\.?|\$|₹|€|£|¥)?\s*"
    r"(?P<num>\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)"
    r"(?:\s*(?P<cur_after>USD|INR|EUR|GBP|AED|SGD|CAD|AUD|JPY)\b)?",
    re.IGNORECASE,
)

_REFUND_AMOUNT_LABEL_RE = re.compile(
    r"(?:amount\s+refunded|refund\s+amount|total\s+refunded|refunded|refund\s+of|refund)"
    r"[\s:=#-]{0,8}"
    r"(?P<cur>US\$|S\$|C\$|A\$|USD|INR|EUR|GBP|AED|SGD|CAD|AUD|JPY|Rs\.?|\$|₹|€|£|¥)\s*"
    r"(?P<num>\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)"
    r"(?:\s*(?P<cur_after>USD|INR|EUR|GBP|AED|SGD|CAD|AUD|JPY)\b)?",
    re.IGNORECASE,
)

_TAX_RE = re.compile(
    r"\b(?:gst|igst|cgst|sgst|vat|sales\s+tax|tax)\b[\s:=#-]{0,12}"
    r"(?P<cur>US\$|USD|INR|EUR|GBP|AED|Rs\.?|\$|₹|€|£)?\s*"
    r"(?P<num>\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?)",
    re.IGNORECASE,
)

_REF_ID_RE = re.compile(
    r"\b(?:receipt|refund|invoice|order|transaction|txn|booking|pnr|reference|ref|bill)"
    r"(?:\s*(?:id|no|num|number))?"
    r"\s*(?:#|:|no\.?|\s)\s*"
    r"(?P<val>[A-Z0-9][A-Z0-9/_-]{3,32})\b",
    re.IGNORECASE,
)

_ORDER_ID_RE = re.compile(
    r"\border\s*(?:(?:id|number|num|no)\b\.?)?[\s:#]*"
    r"(?P<val>(?=[A-Z-]*\d)[A-Z0-9][A-Z0-9-]{5,40})\b",
    re.IGNORECASE,
)

_CARD_LAST4_RE = re.compile(
    r"\b(?:card\s+ending\s+in|ending\s+in|visa|mastercard|amex|rupay|card)\s*(?:x+|\*+|•+)?\s*(\d{4})\b",
    re.IGNORECASE,
)
_UPI_RE = re.compile(r"\b(?:upi|gpay|google\s+pay|phonepe|paytm|bhim)\b", re.IGNORECASE)

_DUE_DATE_RE = re.compile(
    r"\b(?:due\s+(?:date|by|on)|pay\s+by|payment\s+due(?:\s+on|\s+by)?)\s*[:\-]?\s*"
    r"([A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}/\d{2,4})",
    re.IGNORECASE,
)

_REFUND_RE = re.compile(
    r"\b(refund(?:ed)?|credit\s+note|cashback\s+credited|reversal|chargeback\s+credit)\b",
    re.IGNORECASE,
)
_REFUND_ACTIVE_RE = re.compile(
    r"\b(refunded|refund\s+(?:issued|processed|confirmed|confirmation|receipt|from|for|of|amount|completed|sent)|"
    r"amount\s+refunded|your\s+refund|credit\s+note|cashback\s+credited|chargeback\s+credit)\b",
    re.IGNORECASE,
)
_REFUND_POLICY_BOILERPLATE_RE = re.compile(
    r"\b(refund\s+policy|non[\s-]*refundable|no\s+refunds?|request\s+a\s+refund|eligible\s+for\s+a\s+refund)\b",
    re.IGNORECASE,
)
# "If you paid more than $600 in interest": a limit someone wrote about, not an amount paid.
_THRESHOLD_AMOUNT_RE = re.compile(
    r"\b(?:more\s+than|less\s+than|over|under|at\s+least|up\s+to)\s+(?:US)?[$₹€£]\s*\d[\d,]*(?:\.\d+)?",
    re.IGNORECASE,
)
# Paying off a card is not a purchase: what the card bought is already counted.
# "Payment to City of Austin with credit card" is a purchase, so the card must be who was paid.
_CARD_PAYMENT_RE = re.compile(
    r"\bpayment\s+to\s+(?:(?!\b(?:with|using|by|via|from|on|through)\b)[^.\n]){0,40}\bcredit\s+card\b|"
    r"\b(?:applied|posted)\s+to\s+your\s+[^.\n]{0,40}\bcredit\s+card\s+account\b",
    re.IGNORECASE,
)
_CARD_ISSUER_PAYMENT_RE = re.compile(
    r"\bpayment\b[^\n]{0,80}\b(?:applied|posted)\s+to\s+your\s+account\b", re.IGNORECASE
)
_INWARD_CREDIT_RE = re.compile(
    r"\b(inward\s+remittance|credited\s+to\s+(?:your\s+)?account|payout\s+(?:sent|received|credited)|"
    r"salary\s+credited|payment\s+received\s+from|direct\s+deposit|wire\s+received|"
    r"in\s+favour\s+of|received\s+into\s+your\s+account)\b",
    re.IGNORECASE,
)
_PENDING_INVOICE_RE = re.compile(
    r"\b(unpaid|payment\s+due|amount\s+due|balance\s+due|past\s+due|overdue|"
    r"invoice\s+due|pay\s+now|pending\s+(?:payment|invoice)|action\s+required.*pay|"
    r"payment\s+failed|failed\s+payment|awaiting\s+payment)\b",
    re.IGNORECASE,
)
_PAID_CONFIRM_RE = re.compile(
    r"\b(paid|payment\s+successful|payment\s+confirmed|receipt\s+(?:#|for|from)|"
    r"thank\s+you\s+for\s+your\s+(?:payment|order|purchase)|order\s+confirmed|"
    r"charged|debited|transaction\s+successful|invoice\s+paid)\b",
    re.IGNORECASE,
)
_STATEMENT_RE = re.compile(
    r"\b(monthly\s+statement|account\s+statement|billing\s+summary|card\s+statement|e-?statement)\b",
    re.IGNORECASE,
)
_FINANCIAL_SIGNAL_RE = re.compile(
    r"\b(receipt|invoice|bill|payment|paid|refund|order|purchase|charge[ds]?|debited|"
    r"credited|remittance|subscription|renewal|booking|ticket|statement|gst|tax|"
    r"amount\s+due|total|transaction|emi|upi|card\s+ending)\b",
    re.IGNORECASE,
)
_NOISE_PROMO_RE = re.compile(
    r"\b(unsubscribe|black\s+friday|%\s*off|flat\s+\d+%|job\s+alert|cibil\s+report|"
    r"share\s+your\s+.*feedback|newsletter|webinar|invitation\s+to\s+connect|"
    r"\[application\]|chief\s+product\s+officer)\b",
    re.IGNORECASE,
)

_CATEGORY_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "travel",
        (
            "uber",
            "ola",
            "lyft",
            "indigo",
            "air india",
            "vistara",
            "makemytrip",
            "airbnb",
            "hotel",
            "flight",
            "irctc",
            "booking.com",
            "expedia",
            "delta",
            "united",
            "emirates",
        ),
    ),
    (
        "food",
        (
            "swiggy",
            "zomato",
            "ubereats",
            "doordash",
            "blinkit",
            "zepto",
            "instamart",
            "starbucks",
            "dominos",
            "mcdonald",
            "restaurant",
            "cafe",
            "dining",
        ),
    ),
    (
        "shopping",
        (
            "amazon",
            "flipkart",
            "myntra",
            "nykaa",
            "apple store",
            "walmart",
            "target",
            "best buy",
            "nike",
            "ikea",
            "ajio",
            "meesho",
            "shopify",
        ),
    ),
    (
        "software",
        (
            "hushh",
            "openai",
            "anthropic",
            "google cloud",
            "google workspace",
            "aws",
            "github",
            "vercel",
            "stripe",
            "figma",
            "notion",
            "slack",
            "zoom",
            "netflix",
            "spotify",
            "youtube",
            "adobe",
            "microsoft",
            "apple.com",
            "icloud",
            "cursor",
            "netlify",
            "cloudflare",
        ),
    ),
    (
        "utilities",
        (
            "electricity",
            "bescom",
            "airtel",
            "jio",
            "vodafone",
            "vi ",
            "act fibernet",
            "broadband",
            "internet",
            "gas",
            "water",
            "mobile recharge",
            "postpaid",
            "insurance",
            "state farm",
            "lic",
        ),
    ),
    (
        "health",
        (
            "pharmacy",
            "apollo",
            "1mg",
            "pharmeasy",
            "hospital",
            "clinic",
            "doctor",
            "lab",
            "diagnostics",
            "practo",
            "health",
            "medical",
        ),
    ),
    (
        "finance",
        (
            "bank",
            "hdfc",
            "icici",
            "sbi",
            "axis",
            "kotak",
            "amex",
            "citibank",
            "chase",
            "paypal",
            "razorpay",
            "cashfree",
            "zerodha",
            "groww",
            "mutual fund",
            "emi",
            "loan",
        ),
    ),
)

_BAD_REF_WORDS = frozenset(
    {
        "YOUR",
        "THE",
        "FOR",
        "FROM",
        "WITH",
        "THAT",
        "THIS",
        "DATE",
        "PAID",
        "TOTAL",
        "RECEIPT",
        "INVOICE",
        "ORDER",
        "SUMMARY",
        "DETAILS",
        "CONFIRMATION",
        "NOTIFICATION",
        "PAYMENT",
        "PENDING",
        "STATUS",
        "HERE",
        "BELOW",
        "ATTACHED",
    }
)


def _normalize_currency(raw: str | None) -> str | None:
    if not raw:
        return None
    return _CURRENCY_SYMBOL_MAP.get(raw.strip().lower())


def _parse_decimal(raw: str) -> Decimal | None:
    cleaned = raw.replace(",", "").strip()
    try:
        val = Decimal(cleaned)
    except (InvalidOperation, ValueError):
        return None
    if not val.is_finite() or val < Decimal("0") or val > Decimal("1000000000"):
        return None
    return val.quantize(Decimal("0.01"))


# A total is checked against the amounts printed beside it: this many at most, so the check stays exact and small.
_MAX_COMPONENT_AMOUNTS = 12
_MAX_COMPONENTS_IN_A_SUM = 4
_MAX_AMOUNT_CANDIDATES = 6


def _money_amounts(text: str) -> list[tuple[Decimal, str]]:
    """Every currency-stated amount printed in the text, each occurrence once."""
    found: list[tuple[int, int, Decimal, str]] = []
    for match in _AMOUNT_PREFIX_RE.finditer(text):
        cur = _normalize_currency(match.group("cur_after") or match.group("cur"))
        amt = _parse_decimal(match.group("num"))
        if cur and amt is not None and amt > Decimal("0"):
            found.append((match.start(), match.end(), amt, cur))
    for match in _AMOUNT_SUFFIX_RE.finditer(text):
        # "$10.00 USD" is one amount, already found by the prefix pattern.
        if any(start <= match.start() < end for start, end, _, _ in found):
            continue
        cur = _normalize_currency(match.group("cur"))
        amt = _parse_decimal(match.group("num"))
        if cur and amt is not None and amt > Decimal("0"):
            found.append((match.start(), match.end(), amt, cur))
    found.sort(key=lambda item: item[0])
    return [(amt, cur) for _, _, amt, cur in found]


# What stands before an amount that was taken off: "-$2.47", "Discount: $4.99".
_TAKEN_OFF_RE = re.compile(
    r"(?:[-\u2212]|\b(?:discounts?|coupons?|promo(?:tion)?s?|savings)\b[\s:]*)\s*$", re.IGNORECASE
)


def _total_after_discount(
    text: str, labelled: Mapping[tuple[str, Decimal], str]
) -> tuple[str, Decimal] | None:
    """The stated total that is exactly the stated subtotal less a printed discount, or a later
    stated total that adds a tip or tax to it."""
    # ponytail: one discount, right before the total. Add the other lines up when an email needs it.
    taken_off = {
        (_normalize_currency(match["cur"]), _parse_decimal(match["num"]))
        for match in _AMOUNT_PREFIX_RE.finditer(text)
        if _TAKEN_OFF_RE.search(text[max(0, match.start() - 30) : match.start()])
    }
    found = {
        (cur, total)
        for (cur, subtotal), quote in labelled.items()
        if quote.casefold().startswith("subtotal")
        for total_cur, total in labelled
        if total_cur == cur and total < subtotal and (cur, subtotal - total) in taken_off
    }
    if len(found) != 1:
        return None
    cur, total = found.pop()
    stated = [total]
    # Only what is printed below the total was added to it. A list price above it was not.
    for block in re.split("(?=subtotal)", text, flags=re.IGNORECASE)[1:]:
        labels = [
            (match.end(), _parse_decimal(match["num"]))
            for match in _TOTAL_LABEL_RE.finditer(block)
            if _normalize_currency(match["cur"] or match["cur_after"]) == cur
        ]
        end = next((at for at, amount in labels if amount == total), len(block))
        added = [amount for amount, added_cur in _money_amounts(block[end:]) if added_cur == cur]
        stated += [
            amount
            for at, amount in labels
            if at > end
            and amount is not None
            and _is_sum_of(amount, [total, *(part for part in added if part < amount)])
        ]
    return cur, max(stated)


def _is_sum_of(target: Decimal, parts: Sequence[Decimal]) -> bool:
    """Exact: whether two or more of the printed amounts add up to the target."""
    pool = sorted(parts, reverse=True)[:_MAX_COMPONENT_AMOUNTS]
    for size in range(2, _MAX_COMPONENTS_IN_A_SUM + 1):
        for chosen in combinations(pool, size):
            if sum(chosen, Decimal("0")) == target:
                return True
    return False


def _amount_evidence(text: str, *, prefer_refund: bool = False) -> dict[str, Any]:
    """The amount this email states as what was paid or is payable, and how that was established.

    Every stated total is a candidate. One distinct amount is taken as stated. When several differ
    (a subtotal printed above the final total, for instance), the final total is the one that the
    other printed amounts add up to, checked in exact decimals; the largest such amount wins because
    a total contains the subtotal. If no candidate is explained, no amount is claimed and the
    candidates are returned so they can be shown or asked about. Nothing here names a merchant,
    a language or a particular label.
    """
    if prefer_refund:
        refund_labelled: dict[tuple[str, Decimal], str] = {}
        for match in _REFUND_AMOUNT_LABEL_RE.finditer(text):
            cur = _normalize_currency(match.group("cur") or match.group("cur_after"))
            if not cur:
                continue
            amt = _parse_decimal(match.group("num"))
            if amt is not None and amt > Decimal("0"):
                refund_labelled.setdefault((cur, amt), match.group(0).strip()[:80])
        if len(refund_labelled) == 1:
            (cur, amt), quote = next(iter(refund_labelled.items()))
            return {
                "amount": amt,
                "currency": cur,
                "quote": quote,
                "basis": "single",
                "candidates": [{"amount": str(amt), "currency": cur, "quote": quote}],
            }

    labelled: dict[tuple[str, Decimal], str] = {}
    for match in _TOTAL_LABEL_RE.finditer(text):
        cur = _normalize_currency(match.group("cur") or match.group("cur_after"))
        if not cur:
            continue
        amt = _parse_decimal(match.group("num"))
        if amt is not None and amt > Decimal("0"):
            labelled.setdefault((cur, amt), match.group(0).strip()[:80])

    if not labelled:
        # No stated total: the first printed amount, exactly as before, and said to be unlabelled.
        amounts = _money_amounts(text)
        if not amounts:
            return {
                "amount": None,
                "currency": None,
                "quote": None,
                "basis": None,
                "candidates": [],
            }
        amt, cur = amounts[0]
        quote = None
        for pattern in (_AMOUNT_PREFIX_RE, _AMOUNT_SUFFIX_RE):
            for match in pattern.finditer(text):
                found = _parse_decimal(match.group("num"))
                found_cur = _normalize_currency(
                    match.groupdict().get("cur_after") or match.group("cur")
                )
                if found == amt and found_cur == cur:
                    quote = match.group(0).strip()[:80]
                    break
            if quote:
                break
        return {
            "amount": amt,
            "currency": cur,
            "quote": quote,
            "basis": "unlabelled",
            "candidates": [],
        }

    candidates = [
        {"amount": str(amt), "currency": cur, "quote": quote}
        for (cur, amt), quote in labelled.items()
    ][:_MAX_AMOUNT_CANDIDATES]
    if len(labelled) == 1:
        (cur, amt), quote = next(iter(labelled.items()))
        return {
            "amount": amt,
            "currency": cur,
            "quote": quote,
            "basis": "single",
            "candidates": candidates,
        }

    if discounted := _total_after_discount(text, labelled):
        cur, amt = discounted
        return {
            "amount": amt,
            "currency": cur,
            "quote": labelled[discounted],
            "basis": "sum_verified",
            "candidates": candidates,
        }

    printed = _money_amounts(text)
    verified = [
        (amt, cur, quote)
        for (cur, amt), quote in labelled.items()
        if _is_sum_of(
            amt, [value for value, value_cur in printed if value_cur == cur and value < amt]
        )
    ]
    if verified:
        amt, cur, quote = max(verified, key=lambda item: item[0])
        return {
            "amount": amt,
            "currency": cur,
            "quote": quote,
            "basis": "sum_verified",
            "candidates": candidates,
        }
    return {
        "amount": None,
        "currency": None,
        "quote": None,
        "basis": "ambiguous",
        "candidates": candidates,
    }


def _extract_primary_amount(text: str) -> tuple[Decimal | None, str | None, str | None]:
    """Extract the verified (amount, currency, quote) from email text, or none when it is unclear."""
    evidence = _amount_evidence(text)
    return evidence["amount"], evidence["currency"], evidence["quote"]


def _infer_merchant(sender: str, subject: str) -> str:
    cleaned_sender = re.sub(r"\s*<[^>]+>", "", str(sender or "")).strip().strip("\"'")
    if cleaned_sender and "@" in cleaned_sender:
        domain = cleaned_sender.split("@", 1)[-1].split(">")[0].strip().lower()
        parts = [
            p
            for p in domain.split(".")
            if p
            not in {
                "mail",
                "email",
                "noreply",
                "no-reply",
                "billing",
                "receipts",
                "support",
                "info",
                "notifications",
                "com",
                "co",
                "in",
                "org",
                "net",
                "io",
            }
        ]
        if parts:
            return parts[0] if "." in parts[0] else domain
    if cleaned_sender and cleaned_sender.lower() not in {
        "noreply",
        "no-reply",
        "billing",
        "receipts",
        "support",
        "notifications",
    }:
        return cleaned_sender[:80]
    sub = _SUBJECT_PREFIX_RE.sub("", str(subject or "")).strip()
    return sub[:60] or "Unknown merchant"


def _infer_category(merchant: str, subject: str, snippet: str) -> str:
    haystack = f"{merchant} {subject} {snippet}".lower()
    for category, keywords in _CATEGORY_KEYWORDS:
        if any(kw in haystack for kw in keywords):
            return category
    return "other"


def _extract_reference_id(text: str) -> str | None:
    for match in _REF_ID_RE.finditer(text):
        candidate = match.group("val").strip(".,;:()[]{}")
        if len(candidate) < 4 or candidate.upper() in _BAD_REF_WORDS:
            continue
        if not any(ch.isdigit() for ch in candidate):
            continue
        return candidate[:40]
    # Also catch `#1950-0550` style Stripe/Hushh receipt numbers directly
    hash_match = re.search(r"#([0-9]{3,6}-[0-9]{3,6})\b", text)
    if hash_match:
        return hash_match.group(1)
    return None


def _extract_payment_method(text: str) -> str | None:
    card = _CARD_LAST4_RE.search(text)
    if card:
        return f"Card ending in {card.group(1)}"
    upi = _UPI_RE.search(text)
    if upi:
        return upi.group(0).upper() if len(upi.group(0)) <= 4 else upi.group(0).title()
    return None


def _has_parseable_attachment(attachments: Sequence[Any]) -> bool:
    for att in attachments:
        if isinstance(att, Mapping):
            name = str(att.get("filename") or "").lower()
            mime = str(att.get("mime_type") or "").lower()
        else:
            name = str(att or "").lower()
            mime = ""
        if name.endswith((".pdf", ".csv")) or mime in {
            "application/pdf",
            "text/csv",
            "application/csv",
        }:
            return True
    return False


def extract_receipt_record(
    item: Mapping[str, Any],
    *,
    ordinal: int,
    timezone_name: str = "UTC",
) -> dict[str, Any] | None:
    """Classify and extract a structured receipt/invoice record from one email.

    Returns ``None`` if the email is clearly promotional/non-financial noise.
    """
    subject = str(item.get("subject") or "")
    sender = str(item.get("sender") or "")
    snippet = str(item.get("snippet") or "")
    body = str(item.get("body") or "")
    attachments = list(item.get("attachments") or [])
    combined = "\n".join(part for part in (subject, snippet, body[:6000]) if part)
    header_plus_snippet = f"{subject}\n{snippet}"

    has_financial = bool(_FINANCIAL_SIGNAL_RE.search(combined))
    amount_evidence = _amount_evidence(_THRESHOLD_AMOUNT_RE.sub("", combined))
    amount, currency, amount_quote = (
        amount_evidence["amount"],
        amount_evidence["currency"],
        amount_evidence["quote"],
    )
    # Several orders in one email each have their own total, so no single one is the amount.
    ordered = None if item.get("body_truncated") else ordered_total(subject, body)
    # The Receipts page keeps "$" as printed. The totals here are grouped by currency code.
    ordered_currency = (_normalize_currency(ordered[1]) or ordered[1]) if ordered else None
    if ordered and (ordered[0], ordered_currency) != (amount, currency):
        amount, currency, amount_quote = ordered[0], ordered_currency, None
        amount_evidence = {"basis": "sum_verified", "candidates": []}
    has_pdf_csv = _has_parseable_attachment(attachments)

    if not has_financial and amount is None:
        return None
    if _NOISE_PROMO_RE.search(header_plus_snippet) and amount is None and not has_pdf_csv:
        return None

    # Classify kind accurately — inward credits & refunds must NEVER inflate spend!
    cleaned_for_refund = _REFUND_POLICY_BOILERPLATE_RE.sub("", combined)
    cleaned_header_for_refund = _REFUND_POLICY_BOILERPLATE_RE.sub("", header_plus_snippet)
    is_paid = bool(_PAID_CONFIRM_RE.search(combined))
    is_inward = bool(_INWARD_CREDIT_RE.search(combined))
    has_active_refund = bool(_REFUND_ACTIVE_RE.search(cleaned_header_for_refund)) or (
        bool(_REFUND_ACTIVE_RE.search(cleaned_for_refund[:600]))
    )
    is_refund = has_active_refund or (
        bool(_REFUND_RE.search(cleaned_header_for_refund)) and not is_paid
    )
    is_pending = bool(_PENDING_INVOICE_RE.search(combined))
    is_statement = bool(_STATEMENT_RE.search(header_plus_snippet))

    is_card_payment = bool(_CARD_PAYMENT_RE.search(header_plus_snippet)) or (
        bool(re.search(r"\bcard\b", sender, re.IGNORECASE))
        and bool(_CARD_ISSUER_PAYMENT_RE.search(header_plus_snippet))
    )

    if is_refund:
        kind = "refund"
    elif is_card_payment:
        kind = "card_payment"
    elif is_inward:
        kind = "inward_credit"
    elif is_pending and not is_paid:
        kind = "pending_invoice"
    elif is_statement and not is_paid:
        kind = "statement"
    elif is_paid or ordered:
        kind = "paid_receipt"
    else:
        # An amount alone is not a payment: without a confirmation the email is an update.
        kind = "order_update"

    if kind == "refund" and (amount is None or amount_evidence["basis"] == "ambiguous"):
        refund_evidence = _amount_evidence(combined, prefer_refund=True)
        if refund_evidence["amount"] is not None:
            amount_evidence = refund_evidence
            amount, currency, amount_quote = (
                amount_evidence["amount"],
                amount_evidence["currency"],
                amount_evidence["quote"],
            )

    tax_amount: Decimal | None = None
    tax_currency: str | None = None
    tax_match = _TAX_RE.search(combined)
    if tax_match:
        parsed_tax = _parse_decimal(tax_match.group("num"))
        if parsed_tax is not None and parsed_tax > Decimal("0"):
            tax_amount = parsed_tax
            tax_currency = _normalize_currency(tax_match.group("cur")) or currency

    due_match = _DUE_DATE_RE.search(combined)
    due_date = due_match.group(1).strip() if due_match else None

    merchant = _infer_merchant(sender, subject)
    category = _infer_category(merchant, subject, snippet)
    ref_id = _extract_reference_id(combined)
    # A snippet can cut an order number short, so it is read only when there is no body.
    order_ids = (
        {number for _, number in ordered[2]}
        if ordered
        else {
            match["val"].casefold()
            for match in _ORDER_ID_RE.finditer(f"{subject}\n{body or snippet}")
        }
    )
    payment_method = _extract_payment_method(combined)

    iso_local, display_local, date_local = format_local_timestamp(
        item.get("received_at"), timezone_name
    )

    needs_body_hydration = not body and (
        amount is None
        or ref_id is None
        or kind in {"refund", "pending_invoice", "order_update"}
        or (is_pending and is_paid)
    )
    unresolved_attachment = amount is None and has_pdf_csv

    record: dict[str, Any] = {
        "source_ref": f"mail:{ordinal}",
        "ordinal": ordinal,
        "kind": kind,
        "merchant": merchant,
        "sender": sender,
        "subject": subject,
        "snippet": snippet[:240] if snippet else None,
        "category": category,
        "received_at": iso_local or item.get("received_at"),
        "received_at_local": display_local or item.get("received_at_local"),
        "date_local": date_local,
        "month_local": date_local[:7] if date_local else None,
        "amount": str(amount) if amount is not None else None,
        "currency": currency,
        "amount_quote": amount_quote,
        "amount_basis": amount_evidence["basis"],
        "amount_candidates": amount_evidence["candidates"]
        if amount_evidence["basis"] == "ambiguous"
        else [],
        "reference_id": ref_id,
        # For aggregate_receipt_scan only, which leaves both out of what it returns.
        "order_ids": sorted(order_ids),
        "is_order_email": bool(ordered),
        "payment_method": payment_method,
        "due_date": due_date,
        "tax_amount": str(tax_amount) if tax_amount is not None else None,
        "tax_currency": tax_currency,
        "attachments": attachments,
        "needs_body_hydration": needs_body_hydration,
        "unresolved_attachment": unresolved_attachment,
    }
    return record


def aggregate_receipt_scan(
    records: Sequence[Mapping[str, Any]],
) -> dict[str, Any]:
    """Deterministically deduplicate transactions and compute multi-currency totals."""
    dedup_seen: dict[tuple[str, str, str, str], str] = {}
    unique_records: list[dict[str, Any]] = []
    duplicates: list[dict[str, Any]] = []
    # Every order that an "Ordered" email already counts, whichever email came first.
    counted_orders = {
        order: str(rec.get("source_ref") or "")
        for rec in records
        if rec.get("is_order_email") and rec.get("kind") == "paid_receipt"
        for order in rec["order_ids"]
    }

    for rec in records:
        item = dict(rec)
        order_ids = item.pop("order_ids", None)
        is_order_email = item.pop("is_order_email", False)
        amt = item.get("amount")
        cur = item.get("currency")
        merchant_key = _norm_key_text(item.get("merchant"))
        ref_id = _norm_key_text(item.get("reference_id"))
        day = str(item.get("date_local") or "")
        kind = str(item.get("kind") or "")
        # Deduplicate exact same transaction (same ref_id + amount + currency + kind,
        # OR same merchant + amount + currency + kind + exact same day when subject matches).
        tx_key: tuple[str, str, str, str] | None = None
        if amt and cur and ref_id:
            tx_key = (kind, cur, str(amt), f"ref:{ref_id}")
        elif amt and cur and merchant_key and day:
            subj_norm = _SUBJECT_PREFIX_RE.sub("", _norm_key_text(item.get("subject")))
            tx_key = (kind, cur, str(amt), f"{merchant_key}|{day}|{subj_norm[:60]}")

        duplicate_of = dedup_seen.get(tx_key) if tx_key else None
        if amt and kind == "paid_receipt" and not is_order_email:
            # A receipt that also names an order not counted yet stays.
            own_orders = order_ids or [ref_id]
            if all(order in counted_orders for order in own_orders):
                duplicate_of = counted_orders[own_orders[0]]

        if duplicate_of is not None:
            duplicates.append(
                {
                    "source_ref": item.get("source_ref"),
                    "duplicate_of": duplicate_of,
                    "merchant": item.get("merchant"),
                    "subject": item.get("subject"),
                    "received_at": item.get("received_at"),
                    "received_at_local": item.get("received_at_local"),
                    "amount": amt,
                    "currency": cur,
                    "reference_id": item.get("reference_id"),
                }
            )
            continue
        if tx_key:
            dedup_seen[tx_key] = str(item.get("source_ref") or "")
        unique_records.append(item)

    totals_by_currency: dict[str, dict[str, Any]] = {}
    merchant_spend: dict[tuple[str, str], Decimal] = defaultdict(lambda: Decimal("0.00"))
    merchant_counts: dict[tuple[str, str], int] = defaultdict(int)
    month_spend: dict[tuple[str, str], Decimal] = defaultdict(lambda: Decimal("0.00"))
    category_spend: dict[tuple[str, str], Decimal] = defaultdict(lambda: Decimal("0.00"))

    paid_items: list[dict[str, Any]] = []
    refund_items: list[dict[str, Any]] = []
    pending_invoices: list[dict[str, Any]] = []
    inward_credits: list[dict[str, Any]] = []
    other_items: list[dict[str, Any]] = []
    unresolved_attachments: list[dict[str, Any]] = []

    def _bucket(cur: str) -> dict[str, Any]:
        if cur not in totals_by_currency:
            totals_by_currency[cur] = {
                "gross_spend": Decimal("0.00"),
                "refunds": Decimal("0.00"),
                "net_spend": Decimal("0.00"),
                "pending_invoices_total": Decimal("0.00"),
                "inward_credits_excluded": Decimal("0.00"),
                "paid_count": 0,
                "refund_count": 0,
                "pending_invoice_count": 0,
                "inward_credit_count": 0,
            }
        return totals_by_currency[cur]

    for item in unique_records:
        kind = item["kind"]
        amt = _parse_decimal(str(item["amount"])) if item.get("amount") else None
        cur = str(item.get("currency") or "")
        if item.get("unresolved_attachment"):
            unresolved_attachments.append(
                {
                    "source_ref": item["source_ref"],
                    "ordinal": item["ordinal"],
                    "merchant": item["merchant"],
                    "subject": item["subject"],
                    "attachments": item["attachments"],
                }
            )

        if kind == "paid_receipt":
            paid_items.append(item)
            if amt is not None and cur:
                b = _bucket(cur)
                b["gross_spend"] += amt
                b["paid_count"] += 1
                merchant_spend[(item["merchant"], cur)] += amt
                merchant_counts[(item["merchant"], cur)] += 1
                if item.get("month_local"):
                    month_spend[(str(item["month_local"]), cur)] += amt
                category_spend[(item["category"], cur)] += amt
        elif kind == "refund":
            refund_items.append(item)
            if amt is not None and cur:
                b = _bucket(cur)
                b["refunds"] += amt
                b["refund_count"] += 1
                merchant_spend[(item["merchant"], cur)] -= amt
                if item.get("month_local"):
                    month_spend[(str(item["month_local"]), cur)] -= amt
                category_spend[(item["category"], cur)] -= amt
        elif kind == "pending_invoice":
            pending_invoices.append(item)
            if amt is not None and cur:
                b = _bucket(cur)
                b["pending_invoices_total"] += amt
                b["pending_invoice_count"] += 1
        elif kind == "inward_credit":
            inward_credits.append(item)
            if amt is not None and cur:
                b = _bucket(cur)
                b["inward_credits_excluded"] += amt
                b["inward_credit_count"] += 1
        else:
            other_items.append(item)

    unconfirmed_payment_count = sum(
        1
        for item in other_items
        if item.get("amount") and item.get("currency") and item["kind"] != "card_payment"
    )
    ambiguous_amount_count = sum(
        1 for item in unique_records if item.get("amount_basis") == "ambiguous"
    )

    formatted_totals: dict[str, dict[str, Any]] = {}
    for cur, b in sorted(totals_by_currency.items()):
        net = b["gross_spend"] - b["refunds"]
        formatted_totals[cur] = {
            "gross_spend": str(b["gross_spend"].quantize(Decimal("0.01"))),
            "refunds": str(b["refunds"].quantize(Decimal("0.01"))),
            "net_spend": str(net.quantize(Decimal("0.01"))),
            "pending_invoices_total": str(b["pending_invoices_total"].quantize(Decimal("0.01"))),
            "inward_credits_excluded": str(b["inward_credits_excluded"].quantize(Decimal("0.01"))),
            "paid_count": b["paid_count"],
            "refund_count": b["refund_count"],
            "pending_invoice_count": b["pending_invoice_count"],
            "inward_credit_count": b["inward_credit_count"],
        }

    by_merchant = [
        {
            "merchant": merchant,
            "currency": cur,
            "net_spend": str(total.quantize(Decimal("0.01"))),
            "count": merchant_counts[(merchant, cur)],
        }
        for (merchant, cur), total in sorted(
            merchant_spend.items(), key=lambda kv: kv[1], reverse=True
        )
    ]
    by_month = [
        {"month": month, "currency": cur, "net_spend": str(total.quantize(Decimal("0.01")))}
        for (month, cur), total in sorted(month_spend.items(), key=lambda kv: kv[0], reverse=True)
    ]
    by_category = [
        {"category": cat, "currency": cur, "net_spend": str(total.quantize(Decimal("0.01")))}
        for (cat, cur), total in sorted(category_spend.items(), key=lambda kv: kv[1], reverse=True)
    ]

    return {
        "totals_by_currency": formatted_totals,
        "receipt_count": len(paid_items) + len(refund_items),
        "paid_count": len(paid_items),
        "refund_count": len(refund_items),
        "pending_invoice_count": len(pending_invoices),
        "inward_credit_count": len(inward_credits),
        # Amounts stated by emails that do not confirm a payment: listed, never added to what was paid.
        "unconfirmed_payment_count": unconfirmed_payment_count,
        # Emails that state several different totals that the other amounts cannot explain.
        "ambiguous_amount_count": ambiguous_amount_count,
        "duplicate_transactions_collapsed": len(duplicates),
        "duplicates": duplicates[:15],
        "by_merchant": by_merchant[:25],
        "by_month": by_month[:18],
        "by_category": by_category[:15],
        "pending_invoices": pending_invoices[:25],
        "inward_credits": inward_credits[:15],
        "unresolved_attachments": unresolved_attachments[:20],
        "items": unique_records,
    }


# ---------------------------------------------------------------------------
# Security, Auth & Encryption header analysis (SPF / DKIM / DMARC / S/MIME / TLS)
# ---------------------------------------------------------------------------


def _domain_of(header_val: str) -> str:
    # An address in a display name or comment is not the author's mailbox.
    _, mailbox = parseaddr(header_val, strict=True)
    local, _, domain = mailbox.rpartition("@")
    return domain.lower() if local else ""


def parse_auth_and_security_headers(
    headers: Mapping[str, str],
    *,
    received_headers: Sequence[str] = (),
    raw_headers: Sequence[Mapping[str, Any]] = (),
    trusted_authserv_ids: Collection[str] | None = GMAIL_TRUSTED_AUTHSERV_IDS,
    trusted_receiver_suffixes: Sequence[str] | None = GMAIL_TRUSTED_RECEIVER_SUFFIXES,
) -> dict[str, Any]:
    """Parse SPF/DKIM/DMARC, Reply-To/Return-Path mismatches, TLS & S/MIME signals.

    Pass the provider's ordered ``raw_headers`` so verdicts come from the
    receiving server's own topmost results, not a copy the sender wrote.
    By default, Gmail verifier pinning and receiving-boundary TLS hop bounds
    are enforced so untrusted upstream headers fail closed.
    """
    lower = {k.lower(): v for k, v in headers.items()}
    details = read_auth_details(
        headers,
        raw_headers,
        trusted_authserv_ids=trusted_authserv_ids,
    )
    authserv_id = details.authserv_id
    verdicts = details.verdicts

    def _first_header(name: str) -> str:
        if raw_headers:
            return topmost_header(raw_headers, name) or ""
        return str(lower.get(name, "") or "")

    # A collapsed From can disagree with the displayed sender on duplicate fields.
    from_fields = (
        [
            str(entry.get("value") or "")
            for entry in raw_headers
            if isinstance(entry, Mapping) and str(entry.get("name") or "").strip().lower() == "from"
        ]
        if raw_headers
        else [str(value or "") for key, value in headers.items() if key.lower() == "from"]
    )
    from_domain = _domain_of(from_fields[0]) if len(from_fields) == 1 else ""
    reply_to_domain = _domain_of(_first_header("reply-to"))
    return_path_domain = _domain_of(_first_header("return-path"))

    signers = {item.signing_domain for item in details.dkim_results if item.result == "pass"}
    passing_dkim_domains = sorted(domain for domain in signers if domain)
    dkim_aligned = dkim_alignment(signers, from_domain) if signers else None

    warnings: list[str] = []
    if details.untrusted_verifier_reason:
        warnings.append(details.untrusted_verifier_reason)
    for proto in ("spf", "dkim", "dmarc"):
        if verdicts.get(proto) in {"fail", "softfail", "permerror", "temperror"}:
            warnings.append(f"{proto.upper()} check returned '{verdicts[proto]}'")
    if verdicts.get("dkim") == "pass" and dkim_aligned is None:
        warnings.append("DKIM passed but alignment with a unique From domain could not be verified")
    if dkim_aligned is False:
        warnings.append(
            f"DKIM passed for third-party domain ({', '.join(passing_dkim_domains)}) "
            f"rather than From domain ({from_domain})"
        )
    if reply_to_domain and from_domain and reply_to_domain != from_domain:
        warnings.append(
            f"Reply-To domain ({reply_to_domain}) differs from From domain ({from_domain})"
        )

    content_type = _first_header("content-type").lower()
    smime_signed = "multipart/signed" in content_type or "pkcs7-signature" in content_type
    smime_encrypted = "pkcs7-mime" in content_type or "application/x-pkcs7-mime" in content_type

    effective_received = list(received_headers)
    if not effective_received and raw_headers:
        effective_received = [
            str(entry.get("value") or "")
            for entry in raw_headers
            if isinstance(entry, Mapping) and str(entry.get("name") or "").lower() == "received"
        ]
    tls_hops, trusted_received_hops = count_trusted_tls_hops(
        effective_received,
        trusted_receiver_suffixes=trusted_receiver_suffixes,
    )

    list_unsubscribe = _first_header("list-unsubscribe")

    return {
        "spf": verdicts.get("spf", "unknown"),
        "dkim": verdicts.get("dkim", "unknown"),
        "dmarc": verdicts.get("dmarc", "unknown"),
        "authserv_id": authserv_id,
        "authserv_trusted": details.authserv_trusted,
        "dkim_signing_domains": passing_dkim_domains,
        "dkim_aligned": dkim_aligned,
        "from_domain": from_domain or None,
        "reply_to_domain": reply_to_domain or None,
        "return_path_domain": return_path_domain or None,
        "tls_encrypted_hops": tls_hops,
        "trusted_received_hops": trusted_received_hops,
        "smime_signed": smime_signed,
        "smime_encrypted": smime_encrypted,
        "has_list_unsubscribe": bool(list_unsubscribe),
        "list_unsubscribe": list_unsubscribe[:300] or None,
        "risk_warnings": warnings,
    }
