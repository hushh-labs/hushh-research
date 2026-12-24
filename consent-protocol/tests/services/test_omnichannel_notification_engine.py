"""Comprehensive tests for the Omnichannel Push Governance Engine & 6-Slot Dayparting."""

from __future__ import annotations

import sys
from datetime import date, datetime, timedelta, timezone
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from api.utils.fcm_messages import (
    DAILY_BRIEF_ANDROID_CHANNEL,
    PROACTIVE_COLLAPSE_TAG,
    SYSTEM_ALERT_ANDROID_CHANNEL,
    build_push_message,
)
from hushh_mcp.services.omnichannel_notification_engine import (
    active_daypart_slots,
    check_push_first_email_deconflict,
    compute_next_allowed_utc,
    is_user_recently_active,
    is_within_quiet_hours,
    match_current_daypart_slot,
    normalize_iana_timezone,
    resolve_user_timezone,
    sanitize_lockscreen_text,
)
from hushh_mcp.services.one_daily_habit_push_service import (
    _can_send_proactive_slot,
    select_daypart_candidate,
)


def test_canonical_iana_timezone_alias_normalization():
    assert normalize_iana_timezone("Asia/Calcutta") == "Asia/Kolkata"
    assert normalize_iana_timezone("asia/calcutta") == "Asia/Kolkata"
    assert normalize_iana_timezone("US/Pacific") == "America/Los_Angeles"
    assert normalize_iana_timezone("US/Eastern") == "America/New_York"
    assert normalize_iana_timezone("US/Central") == "America/Chicago"
    assert normalize_iana_timezone("US/Mountain") == "America/Denver"
    assert normalize_iana_timezone("GMT") == "UTC"
    assert normalize_iana_timezone("Europe/Kiev") == "Europe/Kyiv"
    assert normalize_iana_timezone("Not/A_Real_Zone") is None
    assert normalize_iana_timezone("") is None


def test_four_layer_timezone_resolution_waterfall():
    # Priority 1: explicit user_override beats auto_detected device TZ
    r1 = resolve_user_timezone(
        preferred_time_zone="Asia/Calcutta",
        preferred_source="user_override",
        device_time_zone="America/Los_Angeles",
        country_code="US",
    )
    assert r1.time_zone == "Asia/Kolkata"
    assert r1.source == "user_override"
    assert r1.is_multi_zone_fallback is False

    # Priority 2: auto_detected device TZ beats connector & country fallback
    r2 = resolve_user_timezone(
        preferred_time_zone="UTC",
        preferred_source="geo_fallback",
        device_time_zone="US/Pacific",
        connector_time_zone="America/New_York",
        country_code="IN",
    )
    assert r2.time_zone == "America/Los_Angeles"
    assert r2.source == "auto_detected"

    # Priority 3: connector / lifecycle email TZ when no device TZ synced
    r3 = resolve_user_timezone(
        lifecycle_email_time_zone="Asia/Kolkata",
        country_code="US",
    )
    assert r3.time_zone == "Asia/Kolkata"
    assert r3.source == "connector_metadata"

    # Priority 4a: single-zone country IN -> Asia/Kolkata
    r4a = resolve_user_timezone(country_code="IN")
    assert r4a.time_zone == "Asia/Kolkata"
    assert r4a.source == "geo_fallback"
    assert r4a.is_multi_zone_fallback is False

    # Priority 4b: multi-zone country US -> continental-safe ET daytime window
    r4b = resolve_user_timezone(country_code="US")
    assert r4b.time_zone == "America/New_York"
    assert r4b.source == "geo_fallback"
    assert r4b.is_multi_zone_fallback is True


