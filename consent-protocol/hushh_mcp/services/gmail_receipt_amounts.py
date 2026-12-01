"""Deterministic total and currency candidates for live Gmail receipt evidence.

These patterns only propose labelled amount candidates (legacy compatibility hints and
notice-service helpers). In Phase 2+, the receipt extractor model extracts grounded money
directly and ReceiptGroundingPlugin verifies it across full ISO-4217 currencies and locales.
"""

from __future__ import annotations

import re

from hushh_mcp.operons.mail.currency import (
    UNAMBIGUOUS_SYMBOL_CURRENCIES,
    VALID_ISO4217_CODES,
)

# Digits grouped as standard thousands (1,234,567), Indian lakhs (1,23,456),
# European dot-thousands with comma decimal (1.234,56), Swiss apostrophes (1'234.56),
# or plain numbers with 0-3 decimals (including KWD/BHD/OMR 12.500 and JPY 12,800).
NUMBER = (
    r"(?:"
    r"[0-9]{1,3}(?:\.[0-9]{3})+,[0-9]{1,3}"
    r"|[0-9]{1,3}(?:['\u2019][0-9]{3})+(?:[.,][0-9]{1,3})?"
    r"|[0-9]{1,3}(?:,[0-9]{3}){1,3}(?:\.[0-9]{1,3})?"
    r"|[0-9]{1,2}(?:,[0-9]{2}){1,4},[0-9]{3}(?:\.[0-9]{1,3})?"
    r"|[0-9]{1,12}(?:[.,][0-9]{1,3})?"
    r")"
)
_ISO_CODE = r"\b[A-Z]{3}\b"
_SYMBOL = (
    r"(?:US\$|USD\$|CA\$|CAN\$|C\$|AU\$|A\$|SG\$|S\$|HK\$|NZ\$|NT\$|MX\$|R\$|JP[¥￥]|CN[¥￥]"
    r"|[₹€£$¥￥₩₫฿₪₦₱₴₸₺]|Rs\.?|Dhs?\.?|RM|Rp\.?|KD)"
)
_MONEY = r"(" + _SYMBOL + r")?[ \t]*(" + NUMBER + ")"
TOTAL = re.compile(
    r"\b(grand\s+total|order\s+total|invoice\s+total|total\s+amount|"
    r"total\s+(?:paid|charged)|amount\s+(?:paid|charged|due)|payment\s+(?:total|received)|"
    r"total)\b[ \t]*(?:is[ \t]*)?[:=|-]?[ \t]*(?:("
    + _ISO_CODE
    + r")[ \t]*)?"
    + _MONEY
    + r"(?![0-9])(?:[ \t]*("
    + _ISO_CODE
    + r"))?",
    re.I,
)
SUFFIX_TOTAL = re.compile(
    r"(?<![\w.,])(?:("
    + _ISO_CODE
    + r")[ \t]*)?"
    + _MONEY
    + r"(?:[ \t]*("
    + _ISO_CODE
    + r"))?[ \t]+(Paid|Due)\b",
    re.I,
)
# A receipt can state its transaction in prose. Keep the whole labelled phrase
# as evidence, and require a currency. A bare price or estimate is insufficient.
TRANSACTION_TOTAL = re.compile(
    r"(?:\b(?:received\s+payment\s+of|refunded|received|invoice\s+[A-Z0-9][A-Z0-9-]{2,40}\s+for)"
    r"|(?:^|(?<=[.!?\n]))[ \t]*paid)[ \t]+"
    r"(" + _ISO_CODE + r"|" + _SYMBOL + r")[ \t]*(" + NUMBER + r")(?![\d,]|\.\d)",
    re.I | re.M,
)


def receipt_currency(
    code_before: str | None, symbol: str | None, code_after: str | None
) -> str | None:
    raw_explicit = (code_before or code_after or "").strip().upper()
    explicit = raw_explicit if raw_explicit in VALID_ISO4217_CODES else ""
    sym_raw = (symbol or "").strip()
    symbol_currency = (
        UNAMBIGUOUS_SYMBOL_CURRENCIES.get(sym_raw)
        or UNAMBIGUOUS_SYMBOL_CURRENCIES.get(sym_raw.upper())
        or ""
    )
    if sym_raw == "$" and not explicit:
        # Preserve the source symbol without guessing a dollar jurisdiction.
        return "$"
    if sym_raw in {"¥", "￥"} and not explicit:
        return "JPY"
    if explicit and symbol_currency and explicit != symbol_currency:
        return None
    return explicit or symbol_currency or None


__all__ = ["NUMBER", "SUFFIX_TOTAL", "TOTAL", "TRANSACTION_TOTAL", "receipt_currency"]
