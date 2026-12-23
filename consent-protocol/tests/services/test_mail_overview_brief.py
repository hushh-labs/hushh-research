"""Contract proof for the Mail Overview brief.

Synthetic mail and a stubbed model only: no network, no real Gmail, no secrets.
Two things are proven. First, nothing the model proposes reaches the screen
unless the mail it cites really says it (a quote, a date, a number, a thread,
a direction). Second, "completed" means a recorded successful send that is
found in the connected mailbox, and nothing a draft, an edit or a cancel can do.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from hushh_mcp.services import gmail_metadata_reader, mail_overview, mail_overview_brief
from hushh_mcp.services import gmail_reply_source_service as reply_source
from hushh_mcp.services.mail_overview import MailOverviewError, open_source_id
from hushh_mcp.services.mail_overview_brief import (
    build_brief,
    build_packet,
    completed_items,
    model_prompt,
    parse_stated_date,
    reset_brief_state,
    verify_brief,
)
from tests.services.test_gmail_metadata_reader import _Gmail, _part, _response
from tests.services.test_mail_overview import FakeGmail

OWNER = "owner"
ACCOUNT = "synthetic-account"
NOW = datetime(2026, 11, 26, 9, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _environment(monkeypatch):
    settings = SimpleNamespace(app_signing_key="mail-overview-brief-test-signing-key")
    monkeypatch.setattr(mail_overview, "get_core_security_settings", lambda: settings)
    monkeypatch.setattr(reply_source, "get_core_security_settings", lambda: settings)
    monkeypatch.setattr(mail_overview, "reads_admitted", lambda _user: True)
    monkeypatch.delenv("KAI_MAIL_OVERVIEW_BRIEF_ENABLED", raising=False)
    reset_brief_state()
    yield
    reset_brief_state()


def _ms(year, month, day, hour=10):
    return int(datetime(year, month, day, hour, tzinfo=timezone.utc).timestamp() * 1000)


def _row(
    identity,
    *,
    thread="thread-1",
    direction="received",
    name="Maya Rao",
    address="maya@example.com",
    to="You",
    subject="Brand assets",
    text="Hello",
    day=21,
    attachments=(),
):
    return {
        "message_id": identity,
        "thread_id": thread,
        "direction": direction,
        "from_name": name,
        "from_address": address,
        "to": to,
        "subject": subject,
        "received_at": datetime(2026, 11, day, 10, tzinfo=timezone.utc).isoformat(),
        "unread": False,
        "text": text,
        "attachments": list(attachments),
    }


def _gmail_message(
    identity,
    *,
    thread="thread-1",
    labels=("INBOX",),
    sender="Maya Rao <maya@example.com>",
    to="Owner <owner@example.com>",
    subject="Brand assets",
    text="Hello",
    when=None,
    attachments=(),
):
    parts = [_part("text/plain", text)]
    for index, name in enumerate(attachments):
        parts.append(
            {
                "mimeType": "application/pdf",
                "filename": name,
                "body": {"attachmentId": f"att-{index}", "size": 1200},
            }
        )
    return {
        "id": identity,
        "threadId": thread,
        "internalDate": str(when or _ms(2026, 11, 21)),
        "labelIds": list(labels),
        "payload": {
            "mimeType": "multipart/mixed",
            "headers": [
                {"name": "Subject", "value": subject},
                {"name": "From", "value": sender},
                {"name": "To", "value": to},
            ],
            "parts": parts,
        },
    }


def _verify(raw, rows):
    packet = build_packet(rows, now=NOW)
    return packet, verify_brief(raw, packet, owner_user_id=OWNER, account=ACCOUNT)


def _promise_rows():
    return [
        _row(
            "g-promise",
            thread="th-a",
            subject="Brand assets",
            text="Hi, I will send the final brand assets by 21 Nov. Thanks, Maya",
            day=19,
        )
    ]


def _follow_up(**over):
    item = {
        "kind": "follow_up",
        "thread": "t1",
        "title": "Get the final brand assets",
        "reason": "Maya said she would send them by 21 Nov and nothing has arrived.",
        "context": None,
        "evidence": [{"ref": "m1", "quote": "I will send the final brand assets by 21 Nov"}],
        "due": {"date": "2026-11-21", "date_text": "21 Nov", "role": "promised"},
        "term": None,
        "draft": None,
        "status": "open",
        "resolution": None,
    }
    item.update(over)
    return item


def _raw(attention=(), updates=(), threads=()):
    return {
        "attention": list(attention),
        "updates": list(updates),
        "threads": list(threads),
        "none_reason": "",
    }


# --- stated dates ------------------------------------------------------------------


def test_only_explicit_day_and_month_phrases_become_dates():
    anchor = datetime(2026, 11, 19).date()
    assert parse_stated_date("by 21 Nov", anchor).isoformat() == "2026-11-21"
    assert parse_stated_date("November 21st", anchor).isoformat() == "2026-11-21"
    assert parse_stated_date("21 November 2027", anchor).isoformat() == "2027-11-21"
    assert parse_stated_date("2026-11-21", anchor).isoformat() == "2026-11-21"
    # A day long before the message means next year, not a date in the past.
    assert parse_stated_date("5 Jan", datetime(2026, 12, 20).date()).isoformat() == "2027-01-05"
    # Never guessed.
    for vague in ("Friday", "next week", "the 3rd", "31 Feb", "soon", "", "12/11"):
        assert parse_stated_date(vague, anchor) is None


# --- attention: what the mail must really say ---------------------------------------


def test_a_supported_follow_up_keeps_the_mails_own_person_date_and_source():
    packet, result = _verify(_raw([_follow_up()]), _promise_rows())

    [item] = result["attention"]
    assert item["kind"] == "follow_up"
    assert item["person"] == "Maya Rao"  # from the message header, not from the model
    assert item["due"] == {
        "date": "2026-11-21",
        "role": "promised",
        "label": "Promised 21 November",
    }
    assert item["action"]["kind"] == "draft_followup"
    # Opaque, owner-bound ids that open the exact message, never a Gmail id.
    source = open_source_id(item["action"]["source_id"], owner_user_id=OWNER)
    assert (source.account, source.message_id) == (ACCOUNT, "g-promise")
    assert item["evidence"][0]["source_id"] == item["action"]["source_id"]
    assert item["evidence"][0]["sender_address"] == _promise_rows()[0]["from_address"]
    # The moment, not only the day, so a screen can say "7:57 am".
    sent = datetime.fromisoformat(item["evidence"][0]["at"])
    assert sent.tzinfo is not None
    assert sent.date().isoformat() == item["evidence"][0]["on"]
    assert "g-promise" not in json.dumps(item) and "th-a" not in json.dumps(item)


def test_a_quote_the_message_does_not_contain_is_refused():
    rows = _promise_rows()
    for bad in (
        "I promise to send the brand assets on the 21st",  # a paraphrase
        "Hi",  # too short to prove anything
        "I will send the final brand assets by 21 Nov. " + "x" * 400,  # padded past the message
    ):
        _packet, result = _verify(_raw([_follow_up(evidence=[{"ref": "m1", "quote": bad}])]), rows)
        assert result["attention"] == []
        assert result["rejected"]


def test_evidence_from_another_thread_or_an_unknown_ref_is_refused():
    rows = _promise_rows() + [
        _row("g-other", thread="th-b", text="Unrelated note about the offsite agenda", day=20)
    ]
    other = _follow_up(evidence=[{"ref": "m2", "quote": "Unrelated note about the offsite"}])
    unknown = _follow_up(evidence=[{"ref": "m9", "quote": "I will send the final brand assets"}])
    for item in (other, unknown):
        _packet, result = _verify(_raw([item]), rows)
        assert result["attention"] == []


def test_the_first_evidence_message_must_be_one_the_owner_received():
    rows = [
        _row(
            "g-mine",
            thread="th-a",
            direction="sent",
            text="Could you send the final brand assets by 21 Nov please",
            day=19,
        )
    ]
    _packet, result = _verify(
        _raw(
            [_follow_up(evidence=[{"ref": "m1", "quote": "send the final brand assets by 21 Nov"}])]
        ),
        rows,
    )
    assert result["attention"] == []
    assert result["rejected"] == {"primary_not_received": 1}


def _ask_and_answer_rows():
    return [
        _row(
            "g-ask",
            thread="th-a",
            name="Morgan Lee",
            address="morgan@example.com",
            text="Should the payment term be 30 or 45 days? Please choose.",
            day=20,
        ),
        _row("g-answer", thread="th-a", direction="sent", text="45 days works for us.", day=21),
    ]


def _reply_item(packet, **over):
    ref = next(m.ref for m in packet.messages if m.message_id == "g-ask")
    item = {
        "kind": "reply",
        "thread": next(m.thread for m in packet.messages if m.message_id == "g-ask"),
        "title": "Choose the payment term",
        "reason": "Morgan asked which term you prefer.",
        "context": None,
        "evidence": [{"ref": ref, "quote": "Should the payment term be 30 or 45 days?"}],
        "due": None,
        "term": None,
        "draft": None,
        "status": "open",
        "resolution": None,
    }
    item.update(over)
    return item


def test_a_message_from_the_owner_does_not_by_itself_settle_a_request():
    # Whether the owner's later message actually answers is the model's reading of the whole
    # conversation. Code does not settle a request because someone wrote after it.
    packet = build_packet(_ask_and_answer_rows(), now=NOW)
    result = verify_brief(_raw([_reply_item(packet)]), packet, owner_user_id=OWNER, account=ACCOUNT)
    [card] = result["attention"]
    assert card["title"] == "Choose the payment term"
    assert [o["status"] for o in card["obligations"]] == ["open"]
    assert result["rejected"] == {}


def test_a_request_the_model_settles_leaves_only_when_the_settling_message_is_quoted():
    packet = build_packet(_ask_and_answer_rows(), now=NOW)
    answer = next(m.ref for m in packet.messages if m.message_id == "g-answer")
    settled = _reply_item(
        packet, status="resolved", resolution={"ref": answer, "quote": "45 days works for us"}
    )
    result = verify_brief(_raw([settled]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert result["attention"] == []
    assert result["rejected"] == {}


def test_a_settled_claim_that_cannot_be_proved_leaves_the_request_open():
    packet = build_packet(_ask_and_answer_rows(), now=NOW)
    ask = next(m.ref for m in packet.messages if m.message_id == "g-ask")
    answer = next(m.ref for m in packet.messages if m.message_id == "g-answer")
    claims = {
        "no quote at all": None,
        "a quote the message does not contain": {"ref": answer, "quote": "We agreed to 60 days."},
        "a message that is not in the conversation": {
            "ref": "m99",
            "quote": "45 days works for us",
        },
        "the request itself": {"ref": ask, "quote": "Should the payment term be 30 or 45 days?"},
    }
    for claim, resolution in claims.items():
        item = _reply_item(packet, status="resolved", resolution=resolution)
        result = verify_brief(_raw([item]), packet, owner_user_id=OWNER, account=ACCOUNT)
        assert [c["title"] for c in result["attention"]] == ["Choose the payment term"], claim
        assert result["attention"][0]["obligations"][0]["status"] == "open", claim


def test_a_message_that_came_before_the_request_cannot_settle_it():
    rows = [
        _row(
            "g-early", thread="th-a", direction="sent", text="Sending the draft terms soon.", day=19
        ),
        *_ask_and_answer_rows()[:1],
    ]
    packet = build_packet(rows, now=NOW)
    early = next(m.ref for m in packet.messages if m.message_id == "g-early")
    item = _reply_item(
        packet,
        status="resolved",
        resolution={"ref": early, "quote": "Sending the draft terms soon"},
    )
    result = verify_brief(_raw([item]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert len(result["attention"]) == 1


def test_a_follow_up_stays_open_after_the_same_person_writes_without_delivering():
    rows = _promise_rows() + [
        _row("g-later", thread="th-a", text="Sorry, a short delay: sending next week.", day=22)
    ]
    packet = build_packet(rows, now=NOW)
    ref = next(m.ref for m in packet.messages if m.message_id == "g-promise")
    item = _follow_up(
        evidence=[{"ref": ref, "quote": "I will send the final brand assets by 21 Nov"}]
    )
    result = verify_brief(_raw([item]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert [c["title"] for c in result["attention"]] == ["Get the final brand assets"]
    assert result["rejected"] == {}


def _several_requests_rows():
    return [
        _row(
            "g-multi",
            thread="th-m",
            name="Maya Rao",
            address="maya@example.com",
            text=(
                "Please send the signed NDA by 24 Nov. Also confirm the Birch workshop quote. "
                "And share the site photos."
            ),
            day=19,
        ),
        _row("g-nda", thread="th-m", direction="sent", text="The signed NDA is attached.", day=22),
    ]


def _several_requests(packet, *, settled=("nda",)):
    ref = {m.message_id: m.ref for m in packet.messages}
    thread = next(m.thread for m in packet.messages if m.message_id == "g-multi")
    base = {"kind": "reply", "thread": thread, "context": None, "term": None, "draft": None}
    items = [
        {
            **base,
            "title": "Send the signed NDA",
            "reason": "Maya asked for the signed NDA.",
            "evidence": [{"ref": ref["g-multi"], "quote": "Please send the signed NDA by 24 Nov"}],
            "due": {"date": "2026-11-24", "date_text": "24 Nov", "role": "needed_by"},
            "status": "open",
            "resolution": None,
        },
        {
            **base,
            "title": "Confirm the Birch quote",
            "reason": "Maya asked to confirm the quote.",
            "evidence": [{"ref": ref["g-multi"], "quote": "Also confirm the Birch workshop quote"}],
            "due": None,
            "status": "open",
            "resolution": None,
        },
        {
            **base,
            "title": "Share the site photos",
            "reason": "Maya asked for the photos.",
            "evidence": [{"ref": ref["g-multi"], "quote": "And share the site photos"}],
            "due": None,
            "status": "open",
            "resolution": None,
        },
    ]
    if "nda" in settled:
        items[0]["status"] = "resolved"
        items[0]["resolution"] = {"ref": ref["g-nda"], "quote": "The signed NDA is attached"}
    return items


def test_one_conversation_with_several_requests_is_one_card_that_keeps_every_obligation():
    packet = build_packet(_several_requests_rows(), now=NOW)
    result = verify_brief(
        _raw(_several_requests(packet, settled=())), packet, owner_user_id=OWNER, account=ACCOUNT
    )
    [card] = result["attention"]
    assert [o["title"] for o in card["obligations"]] == [
        "Send the signed NDA",  # due first
        "Confirm the Birch quote",
        "Share the site photos",
    ]
    # The card names every open request, in the order its rows show them; it is led by the one due first.
    assert card["title"] == "Send signed NDA, confirm Birch quote and share site photos"
    assert card["due"]["label"] == "Needed by 24 November"
    # Each obligation carries its own proof, and none shares another's.
    assert [o["evidence"][0]["quote"] for o in card["obligations"]] == [
        "Please send the signed NDA by 24 Nov",
        "Also confirm the Birch workshop quote",
        "And share the site photos",
    ]
    assert len({o["id"] for o in card["obligations"]}) == 3


def test_settling_one_obligation_never_removes_the_others():
    packet = build_packet(_several_requests_rows(), now=NOW)
    result = verify_brief(
        _raw(_several_requests(packet)), packet, owner_user_id=OWNER, account=ACCOUNT
    )
    [card] = result["attention"]
    states = {o["title"]: o["status"] for o in card["obligations"]}
    assert states == {
        "Send the signed NDA": "resolved",
        "Confirm the Birch quote": "open",
        "Share the site photos": "open",
    }
    # The card names the open ones only, and the settled one keeps the message that settled it.
    assert card["title"] == "Confirm Birch quote and share site photos"
    nda = next(o for o in card["obligations"] if o["status"] == "resolved")
    assert nda["resolution"]["quote"] == "The signed NDA is attached"
    assert nda["resolution"]["direction"] == "sent"
    # Once every obligation is settled the conversation no longer needs the owner.
    everything = _several_requests(packet)
    for item in everything:
        item["status"], item["resolution"] = (
            nda["status"],
            {
                "ref": next(m.ref for m in packet.messages if m.message_id == "g-nda"),
                "quote": "The signed NDA is attached",
            },
        )
    done = verify_brief(_raw(everything), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert done["attention"] == []


def test_the_card_belongs_to_the_conversation_so_it_survives_a_changed_lead():
    packet = build_packet(_several_requests_rows(), now=NOW)
    before = verify_brief(
        _raw(_several_requests(packet, settled=())), packet, owner_user_id=OWNER, account=ACCOUNT
    )["attention"][0]
    after = verify_brief(
        _raw(_several_requests(packet)), packet, owner_user_id=OWNER, account=ACCOUNT
    )["attention"][0]
    assert before["title"] != after["title"]
    assert before["id"] == after["id"]


def test_the_nearest_due_date_comes_first_and_a_repeated_obligation_is_not_added_twice():
    rows = _promise_rows() + [
        _row(
            "g-b",
            thread="th-b",
            name="Sam",
            address="sam@example.com",
            text="I will send the signed document by 24 Nov, promise.",
            day=20,
        )
    ]
    packet = build_packet(rows, now=NOW)
    refs = {m.message_id: (m.ref, m.thread) for m in packet.messages}
    later = _follow_up(
        thread=refs["g-b"][1],
        title="Get the signed document",
        reason="Sam said he would send it by 24 Nov and nothing has arrived.",
        evidence=[{"ref": refs["g-b"][0], "quote": "I will send the signed document by 24 Nov"}],
        due={"date": "2026-11-24", "date_text": "24 Nov", "role": "promised"},
    )
    earlier = _follow_up(
        thread=refs["g-promise"][1],
        evidence=[
            {"ref": refs["g-promise"][0], "quote": "I will send the final brand assets by 21 Nov"}
        ],
    )
    repeated = _follow_up(
        thread=refs["g-promise"][1],
        evidence=[
            {"ref": refs["g-promise"][0], "quote": "I will send the final brand assets by 21 Nov"}
        ],
    )
    result = verify_brief(
        _raw([later, earlier, repeated]), packet, owner_user_id=OWNER, account=ACCOUNT
    )
    assert [item["title"] for item in result["attention"]] == [
        "Get the final brand assets",
        "Get the signed document",
    ]
    assert result["rejected"] == {"duplicate_obligation": 1}


def test_no_count_cuts_what_the_owner_is_told():
    rows = [
        _row(f"g-{n}", thread=f"th-{n}", text=f"Please send report number {n}.", day=20)
        for n in range(30)
    ]
    packet = build_packet(rows, now=NOW, limit=None)
    items = [
        {
            **_follow_up(),
            "kind": "reply",
            "thread": m.thread,
            "title": f"Send report {m.message_id}",
            "reason": "Maya asked for it and nothing has arrived.",
            "evidence": [{"ref": m.ref, "quote": m.text.rstrip(".")}],
            "due": None,
        }
        for m in packet.messages
    ]
    result = verify_brief(_raw(items), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert len(result["attention"]) == 30


def test_a_conversation_the_model_did_not_decide_about_is_not_reported_as_reviewed():
    rows = [
        _row("g-one", thread="th-1", text="Nothing needed here, just saying hello.", day=20),
        _row("g-two", thread="th-2", text="Also a plain hello.", day=20),
        _row("g-three", thread="th-3", text="Could you say which colour you prefer?", day=20),
        _row("g-four", thread="th-4", text="Another hello.", day=20),
    ]
    packet = build_packet(rows, now=NOW, limit=None)
    alias = {m.message_id: m.thread for m in packet.messages}
    answer = _raw(
        threads=[
            {"thread": alias["g-one"], "verdict": "nothing"},
            {"thread": alias["g-four"], "verdict": "need_earlier_messages"},
            {"thread": "t99", "verdict": "nothing"},  # not in the packet: ignored
        ]
    )
    result = mail_overview_brief.verify_items(answer, packet, owner_user_id=OWNER, account=ACCOUNT)
    assert result["reviewed"] == {alias["g-one"]}
    assert result["earlier"] == {alias["g-four"]}
    # g-two and g-three were never decided about: in neither set, so a caller must not record them
    # as having nothing for the owner.
    assert {alias["g-two"], alias["g-three"]}.isdisjoint(result["reviewed"] | result["earlier"])


def test_an_update_may_follow_a_conversation_whose_requests_are_all_settled():
    rows = _ask_and_answer_rows() + [
        _row(
            "g-thanks",
            thread="th-a",
            name="Morgan Lee",
            address="morgan@example.com",
            text="Confirmed: 45 days it is.",
            day=22,
        )
    ]
    packet = build_packet(rows, now=NOW)
    ref = {m.message_id: m.ref for m in packet.messages}
    thread = next(m.thread for m in packet.messages if m.message_id == "g-ask")
    settled = _reply_item(
        packet,
        status="resolved",
        resolution={"ref": ref["g-answer"], "quote": "45 days works for us"},
    )
    update = {
        "kind": "confirmation",
        "thread": thread,
        "title": "Payment term confirmed",
        "line": "Morgan confirmed 45 days.",
        "before": None,
        "after": {"ref": ref["g-thanks"], "quote": "Confirmed: 45 days it is"},
        "action": "none",
        "draft": None,
    }
    result = verify_brief(_raw([settled], [update]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert result["attention"] == []
    assert [u["title"] for u in result["updates"]] == ["Payment term confirmed"]
    # While a request is still open, the same update is held back.
    still_open = verify_brief(
        _raw([_reply_item(packet)], [update]), packet, owner_user_id=OWNER, account=ACCOUNT
    )
    assert still_open["updates"] == []
    assert still_open["rejected"] == {"update_on_attention_thread": 1}


def test_the_model_is_told_how_much_of_a_long_conversation_it_was_not_shown():
    rows = [_row("g-long", thread="th-long", text="Please confirm.", day=20)]
    packet = build_packet(rows, now=NOW, sizes={"th-long": 9})
    prompt = json.loads(model_prompt(packet))
    assert prompt["conversations_shown_in_part"] == [
        {"thread": "t1", "earlier_messages_not_shown": 8}
    ]
    whole = json.loads(model_prompt(build_packet(rows, now=NOW, sizes={"th-long": 1})))
    assert "conversations_shown_in_part" not in whole
    cut = build_packet([{**rows[0], "text_cut": True}], now=NOW)
    assert json.loads(model_prompt(cut))["messages"][0]["text_cut"] is True


def test_a_date_the_mail_does_not_state_is_dropped_but_the_item_stays():
    cases = (
        {"date": "2026-11-23", "date_text": "21 Nov", "role": "promised"},  # text names another day
        {"date": "2026-11-21", "date_text": "21 December", "role": "promised"},  # not in the mail
        {"date": "2026-11-21", "date_text": "tomorrow", "role": "promised"},  # not a date
    )
    for due in cases:
        _packet, result = _verify(_raw([_follow_up(due=due)]), _promise_rows())
        [item] = result["attention"]
        assert item["due"] is None


def test_a_term_is_shown_only_when_the_message_states_it_exactly():
    rows = [
        _row(
            "g-ask",
            thread="th-a",
            name="Morgan Lee",
            text="Could you choose a payment term of 30 to 45 days for the contract?",
            day=20,
        )
    ]
    base = {
        "kind": "reply",
        "thread": "t1",
        "title": "Choose the payment term",
        "reason": "Morgan needs a payment term from you.",
        "context": None,
        "evidence": [{"ref": "m1", "quote": "choose a payment term of 30 to 45 days"}],
        "due": None,
        "draft": None,
    }
    _packet, supported = _verify(_raw([{**base, "term": "30 to 45 days"}]), rows)
    _packet, invented = _verify(_raw([{**base, "term": "60 days net"}]), rows)
    assert supported["attention"][0]["term"] == "30 to 45 days"
    assert invented["attention"][0]["term"] is None


def test_a_suggested_draft_cannot_introduce_a_link_or_a_new_number():
    safe = "Could you send the final brand assets when you can? Thank you."
    for text, kept in (
        (safe, True),
        ("Please send them by 30 Nov via https://example.com/upload", False),
        ("We can pay 9,000 on delivery.", False),
        ("Write to me at me@example.com", False),
    ):
        _packet, result = _verify(_raw([_follow_up(draft=text)]), _promise_rows())
        assert (result["attention"][0]["action"]["draft"] == text) is kept


def test_a_suggested_reply_that_only_thanks_is_not_offered_but_the_card_stays():
    generic = "Thank you for reaching out about the brand assets."
    _packet, generic_result = _verify(_raw([_follow_up(draft=generic)]), _promise_rows())
    [card] = generic_result["attention"]
    # Nothing is better than a reply that answers nothing: the owner asks One to write it from the thread.
    assert card["action"]["draft"] is None
    assert card["title"] == "Get the final brand assets"
    assert generic_result["repaired"]["draft_without_next_step"] == 1

    asks = "Could you send the final brand assets when you can? Thank you."
    _packet, asked_result = _verify(_raw([_follow_up(draft=asks)]), _promise_rows())
    assert asked_result["attention"][0]["action"]["draft"] == asks
    assert "draft_without_next_step" not in asked_result["repaired"]


_THREAD = "Hi, I will send the final brand assets by 21 Nov. Thanks, Maya"


@pytest.mark.parametrize(
    ("written", "shown"),
    [
        # What the prompt asks for is kept as written.
        (
            "Could you send the assets when you can? Thank you.",
            "Could you send the assets when you can? Thank you.",
        ),
        ("Thank you, Priya.", "Thank you, Priya."),
        ("May I ask when it will arrive?", "May I ask when it will arrive?"),
        ("Could you send them by 21 Nov?", "Could you send them by 21 Nov?"),
        # A greeting line and a signature are not part of the message: they are taken off.
        (
            "Hi Maya,\nCould you send the assets when you can?",
            "Could you send the assets when you can?",
        ),
        ("Dear Maya:\nCould you send the assets?", "Could you send the assets?"),
        ("Could you send the assets?\nThanks,\nAlex", "Could you send the assets?"),
        ("Could you send the assets?\nBest regards\nAlex Morgan", "Could you send the assets?"),
        ("Hello,\nCould you send the assets?\nKind regards,", "Could you send the assets?"),
    ],
)
def test_a_draft_follows_the_prompts_rules_in_code_not_by_the_models_good_behaviour(written, shown):
    assert mail_overview_brief._safe_draft(written, _THREAD) == shown


@pytest.mark.parametrize(
    "written",
    [
        "One. Two. Three. Four.",  # more than three sentences
        "Could you send them? Thanks. I will wait. Please confirm.",
        "Could you send them by Friday?",  # a day the thread never says
        "I will check back tomorrow.",
        "Could you confirm by May 5?",
        "Let us settle this in December.",
        "Hi Maya,",  # nothing is left once the greeting is off
        "Could you send them? https://example.com",
        "Could you send them for 9,000?",  # an amount the thread never says
    ],
)
def test_a_draft_that_breaks_a_rule_is_dropped_not_shown(written):
    assert mail_overview_brief._safe_draft(written, _THREAD) is None


def test_a_date_the_thread_already_says_may_be_used_in_a_draft():
    thread = "Please reply by Friday. The offer ends in March."
    assert (
        mail_overview_brief._safe_draft("I will reply by Friday.", thread)
        == "I will reply by Friday."
    )
    assert mail_overview_brief._safe_draft("I will reply by Monday.", thread) is None


def test_copy_carrying_a_link_or_an_address_is_refused():
    for field in ("title", "reason"):
        for bad in (
            "Open https://evil.example/now",
            "Mail billing@evil.example today",
            "<b>Urgent</b>",
        ):
            _packet, result = _verify(_raw([_follow_up(**{field: bad})]), _promise_rows())
            assert result["attention"] == []


# --- updates -----------------------------------------------------------------------


def _approval_rows():
    return [
        _row(
            "g-sent",
            thread="th-p",
            direction="sent",
            name="You",
            address="owner@example.com",
            subject="Proposal",
            text="Attached is our proposal for the project scope.",
            day=20,
        ),
        _row(
            "g-yes",
            thread="th-p",
            name="Priya Nair",
            address="priya@example.com",
            subject="Re: Proposal",
            text="Approved. Scope and Rs 2.4 lakh budget confirmed. Thanks, Priya",
            day=22,
        ),
    ]


def _approval(packet, **over):
    ref = {m.message_id: m.ref for m in packet.messages}
    item = {
        "kind": "approval",
        "thread": next(m.thread for m in packet.messages if m.message_id == "g-yes"),
        "title": "Proposal approved",
        "line": "Scope and Rs 2.4 lakh budget confirmed.",
        "before": {"ref": ref["g-sent"], "quote": "Attached is our proposal for the project scope"},
        "after": {"ref": ref["g-yes"], "quote": "Approved. Scope and Rs 2.4 lakh budget confirmed"},
        "action": "thank",
        "draft": "Thank you, Priya.",
    }
    item.update(over)
    return item


def test_an_approval_needs_the_owners_message_and_the_replys_own_words():
    packet = build_packet(_approval_rows(), now=NOW)
    result = verify_brief(
        _raw(updates=[_approval(packet)]), packet, owner_user_id=OWNER, account=ACCOUNT
    )

    [update] = result["updates"]
    assert (update["kind"], update["person"], update["on"]) == (
        "approval",
        "Priya Nair",
        "2026-11-22",
    )
    assert [row["direction"] for row in update["evidence"]] == ["sent", "received"]
    # "Thank Priya" prepares a draft on the approving message itself.
    assert update["action"]["kind"] == "thank"
    assert open_source_id(update["action"]["source_id"], owner_user_id=OWNER).message_id == "g-yes"
    assert update["action"]["draft"] == "Thank you, Priya."


def test_an_approval_without_evidence_of_approval_is_refused():
    packet = build_packet(_approval_rows(), now=NOW)
    ref = {m.message_id: m.ref for m in packet.messages}
    # The model asserts approval, but quotes a message that does not say it.
    paraphrased = _approval(
        packet,
        line="The client accepted the proposal.",  # no number, so only the quote can stop it
        after={"ref": ref["g-yes"], "quote": "The client has accepted the proposal"},
    )
    # Nothing of the owner's was put forward, so there is nothing to approve.
    no_owner_message = _approval(packet, before=None)
    # The "approval" comes from the owner's own message.
    from_owner = _approval(
        packet,
        after={"ref": ref["g-sent"], "quote": "Attached is our proposal for the project"},
        before={"ref": ref["g-sent"], "quote": "Attached is our proposal"},
    )
    for item in (paraphrased, no_owner_message, from_owner):
        result = verify_brief(_raw(updates=[item]), packet, owner_user_id=OWNER, account=ACCOUNT)
        assert result["updates"] == []


def _pickup_rows():
    return [
        _row(
            "g-moved",
            thread="th-m",
            name="Sharukhan",
            address="sharukhan@example.com",
            subject="Delivery schedule revised",
            text=(
                "The Birch sample pickup previously scheduled for December 1 at 09:00 IST "
                "has moved to December 2 at 11:00 IST. The booking is already updated; "
                "no confirmation is needed."
            ),
            day=22,
        )
    ]


def _self_stated_change(packet, **over):
    ref = next(m for m in packet.messages if m.message_id == "g-moved")
    item = {
        "kind": "change",
        "thread": ref.thread,
        "title": "Birch pickup moved",
        "line": "Pickup moved from 1 Dec 09:00 to 2 Dec 11:00 IST.",
        "before": None,
        "after": {
            "ref": ref.ref,
            "quote": "previously scheduled for December 1 at 09:00 IST has moved to December 2 at 11:00 IST",
        },
        "action": "none",
        "draft": None,
    }
    item.update(over)
    return item


def test_a_received_message_can_state_its_own_change():
    packet = build_packet(_pickup_rows(), now=NOW)
    result = verify_brief(
        _raw(updates=[_self_stated_change(packet)]), packet, owner_user_id=OWNER, account=ACCOUNT
    )

    [update] = result["updates"]
    assert (update["kind"], update["person"], update["on"]) == ("change", "Sharukhan", "2026-11-22")
    # Only the one message is cited, and the card opens exactly that message.
    [evidence] = update["evidence"]
    assert evidence["direction"] == "received"
    assert open_source_id(evidence["source_id"], owner_user_id=OWNER).message_id == "g-moved"
    assert update["action"] == {"kind": "none", "source_id": None, "draft": None}


def test_a_change_without_an_earlier_message_must_quote_what_changed():
    packet = build_packet(_pickup_rows(), now=NOW)
    # The quote states no date, time or amount, so there is nothing that changed to compare.
    no_numbers = _self_stated_change(
        packet,
        line="The pickup was rescheduled.",
        after={
            "ref": next(m.ref for m in packet.messages),
            "quote": "The booking is already updated; no confirmation is needed",
        },
    )
    result = verify_brief(_raw(updates=[no_numbers]), packet, owner_user_id=OWNER, account=ACCOUNT)
    # What the message says is still quoted and true, so it is kept as the plain update it can be
    # proven to be. It is never drawn as a change, and nothing makes the conversation "unverified".
    [update] = result["updates"]
    assert update["kind"] == "received"
    assert result["rejected"] == {"change_shown_as_update": 1}
    assert not result.get("incomplete")
    # An update that is not a change still does not need an earlier message.
    received = _self_stated_change(packet, kind="received")
    result = verify_brief(_raw(updates=[received]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert [row["kind"] for row in result["updates"]] == ["received"]


def test_a_self_stated_change_still_cannot_invent_a_number():
    packet = build_packet(_pickup_rows(), now=NOW)
    inflated = _self_stated_change(packet, line="Pickup moved from 1 Dec 09:00 to 3 Dec 11:00 IST.")
    result = verify_brief(_raw(updates=[inflated]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert result["updates"] == []
    assert result["rejected"] == {"number_not_in_quote": 1}


def test_a_number_in_an_update_must_come_from_its_quotes():
    packet = build_packet(_approval_rows(), now=NOW)
    inflated = _approval(packet, line="Scope and Rs 3.4 lakh budget confirmed.")
    result = verify_brief(_raw(updates=[inflated]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert result["updates"] == []
    assert result["rejected"] == {"number_not_in_quote": 1}


def _order_found(subject="Your order FB9921", title="Collect order FB9921"):
    said = "Your order is ready at the shop and will be kept for you until 26 December 2026."
    row = _row(
        "o1",
        name="Fernbank Books",
        address="orders@fernbank.example.com",
        subject=subject,
        text=said,
    )
    packet = build_packet([row], now=NOW)
    proof = {"ref": packet.messages[0].ref, "quote": said}
    found = {"thread": packet.messages[0].thread, "title": title}
    line = "Kept at the shop until 26 December 2026."
    update = found | {"kind": "received", "line": line, "after": proof, "action": "none"}
    reminder = found | {
        "kind": "deadline",
        "reason": line,
        "date": "2026-12-26",
        "date_text": "26 December 2026",
        "evidence": [proof],
    }
    return mail_overview_brief.verify_items(
        _raw(updates=[update]) | {"reminders": [reminder]},
        packet,
        owner_user_id=OWNER,
        account=ACCOUNT,
    )


def test_an_order_number_from_the_subject_does_not_throw_the_finding_away():
    result = _order_found()
    assert [row["title"] for row in result["updates"]] == ["Collect order FB9921"]
    assert [row["event_date"] for row in result["reminders"]] == ["2026-12-26"]
    assert result["rejected"] == {}


@pytest.mark.parametrize(
    ("subject", "title"),
    [
        ("Your order FB9921", "Collect order FB9922"),
        # A reply carries the subject of an earlier email, which may no longer be true.
        ("Re: Your order FB9921", "Collect order FB9921"),
    ],
)
def test_a_number_the_cited_email_did_not_write_itself_is_still_refused(subject, title):
    result = _order_found(subject, title)
    assert result["updates"] == [] and result["reminders"] == []
    assert result["rejected"] == {"number_not_in_quote": 2}


def test_a_thank_you_is_offered_only_for_an_approval_or_confirmation():
    rows = [
        _row(
            "g-a",
            thread="th-c",
            direction="sent",
            name="You",
            text="Please confirm the venue date.",
            day=20,
        ),
        _row("g-b", thread="th-c", text="The venue moved the event from 12 Dec to 14 Dec.", day=22),
    ]
    packet = build_packet(rows, now=NOW)
    ref = {m.message_id: (m.ref, m.thread) for m in packet.messages}
    change = {
        "kind": "change",
        "thread": ref["g-b"][1],
        "title": "Event date moved",
        "line": "The event moved from 12 Dec to 14 Dec.",
        "before": {"ref": ref["g-a"][0], "quote": "Please confirm the venue date"},
        "after": {"ref": ref["g-b"][0], "quote": "moved the event from 12 Dec to 14 Dec"},
        "action": "thank",
        "draft": "Thanks!",
    }
    result = verify_brief(_raw(updates=[change]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert result["updates"][0]["action"] == {"kind": "none", "source_id": None, "draft": None}


def test_an_update_never_repeats_a_thread_already_needing_attention():
    packet = build_packet(
        _promise_rows()
        + [
            _row(
                "g-sent",
                thread="th-a",
                direction="sent",
                name="You",
                text="Thanks for the update.",
                day=18,
            ),
        ],
        now=NOW,
    )
    ref = {m.message_id: (m.ref, m.thread) for m in packet.messages}
    attention = _follow_up(
        thread=ref["g-promise"][1],
        evidence=[
            {"ref": ref["g-promise"][0], "quote": "I will send the final brand assets by 21 Nov"}
        ],
    )
    update = {
        "kind": "received",
        "thread": ref["g-promise"][1],
        "title": "Maya replied",
        "line": "Maya replied about assets.",
        "before": None,
        "after": {"ref": ref["g-promise"][0], "quote": "I will send the final brand assets"},
        "action": "none",
        "draft": None,
    }
    result = verify_brief(_raw([attention], [update]), packet, owner_user_id=OWNER, account=ACCOUNT)
    assert len(result["attention"]) == 1 and result["updates"] == []


def test_a_malformed_model_answer_yields_nothing_rather_than_an_error():
    packet = build_packet(_promise_rows(), now=NOW)
    for raw in (
        {},
        {"attention": "x", "updates": 5},
        {"attention": [None, 3, "s", {}], "updates": [[], {}]},
    ):
        result = verify_brief(raw, packet, owner_user_id=OWNER, account=ACCOUNT)
        assert result["attention"] == [] and result["updates"] == []


# --- the model's packet --------------------------------------------------------------


def test_the_model_sees_aliases_and_text_but_never_a_gmail_or_thread_id():
    packet = build_packet(_promise_rows(), now=NOW)
    prompt = model_prompt(packet)
    assert "g-promise" not in prompt and "th-a" not in prompt
    body = json.loads(prompt)
    assert body["messages"][0]["ref"] == "m1" and body["messages"][0]["thread"] == "t1"
    assert body["messages"][0]["from"] == "Maya Rao"
    assert "final brand assets" in body["messages"][0]["text"]


# --- through the real reader and a mocked Gmail ---------------------------------------


def _mailbox():
    return FakeGmail(
        listing={
            "messages": [{"id": "g-sent"}, {"id": "g-yes"}, {"id": "g-promise"}, {"id": "g-draft"}]
        },
        messages={
            "g-promise": _gmail_message(
                "g-promise",
                thread="th-a",
                subject="Brand assets",
                when=_ms(2026, 11, 19),
                text="Hi, I will send the final brand assets by 21 Nov. Thanks, Maya",
            ),
            "g-sent": _gmail_message(
                "g-sent",
                thread="th-p",
                labels=("SENT",),
                sender="Owner <owner@example.com>",
                to="Priya Nair <priya@example.com>",
                subject="Proposal",
                when=_ms(2026, 11, 20),
                text="Attached is our proposal for the project scope.",
            ),
            "g-yes": _gmail_message(
                "g-yes",
                thread="th-p",
                sender="Priya Nair <priya@example.com>",
                subject="Re: Proposal",
                when=_ms(2026, 11, 22),
                text="Approved. Scope and Rs 2.4 lakh budget confirmed. Thanks, Priya",
            ),
            "g-draft": _gmail_message(
                "g-draft",
                thread="th-d",
                labels=("DRAFT",),
                text="A half written draft nobody has sent",
            ),
        },
    )


async def _brief(fake, runner, **extra):
    prompts = []

    async def run(prompt, user, token):
        prompts.append((prompt, user, token))
        return await runner(prompt)

    result = await build_brief(
        gmail=_Gmail(),
        user_id=OWNER,
        consent_token="vault-token",  # noqa: S106 - synthetic authority fixture
        expected_account=None,
        reader_factory=fake.factory(),
        runner=run,
        clock=lambda: NOW,
        **extra,
    )
    return result, prompts


async def test_the_brief_reads_only_and_returns_verified_items_for_the_connected_mailbox():
    fake = _mailbox()

    async def answer(prompt):
        packet = json.loads(prompt)
        ref = {m["subject"]: m for m in packet["messages"]}
        promise, sent, yes = ref["Brand assets"], ref["Proposal"], ref["Re: Proposal"]
        return _raw(
            [
                _follow_up(
                    thread=promise["thread"],
                    evidence=[
                        {
                            "ref": promise["ref"],
                            "quote": "I will send the final brand assets by 21 Nov",
                        }
                    ],
                )
            ],
            [
                {
                    "kind": "approval",
                    "thread": yes["thread"],
                    "title": "Proposal approved",
                    "line": "Scope and Rs 2.4 lakh budget confirmed.",
                    "before": {
                        "ref": sent["ref"],
                        "quote": "Attached is our proposal for the project scope",
                    },
                    "after": {
                        "ref": yes["ref"],
                        "quote": "Approved. Scope and Rs 2.4 lakh budget confirmed",
                    },
                    "action": "thank",
                    "draft": None,
                }
            ],
        )

    result, prompts = await _brief(fake, answer)

    assert result["account"] == ACCOUNT
    assert [item["title"] for item in result["attention"]] == ["Get the final brand assets"]
    assert [item["title"] for item in result["updates"]] == ["Proposal approved"]
    assert result["coverage"]["messages"] == 3  # the draft is not mail the owner received or sent
    assert fake.methods == {"GET"}
    # The model call got the owner's authority and only the aliased packet.
    [(prompt, user, token)] = prompts
    assert (user, token) == (OWNER, "vault-token")
    for private in (
        "g-promise",
        "g-yes",
        "g-sent",
        "g-draft",
        "thread-",
        "th-a",
        "A half written draft",
    ):
        assert private not in prompt


async def test_the_same_mail_is_not_sent_to_the_model_twice_in_a_row():
    fake = _mailbox()
    calls = []

    async def answer(prompt):
        calls.append(prompt)
        return _raw()

    await _brief(fake, answer)
    await _brief(fake, answer)
    assert len(calls) == 1


class _MovingMailbox(FakeGmail):
    """A mailbox that also answers Gmail's profile, whose historyId moves when the mailbox changes."""

    def __init__(self, history: str | None = "1001", **kwargs):
        super().__init__(**kwargs)
        self.history = history

    def handler(self, request):
        if request.url.path.endswith("/profile"):
            self.requests.append(request)
            if self.history is None:
                return _response({"error": {"code": 500}}, status=500)
            return _response({"emailAddress": "owner@example.com", "historyId": self.history})
        return super().handler(request)

    @property
    def mailbox_reads(self):
        """Listings and message fetches: everything except the one small profile request."""
        return [r for r in self.requests if not r.url.path.endswith("/profile")]


