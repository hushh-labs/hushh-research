"""Tests for Context-Aware Lifecycle & Unfinished-Work Reminder Emails (Phase 1)."""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest

from hushh_mcp.services import one_lifecycle_reminder_service as svc
from hushh_mcp.services import signup_welcome_email_service as welcome_svc
from hushh_mcp.services.one_email_collection_templates import (
    CoalescedReminderItem,
    render_coalesced_lifecycle_reminder_email,
    render_lifecycle_reminder_email,
)
from hushh_mcp.services.one_workflow_checkpoints_service import (
    ALLOWED_LIFECYCLE_SUBAGENTS,
    BLOCKED_LIFECYCLE_SUBAGENTS,
    normalize_resume_path,
    normalize_subagent_key,
    sanitize_safe_metadata,
)
from hushh_mcp.services.support_email_service import (
    SupportEmailDeliveryUncertainError,
    SupportEmailSendError,
)


def _extract_img_srcs(html_body: str) -> list[str]:
    return re.findall(r'<img\b[^>]*\bsrc="([^"]+)"', html_body, flags=re.IGNORECASE)


def test_messages_and_feed_hard_excluded():
    for blocked in BLOCKED_LIFECYCLE_SUBAGENTS:
        with pytest.raises(ValueError, match="permanently excluded"):
            normalize_subagent_key(blocked)
    with pytest.raises(ValueError, match="Unsupported lifecycle subagent"):
        normalize_subagent_key("unknown_agent")
    for allowed in ALLOWED_LIFECYCLE_SUBAGENTS:
        assert normalize_subagent_key(allowed.upper()) == allowed


def test_resume_path_validation_blocks_external_and_messages_feed():
    assert normalize_resume_path("/one/location/check-in?resume=checkout") == (
        "/one/location/check-in?resume=checkout"
    )
    assert normalize_resume_path("/ria/onboarding") == "/ria/onboarding"
    for bad in [
        "https://evil.example/one/location",
        "/one/../secret",
        "/one/messages",
        "/one/messages/thread-1",
        "/one/feed",
        "/login",
        "/email/unsubscribe/abc",
    ]:
        with pytest.raises(ValueError):
            normalize_resume_path(bad)


def test_sanitize_safe_metadata_drops_pii_and_keeps_scalars():
    cleaned = sanitize_safe_metadata(
        {
            "duration_minutes": 60,
            "item_count": 2,
            "step_code": "review_step_1",
            "email_body": "secret prose must be stripped",
            "latitude": 37.7749,
            "portfolio_balance": 125000,
            "flag": True,
        }
    )
    assert cleaned == {
        "duration_minutes": 60,
        "item_count": 2,
        "step_code": "review_step_1",
    }


def test_visit_place_label_includes_public_venue_and_redacts_sensitive_places():
    with patch.object(
        svc,
        "_decrypt_visit_place",
        return_value={"label": "Blue Bottle Coffee", "category": "cafe"},
    ):
        assert svc.resolve_safe_visit_place_label({"owner_user_id": "u1"}) == "Blue Bottle Coffee"

    with patch.object(
        svc,
        "_decrypt_visit_place",
        return_value={"label": "St. Mary Medical Center", "category": "hospital"},
    ):
        assert svc.resolve_safe_visit_place_label({"owner_user_id": "u1"}) is None

    with patch.object(
        svc,
        "_decrypt_visit_place",
        return_value={"label": "Kai Lounge", "category": "bar"},
    ):
        assert svc.resolve_safe_visit_place_label({"owner_user_id": "u1"}) is None


