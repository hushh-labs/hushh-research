"""Canonical dynamic receipt category and visual icon_hint contract.

Zero hardcoded category enums: validates model-generated or owner-authored
Title Case categories (2..40 chars, 1..4 words) and maps them onto the closed
16-token visual icon_hint palette shared across backend and frontend.
"""

from __future__ import annotations

import re
from typing import Any, Literal

ICON_HINTS: tuple[str, ...] = (
    "shopping",
    "food",
    "travel",
    "transport",
    "software",
    "cloud",
    "bills",
    "health",
    "entertainment",
    "education",
    "finance",
    "home",
    "donations",
    "taxes",
    "services",
    "general",
)

ICON_HINT_SET: frozenset[str] = frozenset(ICON_HINTS)

ReceiptIconHint = Literal[
    "shopping",
    "food",
    "travel",
    "transport",
    "software",
    "cloud",
    "bills",
    "health",
    "entertainment",
    "education",
    "finance",
    "home",
    "donations",
    "taxes",
    "services",
    "general",
]

CATEGORY_MIN_CHARS = 2
CATEGORY_MAX_CHARS = 40
CATEGORY_MAX_WORDS = 4
CATEGORY_MIN_CONFIDENCE = 0.70
CATEGORY_EVIDENCE_MIN_CHARS = 6
CATEGORY_EVIDENCE_MAX_CHARS = 240
MAX_OWNER_VOCABULARY = 40
MAX_OWNER_OVERRIDES = 60

_FORBIDDEN_RE = re.compile(
    r"https?://|www\.|mailto:|@|[<>]|[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]|UNTRUSTED_EMAIL",
    re.IGNORECASE,
)
_ALLOWED_CHARS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 &/'+\-().,]*$")
_HAS_ALPHA_RE = re.compile(r"[A-Za-z]")
_LOWER_CONNECTORS = frozenset({"and", "or", "of", "for", "in", "on", "to", "the", "a", "an", "by"})
_ACRONYMS: dict[str, str] = {
    "ai": "AI",
    "api": "API",
    "aws": "AWS",
    "b2b": "B2B",
    "dns": "DNS",
    "emi": "EMI",
    "esim": "eSIM",
    "ev": "EV",
    "gcp": "GCP",
    "gst": "GST",
    "hoa": "HOA",
    "hr": "HR",
    "ios": "iOS",
    "isp": "ISP",
    "it": "IT",
    "llm": "LLM",
    "llms": "LLMs",
    "macos": "macOS",
    "ml": "ML",
    "ott": "OTT",
    "pr": "PR",
    "saas": "SaaS",
    "tv": "TV",
    "ui": "UI",
    "upi": "UPI",
    "ux": "UX",
    "vat": "VAT",
    "vpn": "VPN",
    "wi-fi": "Wi-Fi",
    "wifi": "Wi-Fi",
}

_LEGACY_CATEGORY_ICON_HINTS: dict[str, ReceiptIconHint] = {
    "shopping": "shopping",
    "food": "food",
    "food & dining": "food",
    "groceries": "food",
    "travel": "travel",
    "flights": "travel",
    "transport": "transport",
    "software": "software",
    "software & subscriptions": "software",
    "subscription": "software",
    "ai tools": "software",
    "cloud": "cloud",
    "cloud & infra": "cloud",
    "saas & cloud": "cloud",
    "bills": "bills",
    "bills & utilities": "bills",
    "health": "health",
    "health & fitness": "health",
    "entertainment": "entertainment",
    "education": "education",
    "finance": "finance",
    "finance & insurance": "finance",
    "home": "home",
    "home services": "home",
    "donations": "donations",
    "taxes": "taxes",
    "taxes & fees": "taxes",
    "services": "services",
    "uncategorized": "general",
    "other": "general",
}


def _title_word(word: str, index: int) -> str:
    lower = word.lower()
    if lower in _ACRONYMS:
        return _ACRONYMS[lower]
    if word == "&":
        return "&"
    if index > 0 and lower in _LOWER_CONNECTORS:
        return lower
    if "/" in word:
        parts = word.split("/")
        return "/".join(_title_word(part, index if i == 0 else 1) for i, part in enumerate(parts))
    if "-" in word:
        parts = word.split("-")
        return "-".join(_title_word(part, 0) for part in parts)
    # Preserve intentional mixed-case brand/tech tokens like iCloud, DevOps, eBay.
    if any(ch.isupper() for ch in word[1:]) and any(ch.islower() for ch in word):
        return word
    return word[0].upper() + word[1:].lower() if word else word