def _moving(history: str | None = "1001"):
    base = _mailbox()
    return _MovingMailbox(
        history=history, listing=base.listing, messages=base.messages, missing=base.missing
    )


async def test_an_unchanged_mailbox_is_not_read_again_and_the_model_is_not_asked_again():
    fake = _moving()
    calls = []

    async def answer(prompt):
        calls.append(prompt)
        return _raw()

    first, _ = await _brief(fake, answer)
    reads_after_first = len(fake.mailbox_reads)
    assert reads_after_first > 0 and len(calls) == 1

    second, _ = await _brief(fake, answer)
    # Same historyId, window and mailbox: only the profile was asked, nothing else was read.
    assert len(fake.mailbox_reads) == reads_after_first
    assert len(calls) == 1
    assert second == first


async def test_a_mailbox_that_changed_is_read_and_assessed_again():
    fake = _moving("1001")
    calls = []

    async def answer(prompt):
        calls.append(prompt)
        return _raw()

    await _brief(fake, answer)
    reads = len(fake.mailbox_reads)
    fake.history = "1002"  # new mail, a send, a label or a delete
    await _brief(fake, answer)
    assert len(fake.mailbox_reads) > reads
    # The text is unchanged, so the digest cache still spares the model call.
    assert len(calls) == 1


