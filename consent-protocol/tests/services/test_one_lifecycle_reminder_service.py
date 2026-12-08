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
        assert svc.resolve_safe_visit_place_info({"owner_user_id": "u1"}) == (
            "Blue Bottle Coffee",
            False,
        )
        assert svc.resolve_safe_visit_place_label({"owner_user_id": "u1"}) == "Blue Bottle Coffee"

    with patch.object(
        svc,
        "_decrypt_visit_place",
        return_value={"label": "St. Mary Medical Center", "category": "hospital"},
    ):
        assert svc.resolve_safe_visit_place_info({"owner_user_id": "u1"}) == (None, True)
        assert svc.resolve_safe_visit_place_label({"owner_user_id": "u1"}) is None

    with patch.object(
        svc,
        "_decrypt_visit_place",
        return_value={"label": "Kai Lounge", "category": "bar"},
    ):
        assert svc.resolve_safe_visit_place_info({"owner_user_id": "u1"}) == (None, False)
        assert svc.resolve_safe_visit_place_label({"owner_user_id": "u1"}) is None


def test_enabled_lifecycle_subagents_defaults_to_all_allowed_excluding_messages(monkeypatch):
    monkeypatch.delenv("ONE_LIFECYCLE_REMINDERS_SUBAGENTS", raising=False)
    active = svc.enabled_lifecycle_subagents()
    assert active == frozenset(ALLOWED_LIFECYCLE_SUBAGENTS)
    assert active.isdisjoint(BLOCKED_LIFECYCLE_SUBAGENTS)


def test_location_copy_and_templates_zero_repetition_and_no_legacy_names():
    origin = "https://one.hussh.ai"
    manage_url = f"{origin}/one/profile/account#email-updates"
    unsub_url = f"{origin}/email/unsubscribe/lifecycle.demo"

    # LOC-1a: Nearby Check-In auto-checkout -> warm post-visit rating email (never "forget to check out")
    copy_loc1 = svc._build_reminder_copy(
        subagent_key="location",
        trigger_key="location.checkin_expired",
        payload_safe={"duration_minutes": 60},
        place_label="Blue Bottle Coffee",
    )
    assert copy_loc1["subject"] == "How was your visit at Blue Bottle Coffee?"
    assert copy_loc1["headline"] == "How was Blue Bottle Coffee?"
    assert "wrapped up automatically" in copy_loc1["body"]
    assert "forget to check out" not in copy_loc1["body"].lower()
    assert copy_loc1["cta_label"] == "Rate Your Visit"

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
        cta_path="/one/location?action=ratings",
        one_origin=origin,
        manage_url=manage_url,
        unsubscribe_url=unsub_url,
    )
    assert rendered_loc1.cta_url == "https://one.hussh.ai/one/location?action=ratings"
    imgs = _extract_img_srcs(rendered_loc1.html_body)
    assert len(imgs) == len(set(imgs)), f"Duplicate icon/image found: {imgs}"
    assert not re.search(r"\b(kai|nav)\b", rendered_loc1.html_body, flags=re.IGNORECASE)
    assert "[TEST]" not in rendered_loc1.subject

    # LOC-1b: Circle check-in auto wrap-up (never says "forget to check out")
    copy_loc1b = svc._build_reminder_copy(
        subagent_key="location",
        trigger_key="location.share_checkin_expired",
        payload_safe={"duration_minutes": 60},
    )
    assert "wrapped up" in copy_loc1b["subject"].lower()
    assert "ended automatically" in copy_loc1b["body"].lower()
    assert "forget to check out" not in copy_loc1b["body"].lower()

    # LOC-2 natural share expiry
    copy_loc2 = svc._build_reminder_copy(
        subagent_key="location",
        trigger_key="location.share_expired_recipient",
        payload_safe={"sender_first_name": "Aarav", "duration_minutes": 120},
    )
    assert "Aarav" in copy_loc2["subject"]
    assert "2-hour" in copy_loc2["body"]
    assert copy_loc2["cta_label"] == "Ask for More Time"

    # Server-authoritative cross-subagent triggers all render cleanly with zero repetition
    cross_cases = [
        (
            "location",
            "location.circle_invite_pending",
            {"inviter_first_name": "Riya"},
            "/one/location?view=people",
        ),
        (
            "files",
            "files.share_request_pending",
            {"requester_first_name": "Sam"},
            "/one/files",
        ),
        (
            "consent",
            "consent.scope_proposal_pending",
            {"counterpart_first_name": "Maya"},
            "/one/consent",
        ),
        (
            "consent",
            "consent.answer_request_pending",
            {"requester_first_name": "Dev"},
            "/one/consent",
        ),
        (
            "connect",
            "connect.advisor_review_pending",
            {"client_first_name": "Neha"},
            "/one/connect",
        ),
        (
            "wallet",
            "wallet.card_request_pending",
            {"requester_first_name": "Kabir"},
            "/one/wallet",
        ),
        ("calendar", "calendar.hold_expiring", {}, "/one/calendar"),
    ]
    for subagent_key, trigger_key, payload_safe, cta_path in cross_cases:
        copy = svc._build_reminder_copy(
            subagent_key=subagent_key,
            trigger_key=trigger_key,
            payload_safe=payload_safe,
        )
        rendered = render_lifecycle_reminder_email(
            subagent_key=subagent_key,
            trigger_key=trigger_key,
            subject=copy["subject"],
            preheader=copy["preheader"],
            headline=copy["headline"],
            body=copy["body"],
            context_label=copy["context_label"],
            context_detail=copy["context_detail"],
            cta_label=copy["cta_label"],
            cta_path=cta_path,
            one_origin=origin,
            manage_url=manage_url,
            unsubscribe_url=unsub_url,
        )
        assert rendered.cta_url == f"{origin}{cta_path}"
        c_imgs = _extract_img_srcs(rendered.html_body)
        assert len(c_imgs) == len(set(c_imgs)), f"Duplicate images for {trigger_key}: {c_imgs}"
        assert not re.search(r"\b(kai|nav)\b", rendered.html_body, flags=re.IGNORECASE)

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
                cta_path="/one/career",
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
    assert "https://one.hussh.ai/one/career" in coalesced.html_body
    c_imgs = _extract_img_srcs(coalesced.html_body)
    assert len(c_imgs) == len(set(c_imgs)), f"Duplicate images in coalesced email: {c_imgs}"


