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
}

_DOLLAR_CODES: frozenset[str] = frozenset(
    {"USD", "CAD", "AUD", "SGD", "HKD", "NZD", "TWD", "MXN", "ARS", "CLP", "COP", "BRL", "BSD"}
)
_YEN_CODES: frozenset[str] = frozenset({"JPY", "CNY"})
_KRONA_CODES: frozenset[str] = frozenset({"SEK", "NOK", "DKK", "ISK"})

_WORD_PREFIX_TOKENS: tuple[tuple[str, str], ...] = (
    (r"(?:US|USD)\$", "USD"),
    (r"(?:CAN|CA|C)\$", "CAD"),
    (r"(?:AU|A)\$", "AUD"),
    (r"(?:SG|S)\$", "SGD"),
    (r"HK\$", "HKD"),
    (r"NZ\$", "NZD"),
    (r"NT\$", "TWD"),
    (r"MX\$", "MXN"),
    (r"R\$", "BRL"),
    (r"JP[¥￥]", "JPY"),
    (r"CN[¥￥]", "CNY"),
    (r"\bRs\.?(?=\s|\d|$)", "INR"),
    (r"\bRMB\b", "CNY"),
    (r"\bDhs?\.?(?=\s|\d|$)", "AED"),
    (r"\bKD(?=\s|\d|$)", "KWD"),
    (r"\bRM(?=\s|\d|$)", "MYR"),
    (r"\bRp\.?(?=\s|\d|$)", "IDR"),
    (r"\bzł\b", "PLN"),
)

_COMPILED_PREFIX_TOKENS: tuple[tuple[re.Pattern[str], str], ...] = tuple(
    (re.compile(pattern, re.IGNORECASE), code) for pattern, code in _WORD_PREFIX_TOKENS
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
_KRONA_RE = re.compile(r"(?<![A-Za-z])kr\.?(?=\s|\d|$)", re.IGNORECASE)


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


def detect_quote_currencies(quote: str) -> tuple[set[str], bool, bool, bool]:
    """Return (explicit_iso_codes, has_bare_dollar, has_yen, has_krona) found in quote."""
    codes: set[str] = set()
    for char, code in _SINGLE_CHAR_SYMBOLS.items():
        if char in quote:
            codes.add(code)
    matched_dollar_prefix = False
    for pattern, code in _COMPILED_PREFIX_TOKENS:
        if pattern.search(quote):
            codes.add(code)
            if code in _DOLLAR_CODES:
                matched_dollar_prefix = True
    for match in _ISO_TOKEN_RE.finditer(quote):
        candidate = match.group(1)
        if candidate in VALID_ISO4217_CODES:
            codes.add(candidate)
    has_bare_dollar = "$" in quote and not matched_dollar_prefix
    has_yen = "¥" in quote or "￥" in quote
    has_krona = bool(_KRONA_RE.search(quote))
    return codes, has_bare_dollar, has_yen, has_krona


def _context_iso_codes(text: str) -> set[str]:
    found: set[str] = set()
    for match in _ISO_TOKEN_RE.finditer(text):
        candidate = match.group(1)
        if candidate in VALID_ISO4217_CODES:
            found.add(candidate)
    return found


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

    if currency_code == "$":
        if not has_bare_dollar:
            return False, "currency_not_in_source"
        non_dollar = quote_codes - _DOLLAR_CODES
        if non_dollar:
            return False, "currency_conflict"
        return True, None

    # Contradictory explicit code or symbol inside the amount quote itself.
    if quote_codes and currency_code not in quote_codes:
        return False, "currency_conflict"

    if currency_code in quote_codes:
        return True, None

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
        if not yen_ctx and currency_code == "JPY" and "RMB" not in context_text.upper():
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