async def test_a_different_look_back_is_not_answered_from_another_windows_brief():
    fake = _moving()

    async def answer(prompt):
        return _raw()

    await _brief(fake, answer, windows=_Windows(7))
    reads = len(fake.mailbox_reads)
    await _brief(fake, answer, windows=_Windows(30))
    assert len(fake.mailbox_reads) > reads
    assert _queried_days(fake) == ["7d", "30d"]


async def test_when_gmail_cannot_say_where_the_mailbox_stands_the_brief_is_built_the_ordinary_way():
    fake = _moving(history=None)
    calls = []

    async def answer(prompt):
        calls.append(prompt)
        return _raw()

    await _brief(fake, answer)
    reads = len(fake.mailbox_reads)
    await _brief(fake, answer)
    assert len(fake.mailbox_reads) > reads  # never skipped on a guess
    assert len(calls) == 1  # the digest cache still spares the model


def _queried_days(fake):
    """The look-back each listing asked Gmail for, as `newer_than:Nd`."""
    return [
        request.url.params["q"].split("newer_than:")[1].split()[0]
        for request in fake.requests
        if request.url.path.endswith("/messages") and "q" in request.url.params
    ]


class _Windows:
    """The window that stands for the mailbox, as the real store answers it."""

    def __init__(self, days):
        self.days = days

    async def load(self, user_id, account):
        return self.days