def normalize_dynamic_category(value: Any) -> str | None:
    """Validate and normalize a dynamic receipt category into clean Title Case."""
    if not isinstance(value, str):
        return None
    cleaned = " ".join(value.replace("\x00", " ").split()).strip()
    if not (CATEGORY_MIN_CHARS <= len(cleaned) <= CATEGORY_MAX_CHARS):
        return None
    if _FORBIDDEN_RE.search(cleaned):
        return None
    if not _ALLOWED_CHARS_RE.fullmatch(cleaned) or not _HAS_ALPHA_RE.search(cleaned):
        return None
    words = cleaned.split(" ")
    semantic_words = [w for w in words if w != "&"]
    if not (1 <= len(semantic_words) <= CATEGORY_MAX_WORDS):
        return None
    normalized = " ".join(_title_word(word, idx) for idx, word in enumerate(words))
    if not (CATEGORY_MIN_CHARS <= len(normalized) <= CATEGORY_MAX_CHARS):
        return None
    return normalized


def is_valid_dynamic_category(value: Any) -> bool:
    """Return True when ``value`` is a valid dynamic receipt category string."""
    return normalize_dynamic_category(value) is not None


def normalize_icon_hint(value: Any, *, category: str | None = None) -> ReceiptIconHint:
    """Return one of the 16 closed visual icon_hint tokens, defaulting to ``general``."""
    if isinstance(value, str):
        token = value.strip().lower()
        if token in ICON_HINT_SET:
            return token  # type: ignore[return-value]
    if isinstance(category, str):
        legacy = _LEGACY_CATEGORY_ICON_HINTS.get(category.strip().lower())
        if legacy is not None:
            return legacy
    return "general"


def validate_owner_category_vocabulary(items: Any) -> list[str]:
    """Sanitize up to 40 owner category labels for transient in-memory hints."""
    if not isinstance(items, list):
        return []
    seen: set[str] = set()
    result: list[str] = []
    for raw in items:
        label = normalize_dynamic_category(raw)
        if not label or label.lower() in {"uncategorized", "other"}:
            continue
        key = label.casefold()
        if key in seen:
            continue
        seen.add(key)
        result.append(label)
        if len(result) >= MAX_OWNER_VOCABULARY:
            break
    return result


def validate_owner_merchant_overrides(items: Any) -> list[dict[str, str]]:
    """Sanitize up to 60 owner {merchant, category, optional icon_hint} hints."""
    if not isinstance(items, list):
        return []
    seen: set[str] = set()
    result: list[dict[str, str]] = []
    for raw in items:
        if not isinstance(raw, dict):
            continue
        merchant_raw = raw.get("merchant")
        if not isinstance(merchant_raw, str):
            continue
        merchant = " ".join(merchant_raw.replace("\x00", " ").split()).strip()
        if not (1 <= len(merchant) <= 100) or _FORBIDDEN_RE.search(merchant):
            continue
        category = normalize_dynamic_category(raw.get("category"))
        if not category:
            continue
        key = merchant.casefold()
        if key in seen:
            continue
        seen.add(key)
        entry: dict[str, str] = {"merchant": merchant, "category": category}
        raw_hint = raw.get("icon_hint")
        if isinstance(raw_hint, str) and raw_hint.strip().lower() in ICON_HINT_SET:
            entry["icon_hint"] = raw_hint.strip().lower()
        result.append(entry)
        if len(result) >= MAX_OWNER_OVERRIDES:
            break
    return result


__all__ = [
    "CATEGORY_EVIDENCE_MAX_CHARS",
    "CATEGORY_EVIDENCE_MIN_CHARS",
    "CATEGORY_MAX_CHARS",
    "CATEGORY_MAX_WORDS",
    "CATEGORY_MIN_CHARS",
    "CATEGORY_MIN_CONFIDENCE",
    "ICON_HINTS",
    "ICON_HINT_SET",
    "MAX_OWNER_OVERRIDES",
    "MAX_OWNER_VOCABULARY",
    "ReceiptIconHint",
    "is_valid_dynamic_category",
    "normalize_dynamic_category",
    "normalize_icon_hint",
    "validate_owner_category_vocabulary",
    "validate_owner_merchant_overrides",
]
