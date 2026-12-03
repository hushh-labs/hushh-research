"""Pure ISO-4217 currency validation, minor-unit exponents, and source provenance checks.

Bacterial leaf gene: zero network, database, ADK, or product-agent imports.
"""

from __future__ import annotations

import re

import pycountry

# Build the canonical ISO-4217 3-letter set from pycountry once at import time.
# Exclude special/non-circulating testing & precious-metal codes (XTS, XXX, XAU, etc.).
_NON_MONETARY_ISO = frozenset(
    {
        "XAG",
        "XAU",
        "XBA",
        "XBB",
        "XBC",
        "XBD",
        "XDR",
        "XPD",
        "XPT",
        "XSU",
        "XTS",
        "XUA",
        "XXX",
    }
)

VALID_ISO4217_CODES: frozenset[str] = frozenset(
    code
    for currency in pycountry.currencies
    if isinstance(getattr(currency, "alpha_3", None), str)
    and len((code := currency.alpha_3.upper())) == 3
    and code.isalpha()
    and code not in _NON_MONETARY_ISO
)

ZERO_DECIMAL_CURRENCIES: frozenset[str] = frozenset(
    {
        "BIF",
        "CLP",
        "DJF",
        "GNF",
        "ISK",
        "JPY",
        "KMF",
        "KRW",
        "PYG",
        "RWF",
        "UGX",
        "UYI",
        "VND",
        "VUV",
        "XAF",
        "XOF",
        "XPF",
    }
)

THREE_DECIMAL_CURRENCIES: frozenset[str] = frozenset(
    {
        "BHD",
        "IQD",
        "JOD",
        "KWD",
        "LYD",
        "OMR",
        "TND",
    }
)

# Symbols and prefixed notations that unambiguously identify one ISO-4217 currency.
UNAMBIGUOUS_SYMBOL_CURRENCIES: dict[str, str] = {
    "₹": "INR",
    "€": "EUR",
    "£": "GBP",
    "₩": "KRW",
    "₫": "VND",
    "฿": "THB",
    "₪": "ILS",
    "₦": "NGN",
    "₱": "PHP",
    "₴": "UAH",
    "₸": "KZT",
    "₺": "TRY",
    "円": "JPY",
    "ZŁ": "PLN",
    "RS.": "INR",
    "RS": "INR",
    "US$": "USD",
    "USD$": "USD",
    "C$": "CAD",
    "CA$": "CAD",
    "CAN$": "CAD",
    "A$": "AUD",
    "AU$": "AUD",
    "S$": "SGD",
    "SG$": "SGD",
    "HK$": "HKD",
    "NZ$": "NZD",
    "NT$": "TWD",
    "MX$": "MXN",
    "R$": "BRL",
    "JP¥": "JPY",
    "CN¥": "CNY",
    "RMB": "CNY",
    "DHS.": "AED",
    "DHS": "AED",
    "DH": "AED",
    "KD": "KWD",
    "BD": "BHD",
    "RO": "OMR",
    "SR": "SAR",
    "QR": "QAR",
    "RM": "MYR",
    "RP.": "IDR",
    "RP": "IDR",
    "CHF": "CHF",
    "SFr.": "CHF",
    "SFR.": "CHF",
    "SFr": "CHF",
    "SFR": "CHF",
}

# ISO-4217 codes that are also common English words in uppercase headings/prose.
# Only treat these as currency codes when adjacent to a number or currency header.
AMBIGUOUS_ENGLISH_ISO_CODES: frozenset[str] = frozenset(
    {
        "ALL",
        "BAM",
        "BOB",
        "BTN",
        "CUP",
        "GEL",
        "LAK",
        "MAD",
        "MOP",
        "PEN",
        "RON",
        "SOS",
        "TOP",
        "TRY",
        "WST",
    }
)

_DOLLAR_CODES: frozenset[str] = frozenset(
    {"USD", "CAD", "AUD", "SGD", "HKD", "NZD", "TWD", "MXN", "ARS", "CLP", "COP", "BRL", "BSD"}
)
_YEN_CODES: frozenset[str] = frozenset({"JPY", "CNY"})
_KRONA_CODES: frozenset[str] = frozenset({"SEK", "NOK", "DKK", "ISK"})

_WORD_PREFIX_TOKENS: tuple[tuple[str, str], ...] = (
    (r"(?<![A-Za-z])(?:US|USD)\$", "USD"),
    (r"(?<![A-Za-z])(?:CAN|CA|C)\$", "CAD"),
    (r"(?<![A-Za-z])(?:AU|A)\$", "AUD"),
    (r"(?<![A-Za-z])(?:SG|S)\$", "SGD"),
    (r"(?<![A-Za-z])HK\$", "HKD"),
    (r"(?<![A-Za-z])NZ\$", "NZD"),
    (r"(?<![A-Za-z])NT\$", "TWD"),
    (r"(?<![A-Za-z])MX\$", "MXN"),
    (r"(?<![A-Za-z])R\$", "BRL"),
    (r"(?<![A-Za-z])JP[¥￥]", "JPY"),
    (r"(?<![A-Za-z])CN[¥￥]", "CNY"),
    (r"(?<![A-Za-z])Rs\.?(?=\s|\d|$)", "INR"),
    (r"(?<![A-Za-z])RMB(?![A-Za-z])", "CNY"),
    (r"(?<![A-Za-z])Dhs?\.?(?=\s|\d|$)", "AED"),
    (r"(?<![A-Za-z])KD(?=\s|\d|$)", "KWD"),
    (r"(?<![A-Za-z])RM(?=\s|\d|$)", "MYR"),
    (r"(?<![A-Za-z])Rp\.?(?=\s|\d|$)", "IDR"),
    (r"(?<![A-Za-z])SFr\.?(?=\s|\d|$)", "CHF"),
    (r"(?<![A-Za-z])zł(?![A-Za-z])", "PLN"),
)