async def _answer_nothing(_prompt):
    return _raw()


@pytest.mark.parametrize("stored", [1, 7, 30, 90, 21])
async def test_a_shared_mailbox_is_read_over_the_window_that_stands_for_it_and_nobody_is_asked(
    stored,
):
    fake = _mailbox()

    result, _ = await _brief(fake, _answer_nothing, windows=_Windows(stored))

    assert _queried_days(fake) == [f"{stored}d"]
    assert result["coverage"]["window_days"] == stored
    # There is no question to answer: the answer carries no window to wait for.
    assert "window" not in result


class _ConnectionRows:
    """A Gmail service with one connection row. Anything written to it is recorded."""

    def __init__(self, row):
        self.row = row
        self.writes = []
        self.db = self

    def _fetch_connection_row(self, *, user_id):
        return dict(self.row) if self.row and self.row["user_id"] == user_id else None

    def execute_raw(self, sql, params):
        self.writes.append((" ".join(sql.split()), params))
        if self.row["user_id"] != params["user_id"] or self.row["google_sub"] != params["account"]:
            return SimpleNamespace(data=[])
        if (
            "overview_scan_window_days IS NULL" in sql
            and self.row.get("overview_scan_window_days") is not None
            and self.row.get("overview_scan_window_account") == params["account"]
        ):
            return SimpleNamespace(data=[])
        self.row.update(
            overview_scan_window_days=params["days"],
            overview_scan_window_account=params["account"],
            overview_scan_window_chosen_at="stored",
        )
        return SimpleNamespace(data=[{"overview_scan_window_days": params["days"]}])