def test_india_and_us_dst_quiet_hours_and_daypart_slots():
    # India IST (UTC+05:30): 03:05 UTC == 08:35 IST -> Slot 0 (Morning Brief 08:30-08:55)
    ist_tz = resolve_user_timezone(device_time_zone="Asia/Calcutta")
    ist_morning_utc = datetime(2026, 12, 27, 3, 5, tzinfo=timezone.utc)
    assert is_within_quiet_hours(resolved_tz=ist_tz, now=ist_morning_utc) is False
    matched_ist = match_current_daypart_slot(resolved_tz=ist_tz, now=ist_morning_utc)
    assert matched_ist is not None
    assert matched_ist[0] == 0
    assert matched_ist[1] == "morning_brief"

    # India IST 22:15 local == 16:45 UTC -> Quiet hours; wake at 08:00 IST next day (02:30 UTC)
    ist_night_utc = datetime(2026, 12, 27, 16, 45, tzinfo=timezone.utc)
    assert is_within_quiet_hours(resolved_tz=ist_tz, now=ist_night_utc) is True
    wake = compute_next_allowed_utc(resolved_tz=ist_tz, now=ist_night_utc)
    assert wake == datetime(2026, 12, 28, 2, 30, tzinfo=timezone.utc)

    # US Pacific Summer (PDT = UTC-7): 15:35 UTC == 08:35 PDT -> Slot 0
    pt_tz = resolve_user_timezone(device_time_zone="America/Los_Angeles")
    pdt_morning_utc = datetime(2026, 7, 15, 15, 35, tzinfo=timezone.utc)
    matched_pdt = match_current_daypart_slot(resolved_tz=pt_tz, now=pdt_morning_utc)
    assert matched_pdt is not None and matched_pdt[0] == 0

    # US Pacific Winter (PST = UTC-8): 16:35 UTC == 08:35 PST -> Slot 0
    pst_morning_utc = datetime(2026, 12, 27, 16, 35, tzinfo=timezone.utc)
    matched_pst = match_current_daypart_slot(resolved_tz=pt_tz, now=pst_morning_utc)
    assert matched_pst is not None and matched_pst[0] == 0

    # Multi-zone US fallback blocks 09:00 ET (06:00 PT!) and allows 14:00 ET (11:00 PT)
    us_fallback = resolve_user_timezone(country_code="US")
    et_9am_winter = datetime(2026, 12, 27, 14, 0, tzinfo=timezone.utc)  # 09:00 EST / 06:00 PST
    et_2pm_winter = datetime(2026, 12, 27, 19, 0, tzinfo=timezone.utc)  # 14:00 EST / 11:00 PST
    assert is_within_quiet_hours(resolved_tz=us_fallback, now=et_9am_winter) is True
    assert is_within_quiet_hours(resolved_tz=us_fallback, now=et_2pm_winter) is False


def test_daypart_slot_scaling_spacing_and_no_same_day_subagent_repeat():
    assert len(active_daypart_slots(6)) == 6
    assert len(active_daypart_slots(4)) == 4
    assert len(active_daypart_slots(2)) == 2

    now = datetime(2026, 12, 27, 15, 0, tzinfo=timezone.utc)
    today = date(2026, 12, 27)
    # Min spacing blocks slot if last proactive push was 90m ago (< 120m)
    assert (
        _can_send_proactive_slot(
            last_proactive_push_at=now - timedelta(minutes=90),
            daily_slots_sent_count=1,
            last_daypart_slot_date=today,
            last_daypart_slot_index=0,
            local_date=today,
            slot_index=1,
            now=now,
            max_slots=6,
            min_spacing_minutes=120,
        )
        is False
    )
    # Allowed once 125m elapsed and slot index changed
    assert (
        _can_send_proactive_slot(
            last_proactive_push_at=now - timedelta(minutes=125),
            daily_slots_sent_count=1,
            last_daypart_slot_date=today,
            last_daypart_slot_index=0,
            local_date=today,
            slot_index=1,
            now=now,
            max_slots=6,
            min_spacing_minutes=120,
        )
        is True
    )

    # Zero same-day subagent repeat across all 6 slots
    pitched: set[str] = set()
    for slot_name in (
        "morning_brief",
        "mid_morning_action",
        "midday_intelligence",
        "evening_commute",
        "prime_engagement",
        "night_wrap",
    ):
        cand = select_daypart_candidate(
            slot_name=slot_name,
            muted_subagents=set(),
            daily_pitched_subagents=pitched,
            touched_subagents=set(),
            local_date=today,
        )
        assert cand is not None
        assert cand.subagent_key not in pitched
        pitched.add(cand.subagent_key)
    assert len(pitched) == 6


