"""What an attention card says about itself is finished by code, from what the mail proves.

Synthetic mail and a stubbed model only. The cases are the ones a live UAT check on 2026-12-10 found:
a card with a title and no summary, an invoice whose amount the card dropped, a reason that said
"today" on the day after, a vague "pls create new salary" that hid that the mail names no amount or
date, one request shown a second time as a reminder a day early, and the same notice listed five times.
"""

from __future__ import annotations

from datetime import date, datetime, timezone
from types import SimpleNamespace

import pytest

from hushh_mcp.services import gmail_reply_source_service as reply_source
from hushh_mcp.services import mail_card_copy, mail_overview, mail_overview_brief, mail_repeats
from hushh_mcp.services.mail_overview_brief import build_packet, reset_brief_state, verify_items

OWNER = "owner"
ACCOUNT = "synthetic-account"
NOW = datetime(2026, 12, 10, 9, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _environment(monkeypatch):
    settings = SimpleNamespace(app_signing_key="mail-card-copy-test-signing-key")
    monkeypatch.setattr(mail_overview, "get_core_security_settings", lambda: settings)
    monkeypatch.setattr(reply_source, "get_core_security_settings", lambda: settings)
    reset_brief_state()
    yield
    reset_brief_state()


def _row(identity, *, text, name="Acme Billing", subject="Invoice", day=9, thread="th-1"):
    return {
        "message_id": identity,
        "thread_id": thread,
        "direction": "received",
        "from_name": name,
        "from_address": "billing@example.com",
        "to": "You",
        "subject": subject,
        "received_at": datetime(2026, 12, day, 10, tzinfo=timezone.utc).isoformat(),
        "unread": False,
        "text": text,
        "attachments": [],
    }


def _item(title, reason, quote, due=None, **over):
    item = {
        "kind": "reply",
        "thread": "t1",
        "title": title,
        "reason": reason,
        "context": None,
        "evidence": [{"ref": "m1", "quote": quote}],
        "due": due,
        "term": None,
        "draft": None,
        "status": "open",
        "resolution": None,
    }
    item.update(over)
    return item


def _verify(rows, attention, reminders=()):
    packet = build_packet(rows, now=NOW)
    raw = {"attention": list(attention), "updates": [], "reminders": list(reminders), "threads": []}
    return verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT)


# --- amounts, clipping and relative days -------------------------------------------


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Please pay Rs. 8,400 by 15 Dec.", ["Rs. 8,400"]),
        ("Your balance of $3311.98 is two months overdue.", ["$3311.98"]),
        ("Pay INR 4200 now, or 4,200 rupees later", ["INR 4200"]),
        ("Invoice INV-5521 is attached", []),
        ("Call me on 4200 or at 10", []),
        ("Pay Rs. 500 and then Rs. 750", ["Rs. 500", "Rs. 750"]),
    ],
)
def test_a_sum_of_money_is_only_what_is_written_as_money(text, expected):
    assert mail_card_copy.stated_amounts(text) == expected


def test_a_whole_message_names_one_amount_only_when_it_states_exactly_one():
    assert mail_card_copy.sole_amount("Pay Rs. 8,400 by 15 Dec") == "Rs. 8,400"
    assert mail_card_copy.sole_amount("Subtotal Rs. 700, total Rs. 826") is None
    assert mail_card_copy.sole_amount("Please pay the invoice") is None


@pytest.mark.parametrize(
    "text",
    [
        "Answer is needed by 9 December, which is today.",
        "This is overdue",
        "Due in 3 days",
        "It went out yesterday",
        "5 days late",
    ],
)
def test_a_day_relative_word_is_found(text):
    assert mail_card_copy.has_relative_day(text)


def test_a_stated_date_is_not_a_relative_day():
    assert not mail_card_copy.has_relative_day("Needed by 9 December. Asked on 2 December.")


def test_a_line_is_shortened_at_a_sentence_or_a_word_never_inside_one():
    text = "Maya asked for the signed NDA. She also needs the Birch workshop quote confirmed soon."
    assert mail_card_copy.clip_at_boundary(text, 40) == "Maya asked for the signed NDA."
    cut = mail_card_copy.clip_at_boundary("one two three four five six seven eight", 20)
    assert cut.endswith("…") and "thre…" not in cut and len(cut) <= 20
    assert mail_card_copy.clip_at_boundary("short", 20) == "short"


