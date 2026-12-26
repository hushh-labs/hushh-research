"""Tests for Context-Aware Lifecycle & Unfinished-Work Reminder Emails (Phase 1)."""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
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


def _assert_unique_email_images(rendered: Any, *, label: str) -> None:
    imgs = _extract_img_srcs(rendered.html_body)
    brand_mark_cid = "cid:one-hushh-mark@hussh.ai"
    assert imgs.count(brand_mark_cid) <= 2, f"Unexpected brand mark repeats for {label}: {imgs}"
    non_brand = [src for src in imgs if src != brand_mark_cid]
    assert len(non_brand) == len(set(non_brand)), f"Duplicate icon/image found for {label}: {imgs}"
    asset_cids = [asset.cid for asset in rendered.inline_assets]
    assert len(asset_cids) == len(set(asset_cids)), (
        f"Duplicate inline MIME CIDs for {label}: {asset_cids}"
    )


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
    _assert_unique_email_images(rendered_loc1, label="location.checkin_expired")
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
        _assert_unique_email_images(rendered, label=trigger_key)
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
        _assert_unique_email_images(rendered, label=subagent)
        assert not re.search(r"\b(kai|nav)\b", rendered.text_body, flags=re.IGNORECASE)

    # Coalesced multi-item digest
    coalesced = render_coalesced_lifecycle_reminder_email(
        items=[
            CoalescedReminderItem(
                subagent_key="location",
                section_label="Location",
                summary="Reply to Maya's pending location request.",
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
    _assert_unique_email_images(coalesced, label="coalesced")
    # Verify outbound lifecycle copy has zero em/en dashes or curly apostrophes
    for text_blob in (coalesced.subject, coalesced.preheader, coalesced.text_body):
        for forbidden in ("\u2014", "\u2013", "\u2019", "\u2018"):
            assert forbidden not in text_blob


@pytest.mark.asyncio
async def test_quiet_hours_defers_only_when_explicitly_enabled_with_valid_local_iana_zone():
    # 1. Quiet hours OFF (default) never defers late-night reminders (even if time_zone is set)
    night_utc = datetime(
        2026, 12, 5, 7, 30, tzinfo=timezone.utc
    )  # 23:30 PST / 13:00 IST / 16:30 JST
    pref_off = {
        "muted_subagents": [],
        "action_reminders_enabled": True,
        "nudges_and_guides_enabled": True,
        "quiet_hours_enabled": False,
        "time_zone": "America/Los_Angeles",
    }
    conn_off = AsyncMock()
    conn_off.fetchrow = AsyncMock(return_value={"total_cnt": 0, "non_urgent_cnt": 0})
    conn_off.fetchval = AsyncMock(side_effect=[False, False, False, False])
    decision, defer_until, reason = await svc._check_owner_anti_spam_guards(
        conn_off,
        owner_id="u1",
        subagent_key="location",
        priority="normal",
        pref_row=pref_off,
        now=night_utc,
        trigger_key="location.access_request_pending",
    )
    assert decision == "send"
    assert defer_until is None
    assert reason is None

    # 2. Quiet hours ON with unset time_zone (None) NEVER defers on implicit UTC
    assert (
        svc.compute_quiet_hours_defer_until(
            quiet_hours_enabled=True,
            time_zone=None,
            now=datetime(2026, 12, 5, 23, 0, tzinfo=timezone.utc),
        )
        is None
    )

    # 3. Quiet hours ON with valid IANA zones across Asia/Tokyo, Asia/Kolkata, and America/Los_Angeles (incl. DST)
    # 2026-12-05 14:30 UTC == 23:30 Asia/Tokyo -> defer to 2026-12-06 08:00 JST (2026-12-05 23:00 UTC)
    wake_tokyo = svc.compute_quiet_hours_defer_until(
        quiet_hours_enabled=True,
        time_zone="Asia/Tokyo",
        now=datetime(2026, 12, 5, 14, 30, tzinfo=timezone.utc),
    )
    assert wake_tokyo == datetime(2026, 12, 5, 23, 0, tzinfo=timezone.utc)

    # 2026-12-05 18:00 UTC == 23:30 Asia/Kolkata -> defer to 2026-12-06 08:00 IST (2026-12-06 02:30 UTC)
    wake_kolkata = svc.compute_quiet_hours_defer_until(
        quiet_hours_enabled=True,
        time_zone="Asia/Kolkata",
        now=datetime(2026, 12, 5, 18, 0, tzinfo=timezone.utc),
    )
    assert wake_kolkata == datetime(2026, 12, 6, 2, 30, tzinfo=timezone.utc)

    # DST spring-forward boundary in America/Los_Angeles (2026-03-08 02:00 PST -> 03:00 PDT):
    # 2026-03-08 06:30 UTC == 2026-03-07 22:30 PST -> 2026-03-08 08:00 PDT == 2026-03-08 15:00 UTC
    wake_la_dst = svc.compute_quiet_hours_defer_until(
        quiet_hours_enabled=True,
        time_zone="America/Los_Angeles",
        now=datetime(2026, 3, 8, 6, 30, tzinfo=timezone.utc),
    )
    assert wake_la_dst == datetime(2026, 3, 8, 15, 0, tzinfo=timezone.utc)

    # Daytime local (14:00 IST) -> no deferral
    assert (
        svc.compute_quiet_hours_defer_until(
            quiet_hours_enabled=True,
            time_zone="Asia/Kolkata",
            now=datetime(2026, 12, 5, 8, 30, tzinfo=timezone.utc),
        )
        is None
    )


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
async def test_anti_spam_guards_caps_urgent_spacing_quiet_hours_cooldown_and_active_grace():
    now = datetime(2026, 12, 5, 18, 0, tzinfo=timezone.utc)
    pref = {
        "muted_subagents": [],
        "action_reminders_enabled": True,
        "nudges_and_guides_enabled": True,
        "quiet_hours_enabled": False,
        "time_zone": None,
    }

    # 1. Tier isolation: Tier 3 disabled suppresses Tier 3 while Tier 4 stays allowed
    decision_t3, _, reason_t3 = await svc._check_owner_anti_spam_guards(
        AsyncMock(),
        owner_id="u1",
        subagent_key="wallet",
        priority="normal",
        pref_row={**pref, "action_reminders_enabled": False},
        now=now,
        trigger_key="wallet.card_request_pending",
        budget_24h=(0, 0),
    )
    assert decision_t3 == "suppress"
    assert reason_t3 == "tier3_opted_out"

    decision_t4, _, reason_t4 = await svc._check_owner_anti_spam_guards(
        AsyncMock(),
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row={**pref, "nudges_and_guides_enabled": False},
        now=now,
        trigger_key="location.checkin_expired",
        budget_24h=(0, 0),
    )
    assert decision_t4 == "suppress"
    assert reason_t4 == "tier4_opted_out"

    # 2. Muted subagent suppressed immediately
    decision_m, _, reason_m = await svc._check_owner_anti_spam_guards(
        AsyncMock(),
        owner_id="u1",
        subagent_key="career",
        priority="normal",
        pref_row={**pref, "muted_subagents": ["career"]},
        now=now,
        trigger_key="checkpoint.career.resume_review_pending",
        budget_24h=(0, 0),
    )
    assert decision_m == "suppress"
    assert reason_m == "subagent_muted"

    # 3. Rolling 24h cap: 3rd non-urgent suppressed (max 2 non-urgent) and 4th total suppressed (max 3 total)
    decision_nu, _, reason_nu = await svc._check_owner_anti_spam_guards(
        AsyncMock(),
        owner_id="u1",
        subagent_key="wallet",
        priority="normal",
        pref_row=pref,
        now=now,
        trigger_key="wallet.card_request_pending",
        budget_24h=(2, 2),
    )
    assert decision_nu == "suppress"
    assert reason_nu == "daily_non_urgent_cap"

    decision_tot, _, reason_tot = await svc._check_owner_anti_spam_guards(
        AsyncMock(),
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
        now=now,
        trigger_key="location.checkin_expired",
        budget_24h=(3, 2),
    )
    assert decision_tot == "suppress"
    assert reason_tot == "daily_total_cap"

    # 4. 30-minute urgent burst spacing defers back-to-back urgent sends
    conn_urgent_burst = AsyncMock()
    last_urgent = now - timedelta(minutes=10)
    conn_urgent_burst.fetchval = AsyncMock(side_effect=[last_urgent])
    decision_ub, defer_ub, _ = await svc._check_owner_anti_spam_guards(
        conn_urgent_burst,
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
        now=now,
        trigger_key="location.share_expired_recipient",
        budget_24h=(1, 0),
    )
    assert decision_ub == "defer"
    assert defer_ub == last_urgent + timedelta(minutes=svc.URGENT_MIN_SPACING_MINUTES)

    # 5. Same subagent within 6h cooldown suppressed for normal priority
    conn_cool = AsyncMock()
    conn_cool.fetchval = AsyncMock(side_effect=[True])
    decision_c, _, reason_c = await svc._check_owner_anti_spam_guards(
        conn_cool,
        owner_id="u1",
        subagent_key="location",
        priority="normal",
        pref_row=pref,
        now=now,
        trigger_key="location.access_request_pending",
        budget_24h=(0, 0),
    )
    assert decision_c == "suppress"
    assert reason_c == "subagent_cooldown"

    # 6. Urgent reminder (when >30m since last urgent & inactive) delivers cleanly
    conn_urgent = AsyncMock()
    conn_urgent.fetchval = AsyncMock(side_effect=[None, True, False])
    decision_u, _, _ = await svc._check_owner_anti_spam_guards(
        conn_urgent,
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
        now=now,
        trigger_key="location.checkin_expired",
        budget_24h=(0, 0),
    )
    assert decision_u == "send"

    # 7. Recent discovery guide accepted 26m ago defers normal reminder to exact +30m boundary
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
        trigger_key="checkpoint.finance.import_review_pending",
        budget_24h=(0, 0),
    )
    assert decision_d == "defer"
    assert defer_d == recent_disc_at + timedelta(minutes=svc.DISCOVERY_DECONFLICT_MINUTES)

    # 8. Active in app within 5m -> deferred 10m
    conn_active = AsyncMock()
    conn_active.fetchval = AsyncMock(side_effect=[None, True, True])
    decision_a, defer_until, _ = await svc._check_owner_anti_spam_guards(
        conn_active,
        owner_id="u1",
        subagent_key="location",
        priority="urgent",
        pref_row=pref,
        now=now,
        trigger_key="location.checkin_expired",
        budget_24h=(0, 0),
    )
    assert decision_a == "defer"
    assert defer_until == now + timedelta(minutes=svc.ACTIVE_SESSION_DEFER_MINUTES)


def test_lifecycle_reminders_enabled_defaults_off_on_production_and_on_in_dev_uat(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.delenv("ONE_LIFECYCLE_REMINDERS_ENABLED", raising=False)
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "production")
    assert svc.lifecycle_reminders_enabled() is False

    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "uat")
    assert svc.lifecycle_reminders_enabled() is True

    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "dev")
    assert svc.lifecycle_reminders_enabled() is True

    monkeypatch.setenv("ONE_LIFECYCLE_REMINDERS_ENABLED", "true")
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "production")
    assert svc.lifecycle_reminders_enabled() is True

    monkeypatch.setenv("ONE_LIFECYCLE_REMINDERS_ENABLED", "false")
    monkeypatch.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "uat")
    assert svc.lifecycle_reminders_enabled() is False


