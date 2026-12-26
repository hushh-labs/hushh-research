"""Read receipts by fixed rules, without a model.

``settle_order`` and ``settle_text`` answer only when an email names one total, says in words what
happened, and says nothing else about the money. Those are the only purchases that count.
``read_rest`` reads every other email: it says what the email is about, and a payment it is not
sure of is kept as not confirmed, never added to a total. The answers have the shape the receipt
extractor returns and pass the same checks.
"""

from __future__ import annotations

import re
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any

from hushh_mcp.operons.mail.currency import _DOLLAR_CODES, VALID_ISO4217_CODES
from hushh_mcp.operons.mail.merchant_domain import merchant_matches_domain
from hushh_mcp.operons.mail.receipt_categories import shop_kind
from hushh_mcp.operons.mail.text_hygiene import normalize_clean_text

_CONFIRMS = re.compile(
    r"\border confirm(?:ed|ation)\b|\bconfirmation of your order\b"
    r"|\bthank(?:s| you) for (?:your|placing your) (?:order|purchase)\b"
    r"|\bwe(?:'ve|’ve| have)? (?:got|received) your order\b|\breceipt for your order\b",
    re.I,
)
_OTHER_SUBJECT = re.compile(
    r"(?<!['’])\b(?:refund\w*|return\w*|cancel\w*|ship(?:ped|ping|ment)?|dispatched|deliver\w*|delay\w*"
    r"|update[ds]?|chang\w*|problem|issue|action|reminder|review|re|fwd?)\b",
    re.I,
)
# Words that can change who paid, how much, when, or whether it repeats.
_OTHER_MONEY = re.compile(
    r"\b(?:declin\w*|fail(?:ed|ure)|unsuccessful|overdue|past due|(?:amount|balance|payment) due"
    r"|pay (?:on|at|when|later)|cash on|deposit|instal+ments?|pre-?orders?|trial|subscri\w*"
    r"|renew\w*|recurring|auto-?ship|every (?:week|month|year)|monthly|annual(?:ly)?|yearly"
    r"|gift ?cards?|store credit|payouts?|commission|your (?:customer|buyer)|you(?:'ve|’ve)? sold"
    r"|invoice)\b",
    re.I,
)
# These stop both kinds of rule: not paid yet, paid to a card, by somebody else, or paid back.
_NOT_SURE = re.compile(
    r"\b(?:refunded|refund (?:of|issued|has|is|was)|your refund|void(?:ed)?|(?:been|was|were|is|are) cancel\w*"
    r"|pending|on hold|await\w*|unpaid|not (?:yet )?(?:been )?(?:charged|paid)|(?:will|to) be charged"
    r"|authori[sz]\w*|due|estimated (?:total|amount|cost|price|fare)|estimate|quote|cart|checkout"
    r"|complete your|top[- ]?up|reload\w*|wallet|transfer\w*|loan|mortgage|statement|minimum payment"
    r"|(?:card|account) (?:bill|balance|payment)|credit|sold|paid (?:you|by)|sent you|bought you"
    r"|on behalf|reimburs\w*|expenses?|submitted|rebate|cash ?back|claim|donat\w*"
    r"|refund(?:s| amount| total)?[\s:=-]{0,4}(?:[$€£¥₹]|[A-Z]{3}\s)?\s?\d[\d.,]{0,20}|total refund\w*"
    r"|money back|please pay|pay(?:able)? by|pay the \w+|in cash|scheduled|will be debited"
    r"|(?:won['’]?t|will not) be (?:charged|debited)"
    r"|(?:have|has)(?:n['’]?t| not)(?: yet)? (?:been )?charged|not charged"
    r"|received your payment|(?:to|on) (?:your )?(?:visa|mastercard|amex|card|account) ending"
    r"|violation|penalty)\b",
    re.I,
)
# "Alex paid with Visa": somebody is named, and it is not the owner.
_SOMEBODY_PAID = re.compile(
    r"\b(?!(?:You|Total|Amount|Payment|Already|Order|Date|Method|Status|Fully|Items|Refund)\b)[A-Z][a-z]+ paid\b"
)
# The words a total may be called by. "Total tax" and "Total -$5" are other things.
_TOTAL_WORDS = frozenset(
    "grand order invoice total amount paid charged payment received is rs".split()
)


