"""What the owner's receipts add up to since a day, read by fixed rules. No model is asked.

Each email is read by ``receipt_rules`` and its answer passes the same checks as the receipt
extractor's. Only a payment or refund the email itself proves is added. One that is not clear is
counted apart and never added. The owner is told which emails the sum came from and which were
left out. No body text leaves here, and the log has counts only.
"""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from hushh_mcp.operons.mail.currency import _DOLLAR_CODES, VALID_ISO4217_CODES
from hushh_mcp.operons.mail.money_normalizer import format_canonical_decimal
from hushh_mcp.operons.mail.receipt_rules import (
    _BANK,
    _NOT_BOUGHT,
    _NOT_REFUNDED,
    _REFUNDED,
    read_rest,
    settle_order,
    settle_text,
)
from hushh_mcp.services import mail_receipt_readings
from hushh_mcp.services.gmail_live_receipts_service import (
    GmailLiveReceiptsService,
    ReceiptReadSession,
    RequireAccess,
    _evidence,
    _preferred_total,
    _validated_projection,
)
from hushh_mcp.services.gmail_metadata_reader import RECEIPTS_QUERY
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.mail_receipt_forms import (
    RECIPIENT,
    Stated,
    is_a_debt_bill,
    is_charged_later,
    money,
    only_amount,
    pays_a_lender,
    read_money,
    stated_payment,
    unwrapped,
)

_logger = logging.getLogger(__name__)

# More receipt emails than this in the days asked for, and the answer says it is partial.
_MAX_EMAILS = 2500
# Gmail allows an owner 6,000 units a minute and one full email costs 60.
# This leaves some for the Inbox.
_MAX_OPENED = 90
_BATCH = 10
# A PDF that could not be read is tried this often. Then the answer says it is partial.
_TRIES = 3
# Stop here, so what was read of two mailboxes is answered before the app stops waiting.
_READ_SECONDS = 15.0
_BROKEN = "broken"
_SAME_PURCHASE_SECONDS = 2 * 86400
_SAME_MOMENT_SECONDS = 3600
_SAME_MINUTES_SECONDS = 300
_SAME_REFUND_SECONDS = 10 * 86400
_HELD_SECONDS = 7 * 86400
_CANCEL_SECONDS = 30 * 86400
_DOLLARS = {"$", *_DOLLAR_CODES}

# Payments that use none of the words the receipt reader looks for: a renewal, a donation, a ride,
# a shop that writes in another language. They only let the email be read.
_PAYMENT_WORDS = re.compile(
    r"\b(?:amount charged|you(?:'ve|’ve| have)? paid|you were charged|your receipt"
    r"|(?:visa|mastercard|amex|american express)[ .*•x-]{0,20}\d{4}"
    r"|gesamtbetrag|gesamtsumme|montant (?:total|payé)|total (?:pagado|pago|payé|ttc)"
    r"|importe total|totale ordine)\b|合計|总计",
    re.I,
)
_STATED_AMOUNT = re.compile(
    r"[$€£₹¥]\s?\d|\b(?:Rs\.?|RS[. ])\s?\d|(?<![\d.,])(?!0)\d[\d.,]{0,20}\s?(?:€|£|(?:CODE)\b)|\b(?:CODE)\s\d".replace(
        "CODE",
        "|".join(sorted(VALID_ISO4217_CODES)),  # "18:57 UTC" is not money.
    )
)