# --- the summary ------------------------------------------------------------------


def test_the_composed_summary_names_who_asked_the_amount_and_the_stated_day():
    line = mail_card_copy.compose_summary(
        person="Acme Billing", kind="reply", due_label="Due 15 December", amounts=["Rs. 8,400"]
    )
    assert line == "Asked by Acme Billing for Rs. 8,400, due 15 December."


def test_a_mail_with_no_amount_or_date_says_so_instead_of_hiding_it():
    line = mail_card_copy.compose_summary(person="Sharuk", kind="reply", due_label=None, amounts=[])
    assert line == "Asked by Sharuk, with no amount or date stated."


def test_a_promise_is_worded_as_a_promise():
    line = mail_card_copy.compose_summary(
        person="Maya Rao", kind="follow_up", due_label="Promised 21 November", amounts=[]
    )
    assert line.startswith("Promised by Maya Rao")


@pytest.mark.parametrize(
    ("summary", "finished"),
    [
        ("Acme Billing asks you to pay Rs. 8,400 by 15 December.", True),
        ("Asks you to pay by 15 December.", False),  # no amount
        ("Acme Billing asks you to pay Rs. 8,400.", False),  # no date
        ("Acme Billing asks you to pay Rs. 8,400 by 15 December, which is today.", False),
        ("Acme Billing asks you to pay Rs. 8,400 by 16 December.", False),  # another day
        ("Someone else asks Rs. 8,400 by 15 December.", False),  # not the sender
    ],
)
def test_a_summary_is_finished_only_when_it_carries_what_the_mail_states(summary, finished):
    assert (
        mail_card_copy.summary_is_finished(
            summary, person="Acme Billing", amounts=["Rs. 8,400"], due=date(2026, 12, 15)
        )
        is finished
    )


def test_a_mail_with_no_amount_needs_no_amount_in_the_summary():
    assert mail_card_copy.summary_is_finished(
        "Maya asks you to confirm the quote.", person="Maya Rao", amounts=[], due=None
    )


# --- through the verifier ---------------------------------------------------------


def test_an_invoice_card_carries_the_amount_the_title_and_quote_leave_out():
    rows = [
        _row(
            "g1",
            text="Hi, please pay invoice INV-TEST-101 by 15 Dec. The amount is Rs. 8,400. Thanks",
        )
    ]
    item = _item(
        "Pay invoice INV-TEST-101",
        "Acme Billing asked you to pay the invoice.",
        "please pay invoice INV-TEST-101 by 15 Dec",
        due={"date": "2026-12-15", "date_text": "15 Dec", "role": "due"},
    )
    [card] = _verify(rows, [item])["attention"]
    assert card["summary"] == "Asked by Acme Billing for Rs. 8,400, due 15 December."
    assert card["obligations"][0]["summary"] == card["summary"]


def test_the_models_own_finished_summary_is_kept():
    rows = [_row("g1", text="Please pay invoice INV-TEST-101 of Rs. 8,400 by 15 Dec. Thanks")]
    item = _item(
        "Pay invoice INV-TEST-101",
        "Acme Billing asked you to pay the invoice.",
        "Please pay invoice INV-TEST-101 of Rs. 8,400 by 15 Dec",
        due={"date": "2026-12-15", "date_text": "15 Dec", "role": "due"},
        summary="Acme Billing asks you to pay Rs. 8,400 by 15 December.",
    )
    checked = _verify(rows, [item])
    [card] = checked["attention"]
    assert card["summary"] == "Acme Billing asks you to pay Rs. 8,400 by 15 December."
    assert "summary_written_by_code" not in checked["repaired"]


def test_a_summary_with_a_figure_the_mail_never_states_is_replaced():
    rows = [_row("g1", text="Please pay invoice INV-TEST-101 of Rs. 8,400 by 15 Dec. Thanks")]
    item = _item(
        "Pay invoice INV-TEST-101",
        "Acme Billing asked you to pay the invoice.",
        "Please pay invoice INV-TEST-101 of Rs. 8,400 by 15 Dec",
        due={"date": "2026-12-15", "date_text": "15 Dec", "role": "due"},
        summary="Acme Billing asks you to pay Rs. 9,900 by 15 December.",
    )
    checked = _verify(rows, [item])
    [card] = checked["attention"]
    assert "9,900" not in card["summary"] and "8,400" in card["summary"]
    assert checked["repaired"]["summary_written_by_code"] == 1