def _plain_total(excerpt: str) -> bool:
    words = re.findall(r"[^\W\d_]{2,}", excerpt)
    return not re.search(r"[-−–(]\s?[^\s\w]?\d", excerpt) and all(
        word.casefold() in _TOTAL_WORDS or word.upper() in VALID_ISO4217_CODES for word in words
    )


_FORWARDED = re.compile(r"^[ \t]{0,20}(?:re|fwd?|aw|wg)[ \t]?:|\bforwarded message\b", re.I | re.M)
_PAID = re.compile(
    r"\b(?:you(?:'ve|’ve| have)? paid|(?:amount|total) (?:paid|charged)|paid (?:with|via)|charged to)\b",
    re.I,
)
_THANKS = re.compile(
    r"\bthank(?:s| you) for (?:your|placing your) (?:order|purchase)\b|\bthank(?:s| you) for shopping\b"
    r"|\border (?:is |has been )?confirm(?:ed|ation)\b|\bthank(?:s| you) for riding\b",
    re.I,
)
# A plan is one the email calls the owner's. An offer to subscribe is not.
_YOUR_PLAN = re.compile(
    r"\byour (?:monthly|annual|yearly) (?:plan|subscription|membership)\b"
    r"|\byour (?:plan|subscription|membership) (?:renews|renewed|was renewed|has (?:been )?renewed)\b"
    r"(?: every (?:month|year))?",
    re.I,
)
_SHIPPED = re.compile(
    r"\b(?:has|have|been|was|is) (?:now )?(?:shipped|dispatched|delivered)\b"
    r"|^(?:shipped|dispatched|delivered)\b|\bout for delivery\b",
    re.I,
)
_SHIPPING_TROUBLE = re.compile(
    r"\b(?:refund\w*|cancel(?:led|ed|lation)|delay\w*|attempt\w*|fail\w*|problem|unable|missed"
    r"|reschedul\w*|partial\w*|not (?:yet )?(?:been )?(?:shipped|delivered)|due|on delivery)\b",
    re.I,
)
_MONEY_MOVED = re.compile(
    r"\b(?:paid|charged|receipt|invoice|refund\w*|due|declined|renew\w*|order (?:number|no|id)"
    r"|your (?:order|purchase|booking|payment|subscription) (?:is|has|was))\b",
    re.I,
)
# The owner's own payment, in the email's words. Only this counts from a sender that is not the shop.
_YOU_PAID = re.compile(
    r"\byou(?:'ve|’ve| have)? paid\b|\b(?:amount|total) (?:paid|charged)\b", re.I
)
_PAID_TO = re.compile(
    r"\byou(?:'ve|’ve| have)? paid [^\n]{1,24}? to ([^\n]{2,80}?)"
    r"(?=\.?(?:\n|$)|\. | (?:transaction|order|receipt|invoice|subtotal|total|amount|date|paid)\b)",
    re.I,
)
# These say nothing about whether this purchase was paid.
_HARMLESS = re.compile(
    r"\b(?:credit|debit)(?: ?(?:/|or|and) ?(?:credit|debit))? cards?\b"
    r"|\b(?:balance|amount) due:? ?[$€£₹]? ?0(?:\.00)?(?![\d.,])"
    r"|\bappears? (?:up )?on your (?:(?:bank|card|credit card|debit card|billing) )?statement\b"
    r"|\b(?:faster|quicker|express|easy) checkout\b|\bprivacy statement\b"
    r"|\bearn (?:[\w%]+ )?credits?\b|\b(?:returns?|exchanges?) (?:are |is )?due\b"
    r"|\bauthori[sz]ation (?:code|number|no)\b|\binvoice (?:number|no|id|date)\b|\binvoice ?#",
    re.I,
)
# What a booking promises is not something that happened to it.
_OFFERED = re.compile(r"\bfree cancell?ation\b|\bcancell?ation policy\b", re.I)
# On a receipt these say how often the plan is paid, not whether this payment was made.
_PLAN_WORDS = re.compile(
    r"\b(?:subscri(?:be|ption)s?|renew(?:s|ed|al)?|recurring|every (?:week|month|year)|monthly"
    r"|annual(?:ly)?|yearly)\b",
    re.I,
)
# A payment service sends the shop's own receipt under the shop's name.
_RECEIPT_FROM = re.compile(r"\breceipt from ([^\n#]{2,80}?)\.?(?: ?#[\w-]+)?$", re.I)
_RENEWED = re.compile(
    r"\b(?:your )?(?:(?:subscription|plan|membership) )?(?:has |was |has been )?renewed\b"
    r"|\bnext (?:renewal|payment)\b",
    re.I,
)
_CARD_BILL = re.compile(r"\b(?:card|loan|mortgage|statement|transfer)\b", re.I)
_BILL_PAID = re.compile(
    r"\bpayment (?:was |has been |is )?(?:received|posted|processed)\b|\breceived your [\w ]{0,20}payment\b",
    re.I,
)
_FAILED = re.compile(
    r"\b(?:payment|card|charge|transaction) (?:was |has been |has |is )?(?:declined|failed|unsuccessful)\b"
    r"|\b(?:could ?n['’]t|could not|unable to|were unable to) (?:process|charge|collect)\b",
    re.I,
)
_STILL_OWED = re.compile(r"\b(?:due|payable|balance)\b", re.I)
_OVERDUE = re.compile(r"\b(?:overdue|past due)\b", re.I)
_REFUNDED = re.compile(
    r"\bwe(?:'ve|’ve| have)? (?:refunded|(?:issued|processed) (?:you )?(?:a|your) (?:full |partial )?refund)\b"
    r"|\b(?:has|have) been refunded\b"
    r"|\brefund (?:[^\n.]{0,40} )?(?:has been|was|is) (?:issued|processed|completed|complete|sent)\b",
    re.I,
)
_NOT_REFUNDED = re.compile(
    r"\brefund request|\brequest\w* (?:a |your )?refund|\bwill (?:be )?refund|\bonce we (?:receive|get)"
    r"|\beligible\b|\bdenied\b|\bnot (?:yet )?(?:been )?refund|\bif (?:a|your|you)\b[^\n.]{0,60}\brefund",
    re.I,
)
_RENEWS = re.compile(
    r"\b(?:will|is set to|is about to) (?:be )?(?:auto(?:matically)?[- ]?)?renew\w*\b|\brenews on\b",
    re.I,
)
_RECEIPT_WORDS = re.compile(
    r"\b(?:receipt|invoice|order(?:ed)?|purchase\w*|payment|paid|booking|reservation|bill|trip|renew\w*|subscription"
    r"|membership|plan)\b",
    re.I,
)
# Mail with a total in it that is not the owner buying something, by its subject or its first words.
_NOT_BOUGHT = re.compile(
    r"\b(?:cart|estimate|quote|statement|you(?:'ve|’ve)? sold|paid you|sent you|new order from"
    r"|price change|year in review|gift card|transfer(?:red)?|survey|how was your)\b",
    re.I,
)
_NOT_BOUGHT_OPENING = re.compile(
    r"\b(?:you(?:'ve|’ve)? (?:sold|transferred)|paid you|sent you|new order from)\b", re.I
)
# One stated charge, already taken, in the email's own words.
_CHARGED = re.compile(r"\b(?:amount|total) (?:paid|charged)\b", re.I)
_BANK = re.compile(r"\b(?:bank|card|loans?|credit|savings|mortgage|finance)\b", re.I)
_IDENTIFIER_KIND = {
    "order": "order",
    "invoice": "invoice",
    "receipt": "receipt",
    "transaction": "payment",
}
_OPEN_ORDER = frozenset({None, "OrderProcessing", "PaymentComplete"})


