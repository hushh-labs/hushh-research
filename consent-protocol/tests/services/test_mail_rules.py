"""What rules may settle without the AI, and above all what they must leave to it.

Every sender and message here is made up.
"""

import base64
from datetime import datetime, timedelta, timezone

import pytest

from hushh_mcp.services import mail_overview_brief as brief
from hushh_mcp.services import mail_rules
from hushh_mcp.services.mail_overview import OverviewMailReader

NOW = datetime(2026, 12, 22, 12, tzinfo=timezone.utc)
UNSUBSCRIBE = {"List-Unsubscribe": "<mailto:leave@lists.example.com>"}


def _payload(
    text, *, subject, sender="Shop <no-reply@shop.example.com>", labels=(), html="", **headers
):
    def part(kind, body):
        data = base64.urlsafe_b64encode(body.encode()).decode()
        return {"mimeType": kind, "body": {"data": data, "size": len(body)}}

    listed = {"From": sender, "To": "Sam <sam@example.com>", "Subject": subject, **headers}
    parts = [part("text/plain", text)] + ([part("text/html", html)] if html else [])
    return {
        "id": "19b0000000000001",
        "threadId": "19a0000000000001",
        "labelIds": ["INBOX", *labels],
        "internalDate": str(int((NOW - timedelta(hours=3)).timestamp() * 1000)),
        "payload": {
            "mimeType": "multipart/alternative",
            "headers": [{"name": k.replace("_", "-"), "value": v} for k, v in listed.items()],
            "parts": parts,
        },
    }


class _Headers:
    """The two header helpers a row needs, without a connection."""

    def __init__(self):
        from hushh_mcp.services.gmail_receipts_service import GmailReceiptsService as service

        self._extract_headers = service._extract_headers.__get__(self)
        self._parse_from_header = service._parse_from_header.__get__(self)
        self._message_received_at = service._message_received_at.__get__(self)


def packet_of(*payloads, contacts=None):
    reader = OverviewMailReader.__new__(OverviewMailReader)
    reader._gmail, reader._account_email = _Headers(), "sam@example.com"
    rows = [
        {**reader._brief_row(payload), "message_id": f"m{index}"}
        for index, payload in enumerate(payloads)
    ]
    return brief.build_packet(rows, now=NOW, limit=None, contacts=contacts or {})


def settled(*payloads, contacts=None):
    """(updates, reminders, closings) as shown, or None when the AI has to read it."""
    packet = packet_of(*payloads, contacts=contacts)
    raw = mail_rules.settle(packet)
    if raw is None:
        return None
    found = brief.verify_items(raw, packet, owner_user_id="owner", account="slot", seal=_seal)
    assert not found["rejected"] and not found["attention"] and found["reviewed"] == {"t1"}
    return found["updates"], found["reminders"], found["closings"]


def _seal(*, owner_user_id, account, message_id):
    return f"ms1.{message_id}"


def test_routine_automated_mail_becomes_an_update_in_the_senders_own_words():
    for subject, kind in (
        ("Your order TI20481 is confirmed", "confirmation"),
        ("You paid Kettle & Crumb $4.85", "confirmation"),
        ("Your parcel has shipped", "received"),
        ("New sign-in to your account", "received"),
        ("Nightly build finished", "received"),
    ):
        updates, reminders, _ = settled(
            _payload(
                "Hello Sam,\n\nThank you.\n\nPlease do not reply to this email.", subject=subject
            )
        )
        (update,) = updates
        assert (update["title"], update["line"], update["kind"]) == (subject, "From Shop", kind)
        assert update["evidence"][0]["quote"] == subject and not reminders


def test_a_newsletter_is_read_by_nobody_and_shows_nothing():
    text = "Hello Sam,\n\nThis is the long read for the week.\n\nUnsubscribe"
    assert settled(_payload(text, subject="The long read this week", **UNSUBSCRIBE)) == ([], [], [])


def test_an_order_with_an_unsubscribe_link_is_still_an_order():
    updates, _, _ = settled(
        _payload("Hi Sam,\n\nThank you.", subject="Your order is confirmed", **UNSUBSCRIBE)
    )
    assert [update["title"] for update in updates] == ["Your order is confirmed"]


