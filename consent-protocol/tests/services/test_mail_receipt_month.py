"""What a month of receipts adds up to, by fixed rules. Every shop and email here is made up."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal

import pytest

import hushh_mcp.services.gmail_live_receipts_service as live
from hushh_mcp.services import mail_receipt_month as month
from tests.services.test_gmail_receipt_live_service import (  # noqa: F401
    _message,
    _service,
    receipt_owner_locks,
)

NOT = None


@pytest.fixture(autouse=True)
def no_model(monkeypatch):
    def refuse(*_args, **_kwargs):
        raise AssertionError("a receipt asked a model")

    for name in ("load_email_gene", "run_email_gene", "run_receipt_batches"):
        monkeypatch.setattr(live, name, refuse)


def _mail(subject, shop, body, *, sender=None, at=0, **more):
    stem = "".join(filter(str.isalnum, shop.casefold()))
    message = _message(
        "m-1", subject=subject, sender=sender or f"{shop} <hello@{stem}.zz>", body=body, **more
    )
    return {**message, "internalDate": str(int(message["internalDate"]) + at * 1000)}


def _sum(*mail):
    result = month.add_up([r for r in map(month.read_receipt, mail) if r])
    net = {row["currency"]: row["amount"] for row in result["net"]}
    # What the owner is shown is the sum: the counted rows add up to it, and every other row says why.
    rows = result.pop("rows")
    counted = [row for row in rows if not row["not_counted"]]
    shown = {}
    for row in counted:
        shown[row["currency"]] = shown.get(row["currency"], Decimal(0)) + Decimal(row["amount"])
    assert shown == {currency: Decimal(amount) for currency, amount in net.items()}
    assert (len(counted), len(rows) - len(counted)) == (result["counted"], result["not_counted"])
    return net, result


# (what was spent, subject, shop, body). `NOT` means it must never be counted.
AWKWARD = [
    (24.60, "Your receipt from Blue Fern Cafe", "Blue Fern Cafe", "Subtotal $20.00\nTax $1.60\nTip $3.00\nTotal $24.60\nVisa ending 1111"),
    (58.20, "Order confirmed", "Oak Lane", "Subtotal $50.00\nShipping $8.20\nOrder total $58.20\nOrder #OL-88213. Thank you for your order!"),
    (1240.00, "Payment receipt", "Dr Lee Dental", "You paid $1,240.00 on Dec 3.\nAmount paid: $1,240.00\nBalance due: $0.00"),
    (NOT, "Your free trial has started", "Streambox", "Your trial is free for 7 days. After that you will be charged. Total: $14.99 per month."),
    (NOT, "Your payment was declined", "Gridphone", "We could not charge your card. Amount due: $45.00. Payment failed."),
    (NOT, "You sold an item! Payment received", "Marketly", "You sold: desk lamp. Payment received: $35.00 from your customer."),
    (NOT, "Winter sale: save on your next order", "Oak Lane", "Spend more, save more. Order total over $75.00 gets free delivery. Unsubscribe"),
    (NOT, "Your cart is waiting", "Oak Lane", "You left something behind. Cart total: $64.00. Complete your order today."),
    (NOT, "Estimate 2231 from Hill Roofing", "Hill Roofing", "Estimate total: $4,800.00. Reply to accept."),
    (NOT, "Your order has shipped", "Oak Lane", "Order #OL-88213 has shipped. Order total: $58.20. Track your parcel."),
    (NOT, "Fwd: Order confirmation", "Maya F", "---------- Forwarded message ---------\nThank you for your order. Order number: ZK99881 Total: $90.00"),
    (NOT, "Transfer complete", "First Harbor Bank", "You transferred money to Savings. Transaction ID: TR889911\nTotal: $500.00"),
    (NOT, "Your card statement is ready", "Harbor Card", "Statement balance: $912.10. Minimum payment due Jan 4. Amount due: $35.00"),
    (NOT, "Your refund is on its way", "Oak Lane", "We have refunded your return. Order number: OL88213\nTotal: $22.00"),
    (NOT, "Order cancelled", "Oak Lane", "Your order number: OL90001 was cancelled. Order total: $40.00. You were not charged."),
    (9.99, "Your subscription renewed", "Notely", "Your monthly plan renewed. Amount charged: $9.99. Next renewal Jan 22. Cancel anytime."),
    (NOT, "Beleg fuer Ihre Bestellung", "Buchhaus", "Vielen Dank fuer Ihre Bestellung. Bestellnummer: BH22119\nGesamtbetrag: 43,50 EUR"),
    (1499.00, "Payment successful", "Rapid Mart", "Order ID: RM556677\nAmount Paid: Rs. 1,499.00"),
    (310.40, "Your booking is confirmed", "Skylark Air", "Booking reference QX7PLM. Total charged: $310.40 to Visa 1111."),
    (NOT, "Your booking is confirmed", "Harbor Inn", "Confirmation 88121. Total: $420.00. Pay at the property when you arrive."),
    (NOT, "Thank you for your donation", "River Trust", "Thank you for your gift of $25.00. This is your receipt for tax purposes."),
    (NOT, "Your grocery order is complete", "Green Basket", "Estimated total: $35.00\nFinal total: $32.00\nOrder #GB-55120. Charged to Visa 1111. Thanks for your order"),
    (NOT, "Your gift card has a balance", "Oak Lane", "Gift card balance. Total: $50.00. Use it on your next order."),
    (NOT, "Year in review: your spending", "Harbor Card", "You paid 41 shops this year. Total: $18,220.00. See your summary."),
    (NOT, "Invoice 5512 from Studio Pine", "Studio Pine", "Invoice number: 5512A\nInvoice total: $640.00\nPlease pay within 30 days."),
    (18.75, "Your Thursday evening trip", "Metro Rides", "Thanks for riding, Sam. Total $18.75. Trip fare $16.00, tip $2.75. Visa 1111"),
    (NOT, "Price change to your plan", "Streambox", "From Feb 1 your plan goes up. New total: $17.99 a month."),
    (NOT, "Ravi paid you $30.00", "Paywell", "Ravi paid you. Transaction ID: PW1188221\nTotal: $30.00"),
    (120.00, "Payment confirmation", "City Water", "We received your payment. Thank you for paying your water bill. Payment received: $120.00"),
    (NOT, "Receipt for your order", "Oak Lane", "Order total: $75.00\nGift card: -$15.00\nAmount paid: $60.00\nOrder #OL-90102"),
    (12.99, "Your Streambox receipt", "Streambox", "Thank you. You paid $12.99 for your monthly plan.\nReceipt number: STR4100\nAmount paid: $12.99\nYour plan renews every month."),
    (NOT, "Your Harbor Card receipt", "Harbor Card", "Amount paid: $500.00. Thank you for paying your card balance."),
    (NOT, "Receipt for your transfer", "Harbor Bank", "You paid Ravi. Amount paid: $80.00"),
    (NOT, "Your loan receipt", "Harbor Loans", "Amount paid: $310.00. Remaining loan: $4,000"),
    (NOT, "Receipt submitted", "Spendly", "Your expense was submitted. Total: $42.00"),
    (NOT, "Your donation receipt", "River Trust", "Total: $25.00. Thank you for the donation."),
    (NOT, "Your receipt from Corner Shop", "Corner Shop", "Total $20.00\nRefunded $20.00"),
    (NOT, "Your receipt from Corner Shop", "Corner Shop", "Paid by Ravi for you. Total $20.00"),
    (NOT, "Your receipt from Corner Shop", "Corner Shop", "Total $20.00\nTotal €18.40"),
    (NOT, "Your receipt from Corner Shop", "Corner Shop", "Total $0.00\nThank you."),
    (NOT, "Your receipt from Corner Shop", "Corner Shop", "Total $20.00\nThis is an authorization hold and not a final charge."),
    (NOT, "Your receipts for December", "Corner Shop", "Order #CS-10021 $12.00. Order #CS-10022 $8.00. Total: $20.00"),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order #OL-88214. Order total $58.20. Your card will be charged when it ships."),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order #OL-88215. Order total $58.20. Pay on delivery."),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order #OL-88216. Order total $58.20. Awaiting your bank transfer."),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order total $58.20."),
    (NOT, "How was your order?", "Oak Lane", "Order #OL-88217. Order total $58.20. Tell us how we did."),
    (NOT, "Order received", "Oak Lane", "You have a new order from your customer. Thank you for shopping. Order #OL-88218. Order total $58.20."),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order #OL-88219. Order total $58.20. Paid in 4 installments."),
    (20.00, "Your receipt from Corner Shop", "Corner Shop", "Total $20.00\nSubscribe monthly and save."),
    (NOT, "Your order is out for delivery", "Oak Lane", "It leaves today."),
    (NOT, "Delivery attempted: order not delivered", "Oak Lane", "Order #OL-88220. We attempted delivery."),
    # Paying a card, a promise to pay, and money coming back are not purchases.
    (NOT, "Your receipt", "First Bank", "Amount paid: $1,500.00 to Visa ending 4421"),
    (NOT, "Your receipt from Harbor Card", "Harbor Card", "We received your payment. Amount paid: $950.00"),
    (NOT, "Your receipt", "Metro Power", "Your payment is scheduled. Amount charged: $84.10 on Jan 5."),
    (NOT, "Your receipt from City Parking", "City Parking", "Violation fee. Total $65.00. Pay by January 5."),
    (NOT, "Your receipt from Lee Studio", "Lee Studio", "Please pay $300.00. Total $300.00. Paid with card options are available."),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order #OL-88221. Order total $58.20. You won’t be charged until it ships."),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order #OL-88222. Order total $58.20. We haven't charged your card yet."),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order #OL-88223. Order total $58.20. You will pay the courier in cash."),
    (NOT, "Order confirmed", "Oak Lane", "Thank you for your order. Order #OL-88224. Total tax $1.60."),
    (NOT, "Your receipt from Blue Fern", "Blue Fern", "Total $24.60. Refund: $24.60 to Visa 1111."),
    (NOT, "Your receipt from Blue Fern", "Blue Fern", "Refund amount $24.60. Total $24.60."),
    (NOT, "Your receipt from Blue Fern", "Blue Fern", "Total $24.60. We've sent your money back."),
    (NOT, "Your receipt from Blue Fern", "Blue Fern", "Total -$24.60. Paid with Visa."),
    (NOT, "Your receipt from Blue Fern", "Blue Fern", "Alex paid with Visa. Total $24.60"),
]  # fmt: skip


@pytest.mark.parametrize("number", range(len(AWKWARD)))
def test_only_money_the_owner_spent_is_counted(number):
    spent, *mail = AWKWARD[number]
    net, result = _sum(_mail(*mail))
    if spent is NOT:
        # Money that came back may be taken off. It is never added.
        assert all(Decimal(amount) < 0 for amount in net.values())
    else:
        assert [Decimal(amount) for amount in net.values()] == [Decimal(str(spent))]
        assert (result["counted"], result["not_counted"]) == (1, 0)


@pytest.mark.parametrize(
    ("subject", "sender", "body", "want"),
    [
        ("Your receipt from Pinewood Labs #1234-5678", "Pinewood Labs <receipts@stripe.com>", "Receipt number 1234-5678\nInvoice number AB12-0003\nTotal $20.00\nAmount paid $20.00", {"$": "20.00"}),
        ("Receipt for your payment to Oak Lane", "service@paypal.com <service@paypal.com>", "You paid $31.50 USD to Oak Lane\nTransaction ID: 8AB12345CD678901E\nTotal $31.50 USD\nThis charge will appear on your credit card statement as PAYPAL", {"USD": "31.50"}),
        ("Receipt from Blue Fern Cafe", "Blue Fern Cafe <receipts@squareup.com>", "How was your experience?\nTotal $12.40\nVisa 1111\nAuthorization code 012345", {"$": "12.40"}),
        ("Your receipt from Orchard.", "Orchard <no_reply@orchard.zz>", "Cloud 200GB Monthly\nRenews Jan 1, 2027 $2.99\nTOTAL $2.99\nYou can cancel your subscription in Settings.", {"$": "2.99"}),
        ("Your Craftly receipt", "Craftly <hello@craftly.zz>", "Order #3344556677\nItem total $30.00\nDiscount -$3.00\nOrder total $27.00\nCharged to Visa 1111", {"$": "27.00"}),
        ("Your Quickbite order was delivered", "Quickbite <noreply@quickbite.zz>", "Order No: 1234567890\nOrder Total: ₹340.00\nPaid Via Credit/Debit card", {"INR": "340.00"}),
    ],
)  # fmt: skip
def test_everyday_receipts_are_counted(subject, sender, body, want):
    assert _sum(_mail(subject, "", body, sender=sender))[0] == want


@pytest.mark.parametrize("label", ["OrderNumber", "InvoiceNo", "ReceiptID", "TransactionId"])
def test_a_number_label_written_as_one_word_is_read(label):
    paid = _mail("Your receipt from Oak Lane", "Oak Lane", f"Thank you for your payment. {label}: OL20919\nTotal paid: $42.00")  # fmt: skip
    net, result = _sum(paid)
    assert list(net.values()) == ["42.00"] and result["counted"] == 1


def test_a_refund_is_taken_off():
    refund = _mail("Your refund from Oak Lane", "Oak Lane", "We have refunded you $42.00. Order number: OL20919")  # fmt: skip
    assert _sum(refund)[0] == {"$": "-42.00"}
    assert _sum(refund, _mail(*AWKWARD[1][1:]))[0] == {"$": "16.20"}


ORDER = "Order total $58.20\nOrder #OL-88213. Thank you for your order!"


def test_an_order_and_its_receipt_are_one_purchase():
    order = _mail("Order confirmed", "Oak Lane", ORDER)
    for receipt in (
        _mail("Your receipt from Oak Lane", "Oak Lane", "Order #OL-88213\nTotal $58.20\nVisa 1111", at=90000),
        _mail("Your receipt from Oak Lane", "Oak Lane", "Total $58.20\nVisa 1111", at=60),
        _mail("Receipt for your payment to Oak Lane", "", "You paid $58.20 USD to Oak Lane\nTransaction ID: 8AB12345CD678901E\nTotal $58.20 USD", sender="service@paypal.com <service@paypal.com>", at=60),
    ):  # fmt: skip
        for mail in ((order, receipt), (receipt, order)):
            net, result = _sum(*mail)
            assert (list(net.values()), result["counted"]) == (["58.20"], 1)


def test_purchases_that_only_look_alike_are_each_counted():
    coffee = ("Your receipt from Blue Fern Cafe", "Blue Fern Cafe", "Total $4.50\nVisa 1111")
    tea = ("Your receipt from Red Leaf", "Red Leaf", "Total $4.50\nVisa 1111")
    other = _mail("Order confirmed", "Oak Lane", ORDER.replace("88213", "88214"), at=60)
    assert _sum(_mail(*coffee), _mail(*coffee, at=60), _mail(*tea, at=90))[0] == {"$": "13.50"}
    assert _sum(_mail("Order confirmed", "Oak Lane", ORDER), other)[0] == {"$": "116.40"}


def test_two_receipts_and_one_order_are_two_purchases():
    receipt = ("Your receipt from Oak Lane", "Oak Lane", "Total $58.20\nVisa 1111")
    mail = [_mail("Order confirmed", "Oak Lane", ORDER), _mail(*receipt, at=60), _mail(*receipt, at=120)]  # fmt: skip
    assert _sum(*mail)[0] == {"$": "116.40"}


def test_currencies_stay_apart_and_a_bare_dollar_is_never_given_a_country():
    def paid(amount, at):
        return _mail("Your receipt from Red Leaf", "Red Leaf", f"Total {amount}\nVisa 1111", at=at)

    assert _sum(paid("$5.00", 0), paid("CAD 7.00", 9), paid("€3.00", 18))[0] == {"CAD": "7.00", "$": "5.00", "EUR": "3.00"}  # fmt: skip


DAY = 86400
OL = "Order #OL-88213"
# (what it adds up to, counted, not counted, the emails). Each was once added up wrong.
MONTHS = {
    "ordinary words are not order numbers": ("95.00", 2, 0, [
        ("Order confirmed", "Oak Lane", "We got your order. Thank you for your order!\nOrder number: 5001\nOrder total: $20.00", 0),
        ("Order confirmed", "Oak Lane", "We got your order. Thank you for your order!\nOrder number: 5002\nOrder total: $75.00", 5 * DAY)]),
    "two visits to a cafe": ("36.00", 2, 0, [
        ("Your receipt from Blue Fern", "Blue Fern", "Keep this receipt. Thanks\nTotal $5.00", 0),
        ("Your receipt from Blue Fern", "Blue Fern", "Keep this receipt. Thanks\nTotal $31.00", 9 * DAY)]),
    "a partial refund": ("48.20", 2, 0, [
        ("Order confirmed", "Oak Lane", ORDER, 0),
        ("Your refund from Oak Lane", "Oak Lane", f"We have refunded you $10.00.\n{OL}\nOrder total: $58.20\nRefund amount: $10.00", DAY)]),
    "a refund that names only the order's total": ("58.20", 1, 1, [
        ("Order confirmed", "Oak Lane", ORDER, 0),
        ("Your refund from Oak Lane", "Oak Lane", "We have refunded part of your order.\nOrder #ZZ-1\nOrder total: $58.20", DAY)]),
    "two refunds of one order": ("23.20", 3, 0, [
        ("Order confirmed", "Oak Lane", ORDER, 0),
        ("Your refund from Oak Lane", "Oak Lane", f"We have refunded you $10.00.\n{OL}", DAY),
        ("Your refund from Oak Lane", "Oak Lane", f"We have refunded you $25.00.\n{OL}", 2 * DAY)]),
    "a refund told twice": ("48.20", 2, 0, [
        ("Order confirmed", "Oak Lane", ORDER, 0),
        ("Your refund from Oak Lane", "Oak Lane", f"We have refunded you $10.00.\n{OL}", DAY),
        ("Your refund is complete", "Oak Lane", f"$10.00 has been refunded to your Visa.\n{OL}", 2 * DAY)]),
    "a cancelled order": (None, 0, 1, [
        ("Order confirmed", "Oak Lane", ORDER, 0),
        ("Your order has been cancelled", "Oak Lane", f"{OL} was cancelled. You were not charged.", DAY)]),
    "a declined payment": (None, 0, 1, [
        ("Order confirmed", "Oak Lane", ORDER, 0),
        ("Your payment was declined", "Oak Lane", f"We could not charge your card. {OL}", DAY)]),
    "a payment that worked the second time": ("58.20", 1, 0, [
        ("Your payment was declined", "Oak Lane", f"We could not charge your card. {OL}", 0),
        ("Order confirmed", "Oak Lane", ORDER, DAY)]),
    "one order paid in two shipments": ("58.20", 2, 0, [
        ("Order confirmed", "Oak Lane", ORDER, 0),
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $30.00\nVisa 1111", DAY),
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $28.20\nVisa 1111", 2 * DAY)]),
    "a corrected receipt": ("61.20", 1, 0, [
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $58.20\nVisa 1111", 0),
        ("Your CORRECTED receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $61.20\nVisa 1111", DAY)]),
    "a corrected receipt the rules cannot read": ("58.20", 1, 1, [
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $58.20\nVisa 1111", 0),
        ("Your updated receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $61.20\nVisa 1111", DAY)]),
    "two orders of one price": ("40.00", 2, 0, [
        ("Order confirmed", "Oak Lane", "Thank you for your order! Order #OL-11111\nOrder total $20.00", 0),
        ("Your receipt from Oak Lane", "Oak Lane", "Order #OL-22222\nTotal $20.00\nVisa 1111", DAY)]),
    "two shops of one price": ("40.00", 2, 0, [
        ("Order confirmed", "Oak Lane", "Thank you for your order! Order #OL-11111\nOrder total $20.00", 0),
        ("Your receipt from Notely Inc. #1234-5678", "Notely Inc. <receipts@stripe.com>", "Receipt number 1234-5678\nAmount paid $20.00", 60)]),
    "a summary of receipts": (None, 0, 0, [
        ("Your monthly receipt summary", "Metro Rides", "Total charged: $310.00", 0),
        ("Your December receipts", "Spendly", "Total paid: $900.00", 1)]),
    "charges still to come": (None, 0, None, [
        ("Your upcoming receipt", "Notely", "We will charge your card on Jan 3.\nTotal: $9.99", 0),
        ("Your receipt from Notely", "Notely", "We'll charge your card on Jan 3.\nTotal: $9.99", 1),
        ("Your Notely receipt preview", "Notely", "Your plan renews on Jan 3.\nTotal: $99.00", 2)]),
    "refunds without a labelled total": ("-19.99", 2, 0, [
        ("Refund from Notely", "Notely", "A refund of $9.99 has been issued.\nAmount refunded: $9.99", 0),
        ("Your refund is complete", "Oak Lane", "$10.00 has been refunded to your Visa.\nTotal refund: $10.00", 1)]),
    "payments without a labelled total": (None, 0, 2, [
        ("You paid Oak Lane", "Oak Lane", "You paid $12.00", 0),
        ("Payment received - thank you", "Lee Studio", "We received your payment of $45.00", 1)]),
    "ordinary footers": ("80.00", 4, 0, [
        ("Your receipt from Red Leaf", "Red Leaf", f"Total: $20.00\nVisa 1111\n{footer}", at)
        for at, footer in enumerate(("Download our app for faster checkout", "Read our privacy statement", "Earn credit on your next order", "Returns are due within 30 days"))]),
}  # fmt: skip


PAID = f"Thank you for your order. {OL}\nAmount paid: $58.20"
MONTHS |= {
    f"a real receipt called {subject}": ("58.20", 1, 0, [(subject, "Oak Lane", PAID, 0)])
    for subject in ("Your order summary", "Your Oak Lane trip summary", "Payment receipt and order summary", "Your receipt - Sneak Preview tickets", "Your receipt and cancellation policy")
}  # fmt: skip
FIRST = ("Order confirmed", "Oak Lane", ORDER, 0)
MONTHS |= {
    "a refund beside the order's bare total": ("58.20", 1, 1, [
        FIRST, ("Your refund from Oak Lane", "Oak Lane", f"We've refunded you for one item ($10.00).\n{OL}\nTotal: $58.20", DAY)]),
    "one refund told twice without a number": ("-10.00", 1, 1, [
        ("Your refund from Oak Lane", "Oak Lane", "We have refunded you.\nRefund amount: $10.00", 0),
        ("Refund processed", "Oak Lane", "We have refunded you.\nRefund amount: $10.00", DAY)]),
    "one refund told by the shop and PayPal": ("-10.00", 1, 1, [
        ("Your refund from Oak Lane", "Oak Lane", "We have refunded you.\nRefund amount: $10.00", 0),
        ("Refund from Oak Lane", "service@paypal.com <service@paypal.com>", "Oak Lane has refunded you.\nRefund amount: $10.00", 60)]),
    "one refund told by the shop and the bank": ("-10.00", 1, 1, [
        ("Your refund from Oak Lane", "Oak Lane", "We have refunded you.\nRefund amount: $10.00", 0),
        ("Refund credited", "Harbor Bank", "Your account was credited.\nRefund amount: $10.00", DAY)]),
    "money that is not a purchase coming back": (None, 0, 0, [
        ("Your tax refund has been issued", "State Revenue", "Refund amount: $2,000.00", 0),
        ("You issued a refund", "Marketly", "You've refunded your buyer.\nRefund amount: $35.00", 1)]),
    "refunds in other words": ("-60.00", 3, 0, [
        ("Your refund", "Oak Lane", "We've refunded $10.00.\nIf you don't see your refund in 10 days, contact your bank.", 0),
        ("Refund complete", "Red Leaf", "Your $20.00 refund is complete.", 1),
        ("Refund issued", "Notely", "A refund of $30.00 was issued to Visa 1111.", 2)]),
    "order numbers written without a space": ("40.00", 2, 0, [
        ("Order confirmed", "Oak Lane", "Thank you for your order! Order#11111\nOrder total: $20.00", 0),
        ("Your receipt from Oak Lane", "Oak Lane", "Order#22222\nAmount paid: $20.00", 60)]),
    "a second total that does not say why": ("23.45", 1, 1, [
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $23.45\nVisa 1111", 0),
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $27.45\nVisa 1111", 3600)]),
    "two equal parts of one order": ("58.20", 2, 0, [
        FIRST, ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $29.10\nVisa 1111", DAY),
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $29.10\nVisa 1111", 2 * DAY)]),
    "a receipt sent again": ("58.20", 1, 0, [
        FIRST, ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $58.20\nVisa 1111", DAY),
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nTotal $58.20\nVisa 1111", 2 * DAY)]),
    "a cancellation without a number": (None, 0, 1, [
        FIRST, ("Your order has been cancelled", "Oak Lane", "Your order was cancelled. You were not charged.\nOrder total: $58.20", DAY)]),
    "a cancellation that says nothing more": ("58.20", 1, 1, [
        FIRST, ("Your order has been cancelled", "Oak Lane", "Your order was cancelled. You were not charged.", DAY)]),
    "a booking that can be cancelled": ("412.00", 1, 0, [
        ("Booking confirmed - free cancellation", "Harbor Inn", "Amount paid: $412.00", 0)]),
    "a subject that may mean not paid yet": (None, 0, 1, [
        ("Your receipt: Reminder app Pro", "Oak Lane", PAID, 0)]),
    "a tax footer": ("20.00", 1, 0, [
        ("Your receipt from Red Leaf", "Red Leaf", "Total $20.00\nVisa 1111\nWe charge sales tax where required.", 0)]),
}  # fmt: skip


SHIPPING = "We'll email you when your order has shipped."
BACK = f"We have refunded you.\n{OL}\nRefund amount: $10.00"
MONTHS |= {
    "a refund with a customer number": ("48.20", 2, 0, [
        FIRST, ("Your refund from Oak Lane", "Oak Lane", f"{BACK}\nYour customer number: 448812", DAY)]),
    "a new total beside a shipping line": ("58.20", 1, 1, [
        ("Order confirmed", "Oak Lane", f"{ORDER}\n{SHIPPING}", 0),
        ("Order confirmed", "Oak Lane", f"Thank you for your order! {OL}\nOrder total $40.00\nAn item was unavailable.\n{SHIPPING}", DAY)]),
    "two equal parts and no order": ("29.10", 1, 1, [
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nAmount paid: $29.10\nShipment 1 of 2", 0),
        ("Your receipt from Oak Lane", "Oak Lane", f"{OL}\nAmount paid: $29.10\nShipment 2 of 2", 3 * DAY)]),
    "two equal refunds a week apart": ("48.20", 2, 1, [
        FIRST, ("Your refund from Oak Lane", "Oak Lane", BACK, 2 * DAY),
        ("Your refund from Oak Lane", "Oak Lane", BACK, 9 * DAY)]),
    "a final receipt that names no order": ("50.00", 1, 1, [
        ("Order confirmed", "Green Basket", "Thank you for your order! Order #GB-1001\nOrder total: $50.00", 0),
        ("Your final receipt", "Green Basket", "Thank you for shopping.\nTotal: $47.30", DAY)]),
    "a cancellation of a payment without a number": (None, 0, 1, [
        ("Your receipt from Oak Lane", "Oak Lane", "Amount paid: $412.00", 0),
        ("Your booking has been cancelled", "Oak Lane", "Order #BK-77881 was cancelled.\nOrder total: $412.00", DAY)]),
}  # fmt: skip


PAYPAL = '"service@paypal.com" <service@paypal.com>'
ADVERT = "Get a $50 cash back bonus. Earn 3% cash back.\nSubject to credit approval\nYour payment was sent from sam@mail.zz"


def _paypal(shop, amount, *, verb="paid", order="77120", at=0):
    return (f"{shop}: ${amount} USD", PAYPAL, f"Hello, Sam\nYou {verb} ${amount} USD to {shop}\nOrder ID\n{order}\nSubtotal\n${amount}\nTotal\n${amount} USD\nPaid with\nPayPal Credit\n${amount} USD\nTransaction ID: 8AB12345CD{order}\n{ADVERT}", at)  # fmt: skip


def _ordered(*orders):
    lines = "\n".join(f"Order #\n{number}\nView or edit order\n{total}" for number, total in orders)
    return ("Ordered 2 items: Lamps", "Big River", f"Sam, thanks for your order!\nOrdered\nShipped\nDelivered\n{lines}\nItems sold by Big River are subject to sales tax.\nThe payment for your invoice is processed by Big River.", 0)  # fmt: skip


CANCELLED = [
    ("Order confirmed", "Oak Lane", ORDER, 0),
    ("Order cancelled", "Oak Lane", f"{OL} was cancelled.", DAY),
]
MONTHS |= {
    "a cancelled order and a refund that names no order": ("0.00", 2, 0, [
        *CANCELLED, ("Your refund from Oak Lane", "Oak Lane", "We have refunded $58.20 to your card.", 2 * DAY)]),
    "one refund is for one of two cancelled orders": ("0.00", 2, 1, [
        *CANCELLED,
        ("Order confirmed", "Oak Lane", ORDER.replace("88213", "88214"), 60),
        ("Order cancelled", "Oak Lane", "Order #OL-88214 was cancelled.", DAY + 60),
        ("Your refund from Oak Lane", "Oak Lane", "We have refunded $58.20 to your card.", 2 * DAY)]),
    "a hold and then another amount": ("55.00", 1, 1, [
        ("You authorized a payment", PAYPAL, "You authorized $60.00 USD to Oak Lane\n", 0),
        ("Receipt for your payment", PAYPAL, "You paid $55.00 USD to Oak Lane\n", DAY)]),
    "a hold and another order": ("115.00", 2, 0, [
        _paypal("Oak Lane", "60.00", verb="authorized", order="77120"), _paypal("Oak Lane", "55.00", order="77121", at=DAY)]),
} | {
    f"paying {lender} is not spending": (None, 0, 0, [("Receipt for your payment", PAYPAL, f"You paid $500.00 USD to {lender}\n", 0)])
    for lender in ("Harbor Card Services", "Barclaycard", "Harbor Card Online", "Harbor Financial Services", "Visa", "Visa,", "Harbor Bank,")
}  # fmt: skip


PLAY = ("Your App Shop Order Receipt from Dec 9", "App Shop", "Your subscription continues and you've been\ncharged.\nOrder number: SOP.1000-2000\nTax: $0.00\nTotal: $3.49/month\nPayment method:\nPayPal: sam@mail.zz\nBy subscribing, you authorize us to charge you until canceled.", 60)  # fmt: skip
RELOAD = ("Success! Your Blue Fern Card has been reloaded", "Blue Fern Coffee", "Thank you for reloading your Blue Fern Card.\nOrder Number: BF55120X\nReceived: Wednesday\nSubtotal:14.00\nTax:0.00\nTotal:USD 14.00\nBlue Fern Card Terms of Use", 60)  # fmt: skip
CARE = ("Your receipt from Orchard.", "Orchard", "Order ID: OR77001A\nCare Plan (Monthly)\nNext Billing Date: January 20\n$24.00\nSubtotal\n$24.00\nTax\n$1.80\nOrchard Card\n$25.80\nYour plan will automatically renew. You will be charged on the renewal date.", 0)  # fmt: skip


def _cloud(number):
    return ("Cloud: We've received your payment for 5550-1234", "Cloud Payments", f"Payment received\nYour payment amount of $10.00 to Cloud Co was received on Dec 22.\nPayment ID: CLOUD {number}\nREFUND POLICY: you may be entitled to a refund.", 0)  # fmt: skip


MONTHS |= {
    "PayPal, with its adverts": ("12.40", 1, 0, [_paypal("Oak Lane Corp.", "12.40")]),
    "PayPal, not taken yet, and the shop's own email": ("14.00", 1, 0, [
        _paypal("Blue Fern Cof...", "14.00", verb="authorized", order="BF55120X"), RELOAD]),
    "PayPal and a shop with its own order number": ("3.49", 1, 0, [_paypal("App Shop LLC", "3.49"), PLAY]),
    "PayPal and a shop's longer name, each with its own number": ("3.49", 1, 0, [_paypal("App", "3.49"), PLAY]),
    "PayPal and a shop by another name in the same minute": ("3.49", 1, 1, [_paypal("Fernhill Interactive", "3.49"), PLAY]),
    "PayPal and a shop by another name an hour later": ("6.98", 2, 0, [
        _paypal("Fernhill Interactive", "3.49"), (PLAY[0], PLAY[1], PLAY[2].replace("$3.49/month", "$3.49 USD"), 3600)]),
    "one refund, by PayPal and a shop by another name": ("-3.49", 1, 1, [
        ("Your refund from App Shop", "App Shop", "We have refunded you to PayPal.\nOrder number: SOP.1000-2000\nRefund amount: $3.49", 0),
        ("Refund from Fernhill Interactive", PAYPAL, "Fernhill Interactive has refunded you.\nOrder ID\n77120\nRefund amount: $3.49", 60)]),
    "PayPal and another order of that price": ("40.00", 2, 0, [
        _paypal("Oak Lane", "20.00"),
        ("Your receipt from Oak Lane", "Oak Lane", "Order #OL-22222\nTotal $20.00 USD\nVisa 1111", 60)]),
    "PayPal, paying a card": (None, 0, 0, [_paypal("PayPal Credit Card", "38.00")]),
    "a plan that was charged": ("3.49", 1, 0, [PLAY]),
    "a plan that is only offered": (None, 0, None, [
        (PLAY[0], PLAY[1], PLAY[2].replace("you've been\ncharged", "you will be charged"), 0)]),
    "a shop card filled up": ("14.00", 1, 0, [RELOAD]),
    "a bank card filled up": (None, 0, None, [
        ("Your Harbor Card has been reloaded", "Harbor Card", RELOAD[2].replace("Blue Fern", "Harbor"), 0)]),
    "goods and tax make the charge": ("25.80", 1, 0, [CARE]),
    "goods and tax do not make the charge": (None, 0, None, [
        (CARE[0], CARE[1], CARE[2].replace("$25.80", "$35.80"), 0)]),
    "a charge without a tax line": ("24.00", 1, 0, [
        (CARE[0], CARE[1], CARE[2].replace("Tax\n$1.80\n", "").replace("$25.80", "$24.00"), 0)]),
    "goods without a tax line do not make the charge": (None, 0, None, [
        (CARE[0], CARE[1], CARE[2].replace("Tax\n$1.80\n", ""), 0)]),
    "two payments of one price on one day": ("20.00", 2, 0, [_cloud("AAA111"), _cloud("BBB222")]),
    "one payment told twice": ("10.00", 1, 0, [_cloud("AAA111"), _cloud("AAA111")]),
    "several orders in one email": ("109.60", 1, 0, [_ordered(
        ("701-11", "Estimated Grand Total:\n8.10 USD"), ("701-22", "Arriving"), ("701-22", "Grand Total:\n90.20 USD"), ("701-33", "Grand Total:\n11.30 USD"))]),
    "several orders, one without a total": (None, 0, 1, [_ordered(
        ("701-11", "Grand Total:\n8.10 USD"), ("701-22", "Arriving"))]),
    "a card bill": (None, 0, 0, [
        ("We've received your payment", "Harbor One | Voyager", "Thanks for your payment of $450.00\nPayment amount:\n$450.00\nYour available credit will be updated.", 0),
        ("Your credit card payment is due", "Harbor One | Voyager", "Your payment is due on Dec. 10. You have a balance of $1,200.00.", 1)]),
    "a card company confirming a payment": (None, 0, 0, [
        ("Payment Confirmation", "Harbor Credit Card", "Thank you. We have your payment of $38.00.", 0)]),
    "a loan bill": (None, 0, 0, [
        ("We received your payment.", "Elmgate", "We've received your payment of $220.40 on 12/03 for your Elmgate account ending in 4412.\nMortgage products offered through Elmgate.", 0)]),
    "a free order": (None, 0, 0, [("Mobile Ordering Receipt", "Red Leaf", "Subtotal $0.00\nTax $0.00\nTotal $0.00", 0)]),
    "a build that has receipt in its name": (None, 0, 0, [
        ("Run failed: checks - fix/receipt-link", "Sam", "Finished: 2026-12-17 18:57:49 UTC\n0 annotations", 0)]),
}  # fmt: skip


def _shop_and_paypal(paypal, shop, body):
    return [_paypal(paypal, "18.75"), ("Your receipt", shop, f"{body}\nTotal $18.75 USD", 60)]


MONTHS |= {
    f"paying {lender} with PayPal": (None, 0, 0, [_paypal(lender, "38.00")])
    for lender in ("PayPal Credit", "PayPal Cashback Mastercard", "Capital One", "Affirm, Inc.", "First Bank")
}  # fmt: skip
MONTHS |= {
    f"buying from {shop} with PayPal": ("38.00", 1, 0, [_paypal(shop, "38.00")])
    for shop in ("River Food Bank", "West Bank Coffee", "Moo Business Card")
}
MONTHS |= {
    f"a payment to {lender}": (None, 0, 0, [
        ("Payment received", "Harbor Finance", f"Your payment of $310.20 to {lender} was received on Dec 3.", 0)])
    for lender in ("Harbor Auto Loan", "your savings account", "Your Harbor credit card")
}  # fmt: skip
MONTHS |= {
    "a trial with small print": (None, 0, None, [
        (PLAY[0], PLAY[1], "Your free trial has started.\nOrder number: SOP.1000\nTotal: $9.99/month after January 9.\nIf you believe you've been charged in error, contact us.", 0)]),
    "a room to pay for later": (None, 0, None, [
        ("Your booking receipt", "Harbor Inn", "Total: $420.00, payable at the property.\nIf you think you have been charged twice, call us.", 0)]),
    "a payment confirmed and its receipt": ("1500.00", 1, 0, [
        ("Payment received", "Rent Portal", "Your payment of $1,500.00 to Oak Apartments was received on Dec 1.", 0),
        ("Your receipt", "Rent Portal", "Amount paid: $1,500.00", 90)]),
    "PayPal and a shop's shorter name": ("18.75", 1, 0, _shop_and_paypal("Uber Technologies, Inc", "Uber Receipts", "PayPal $18.75")),
    "PayPal, held and then paid": ("20.00", 1, 0, [
        _paypal("Oak Lane", "20.00", verb="authorized"), _paypal("Oak Lane", "20.00", at=DAY)]),
    "PayPal, held and then paid for less": ("18.00", 1, 0, [
        _paypal("Oak Lane", "20.00", verb="authorized"), _paypal("Oak Lane", "18.00", at=DAY)]),
    "PayPal, held twice for two orders": ("40.00", 2, 0, [
        _paypal("Oak Lane", "20.00", verb="authorized", order="11111"), _paypal("Oak Lane", "20.00", verb="authorized", order="22222", at=60)]),
    "PayPal and an order that does not say how it was paid": ("20.00", 1, 1, [
        _paypal("Oak Lane", "20.00"),
        ("Order confirmed", "Oak Lane", "Thank you for your order! Order #OL-22222\nOrder total $20.00 USD", 60)]),
    "PayPal, and a card at a shop that takes both": ("40.00", 2, 0, [
        _paypal("Oak Lane", "20.00"),
        ("Your receipt from Oak Lane", "Oak Lane", "Order #OL-22222\nTotal $20.00 USD\nPaid with Visa 1111\nWe accept Visa and PayPal.", 60)]),
    "a dentist paid by credit card": ("60.00", 1, 0, [
        ("Your payment receipt", "Lee Dental", "Thank you for your credit card payment.\nAmount paid: $60.00", 0)]),
    "a bill paid from a bank account": (None, 0, 1, [
        ("We received your payment", "Metro Service", "We received your payment of $85.20 for your Metro Service account ending in 4411.\nPaid from your bank account.", 0)]),
    "goods brought back": (None, 0, None, [
        (CARE[0], CARE[1], "Return\nSubtotal\n$24.00\nTax\n$1.80\nBack to Visa 1111\n$25.80", 0)]),
}  # fmt: skip


@pytest.mark.parametrize("name", MONTHS)
def test_a_month_that_was_once_added_up_wrong(name):
    want, counted, not_counted, mail = MONTHS[name]
    mail = [
        _mail(subject, "" if "<" in shop else shop, body, at=at, sender=shop if "<" in shop else None)
        for subject, shop, body, at in mail
    ]  # fmt: skip
    for order in (mail, mail[::-1]):
        net, result = _sum(*order)
        assert next(iter(net.values()), None) == want and len(net) <= 1
        assert result["counted"] == counted
        assert not_counted is None or result["not_counted"] == not_counted


def test_a_total_in_a_table_is_read():
    from tests.services.test_gmail_receipt_live_service import _b64

    message = {**_mail(*RELOAD[:3]), "snippet": "Thank you for reloading"}
    rows = "".join(
        f"<tr><td>{name}</td><td>{value}</td></tr>"
        for name, value in (("Order Number:", "BF55120X"), ("Subtotal:", "14.00"), ("Tax:", "0.00"), ("Total:", "USD 14.00"))
    )  # fmt: skip
    page = f"<p>Thank you for reloading your Blue Fern Card.</p><table>{rows}</table>"
    message["payload"].update(mimeType="text/html", body={"data": _b64(page)})
    assert _sum(message)[0] == {"USD": "14.00"}


def _paypal_page(number, *, did="paid", to="Juniper's", at=60):
    """PayPal puts each name in one table cell and its value in the next."""
    from tests.services.test_gmail_receipt_live_service import _b64

    cells = "".join(
        f"<tr><td><p>{name}</p></td><td>{value}</td></tr>"
        for name, value in (("Transaction date", "Dec 3, 2026"), ("Order ID", number), ("Transaction ID", "8AB12345CD678901E"))
    )  # fmt: skip
    page = f"<p>Hello, Sam</p><p>You {did} to {to}</p><table>{cells}</table>"
    message = {**_mail(f"{to}: $58.20 USD", "", "", sender=PAYPAL, at=at), "snippet": "Hello, Sam"}
    message["payload"].update(mimeType="text/html", body={"data": _b64(page)})
    return message


@pytest.mark.parametrize("did", ["paid $58.20 USD", "authorized $58.20 USD"])
@pytest.mark.parametrize("number, spent, counted", [("20791", "58.20", 1), ("33333", "116.40", 2)])
def test_a_shop_and_paypal_naming_one_order_count_once(did, number, spent, counted):
    shop = _mail(
        "Confirmation of Your Order", "Juniper Customer Service",
        "Thank you for your order.\nOrder Number: 20791\nOrder total $58.20 USD",
    )  # fmt: skip
    for order in ([shop, _paypal_page(number, did=did)], [_paypal_page(number, did=did), shop]):
        net, result = _sum(*order)
        assert (net, result["counted"], result["not_counted"]) == ({"USD": spent}, counted, 0)


def test_an_order_placed_through_paypal_is_never_dropped():
    placed = _mail(
        "Juniper's: $58.20 USD", "", "Hello, Sam\nYou placed a $58.20 USD order with Juniper's\nMerchant\nJuniper's",
        sender=PAYPAL,
    )  # fmt: skip
    assert _sum(placed)[1] == {"net": [], "counted": 0, "not_counted": 1}


def test_an_unclear_receipt_is_said_and_never_added():
    unclear = _mail(*AWKWARD[24][1:])
    assert _sum(unclear)[1] == {"net": [], "counted": 0, "not_counted": 1}
    # A failed payment and a card bill are clear: they are not spending.
    assert _sum(_mail(*AWKWARD[4][1:]))[1]["not_counted"] == 0
    bill = _mail("Your card payment was received", "Harbor Card", "Payment received: $310.00\nThank you for paying your card bill.")  # fmt: skip
    assert _sum(bill)[1] == {"net": [], "counted": 0, "not_counted": 0}


class _Session:
    """Gmail with these emails, newest first, and what it was asked."""

    def __init__(self, *mail, more=False, fail_after=None):
        self.mail = {message["id"]: message for message in mail}
        self.more, self.fail_after = more, fail_after
        self.queries, self.opened = [], []

    async def list_all(self, query, limit):
        self.queries.append((query, limit))
        return list(self.mail)[:limit], self.more

    async def fetch(self, ids, *, fresh_budget):
        assert fresh_budget
        if self.fail_after is not None and len(self.opened) >= self.fail_after:
            raise live.GmailApiError("slow down", status_code=503, code="GMAIL_PROVIDER_UNAVAILABLE")  # fmt: skip
        self.opened += ids
        return [self.mail[key] for key in ids]


def _many(count):
    return [{**_mail(*AWKWARD[0][1:], at=n), "id": f"m{n}"} for n in range(count)]


async def test_one_question_opens_only_what_gmail_allows_and_the_next_goes_on():
    session = _Session(*_many(200))
    held, sizes = {}, []
    for _ in range(4):
        read, partial, pending = await month._read(session, held, 0)
        sizes.append((len(read), partial, pending))
        held |= read
    assert sizes == [(90, False, 110), (180, False, 20), (200, False, 0), (200, False, 0)]
    assert len(session.opened) == len(set(session.opened)) == 200
    assert session.queries[0] == (f"{month.RECEIPTS_QUERY} after:0", month._MAX_EMAILS)
    # More than can be listed is said.
    assert (await month._read(_Session(*_many(2), more=True), {}, 0))[1:] == (True, 0)
    # An email deleted since it was read is not counted from the cache.
    assert set((await month._read(_Session(*_many(1)), held, 0))[0]) == {"m0"}


async def test_when_gmail_asks_to_slow_down_what_was_read_is_kept():
    session = _Session(*_many(80), fail_after=60)
    read, partial, pending = await month._read(session, {}, 0)
    assert (len(read), partial, pending) == (60, False, 20)
    with pytest.raises(live.GmailApiError):  # Nothing read is not "nothing spent".
        await month._read(_Session(*_many(80), fail_after=0), {}, 0)


async def test_history_includes_start_and_excludes_the_end():
    mail = _many(4)
    for message, at in zip(mail, (1699999999, 1700000000, 1700000009, 1700000010), strict=True):
        message["internalDate"] = str(at * 1000)
    session = _Session(*mail)
    read, partial, _ = await month._read(session, {}, 1700000000, 1700000010)
    assert session.queries[0][0] == f"{month.RECEIPTS_QUERY} after:1699999999 before:1700000010"
    assert not partial and list(read) == ["m1", "m2"]


async def test_a_slow_or_broken_mailbox_still_says_what_was_read(monkeypatch):
    import asyncio

    good, broken = _many(2)
    broken["payload"] = {"mimeType": "text/plain", "headers": [], "body": {"data": "!!!notbase64"}}
    read, partial, pending = await month._read(_Session(good, broken), {}, 0)
    assert (read["m0"][1]["amount"], partial, pending) == ("24.60", True, 0)
    # It is not opened again, and still said.
    again = _Session(good, broken)
    assert (await month._read(again, read, 0))[1] is True and again.opened == []

    class Slow(_Session):
        async def fetch(self, ids, *, fresh_budget):
            if self.opened:
                await asyncio.sleep(60)
            return await super().fetch(ids, fresh_budget=fresh_budget)

    monkeypatch.setattr(month, "_READ_SECONDS", 0.5)
    read, partial, pending = await month._read(Slow(*_many(80)), {}, 0)
    assert (len(read), partial, pending) == (10, False, 70)


async def test_a_pdf_that_could_not_be_read_is_tried_again_and_then_said():
    message = {**_many(1)[0], "_receipt_document_unread": True}
    session, held, seen = _Session(message), {}, []
    for _ in range(4):
        read, partial, pending = await month._read(session, held, 0)
        seen.append((partial, pending, len(session.opened)))
        held |= read
    assert seen == [(True, 1, 1), (True, 1, 2), (True, 0, 3), (True, 0, 3)]
    # Once it can be read, nothing is left to say.
    good = _Session(*_many(1))
    first = {"m0": [0.0, None, 1]}
    read, partial, pending = await month._read(good, first, 0)
    assert (read["m0"][2], partial, pending, good.opened) == (0, False, 0, ["m0"])


async def test_a_throttled_attachment_is_marked_unread():
    import httpx

    from tests.services.test_gmail_receipt_live_service import _response

    message = _mail(
        "Your receipt from Oak Lane", "Oak Lane", "Thank you. Your receipt is attached."
    )
    text = {"mimeType": "text/plain", "body": message["payload"].pop("body")}
    pdf = {"mimeType": "application/pdf", "filename": "invoice.pdf", "body": {"attachmentId": "a1", "size": 900}}  # fmt: skip
    message["payload"].update(mimeType="multipart/mixed", parts=[text, pdf])

    def handler(request):
        if "/attachments/" in request.url.path:
            return httpx.Response(429, stream=httpx.ByteStream(b"{}"))
        listing = request.url.path.endswith("/messages")
        body = {"messages": [{"id": message["id"]}]} if listing else message
        return _response(body)

    service = _service([message])
    service._transport = httpx.MockTransport(handler)

    async def allowed():
        return None

    async with service.read_session(user_id="owner", require_access=allowed) as session:
        assert (await month._read(session, {}, 0))[1:] == (True, 1)


@pytest.mark.parametrize("name", MONTHS)
def test_a_kept_reading_adds_up_like_a_fresh_one(name):
    import json

    mail = [
        _mail(subject, "" if "<" in shop else shop, body, at=at, sender=shop if "<" in shop else None)
        for subject, shop, body, at in MONTHS[name][3]
    ]  # fmt: skip
    fresh = [reading for reading in map(month.read_receipt, mail) if reading]
    kept = json.loads(json.dumps([month._look(message) for message in mail]))
    again = [month._kept(seen[1]) for seen in kept if seen[1]]
    assert again == fresh and month.add_up(again) == month.add_up(fresh)


@pytest.fixture
def log(monkeypatch):
    from hushh_mcp.services import mail_receipt_readings, pod_mail_sync_state
    from tests.test_private_mail_sync import Log

    log = Log()
    store = pod_mail_sync_state.SealedStore(log, owner="owner", hushh_id="hid")
    monkeypatch.setattr(mail_receipt_readings, "resolve_store", lambda owner: store)
    monkeypatch.setattr(pod_mail_sync_state, "resolve_store", lambda owner: store)
    return log


async def _ask(service, since, before=None):
    async def allowed():
        return None

    return await month.receipts_since(
        service,
        user_id="owner",
        account_id="synthetic-account",
        mailbox="grant",
        since=since,
        before=before,
        require_access=allowed,
    )


async def test_the_whole_read_answers_with_sums_and_opens_each_email_once(log):
    import json
    from datetime import datetime, timezone

    from hushh_mcp.services.pod_mail_sync_state import READINGS_KEY, forget_mailbox

    calls = []
    message = _mail(*AWKWARD[0][1:])
    service = _service([message], calls)
    since = datetime(2026, 10, 1, tzinfo=timezone.utc)
    result = await _ask(service, since)
    [row] = result["rows"]
    assert (row["shop"], row["amount"], row["emails"]) == ("Blue Fern Cafe", "24.60", 1)
    assert {k: v for k, v in result.items() if k != "rows"} == {
        "net": [{"currency": "$", "amount": "24.60"}],
        "counted": 1,
        "not_counted": 0,
        "partial": False,
        "pending": 0,
    }
    opened = [str(c.url) for c in calls if f"/messages/{message['id']}" in str(c.url)]
    assert await _ask(service, since) == result
    assert opened == [str(c.url) for c in calls if f"/messages/{message['id']}" in str(c.url)]

    saved = log._store.data[READINGS_KEY].decode()
    assert "Blue Fern Cafe" in saved and AWKWARD[0][3] not in saved
    # Rules that changed read the email again.
    old = json.loads(saved)
    old["mailboxes"]["grant"]["rules"] = "older"
    log._store.data[READINGS_KEY] = json.dumps(old).encode()
    before = len(calls)
    assert await _ask(service, since) == result and len(calls) == before + 2
    # A disconnect takes it all away.
    await forget_mailbox("owner", "grant")
    assert json.loads(log._store.data[READINGS_KEY])["mailboxes"] == {}


async def test_what_was_kept_while_disconnecting_does_not_stay(log):
    import json
    from datetime import datetime, timezone

    from hushh_mcp.services import mail_receipt_readings
    from hushh_mcp.services.pod_mail_sync_state import READINGS_KEY

    gone = False
    keep = mail_receipt_readings.add

    async def add(*args):
        nonlocal gone
        await keep(*args)
        gone = True

    async def allowed():
        if gone:
            raise live.GmailApiError("gone", status_code=409, code="GMAIL_RECEIPT_ACCOUNT_CHANGED")

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(mail_receipt_readings, "add", add)
        with pytest.raises(live.GmailApiError):
            await month.receipts_since(
                _service([_mail(*AWKWARD[0][1:])]),
                user_id="owner",
                account_id="synthetic-account",
                mailbox="grant",
                since=datetime(2026, 10, 1, tzinfo=timezone.utc),
                require_access=allowed,
            )
    assert gone and json.loads(log._store.data[READINGS_KEY])["mailboxes"] == {}


async def test_every_page_of_the_list_is_read():
    asked = []

    class Service:
        async def _get(self, *, params, **_):
            asked.append(params.get("pageToken"))
            page = len(asked)
            # The second page is empty, which is not the end.
            return {
                "messages": [{"id": f"19a0b1c2d3e4f5a{page}"}] if page != 2 else [],
                **({"nextPageToken": f"p{page}"} if page < 3 else {}),
            }

    session = live.ReceiptReadSession(Service(), None, None, [0])
    ids = ["19a0b1c2d3e4f5a1", "19a0b1c2d3e4f5a3"]
    assert await session.list_all("q", 10) == (ids, False)
    assert asked == [None, "p1", "p2"]
    asked.clear()
    assert await session.list_all("q", 1) == (ids[:1], True)


def test_a_purchase_told_across_a_month_end_is_one():
    ordered = _mail("Order confirmed", "Oak Lane", "Thank you for your order! Order #OL-20817\nOrder total $58.20 USD")  # fmt: skip
    receipt = _mail("Your receipt from Oak Lane", "Oak Lane", "Order #OL-20817\nTotal $58.20 USD\nPaid with Visa 1111", at=DAY)  # fmt: skip
    cancelled = _mail("Your order was cancelled", "Oak Lane", "Order #OL-20817 was cancelled. You were not charged.", at=DAY)  # fmt: skip
    assert _sum(ordered, receipt)[0] == {"USD": "58.20"}
    assert _sum(ordered, cancelled)[0] == {}


def test_an_order_a_shop_also_writes_as_hidden_data_is_counted_once():
    import json

    from tests.services.test_gmail_receipt_live_service import _b64

    order = {
        "@context": "https://schema.org",
        "@type": "Order",
        "merchant": {"@type": "Organization", "name": "Fernbank Books"},
        "orderNumber": "FB-20817",
        "orderDate": "2026-12-01T18:04:00+00:00",
        "orderStatus": "https://schema.org/OrderProcessing",
        "price": "42.50",
        "priceCurrency": "USD",
        "acceptedOffer": [{"itemOffered": {"name": "The Quiet Harbour"}, "price": "42.50"}],
    }

    def email(seen):
        message = _mail("Your Fernbank Books order confirmation", "Fernbank Books", "")
        page = (
            f'<html><head><script type="application/ld+json">{json.dumps(order)}</script></head>'
            f"<body><p>Thank you for your order.</p><p>Order number: FB-20817</p>"
            f"<p>Order total: {seen}</p><p>Read our privacy statement.</p></body></html>"
        )
        message["payload"]["mimeType"] = "text/html"
        message["payload"]["body"] = {"data": _b64(page)}
        return message

    receipt = _mail("Your receipt from Fernbank Books", "Fernbank Books", "Order number: FB-20817\nTotal $42.50\nVisa 1111", at=60)  # fmt: skip
    assert _sum(email("$42.50"), receipt)[1] == {"net": [{"currency": "USD", "amount": "42.50"}], "counted": 1, "not_counted": 0}  # fmt: skip
    # What a person sees must say the same as the hidden data.
    assert _sum(email("$49.50"))[1]["net"] == []


def test_each_row_says_which_email_and_why_it_is_not_counted():
    def rows(*mail):
        found = month.add_up([r for r in map(month.read_receipt, mail) if r])["rows"]
        return [(r["shop"], r["amount"], r["refund"], r["emails"], r["not_counted"]) for r in found]

    def told(name):
        return rows(*(_mail(s, shop, body, at=at) for s, shop, body, at in MONTHS[name][3]))

    assert told("a refund told twice") == [
        ("Oak Lane", "58.20", False, 1, None),
        ("Oak Lane", "-10.00", True, 2, None),
    ]
    assert told("a cancelled order")[0][4] == "cancelled"
    assert told("a second total that does not say why")[1] == (
        ("Oak Lane", "27.45", False, 1, "repeat")
    )
    assert told("payments without a labelled total")[0] == ("Oak Lane", "12.00", False, 1, "amount")

    # The owner is offered an amount only when the email states one. It is never in the sum.
    def offered(body):
        [row] = rows(_mail("You paid Lee Studio", "Lee Studio", f"You paid us.\n{body}"))
        return row[1]

    assert offered("Due on: December 17, 2026\nAmount: $14.20") == "14.20"
    assert offered("Subtotal $13.00\nAmount $14.20") is None


def test_a_row_names_the_numbers_of_every_email_it_was_told_in():
    """The app matches them with another mailbox's, so one purchase in two mailboxes counts once."""
    body = "Order total $58.20\nOrder #OL-88213. Thank you for your order!"
    mail = [
        _mail("Order confirmed", "Oak Lane", body),
        _mail("Your receipt", "Oak Lane", body + "\nReceipt number: RC-7712", at=60),
    ]
    [row] = month.add_up([r for r in map(month.read_receipt, mail) if r])["rows"]
    assert row["emails"] == 2
    assert any("88213" in number for number in row["numbers"])
    assert any("7712" in number for number in row["numbers"])


