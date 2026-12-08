"""Cross-email intelligence: what a later email may change in what an earlier one asked.

Synthetic mail and no model call. Proven here: a link between two conversations is kept only when
every claim in it is proved (a real quote, a finding that exists, a later date, a phrase both sides
carry, a date the message states); a link changes the finding it names and nothing else (a reminder
is revised not duplicated, a request is closed with the evidence of both emails kept, the lead of a
card follows the requests that are still open); and a link survives the ledger's save and restore.
"""

from __future__ import annotations

from datetime import date, datetime, timezone
from types import SimpleNamespace

import pytest

from hushh_mcp.services import gmail_reply_source_service as reply_source
from hushh_mcp.services import mail_overview, mail_related
from hushh_mcp.services.mail_overview_brief import build_packet, reset_brief_state, verify_items
from hushh_mcp.services.mail_related import Part, apply_links, select_others, verify_links
from hushh_mcp.services.pod_mail_sync_state import MailboxLedger
from tests.services.test_mail_overview_brief import ACCOUNT, NOW, OWNER, _raw, _row

TODAY = date(2026, 11, 26)
SUPPLIER = "orders@supplier.example"
MANAGER = "dana@example.com"


@pytest.fixture(autouse=True)
def _environment(monkeypatch):
    settings = SimpleNamespace(app_signing_key="mail-related-test-signing-key")
    monkeypatch.setattr(mail_overview, "get_core_security_settings", lambda: settings)
    monkeypatch.setattr(reply_source, "get_core_security_settings", lambda: settings)
    monkeypatch.setattr(mail_overview, "reads_admitted", lambda _user: True)
    reset_brief_state()
    yield
    reset_brief_state()


def _evidence(source, quote, on):
    return {"source_id": source, "quote": quote, "on": on, "from": "Someone"}


def _reminder(**over):
    item = {
        "id": "rem_delivery",
        "kind": "delivery",
        "title": "Delivery of the shelving order",
        "reason": "The supplier said when it arrives.",
        "person": "Supplier",
        "event_date": "2026-12-10",
        "date_text": "10 Dec",
        "remind_on": "2026-12-09",
        "evidence": [
            _evidence("src-order", "Order ORD-48213 will be delivered on 10 Dec", "2026-11-18")
        ],
    }
    item.update(over)
    return item


def _request(**over):
    item = {
        "kind": "reply",
        "title": "Send the signed supplier agreement",
        "reason": "Dana asked for the signed agreement.",
        "status": "open",
        "due": {"date": "2026-12-04", "role": "needed_by", "label": "Needed by 4 December"},
        "evidence": [
            _evidence("src-ask", "please send me the signed supplier agreement", "2026-11-19")
        ],
    }
    item.update(over)
    return item


def _card(*obligations, thread="thread-ask"):
    lead = obligations[0]
    return {
        "id": "att_" + thread,
        "kind": lead["kind"],
        "title": lead["title"],
        "reason": lead["reason"],
        "person": "Dana Cole",
        "due": lead.get("due"),
        "term": None,
        "evidence": lead["evidence"],
        "action": {"kind": "draft_reply", "source_id": "src-ask", "draft": None},
        "obligations": list(obligations),
        "priority": {"level": "routine"},
    }


def _finding_of(thread, reminder=None, request=None, *, addresses=(SUPPLIER,), anchors=()):
    if reminder is not None:
        return mail_related.reminder_finding(
            thread, reminder, frozenset(addresses), frozenset(anchors)
        )
    return mail_related.request_finding(
        thread, _card(request, thread=thread), request, frozenset(addresses), frozenset(anchors)
    )


# --- what names a conversation -------------------------------------------------------------------


@pytest.mark.parametrize(
    "token,expected",
    [
        ("ORD-48213", True),
        ("INV20231", True),
        ("7741920", True),
        ("2026", False),
        ("2026-12-10", False),
        ("10th", False),
        ("12345", True),
        ("abc", False),
        ("plain", False),
        ("3pm", False),
    ],
)
def test_only_a_token_that_names_one_thing_is_a_reference(token, expected):
    assert mail_related.is_reference(token) is expected


def test_anchors_are_salted_hashes_and_never_the_text():
    rows = [
        _row(
            "m1",
            text="Please see invoice INV-77120 and the attached file.",
            attachments=["Supplier Agreement.pdf"],
        ),
        {**_row("m2", text="Thanks"), "reaction": {"emoji": "👍"}},
    ]
    anchors = mail_related.anchors_of(rows, "grant-a")
    assert anchors and all(len(item) == 10 for item in anchors)
    flat = " ".join(anchors).lower()
    assert "inv-77120" not in flat and "supplier" not in flat
    # The same conversation under another mailbox's salt shares nothing with it.
    assert not set(anchors) & set(mail_related.anchors_of(rows, "grant-b"))
    # And the same names give the same anchors, so two conversations that name them can be matched.
    other = [_row("m9", text="Re: INV-77120", attachments=["supplier agreement.pdf"])]
    assert set(anchors) & set(mail_related.anchors_of(other, "grant-a"))