def test_zero_pii_lockscreen_sanitizer_and_active_session_grace():
    fallback = "You have a new update in One."
    assert (
        sanitize_lockscreen_text("Reach alex@example.com now", fallback=fallback, max_length=120)
        == fallback
    )
    assert (
        sanitize_lockscreen_text("Balance is $14,250.50", fallback=fallback, max_length=120)
        == fallback
    )
    assert (
        sanitize_lockscreen_text("At 37.7749, -122.4194", fallback=fallback, max_length=120)
        == fallback
    )
    assert (
        sanitize_lockscreen_text("Your Morning Brief is ready", fallback=fallback, max_length=120)
        == "Your Morning Brief is ready"
    )

    now = datetime(2026, 12, 27, 12, 0, tzinfo=timezone.utc)
    assert is_user_recently_active(now - timedelta(minutes=3), now=now) is True
    assert is_user_recently_active(now - timedelta(minutes=6), now=now) is False


@pytest.mark.asyncio
async def test_push_first_email_fallback_deconfliction():
    now = datetime(2026, 12, 27, 12, 0, tzinfo=timezone.utc)

    # Case 1: Push sent 15m ago, unopened -> defer email until sent_at + 45m
    conn_grace = SimpleNamespace(
        fetchval=AsyncMock(return_value=True),
        fetchrow=AsyncMock(
            return_value={
                "sent_at": now - timedelta(minutes=15),
                "clicked_at": None,
                "engaged": False,
            }
        ),
    )
    decision, defer_until = await check_push_first_email_deconflict(
        conn_grace, owner_user_id="u1", dedup_key="dk-1", now=now
    )
    assert decision == "defer_grace"
    assert defer_until == now + timedelta(minutes=30)

    # Case 2: Push tapped -> suppress backup email completely
    conn_clicked = SimpleNamespace(
        fetchval=AsyncMock(return_value=True),
        fetchrow=AsyncMock(
            return_value={
                "sent_at": now - timedelta(minutes=10),
                "clicked_at": now - timedelta(minutes=5),
                "engaged": True,
            }
        ),
    )
    decision2, _ = await check_push_first_email_deconflict(
        conn_clicked, owner_user_id="u1", dedup_key="dk-1", now=now
    )
    assert decision2 == "suppress_clicked"

    # Case 3: Push sent 50m ago, still unopened -> allow backup email
    conn_expired = SimpleNamespace(
        fetchval=AsyncMock(return_value=True),
        fetchrow=AsyncMock(
            return_value={
                "sent_at": now - timedelta(minutes=50),
                "clicked_at": None,
                "engaged": False,
            }
        ),
    )
    decision3, _ = await check_push_first_email_deconflict(
        conn_expired, owner_user_id="u1", dedup_key="dk-1", now=now
    )
    assert decision3 == "allow"


