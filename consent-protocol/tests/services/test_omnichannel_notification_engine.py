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


def test_preference_toggles_enforce_messages_agent_activity_muted_subagents_and_preserve_sos(
    monkeypatch,
):
    from hushh_mcp.services import push_notifications as push_module
    from hushh_mcp.services.omnichannel_notification_engine import (
        evaluate_transactional_preference_row,
    )

    pref_state: dict[str, object] = {
        "messages_and_requests_enabled": False,
        "agent_activity_enabled": True,
        "muted_subagents": [],
    }
    sent_calls: list[str] = []

    monkeypatch.setattr("api.utils.firebase_admin.ensure_firebase_admin", lambda: (True, None))
    monkeypatch.setattr(
        "hushh_mcp.services.system_push_delivery.durable_push_receipt",
        lambda *_a, **_kw: None,
    )

    def _fake_execute_raw(sql: str, *_args, **_kwargs):
        if "one_push_notification_preferences" in sql:
            return SimpleNamespace(data=[dict(pref_state)])
        return SimpleNamespace(data=[{"token": "ios-tok-1", "platform": "ios"}])

    monkeypatch.setattr(
        "db.db_client.get_db",
        lambda: SimpleNamespace(execute_raw=_fake_execute_raw),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.log_push_delivery_ledger_sync",
        lambda **_kw: None,
    )
    fake_messaging = SimpleNamespace(
        send=lambda msg: sent_calls.append(msg.notification_type) or "ok",
        UnregisteredError=type("Unregistered", (Exception,), {}),
        SenderIdMismatchError=type("SenderMismatch", (Exception,), {}),
    )
    fake_admin = ModuleType("firebase_admin")
    fake_admin.messaging = fake_messaging
    monkeypatch.setitem(sys.modules, "firebase_admin", fake_admin)
    monkeypatch.setattr(
        "api.utils.fcm_messages.build_push_message",
        lambda *_a, **kw: SimpleNamespace(token=kw["token"], notification_type=kw["data"]["type"]),
    )

    # 1. messages_and_requests_enabled=False suppresses DMs, Wallet & Consent requests.
    assert (
        push_module.send_user_data_push(
            "user-pref-1",
            notification_type="direct_message",
            title="Message",
            body="New message",
            deep_link="/one/connect",
            notification_tag="dm:1",
            notification_category="ONE_CHAT",
        )
        == 0
    )
    assert push_module.send_wallet_activity_push("user-pref-1", resource_id="req-1") == 0
    assert (
        push_module.send_user_data_push(
            "user-pref-1",
            notification_type="consent_granted",
            title="Approved",
            body="Approved",
            deep_link="/one/consent",
            notification_tag="consent:1",
            notification_category="CONSENT_GRANTED",
        )
        == 0
    )
    assert sent_calls == []

    # 2. P0 SOS safety alert MUST STILL DELIVER even with messages_and_requests_enabled=False!
    sos_sent = push_module.send_user_data_push(
        "user-pref-1",
        notification_type="location_share_created",
        title="Emergency SOS",
        body="Emergency alert",
        deep_link="/one/location",
        notification_tag="sos:1",
        notification_category="ONE_LOCATION_SOS",
        data={"share_kind": "sos"},
    )
    assert sos_sent == 1
    assert sent_calls == ["location_share_created"]

    # 3. agent_activity_enabled=False suppresses subagent update senders & one_reply.
    sent_calls.clear()
    pref_state.update(
        {
            "messages_and_requests_enabled": True,
            "agent_activity_enabled": False,
            "muted_subagents": [],
        }
    )
    assert push_module.send_finance_activity_push("user-pref-1", resource_id="run-1") == 0
    assert push_module.send_advisor_review_push("user-pref-1", review_id="rev-1") == 0
    assert push_module.send_world_model_ready_push("user-pref-1", draft_id="draft-1") == 0
    assert push_module.send_career_activity_push("user-pref-1") == 0
    assert (
        push_module.send_personal_agent_lifecycle_push(
            "user-pref-1", event_type="personal_agent_ready", operation_id="op-1"
        )
        == 0
    )
    assert (
        push_module.send_user_data_push(
            "user-pref-1",
            notification_type="one_reply",
            title="Hussh One",
            body="One replied",
            deep_link="/one/feed",
            notification_tag="one_reply:1",
            notification_category="ONE_CHAT",
        )
        == 0
    )
    assert sent_calls == []

    # 4. muted_subagents suppresses only muted subagent while allowing unmuted ones.
    pref_state.update(
        {
            "messages_and_requests_enabled": True,
            "agent_activity_enabled": True,
            "muted_subagents": ["finance"],
        }
    )
    assert push_module.send_finance_activity_push("user-pref-1", resource_id="run-2") == 0
    assert push_module.send_advisor_review_push("user-pref-1", review_id="rev-2") == 1
    assert sent_calls == ["advisor_review_updated"]

    # Silent sync_only notifications always pass preference checks.
    assert (
        evaluate_transactional_preference_row(
            {"messages_and_requests_enabled": False, "agent_activity_enabled": False},
            notification_type="connection_graph_changed",
            data={"sync_only": "true"},
            show_alert=False,
        )
        is True
    )


@pytest.mark.asyncio
async def test_feed_attention_sweep_enforces_agent_activity_and_muted_subagents(monkeypatch):
    from hushh_mcp.services.feed_attention_push import FeedCandidate, run_feed_attention_sweep

    class _MemStore:
        def __init__(self, rows: list[FeedCandidate]) -> None:
            self._rows = rows
            self.settled: list[tuple[str, str]] = []

        async def candidates(self, *, event_types: list[str], limit: int) -> list[FeedCandidate]:
            return self._rows

        async def claim(self, *, user_id: str, item_id: str, daily_cap: int) -> str | None:
            return "sent"

        async def settle(self, *, user_id: str, item_id: str, outcome: str) -> None:
            self.settled.append((item_id, outcome))

        async def prune(self) -> None:
            return None

    monkeypatch.setattr(
        "db.db_client.get_db",
        lambda: SimpleNamespace(
            execute_raw=lambda *_a, **_kw: SimpleNamespace(
                data=[
                    {
                        "messages_and_requests_enabled": True,
                        "agent_activity_enabled": True,
                        "muted_subagents": ["mail"],
                    }
                ]
            )
        ),
    )

    sent_items: list[str] = []

    async def _sender(_uid: str, payload: dict[str, object]) -> int:
        sent_items.append(str(payload["data"]["feed_item_id"]))  # type: ignore[index]
        return 1

    store = _MemStore(
        [
            FeedCandidate("10", "user-1", "mail_information_request_detected"),
            FeedCandidate("11", "user-1", "kai_analysis_completed"),
        ]
    )
    counts = await run_feed_attention_sweep(store=store, sender=_sender)
    assert sent_items == ["11"]
    assert store.settled == [("10", "no_device")]
    assert counts == {"sent": 1, "throttled": 0, "no_device": 1}


@pytest.mark.asyncio
async def test_dark_stage_blocks_new_senders_and_skips_lifecycle_email_drain(monkeypatch):
    from fastapi import Response

    from api.routes.one import push_preferences as route_mod
    from hushh_mcp.services import push_notifications as push_module

    called: list[str] = []
    monkeypatch.setattr(
        push_module,
        "send_user_data_push",
        lambda *_a, **_kw: called.append("send") or 1,
    )
    monkeypatch.setenv("ONE_BACKGROUND_PUSH_DISABLED", "true")
    assert push_module.send_wallet_activity_push("u1", resource_id="r1") == 0
    assert push_module.send_finance_activity_push("u1", resource_id="r1") == 0
    assert push_module.send_world_model_ready_push("u1", draft_id="d1") == 0
    assert push_module.send_advisor_review_push("u1", review_id="rev1") == 0
    assert push_module.send_career_activity_push("u1") == 0
    assert (
        push_module.send_personal_agent_lifecycle_push(
            "u1", event_type="personal_agent_ready", operation_id="op1"
        )
        == 0
    )
    assert called == []

    email_drain_called = False

    async def _boom_email_drain(**_kw):
        nonlocal email_drain_called
        email_drain_called = True
        return {"sent": 1}

    monkeypatch.setattr(
        "hushh_mcp.services.one_lifecycle_reminder_service.drain_lifecycle_reminders",
        _boom_email_drain,
    )
    monkeypatch.setattr(route_mod, "get_firebase_auth_app", lambda: object())
    resp = await route_mod.drain_omnichannel_lifecycle_route(
        response=Response(),
        limit=10,
        _authorized=None,
    )
    import json

    body = json.loads(resp.body.decode("utf-8"))
    assert resp.status_code == 200
    assert email_drain_called is False
    assert body["lifecycle_email"] == {"disabled": 1}
    assert body["habit_push"]["enabled"] == 0
    assert body["winback_push"]["enabled"] == 0


