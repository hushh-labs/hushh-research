"""The same request arriving more than once is one card with a count; different asks stay apart."""

from __future__ import annotations

from datetime import datetime, timezone

from hushh_mcp.services.mail_overview_brief import build_packet, verify_brief
from hushh_mcp.services.mail_repeats import merge_repeats

OWNER = "owner"
ACCOUNT = "synthetic-account"
NOW = datetime(2026, 11, 26, 9, 0, tzinfo=timezone.utc)
ASK = "Could you send the signed vendor agreement by 28 Nov so legal can file it"


def _row(
    identity,
    *,
    thread,
    name="Priya Nair",
    address="priya@example.com",
    subject="Vendor agreement",
    text=ASK,
    day=20,
    direction="received",
):
    return {
        "message_id": identity,
        "thread_id": thread,
        "direction": direction,
        "from_name": name,
        "from_address": address,
        "to": "You",
        "subject": subject,
        "received_at": datetime(2026, 11, day, 10, tzinfo=timezone.utc).isoformat(),
        "unread": False,
        "text": text,
        "attachments": [],
    }


def _reply(
    ref,
    thread,
    title="Send the signed vendor agreement",
    quote=ASK,
    date="2026-11-28",
    date_text="28 Nov",
):
    return {
        "kind": "reply",
        "thread": thread,
        "title": title,
        "reason": "Priya needs the signed agreement from you.",
        "context": None,
        "evidence": [{"ref": ref, "quote": quote}],
        "due": {"date": date, "date_text": date_text, "role": "needed_by"} if date else None,
        "term": None,
        "draft": None,
        "status": "open",
        "resolution": None,
    }


def _verify(rows, attention_for):
    packet = build_packet(rows, now=NOW)
    ids = {m.message_id: (m.ref, m.thread) for m in packet.messages}
    raw = {"attention": attention_for(ids), "updates": [], "threads": [], "none_reason": ""}
    return verify_brief(raw, packet, owner_user_id=OWNER, account=ACCOUNT)


def test_three_replies_in_one_conversation_are_one_card_counted_three_times():
    rows = [_row(f"m{n}", thread="t1", day=20 + n) for n in range(3)]
    result = _verify(rows, lambda ids: [_reply(*ids["m2"])])
    assert len(result["attention"]) == 1
    assert result["attention"][0]["repeat_count"] == 3


def test_the_same_request_in_three_conversations_is_one_card_counted_three_times_with_the_newest_draft_target():
    rows = [
        _row(f"m{n}", thread=f"t{n}", day=20 + n, subject=f"Vendor agreement {n}") for n in range(3)
    ]
    packet = build_packet(rows, now=NOW)
    ids = {m.message_id: (m.ref, m.thread) for m in packet.messages}
    raw = {
        "attention": [
            _reply(ids[f"m{n}"][0], ids[f"m{n}"][1], title="Send the signed vendor agreement")
            for n in range(3)
        ],
        "updates": [],
        "threads": [],
        "none_reason": "",
    }
    result = verify_brief(raw, packet, owner_user_id=OWNER, account=ACCOUNT)
    assert [card["repeat_count"] for card in result["attention"]] == [3]
    (card,) = result["attention"]
    # The draft replies to the newest message; the card keeps the oldest conversation's identity.
    newest = packet.by_ref(ids["m2"][0])
    assert newest is not None
    from hushh_mcp.services.mail_overview import seal_source_id

    assert card["action"]["source_id"] == seal_source_id(
        owner_user_id=OWNER, account=ACCOUNT, message_id="m2"
    )
    assert card["id"] != ""
    assert len(card["evidence"]) == 3


def test_a_forwarded_copy_in_a_conversation_with_no_card_is_counted_not_shown_again():
    rows = [
        _row("orig", thread="t1", day=20),
        _row(
            "fwd",
            thread="t2",
            name="Ravi Rao",
            address="ravi@example.com",
            subject="Fwd: Vendor agreement",
            text=f"FYI see below\n\n> {ASK}",
            day=21,
        ),
    ]
    result = _verify(rows, lambda ids: [_reply(*ids["orig"])])
    assert len(result["attention"]) == 1
    assert result["attention"][0]["repeat_count"] == 2


def test_two_sends_and_a_forwarded_copy_are_one_card_counted_three_times():
    rows = [
        _row("a", thread="t1", day=19),
        _row("b", thread="t2", day=20, subject="Vendor agreement (again)"),
        _row(
            "fwd",
            thread="t3",
            name="Ravi Rao",
            address="ravi@example.com",
            subject="Fwd: Vendor agreement",
            text=f"FYI see below\n\n> {ASK}",
            day=21,
        ),
    ]
    result = _verify(rows, lambda ids: [_reply(*ids["a"]), _reply(*ids["b"])])
    assert [card["repeat_count"] for card in result["attention"]] == [3]


def test_two_different_asks_that_share_a_subject_stay_two_cards():
    other = "Could you also send the signed vendor agreement by 5 Dec for the second site"
    rows = [
        _row("a", thread="t1", text=ASK, day=20),
        _row("b", thread="t2", text=other, day=21),
    ]
    result = _verify(
        rows,
        lambda ids: [
            _reply(*ids["a"]),
            _reply(ids["b"][0], ids["b"][1], quote=other, date="2026-12-05", date_text="5 Dec"),
        ],
    )
    assert len(result["attention"]) == 2
    assert all("repeat_count" not in card for card in result["attention"])