def test_fcm_proactive_daily_brief_and_active_push_contracts():
    from firebase_admin import messaging
    from firebase_admin.messaging import _MessagingService

    android_target = "android-device-id"
    ios_target = "ios-device-id"

    # Proactive 6-slot brief uses dedicated Android channel, APNs collapse-id, no badge=1 clobber
    android_brief = _MessagingService.encode_message(
        build_push_message(
            messaging,
            token=android_target,
            platform="android",
            data={"type": "habit.morning_brief", "proactive_brief": "true", "subagent_key": "one"},
            title="Your Morning Brief is ready",
            body="Start your day in One.",
            request_url="/?brief=morning",
            notification_tag=PROACTIVE_COLLAPSE_TAG,
            show_alert=True,
        )
    )
    assert android_brief["android"]["notification"]["channel_id"] == DAILY_BRIEF_ANDROID_CHANNEL
    assert android_brief["android"]["notification"]["tag"] == PROACTIVE_COLLAPSE_TAG

    ios_brief = _MessagingService.encode_message(
        build_push_message(
            messaging,
            token=ios_target,
            platform="ios",
            data={
                "type": "habit.morning_brief",
                "proactive_brief": "true",
                "subagent_key": "one",
                "notification_category": "ONE_PROACTIVE_ONE",
            },
            title="Your Morning Brief is ready",
            body="Start your day in One.",
            request_url="/?brief=morning",
            notification_tag=PROACTIVE_COLLAPSE_TAG,
            show_alert=True,
        )
    )
    assert ios_brief["apns"]["headers"]["apns-collapse-id"] == PROACTIVE_COLLAPSE_TAG
    assert "badge" not in ios_brief["apns"]["payload"]["aps"]
    assert ios_brief["apns"]["payload"]["aps"]["category"] == "ONE_PROACTIVE_ONE"
    assert ios_brief["apns"]["payload"]["aps"]["interruption-level"] == "active"

    # Un-silenced Circle join (AUD-06) delivers real alert on activity channel (NOT daily briefs!)
    circle_join = _MessagingService.encode_message(
        build_push_message(
            messaging,
            token=android_target,
            platform="android",
            data={"type": "location_circle_code_joined", "circle_id": "c1"},
            title="Joined your Circle",
            body="Alex joined Family.",
            request_url="/one/location?view=people",
            notification_tag="circle-join:c1",
            show_alert=True,
        )
    )
    assert circle_join["notification"]["title"] == "Joined your Circle"
    assert circle_join["android"]["notification"]["channel_id"] == SYSTEM_ALERT_ANDROID_CHANNEL

    # location_publish_requested gets high-priority Doze wakeup even when silent (AUD-14)
    loc_pub = _MessagingService.encode_message(
        build_push_message(
            messaging,
            token=android_target,
            platform="android",
            data={"type": "location_publish_requested"},
            title="",
            body="",
            request_url="/one/location",
            notification_tag="loc-pub:1",
            show_alert=False,
        )
    )
    assert loc_pub["android"]["priority"] == "high"
    assert loc_pub["android"]["ttl"] == "120s"


def test_send_user_data_push_uses_send_each_for_multi_device_and_cleans_stale(monkeypatch):
    from hushh_mcp.services import push_notifications as push_module

    class _FakeUnregistered(Exception):
        pass

    cleaned: list[str] = []
    monkeypatch.setattr("api.utils.firebase_admin.ensure_firebase_admin", lambda: (True, None))
    monkeypatch.setattr(
        "db.db_client.get_db",
        lambda: SimpleNamespace(
            execute_raw=lambda *_args, **_kwargs: SimpleNamespace(
                data=[
                    {"token": "tok-ios", "platform": "ios"},
                    {"token": "tok-stale", "platform": "android"},
                ]
            )
        ),
    )
    monkeypatch.setattr(
        push_module,
        "remove_stale_push_token",
        lambda _db, _uid, token: cleaned.append(token),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.log_push_delivery_ledger_sync",
        lambda **_kwargs: None,
    )
    send_each = MagicMock(
        return_value=SimpleNamespace(
            responses=[
                SimpleNamespace(success=True, exception=None),
                SimpleNamespace(success=False, exception=_FakeUnregistered("gone")),
            ]
        )
    )
    fake_messaging = SimpleNamespace(
        send=MagicMock(),
        send_each=send_each,
        UnregisteredError=_FakeUnregistered,
        SenderIdMismatchError=type("SenderMismatch", (Exception,), {}),
    )
    fake_admin = ModuleType("firebase_admin")
    fake_admin.messaging = fake_messaging
    monkeypatch.setitem(sys.modules, "firebase_admin", fake_admin)
    monkeypatch.setattr("api.utils.fcm_messages.build_push_message", lambda *_a, **_kw: object())

    sent = push_module.send_user_data_push(
        "user-1",
        notification_type="kai_analysis_completed",
        title="One Finance analysis is ready",
        body="Tap to view your review.",
        deep_link="/one/finance",
        notification_tag="kai:run-1",
        notification_category="ONE_FINANCE",
    )
    assert sent == 1
    assert send_each.call_count == 1
    assert fake_messaging.send.call_count == 0
    assert cleaned == ["tok-stale"]


