"""Contextual priority: what the model may claim, what code keeps, and the order the Overview shows.

Synthetic mail and no model call. Proven here: a priority level above routine survives only with a
plain, supported reason; the list is ordered by that level first (deadlines and recency are
secondary), an old low-stakes request does not lead merely because its date is old, a genuinely
overdue request that matters still leads its level, and an update can quote more than one line of
the same message so a payment notice with its amount and its date is verified, not rejected.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import pytest

from hushh_mcp.services.mail_overview_brief import _numbers, build_packet, plain, verify_items
from hushh_mcp.services.mail_priority import (
    attention_key,
    clean_priority,
    level_of,
    update_key,
)
from hushh_mcp.services.pod_mail_sync_state import (
    UNVERIFIED_RECOVERY_ATTEMPTS,
    UNVERIFIED_RETRY_STEPS,
    MailboxLedger,
    retry_delay,
)
from hushh_mcp.services.private_mail_brief_batches import _contributions
from tests.services.test_mail_overview_brief import ACCOUNT, NOW, OWNER, _raw, _row

TODAY = date(2026, 12, 6)


def _clean(raw, numbers=()):
    return clean_priority(raw, allowed_numbers=set(numbers), plain=plain)


# --- what a priority claim must carry ------------------------------------------------------


def test_an_urgent_or_important_claim_needs_a_plain_supported_reason():
    assert _clean({"level": "urgent", "why": "Payroll closes today."}) == (
        {"level": "urgent", "why": "Payroll closes today."},
        False,
    )
    # No reason, or a reason that carries a link: the emphasis is not kept, the item is.
    assert _clean({"level": "urgent", "why": None}) == ({"level": "routine"}, True)
    assert _clean({"level": "important", "why": "See https://x.example"}) == (
        {"level": "routine"},
        True,
    )


def test_a_number_in_the_reason_must_be_one_the_conversation_carries():
    carried = _numbers("Amount: Rs.40,000 on 5 December")
    assert _clean({"level": "important", "why": "Pays Rs.40,000."}, carried)[1] is False
    assert _clean({"level": "important", "why": "Pays Rs.90,000."}, carried) == (
        {"level": "routine"},
        True,
    )


def test_routine_and_low_need_no_reason_and_an_unknown_level_is_routine():
    assert _clean({"level": "routine", "why": None}) == ({"level": "routine"}, False)
    assert _clean({"level": "low", "why": "A reason nobody asked for."}) == (
        {"level": "low"},
        False,
    )
    assert _clean({"level": "critical", "why": "x"}) == ({"level": "routine"}, True)
    assert _clean(None) == ({"level": "routine"}, False)


# --- the order -----------------------------------------------------------------------------


def _card(identifier, level, due=None, *, starred=False, recency=0.0):
    return {
        "id": identifier,
        "priority": {"level": level},
        "due": {"date": due.isoformat()} if due else None,
        "signals": {"starred": True} if starred else {},
        "_sort": ["9999-12-31", 1, recency],
    }


def _order(cards):
    return [card["id"] for card in sorted(cards, key=lambda c: attention_key(c, TODAY))]


def test_the_level_comes_before_the_date():
    soon_routine = _card("soon-routine", "routine", TODAY + timedelta(days=1))
    undated_urgent = _card("undated-urgent", "urgent")
    important = _card("important", "important", TODAY + timedelta(days=30))
    assert _order([soon_routine, important, undated_urgent]) == [
        "undated-urgent",
        "important",
        "soon-routine",
    ]


def test_an_old_low_stakes_request_does_not_lead_just_because_its_date_is_old():
    stale = _card("stale", "routine", TODAY - timedelta(days=60))
    fresh = _card("fresh", "routine", TODAY + timedelta(days=20))
    undated = _card("undated", "routine", recency=-5.0)
    assert _order([stale, fresh, undated]) == ["fresh", "undated", "stale"]


def test_a_genuinely_overdue_request_that_matters_still_leads_its_level():
    overdue_critical = _card("overdue-critical", "urgent", TODAY - timedelta(days=60))
    soon_important = _card("soon-important", "important", TODAY + timedelta(days=1))
    fresh_urgent = _card("fresh-urgent", "urgent", TODAY + timedelta(days=2))
    order = _order([soon_important, overdue_critical, fresh_urgent])
    # Both urgent items outrank the important one; the stale one trails the fresh urgent one.
    assert order == ["fresh-urgent", "overdue-critical", "soon-important"]


def test_what_is_due_soon_leads_within_a_level_nearest_first_then_a_star_breaks_a_tie():
    later = _card("later", "routine", TODAY + timedelta(days=3))
    sooner = _card("sooner", "routine", TODAY + timedelta(days=1))
    starred_same_day = _card("starred", "routine", TODAY + timedelta(days=3), starred=True)
    assert _order([later, sooner, starred_same_day]) == ["sooner", "starred", "later"]


def test_a_card_saved_before_levels_existed_counts_as_routine():
    legacy = {"id": "legacy", "due": None, "_sort": ["9999-12-31", 1, -1.0]}
    assert level_of(legacy) == "routine"
    assert _order([legacy, _card("urgent", "urgent")]) == ["urgent", "legacy"]


def test_updates_read_by_level_then_newest_first():
    items = [
        {"id": "old-important", "on": "2026-12-01", "priority": {"level": "important"}},
        {"id": "new-routine", "on": "2026-12-05", "priority": {"level": "routine"}},
        {"id": "newer-routine", "on": "2026-12-06", "priority": {"level": "routine"}},
    ]
    assert [item["id"] for item in sorted(items, key=update_key)] == [
        "old-important",
        "newer-routine",
        "new-routine",
    ]


# --- verification keeps the item and judges the claim separately --------------------------


def _packet(*rows):
    return build_packet(list(rows), now=NOW, limit=None)


def _obligation(**over):
    base = {
        "kind": "reply",
        "thread": "t1",
        "title": "Send the account details",
        "reason": "Payroll needs them.",
        "context": None,
        "evidence": [{"ref": "m1", "quote": "please send the account details today"}],
        "due": None,
        "term": None,
        "draft": None,
        "priority": {"level": "urgent", "why": "Payroll closes today."},
        "status": "open",
        "resolution": None,
    }
    base.update(over)
    return base


def _result(raw, *rows):
    return verify_items(raw, _packet(*rows), owner_user_id=OWNER, account=ACCOUNT)


def test_a_supported_priority_reaches_the_card_and_its_obligation():
    row = _row("m-1", text="Hi, please send the account details today. Payroll closes today.")
    result = _result(_raw(attention=[_obligation()]), row)
    card = result["attention"][0]
    assert card["priority"] == {"level": "urgent", "why": "Payroll closes today."}
    assert card["obligations"][0]["priority"]["level"] == "urgent"
    assert "priority_unsupported" not in result["rejected"]


def test_an_unsupported_priority_never_drops_the_request_and_is_counted():
    row = _row("m-1", text="Hi, please send the account details today.")
    raw = _raw(attention=[_obligation(priority={"level": "urgent", "why": None})])
    result = _result(raw, row)
    assert result["attention"][0]["priority"] == {"level": "routine"}
    assert result["rejected"] == {"priority_unsupported": 1}
    assert result["incomplete"] == []  # a lowered claim is not a failed verification


def test_the_card_matters_as_much_as_its_weightiest_open_request():
    row = _row("m-1", text="Please send the account details today. Also pick a picnic shirt size.")
    second = _obligation(
        title="Pick a shirt size",
        reason="For the picnic.",
        evidence=[{"ref": "m1", "quote": "Also pick a picnic shirt size"}],
        priority={"level": "low", "why": None},
    )
    result = _result(_raw(attention=[_obligation(), second]), row)
    assert result["attention"][0]["priority"]["level"] == "urgent"
    assert {o["priority"]["level"] for o in result["attention"][0]["obligations"]} == {
        "urgent",
        "low",
    }


def _notice(**over):
    base = {
        "kind": "confirmation",
        "thread": "t1",
        "title": "Salary payment reported",
        "line": "Jhumma says Rs.40,000 was paid on 5 December.",
        "before": None,
        "after": {"ref": "m1", "quote": "Payment date: 5 December 2026"},
        "also": [{"ref": "m1", "quote": "Amount: Rs.40,000"}],
        "action": "none",
        "draft": None,
        "priority": {"level": "important", "why": "Salary payment for Rs.40,000."},
    }
    base.update(over)
    return base


_NOTICE_ROW = dict(
    text="Please find attached your payslip.\nAmount: Rs.40,000\nPayment date: 5 December 2026\n",
    name="Jhumma",
    address="jhumma@example.com",
)


def test_an_update_may_quote_the_amount_and_the_date_from_two_lines_of_one_message():
    row = _row("m-1", **_NOTICE_ROW)
    result = _result(_raw(updates=[_notice()]), row)
    assert result["rejected"] == {}
    update = result["updates"][0]
    assert len(update["evidence"]) == 2
    assert update["priority"]["level"] == "important"


def test_without_the_second_quote_the_amount_is_not_in_any_quote_and_the_update_is_refused():
    row = _row("m-1", **_NOTICE_ROW)
    result = _result(_raw(updates=[_notice(also=[])]), row)
    assert result["updates"] == []
    assert result["rejected"] == {"number_not_in_quote": 1}
    assert result["reasons"]  # the code is recorded so a rejection is never a silent mystery


def test_an_extra_quote_must_really_be_in_the_conversation():
    row = _row("m-1", **_NOTICE_ROW)
    forged = _notice(also=[{"ref": "m1", "quote": "Amount: Rs.90,000"}])
    result = _result(_raw(updates=[forged]), row)
    assert result["updates"] == []
    assert (
        "number_not_in_quote" in result["rejected"] or "quote_not_in_message" in result["rejected"]
    )
    too_many = _notice(also=[{"ref": "m1", "quote": "Amount: Rs.40,000"}] * 3)
    assert _result(_raw(updates=[too_many]), row)["rejected"] == {"also_shape": 1}


# --- retry and recovery --------------------------------------------------------------------


def test_the_first_pause_is_short_and_grows_with_each_failed_attempt():
    assert [retry_delay(n) for n in (1, 2, 3, 4, 9)] == [
        UNVERIFIED_RETRY_STEPS[0],
        UNVERIFIED_RETRY_STEPS[1],
        UNVERIFIED_RETRY_STEPS[2],
        UNVERIFIED_RETRY_STEPS[2],
        UNVERIFIED_RETRY_STEPS[2],
    ]
    # Short means short: the owner is waiting for a card that was rejected once, not for ten minutes.
    assert UNVERIFIED_RETRY_STEPS[0] <= 60 and UNVERIFIED_RETRY_STEPS[1] <= 5 * 60
    assert UNVERIFIED_RETRY_STEPS[-1] == 6 * 3600
    # A conversation that needs messages that cannot be shown to the model is not retried soon.
    assert retry_delay(1, ("need_earlier",)) == UNVERIFIED_RETRY_STEPS[-1]


def test_a_finding_is_reported_as_failed_only_after_its_attempts_are_used():
    ledger = MailboxLedger("grant", "subject", "fp")
    now = 1_000_000.0
    for attempt in range(1, UNVERIFIED_RECOVERY_ATTEMPTS + 1):
        ledger.put("t1", "sig", now, [], [], unverified=("updates",), why=("number_not_in_quote",))
        state = ledger.verification(now)
        assert state["sections"] == ["updates"] and state["threads"] == 1
        assert state["recovering"] is (attempt < UNVERIFIED_RECOVERY_ATTEMPTS)
        now += 10
    # A conversation that changed starts over, and one that verified clears the state.
    ledger.put("t1", "other", now, [], [], unverified=("updates",))
    assert ledger.verification(now)["recovering"] is True
    ledger.put("t1", "other", now, [], [])
    assert ledger.verification(now) == {"sections": [], "threads": 0, "recovering": False}


# --- who the owner writes to ----------------------------------------------------------------


def _sent(thread, to, day="2026-12-01"):
    return {
        "thread_id": thread,
        "direction": "sent",
        "to_addresses": to,
        "received_at": f"{day}T10:00:00+00:00",
    }


def _received(thread, sender, day="2026-12-02"):
    return {
        "thread_id": thread,
        "direction": "received",
        "from_address": sender,
        "received_at": f"{day}T10:00:00+00:00",
    }


def test_contact_counts_are_added_per_conversation_and_replaced_when_it_is_read_again():
    first = _contributions(
        [_sent("t1", ["a@x.example", "b@x.example"]), _received("t1", "a@x.example", "2026-12-03")]
    )
    assert first["t1"]["a@x.example"] == [1, 1, "2026-12-03"]
    assert first["t1"]["b@x.example"] == [1, 0, "2026-12-01"]

    ledger = MailboxLedger("grant", "subject", "fp")
    ledger.put("t1", "s1", 1.0, [], [], contacts=first["t1"])
    ledger.put(
        "t2", "s2", 1.0, [], [], contacts=_contributions([_received("t2", "a@x.example")])["t2"]
    )
    assert ledger.contacts()["a@x.example"] == {"sent": 1, "received": 2, "last": "2026-12-03"}
    # Reading t1 again replaces its part: nothing is counted twice.
    ledger.put("t1", "s1b", 2.0, [], [], contacts=first["t1"])
    assert ledger.contacts()["a@x.example"]["received"] == 2
    ledger.drop("t1")
    assert ledger.contacts()["a@x.example"] == {"sent": 0, "received": 1, "last": "2026-12-02"}


def test_a_reaction_is_not_someone_writing_to_someone():
    reaction = _received("t1", "a@x.example") | {"reaction": {"emoji": "👍"}}
    assert _contributions([reaction]) == {}


def test_the_model_is_given_counts_only_for_people_in_the_packet():
    rows = [_row("m-1", text="Hello", address="maya@example.com")]
    contacts = {
        "maya@example.com": {"sent": 4, "received": 7, "last": "2026-12-04"},
        "other@example.com": {"sent": 99, "received": 99, "last": "2026-12-04"},
    }
    packet = build_packet(rows, now=NOW, limit=None, contacts=contacts)
    assert packet.people == [
        {
            "person": "Maya Rao",
            "owner_messages_to_them": 4,
            "their_messages_to_owner": 7,
            "last_contact": "2026-12-04",
        }
    ]
    assert build_packet(rows, now=NOW, limit=None).people == []


@pytest.mark.parametrize("value", [None, [], "x", 3])
def test_a_malformed_contact_record_is_ignored_not_trusted(value):
    ledger = MailboxLedger("grant", "subject", "fp")
    ledger.threads["t1"] = ["s", 1.0, [], [], None, [], {"a@x.example": value}]
    assert ledger.contacts() == {}
    restored = MailboxLedger.restore(
        {
            "subject": "subject",
            "fingerprint": "fp",
            "scan": {},
            "history": {},
            "threads": {"t1": ["s", 1.0, [], [], None]},
        },
        "grant",
        "subject",
        "fp",
        datetime(2026, 12, 6, tzinfo=timezone.utc).timestamp(),
    )
    # A conversation saved before reminders, contacts, anchors, links and closing statements
    # (the tenth slot, 42eadb1772) existed gets empty ones.
    assert len(restored.threads["t1"]) == 10 and restored.contacts() == {}