def test_a_link_right_after_the_payment_does_not_hide_the_proof():
    paid = _mail(
        "Your receipt from Notely, Inc. #2041", "Notely, Inc.",
        "Receipt from Notely, Inc.\nAmount paid $20.00 https://pay.notely.zz/receipt/2041\nThank you for your order.",
    )  # fmt: skip
    assert _sum(paid)[0] == {"$": "20.00"}


@pytest.mark.parametrize("gap", ["\n\n\n", " |\n| ", "\n\n|\n"])
def test_a_total_and_its_amount_may_stand_in_two_cells(gap):
    lunch = _mail(
        "Your receipt from Blue Fern Cafe", "Blue Fern Cafe",
        f"Thank you for your order.\nPaid with Visa ending 1111\nTotal{gap}$24.60",
    )  # fmt: skip
    assert _sum(lunch)[0] == {"$": "24.60"}


def test_a_total_does_not_take_the_amount_of_the_next_line():
    lunch = _mail(
        "Your receipt from Blue Fern Cafe", "Blue Fern Cafe",
        "Thank you for your order.\nTotal\n\nSee the app for details\n\nSave $5.00 next time",
    )  # fmt: skip
    assert _sum(lunch)[0] == {}


@pytest.mark.parametrize(
    "words, rows",
    [
        ("We received your payment.\nIf your payment is unsuccessful we will email you.", 1),
        ("Your payment was unsuccessful.\nIf your payment is late, call us.", 0),
    ],
)
def test_what_would_happen_if_a_payment_failed_is_not_a_failure(words, rows):
    bill = _mail("Your Fernway payment", "Fernway Insurance", f"{words}\nPayment amount: $139.00")
    assert len(month.add_up([r for r in [month.read_receipt(bill)] if r])["rows"]) == rows