def test_a_reaction_names_nothing():
    rows = [{**_row("m1", text="INV-77120"), "reaction": {"emoji": "👍"}}]
    assert mail_related.anchors_of(rows, "grant") == []


# --- what the model is shown ---------------------------------------------------------------------


def _profile(thread, addresses=(), anchors=()):
    return mail_related.Profile(thread, frozenset(addresses), frozenset(anchors))


def test_a_finding_that_shares_a_reference_or_a_correspondent_comes_before_one_that_shares_nothing():
    shared = _finding_of("t-shared", reminder=_reminder(id="rem_a"), anchors=("aaa",))
    person = _finding_of("t-person", request=_request(), addresses=(MANAGER,))
    unrelated = _finding_of("t-other", reminder=_reminder(id="rem_b", event_date="2026-12-01"))
    unrelated["addresses"] = frozenset({"x@else.example"})
    chosen = select_others(
        [unrelated, person, shared],
        [_profile("t-new", addresses=(MANAGER, SUPPLIER), anchors=("aaa",))],
    )
    assert [chosen[key]["thread"] for key in chosen] == ["t-shared", "t-person", "t-other"][
        : len(chosen)
    ]
    assert chosen["f1"]["thread"] == "t-shared"


def test_nothing_is_offered_when_there_is_nothing_to_relate_to():
    assert select_others([], [_profile("t")]) == {}
    assert select_others([_finding_of("t-a", reminder=_reminder())], []) == {}


def test_a_conversation_is_never_offered_against_itself():
    own = _finding_of("t-new", reminder=_reminder(), anchors=("aaa",))
    assert select_others([own], [_profile("t-new", anchors=("aaa",))]) == {}


def test_the_offer_is_bounded_and_the_unrelated_part_of_it_is_smaller():
    findings = [
        _finding_of(
            f"t{index}", request=_request(evidence=[_evidence(f"s{index}", "please", "2026-11-19")])
        )
        for index in range(40)
    ]
    chosen = select_others(findings, [_profile("t-new")])
    assert len(chosen) == mail_related.FILLER_LIMIT


def test_what_the_model_reads_carries_words_and_dates_and_no_identifier():
    finding = _finding_of("t-a", reminder=_reminder(), anchors=("aaa",))
    entry = mail_related.prompt_entries({"f1": finding})[0]
    assert set(entry) <= {"item", "kind", "title", "on", "quote", "from", "date"}
    assert entry["item"] == "f1" and entry["date"] == "2026-12-10"
    assert "src-order" not in str(entry) and "rem_delivery" not in str(entry)


# --- verifying a claim --------------------------------------------------------------------------


def _update_rows(text, *, day=24, address=SUPPLIER, thread="thread-update", name="Supplier"):
    return [
        _row(
            "g-update",
            thread=thread,
            name=name,
            address=address,
            text=text,
            day=day,
            subject="Order update",
        )
    ]


def _link(packet, **over):
    ref = next(m.ref for m in packet.messages if m.message_id == "g-update")
    item = {
        "thread": "t1",
        "target": "f1",
        "effect": "revises",
        "outcome": None,
        "evidence": [{"ref": ref, "quote": "delivery has moved to 15 Dec"}],
        "tie": "ORD-48213",
        "date": "2026-12-15",
        "date_text": "15 Dec",
    }
    item.update(over)
    return item


def _verified(raw_link, rows, others):
    packet = build_packet(rows, now=NOW)
    link = raw_link(packet) if callable(raw_link) else raw_link
    result = verify_items(
        {**_raw(), "links": [link]},
        packet,
        owner_user_id=OWNER,
        account=ACCOUNT,
        others=others,
    )
    return result


def _delivery_others():
    return {"f1": _finding_of("thread-order", reminder=_reminder())}


MOVED = "Update on order ORD-48213: the delivery has moved to 15 Dec. Sorry for the change."


def test_a_later_email_that_moves_a_delivery_date_is_a_link_to_the_earlier_reminder():
    result = _verified(_link, _update_rows(MOVED), _delivery_others())
    [link] = result["links"]
    assert link["effect"] == "revises" and link["date"] == "2026-12-15"
    assert link["target"] == {"thread": "thread-order", "kind": "reminder", "key": "rem_delivery"}
    assert link["tie"] == "ORD-48213" and link["on"] == "2026-11-24"
    # The conversation this call is reading holds the link, and the message it quotes is a real one.
    assert link["_store"] == "thread-update"
    assert link["evidence"]["quote"] == "delivery has moved to 15 Dec"
    assert result["rejected"] == {}


def test_a_signed_agreement_arriving_in_another_thread_links_by_the_same_correspondent():
    rows = [
        _row(
            "g-update",
            thread="thread-doc",
            name="Dana Cole",
            address=MANAGER,
            subject="Fwd: files",
            text="Attached is the signed supplier agreement, signed by both parties.",
            day=24,
            attachments=["agreement-signed.pdf"],
        )
    ]
    others = {"f1": _finding_of("thread-ask", request=_request(), addresses=(MANAGER,))}
    link = lambda packet: _link(  # noqa: E731
        packet,
        effect="closes",
        outcome="completed",
        evidence=[{"ref": "m1", "quote": "Attached is the signed supplier agreement"}],
        tie="signed supplier agreement",
        date=None,
        date_text=None,
    )
    result = _verified(link, rows, others)
    [kept] = result["links"]
    assert kept["effect"] == "closes" and kept["outcome"] == "completed"
    assert kept["target"]["kind"] == "obligation" and kept["target"]["key"] == "src-ask"


