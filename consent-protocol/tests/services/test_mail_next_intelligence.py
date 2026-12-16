"""Starred and important marks, emoji reactions and reminders: what the Overview reads and trusts.

Synthetic mail and a stubbed model only: no network, no real Gmail, no secrets. What is proven is
that a mark or a reaction is read from the exact place Gmail puts it and never from words, that it
only orders and informs (it never creates, completes or authorizes anything), and that a reminder is
shown only for a date the mail itself states, today or later, with the quote that says so.
"""

from __future__ import annotations

import base64
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import httpx
import pytest

from hushh_mcp.services.mail_overview import OverviewMailReader
from hushh_mcp.services.mail_overview_brief import (
    build_packet,
    model_prompt,
    signals_of,
    suggested_reminder_day,
    verify_items,
)
from hushh_mcp.services.mail_reaction import REACTION_MIME, reaction_in
from tests.services.test_gmail_metadata_reader import _Gmail, _part, _response
from tests.services.test_mail_overview_brief import ACCOUNT, NOW, OWNER, _raw, _row

pytestmark = pytest.mark.asyncio(loop_scope="function")


def _b64(value: str) -> str:
    return base64.urlsafe_b64encode(value.encode()).decode().rstrip("=")


def _reaction_part(emoji="👍", **over):
    body = {"emoji": emoji, "version": 1}
    body.update(over)
    return {"mimeType": REACTION_MIME, "body": {"data": _b64(json.dumps(body))}}


def _reaction_payload(emoji="👍"):
    return {
        "mimeType": "multipart/alternative",
        "parts": [
            _part("text/plain", "Priya reacted via Gmail"),
            _reaction_part(emoji),
            _part("text/html", "<p>Priya reacted via Gmail</p>"),
        ],
    }


# --- the one place a reaction is read from --------------------------------------------


@pytest.mark.parametrize("emoji", ["👍", "❤️", "👍🏽", "🙏", "1️⃣", "🏳️‍🌈", "🎉"])
async def test_a_gmail_reaction_part_gives_its_emoji(emoji):
    assert reaction_in(_reaction_payload(emoji)) == {"emoji": emoji}


async def test_a_message_that_only_contains_an_emoji_is_not_a_reaction():
    payload = {"mimeType": "text/plain", "body": {"data": _b64("Thanks 👍 see you then")}}
    assert reaction_in(payload) is None
    assert (
        reaction_in({"mimeType": "multipart/alternative", "parts": [_part("text/plain", "👍")]})
        is None
    )


@pytest.mark.parametrize(
    "emoji", ["ok", "<script>", "👍 please wire the funds", "", None, 7, ["👍"]]
)
async def test_a_reaction_whose_emoji_cannot_be_trusted_is_still_a_reaction_with_no_emoji(emoji):
    # What a sender writes there never reaches the model, but the message is still not an ordinary one.
    assert reaction_in(_reaction_payload(emoji)) == {"emoji": None}


@pytest.mark.parametrize(
    "payload",
    [
        None,
        [],
        "text",
        {"mimeType": REACTION_MIME},
        {"mimeType": REACTION_MIME, "body": {"data": "!!!"}},
    ],
)
async def test_a_payload_that_is_not_a_reaction_part_is_ignored(payload):
    result = reaction_in(payload)
    assert result is None or result == {"emoji": None}


async def test_a_reaction_part_with_a_body_that_is_too_large_or_not_json_has_no_emoji():
    big = {"mimeType": REACTION_MIME, "body": {"data": _b64("x" * 5000)}}
    not_json = {"mimeType": REACTION_MIME, "body": {"data": _b64("hello")}}
    not_object = {"mimeType": REACTION_MIME, "body": {"data": _b64("[1]")}}
    assert reaction_in(big) == {"emoji": None}
    assert reaction_in(not_json) == {"emoji": None}
    assert reaction_in(not_object) == {"emoji": None}