def _amounts(text: str) -> set[Decimal]:
    found = set()
    for number in re.findall(r"\d[\d,]*(?:\.\d+)?", text):
        try:
            found.add(Decimal(number.replace(",", "")))
        except InvalidOperation:  # pragma: no cover - the pattern only yields numbers
            continue
    return found


def settle_order(
    evidence: dict[str, Any], total_candidate: dict[str, Any] | None
) -> dict[str, Any] | None:
    records = evidence.get("structured_jsonld") or []
    if (
        len(records) != 1
        or records[0]["schema_type"] != "Order"
        or evidence["sent_by_owner"]
        or evidence.get("sender_domain_role") != "direct_candidate"
        or evidence["body_truncated"]
        or evidence["resolvable_attachments"]
    ):
        return None
    [order] = records
    shop, number, total, currency = (
        order[key] for key in ("merchant_name", "order_number", "total_price", "price_currency")
    )
    day = str(order["order_date"] or "")[:10]
    quote = order["raw_quote"]
    items = order["line_items"]
    # What was bought is what the tidy-up call names the category from.
    if not (shop and number and total and currency and items) or len(quote) > 240:
        return None
    try:
        date.fromisoformat(day)
    except ValueError:
        return None
    subject = evidence["subject"]
    # The words a person sees must say the same as the hidden data.
    seen = normalize_clean_text(evidence["email_body"])
    everything = _HARMLESS.sub("", f"{subject}\n{evidence['snippet']}\n{seen}")
    if (
        order["order_status"] not in _OPEN_ORDER
        or not _CONFIRMS.search(subject)
        or _OTHER_SUBJECT.search(subject)
        or _OTHER_MONEY.search(everything)
        or _NOT_SURE.search(everything)
        or number.casefold() not in seen.casefold()
        or shop.casefold() not in f"{evidence['from_name']} {subject} {seen}".casefold()
        or Decimal(total) <= 0
        or Decimal(total) not in _amounts(seen)
        or total_candidate is None
        # A bare "$" in the text is made exact by the structured currency.
        or not (
            total_candidate["currency"] == currency
            or (total_candidate["currency"] == "$" and currency in _DOLLAR_CODES)
        )
        or Decimal(str(total_candidate["amount"])) != Decimal(total)
    ):
        return None
    order_candidate = next(
        (item for item in evidence["order_candidates"] if item["value"] == number), None
    )
    if order_candidate is None:
        return None
    return {
        "is_receipt": True,
        "confidence": 1.0,
        "receipt_evidence_ids": ["receipt:structured_jsonld"],
        "event_type": "purchase",
        "event_evidence_id": "event:purchase",
        "merchant_name": shop,
        "merchant_evidence_id": "merchant:jsonld",
        "merchant_evidence": f"Merchant: {shop}",
        "document_kind": "order_confirmation",
        "document_evidence": subject,
        "transaction_date": day,
        "identifiers": [{"kind": "order", "value": number, "evidence": f"Order {number}"}],
        "identifier_kind": "order",
        "identifier_value": number,
        "identifier_evidence": f"Order {number}",
        "order_id": number,
        "order_evidence_id": order_candidate["id"],
        "amount_evidence_id": total_candidate["id"],
        "amount_value": total,
        "currency_code": currency,
        "amount_quote": f"Total: {currency} {total}",
        "line_items": items,
        "category": shop_kind(shop, order=True)[0],
        "category_confidence": 1.0,
        "category_evidence": quote,
        "icon_hint": shop_kind(shop, order=True)[1],
        "status": None,
        "payer_role": "owner_payer",
        "payer_evidence": quote,
        "recurrence": "unknown",
        "attention_state": "none",
        "attention_is_prediction": False,
        "short_detail": items[0]["description"],
    }