def test_location_copy_and_templates_zero_repetition_and_no_legacy_names():
    origin = "https://one.hussh.ai"
    manage_url = f"{origin}/one/profile/account#email-updates"
    unsub_url = f"{origin}/email/unsubscribe/lifecycle.demo"

    # LOC-1 with public place name
    copy_loc1 = svc._build_reminder_copy(
        subagent_key="location",
        trigger_key="location.checkin_expired",
        payload_safe={"duration_minutes": 60},
        place_label="Blue Bottle Coffee",
    )
    assert "Blue Bottle Coffee" in copy_loc1["subject"]
    assert "Blue Bottle Coffee" in copy_loc1["body"]
    assert "1 hour" in copy_loc1["body"]

    rendered_loc1 = render_lifecycle_reminder_email(
        subagent_key="location",
        trigger_key="location.checkin_expired",
        subject=copy_loc1["subject"],
        preheader=copy_loc1["preheader"],
        headline=copy_loc1["headline"],
        body=copy_loc1["body"],
        context_label=copy_loc1["context_label"],
        context_detail=copy_loc1["context_detail"],
        cta_label=copy_loc1["cta_label"],
        cta_path="/one/location/check-in?resume=checkout",
        one_origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
    )
    assert rendered_loc1.cta_url == "https://one.hussh.ai/one/location/check-in?resume=checkout"
    imgs = _extract_img_srcs(rendered_loc1.html_body)
    assert len(imgs) == len(set(imgs)), f"Duplicate icon/image found: {imgs}"
    assert not re.search(r"\b(kai|nav)\b", rendered_loc1.html_body, flags=re.IGNORECASE)
    assert "[TEST]" not in rendered_loc1.subject

    # LOC-2 natural share expiry
    copy_loc2 = svc._build_reminder_copy(
        subagent_key="location",
        trigger_key="location.share_expired_recipient",
        payload_safe={"sender_first_name": "Aarav", "duration_minutes": 120},
    )
    assert "Aarav" in copy_loc2["subject"]
    assert "2-hour" in copy_loc2["body"]
    assert copy_loc2["cta_label"] == "Ask for More Time"

    # All 10 allowed subagents render cleanly with unique images and zero legacy brand leakage
    for subagent in sorted(ALLOWED_LIFECYCLE_SUBAGENTS):
        copy = svc._build_reminder_copy(
            subagent_key=subagent,
            trigger_key=f"checkpoint.{subagent}.demo",
            payload_safe={"workflow_kind": "demo"},
        )
        rendered = render_lifecycle_reminder_email(
            subagent_key=subagent,
            trigger_key=f"checkpoint.{subagent}.demo",
            subject=copy["subject"],
            preheader=copy["preheader"],
            headline=copy["headline"],
            body=copy["body"],
            context_label=copy["context_label"],
            context_detail=copy["context_detail"],
            cta_label=copy["cta_label"],
            cta_path="/one",
            one_origin=origin,
            manage_url=manage_url,
            unsubscribe_url=unsub_url,
        )
        sub_imgs = _extract_img_srcs(rendered.html_body)
        assert len(sub_imgs) == len(set(sub_imgs)), f"Duplicate images for {subagent}: {sub_imgs}"
        assert not re.search(r"\b(kai|nav)\b", rendered.text_body, flags=re.IGNORECASE)

    # Coalesced multi-item digest
    coalesced = render_coalesced_lifecycle_reminder_email(
        items=[
            CoalescedReminderItem(
                subagent_key="location",
                section_label="Location",
                summary="Reply to Maya’s pending location request.",
                cta_path="/one/location?section=approvals&requestId=req-1",
            ),
            CoalescedReminderItem(
                subagent_key="career",
                section_label="Career",
                summary="Review and save your parsed resume draft.",
                cta_path="/one/career?resume=draft",
            ),
        ],
        one_origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
    )
    assert "2 things waiting" in coalesced.subject
    assert (
        "https://one.hussh.ai/one/location?section=approvals&amp;requestId=req-1"
        in coalesced.html_body
    )
    assert "https://one.hussh.ai/one/career?resume=draft" in coalesced.html_body
    c_imgs = _extract_img_srcs(coalesced.html_body)
    assert len(c_imgs) == len(set(c_imgs)), f"Duplicate images in coalesced email: {c_imgs}"


def test_quiet_hours_defers_normal_and_allows_recent_urgent():
    # 2026-12-05 07:30 UTC == 23:30 America/Los_Angeles (inside 22:00–08:00 quiet hours)
    night_utc = datetime(2026, 12, 5, 7, 30, tzinfo=timezone.utc)

    deferred = svc.compute_quiet_hours_deferral(
        now=night_utc,
        time_zone="America/Los_Angeles",
        quiet_hours_enabled=True,
        priority="normal",
        event_started_at=night_utc - timedelta(minutes=30),
    )
    assert deferred is not None
    assert deferred > night_utc
    # Next morning 08:30 PST = 16:30 UTC
    assert deferred == datetime(2026, 12, 5, 16, 30, tzinfo=timezone.utc)

    # Urgent event that started 1 hour ago bypasses quiet hours
    urgent_bypass = svc.compute_quiet_hours_deferral(
        now=night_utc,
        time_zone="America/Los_Angeles",
        quiet_hours_enabled=True,
        priority="urgent",
        event_started_at=night_utc - timedelta(hours=1),
    )
    assert urgent_bypass is None

    # Quiet hours disabled never defers
    disabled = svc.compute_quiet_hours_deferral(
        now=night_utc,
        time_zone="America/Los_Angeles",
        quiet_hours_enabled=False,
        priority="normal",
        event_started_at=None,
    )
    assert disabled is None