def test_an_upcoming_monthly_payment_is_not_a_purchase():
    soon = _mail("Your upcoming monthly payment", "Gridphone", "Amount due: $35.00 on Dec 28.")
    assert month.read_receipt(soon) is None


NOTE = "By ordering you accept our returns statement. Items sold by Oak Lane. Add it to your Apple Wallet. Gift cards and subscriptions are not returnable."
# (what was spent, subject, shop, body), as shops lay them out.
PAID_IN_OTHER_WORDS = [
    (20.00, "Your Oak Lane order is complete", "Oak Lane", f"Total (USD) $20.00\nPayment\nMastercard 1111 $20.00\nJan 3\n{NOTE}"),
    (20.00, "Thanks for your mobile order", "Oak Lane", f"Subtotal $18.50\nTotal $20.00\nCard type: Visa\nAuthorization: 77A1\nApproved Amount: $20.00\n{NOTE}"),
    (20.00, "Order confirmation for the Lantern Walk", "Oak Lane", f"$20.00 paid by Discover\nLast 4 digits: 1111\nAmount paid $20.00\n{NOTE}"),
    (20.00, "Thank you for your purchase", "Oak Lane", f"Recurring subscription fee: $20.00 will be charged on 02/04/2027\nTotal: $20.00\nPayPal me@mail.zz: $20.00\nWallet amount: $0.00\n{NOTE}"),
    (20.00, "Your purchase of Game Club has been processed", "Oak Lane", "We've charged USD 20.00 to PayPal. Starting Feb 3 your payment of USD 20.00 will be charged every month."),
    (20.00, "Payment received, thanks!", "Oak Lane", "We've received your payment and renewed your service.\nPayment method: Visa ending in 1111\nPayment amount: $20.00"),
    (20.00, "We received your Auto Pay payment", "Oak Lane", "Payment amount $20.00\nDue date 01/03/27\nIf your payment is unsuccessful, pay again to keep your policy."),
    (20.00, "We're preparing it: thanks for your order", "Oak Lane", f"Order number: OL-88213\nTotal: $20.00\n{NOTE}"),
    (20.00, "Your ticket for Lantern Walk", "Oak Lane", f"Order total: $20.00\nOrder 88213441\n{NOTE}"),
    (30.00, "Ordered 2 items: Books", "Oak Lane", "Order # 113-1111111-1111111\nGrand Total: $10.00\nOrder # 113-2222222-2222222\nEstimated Grand Total: $20.00\nItems sold by Oak Lane."),
    (NOT, "Your order was received", "Oak Lane", "Order number: OL-88213\nTotal: $20.00\nAmount due upon arrival: $20.00"),
    (NOT, "Thanks for your order", "Oak Lane", "Order number: OL-88213\nPAY AT STORE\nTotal: $20.00"),
    (NOT, "Thanks for your order", "Oak Lane", "Order number: OL-88213\nTotal: $20.00\nYour Visa 1111 will be charged $20.00 when it is ready."),
    (NOT, "Thanks for your order", "Oak Lane", "Order number: OL-88213\nTotal: $20.00\nPaid with credits"),
    (NOT, "Your invoice is ready", "Oak Lane", "Invoice ID: IN-88213\nAmount: $20.00\nWe accept Visa and PayPal."),
    (NOT, "Payment received, thanks!", "Harborline", "We've received your payment.\nPayment amount: $20.00\nYour service: Visa account. Available credit: $900.00"),
    (NOT, "Payment received", "Oak Lane", "Thank you, we received your payment of $20.00 with Visa."),
    (NOT, "Your order: Visa offer", "Oak Lane", "Save $20.00 when you pay with Visa. Order today."),
    (NOT, "Sam's order", "Oak Lane", "Sam paid with Visa. Order number: OL-88213\nTotal: $20.00\nVisa 1111 $20.00"),
]  # fmt: skip