def test_platform_widening_and_zero_daily_slots_alignment(monkeypatch):
    from hushh_mcp.one_adk.turn_completion import one_reply_push
    from hushh_mcp.services.feed_attention_push import feed_attention_push
    from hushh_mcp.services.omnichannel_notification_engine import proactive_daily_slots_limit

    monkeypatch.delenv("ONE_PROACTIVE_PUSH_ENABLED", raising=False)
    monkeypatch.delenv("ONE_BACKGROUND_PUSH_DISABLED", raising=False)
    monkeypatch.delenv("HUSHH_DARK_STAGE_REVISION", raising=False)

    assert one_reply_push("conv-1")["platforms"] == frozenset({"ios", "android"})
    assert feed_attention_push("42")["platforms"] == frozenset({"ios", "android"})

    monkeypatch.setenv("ONE_PROACTIVE_PUSH_ENABLED", "true")
    assert one_reply_push("conv-1")["platforms"] == frozenset({"ios", "android", "web"})
    assert feed_attention_push("42")["platforms"] == frozenset({"ios", "android", "web"})

    monkeypatch.setenv("HUSHH_DARK_STAGE_REVISION", "true")
    assert one_reply_push("conv-1")["platforms"] == frozenset({"ios", "android"})
    assert feed_attention_push("42")["platforms"] == frozenset({"ios", "android"})

    # ONE_PROACTIVE_DAILY_SLOTS=0 disables daypart slots cleanly (matches #11817).
    monkeypatch.setenv("ONE_PROACTIVE_DAILY_SLOTS", "0")
    assert proactive_daily_slots_limit() == 0
    assert active_daypart_slots() == ()
    assert (
        _can_send_proactive_slot(
            last_proactive_push_at=None,
            daily_slots_sent_count=0,
            last_daypart_slot_date=None,
            last_daypart_slot_index=None,
            local_date=date(2026, 12, 27),
            slot_index=0,
            now=datetime(2026, 12, 27, 12, 0, tzinfo=timezone.utc),
            max_slots=0,
            min_spacing_minutes=120,
        )
        is False
    )


def test_send_user_data_push_detailed_distinguishes_transient_failure_from_no_devices(monkeypatch):
    from hushh_mcp.services import push_notifications as push_module

    class _Unregistered(Exception):
        pass

    cleaned: list[str] = []
    monkeypatch.setattr("api.utils.firebase_admin.ensure_firebase_admin", lambda: (True, None))
    monkeypatch.setattr(
        "hushh_mcp.services.system_push_delivery.durable_push_receipt",
        lambda *_a, **_kw: None,
    )
    monkeypatch.setattr(
        push_module,
        "remove_stale_push_token",
        lambda _db, _uid, tok: cleaned.append(tok),
    )
    monkeypatch.setattr(
        "db.db_client.get_db",
        lambda: SimpleNamespace(
            execute_raw=lambda *_a, **_kw: SimpleNamespace(
                data=[{"token": "tok-1", "platform": "ios"}]
            )
        ),
    )
    monkeypatch.setattr(
        "api.utils.fcm_messages.build_push_message",
        lambda *_a, **kw: SimpleNamespace(token=kw["token"]),
    )

    # Case 1: transient FCM failure -> (0, "failed")
    fake_admin = ModuleType("firebase_admin")
    fake_admin.messaging = SimpleNamespace(
        send=MagicMock(side_effect=RuntimeError("FCM 503 Unavailable")),
        UnregisteredError=_Unregistered,
        SenderIdMismatchError=type("SenderMismatch", (Exception,), {}),
    )
    monkeypatch.setitem(sys.modules, "firebase_admin", fake_admin)
    assert push_module.send_user_data_push_detailed(
        "user-1",
        notification_type="habit.morning_brief",
        title="Brief",
        body="Ready",
        deep_link="/",
        notification_tag="one-daily-pulse",
        notification_category="ONE_PROACTIVE_ONE",
        data={"proactive_brief": "true"},
        include_user_id=False,
    ) == (0, "failed")

    # Case 2: unregistered token -> cleaned up and (0, "no_registered_devices")
    fake_admin.messaging = SimpleNamespace(
        send=MagicMock(side_effect=_Unregistered("stale")),
        UnregisteredError=_Unregistered,
        SenderIdMismatchError=type("SenderMismatch", (Exception,), {}),
    )
    assert push_module.send_user_data_push_detailed(
        "user-1",
        notification_type="habit.morning_brief",
        title="Brief",
        body="Ready",
        deep_link="/",
        notification_tag="one-daily-pulse",
        notification_category="ONE_PROACTIVE_ONE",
        data={"proactive_brief": "true"},
        include_user_id=False,
    ) == (0, "no_registered_devices")
    assert cleaned == ["tok-1"]