@pytest.mark.parametrize(
    "change,reason",
    [
        ({"effect": "deletes"}, "link_effect"),
        ({"target": "f9"}, "link_target"),
        ({"evidence": []}, "link_evidence_count"),
        ({"evidence": [{"ref": "m9", "quote": "x"}]}, "ref_not_in_thread"),
        ({"evidence": [{"ref": "m1", "quote": "It will arrive on Tuesday"}]}, None),
        ({"tie": "ORD"}, "link_tie_length"),
        ({"tie": "ORD-99999"}, "link_tie_not_in_message"),
        ({"date_text": "16 Dec", "date": "2026-12-16"}, "link_date_not_stated"),
        ({"date": "2026-12-16"}, "link_date_not_stated"),
        ({"date": None}, "link_date_not_stated"),
    ],
)
def test_a_claim_that_cannot_be_proved_is_discarded_and_changes_nothing(change, reason):
    result = _verified(
        lambda packet: _link(packet, **change), _update_rows(MOVED), _delivery_others()
    )
    assert result["links"] == []
    if reason:
        assert result["rejected"].get(reason) == 1


def test_a_phrase_the_earlier_finding_does_not_carry_does_not_tie_the_two():
    result = _verified(
        lambda packet: _link(packet, tie="has moved to 15 Dec"),
        _update_rows(MOVED),
        _delivery_others(),
    )
    assert result["links"] == [] and result["rejected"] == {"link_tie_not_in_target": 1}


def test_a_descriptive_phrase_between_strangers_is_not_a_tie():
    # The words "signed supplier agreement" appear on both sides, but nothing says it is the same one:
    # no reference and no shared correspondent.
    rows = [
        _row(
            "g-update",
            thread="thread-doc",
            name="A Stranger",
            address="stranger@other.example",
            text="Attached is the signed supplier agreement for another company.",
            day=24,
        )
    ]
    others = {"f1": _finding_of("thread-ask", request=_request(), addresses=(MANAGER,))}
    link = lambda packet: _link(  # noqa: E731
        packet,
        effect="closes",
        outcome="completed",
        evidence=[{"ref": "m1", "quote": "Attached is the signed supplier agreement"}],
        tie="signed supplier agreement",
        date=None,
        date_text=None,
    )
    result = _verified(link, rows, others)
    assert result["links"] == [] and result["rejected"] == {"link_tie_needs_correspondent": 1}


def test_an_earlier_email_cannot_change_a_later_finding():
    # The "update" is older than the reminder it would change.
    result = _verified(_link, _update_rows(MOVED, day=10), _delivery_others())
    assert result["links"] == [] and result["rejected"] == {"link_not_later": 1}


def test_a_message_in_the_same_conversation_is_not_a_link():
    others = {"f1": _finding_of("thread-update", reminder=_reminder())}
    result = _verified(_link, _update_rows(MOVED), others)
    assert result["links"] == [] and result["rejected"] == {"link_same_conversation": 1}


def test_a_new_date_that_is_already_past_or_unchanged_moves_nothing():
    past = _update_rows("Order ORD-48213 delivery has moved to 3 Nov. Sorry.")
    gone = _verified(
        lambda packet: _link(
            packet,
            evidence=[{"ref": "m1", "quote": "delivery has moved to 3 Nov"}],
            date="2026-11-03",
            date_text="3 Nov",
        ),
        past,
        _delivery_others(),
    )
    assert gone["links"] == [] and gone["rejected"] == {"link_date_past": 1}
    same = _update_rows("Order ORD-48213: the delivery is still 10 Dec. Thanks.")
    unchanged = _verified(
        lambda packet: _link(
            packet,
            evidence=[{"ref": "m1", "quote": "the delivery is still 10 Dec"}],
            date="2026-12-10",
            date_text="10 Dec",
        ),
        same,
        _delivery_others(),
    )
    assert unchanged["links"] == [] and unchanged["rejected"] == {"link_same_date": 1}


def test_a_closing_link_needs_an_outcome_the_system_knows():
    rows = _update_rows("Order ORD-48213 has been cancelled at your request.")
    result = _verified(
        lambda packet: _link(
            packet,
            effect="closes",
            outcome="maybe",
            evidence=[{"ref": "m1", "quote": "has been cancelled at your request"}],
            date=None,
            date_text=None,
        ),
        rows,
        _delivery_others(),
    )
    assert result["links"] == [] and result["rejected"] == {"link_outcome": 1}


def test_the_same_claim_made_twice_is_one_link():
    packet = build_packet(_update_rows(MOVED), now=NOW)
    one = _link(packet)
    result = verify_items(
        {**_raw(), "links": [one, dict(one)]},
        packet,
        owner_user_id=OWNER,
        account=ACCOUNT,
        others=_delivery_others(),
    )
    assert len(result["links"]) == 1


