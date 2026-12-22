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