@pytest.mark.asyncio
async def test_proactive_drains_release_db_pool_before_offloaded_fcm_and_settle_states(
    monkeypatch,
):
    import asyncio
    import threading
    import time

    from hushh_mcp.services import one_daily_habit_push_service as habit_mod
    from hushh_mcp.services import one_inactivity_winback_service as winback_mod

    monkeypatch.setenv("ONE_PROACTIVE_PUSH_ENABLED", "true")
    monkeypatch.delenv("ONE_BACKGROUND_PUSH_DISABLED", raising=False)
    monkeypatch.delenv("HUSHH_DARK_STAGE_REVISION", raising=False)
    monkeypatch.setenv("ONE_PROACTIVE_DAILY_SLOTS", "6")

    main_thread = threading.current_thread()
    pool_state = {"active_conns": 0, "max_active_during_fcm": -1}
    executed_sql: list[tuple[str, tuple[object, ...]]] = []
    fcm_threads: list[threading.Thread] = []

    now_utc = datetime(2026, 12, 27, 3, 5, tzinfo=timezone.utc)  # 08:35 IST -> Slot 0

    class _FakeConn:
        async def fetchval(self, query: str, *args):
            if "one_push_notification_preferences" in query:
                return True
            if "one_user_engagement_state" in query:
                return True
            return False

        async def fetch(self, query: str, *args):
            if "FROM one_user_engagement_state e" in query:
                return [
                    {
                        "user_id": "u-winback",
                        "last_active_at": now_utc - timedelta(hours=30),
                        "touched_subagents": [],
                        "winback_stage": "active",
                        "last_winback_sent_at": None,
                        "last_pitched_subagent": None,
                        "nudges_and_unfinished_work_enabled": True,
                        "quiet_hours_enabled": True,
                        "quiet_hours_start": 22,
                        "quiet_hours_end": 8,
                        "pref_tz": "Asia/Kolkata",
                        "time_zone_source": "user_override",
                        "muted_subagents": [],
                        "email_tz": None,
                        "device_tz": "Asia/Kolkata",
                    }
                ]
            if "daily_slots_sent_count" in query:
                return [
                    {
                        "user_id": "u-sent",
                        "daily_brief_enabled": True,
                        "quiet_hours_enabled": True,
                        "quiet_hours_start": 22,
                        "quiet_hours_end": 8,
                        "pref_tz": "Asia/Kolkata",
                        "time_zone_source": "user_override",
                        "muted_subagents": [],
                        "email_tz": None,
                        "device_tz": "Asia/Kolkata",
                        "last_active_at": None,
                        "touched_subagents": [],
                        "winback_stage": "active",
                        "last_daypart_slot_date": None,
                        "last_daypart_slot_index": None,
                        "daily_pitched_subagents": [],
                        "daily_slots_sent_count": 0,
                        "last_proactive_push_at": None,
                    },
                    {
                        "user_id": "u-transient",
                        "daily_brief_enabled": True,
                        "quiet_hours_enabled": True,
                        "quiet_hours_start": 22,
                        "quiet_hours_end": 8,
                        "pref_tz": "Asia/Kolkata",
                        "time_zone_source": "user_override",
                        "muted_subagents": [],
                        "email_tz": None,
                        "device_tz": "Asia/Kolkata",
                        "last_active_at": None,
                        "touched_subagents": [],
                        "winback_stage": "active",
                        "last_daypart_slot_date": None,
                        "last_daypart_slot_index": None,
                        "daily_pitched_subagents": [],
                        "daily_slots_sent_count": 0,
                        "last_proactive_push_at": None,
                    },
                    {
                        "user_id": "u-nodevice",
                        "daily_brief_enabled": True,
                        "quiet_hours_enabled": True,
                        "quiet_hours_start": 22,
                        "quiet_hours_end": 8,
                        "pref_tz": "Asia/Kolkata",
                        "time_zone_source": "user_override",
                        "muted_subagents": [],
                        "email_tz": None,
                        "device_tz": "Asia/Kolkata",
                        "last_active_at": None,
                        "touched_subagents": [],
                        "winback_stage": "active",
                        "last_daypart_slot_date": None,
                        "last_daypart_slot_index": None,
                        "daily_pitched_subagents": [],
                        "daily_slots_sent_count": 0,
                        "last_proactive_push_at": None,
                    },
                ]
            return []

        async def fetchrow(self, query: str, *args):
            if "INSERT INTO one_proactive_push_outbox" in query:
                return {"outbox_id": f"00000000-0000-4000-8000-00000000000{len(executed_sql) + 1}"}
            if "FROM one_push_notification_preferences p" in query:
                return {
                    "agent_activity_enabled": True,
                    "daily_brief_enabled": True,
                    "nudges_and_unfinished_work_enabled": True,
                    "proactive_opt_in_at": now_utc - timedelta(days=2),
                    "quiet_hours_enabled": True,
                    "quiet_hours_start": 22,
                    "quiet_hours_end": 8,
                    "pref_tz": "Asia/Kolkata",
                    "time_zone_source": "user_override",
                    "muted_subagents": [],
                    "email_tz": None,
                    "device_tz": "Asia/Kolkata",
                }
            if "SET state = 'sending'" in query:
                return {"outbox_id": args[0]}
            return None

        async def execute(self, query: str, *args):
            executed_sql.append((query, args))
            return "UPDATE 1"

    class _AcquireCtx:
        async def __aenter__(self):
            pool_state["active_conns"] += 1
            return _FakeConn()

        async def __aexit__(self, *_exc):
            pool_state["active_conns"] -= 1

    class _FakePool:
        def acquire(self):
            return _AcquireCtx()

    def _fake_push_detailed(user_id: str, **_kw):
        fcm_threads.append(threading.current_thread())
        pool_state["max_active_during_fcm"] = max(
            pool_state["max_active_during_fcm"], pool_state["active_conns"]
        )
        time.sleep(0.04)  # Simulates slow sync FCM HTTP call
        if user_id == "u-transient":
            return 0, "failed"
        if user_id == "u-nodevice":
            return 0, "no_registered_devices"
        return 1, "sent"

    monkeypatch.setattr(habit_mod, "get_pool", AsyncMock(return_value=_FakePool()))
    monkeypatch.setattr(winback_mod, "get_pool", AsyncMock(return_value=_FakePool()))
    monkeypatch.setattr(habit_mod, "send_user_data_push_detailed", _fake_push_detailed)

    # Verify event loop stays responsive while sync FCM runs in worker threads.
    ticks = 0

    async def _ticker():
        nonlocal ticks
        for _ in range(3):
            await asyncio.sleep(0.01)
            ticks += 1

    drain_res, _ = await asyncio.gather(
        habit_mod.drain_daily_habit_and_checkpoint_pushes(limit=10, now=now_utc),
        _ticker(),
    )
    assert drain_res == {
        "enabled": 1,
        "daypart_sent": 1,
        "checkpoint_sent": 0,
        "meeting_prep_sent": 0,
    }
    assert ticks == 3
    assert pool_state["max_active_during_fcm"] == 0  # DB pool released before FCM!
    assert len(fcm_threads) == 3
    assert all(t is not main_thread for t in fcm_threads)  # Offloaded off event loop!

    # First-time outbound daypart insert must write last_active_at = NULL (never utc_now).
    engagement_inserts = [
        sql for sql, _args in executed_sql if "INSERT INTO one_user_engagement_state" in sql
    ]
    assert len(engagement_inserts) == 1
    assert "VALUES (\n                            $1, $2, NULL," in engagement_inserts[0]

    # Async ledger write happened directly on asyncpg connection.
    ledger_inserts = [
        sql for sql, _args in executed_sql if "INSERT INTO one_push_engagement_ledger" in sql
    ]
    assert len(ledger_inserts) == 1

    # Transient failure settles as state = 'failed', while no_devices settles as 'suppressed'.
    assert any(
        "SET state = 'failed'" in sql and "fcm_transient_error" in sql
        for sql, _args in executed_sql
    )
    assert any(
        "SET state = 'suppressed'" in sql and args[1] == "no_registered_devices"
        for sql, args in executed_sql
    )

    # Win-back drain also releases pool before worker-thread FCM dispatch.
    fcm_threads.clear()
    pool_state["max_active_during_fcm"] = -1
    winback_res = await winback_mod.drain_inactivity_winback_pushes(limit=10, now=now_utc)
    assert winback_res == {"enabled": 1, "winback_sent": 1}
    assert pool_state["max_active_during_fcm"] == 0
    assert len(fcm_threads) == 1 and fcm_threads[0] is not main_thread


@pytest.mark.asyncio
async def test_consent_approve_non_bundle_emits_zero_pii_push_and_uuid_defers(monkeypatch):
    import json

    from api.routes import consent as consent_routes

    pushed: list[tuple[str, dict[str, object]]] = []
    feed_events: list[dict[str, object]] = []

    monkeypatch.setattr(
        consent_routes,
        "get_dynamic_scope_description",
        lambda _s: "SECRET NET WORTH $4,500,000",
    )
    monkeypatch.setattr(
        "hushh_mcp.services.consent_db.resolve_approval_requester_notification_target_sync",
        lambda **_kw: {
            "requester_user_id": "requester-uid-1",
            "subject_display_name": "Alice Private",
            "subject_person_ref": "person-ref-99",
            "subject_photo_url": None,
        },
    )
    monkeypatch.setattr(
        "hushh_mcp.services.feed_service.FeedService.record_event",
        lambda self, **kw: feed_events.append(kw),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.push_notifications.send_user_data_push",
        lambda uid, **kw: pushed.append((uid, kw)) or 1,
    )

    # 1. Non-bundle approval (empty or non-UUID bundle_id) emits Zero-PII push without scope_desc.
    await consent_routes._notify_consent_approval_requester(
        subject_user_id="owner-1",
        request_id="req-non-bundle",
        requested_scope="attr.financial.net_worth",
        bundle_id="legacy-non-uuid",
        metadata={"bundle_id": "legacy-non-uuid"},
    )
    assert len(feed_events) == 1
    assert len(pushed) == 1
    uid, payload = pushed[0]
    assert uid == "requester-uid-1"
    assert payload["notification_type"] == "consent_granted"
    assert payload["include_user_id"] is False
    assert payload["deep_link"] == "/people/person-ref-99?section=shared"
    serialized = json.dumps(payload, default=str)
    assert "SECRET NET WORTH" not in serialized
    assert "$4,500,000" not in serialized
    assert "Alice Private" not in serialized

    # 2. Empty bundle_id also emits Zero-PII push (even if feed write raises).
    pushed.clear()
    monkeypatch.setattr(
        "hushh_mcp.services.feed_service.FeedService.record_event",
        MagicMock(side_effect=RuntimeError("transient feed error")),
    )
    await consent_routes._notify_consent_approval_requester(
        subject_user_id="owner-1",
        request_id="req-empty-bundle",
        requested_scope="attr.financial.net_worth",
        bundle_id="",
        metadata={},
    )
    assert len(pushed) == 1

    # 3. Valid UUID bundle_id defers to consent_listener (no duplicate push).
    pushed.clear()
    await consent_routes._notify_consent_approval_requester(
        subject_user_id="owner-1",
        request_id="req-uuid-bundle",
        requested_scope="attr.financial.net_worth",
        bundle_id="11111111-2222-4333-8444-555555555555",
        metadata={"bundle_id": "11111111-2222-4333-8444-555555555555"},
    )
    assert pushed == []