def test_visit_place_fails_closed_on_missing_category_and_strips_crlf_headers():
    # Uncategorized venue -> fail closed to generic subject (never leaks venue name)
    with patch.object(
        svc, "_decrypt_visit_place", return_value={"label": "Private Clinic", "category": ""}
    ):
        label, sensitive = svc.resolve_safe_visit_place_info({"owner_user_id": "u1"})
        assert label is None
        assert sensitive is False
        copy = svc._build_reminder_copy(
            subagent_key="location",
            trigger_key="location.checkin_expired",
            payload_safe={"duration_minutes": 30},
            place_label=label,
        )
        assert copy["subject"] == "How was your recent visit?"

    # Sensitive category -> suppressed completely
    with patch.object(
        svc, "_decrypt_visit_place", return_value={"label": "City Hospital", "category": "hospital"}
    ):
        label_s, sensitive_s = svc.resolve_safe_visit_place_info({"owner_user_id": "u1"})
        assert label_s is None
        assert sensitive_s is True

    # CRLF injection in venue label is sanitized and never raises EmailMessage header error
    with patch.object(
        svc,
        "_decrypt_visit_place",
        return_value={"label": "Blue Bottle\r\nBcc: evil@example.com", "category": "cafe"},
    ):
        label_crlf, sensitive_crlf = svc.resolve_safe_visit_place_info({"owner_user_id": "u1"})
        assert sensitive_crlf is False
        assert label_crlf is not None
        assert "\r" not in label_crlf and "\n" not in label_crlf
        rendered = render_lifecycle_reminder_email(
            subagent_key="location",
            trigger_key="location.checkin_expired",
            subject=f"How was your visit at {label_crlf}\r\nInjected: bad?",
            preheader="Rate your visit",
            headline="How was your visit?",
            body="Share a rating.",
            context_label="VISIT WRAPPED UP",
            context_detail="Auto-checked out",
            cta_label="Rate Your Visit",
            cta_path="/one/location?action=ratings",
            one_origin="https://uat.one.hussh.ai",
            manage_url="https://uat.one.hussh.ai/one/profile/account#email-updates",
            unsubscribe_url="https://uat.one.hussh.ai/email/unsubscribe/lifecycle.demo",
        )
        with (
            patch.object(svc, "welcome_unsubscribe_authority", return_value=("uat", "s" * 48)),
            patch.object(
                svc.SupportEmailConfig,
                "from_env",
                return_value=SimpleNamespace(delivery_mode="live", test_to_email=None),
            ),
        ):
            msg = svc._build_email_message(
                rendered=rendered,
                to_email="owner@example.com",
                unsubscribe_url="https://uat.one.hussh.ai/email/unsubscribe/lifecycle.demo",
            )
            assert "\r" not in msg["Subject"]
            assert "\n" not in msg["Subject"]


