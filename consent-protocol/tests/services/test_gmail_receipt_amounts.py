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


def test_attached_currency_tokens_never_corrupt_or_fabricate_decimals():
    from decimal import Decimal

    from hushh_mcp.operons.mail.money_normalizer import (
        extract_numeric_candidates_from_quote,
        parse_locale_decimal,
    )
    from hushh_mcp.operons.mail.receipt_grounding_plugin import (
        validate_line_items,
        verify_grounded_money,
    )

    attached_cases = (
        ("USD49.99", "USD", Decimal("49.99"), "49.99"),
        ("Rs1,23,456.78", "INR", Decimal("123456.78"), "123456.78"),
        ("EUR120,50", "EUR", Decimal("120.50"), "120.50"),
        ("120.50EUR", "EUR", Decimal("120.50"), "120.50"),
        ("RM45.00", "MYR", Decimal("45.00"), "45.00"),
        ("KD12.500", "KWD", Decimal("12.500"), "12.500"),
        ("CHF1'234.50", "CHF", Decimal("1234.50"), "1234.50"),
        ("120kr", "SEK", Decimal("120"), "120.00"),
        ("Rs500", "INR", Decimal("500"), "500.00"),
        ("SFr. 1'234.50", "CHF", Decimal("1234.50"), "1234.50"),
        ("SFR.120.50", "CHF", Decimal("120.50"), "120.50"),
        ("sfr.45.00", "CHF", Decimal("45.00"), "45.00"),
    )
    for token, curr, expected_dec, expected_wire in attached_cases:
        nums = extract_numeric_candidates_from_quote(token, currency=curr)
        assert nums == [expected_dec], f"failed for {token}: got {nums}"
        ctx = f"Order total {token}" + (f" ({curr})" if curr == "SEK" else "")
        res = verify_grounded_money(
            {"amount_value": expected_wire, "currency_code": curr, "amount_quote": token},
            {"body": ctx},
        )
        assert (res.amount_decimal, res.currency) == (expected_wire, curr), f"failed {token}: {res}"

    # Negative controls: never fabricate truncated trailing groups or match order IDs / ISO dates.
    assert extract_numeric_candidates_from_quote("INV12345") == []
    assert extract_numeric_candidates_from_quote("INV1,234.56") == []
    assert extract_numeric_candidates_from_quote("2026-10-09") == []
    assert extract_numeric_candidates_from_quote("foo_123.45") == []
    assert Decimal("99") not in extract_numeric_candidates_from_quote("USD49.99", currency="USD")
    assert Decimal("120") not in extract_numeric_candidates_from_quote("120.50EUR", currency="EUR")
    assert Decimal("500") not in extract_numeric_candidates_from_quote("KD12.500", currency="KWD")

    # Comma-decimal 3-decimal currencies: TND 12,500 and 1.234,500 parse accurately;
    # ambiguous KWD 12,500 never inflates 1000x.
    assert parse_locale_decimal("12,500", currency="TND") == Decimal("12.500")
    assert parse_locale_decimal("1.234,500", currency="TND") == Decimal("1234.500")
    assert parse_locale_decimal("12,500", currency="KWD") is None
    assert parse_locale_decimal("0,500", currency="KWD") == Decimal("0.500")
    assert parse_locale_decimal("12.500", currency="BHD") == Decimal("12.500")
    assert parse_locale_decimal("50,000", currency="KRW") == Decimal("50000")
    assert parse_locale_decimal("150,000", currency="VND") == Decimal("150000")

    # $0.00 free trial & negative refund magnitude.
    free = verify_grounded_money(
        {"amount_value": "0.00", "currency_code": "$", "amount_quote": "Total due: $0.00"},
        {"body": "Free trial confirmed. Total due: $0.00"},
    )
    assert (free.amount_decimal, free.currency) == ("0.00", "$")
    refund = verify_grounded_money(
        {"amount_value": "49.99", "currency_code": "$", "amount_quote": "Refunded: -$49.99"},
        {"body": "Refund processed. Refunded: -$49.99"},
    )
    assert (refund.amount_decimal, refund.currency) == ("49.99", "$")

    # Line-item amount grounding: strip hallucinated amounts while keeping grounded descriptions.
    lines = validate_line_items(
        [
            {"description": "Espresso Beans", "quantity": 1, "amount_decimal": "14.50"},
            {"description": "Oat Milk", "quantity": 2, "amount_decimal": "999.99"},
        ],
        {"body": "Espresso Beans $14.50\nOat Milk $4.25\nTotal $23.00"},
        "USD",
    )
    assert len(lines) == 2
    assert lines[0] == {"description": "Espresso Beans", "quantity": 1, "amount_decimal": "14.50"}
    assert lines[1] == {"description": "Oat Milk", "quantity": 2, "amount_decimal": None}