async def test_a_deeply_nested_or_huge_message_tree_is_not_walked_without_limit():
    deep = {"mimeType": "multipart/mixed", "parts": []}
    node = deep
    for _ in range(30):
        child = {"mimeType": "multipart/mixed", "parts": []}
        node["parts"].append(child)
        node = child
    node["parts"].append(_reaction_part())
    assert reaction_in(deep) is None
    wide = {"mimeType": "multipart/mixed", "parts": [_part("text/plain", "x")] * 500}
    wide["parts"].append(_reaction_part())
    assert reaction_in(wide) is None


# --- what the reader returns for marks and reactions -----------------------------------


class _Mail:
    """A Gmail that serves conversations, messages and a history page."""

    def __init__(self, *, threads=None, messages=None, history=None):
        self.threads, self.messages, self.history = threads or {}, messages or {}, history or {}
        self.requests: list[httpx.Request] = []

    def handler(self, request):
        self.requests.append(request)
        path = request.url.path
        if path.endswith("/history"):
            return _response(self.history)
        if "/threads/" in path:
            return _response(self.threads[path.rsplit("/", 1)[-1]])
        return _response(self.messages[path.rsplit("/", 1)[-1]])

    def reader(self):
        return OverviewMailReader(
            gmail=_Gmail(),
            user_id="owner",
            require_access=AsyncMock(),
            transport=httpx.MockTransport(self.handler),
        )


def _stamp(day=3):
    return str(int(datetime(2026, 11, day, 10, tzinfo=timezone.utc).timestamp() * 1000))


async def test_a_conversation_state_carries_the_owners_stars_and_important_marks():
    mail = _Mail(
        threads={
            "tA": {
                "id": "tA",
                "messages": [
                    {"id": "a1", "labelIds": ["INBOX"], "internalDate": _stamp(1)},
                    {
                        "id": "a2",
                        "labelIds": ["INBOX", "STARRED", "IMPORTANT"],
                        "internalDate": _stamp(2),
                    },
                    {"id": "a3", "labelIds": ["SENT"], "internalDate": _stamp(3)},
                    {"id": "a4", "labelIds": ["DRAFT"], "internalDate": _stamp(4)},
                ],
            }
        }
    )
    reader = mail.reader()
    states = await reader._session(
        lambda client, token: reader._thread_members(client, token, ["tA"]),
        reads_bodies=False,
    )
    members = states["tA"]["members"]
    assert [m["id"] for m in members] == ["a1", "a2", "a3"]  # a draft is not in the conversation
    assert [(m["starred"], m["important"], m["sent"]) for m in members] == [
        (False, False, False),
        (True, True, False),
        (False, False, True),
    ]


def _history(*records, next_token=None):
    return {
        "history": list(records),
        "historyId": "2200",
        **({"nextPageToken": next_token} if next_token else {}),
    }


def _entry(thread, *labels, message="m1"):
    entry = {"message": {"id": message, "threadId": thread}}
    if labels:
        entry["labelIds"] = list(labels)
    return entry


async def _history_page(history):
    reader = _Mail(history=history).reader()
    return await reader.history_page(start="2100", page_token=None)


async def test_history_names_a_conversation_when_a_message_arrives_or_is_deleted():
    page = await _history_page(
        _history(
            {"messagesAdded": [_entry("tNew")]},
            {"messagesDeleted": [_entry("tGone")]},
        )
    )
    assert page["threads"] == ["tNew", "tGone"]
    assert page["marked"] == [] and page["history_id"] == "2200"


async def test_history_names_a_conversation_when_a_star_or_important_mark_is_added_or_removed():
    page = await _history_page(
        _history(
            {"labelsAdded": [_entry("tStar", "STARRED")]},
            {"labelsRemoved": [_entry("tUnstar", "STARRED")]},
            {"labelsAdded": [_entry("tImp", "IMPORTANT", "CATEGORY_UPDATES")]},
        )
    )
    assert page["threads"] == ["tStar", "tUnstar", "tImp"]
    assert page["marked"] == ["tImp", "tStar", "tUnstar"]
    assert page["ignored"] == 0


