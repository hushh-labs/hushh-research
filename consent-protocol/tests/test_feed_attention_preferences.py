"""Feed plan P1 fixtures: Following, preferences, Focus/quiet hours, and Test #7."""

from dataclasses import replace
from datetime import datetime, timedelta, timezone

import pytest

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


@pytest.mark.parametrize(
    ("instant", "zone", "slot", "expected"),
    [
        ("2026-12-23T03:35:00+00:00", "Asia/Kolkata", "09:00", "2026-12-23T03:30:00+00:00"),
        ("2026-03-08T07:05:00+00:00", "America/New_York", "02:30", "2026-03-08T07:00:00+00:00"),
        ("2026-11-01T05:35:00+00:00", "America/New_York", "01:30", "2026-11-01T05:30:00+00:00"),
        ("2026-11-01T06:35:00+00:00", "America/New_York", "01:30", "2026-11-01T06:30:00+00:00"),
    ],
)
def test_digest_slots_use_owner_zone_and_coalesce_dst_without_changing_slot_identity(
    instant, zone, slot, expected
):
    from hushh_mcp.services.feed_attention_digest import due_slot

    now = datetime.fromisoformat(instant)
    due = due_slot(
        now, AttentionPreferences(time_zone=zone, digest_enabled=True, digest_times=(slot,))
    )
    assert due.slot_time == slot and due.scheduled_for == datetime.fromisoformat(expected)
    assert due.local_date.isoformat() == instant[:10]


def test_digest_is_explicit_opt_in_quiet_and_bounded_catchup_with_no_burst():
    from hushh_mcp.services.feed_attention_digest import due_slot

    now = datetime(2026, 12, 23, 3, 35, tzinfo=timezone.utc)
    prefs = AttentionPreferences(time_zone="Asia/Kolkata", digest_times=("08:55", "09:00"))
    assert due_slot(now, prefs) is None
    prefs = replace(prefs, digest_enabled=True)
    assert due_slot(now, prefs).slot_time == "09:00"
    assert due_slot(now + timedelta(minutes=30), prefs) is None
    assert due_slot(now, replace(prefs, focus_mode=True)) is None
    assert due_slot(now, replace(prefs, quiet_hours_start="22:00", quiet_hours_end="10:00")) is None
    with pytest.raises(ValueError):
        due_slot(now, replace(prefs, time_zone="Not/AZone"))


def test_quiet_hours_and_context_use_saved_zone_and_enabled_digests_hold_tier_two_outcomes():
    now = datetime(2026, 12, 23, 0, 0, tzinfo=timezone.utc)  # 05:30 in India
    prefs = AttentionPreferences(
        time_zone="Asia/Kolkata", quiet_hours_start="22:00", quiet_hours_end="07:00"
    )
    result = select_attention([_event()], [], now, CONFIG, preferences=prefs)
    assert not result.visible and result.digest
    result = select_attention(
        [_event()], [], NOW, CONFIG, preferences=AttentionPreferences(digest_enabled=True)
    )
    assert not result.visible and result.digest
    result = select_attention(
        [_event()],
        [],
        NOW,
        CONFIG,
        preferences=AttentionPreferences(
            digest_enabled=True, subagent_tiers={"location": "workspace"}
        ),
    )
    assert not result.visible and not result.digest and result.suppressed


@pytest.mark.asyncio
async def test_digest_shutdown_stops_and_drains_its_mutating_thread(monkeypatch):
    import asyncio
    import threading

    from hushh_mcp.services import feed_attention_digest, feed_attention_push

    started, finished = threading.Event(), threading.Event()
    saw_stop = []

    def sweep(**options):
        started.set()
        saw_stop.append(options["stop_event"].wait(2))
        finished.set()
        return 0

    monkeypatch.setattr(feed_attention_digest, "run_digest_sweep", sweep)
    task = asyncio.create_task(
        feed_attention_push._digest_tick(feed_attention_digest.DigestSweepCursor())
    )
    assert await asyncio.to_thread(started.wait, 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert saw_stop == [True] and finished.is_set()
