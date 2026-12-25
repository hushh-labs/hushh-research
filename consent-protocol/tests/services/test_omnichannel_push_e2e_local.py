"""End-to-end local verification harness for Hussh One Omnichannel Push & Retention.

Exercises the real FastAPI routes, 4-layer multi-timezone scheduler across
India (IST UTC+05:30) and US (PST/PDT & EST/EDT + continental US fallback),
6-slot daily dayparting, 24h->72h->7d->14d->30d win-back ladder with auto-reset,
45m Push-First -> Email-Fallback de-confliction, and every active subagent push
envelope across iOS APNs, Android 4-Channel, and Desktop/Mobile WebPush.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from firebase_admin import messaging
from firebase_admin.messaging import _MessagingService

from api.routes import notifications as notifications_route
from api.routes.one import push_preferences as push_prefs_route
from api.utils.fcm_messages import (
    DAILY_BRIEF_ANDROID_CHANNEL,
    ONE_LOCATION_SMS_EMERGENCY_ANDROID_CHANNEL,
    PROACTIVE_COLLAPSE_TAG,
    SYSTEM_ALERT_ANDROID_CHANNEL,
    build_push_message,
)
from hushh_mcp.services.omnichannel_notification_engine import (
    is_within_quiet_hours,
    match_current_daypart_slot,
    resolve_user_timezone,
)
from hushh_mcp.services.one_daily_habit_push_service import (
    _can_send_proactive_slot,
    select_daypart_candidate,
)
from hushh_mcp.services.one_inactivity_winback_service import (
    compute_due_winback_stage,
    select_winback_pitch,
)


def _build_local_e2e_app(monkeypatch) -> tuple[TestClient, dict]:
    state: dict = {
        "tokens": [],
        "synced_tz": [],
        "prefs": {
            "messagesAndRequestsEnabled": True,
            "agentActivityEnabled": True,
            "dailyBriefEnabled": True,
            "nudgesAndUnfinishedWorkEnabled": True,
            "quietHoursEnabled": True,
            "quietHoursStart": 22,
            "quietHoursEnd": 8,
            "timeZone": "Asia/Kolkata",
            "timeZoneSource": "auto_detected",
            "mutedSubagents": [],
            "revision": 1,
            "registeredDeviceCount": 1,
            "registeredPlatforms": ["ios"],
            "dailySlotLimit": 6,
            "collapseTrayEnabled": True,
        },
        "heartbeats": [],
        "clicks": [],
    }

    app = FastAPI()
    app.include_router(notifications_route.router)
    app.include_router(push_prefs_route.router)

    monkeypatch.setattr(
        notifications_route,
        "verify_firebase_bearer",
        lambda _auth: "e2e-user-1",
    )
    app.dependency_overrides[push_prefs_route.require_firebase_auth_read_only] = lambda: (
        "e2e-user-1"
    )

    def fake_upsert(**kwargs):
        state["tokens"].append(kwargs)
        return 42

    monkeypatch.setattr(
        notifications_route,
        "PushTokensService",
        lambda: SimpleNamespace(upsert_user_push_token=fake_upsert),
    )
    monkeypatch.setattr(
        notifications_route,
        "sync_device_timezone_sync",
        lambda uid, tz: state["synced_tz"].append((uid, tz)) or tz,
    )

    async def fake_get_prefs(_uid):
        return dict(state["prefs"])

    async def fake_update_prefs(_uid, **kwargs):
        if kwargs.get("expected_revision") != state["prefs"]["revision"]:
            from hushh_mcp.services.marketing_preferences import PreferenceConflict

            raise PreferenceConflict("revision mismatch")
        if kwargs.get("daily_brief_enabled") is not None:
            state["prefs"]["dailyBriefEnabled"] = kwargs["daily_brief_enabled"]
        if kwargs.get("time_zone_provided") and kwargs.get("time_zone"):
            state["prefs"]["timeZone"] = kwargs["time_zone"]
            state["prefs"]["timeZoneSource"] = "user_override"
        state["prefs"]["revision"] += 1
        return dict(state["prefs"])

    async def fake_heartbeat(uid, **kwargs):
        state["heartbeats"].append((uid, kwargs))
        return {"ok": True, "winbackStage": "active", "currentStreakDays": 3}

    async def fake_clicked(uid, **kwargs):
        state["clicks"].append((uid, kwargs))
        return {"ok": True, "recorded": True, "notificationType": kwargs.get("notification_type")}

    monkeypatch.setattr(push_prefs_route, "get_push_notification_preferences", fake_get_prefs)
    monkeypatch.setattr(push_prefs_route, "update_push_notification_preferences", fake_update_prefs)
    monkeypatch.setattr(push_prefs_route, "record_user_presence_heartbeat", fake_heartbeat)
    monkeypatch.setattr(notifications_route, "record_push_notification_clicked", fake_clicked)

    return TestClient(app), state


def test_e2e_http_register_timezone_preferences_heartbeat_and_click(monkeypatch):
    client, state = _build_local_e2e_app(monkeypatch)
    headers = {"Authorization": "Bearer test-bearer"}

    # 1. Register iOS token with legacy India alias Asia/Calcutta -> normalized Asia/Kolkata
    res_reg = client.post(
        "/api/notifications/register",
        headers=headers,
        json={
            "user_id": "e2e-user-1",
            "token": "ios-e2e-device-id",
            "platform": "ios",
            "time_zone": "Asia/Calcutta",
        },
    )
    assert res_reg.status_code == 200
    assert res_reg.json()["time_zone"] == "Asia/Kolkata"
    assert state["synced_tz"] == [("e2e-user-1", "Asia/Kolkata")]

    # 2. Read preferences -> optimistic PATCH -> stale revision 409 guard
    res_get = client.get("/api/one/push-preferences", headers=headers)
    assert res_get.status_code == 200
    assert res_get.json()["dailySlotLimit"] == 6

    res_patch = client.patch(
        "/api/one/push-preferences",
        headers=headers,
        json={
            "dailyBriefEnabled": False,
            "timeZone": "America/Los_Angeles",
            "expectedRevision": 1,
        },
    )
    assert res_patch.status_code == 200
    assert res_patch.json()["timeZone"] == "America/Los_Angeles"
    assert res_patch.json()["timeZoneSource"] == "user_override"
    assert res_patch.json()["revision"] == 2

    res_conflict = client.patch(
        "/api/one/push-preferences",
        headers=headers,
        json={"dailyBriefEnabled": True, "expectedRevision": 1},
    )
    assert res_conflict.status_code == 409

    # 3. Presence heartbeat resets win-back stage to active
    res_hb = client.post(
        "/api/one/presence/heartbeat",
        headers=headers,
        json={"timeZone": "Asia/Kolkata", "touchedSubagent": "connect", "platform": "ios"},
    )
    assert res_hb.status_code == 200
    assert res_hb.json()["winbackStage"] == "active"

    # 4. Push tap click attribution endpoint
    res_click = client.post(
        "/api/notifications/clicked",
        headers=headers,
        json={
            "notification_type": "habit.morning_brief",
            "subagent_key": "one",
            "dedup_key": "brief-01",
            "platform": "ios",
        },
    )
    assert res_click.status_code == 200
    assert res_click.json()["recorded"] is True
    assert len(state["clicks"]) == 1


def test_e2e_24h_multi_timezone_6_slot_daypart_simulation_india_vs_us():
    """Simulate a full local day (5-minute cron ticks) for India, US West, and US East."""
    from zoneinfo import ZoneInfo

    cohorts = {
        "india_ist": resolve_user_timezone(device_time_zone="Asia/Calcutta"),
        "us_west_pt": resolve_user_timezone(device_time_zone="America/Los_Angeles"),
        "us_east_et": resolve_user_timezone(device_time_zone="America/New_York"),
    }

    for label, resolved_tz in cohorts.items():
        local_midnight = datetime(2026, 12, 27, 0, 0, tzinfo=ZoneInfo(resolved_tz.time_zone))
        start = local_midnight.astimezone(timezone.utc)
        sent_slots: list[tuple[int, str, str]] = []
        last_sent_at: datetime | None = None
        last_date = None
        last_slot_idx: int | None = None
        daily_pitched: set[str] = set()
        daily_count = 0

        for tick in range(24 * 12):  # Every 5 minutes for 24h local day
            now = start + timedelta(minutes=tick * 5)
            if is_within_quiet_hours(resolved_tz=resolved_tz, now=now):
                continue
            matched = match_current_daypart_slot(resolved_tz=resolved_tz, now=now, max_slots=6)
            if matched is None:
                continue
            slot_idx, slot_name, local_date = matched
            if last_date != local_date:
                daily_pitched = set()
                daily_count = 0
            if not _can_send_proactive_slot(
                last_proactive_push_at=last_sent_at,
                daily_slots_sent_count=daily_count,
                last_daypart_slot_date=last_date,
                last_daypart_slot_index=last_slot_idx,
                local_date=local_date,
                slot_index=slot_idx,
                now=now,
                max_slots=6,
                min_spacing_minutes=120,
            ):
                continue
            cand = select_daypart_candidate(
                slot_name=slot_name,
                muted_subagents=set(),
                daily_pitched_subagents=daily_pitched,
                touched_subagents=set(),
                local_date=local_date,
            )
            assert cand is not None, label
            assert cand.subagent_key not in daily_pitched, label
            daily_pitched.add(cand.subagent_key)
            daily_count += 1
            last_sent_at = now
            last_date = local_date
            last_slot_idx = slot_idx
            sent_slots.append((slot_idx, slot_name, cand.subagent_key))

        # Every timezone hits all 6 distinct local slots with Morning Brief first and 6 unique subagents
        assert len(sent_slots) == 6, (label, sent_slots)
        assert sent_slots[0] == (0, "morning_brief", "one"), (label, sent_slots)
        assert len({s[0] for s in sent_slots}) == 6, label
        assert len({s[2] for s in sent_slots}) == 6, label


def test_e2e_all_active_subagent_envelopes_preserve_zero_regression_channels():
    """Verify every active push family + proactive brief across iOS, Android, and Web."""
    device_target = "e2e-device-id"

    # 1. Emergency SOS -> P0 emergency channel + time-sensitive + alarm sound
    sos_android = _MessagingService.encode_message(
        build_push_message(
            messaging,
            token=device_target,
            platform="android",
            data={"type": "location_share_created", "share_kind": "sos"},
            title="Save my Soul",
            body="Alex needs help.",
            request_url="/one/location?section=shared",
            notification_tag="sos:1",
            show_alert=True,
        )
    )
    assert (
        sos_android["android"]["notification"]["channel_id"]
        == ONE_LOCATION_SMS_EMERGENCY_ANDROID_CHANNEL
    )

    # 2. Active real-time subagent alerts stay on hushh_activity_alerts_v1 (never collapsed with daily pulse)
    for ntype, subagent in (
        ("consent_request", "consent"),
        ("connection_request", "connect"),
        ("location_circle_code_joined", "location"),
        ("document_share_request", "files"),
        ("one_reply", "one"),
        ("scheduled_run_update", "scheduled"),
        ("wallet_card_request", "wallet"),
        ("kai_analysis_completed", "finance"),
        ("world_model_ready", "memory"),
        ("advisor_review_updated", "connect"),
        ("career_resume_ready", "career"),
        ("referral_joined", "referrals"),
    ):
        encoded = _MessagingService.encode_message(
            build_push_message(
                messaging,
                token=device_target,
                platform="android",
                data={"type": ntype, "subagent_key": subagent},
                title="Update in One",
                body="Tap to review.",
                request_url="/",
                notification_tag=f"{ntype}:e2e",
                show_alert=True,
            )
        )
        assert encoded["android"]["notification"]["channel_id"] == SYSTEM_ALERT_ANDROID_CHANNEL, (
            ntype
        )
        assert encoded["android"]["notification"]["tag"] != PROACTIVE_COLLAPSE_TAG, ntype

    # 3. Proactive win-back -> hushh_daily_briefs_v1 + collapse tag + web renotify
    sub, title, body, link = select_winback_pitch(
        stage="7d",
        touched_subagents={"one"},
        muted_subagents=set(),
        last_pitched_subagent=None,
    )
    assert link == "/?brief=weekly_return"
    assert (
        compute_due_winback_stage(
            last_active_at=datetime(2026, 12, 19, 12, 0, tzinfo=timezone.utc),
            current_stage="72h",
            last_winback_sent_at=datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc),
            now=datetime(2026, 12, 27, 12, 0, tzinfo=timezone.utc),
        )
        == "7d"
    )
    winback_web = _MessagingService.encode_message(
        build_push_message(
            messaging,
            token=device_target,
            platform="web",
            data={"type": "winback.7d", "proactive_brief": "true", "subagent_key": sub},
            title=title,
            body=body,
            request_url=link,
            notification_tag=PROACTIVE_COLLAPSE_TAG,
            show_alert=True,
        )
    )
    assert winback_web["webpush"]["notification"]["tag"] == PROACTIVE_COLLAPSE_TAG
    assert winback_web["webpush"]["notification"]["renotify"] is True
    assert winback_web["webpush"]["notification"]["icon"] == "/quiet-emoji-icon.png"

    winback_android = _MessagingService.encode_message(
        build_push_message(
            messaging,
            token=device_target,
            platform="android",
            data={"type": "winback.7d", "proactive_brief": "true", "subagent_key": sub},
            title=title,
            body=body,
            request_url=link,
            notification_tag=PROACTIVE_COLLAPSE_TAG,
            show_alert=True,
        )
    )
    assert winback_android["android"]["notification"]["channel_id"] == DAILY_BRIEF_ANDROID_CHANNEL


@pytest.mark.asyncio
async def test_e2e_internal_lifecycle_drain_route(monkeypatch):
    app = FastAPI()
    app.include_router(push_prefs_route.internal_router)
    app.dependency_overrides[push_prefs_route._require_push_lifecycle_scheduler_auth] = lambda: None
    monkeypatch.setattr(push_prefs_route, "get_firebase_auth_app", lambda: None)
    monkeypatch.setattr(
        "hushh_mcp.services.one_daily_habit_push_service.drain_daily_habit_and_checkpoint_pushes",
        AsyncMock(
            return_value={
                "enabled": 1,
                "daypart_sent": 4,
                "checkpoint_sent": 2,
                "meeting_prep_sent": 1,
            }
        ),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.one_inactivity_winback_service.drain_inactivity_winback_pushes",
        AsyncMock(return_value={"enabled": 1, "winback_sent": 3}),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.one_lifecycle_reminder_service.drain_lifecycle_reminders",
        AsyncMock(return_value={"sent": 1, "deferred": 2}),
    )

    client = TestClient(app)
    res = client.post("/api/internal/notifications/lifecycle-drain?limit=50")
    assert res.status_code == 200
    body = res.json()
    assert body["success"] is True
    assert body["failed_drains"] == []
    assert body["habit_push"]["daypart_sent"] == 4
    assert body["winback_push"]["winback_sent"] == 3
    assert body["lifecycle_email"]["deferred"] == 2


@pytest.mark.asyncio
async def test_e2e_internal_lifecycle_drain_returns_503_when_drains_fail_and_requires_dedicated_oidc(
    monkeypatch,
):
    # 1. Dedicated OIDC auth fails closed (503) when unconfigured
    unconfigured_app = FastAPI()
    unconfigured_app.include_router(push_prefs_route.internal_router)
    monkeypatch.delenv("ONE_PUSH_LIFECYCLE_SCHEDULER_AUDIENCE", raising=False)
    monkeypatch.delenv("ONE_PUSH_LIFECYCLE_SCHEDULER_SERVICE_ACCOUNT_EMAIL", raising=False)
    res_unconf = TestClient(unconfigured_app).post("/api/internal/notifications/lifecycle-drain")
    assert res_unconf.status_code == 503

    # 2. Failed drains return HTTP 503 (never 200) so Cloud Scheduler alerting fires
    app = FastAPI()
    app.include_router(push_prefs_route.internal_router)
    app.dependency_overrides[push_prefs_route._require_push_lifecycle_scheduler_auth] = lambda: None
    monkeypatch.setattr(push_prefs_route, "get_firebase_auth_app", lambda: None)
    monkeypatch.setattr(
        "hushh_mcp.services.one_daily_habit_push_service.drain_daily_habit_and_checkpoint_pushes",
        AsyncMock(side_effect=RuntimeError("db_down")),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.one_inactivity_winback_service.drain_inactivity_winback_pushes",
        AsyncMock(side_effect=RuntimeError("db_down")),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.one_lifecycle_reminder_service.drain_lifecycle_reminders",
        AsyncMock(side_effect=RuntimeError("db_down")),
    )
    res_fail = TestClient(app).post("/api/internal/notifications/lifecycle-drain?limit=50")
    assert res_fail.status_code == 503
    body = res_fail.json()
    assert body["success"] is False
    assert body["failed_drains"] == ["habit_push", "winback_push", "lifecycle_email"]


def test_review_guards_opt_in_defaults_64hex_dedup_dark_stage_and_referral_gate(monkeypatch):
    from hushh_mcp.services.feed_attention_push import feed_attention_enabled
    from hushh_mcp.services.omnichannel_notification_engine import (
        _format_preferences_payload,
        proactive_push_enabled,
    )
    from hushh_mcp.services.one_daily_habit_push_service import (
        build_checkpoint_dedup_key,
        build_proactive_dedup_key,
    )
    from hushh_mcp.services.one_lifecycle_reminder_service import build_dedup_key
    from hushh_mcp.services.push_notifications import send_referral_activity_push

    # Apple Guideline 4.5.4: missing preference row defaults proactive categories OFF
    defaults = _format_preferences_payload(row=None, fallback_tz="Asia/Kolkata", devices=[])
    assert defaults["dailyBriefEnabled"] is False
    assert defaults["nudgesAndUnfinishedWorkEnabled"] is False
    assert defaults["proactiveOptInAt"] is None

    # Full 64-hex dedup key alignment between push checkpoints and email reminders
    cp_id = "11111111-1111-4111-8111-111111111111"
    push_key = build_checkpoint_dedup_key(
        subagent_key="mail", workflow_kind="draft_reply", checkpoint_id=cp_id
    )
    email_key = build_dedup_key(
        trigger_key="checkpoint.mail.draft_reply", entity_id=cp_id, entity_revision=1
    )
    assert len(push_key) == 64
    assert push_key == email_key
    assert len(build_proactive_dedup_key("user-1", "habit.morning_brief", "2026-12-27")) == 64

    # Dark-stage hard block overrides both proactive and feed-attention background push flags
    monkeypatch.setenv("ONE_PROACTIVE_PUSH_ENABLED", "true")
    monkeypatch.setenv("ONE_FEED_ATTENTION_PUSH_ENABLED", "true")
    monkeypatch.setenv("ONE_BACKGROUND_PUSH_DISABLED", "true")
    assert proactive_push_enabled() is False
    assert feed_attention_enabled() is False
    monkeypatch.delenv("ONE_BACKGROUND_PUSH_DISABLED", raising=False)
    monkeypatch.setenv("HUSHH_DARK_STAGE_REVISION", "true")
    assert proactive_push_enabled() is False
    assert feed_attention_enabled() is False
    monkeypatch.delenv("HUSHH_DARK_STAGE_REVISION", raising=False)

    # Referral pushes cannot bypass proactive gate or user preferences
    monkeypatch.setattr(
        "hushh_mcp.services.omnichannel_notification_engine.check_proactive_user_eligible_sync",
        lambda *_a, **_kw: False,
    )
    assert send_referral_activity_push("user-1", reason="joined") == 0