def test_send_user_data_push_falls_back_to_send_when_send_each_raises(monkeypatch):
    from hushh_mcp.services import push_notifications as push_module

    delivered_tokens: list[str] = []
    monkeypatch.setattr("api.utils.firebase_admin.ensure_firebase_admin", lambda: (True, None))
    monkeypatch.setattr(
        "db.db_client.get_db",
        lambda: SimpleNamespace(
            execute_raw=lambda *_args, **_kwargs: SimpleNamespace(
                data=[
                    {"token": "tok-ios-1", "platform": "ios"},
                    {"token": "tok-ios-2", "platform": "ios"},
                ]
            )
        ),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.log_push_delivery_ledger_sync",
        lambda **_kwargs: None,
    )
    send_each = MagicMock(side_effect=RuntimeError("batch transport unavailable"))
    send_single = MagicMock(side_effect=lambda msg: delivered_tokens.append(msg.token) or "ok")
    fake_messaging = SimpleNamespace(
        send=send_single,
        send_each=send_each,
        UnregisteredError=type("Unregistered", (Exception,), {}),
        SenderIdMismatchError=type("SenderMismatch", (Exception,), {}),
    )
    fake_admin = ModuleType("firebase_admin")
    fake_admin.messaging = fake_messaging
    monkeypatch.setitem(sys.modules, "firebase_admin", fake_admin)
    monkeypatch.setattr(
        "api.utils.fcm_messages.build_push_message",
        lambda *_a, **kw: SimpleNamespace(token=kw["token"]),
    )

    sent = push_module.send_user_data_push(
        "user-1",
        notification_type="connection_request",
        title="Request",
        body="Fixture",
        deep_link="/one/connect",
        notification_tag="fixture",
        notification_category="CONSENT_REQUEST",
    )
    assert sent == 2
    assert send_each.call_count == 1
    assert send_single.call_count == 2
    assert delivered_tokens == ["tok-ios-1", "tok-ios-2"]


def test_advisor_billing_offer_dispatches_push_after_commit_and_skips_on_rollback(monkeypatch):
    from contextlib import contextmanager

    from hushh_mcp.services import advisor_review_billing as billing_mod

    events: list[str] = []
    push_calls: list[tuple[str, dict[str, str]]] = []
    should_fail_commit = {"flag": False}

    class _FakeConn:
        def execute(self, *_args, **_kwargs):
            return SimpleNamespace(mappings=lambda: SimpleNamespace(first=lambda: None))

    class _FakeEngine:
        @contextmanager
        def begin(self):
            events.append("tx_enter")
            try:
                yield _FakeConn()
                if should_fail_commit["flag"]:
                    raise RuntimeError("simulated commit failure")
                events.append("tx_commit")
            except Exception:
                events.append("tx_rollback")
                raise

    fake_db = SimpleNamespace(engine=_FakeEngine())
    fake_provider = SimpleNamespace(
        Account=SimpleNamespace(
            retrieve=lambda account, api_key: {
                "id": account,
                "details_submitted": True,
                "payouts_enabled": True,
                "capabilities": {"transfers": "active"},
            }
        )
    )
    review_row = {
        "id": "rev-1",
        "owner_user_id": "owner-1",
        "advisor_user_id": "advisor-1",
        "plan_revision": 1,
    }
    monkeypatch.setattr(billing_mod, "test_config", lambda: ("stub-api-key", "stub-webhook-key"))
    monkeypatch.setattr(billing_mod, "lock_review", lambda *_a, **_kw: review_row)
    monkeypatch.setattr(billing_mod, "require_accepted", lambda *_a, **_kw: None)
    monkeypatch.setattr(billing_mod, "payee", lambda *_a, **_kw: "acct_123")
    monkeypatch.setattr(billing_mod, "one", lambda *_a, **_kw: None)
    monkeypatch.setattr(billing_mod, "load_payment", lambda *_a, **_kw: None)
    monkeypatch.setattr(
        "hushh_mcp.services.push_notifications.send_advisor_review_push",
        lambda user_id, **kw: events.append("push_sent") or push_calls.append((user_id, kw)) or 1,
    )

    body = SimpleNamespace(model_dump=lambda: {"amountCents": 5000, "interval": "one_time"})
    service = billing_mod.AdvisorBillingService(db=fake_db, provider=fake_provider)
    assert service.offer("advisor-1", "rev-1", body) == {"offered": True}
    assert events == ["tx_enter", "tx_commit", "push_sent"]
    assert push_calls == [("owner-1", {"review_id": "rev-1", "role": "owner"})]

    # Negative control: rollback must not send a push notification.
    events.clear()
    push_calls.clear()
    should_fail_commit["flag"] = True
    with pytest.raises(RuntimeError, match="simulated commit failure"):
        service.offer("advisor-1", "rev-1", body)
    assert events == ["tx_enter", "tx_rollback"]
    assert push_calls == []