_MONEY = money()
_REFUND_MONEY = (
    re.compile(
        r"\b(?i:refund(?:ed)?(?: (?:amount|total))?(?: (?:you|of|for)){0,2}|amount refunded"
        r"|refund from [^\n$€£₹¥]{2,60}"
        r"|total\s+refund(?:ed)?)(?:&nbsp;|[\s:=-])*" + _MONEY
    ),
    re.compile(
        r"(?<![\d.,])" + _MONEY + r" (?i:(?:has been|have been|was|is being|is) refunded"
        r"|refund (?:is|was|has been) (?:complete|completed|issued|processed|sent))\b"
    ),
)
_REFUND_DONE = re.compile(
    r"\b(?:amount refunded|refund(?:ed)? (?:amount|total)|total refund(?:ed)?)\b"
    r"|\brefund of \S{1,15} (?:was|has been|is) (?:issued|processed|completed?|sent)\b",
    re.I,
)
# The same, so plain that a word like "request" beside it does not matter.
_MONEY_BACK = re.compile(
    r"\b(?:amount refunded|refunded on (?:\w+ \d|\d)|(?:was|been) refunded to"
    r"|(?<!be )issued (?:the|a|your) (?:(?:full|partial|\S*\d\S*) ){0,2}refund\b(?! (?:request|label)))\b",
    re.I,
)
# It says that no money came back. Nothing else in the email outweighs that.
# What "cannot be refunded", like shipping, is the shop's policy and not about this refund.
_NO_REFUND = re.compile(
    r"\b(?!\S+ be refunded)(?:not|never|cannot|unable to|\w+n['’]t)\s+(?:(?:yet|been|be|able|to|currently|actually)\s+){0,4}"
    r"(?:refund(?:ed)?\b|(?:issued?|processe?d?|approved?|made?|sen[dt]|completed?|grant(?:ed)?)\b"
    r"[^.\n$€£₹¥]{0,40}\brefund\b)"
    r"|\brefund\b(?:[^.\n]|\.\d){0,60}\b(?:not|never|\w+n['’]t)\s+(?:yet\s+)?(?:been\s+)?"
    r"(?:issued|processed|approved|made|sent|completed?|granted)\b"
    r"|\bno refund\b(?![^.\n]{0,20} for\b)",
    re.I,
)
# The money is not back yet, or may never be, whatever else the email says.
_NOT_BACK_YET = re.compile(
    r"\bdenied\b|\beligible\b|\bif approved\b|\bunder review\b|\bon hold\b|\bafter inspection\b"
    r"|\b(?:once|when|after|until) (?:we (?:receive|get|inspect)|(?:your|the) (?:items?|return|package) (?:arrives?|is))\b"
    r"|\bwill (?:be |get )?refund|\breversed (?:the|your|this) refund\b|\b(?:neither|no longer|refused? to)\b[^.\n]{0,40}\brefund"
    r"|\brefund (?:\w+:? ){0,2}(?:pending|estimated|expected|failed|reversed|declined|rejected|refused|cancell?ed)\b"
    r"|\b(?:pending|estimated|expected) refund\b|\bstore credit\b|\bstatus:?\s+(?:pending|failed|reversed|processing)\b",
    re.I,
)
# "If you don't see your refund in 10 days" follows a refund that was made.
_REFUND_HELP = re.compile(r"\bif you (?:do not|don['’]t|have not|haven['’]t)\b[^\n.]*", re.I)
# Money that comes back without a purchase of the owner's: from a tax office, or paid to a buyer.
_NOT_THEIR_REFUND = re.compile(
    r"\btax refund\b|\byour buyer\b|\byou(?:['’]ve| have)? (?:issued|refunded)\b", re.I
)
# Not one purchase: a sum of many, or one that has not happened.
_NOT_ONE_PURCHASE = re.compile(
    r"\b(?:(?:monthly|weekly|annual|yearly|spending|account) (?:\w+ )?summary"
    r"|upcoming (?:\w+ )?(?:charge|payment|renewal|receipt|invoice)|receipt preview"
    r"|(?:payment|renewal) reminder|your (?:\w+ )?receipts|year in review)\b",
    re.I,
)
# Somebody else paid the owner.
_MONEY_IN = re.compile(r"\bdeposited to\b[^.]{0,20}\bbalance\b", re.I)
_NOT_YET = re.compile(
    r"\b(?:we['’]ll|we will) charge\b|\bpayable (?:at|on|upon)\b"
    r"|\bcharged? (?:\w+ ){0,5}(?:when|once|until) (?:\w+ ){0,3}(?:ship\w*|dispatch\w*|deliver\w*)\b"
    r"|\bpayment (?:status:?\s+)?(?:is )?(?:pending|processing|outstanding)\b|\bpay(?:ment)? (?:in \d+ days|after|on collection)\b"
    r"|\bto be paid (?:at|on|by|when|in)\b|\bno charge (?:has|was)\b|\bnot (?:yet )?been (?:charged|billed)\b(?! for)"
    r"|\bcash on delivery\b|\bpayment method:? COD\b|\b(?:temporary|authori[sz]ation) hold\b",
    re.I,
)
_ONE_OF_SEVERAL = re.compile(
    r"\b(?:shipment \d+ of \d+|partial shipment|partially shipped|part of your order)\b", re.I
)
_UPDATED = re.compile(r"\b(?:updated|revised|final|corrected|adjusted)\b", re.I)
_SAYS_PAID = re.compile(
    r"\byou(?:['’]ve| have)? paid\b|\breceived your [\w ]{0,20}payment\b|\bpayment received\b|\bamount paid\b"
    r"|\byou placed an? (?=\S*\d)\S{2,15}(?: [a-z]{3})? order\b",
    re.I,
)
_NAMES_CARD = re.compile(
    r"\b(?:visa|mastercard|amex|american express|apple pay|google pay|(?:card|account) ending)\b",
    re.I,
)
_ANSWER = re.compile(r"\s*(?:re|fwd?|aw|wg)\s*:", re.I)