def _connection(**over):
    return {"user_id": OWNER, "google_sub": "acct-1", **over}


async def test_shared_default_is_saved_before_gmail_and_visible_to_the_rollback_reader():
    from hushh_mcp.services.mail_overview_window import ConnectionRowStore

    fake = _mailbox()
    rows = _ConnectionRows(_connection(google_sub=ACCOUNT, overview_scan_window_days=None))
    store = ConnectionRowStore(rows)

    checked = []

    async def on_stage(stage, _details):
        if stage == "reading":
            # Predecessor logic requires a saved range for the connected Google subject.
            checked.append((len(fake.requests), dict(rows.row)))

    result, _ = await _brief(fake, _answer_nothing, windows=store, on_stage=on_stage)
    [(requests, rollback_row)] = checked
    assert requests == 0
    assert rollback_row["overview_scan_window_account"] == rollback_row["google_sub"] == ACCOUNT
    assert rollback_row["overview_scan_window_days"] == 7
    assert rollback_row["overview_scan_window_chosen_at"]
    assert _queried_days(fake) == ["7d"]
    assert result["coverage"]["window_days"] == 7 and "window" not in result
    assert await store.load(OWNER, ACCOUNT) == 7
    assert len(rows.writes) == 1


@pytest.mark.parametrize("stored", [1, 7, 30, 90, 21])
async def test_the_connection_row_store_keeps_an_existing_window_and_never_resets_it(stored):
    from hushh_mcp.services.mail_overview_window import ConnectionRowStore

    row = _connection(overview_scan_window_days=stored, overview_scan_window_account="acct-1")
    rows = _ConnectionRows(row)
    store = ConnectionRowStore(rows)
    assert await store.load(OWNER, "acct-1") == stored
    assert await store.load(OWNER, "acct-1", initial_days=7) == stored
    assert rows.writes == [] and rows.row == row