def test_advisor_meeting_propose_time_dispatches_push_after_commit_and_skips_on_rollback(
    monkeypatch,
):
    from contextlib import contextmanager
    from datetime import timedelta

    from hushh_mcp.services import advisor_review_meetings as meetings_mod

    events: list[str] = []
    push_calls: list[tuple[str, dict[str, str]]] = []
    should_fail_commit = {"flag": False}

    class _FakeConn:
        def execute(self, *_args, **_kwargs):
            return SimpleNamespace(mappings=lambda: SimpleNamespace(first=lambda: None))

    class _FakeEngine:
        @contextmanager
        def begin(self):
            events.append("tx_enter")
            try:
                yield _FakeConn()
                if should_fail_commit["flag"]:
                    raise RuntimeError("simulated meeting commit failure")
                events.append("tx_commit")
            except Exception:
                events.append("tx_rollback")
                raise

    fake_db = SimpleNamespace(engine=_FakeEngine())
    review_row = {
        "id": "rev-2",
        "owner_user_id": "owner-2",
        "advisor_user_id": "advisor-2",
    }
    monkeypatch.setattr(meetings_mod, "lock_review", lambda *_a, **_kw: review_row)
    monkeypatch.setattr(meetings_mod, "require_accepted", lambda *_a, **_kw: None)
    monkeypatch.setattr(meetings_mod, "meeting_parts", lambda *_a, **_kw: ({}, []))
    monkeypatch.setattr(meetings_mod, "write_meeting", lambda *_a, **_kw: None)
    monkeypatch.setattr(meetings_mod, "public_meeting", lambda value: {"id": value["id"]})
    monkeypatch.setattr(
        "hushh_mcp.services.push_notifications.send_advisor_review_push",
        lambda user_id, **kw: events.append("push_sent") or push_calls.append((user_id, kw)) or 1,
    )

    start_at = datetime.now(timezone.utc) + timedelta(hours=3)
    end_at = start_at + timedelta(minutes=30)
    body = SimpleNamespace(
        startAt=start_at,
        endAt=end_at,
        model_fields_set=set(),
        model_dump=lambda **_kw: {
            "startAt": start_at.isoformat(),
            "endAt": end_at.isoformat(),
        },
    )
    service = meetings_mod.AdvisorMeetingService(db=fake_db, calendar=SimpleNamespace())
    result = service.propose_time("owner-2", "rev-2", body)
    assert "id" in result
    assert events == ["tx_enter", "tx_commit", "push_sent"]
    assert push_calls == [("advisor-2", {"review_id": "rev-2", "role": "advisor"})]

    # Negative control: rollback must not send a push notification.
    events.clear()
    push_calls.clear()
    should_fail_commit["flag"] = True
    with pytest.raises(RuntimeError, match="simulated meeting commit failure"):
        service.propose_time("owner-2", "rev-2", body)
    assert events == ["tx_enter", "tx_rollback"]
    assert push_calls == []