def test_a_delivery_that_happened_can_settle_the_date_it_was_expected():
    _, _, closings = settled(
        _payload("Hi Sam,\n\nThank you.", subject="Delivered: your parcel SP448210")
    )
    assert [closing["outcome"] for closing in closings] == ["completed"]


def test_a_date_the_sender_marked_up_and_wrote_is_a_reminder_without_the_ai():
    markup = (
        '<script type="application/ld+json">{"@type":"ParcelDelivery","carrier":{"name":"Swiftparcel"},'
        '"expectedArrivalUntil":"2026-12-24T18:00:00+00:00"}</script><p>Soon</p>'
    )
    text = "Hello Sam,\n\nYour parcel will arrive on 24 December 2026.\n\nSwiftparcel"
    _, (reminder,), _ = settled(_payload(text, subject="Your parcel is on its way", html=markup))
    assert (reminder["kind"], reminder["event_date"]) == ("delivery", "2026-12-24")
    assert reminder["evidence"][0]["quote"] == "Your parcel will arrive on 24 December 2026."
    # Another date in the same email is not explained by the markup, so the AI reads it.
    more = text + "\nCollect it before 30 December 2026."
    assert settled(_payload(more, subject="Your parcel is on its way", html=markup)) is None


OFFICIAL = "City Benefits <no-reply@benefits.example.com>"


@pytest.mark.parametrize(
    ("subject", "text"),
    [
        ("Final reminder: only a few hours left to choose your plan", "Enrollment closes tonight."),
        ("Open enrollment", "You have not chosen a plan yet. The window closes at midnight."),
        ("Your statement", "Your payment is past due."),
        ("Invoice BW3310", "This invoice is overdue. Please pay it as soon as you can."),
        ("Payment failed", "We could not charge your card."),
        ("Your account", "Your account will be suspended unless you update your card."),
        ("Your passport", "Your passport expires on 5 March 2027."),
        ("Your next visit", "Your appointment is on 27 December at the Meadow practice."),
        ("Unusual activity", "We blocked a sign-in we did not recognise."),
        ("Action required", "Verify your address to keep your cover."),
        ("Your flight", "Your flight has been cancelled."),
        ("Your refund", "Your refund will reach you tomorrow."),
        ("A message about your claim", "Can you send us the photos of the damage?"),
        ("Document waiting", "The lease is ready. Please sign it."),
        ("Jury service", "You must respond to this summons."),
        ("Ihre Rechnung", "Bitte überweisen Sie den Betrag. Vielen Dank für Ihren Einkauf."),
        ("您的账单", "请尽快付款。"),
        ("Your cover", "If you want to keep your cover, renew it by Friday."),
        ("Your cover", "If you did not renew before Friday, your cover stops."),
    ],
)
@pytest.mark.parametrize("headers", [{}, UNSUBSCRIBE], ids=["notice", "with unsubscribe"])
def test_automated_mail_that_may_need_the_owner_goes_to_the_ai(subject, text, headers):
    body = f"Hello Sam,\n\n{text}\n\nPlease do not reply to this email."
    assert settled(_payload(body, subject=subject, sender=OFFICIAL, **headers)) is None


def test_wording_that_only_looks_like_a_request_does_not_cost_an_ai_call():
    text = (
        "Hello Sam,\n\nThank you for your order.\n\nYou do not need to answer this email. "
        "If you did not make this purchase, please contact us. If you have any questions, visit our help page."
    )
    assert settled(_payload(text, subject="Your order is confirmed")) is not None


def test_mail_a_person_wrote_always_goes_to_the_ai():
    plain = {"subject": "Notes from today", "text": "Hi Sam,\n\nHere are the notes."}

    def mail(**changes):
        given = {**plain, **changes}
        return _payload(given.pop("text"), **given)

    ana = "Ana Souza <ana@tidemark.example.com>"
    assert settled(mail(sender=ana)) is None
    # A colleague writing to a mailing list, not a newsletter.
    group = {"List-Id": "<team.example.com>", "List-Post": "<mailto:team@example.com>"}
    assert settled(mail(sender=ana, **group, **UNSUBSCRIBE)) is None
    # Somebody the owner has written to, whatever their mail program adds.
    known = {"ana@tidemark.example.com": {"sent": 1, "received": 3}}
    assert settled(mail(sender=ana, **UNSUBSCRIBE), contacts=known) is None
    # An email the owner starred, and a conversation the owner took part in.
    assert settled(mail(sender=OFFICIAL, labels=["STARRED"])) is None
    own = mail(sender="Sam <sam@example.com>", labels=["SENT"])
    assert settled(mail(sender=OFFICIAL), own) is None