@pytest.mark.asyncio
async def test_stage_dark_short_circuits_background_workers_before_leasing_shared_db(monkeypatch):
    from hushh_mcp.services import circle_chat_notifications as circle_mod
    from hushh_mcp.services import direct_message_notifications as dm_mod
    from hushh_mcp.services import feed_attention_push as feed_mod
    from hushh_mcp.services import omnichannel_notification_engine as engine_mod
    from hushh_mcp.services import system_push_delivery as sys_mod

    monkeypatch.delenv("ONE_BACKGROUND_PUSH_DISABLED", raising=False)
    monkeypatch.delenv("HUSHH_DARK_STAGE_REVISION", raising=False)
    monkeypatch.setenv("ONE_FEED_ATTENTION_PUSH_ENABLED", "true")
    monkeypatch.setenv("HUSHH_TRAFFIC_POSTURE", "stage_dark")

    assert engine_mod.background_push_disabled() is True
    assert feed_mod.feed_attention_enabled() is False

    # None of the dispatchers or workers may touch get_db() on stage_dark.
    boom_db = MagicMock(side_effect=AssertionError("dark-stage must not lease shared DB rows"))
    monkeypatch.setattr(sys_mod, "get_db", boom_db)
    monkeypatch.setattr(circle_mod, "get_db", boom_db)
    monkeypatch.setattr(dm_mod, "get_db", boom_db)

    assert sys_mod.dispatch_system_pushes() == 0
    assert circle_mod.dispatch_circle_chat_pushes() == 0
    assert dm_mod.dispatch_direct_message_pushes() == 0
    await sys_mod.run_system_push_worker()
    await circle_mod.run_circle_chat_push_worker()
    await dm_mod.run_direct_message_push_worker()
    assert boom_db.call_count == 0


def test_direct_fcm_paths_enforce_messages_and_requests_and_stage_dark(monkeypatch):
    from contextlib import contextmanager

    from api import consent_listener
    from hushh_mcp.services import chat_push_delivery as chat_mod
    from hushh_mcp.services import one_location_agent_service as loc_mod

    monkeypatch.delenv("ONE_BACKGROUND_PUSH_DISABLED", raising=False)
    monkeypatch.delenv("HUSHH_DARK_STAGE_REVISION", raising=False)
    monkeypatch.setenv("HUSHH_TRAFFIC_POSTURE", "live")
    monkeypatch.setattr("api.utils.firebase_admin.ensure_firebase_admin", lambda: (True, None))
    monkeypatch.setattr(
        "hushh_mcp.services.system_push_delivery.durable_push_receipt",
        lambda *_a, **_kw: None,
    )

    fcm_calls: list[str] = []
    fake_messaging = SimpleNamespace(
        send=lambda msg: fcm_calls.append(getattr(msg, "notification_type", "sent")) or "ok",
        UnregisteredError=type("Unregistered", (Exception,), {}),
        SenderIdMismatchError=type("SenderMismatch", (Exception,), {}),
    )
    fake_admin = ModuleType("firebase_admin")
    fake_admin.messaging = fake_messaging
    monkeypatch.setitem(sys.modules, "firebase_admin", fake_admin)
    monkeypatch.setattr(
        "api.utils.fcm_messages.build_push_message",
        lambda *_a, **kw: SimpleNamespace(
            token=kw["token"], notification_type=kw["data"].get("type", "unknown")
        ),
    )

    # 1. Direct Messages / Circle Chat (`deliver_chat_push`) enforces messages_and_requests_enabled.
    class _PrefConn:
        @contextmanager
        def begin_nested(self):
            yield

        def execute(self, stmt, *_a, **_kw):
            sql_text = str(stmt)
            if "one_push_notification_preferences" in sql_text:
                row = {
                    "messages_and_requests_enabled": False,
                    "agent_activity_enabled": True,
                    "muted_subagents": [],
                }
                return SimpleNamespace(mappings=lambda: SimpleNamespace(first=lambda: row))
            raise AssertionError(f"Unexpected DB write after preference suppression: {sql_text}")

    class _FakeEngine:
        @contextmanager
        def begin(self):
            yield _PrefConn()

    fake_chat_db = SimpleNamespace(engine=_FakeEngine())
    monkeypatch.setattr(
        "hushh_mcp.services.chat_notification_state.chat_notification_counts",
        lambda *_a, **_kw: {"chat_unread_count": "1"},
    )
    assert (
        chat_mod.deliver_chat_push(
            fake_chat_db,
            "user-chat-muted",
            event_id="direct-message:1",
            kind="direct_message",
            link="/one/messages",
            tag="dm:1",
            context="ctx",
            data={"conversation_id": "conv-1"},
            preview_for=lambda _d: None,
        )
        is True
    )
    assert fcm_calls == []

    # 2. Consent listener (`_send_fcm_for_user_sync`) enforces messages_and_requests_enabled.
    def _fake_pref_or_tokens(sql_text: str, *_a, **_kw):
        if "one_push_notification_preferences" in sql_text:
            return SimpleNamespace(
                error=None,
                data=[
                    {
                        "messages_and_requests_enabled": False,
                        "agent_activity_enabled": True,
                        "muted_subagents": [],
                    }
                ],
            )
        return SimpleNamespace(error=None, data=[{"token": "tok-consent-1", "platform": "ios"}])

    monkeypatch.setattr(
        "db.db_client.get_db",
        lambda: SimpleNamespace(execute_raw=_fake_pref_or_tokens),
    )
    monkeypatch.setattr(
        consent_listener,
        "build_push_message",
        lambda *_a, **kw: SimpleNamespace(
            token=kw["token"], notification_type=kw["data"].get("type", "consent")
        ),
    )
    consent_listener._send_fcm_for_user_sync(
        "user-consent-muted",
        {"type": "consent_request", "request_id": "req-1", "developer": "agent_test"},
    )
    consent_listener._send_fcm_for_user_sync(
        "user-consent-muted",
        {
            "type": "information_request_updated",
            "action": "CONSENT_GRANTED",
            "request_id": "req-2",
            "bundle_id": "11111111-2222-4333-8444-555555555555",
            "outcome": "approved",
        },
    )
    assert fcm_calls == []

    # 3. Non-durable Location (`_send_metadata_notification`) enforces messages_and_requests_enabled
    #    while ALWAYS delivering P0 SOS and silent syncs.
    monkeypatch.setattr(
        loc_mod, "get_db", lambda: SimpleNamespace(execute_raw=_fake_pref_or_tokens)
    )
    monkeypatch.setattr(loc_mod, "ensure_firebase_admin", lambda: (True, None))
    monkeypatch.setattr(
        loc_mod,
        "build_push_message",
        lambda *_a, **kw: SimpleNamespace(
            token=kw["token"], notification_type=kw["data"].get("type", "loc")
        ),
    )
    monkeypatch.setattr(
        loc_mod,
        "_submit_notification_batch",
        lambda *, items, notification_type, **_kw: fcm_calls.append(notification_type) or True,
    )
    loc_svc = loc_mod.OneLocationAgentService()
    # Normal visible location share is suppressed when messages_and_requests_enabled=False.
    assert (
        loc_svc._send_metadata_notification(
            user_id="user-loc-muted",
            notification_type="location_share_created",
            title="Location shared",
            body="Someone shared location",
            notification_tag="loc:1",
            request_url="/one/location",
            data={"grant_id": "grant-1"},
            show_alert=True,
        )
        is False
    )
    assert fcm_calls == []

    # P0 SOS MUST still deliver even with messages_and_requests_enabled=False.
    assert (
        loc_svc._send_metadata_notification(
            user_id="user-loc-muted",
            notification_type="location_share_created",
            title="Emergency SOS",
            body="Emergency SOS alert",
            notification_tag="sos:1",
            request_url="/one/location",
            data={"grant_id": "grant-sos", "share_kind": "sos"},
            show_alert=True,
        )
        is True
    )
    assert fcm_calls == ["location_share_created"]

    # Silent sync notification MUST still deliver even with messages_and_requests_enabled=False.
    assert (
        loc_svc._send_metadata_notification(
            user_id="user-loc-muted",
            notification_type="location_settings_changed",
            title="",
            body="",
            notification_tag="sync:1",
            request_url="/one/location",
            data={"sync_only": "true"},
            show_alert=False,
        )
        is True
    )
    assert fcm_calls == ["location_share_created", "location_settings_changed"]

    # stage_dark blocks direct chat, consent listener, and non-durable location sends completely.
    fcm_calls.clear()
    monkeypatch.setenv("HUSHH_TRAFFIC_POSTURE", "stage_dark")
    assert (
        chat_mod.deliver_chat_push(
            fake_chat_db,
            "user-chat-muted",
            event_id="direct-message:2",
            kind="direct_message",
            link="/one/messages",
            tag="dm:2",
            context="ctx",
            data={"conversation_id": "conv-1"},
            preview_for=lambda _d: None,
        )
        is False
    )
    consent_listener._send_fcm_for_user_sync(
        "user-consent-muted",
        {"type": "consent_request", "request_id": "req-3", "developer": "agent_test"},
    )
    assert (
        loc_svc._send_metadata_notification(
            user_id="user-loc-muted",
            notification_type="location_share_created",
            title="Emergency SOS",
            body="Emergency SOS alert",
            notification_tag="sos:2",
            request_url="/one/location",
            data={"grant_id": "grant-sos2", "share_kind": "sos"},
            show_alert=True,
        )
        is False
    )
    assert fcm_calls == []


