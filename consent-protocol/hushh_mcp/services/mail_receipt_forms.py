"""Payments that big senders state in one fixed form of words. No model is asked.

``receipt_rules`` refuses an email with any doubtful word in it, and the adverts and small print
around a real receipt are full of them ("PayPal Credit", "you authorize us", "cash back"). Each form
here is a whole statement that money was paid, so the words around it do not matter.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any

from hushh_mcp.operons.mail.money_normalizer import parse_locale_decimal
from hushh_mcp.operons.mail.receipt_rules import (
    _BANK,
    _CONFIRMS,
    _FORWARDED,
    _NOT_BOUGHT,
    _OTHER_SUBJECT,
    _SOMEBODY_PAID,
    _plain_total,
    failed_payment,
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


_ANY_MONEY = re.compile(r"(?<![\w.,-])" + money())


def only_amount(text: str) -> tuple[Decimal, str] | None:
    found = {amount for match in _ANY_MONEY.finditer(text) if (amount := read_money(match))}
    return found.pop() if len(found) == 1 else None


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
    r"\b[Yy]ou (?P<how>paid|authorized) "
    + money()
    + r" (?:payment )?to (?P<shop>[^\n]{2,80}?)\s*(?:\n|$)"
)
# "Your payment amount of $10.00 to Oak Lane was received on".
_RECEIVED_BY = re.compile(
    r"\b[Yy]our payment (?:amount )?of " + money() + r" to (?P<shop>[^\n.]{2,80}?) was received\b"
)
# A payment site names who it collected for.
RECIPIENT = re.compile(r"(?:^|\n)recipient:?\s*\n(?P<shop>[^\n]{3,80})", re.I)
_PAYMENT_ID = re.compile(r"\bPayment ID: *([A-Z0-9][A-Z0-9 -]{4,40}?) *(?:\n|$)")
_BEEN_CHARGED = re.compile(r"\byou(?:['’]ve| have) been\s+charged\b", re.I)
_MAYBE = re.compile(r"\b(?:if|once|after|when|until|unless|think|believe)\b[^.]{0,200}", re.I)
_NOT_CHARGED_YET = re.compile(r"\bfree trial\b|\btrial has started\b|\bpayable (?:at|on)\b", re.I)
_CAME_BACK = re.compile(r"\b(?:refunded|returned|back) to\b|^\s*(?:return|refund)\s*$", re.I | re.M)
_ORDER = re.compile(
    r"\border\s*(?:#|number|no\.?)\s*:?\s*(?P<order>(?=[A-Z-]*\d)[A-Z\d][A-Z\d-]{5,40})\b"
    r"|(?<!item )(?<!items )\b(?:grand )?total:?\s*(?-i:" + money() + r")",
    re.I,
)
_ORDERED = re.compile(r"^ordered\b", re.I)
# What was bought, any tax, and then the card it was taken from with the sum of both.
_TAKEN_FROM = re.compile(
    r"\bSubtotal\s*:?\s*" + money("_a") + r"(?:\s+(?:Tax|VAT|GST)\s*:?\s*" + money("_b")
    + r")?\s+[^\n]{0,24}\b(?:Card|Visa|Mastercard|Amex|PayPal|Pay)\b[^\n$€£₹¥]{0,24}\s+" + money("_c")
)  # fmt: skip
# A total in a table: its name and its amount are two cells.
_TABLE_TOTAL = re.compile(
    r"(?:^|\n)Total\s*(?:\([A-Z]{3}\))?\s*:?[ |]*" + money() + r"[ |]*(?:\n|$)"
)
_METHOD = (
    r"(?:visa|master ?card|amex|american express|discover|paypal\w*|apple ?pay|google ?pay"
    r"|(?:credit|debit) card)"
)
# The total again, beside the card that paid it: "Mastercard 1111 $20.00", "$20.00 paid by Visa".
_PAID_BEFORE = re.compile(
    rf"(?:\b(?:(?:amount|total) (?:paid|charged)|approved amount|paid|charged)|\b{_METHOD}\b[^$€£₹¥]{{0,48}})"
    r"[\s:*|]*$",
    re.I,
)
_PAID_AFTER = re.compile(
    rf"^\s*(?:(?:was )?(?:paid|charged) (?:by|with|to)|to) (?:your )?{_METHOD}\b", re.I
)
# The payment is over, in words.
_PAID_WORDS = re.compile(
    r"\b(?:payment|transaction|instal+ment) (?:status:? ?)?(?:was|is|has been) (?:successful\w*|completed?|received|processed)\b"
    r"|\bpayment has been completed\b|\bhas been received towards\b|\bstatus:? paid\b|\bpaid (?:with|via):? \w"
    r"|\byour purchase is (?:confirmed|complete)\b|\breceived your (?:auto ?pay )?payment\b",
    re.I,
)
# A card bill is "payment received" too. This one is for something the owner has.
_FOR_A_SERVICE = re.compile(
    r"\b(?:renewed )?your (?:policy|plan|service|subscription|membership|coverage)\b", re.I
)
_CREDIT_LINE = re.compile(
    r"\b(?:available credit|credit limit|statement balance|loan|cardholder)\b", re.I
)
_BOUGHT = re.compile(
    r"\border (?:is |was )?(?:confirm\w*|complete\w*|received|being processed)\b|\bgot your order\b"
    r"|\bthanks? (?:you )?for (?:your order|(?:your )?purchas\w+)\b|\byour tickets? for\b"
    r"|\byour [\w'’ ]{2,40} order$",
    re.I,
)
# Not paid yet, or not all of it, or by somebody else. Small print has none of these.
_OWED = re.compile(
    r"\b(?:amount|balance|total|payment) due\b(?! date)(?!:? ?[$€£₹]? ?0(?:\.00)?(?![\d.,]))"
    r"|\bpay (?:on|at|when|later|by|the|in (?:store|person|cash|\d))\b|\bpay(?:able|ing)? (?:at|on|upon) \w+"
    r"|\bpay your (?:driver|courier|host)\b|\bset to be (?:paid|charged)\b|\bapplication (?:is |status:? )?(?:under review|pending)\b"
    r"|\bcash on\b|\bin cash\b|\bplease pay\b|\bunpaid\b|\bon hold\b|\bauthori[sz]ation hold\b"
    r"|\b(?:payment|charge|transaction) (?:status:? )?(?:is )?(?:pending|processing|scheduled|outstanding)\b|\border (?:is )?pending\b|\bstatus:? pending\b|\bpending (?:payment|charge|order)\b"
    r"|\bawait\w* (?:your |for )?(?:\w+ )?(?:payment|transfer)\b|\bcomplete your (?:payment|order|purchase)\b"
    r"|(?:\bnot|n['’]t) (?:(?:yet|be|been) ){0,2}(?:charged|billed|debited|paid)\b|\bpre-?authori[sz]\w+"
    r"|\b(?:was|is|been|have|we) authori[sz]ed (?:for|on|[$€£₹¥]|(?:this|the) amount)|\bcard (?:was|is|has been) authori[sz]ed\b"
    r"|\bcharged? (?:\w+ ){0,5}(?:when|once|until) (?:\w+ ){0,3}(?:ship\w*|dispatch\w*|deliver\w*)\b"
    r"|\bCOD\b|\bnet \d+\b|\b(?:temporary|authori[sz]ation) hold\b|\bpay(?:ment)? after\b|\bnew balance\b"
    r"|\b(?:bank|wire) transfer\b[^!?]{0,80}\bwithin \d+\b"
    r"|\b(?:will|to) be (?:charged|debited)\b|\bestimated (?:total|amount|cost|price|fare)\b"
    r"|\binstal+ments?\b|\bscheduled (?:payment|for|on)\b|\bpayment is scheduled\b|\btrial\b|\bdeposit\b"
    r"|\byour (?:customer|buyer)\b|\b(?:sold an item|you(?:['’]ve)? sold|paid you|sent you|new order from)\b"
    r"|\bon behalf\b|\bfor you\. total\b|\bgift card:? ?-|\bmoney back\b|\brefund(?:ed|s)?(?: amount| total)?[\s:=-]{0,4}[$€£₹¥]"
    r"|\bcredits? applied\b|\b(?:order|balance|total|amount|rest|remainder) will be (?:\w+ )?paid\b"
    r"|\bpaid with credits?\b(?! card)|\bdonation (?!0(?:\.00)?\b)",
    re.I,
)
_NUMBERED = re.compile(
    r"\border\b[^.\d]{0,20}#[ :]?\w*\d{4,}|\border (?:(?:id|number):? ?#?\w*\d{4,}|\d{6,})", re.I
)
_IF = re.compile(r"\bif\b[^.\n]{0,200}", re.I)

# One installment of a plan the owner pays a shop, like a jeweller's monthly gold plan. The word alone
# is also in reminders, offers and an order that is "paid in 4 installments".
_INSTALLMENT = re.compile(r"\binstal+ments?\b", re.I)
_SENTENCE = re.compile(r"\n|(?<=[.!?])\s+(?=[^\s\d])")
# These lines are about another installment, or about all of them so far.
_OTHER_INSTALLMENT = re.compile(
    r"\b(?:next|following|remaining|future|(?:till|to) date|so far|total (?:amount )?paid)\b", re.I
)
_INSTALLMENT_PAID = re.compile(
    r"\b(?:payment|instal+ment|(?:[₹$€£]|Rs\.?|INR) ?\d[\d.,]*(?:/-)?)(?: [^.!?\n]{1,80}?)? (?:(?:has|have) been|was|is) "
    r"(?:successfully )?(?:paid|received|processed|credited|completed|debited|deducted|successful)\b"
    r"|\b(?:payment|instal+ment) (?:received|paid|success(?:ful)?)\b|\bstatus\s*:?\s*(?:paid|success(?:ful)?)\b"
    r"|\bwe(?:['’]ve| have)? (?:successfully )?received (?:your|the|a|an|[₹$€£]|Rs|INR)"
    r"|\breceived with thanks\b|\byou(?:['’]ve| have)? (?:successfully )?paid\b"
    r"|\bthanks? (?:you )?for (?:your|the) (?:[\w ]{1,30} )?(?:payment|instal+ment)\b(?! (?:details|info\w*|method|plan|options?))",
    re.I,
)
_INSTALLMENT_OPEN = re.compile(
    r"\b(?:due|overdue|pending|unpaid|outstanding|missed|reminder|upcoming|await\w*|(?:please|kindly) pay|pay now|yet to|on hold"
    r"|ensure|make sure|paid by us|we(?:['’]ll| will)? pay|(?:enrol\w*|join|start) (?:now|today|your)"
    r"|(?:not|never|\w+n['’]t) (?:\w+ ){0,3}(?:paid|received|processed|credited|completed|debited|successful)"
    r"|(?:will|to|can|must|should|may) be (?:\w+ )?(?:paid|made|received|processed|credited|completed|charged|debited|deducted|collected)"
    r"|(?:being|under) process\w*|been (?:cancel\w*|revers\w*|refund\w*)|(?:in|into|over) \w+ (?:[\w-]+ )?instal+ments)\b",
    re.I,
)
# Paid to a lender or a fund, or for a purchase that is counted already.
_NOT_A_SHOP_PLAN = re.compile(
    r"\b(?:loans?|emis?|mortgage|mutual funds?|sip|folio|(?:recurring|fixed) deposit"
    r"|for (?:your|the) (?:order|purchase))\b",
    re.I,
)
_PAY_LATER = re.compile(r"\b(?:clearpay|sezzle|zilch|zip|lazypay|simpl|zestmoney)\b", re.I)
_INSTALLMENT_AMOUNT = re.compile(
    r"(?:^|[\n|])[ \t]*(?i:(?:(?:instal+ment|payment|transaction|monthly|paid) )?amount(?: paid| received)?|instal+ment|total)"
    r"[ \t]*(?:\([^)\n]{1,12}\))?[\s:|]*" + money()
)


def _installment(evidence: dict[str, Any]) -> tuple[Decimal, str] | None:
    """The installment an email says was paid. Only an amount beside those words, or in the row that is
    named for it, and only when there is one."""
    subject, sender = evidence["subject"], evidence["from_name"] or ""
    # "Rs. 5,000" and "account no. 12" do not end a sentence.
    plain = re.sub(r"\bRs\b\.? ?(?=\d)", "Rs ", unwrapped(evidence["email_body"]), flags=re.I)
    lines = _SENTENCE.split(re.sub(r"\b(no|a/c|mr|mrs|ms|dr)\.", r"\1", plain, flags=re.I))
    body = "\n".join(
        line for line in lines if not _OTHER_INSTALLMENT.search(line) and not line.endswith("?")
    )
    text = f"{subject}\n{body}"
    if (
        not _INSTALLMENT.search(f"{subject}\n{evidence['email_body']}")
        or _INSTALLMENT_OPEN.search(_IF.sub("", text))
        or _NOT_A_SHOP_PLAN.search(text)
        or _LENDER.search(sender)
        or _PAY_LATER.search(sender)
        or _NOT_BOUGHT.search(subject)
        or _BANK.search(f"{sender} {re.sub(r'(?i)savings (?=plan|scheme)', '', subject)}")
        or any(c["excerpt"].casefold().startswith("order") for c in evidence["order_candidates"])
    ):
        return None
    said = [line for line in _MAYBE.sub("", text).split("\n") if _INSTALLMENT_PAID.search(line)]
    if not said and not re.search(r"\breceipt\b", subject, re.I):
        return None
    found = {read_money(match) for line in said for match in _ANY_MONEY.finditer(line)}
    found |= {read_money(match) for match in _INSTALLMENT_AMOUNT.finditer(text)}
    found.discard(None)
    return found.pop() if len(found) == 1 else None


# The next charge of a plan says nothing about this one.
_NEXT_CHARGE = re.compile(
    r"\b(?:recurring|subscription|renew\w*|starting)\b[^!?]{0,120}?\bwill be charged\b", re.I
)
_CHARGED_LATER = (
    r"(?:\b(?:will|shall|going to)|['’]ll) (?:(?!not\b|never\b|the\b|an?\b)\w+ ){0,2}"
    r"(?:charged?|bill(?:ed)?|debit(?:ed)?)\b"
)
# Small print on how a charge looks or repeats, which says nothing about this one. A later day does.
_MONTH = (
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?"
    r"|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])"
)
_MONTH_DAY = rf"{_MONTH}\.? \d|\d{{1,2}}(?:st|nd|rd|th)? (?:of )?{_MONTH}(?!\w)"
_LATER_DAY = (
    r"\b(?:start\w*|begin\w*|first|after(?!-)|once|soon|shortly|later|tonight|tomorrow|upon|ships?\b|at shipping"
    r"|dispatch\w*|deliver\w*|we send|(?:mon|tues|wednes|thurs|fri|satur|sun)day|\d+[/-]\d"
    r"|(?:in|within) (?:\S+ ){1,4}?(?:minute|hour|day|week|fortnight|month|year)s?\b"
    r"|at (?:the )?(?:time of )?(?:pick-?up|collection|check-?(?:in|out)|arrival|fulfil+ment)"
    r"|(?:next|this|end of(?: the)?) (?:week|month|year|(?:mon|tues|wednes|thurs|fri|satur|sun)day)|(?<!monthly )(?<!yearly )(?<!annually )at renewal|following|before (?:it|we|ship\w*|deliver\w*)\b|closer to\b|on your next (?!statement\b)"
    r"|on (?:your|the) (?:\w+ ){0,3}(?:date|day)\b|at (?:our|the (?!(?:current|daily|exchange|prevailing)\b))"
    rf"|on (?!your\b|the\b(?! \d))|from (?:\d|your next\b|{_MONTH}\b)|in {_MONTH}\b"
    rf"|when(?:ever)?\b(?! (?:convert|pay|us)ing\b)|until\b(?! (?:you |it is )?(?:cancel|$))|in (?:due course|arrears)\b|{_MONTH_DAY})"
)
# The same without the word charged or billed.
# "Charged once, not twice" is not a time. "Once it ships" is.
_JUST_ONCE = (
    r"once(?=[ \t\r]*(?:[^\w\s]|\n|$)| (?:not|only|per|for|and|on your|in (?:full|total|usd|eur|gbp|cad|aud))\b"
    r"| (?:an?|each|every) (?:(?:billing|calendar) )?(?:day|week|fortnight|month|quarter|year|cycle|period)\b(?!['’-]| (?:ha[sd]|is|passes|goes|later|after|before|from)\b))"
)
_SAYS_WHEN = rf"(?=[^.!?\n]{{0,60}}?(?!{_JUST_ONCE}){_LATER_DAY}| (?:if|unless|pending|provided|subject to)\b)"
_PAYS_LATER = re.compile(
    r"\b(?:payment|amount|balance|bill|invoice) will be (?:taken|collected|deducted|withdrawn|due)\b"
    rf"|\b(?:payment|amount|balance|bill|invoice|charge|transaction) (?:will be processed|is due){_SAYS_WHEN}"
    r"|\bpayment (?:is|gets) processed (?:when|once|after|as soon as|upon)\b"
    r"|\b(?:payment|amount|balance|bill|invoice) is due by\b"
    r"|[$€£]\s?\d[\d.,]* will be (?:taken|collected|deducted|withdrawn|due)\b"
    rf"|\bwe(?:['’]ll| will)? (?:take|collect|process) (?:your |the )?payment{_SAYS_WHEN}"
    rf"|\bgets? (?:charged|billed|debited){_SAYS_WHEN}"
    rf"|\bwe (?:charge|bill|debit) (?:your|the) \w+{_SAYS_WHEN}"
    r"|\bwill be invoiced\b|\bbilling (?:starts|begins)\b"
    r"|\bfirst (?:payment|charge|bill) (?:is (?!free\b)|will\b)",
    re.I,
)
# A line that ends inside a sentence: the next one starts small or only says when, or this one ends on a
# small word.
_WRAPPED = re.compile(
    r"[ \t\r]*\n\s*(?=[a-z])"
    r"|(?<=[ \n])((?i:in|on|at|by|from|within|after|until|next|this|the|your|every|each|about|you|will|be"
    rf"|{_MONTH})\.?)[ \t\r]*\n\s*"
    r"|[ \t\r]*\n[ \t]*(?=(?i:when|once|after(?!-)|until|as soon as)\b[^.?\n]{0,60}(?:\.|[ \t\r]*(?:\n|$)))"
    rf"|[ \t\r]*\n[ \t]*(?=(?i:(?!first|ship|deliver|dispatch|start|begin|24/7){_LATER_DAY}(?!['’])[^.?\n]{{0,20}}(?:\.|[ \t\r]*(?:\n|$))|(?:hour|day|week|month)s?\b"
    r"|(?:will|be|billed|charged|taken|until|monthly)\b))",
)
# After the currency, only a new clause or the statement. Anything else may say when.
_IN_CURRENCY = r" in (?:usd|eur|gbp|cad|aud|us dollars)(?:\s*$|\s*[,;(]| as | at the \w+ (?:exchange )?rate\b| on your (?:\w+ ){0,2}statement\b)"
_SMALL_PRINT = re.compile(
    rf" again\b|(?!.*{_LATER_DAY})"
    rf"(?: as (?!(?:an?|the|your|each|every|we|it|they|soon|items?|orders?|goods|products?)\b)|{_IN_CURRENCY}"
    r"|.*\b(?:monthly|yearly|annually|(?:each|every) (?:\w+ )?(?:day|week|month|quarter|year|cycle|period)s?)\b)",
    re.I,
)
_LATER_CLAUSE = re.compile(_CHARGED_LATER + r"((?:[^.!?\n]|[.!?](?=\S)){0,120})", re.I)
_NOT_AGAIN = re.compile(
    r"(?:\bnot|n['’]t|\bnever) be (?:charged|billed|debited)(?= (?:again|twice|a second time)\b"
    r"| (?:extra|for returns?|any (?:extra|additional|further|hidden))\b"
    r"(?![^.!?\n]*\b(?:until|before|yet|now|today|at this time)\b))",
    re.I,
)
# What comes before "will be charged" in its sentence can say when, too.
_WHEN_FIRST = re.compile(
    rf"\b(?:once|after|when|until(?! you cancel)|yet|as soon as|on (?:\d|{_MONTH}|\w+day)|in \w+ \w+s)\b[^.!?\n]*$",
    re.I,
)
_CANCEL_ANY_TIME = re.compile(r"(?<!unless you )\bcancel\b.*", re.I)
_BILLED_ON = re.compile(
    r"\b(?:billed|charged|debited|(?:billing|charge|payment) date)(?: is| on)?:? (?:on )?"
    rf"(?P<day>{_MONTH}\.? \d{{1,2}}(?:st|nd|rd|th)?(?:,? 20\d\d)?|\d{{1,2}} {_MONTH}(?:,? 20\d\d)?"
    r"|20\d\d-\d\d-\d\d|\d{1,2}/\d{1,2}/20\d\d)(?!\w)",
    re.I,
)
_ANOTHER_BILL = re.compile(
    r"\b(?:next|following|new|subscription|renewal|change your)\b[^.!?\n]*$", re.I
)
_AHEAD = re.compile(
    _CHARGED_LATER + r"|\bwill (?:be|renew|auto\S*)\b|\bupcoming\b|\brenews\b"
    r"|\bnext (?:charge|payment|billing|bill|renewal)\b",
    re.I,
)
_SETTLED = re.compile(
    r"\b(?:receipt(?! of (?:goods|your|the|items?)\b)|(?<!be )paid|(?<!be )(?<!get )(?<!gets )charged|thank(?:s| you) for your (?:purchase|payment(?! (?:details|info\w*|method|plan|options?|choice|request))))\b",
    re.I,
)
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
    return bool(paid_to and _LENDER.search(paid_to["shop"].rstrip("., ")))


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


def ordered_total(
    subject: str, body: str
) -> tuple[Decimal, str, frozenset[tuple[str, str]]] | None:
    """What an "Ordered ..." email says was bought, unless some of it is still to be paid."""
    if not _ORDERED.search(subject):
        return None
    plain = re.sub(r"\bestimated (?=grand total\b)", "", _owed_terms(body), flags=re.I)
    return None if _OWED.search(plain) else _orders(body)


# A line that starts with paid is a sentence of its own, unless the one above runs into it
# ("will be fully").
_SENTENCE_END = re.compile(
    r"(?<=[.!?])\s+|(?<!\s)(?<!\bbe)(?<!\bis)(?<!\bare)(?<!\bnot)(?<!\bget)(?<!\bgets)(?<!\band)(?<!\bor)"
    r"(?<!\bbe fully)(?<!\bbe partly)(?<!\bbe partially)(?<!\bbe automatically)(?<!\bbe securely)"
    r"[ \t\r]*\n\s*(?=(?:(?:you|amount|total) )?paid\b)",
    re.I,
)


def _without_ahead(body: str) -> str:
    """The email without what it says about a later charge. That runs to the end of the line which
    names the later amount, or of the sentence when that line names none."""
    kept = []
    for sentence in _SENTENCE_END.split(_IF.sub("", body)):
        rest = sentence
        while starts := [m.start() for p in (_NEXT_CHARGE, _AHEAD) if (m := p.search(rest))]:
            begin = rest.rfind("\n", 0, min(starts)) + 1
            line, _, after = rest[begin:].partition("\n")
            kept.append(rest[: min(starts)] if begin == 0 else rest[:begin])
            rest = after if _ANY_MONEY.search(line) else ""
        kept.append(rest)
    return " ".join(" ".join(kept).split())


def unwrapped(body: str) -> str:
    """The email with its wrapped sentences on one line again, and no dot in "Feb. 3"."""
    whole = _WRAPPED.sub(lambda match: f"{match[1] or ''} ", body)
    return re.sub(rf"\b({_MONTH})\.(?= \d)", r"\1", whole, flags=re.I)


def _is_small_print(match: re.Match[str]) -> bool:
    return bool(
        _SMALL_PRINT.match(_CANCEL_ANY_TIME.sub("", match[1]))
        and not _WHEN_FIRST.search(match.string[max(0, match.start() - 120) : match.start()])
    )


# When the next payment is due says nothing about this one, if the line after it says that it was paid.
_NEXT_DUE = re.compile(
    r"\bnext payment (?:is )?due\b(?=[^\n]*\n\s*(?:(?:you|amount|total) )?paid\b)", re.I
)


def _owed_lines(body: str) -> str:
    """The email without the small print on charges that says nothing about this one."""
    text = _LATER_CLAUSE.sub(
        lambda match: match[1] if _is_small_print(match) else match[0],
        _IF.sub("", unwrapped(_NEXT_DUE.sub("", body))),
    )
    return _NOT_AGAIN.sub("", text)


def _owed_terms(body: str) -> str:
    return " ".join(_owed_lines(body).split())


# An order alone is no proof of payment, so any sentence that says when money moves leaves it unclear,
# whatever verb the shop uses.
_MONEY_WAITS = re.compile(
    r"\b(?:pay(?:ments?)?(?! date)|charges?|charged|funds|debit(?:ed)?|captur\w+|collect\w*|balance|settle)\b"
    rf"(?:[^.!?\n]|\.\d){{0,80}}?\b(?!{_JUST_ONCE})(?:{_LATER_DAY})"
    rf"|\bcard\b[^.!?\n]{{0,60}}?\b(?!{_JUST_ONCE})(?:until|when|once|before|on dispatch|at dispatch)\b"
    r"|\bamount to pay\b|\bpayment link\b",
    re.I,
)


def _billed_after(whole: str, sent: float) -> bool:
    """The email names a billing day, and it is after the day the email was sent."""
    sent_on = datetime.fromtimestamp(sent, UTC)
    for match in _BILLED_ON.finditer(whole):
        if _ANOTHER_BILL.search(whole[: match.start()][-120:]):
            continue
        text = re.sub(r"(?<=\d)(?:st|nd|rd|th)\b|[.,]", "", match["day"])
        text = re.sub(r"([a-z]{3})[a-z]*", r"\1", text, flags=re.I)
        dated = bool(re.search(r"20\d\d", text))
        days = []
        for form in ("%b %d %Y", "%d %b %Y", "%Y-%m-%d", "%m/%d/%Y", "%d/%m/%Y"):
            try:
                day = datetime.strptime(text if dated else f"{text} {sent_on.year}", form)
            except ValueError:
                continue
            day = day.replace(tzinfo=UTC)
            if not dated and sent_on - day > timedelta(days=183):
                day += timedelta(days=365)  # "Billed on Jan 3" in December.
            days.append(day)
        # The owner may be 14 hours ahead. Without a year, half a year on is last year's.
        if days and all(
            timedelta(hours=14) < day - sent_on < timedelta(days=9999 if dated else 183)
            for day in days
        ):
            return True
    return False


def is_charged_later(evidence: dict[str, Any], sent: float) -> bool:
    """The email says that the charge is still to come, and nothing else in it says that it was paid."""
    subject, body = evidence["subject"], evidence["email_body"]
    whole = unwrapped(body)
    later = _LATER_CLAUSE.finditer(_IF.sub("", whole))
    if (
        all(map(_is_small_print, later))
        and not _PAYS_LATER.search(whole)
        and not _billed_after(whole, sent)
    ):
        return False
    so_far = f"{subject} {_BILLED_ON.sub('', _without_ahead(body))}"
    return not (_SETTLED.search(so_far) or _PAID_WORDS.search(so_far))


def _beside_payment(flat: str, one: tuple[Decimal, str]) -> bool:
    """The email's one total stands beside the card that paid it, or the word paid."""
    for match in _ANY_MONEY.finditer(flat):
        if read_money(match) == one and (
            _PAID_BEFORE.search(flat[max(0, match.start() - 80) : match.start()])
            or _PAID_AFTER.search(flat[match.end() : match.end() + 60])
        ):
            return True
    return False