def test_lifecycle_unsubscribe_token_roundtrip_and_tamper_rejection():
    gen = uuid4()
    with patch.object(svc, "welcome_unsubscribe_authority", return_value=("uat", "s" * 48)):
        token = svc.build_lifecycle_unsubscribe_token("user-123", generation=gen, scope="all")
        assert token.startswith("lifecycle.")
        claims = svc.parse_lifecycle_unsubscribe_token(token)
        assert claims["generation"] == gen
        assert claims["scope"] == "all"

        # Tampered signature fails
        bad_token = token[:-1] + ("0" if token[-1] != "0" else "1")
        with pytest.raises(ValueError, match="Invalid unsubscribe link"):
            svc.parse_lifecycle_unsubscribe_token(bad_token)

        # Disallowed scope fails
        with pytest.raises(ValueError, match="Invalid unsubscribe scope"):
            svc.build_lifecycle_unsubscribe_token("user-123", generation=gen, scope="messages")


@pytest.mark.asyncio
async def test_welcome_unsubscribe_dispatcher_routes_lifecycle_tokens():
    mock_unsub = AsyncMock(
        return_value={"version": 1, "unsubscribed": True, "revoked": True, "scope": "all"}
    )
    with patch.object(svc, "unsubscribe_lifecycle_reminders", mock_unsub):
        res = await welcome_svc.unsubscribe_welcome_followups("lifecycle.fake.token")
    assert res == {"version": 1, "unsubscribed": True, "revoked": True, "scope": "all"}
    mock_unsub.assert_awaited_once_with("lifecycle.fake.token")


@pytest.mark.asyncio
async def test_verify_still_actionable_suppresses_revoked_share_and_checked_out():
    now = datetime.now(timezone.utc)
    conn = AsyncMock()

    # LOC-1 already checked out -> suppressed
    conn.fetchrow.return_value = {
        "checked_out_at": now - timedelta(minutes=1),
        "version": 1,
        "expires_at": now - timedelta(minutes=5),
    }
    ok, reason = await svc._verify_still_actionable(
        conn,
        {
            "trigger_key": "location.checkin_expired",
            "owner_user_id": "u1",
            "entity_id": str(uuid4()),
            "entity_revision": 1,
        },
        now,
    )
    assert ok is False
    assert reason == "already_checked_out"

    # LOC-2 revoked early by owner -> NEVER fires!
    conn.fetchrow.return_value = {
        "owner_user_id": "owner-1",
        "recipient_user_id": "recip-1",
        "revoked_at": now - timedelta(minutes=10),
        "status": "revoked",
        "expires_at": now - timedelta(minutes=5),
    }
    ok2, reason2 = await svc._verify_still_actionable(
        conn,
        {
            "trigger_key": "location.share_expired_recipient",
            "owner_user_id": "recip-1",
            "entity_id": str(uuid4()),
            "entity_revision": 1,
        },
        now,
    )
    assert ok2 is False
    assert reason2 == "share_revoked_by_owner"


@pytest.mark.asyncio
async def test_anti_spam_guards_caps_cooldown_discovery_and_active_grace():
    now = datetime(2026, 12, 5, 18, 0, tzinfo=timezone.utc)  # 10:00 PST (outside quiet hours)
    pref = {"muted_subagents": [], "time_zone": "America/Los_Angeles", "quiet_hours_enabled": True}

    # Normal suppressed at daily cap 2
    conn = AsyncMock()
    conn.fetchval = AsyncMock(side_effect=[2])
    decision, _, reason = await svc._check_owner_anti_spam_guards(
        conn,
        owner_id="u1",
        subagent_key="location",
        priority="normal",
        pref_row=pref,
        event_started_at=now - timedelta(hours=1),
        now=now,
    )
    assert decision == "suppress"
    assert reason == "daily_cap_reached"

    # Urgent allowed at sent_24h=2 (hard cap is 3), if not active in last 5m
    conn_urgent = AsyncMock()
    conn_urgent.fetchval = AsyncMock(side_effect=[2, True, False])
    decision_u, _, _ = await svc._check_owner_anti_spam_guards(
        conn_urgent,
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
        event_started_at=now - timedelta(hours=1),
        now=now,
    )
    assert decision_u == "send"

    # Urgent suppressed at hard cap 3
    conn_hard = AsyncMock()
    conn_hard.fetchval = AsyncMock(side_effect=[3])
    decision_h, _, reason_h = await svc._check_owner_anti_spam_guards(
        conn_hard,
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
        event_started_at=now - timedelta(hours=1),
        now=now,
    )
    assert decision_h == "suppress"
    assert reason_h == "daily_cap_reached"

    # Active in app within 5m -> deferred 10m
    conn_active = AsyncMock()
    conn_active.fetchval = AsyncMock(side_effect=[0, True, True])
    decision_a, defer_until, _ = await svc._check_owner_anti_spam_guards(
        conn_active,
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
        event_started_at=now - timedelta(hours=1),
        now=now,
    )
    assert decision_a == "defer"
    assert defer_until == now + timedelta(minutes=svc.ACTIVE_SESSION_DEFER_MINUTES)