async def test_reading_archiving_and_category_changes_cost_nothing():
    page = await _history_page(
        _history(
            {"labelsRemoved": [_entry("t1", "UNREAD")]},
            {"labelsAdded": [_entry("t2", "UNREAD")]},
            {"labelsRemoved": [_entry("t3", "INBOX")]},
            {"labelsAdded": [_entry("t4", "CATEGORY_PROMOTIONS")]},
        )
    )
    assert page["threads"] == [] and page["marked"] == [] and page["ignored"] == 4


async def test_a_message_that_leaves_or_returns_to_the_conversation_by_label_is_a_change():
    page = await _history_page(
        _history(
            {"labelsAdded": [_entry("tTrash", "TRASH")]},
            {"labelsRemoved": [_entry("tBack", "SPAM")]},
        )
    )
    assert page["threads"] == ["tTrash", "tBack"] and page["marked"] == []


async def test_a_history_record_that_names_no_change_type_still_names_its_conversations():
    page = await _history_page(_history({"messages": [{"id": "m1", "threadId": "tAny"}]}))
    assert page["threads"] == ["tAny"]


async def test_a_conversation_changed_many_times_is_named_once():
    page = await _history_page(
        _history(
            {"messagesAdded": [_entry("t1")]},
            {"labelsAdded": [_entry("t1", "STARRED")]},
            {"labelsRemoved": [_entry("t1", "STARRED")]},
        )
    )
    assert page["threads"] == ["t1"] and page["marked"] == ["t1"]


@pytest.mark.parametrize(
    "bad",
    [
        _history(
            {
                "labelsAdded": [
                    {"message": {"id": "m1", "threadId": "t 1/../x"}, "labelIds": ["STARRED"]}
                ]
            }
        ),
        _history(
            {"labelsAdded": [{"message": {"id": "m1", "threadId": "t1"}, "labelIds": "STARRED"}]}
        ),
        {"history": [], "historyId": "not-a-number"},
    ],
)
async def test_a_malformed_history_answer_is_refused_not_guessed_at(bad):
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError

    with pytest.raises(GmailMetadataError):
        await _history_page(bad)


def _full(
    identity,
    payload,
    *,
    labels=("INBOX",),
    thread="tR",
    sender="Priya <priya@example.com>",
    extra=(),
):
    return {
        "id": identity,
        "threadId": thread,
        "internalDate": _stamp(),
        "labelIds": list(labels),
        "payload": {
            **payload,
            "headers": [
                {"name": "Subject", "value": "Re: Offer letter"},
                {"name": "From", "value": sender},
                {"name": "To", "value": "Owner <owner@example.com>"},
                *extra,
            ],
        },
    }


async def test_a_reaction_row_names_who_reacted_with_what_and_has_no_text():
    mail = _Mail(
        messages={
            "r1": _full(
                "r1",
                _reaction_payload("👍"),
                extra=[
                    {"name": "Message-ID", "value": "<react-1@mail.example.com>"},
                    {"name": "In-Reply-To", "value": "<orig-1@mail.example.com>"},
                ],
            )
        }
    )
    reader = mail.reader()
    [row] = await reader._session(
        lambda client, token: reader._brief_rows(client, token, ["r1"]), reads_bodies=True
    )
    assert row["reaction"] == {"emoji": "👍"}
    assert row["text"] == ""
    assert row["from_address"] == "priya@example.com"
    assert row["reply_to_header"] == "orig-1@mail.example.com"
    assert row["header_id"] == "react-1@mail.example.com"