def _paid_or_ordered(
    evidence: dict[str, Any], one: tuple[Decimal, str], flat: str, terms: str
) -> str | None:
    """What kind of proof the email is, when nothing in it says that money is still owed."""
    subject, sender = evidence["subject"], evidence["from_name"] or ""
    if (
        _OTHER_SUBJECT.search(subject)
        or _NOT_BOUGHT.search(subject)
        or _BANK.search(f"{sender} {subject}")
        or _SOMEBODY_PAID.search(evidence["email_body"])
        or _OWED.search(_NEXT_CHARGE.sub("", terms))
    ):
        return None
    # A card beside a later charge is how it will be paid, not that it was.
    ahead = _NEXT_CHARGE.search(flat) or _AHEAD.search(flat)
    so_far = _without_ahead(evidence["email_body"]) if ahead else flat
    # A card beside a price may only be the card on file. Something has to say that it was paid.
    if _beside_payment(so_far, one) and (
        re.search(r"\bapproved amount\b", so_far, re.I)
        or (not ahead and (_BOUGHT.search(subject) or _CONFIRMS.search(subject)))
        or _SETTLED.search(f"{subject} {so_far}")
        or _PAID_WORDS.search(f"{subject} {so_far}")
    ):
        return "receipt"
    if _NEXT_CHARGE.search(flat):
        return None  # Only the next charge is certain.
    if one not in {read_money(match) for match in _ANY_MONEY.finditer(f"{subject} {so_far}")}:
        return None  # The amount is only that of a later charge.
    if _PAID_WORDS.search(f"{subject} {flat}") and (
        not re.search(r"\breceived your\b|\bpayment\b", subject, re.I)
        or re.search(r"\breceipt\b", subject, re.I)
        or (_FOR_A_SERVICE.search(evidence["email_body"]) and not _CREDIT_LINE.search(flat))
    ):
        return "receipt"
    if re.search(r"\breceipt\b", subject, re.I) and re.search(_METHOD, flat, re.I):
        return "receipt"
    numbered = evidence["order_candidates"] or _NUMBERED.search(f"{subject} {flat}")
    if numbered and (_BOUGHT.search(subject) or _CONFIRMS.search(subject)):
        settled = _SETTLED.search(so_far) or _PAID_WORDS.search(so_far)
        waits = _MONEY_WAITS.search(_owed_lines(evidence["email_body"]))
        return "order_confirmation" if settled or not waits else None
    return None