def test_a_task_without_a_deadline_keeps_the_ask():
    rows = [
        _row(
            "g1",
            name="Sharuk",
            subject="Regarding salary",
            text="pls create new salary as soon as possible, its urgent",
            day=6,
        )
    ]
    item = _item(
        "Create new salary",
        "Sharuk asked for this as soon as possible.",
        "pls create new salary as soon as possible",
    )
    [card] = _verify(rows, [item])["attention"]
    assert card["summary"] == "Sharuk asks you to create new salary."


def test_a_reason_that_says_today_is_replaced_by_one_that_states_its_dates():
    rows = [_row("g1", text="Please confirm the Atlas demo time, answer by 9 Dec.", day=3)]
    item = _item(
        "Confirm Atlas demo time",
        "Answer is needed by 9 December, which is today.",
        "Please confirm the Atlas demo time, answer by 9 Dec",
        due={"date": "2026-12-09", "date_text": "9 Dec", "role": "needed_by"},
    )
    checked = _verify(rows, [item])
    [card] = checked["attention"]
    assert not mail_card_copy.has_relative_day(card["reason"])
    assert card["reason"] == "Acme Billing asked you this on 3 December. Needed by 9 December."
    assert checked["repaired"]["reason_had_relative_day"] == 1


def test_a_cards_summary_has_who_asked_in_the_owners_own_role():
    rows = [_row("g1", text="Please confirm the quote.", day=9)]
    item = _item(
        "Confirm the quote", "Acme Billing asked for the quote.", "Please confirm the quote"
    )
    [card] = _verify(rows, [item])["attention"]
    assert "asked_role" in card


def test_the_second_request_of_a_conversation_is_not_also_a_reminder_a_day_early():
    rows = [
        _row(
            "g1",
            name="Maya Rao",
            text="Send the vendor report by 11 Dec. Also the budget deck for the board meeting on 14 Dec.",
            subject="Q4",
        )
    ]
    vendor = _item(
        "Send the vendor report",
        "Maya Rao asked for the report.",
        "Send the vendor report by 11 Dec",
        due={"date": "2026-12-11", "date_text": "11 Dec", "role": "needed_by"},
    )
    deck = _item(
        "Send the budget deck",
        "Maya Rao asked for the deck.",
        "the budget deck for the board meeting on 14 Dec",
        due={"date": "2026-12-14", "date_text": "14 Dec", "role": "needed_by"},
    )
    reminder = {
        "kind": "deadline",
        "thread": "t1",
        "title": "Board meeting",
        "reason": "The board meeting is on 14 Dec.",
        "evidence": [{"ref": "m1", "quote": "the budget deck for the board meeting on 14 Dec"}],
        "date": "2026-12-14",
        "date_text": "14 Dec",
    }
    checked = _verify(rows, [vendor, deck], [reminder])
    [card] = checked["attention"]
    assert [o["due"]["date"] for o in card["obligations"]] == ["2026-12-11", "2026-12-14"]
    assert checked["reminders"] == []
    assert checked["rejected"]["reminder_is_open_request"] == 1


# --- saved findings, finished when shown -------------------------------------------


def test_a_saved_card_without_a_summary_gets_one_when_it_is_shown():
    saved = {
        "kind": "reply",
        "person": "Cedar Supplies",
        "title": "Pay invoice INV-5521",
        "reason": "Cedar asked you to pay, due today.",
        "due": {"date": "2026-12-15", "label": "Due 15 December"},
        "term": None,
        "evidence": [{"quote": "Please pay Rs. 4,200 for INV-5521 by 15 Dec", "on": "2026-12-08"}],
        "obligations": [
            {
                "kind": "reply",
                "title": "Pay invoice INV-5521",
                "reason": "Cedar asked you to pay.",
                "due": {"date": "2026-12-15", "label": "Due 15 December"},
                "evidence": [
                    {"quote": "Please pay Rs. 4,200 for INV-5521 by 15 Dec", "on": "2026-12-08"}
                ],
            }
        ],
    }
    shown = mail_card_copy.finish_card(saved)
    assert shown["summary"] == "Asked by Cedar Supplies for Rs. 4,200, due 15 December."
    assert shown["reason"] == "Cedar Supplies asked you this on 8 December. Due 15 December."
    assert shown["obligations"][0]["summary"] == shown["summary"]
    assert "summary" not in saved  # what was saved is never rewritten


