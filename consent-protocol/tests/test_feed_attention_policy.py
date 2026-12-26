"""Attention fixture contracts; these do not substitute for live UAT evidence."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone

from hushh_mcp.services.feed_attention_policy import (
    AttentionConfig,
    AttentionEvent,
    AttentionFeedback,
    select_attention,
)

NOW = datetime(2026, 12, 12, 9, tzinfo=timezone.utc)
CONFIG = AttentionConfig()


def event(identity="request-1", **values):
    fields = dict(
        intent="share_location",
        object_id="operation-1",
        actors=("person-1",),
        subagent="location",
        actionability="inform",
        urgency_deadline=None,
        materiality="outcome",
        session_id="confirmed-operation-1",
        dedupe_key=identity,
        receipt_id="receipt-" + identity,
        expires_at=None,
        sensitivity="private",
        source_id=identity,
        source_version="active",
        occurred_at=NOW,
        state="active",
        destination="/one/location?grant=" + identity,
        verified=True,
        current=True,
        delegated=True,
        confirmed=True,
        category="location",
        person_key="person-1",
    )
    return AttentionEvent(**(fields | values))


def test_ten_recipient_operation_keeps_one_case_through_expiry_with_separate_failure():
    rows = [event(f"grant-{n}", actors=(f"person-{n}",)) for n in range(10)]
    first = select_attention(rows, [], NOW, CONFIG)
    assert len(first.visible) == 1 and len(first.visible[0].events) == 10
    ended = replace(rows[0], state="expired", source_version="expired", materiality="change")
    updated = select_attention([ended, *rows[1:]], [], NOW, CONFIG)
    assert updated.visible[0].id == first.visible[0].id
    assert updated.visible[0].material_version != first.visible[0].material_version
    failed = replace(
        rows[-1],
        state="failed",
        source_version="failed",
        exception=True,
        materiality="blocker",
        actionability="act",
        next_action="Review remaining",
    )
    partial = select_attention([*rows[:-1], failed], [], NOW, CONFIG)
    assert len(partial.visible) == 2
    assert sorted(len(case.events) for case in partial.visible) == [1, 10]
    assert any(case.latest.next_action == "Review remaining" for case in partial.visible)
    # A foreign/unconfirmed event cannot borrow an operation's verified identity.
    assert select_attention([replace(rows[0], verified=False)], [], NOW, CONFIG).visible == []


def test_request_source_requires_current_permission_receipts_and_keeps_payment_action():
    from hushh_mcp.services.feed_attention_sources import source_event

    row = dict(
        id=1,
        source_domain="connected_systems",
        event_type="document_share_outcome",
        created_at=NOW,
        thread_key="document:request-1",
        source_action_required=True,
        metadata={},
        attention_source={
            "authority": "drive_share_requests",
            "id": "request-1",
            "state": "completed",
            "person": "other",
            "viewer_is_owner": False,
        },
    )
    # A completed request label without a current successful permission effect
    # is not delivery proof and cannot produce a confirmed result.
    assert source_event(row, "owner", CONFIG, NOW) is None
    row["metadata"] = {"current_delivery_total_count": 2, "current_delivery_confirmed_count": 1}
    result = source_event(row, "owner", CONFIG, NOW)
    assert (
        result.state == "partial" and result.exception and result.next_action == "Review remaining"
    )
    row["metadata"]["current_access_stopped"] = True
    assert source_event(row, "owner", CONFIG, NOW) is None
    row.update(
        event_type="document_share_payment_ready", metadata={"current_payment_state": "payable"}
    )
    row["attention_source"]["state"] = "approved"
    result = source_event(row, "owner", CONFIG, NOW)
    assert result.materiality == "decision" and result.next_action == "Review payment"


def test_twenty_connect_outcomes_and_three_individual_pending_decisions_are_two_cases():
    rows = [
        event(
            f"connection-{n}",
            intent="connect",
            object_id="network-1",
            subagent="connections",
            category="connections",
            state="accepted",
            source_version="accepted",
            session_id="confirmed-batch-1",
        )
        for n in range(20)
    ]
    pending = [
        event(
            f"pending-{n}",
            intent="review_connections",
            object_id="incoming-requests",
            session_id="open-review-queue",
            subagent="connections",
            category="connections",
            actionability="approve",
            materiality="decision",
            state="pending",
            source_version="pending",
            next_action="Review",
        )
        for n in range(3)
    ]
    result = select_attention([*rows, *pending], [], NOW, CONFIG)
    assert sorted(len(case.events) for case in result.visible) == [3, 20]
    assert len(result.needs_you) == 1
    assert len({child.source_id for child in result.needs_you[0].events}) == 3


def test_paid_request_stays_one_case_and_uncertain_settlement_is_not_a_confirmed_outcome():
    request = event(
        intent="information_request",
        object_id="request-1",
        subagent="consent",
        category="consent",
        session_id="request-1",
        materiality="decision",
        actionability="approve",
        next_action="Set price",
        state="pending",
    )
    first = select_attention([request], [], NOW, CONFIG).visible[0]
    active = replace(
        request,
        materiality="outcome",
        actionability="inform",
        state="active",
        source_version="consent:active",
        next_action=None,
    )
    assert select_attention([active], [], NOW, CONFIG).visible[0].id == first.id
    uncertain = replace(active, state="processing", confirmed=False)
    assert select_attention([uncertain], [], NOW, CONFIG).visible == []
    routine = [replace(active, materiality="routine", source_id=f"fetch-{n}") for n in range(100)]
    assert select_attention(routine, [], NOW, CONFIG).visible == []


def test_heavy_day_is_capped_normalized_and_source_diverse_before_any_page_slice():
    routine_counts = {
        "mail": 100,
        "receipts": 100,
        "files": 50,
        "prices": 100,
        "messages": 20,
        "goals": 7,
    }
    routine = [
        event(f"{kind}-{n}", subagent=kind, category=kind, materiality="routine")
        for kind, count in routine_counts.items()
        for n in range(count)
    ]
    meaningful = [
        event(
            f"mail-{n}",
            intent="reply",
            object_id=f"thread-{n}",
            subagent="mail",
            category="mail",
            person_key=f"sender-{n}",
            materiality="decision",
            actionability="act",
            next_action="Reply",
        )
        for n in range(100)
    ]
    meaningful += [
        event(
            "calendar",
            object_id="meeting-1",
            subagent="calendar",
            category="calendar",
            person_key="organizer",
        ),
        event(
            "finance",
            object_id="report-1",
            subagent="finance",
            category="finance",
            person_key="advisor",
        ),
    ]
    result = select_attention([*routine, *meaningful], [], NOW, CONFIG)
    assert len(result.visible) <= 7
    assert all(not case.needs_you for case in result.digest)
    assert len({case.id for case in [*result.visible, *result.needs_you, *result.digest]}) == len(
        meaningful
    )
    assert {case.latest.subagent for case in result.visible} >= {"calendar", "finance", "mail"}
    agents = [case.latest.subagent for case in result.visible]
    assert not any(len(set(agents[i : i + 3])) == 1 for i in range(len(agents) - 2))
    assert len(result.needs_you) == 100
    # All source rows still exist independently of attention selection.
    assert len(routine) == 377


def test_schedule_failure_cannot_be_muted_or_silently_deferred():
    failed = event(
        "occurrence-1",
        intent="scheduled_task",
        object_id="schedule-1",
        subagent="goals",
        category="goals",
        materiality="blocker",
        actionability="act",
        state="failed",
        source_version="failed",
        schedule_failure=True,
        next_action="Review task",
        destination="/one/tasks?occurrence=occurrence-1",
    )
    controls = [
        AttentionFeedback("mute_category", "goals"),
        AttentionFeedback("not_interested", "scheduled_task"),
    ]
    result = select_attention([failed], controls, NOW, CONFIG)
    assert len(result.visible) == 1
    assert result.visible[0].tier == 0 and result.visible[0].latest.next_action


def test_two_active_sos_incidents_stay_pinned_even_for_the_same_person():
    rows = [
        event(
            f"incident-{n}",
            materiality="change",
            sensitivity="safety",
            active_emergency=True,
            intent="emergency",
            person_key="same-person",
        )
        for n in range(2)
    ]
    result = select_attention(rows, [AttentionFeedback("mute_category", "location")], NOW, CONFIG)
    assert len(result.live) == 2 and all(case.tier == 0 for case in result.live)
    assert result.visible == [] and result.digest == []


def test_dismissal_resurfaces_only_for_material_change_and_other_controls_preserve_proof():
    original = event()
    shown = select_attention([original], [], NOW, CONFIG).visible[0]
    dismissed = [AttentionFeedback("dismiss", shown.id, shown.material_version)]
    retry = replace(original, source_id="retry-transport-2", occurred_at=NOW + timedelta(minutes=1))
    assert select_attention([retry], dismissed, NOW, CONFIG).visible == []
    changed = replace(original, source_version="scope:changed", materiality="change")
    assert len(select_attention([changed], dismissed, NOW, CONFIG).visible) == 1
    for control in [
        AttentionFeedback("mute_person", "person-1"),
        AttentionFeedback("mute_category", "location"),
        AttentionFeedback("not_interested", "share_location"),
    ]:
        assert select_attention([original], [control], NOW, CONFIG).visible == []
    assert original.receipt_id == "receipt-request-1" and original.destination
    # No operation or proof field is rewritten by any presentation control.
    assert original == event()


def test_every_admitted_case_has_the_required_source_trace_and_truthful_reason():
    case = select_attention([event()], [], NOW, CONFIG).visible[0]
    assert all(
        (
            case.why,
            case.latest.actors,
            case.latest.object_id,
            case.latest.state,
            case.latest.receipt_id,
            case.latest.destination,
        )
    )
    assert select_attention([event(actors=())], [], NOW, CONFIG).visible == []
    assert (
        select_attention([event(destination="//another-origin/record")], [], NOW, CONFIG).visible
        == []
    )


def test_consent_cancelled_drive_retry_bulk_stopped_and_circle_lifecycle_producers_admit():
    from hushh_mcp.services.feed_attention_sources import source_event

    cases = [
        (
            "consent_cancelled",
            "consent",
            "consent:bundle-1",
            "consent",
            "change",
            "inform",
            True,
            None,
        ),
        (
            "drive_question_retry_required",
            "connected_systems",
            "document-question:req-1",
            "document_question",
            "blocker",
            "act",
            True,
            "Retry",
        ),
        (
            "drive_bulk_stopped",
            "connected_systems",
            "file-bulk:bulk-1",
            "file_operation",
            "change",
            "inform",
            False,
            None,
        ),
        (
            "circle_deleted",
            "location",
            "location-operation:circle-1",
            "circle",
            "change",
            "inform",
            False,
            None,
        ),
        (
            "circle_membership_ended",
            "location",
            "circle-membership:mem-1",
            "circle",
            "change",
            "inform",
            False,
            None,
        ),
        (
            "circle_member_left",
            "location",
            "circle-membership:mem-2",
            "circle",
            "change",
            "inform",
            False,
            None,
        ),
        (
            "circle_invite_cancelled",
            "location",
            "circle-invite:inv-1",
            "circle",
            "change",
            "inform",
            False,
            None,
        ),
    ]
    for (
        event_type,
        domain,
        thread_key,
        expected_intent,
        expected_materiality,
        expected_actionability,
        expected_exception,
        expected_next_action,
    ) in cases:
        row = {
            "id": 100,
            "source_domain": domain,
            "event_type": event_type,
            "created_at": NOW,
            "thread_key": thread_key,
            "source_action_required": True,
            "metadata": {},
        }
        admitted = source_event(row, "owner-1", CONFIG, NOW)
        assert admitted is not None, f"{event_type} must be admitted into Attention v1"
        assert admitted.intent == expected_intent
        assert admitted.materiality == expected_materiality
        assert admitted.actionability == expected_actionability
        assert admitted.exception is expected_exception
        assert admitted.next_action == expected_next_action