# A quote with a link in it is refused as proof.
_LINK = re.compile(r"\S*(?:https?://|www\.|mailto:)", re.I)


def _passage(text: str, match: re.Match[str]) -> str:
    """The matched words and what follows them, cut at a word or a link, exactly as the email has them."""
    end = match.start() + 100
    words = (
        text[match.start() :] if end >= len(text) else text[match.start() : end].rsplit(" ", 1)[0]
    )
    return _LINK.split(words, maxsplit=1)[0].rstrip()


def _sent_for_shop(evidence: dict[str, Any]) -> bool:
    """A payment service's email whose sender name and subject both name the same shop."""
    named = _RECEIPT_FROM.search(evidence["subject"])
    return (
        evidence.get("sender_domain_role") == "payment_processor"
        and named is not None
        and named.group(1).casefold()
        == (evidence["from_name"] or "").strip().rstrip(".").casefold()
    )


def _shop_name(evidence: dict[str, Any], seen: str) -> dict[str, Any]:
    """Who was paid: the shop itself, else the name after "you paid ... to", else the sender's name."""
    shop, sender = evidence["verified_merchant"], evidence["from_name"] or ""
    if paid_to := _PAID_TO.search(seen):
        return {
            "merchant_name": paid_to.group(1).strip(", "),
            "merchant_evidence_id": "merchant:document",
            "merchant_evidence": paid_to.group(0),
        }
    if shop and merchant_matches_domain(sender, shop["merchant_domain"]):
        return {"merchant_name": shop["name"], "merchant_evidence_id": shop["id"]}
    if not 3 <= len(sender) <= 200 or (
        evidence.get("sender_domain_role") == "payment_processor" and not _sent_for_shop(evidence)
    ):
        return {"merchant_name": None, "merchant_evidence_id": None}
    return {
        "merchant_name": sender,
        "merchant_evidence_id": "merchant:sender_name",
        "merchant_evidence": sender,
    }


