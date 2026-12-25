"""Payments that big senders state in one fixed form of words. No model is asked.

``receipt_rules`` refuses an email with any doubtful word in it, and the adverts and small print
around a real receipt are full of them ("PayPal Credit", "you authorize us", "cash back"). Each form
here is a whole statement that money was paid, so the words around it do not matter.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal
from typing import Any

from hushh_mcp.operons.mail.money_normalizer import parse_locale_decimal
from hushh_mcp.operons.mail.receipt_rules import (
    _BANK,
    _FAILED,
    _FORWARDED,
    _NOT_SURE,
    _OTHER_MONEY,
    _OTHER_SUBJECT,
)
from hushh_mcp.services.gmail_receipt_amounts import receipt_currency


def money(name: str = "") -> str:
    """An amount with its currency, as people write it. ``name`` tells several in one form apart."""
    return (
        rf"(?:(?P<code{name}>[A-Z]{{3}}) ?)?(?P<symbol{name}>US\$|CA\$|A\$|[$€£₹¥]|Rs\.?)? ?"
        rf"(?P<number{name}>\d(?:[\d.,]*\d)?)(?: ?(?P<after{name}>[A-Z]{{3}})\b)?"
    )


def read_money(match: re.Match[str], name: str = "") -> tuple[Decimal, str] | None:
    currency = receipt_currency(match["code" + name], match["symbol" + name], match["after" + name])
    amount = parse_locale_decimal(match["number" + name], currency=currency) if currency else None
    return (amount, currency) if amount and currency else None


@dataclass(frozen=True)
class Stated:
    amount: Decimal
    currency: str
    shop: str
    document: str
    numbers: frozenset[tuple[str, str]] = frozenset()
    held: bool = False  # Authorized. The payment itself may be told later.


# "You paid $12.00 USD to Oak Lane", from a payment service.
_YOU_PAID_TO = re.compile(
    r"\b[Yy]ou (?P<how>paid|authorized) " + money() + r" to (?P<shop>[^\n]{2,80}?)\s*(?:\n|$)"
)
# "Your payment amount of $10.00 to Oak Lane was received on".
_RECEIVED_BY = re.compile(
    r"\b[Yy]our payment (?:amount )?of " + money() + r" to (?P<shop>[^\n.]{2,80}?) was received\b"
)
_PAYMENT_ID = re.compile(r"\bPayment ID: *([A-Z0-9][A-Z0-9 -]{4,40}?) *(?:\n|$)")
_BEEN_CHARGED = re.compile(r"\byou(?:['’]ve| have) been\s+charged\b", re.I)
_MAYBE = re.compile(r"\b(?:if|once|after|when|until|unless|think|believe)\b[^.]{0,200}", re.I)
_NOT_CHARGED_YET = re.compile(r"\bfree trial\b|\btrial has started\b|\bpayable (?:at|on)\b", re.I)
_CAME_BACK = re.compile(r"\b(?:refunded|returned|back) to\b|^\s*(?:return|refund)\s*$", re.I | re.M)
_ORDER = re.compile(
    r"\border\s*(?:#|number|no\.?)\s*:?\s*(?P<order>(?=[A-Z-]*\d)[A-Z\d][A-Z\d-]{5,40})\b"
    r"|\bgrand total:?\s*(?-i:" + money() + r")",
    re.I,
)
_ORDERED = re.compile(r"^ordered\b", re.I)
_ORDER_FOOTER = re.compile(r"\binvoice\b|\bsold by\b|\bestimated (?=grand total\b)", re.I)
_THANKS = re.compile(r"\bthank(?:s| you) for your order\b", re.I)
# What was bought, any tax, and then the card it was taken from with the sum of both.
_TAKEN_FROM = re.compile(
    r"\bSubtotal\s*:?\s*" + money("_a") + r"(?:\s+(?:Tax|VAT|GST)\s*:?\s*" + money("_b")
    + r")?\s+[^\n]{0,24}\b(?:Card|Visa|Mastercard|Amex|PayPal|Pay)\b[^\n$€£₹¥]{0,24}\s+" + money("_c")
)  # fmt: skip
# A total in a table: its name and its amount are two cells.
_TABLE_TOTAL = re.compile(r"(?:^|\n)Total\s*:?[ |]*" + money() + r"[ |]*(?:\n|$)")
_RELOADED = re.compile(r"\bthank you for reloading your ([\w&' -]{2,40}?) card\b", re.I)

# Paying a card or a loan is not a purchase. What the card bought has its own receipts.
_LENDER = re.compile(
    r"\bcredit(?: card)?$|\bcredit card\b|\bmastercard\b|\bloans?\b|\bmortgage\b|\bsavings\b"
    r"|\bcard (?:services|online)$|\bbarclaycard\b|\bfinancial(?: services)?$|^visa$"
    r"|(?<!\bfood )\bbank(?:,? n\.?a\.?)?$|\b(?:klarna|affirm|afterpay|synchrony|capital one)\b"
    r"|^(?:discover|chase|citi|amex|american express)$|^your [^\n]*\b(?:account|card)\b",
    re.I,
)
_CARD_BILL = re.compile(
    r"\byour available credit will\b|\bminimum payment due\b"
    r"|\byour credit card payment (?:is|was|has)\b",
    re.I,
)
_LOAN_BILL = re.compile(r"\bpayment of [^\n]{2,40} for your [^\n]{2,40} account ending\b", re.I)


def pays_a_lender(evidence: dict[str, Any]) -> bool:
    """The email names who was paid, and it is a card, a loan or the owner's own account."""
    form = _YOU_PAID_TO if evidence["sender_domain_role"] == "payment_processor" else _RECEIVED_BY
    paid_to = form.search(evidence["email_body"])
    return bool(paid_to and _LENDER.search(paid_to["shop"].rstrip(". ")))


