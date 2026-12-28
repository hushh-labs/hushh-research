"""Several orders in one email, and a price before a discount. Synthetic emails only."""

import json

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


TWO_ORDERS = (
    "Order #\n113-1111111-1111111\nGrand Total:\n$5.10\n"
    "Order #\n113-2222222-2222222\nGrand Total:\n$60.20\n"
)


def scan(*emails: tuple) -> dict:
    """What the chat tool adds up from (subject, body) or (subject, body, sender) emails."""
    records = []
    for ordinal, (subject, body, *sender) in enumerate(emails, 1):
        email = {"subject": subject, "sender": "Shop", "body": body}
        email |= {"sender": sender[0]} if sender else {}
        records.append(extract_receipt_record(email, ordinal=ordinal))
    return aggregate_receipt_scan(records)


def net(out: dict) -> dict[str, str]:
    return {cur: total["net_spend"] for cur, total in out["totals_by_currency"].items()}


def receipt(order: str, amount: str) -> tuple[str, str]:
    return "Your receipt", f"Order #{order}\nThank you for your payment.\nTotal paid: {amount}"


ORDERED = ("Ordered 2 items", TWO_ORDERS)
FIRST = receipt("113-1111111-1111111", "$5.10")
SECOND = receipt("113-2222222-2222222", "$60.20")


def test_orders_priced_with_a_dollar_sign_join_the_usd_total():
    assert net(scan(ORDERED, receipt("113-9999999-9999999", "$12.00"))) == {"USD": "77.30"}


@pytest.mark.parametrize(
    "body,total",
    [
        ("Subtotal $50.00\nDiscount $5.00\nTotal $45.00\nTip $8.00\nTotal charged $53.00", "53.00"),
        (
            "Subtotal $50.00\nDiscount $5.00\nTotal $45.00\nTip $8.00\nTax $2.00\n"
            "Total charged $55.00",
            "55.00",
        ),
        # The tip is the same as the discount, so the subtotal is charged after all.
        ("Subtotal $50.00\nDiscount $5.00\nTotal $45.00\nTip $5.00\nTotal charged $50.00", "50.00"),
        # The total before the tip is printed again at the end.
        (
            "Subtotal $50.00\nDiscount $5.00\nTotal $45.00\nTip $8.00\nTotal charged $53.00\n"
            "Total $45.00 before tip",
            "53.00",
        ),
        # The total after the discount is printed as a second subtotal.
        (
            "Subtotal $50.00\nDiscount $5.00\nSubtotal $45.00\nTip $8.00\nTotal $53.00",
            "53.00",
        ),
        (
            "Subtotal $50.00\nDiscount $5.00\nSubtotal $45.00\nShipping $7.00\nTax $3.60\n"
            "Total $55.60",
            "55.60",
        ),
        # The list price above also adds up, but it was never paid.
        (
            "List total $60.00\nSale $10.00\nSubtotal $50.00\nDiscount $5.00\nTotal $45.00",
            "45.00",
        ),
    ],
)
def test_what_is_added_after_a_discount_is_counted(body, total):
    assert net(scan(("Thank you for your purchase!", body))) == {"USD": total}


@pytest.mark.parametrize(
    "emails",
    [
        (ORDERED, FIRST, SECOND),
        (SECOND, FIRST, ORDERED),
        (FIRST, ORDERED, SECOND),
        (ORDERED, SECOND),  # Only one of the orders has a receipt.
        (SECOND, ORDERED),
        (ORDERED, receipt("113-2222222-2222222", "$58.00")),  # The order email's amount is kept.
        (ORDERED, (*SECOND, "Shop Payments")),  # The receipt can come under another name.
        # The receipt's own number comes first.
        (ORDERED, ("Your receipt", f"Receipt #R-70012\n{SECOND[1]}")),
    ],
)
def test_an_order_and_its_receipt_are_counted_once(emails):
    out = scan(*emails)
    assert net(out) == {"USD": "65.30"}
    assert out["paid_count"] == 1
    assert out["duplicate_transactions_collapsed"] == len(emails) - 1
    ordered_ref = f"mail:{emails.index(ORDERED) + 1}"
    assert {dup["duplicate_of"] for dup in out["duplicates"]} == {ordered_ref}


@pytest.mark.parametrize(
    "email,total",
    [
        (receipt("113-9999999-9999999", "$60.20"), "125.50"),
        # One listed order and one that is not.
        (("Your receipt", f"{SECOND[1]}\nOrder #113-9999999-9999999"), "125.50"),
        (("Refund for your order", "Order #113-1111111-1111111\nRefunded $5.10"), "60.20"),
    ],
)
def test_other_receipts_and_refunds_still_count(email, total):
    assert net(scan(ORDERED, email)) == net(scan(email, ORDERED)) == {"USD": total}


@pytest.mark.parametrize(
    "paid",
    [
        ("Payment confirmed", SECOND[1]),
        SECOND,
        receipt("113-2222222-2222222", "$58.00"),
    ],
)
def test_one_order_and_its_receipt_are_counted_once(paid):
    one = ("Ordered 1 item", "Order #\n113-2222222-2222222\nGrand Total:\n$60.20")
    assert net(scan(one, paid)) == net(scan(paid, one)) == {"USD": "60.20"}


def test_the_order_list_stays_out_of_what_the_scan_returns():
    out = json.dumps(scan(ORDERED, FIRST, ("Invoice", "Order #113-9999999\nAmount due $4.00")))
    assert "order_ids" not in out and "is_order_email" not in out