def _answer(evidence: dict[str, Any], *, event: str, document: str, detail: str) -> dict[str, Any]:
    subject = evidence["subject"]
    named = _shop_name(evidence, normalize_clean_text(evidence["email_body"]))
    orders = [
        c for c in evidence["order_candidates"] if c["excerpt"].casefold().startswith("order")
    ]
    return {
        "is_receipt": True,
        "confidence": 1.0,
        "receipt_evidence_ids": [evidence["receipt_signals"][0]["id"]],
        "event_type": event,
        "event_evidence_id": f"event:{event}",
        **named,
        "document_kind": document,
        "document_evidence": subject,
        "identifiers": [
            {
                # "OrderNumber: 123" is written as one word too.
                "kind": next(
                    kind
                    for word, kind in _IDENTIFIER_KIND.items()
                    if c["excerpt"].casefold().startswith(word)
                ),
                "value": c["value"],
                "evidence": c["excerpt"],
            }
            for c in evidence["order_candidates"]
        ],
        "order_id": orders[0]["value"] if orders else None,
        "order_evidence_id": orders[0]["id"] if orders else None,
        "category": shop_kind(named["merchant_name"], order=document == "order_confirmation")[0],
        "category_confidence": 1.0,
        "category_evidence": detail,
        "icon_hint": shop_kind(named["merchant_name"], order=document == "order_confirmation")[1],
        "status": None,
        "recurrence": "unknown",
        "attention_state": "none",
        "attention_is_prediction": False,
        "short_detail": subject[:120],
    }