def is_a_debt_bill(evidence: dict[str, Any]) -> bool:
    subject, body = evidence["subject"], evidence["email_body"]
    return bool(
        re.search(r"\bpayment\b", subject, re.I)
        and (
            _LENDER.search(evidence["from_name"] or "")
            or _CARD_BILL.search(f"{subject}\n{body}")
            or (_LOAN_BILL.search(body) and re.search(r"\b(?:loans?|mortgage)\b", body, re.I))
        )
    )


def _orders(body: str) -> tuple[Decimal, str, frozenset[tuple[str, str]]] | None:
    """Every order in the email with its own grand total. One without a total makes it unclear."""
    totals: dict[str, tuple[Decimal, str] | None] = {}
    order = None
    for match in _ORDER.finditer(body):
        if match["order"]:
            order = match["order"].casefold()
            totals.setdefault(order, None)
            continue
        paid = read_money(match)
        if order is None or paid is None or totals[order] not in {None, paid}:
            return None
        totals[order] = paid
    known = [paid for paid in totals.values() if paid]
    if not known or len(known) != len(totals) or len({currency for _, currency in known}) != 1:
        return None
    # ponytail: several orders in one email are one row. Split them if a cancelled one hides the rest.
    return (
        sum((amount for amount, _ in known), Decimal(0)),
        known[0][1],
        frozenset(("order", order) for order in totals),
    )


def stated_payment(evidence: dict[str, Any], total: dict[str, Any] | None) -> Stated | None:
    """The payment an email states in one of these forms. The caller has ruled out refunds."""
    subject, body = evidence["subject"], evidence["email_body"]
    sender = evidence["from_name"] or ""
    if (
        evidence["promotion"]
        or _FORWARDED.search(subject)
        or _FORWARDED.search(body)
        or _FAILED.search(f"{subject}\n{body}")
        or re.search(r"\b(?:cancel\w*|refund\w*|declined)\b", subject, re.I)
    ):
        return None
    totals = {
        (Decimal(str(row["amount"])), row["currency"]) for row in evidence["total_candidates"]
    }

    if evidence["sender_domain_role"] == "payment_processor":
        match = _YOU_PAID_TO.search(body)
        paid = read_money(match) if match else None
        if not match or not paid or (totals and paid not in totals):
            return None
        return Stated(
            *paid,
            match["shop"].rstrip(". "),
            "payment_confirmation",
            held=match["how"] == "authorized",
        )
    if evidence["sender_domain_role"] == "webmail":
        return None

    if match := _RECEIVED_BY.search(body):
        paid = read_money(match)
        number = _PAYMENT_ID.search(body)
        numbers = frozenset({("payment", number.group(1).casefold())}) if number else frozenset()
        return Stated(*paid, match["shop"], "payment_confirmation", numbers) if paid else None

    if _ORDERED.search(subject) and _THANKS.search(body):
        plain = _ORDER_FOOTER.sub("", body)
        found = None if _NOT_SURE.search(plain) or _OTHER_MONEY.search(plain) else _orders(body)
        return Stated(found[0], found[1], sender, "order_confirmation", found[2]) if found else None

    one = next(iter(totals)) if len(totals) == 1 and total else None
    if not totals and (cell := _TABLE_TOTAL.search(body)):
        one = read_money(cell)
    if one and one[0] <= 0:
        one = None
    if re.search(r"\breceipt\b", subject, re.I) and not _OTHER_SUBJECT.search(subject):
        if one and _BEEN_CHARGED.search(_MAYBE.sub("", body)) and not _NOT_CHARGED_YET.search(body):
            return Stated(*one, sender, "receipt")
        if (match := _TAKEN_FROM.search(body)) and not _CAME_BACK.search(body):
            goods, paid = read_money(match, "_a"), read_money(match, "_c")
            tax = parse_locale_decimal(match["number_b"] or "0", currency=paid[1]) if paid else None
            if goods and paid and tax is not None and goods[0] + tax == paid[0]:
                return Stated(*paid, sender, "receipt")
    card = _RELOADED.search(body)
    if (
        one
        and card
        and re.search(r"\border number\b", body, re.I)
        and card.group(1).casefold() in sender.casefold()
        and not _BANK.search(sender)
    ):
        return Stated(*one, sender, "receipt")  # Money for one shop is spent there.
    return None


__all__ = ["Stated", "money", "is_a_debt_bill", "pays_a_lender", "read_money", "stated_payment"]