@pytest.mark.parametrize("number", range(len(PAID_IN_OTHER_WORDS)))
def test_small_print_does_not_hide_a_payment_or_make_one(number):
    spent, *mail = PAID_IN_OTHER_WORDS[number]
    net, _ = _sum(_mail(*mail))
    assert [Decimal(a) for a in net.values()] == ([] if spent is NOT else [Decimal(str(spent))])


def test_a_shop_and_the_service_that_took_the_money_tell_of_one_sale():
    def paypal(name, at=60):
        return _mail(f"Receipt from {name}", "", f"You paid $20.00 USD to {name}\nTransaction ID: 8AB12345CD678901E", sender=PAYPAL, at=at)  # fmt: skip

    shop = _mail("Thank you for your purchase", "Oak Lane", "Total: $20.00\nPayPal me@mail.zz: $20.00")  # fmt: skip
    owed = _mail("Your pre-order", "Oak Lane", "Order number: OL-88213\nTotal: $20.00")
    assert _sum(shop, paypal("Holding Group Ent"))[1]["counted"] == 1
    assert _sum(shop, paypal("OAKLANE 611"))[1]["counted"] == 1
    assert _sum(shop, paypal("Red Leaf", DAY))[1]["counted"] == 2
    assert _sum(owed, paypal("Holding Group Ent"))[1] == {"net": [{"currency": "USD", "amount": "20.00"}], "counted": 1, "not_counted": 0}  # fmt: skip


