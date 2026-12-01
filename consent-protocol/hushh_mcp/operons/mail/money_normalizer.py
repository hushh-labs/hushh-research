"""Locale-aware exact Decimal money parsing and canonical formatting.

Handles US/UK thousands (1,234.56), Indian lakh/crore grouping (1,23,456.00),
European dot-thousands/comma-decimal (1.234,56), space-grouped (1 234,56),
Swiss apostrophe-grouped (1'234.56), zero-decimal (JPY/KRW 12,800), and
three-decimal currencies (KWD/BHD/OMR 12.500). Zero binary floats in math.
"""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation

from hushh_mcp.operons.mail.currency import currency_exponent

DECIMAL_AMOUNT_RE = re.compile(r"^\d{1,12}(?:\.\d{1,3})?$")
_MAX_AMOUNT = Decimal("999999999999.999")

# Number token candidate inside prose/table quotes; preserves separators for locale parsing.
# Match strict 3-digit space-grouped numbers before general dot/comma/apostrophe numbers so
# adjacent separate numbers like "2026 45.00" do not merge into one invalid token.
_RAW_NUMBER_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])("
    r"\d{1,3}(?:[\u00a0\u202f ]\d{3})+(?:[.,]\d{1,3})?"
    r"|\d+(?:[.,'\u2019]\d+)*"
    r")(?![A-Za-z0-9_])"
)

_STANDARD_THOUSANDS_COMMA = re.compile(r"^\d{1,3}(?:,\d{3})+$")
_INDIAN_THOUSANDS_COMMA = re.compile(r"^\d{1,2}(?:,\d{2})*,\d{3}$")
_STANDARD_THOUSANDS_DOT = re.compile(r"^\d{1,3}(?:\.\d{3})+$")
_SPACE_GROUPED = re.compile(r"^\d{1,3}(?:[\s\u00a0\u202f]\d{3})+(?:[.,]\d{1,3})?$")
_APOSTROPHE_GROUPED = re.compile(r"^\d{1,3}(?:['\u2019]\d{3})+(?:[.,]\d{1,3})?$")


def _valid_comma_integer(text: str) -> bool:
    return bool(
        _STANDARD_THOUSANDS_COMMA.fullmatch(text) or _INDIAN_THOUSANDS_COMMA.fullmatch(text)
    )


def _valid_dot_integer(text: str) -> bool:
    return bool(_STANDARD_THOUSANDS_DOT.fullmatch(text))


def _to_decimal(canonical: str) -> Decimal | None:
    try:
        value = Decimal(canonical)
    except InvalidOperation:
        return None
    if not value.is_finite() or value < 0 or value > _MAX_AMOUNT:
        return None
    integer_digits = len(canonical.split(".", 1)[0].lstrip("0") or "0")
    if integer_digits > 12:
        return None
    return value


def _parse_single_separator(token: str, sep: str, exponent: int) -> Decimal | None:
    parts = token.split(sep)
    if len(parts) == 2:
        left, right = parts
        if not left.isdigit() or not right.isdigit():
            return None
        # Exact 3 trailing digits after a single separator is ambiguous across locales:
        # resolve using the currency's ISO-4217 minor-unit exponent.
        if len(right) == 3 and len(left) <= 3:
            if sep == ",":
                # Comma + 3 digits is thousands grouping for 0/2-decimal currencies
                # (e.g., 12,800 JPY or 1,234 USD), and decimal for 3-decimal if no dot?
                # Even in KWD, "1,234" with comma is 1234 unless European comma-decimal.
                return _to_decimal(left + right)
            # Dot + 3 digits:
            if exponent == 3:
                return _to_decimal(f"{left}.{right}")
            if exponent == 0:
                return _to_decimal(left + right)
            # For 2-decimal currencies, e.g. "1.234" without cents is ambiguous (EU 1234 vs 1.234).
            return None
        if 1 <= len(right) <= max(2, exponent):
            return _to_decimal(f"{left}.{right}")
        return None

    # Multiple occurrences of the same separator -> must be valid thousands grouping.
    if sep == "," and _valid_comma_integer(token):
        return _to_decimal(token.replace(",", ""))
    if sep == "." and _valid_dot_integer(token):
        return _to_decimal(token.replace(".", ""))
    return None