def stated_payment(evidence: dict[str, Any], total: dict[str, Any] | None) -> Stated | None:
    """The payment an email states in one of these forms. The caller has ruled out refunds."""
    subject, body = evidence["subject"], evidence["email_body"]
    sender = evidence["from_name"] or ""
    flat = " ".join(_IF.sub("", body).split())
    terms = _owed_terms(body)
    if (
        evidence["promotion"]
        or evidence["body_truncated"]  # What was cut off may say that it is not paid yet.
        or _FORWARDED.search(subject)
        or _FORWARDED.search(body)
        or failed_payment(f"{subject}\n{unwrapped(body)}")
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
            match["shop"].rstrip("., "),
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

    if paid := _installment(evidence):
        # The shop's receipt and its note that the payment went through are two emails about one.
        receipt = re.search(r"\breceipt\b", subject, re.I)
        return Stated(*paid, sender, "receipt" if receipt else "payment_confirmation")

    if _ORDERED.search(subject):
        found = ordered_total(subject, body)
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
    if total and not _plain_total(total["excerpt"]):
        return None
    if not totals and not one and (re.search(_METHOD, flat, re.I) or _FOR_A_SERVICE.search(body)):
        one = only_amount(f"{subject}\n{body}")
    if total and re.search(r"\bcharged\b", total["excerpt"], re.I):
        # One item of it.
        flat, terms = (re.sub(r"\bnot charged\b", "", text, flags=re.I) for text in (flat, terms))
    document = _paid_or_ordered(evidence, one, flat, terms) if one else None
    if not one or not document:
        return None
    return Stated(*one, sender, document)


__all__ = [
    "RECIPIENT",
    "Stated",
    "money",
    "is_a_debt_bill",
    "is_charged_later",
    "unwrapped",
    "only_amount",
    "ordered_total",
    "pays_a_lender",
    "read_money",
    "stated_payment",
]