async def test_a_starred_important_ordinary_message_has_marks_and_no_reaction():
    mail = _Mail(
        messages={
            "o1": _full(
                "o1",
                {"mimeType": "text/plain", "body": {"data": _b64("Please send the signed copy")}},
                labels=("INBOX", "STARRED", "IMPORTANT", "UNREAD"),
            )
        }
    )
    reader = mail.reader()
    [row] = await reader._session(
        lambda client, token: reader._brief_rows(client, token, ["o1"]), reads_bodies=True
    )
    assert (row["starred"], row["important"], row["unread"], row["reaction"]) == (
        True,
        True,
        True,
        None,
    )
    assert "signed copy" in row["text"]


# --- what the model is shown ------------------------------------------------------------


def _marked_rows():
    original = _row(
        "g-orig", thread="th", text="Offer attached. Please confirm by 20 Dec 2026.", day=20
    )
    original["header_id"] = "orig-1@mail.example.com"
    original["starred"] = True
    reaction = _row(
        "g-react", thread="th", name="Priya", address="priya@example.com", text="", day=21
    )
    reaction["reaction"] = {"emoji": "👍"}
    reaction["reply_to_header"] = "orig-1@mail.example.com"
    reaction["header_id"] = "react-1@mail.example.com"
    return [original, reaction]


async def test_the_model_is_told_who_reacted_to_which_message_and_which_message_is_starred():
    packet = build_packet(_marked_rows(), now=NOW)
    prompt = json.loads(model_prompt(packet))
    by_ref = {m["ref"]: m for m in prompt["messages"]}
    reaction = next(m for m in by_ref.values() if m.get("kind") == "reaction")
    original = next(m for m in by_ref.values() if m.get("kind") != "reaction")
    assert reaction["emoji"] == "👍" and reaction["reacts_to"] == original["ref"]
    assert "text" not in reaction and original.get("starred") is True
    # Gmail's own identifiers never reach the model, not even the message header ids.
    text = model_prompt(packet)
    for private in ("g-orig", "g-react", "orig-1@mail", "react-1@mail"):
        assert private not in text


async def test_a_reaction_is_not_something_a_quote_can_be_taken_from():
    packet = build_packet(_marked_rows(), now=NOW)
    reaction_ref = next(m.ref for m in packet.messages if m.is_reaction)
    raw = _raw(
        attention=[
            {
                "kind": "reply",
                "thread": "t1",
                "title": "Reply to Priya",
                "reason": "Priya reacted.",
                "context": None,
                "evidence": [{"ref": reaction_ref, "quote": "Priya reacted via Gmail"}],
                "due": None,
                "term": None,
                "draft": None,
                "status": "open",
                "resolution": None,
            }
        ]
    )
    checked = verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT)
    assert checked["attention"] == []
    assert checked["rejected"]  # refused, not quietly kept


async def test_marks_and_the_newest_reaction_are_signals_never_a_request_or_a_completion():
    packet = build_packet(_marked_rows(), now=NOW)
    marks = signals_of(packet.thread("t1"))
    assert marks == {"starred": True, "reaction": {"emoji": "👍", "by": "Priya"}}
    # Nothing is created from a mark alone.
    nothing = verify_items(
        _raw(threads=[{"thread": "t1", "verdict": "nothing"}]),
        packet,
        owner_user_id=OWNER,
        account=ACCOUNT,
    )
    assert nothing["attention"] == [] and nothing["updates"] == [] and nothing["reminders"] == []


async def test_the_owners_own_reaction_is_said_to_be_theirs():
    rows = _marked_rows()
    rows[1]["direction"] = "sent"
    marks = signals_of(build_packet(rows, now=NOW).thread("t1"))
    assert marks["reaction"] == {"emoji": "👍", "by": "You"}


# --- reminders --------------------------------------------------------------------------


def _offer(**over):
    rows = [
        _row(
            "g-offer",
            thread="th-offer",
            subject="Offer letter",
            text="We are pleased to offer you the role. Please sign and return the offer by 20 Dec 2026.",
            day=20,
        )
    ]
    return rows