def test_an_important_mark_alone_does_not_send_a_plain_order_to_the_ai():
    order = _payload("Thank you.", subject="Your order is confirmed", labels=["IMPORTANT"])
    (update,) = settled(order)[0]
    assert update["title"] == "Your order is confirmed"
    # It does not make a rule braver either: words no rule knows still go to the AI.
    assert settled(_payload("News.", subject="An update", labels=["IMPORTANT"])) is None


@pytest.mark.parametrize("label", ["PROMOTIONS", "SOCIAL", "FORUMS"])
@pytest.mark.parametrize(
    ("subject", "text"),
    [
        ("Sofia Lind sent you a message", "Are you free for an interview on Thursday?"),
        ("Your voucher of $25", "You can use the voucher in all our shops to 14 January 2027."),
        ("Trip money", "Please pay for the trip with the form in the group."),
        ("Tu bono de 25 euros", "Puedes usar el bono en todas las tiendas de la ciudad."),
    ],
)
def test_mail_sorted_away_that_may_need_the_owner_reaches_the_ai(label, subject, text):
    assert settled(_payload(text, subject=subject, labels=[f"CATEGORY_{label}"])) is None


@pytest.mark.parametrize("label", ["SOCIAL", "FORUMS"])
def test_words_a_person_may_have_written_on_a_social_site_reach_the_ai(label):
    text = "Sam: we are at the hospital with Mum, come now"
    mail = _payload(text, subject="Ana sent a message", labels=[f"CATEGORY_{label}"])
    assert settled(mail) is None


def test_an_office_sorted_away_as_an_advertisement_reaches_the_ai():
    text = "Hello Sam,\n\nThe doctor has written to you about your visit."
    mail = _payload(text, subject="A note from the clinic", labels=["CATEGORY_PROMOTIONS"])
    assert settled(mail) is None


@pytest.mark.parametrize(
    "text",
    ["Payment bounced.", "Payment frozen", "Package held at post office.", "Parcel in canal."],
)
def test_a_short_sentence_the_rules_do_not_know_reaches_the_ai(text):
    assert settled(_payload(text, subject="Your order 1234")) is None


def test_mail_sorted_away_that_asks_for_nothing_shows_nothing():
    text = "Hello Sam,\n\nOur readers picked the best books of the year for you.\n\nUnsubscribe"
    mail = _payload(text, subject="The best books of the year", labels=["CATEGORY_PROMOTIONS"])
    assert settled(mail) == ([], [], [])


def test_the_rules_know_plain_facts_and_work_without_a_category():
    kind = mail_rules.machine_kind
    assert kind({}, "promotions", "ana@tidemark.example.com") == "sorted_away"
    assert kind({"list-unsubscribe": "<mailto:x@example.com>"}, None, "a@example.com") == "bulk"
    assert kind({}, None, "no-reply@shop.example.com") == "notice"
    # A help desk may be a person: without a category or a bulk header nobody decides that by rule.
    assert kind({}, "updates", "orders@shop.example.com") == "notice"
    assert kind({}, None, "orders@shop.example.com") is None
    assert kind({}, "updates", "ana@tidemark.example.com") is None