def test_a_saved_summary_is_kept():
    saved = {"person": "A", "summary": "Kept as written.", "reason": "x", "evidence": []}
    assert mail_card_copy.finish_card(saved)["summary"] == "Kept as written."


# --- the same notice, listed again -------------------------------------------------


def _update(
    identity, on, *, title="Google Account access granted", line="Access was granted to One."
):
    return {
        "id": identity,
        "title": title,
        "line": line,
        "person": "Google",
        "on": on,
        "priority": {"level": "routine", "why": None},
    }


def test_a_notice_that_came_five_times_is_one_row_with_how_many():
    updates = [_update(f"upd_{n}", f"2026-12-0{n}") for n in range(1, 6)]
    [row] = mail_repeats.merge_update_repeats(updates)
    assert row["repeat_count"] == 5
    assert row["id"] == "upd_1"  # what the owner did to the oldest still holds
    assert row["on"] == "2026-12-05"  # the newest message


def test_updates_whose_words_differ_stay_separate_rows():
    updates = [
        _update("a", "2026-12-01"),
        _update("b", "2026-12-02", line="Access was removed from One."),
        _update("c", "2026-12-03", title="Security alert"),
    ]
    assert mail_repeats.merge_update_repeats(updates) == updates


def test_adding_the_summary_field_does_not_send_saved_conversations_back_to_the_model(monkeypatch):
    from hushh_mcp.agents.email.runtime import EMAIL_OVERVIEW_BRIEF_SCHEMA as schema
    from hushh_mcp.services import pod_mail_sync_state

    item = schema["properties"]["attention"]["items"]
    before = pod_mail_sync_state.fingerprint("model")
    monkeypatch.setitem(item["properties"], "summary", {"type": "STRING", "description": "changed"})
    assert pod_mail_sync_state.fingerprint("model") == before
    # Any other change to what the model is asked for still invalidates what was saved.
    monkeypatch.setitem(item["properties"], "title", {"type": "STRING", "description": "changed"})
    assert pod_mail_sync_state.fingerprint("model") != before


# --- an amount only when the mail names exactly one, a line that is a whole sentence -------------------


def test_a_mail_that_names_two_amounts_states_neither_in_any_line_of_the_card():
    rows = [
        _row(
            "g1",
            text="Please pay the balance. The original quote was Rs. 5,000 but the final invoice is "
            "Rs. 5,750. Pay by 16 December 2026.",
        )
    ]
    item = _item(
        "Pay the Rs. 5,750 balance",
        "Acme Billing asks you to pay the final invoice of Rs. 5,750.",
        "The original quote was Rs. 5,000 but the final invoice is Rs. 5,750",
        due={"date": "2026-12-16", "date_text": "16 December 2026", "role": "due"},
        summary="Acme Billing asks you to pay Rs. 5,750 by 16 December.",
    )
    checked = _verify(rows, [item])
    [card] = checked["attention"]
    shown = " ".join([card["title"], card["summary"], card["reason"]])
    assert not mail_card_copy.has_amount(shown) and "5,750" not in shown and "5,000" not in shown
    assert card["title"] == "Pay the balance"
    assert card["summary"] == "Asked by Acme Billing, due 16 December."


def test_a_mail_that_names_one_amount_still_shows_it():
    assert mail_card_copy.stated_amounts("Pay Rs. 8,400 by 15 Dec", limit=99) == ["Rs. 8,400"]
    assert mail_card_copy.without_amount("Pay Rs. 5,750 balance") == "Pay balance"
    assert mail_card_copy.without_amount("Rs. 5,000") == ""