def test_all_proactive_and_winback_copy_fits_iphone_lockscreen_budget():
    """Guard iPhone lock-screen budget (title <=28, body <=68), zero dashes, and zero internal jargon across Groups A-F."""
    from api.consent_listener import build_consent_push_content
    from hushh_mcp.one_adk.turn_completion import ONE_REPLY_BODY, ONE_REPLY_TITLE
    from hushh_mcp.services.agent_event_umbrella import EVENT_WAKE_POLICIES
    from hushh_mcp.services.drive_share_notification_worker import (
        DOCUMENT_SHARE_NOTIFICATION_COPY,
    )
    from hushh_mcp.services.feed_attention_push import (
        FEED_ATTENTION_BODY,
        FEED_ATTENTION_TITLE,
    )
    from hushh_mcp.services.one_daily_habit_push_service import (
        _CHECKPOINT_SUBAGENT_COPY,
        DAYPART_SLOT_ROTATION,
        select_daypart_candidate,
    )
    from hushh_mcp.services.one_inactivity_winback_service import (
        SUBAGENT_WINBACK_CATALOG,
        select_winback_pitch,
    )

    banned_jargon = (
        "world model",
        "memory vault",
        "privacy grants",
        "scheduled run",
        "this run",
        "next steps",
        "decrypt",
        "disposed",
        "something for you",
        "portfolio pulse",
    )

    def _assert_budget(label: str, title: str, body: str) -> None:
        assert 1 <= len(title) <= 28, f"{label} title too long ({len(title)}): {title!r}"
        assert 1 <= len(body) <= 68, f"{label} body too long ({len(body)}): {body!r}"
        for dash in ("\u2014", "\u2013"):
            assert dash not in title, f"{label} title contains disallowed dash: {title!r}"
            assert dash not in body, f"{label} body contains disallowed dash: {body!r}"
        combined = f"{title} {body}".lower()
        for phrase in banned_jargon:
            assert phrase not in combined, (
                f"{label} contains banned jargon {phrase!r}: {combined!r}"
            )

    for slot_name, candidates in DAYPART_SLOT_ROTATION.items():
        for cand in candidates:
            _assert_budget(f"daypart:{slot_name}:{cand.trigger_key}", cand.title, cand.body)
            if cand.untouched_title and cand.untouched_body:
                _assert_budget(
                    f"daypart_untouched:{slot_name}:{cand.trigger_key}",
                    cand.untouched_title,
                    cand.untouched_body,
                )
            if cand.subagent_key == "memory":
                assert cand.deep_link == "/one/pkm"

    for subagent_key, (title, body, deep_link) in _CHECKPOINT_SUBAGENT_COPY.items():
        _assert_budget(f"checkpoint:{subagent_key}", title, body)
        if subagent_key == "memory":
            assert deep_link == "/one/pkm"

    for pitch in SUBAGENT_WINBACK_CATALOG:
        _assert_budget(f"winback24h:{pitch.subagent_key}", pitch.title_24h, pitch.body_24h)
        _assert_budget(f"winback7d:{pitch.subagent_key}", pitch.title_7d, pitch.body_7d)
        if pitch.subagent_key == "memory":
            assert pitch.deep_link == "/one/pkm"

    for signals in (
        {"meetings_today": 2, "pending_actions": 3},
        {"meetings_today": 1, "pending_actions": 1},
        {"meetings_today": 1, "pending_actions": 0},
        {"meetings_today": 0, "pending_actions": 4},
        {"meetings_today": 15, "pending_actions": 22},
    ):
        cand = select_daypart_candidate(
            slot_name="morning_brief",
            muted_subagents=set(),
            daily_pitched_subagents=set(),
            touched_subagents=set(),
            local_date=date(2026, 12, 26),
            pending_signals=signals,
        )
        assert cand is not None
        _assert_budget(f"dynamic_morning:{signals}", cand.title, cand.body)

    # Mail & Finance automatically switch copy for untouched vs active users
    mail_untouched = select_daypart_candidate(
        slot_name="mid_morning_action",
        muted_subagents={"files", "connect"},
        daily_pitched_subagents=set(),
        touched_subagents=set(),
        local_date=date(2026, 12, 26),
    )
    mail_touched = select_daypart_candidate(
        slot_name="mid_morning_action",
        muted_subagents={"files", "connect"},
        daily_pitched_subagents=set(),
        touched_subagents={"mail"},
        local_date=date(2026, 12, 26),
    )
    assert mail_untouched is not None and mail_untouched.title == "Tired of sorting emails?"
    assert mail_touched is not None and mail_touched.title == "Inbox piling up?"

    finance_untouched = select_daypart_candidate(
        slot_name="midday_intelligence",
        muted_subagents={"memory", "career"},
        daily_pitched_subagents=set(),
        touched_subagents=set(),
        local_date=date(2026, 12, 26),
    )
    finance_touched = select_daypart_candidate(
        slot_name="midday_intelligence",
        muted_subagents={"memory", "career"},
        daily_pitched_subagents=set(),
        touched_subagents={"finance"},
        local_date=date(2026, 12, 26),
    )
    assert (
        finance_untouched is not None and finance_untouched.title == "Want a private money check?"
    )
    assert finance_touched is not None and finance_touched.title == "How are your stocks doing?"

    all_keys = {p.subagent_key for p in SUBAGENT_WINBACK_CATALOG}
    _, fb_title, fb_body, _ = select_winback_pitch(
        stage="24h",
        touched_subagents=set(),
        muted_subagents=all_keys,
        last_pitched_subagent=None,
    )
    _assert_budget("winback_fallback", fb_title, fb_body)

    # Group E: Drive share + Private Q&A / Umbrella events
    for event_type, (title, body) in DOCUMENT_SHARE_NOTIFICATION_COPY.items():
        _assert_budget(f"drive_share:{event_type}", title, body)
    for event_type, spec in EVENT_WAKE_POLICIES.items():
        _assert_budget(f"umbrella:{event_type}", spec.default_title, spec.default_body)

    # Group F: Attention, One Reply, and Consent Requests
    _assert_budget("feed_attention", FEED_ATTENTION_TITLE, FEED_ATTENTION_BODY)
    _assert_budget("one_reply", ONE_REPLY_TITLE, ONE_REPLY_BODY)
    c_title, c_body, _, _ = build_consent_push_content(
        "owner-1",
        {"request_id": "r1", "action": "REQUESTED", "requester_label": "Kushal"},
    )
    _assert_budget("consent_request", c_title, c_body)
    r_title, r_body, _, _ = build_consent_push_content(
        "owner-1",
        {
            "request_id": "r1",
            "action": "REQUESTED",
            "requester_label": "Kushal",
            "delivery_reason": "final_reminder",
        },
    )
    _assert_budget("consent_final_reminder", r_title, r_body)


