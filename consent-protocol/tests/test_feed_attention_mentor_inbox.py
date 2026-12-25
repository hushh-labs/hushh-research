"""Mentor Feed inbox contract tests (Requirements 1-5 & Must Hold 5)."""

from datetime import datetime, timedelta, timezone

from hushh_mcp.services.feed_attention_policy import (
    AttentionConfig,
    AttentionEvent,
    AttentionPreferences,
    is_action_required_case,
    is_urgent_case,
    select_attention,
)
from hushh_mcp.services.feed_attention_service import FeedAttentionService
from hushh_mcp.services.feed_attention_sources import PRODUCERS

NOW = datetime(2026, 12, 24, 9, 0, tzinfo=timezone.utc)
CONFIG = AttentionConfig()


def _ev(identity: str, **overrides) -> AttentionEvent:
    base = dict(
        intent="information_request",
        object_id=f"obj-{identity}",
        actors=("person-1",),
        subagent="drive",
        actionability="approve",
        urgency_deadline=None,
        materiality="decision",
        session_id=f"sess-{identity}",
        dedupe_key=identity,
        receipt_id=f"r-{identity}",
        expires_at=NOW + timedelta(days=5),
        sensitivity="private",
        source_id=identity,
        source_version="v1",
        occurred_at=NOW,
        state="pending",
        destination=f"/one/consent?id={identity}",
        verified=True,
        current=True,
        delegated=True,
        confirmed=False,
        next_action="Approve",
        category="drive",
        person_key="person-1",
    )
    return AttentionEvent(**(base | overrides))


def test_mentor_req_1_and_5_default_inbox_excludes_passive_outcomes_and_plain_messages():
    # Plain new message producers stay informational (searchable, not default action inbox).
    assert PRODUCERS["direct_message_received"]["materiality"] == "outcome"
    assert PRODUCERS["direct_message_received"].get("actionability", "inform") == "inform"
    assert PRODUCERS["location_circle_message"]["materiality"] == "outcome"
    assert PRODUCERS["location_circle_message"].get("actionability", "inform") == "inform"

    action_item = _ev("act-1")
    finished_outcome = _ev(
        "done-1",
        actionability="inform",
        materiality="outcome",
        confirmed=True,
        next_action=None,
        state="completed",
    )
    selection = select_attention([action_item, finished_outcome], [], NOW, CONFIG)
    assert [c.latest.source_id for c in selection.needs_you] == ["act-1"]
    assert all(is_action_required_case(c) for c in selection.needs_you)


def test_mentor_req_2_and_must_hold_5_pins_urgent_and_never_hides_actions_in_digest():
    # Even under Focus mode + quiet hours + digest preference, action-needed cards stay in needs_you.
    prefs = AttentionPreferences(
        focus_mode=True,
        quiet_hours_start="00:00",
        quiet_hours_end="23:59",
        subagent_tiers={"drive": "digest"},
    )
    normal_actions = [_ev(f"normal-{i}", occurred_at=NOW - timedelta(minutes=i)) for i in range(6)]
    urgent_deadline = _ev(
        "deadline-1",
        occurred_at=NOW - timedelta(hours=3),
        urgency_deadline=NOW + timedelta(hours=4),
    )
    blocker = _ev(
        "blocker-1",
        materiality="blocker",
        actionability="act",
        next_action="Reconnect",
        occurred_at=NOW - timedelta(hours=5),
    )
    selection = select_attention(
        [*normal_actions, urgent_deadline, blocker], [], NOW, CONFIG, preferences=prefs
    )
    ids = [c.latest.source_id for c in selection.needs_you]
    # All 8 action-needed items remain in needs_you (never hidden in digest).
    assert len(ids) == 8
    # Urgent (blocker + <24h deadline) are pinned at the very top ahead of normal actions.
    assert set(ids[:2]) == {"blocker-1", "deadline-1"}
    assert all(is_urgent_case(c, NOW) for c in selection.needs_you[:2])