def test_two_sites_that_collect_for_one_office_tell_of_one_payment():
    body = "Total charged $40.25\nRecipient\nPine County Tax Office\nVisa 1111"
    mail = [_mail("Pine County payment receipt", site, body, at=at) for at, site in enumerate(("GovPay", "PayFast"))]  # fmt: skip
    assert _sum(*mail)[1]["counted"] == 1


def test_a_refund_that_was_made_is_not_a_refund_asked_for():
    made = _mail("Your purchase has been refunded", "Oak Lane", "We've issued the refund.\nTotal\nrefund: $20.00 to your PayPal\nView your refund request")  # fmt: skip
    asked = _mail("Your refund request has been received", "Oak Lane", "Refund request: $20.00 to your PayPal")  # fmt: skip
    assert _sum(made)[0] == {"$": "-20.00"}
    billed = _mail("Your refund from Oak Lane", "Oak Lane", "Refund from Oak Lane $20.00\nRefunded on May 6, 2027\nTotal $20.00\nAdjusted invoice total $0.00")  # fmt: skip
    note = _mail("Credit note from Oak Lane", "Oak Lane", "Total credit $20.00\nRefund issued to Visa 1111 $20.00", at=5)  # fmt: skip
    assert _sum(billed, note)[1] == {"net": [{"currency": "$", "amount": "-20.00"}], "counted": 1, "not_counted": 0}  # fmt: skip
    assert _sum(asked)[1] == {"net": [], "counted": 0, "not_counted": 0}