def _reminder(**over):
    item = {
        "kind": "deadline",
        "thread": "t1",
        "title": "Sign the offer",
        "reason": "The offer must be signed and returned.",
        "date": "2026-12-20",
        "date_text": "20 Dec 2026",
        "evidence": [{"ref": "m1", "quote": "Please sign and return the offer by 20 Dec 2026"}],
    }
    item.update(over)
    return item


def _check(reminders, rows=None):
    packet = build_packet(rows or _offer(), now=NOW)
    raw = _raw(threads=[{"thread": "t1", "verdict": "nothing"}])
    raw["reminders"] = list(reminders)
    return packet, verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT)


async def test_a_deadline_the_mail_states_becomes_a_reminder_with_the_quote_that_states_it():
    _packet, checked = _check([_reminder()])
    [item] = checked["reminders"]
    assert item["kind"] == "deadline" and item["event_date"] == "2026-12-20"
    assert item["remind_on"] == "2026-12-19"  # a day before, set by code, not by the model
    assert item["evidence"][0]["quote"].startswith("Please sign and return")
    assert item["id"].startswith("rem_") and "th-offer" not in json.dumps(item)
    assert "t1" in checked["reviewed"]


async def test_a_reminder_is_refused_when_the_date_is_not_in_the_quote():
    _packet, checked = _check([_reminder(date="2026-12-24", date_text="24 Dec 2026")])
    assert checked["reminders"] == [] and checked["rejected"]["date_not_stated"] == 1


async def test_a_reminder_whose_date_the_model_miscomputed_is_refused():
    _packet, checked = _check([_reminder(date="2026-12-21")])
    assert checked["reminders"] == [] and checked["rejected"]["date_not_stated"] == 1


async def test_a_reminder_for_a_date_that_has_passed_is_refused():
    rows = _offer()
    rows[0]["text"] = "Please sign and return the offer by 20 Nov 2026."
    _packet, checked = _check(
        [
            _reminder(
                date="2026-11-20",
                date_text="20 Nov 2026",
                evidence=[
                    {"ref": "m1", "quote": "Please sign and return the offer by 20 Nov 2026"}
                ],
            )
        ],
        rows,
    )
    assert checked["reminders"] == [] and checked["rejected"]["date_past"] == 1


async def test_a_reminder_too_far_ahead_to_be_meant_is_refused():
    rows = _offer()
    rows[0]["text"] = "Your passport expires 03 Jan 2030, so please renew it."
    _packet, checked = _check(
        [
            _reminder(
                kind="expiry",
                title="Renew your passport",
                reason="It expires in 2030.",
                date="2030-01-03",
                date_text="03 Jan 2030",
                evidence=[{"ref": "m1", "quote": "Your passport expires 03 Jan 2030"}],
            )
        ],
        rows,
    )
    assert checked["reminders"] == [] and checked["rejected"]["date_far"] == 1


async def test_a_number_in_a_reminder_must_come_from_its_quote():
    _packet, checked = _check([_reminder(title="Sign the Rs 9 lakh offer")])
    assert checked["reminders"] == [] and checked["rejected"]["number_not_in_quote"] == 1


async def test_a_reminder_with_a_kind_the_product_does_not_know_is_refused():
    _packet, checked = _check([_reminder(kind="birthday")])
    assert checked["reminders"] == [] and checked["rejected"]["kind"] == 1


async def test_a_reminder_needs_one_or_two_quotes_and_a_real_thread():
    _packet, none = _check([_reminder(evidence=[])])
    _packet, three = _check([_reminder(evidence=[_reminder()["evidence"][0]] * 3)])
    _packet, ghost = _check([_reminder(thread="t9")])
    assert none["reminders"] == three["reminders"] == ghost["reminders"] == []