@pytest.mark.asyncio
async def test_zero_trust_missing_preference_row_never_auto_enrolls():
    conn = AsyncMock()
    conn.fetchrow = AsyncMock(return_value=None)
    pref, reason = await svc._get_opted_in_lifecycle_preference_row(
        conn, user_id="new-user", email_hash="a" * 64
    )
    assert pref is None
    assert reason == "not_opted_in"
    assert svc._public_preference(None) == {
        "enabled": False,
        "actionRemindersEnabled": False,
        "nudgesAndGuidesEnabled": False,
        "quietHoursEnabled": False,
        "timeZone": None,
        "mutedSubagents": [],
        "revision": 0,
        "generation": None,
        "deliveryBlocked": False,
    }


def test_patch_lifecycle_preferences_rejects_invalid_iana_timezone_with_400():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.middleware import require_firebase_auth_read_only
    from api.routes.one.lifecycle_reminders import router as lifecycle_router

    app = FastAPI()
    app.include_router(lifecycle_router)
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "owner-tz-test"
    client = TestClient(app)

    bad_tz = client.patch(
        "/api/one/lifecycle-email-preferences",
        json={
            "actionRemindersEnabled": False,
            "nudgesAndGuidesEnabled": False,
            "quietHoursEnabled": True,
            "timeZone": "Mars/Olympus_Mons",
        },
    )
    assert bad_tz.status_code == 400

    missing_tz = client.patch(
        "/api/one/lifecycle-email-preferences",
        json={
            "actionRemindersEnabled": False,
            "nudgesAndGuidesEnabled": False,
            "quietHoursEnabled": True,
            "timeZone": None,
        },
    )
    assert missing_tz.status_code == 400