@pytest.mark.asyncio
async def test_no_quiet_hours_or_global_cap_blocks_late_night_multi_agent_reminders():
    # 2026-12-05 07:30 UTC == 23:30 PST / 01:00 IST — late-night reminders still deliver
    # cleanly across multiple subagents with no overnight wall or 24h global cap.
    night_utc = datetime(2026, 12, 5, 7, 30, tzinfo=timezone.utc)
    pref = {"muted_subagents": []}

    for subagent in ("location", "career", "finance", "mail", "calendar"):
        conn = AsyncMock()
        # No recent send for this subagent, no recent discovery email (None), not active in last 5m
        conn.fetchval = AsyncMock(side_effect=[False, True, None, True, False])
        decision, defer_until, reason = await svc._check_owner_anti_spam_guards(
            conn,
            owner_id="u1",
            subagent_key=subagent,
            priority="normal",
            pref_row=pref,
            now=night_utc,
        )
        assert decision == "send"
        assert defer_until is None
        assert reason is None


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
async def test_verify_still_actionable_suppresses_rated_visit_revoked_share_and_resolved_requests():
    now = datetime.now(timezone.utc)
    visit_id = str(uuid4())

    # 1. LOC-1a already rated -> suppressed
    conn_rated = AsyncMock()
    conn_rated.fetchval = AsyncMock(side_effect=[True])
    conn_rated.fetchrow = AsyncMock(
        return_value={
            "rated_at": now - timedelta(minutes=1),
            "checked_in_at": now - timedelta(hours=1),
            "expires_at": now + timedelta(days=6),
        }
    )
    ok_r, reason_r = await svc._verify_still_actionable(
        conn_rated,
        {
            "trigger_key": "location.checkin_expired",
            "owner_user_id": "u1",
            "entity_id": visit_id,
            "entity_revision": 1,
            "payload_safe": {"visit_id": visit_id},
        },
        now,
    )
    assert ok_r is False
    assert reason_r == "already_rated"

    # 2. LOC-1a manually checked out in-app -> suppressed (in-app sheet already prompted rating)
    conn_co = AsyncMock()
    conn_co.fetchval = AsyncMock(side_effect=[True, True, False, True])
    conn_co.fetchrow = AsyncMock(
        side_effect=[
            {
                "rated_at": None,
                "checked_in_at": now - timedelta(hours=1),
                "expires_at": now + timedelta(days=6),
            },
            {
                "status": "checked_out",
                "checked_out_at": now - timedelta(minutes=2),
                "checked_in_at": now - timedelta(hours=1),
                "expires_at": now - timedelta(minutes=5),
            },
        ]
    )
    ok_co, reason_co = await svc._verify_still_actionable(
        conn_co,
        {
            "trigger_key": "location.checkin_expired",
            "owner_user_id": "u1",
            "entity_id": visit_id,
            "entity_revision": 1,
            "payload_safe": {"visit_id": visit_id},
        },
        now,
    )
    assert ok_co is False
    assert reason_co == "already_checked_out"

    # 3. LOC-1a auto-expired & unrated -> actionable!
    conn_auto = AsyncMock()
    conn_auto.fetchval = AsyncMock(side_effect=[True, True, False, True])
    conn_auto.fetchrow = AsyncMock(
        side_effect=[
            {
                "rated_at": None,
                "checked_in_at": now - timedelta(hours=1),
                "expires_at": now + timedelta(days=6),
            },
            {
                "status": "expired",
                "checked_out_at": None,
                "checked_in_at": now - timedelta(hours=1),
                "expires_at": now - timedelta(minutes=5),
            },
        ]
    )
    ok_auto, reason_auto = await svc._verify_still_actionable(
        conn_auto,
        {
            "trigger_key": "location.checkin_expired",
            "owner_user_id": "u1",
            "entity_id": visit_id,
            "entity_revision": 1,
            "payload_safe": {"visit_id": visit_id},
        },
        now,
    )
    assert ok_auto is True
    assert reason_auto is None

    # 4. LOC-2 revoked early by owner -> NEVER fires!
    conn_share = AsyncMock()
    conn_share.fetchrow.return_value = {
        "owner_user_id": "owner-1",
        "recipient_user_id": "recip-1",
        "revoked_at": now - timedelta(minutes=10),
        "status": "revoked",
        "expires_at": now - timedelta(minutes=5),
    }
    ok2, reason2 = await svc._verify_still_actionable(
        conn_share,
        {
            "trigger_key": "location.share_expired_recipient",
            "owner_user_id": "recip-1",
            "entity_id": str(uuid4()),
            "entity_revision": 1,
            "payload_safe": {},
        },
        now,
    )
    assert ok2 is False
    assert reason2 == "share_revoked_by_owner"

    # 5. Cross-subagent resolved items are suppressed before send
    for trigger_key, row_data, expected_reason in [
        (
            "location.circle_invite_pending",
            {
                "status": "accepted",
                "responded_at": now,
                "cancelled_at": None,
                "expires_at": now + timedelta(hours=1),
            },
            "invite_already_resolved",
        ),
        (
            "files.share_request_pending",
            {"status": "approved", "expires_at": now + timedelta(hours=1)},
            "drive_request_resolved",
        ),
        (
            "consent.scope_proposal_pending",
            {"status": "active", "resolved_at": now, "expires_at": now + timedelta(hours=1)},
            "proposal_resolved",
        ),
        (
            "consent.answer_request_pending",
            {
                "status": "approved",
                "approved_at": now,
                "declined_at": None,
                "cancelled_at": None,
                "expires_at": now + timedelta(hours=1),
            },
            "answer_request_resolved",
        ),
        (
            "connect.advisor_review_pending",
            {"status": "accepted", "accepted_at": now, "expires_at": now + timedelta(hours=1)},
            "advisor_review_resolved",
        ),
        (
            "wallet.card_request_pending",
            {"status": "fulfilled", "resolved_at": now, "expires_at": now + timedelta(hours=1)},
            "wallet_request_resolved",
        ),
        (
            "calendar.hold_expiring",
            {
                "state": "confirmed",
                "settled_at": now,
                "confirmed_event_id": "evt-1",
                "expires_at": now + timedelta(hours=1),
            },
            "calendar_hold_settled",
        ),
    ]:
        c_sub = AsyncMock()
        c_sub.fetchrow.return_value = row_data
        ok_s, reason_s = await svc._verify_still_actionable(
            c_sub,
            {
                "trigger_key": trigger_key,
                "owner_user_id": "u1",
                "entity_id": str(uuid4()),
                "entity_revision": 1,
                "payload_safe": {},
            },
            now,
        )
        assert ok_s is False, f"{trigger_key} should suppress"
        assert reason_s == expected_reason