@dataclass(frozen=True)
class Reading:
    """What one email says about the owner's money. No amount when it is not clear."""

    kind: str  # "payment", "refund", or "void" for a payment that failed or was cancelled
    amount: Decimal | None
    currency: str | None
    document: str
    shop: str
    sender: str
    numbers: frozenset[tuple[str, str]]
    at: float
    updated: bool = False
    part: bool = False
    # Whether the shop says a payment service took the money. That one gives its own numbers.
    by_service: bool = False
    # Whether it names the card that paid, and whether the money is only held so far.
    by_card: bool = False
    held: bool = False
    # Whether the email names the office it collected for, which several sites can do.
    collected: bool = False
    # The one amount an unclear email states, for the owner to say whether it was paid.
    likely: tuple[Decimal, str] | None = field(default=None, compare=False)
    # What the owner is shown for this email. It decides nothing.
    mail: dict[str, Any] = field(default_factory=dict, compare=False, repr=False)

    @property
    def values(self) -> frozenset[str]:
        return frozenset(value for _, value in self.numbers)


def _with_signals(message: dict[str, Any]) -> dict[str, Any]:
    evidence: dict[str, Any] = _evidence(message)
    evidence["promotion"] = "CATEGORY_PROMOTIONS" in (message.get("labelIds") or [])
    # "Keep this receipt. Thanks" is not receipt number Thanks.
    evidence["order_candidates"] = [
        candidate
        for candidate in evidence["order_candidates"]
        if re.search(r"\d", candidate["value"])
    ]
    # The preview ends where the email starts again, so words from both can look like one total.
    parts = [
        " ".join((evidence[key] or "").split())
        for key in ("subject", "snippet", "body", "structured_jsonld_text")
    ]
    evidence["total_candidates"] = [
        total
        for total in evidence["total_candidates"]
        if any(" ".join(total["excerpt"].split()) in part for part in parts)
    ]
    if evidence["receipt_signals"] or evidence["test_document"]:
        return evidence
    text = f"{evidence['subject']}\n{evidence['snippet']}\n{evidence['body']}"
    totals = evidence["total_candidates"]
    words = _PAYMENT_WORDS.search(text) if _STATED_AMOUNT.search(text) else None
    if evidence["order_candidates"] and totals:
        signal = {"id": "receipt:order_total", "excerpt": totals[0]["excerpt"]}
    elif words:
        signal = {"id": "receipt:payment_words", "excerpt": words.group(0)}
    else:
        return evidence
    evidence["receipt_signals"].append({**signal, "kind": "content"})
    evidence["event_candidates"].append(
        {
            "id": "event:purchase",
            "event_type": "purchase",
            "excerpt": evidence["subject"][:160],
        }
    )
    return evidence


def _shop(name: str | None) -> str:
    """A shop's name without how it is registered: "Notely, Inc." is Notely."""
    plain = re.sub(r"[^\w ]", " ", (name or "").casefold())
    return " ".join(re.sub(r"\b(?:inc|llc|ltd|limited|corp|gmbh|pvt)\b", " ", plain).split())


def _refunded(evidence: dict[str, Any]) -> tuple[Decimal, str] | None:
    """The money the email says came back. A bare total may be that of the whole order."""
    text = _REFUND_HELP.sub("", f"{evidence['subject']}\n{evidence['email_body']}")
    if _NO_REFUND.search(text) or _NOT_BACK_YET.search(text):
        return None
    if not _MONEY_BACK.search(text) and (
        _NOT_REFUNDED.search(text) or not (_REFUNDED.search(text) or _REFUND_DONE.search(text))
    ):
        return None
    found = set()
    for match in (match for pattern in _REFUND_MONEY for match in pattern.finditer(text)):
        if not re.search(r"[1-9]", match["number"]):
            return None  # "Amount refunded: $0.00" says that nothing came back.
        if amount := read_money(match):
            found.add(amount)
    return found.pop() if len(found) == 1 else None