@pytest.mark.asyncio
async def test_overdue_checkin_sweep_query_is_bounded_to_50_rows_with_skip_locked():
    now = datetime.now(timezone.utc)
    conn = AsyncMock()
    conn.fetchval = AsyncMock(return_value=True)
    executed_sql: list[str] = []

    async def capture_fetch(sql: str, *_args, **_kwargs):
        executed_sql.append(sql)
        return []

    conn.fetch = AsyncMock(side_effect=capture_fetch)
    await svc._sweep_location_candidates(conn, now)
    update_sql = next(s for s in executed_sql if "UPDATE public.one_location_nearby_presences" in s)
    assert "LIMIT 50" in update_sql
    assert "FOR UPDATE SKIP LOCKED" in update_sql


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


@pytest.mark.asyncio
async def test_overdue_checkin_sweep_captures_pre_trigger_rating_visit_id_and_matches_ended_at():
    now = datetime(2026, 12, 18, 12, 0, tzinfo=timezone.utc)
    presence_id = uuid4()
    visit_id = uuid4()
    conn = AsyncMock()
    conn.fetchval = AsyncMock(side_effect=[True, True, False, False, False])
    executed_fetch_sql: list[str] = []

    async def fake_fetch(sql: str, *_args, **_kwargs):
        executed_fetch_sql.append(sql)
        if "UPDATE public.one_location_nearby_presences" in sql:
            return [
                {
                    "id": presence_id,
                    "owner_user_id": "u-repeat",
                    "checked_in_at": now - timedelta(minutes=35),
                    "expires_at": now - timedelta(minutes=5),
                    "rating_visit_id": visit_id,
                }
            ]
        if "FROM public.one_location_nearby_presences p" in sql:
            return [
                {
                    "presence_id": presence_id,
                    "owner_user_id": "u-repeat",
                    "checked_in_at": now - timedelta(minutes=35),
                    "expires_at": now - timedelta(minutes=5),
                    "visit_id": visit_id,
                    "visit_expires_at": now + timedelta(days=7),
                }
            ]
        return []

    conn.fetch = AsyncMock(side_effect=fake_fetch)
    conn.execute = AsyncMock()

    candidates = await svc._sweep_location_candidates(conn, now)
    assert len(candidates) == 1
    assert candidates[0].trigger_key == "location.checkin_expired"
    assert candidates[0].entity_id == str(visit_id)

    update_sql = next(
        s for s in executed_fetch_sql if "UPDATE public.one_location_nearby_presences" in s
    )
    assert "WITH due AS MATERIALIZED" in update_sql
    assert "due.rating_visit_id" in update_sql
    assert "LIMIT 50" in update_sql
    assert "FOR UPDATE SKIP LOCKED" in update_sql

    nearby_sql = next(
        s for s in executed_fetch_sql if "FROM public.one_location_nearby_presences p" in s
    )
    assert "v.ended_at BETWEEN p.expires_at - INTERVAL '5 minutes'" in nearby_sql

    assert conn.execute.await_count == 1
    assert "WHERE id = $1" in conn.execute.await_args.args[0]
    assert conn.execute.await_args.args[1] == visit_id