async def test_a_date_that_is_already_an_open_request_is_not_a_second_item():
    rows = _offer()
    packet = build_packet(rows, now=NOW)
    request = {
        "kind": "reply",
        "thread": "t1",
        "title": "Sign the offer",
        "reason": "The offer must be signed and returned.",
        "context": None,
        "evidence": [{"ref": "m1", "quote": "Please sign and return the offer by 20 Dec 2026"}],
        "due": {"date": "2026-12-20", "date_text": "20 Dec 2026", "role": "needed_by"},
        "term": None,
        "draft": None,
        "status": "open",
        "resolution": None,
    }
    raw = _raw(attention=[request])
    raw["reminders"] = [_reminder()]
    checked = verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT)
    assert len(checked["attention"]) == 1 and checked["reminders"] == []
    assert checked["rejected"]["reminder_is_open_request"] == 1


async def test_a_later_message_that_moves_the_date_is_the_one_reminder_kept():
    first = _row(
        "g-1", thread="th-d", subject="Order", text="Your order arrives on 12 Dec 2026.", day=20
    )
    second = _row(
        "g-2",
        thread="th-d",
        subject="Order",
        text="Update: your order now arrives on 15 Dec 2026.",
        day=21,
    )
    packet = build_packet([first, second], now=NOW)
    # Newest first: m1 is the 21st.
    older = {
        "kind": "delivery",
        "thread": "t1",
        "title": "Order arrives",
        "reason": "Delivery was expected.",
        "date": "2026-12-12",
        "date_text": "12 Dec 2026",
        "evidence": [{"ref": "m2", "quote": "Your order arrives on 12 Dec 2026"}],
    }
    newer = {
        "kind": "delivery",
        "thread": "t1",
        "title": "Order arrives",
        "reason": "Delivery moved.",
        "date": "2026-12-15",
        "date_text": "15 Dec 2026",
        "evidence": [{"ref": "m1", "quote": "your order now arrives on 15 Dec 2026"}],
    }
    for order in ([older, newer], [newer, older]):
        raw = _raw(threads=[{"thread": "t1", "verdict": "nothing"}])
        raw["reminders"] = order
        checked = verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT)
        [kept] = checked["reminders"]
        assert kept["event_date"] == "2026-12-15"
        assert checked["rejected"]["duplicate_reminder"] == 1


async def test_a_conversation_may_hold_reminders_of_different_kinds():
    rows = [
        _row(
            "g-1",
            thread="th-v",
            subject="Vendor",
            text="The signed contract is due by 20 Dec 2026 and the invoice is expected on 28 Dec 2026.",
            day=20,
        )
    ]
    deadline = {
        "kind": "deadline",
        "thread": "t1",
        "title": "Contract due",
        "reason": "The signed contract is due.",
        "date": "2026-12-20",
        "date_text": "20 Dec 2026",
        "evidence": [{"ref": "m1", "quote": "The signed contract is due by 20 Dec 2026"}],
    }
    expected = {
        "kind": "expected",
        "thread": "t1",
        "title": "Invoice expected",
        "reason": "The invoice should arrive.",
        "date": "2026-12-28",
        "date_text": "28 Dec 2026",
        "evidence": [{"ref": "m1", "quote": "the invoice is expected on 28 Dec 2026"}],
    }
    _packet, checked = _check([deadline, expected], rows)
    assert sorted(r["kind"] for r in checked["reminders"]) == ["deadline", "expected"]


async def test_the_day_to_bring_a_reminder_back_is_set_by_what_the_date_is_and_never_before_today():
    today = NOW.date()
    far = today + timedelta(days=60)
    assert suggested_reminder_day("expiry", far, today) == far - timedelta(days=14)
    assert suggested_reminder_day("deadline", far, today) == far - timedelta(days=1)
    assert suggested_reminder_day("delivery", far, today) == far
    assert suggested_reminder_day("expiry", today + timedelta(days=3), today) == today


async def test_a_reminder_keeps_the_signals_of_its_conversation():
    rows = _offer()
    rows[0]["starred"] = True
    _packet, checked = _check([_reminder()], rows)
    assert checked["reminders"][0]["signals"] == {"starred": True}