def read_receipt(message: dict[str, Any]) -> Reading | None:
    """What one email proves was paid or paid back, or that it may have been, or nothing."""
    evidence = _with_signals(message)
    subject, body = evidence["subject"], evidence["email_body"]
    if evidence["test_document"] or evidence["sent_by_owner"] or _NOT_ONE_PURCHASE.search(subject):
        return None

    processor = evidence["sender_domain_role"] == "payment_processor"
    if processor and _MONEY_IN.search(body):
        return None
    totals = evidence["total_candidates"]
    named = {(Decimal(str(row["amount"])), row["currency"]) for row in totals if row["amount"] > 0}
    one_total = next(iter(named)) if len(named) == 1 else None

    # Many shops print who gets the parcel under "Recipient". It names the payee only when the
    # subject names it too.
    collected = RECIPIENT.search(body)
    if collected and " ".join(collected["shop"].casefold().split()[:2]) not in subject.casefold():
        collected = None

    def told(
        kind: str,
        money: tuple[Decimal, str] | None,
        document: str,
        shop: str | None,
        more: frozenset[tuple[str, str]] = frozenset(),
        held: bool = False,
    ) -> Reading:
        numbers = {
            (re.split(r"[^a-z]", candidate["excerpt"].casefold())[0], candidate["value"].casefold())
            for candidate in evidence["order_candidates"]
        }
        return Reading(
            kind=kind,
            amount=money[0] if money else None,
            currency=money[1] if money else None,
            document=document,
            shop=_shop(collected["shop"] if collected else shop),
            # Many shops send through one payment service, so its address names none of them.
            sender="" if processor else evidence["sender_domain"] or "",
            numbers=frozenset(numbers) | more,
            at=int(message["internalDate"]) / 1000,
            updated=bool(_UPDATED.search(subject)),
            by_service=not processor
            and "paypal" in re.sub(r"\baccept[^.\n]*", "", body.casefold()),
            by_card=bool(_NAMES_CARD.search(body)),
            held=held,
            collected=bool(collected),
            likely=None if money else only_amount(f"{subject}\n{body}") or one_total,
            part=bool(_ONE_OF_SEVERAL.search(f"{subject}\n{body}")),
            mail={
                "message_id": message["id"],
                "thread_id": message.get("threadId") or message["id"],
                "shop": (shop or evidence["from_name"] or evidence["sender_domain"] or "")[:200],
                "sender": (evidence["from_name"] or evidence["sender_domain"] or "")[:200],
                "subject": subject[:300],
            },
        )

    says_money = bool(_STATED_AMOUNT.search(f"{subject}\n{evidence['snippet']}\n{body}"))
    if re.search(r"\brefund request\b", subject, re.I) and not (
        _MONEY_BACK.search(body) or _REFUNDED.search(body)
    ):
        return None  # Asked for, not given.
    if re.search(r"\brefund\w*\b|^credit note\b", subject, re.I):
        if evidence["promotion"] or _ANSWER.match(subject) or not says_money:
            return None
        if _NOT_THEIR_REFUND.search(f"{subject}\n{body}"):
            return None
        # A bank repeats what the shop said, or does not say which purchase it was.
        bank = _BANK.search(f"{evidence['from_name']} {subject}")
        # A credit note comes with the refund's own email.
        money = None if bank or subject.casefold().startswith("credit") else _refunded(evidence)
        return told("refund", money, "refund", evidence["from_name"])

    if pays_a_lender(evidence):
        return None
    if totals and all(c["amount"] == 0 and "due" not in c["label"].casefold() for c in totals):
        return None  # It was free.
    total = _preferred_total(totals)
    not_yet = bool(_NOT_YET.search(unwrapped(body))) or is_charged_later(
        evidence, int(message["internalDate"]) / 1000
    )
    signals = evidence["receipt_signals"]
    strict = signals and (settle_order(evidence, total) or settle_text(evidence, total))
    if strict and strict.get("payer_evidence"):
        # The strict rules answer only when the email proves the payment, in these words.
        strict.update(status="paid", status_evidence=strict["payer_evidence"])
        if not_yet:
            strict = None
    if not strict and is_a_debt_bill(evidence):
        return None
    stated = None if not_yet else stated_payment(evidence, total)
    for answer in (strict, stated, read_rest(evidence, total) if signals else None):
        if not answer:
            continue
        if isinstance(answer, Stated):
            return told(
                "payment",
                (answer.amount, answer.currency),
                answer.document,
                answer.shop,
                answer.numbers,
                answer.held,
            )
        try:
            item = _validated_projection(
                message=message, evidence=evidence, model=answer, source_id=str(message["id"])
            )
        except GmailApiError:
            continue  # The email does not bear this answer out.
        if item is None:
            continue
        if answer.get("payer_role") == "own_transfer":
            return None  # A card bill is not a purchase. What the card bought has its own receipts.
        if item["event_type"] == "cancellation" or item["status"] in {
            "cancelled",
            "payment_failed",
        }:
            was = (
                (Decimal(item["amount_decimal"]), item["currency"])
                if item["amount_decimal"]
                else None
            )
            return told("void", was, "void", item["merchant_name"] or evidence["from_name"])
        # A shipping note, an amount still owed, or a plan that renews later.
        if item["event_type"] != "purchase" or item["status"] not in {None, "paid"}:
            return None
        paid = item["owner_settlement"] == "paid" and item["amount_decimal"]
        if not paid and not says_money and not evidence["resolvable_attachments"]:
            return None  # It has the word receipt in it, and no money.
        return told(
            "payment",
            (Decimal(item["amount_decimal"]), item["currency"]) if paid else None,
            "payment_confirmation" if processor else item["document_kind"] or "",
            item["merchant_name"],
        )
    if (
        says_money
        and _SAYS_PAID.search(f"{subject}\n{body}")
        and not evidence["promotion"]
        and not _ANSWER.match(subject)
        and not _NOT_BOUGHT.search(subject)
        and not _BANK.search(f"{evidence['from_name']} {subject}")
    ):
        return told("payment", None, "", evidence["from_name"])
    return None