def test_a_malformed_list_of_links_costs_only_the_links():
    packet = build_packet(_update_rows(MOVED), now=NOW)
    for bad in (None, "x", 3, [None, 4, "z", {}]):
        links, rejected = verify_links(
            bad,
            packet,
            _delivery_others(),
            {},
            owner_user_id=OWNER,
            account=ACCOUNT,
            seal=lambda **_: "x",
        )
        assert links == []
        assert sum(rejected.values()) == (4 if isinstance(bad, list) else 0)


def test_a_link_to_a_request_the_same_answer_returned_closes_it():
    # The request and the delivery are both in this batch: the model names the request by its own
    # handle (a0). No ledger finding is involved, and the proof is the same.
    rows = [
        _row(
            "g-ask",
            thread="thread-ask",
            name="Dana Cole",
            address=MANAGER,
            subject="Agreement",
            text="Please send me the signed supplier agreement INV-5520 today.",
            day=20,
        ),
        _row(
            "g-update",
            thread="thread-doc",
            name="Dana Cole",
            address=MANAGER,
            subject="Signed copy",
            text="Here is the signed supplier agreement INV-5520, all signed.",
            day=24,
        ),
    ]
    packet = build_packet(rows, now=NOW)
    ask = next(m for m in packet.messages if m.message_id == "g-ask")
    done = next(m for m in packet.messages if m.message_id == "g-update")
    raw = _raw(
        attention=[
            {
                "kind": "reply",
                "thread": ask.thread,
                "title": "Send the signed supplier agreement",
                "reason": "Dana asked for it.",
                "context": None,
                "evidence": [
                    {"ref": ask.ref, "quote": "Please send me the signed supplier agreement"}
                ],
                "due": None,
                "term": None,
                "draft": None,
                "status": "open",
                "resolution": None,
            }
        ]
    )
    raw["links"] = [
        {
            "thread": done.thread,
            "target": "a0",
            "effect": "closes",
            "outcome": "completed",
            "evidence": [
                {"ref": done.ref, "quote": "Here is the signed supplier agreement INV-5520"}
            ],
            "tie": "INV-5520",
            "date": None,
            "date_text": None,
        }
    ]
    result = verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT)
    [link] = result["links"]
    assert link["effect"] == "closes" and link["target"]["kind"] == "obligation"
    assert link["_source"] == "thread-doc" and link["_store"] == "thread-doc"


def test_a_reminder_the_same_answer_returned_for_the_moved_date_is_not_a_second_one():
    # The model returns its own reminder for the new date AND the link. One date, one reminder.
    rows = _update_rows(MOVED)
    packet = build_packet(rows, now=NOW)
    m = packet.messages[0]
    raw = _raw()
    raw["reminders"] = [
        {
            "kind": "delivery",
            "thread": m.thread,
            "title": "Delivery of the shelving order",
            "reason": "It moved.",
            "date": "2026-12-15",
            "date_text": "15 Dec",
            "evidence": [{"ref": m.ref, "quote": "the delivery has moved to 15 Dec"}],
        }
    ]
    raw["links"] = [_link(packet)]
    result = verify_items(
        raw, packet, owner_user_id=OWNER, account=ACCOUNT, others=_delivery_others()
    )
    assert len(result["links"]) == 1
    assert result["reminders"] == []
    assert result["rejected"].get("reminder_is_linked") == 1


# --- applying a link ---------------------------------------------------------------------------


def _revises(target, *, kind="reminder", date_="2026-12-15", on="2026-11-24", source="src-move"):
    return {
        "id": "lnk_" + source,
        "effect": "revises",
        "target": {"thread": "thread-order", "kind": kind, "key": target},
        "evidence": _evidence(source, "the delivery has moved to 15 Dec", on),
        "on": on,
        "tie": "ORD-48213",
        "date": date_,
        "date_text": "15 Dec",
    }


def _closes(target, thread, *, kind="obligation", outcome="completed", on="2026-11-24"):
    return {
        "id": "lnk_close",
        "effect": "closes",
        "outcome": outcome,
        "target": {"thread": thread, "kind": kind, "key": target},
        "evidence": _evidence("src-done", "Attached is the signed supplier agreement", on),
        "on": on,
        "tie": "signed supplier agreement",
    }


def test_a_moved_date_revises_the_reminder_it_names_and_keeps_both_sources():
    parts = {
        "thread-order": Part(reminders=[_reminder()]),
        "thread-update": Part(links=[_revises("rem_delivery")]),
    }
    result, closed = apply_links(parts, TODAY)
    [reminder] = result["thread-order"].reminders
    # The same reminder (same id, so the owner's snooze and edits stay on it), at the new date.
    assert reminder["id"] == "rem_delivery"
    assert reminder["event_date"] == "2026-12-15" and reminder["date_text"] == "15 Dec"
    assert reminder["revised"] == {"from": "2026-12-10", "from_text": "10 Dec"}
    assert [(e["source_id"], e["role"]) for e in reminder["evidence"]] == [
        ("src-order", "original"),
        ("src-move", "update"),
    ]
    assert reminder["remind_on"] >= TODAY.isoformat() and reminder["remind_on"] != "2026-12-09"
    assert closed == []