def test_mentor_req_2_and_3_page_first_load_five_all_urgent_and_show_more_one_per_tap(monkeypatch):
    class _FakeStore:
        def runtime(self, owner):
            return {"enabled": True, "revision": "1"}

        def states(self, owner):
            return {}

        def feedback(self, owner, states):
            return []

        def load_preferences(self, owner, *, default_digest_times):
            return AttentionPreferences(digest_times=default_digest_times)

    class _FakeReader:
        def _get_db(self):
            return None

        def _to_item(self, row, owner):
            return None

    service = FeedAttentionService(_FakeReader(), clock=lambda: NOW)
    service.store = _FakeStore()

    # 7 normal action items -> first load returns 5 with remaining_count=2; Show more adds 1 per tap.
    seven_rows = [
        {
            "id": str(i + 1),
            "user_id": "owner-1",
            "thread_key": f"document:req-{i}",
            "read_at": None,
        }
        for i in range(7)
    ]
    seven_events = [
        _ev(f"req-{i}", receipt_id=str(i + 1), occurred_at=NOW - timedelta(minutes=i))
        for i in range(7)
    ]
    rows_by_id = {r["id"]: r for r in seven_rows}
    monkeypatch.setattr(
        service,
        "_snapshot",
        lambda owner: (
            NOW,
            seven_events,
            rows_by_id,
            {},
            AttentionPreferences(),
            select_attention(seven_events, [], NOW, CONFIG),
        ),
    )

    first = service.page("owner-1", view="for_you")
    assert len(first["items"]) == 5
    assert first["remaining_count"] == 2
    assert first["next_cursor"] is not None

    more_one = service.page("owner-1", view="for_you", cursor=first["next_cursor"], limit=1)
    assert len(more_one["items"]) == 1
    assert more_one["remaining_count"] == 1
    assert more_one["next_cursor"] is not None

    more_two = service.page("owner-1", view="for_you", cursor=more_one["next_cursor"], limit=1)
    assert len(more_two["items"]) == 1
    assert more_two["remaining_count"] == 0
    assert more_two["next_cursor"] is None

    # 6 urgent items (> 5) -> first load shows ALL 6 urgent items.
    six_urgent = [
        _ev(
            f"urg-{i}",
            receipt_id=str(i + 1),
            urgency_deadline=NOW + timedelta(hours=i + 1),
            occurred_at=NOW - timedelta(minutes=i),
        )
        for i in range(6)
    ]
    monkeypatch.setattr(
        service,
        "_snapshot",
        lambda owner: (
            NOW,
            six_urgent,
            rows_by_id,
            {},
            AttentionPreferences(),
            select_attention(six_urgent, [], NOW, CONFIG),
        ),
    )
    urgent_first = service.page("owner-1", view="for_you")
    assert len(urgent_first["items"]) == 6
    assert urgent_first["remaining_count"] == 0
    assert urgent_first["urgent_count"] == 6


def test_non_urgent_actions_sort_newest_first_and_never_leak_into_digest():
    # A 6-hour-old non-urgent action due in 3 days must rank AFTER a brand-new undated action,
    # and a 3rd same-source action must never leak into selection.digest.
    older_with_far_deadline = _ev(
        "old-far-deadline",
        occurred_at=NOW - timedelta(hours=6),
        urgency_deadline=NOW + timedelta(days=3),
    )
    newer_undated = _ev(
        "new-undated",
        occurred_at=NOW - timedelta(minutes=2),
        urgency_deadline=None,
    )
    third_same_source = _ev(
        "third-same-source",
        occurred_at=NOW - timedelta(hours=1),
        urgency_deadline=None,
    )
    selection = select_attention(
        [older_with_far_deadline, newer_undated, third_same_source], [], NOW, CONFIG
    )
    assert [c.latest.source_id for c in selection.needs_you] == [
        "new-undated",
        "third-same-source",
        "old-far-deadline",
    ]
    assert selection.digest == []


def test_for_you_explicit_limit_enforces_consistent_total_budget_with_live_alerts(monkeypatch):
    class _FakeStore:
        def runtime(self, owner):
            return {"enabled": True, "revision": "1"}

        def states(self, owner):
            return {}

        def feedback(self, owner, states):
            return []

        def load_preferences(self, owner, *, default_digest_times):
            return AttentionPreferences(digest_times=default_digest_times)

    class _FakeReader:
        def _get_db(self):
            return None

        def _to_item(self, row, owner):
            return None

    service = FeedAttentionService(_FakeReader(), clock=lambda: NOW)
    service.store = _FakeStore()

    live_events = [
        _ev(
            f"sos-{i}",
            receipt_id=f"live-{i}",
            intent="emergency_alert",
            subagent="location",
            active_emergency=True,
            sensitivity="safety",
            confirmed=True,
            materiality="emergency",
            actionability="act",
            state="active",
            occurred_at=NOW - timedelta(minutes=i),
        )
        for i in range(2)
    ]
    normal_events = [
        _ev(f"req-{i}", receipt_id=f"norm-{i}", occurred_at=NOW - timedelta(minutes=10 + i))
        for i in range(8)
    ]
    all_events = [*live_events, *normal_events]
    rows_by_id = {
        ev.receipt_id: {
            "id": ev.receipt_id,
            "user_id": "owner-1",
            "thread_key": f"op:{ev.source_id}",
            "read_at": None,
        }
        for ev in all_events
    }
    monkeypatch.setattr(
        service,
        "_snapshot",
        lambda owner: (
            NOW,
            all_events,
            rows_by_id,
            {},
            AttentionPreferences(),
            select_attention(all_events, [], NOW, CONFIG),
        ),
    )

    # First load: 2 live + 3 items = 5 total.
    first = service.page("owner-1", view="for_you")
    assert len(first["live"]) == 2
    assert len(first["items"]) == 3
    assert first["remaining_count"] == 5

    # Refresh with explicit total budget limit=6: 2 live + 4 items = 6 total (never 2 + 6 = 8).
    refreshed = service.page("owner-1", view="for_you", limit=6)
    assert len(refreshed["live"]) == 2
    assert len(refreshed["items"]) == 4
    assert refreshed["remaining_count"] == 4