@pytest.mark.asyncio
async def test_verify_still_actionable_handles_reused_repeat_visit_ended_at_and_extension():
    now = datetime(2026, 12, 18, 12, 0, tzinfo=timezone.utc)
    visit_id = str(uuid4())
    row = {
        "trigger_key": "location.checkin_expired",
        "owner_user_id": "u1",
        "entity_id": visit_id,
        "entity_revision": 1,
        "payload_safe": {"visit_id": visit_id},
    }

    # 1. Reused repeat visit (checked_in_at days earlier, ended_at matches presence.expires_at) -> actionable
    conn_expired = AsyncMock()
    conn_expired.fetchval = AsyncMock(side_effect=[True, True, False, True])
    conn_expired.fetchrow = AsyncMock(
        side_effect=[
            {
                "rated_at": None,
                "checked_in_at": now - timedelta(days=3),
                "expires_at": now + timedelta(days=6),
                "ended_at": now - timedelta(minutes=5),
            },
            {
                "status": "expired",
                "checked_out_at": None,
                "checked_in_at": now - timedelta(minutes=35),
                "expires_at": now - timedelta(minutes=5),
                "rating_visit_id": None,
            },
        ]
    )
    assert await svc._verify_still_actionable(conn_expired, row, now) == (True, None)

    # 2. Reused repeat visit manually checked out early -> suppressed
    conn_checked_out = AsyncMock()
    conn_checked_out.fetchval = AsyncMock(side_effect=[True, True, False, True])
    conn_checked_out.fetchrow = AsyncMock(
        side_effect=[
            {
                "rated_at": None,
                "checked_in_at": now - timedelta(days=3),
                "expires_at": now + timedelta(days=6),
                "ended_at": now - timedelta(minutes=20),
            },
            {
                "status": "checked_out",
                "checked_out_at": now - timedelta(minutes=20),
                "checked_in_at": now - timedelta(minutes=35),
                "expires_at": now + timedelta(minutes=10),
                "rating_visit_id": None,
            },
        ]
    )
    assert await svc._verify_still_actionable(conn_checked_out, row, now) == (
        False,
        "already_checked_out",
    )

    # 3. Reused repeat visit extended via active presence pointing to same rating_visit_id -> suppressed
    conn_extended = AsyncMock()
    conn_extended.fetchval = AsyncMock(side_effect=[True, True, False, True])
    conn_extended.fetchrow = AsyncMock(
        side_effect=[
            {
                "rated_at": None,
                "checked_in_at": now - timedelta(days=3),
                "expires_at": now + timedelta(days=6),
                "ended_at": None,
            },
            {
                "status": "active",
                "checked_out_at": None,
                "checked_in_at": now - timedelta(minutes=35),
                "expires_at": now + timedelta(minutes=25),
                "rating_visit_id": visit_id,
            },
        ]
    )
    assert await svc._verify_still_actionable(conn_extended, row, now) == (
        False,
        "checkin_extended",
    )