def test_the_reminder_the_moving_message_made_for_the_same_date_is_not_shown_twice():
    # A scan reads the newest mail first: the "moved to 15 Dec" email already has its own reminder
    # when the order it revises is read. One delivery is one reminder.
    own = _reminder(
        id="rem_update",
        event_date="2026-12-15",
        date_text="15 Dec",
        evidence=[_evidence("src-move", "the delivery has moved to 15 Dec", "2026-11-24")],
    )
    other = _reminder(id="rem_other", kind="event", event_date="2026-12-15", date_text="15 Dec")
    link = {**_revises("rem_delivery"), "source": "thread-update"}
    result, _ = apply_links(
        {
            "thread-order": Part(reminders=[_reminder()]),
            "thread-update": Part(reminders=[own, other], links=[link]),
        },
        TODAY,
    )
    assert [r["id"] for r in result["thread-order"].reminders] == ["rem_delivery"]
    # Only the same kind of event on the same date is the duplicate.
    assert [r["id"] for r in result["thread-update"].reminders] == ["rem_other"]


def test_a_reminder_is_never_moved_by_a_message_older_than_its_own():
    older = _revises("rem_delivery", on="2026-11-10", date_="2026-12-20")
    result, _ = apply_links(
        {"thread-order": Part(reminders=[_reminder()]), "thread-update": Part(links=[older])}, TODAY
    )
    [reminder] = result["thread-order"].reminders
    assert reminder["event_date"] == "2026-12-10" and "revised" not in reminder
    assert [e["role"] for e in reminder["evidence"]] == ["original", "update"]


def test_the_newest_of_two_dates_wins():
    first = _revises("rem_delivery", date_="2026-12-15", on="2026-11-22", source="src-a")
    second = _revises("rem_delivery", date_="2026-12-18", on="2026-11-25", source="src-b")
    result, _ = apply_links(
        {
            "thread-order": Part(reminders=[_reminder()]),
            "thread-update": Part(links=[first, second]),
        },
        TODAY,
    )
    assert result["thread-order"].reminders[0]["event_date"] == "2026-12-18"


def test_a_cancelled_or_completed_reminder_is_closed_and_reported():
    link = {
        **_closes("rem_delivery", "thread-order", kind="reminder", outcome="cancelled"),
        "id": "lnk_cancel",
    }
    result, closed = apply_links(
        {"thread-order": Part(reminders=[_reminder()]), "thread-update": Part(links=[link])}, TODAY
    )
    assert result["thread-order"].reminders == []
    assert closed == [{"id": "rem_delivery", "outcome": "cancelled"}]


def test_a_request_completed_in_another_conversation_leaves_the_list_with_its_evidence():
    request = _request()
    card = _card(request)
    link = _closes("src-ask", "thread-ask")
    result, _ = apply_links(
        {"thread-ask": Part(cards=[card]), "thread-doc": Part(links=[link])}, TODAY
    )
    # A card with no open request is not shown.
    assert result["thread-ask"].cards == []


def test_closing_one_of_two_requests_keeps_the_other_and_moves_the_lead():
    first = _request()
    second = _request(
        title="Return the signed NDA",
        reason="Dana also needs the NDA.",
        due={"date": "2026-12-09", "role": "needed_by", "label": "Needed by 9 December"},
        evidence=[_evidence("src-nda", "and return the signed NDA", "2026-11-19")],
    )
    card = _card(first, second)
    result, _ = apply_links(
        {
            "thread-ask": Part(cards=[card]),
            "thread-doc": Part(links=[_closes("src-ask", "thread-ask")]),
        },
        TODAY,
    )
    [kept] = result["thread-ask"].cards
    assert kept["title"] == "Return the signed NDA" and kept["due"]["date"] == "2026-12-09"
    assert kept["action"]["source_id"] == "src-nda"
    statuses = {o["evidence"][0]["source_id"]: o["status"] for o in kept["obligations"]}
    assert statuses == {"src-ask": "resolved", "src-nda": "open"}
    closed_one = next(o for o in kept["obligations"] if o["status"] == "resolved")
    assert closed_one["closed_by"] == {"outcome": "completed", "elsewhere": True}
    assert closed_one["resolution"]["role"] == "update"


def test_a_changed_due_date_moves_the_request_and_remembers_the_old_one():
    card = _card(_request())
    link = _revises("src-ask", kind="obligation", date_="2026-12-12")
    link["target"]["thread"] = "thread-ask"
    result, _ = apply_links(
        {"thread-ask": Part(cards=[card]), "thread-update": Part(links=[link])}, TODAY
    )
    [kept] = result["thread-ask"].cards
    assert kept["due"]["date"] == "2026-12-12" and kept["due"]["revised_from"] == "2026-12-04"
    assert kept["due"]["label"] == "Needed by 12 December"
    assert [e["role"] for e in kept["obligations"][0]["evidence"]] == ["original", "update"]