@pytest.mark.parametrize(
    "summary",
    [
        "Acme Billing asks you to pay Rs. 8,400 by",  # cut off by the model
        "Acme Billing asks you to pay Rs. 8,400 by 15 December",  # no full stop
    ],
)
def test_a_line_the_model_left_unfinished_is_not_a_finished_summary(summary):
    assert not mail_card_copy.summary_is_finished(
        summary, person="Acme Billing", amounts=["Rs. 8,400"], due=date(2026, 12, 15)
    )


def test_a_notice_from_a_no_reply_address_is_never_a_request_for_a_reply():
    rows = [
        {
            **_row("g1", text="Please complete your KYC by 20 December 2026 in your app."),
            "from_address": "no-reply@bank.example",
            "from_name": "Bank",
        }
    ]
    item = _item(
        "Complete KYC",
        "Bank asks you to complete your KYC.",
        "Please complete your KYC by 20 December 2026",
    )
    checked = _verify(rows, [item])
    assert checked["attention"] == [] and checked["rejected"] == {"role_asker_is_automated": 1}
    assert "role_asker_is_automated" in mail_overview_brief.CORRECTION_TEXT


# --- a card with several requests says all of them; a person is named the way the owner knows them ----------

TWO_ASKS = "Hi, please send the vendor report by 11 Dec and the budget deck by 14 Dec."


def _two_requests(rows_text=TWO_ASKS):
    rows = [_row("m1", text=rows_text, name="Priya", subject="Vendor report and budget deck")]
    first = _item(
        "Send the vendor report",
        "Priya needs the report.",
        "please send the vendor report by 11 Dec",
        due={"date": "2026-12-11", "date_text": "11 Dec", "role": "needed_by"},
    )
    second = _item(
        "Send the budget deck",
        "Priya needs the deck.",
        "the budget deck by 14 Dec",
        due={"date": "2026-12-14", "date_text": "14 Dec", "role": "needed_by"},
    )
    return _verify(rows, [first, second])


def test_a_card_with_two_requests_names_both_in_its_title_and_its_summary_from_the_rows_it_lists():
    (card,) = _two_requests()["attention"]
    shown = mail_card_copy.finish_card(card, today=date(2026, 12, 10))
    assert [row["title"] for row in shown["obligations"]] == [
        "Send the vendor report",
        "Send the budget deck",
    ]
    assert shown["title"] == "Send vendor report and budget deck"
    assert "vendor report" in shown["summary"] and "budget deck" in shown["summary"]
    assert "11 December" in shown["summary"] and "14 December" in shown["summary"]
    assert not mail_card_copy.has_amount(shown["title"] + shown["summary"])
    assert not mail_card_copy.has_relative_day(shown["title"])


def test_a_date_that_has_passed_is_overdue_as_of_the_day_the_card_is_read_not_the_day_it_was_written():
    (card,) = _two_requests()["attention"]
    early = mail_card_copy.finish_card(card, today=date(2026, 12, 10))["summary"]
    late = mail_card_copy.finish_card(card, today=date(2026, 12, 12))["summary"]
    assert "overdue" not in early
    assert "(due 11 December, overdue)" in late and "by 14 December" in late
    assert "overdue" not in mail_card_copy.finish_card(card, today=date(2026, 12, 12))["title"]
    # Read two days later again: the 14th is now overdue as well. Nothing stored was rewritten.
    later = mail_card_copy.finish_card(card, today=date(2026, 12, 15))["summary"]
    assert later.count("overdue") == 2


def test_a_card_with_one_open_request_keeps_the_words_it_was_given():
    rows = [
        _row("m1", text="Please pay invoice INV-9 for Rs. 8,400 by 15 Dec.", name="Acme Billing")
    ]
    item = _item(
        "Pay the invoice",
        "Acme needs payment.",
        "Please pay invoice INV-9 for Rs. 8,400 by 15 Dec.",
        due={"date": "2026-12-15", "date_text": "15 Dec", "role": "needed_by"},
    )
    (card,) = _verify(rows, [item])["attention"]
    assert mail_card_copy.finish_card(card, today=date(2026, 12, 12))["title"] == "Pay the invoice"


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Confirm meeting with Dr. Meera Nair", "Confirm meeting with Meera"),
        ("Prof. Arjun Mehta asks you to confirm", "Arjun asks you to confirm"),
        ("Mrs Rao Iyer sent it", "Rao sent it"),
        ("Hi Mr Singh", "Hi Mr Singh"),  # a surname alone: the title is what makes it polite
        ("Please don't miss the call", "Please don't miss the call"),
        ("Ask Sir Home to wait", "Ask Sir Home to wait"),
    ],
)
def test_a_title_before_a_name_is_dropped_and_ordinary_words_are_left_alone(text, expected):
    assert mail_card_copy.without_honorific(text) == expected