def test_a_different_person_asking_something_else_is_never_merged():
    rows = [
        _row("a", thread="t1", day=20),
        _row(
            "b",
            thread="t2",
            name="Sam Iyer",
            address="sam@example.com",
            text="Please confirm the venue booking by 28 Nov",
            day=21,
        ),
    ]
    result = _verify(
        rows,
        lambda ids: [
            _reply(*ids["a"]),
            _reply(
                ids["b"][0],
                ids["b"][1],
                title="Confirm the venue",
                quote="Please confirm the venue booking by 28 Nov",
            ),
        ],
    )
    assert len(result["attention"]) == 2


def _card(
    card_id,
    *,
    person="Priya Nair",
    title="Send the agreement",
    quote=ASK,
    on="2026-11-20",
    kind="reply",
    due="2026-11-28",
    level="routine",
    repeat=None,
    **extra,
):
    card = {
        "id": card_id,
        "kind": kind,
        "title": title,
        "reason": "Priya needs it.",
        "priority": {
            "level": level,
            **({"why": "It gates the filing."} if level != "routine" else {}),
        },
        "context": None,
        "person": person,
        "due": {"date": due, "role": "needed_by", "label": "Needed by 28 November"}
        if due
        else None,
        "term": None,
        "action": {"kind": "draft_reply", "source_id": f"ms1.{card_id}", "draft": None},
        "evidence": [
            {
                "source_id": f"ms1.{card_id}",
                "from": person,
                "on": on,
                "direction": "received",
                "quote": quote,
            }
        ],
        "obligations": [{"id": f"o_{card_id}", "status": "open"}],
        "_sort": [0, 1, -1.0],
    }
    if repeat:
        card["repeat_count"] = repeat
    card.update(extra)
    return card


def test_merging_keeps_the_oldest_id_the_newest_draft_target_the_strongest_priority_and_adds_the_counts():
    old = _card("att_old", on="2026-11-20", level="important", signals={"starred": True})
    new = _card(
        "att_new", on="2026-11-23", repeat=2, signals={"reaction": {"emoji": "👍", "by": "Maya"}}
    )
    (merged,) = merge_repeats([new, old])
    assert merged["id"] == "att_old"
    assert merged["action"]["source_id"] == "ms1.att_new"
    assert merged["priority"]["level"] == "important"
    assert merged["repeat_count"] == 3
    assert merged["signals"] == {"starred": True, "reaction": {"emoji": "👍", "by": "Maya"}}
    assert merged["evidence"][0]["source_id"] == "ms1.att_new"
    assert len(merged["evidence"]) == 2


def test_cards_that_differ_in_date_kind_or_mailbox_are_not_merged():
    base = _card("a")
    assert len(merge_repeats([base, _card("b", due="2026-12-05")])) == 2
    assert len(merge_repeats([base, _card("c", kind="follow_up")])) == 2
    assert (
        len(
            merge_repeats(
                [_card("d", origin={"account": "x"}), _card("e", origin={"account": "y"})]
            )
        )
        == 2
    )


def test_a_card_with_several_requests_is_never_merged_and_the_input_is_not_changed():
    several = _card("s", obligations=[{"id": "1", "status": "open"}, {"id": "2", "status": "open"}])
    other = _card("t")
    before = [dict(several), dict(other)]
    assert len(merge_repeats([several, other])) == 2
    assert [dict(several), dict(other)] == before
    pair = [_card("u"), _card("v", on="2026-11-22")]
    snapshot = [dict(card) for card in pair]
    merge_repeats(pair)
    assert pair == snapshot


def test_merged_proofs_stay_within_what_the_screen_can_read():
    cards = [_card(f"c{n}", on=f"2026-11-{10 + n:02d}", quote=ASK) for n in range(7)]
    (merged,) = merge_repeats(cards)
    assert len(merged["evidence"]) <= 4
    assert merged["repeat_count"] == 7


def test_the_private_ledger_shows_one_card_for_an_ask_saved_under_two_conversations():
    from hushh_mcp.services.pod_mail_sync_state import MailboxLedger

    ledger = MailboxLedger("grant", "subject", "fp")
    now = 1_000_000.0
    older = _card("att_a", on="2026-11-20")
    newer = _card("att_b", on="2026-11-23")
    ledger.put("t1", "sig-1", now, [older], [])
    ledger.put("t2", "sig-2", now, [newer], [])
    attention, _updates, _unverified = ledger.view(now)
    assert [card["id"] for card in attention] == ["att_a"]
    assert attention[0]["repeat_count"] == 2
    assert attention[0]["action"]["source_id"] == "ms1.att_b"
    # What is saved is untouched: each conversation still holds its own finding.
    assert (
        ledger.threads["t1"][2][0]["id"] == "att_a" and ledger.threads["t2"][2][0]["id"] == "att_b"
    )
    assert "repeat_count" not in ledger.threads["t1"][2][0]