def parse_locale_decimal(raw: str, *, currency: str | None = None) -> Decimal | None:
    """Parse one locale-formatted positive numeric token into an exact Decimal."""
    if not isinstance(raw, str):
        return None
    token = raw.strip()
    if not token or token.startswith("-") or token.startswith("+"):
        return None
    exponent = currency_exponent(currency)
    if exponent is None:
        exponent = 2

    if token.isdigit():
        return _to_decimal(token)

    # Space-grouped (e.g., "1 234,56" or "1 234.56" or "1 234")
    if _SPACE_GROUPED.fullmatch(token):
        compact = re.sub(r"[\s\u00a0\u202f]", "", token).replace(",", ".")
        return _to_decimal(compact)

    # Swiss apostrophe-grouped (e.g., "1'234.56" or "1’234,50")
    if _APOSTROPHE_GROUPED.fullmatch(token):
        compact = token.replace("'", "").replace("\u2019", "").replace(",", ".")
        return _to_decimal(compact)

    # Reject any remaining whitespace or apostrophes inside a token.
    if re.search(r"[\s\u00a0\u202f'\u2019]", token):
        return None

    has_dot = "." in token
    has_comma = "," in token

    if has_dot and has_comma:
        last_dot = token.rfind(".")
        last_comma = token.rfind(",")
        if last_dot > last_comma:
            # US / Indian grouping with dot decimal: 1,234.56 or 1,23,456.00 or 1,234.500
            int_part, frac_part = token[:last_dot], token[last_dot + 1 :]
            if (
                "." in int_part
                or not frac_part.isdigit()
                or not 1 <= len(frac_part) <= max(2, exponent)
                or not _valid_comma_integer(int_part)
            ):
                return None
            return _to_decimal(f"{int_part.replace(',', '')}.{frac_part}")
        # European dot-thousands with comma decimal: 1.234,56 or 12.345.678,90
        int_part, frac_part = token[:last_comma], token[last_comma + 1 :]
        if (
            "," in int_part
            or not frac_part.isdigit()
            or not 1 <= len(frac_part) <= max(2, exponent)
            or not _valid_dot_integer(int_part)
        ):
            return None
        return _to_decimal(f"{int_part.replace('.', '')}.{frac_part}")

    if has_comma:
        return _parse_single_separator(token, ",", exponent)
    if has_dot:
        return _parse_single_separator(token, ".", exponent)
    return None


def parse_model_amount_value(value: object, *, currency: str | None = None) -> Decimal | None:
    """Parse a model-supplied canonical amount_value (string or finite non-negative number)."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return _to_decimal(str(value))
    if isinstance(value, float):
        if value < 0 or value != value:  # NaN or negative
            return None
        return _to_decimal(format(value, "f").rstrip("0").rstrip(".") or "0")
    if isinstance(value, str):
        cleaned = value.strip()
        if DECIMAL_AMOUNT_RE.fullmatch(cleaned):
            return _to_decimal(cleaned)
        return parse_locale_decimal(cleaned, currency=currency)
    return None


def extract_numeric_candidates_from_quote(
    quote: str, *, currency: str | None = None
) -> list[Decimal]:
    """Return every valid locale-parsed Decimal found inside ``quote``."""
    if not isinstance(quote, str) or not quote.strip():
        return []
    found: list[Decimal] = []
    for match in _RAW_NUMBER_TOKEN_RE.finditer(quote):
        parsed = parse_locale_decimal(match.group(1), currency=currency)
        if parsed is not None:
            found.append(parsed)
    return found


def format_canonical_decimal(value: Decimal, currency: str | None = None) -> str | None:
    """Format an exact Decimal to its canonical wire string matching ^\\d{1,12}(?:\\.\\d{1,3})?$."""
    if not isinstance(value, Decimal) or not value.is_finite() or value < 0 or value > _MAX_AMOUNT:
        return None
    exponent = currency_exponent(currency)
    if exponent is None:
        exponent = 2
    if exponent == 0:
        if value != value.to_integral_value():
            return None
        rendered = format(value.quantize(Decimal("1")), "f")
    elif exponent == 3:
        quant = Decimal("0.001")
        if value != value.quantize(quant):
            return None
        rendered = format(value.quantize(quant), "f")
    else:
        quant = Decimal("0.01")
        if value != value.quantize(quant):
            return None
        rendered = format(value.quantize(quant), "f")
    return rendered if DECIMAL_AMOUNT_RE.fullmatch(rendered) else None


__all__ = [
    "DECIMAL_AMOUNT_RE",
    "extract_numeric_candidates_from_quote",
    "format_canonical_decimal",
    "parse_locale_decimal",
    "parse_model_amount_value",
]