@pytest.mark.asyncio
async def test_morning_brief_hydrates_live_zero_pii_signals_and_tolerates_missing_tables():
    """Batched Morning Brief signal lookup counts local-day meetings and unread feed items safely."""
    from hushh_mcp.services.one_daily_habit_push_service import (
        _load_pending_signals_for_users,
        select_daypart_candidate,
    )

    tz_ist = resolve_user_timezone(preferred_time_zone="Asia/Kolkata", preferred_source="manual")
    now_utc = datetime(2026, 12, 26, 3, 0, tzinfo=timezone.utc)  # 08:30 IST on 2026-12-26
    local_day = date(2026, 12, 26)

    class _FakeConn:
        def __init__(self, *, tables_present: bool) -> None:
            self.tables_present = tables_present
            self.queries: list[tuple[str, tuple]] = []

        async def fetchval(self, sql: str, *args):
            return self.tables_present

        async def fetch(self, sql: str, *args):
            self.queries.append((sql, args))
            if "calendar_event_index" in sql:
                return [
                    # Two timed meetings on 2026-12-26 IST
                    {
                        "user_id": "u1",
                        "start_at": datetime(2026, 12, 26, 5, 0, tzinfo=timezone.utc),
                    },
                    {
                        "user_id": "u1",
                        "start_at": datetime(2026, 12, 26, 11, 30, tzinfo=timezone.utc),
                    },
                    # Next local day (2026-12-27 00:30 IST) -> excluded
                    {
                        "user_id": "u1",
                        "start_at": datetime(2026, 12, 26, 19, 0, tzinfo=timezone.utc),
                    },
                ]
            if "feed_events" in sql:
                return [{"user_id": "u1", "cnt": 3}]
            return []

    conn = _FakeConn(tables_present=True)
    signals = await _load_pending_signals_for_users(
        conn,
        morning_targets={"u1": (tz_ist, local_day)},
        now=now_utc,
    )
    assert signals == {"u1": {"meetings_today": 2, "pending_actions": 3}}
    cal_sql = next(q for q, _ in conn.queries if "calendar_event_index" in q)
    assert "COALESCE(all_day, FALSE) = FALSE" in cal_sql
    assert "COALESCE(is_recurring_master, FALSE) = FALSE" in cal_sql
    feed_sql, feed_args = next((q, a) for q, a in conn.queries if "feed_events" in q)
    assert "dismissed_at IS NULL" in feed_sql
    assert "event_type = ANY($3::text[])" in feed_sql
    assert "consent_requested" in feed_args[2]
    assert "calendar_connected" not in feed_args[2]

    cand = select_daypart_candidate(
        slot_name="morning_brief",
        muted_subagents=set(),
        daily_pitched_subagents=set(),
        touched_subagents=set(),
        local_date=local_day,
        pending_signals=signals["u1"],
    )
    assert cand is not None
    assert cand.title == "2 meetings, 3 open items"
    assert cand.body == "Tap for a 30-second rundown before your day gets busy."

    # Partial test schema without calendar_event_index / feed_events safely degrades to empty dict
    empty = await _load_pending_signals_for_users(
        _FakeConn(tables_present=False),
        morning_targets={"u1": (tz_ist, local_day)},
        now=now_utc,
    )
    assert empty == {}


def test_scheduled_routine_and_non_ready_copy_never_overclaims_completion(monkeypatch):
    """Proof test: failed/review routines, legacy routines, and non-ready profile checks stay honest."""
    import json

    from hushh_mcp.services import push_notifications as push_mod
    from hushh_mcp.services import scheduled_run_notice as notice_mod
    from hushh_mcp.services import system_push_delivery as sys_push

    monkeypatch.setattr(notice_mod, "_current_dev_placement", lambda *_a, **_k: True)

    sched_id = "schedule_" + "a" * 32
    occ_uuid = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    trans_id = "c" * 32

    cases = [
        (
            "failed",
            json.dumps([sched_id, "finished", trans_id, "pod-1", "failed"]),
            "Routine didn't finish",
            "A routine hit an issue. Tap to check what happened.",
            "finished",
            "failed",
        ),
        (
            "review",
            json.dumps([sched_id, "review", trans_id, "pod-1"]),
            "Routine needs approval",
            "Your routine is waiting for your OK. Tap to review.",
            "review",
            None,
        ),
        (
            "completed",
            json.dumps([sched_id, "finished", trans_id, "pod-1", "completed"]),
            "Your routine finished",
            "Tap to see what One wrapped up for you.",
            "finished",
            "completed",
        ),
        (
            "legacy_without_outcome",
            json.dumps([sched_id, "finished", trans_id, "pod-1"]),
            "Routine update",
            "Tap to check your routine's latest status in Tasks.",
            "finished",
            None,
        ),
    ]
    for label, revision, expected_title, expected_body, expected_trans, expected_outcome in cases:
        event = {
            "source_kind": notice_mod.NOTICE_KIND,
            "source_id": occ_uuid,
            "source_revision": revision,
            "recipient_user_id": "owner-1",
        }
        source = notice_mod.scheduled_run_notice_source(None, event)
        assert source is not None, label
        payload = sys_push._notification(None, event, source)
        assert payload["title"] == expected_title, label
        assert payload["body"] == expected_body, label
        assert len(payload["title"]) <= 28 and len(payload["body"]) <= 68, label
        assert payload["data"]["transition"] == expected_trans, label
        assert payload["data"].get("outcome") == expected_outcome, label

    # World Model non-ready outcomes ('partial' / 'attention') must not claim everything is ready.
    captured: list[dict] = []
    monkeypatch.setattr(
        push_mod,
        "send_user_data_push",
        lambda uid, **kwargs: captured.append(kwargs) or 1,
    )
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.background_push_disabled",
        lambda: False,
    )
    push_mod.send_world_model_ready_push("owner-1", draft_id="d1", outcome="partial")
    assert captured[-1]["title"] == "Profile check needs review"
    assert "need your review" in captured[-1]["body"]

    # Advisor review updates stay accurate across proposals, reschedules, and cancellations.
    push_mod.send_advisor_review_push("owner-1", review_id="r1", role="owner")
    assert captured[-1]["title"] == "Update from your advisor"
    assert "updated your review or meeting" in captured[-1]["body"]
    push_mod.send_advisor_review_push("advisor-1", review_id="r1", role="advisor")
    assert captured[-1]["title"] == "Update on a client review"
    assert "has a new update" in captured[-1]["body"]


def test_currency_redaction_and_deep_link_prefix_boundary():
    """Guard QA2 small issues: redact Rs./suffix currencies and reject /oneevil."""
    from hushh_mcp.services.omnichannel_notification_engine import validate_safe_deep_link

    fallback = "Update from One"
    for sensitive in ("Paid Rs. 500 today", "Transfer Rs 1,250", "Balance 500 USD", "Sent 250 INR"):
        assert sanitize_lockscreen_text(sensitive, fallback=fallback, max_length=72) == fallback
    assert (
        sanitize_lockscreen_text("Clear your inbox in 30s", fallback=fallback, max_length=72)
        == "Clear your inbox in 30s"
    )
    assert validate_safe_deep_link("/oneevil") == "/"
    assert validate_safe_deep_link("/one-evil") == "/"
    assert validate_safe_deep_link("/one") == "/one"
    assert validate_safe_deep_link("/one/pkm") == "/one/pkm"
    assert validate_safe_deep_link("/?brief=morning") == "/?brief=morning"