def _same_money(a: Reading, b: Reading) -> bool:
    pair = {a.currency, b.currency}
    return a.amount == b.amount and (len(pair) == 1 or ("$" in pair and pair <= _DOLLARS))


def _from_service(reading: Reading) -> bool:
    return reading.document == "payment_confirmation" and not reading.sender


_NOT_A_NAME = re.compile(
    r"^the |(?<=\w) (?:technologies|receipts?|orders?|support|team|online|payments?|billing|co|company)\b"
)


def _same_name(a: Reading, b: Reading) -> bool:
    """The whole names agree. "Oak Lane" is not "Oak Lane Flowers"."""
    names = [_NOT_A_NAME.sub("", re.sub(r" (?:com|\d+)$", "", r.shop)) for r in (a, b)]
    return bool(names[0]) and names[0].replace(" ", "") == names[1].replace(" ", "")


def _same_shop(a: Reading, b: Reading) -> bool:
    if (a.sender and a.sender == b.sender) or (a.shop and a.shop == b.shop):
        return True
    # A payment service cuts a long name short, or names only the company or the branch.
    names = [re.sub(r" (?:com|\d+)$", "", r.shop or r.sender.replace(".", " ")) for r in (a, b)]
    short, long = sorted((name.replace(" ", "") for name in names), key=len)
    one_is_service = _from_service(a) != _from_service(b)
    if not one_is_service or not short:
        return False
    # "Oak Lane" and "Oak Market" share a first word and are two shops. "Uber Receipts" is Uber.
    few, many = sorted((_NOT_A_NAME.sub("", name).split() for name in names), key=len)
    alike = many[: len(few)] == few
    told = a.by_service or b.by_service
    return (len(short) >= 5 and long.startswith(short)) or (told and alike)


def _same_sale(a: Reading, b: Reading) -> bool:
    """The shop says a service took the money, and the service tells of the same sum then. Without
    the shop's name that is a likeness, not a proof."""
    return (
        bool(a.sender) != bool(b.sender)
        and (a.by_service or b.by_service)
        and _near(a, b, _SAME_MOMENT_SECONDS)
        and not _apart(a, b)
    )


def _takes_held(reading: Reading, told: list[Reading]) -> bool:
    """A payment service first holds the money, then says that it was paid."""
    services = [other for other in told if _from_service(other)]
    if not _from_service(reading) or reading.held or not services:
        return False
    held = services[-1]
    orders = [{v for kind, v in r.numbers if kind == "order"} for r in (reading, held)]
    same_order = bool(orders[0] & orders[1])
    return (
        all(other.held for other in services)
        and _same_shop(reading, held)
        and (same_order or not all(orders))
        and (same_order or _near(reading, held, _HELD_SECONDS))
    )


def _may_settle(reading: Reading, told: list[Reading]) -> bool:
    """A payment service held one amount and then took another. It may be the same purchase."""
    return (
        _from_service(reading)
        and not reading.held
        and all(other.held for other in told)
        and _same_shop(reading, told[-1])
        and not _apart(reading, told[-1])
        and abs(reading.at - told[-1].at) <= _HELD_SECONDS
    )


def _may_repeat(a: Reading, b: Reading) -> bool:
    """A payment service and a shop tell of one price, and the shop does not say how it was paid. Or
    two addresses use one shop's name in the same moment."""
    if _from_service(a) == _from_service(b):
        return (
            a.sender != b.sender
            and _same_shop(a, b)
            and _near(a, b, _SAME_MOMENT_SECONDS)
            and not _apart(a, b)
        )
    shop = b if _from_service(a) else a
    if _same_sale(a, b):
        return True
    if shop.by_card or (shop.by_service and _apart(a, b)):
        return False
    return _same_shop(a, b) and _near(a, b)


def _tells_again(unclear: Reading, known: Reading) -> bool:
    """An unclear email about a purchase that is in the list already."""
    if unclear.kind != known.kind:
        return False
    if unclear.values & known.values:
        return True
    if not unclear.likely or known.amount is None:
        return False
    same = replace(unclear, amount=unclear.likely[0], currency=unclear.likely[1])
    # In the same moment, the same sum is the same sale, whatever name the service gives the shop.
    if _same_sale(same, known) or (
        _from_service(known)
        and same.sender
        and _near(same, known, _SAME_MINUTES_SECONDS)
        and not _apart(same, known)
    ):
        return True
    again = _from_service(known) or known.kind == "refund"
    return again and _same_shop(same, known) and _near(same, known)


def _linked(a: Reading, b: Reading) -> bool:
    """The two emails name the same order, invoice, receipt or transaction."""
    return bool(a.values & b.values) and (_same_shop(a, b) or _same_money(a, b))