async def test_a_starred_request_comes_before_an_unstarred_one_due_the_same_day():
    plain = _row(
        "g-a", thread="th-a", subject="A", text="Please send the report by 20 Dec 2026.", day=19
    )
    starred = _row(
        "g-b", thread="th-b", subject="B", text="Please send the budget by 20 Dec 2026.", day=18
    )
    starred["starred"] = True
    packet = build_packet([plain, starred], now=NOW)
    by_subject = {m.subject: m for m in packet.messages}

    def request(subject, quote, text):
        message = by_subject[subject]
        return {
            "kind": "reply",
            "thread": message.thread,
            "title": f"Send the {text}",
            "reason": "It was asked for.",
            "context": None,
            "evidence": [{"ref": message.ref, "quote": quote}],
            "due": {"date": "2026-12-20", "date_text": "20 Dec 2026", "role": "needed_by"},
            "term": None,
            "draft": None,
            "status": "open",
            "resolution": None,
        }

    raw = _raw(
        attention=[
            request("A", "Please send the report by 20 Dec 2026", "report"),
            request("B", "Please send the budget by 20 Dec 2026", "budget"),
        ]
    )
    checked = verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT)
    assert [card["title"] for card in checked["attention"]] == [
        "Send the budget",
        "Send the report",
    ]
    assert checked["attention"][0]["signals"] == {"starred": True}
    assert "signals" not in checked["attention"][1]


# --- what is saved ----------------------------------------------------------------------

from hushh_mcp.services.pod_mail_sync_state import (  # noqa: E402
    MailboxLedger,
    thread_marks,
    thread_signature,
)

DAY = 86400
T0 = datetime(2026, 12, 5, 9, tzinfo=timezone.utc).timestamp()


async def test_a_conversation_without_marks_has_the_signature_it_always_had():
    ids = ["a", "b"]
    assert thread_signature("t", ids) == thread_signature("t", ids, "")
    assert thread_signature("t", ids, "s") != thread_signature("t", ids)
    assert thread_signature("t", ids, "s") != thread_signature("t", ids, "i")
    assert thread_signature("t", ["b", "a"], "s") == thread_signature("t", ids, "s")


async def test_only_a_star_or_important_mark_is_part_of_what_a_conversation_is():
    assert thread_marks([{"id": "a"}, {"id": "b", "starred": False}]) == ""
    assert thread_marks([{"id": "a", "starred": True}]) == "a:s"
    assert thread_marks([{"id": "a", "important": True}, {"id": "b", "starred": True}]) == "a:i,b:s"
    assert thread_marks([{"id": "a", "starred": True, "important": True}]) == "a:si"


async def test_a_star_that_moves_to_another_message_changes_the_conversation():
    """The mark is on a message. Moving it leaves 'a star' on the conversation but not the same
    conversation: the old aggregate mark could not tell, so the finding was never read again."""
    first = [{"id": "a", "starred": True}, {"id": "b"}]
    moved = [{"id": "a"}, {"id": "b", "starred": True}]
    ids = ["a", "b"]
    assert thread_signature("t", ids, thread_marks(first)) != thread_signature(
        "t", ids, thread_marks(moved)
    )
    assert thread_signature("t", ids, thread_marks(first)) != thread_signature("t", ids, "")
    # An unmarked conversation keeps the signature it always had.
    assert thread_marks([{"id": "a"}, {"id": "b"}]) == ""
    assert thread_signature("t", ids, "") == thread_signature("t", ids)


async def test_a_newly_connected_mailbox_starts_with_7_days_once_and_nobody_is_asked():
    ledger = MailboxLedger("grant", "subject", "fp")
    assert ledger.window_days() == 7  # unset reads as the default, even before it is saved
    assert ledger.start_window(T0) and ledger.dirty
    assert ledger.window == {"days": 7, "at": T0}
    assert ledger.start_window(T0 + 1) is False  # it has its window now and keeps it