@pytest.mark.asyncio
async def test_claim_and_deliver_single_handles_uncertain_vs_send_error(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("ONE_PLG_WELCOME_EMAIL_SECRET", "s" * 48)
    monkeypatch.setenv("SUPPORT_EMAIL_MODE", "live")

    class _FakeTx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _FakeConn:
        def __init__(self) -> None:
            self.executed: list[tuple[str, tuple[Any, ...]]] = []

        def transaction(self):
            return _FakeTx()

        async def fetchrow(self, query: str, *args: Any, **kwargs: Any):
            return {"id": args[0]}

        async def execute(self, query: str, *args: Any, **kwargs: Any):
            self.executed.append((query, args))

    class _FakeAcquire:
        def __init__(self, conn: _FakeConn) -> None:
            self._conn = conn

        async def __aenter__(self):
            return self._conn

        async def __aexit__(self, exc_type, exc, tb):
            return False

    class _FakePool:
        def __init__(self, conn: _FakeConn) -> None:
            self._conn = conn

        def acquire(self, timeout: int = 5):
            return _FakeAcquire(self._conn)

    row_id = uuid4()
    row = {
        "id": row_id,
        "subagent_key": "location",
        "trigger_key": "location.checkin_expired",
        "resume_path": "/one/location/check-in?resume=checkout",
        "payload_safe": {"duration_minutes": 60},
    }
    pref = {"generation": uuid4(), "revision": 1}
    fake_oauth_bearer = uuid4().hex
    live_cfg = MagicMock(delivery_mode="live", test_to_email=None)

    # 1. Uncertain provider outcome marks row 'uncertain' (never retries)
    conn1 = _FakeConn()
    with (
        patch.object(svc, "welcome_unsubscribe_authority", return_value=("uat", "s" * 48)),
        patch.object(svc.SupportEmailConfig, "from_env", return_value=live_cfg),
        patch.object(
            svc,
            "_send_raw_email",
            AsyncMock(side_effect=SupportEmailDeliveryUncertainError("timeout")),
        ),
    ):
        status1 = await svc._claim_and_deliver_single(
            pool=_FakePool(conn1),
            row=row,
            place_label="Blue Bottle Coffee",
            owner_id="user-1",
            to_email="user@example.com",
            email_hash="a" * 64,
            pref_row=pref,
            origin="https://uat.one.hussh.ai",
            manage_url="https://uat.one.hussh.ai/one/profile/account#email-updates",
            access_token=fake_oauth_bearer,
        )
    assert status1 == "uncertain"
    assert any("SET status = 'uncertain'" in q for q, _ in conn1.executed)

    # 2. Definite pre-send error returns row to 'pending'
    conn2 = _FakeConn()
    with (
        patch.object(svc, "welcome_unsubscribe_authority", return_value=("uat", "s" * 48)),
        patch.object(svc.SupportEmailConfig, "from_env", return_value=live_cfg),
        patch.object(svc, "_send_raw_email", AsyncMock(side_effect=SupportEmailSendError("400"))),
    ):
        status2 = await svc._claim_and_deliver_single(
            pool=_FakePool(conn2),
            row=row,
            place_label="Blue Bottle Coffee",
            owner_id="user-1",
            to_email="user@example.com",
            email_hash="a" * 64,
            pref_row=pref,
            origin="https://uat.one.hussh.ai",
            manage_url="https://uat.one.hussh.ai/one/profile/account#email-updates",
            access_token=fake_oauth_bearer,
        )
    assert status2 == "skipped"
    assert any("SET status = 'pending'" in q for q, _ in conn2.executed)

    # 3. Happy path delivers via send_prepared_raw and marks 'accepted'
    conn3 = _FakeConn()
    fake_sender = MagicMock()
    fake_sender.send_prepared_raw = MagicMock(return_value="gmail-msg-999")
    with (
        patch.object(svc, "welcome_unsubscribe_authority", return_value=("uat", "s" * 48)),
        patch.object(svc.SupportEmailConfig, "from_env", return_value=live_cfg),
        patch.object(svc, "get_signup_welcome_email_service", return_value=fake_sender),
    ):
        status3 = await svc._claim_and_deliver_single(
            pool=_FakePool(conn3),
            row=row,
            place_label="Blue Bottle Coffee",
            owner_id="user-1",
            to_email="user@example.com",
            email_hash="a" * 64,
            pref_row=pref,
            origin="https://uat.one.hussh.ai",
            manage_url="https://uat.one.hussh.ai/one/profile/account#email-updates",
            access_token=fake_oauth_bearer,
        )
    assert status3 == "accepted"
    fake_sender.send_prepared_raw.assert_called_once()
    assert any("SET status = 'accepted'" in q for q, _ in conn3.executed)