_COMPILED_PREFIX_TOKENS: tuple[tuple[re.Pattern[str], str], ...] = tuple(
    (re.compile(pattern, re.IGNORECASE), code) for pattern, code in _WORD_PREFIX_TOKENS
)
_DOLLAR_PREFIX_RE = re.compile(
    r"(?<![A-Za-z])(?:USD|US|CAN|CA|C|AU|A|SG|S|HK|NZ|NT|MX|R)\$",
    re.IGNORECASE,
)

_SINGLE_CHAR_SYMBOLS: dict[str, str] = {
    "₹": "INR",
    "€": "EUR",
    "£": "GBP",
    "₩": "KRW",
    "₫": "VND",
    "฿": "THB",
    "₪": "ILS",
    "₦": "NGN",
    "₱": "PHP",
    "₴": "UAH",
    "₸": "KZT",
    "₺": "TRY",
    "円": "JPY",
}

_ISO_TOKEN_RE = re.compile(r"(?<![A-Za-z])([A-Z]{3})(?![A-Za-z])")
_KRONA_RE = re.compile(r"(?<![A-Za-z])kr\.?(?![A-Za-z])", re.IGNORECASE)
_CURRENCY_LABEL_BEFORE_RE = re.compile(r"\bcurrency\s*[:=\-]?\s*$", re.IGNORECASE)
_NUMBER_AFTER_CODE_RE = re.compile(r"^\s*[:=\-]?\s*-?\d+(?:[.,'\u2019 ]\d+)*(?![A-Za-z])")
_NUMBER_BEFORE_CODE_RE = re.compile(r"(?<![A-Za-z0-9_])\d+(?:[.,'\u2019]\d+)*\s*$")
_BARE_DOLLAR_AMOUNT_RE = re.compile(r"\$\s*-?\d")
_FX_NUMBER_RE = re.compile(r"\d+(?:[.,'\u2019]\d+)*")
_YEN_DECIMAL_RE = re.compile(r"[¥￥]\s*-?\d[\d,]*\.\d{1,2}(?!\d)")


def normalize_currency_code(value: str | None) -> str | None:
    """Return canonical uppercase ISO-4217 code, literal '$', or None when invalid."""
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if cleaned == "$":
        return "$"
    upper = cleaned.upper()
    if upper in VALID_ISO4217_CODES:
        return upper
    return UNAMBIGUOUS_SYMBOL_CURRENCIES.get(cleaned) or UNAMBIGUOUS_SYMBOL_CURRENCIES.get(upper)


def is_valid_receipt_currency(value: str | None, *, allow_ambiguous_dollar: bool = True) -> bool:
    """Validate an ISO-4217 code (or bare '$' when permitted)."""
    if not isinstance(value, str):
        return False
    if value == "$":
        return allow_ambiguous_dollar
    return len(value) == 3 and value.isupper() and value in VALID_ISO4217_CODES


def currency_exponent(currency: str | None) -> int | None:
    """Return ISO-4217 minor-unit exponent (0, 2, or 3), or None if invalid."""
    if not isinstance(currency, str):
        return None
    if currency == "$":
        return 2
    code = currency.strip().upper()
    if code not in VALID_ISO4217_CODES:
        return None
    if code in ZERO_DECIMAL_CURRENCIES:
        return 0
    if code in THREE_DECIMAL_CURRENCIES:
        return 3
    return 2


def _is_ambiguous_code_in_currency_position(text: str, start: int, end: int) -> bool:
    before = text[:start]
    after = text[end:]
    if before.endswith("(") and after.startswith(")"):
        return True
    if _CURRENCY_LABEL_BEFORE_RE.search(before):
        return True
    if _NUMBER_AFTER_CODE_RE.match(after):
        return True
    return bool(_NUMBER_BEFORE_CODE_RE.search(before))


def _extract_iso_codes(text: str) -> set[str]:
    found: set[str] = set()
    for match in _ISO_TOKEN_RE.finditer(text):
        candidate = match.group(1)
        if candidate not in VALID_ISO4217_CODES:
            continue
        if candidate in AMBIGUOUS_ENGLISH_ISO_CODES and not _is_ambiguous_code_in_currency_position(
            text, match.start(), match.end()
        ):
            continue
        found.add(candidate)
    return found