def test_unanchored_prefixes_iso_english_collisions_cny_dual_fx_and_space_grouped():
    from hushh_mcp.operons.mail.currency import (
        currency_matches_source,
        detect_quote_currencies,
        normalize_currency_code,
    )
    from hushh_mcp.operons.mail.receipt_grounding_plugin import verify_grounded_money

    # Anchored dollar prefixes: words ending in r/s/a/us/c + $ stay bare '$'.
    for attached in ("Order$49.99", "Items$20.00", "Extra$5.00", "Plus$10.00", "Basic$12.00"):
        codes, bare, _yen, _kr = detect_quote_currencies(attached)
        assert codes == set() and bare is True, f"misclassified {attached}: {codes}"
        ok, reason = currency_matches_source("$", attached, attached)
        assert ok is True and reason is None

    # English-word ISO collisions never trigger currency_conflict or currency_not_in_source.
    for curr, quote, ctx in (
        ("$", "ALL ITEMS TOTAL: $49.99", "ALL ITEMS TOTAL: $49.99"),
        ("$", "TRY PRIME $14.99", "TRY PRIME $14.99"),
        ("EUR", "SHOWER GEL €8.99", "SHOWER GEL €8.99"),
        ("GBP", "TOP UP £20.00", "TOP UP £20.00"),
        ("AED", "Amount: 150.00", "ALL RIGHTS RESERVED. Amount (AED): 150.00"),
        ("TRY", "Total: TRY 149.90", "Total: TRY 149.90"),
        ("TRY", "Total: 149.90 TRY", "Total: 149.90 TRY"),
    ):
        ok, reason = currency_matches_source(curr, quote, ctx)
        assert ok is True and reason is None, f"failed ({curr}, {quote}): {reason}"

    # Case-insensitive SFr. / SFR. / sfr.
    assert normalize_currency_code("SFr.") == "CHF"
    assert normalize_currency_code("SFR.") == "CHF"
    assert normalize_currency_code("sfr.") == "CHF"

    # Chinese yuan '¥' with 元 / 人民币 / fractional decimal resolves to CNY, not forced JPY.
    ok_cny, _ = currency_matches_source("CNY", "合计 ¥88.50元", "订单合计 ¥88.50元")
    ok_jpy_wrong, _ = currency_matches_source("JPY", "合计 ¥88.50元", "订单合计 ¥88.50元")
    assert ok_cny is True and ok_jpy_wrong is False

    # Dual-currency FX quote accepts USD (with USD context), '$', and EUR without false conflict,
    # while contradictory single-amount "EUR $500" still fails with currency_conflict.
    fx_quote = "Charged EUR 100.00 (Billed on card: $108.50)"
    fx_ctx = f"Card billing currency: USD. {fx_quote}"
    assert (
        verify_grounded_money(
            {"amount_value": "108.50", "currency_code": "USD", "amount_quote": fx_quote},
            {"body": fx_ctx},
        ).amount_decimal
        == "108.50"
    )
    assert currency_matches_source("$", fx_quote, fx_quote)[0] is True
    assert currency_matches_source("EUR", fx_quote, fx_quote)[0] is True
    bad_single, bad_reason = currency_matches_source("$", "Total: EUR $500", "Total: EUR $500")
    assert bad_single is False and bad_reason == "currency_conflict"

    # Space-grouped European totals in deterministic regex candidates.
    assert _total("Total: 1 234,56 €") == ("1 234,56", "EUR")
    suffix = SUFFIX_TOTAL.search("1 234,56 € Paid")
    assert suffix is not None and suffix.group(3) == "1 234,56"
    assert receipt_currency(suffix.group(1), suffix.group(2), suffix.group(4)) == "EUR"