# Automated emails that look like the routine ones and are not. Each is tried as a notice and with an
# unsubscribe link, because hiring, school, clinic and event tools add one to everything they send.
ORDER = "Thank you for your order with us. It is on the way to you."
MUST_REACH_THE_AI = [
    (
        "Your plan",
        "Your payment was received. If you want to keep your coverage, choose a plan on our site.",
    ),
    (
        "Your order is confirmed",
        f"{ORDER} If you would like to keep your spot on the list, reply to this email.",
    ),
    ("Your order is confirmed", f"{ORDER} If you wish to dispute this charge, call us."),
    (
        "Your payment receipt",
        "Thank you for your payment. You do not need to do anything, but your card was declined and we will try it again.",
    ),
    (
        "Your order is confirmed",
        f"{ORDER} If you have any items to send back, the return window is 14 days.",
    ),
    (
        "Your order is confirmed",
        f"{ORDER} If you have any questions, contact us within two days or we will close the order.",
    ),
    (
        "Your access code for the apartment viewing on December 23",
        "This is the access code for your viewing on December 23 at 10 am. The door code is 4821. Bring your ID with you.",
    ),
    (
        "Your security code was used on a new device",
        "We saw your security code used on a new device in another city. This was not you? Call us now.",
    ),
    (
        "Your sign-in code",
        "Your sign-in code is 482113. It is valid for 10 minutes. Your account will be deleted on 30 December.",
    ),
    (
        "Your access code for the gallery",
        "Your access code is 4821. The doors open at noon and you are on the list.",
    ),
    (
        "Interview invitation",
        "We are happy to tell you that you are through to the next round. Pick a time with the link in this email.",
    ),
    (
        "An update on your application",
        "Thank you for your interest in the role. The team liked your work and has sent you a short task.",
    ),
    (
        "Newsletter: this week at the school",
        "The school is shut on Friday. Pick up is at noon for all of the classes.",
    ),
    (
        "This week in our newsletter",
        "The pool is shut on Monday and the lessons are at the old hall.",
    ),
    (
        "Your statement is available",
        "Your statement is available. The balance is $240.10 and the minimum is $25.",
    ),
    ("Your bill is ready", "Your bill for this month is $61.20. Thank you for being with us."),
    (
        "A new message from your doctor",
        "You have a new message from your doctor in the portal. Sign in to read it.",
    ),
    (
        "Your test results are ready",
        "Your test results are ready to view in the portal. Thank you for choosing our clinic.",
    ),
    ("Your prescription", "Your prescription is at the counter. Thank you for being with us."),
    (
        "Your parcel is at the shop",
        "Your parcel is waiting for you at the corner shop. It is kept for five days.",
    ),
    (
        "Your delivery",
        "We tried to deliver your parcel and nobody was at home. It is back at our depot.",
    ),
    ("Your order FB2210", "One of the books in your order is out of stock. We are sorry for this."),
    ("Your refund", "Your refund is on hold and we are looking at it with our bank."),
    ("Your tax documents", "Your tax documents for this year are in the portal."),
    ("A letter from the court", "There is a new letter for you in the case. It is in the portal."),
    (
        "New hours at the nursery school",
        "The nursery opens at nine from now on. Thank you for your trust.",
    ),
    ("Your lease", "The new lease is in the portal for you. The rent is the same as it was."),
    ("Your payslip and your new contract", "The new contract is with your payslip in the portal."),
    ("Your trip to Porto", "Your trip has a new gate and a new time. The details are in the app."),
    (
        "Your subscription",
        "Your subscription was renewed for $119.00. The new price is for all of the year.",
    ),
    (
        "Your booking on 1/4/2027",
        "Your booking is confirmed for 1/4/2027. We are happy to have you with us.",
    ),
    (
        "Your room is booked",
        "Your room is booked for Thursday at four. Thank you for being with us.",
    ),
    (
        "Your order is confirmed",
        "Thank you for your order. An adult has to be at home to take it from the driver.",
    ),
    (
        "Your order is confirmed",
        "Thank you for your order. We could only charge half of the total to your card.",
    ),
    (
        "Your order 4471",
        "Thank you for your order. We changed the lamp to a blue one because the red one is gone.",
    ),
    (
        "Your order 4471",
        "Thank you for your order. The total of $90 is taken from your account on the first of the month.",
    ),
    (
        "Your payment was received",
        "We received your payment of $40. There is $60 left to pay on this account.",
    ),
    (
        "Your payment was received",
        "We received your payment of $40. This was less than the amount on the invoice.",
    ),
    (
        "Your subscription",
        "Thank you for being with us. Your free trial is over in three days and we will charge $79 to your card.",
    ),
    (
        "Your subscription is confirmed",
        "Thank you. Your free trial turns into a paid plan on the 3rd.",
    ),
    ("Your package was delivered", "Your package was left with the neighbour at number 12."),
    (
        "Your package was delivered",
        "Your package was left outside as the code for the door did not work.",
    ),
    (
        "Your order was delivered",
        "It was not in one piece when it got to us so we are sending it back to the shop.",
    ),
    (
        "New sign-in to your account",
        "There was a new sign-in to your account from Lagos. Not you? Secure your account.",
    ),
    (
        "New sign-in to your account",
        "There was a new sign-in to your account from a city you have never been to. Lock your account in the app.",
    ),
    ("Your refund", "Your refund is less than you asked for. The rest is a fee for the box."),
    (
        "Your tickets",
        "Your tickets are here. The show has moved to the small hall in the other building.",
    ),
    ("Your trip", "Your trip is confirmed. The driver is at the north gate at 6 am."),
    (
        "Your weekly report",
        "This is your weekly report. The disk is 98% full and new files are not saved.",
    ),
    ("Backup finished with errors", "The backup finished and 14 of the files were not saved."),
    (
        "Weekly summary of your account",
        "Your card was used in three new places. The total was $2,410.",
    ),
    (
        "Your weekly digest from the club",
        "In this issue: the annual meeting is at the hall and your vote counts.",
    ),
    (
        "The weekly newsletter for parents",
        "In this issue: the trip has a cost of $15 for each child and we have to have the form by the 9th.",
    ),
    (
        "Newsletter of the housing association",
        "In this issue: the water is off from nine to four on the 5th.",
    ),
    (
        "Priya Raman commented on the plan",
        "Priya Raman wrote: Sam, can this go out today, I am waiting for your word.",
    ),
    (
        "Priya Raman commented on the plan",
        "Priya Raman wrote: @Sam send me the numbers for the last page.",
    ),
    (
        "Your order",
        "This is about your order. The factory has found a fault in the heater, so stop using it.",
    ),
    ("Product recall: your purchase", "The heater in your purchase has a fault. Do not use it."),
    ("Your purchase", "The seller of your purchase has written to you. It is in the app."),
    (
        "Your reservation",
        "Thank you for your reservation. We hold the table for ten minutes and the card is charged for no-shows.",
    ),
    (
        "Your payment",
        "Your payment of $900 to Dan Reed is on its way. It was set up from a phone in Oslo.",
    ),
    ("Your password was changed", "The password of your account was changed today."),
    (
        "Your order: action",
        "Thank you for your order. The seller has not got your phone number and the driver has to call you.",
    ),
    ("Your order is confirmed", "Thank you for your order. Signature on delivery."),
    ("Your order is confirmed", "Thank you for your order. Final payment: $400 on delivery."),
    ("Your order is confirmed", "Thank you for your order. Free returns within 30 days."),
    ("Your order is confirmed", "Thank you for your order. Cash only."),
    ("Your parcel is on its way", "Your parcel is on its way. Duty: $44, payable to the driver."),
    ("Your parcel has shipped", "Your parcel has shipped. Photo ID at the door."),
    ("Your payment was received", "We received your payment of $5. Remaining: $95."),
    ("Your payment was received", "Late fee: $25."),
    (
        "Your receipt from Streamly",
        "This is your receipt for this month. Next charge $99 in January.",
    ),
    ("Your tickets", "Row 4, seat 12. Doors 7 pm, show 8 pm."),
    ("Your flight tickets", "Porto 09:40 gate 12"),
    ("The daily digest", "Top stories: storm on the coast, schools empty, trains off."),
    ("Weekly digest: boil water", "In this issue: city pipes and what to know."),
    ("Winter sale: 20% off", "Your points are gone at the end of the month. 20% off for you."),
    (
        "Our newsletter",
        "In this issue: we are moving our data to a new home and your files go away in spring.",
    ),
    ("Our newsletter", "In this issue: new terms for all of our users from March on."),
    ("Your subscription has been paid", "Your subscription has been paid. Price from March: $219."),
    (
        "We have news for you",
        "This is about the thing you sent us last month. It is all in the portal.",
    ),
]
MAY_BE_SETTLED = [  # subject, text, how it was sent, shown as an update
    ("Your order FB2214 is confirmed", ORDER, "notice", True),
    (
        "Your order FB2215 is confirmed",
        f"{ORDER} If you have any questions, contact us.",
        "bulk",
        True,
    ),
    (
        "We received your order",
        "Thank you for your order. We will write again when it is on its way.",
        "notice",
        True,
    ),
    (
        "Your parcel has shipped",
        "Your parcel left our warehouse this morning. Please do not reply to this email.",
        "notice",
        True,
    ),
    (
        "Your parcel is out for delivery",
        "Your parcel is with the driver and will be with you today.",
        "notice",
        True,
    ),
    (
        "Delivered: your parcel SP448210",
        "Your parcel was left at the front door. Thank you for using Swiftparcel.",
        "notice",
        True,
    ),
    (
        "You paid Kettle & Crumb $4.85",
        "You paid $4.85 to Kettle & Crumb. The money left your account today.",
        "notice",
        True,
    ),
    (
        "Your payment was received",
        "We received your payment of $9.99 for this month. Thank you for being with us.",
        "notice",
        True,
    ),
    (
        "Your receipt from Streamly",
        "This is your receipt for this month. The total is $9.99 and it is paid.",
        "bulk",
        True,
    ),
    (
        "Your refund is on its way",
        "We sent your refund of $18.40 to the card you paid with.",
        "notice",
        True,
    ),
    (
        "Your trip receipt",
        "Thank you for riding with us. The total for this trip was $12.30.",
        "notice",
        True,
    ),
    (
        "New sign-in to your account",
        "There was a new sign-in to your account from a Mac in Porto. If this was you, there is nothing to do.",
        "notice",
        True,
    ),
    (
        "Nightly build finished",
        "The build finished in 12 minutes. All 418 of the tests passed.",
        "notice",
        True,
    ),
    ("Backup completed", "The backup of the shared drive is done.", "notice", True),
    (
        "The long read this week",
        "This week we follow a lighthouse keeper. It is a story of wind, salt and patience.",
        "bulk",
        False,
    ),
    (
        "Longread Weekly, issue 48",
        "In this issue we look at the sea and at the people who live by it.",
        "bulk",
        False,
    ),
    (
        "Winter sale: 30% off",
        "This is our winter sale with 30% off for all of our friends.",
        "bulk",
        False,
    ),
    (
        "Your daily digest",
        "These are the top stories of the day from the writers that you follow.",
        "bulk",
        False,
    ),
    (
        "Your verification code is 123456",
        "Your verification code is 123456. It is valid for 10 minutes. Do not share it with anyone.",
        "notice",
        False,
    ),
    (
        "Your sign-in code",
        "Your code is 839201 and it expires in 5 minutes. If you did not request this code, ignore this email.",
        "notice",
        False,
    ),
]


