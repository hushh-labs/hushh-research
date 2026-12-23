"""Feed plan P0 fixtures: paid request lifecycle, producers and proof detail.

Fixture contracts only; they do not substitute for live UAT evidence.
"""

from dataclasses import replace
from datetime import datetime, timedelta, timezone

from hushh_mcp.services.feed_activity_policy import EVENTS, POLICY
from hushh_mcp.services.feed_attention_policy import (
    AttentionConfig,
    price_breakdown,
    select_attention,
)
from hushh_mcp.services.feed_attention_sources import PRODUCERS, source_event

NOW = datetime(2026, 12, 22, 9, tzinfo=timezone.utc)
CONFIG = AttentionConfig()
FEE_BPS = POLICY["attention_contract"]["commerce"]["hussh_fee_bps"]


def drive_row(state, *, metadata=None, price="1000", owner=True, kind="document_share_request"):
    return dict(
        id=1,
        source_domain="connected_systems",
        event_type=kind,
        created_at=NOW,
        thread_key="document:request-1",
        source_action_required=True,
        metadata=metadata or {},
        attention_source={
            "authority": "drive_share_requests",
            "id": "request-1",
            "state": state,
            "person": "buyer",
            "viewer_is_owner": owner,
            "expires_at": (NOW + timedelta(days=5)).isoformat(),
            "price": price,
        },
    )


def producer_row(kind, *, metadata=None, thread="op-1", row_id=1, at=NOW):
    return dict(
        id=row_id,
        source_domain="kai",
        event_type=kind,
        created_at=at,
        thread_key=thread,
        source_action_required=True,
        metadata=metadata or {},
        attention_source={},
    )


def test_price_breakdown_matches_ledger_rounding_and_never_estimates_net():
    assert price_breakdown(1000, fee_bps=FEE_BPS) == {
        "price_cents": 1000,
        "hussh_fee_cents": 30,
        "hussh_fee_bps": 300,
        "processing_fee_cents": None,
        "net_cents": None,
        "currency": "usd",
    }
    settled = price_breakdown(1000, fee_bps=FEE_BPS, owner_earning_cents=911)
    assert settled["net_cents"] == 911 and settled["processing_fee_cents"] == 59
    assert price_breakdown(None, fee_bps=FEE_BPS) is None
    assert price_breakdown(0, fee_bps=FEE_BPS) is None


def test_acceptance_3_paid_request_is_one_case_from_price_to_payout():
    priced = source_event(drive_row("pending"), "owner", CONFIG, NOW)
    assert priced.materiality == "decision" and priced.next_action == "Review price"
    assert priced.proof["price_cents"] == 1000 and priced.proof["request_expires_at"]
    assert "term_expires_at" not in priced.proof
    unpriced = source_event(drive_row("pending", price=""), "owner", CONFIG, NOW)
    assert unpriced.next_action == "Set price"
    first = select_attention([priced], [], NOW, CONFIG)
    assert len(first.visible) == 1 and first.visible[0].tier == 1
    assert first.visible[0].why == "A request needs your price"
    assert len(first.needs_you) == 1

    # Approved term: routine state, zero cards even after 100 fetch receipts.
    active = source_event(drive_row("approved"), "owner", CONFIG, NOW)
    fetches = [replace(active, source_id=f"fetch-{n}", dedupe_key=f"fetch-{n}") for n in range(100)]
    assert select_attention(fetches, [], NOW, CONFIG).visible == []

    # Payout needs the owner: same case, one decision card.
    setup = source_event(
        drive_row("completed", metadata={"owner_payout_status": "awaiting_account"}),
        "owner",
        CONFIG,
        NOW,
    )
    assert setup.case_id == priced.case_id and setup.next_action == "Set up payouts"
    # Paid: one confirmed outcome carrying the actual earning for net.
    paid = source_event(
        drive_row(
            "completed",
            metadata={"owner_payout_status": "transferred", "owner_earning_cents": 911},
        ),
        "owner",
        CONFIG,
        NOW,
    )
    assert paid.case_id == priced.case_id and paid.state == "paid"
    assert paid.proof["owner_earning_cents"] == 911
    closed = select_attention([paid], [], NOW, CONFIG)
    assert len(closed.visible) == 1 and closed.visible[0].tier == 2
    # Processing payout is not reported as paid.
    pending = source_event(
        drive_row("completed", metadata={"owner_payout_status": "dispatching"}),
        "owner",
        CONFIG,
        NOW,
    )
    assert pending is None or pending.state != "paid"


def test_request_validity_is_not_access_term_and_material_term_changes_retire_old_feedback():
    from hushh_mcp.services.feed_attention_policy import AttentionFeedback

    row = drive_row("pending")
    row["attention_source"].update(
        requested_access_days=7,
        approved_access_days=7,
        access_expires_at=(NOW + timedelta(days=7)).isoformat(),
    )
    first = source_event(row, "owner", CONFIG, NOW)
    assert first.proof["term_expires_at"] != first.proof["request_expires_at"]
    case = select_attention([first], [], NOW, CONFIG).visible[0]
    row["attention_source"]["access_expires_at"] = (NOW + timedelta(days=2)).isoformat()
    changed = source_event(row, "owner", CONFIG, NOW)
    current = select_attention(
        [changed], [AttentionFeedback("dismiss", case.id, case.material_version)], NOW, CONFIG
    ).visible
    assert current[0].id == case.id and current[0].material_version != case.material_version


