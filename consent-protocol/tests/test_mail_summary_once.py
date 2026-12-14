"""A summary says each thing once; a card title never carries a day word; a no-reply sender gets no draft."""

from hushh_mcp.services import mail_card_copy
from hushh_mcp.services.mail_summary_once import say_once


def test_a_bullet_that_restates_the_lead_is_dropped():
    text = (
        "Anoushka needs the invoice for October by Friday.\n"
        "- Blocker: needs the invoice for October\n"
        "- Next step: send the invoice by Friday"
    )
    assert say_once(text) == "Anoushka needs the invoice for October by Friday."


def test_a_bullet_that_adds_something_stays():
    text = (
        "Akshat sent the October timesheet and invoice.\n"
        "- The invoice total is Rs. 8,400\n"
        "- Payment is due 14 December"
    )
    out = say_once(text)
    assert out.splitlines()[0] == "Akshat sent the October timesheet and invoice."
    assert "- The invoice total is Rs. 8,400" in out
    assert "- Payment is due 14 December" in out


def test_a_summary_without_bullets_is_unchanged():
    assert say_once("Frieda asked for the signed form.") == "Frieda asked for the signed form."


def test_an_empty_summary_stays_empty():
    assert say_once("   ") == ""


def test_a_title_loses_its_day_word_and_keeps_its_meaning():
    assert (
        mail_card_copy.without_relative_day("Pay the Acme invoice tomorrow")
        == "Pay the Acme invoice"
    )
    assert mail_card_copy.without_relative_day("Reply to Dana by tomorrow") == "Reply to Dana"
    assert mail_card_copy.without_relative_day("Overdue") == ""


def test_no_reply_and_notification_senders_are_machines():
    for address in (
        "no-reply@x.com",
        "noreply@x.com",
        "donotreply@x.com",
        "notifications@github.com",
    ):
        assert mail_card_copy.is_automated_sender(address)
    for address in ("dana@x.com", "reply@x.com", "info@x.com", None, ""):
        assert not mail_card_copy.is_automated_sender(address)