def test_money_the_owner_was_sent_is_not_listed():
    got = _mail("Payment received", "", "Sam\n+$5.00\nPayment received\nDeposited to\nCash balance", sender="Cash App <cash@square.com>")  # fmt: skip
    assert _sum(got)[1] == {"net": [], "counted": 0, "not_counted": 0}


def _by_paypal(shop, number, *, at=600):
    return _mail(f"Receipt from {shop}", "", f"You paid $20.00 USD to {shop}\nOrder number: {number}", sender=PAYPAL, at=at)  # fmt: skip


def test_two_shops_at_one_price_in_one_hour_are_two_purchases():
    oak = _mail("Your receipt from Oak Lane", "Oak Lane", "Order number: OL-88213\nTotal: $20.00\nPaid via PayPal")  # fmt: skip
    assert _sum(oak)[0] == {"$": "20.00"}
    _, both = _sum(oak, _by_paypal("Red Leaf", "RL-55190"))
    assert both["counted"] == 2 and both["not_counted"] == 0
    assert sum(Decimal(row["amount"]) for row in both["net"]) == 40
    _, near = _sum(oak, _by_paypal("Oak Market", "OM-55190"))
    assert near["counted"] == 2 and sum(Decimal(row["amount"]) for row in near["net"]) == 40
    flowers = _mail("Your receipt from Oak Lane Flowers", "Oak Lane Flowers", "Order number: OL-88213\nTotal: $20.00\nPaid via PayPal")  # fmt: skip
    _, alike = _sum(flowers, _by_paypal("Oak Lane Auto", "OA-55190"))
    assert alike["counted"] == 2 and sum(Decimal(row["amount"]) for row in alike["net"]) == 40
    for name in ("Oak Lane Flowers", "Oak Lane Flowers Co"):
        assert _sum(flowers, _by_paypal(name, "PP-70001"))[1]["counted"] == 1
    for name in ("Oak Lane Flowers", "Oak Laneway", "Oak"):
        for pair in ((oak, _by_paypal(name, "OF-55190")), (_by_paypal(name, "OF-55190", at=-600), oak)):  # fmt: skip
            _, two = _sum(*pair)
            assert (two["counted"], two["not_counted"]) == (2, 0), name
    # The same sale, told by the shop and by the service.
    assert _sum(oak, _by_paypal("Oak Lane", "OL-88213"))[1]["counted"] == 1
    assert _sum(oak, _by_paypal("Oak Lane", "PP-70001"))[1]["counted"] == 1


def test_refunds_of_two_shops_are_not_one_refund():
    oak = _mail("Your refund from Oak Lane", "Oak Lane", "Order number: OL-88213\nWe have issued a refund of $20.00.\nPaid via PayPal")  # fmt: skip
    red = _mail("Your refund from Red Leaf", "Red Leaf", "Order number: RL-55190\nWe have issued a refund of $20.00.\nPaid via PayPal", at=600)  # fmt: skip
    assert _sum(oak)[0] == {"$": "-20.00"}
    assert _sum(oak, red)[1]["counted"] == 2
    assert _sum(oak, {**oak, "id": "again"})[1]["counted"] == 1


@pytest.mark.parametrize("subject", ["Your subscription", "Thank you for your purchase"])
@pytest.mark.parametrize(
    "body",
    [
        "Your subscription will be charged $20.00 to your Visa on Feb 3.",
        "Your subscription will be charged\n$20.00 to your Visa on Feb 3.",
        "Total: $20.00\nYour plan will renew on Feb 3.\nUpcoming charge\nVisa 1111 $20.00",
    ],
)
def test_a_card_named_for_a_later_charge_is_not_a_payment(subject, body):
    assert _sum(_mail(subject, "Oak Lane", body))[1]["counted"] == 0


@pytest.mark.parametrize("subject", ["Your subscription", "Order confirmed"])
@pytest.mark.parametrize(
    "later",
    [
        "You'll be charged $20.00 to your Visa on Feb 3.",
        "You’ll be billed $20.00 to your Visa on Feb 3.",
        "We'll bill $20.00 to your Visa on Feb 3.",
        "Oak Lane will charge $20.00 to your Visa on Feb 3.",
        "Your Visa is going to be charged $20.00 on Feb 3.",
        "Order number: OL-88213\nTotal: $20.00\nYou'll be charged $20.00 to your Visa on Feb 3.",
        "Order number: OL-88213\nTotal: $20.00\nYou will be billed on Feb 3. Visa 1111",
        "Order number: OL-88213\nTotal: $20.00\nYou will be billed $20.00 monthly starting Feb 3.",
        "Order number: OL-88213\nTotal: $20.00\nYou will be billed in 3 days.",
        "Order number: OL-88213\nTotal: $20.00\nYou'll be billed a total of $20.00 on Feb 3.",
        "Order number: OL-88213\nTotal: $20.00\nYou'll be billed a total of $20.00.",
        "Order number: OL-88213\nTotal: $20.00\nYou'll be billed as agreed on Feb 3.",
        "Order number: OL-88213\nTotal: $20.00\nYou'll be billed as soon as it ships.",
        "Order number: OL-88213\nTotal: $20.00\nYou will be charged $20.00 monthly on the 3rd.",
        "Order number: OL-88213\nTotal: $20.00\nYou will be charged in USD on your next billing date.",
        "Order number: OL-88213\nTotal: $20.00\nYou will be charged as items are dispatched.",
        "Order number: OL-88213\nTotal: $20.00\nYou will be billed in USD on Feb 3.",
        "Order number: OL-88213\nTotal: $20.00\nYou will be billed $20.00 every month from Feb 3.",
    ],
)
def test_an_order_does_not_prove_a_charge_that_comes_later(subject, later):
    assert _sum(_mail(subject, "Oak Lane", later))[1]["counted"] == 0


@pytest.mark.parametrize(
    "note",
    [
        "Payment will be taken in two weeks.",
        "$20.00 will be deducted on Feb 3.",
        "The amount will be collected next month.",
        "We'll take payment when it ships.",
        "Your bill is due in two weeks.",
        "You will be invoiced in two weeks.",
        "Billing starts in two weeks.",
    ],
)
def test_a_payment_still_to_come_is_not_spent(note):
    body = f"Order number: OL-88213\nTotal: $20.00\n{note}"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0
    paid = f"{body}\nPaid with Visa 1111 $20.00"
    assert _sum(_mail("Order confirmed", "Oak Lane", paid))[0] == {"$": "20.00"}


@pytest.mark.parametrize(
    "note",
    [
        "You will be billed in USD in two weeks.",
        "You will be billed in USD tomorrow.",
        "You will be billed in USD, at pickup.",
        "Your card will automatically be charged tomorrow.",
        "Your card will then be billed as soon as it ships.",
        "You will be billed as OAKLANE in 2 weeks.",
        "You will be billed as OAKLANE on Feb 3.",
        "You will be billed monthly from Feb 3.",
        "Payment will be taken in two weeks.",
        "Your card will not be charged until your order ships.",
        "Your card will not be debited until your order ships.",
        "Your card gets charged in two weeks.",
        "You will be billed as OAKLANE in March.",
        "You will be billed at renewal.",
    ],
)
def test_a_line_break_anywhere_does_not_hide_a_later_bill(note):
    texts = [note, note.upper(), note.title()]
    for words, ends in ((note.split(), ("\n", " \n", "\r\n", "\n\n")), (note.upper().split(), ("\n",)), (note.title().split(), ("\n",))):  # fmt: skip
        texts += [" ".join(words[:at]) + end + " ".join(words[at:]) for at in range(1, len(words)) for end in ends]  # fmt: skip
    for text in texts:
        body = f"Order number: OL-88213\nTotal: $20.00\n{text}"
        assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0, text


@pytest.mark.parametrize("end", [" ", "\n"])
@pytest.mark.parametrize(
    "when",
    ["February 3.", "Feb. 3", "3 February", "02/03/2027.", "2027-02-03", "TOMORROW.", "IN TWO WEEKS.",
     "On Friday", "Next month", "Within 48 hours", "When it ships", "At pickup"],
)  # fmt: skip
@pytest.mark.parametrize("how", ["in USD", "as OAKLANE"])
def test_a_later_day_on_the_next_line_is_part_of_the_bill(how, when, end):
    body = (
        f"Order number: OL-88213\nTotal: $20.00\nYou will be billed {how}{end}{when.rstrip('.')}."
    )
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0
    paid = f"{body}\nPaid with Visa 1111 $20.00"
    assert _sum(_mail("Order confirmed", "Oak Lane", paid))[0] == {"$": "20.00"}


@pytest.mark.parametrize("end", ["", ".", "!", "\nOrder placed on Feb 3"])
@pytest.mark.parametrize("gap", [" ", "\n"])
@pytest.mark.parametrize(
    "when",
    ["tomorrow", "tonight", "next week", "next Friday", "in two weeks", "within 7 days",
     "on February 3", "on 02/03/2027", "soon", "when it ships"],
)  # fmt: skip
@pytest.mark.parametrize(
    "form",
    ["Your payment will be processed", "We will take payment", "You will be billed in USD",
     "You will be billed as OAKLANE", "Your card gets charged", "Your bill is due"],
)  # fmt: skip
def test_a_later_payment_needs_no_period_to_be_seen(form, when, gap, end):
    for text in (f"{when}{end}", f"{when.upper()}{end}", f"{when[0].upper()}{when[1:]}{end}"):
        body = f"Order number: OL-88213\nTotal: $20.00\n{form}{gap}{text}"
        assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0, text


@pytest.mark.parametrize("gap", [" ", "\n"])
@pytest.mark.parametrize("word", ["when", "once", "after", "until", "as soon as"])
@pytest.mark.parametrize(
    "event",
    ["stock arrives", "goods are ready", "inventory becomes available", "booking is confirmed",
     "the booking is confirmed", "ready", "a room is assigned", "an appointment is confirmed",
     "a week has passed", "a week's stay is confirmed",
     "a day-pass is issued", "every guest confirms", "in stock"],
)  # fmt: skip
@pytest.mark.parametrize(
    "form",
    ["Your payment will be processed", "Your payment will be processed securely",
     "We will take payment", "Your card gets charged", "You will be billed as OAKLANE"],
)  # fmt: skip
def test_a_payment_that_waits_for_anything_is_later(form, event, word, gap):
    for text in (f"{word} {event}", f"{word} {event}.", f"{word.capitalize()} {event}"):
        body = f"Order number: OL-88213\nTotal: $20.00\n{form}{gap}{text}"
        assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0, text
        # "Payment after" is always read as owed.
        if (form, word) != ("We will take payment", "after"):
            for line in ("Paid with Visa 1111 $20.00", "paid with Visa 1111 $20.00"):
                paid = _sum(_mail("Order confirmed", "Oak Lane", f"{body}\n{line}"))
                assert paid[1]["counted"] == 1, (text, line)