def test_a_title_the_model_wrote_with_an_honorific_is_shown_with_the_first_name_only():
    rows = [
        _row(
            "m1",
            text="Could you confirm our meeting on 14 Dec at 10:00? Regards, Dr. Meera Nair",
            name="Dr. Meera Nair",
        )
    ]
    item = _item(
        "Confirm meeting with Dr. Meera Nair on 14 Dec",
        "Dr. Meera Nair asks you to confirm.",
        "Could you confirm our meeting on 14 Dec at 10:00?",
        due={"date": "2026-12-14", "date_text": "14 Dec", "role": "needed_by"},
    )
    (card,) = _verify(rows, [item])["attention"]
    assert card["title"] == "Confirm meeting with Meera on 14 Dec"
    assert "Dr." not in card["reason"] and "Dr." not in card["summary"]


def test_joined_titles_drop_their_dates_before_they_are_cut():
    joined = mail_card_copy.join_titles(
        ["Send Atlas demo slides by 16 Dec", "Reschedule missed Atlas demo"]
    )
    assert joined == "Send Atlas demo slides and reschedule missed Atlas demo"
    assert len(joined) <= 60


def test_a_card_saved_with_a_title_before_a_name_is_shown_without_it():
    saved = {
        "title": "Confirm meeting with Dr. Meera Nair on 14 Dec",
        "reason": "Dr. Meera Nair asks you to confirm.",
        "summary": "Prof. Arjun Mehta asks you to confirm the workshop on 20 Dec.",
        "person": "Dr. Meera Nair",
        "obligations": [{"title": "Reply to Prof. Arjun Mehta", "status": "open"}],
    }
    shown = mail_card_copy.finish_card(saved)
    assert shown["title"] == "Confirm meeting with Meera on 14 Dec"
    assert shown["reason"] == "Meera asks you to confirm."
    assert shown["summary"] == "Arjun asks you to confirm the workshop on 20 Dec."
    assert shown["obligations"][0]["title"] == "Reply to Arjun"
    assert saved["title"].startswith(
        "Confirm meeting with Dr."
    )  # what was saved is never rewritten


def test_signed_requester_survives_a_short_quote_and_multi_task_finishing():
    text = "Please file the minutes and send the agenda. Regards, Noor"
    rows = [_row("n", name="relay@example.com", text=text)]
    items = [
        _item(
            title,
            "Noor asks for this.",
            "Please file the minutes and send the agenda",
            requester="Noor",
            summary="Noor asks you to file the minutes and send the agenda.",
        )
        for title in ("File the minutes", "Send the agenda")
    ]
    [card] = _verify(rows, items)["attention"]
    assert card["summary"].startswith("Noor asks")
    assert card["person"] == "relay@example.com"
    complete = mail_card_copy.finish_card(card, today=NOW.date())
    assert complete["summary"] == "Noor asks you to file the minutes and send the agenda."
    for item in items:
        item.update(
            reason="Please handle this.",
            requester="Invented",
            summary="Invented asks you to send the agenda.",
        )
    [card] = _verify(rows, items)["attention"]
    assert "Invented" not in mail_card_copy.finish_card(card, today=NOW.date())["summary"]


def test_flexible_meeting_and_documents_keep_their_separate_verified_types():
    invite = "Could we meet Wednesday or Thursday?"
    files = "Please send the application documents beforehand."
    rows = [_row("asks", text=f"{invite} {files}", name="Alex", subject="Application")]
    items = [
        _item("Arrange a call", "Alex asks to meet.", invite, request_type="meeting_request"),
        _item(
            "Send documents",
            "Alex needs the documents.",
            files,
            request_type="document_or_information",
        ),
    ]
    [card] = _verify(rows, items)["attention"]
    assert {ask["request_type"] for ask in card["obligations"]} == {
        "meeting_request",
        "document_or_information",
    }
    assert all(ask["due"] is None for ask in card["obligations"])