def test_ios_circle_chat_push_stays_strictly_under_fcm_4096_byte_limit(monkeypatch):
    """Guard QA1 Issue #2: iOS Circle Chat wire JSON must stay < 4096 bytes even with avatar."""
    import json
    from contextlib import contextmanager

    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from firebase_admin import messaging
    from firebase_admin.messaging import _MessagingService

    from hushh_mcp.services import chat_push_delivery as chat_mod

    monkeypatch.delenv("ONE_BACKGROUND_PUSH_DISABLED", raising=False)
    monkeypatch.delenv("HUSHH_DARK_STAGE_REVISION", raising=False)
    monkeypatch.delenv("HUSHH_TRAFFIC_POSTURE", raising=False)
    monkeypatch.setattr("api.utils.firebase_admin.ensure_firebase_admin", lambda: (True, None))
    monkeypatch.setattr(
        "hushh_mcp.services.chat_notification_state.chat_notification_counts",
        lambda *_a, **_kw: {
            "chat_owner": "b" * 64,
            "chat_badge_count": "1",
            "chat_unread_count": "1",
            "chat_badge_version": "1798233000000",
        },
    )
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.check_transactional_push_allowed_conn",
        lambda *_a, **_kw: True,
    )

    priv = ec.generate_private_key(ec.SECP256R1())
    pub = chat_mod.b64(
        priv.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )
    )
    key_id = "33333333-3333-4333-8333-333333333333"
    circle_id = "11111111-1111-4111-8111-111111111111"
    ctx = f"circle:{circle_id}:22222222-2222-4222-8222-222222222222"
    preview = chat_mod.seal_preview(
        pub, key_id, ctx, {"sender": "", "text": "hello testing circle chat on simulator"}
    )

    class _FakeConn:
        def __init__(self):
            self.delivered = False

        def execute(self, stmt, _params=None):
            sql = str(stmt)
            if "FROM (" in sql and "registrations" in sql:
                return SimpleNamespace(
                    mappings=lambda: SimpleNamespace(
                        all=lambda: [{"id": 1, "source": "installation"}]
                    )
                )
            if "account_deletion_tombstones" in sql:
                return SimpleNamespace(scalar=lambda: None)
            if "FROM user_push_installations" in sql:
                return SimpleNamespace(
                    mappings=lambda: SimpleNamespace(
                        first=lambda: {
                            "id": 1,
                            "device_id": "44444444-4444-4444-8444-444444444444",
                            "token": "f" * 163,
                            "platform": "ios",
                            "preview_key_id": key_id,
                            "preview_public_key": pub,
                        }
                    )
                )
            if "INSERT INTO chat_push_device_deliveries" in sql:
                self.delivered = True
                return SimpleNamespace(scalar=lambda: None)
            if "FROM chat_push_device_deliveries" in sql:
                return SimpleNamespace(scalar=lambda: 1 if self.delivered else None)
            return SimpleNamespace(scalar=lambda: None)

    conn = _FakeConn()

    class _FakeEngine:
        @contextmanager
        def begin(self):
            yield conn

    fake_db = SimpleNamespace(engine=_FakeEngine())
    monkeypatch.setattr(
        "hushh_mcp.services.account_deletion_lifecycle_service.AccountDeletionLifecycleService.lock_user_writes_in_transaction",
        lambda *_a, **_kw: None,
    )

    captured_wires: list[dict] = []
    monkeypatch.setattr(
        messaging,
        "send",
        lambda msg: captured_wires.append(_MessagingService.encode_message(msg)) or "ok",
    )

    ok = chat_mod.deliver_chat_push(
        fake_db,
        "recipient-1",
        event_id="location_circle_message:55555555-5555-4555-8555-555555555555",
        kind="location_circle_message",
        link=f"/one/connect?tab=circles&action=circle-detail&circleId={circle_id}&circleChat=1",
        tag=f"circle-chat:{circle_id}",
        context=ctx,
        data={
            "circle_id": circle_id,
            "chat_sequence": "1",
            "sender_label": "ROOPMANN V",
            "sender_ref": "a" * 64,
            "circle_label": "notification testing",
            "sender_avatar": "data:image/jpeg;base64," + "A" * 980,
            "chat_expires_at": "1893456000",
        },
        preview_for=lambda _dev: preview,
        eligible=lambda _renew, _conn=None: True,
    )
    assert ok is True
    assert len(captured_wires) == 1
    wire = captured_wires[0]
    total_bytes = len(json.dumps(wire, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    assert total_bytes < 4096, f"Encoded iOS circle chat FCM payload too big: {total_bytes} bytes"
    assert wire["apns"]["payload"]["aps"]["badge"] == 1
    assert "chat_identity" in wire["apns"]["payload"]


def test_alert_badge_count_attaches_to_visible_non_proactive_alerts(monkeypatch):
    """Guard QA1 Issue #3: non-proactive alerts get iOS badge_count >= 1 without clobbering."""
    from hushh_mcp.services import chat_notification_state as badge_mod
    from hushh_mcp.services import push_notifications as push_mod

    fake_db = SimpleNamespace(
        execute_raw=lambda sql, _params: SimpleNamespace(
            data=[{"badge_count": 4}] if "feed_events" in sql else [{"badge_count": 2}]
        )
    )
    assert badge_mod.alert_badge_count("user-badge", db=fake_db) == 4

    empty_db = SimpleNamespace(
        execute_raw=lambda _sql, _params: SimpleNamespace(data=[{"badge_count": 0}])
    )
    assert badge_mod.alert_badge_count("user-badge", db=empty_db) == 1

    captured: list[dict] = []
    monkeypatch.setattr("api.utils.firebase_admin.ensure_firebase_admin", lambda: (True, None))
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.check_transactional_push_allowed_sync",
        lambda *_a, **_kw: True,
    )
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.log_push_delivery_ledger_sync",
        lambda **_kw: None,
    )
    monkeypatch.setattr(
        "db.db_client.get_db",
        lambda: SimpleNamespace(
            execute_raw=lambda sql, _params: SimpleNamespace(
                data=[{"badge_count": 3}]
                if "feed_events" in sql
                else [{"token": "tok-ios", "platform": "ios"}]
            )
        ),
    )
    monkeypatch.setattr(
        "api.utils.fcm_messages.build_push_message",
        lambda *_a, **kw: captured.append(kw["data"]) or object(),
    )
    fake_admin = ModuleType("firebase_admin")
    fake_admin.messaging = SimpleNamespace(send=MagicMock())
    monkeypatch.setitem(sys.modules, "firebase_admin", fake_admin)

    push_mod.send_user_data_push(
        "user-badge",
        notification_type="consent_granted",
        title="Access request approved",
        body="Tap to view.",
        deep_link="/one/consent",
        notification_tag="consent:1",
        notification_category="CONSENT_GRANTED",
        include_user_id=False,
    )
    assert captured[-1]["badge_count"] == "3"

    push_mod.send_user_data_push(
        "user-badge",
        notification_type="habit.morning_brief",
        title="Your Morning Brief is ready",
        body="Check today's schedule.",
        deep_link="/?brief=morning",
        notification_tag="one-daily-pulse",
        notification_category="ONE_PROACTIVE_ONE",
        data={"proactive_brief": "true"},
        include_user_id=False,
    )
    assert "badge_count" not in captured[-1]