@pytest.mark.asyncio
async def test_update_lifecycle_preferences_preserves_chosen_at_on_quiet_hours_edit(monkeypatch):
    gen = uuid4()
    earlier = datetime(2026, 12, 18, 10, 0, tzinfo=timezone.utc)
    captured_args: list[tuple[Any, ...]] = []

    class _FakeTx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

    class _FakeConn:
        def transaction(self):
            return _FakeTx()

        async def execute(self, *_args, **_kwargs):
            return None

        async def fetchval(self, sql: str, *_args, **_kwargs):
            if "to_regclass" in sql:
                return False
            return None

        async def fetchrow(self, sql: str, *args, **_kwargs):
            if "SELECT * FROM public.one_lifecycle_email_preferences" in sql:
                return {
                    "user_id": "u-qh",
                    "enabled": True,
                    "action_reminders_enabled": True,
                    "nudges_and_guides_enabled": True,
                    "quiet_hours_enabled": True,
                    "time_zone": "Asia/Kolkata",
                    "muted_subagents": [],
                    "revision": 4,
                    "generation": gen,
                    "delivery_blocked": False,
                    "email_hash": "a" * 64,
                    "chosen_at": earlier,
                }
            if "INSERT INTO public.one_lifecycle_email_preferences" in sql:
                captured_args.append((sql, args))
                return {
                    "user_id": "u-qh",
                    "enabled": args[1],
                    "action_reminders_enabled": args[2],
                    "nudges_and_guides_enabled": args[3],
                    "quiet_hours_enabled": args[4],
                    "time_zone": args[5],
                    "muted_subagents": args[6],
                    "revision": args[7],
                    "generation": args[8],
                    "delivery_blocked": False,
                    "chosen_at": earlier,
                }
            return None

    class _FakePool:
        def acquire(self, **_kwargs):
            class _Acq:
                async def __aenter__(self_inner):
                    return _FakeConn()

                async def __aexit__(self_inner, *_exc):
                    return False

            return _Acq()

    monkeypatch.setattr(svc, "get_pool", AsyncMock(return_value=_FakePool()))
    monkeypatch.setattr(
        svc.AccountDeletionLifecycleService,
        "active_projection_user_ids",
        AsyncMock(return_value={"u-qh"}),
    )

    # Toggling quiet_hours_enabled while tiers remain unchanged must pass renewed=False ($11)
    # so existing chosen_at is preserved and earlier email unsubscribe links remain valid.
    res = await svc.update_lifecycle_email_preference("u-qh", quiet_hours_enabled=False)
    assert res["quietHoursEnabled"] is False
    assert len(captured_args) == 1
    sql, args = captured_args[0]
    assert "WHEN $11 THEN NOW()" in sql
    assert args[10] is False
    assert args[8] == gen

    # Unsubscribe opt-out SQL must not overwrite chosen_at (so Tier 3 opt-out never blocks Tier 4 opt-out).
    import inspect

    unsub_src = inspect.getsource(svc.unsubscribe_lifecycle_reminders)
    # Only the attempt-preferences sync may touch attempt chosen_at; lifecycle opt-outs must not.
    before_attempt_sync = unsub_src.split("if has_attempt_prefs:", 1)[0]
    assert "chosen_at = NOW()" not in before_attempt_sync