def _near(a: Reading, b: Reading, seconds: float = _SAME_PURCHASE_SECONDS) -> bool:
    return _same_money(a, b) and abs(a.at - b.at) <= seconds


def _apart(a: Reading, b: Reading) -> bool:
    """Each names its own order, invoice, receipt or transaction, so they are two."""
    # A shop and a payment service number the same sale differently. The service may also know the
    # shop by another name, so the same sum within minutes is not two sales either.
    if (not a.sender and b.by_service) or (not b.sender and a.by_service):
        if _same_name(a, b) or _near(a, b, _SAME_MINUTES_SECONDS):
            return False
    theirs = dict(b.numbers)
    return any(theirs.get(kind, value) != value for kind, value in a.numbers)


def _told_apart(a: Reading, b: Reading) -> bool:
    """Two receipts are two visits, unless a payment service or a second site tells of one payment."""
    two_tellers = bool(a.sender) != bool(b.sender) or (a.collected and b.collected)
    return _apart(a, b) or (
        a.document == b.document
        and (
            not two_tellers
            or a.sender == b.sender
            or not a.shop
            or abs(a.at - b.at) > _SAME_MOMENT_SECONDS
        )
    )


def _one_of_several(reading: Reading, twins: list[Reading], others: list[Reading]) -> bool:
    """Whether two receipts of one order each paid for a part of it."""
    whole = max((other.amount or Decimal(0) for other in others), default=Decimal(0))
    if sum((twin.amount or Decimal(0) for twin in twins), reading.amount or Decimal(0)) <= whole:
        return True
    same = any(_same_money(reading, twin) for twin in twins)
    return not same and (reading.part or any(twin.part for twin in twins))


def _group_payments(readings: list[Reading]) -> tuple[list[list[Reading]], list[Reading]]:
    """Each purchase with the emails that tell it, and the emails that may repeat one."""
    groups: list[list[Reading]] = []
    unclear: list[Reading] = []
    for reading in readings:
        if held := next((told for told in groups if _takes_held(reading, told)), None):
            held.append(reading)
            continue
        if hold := next((told for told in groups if _may_settle(reading, told)), None):
            groups.remove(hold)
            unclear += hold
            groups.append([reading])
            continue
        linked = [(told, other) for told in groups for other in told if _linked(reading, other)]
        twins = [(told, other) for told, other in linked if other.document == reading.document]
        if twins:
            others = [other for _, other in linked if other.document != reading.document]
            again = [told for told, twin in twins if reading.updated or _same_money(reading, twin)]
            if not reading.updated and _one_of_several(reading, [t for _, t in twins], others):
                groups.append([reading])
            elif again and (reading.updated or not reading.part):
                again[-1].append(reading)
            else:
                unclear.append(reading)  # A corrected total, or another part. It does not say.
            continue
        near = [
            told
            for told in groups
            if any(_near(reading, other) and _same_shop(reading, other) for other in told)
            and not any(_told_apart(reading, o) for o in told)
        ]
        if linked or near:
            (linked[0][0] if linked else near[0]).append(reading)
        elif reading.updated and any(_same_shop(reading, told[0]) for told in groups):
            unclear.append(reading)  # It corrects an earlier one, and does not say which.
        elif any(_may_repeat(reading, other) for told in groups for other in told):
            unclear.append(reading)
        else:
            groups.append([reading])
    return groups, unclear


def _group_refunds(readings: list[Reading]) -> tuple[list[list[Reading]], list[Reading]]:
    groups: list[list[Reading]] = []
    unclear: list[Reading] = []
    for reading in readings:
        again = next(
            (g for g in groups if any(_linked(reading, o) and _same_money(reading, o) for o in g)),
            None,
        )
        if again is not None and reading.at - again[-1].at <= _SAME_PURCHASE_SECONDS:
            again.append(reading)
        elif sale := next(
            (
                g
                for g in groups
                if any(_same_sale(reading, o) and _same_shop(reading, o) for o in g)
                and not any(_told_apart(reading, o) for o in g)
            ),
            None,
        ):
            sale.append(reading)
        elif again is not None:
            unclear.append(reading)  # Told again much later, or a second refund like the first.
        elif any(
            _near(reading, o, _SAME_REFUND_SECONDS) and not _apart(reading, o)
            for g in groups
            for o in g
        ):
            unclear.append(reading)  # The shop, the payment service and the bank may each tell it.
        else:
            groups.append([reading])
    return groups, unclear


def _written(amount: Decimal, currency: str) -> str:
    sign = "-" if amount < 0 else ""
    return f"{sign}{format_canonical_decimal(abs(amount), currency) or format(abs(amount), 'f')}"


