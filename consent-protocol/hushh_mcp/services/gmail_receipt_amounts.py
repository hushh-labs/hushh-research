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

# Digits grouped as space-grouped (1 234,56), European dot-thousands with comma decimal
# (1.234,56), Swiss apostrophes (1'234.56), standard thousands (1,234,567), Indian lakhs
# (1,23,456), or plain numbers with 0-3 decimals (including KWD/BHD/OMR 12.500 and JPY 12,800).
NUMBER = (
    r"(?:"
    r"[0-9]{1,3}(?:[\u00a0\u202f ][0-9]{3})+(?:[.,][0-9]{1,3})?"
    r"|[0-9]{1,3}(?:\.[0-9]{3})+,[0-9]{1,3}"
    r"|[0-9]{1,3}(?:['\u2019][0-9]{3})+(?:[.,][0-9]{1,3})?"
    r"|[0-9]{1,3}(?:,[0-9]{3}){1,3}(?:\.[0-9]{1,3})?"
    r"|[0-9]{1,2}(?:,[0-9]{2}){1,4},[0-9]{3}(?:\.[0-9]{1,3})?"
    r"|[0-9]{1,12}(?:[.,][0-9]{1,3})?"
    r")"
)
_ISO_CODE = r"\b[A-Z]{3}\b"
_SYMBOL = (
    r"(?:(?<![A-Za-z])(?:US\$|USD\$|CA\$|CAN\$|C\$|AU\$|A\$|SG\$|S\$|HK\$|NZ\$|NT\$|MX\$|R\$"
    r"|JP[¥￥]|CN[¥￥]|Rs\.?|Dhs?\.?|RM|Rp\.?|KD|SFr\.?|zł)"
    r"|[₹€£$¥￥₩₫฿₪₦₱₴₸₺])"
)
_TRAILING_CURRENCY = r"(?:" + _ISO_CODE + r"|[₹€£¥￥₩₫฿₪₦₱₴₸₺]|(?<![A-Za-z])zł(?![A-Za-z]))"
_MONEY = r"(" + _SYMBOL + r")?[ \t]*(" + NUMBER + ")"
TOTAL = re.compile(
    r"\b(grand\s+total|order\s+total|invoice\s+total|total\s+amount|"
    r"total\s+(?:paid|charged)|amount\s+(?:paid|charged|due)|payment\s+(?:total|received)|"
    r"total\s+(?:due|payable)|balance\s+due|(?:net|amount)\s+payable|invoice\s+amount|"
    r"total)\b[ \t]*(?:is[ \t]*)?[:=|-]?[ \t]*(?:(?:\r?\n|\|)[ \t]*){0,4}(?:("
    + _ISO_CODE
    + r")[ \t]*)?"
    + _MONEY
    + r"(?![0-9])(?:[ \t]*("
    + _TRAILING_CURRENCY
    + r"))?",
    re.I,
)
SUFFIX_TOTAL = re.compile(
    r"(?<![\w.,])(?:("
    + _ISO_CODE
    + r")[ \t]*)?"
    + _MONEY
    + r"(?:[ \t]*("
    + _TRAILING_CURRENCY
    + r"))?[ \t]+(Paid|Due)\b(?!\s+date\b)",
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
    after_raw = (code_after or "").strip()
    after_upper = after_raw.upper()
    before_upper = (code_before or "").strip().upper()
    explicit = (
        before_upper
        if before_upper in VALID_ISO4217_CODES
        else (after_upper if after_upper in VALID_ISO4217_CODES else "")
    )
    after_symbol_currency = (
        UNAMBIGUOUS_SYMBOL_CURRENCIES.get(after_raw)
        or UNAMBIGUOUS_SYMBOL_CURRENCIES.get(after_upper)
        or ""
    )
    sym_raw = (symbol or "").strip()
    symbol_currency = (
        UNAMBIGUOUS_SYMBOL_CURRENCIES.get(sym_raw)
        or UNAMBIGUOUS_SYMBOL_CURRENCIES.get(sym_raw.upper())
        or after_symbol_currency
        or ""
    )
    if sym_raw == "$" and not explicit and not after_symbol_currency:
        # Preserve the source symbol without guessing a dollar jurisdiction.
        return "$"
    if (sym_raw in {"¥", "￥"} or after_raw in {"¥", "￥"}) and not explicit:
        return "JPY"
    if explicit and symbol_currency and explicit != symbol_currency:
        return None
    if sym_raw and after_symbol_currency and symbol_currency and sym_raw != after_raw:
        sym_only = (
            UNAMBIGUOUS_SYMBOL_CURRENCIES.get(sym_raw)
            or UNAMBIGUOUS_SYMBOL_CURRENCIES.get(sym_raw.upper())
            or ""
        )
        if sym_only and sym_only != after_symbol_currency:
            return None
    return explicit or symbol_currency or None


__all__ = ["NUMBER", "SUFFIX_TOTAL", "TOTAL", "TRANSACTION_TOTAL", "receipt_currency"]