def test_build_email_message_uses_lowercase_hussh_sender_and_rfc2387_inline_cids():
    rendered = render_lifecycle_reminder_email(
        subagent_key="location",
        trigger_key="location.checkin_expired",
        subject="How was your visit at Blue Bottle Coffee?",
        preheader="Rate your visit in One.",
        headline="How was Blue Bottle Coffee?",
        body="Your check-in wrapped up automatically.",
        context_label="VISIT WRAPPED UP",
        context_detail="Auto-checked out after 60m",
        cta_label="Rate Your Visit",
        cta_path="/one/location?action=ratings",
        one_origin="https://uat.one.hussh.ai",
        manage_url="https://uat.one.hussh.ai/one/profile/account#email-updates",
        unsubscribe_url="https://uat.one.hussh.ai/email/unsubscribe/lifecycle.demo",
    )
    with (
        patch.object(svc, "welcome_unsubscribe_authority", return_value=("uat", "s" * 48)),
        patch.object(
            svc.SupportEmailConfig,
            "from_env",
            return_value=SimpleNamespace(delivery_mode="live", test_to_email=None),
        ),
    ):
        msg = svc._build_email_message(
            rendered=rendered,
            to_email="owner@example.com",
            unsubscribe_url="https://uat.one.hussh.ai/email/unsubscribe/lifecycle.demo",
        )

    assert msg["From"] == "hussh One <one@hushh.ai>"
    assert msg.get_content_type() == "multipart/alternative"
    top_parts = msg.get_payload()
    assert len(top_parts) == 2
    assert top_parts[0].get_content_type() == "text/plain"
    assert top_parts[1].get_content_type() == "multipart/related"
    assert top_parts[1].get_param("type") == "text/html"

    related_parts = top_parts[1].get_payload()
    assert related_parts[0].get_content_type() == "text/html"
    image_parts = related_parts[1:]
    assert len(image_parts) == len(rendered.inline_assets)

    attached_cids = set()
    for part in image_parts:
        assert part.get_content_type() == "image/png"
        assert part.get_content_disposition() == "inline"
        cid = (part["Content-ID"] or "").strip("<>")
        assert cid
        assert part["X-Attachment-Id"] == cid
        attached_cids.add(cid)

    referenced_cids = {
        src.removeprefix("cid:")
        for src in _extract_img_srcs(rendered.html_body)
        if src.startswith("cid:")
    }
    assert attached_cids == referenced_cids
    assert len(msg.as_bytes()) < 60_000