def test_grounded_delegated_meeting_does_not_offer_owner_availability():
    text = "Please ask Sam for times for my missed intake call. Thanks, Jo"
    item = _item(
        "Ask Sam for times for Jo",
        "Jo asks you to ask Sam for times.",
        text,
        requester="Jo",
        delegated_event="intake call",
        reschedule_missed=True,
    )
    rows = [_row("intake", text=text)]
    [card] = _verify(rows, [item])["attention"]
    assert card["title"] == "Ask Sam for times for Jo (missed intake call)"
    assert not card["obligations"][0].get("reschedule_missed")
    item.update(delegated_event="made up")
    [card] = _verify(rows, [item])["attention"]
    assert "made up" not in card["title"]
    assert card["obligations"][0]["reschedule_missed"]


def test_keep_missed_time_when_combined_sentences_exceed_limit():
    card = {
        "person": "Nia",
        "obligations": [
            {
                "title": "Reschedule walkthrough",
                "summary": "Nia missed the building walkthrough on 8 Dec at 14:00 and asks you to propose a new time.",
                "reschedule_missed": True,
            },
            {"title": "Send the revised floor maps", "due": {"date": "2026-12-16"}},
        ],
    }
    result = mail_card_copy.finish_card(card, today=NOW.date())["summary"]
    assert "8 Dec at 14:00" in result and "16 December" in result and len(result) <= 140


@pytest.mark.parametrize("suffix", ["'s", "’s"])
def test_signed_name_possessive_must_still_be_grounded(suffix):
    text = "Ina missed my intake call. Please ask Sam for times. Thanks, Jo"
    item = _item(
        "Ask Sam for new times",
        "Jo asks you to ask Sam for times.",
        text,
        requester="Jo",
        delegated_event="intake call",
        summary=f"Jo asks Sam for times after Ina missed Jo{suffix} intake call.",
    )
    rows = [_row("intake", text=text)]
    [card] = _verify(rows, [item])["attention"]
    assert card["summary"] == item["summary"]
    item["summary"] = item["summary"].replace("Jo" + suffix, "Dana" + suffix)
    [card] = _verify(rows, [item])["attention"]
    assert card["summary"] == item["reason"]


@pytest.mark.parametrize("link", ["with", "to"])
def test_long_title_shares_only_the_same_participant_and_keeps_both_rows(link):
    tasks = [
        {"title": f"Propose new walkthrough time {link} Nia", "reschedule_missed": True},
        {"title": "Send the floor maps to Nia"},
    ]
    result = mail_card_copy.finish_card({"obligations": tasks})
    assert result["title"] == f"Propose new walkthrough time {link} Nia and send floor maps"
    assert result["obligations"][1]["title"] == tasks[1]["title"]
    tasks[1]["title"] = "Send the floor maps to Uma"
    assert mail_card_copy.finish_card({"obligations": tasks})["title"].endswith("1 more")


def test_a_reason_never_opens_with_an_email_address():
    """Chat hides addresses, so this read "an email address asked you this"."""
    sender = "billing@example.test"
    told = "The sender asked you this on 17 December."
    asked = date(2026, 12, 17)
    assert (
        mail_card_copy.compose_reason(person=sender, kind="reply", asked_on=asked, due_label=None)
        == told
    )
    saved = {
        "person": sender,
        "kind": "reply",
        "summary": "Kept as written.",
        "reason": f"{sender} asked you this on 17 December.",
        "evidence": [{"on": "2026-12-17"}],
    }
    assert mail_card_copy.finish_card(saved)["reason"] == told


@pytest.mark.parametrize(
    ("person", "reason", "shown"),
    [
        ("Sam @ Notion", "Sam @ Notion asked you to sign.", "Sam @ Notion asked you to sign."),
        ("bill@example.com", "bill@example.com asked you to pay.", "The sender asked you to pay."),
    ],
)
def test_only_an_address_is_replaced_and_the_rest_of_the_reason_stays(person, reason, shown):
    row = {"kind": "task", "title": "Pay", "reason": reason, "evidence": [{"on": "2026-12-17"}]}
    assert mail_card_copy._finish_one(row, person=person)["reason"] == shown