@pytest.mark.asyncio
async def test_daypart_and_winback_drains_paginate_past_ineligible_rows(monkeypatch):
    """Guard QA2 Bugs #1 & #2: drains use keyset pagination so >500 quiet/long-away rows never starve."""
    from hushh_mcp.services import one_daily_habit_push_service as habit_mod
    from hushh_mcp.services import one_inactivity_winback_service as winback_mod

    monkeypatch.setenv("ONE_PROACTIVE_PUSH_ENABLED", "true")
    monkeypatch.setenv("ONE_PROACTIVE_DAILY_SLOTS", "6")
    monkeypatch.delenv("ONE_BACKGROUND_PUSH_DISABLED", raising=False)
    monkeypatch.delenv("HUSHH_DARK_STAGE_REVISION", raising=False)
    monkeypatch.delenv("HUSHH_TRAFFIC_POSTURE", raising=False)

    # 1. Daypart sweep: page 1 has 100 sleeping IST users (02:30 IST), page 2 has 1 awake US user (11:05 ET).
    # 2026-12-26 16:05 UTC = 21:35 IST? Wait: 2026-12-26 16:05 UTC = 11:05 AM EST (slot 1) & 21:35 IST (slot 5)!
    # Use 2026-12-26 16:05 UTC with quiet hours 21-08 for page-1 users so page 1 is all in quiet hours!
    now_daypart = datetime(2026, 12, 26, 16, 5, tzinfo=timezone.utc)
    daypart_pages = [
        [
            {
                "user_id": f"quiet-user-{i:03d}",
                "daily_brief_enabled": True,
                "quiet_hours_enabled": True,
                "quiet_hours_start": 20,
                "quiet_hours_end": 8,
                "pref_tz": "Asia/Kolkata",
                "time_zone_source": "auto_detected",
                "muted_subagents": [],
                "email_tz": None,
                "device_tz": None,
                "last_active_at": now_daypart - timedelta(hours=2),
                "touched_subagents": [],
                "winback_stage": "active",
                "last_daypart_slot_date": None,
                "last_daypart_slot_index": None,
                "daily_pitched_subagents": [],
                "daily_slots_sent_count": 0,
                "last_proactive_push_at": None,
                "sort_push_epoch": -1.0,
            }
            for i in range(100)
        ],
        [
            {
                "user_id": "awake-us-user",
                "daily_brief_enabled": True,
                "quiet_hours_enabled": True,
                "quiet_hours_start": 22,
                "quiet_hours_end": 8,
                "pref_tz": "America/New_York",
                "time_zone_source": "auto_detected",
                "muted_subagents": [],
                "email_tz": None,
                "device_tz": None,
                "last_active_at": now_daypart - timedelta(hours=2),
                "touched_subagents": [],
                "winback_stage": "active",
                "last_daypart_slot_date": None,
                "last_daypart_slot_index": None,
                "daily_pitched_subagents": [],
                "daily_slots_sent_count": 0,
                "last_proactive_push_at": None,
                "sort_push_epoch": -1.0,
            }
        ],
    ]
    daypart_fetches: list[tuple] = []

    class _DaypartConn:
        async def fetchval(self, _sql, *_args):
            return True

        async def fetch(self, sql, *args):
            if "calendar_event_index" in sql or "one_workflow_resume_checkpoints" in sql:
                return []
            daypart_fetches.append(args)
            idx = len(daypart_fetches) - 1
            return daypart_pages[idx] if idx < len(daypart_pages) else []

    class _FakePool:
        def __init__(self, conn):
            self._conn = conn

        def acquire(self):
            conn = self._conn

            class _Ctx:
                async def __aenter__(self):
                    return conn

                async def __aexit__(self, *_exc):
                    return False

            return _Ctx()

    claimed_daypart: list[str] = []

    async def _fake_claim(_conn, **kw):
        claimed_daypart.append(kw["user_id"])
        return habit_mod.ClaimedProactivePush(
            outbox_id="00000000-0000-4000-8000-000000000001",
            user_id=kw["user_id"],
            subagent_key=kw["subagent_key"],
            trigger_key=kw["trigger_key"],
            tier=kw["tier"],
            dedup_key=kw["dedup_key"],
            deep_link=kw["deep_link"],
            title=kw["title"],
            body=kw["body"],
            notification_tag="one-daily-pulse",
            daypart_slot=kw["daypart_slot"],
            kind=kw["kind"],
        )

    monkeypatch.setattr(habit_mod, "get_pool", AsyncMock(return_value=_FakePool(_DaypartConn())))
    monkeypatch.setattr(habit_mod, "_claim_proactive_push_outbox", _fake_claim)
    monkeypatch.setattr(
        habit_mod,
        "_dispatch_claimed_proactive_pushes",
        AsyncMock(side_effect=lambda jobs: [(j, 1, "sent") for j in jobs]),
    )
    monkeypatch.setattr(
        habit_mod,
        "_settle_dispatched_proactive_pushes",
        AsyncMock(return_value={"meeting_prep": 0, "checkpoint": 0, "daypart": 1, "winback": 0}),
    )

    res_dp = await habit_mod.drain_daily_habit_and_checkpoint_pushes(limit=20, now=now_daypart)
    assert res_dp["daypart_sent"] == 1
    assert claimed_daypart == ["awake-us-user"]
    assert len(daypart_fetches) == 2
    assert daypart_fetches[1][5] == "quiet-user-099"

    # 2. Win-back sweep: page 1 has 100 quiet-hours rows, page 2 has 1 newly inactive 26h awake user.
    winback_pages = [
        [
            {
                "user_id": f"wb-quiet-{i:03d}",
                "last_active_at": now_daypart - timedelta(days=40),
                "touched_subagents": [],
                "winback_stage": "active",
                "last_winback_sent_at": None,
                "last_pitched_subagent": None,
                "nudges_and_unfinished_work_enabled": True,
                "quiet_hours_enabled": True,
                "quiet_hours_start": 20,
                "quiet_hours_end": 8,
                "pref_tz": "Asia/Kolkata",
                "time_zone_source": "auto_detected",
                "muted_subagents": [],
                "email_tz": None,
                "device_tz": None,
            }
            for i in range(100)
        ],
        [
            {
                "user_id": "wb-new-26h-user",
                "last_active_at": now_daypart - timedelta(hours=26),
                "touched_subagents": [],
                "winback_stage": "active",
                "last_winback_sent_at": None,
                "last_pitched_subagent": None,
                "nudges_and_unfinished_work_enabled": True,
                "quiet_hours_enabled": True,
                "quiet_hours_start": 22,
                "quiet_hours_end": 8,
                "pref_tz": "America/New_York",
                "time_zone_source": "auto_detected",
                "muted_subagents": [],
                "email_tz": None,
                "device_tz": None,
            }
        ],
    ]
    winback_fetches: list[tuple] = []

    class _WinbackConn:
        async def fetchval(self, _sql, *_args):
            return True

        async def fetch(self, _sql, *args):
            winback_fetches.append(args)
            idx = len(winback_fetches) - 1
            return winback_pages[idx] if idx < len(winback_pages) else []

    claimed_wb: list[str] = []

    async def _fake_wb_claim(_conn, **kw):
        claimed_wb.append(kw["user_id"])
        return habit_mod.ClaimedProactivePush(
            outbox_id="00000000-0000-4000-8000-000000000002",
            user_id=kw["user_id"],
            subagent_key=kw["subagent_key"],
            trigger_key=kw["trigger_key"],
            tier=kw["tier"],
            dedup_key=kw["dedup_key"],
            deep_link=kw["deep_link"],
            title=kw["title"],
            body=kw["body"],
            notification_tag="one-daily-pulse",
            daypart_slot=None,
            kind="winback",
            winback_stage=kw.get("winback_stage"),
        )

    monkeypatch.setattr(winback_mod, "get_pool", AsyncMock(return_value=_FakePool(_WinbackConn())))
    monkeypatch.setattr(winback_mod, "_claim_proactive_push_outbox", _fake_wb_claim)
    monkeypatch.setattr(
        winback_mod,
        "_dispatch_claimed_proactive_pushes",
        AsyncMock(side_effect=lambda jobs: [(j, 1, "sent") for j in jobs]),
    )
    monkeypatch.setattr(
        winback_mod,
        "_settle_dispatched_proactive_pushes",
        AsyncMock(return_value={"meeting_prep": 0, "checkpoint": 0, "daypart": 0, "winback": 1}),
    )

    res_wb = await winback_mod.drain_inactivity_winback_pushes(limit=20, now=now_daypart)
    assert res_wb["winback_sent"] == 1
    assert claimed_wb == ["wb-new-26h-user"]
    assert len(winback_fetches) == 2
    assert winback_fetches[1][3] == "wb-quiet-099"