def _is_dual_currency_dollar_quote(quote: str) -> bool:
    stripped = _DOLLAR_PREFIX_RE.sub("", quote)
    return bool(_BARE_DOLLAR_AMOUNT_RE.search(stripped)) and len(_FX_NUMBER_RE.findall(quote)) >= 2


def _has_cny_context(quote: str, context_text: str) -> bool:
    combined = f"{quote}\n{context_text}"
    if any(marker in combined for marker in ("元", "人民币", "人民幣")):
        return True
    if "RMB" in combined.upper():
        return True
    return bool(_YEN_DECIMAL_RE.search(quote))


def detect_quote_currencies(quote: str) -> tuple[set[str], bool, bool, bool]:
    """Return (explicit_iso_codes, has_bare_dollar, has_yen, has_krona) found in quote."""
    codes: set[str] = set()
    for char, code in _SINGLE_CHAR_SYMBOLS.items():
        if char in quote:
            codes.add(code)
    for pattern, code in _COMPILED_PREFIX_TOKENS:
        if pattern.search(quote):
            codes.add(code)
    codes.update(_extract_iso_codes(quote))
    has_bare_dollar = "$" in _DOLLAR_PREFIX_RE.sub("", quote)
    has_yen = "¥" in quote or "￥" in quote
    has_krona = bool(_KRONA_RE.search(quote))
    return codes, has_bare_dollar, has_yen, has_krona


def _context_iso_codes(text: str) -> set[str]:
    return _extract_iso_codes(text)


def currency_matches_source(
    currency_code: str,
    amount_quote: str,
    context_text: str,
) -> tuple[bool, str | None]:
    """Prove that ``currency_code`` is grounded in ``amount_quote`` (or unambiguous context).

    Never guesses a dollar jurisdiction from a bare '$'.
    Returns ``(ok, rejection_reason)``.
    """
    if not is_valid_receipt_currency(currency_code, allow_ambiguous_dollar=True):
        return False, "invalid_currency"

    quote_codes, has_bare_dollar, has_yen, has_krona = detect_quote_currencies(amount_quote)
    dual_fx_dollar = has_bare_dollar and _is_dual_currency_dollar_quote(amount_quote)

    if currency_code == "$":
        if not has_bare_dollar:
            return False, "currency_not_in_source"
        non_dollar = quote_codes - _DOLLAR_CODES
        if non_dollar and not dual_fx_dollar:
            return False, "currency_conflict"
        return True, None

    if currency_code in quote_codes:
        return True, None

    # Contradictory explicit code or symbol inside the amount quote itself,
    # except legitimate dual-currency FX quotes containing a separate bare '$' amount.
    if quote_codes and not (dual_fx_dollar and currency_code in _DOLLAR_CODES):
        return False, "currency_conflict"

    # Bare '$' in quote: permit a specific dollar ISO code ONLY when that exact ISO code
    # explicitly appears in the email context and no conflicting dollar ISO code appears.
    if has_bare_dollar and currency_code in _DOLLAR_CODES:
        ctx_codes = _context_iso_codes(context_text)
        dollar_ctx = ctx_codes & _DOLLAR_CODES
        if dollar_ctx == {currency_code}:
            return True, None
        return False, "ambiguous_dollar_guessed"

    # Yen symbol '¥'/'￥' in quote: permit JPY/CNY when unambiguous in context.
    if has_yen and currency_code in _YEN_CODES:
        ctx_codes = _context_iso_codes(context_text)
        yen_ctx = ctx_codes & _YEN_CODES
        if yen_ctx == {currency_code}:
            return True, None
        if not yen_ctx:
            cny_signal = _has_cny_context(amount_quote, context_text)
            jpy_signal = "円" in amount_quote or "円" in context_text or "日本" in context_text
            if currency_code == "CNY" and cny_signal and not jpy_signal:
                return True, None
            if currency_code == "JPY" and not cny_signal:
                return True, None
        return False, "currency_not_in_source"

    # Nordic kr/kr. symbol in quote: permit when exact ISO code is unambiguous in context.
    if has_krona and currency_code in _KRONA_CODES:
        ctx_codes = _context_iso_codes(context_text)
        krona_ctx = ctx_codes & _KRONA_CODES
        if krona_ctx == {currency_code}:
            return True, None
        return False, "currency_not_in_source"

    # No currency marker in quote itself (e.g. table column header states "Amount (AED)").
    # Require the exact ISO code to appear unambiguously in the email context.
    ctx_codes = _context_iso_codes(context_text)
    if currency_code in ctx_codes and len(ctx_codes) == 1:
        return True, None
    return False, "currency_not_in_source"


__all__ = [
    "AMBIGUOUS_ENGLISH_ISO_CODES",
    "THREE_DECIMAL_CURRENCIES",
    "UNAMBIGUOUS_SYMBOL_CURRENCIES",
    "VALID_ISO4217_CODES",
    "ZERO_DECIMAL_CURRENCIES",
    "currency_exponent",
    "currency_matches_source",
    "detect_quote_currencies",
    "is_valid_receipt_currency",
    "normalize_currency_code",
]