async def test_a_second_google_account_starts_at_7_days_whatever_the_first_one_kept():
    from hushh_mcp.services.mail_overview_window import ConnectionRowStore

    row = _connection(overview_scan_window_days=30, overview_scan_window_account="acct-1")
    rows = _ConnectionRows(row)
    store = ConnectionRowStore(rows)
    assert await store.load(OWNER, "acct-1") == 30
    rows.row = {**row, "google_sub": "acct-2"}
    assert await store.load(OWNER, "acct-2") == 7
    assert row["overview_scan_window_days"] == 30


async def test_the_connection_row_store_reads_the_default_where_the_database_has_no_columns_yet():
    from hushh_mcp.services.mail_overview_window import ConnectionRowStore

    store = ConnectionRowStore(_ConnectionRows(_connection()))
    assert await store.load(OWNER, "acct-1") == mail_overview.BRIEF_WINDOW_DAYS
    with pytest.raises(MailOverviewError, match="ACCOUNT_CHANGED"):
        await store.load("someone-else", "acct-1")


def test_the_shared_and_private_scans_share_their_windows_and_their_default():
    from hushh_mcp.services.pod_mail_sync_state import DEFAULT_WINDOW_DAYS, WINDOW_CHOICES

    assert tuple(mail_overview.BRIEF_WINDOW_CHOICES) == tuple(WINDOW_CHOICES)
    assert mail_overview.BRIEF_WINDOW_MAX_DAYS == max(WINDOW_CHOICES)
    assert mail_overview.BRIEF_FIRST_WINDOW_DAYS == DEFAULT_WINDOW_DAYS == 7