@pytest.mark.parametrize("end", ["", "."])
@pytest.mark.parametrize("paid", ["Paid", "paid", "PAID"])
@pytest.mark.parametrize(
    "above",
    [f"Next payment due {month}" for month in ("May", "June", "July", "JULY", "August")]
    + [
        "Your card will be billed shortly",
        "Your plan renews monthly",
        "Your card will be billed automatically",
    ],
)
def test_a_paid_line_is_not_part_of_the_line_above(above, paid, end):
    body = f"Order number: OL-88213\nTotal: $20.00\n{above}{end}\n{paid} with Visa 1111 $20.00"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[0] == {"$": "20.00"}


def test_a_next_payment_without_a_paid_line_is_still_owed():
    body = "Order number: OL-88213\nTotal: $20.00\nNext payment due July\nThank you!"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0


@pytest.mark.parametrize("words", ["be", "be fully", "be automatically", "not be"])
def test_a_wrapped_will_be_paid_is_not_paid(words):
    body = f"Order number: OL-88213\nTotal: $20.00\nYour order will {words}\npaid with Visa 1111 $20.00 when it ships"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0


@pytest.mark.parametrize("next_line", ["When will it arrive?", "After-sales support: visit our site", "Order placed on Feb 3", "Delivery: Feb 5", "First item: Mug", "Shipping to Pune", "Oak Lane, 3 Main St", "Tomorrow we will email tracking.", "24/7 support", "12 Market Street", "5 Marlowe Road"])  # fmt: skip
@pytest.mark.parametrize("how", ["in USD", "as OAKLANE"])
def test_the_next_line_of_an_order_is_not_part_of_the_bill(how, next_line):
    body = f"Order number: OL-88213\nTotal: $20.00\nYou will be billed {how}\n{next_line}"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[0] == {"$": "20.00"}


@pytest.mark.parametrize("end", [" ", "\n"])
def test_a_line_break_does_not_hide_a_payment(end):
    body = f"Order number: OL-88213\nTotal: $20.00\nPaid with Visa 1111. Your card will be billed{end}as OAKLANE{end}in USD{end}on your statement.\nOrder placed on Feb 3"  # fmt: skip
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[0] == {"$": "20.00"}
    body = "Order number: OL-88213\nTotal: $20.00\nYour card will be billed as OAKLANE\nOrder placed on Feb 3"  # fmt: skip
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[0] == {"$": "20.00"}


@pytest.mark.parametrize(
    "note",
    [
        "Once your order ships, your card will be charged as OAKLANE.",
        "After your free month, you will be charged $20.00 every month.",
        "On Feb 3 your card will be charged in USD.",
        "Nothing has been taken yet: your card will be charged in USD.",
        "Your card will be charged as your order is processed.",
        "Your card will be charged as each item leaves our warehouse.",
        "You will be charged as items are packed.",
        "Your card will be charged each time an item is sent.",
        "You will be charged monthly on the next billing date.",
        "You will be charged $20.00 every month on the renewal date.",
        "You will be charged monthly following your free period.",
        "You will be charged as a single payment at the property.",
        "You will be charged in USD, at our studio.",
        "You will not be charged any amount today.",
        "Your card will not be charged any money at this time.",
        "You won't be charged any money for now.",
        "You will not be charged for delivery today; the courier collects the money.",
        "You will not be charged any fees now. We take payment when it ships.",
        "You will not be charged extra. We charge your card at dispatch.",
        "Thank you for your payment method. You will be billed in March.",
        "Billed on 3 Feb",
        "Billed on: Feb 3",
        "Charge date: 2027-02-03",
        "Billing date: 02/03/2027",
        "Pay your driver on arrival",
        "Your financing application is under review.",
        "Your bill of $20.00 is set to be paid with Visa 1111 on Feb 3.",
        "You will be billed at renewal.",
    ],
)
def test_a_charge_that_waits_for_something_is_not_spent(note):
    body = f"Order number: OL-88213\nTotal: $20.00\n{note}"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0


@pytest.mark.parametrize(
    "note",
    [
        "Paid with Visa 1111 $20.00\nBilled monthly: you will be billed once",
        "Paid with Visa 1111 $20.00\nyou will be billed once",
        "Paid with Visa 1111 $20.00\nWill be billed monthly at renewal",
        "Paid with Visa 1111 $20.00\nUntil you cancel, you will be billed once",
        "You will be billed monthly, cancel any time before it renews.",
        "You will be billed monthly at renewal.",
        "You will be billed monthly and can cancel before we renew.",
        "Your card gets charged once, not once per item.",
        "Your card gets charged in USD.",
        "Your card gets charged for shipping.",
        "Your subscription billing date: Feb 3",
        "Your following billing date: Feb 3",
        "Your new billing date is Feb 3",
        "Change your payment date: Feb 3 is the last day",
        "Your next subscription billing date: Feb 3",
        "You will not be charged for returns.",
        "You will not be charged again until Feb 3.",
        "You will be billed in USD at the current rate.",
    ],
)
def test_a_note_about_other_bills_does_not_hide_an_order(note):
    body = f"Order number: OL-88213\nTotal: $20.00\n{note}"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[0] == {"$": "20.00"}


@pytest.mark.parametrize(
    "note",
    [
        "We reversed the refund. Refund amount: $20.00",
        "We can no longer issue a refund of $20.00. Refund amount: $20.00",
        "We neither approved nor issued a refund of $20.00.",
        "Once your item arrives, $20.00 is refunded to your card. Refund amount: $20.00",
    ],
)
def test_a_refund_that_was_not_made_gives_nothing_back(note):
    order = _mail("Order confirmed", "Oak Lane", "Order number: OL-88213\nTotal: $50.00")
    refund = _mail("Your refund", "Oak Lane", f"Order number: OL-88213\n{note}", at=86400)
    refund["id"] = "m-2"
    assert _sum(order, refund)[0] == {"$": "50.00"}


@pytest.mark.parametrize("paid", ["", "Paid with Visa 1111 $20.00\n"])
@pytest.mark.parametrize(
    "end", ["", ".", "\nOrder placed on Feb 3", ". Your order arrives tomorrow."]
)
@pytest.mark.parametrize("verb", ["charged", "billed", "debited"])
@pytest.mark.parametrize(
    "note",
    ["will be {} monthly", "will be {} each year", "will be {} $20.00 every month",
     "will be {} as OAKLANE on your statement", "will be {} in USD", "will be {} again",
     "will not be {} again", "won't be {} twice", "will not be {} any extra fees"],
)  # fmt: skip
def test_small_print_in_any_words_does_not_hide_an_order(note, verb, end, paid):
    body = f"Order number: OL-88213\nTotal: $20.00\n{paid}Your card {note.format(verb)}{end}"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[0] == {"$": "20.00"}


@pytest.mark.parametrize("how", ["Billed on", "Billing date:", "Charged on", "Payment date is"])
def test_a_billing_day_counts_once_it_has_come(how):
    def counted(days, year=" %Y"):
        mail = _mail("Order confirmed", "Oak Lane", "")
        day = datetime.fromtimestamp(int(mail["internalDate"]) / 1000 + days * 86400, UTC)
        body = f"Order number: OL-88213\nTotal: $20.00\n{how} {day.strftime('%b %d' + year)}"
        return _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"]

    for year in ("", " %Y"):
        assert [counted(days, year) for days in (-40, -1, 0, 5, 40)] == [1, 1, 1, 0, 0]


@pytest.mark.parametrize("how", ["", " in USD", " in USD,", " as OAKLANE", " $20.00", " monthly"])
@pytest.mark.parametrize(
    "when",
    [
        "in two weeks", "in 2 weeks", "in 24 hours", "in 48 hours", "in one month", "in a month",
        "in two days", "in 30 days", "in about three weeks", "in the next 24 hours", "within 7 days",
        "tomorrow", "tonight", "next week", "this Friday", "by Monday", "at the end of the month",
        "on Feb 3", "on 2/3", "at delivery",
    ],
)  # fmt: skip
def test_a_bill_for_a_later_time_is_not_spent(how, when):
    body = f"Order number: OL-88213\nTotal: $20.00\nYou will be billed{how} {when}."
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0


@pytest.mark.parametrize(
    "note",
    [
        "Your card will be billed as OAKLANE.",
        "Your card will be billed as OAKLANE on your statement.",
        "Your card will be billed as OAKLANE on your next statement.",
        "You will be billed as OAKLANE, 12 Market Street.",
        "You will be billed in USD as OAKLANE.",
        "Your statement will show the charge as OAKLANE.",
        "Your payment will be processed securely.",
        "Your card gets charged once\nThank you!",
        "Your card gets charged once a month",
        "Your card gets charged once every billing cycle.",
        "Your payment will be processed by our bank",
        "Paid with Visa 1111 $20.00\nYour payment will be processed tomorrow",
        "Paid with Visa 1111. It will be billed as OAKLANE in USD on your card statement.",
        "Your card will be billed in USD on your statement.",
        "You will be billed in USD, and your bank may add a fee when converting.",
        "This purchase will be billed as OAKLANE from our store.",
        "You will be billed again next month.",
        "You will be billed again when your plan renews.",
        "You will be billed $20.00 every month unless you cancel before your next billing date.",
        "Paid with Visa 1111. You'll be charged again on Feb 3.",
        "We will not charge you again for this order.",
        "We'll never charge you hidden fees.",
        "Your statement will show this; you will be billed in USD.",
        "Your subscription will renew monthly. You will be billed monthly until you cancel.",
        "Visa ending 1111 $20.00\nYou will be billed $20.00 each month until you cancel.",
    ],
)
def test_small_print_about_charges_does_not_hide_an_order(note):
    body = f"Order number: OL-88213\nTotal: $20.00\n{note}"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[0] == {"$": "20.00"}


def test_only_the_paid_amount_counts_beside_a_later_charge():
    body = "Amount paid $15.00\nVisa 1111 $15.00\nYou'll be charged $20.00 to your Visa on Feb 3."
    assert _sum(_mail("Your receipt", "Oak Lane", body))[0] == {"$": "15.00"}


def test_a_paid_receipt_may_also_name_the_next_charge():
    for ahead in (
        "Your subscription will be charged $20.00 to your Visa on Feb 3.",
        "Your next payment of $20.00 to your Visa is on Feb 3.",
    ):
        for body in (f"Amount paid $20.00\nVisa 1111 $20.00\n{ahead}", f"{ahead}\nAmount paid $20.00"):  # fmt: skip
            assert _sum(_mail("Your receipt", "Oak Lane", body))[0] == {"$": "20.00"}, body


@pytest.mark.parametrize(
    "denied",
    [
        "We have not issued a refund of $20.00.",
        "We haven't issued a refund of $20.00.",
        "Your refund of $20.00 has not been issued.",
        "We were unable to process your refund of $20.00.",
    ],
)
def test_a_refund_that_was_denied_changes_nothing(denied):
    bought = _mail("Your receipt from Oak Lane", "Oak Lane", "Order number: OL-88213\nTotal: $50.00\nVisa 1111 $50.00")  # fmt: skip
    about = _mail("About your refund", "Oak Lane", denied, at=DAY)
    made = _mail("Your refund from Oak Lane", "Oak Lane", "We have issued a refund of $20.00.", at=2 * DAY)  # fmt: skip
    assert _sum(bought, about)[0] == {"$": "50.00"}
    assert _sum(bought, about, made)[0] == {"$": "30.00"}


@pytest.mark.parametrize(
    "policy", ["cannot be refunded", "can't be refunded", "will not be refunded"]
)
def test_a_refund_policy_does_not_hide_a_refund_that_was_made(policy):
    made = _mail("Your refund from Oak Lane", "Oak Lane", f"We've issued a refund of $20.00. Shipping {policy}.")  # fmt: skip
    assert _sum(made)[0] == {"$": "-20.00"}


@pytest.mark.parametrize("subject", ["Your subscription", "Your receipt", "Order confirmed"])
@pytest.mark.parametrize("before", ["", "Your payment was received. "])
def test_an_amount_that_is_only_a_later_charge_is_not_counted(subject, before):
    body = f"{before}Upcoming charge: $20.00 to your Visa on Feb 3."
    assert _sum(_mail(subject, "Notely", body))[0] == {}


@pytest.mark.parametrize(
    ("subject", "body"),
    [
        ("Your Notely plan", "Notely Pro\nRenewal date: Feb 3\nPayment method: Visa 1111\nPrice: $20.00"),
        ("Your Notely plan", "On Feb 3 you'll be charged $20.00 to your Visa 1111."),
        ("Your subscription", "You'll be charged $20.00 to your Visa on Feb 3."),
        ("Welcome to Oak Gym", "Your card on file is Visa 1111.\nMonthly dues: $20.00"),
        ("New lamp for you", "Buy with Visa: $20.00"),
        ("Your statement", "Thanks, your last payment was received.\nNew balance: $20.00\nAutoPay with Visa 1111"),
    ],
)  # fmt: skip
def test_a_card_beside_a_price_is_not_proof_of_payment(subject, body):
    assert _sum(_mail(subject, "Notely", body))[1]["counted"] == 0