def test_a_link_to_something_that_no_longer_exists_is_inert():
    parts = {
        "thread-order": Part(reminders=[]),
        "thread-update": Part(links=[_revises("rem_delivery")]),
    }
    result, closed = apply_links(parts, TODAY)
    assert result is parts and closed == []


def test_without_links_nothing_is_rebuilt():
    parts = {"t": Part(cards=[_card(_request())], reminders=[_reminder()])}
    result, closed = apply_links(parts, TODAY)
    assert result is parts and closed == []


# --- a link that stands only while its evidence does ----------------------------------------------


def test_a_link_stands_while_its_message_says_what_it_quoted():
    link = _revises("rem_delivery")
    texts = {"src-move": "Sorry: the delivery  has moved to 15 Dec, thanks"}
    assert mail_related.revalidate([link], texts, lambda *_: False) == [link]
    # The message was edited or removed: the link falls with it.
    assert mail_related.revalidate([link], {"src-move": "now it is Friday"}, lambda *_: False) == []
    assert mail_related.revalidate([link], {}, lambda *_: False) == []


def test_a_link_resting_on_another_conversations_finding_stands_while_the_ledger_holds_it():
    link = _revises("rem_delivery")

    def held(source, quote):
        return (source, quote) == ("src-move", "the delivery has moved to 15 dec")

    assert mail_related.revalidate([link], {}, held) == [link]
    assert mail_related.revalidate([link], {}, lambda *_: False) == []


# --- the sealed ledger ------------------------------------------------------------------------


def _ledger():
    return MailboxLedger("grant", "subject", "fp")


def _now():
    return datetime(2026, 11, 26, 12, tzinfo=timezone.utc).timestamp()


def test_the_ledger_shows_a_reminder_where_a_later_email_moved_it_and_reports_what_it_closed():
    ledger, now = _ledger(), _now()
    ledger.put("thread-order", "s1", now, [], [], reminders=[_reminder()], anchors=["aaa"])
    ledger.put("thread-update", "s2", now, [], [], links=[_revises("rem_delivery")])
    [shown] = ledger.reminders_view(now)
    assert shown["event_date"] == "2026-12-15" and shown["revised"]["from"] == "2026-12-10"
    # The order's own sealed entry is untouched: the link is applied when it is viewed.
    assert ledger.threads["thread-order"][5][0]["event_date"] == "2026-12-10"
    ledger.put(
        "thread-update",
        "s3",
        now,
        [],
        [],
        links=[{**_closes("rem_delivery", "thread-order", kind="reminder"), "id": "lnk_x"}],
    )
    assert ledger.reminders_view(now) == []
    assert ledger.closed_reminders(now) == [{"id": "rem_delivery", "outcome": "completed"}]


def test_a_request_closed_elsewhere_is_not_offered_to_the_model_again():
    ledger, now = _ledger(), _now()
    ledger.put("thread-ask", "s1", now, [_card(_request())], [], anchors=["aaa"])
    assert [f["kind"] for f in ledger.findings({"thread-new"}, now)] == ["request"]
    ledger.put("thread-doc", "s2", now, [], [], links=[_closes("src-ask", "thread-ask")])
    assert ledger.findings({"thread-new"}, now) == []
    attention, _updates, _unverified = ledger.view(now)
    assert attention == []


def test_the_conversation_being_read_is_not_offered_against_itself():
    ledger, now = _ledger(), _now()
    ledger.put("thread-ask", "s1", now, [_card(_request())], [])
    assert ledger.findings({"thread-ask"}, now) == []


def test_links_and_anchors_survive_a_save_and_restore_and_hold_nothing_readable():
    ledger, now = _ledger(), _now()
    ledger.put("thread-order", "s1", now, [], [], reminders=[_reminder()], anchors=["aaa", "bbb"])
    link = {**_revises("rem_delivery"), "_store": "thread-update", "_source": "thread-update"}
    ledger.put("thread-update", "s2", now, [], [], links=[link])
    blob = ledger.dump()
    # Private working fields are not stored.
    assert all("_store" not in item for item in blob["threads"]["thread-update"][8])
    restored = MailboxLedger.restore(blob, "grant", "subject", "fp", now)
    assert restored.links_of("thread-update") == ledger.links_of("thread-update")
    assert restored.threads["thread-order"][7] == ["aaa", "bbb"]
    assert restored.reminders_view(now)[0]["event_date"] == "2026-12-15"


def test_a_ledger_saved_before_links_existed_restores_with_none_and_no_shared_state():
    old = {
        "subject": "subject",
        "fingerprint": "fp",
        "scan": {},
        "history": {},
        "threads": {
            "a": ["s", 1.0, [], [], None],
            "b": ["s", 1.0, [], [], None, [], {}],
        },
    }
    ledger = MailboxLedger.restore(old, "grant", "subject", "fp", _now())
    assert ledger.links_of("a") == [] and ledger.links_of("b") == []
    ledger.threads["a"][8].append({"id": "x"})
    ledger.threads["a"][7].append("h")
    ledger.threads["a"][5].append({"id": "r"})
    assert ledger.threads["b"][5:] == [[], {}, [], [], []]