async def test_an_empty_window_asks_the_model_nothing():
    fake = FakeGmail(listing={"messages": []})
    calls = []

    async def answer(prompt):
        calls.append(prompt)
        return _raw()

    result, _ = await _brief(fake, answer)
    assert result["attention"] == [] and result["updates"] == [] and calls == []


async def test_the_brief_refuses_a_different_account_and_never_reads_for_it():
    fake = _mailbox()
    with pytest.raises(MailOverviewError) as failure:
        await build_brief(
            gmail=_Gmail(),
            user_id=OWNER,
            consent_token="t",  # noqa: S106 - synthetic authority fixture
            expected_account="another-account",
            reader_factory=fake.factory(),
            runner=lambda *_: None,
            clock=lambda: NOW,
        )
    assert failure.value.code == "ACCOUNT_CHANGED"
    assert fake.requests == []


async def test_a_model_failure_is_a_typed_retryable_error_and_leaves_no_busy_lock():
    fake = _mailbox()

    async def broken(_prompt):
        raise MailOverviewError(
            "BRIEF_UNAVAILABLE", "One can't check your mail right now. Try again.", 503
        )

    with pytest.raises(MailOverviewError) as failure:
        await _brief(fake, broken)
    assert (failure.value.code, failure.value.status_code) == ("BRIEF_UNAVAILABLE", 503)

    async def fine(_prompt):
        return _raw()

    await _brief(_mailbox(), fine)  # the failed attempt did not strand the owner


async def test_the_kill_switch_turns_the_brief_off_without_touching_gmail(monkeypatch):
    monkeypatch.setenv("KAI_MAIL_OVERVIEW_BRIEF_ENABLED", "false")
    fake = _mailbox()
    with pytest.raises(MailOverviewError) as failure:
        await _brief(fake, lambda _p: None)
    assert failure.value.code == "BRIEF_UNAVAILABLE"
    assert fake.requests == []


# --- recently completed --------------------------------------------------------------


def _sent_mailbox():
    return FakeGmail(
        messages={
            "g-real": _gmail_message(
                "g-real",
                labels=("SENT",),
                sender="Owner <owner@example.com>",
                to="Priya Nair <priya@example.com>",
                subject="Re: Pricing sheet",
                when=_ms(2026, 11, 22, 9),
                attachments=("pricing.pdf",),
            ),
            "g-plain": _gmail_message(
                "g-plain",
                labels=("SENT",),
                sender="Owner <owner@example.com>",
                to="Sam Lee <sam@example.com>",
                subject="Quick note",
                when=_ms(2026, 11, 21, 9),
            ),
            "g-draft": _gmail_message(
                "g-draft",
                labels=("DRAFT",),
                sender="Owner <owner@example.com>",
                to="Priya <priya@example.com>",
                subject="Not sent",
                attachments=("secret.pdf",),
            ),
            "g-received": _gmail_message(
                "g-received", labels=("INBOX",), subject="Something that arrived"
            ),
        },
        missing=("g-other-account",),
    )


async def _completed(fake, ids):
    async def recorded(user_id, since, limit):
        assert user_id == OWNER and limit == 10
        return ids

    return await completed_items(
        gmail=_Gmail(),
        user_id=OWNER,
        expected_account=None,
        reader_factory=fake.factory(),
        recorded=recorded,
        clock=lambda: NOW,
    )


async def test_completed_needs_a_recorded_send_found_in_this_mailbox_with_the_sent_label():
    fake = _sent_mailbox()
    result = await _completed(
        fake, ["g-real", "g-draft", "g-received", "g-other-account", "g-plain"]
    )

    assert [item["title"] for item in result["items"]] == [
        "Pricing sheet sent to Priya",
        "Quick note sent to Sam",
    ]
    # A draft, a received message and another account's message are never "completed".
    rendered = json.dumps(result)
    for absent in ("Not sent", "secret.pdf", "Something that arrived"):
        assert absent not in rendered
    # Each item opens the exact sent message, and only reads were made.
    ids = [
        open_source_id(item["source_id"], owner_user_id=OWNER).message_id
        for item in result["items"]
    ]
    assert ids == ["g-real", "g-plain"]
    assert fake.methods == {"GET"}


async def test_an_attachment_is_mentioned_only_when_the_sent_message_has_it():
    result = await _completed(_sent_mailbox(), ["g-real", "g-plain"])
    with_file, without = result["items"]
    assert with_file["line"] == "Attached: pricing.pdf"
    assert without["line"] is None


async def test_no_recorded_send_means_nothing_completed_and_no_mailbox_read():
    fake = _sent_mailbox()
    result = await _completed(fake, [])
    assert result == {"account": ACCOUNT, "items": []}
    assert fake.requests == []


async def test_completed_refuses_a_different_account_before_any_read():
    fake = _sent_mailbox()

    async def recorded(*_args):
        return ["g-real"]

    with pytest.raises(MailOverviewError) as failure:
        await completed_items(
            gmail=_Gmail(),
            user_id=OWNER,
            expected_account="another-account",
            reader_factory=fake.factory(),
            recorded=recorded,
            clock=lambda: NOW,
        )
    assert failure.value.code == "ACCOUNT_CHANGED"
    assert fake.requests == []