@pytest.mark.asyncio
async def test_sweep_location_auto_completes_expired_checkins_and_enqueues_rating():
    now = datetime(2026, 12, 7, 10, 0, tzinfo=timezone.utc)
    presence_id = uuid4()
    visit_id = uuid4()
    conn = AsyncMock()
    # table_exists checks: nearby_presences, nearby_visits, share_grants, access_requests, circle_invites
    conn.fetchval = AsyncMock(side_effect=[True, True, False, False, False])
    conn.fetch = AsyncMock(
        side_effect=[
            # Auto-expired active check-ins
            [
                {
                    "id": presence_id,
                    "owner_user_id": "u-auto",
                    "checked_in_at": now - timedelta(minutes=65),
                    "expires_at": now - timedelta(minutes=5),
                }
            ],
            # Unrated auto-checked-out visits
            [
                {
                    "presence_id": presence_id,
                    "owner_user_id": "u-auto",
                    "checked_in_at": now - timedelta(minutes=65),
                    "expires_at": now - timedelta(minutes=5),
                    "visit_id": visit_id,
                    "visit_expires_at": now + timedelta(days=7),
                }
            ],
        ]
    )
    conn.execute = AsyncMock()

    candidates = await svc._sweep_location_candidates(conn, now)
    assert len(candidates) == 1
    c = candidates[0]
    assert c.trigger_key == "location.checkin_expired"
    assert c.entity_id == str(visit_id)
    assert c.resume_path == "/one/location?action=ratings"
    assert c.payload_safe["visit_id"] == str(visit_id)
    # Verified auto-checkout completed both presence expiry and visit ended_at closure
    assert conn.execute.await_count == 1
    assert "SET ended_at = COALESCE(ended_at" in conn.execute.await_args.args[0]