@pytest.mark.parametrize("headers", [{}, UNSUBSCRIBE], ids=["notice", "with unsubscribe"])
@pytest.mark.parametrize(("subject", "text"), MUST_REACH_THE_AI)
def test_no_email_that_may_matter_is_settled_by_a_rule(subject, text, headers):
    assert settled(_payload(f"Hello Sam,\n\n{text}\n\nExample", subject=subject, **headers)) is None


@pytest.mark.parametrize(("subject", "text", "sent", "shown"), MAY_BE_SETTLED)
def test_plainly_routine_email_does_not_need_the_ai(subject, text, sent, shown):
    headers = UNSUBSCRIBE if sent == "bulk" else {}
    found = settled(_payload(f"Hello Sam,\n\n{text}\n\nExample", subject=subject, **headers))
    assert found is not None and bool(found[0]) == shown


@pytest.mark.parametrize(
    "sender",
    [
        "Meadow Clinic <no-reply@meadow.example.com>",
        "Hill School <no-reply@hill.example.com>",
        "City Council <no-reply@city.example.com>",
        "Payroll <no-reply@work.example.com>",
        "Portal <no-reply@students.example.edu>",
    ],
)
def test_health_school_work_and_public_offices_always_go_to_the_ai(sender):
    order = _payload(f"Hello Sam,\n\n{ORDER}", subject="Your order is confirmed", sender=sender)
    assert settled(order) is None


def test_an_order_and_a_delivery_say_what_they_are_about():
    def topic(subject, sender="Shop <no-reply@shop.example.com>"):
        updates, _, _ = settled(_payload(f"Hello Sam,\n\n{ORDER}", subject=subject, sender=sender))
        return updates[0].get("topic")

    assert topic("Your order FB2214 is confirmed") == "order"
    assert topic("Your parcel has shipped") == "delivery"
    assert topic("You paid Kettle & Crumb $4.85") == "payment"
    assert topic("Nightly build finished") is None