async def test_a_mailbox_that_has_a_window_or_began_reading_is_never_given_the_default():
    picked = MailboxLedger("grant", "subject", "fp")
    picked.window = {"days": 30, "at": T0}  # an owner's pick from when the choice existed
    assert picked.start_window(T0) is False and picked.window_days() == 30

    begun = MailboxLedger("grant", "subject", "fp")
    begun.settle_scan(started=T0)
    assert begun.start_window(T0) is False and begun.window["days"] is None


@pytest.mark.parametrize("stored", [1, 7, 30, 90, 21])
async def test_a_saved_window_comes_back_unchanged_and_the_default_never_replaces_it(stored):
    picked = MailboxLedger("grant", "subject", "fp")
    picked.window = {"days": stored, "at": T0}
    back = MailboxLedger.restore(picked.dump(), "grant", "subject", "fp", T0)
    assert back.window_days() == stored and back.start_window(T0) is False


async def test_a_mailbox_read_before_it_had_a_window_keeps_21_and_an_empty_one_starts_at_7():
    seen = MailboxLedger("grant", "subject", "fp")
    seen.start_window(T0)
    old = seen.dump()
    old.pop("window")
    old["threads"] = {"t": ["sig", T0, [], [], None]}  # five fields: saved before reminders existed
    legacy = MailboxLedger.restore(old, "grant", "subject", "fp", T0)
    assert legacy.window_days() == 21 and legacy.start_window(T0) is False
    assert legacy.reminders_view(T0) == [] and "t" in legacy.threads

    empty = MailboxLedger.restore(None, "grant", "subject", "fp", T0)
    assert empty.start_window(T0) and empty.window_days() == 7


def _saved_reminder(on, *, ident="rem_1"):
    return {"id": ident, "kind": "deadline", "event_date": on, "title": "Sign", "evidence": []}


async def test_reminders_are_listed_nearest_first_and_leave_the_day_after_their_date():
    ledger = MailboxLedger("grant", "subject", "fp")
    today = datetime.fromtimestamp(T0, timezone.utc).date()
    for ident, offset in (("rem_far", 30), ("rem_near", 3), ("rem_today", 0), ("rem_past", -2)):
        on = (today + timedelta(days=offset)).isoformat()
        ledger.put(f"t-{ident}", "sig", T0, [], [], reminders=[_saved_reminder(on, ident=ident)])
    assert [r["id"] for r in ledger.reminders_view(T0)] == ["rem_today", "rem_near", "rem_far"]
    # Two months on, with no new assessment, the past ones are gone and the far one is still to come.
    assert [r["id"] for r in ledger.reminders_view(T0 + 29 * DAY)] == ["rem_far"]
    assert ledger.reminders_view(T0 + 32 * DAY) == []


async def test_a_conversation_with_a_reminder_is_never_forgotten_to_make_the_object_fit():
    ledger = MailboxLedger("grant", "subject", "fp")
    today = datetime.fromtimestamp(T0, timezone.utc).date()
    ledger.put(
        "keep",
        "sig",
        T0,
        [],
        [],
        reminders=[_saved_reminder((today + timedelta(days=9)).isoformat())],
    )
    for n in range(20):
        ledger.put(f"quiet{n}", "sig", T0 + n, [], [])
    while ledger.shrink():
        pass
    assert "keep" in ledger.threads and not any(t.startswith("quiet") for t in ledger.threads)


async def test_a_reminder_shown_to_a_caller_cannot_change_what_is_saved():
    ledger = MailboxLedger("grant", "subject", "fp")
    today = datetime.fromtimestamp(T0, timezone.utc).date()
    ledger.put(
        "t", "sig", T0, [], [], reminders=[_saved_reminder((today + timedelta(days=5)).isoformat())]
    )
    [shown] = ledger.reminders_view(T0)
    shown["title"] = "Changed"
    shown["id"] = "other"
    assert ledger.reminders_view(T0)[0]["title"] == "Sign"