@pytest.mark.asyncio
async def test_anti_spam_guards_mute_cooldown_discovery_and_active_grace():
    now = datetime(2026, 12, 5, 18, 0, tzinfo=timezone.utc)
    pref = {"muted_subagents": []}

    # 1. Muted subagent suppressed immediately
    decision_m, _, reason_m = await svc._check_owner_anti_spam_guards(
        AsyncMock(),
        owner_id="u1",
        subagent_key="career",
        priority="normal",
        pref_row={"muted_subagents": ["career"]},
        now=now,
    )
    assert decision_m == "suppress"
    assert reason_m == "subagent_muted"

    # 2. Same subagent within 6h cooldown suppressed for normal priority
    conn_cool = AsyncMock()
    conn_cool.fetchval = AsyncMock(side_effect=[True])
    decision_c, _, reason_c = await svc._check_owner_anti_spam_guards(
        conn_cool,
        owner_id="u1",
        subagent_key="location",
        priority="normal",
        pref_row=pref,
        now=now,
    )
    assert decision_c == "suppress"
    assert reason_c == "subagent_cooldown"

    # 3. Urgent reminder (e.g. check-out / share expiry) bypasses 6h cooldown when inactive
    conn_urgent = AsyncMock()
    conn_urgent.fetchval = AsyncMock(side_effect=[True, False])
    decision_u, _, _ = await svc._check_owner_anti_spam_guards(
        conn_urgent,
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
        now=now,
    )
    assert decision_u == "send"

    # 4. Recent discovery guide accepted 26m ago defers normal reminder to exact +30m boundary (now + 4m)
    conn_disc = AsyncMock()
    recent_disc_at = now - timedelta(minutes=26)
    conn_disc.fetchval = AsyncMock(side_effect=[False, True, recent_disc_at])
    decision_d, defer_d, _ = await svc._check_owner_anti_spam_guards(
        conn_disc,
        owner_id="u1",
        subagent_key="finance",
        priority="normal",
        pref_row=pref,
        now=now,
    )
    assert decision_d == "defer"
    assert defer_d == recent_disc_at + timedelta(minutes=svc.DISCOVERY_DECONFLICT_MINUTES)

    # 5. Active in app within 5m -> deferred 10m
    conn_active = AsyncMock()
    conn_active.fetchval = AsyncMock(side_effect=[True, True])
    decision_a, defer_until, _ = await svc._check_owner_anti_spam_guards(
        conn_active,
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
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
        "resume_path": "/one/location?action=ratings",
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


@pytest.mark.asyncio
async def test_cross_subagent_sweep_isolates_failures_and_sweeps_drive_live_queries():
    now = datetime(2026, 12, 7, 18, 0, tzinfo=timezone.utc)
    created_at = now - timedelta(minutes=20)
    expires_at = now + timedelta(days=5)
    q_id = uuid4()
    w_id = uuid4()

    class _FakeSweepConn:
        async def fetchval(self, query: str, *args: Any, **kwargs: Any):
            return True

        async def fetch(self, query: str, *args: Any, **kwargs: Any):
            if "FROM public.drive_share_requests" in query:
                raise RuntimeError("simulated transient failure in drive_share_requests")
            if "FROM public.drive_live_query_requests" in query:
                return [
                    {
                        "request_id": q_id,
                        "user_id": "owner-a",
                        "requester_user_id": "user-b",
                        "revision": 1,
                        "created_at": created_at,
                        "expires_at": expires_at,
                    }
                ]
            if "FROM public.wallet_card_requests" in query:
                return [
                    {
                        "id": w_id,
                        "target_user_id": "owner-a",
                        "requester_user_id": "user-b",
                        "created_at": created_at,
                        "expires_at": expires_at,
                    }
                ]
            if "FROM public.actor_identity_cache" in query:
                return [{"user_id": "user-b", "display_name": "Neelesh Hushh"}]
            return []

    candidates = await svc._sweep_cross_subagent_candidates(
        _FakeSweepConn(),
        now,
        allowed_subagents=frozenset({"files", "wallet"}),
    )
    by_trigger = {c.trigger_key: c for c in candidates}
    assert "files.query_request_pending" in by_trigger
    assert (
        by_trigger["files.query_request_pending"].payload_safe["requester_first_name"] == "Neelesh"
    )
    assert by_trigger["files.query_request_pending"].resume_path == "/one/files"
    assert "wallet.card_request_pending" in by_trigger
    assert (
        by_trigger["wallet.card_request_pending"].payload_safe["requester_first_name"] == "Neelesh"
    )

    copy = svc._build_reminder_copy(
        subagent_key="files",
        trigger_key="files.query_request_pending",
        payload_safe=by_trigger["files.query_request_pending"].payload_safe,
    )
    assert copy["subject"] == "Neelesh asked a question about your documents."
    assert copy["cta_label"] == "Review Question"


def test_lifecycle_service_never_joins_nonexistent_actor_profiles_display_name():
    import inspect

    source = inspect.getsource(svc)
    assert "actor_profiles ap" not in source
    assert "actor_profiles ap_recv" not in source
    assert "actor_profiles ap_owner" not in source
    assert "actor_identity_cache" in source
