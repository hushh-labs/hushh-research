"""Receipt total candidates keep every digit of Indian and Western grouped amounts."""

from __future__ import annotations

from hushh_mcp.services.gmail_receipt_amounts import SUFFIX_TOTAL, TOTAL, receipt_currency


def _total(text: str) -> tuple[str, str | None]:
    match = TOTAL.search(text)
    assert match is not None
    return match.group(4), receipt_currency(match.group(2), match.group(3), match.group(5))


def test_indian_grouped_and_rs_totals_keep_every_digit():
    # Regression: "₹1,23,456.00" used to be captured as ₹1 and "Rs." was dropped.
    assert _total("Grand total: ₹1,23,456.00") == ("1,23,456.00", "INR")
    assert _total("Order total: Rs. 2,50,000") == ("2,50,000", "INR")
    assert _total("Total paid: INR 1,00,00,000") == ("1,00,00,000", "INR")
    assert _total("Order total: USD 1,234,567.89") == ("1,234,567.89", "USD")
    suffix = SUFFIX_TOTAL.search("Rs. 1,49,999 Paid")
    assert suffix is not None and suffix.group(3) == "1,49,999"
    assert receipt_currency(suffix.group(1), suffix.group(2), suffix.group(4)) == "INR"


def test_unresolved_or_conflicting_currency_stays_unknown():
    # Negative controls: a bare dollar keeps "$", and a symbol that contradicts
    # an explicit code is refused rather than guessed.
    assert _total("Total: $1,234.50") == ("1,234.50", "$")
    assert _total("Order total: USD ₹500") == ("500", None)


def test_phase2_locale_decimal_and_iso4217_money_normalizer():
    from decimal import Decimal

    from hushh_mcp.operons.mail.currency import (
        currency_exponent,
        currency_matches_source,
        is_valid_receipt_currency,
    )
    from hushh_mcp.operons.mail.money_normalizer import (
        format_canonical_decimal,
        parse_locale_decimal,
    )

    assert parse_locale_decimal("1,23,456.00", currency="INR") == Decimal("123456.00")
    assert parse_locale_decimal("1.234,56", currency="EUR") == Decimal("1234.56")
    assert parse_locale_decimal("1'234.56", currency="CHF") == Decimal("1234.56")
    assert parse_locale_decimal("1 234,56", currency="EUR") == Decimal("1234.56")
    assert parse_locale_decimal("12,800", currency="JPY") == Decimal("12800")
    assert parse_locale_decimal("12.500", currency="KWD") == Decimal("12.500")
    assert format_canonical_decimal(Decimal("12800"), "JPY") == "12800"
    assert format_canonical_decimal(Decimal("12.5"), "KWD") == "12.500"
    assert format_canonical_decimal(Decimal("1234.56"), "AED") == "1234.56"
    assert currency_exponent("JPY") == 0
    assert currency_exponent("KWD") == 3
    assert currency_exponent("AED") == 2

    # Negative controls: bogus currency, guessed USD from bare "$", fractional JPY.
    assert is_valid_receipt_currency("XYZ") is False
    assert is_valid_receipt_currency("AED") is True
    assert format_canonical_decimal(Decimal("12800.50"), "JPY") is None
    ok, reason = currency_matches_source("USD", "Total $49.99", "Order confirmation Total $49.99")
    assert ok is False and reason == "ambiguous_dollar_guessed"
    ok_bare, _ = currency_matches_source("$", "Total $49.99", "Order confirmation Total $49.99")
    assert ok_bare is True
    ok_conflict, reason_conflict = currency_matches_source("USD", "Total ₹500", "Total ₹500")
    assert ok_conflict is False and reason_conflict == "currency_conflict"