def test_only_a_successful_send_record_can_be_listed():
    sql = " ".join(mail_overview_brief._SENT_SQL.split())
    assert "state = 'sent'" in sql
    assert "gmail_message_id IS NOT NULL" in sql
    assert "sent_at IS NOT NULL" in sql
    for other in (
        "prepared",
        "sending",
        "failed",
        "outcome_unknown",
        "expired",
        "cancelled",
        "scheduled",
    ):
        assert other not in sql


async def test_the_send_ledger_query_is_scoped_to_the_owner_and_a_window(monkeypatch):
    seen = {}

    class Conn:
        async def fetch(self, sql, *args):
            seen["args"] = args
            return [
                {"gmail_message_id": "g-real", "sent_at": NOW},
                {"gmail_message_id": "g-real", "sent_at": NOW},
            ]

    class Acquire:
        async def __aenter__(self):
            return Conn()

        async def __aexit__(self, *_):
            return False

    class Pool:
        def acquire(self):
            return Acquire()

    async def pool():
        return Pool()

    monkeypatch.setattr(mail_overview_brief, "get_pool", pool)
    ids = await mail_overview_brief._recorded_sends(OWNER, NOW, 10)
    assert ids == ["g-real"]  # a repeat of one message is one item
    assert seen["args"] == (OWNER, NOW, 10)


# --- a window too large to read in one pass -------------------------------------------


class _HonestListing(FakeGmail):
    """Gmail honors maxResults; the shared fake returns whatever it was given."""

    def handler(self, request):
        if request.url.path.endswith("/messages"):
            self.requests.append(request)
            limit = int(request.url.params.get("maxResults", "100"))
            entries = self.listing["messages"]
            page = {"messages": entries[:limit]}
            if len(entries) > limit:
                page["nextPageToken"] = "next"
            return _response(page)
        return super().handler(request)


def _big_mailbox(count=14, size=2600):
    ids = [f"g-{n}" for n in range(count)]
    return _HonestListing(
        listing={"messages": [{"id": identity} for identity in ids]},
        messages={
            identity: _gmail_message(
                identity,
                thread=f"th-{n}",
                subject=f"Note {n}",
                text=("word " * (size // 5)),
                when=_ms(2026, 11, 20, 8 + n % 10),
            )
            for n, identity in enumerate(ids)
        },
    )


async def test_a_window_too_large_to_read_is_read_again_smaller_not_failed(monkeypatch):
    fake = _big_mailbox()
    monkeypatch.setattr(gmail_metadata_reader, "_BODY_BUDGET", 44_000)
    seen = []

    async def answer(prompt):
        seen.append(json.loads(prompt))
        return _raw()

    result, _ = await _brief(fake, answer)

    # The full pass did not fit; the smaller one did, and the answer says how much was really checked.
    assert len(seen) == 1 and len(seen[0]["messages"]) == 10
    assert result["coverage"]["messages"] == 10
    assert result["coverage"]["may_be_partial"] is True
    assert fake.methods == {"GET"}


async def test_a_window_too_large_even_when_small_fails_honestly(monkeypatch):
    fake = _big_mailbox()
    monkeypatch.setattr(gmail_metadata_reader, "_BODY_BUDGET", 6_000)

    async def answer(_prompt):
        raise AssertionError("the model must not run on an unread window")

    with pytest.raises(MailOverviewError) as failure:
        await _brief(fake, answer)
    assert (failure.value.code, failure.value.status_code) == ("BRIEF_UNAVAILABLE", 503)


async def test_a_model_that_outlasts_the_brief_deadline_ends_as_the_typed_timeout(monkeypatch):
    # UAT, Nov 26: a brief that needed more than the web proxy's 45 s reached the
    # screen as a bare gateway 504. The model call itself now ends first, typed.
    import asyncio

    async def never_finishes(**_kwargs):
        await asyncio.sleep(30)

    monkeypatch.setattr(mail_overview_brief, "run_email_gene", never_finishes)
    monkeypatch.setattr(mail_overview_brief, "_BRIEF_DEADLINE_SECONDS", 0.05)
    with pytest.raises(MailOverviewError) as failure:
        await mail_overview_brief._run_gene("{}", "owner", "token")
    assert (failure.value.code, failure.value.status_code) == ("BRIEF_TIMEOUT", 504)


def test_the_repeat_prompt_says_what_code_rejected_and_the_first_prompt_says_nothing():
    from hushh_mcp.services.mail_overview_brief import CORRECTION_TEXT, model_prompt

    packet = build_packet(_pickup_rows(), now=NOW)
    alias = packet.messages[0].thread
    first = json.loads(model_prompt(packet))
    assert "corrections" not in first
    again = json.loads(
        model_prompt(packet, None, {alias: ["number_not_in_quote", "not_a_known_code"]})
    )
    assert again["corrections"] == [
        {"thread": alias, "fix": [CORRECTION_TEXT["number_not_in_quote"]]}
    ]
    assert "rejected by code" in again["corrections_note"]
    # A code without a rule adds nothing, and no mail text ever reaches the correction.
    assert "corrections" not in json.loads(
        model_prompt(packet, None, {alias: ["not_a_known_code"]})
    )


async def test_the_brief_reports_which_step_it_is_on_and_never_any_mail_content():
    fake = _mailbox()
    seen: list[tuple[str, dict]] = []

    async def stage(name, detail):
        seen.append((name, detail))

    async def answer(prompt):
        return _raw()

    await _brief(fake, answer, on_stage=stage)

    assert [name for name, _ in seen] == ["reading", "assessing"]
    # A step and at most a count: no subject, sender, quote or address can be in a stage.
    assert seen[0][1] == {}
    assert set(seen[1][1]) == {"messages"} and seen[1][1]["messages"] > 0


async def test_a_progress_report_that_fails_never_fails_the_brief():
    fake = _mailbox()

    async def stage(name, detail):
        raise RuntimeError("the socket closed")

    async def answer(prompt):
        return _raw()

    result, _ = await _brief(fake, answer, on_stage=stage)

    assert result["attention"] == [] and "coverage" in result


def test_brief_gives_the_writer_a_clock_for_events_earlier_the_same_day():
    instant = datetime.fromisoformat("2026-12-15T18:45:00+05:30")
    packet = build_packet([], now=instant)
    assert json.loads(model_prompt(packet))["as_of"] == "2026-12-15T13:15+00:00"


async def test_shared_history_choice_persists_in_both_directions_on_verified_account_only():
    from hushh_mcp.services.mail_overview_window import ConnectionRowStore

    rows = _ConnectionRows(_connection(overview_scan_window_days=None))
    store = ConnectionRowStore(rows)
    assert await store.load(OWNER, "acct-1") == 7
    for days in [90, 30, 7]:
        assert await store.change(OWNER, "acct-1", days) == days
        assert await store.load(OWNER, "acct-1") == days
        sql, params = rows.writes[-1]
        assert "status = 'connected' AND revoked = FALSE" in sql
        assert params == {"account": "acct-1", "user_id": OWNER, "days": days}
    with pytest.raises(MailOverviewError):
        await store.change(OWNER, "other", 30)
    with pytest.raises(MailOverviewError):
        await store.change(OWNER, "acct-1", 180)
    assert len(rows.writes) == 4


async def test_shared_bootstrap_history_change_and_cached_recheck_report_the_verified_timestamp():
    from hushh_mcp.services.mail_overview_window import ConnectionRowStore

    fake = _moving()
    rows = _ConnectionRows(_connection(google_sub=ACCOUNT, overview_scan_window_days=None))
    store = ConnectionRowStore(rows)

    async def run(_prompt, _user, _token):
        return _raw()

    for step, (choice, expected) in enumerate([(None, 7), (30, 30), (None, 30), (7, 7)]):
        checked = NOW + timedelta(minutes=step)
        result = await build_brief(
            gmail=_Gmail(),
            user_id=OWNER,
            consent_token="fixture",  # noqa: S106
            expected_account=ACCOUNT,
            reader_factory=fake.factory(),
            runner=run,
            clock=lambda checked=checked: checked,
            windows=store,
            history_days=choice,
        )
        assert result["coverage"]["window_days"] == expected
        assert result["coverage"]["sync_complete"]
        assert result["last_synced_at"] == int(checked.timestamp())
    assert [params["days"] for _, params in rows.writes] == [7, 30, 7]
    assert _queried_days(fake) == ["7d", "30d"]