def _row(
    reading: Reading, told: list[Reading], currency: str | None, why: str | None
) -> dict[str, Any]:
    """One line of the sum, or one email that is not in it and why."""
    amount, stated = None, reading.amount
    if stated is None and reading.likely:
        stated, currency = reading.likely
    if stated is not None and currency:
        amount = _written(-stated if reading.kind == "refund" else stated, currency)
    return {
        **reading.mail,
        "received_at": datetime.fromtimestamp(reading.at, timezone.utc).isoformat(),
        "refund": reading.kind == "refund",
        "amount": amount,
        "currency": currency if amount else None,
        "emails": len(told),
        # The order, invoice, receipt and transaction numbers, so the app can tell that another
        # mailbox was sent the same purchase.
        "numbers": sorted({value for r in told for value in r.values}),
        "not_counted": why,
    }


def add_up(readings: list[Reading], since: float = 0) -> dict[str, Any]:
    """Net spending per currency, and the rows it is the sum of. Currencies are never added together.

    Emails before ``since`` only show what was told already: such a purchase is in the earlier sum.
    """
    readings = sorted(readings, key=lambda reading: reading.at)
    payments = [r for r in readings if r.kind == "payment" and r.amount is not None]
    voids = [r for r in readings if r.kind == "void"]
    refunds, unclear = _group_refunds(
        [r for r in readings if r.kind == "refund" and r.amount is not None]
    )
    # A payment service that does not name the shop may be telling of a purchase counted already.
    nameless = [
        r
        for r in payments
        if r.document == "payment_confirmation"
        and not r.shop
        and any(_near(r, o) and o is not r and not _linked(r, o) for o in payments)
    ]
    purchases, unsure = _group_payments([r for r in payments if r not in nameless])
    unclear += nameless + unsure
    ended: list[Reading] = []

    def ends(void: Reading, told: list[Reading]) -> bool:
        if void.at < told[-1].at:
            return False
        return any(_linked(void, r) for r in told) or (
            not any(_apart(void, r) for r in told)
            and _same_shop(void, told[-1])
            and _near(void, told[-1], _CANCEL_SECONDS)
        )

    counted: list[tuple[Reading, list[Reading]]] = []
    used: list[Reading] = []
    returned: list[list[Reading]] = []

    def given_back(told: list[Reading]) -> bool:
        """The money of a cancelled purchase came back, so the two are zero together."""
        if any(_linked(back, r) for refund in refunds for back in refund for r in told):
            return True
        for refund in refunds:  # One refund without a number is for one purchase.
            back = refund[0]
            if (
                refund not in returned
                and back.at >= told[0].at
                and _same_shop(back, told[-1])
                and _same_money(back, told[-1])
                and not any(_apart(back, r) for r in told)
            ):
                returned.append(refund)
                return True
        return False

    for told in purchases:
        undone = [void for void in voids if ends(void, told)]
        used += undone
        if undone and not given_back(told):
            ended.append(told[-1])
        else:
            counted.append((told[-1], told))
    # Something at a shop the owner paid was cancelled, and the email does not say what.
    ended += [
        void
        for void in voids
        if void not in used
        and any(
            _same_shop(void, last)
            and last.at <= void.at
            and not any(_apart(void, r) for r in told)
            and not (void.numbers and any(_linked(void, r) for r in told))
            for last, told in counted
        )
    ]
    counted += [(told[-1], told) for told in refunds]
    known = [r for _, told in counted for r in told] + unclear + ended
    unread: list[Reading] = []
    for reading in readings:
        if reading.amount is None and reading.kind != "void":
            # One that corrects a counted one is said, even though the rules cannot read it.
            if reading.updated or not any(_tells_again(reading, r) for r in known):
                unread.append(reading)
                known.append(reading)

    counted = [(last, told) for last, told in counted if told[0].at >= since]
    unclear, ended, unread = ([r for r in left if r.at >= since] for left in (unclear, ended, unread))  # fmt: skip
    net: dict[str, Decimal] = {}
    rows: list[dict[str, Any]] = []
    for last, told in counted:
        # The last email has the final amount. A named currency says more than a bare "$".
        currency = next((r.currency for r in told if r.currency != "$"), None) or "$"
        amount = last.amount or Decimal(0)
        signed = -amount if last.kind == "refund" else amount
        net[currency] = net.get(currency, Decimal(0)) + signed
        rows.append(_row(last, told, currency, None))
    for why, left in (("repeat", unclear), ("cancelled", ended), ("amount", unread)):
        rows += [_row(reading, [reading], reading.currency, why) for reading in left]
    return {
        "net": [
            {"currency": currency, "amount": _written(amount, currency)}
            for currency, amount in sorted(net.items(), key=lambda pair: -abs(pair[1]))
        ],
        "counted": len(counted),
        "not_counted": len(unclear) + len(ended) + len(unread),
        "rows": rows,
    }