def test_source_destinations_bind_verified_request_identity_and_do_not_reopen_the_case():
    from hushh_mcp.services.feed_attention_sources import _source_destination

    identity = "c011a898-34c0-4042-aec8-a2896fa179d1"
    facts = dict(authority="connection_requests", id=identity, viewer_is_owner=False)
    assert "/one/consent?" in _source_destination(facts)
    assert identity in _source_destination(facts)
    assert (
        _source_destination({**facts, "viewer_is_owner": True})
        == "/one/connect?tab=all&view=connections"
    )
    assert _source_destination({**facts, "authority": "advisor_review_requests"}).startswith(
        "/ria/clients?"
    )
    assert _source_destination({**facts, "id": "//foreign.invalid"}) is None
    assert _source_destination({**facts, "authority": "unknown"}) is None


def test_every_authored_producer_is_a_known_non_routine_event():
    assert PRODUCERS
    for kind, rule in PRODUCERS.items():
        assert kind in EVENTS and EVENTS[kind]["kind"] != "routine", kind
        if rule.get("actionability", "inform") != "inform":
            assert rule.get("next_action"), kind


def test_reconnect_blocker_and_transfer_states_are_truthful():
    blocker = source_event(producer_row("mail_reconnect_required"), "owner", CONFIG, NOW)
    assert blocker.materiality == "blocker" and blocker.next_action == "Reconnect"
    assert select_attention([blocker], [], NOW, CONFIG).visible[0].tier == 0

    def transfer(status):
        return source_event(
            producer_row("funding_transfer_status", metadata={"user_facing_status": status}),
            "owner",
            CONFIG,
            NOW,
        )

    assert transfer("failed").materiality == "blocker"
    assert transfer("completed").materiality == "outcome"
    # Processing is quiet: not a confirmed transfer card.
    assert select_attention([transfer("processing")], [], NOW, CONFIG).visible == []


def test_own_completed_action_is_not_a_card_but_own_failure_is():
    own = {"actor_is_self": True}
    assert (
        source_event(producer_row("kai_analysis_completed", metadata=own), "o", CONFIG, NOW) is None
    )
    failed = source_event(producer_row("kai_analysis_failed", metadata=own), "o", CONFIG, NOW)
    assert failed is not None and failed.materiality == "blocker"


def test_messages_reply_needed_is_grouped_by_thread():
    rows = [
        producer_row(
            "direct_message_received",
            thread="direct:conversation-1",
            row_id=n,
            at=NOW + timedelta(minutes=n),
        )
        for n in range(1, 6)
    ]
    events = [source_event(row, "owner", CONFIG, NOW) for row in rows]
    result = select_attention(events, [], NOW, CONFIG)
    assert len(result.visible) == 1 and len(result.needs_you) == 1


def test_why_shown_names_an_imminent_expiry():
    soon = source_event(drive_row("pending"), "owner", CONFIG, NOW)
    soon = replace(soon, urgency_deadline=NOW + timedelta(hours=6), next_action="Review")
    assert select_attention([soon], [], NOW, CONFIG).visible[0].why == "This expires within a day"


def test_canonical_consent_transition_retires_stale_request_and_keeps_recorded_paid_term_separate_from_access():
    row = producer_row("consent_requested", thread="consent:request-a")
    row["source_domain"] = "consent"
    row["attention_source"] = {
        "authority": "consent_audit",
        "id": "request-a",
        "state": "REQUESTED",
        "scope": "memory:test",
    }
    pending = source_event(row, "owner", CONFIG, NOW)
    assert pending.actionability == "approve"
    row["attention_source"]["state"] = "CONSENT_DENIED"
    denied = source_event(row, "owner", CONFIG, NOW)
    assert denied.case_id == pending.case_id and denied.state == "denied"
    assert not select_attention([denied], [], NOW, CONFIG).needs_you
    row["attention_source"]["state"] = "CONSENT_GRANTED"
    purchase = {
        "purchase_id": "purchase-a",
        "status": "staged",
        "price_cents": 1000,
        "fee_micro_usd": 90000,
        "refunded_cents": 0,
        "activation_at": (NOW - timedelta(days=1)).isoformat(),
        "expires_at": (NOW + timedelta(hours=23)).isoformat(),
    }
    row["attention_source"]["purchase"] = purchase
    ending = source_event(row, "owner", CONFIG, NOW)
    assert ending.case_id == pending.case_id and ending.state == "term ending"
    assert ending.next_action == "Review sharing"
    assert ending.proof["source_destination"] == "/one/consent?commerceRequestId=request-a"
    assert ending.proof["commerce_money"] == {
        "price_cents": 1000,
        "processing_fee_micro_usd": 90000,
        "net_earnings_micro_usd": 9910000,
    }
    purchase["expires_at"] = (NOW + timedelta(days=2)).isoformat()
    ordinary = source_event(row, "owner", CONFIG, NOW)
    assert (
        ordinary.state == "recorded term"
        and not select_attention([ordinary], [], NOW, CONFIG).visible
    )
    purchase["expires_at"] = (NOW - timedelta(seconds=1)).isoformat()
    expired = source_event(row, "owner", CONFIG, NOW)
    assert (
        expired.state == "expired"
        and expired.materiality == "change"
        and expired.actionability == "inform"
    )
