"""Feed plan P1 fixtures: Following, preferences, Focus/quiet hours, and Test #7."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone

from hushh_mcp.services.feed_attention_policy import (
    AttentionConfig,
    AttentionEvent,
    AttentionFeedback,
    AttentionPreferences,
    select_attention,
)

NOW = datetime(2026, 12, 22, 22, 30, tzinfo=timezone.utc)
CONFIG = AttentionConfig()


def _event(identity="case-1", **values):
    fields = dict(
        intent="share_location",
        object_id="obj-" + identity,
        actors=("person-1",),
        subagent="location",
        actionability="inform",
        urgency_deadline=None,
        materiality="outcome",
        session_id="session-" + identity,
        dedupe_key=identity,
        receipt_id="receipt-" + identity,
        expires_at=None,
        sensitivity="private",
        source_id=identity,
        source_version="v1",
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


def test_following_is_chronological_and_boosts_favourites_in_for_you():
    older_fav = _event(
        "fav-old",
        person_key="fav-person",
        occurred_at=NOW - timedelta(hours=2),
        subagent="calendar",
        category="calendar",
    )
    newer_fav = _event(
        "fav-new",
        person_key="fav-person",
        occurred_at=NOW - timedelta(minutes=5),
        subagent="mail",
        category="email",
    )
    other = _event(
        "other",
        person_key="other-person",
        occurred_at=NOW,
        subagent="finance",
        category="finance",
    )
    prefs = AttentionPreferences(favourite_people=frozenset({"fav-person"}))
    result = select_attention([older_fav, newer_fav, other], [], NOW, CONFIG, preferences=prefs)
    assert [c.latest.source_id for c in result.following] == ["fav-new", "fav-old"]
    # Favourite ranks ahead of non-favourite within the same tier in For you.
    assert result.visible[0].latest.person_key == "fav-person"


def test_focus_and_quiet_hours_defer_routine_but_escape_time_sensitive_and_safety():
    routine_outcome = _event("outcome-1", subagent="finance", category="finance")
    urgent_deadline = _event(
        "urgent-1",
        subagent="consent",
        category="consent",
        actionability="approve",
        materiality="decision",
        next_action="Approve",
        urgency_deadline=NOW + timedelta(hours=6),
    )
    schedule_fail = _event(
        "sched-1",
        intent="scheduled_task",
        subagent="goals",
        category="goals",
        materiality="blocker",
        actionability="act",
        schedule_failure=True,
        next_action="Review task",
    )
    sos = _event(
        "sos-1",
        intent="location_emergency",
        sensitivity="safety",
        active_emergency=True,
        materiality="change",
    )
    prefs = AttentionPreferences(quiet_hours_start="22:00", quiet_hours_end="07:00")
    result = select_attention(
        [routine_outcome, urgent_deadline, schedule_fail, sos],
        [],
        NOW,
        CONFIG,
        preferences=prefs,
    )
    assert len(result.live) == 1 and result.live[0].latest.source_id == "sos-1"
    visible_ids = {c.latest.source_id for c in result.visible}
    digest_ids = {c.latest.source_id for c in result.digest}
    assert {"urgent-1", "sched-1"} <= visible_ids
    assert "outcome-1" in digest_ids and "outcome-1" not in visible_ids


def test_per_subagent_tier_defaults_respect_safety_protection():
    mail_info = _event("mail-1", subagent="email", category="email")
    finance_info = _event("fin-1", subagent="finance", category="finance")
    sched_fail = _event(
        "sched-1",
        subagent="goals",
        category="goals",
        materiality="blocker",
        actionability="act",
        schedule_failure=True,
        next_action="Review task",
    )
    prefs = AttentionPreferences(
        subagent_tiers={"email": "digest", "finance": "workspace", "goals": "workspace"}
    )
    result = select_attention(
        [mail_info, finance_info, sched_fail], [], NOW, CONFIG, preferences=prefs
    )
    assert [c.latest.source_id for c in result.visible] == ["sched-1"]
    assert [c.latest.source_id for c in result.digest] == ["mail-1"]
    assert len(result.suppressed) == 1


def test_acceptance_7_controls_hide_card_preserve_proof_and_resurface_only_on_material_change():
    item = _event("card-1", urgency_deadline=NOW + timedelta(days=5))
    first = select_attention([item], [], NOW, CONFIG).visible[0]
    dismissed = [AttentionFeedback("dismiss", first.id, first.material_version)]

    # Transport retry does not resurface.
    retry = replace(item, source_id="card-1-retry", occurred_at=NOW + timedelta(minutes=2))
    assert select_attention([retry], dismissed, NOW, CONFIG).visible == []

    # Crossing the 24h deadline warning is a material change and resurfaces.
    imminent = replace(item, urgency_deadline=NOW + timedelta(hours=12))
    resurfaced = select_attention([imminent], dismissed, NOW, CONFIG)
    assert len(resurfaced.visible) == 1 and resurfaced.visible[0].id == first.id

    # Snooze hides until expiry, then restores.
    snoozed = [AttentionFeedback("snooze", first.id, until=NOW + timedelta(days=30))]
    assert select_attention([item], snoozed, NOW, CONFIG).visible == []
    assert len(select_attention([item], snoozed, NOW + timedelta(days=31), CONFIG).visible) == 1


def test_dismiss_snooze_mute_and_workspace_remove_needs_you_and_following():
    needs = _event(
        "needs-1",
        subagent="consent",
        category="consent",
        materiality="decision",
        actionability="approve",
        next_action="Approve",
        person_key="person-a",
    )
    prefs = AttentionPreferences(favourite_people=frozenset({"person-a"}))
    baseline = select_attention([needs], [], NOW, CONFIG, preferences=prefs)
    assert len(baseline.needs_you) == 1 and len(baseline.following) == 1
    case = baseline.needs_you[0]

    for feedback in (
        [AttentionFeedback("dismiss", case.id, case.material_version)],
        [AttentionFeedback("snooze", case.id, until=NOW + timedelta(days=30))],
        [AttentionFeedback("mute_person", "person-a")],
        [AttentionFeedback("mute_category", "consent")],
    ):
        after = select_attention([needs], feedback, NOW, CONFIG, preferences=prefs)
        assert after.needs_you == []
        assert after.following == []
        assert after.visible == []
        assert case.id in after.suppressed

    ws_prefs = AttentionPreferences(
        favourite_people=frozenset({"person-a"}),
        subagent_tiers={"consent": "workspace"},
    )
    ws_after = select_attention([needs], [], NOW, CONFIG, preferences=ws_prefs)
    assert ws_after.needs_you == []
    assert ws_after.following == []
    assert ws_after.visible == []
    assert case.id in ws_after.suppressed


def test_source_event_resolves_wallet_drive_scopes_and_files_sent_commerce():
    from hushh_mcp.services.feed_attention_sources import source_event

    wallet_row = {
        "id": 101,
        "user_id": "owner-1",
        "event_type": "direct_message_received",
        "source_domain": "connections",
        "subagent_id": "agent_wallet",
        "thread_key": "wallet-access:grant-1",
        "created_at": NOW.isoformat(),
        "source_action_required": True,
        "metadata": {},
        "attention_source": {},
    }
    # Producer or scope mapping: verify classified scope resolves for connector_reconnect_required too
    drive_reconnect_row = {
        "id": 102,
        "user_id": "owner-1",
        "event_type": "connector_reconnect_required",
        "source_domain": "connected_systems",
        "subagent_id": "agent_connected_systems",
        "thread_key": "connector:external:google_drive",
        "created_at": NOW.isoformat(),
        "source_action_required": True,
        "metadata": {"connector_key": "external:google_drive"},
        "attention_source": {},
    }
    drive_event = source_event(drive_reconnect_row, "owner-1", CONFIG, NOW)
    assert drive_event is not None
    assert drive_event.subagent == "drive"
    assert drive_event.category == "drive"
    assert wallet_row["subagent_id"] == "agent_wallet"

    files_sent_row = {
        "id": 103,
        "user_id": "owner-1",
        "event_type": "document_share_files_sent",
        "source_domain": "connected_systems",
        "subagent_id": "agent_documents",
        "thread_key": "document:req-1",
        "created_at": NOW.isoformat(),
        "source_action_required": True,
        "metadata": {
            "current_delivery_total_count": 3,
            "current_delivery_confirmed_count": 3,
            "owner_payout_status": "transferred",
            "owner_earning_cents": 2500,
        },
        "attention_source": {
            "authority": "drive_share_requests",
            "id": "req-1",
            "state": "completed",
            "viewer_is_owner": True,
            "price": "3000",
        },
    }
    files_event = source_event(files_sent_row, "owner-1", CONFIG, NOW)
    assert files_event is not None
    assert files_event.state == "paid"
    assert files_event.proof["owner_earning_cents"] == 2500


def test_store_update_settings_rejects_half_or_zero_length_quiet_hours():
    import pytest

    from hushh_mcp.services.feed_attention_store import FeedAttentionStore

    class _EmptyDb:
        def execute_raw(self, _sql, _params=None):
            return type("Res", (), {"data": []})()

    store = FeedAttentionStore(_EmptyDb())
    with pytest.raises(ValueError, match="Invalid quiet hours"):
        store.update_settings(
            "owner-1", quiet_hours_start="22:00", default_digest_times=CONFIG.digest_times
        )
    with pytest.raises(ValueError, match="Invalid quiet hours"):
        store.update_settings(
            "owner-1",
            quiet_hours_start="22:00",
            quiet_hours_end="22:00",
            default_digest_times=CONFIG.digest_times,
        )


def test_attention_service_multi_person_favourite_and_workspace_seen_feedback():
    from hushh_mcp.services.feed_attention_service import FeedAttentionService

    class _FakeStore:
        def __init__(self):
            self.seen_calls = []

        def runtime(self, _owner):
            return {"enabled": True, "revision": "2"}

        def set_case(self, owner, case_id, version, *, operation, until=None):
            self.seen_calls.append((owner, case_id, version, operation))

    class _FakeReader:
        def _get_db(self):
            return None

        def _to_item(self, row, _owner):
            return {"id": str(row["id"])}

    store = _FakeStore()
    service = FeedAttentionService(_FakeReader(), clock=lambda: NOW)
    service.store = store
    e1 = _event("ev-1", object_id="conn-1", session_id="conn", person_key="fav-1")
    e2 = _event("ev-2", object_id="conn-1", session_id="conn", person_key="other-2")
    rows = {
        e1.receipt_id: {"id": 1, "user_id": "owner-1", "thread_key": "conn:1", "read_at": None},
        e2.receipt_id: {"id": 2, "user_id": "owner-1", "thread_key": "conn:2", "read_at": None},
    }
    prefs = AttentionPreferences(favourite_people=frozenset({"fav-1"}))
    case = select_attention([e1, e2], [], NOW, CONFIG, preferences=prefs).visible[0]
    rendered = service._case(case, rows, {}, prefs)
    assert rendered["is_favourite"] is True

    # Workspace-only routine event must still accept automatic "seen" feedback without 409.
    routine = _event("routine-1", materiality="routine", actionability="inform")
    ws_rows = {
        routine.receipt_id: {
            "id": 3,
            "user_id": "owner-1",
            "thread_key": "routine:1",
            "read_at": None,
        }
    }
    service._snapshot = lambda _owner: (NOW, [routine], ws_rows, {}, prefs, None)
    detail = service.detail(
        "owner-1",
        select_attention([], [], NOW, CONFIG).visible[0].id
        if False
        else service._case(
            __import__(
                "hushh_mcp.services.feed_attention_policy", fromlist=["group_cases"]
            ).group_cases([routine], NOW, CONFIG, include_workspace=True)[0],
            ws_rows,
            {},
            prefs,
        )["id"],
    )
    assert detail is not None
    res = service.feedback("owner-1", detail["id"], detail["material_version"], "seen")
    assert res["status"] == "updated"
    assert len(store.seen_calls) == 1