def _keep(reading: Reading) -> dict[str, Any]:
    """The reading as plain data, for the sealed cache."""
    amount, likely = reading.amount, reading.likely
    return {
        **{name: getattr(reading, name) for name in Reading.__dataclass_fields__},
        "amount": None if amount is None else str(amount),
        "numbers": sorted(reading.numbers),
        "likely": likely and [str(likely[0]), likely[1]],
    }


def _kept(saved: dict[str, Any]) -> Reading:
    amount, likely = saved["amount"], saved["likely"]
    return Reading(
        **{
            **saved,
            "amount": None if amount is None else Decimal(amount),
            "numbers": frozenset((kind, value) for kind, value in saved["numbers"]),
            "likely": likely and (Decimal(likely[0]), likely[1]),
        }
    )


def _look(message: dict[str, Any], tries: int = 0) -> list[Any]:
    """When the email came, what it says (a reading, nothing, or that it cannot be read), and how
    often its PDF could not be read. That is 0 when there is nothing left to read."""
    at = int(message.get("internalDate") or 0) / 1000
    try:
        reading = read_receipt(message)
    except (GmailApiError, ValueError):
        return [at, _BROKEN, 0]
    unread = tries + 1 if message.get("_receipt_document_unread") else 0
    return [at, reading and _keep(reading), unread]


def _settled(seen: list[Any] | None) -> bool:
    return seen is not None and (seen[2] == 0 or seen[2] >= _TRIES)


async def _read(
    session: ReceiptReadSession,
    held: mail_receipt_readings.Held,
    since: int,
    before: int | None = None,
) -> tuple[mail_receipt_readings.Held, bool, int]:
    """Every receipt email of the days asked for: those read before, and as many new ones as fit.

    Also says whether some cannot be read, and how many are left for the next question.
    """
    # Gmail's after is exclusive. Recheck bounds before grouping purchases and refunds.
    query = f"{RECEIPTS_QUERY} after:{max(0, since - 1)}"
    if before is not None:
        query += f" before:{before}"
    ids, more = await session.list_all(query, _MAX_EMAILS)
    read = {key: held[key] for key in ids if key in held}
    waiting = [key for key in ids if not _settled(held.get(key))]
    left = set(waiting)
    try:
        async with asyncio.timeout(_READ_SECONDS):
            for start in range(0, min(len(waiting), _MAX_OPENED), _BATCH):
                batch = waiting[start : min(start + _BATCH, _MAX_OPENED)]
                for message in await session.fetch(batch, fresh_budget=True):
                    key = message["id"]
                    tries = held[key][2] if key in held else 0
                    read[key] = await asyncio.to_thread(_look, message, tries)
                # One that is gone from Gmail is not waited for.
                left -= {key for key in batch if key not in read or _settled(read[key])}
    except TimeoutError:
        pass
    except GmailApiError as exc:
        # Gmail asks to slow down. What was read is still true; the rest is read next time.
        if exc.code != "GMAIL_PROVIDER_UNAVAILABLE" or not read:
            raise
    inside = {
        key: seen
        for key, seen in read.items()
        if since <= seen[0] and (before is None or seen[0] < before)
    }
    unread = any(seen[1] == _BROKEN or seen[2] for seen in inside.values())
    return inside, more or unread, len(left)


async def receipts_since(
    service: GmailLiveReceiptsService,
    *,
    user_id: str,
    account_id: str,
    mailbox: str,
    since: datetime,
    before: datetime | None = None,
    require_access: RequireAccess,
) -> dict[str, Any]:
    """All the days asked for, and the week before them, are matched together."""
    async with service.read_session(
        user_id=user_id, require_access=require_access, expected_account=account_id
    ) as session:
        held = await mail_receipt_readings.load(user_id, mailbox)
        # A purchase told on both sides of a month end belongs to the first, so the days before
        # are read too.
        read, partial, pending = await _read(
            session,
            held,
            int(since.timestamp()) - _HELD_SECONDS,
            int(before.timestamp()) if before else None,
        )
        await session.require_current()
        if found := {key: seen for key, seen in read.items() if seen is not held.get(key)}:
            await mail_receipt_readings.add(user_id, mailbox, found)
            try:
                await session.require_current()
            except Exception:
                # Disconnected while this was being kept, so it must not stay.
                await mail_receipt_readings.forget(user_id, mailbox)
                raise
    kept = [_kept(seen[1]) for seen in read.values() if isinstance(seen[1], dict)]
    result = {
        **await asyncio.to_thread(add_up, kept, since.timestamp()),
        "partial": partial or pending > 0,
        "pending": pending,
    }
    _logger.info(
        "mail_receipts_added_by_rules counted=%d not_counted=%d partial=%s opened=%d pending=%d",
        result["counted"],
        result["not_counted"],
        result["partial"],
        len(found),
        pending,
    )
    return result


__all__ = ["Reading", "add_up", "read_receipt", "receipts_since"]