@pytest.mark.parametrize(
    "note",
    [
        "Reply if you have questions\nPayment due at pickup",
        "Let us know if you need help\nYour payment was declined",
        "Payment status: Pending",
        "Status\nPending",
        "Your card was authorized for this amount.",
        "We have authorized $20.00.",
        "Your card hasn't yet been charged.",
        "Your card will not be charged until we ship.",
        "We charge your Visa 1111 when your order ships.",
        "Payment scheduled Feb 3",
        "Payment method: COD",
        "Payment method: Invoice, net 30",
        "A temporary hold of $20.00 was placed on Visa 1111",
    ],
)
def test_an_order_that_is_not_paid_yet_is_not_counted(note):
    body = f"Thank you for your order.\nOrder number: OL-88213\nTotal: $20.00\n{note}"
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0


def test_an_email_too_long_to_read_whole_is_not_counted_on_a_guess():
    body = "Total $20.00\nVisa 1111 $20.00\n" + "Terms of sale apply. " * 900
    body += "\nYour card will be charged when it ships."
    assert _sum(_mail("Order confirmed", "Oak Lane", body))[1]["counted"] == 0


BOUGHT_FOR_50 = ("Your receipt from Oak Lane", "Oak Lane", "Order number: OL-88213\nTotal: $50.00\nVisa 1111 $50.00")  # fmt: skip


@pytest.mark.parametrize(
    ("net", "subject", "body"),
    [
        ("50.00", "About your refund", "If approved, you will be refunded on Feb 3. Refund amount: $20.00"),
        ("50.00", "About your refund", "We issued a prepaid refund label. Refund amount: $20.00 once we receive it."),
        ("50.00", "About your refund", "We issued your refund request number 8821. Refund amount: $20.00"),
        ("50.00", "About your refund", "Your refund request for $20.00 was denied. Refund amount: $20.00"),
        ("50.00", "About your refund", "Refund total: $20.00\nStatus: pending"),
        ("50.00", "About your refund", "Your refund of $20.00 was denied. Amount refunded: $0.00"),
        ("50.00", "About your refund", "You asked for a refund of $20.00. Amount refunded: $0.00"),
        ("30.00", "About your refund", "Refund of $20.00 issued. Amount refunded: $20.00"),
        ("30.00", "Your refund request was approved", "We have issued a refund of $20.00 to Visa 1111."),
        ("30.00", "Your refund", "We've processed your refund of $20.00."),
        ("30.00", "Your refund", "We have issued a refund of $20.00. We do not issue refunds for gift wrap."),
        ("30.00", "Your refund", "We have issued a refund of $20.00. No refund is given for shipping."),
    ],
)  # fmt: skip
def test_only_money_that_came_back_is_taken_off(net, subject, body):
    assert _sum(_mail(*BOUGHT_FOR_50), _mail(subject, "Oak Lane", body, at=DAY))[0] == {"$": net}


def test_two_senders_a_day_apart_are_two_purchases():
    cafe = [
        _mail("Your receipt", "Blue Fern Cafe", "Amount paid $4.50", sender=f"Blue Fern Cafe <hi@{at}>", at=n * DAY)
        for n, at in enumerate(("bluefern.zz", "tillpost.zz"))
    ]  # fmt: skip
    assert _sum(*cafe)[0] == {"$": "9.00"}
    gifts = [
        _mail(f"Your receipt from {shop}", shop, "Total $20.00\nVisa 1111\nRecipient\nSam Lee", at=n * DAY)
        for n, shop in enumerate(("Oak Lane", "Red Leaf"))
    ]  # fmt: skip
    assert _sum(*gifts)[0] == {"$": "40.00"}


NUMBERED_ORDER = "Order number: OL-88213\nTotal: $20.00\n"


@pytest.mark.parametrize(
    "later",
    [
        "Payment will be captured when your order ships.",
        "We will capture payment at dispatch.",
        "Your card won't be touched until we ship.",
        "Amount to pay: $20.00",
        "You will pay $20.00 on Feb 3.",
        "Your balance of $20.00 is due July 3.",
        "We will email you a payment link.",
    ],
)
def test_an_order_that_says_when_money_moves_is_not_spent_yet(later):
    _, result = _sum(_mail("Order confirmed", "Oak Lane", NUMBERED_ORDER + later))
    assert (result["counted"], result["not_counted"]) == (0, 1)


def test_who_gets_the_parcel_is_not_the_shop():
    parcel = "Total: $20.00\nPaid with Visa 1111\nRecipient:\nMaya Fern\n"
    oak = _mail("Your receipt from Oak Lane", "Oak Lane", parcel)
    leaf = _mail("Your receipt from Red Leaf", "Red Leaf", parcel, at=600)
    assert _sum(oak, leaf)[0] == {"$": "40.00"}
    cancelled = _mail("Your order was cancelled", "Red Leaf", "Your order was cancelled.\nTotal: $20.00\nRecipient:\nMaya Fern\n", at=9 * 86400)  # fmt: skip
    assert _sum(oak, cancelled)[0] == {"$": "20.00"}


@pytest.mark.parametrize("name", ["Receipts", "Customer Service"])
def test_two_shops_with_one_general_sender_name_are_both_shown(name):
    body = "Total: $20.00\nPaid with Visa 1111"
    _, result = _sum(
        _mail("Your receipt", name, body, sender=f"{name} <hello@oaklane.zz>"),
        _mail("Your receipt", name, body, sender=f"{name} <hello@redleaf.zz>", at=600),
    )
    assert result["counted"] + result["not_counted"] == 2


@pytest.mark.parametrize(
    "words",
    [
        "If you want to keep this order, update your card: your payment was declined.",
        "If you still want these items, note that your payment was declined.",
    ],
)
def test_an_earlier_if_does_not_hide_a_declined_payment(words):
    assert _sum(_mail("Order confirmed", "Oak Lane", NUMBERED_ORDER + words))[1]["counted"] == 0


@pytest.mark.parametrize(
    "words",
    [
        "If, for any reason, your payment was declined, contact us.",
        "If your card expires, or your payment was declined, contact us.",
        "If your bank says that your\npayment was declined, contact us.",
    ],
)
def test_small_print_about_a_declined_payment_does_not_hide_a_paid_order(words):
    paid = NUMBERED_ORDER + "Paid with Visa 1111\n" + words
    assert _sum(_mail("Order confirmed", "Oak Lane", paid))[1]["counted"] == 1


def test_one_shop_writing_from_two_addresses_is_counted_once_and_listed_once():
    body = "Total: $20.00\nPaid with Visa 1111"
    money, result = _sum(
        _mail("Your receipt", "Oak Lane", body, sender="Oak Lane <hello@oaklane.zz>"),
        _mail("Your receipt", "Oak Lane", body, sender="Oak Lane <hello@oakmail.zz>", at=60),
    )
    assert money == {"$": "20.00"}
    assert (result["counted"], result["not_counted"]) == (1, 1)


@pytest.mark.parametrize(
    "subject", ["Oak Lane Direct,: $12.40 USD", "Receipt for your payment to Oak Lane Direct,"]
)
def test_a_shop_name_paypal_cut_short_keeps_no_comma(subject):
    _, sender, body, _ = _paypal("Oak Lane Direct,", "12.40")
    rows = month.add_up([month.read_receipt(_mail(subject, "", body, sender=sender))])["rows"]
    assert [row["shop"] for row in rows] == ["Oak Lane Direct"]


def test_an_unclear_amount_in_rupees_is_listed_for_the_owner_like_any_other():
    body = "We received your payment towards installment 4. Installment 5 is pending. Amount paid: {}5,000.00"
    for written in ("Rs. ", "Rs.", "₹", "INR "):
        money, result = _sum(_mail("Payment received", "Alder Gold", body.format(written)))
        assert (money, result["counted"], result["not_counted"]) == ({}, 0, 1)
    # The name of a cable is not money.
    assert not month._STATED_AMOUNT.search("Your RS232 cable has shipped")


GOLD = "Alder Gold Advantage Plan installment"


@pytest.mark.parametrize(
    ("subject", "body"),
    [
        (GOLD, "Dear Customer,\nWe have received your payment of Rs. 5,000/- towards installment 4 of 10.\nReceipt No: RG20411"),
        (GOLD, "Your installment of ₹5,000 for plan account no. GA10023 has been successfully paid.\nTransaction ID: TX9918221"),
        (GOLD, "Rs. 5,000 has been debited from your account by e-mandate for your plan."),
        (GOLD, "We thank you for your instalment.\nInstallment Amount | Rs. 5,000/-\nTotal Amount Paid | Rs. 20,000/-"),
        ("Installment 4 received", "Dear Mr. Rao, RS. 5,000.00 has been received towards your plan.\nMaturity value: Rs. 55,000\nNext instalment will be debited on 5 Jan 2027."),
        ("Payment received for your plan", "Installment No: 4\nAmount Paid: Rs. 5,000/-\nNext installment due date: 05-Jan-2027"),
        ("Payment confirmation - Gold savings plan", "You have successfully paid ₹5,000 towards your gold savings plan. Installment 4/11."),
        ("Installment payment receipt", "Receipt Number: RC00912\nInstallment amount: INR 5,000.00\nPayment status: Success"),
        ("Installment receipt", "Received with thanks Rs. 5,000/- towards installment 4.\nMode: Credit Card"),
        ("Instalment received", "Your instalment of Rs.5000/- has been received. Amount paid till date: Rs. 20,000."),
    ],
)  # fmt: skip
def test_a_paid_installment_of_a_shop_plan_is_counted(subject, body):
    net, result = _sum(_mail(subject, "Alder Gold", body))
    assert (net, result["counted"], result["not_counted"]) == ({"INR": "5000.00"}, 1, 0)


@pytest.mark.parametrize(
    ("subject", "body"),
    [
        ("Your instalment is due", "Your instalment of Rs. 5,000 is due on 5 Jan 2027. Pay now."),
        ("Reminder: plan installment", "Your installment of ₹5,000 is due. If you have already paid, please ignore."),
        ("Payment reminder", "Payment of Rs. 5,000/- towards installment 5 is pending. Once payment is received we will send a receipt."),
        (GOLD, "You paid Rs. 5,000 for installment 4. Installment 5 of Rs. 5,000 is overdue."),
        (GOLD, "We have not received your payment of Rs. 5,000/- towards installment 5."),
        (GOLD, "Have you paid your installment of Rs. 5,000?"),
        (GOLD, "Please ensure you have paid Rs. 5,000 for this installment."),
        ("Installment payment failed", "Your installment of Rs. 5,000 was not successful. Payment failed."),
        ("Upcoming installment", "Rs. 5,000 will be debited on 5 Jan 2027 for your plan installment."),
        ("Start your gold plan", "Pay 10 installments of Rs. 5,000. The last instalment is paid by us. Enrol now."),
        ("Installment received", "Installment 4 received.\nTotal amount paid: Rs. 20,000"),
        ("Installment received", "Thank you for your payment.\nMaturity value: Rs. 55,000"),
        ("Installment received", "We received your payment of Rs. 5,000 for installment 2 of 3 for your order."),
        ("EMI payment received", "We received your EMI installment of Rs. 5,000 for loan 4421."),
        ("SIP installment processed", "Your SIP installment of Rs. 5,000 has been processed. Folio 22."),
    ],
)  # fmt: skip
def test_an_installment_that_is_not_plainly_paid_to_a_shop_is_never_counted(subject, body):
    assert _sum(_mail(subject, "Alder Gold", body))[0] == {}


def test_the_receipt_and_the_note_of_one_installment_are_one_payment():
    note = _mail(GOLD, "Alder Gold", "Your installment of ₹5,000 has been successfully paid.\nTransaction ID: TX9918221")  # fmt: skip
    receipt = _mail("Installment receipt", "Alder Gold", "Amount Paid: ₹5,000.00\nReceipt No: RC00913\nInstallment 4", at=600)  # fmt: skip
    later = _mail("Installment receipt", "Alder Gold", "Amount Paid: ₹5,000.00\nReceipt No: RC00914\nInstallment 5", at=30 * DAY)  # fmt: skip
    assert _sum(note, receipt, later)[0] == {"INR": "10000.00"}


def test_a_purchase_told_in_two_months_is_in_the_first_one_only():
    order = _mail("Order confirmed", "Oak Lane", ORDER)
    receipt = _mail("Your receipt from Oak Lane", "Oak Lane", "Order #OL-88213\nTotal $58.20\nVisa 1111", at=DAY)  # fmt: skip
    lamp = _mail("Your receipt from Red Leaf", "Red Leaf", "Total $5.00\nVisa 1111", at=DAY)
    readings = [month.read_receipt(mail) for mail in (order, receipt, lamp)]
    assert month.add_up(readings[:1])["net"] == [{"currency": "$", "amount": "58.20"}]
    second = month.add_up(readings, readings[1].at)
    assert (second["net"], second["counted"]) == ([{"currency": "$", "amount": "5.00"}], 1)
    assert [row["shop"] for row in second["rows"]] == ["Red Leaf"]