def settle_text(
    evidence: dict[str, Any], total_candidate: dict[str, Any] | None
) -> dict[str, Any] | None:
    """Settle a plainly worded payment, shipping note or advert from the words a person sees."""
    subject = evidence["subject"]
    seen = normalize_clean_text(evidence["email_body"])
    everything = f"{subject}\n{evidence['snippet']}\n{normalize_clean_text(evidence['body'])}"
    totals, orders = evidence["total_candidates"], evidence["order_candidates"]
    if (
        evidence["sent_by_owner"]
        or evidence["structured_jsonld"]  # settle_order's to read, or the model's.
        or evidence["body_truncated"]
        or _FORWARDED.search(subject)
        or _FORWARDED.search(evidence["email_body"])
    ):
        return None
    if (
        evidence["promotion"]
        and not totals
        and not orders
        and not evidence["resolvable_attachments"]
        and not _MONEY_MOVED.search(everything)
    ):
        return {"is_receipt": False, "confidence": 1.0, "receipt_evidence_ids": []}
    shop = evidence["verified_merchant"]
    from_shop = _sent_for_shop(evidence) or (
        shop is not None and merchant_matches_domain(evidence["from_name"], shop["merchant_domain"])
    )
    you_paid, paid_to = _YOU_PAID.search(seen), _PAID_TO.search(seen)
    if (
        not (from_shop or (you_paid and evidence.get("sender_domain_role") != "webmail"))
        or not 6 <= len(subject) <= 240
        or len({c["value"] for c in orders if c["excerpt"].casefold().startswith("order")}) > 1
    ):
        return None

    paid, thanks = _PAID.search(seen), _THANKS.search(seen)
    # A food order's only receipt is often the note that it was delivered.
    delivered = paid is not None and totals and re.search(r"\bdelivered\b", subject, re.I)
    if _SHIPPED.search(subject) and not delivered:
        if totals or not orders or _SHIPPING_TROUBLE.search(everything):
            return None
        model = _answer(evidence, event="fulfillment", document="fulfillment", detail=subject)
        if re.search(r"(?<!for )\bdelivered\b", subject, re.I):
            model.update(status="delivered", status_evidence=subject)
        return model

    plan = _YOUR_PLAN.search(seen)
    # The shop itself says "amount paid" or "total charged" and gives one total.
    charged = (
        _CHARGED.search(total_candidate["excerpt"])
        if total_candidate and from_shop and not _BANK.search(f"{evidence['from_name']} {subject}")
        else None
    )
    if charged and total_candidate:
        charged = re.search(re.escape(total_candidate["excerpt"]), seen)
    receipt = re.search(r"\breceipt\b", subject, re.I)
    # A utility that says it received the payment. From a bank the same words are a card bill.
    utility = (
        _BILL_PAID.search(seen)
        if from_shop
        and shop_kind(evidence["from_name"])[0] == "Bills & Utilities"
        and not _BANK.search(f"{evidence['from_name']} {everything}")
        else None
    )
    everything = _HARMLESS.sub("", everything)
    if utility:
        everything = _BILL_PAID.sub("", everything)
    plain = everything
    if plan and paid:
        plain = _YOUR_PLAN.sub("", plain)
    if charged or receipt:
        plain = _PLAN_WORDS.sub("", _RENEWED.sub("", plain))
    if charged:
        plain = re.sub(r"\binvoice\b", "", plain, flags=re.I)
    # "Item total" is a part of the total.
    totals = [
        c for c in totals if not re.search(rf"\bitems? {re.escape(c['excerpt'])}", seen, re.I)
    ]
    if (
        total_candidate is None
        or total_candidate["amount"] <= 0
        # Two different totals are a question, whatever they are called.
        or len({(c["currency"], c["amount"]) for c in totals}) != 1
        or total_candidate["excerpt"] not in seen
        or (_OTHER_SUBJECT.search(_OFFERED.sub("", subject)) and not delivered)
        # "Payment" is also what a card bill, a loan and a seller's notice are called.
        or (re.search(r"\bpayments?\b", subject, re.I) and not (paid_to or charged or utility))
        or _NOT_SURE.search(everything)
        or _SOMEBODY_PAID.search(seen)
        or not _plain_total(total_candidate["excerpt"])
        # The plan's own words are answered below. Any other word like them is a question.
        or _OTHER_MONEY.search(plain)
    ):
        return None
    if receipt:
        # A till receipt can leave out "you paid". Its total is then the proof.
        proof = paid or thanks or re.search(re.escape(total_candidate["excerpt"]), seen)
    elif orders and orders[0]["excerpt"].casefold().startswith("order"):
        proof = (thanks or charged or (paid if delivered else None)) if from_shop else you_paid
    else:
        rode = thanks if thanks and "riding" in thanks.group(0).casefold() and from_shop else None
        proof = paid_to or charged or utility or rode
    if proof is None:
        return None
    model = _answer(
        evidence,
        event="purchase",
        document="payment_confirmation"
        if paid_to
        else "receipt"
        if receipt
        else "order_confirmation"
        if orders
        else "receipt",
        detail=subject,
    )
    model.update(
        amount_evidence_id=total_candidate["id"],
        amount_value=str(Decimal(str(total_candidate["amount"]))),
        currency_code=total_candidate["currency"],
        amount_quote=total_candidate["excerpt"],
        payer_role="owner_payer",
        payer_evidence=_passage(seen, proof),
    )
    if plan:
        # A plan is not an order, and Recurring treats a shop people order from differently.
        category, icon = shop_kind(model["merchant_name"])
        model.update(
            recurrence="recurring",
            recurrence_evidence=plan.group(0),
            category=category,
            icon_hint=icon,
        )
    return model


def failed_payment(text: str) -> re.Match[str] | None:
    """The words that say a payment failed. "If your payment is unsuccessful" is not one that did, but
    in "If you want to keep it, update your card: your payment was declined" the "if" ends first. It
    runs on through "if, for any reason," and ", or"."""
    return next(
        (
            match
            for match in _FAILED.finditer(text)
            if not re.search(
                r"\bif\b(?:,[^.,:;\n]*,)?(?:[^.,:;\n]|, ?(?=or\b))*$",
                text[max(0, match.start() - 200) : match.start()],
                re.I,
            )
        ),
        None,
    )