@pytest.mark.parametrize("tail", [[], [None], ["x"], [[], {}, "x"], [[], {}, [], "x"]])
def test_a_malformed_entry_is_dropped_not_trusted(tail):
    raw = {
        "subject": "subject",
        "fingerprint": "fp",
        "scan": {},
        "history": {},
        "threads": {"t": ["s", 1.0, [], [], None, *tail]},
    }
    ledger = MailboxLedger.restore(raw, "grant", "subject", "fp", _now())
    # An entry with a part of the wrong shape is not kept; an entry with no extra parts is a valid old one.
    assert ("t" in ledger.threads) is (tail == [])
    assert ledger.links_of("t") == []


def test_a_conversation_that_holds_a_link_is_not_dropped_to_make_room():
    ledger, now = _ledger(), _now()
    for index in range(10):
        ledger.put(f"quiet-{index}", "s", now + index, [], [])
    ledger.put("holder", "s", now - 100, [], [], links=[_revises("rem_delivery")])
    assert ledger.shrink(0.5)
    assert "holder" in ledger.threads


# --- a statement that something was done, kept for a request read later --------------------------


def _closing_rows(text, *, thread="thread-done", day=24, sent=True):
    return [
        _row(
            "g-done",
            thread=thread,
            name="Dana Cole",
            address=MANAGER,
            subject="Agreement",
            text=text,
            day=day,
            direction="sent" if sent else "received",
        )
    ]


def _settled(packet, **over):
    ref = next(m.ref for m in packet.messages if m.message_id == "g-done")
    thread = next(m.thread for m in packet.messages if m.message_id == "g-done")
    item = {
        "thread": thread,
        "outcome": "completed",
        "about": "The signed agreement ORCH-4412 was sent",
        "evidence": [{"ref": ref, "quote": "I have sent the signed agreement ORCH-4412"}],
    }
    item.update(over)
    return item


def _verified_closings(rows, **over):
    packet = build_packet(rows, now=NOW)
    return mail_related.verify_closings(
        [_settled(packet, **over)],
        packet,
        owner_user_id=OWNER,
        account=ACCOUNT,
        seal=lambda **k: "sealed-" + k["message_id"],
    )


CLOSING_TEXT = "I have sent the signed agreement ORCH-4412 as promised."


def test_a_statement_that_something_was_sent_is_kept_with_a_real_quote():
    [kept], rejected = _verified_closings(_closing_rows(CLOSING_TEXT))
    assert rejected == {}
    assert kept["outcome"] == "completed" and kept["on"] == "2026-11-24"
    assert kept["evidence"]["quote"] == "I have sent the signed agreement ORCH-4412"
    assert kept["_thread"] == "thread-done" and kept["id"].startswith("cls_")


@pytest.mark.parametrize(
    "over,reason",
    [
        ({"outcome": "maybe"}, "closing_outcome"),
        ({"thread": "t9"}, "closing_thread"),
        ({"about": "sent"}, "closing_about_length"),
        ({"evidence": []}, "closing_evidence_count"),
        (
            {"evidence": [{"ref": "m1", "quote": "I never wrote this sentence"}]},
            "quote_not_in_message",
        ),
    ],
)
def test_a_statement_that_cannot_be_proved_is_discarded(over, reason):
    kept, rejected = _verified_closings(_closing_rows(CLOSING_TEXT), **over)
    assert kept == [] and rejected == {reason: 1}


def test_a_malformed_list_of_statements_costs_only_the_statements():
    packet = build_packet(_closing_rows(CLOSING_TEXT), now=NOW)
    for raw in (None, "x", 3, [None, "x", 1]):
        kept, _ = mail_related.verify_closings(
            raw, packet, owner_user_id=OWNER, account=ACCOUNT, seal=lambda **k: "s"
        )
        assert kept == []


def _closing_for(ledger, now, **over):
    closing = {
        "id": "cls_1",
        "outcome": "completed",
        "about": "The signed agreement ORCH-4412 was sent",
        "on": "2026-11-24",
        "evidence": _evidence(
            "src-done", "I have sent the signed agreement ORCH-4412", "2026-11-24"
        ),
    }
    closing.update(over)
    ledger.put(
        "thread-done",
        "s1",
        now,
        [],
        [],
        contacts={MANAGER: [1, 0, "2026-11-24"]},
        anchors=["aaa"],
        closings=[closing],
    )


def test_a_saved_statement_is_offered_to_a_request_read_later_and_never_shown():
    ledger, now = _ledger(), _now()
    _closing_for(ledger, now)
    [offered] = ledger.findings({"thread-ask"}, now)
    assert offered["kind"] == "closing" and offered["outcome"] == "completed"
    assert offered["addresses"] == frozenset({MANAGER})
    entry = mail_related.prompt_entries({"f1": offered})[0]
    assert entry["kind"] == "closing" and entry["outcome"] == "completed"
    assert "src-done" not in str(entry) and "cls_1" not in str(entry)
    attention, updates, _ = ledger.view(now)
    assert attention == [] and updates == []
    assert ledger.reminders_view(now) == []
    assert ledger.holds("src-done", "i have sent the signed agreement orch-4412")


