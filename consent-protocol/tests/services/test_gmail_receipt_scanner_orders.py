"""Several orders in one email, and a price before a discount. Synthetic emails only."""

import pytest

from hushh_mcp.services.gmail_receipt_scanner import aggregate_receipt_scan, extract_receipt_record

ORDERS = (
    "Order #\n113-1111111-1111111\nEstimated Grand Total:\n5.10 USD\n"
    "Order #\n113-2222222-2222222\nOrder #\n113-2222222-2222222\nGrand Total:\n60.20 USD\n"
    "Order #\n113-3333333-3333333\nGrand Total:\n10.30 USD\n"
)


def record(subject: str, body: str, **extra) -> dict:
    email = {"subject": subject, "sender": "Shop <orders@shop.example>", "body": body, **extra}
    out = extract_receipt_record(email, ordinal=1)
    assert out is not None
    return out


def test_every_order_in_one_email_is_counted_once():
    out = record("Ordered 4 items: Coffee, and more", ORDERS)
    assert (out["kind"], out["amount"], out["currency"]) == ("paid_receipt", "75.60", "USD")
    assert aggregate_receipt_scan([out])["totals_by_currency"]["USD"]["net_spend"] == "75.60"


@pytest.mark.parametrize(
    "subject,body,extra",
    [
        ("Ordered 4 items", ORDERS + "Order #\n113-4444444-4444444\n", {}),  # No total for one.
        ("Ordered 4 items", ORDERS, {"body_truncated": True}),  # The rest may hold another order.
        ("Shipped 4 items", ORDERS, {}),  # Already counted when it was ordered.
    ],
)
def test_orders_that_are_unclear_or_already_counted_add_nothing(subject, body, extra):
    out = record(subject, body, **extra)
    assert (out["kind"], out["amount"]) == ("order_update", None)


@pytest.mark.parametrize(
    "discount,total",
    [("Total Discounts\n-$2.50", "25.50"), ("Discount: $4.99", "23.01")],
)
def test_the_total_after_a_discount_is_what_was_paid(discount, total):
    body = f"$14.00\n$14.00\nSubtotal\n$28.00\n{discount}\nTotal\n${total}"
    assert record("Thank you for your purchase!", body)["amount"] == total


def test_a_smaller_total_that_no_discount_explains_is_not_used():
    body = "Subtotal $28.00\nShipping $2.00\nTotal $30.00\nTotal $25.50 with our card"
    assert record("Thank you for your purchase!", body)["amount"] == "30.00"