def read_rest(evidence: dict[str, Any], total_candidate: dict[str, Any] | None) -> dict[str, Any]:
    """Say what an email the strict rules left open is about. No purchase read here is ever counted."""
    subject, seen = evidence["subject"], normalize_clean_text(evidence["email_body"])
    orders = evidence["order_candidates"]
    nothing = {"is_receipt": False, "confidence": 1.0, "receipt_evidence_ids": []}
    detail = next(
        (
            text
            for text in (subject[:240], evidence["snippet"][:200].rsplit(" ", 1)[0])
            if len(text.strip()) >= 6
        ),
        None,
    )
    if (
        detail is None
        or evidence["sent_by_owner"]
        or re.match(r"\s*re\s*:", subject, re.I)
        or not (total_candidate or orders or _RECEIPT_WORDS.search(subject))
        or (evidence["promotion"] and not orders)
        or _NOT_BOUGHT.search(subject)
        or _NOT_BOUGHT_OPENING.search(seen[:200])
    ):
        return nothing
    events = {item["event_type"] for item in evidence["event_candidates"]}
    both = f"{subject}\n{seen}"

    def said(match: re.Match[str]) -> str:
        """The words that prove it, whole and on one line of the subject or the body."""
        text = subject if match.end() <= len(subject) else seen
        start = match.start() if text is subject else match.start() - len(subject) - 1
        return " ".join(text[max(start, 0) : max(start, 0) + 100].split("\n")[0].split())

    def told(event: str, document: str, **more: Any) -> dict[str, Any]:
        model = _answer(evidence, event=event, document=document, detail=detail)
        if (
            total_candidate
            and total_candidate["amount"] > 0
            and _plain_total(_STILL_OWED.sub("", total_candidate["excerpt"]))
        ):
            model.update(
                amount_evidence_id=total_candidate["id"],
                amount_value=str(Decimal(str(total_candidate["amount"]))),
                currency_code=total_candidate["currency"],
                amount_quote=total_candidate["excerpt"],
            )
        return {**model, **more}

    def alert(status: str, match: re.Match[str], state: str = "needs_attention") -> dict[str, Any]:
        words = said(match)
        return {
            "status": status,
            "status_evidence": words,
            "attention_state": state,
            "attention_reason": status,
            "attention_evidence": words,
        }

    if failed := failed_payment(both):
        return told("purchase", "invoice", **alert("payment_failed", failed))
    if overdue := _OVERDUE.search(both):
        return told("purchase", "invoice", **alert("overdue", overdue))
    if _CARD_BILL.search(subject) and (received := _BILL_PAID.search(both)):
        words = said(received)
        return told(
            "purchase",
            "payment_confirmation",
            status="paid",
            status_evidence=words,
            payer_role="own_transfer",
            payer_evidence=words,
        )
    if re.search(r"\brefund\w*\b", subject, re.I) and "refund" in events:
        done = _REFUNDED.search(seen)
        if done and total_candidate and not _NOT_REFUNDED.search(both):
            words = _passage(seen, done).split("\n")[0]
            return told(
                "refund",
                "receipt",
                status="refunded",
                status_evidence=words,
                payer_role="owner_payer",
                payer_evidence=words,
            )
        return told("refund", "receipt")
    cancelled = re.search(r"\bcancel\w*\b", subject, re.I)
    if (
        cancelled
        and "cancellation" in events
        and re.search(r"\bcancel", _OFFERED.sub("", subject), re.I)
    ):
        return told("cancellation", "receipt", status="cancelled", status_evidence=said(cancelled))
    if _SHIPPED.search(subject) and "fulfillment" in events:
        return _answer(evidence, event="fulfillment", document="fulfillment", detail=detail)
    if renews := _RENEWS.search(both):
        return told(
            "purchase",
            "invoice",
            recurrence="recurring",
            recurrence_evidence=said(renews),
            **alert("renewal_due", renews, "coming_up"),
        )
    # A colleague can name an order too. Without a price it has to thank the owner for it.
    if not (
        total_candidate
        or re.search(r"\breceipt\b", subject, re.I)
        or (orders and _THANKS.search(seen))
    ):
        return nothing
    document = (
        "receipt"
        if re.search(r"\breceipt\b", subject, re.I)
        else "invoice"
        if re.search(r"\b(?:invoice|bill|statement|due)\b", subject, re.I)
        else "order_confirmation"
    )
    return told("purchase", document)


__all__ = ["read_rest", "settle_order", "settle_text"]