def test_a_statement_is_forgotten_after_its_retention_and_with_its_conversation():
    ledger, now = _ledger(), _now()
    _closing_for(ledger, now)
    later = now + (mail_related.CLOSING_RETENTION_DAYS + 2) * 86400
    assert ledger.findings(set(), later) == []
    ledger.drop("thread-done")
    assert ledger.findings(set(), now) == []


def test_a_statement_is_never_offered_as_filler_for_something_it_shares_nothing_with():
    ledger, now = _ledger(), _now()
    _closing_for(ledger, now)
    [offered] = ledger.findings(set(), now)
    stranger = mail_related.Profile(
        thread="t-other", addresses=frozenset({"x@y.example"}), anchors=frozenset({"zzz"})
    )
    assert select_others([offered], [stranger]) == {}
    sharing = mail_related.Profile(
        thread="t-other", addresses=frozenset({MANAGER}), anchors=frozenset()
    )
    assert list(select_others([offered], [sharing])) == ["f1"]


def test_a_reverse_order_link_rests_on_the_saved_statement_and_closes_the_request_it_ties_to():
    ledger, now = _ledger(), _now()
    _closing_for(ledger, now)
    [offered] = ledger.findings(set(), now)
    rows = [
        _row(
            "g-ask",
            thread="thread-ask",
            name="Dana Cole",
            address=MANAGER,
            subject="Agreement",
            text="Please send me the signed agreement ORCH-4412 by Friday.",
            day=20,
        )
    ]
    packet = build_packet(rows, now=NOW)
    ask = packet.messages[0]
    raw = _raw(
        attention=[
            {
                "kind": "reply",
                "thread": ask.thread,
                "title": "Send the signed agreement",
                "reason": "Dana asked for it.",
                "context": None,
                "evidence": [{"ref": ask.ref, "quote": "Please send me the signed agreement"}],
                "due": None,
                "term": None,
                "draft": None,
                "status": "open",
                "resolution": None,
            }
        ]
    )
    raw["links"] = [
        {
            "thread": ask.thread,
            "target": "a0",
            "effect": "closes",
            "outcome": "completed",
            "evidence": [{"ref": "f1", "quote": offered["quote"]}],
            "tie": "ORCH-4412",
            "date": None,
            "date_text": None,
        }
    ]
    result = verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT, others={"f1": offered})
    [link] = result["links"]
    assert link["effect"] == "closes" and link["_source"] == "thread-done"
    # The link is kept with the request, which is the conversation this call is assessing.
    assert link["_store"] == "thread-ask"
    # A statement older than the request it is offered against is not a link.
    older = {**offered, "on": "2026-11-01"}
    result = verify_items(raw, packet, owner_user_id=OWNER, account=ACCOUNT, others={"f1": older})
    assert result["links"] == [] and result["rejected"].get("link_not_later") == 1


def test_a_saved_statement_survives_a_save_and_restore_and_an_old_entry_has_none():
    ledger, now = _ledger(), _now()
    _closing_for(ledger, now)
    restored = MailboxLedger.restore(ledger.dump(), "grant", "subject", "fp", now)
    assert restored.closings_of("thread-done") == ledger.closings_of("thread-done")
    assert "_thread" not in str(restored.closings_of("thread-done"))
    old = {
        "subject": "subject",
        "fingerprint": "fp",
        "scan": {},
        "history": {},
        "threads": {"a": ["s", 1.0, [], [], None, [], {}, [], []]},
    }
    assert MailboxLedger.restore(old, "grant", "subject", "fp", now).closings_of("a") == []


# --- what became of one request, for the follow-up that watches it -------------------------------


def _obligation_link(effect, key="src-ask", **over):
    link = {
        "id": f"lnk_{effect}",
        "effect": effect,
        "on": "2026-11-24",
        "target": {"thread": "thread-ask", "kind": "obligation", "key": key},
        "evidence": _evidence("src-later", "later words", "2026-11-24"),
    }
    link.update(over)
    return link


def test_a_request_a_later_email_closed_or_moved_is_found_by_its_key():
    ledger, now = _ledger(), _now()
    ledger.put("thread-ask", "s1", now, [_card(_request())], [])
    assert ledger.settlement_of("src-ask") is None
    ledger.put(
        "thread-move", "s2", now, [], [], links=[_obligation_link("revises", date="2026-12-20")]
    )
    assert ledger.settlement_of("src-ask") == {"due": "2026-12-20", "source": "src-later"}
    # Closing outranks moving, and the newest closing wins.
    ledger.put(
        "thread-done",
        "s3",
        now,
        [],
        [],
        links=[
            {**_obligation_link("closes", outcome="completed"), "on": "2026-11-23", "id": "a"},
            {**_obligation_link("closes", outcome="cancelled"), "on": "2026-11-25", "id": "b"},
        ],
    )
    assert ledger.settlement_of("src-ask") == {"outcome": "cancelled", "source": "src-later"}
    # Another request is untouched.
    assert ledger.settlement_of("src-other") is None
