"""The native receipt scanner states the final payable total, or says it cannot, and never counts as
paid a receipt whose payment it cannot confirm. Synthetic emails only."""

from decimal import Decimal

import pytest

from hushh_mcp.services.gmail_receipt_scanner import aggregate_receipt_scan, extract_receipt_record


def record(body: str, subject: str = "Your purchase", ordinal: int = 1) -> dict:
    out = extract_receipt_record(
        {
            "subject": subject,
            "sender": "Shop <orders@shop.example>",
            "body": body,
            "attachments": [],
        },
        ordinal=ordinal,
    )
    assert out is not None
    return out


@pytest.mark.parametrize(
    "body,total",
    [
        # The subtotal is printed first, so a first-match reader picks it.
        ("Thank you, you paid.\nSubtotal: $90.00\nTax: $16.20\nTotal: $106.20", "106.20"),
        ("You paid.\nSub total ₹900.00\nGST ₹162.00\nTotal ₹1,062.00", "1062.00"),
        # A fee that is not a tax: still explained by the amounts shown.
        ("Paid.\nSubtotal: INR 900.00\nDelivery: INR 50.00\nTotal paid: INR 950.00", "950.00"),
        # Other layouts and a currency suffix.
        ("Paid.\nSubtotal 90.00 USD\nTax 10.00 USD\nTotal 100.00 USD", "100.00"),
        # One stated amount stays as it was.
        ("Payment received. Total paid: ₹499.00", "499.00"),
    ],
)
def test_the_final_total_wins_over_the_subtotal(body, total):
    out = record(body)
    assert out["amount"] == total
    assert out["amount_basis"] in {"single", "sum_verified"}


def test_the_total_is_verified_by_the_amounts_it_is_made_of():
    out = record("Paid.\nSubtotal: $90.00\nTax: $16.20\nTotal: $106.20")
    assert out["amount_basis"] == "sum_verified"
    assert out["amount_quote"].endswith("$106.20")


def test_an_amount_that_cannot_be_explained_is_not_invented():
    # Two stated totals and nothing that adds up to either: no amount, and the candidates stay visible.
    out = record("Paid.\nSubtotal: $90.00\nTotal: $120.00")
    assert out["amount"] is None
    assert out["currency"] is None
    assert out["amount_basis"] == "ambiguous"
    assert {c["amount"] for c in out["amount_candidates"]} == {"90.00", "120.00"}


def test_a_receipt_with_no_payment_evidence_is_not_a_paid_receipt():
    out = record("Your order summary\nTotal: $25.00", subject="Order summary")
    assert out["amount"] == "25.00"
    assert out["kind"] != "paid_receipt"


def test_paid_totals_only_add_confirmed_payments():
    confirmed = record("Payment successful. Total paid: $10.00", ordinal=1)
    unconfirmed = record("Your order summary\nTotal: $25.00", subject="Order summary", ordinal=2)
    totals = aggregate_receipt_scan([confirmed, unconfirmed])["totals_by_currency"]
    assert totals["USD"]["gross_spend"] == "10.00"
    assert totals["USD"]["paid_count"] == 1


def test_amounts_without_a_confirmed_payment_are_reported_not_added():
    unconfirmed = record("Your order summary\nTotal: $25.00", subject="Order summary")
    out = aggregate_receipt_scan([unconfirmed])
    assert out["totals_by_currency"] == {}
    assert out["unconfirmed_payment_count"] == 1


def test_decimal_math_stays_exact():
    out = record("Paid.\nSubtotal: $0.10\nTax: $0.20\nTotal: $0.30")
    assert Decimal(out["amount"]) == Decimal("0.30")


def test_a_limit_in_a_tax_notice_is_not_an_amount_paid():
    out = record("If you paid more than $600 in interest during 2026, we will send a form.")
    assert out["amount"] is None


@pytest.mark.parametrize(
    "sender,subject,snippet",
    [
        ("Pay <a@pay.example>", "Receipt for your payment to Pay Credit Card", "You paid $100.00"),
        (
            "Pay Credit Card <a@bank.example>",
            "Payment Confirmation",
            "You paid $100.00. Your payment has been applied to your Pay Credit Card account balance.",
        ),
        (
            "Shop Card Support <a@card.example>",
            "Your payment has been received",
            "We've received a payment of $100.00. This payment has been applied to your account already.",
        ),
    ],
)
def test_paying_off_a_card_is_not_counted_as_spending(sender, subject, snippet):
    out = extract_receipt_record(
        {"sender": sender, "subject": subject, "snippet": snippet}, ordinal=1
    )
    assert out is not None and out["kind"] == "card_payment"
    summary = aggregate_receipt_scan([out])
    assert summary["paid_count"] == 0 and summary["totals_by_currency"] == {}


@pytest.mark.parametrize(
    "snippet,total",
    [
        ("You paid $80.00 by credit card. It has been posted to your account.", "80.00"),
        ("Your payment to Power Co with credit card ending 1234 is done. Paid: $80.00", "80.00"),
        ("You paid $42.00. Payment to Netflix with your credit card was successful.", "42.00"),
        ("Payment to Acme Inc by credit card. Amount paid $25.00", "25.00"),
    ],
)
def test_a_bill_paid_by_card_is_still_spending(snippet, total):
    out = extract_receipt_record(
        {
            "sender": "Power Co <a@power.example>",
            "subject": "Payment received",
            "snippet": snippet,
        },
        ordinal=1,
    )
    assert out is not None and out["kind"] == "paid_receipt"
    summary = aggregate_receipt_scan([out])
    assert summary["paid_count"] == 1
    assert summary["totals_by_currency"]["USD"]["net_spend"] == total
