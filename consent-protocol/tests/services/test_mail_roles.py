"""Who is who in a message is read from its headers by code, and an item that contradicts it is dropped.

The model is told each message's sender, who it went to, who was copied and the owner's own part
(`owner_is`). Code then checks the three things a reader would notice at once: an asker or promiser is
never the owner, a promise made in a message that only copied the owner was not made to the owner, and
a reason names only the people, dates and numbers its own quotes carry. Where the headers do not say,
nothing is guessed and nothing is dropped.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import httpx
import pytest

from hushh_mcp.services.mail_overview import OverviewMailReader
from hushh_mcp.services.mail_overview_brief import (
    CORRECTION_TEXT,
    build_packet,
    model_prompt,
    verify_brief,
)
from tests.services.test_gmail_metadata_reader import _Gmail, _response
from tests.services.test_mail_next_intelligence import _b64
from tests.services.test_mail_overview_brief import ACCOUNT, NOW, OWNER, _follow_up, _raw, _row

pytestmark = pytest.mark.asyncio

PROMISE = "I will send the final brand assets by 21 Nov"


def _verify(rows, *items):
    packet = build_packet(rows, now=NOW)
    wired = [
        {
            **item,
            "thread": packet.messages[0].thread,
            "evidence": [{"ref": "m1", "quote": item["quote"]}],
        }
        for item in items
    ]
    for item in wired:
        item.pop("quote")
    return verify_brief(_raw(wired), packet, owner_user_id=OWNER, account=ACCOUNT)


def _item(kind="follow_up", quote=PROMISE, **over):
    return {**_follow_up(), "kind": kind, "quote": quote, **over}


# --- the headers, as the reader derives them ------------------------------------------


def _mail(*, to, cc=None, sender="Priya <priya@example.com>", labels=("INBOX",)):
    headers = [
        {"name": "Subject", "value": "Brand assets"},
        {"name": "From", "value": sender},
        {"name": "To", "value": to},
        *([{"name": "Cc", "value": cc}] if cc else []),
    ]
    stamp = str(int(datetime(2026, 11, 3, 10, tzinfo=timezone.utc).timestamp() * 1000))
    message = {
        "id": "r1",
        "threadId": "tR",
        "internalDate": stamp,
        "labelIds": list(labels),
        "payload": {
            "mimeType": "text/plain",
            "body": {"data": _b64("Please confirm the brand assets.")},
            "headers": headers,
        },
    }
    return lambda request: _response(message)


async def _row_of(handler):
    reader = OverviewMailReader(
        gmail=_Gmail(),
        user_id="owner",
        require_access=AsyncMock(),
        transport=httpx.MockTransport(handler),
    )
    [row] = await reader._session(
        lambda client, token: reader._brief_rows(client, token, ["r1"]), reads_bodies=True
    )
    return row


async def test_the_owner_is_a_direct_recipient_when_they_are_on_the_to_line():
    row = await _row_of(_mail(to="Owner <owner@example.com>, Sam <sam@example.com>"))
    packet = build_packet([row], now=NOW)
    assert (row["audience"], row["sender_is_owner"], row["cc"]) == ("direct", False, None)
    assert packet.messages[0].owner_role == "direct"


async def test_the_owner_who_is_only_copied_is_cc_only_and_the_copied_names_reach_the_model():
    row = await _row_of(
        _mail(to="Sam <sam@example.com>", cc="Owner <owner@example.com>, Lee <lee@example.com>")
    )
    packet = build_packet([row], now=NOW)
    shown = json.loads(model_prompt(packet))["messages"][0]
    assert packet.messages[0].owner_role == "cc_only"
    assert shown["owner_is"] == "cc_only" and shown["cc"] == "Owner (+1 more)"


async def test_a_message_from_the_owners_own_address_is_the_owners_even_when_gmail_called_it_received():
    row = await _row_of(_mail(to="Sam <sam@example.com>", sender="Owner <Owner@Example.com>"))
    packet = build_packet([row], now=NOW)
    shown = json.loads(model_prompt(packet))["messages"][0]
    assert row["sender_is_owner"] is True and row["direction"] == "received"
    assert packet.messages[0].owner_role == "sender"
    assert shown["from"] == "owner" and shown["owner_is"] == "sender"


async def test_a_message_the_owner_is_on_neither_line_of_has_no_role_and_none_is_guessed():
    row = await _row_of(_mail(to="Sam <sam@example.com>"))
    packet = build_packet([row], now=NOW)
    shown = json.loads(model_prompt(packet))["messages"][0]
    assert row["audience"] is None
    assert packet.messages[0].owner_role is None and "owner_is" not in shown


async def test_the_prompt_tells_the_model_the_roles_are_not_to_be_contradicted():
    note = json.loads(model_prompt(build_packet([_row("g1")], now=NOW)))["note"]
    assert "owner_is" in note and "never to be contradicted" in note


# --- what code drops -------------------------------------------------------------------


def _owned(**over):
    return {**_row("g1", text=PROMISE + "."), **over}


@pytest.mark.parametrize("kind", ["follow_up", "reply"])
async def test_a_request_or_promise_from_the_owners_own_address_is_dropped(kind):
    result = _verify([_owned(sender_is_owner=True)], _item(kind))
    assert result["attention"] == [] and result["rejected"] == {"role_asker_is_owner": 1}


async def test_a_promise_made_in_a_message_that_only_copied_the_owner_is_dropped():
    result = _verify([_owned(audience="copied")], _item("follow_up"))
    assert result["attention"] == [] and result["rejected"] == {"role_promise_not_to_owner": 1}


@pytest.mark.parametrize("audience", ["direct", None])
async def test_a_promise_to_the_owner_or_with_no_stated_role_is_kept(audience):
    result = _verify([_owned(audience=audience)], _item("follow_up"))
    assert [item["title"] for item in result["attention"]] == ["Get the final brand assets"]
    assert result["rejected"] == {}


async def test_a_request_to_other_people_that_copied_the_owner_is_not_dropped_for_that_alone():
    # Being copied lowers how much a request matters; it is never proof the request is not the owner's.
    result = _verify(
        [_owned(audience="copied", text="Owner, please send the brand assets by 21 Nov.")],
        _item("reply", quote="please send the brand assets by 21 Nov"),
    )
    assert len(result["attention"]) == 1


# --- numbers, dates and people in a reason ----------------------------------------------


def _reason(
    reason,
    *,
    text="I will send the final brand assets by 21 Nov. Invoice 4471 is attached.",
    quote=PROMISE,
    **row,
):
    return _verify([_row("g1", text=text, **row)], _item(reason=reason, quote=quote))


@pytest.mark.parametrize(
    "reason",
    [
        "Maya said she would send them by 21 Nov and nothing has arrived.",
        "She promised them by 21 November.",
        "They promised them and nothing has arrived.",
    ],
)
async def test_a_reason_whose_names_dates_and_numbers_are_in_the_quote_or_the_people_is_kept(
    reason,
):
    assert len(_reason(reason)["attention"]) == 1


@pytest.mark.parametrize(
    ("reason", "code"),
    [
        (
            "Maya said she would send them 3 days ago and nothing has arrived.",
            "number_not_in_quote",
        ),
        ("Maya promised them by 21 Nov for 4471 pounds.", "number_not_in_quote"),
        ("Maya promised them by 14 Dec and nothing has arrived.", "number_not_in_quote"),
        ("Maya promised them for Friday and nothing has arrived.", "reason_not_in_quote"),
        ("Dana said she would send them by 21 Nov.", "reason_not_in_quote"),
        ("Maya promised them and Dana is waiting too.", "reason_not_in_quote"),
    ],
)
async def test_a_reason_naming_what_the_mail_does_not_is_dropped_and_says_why(reason, code):
    result = _reason(reason)
    assert result["attention"] == [] and result["rejected"] == {code: 1}
    assert code in CORRECTION_TEXT


async def test_a_name_in_the_recipient_or_copied_labels_counts_as_in_the_mail():
    packet = build_packet(
        [{**_row("g1", text=PROMISE + "."), "to": "Dana Cole", "cc": "Pat Lee"}], now=NOW
    )
    item = {
        **_follow_up(reason="Dana and Pat were both told they would have them by 21 Nov."),
        "thread": "t1",
    }
    result = verify_brief(_raw([item]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert len(result["attention"]) == 1


@pytest.mark.parametrize(
    "reason",
    [
        "Promised by 21 Nov. Nothing has arrived since.",
        "Invoice is attached and nothing has arrived.",
        "They said it would come by 21 Nov.",
        "Reply needed by 21 Nov.",
    ],
)
async def test_the_first_word_of_a_sentence_is_read_as_a_name_only_when_a_verb_only_people_do_follows(
    reason,
):
    assert len(_reason(reason)["attention"]) == 1


async def test_a_number_in_the_title_must_be_in_the_quote_too():
    result = _verify(
        [_row("g1", text=PROMISE + ".")],
        _item(title="Get the 12 final brand assets", reason="They promised them."),
    )
    assert result["rejected"] == {"number_not_in_quote": 1}


async def test_the_three_new_reasons_each_have_a_plain_correction_for_the_one_repeat():
    for code in ("role_asker_is_owner", "role_promise_not_to_owner", "reason_not_in_quote"):
        assert CORRECTION_TEXT[code]


# --- ten hand-written threads ------------------------------------------------------------
# Written to look like real mail, not taken from any mailbox: no live mailbox was read for these.
# Each states what a careful reader would decide and what code now decides.

_THREADS = [
    # (what it is, message row, item, outcome)
    (
        "a direct request with a weekday",
        dict(name="Priya Nair", text="Can you send the signed NDA by Friday?", audience="direct"),
        dict(
            kind="reply",
            quote="send the signed NDA by Friday",
            title="Send the signed NDA",
            reason="Priya wants the signed NDA by Friday.",
        ),
        None,
    ),
    (
        "a vendor promise made to someone else that only copied the owner",
        dict(
            name="Acme Orders", text="We will ship the order to Alex on 12 Dec.", audience="copied"
        ),
        dict(
            kind="follow_up",
            quote="We will ship the order to Alex on 12 Dec",
            title="Order shipping",
            reason="Acme said it would ship on 12 Dec.",
        ),
        "role_promise_not_to_owner",
    ),
    (
        "a note the owner sent from another address of their own",
        dict(
            name="Owner",
            address="owner@example.com",
            text="Please remind me to send the report.",
            sender_is_owner=True,
        ),
        dict(
            kind="reply",
            quote="remind me to send the report",
            title="Send the report",
            reason="You asked to be reminded.",
        ),
        "role_asker_is_owner",
    ),
    (
        "an invoice, every figure in the quote",
        dict(name="Accounts", text="Invoice 4471 for 1,200 is due 30 Nov.", audience="direct"),
        dict(
            kind="reply",
            quote="Invoice 4471 for 1,200 is due 30 Nov",
            title="Pay invoice 4471",
            reason="Invoice 4471 is due 30 Nov.",
        ),
        None,
    ),
    (
        "an invoice whose reason counts days the mail never states",
        dict(name="Accounts", text="Invoice 4471 for 1,200 is due 30 Nov.", audience="direct"),
        dict(
            kind="reply",
            quote="Invoice 4471 for 1,200 is due 30 Nov",
            title="Pay invoice 4471",
            reason="Invoice 4471 is overdue by 9 days.",
        ),
        "number_not_in_quote",
    ),
    (
        "a landlord named in the sender's own label",
        dict(name="Marcus Hale", text="Please sign the renewal by 1 Dec.", audience="direct"),
        dict(
            kind="reply",
            quote="sign the renewal by 1 Dec",
            title="Sign the renewal",
            reason="Your landlord Marcus wants it by 1 Dec.",
        ),
        None,
    ),
    (
        "the same reason from a sender who is not Marcus",
        dict(name="Property Office", text="Please sign the renewal by 1 Dec.", audience="direct"),
        dict(
            kind="reply",
            quote="sign the renewal by 1 Dec",
            title="Sign the renewal",
            reason="Your landlord Marcus wants it by 1 Dec.",
        ),
        "reason_not_in_quote",
    ),
    (
        "a recruiter's two days, both in the quote",
        dict(name="Sam Cole", text="Could we talk Tuesday or Wednesday?", audience="direct"),
        dict(
            kind="reply",
            quote="talk Tuesday or Wednesday",
            title="Pick a time to talk",
            reason="Sam suggested Tuesday or Wednesday.",
        ),
        None,
    ),
    (
        "a recruiter's reason that moves the day",
        dict(name="Sam Cole", text="Could we talk Tuesday or Wednesday?", audience="direct"),
        dict(
            kind="reply",
            quote="talk Tuesday or Wednesday",
            title="Pick a time to talk",
            reason="Sam suggested Thursday.",
        ),
        "reason_not_in_quote",
    ),
    (
        "a flight code and date, all in the quote",
        dict(
            name="BA Online",
            text="Your flight BA117 departs 14 Dec. Please check in online.",
            audience="direct",
        ),
        dict(
            kind="reply",
            quote="flight BA117 departs 14 Dec",
            title="Check in for BA117",
            reason="BA117 departs 14 Dec.",
        ),
        None,
    ),
    (
        "a promise made to the owner by a colleague",
        dict(
            name="Sam Cole",
            text="I'll get back to you next week with the numbers.",
            audience="direct",
        ),
        dict(
            kind="follow_up",
            quote="get back to you next week with the numbers",
            title="Numbers from Sam",
            reason="Sam said he would get back next week.",
        ),
        None,
    ),
]


@pytest.mark.parametrize(("what", "row", "item", "outcome"), _THREADS, ids=[t[0] for t in _THREADS])
async def test_ten_hand_written_threads_are_decided_as_a_careful_reader_would(
    what, row, item, outcome
):
    fields = {k: row.pop(k) for k in ("audience", "sender_is_owner") if k in row}
    result = _verify([{**_row("g1", **row), **fields}], {**_follow_up(due=None), **item})
    if outcome is None:
        assert len(result["attention"]) == 1 and result["rejected"] == {}, what
    else:
        assert result["attention"] == [] and result["rejected"] == {outcome: 1}, what


@pytest.mark.parametrize(
    ("audience", "recipients", "to", "said"),
    [
        ("direct", 1, "Owner", ""),
        ("direct", 2, "Owner (+1 more)", ""),
        ("direct", 14, "Owner (+13 more)", "14 people"),
        ("copied", 2, "Sam", "Sam, with you copied"),
        (None, 3, "team@example.com", "3 people"),
        # It may be the owner's own alias, or a mailbox whose address is not known.
        (None, 1, "me.too@example.com", ""),
        (None, 1, None, ""),
    ],
)
def test_a_request_says_when_it_went_to_more_than_the_owner(audience, recipients, to, said):
    from types import SimpleNamespace

    from hushh_mcp.services.mail_overview_brief import _sent_to

    role = {"direct": "direct", "copied": "cc_only"}.get(audience)
    message = SimpleNamespace(direction="received", recipients=recipients, to=to, owner_role=role)
    assert _sent_to(message) == said
