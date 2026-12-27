"""Regression tests for live UAT 3:14 AM context-continuity, mail brief, and location follow-up UX fixes."""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event
from google.genai import types as genai_types

from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.follow_up_suggestions import synthesize_location_follow_ups
from hushh_mcp.one_adk.native_chat_output import _mail_brief_surface
from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.services.email_mail_brief import _without_addresses, mail_analysis_outcome
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

_SKILLS_ROOT = Path(__file__).resolve().parents[1] / "hushh_mcp" / "agents" / "one" / "skills"


def test_context_continuity_priority_ordering_present_in_one_instruction_and_skills() -> None:
    root_instruction = str(agent_tree._ONE_MANIFEST.system_instruction)
    gmail_skill = (_SKILLS_ROOT / "gmail-correspondence" / "SKILL.md").read_text(encoding="utf-8")
    consent_skill = (_SKILLS_ROOT / "consent-and-connections" / "SKILL.md").read_text(
        encoding="utf-8"
    )

    for text in (root_instruction, gmail_skill, consent_skill):
        assert "\u2014" not in text
        assert "\u2013" not in text

    assert "what is pending on me" in root_instruction
    assert "prior-turn domain first" in root_instruction
    assert "connections, open tasks, and location" in root_instruction
    assert "what is pending on me" in gmail_skill
    assert "pending mail replies and follow-ups first" in gmail_skill
    assert "prior-turn domain first" in consent_skill


def test_location_follow_ups_never_show_stop_sharing_when_zero_active_shares() -> None:
    chips_meta = synthesize_location_follow_ups(
        ["get_my_location_live_summary"],
        answer_text="Location: All clear.",
        location_meta={"all_clear": True, "has_active_outgoing_shares": False},
    )
    assert "Stop sharing my location" not in chips_meta

    chips_text_fallback = synthesize_location_follow_ups(
        ["get_my_location_live_summary"],
        answer_text="Location: All clear. No active location shares right now.",
    )
    assert "Stop sharing my location" not in chips_text_fallback

    chips_active = synthesize_location_follow_ups(
        ["get_my_location_live_summary"],
        answer_text="You are currently sharing your live location with Ankit for 30 minutes.",
        location_meta={"all_clear": False, "has_active_outgoing_shares": True},
    )
    assert chips_active == ["Share my location", "Check my location circles"]
    assert all("stop" not in c.lower() and "revoke" not in c.lower() for c in chips_active)


def test_location_follow_ups_suppressed_on_holistic_multi_domain_turn() -> None:
    chips = synthesize_location_follow_ups(
        ["get_my_location_live_summary"],
        answer_text="Connections: 2 pending. Open tasks: 1. Location: All clear.",
        location_meta={"all_clear": True, "has_active_outgoing_shares": False},
        multi_domain_turn=True,
    )
    assert chips == []


@pytest.mark.asyncio
async def test_native_chat_frames_suppresses_location_chips_on_holistic_pending_turn() -> None:
    async def holistic_pending_source():
        yield Event(
            id="r1",
            invocation_id="inv-pending",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c1",
                            name="list_pending_information_requests",
                            response={"status": "ok", "items": []},
                        )
                    ),
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c2",
                            name="list_tasks",
                            response={"status": "ok", "tasks": [{"title": "Review Q4 deck"}]},
                        )
                    ),
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c3",
                            name="get_my_location_live_summary",
                            response={
                                "status": "ok",
                                "allClear": True,
                                "activePrivateShares": [],
                                "activeCheckInShares": [],
                                "activeSaveMySoulAlerts": [],
                                "activePublicLinks": {"activeCount": 0, "links": []},
                                "activeNearbyCheckIn": None,
                                "pendingIncomingRequests": [],
                                "pendingOutgoingRequests": [],
                            },
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a1",
            invocation_id="inv-pending",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[
                    genai_types.Part(
                        text=(
                            "Pending on you: 1 open task (Review Q4 deck). "
                            "Connections: no pending requests. Location: All clear."
                        )
                    )
                ],
            ),
        )

    frames = [
        frame
        async for frame in native_chat_frames(
            holistic_pending_source,
            owner_id="owner-1",
            conversation_id="conv-pending",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="holistic-pending-test",
            announce_start=True,
            location_chat_review=True,
        )
    ]
    joined = b"".join(frames)
    assert b"Share my location" not in joined
    assert b"Stop sharing my location" not in joined


@pytest.mark.asyncio
async def test_native_chat_frames_all_clear_location_summary_omits_stop_sharing() -> None:
    async def pure_location_all_clear_source():
        yield Event(
            id="r1",
            invocation_id="inv-loc",
            author="one",
            content=genai_types.Content(
                role="user",
                parts=[
                    genai_types.Part(
                        function_response=genai_types.FunctionResponse(
                            id="c1",
                            name="get_my_location_live_summary",
                            response={
                                "status": "ok",
                                "allClear": True,
                                "activePrivateShares": [],
                                "activeCheckInShares": [],
                                "activeSaveMySoulAlerts": [],
                                "activePublicLinks": {"activeCount": 0, "links": []},
                                "activeNearbyCheckIn": None,
                                "pendingIncomingRequests": [],
                                "pendingOutgoingRequests": [],
                            },
                        )
                    ),
                ],
            ),
        )
        yield Event(
            id="a1",
            invocation_id="inv-loc",
            author="one",
            content=genai_types.Content(
                role="model",
                parts=[genai_types.Part(text="Location: All clear. No shares are active.")],
            ),
        )

    frames = [
        frame
        async for frame in native_chat_frames(
            pure_location_all_clear_source,
            owner_id="owner-1",
            conversation_id="conv-loc",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="loc-all-clear-test",
            announce_start=True,
            location_chat_review=True,
        )
    ]
    joined = b"".join(frames)
    assert b"Stop sharing my location" not in joined
    assert b"Check my location circles" in joined


def test_mail_brief_strips_calendar_organizer_addresses_cleanly_and_matches_open_row_count() -> (
    None
):
    checked_at = datetime(2026, 12, 22, 11, 14, tzinfo=timezone.utc)
    rows = [
        {
            "source_ref": "mail:1",
            "sender": "Sharu Khan",
            "subject": (
                "Accepted: Hussh Growth Sync @ Tue Dec 22, 2026 11pm - 11:30pm (IST) "
                "(kushal@hushh.ai)"
            ),
            "received_at": "2026-12-22T06:00:00+00:00",
            "unread": True,
        },
        {
            "source_ref": "mail:2",
            "sender": "Google Search Console Team",
            "subject": "New Datasets structured data issues detected for hussh.si",
            "received_at": "2026-12-21T18:00:00+00:00",
            "unread": True,
        },
        {
            "source_ref": "mail:3",
            "sender": "Google Search Console Team",
            "subject": "New reasons prevent pages from being indexed on hussh.si",
            "received_at": "2026-12-20T12:00:00+00:00",
            "unread": True,
        },
        {
            "source_ref": "mail:4",
            "sender": "Sharu Khan",
            "subject": (
                "Accepted: Hussh Growth Sync @ Mon Dec 21, 2026 11pm - 11:30pm (IST) "
                "(kushal@hushh.ai)"
            ),
            "received_at": "2026-12-21T08:00:00+00:00",
            "unread": False,
        },
        *[
            {
                "source_ref": f"mail:{idx}",
                "sender": "Newsletter",
                "subject": f"Routine update {idx}",
                "received_at": "2026-12-16T08:00:00+00:00",
                "unread": False,
            }
            for idx in range(5, 26)
        ],
    ]
    findings = [
        {
            "category": "meetings",
            "source_ref": "mail:1",
            "update_refs": [],
            "detail": (
                "Hussh Growth Sync on Tue Dec 22, 2026 from 11:00pm to 11:30pm IST "
                "(kushal@hushh.ai organizer). Sharu Khan accepted the invitation."
            ),
            "state": "active",
            "impact": "normal",
            "actor": "owner",
            "event_at": "2026-12-22T17:30:00+00:00",
        },
        {
            "category": "action_items",
            "source_ref": "mail:2",
            "update_refs": [],
            "detail": "Review structured data issues reported by Search Console.",
            "state": "active",
            "impact": "normal",
            "actor": "owner",
        },
        {
            "category": "action_items",
            "source_ref": "mail:3",
            "update_refs": [],
            "detail": "Inspect indexing errors reported by Search Console.",
            "state": "active",
            "impact": "normal",
            "actor": "owner",
        },
        {
            "category": "meetings",
            "source_ref": "mail:4",
            "update_refs": [],
            "detail": (
                "Hussh Growth Sync on Mon Dec 21, 2026 from 11:00pm to 11:30pm IST "
                "(organizer: kushal@hushh.ai). Sharu Khan accepted the invitation."
            ),
            "state": "completed",
            "impact": "routine",
            "actor": "owner",
            "event_at": "2026-12-21T17:30:00+00:00",
        },
    ]

    outcome = mail_analysis_outcome(
        rows=rows,
        analyzed=25,
        findings=findings,
        failed=[],
        requested=["action_items", "meetings"],
        reader_coverage={},
        plan_source="planner",
        checked_at=checked_at,
        checked_query="after:2026/12/15",
    )

    first_line = outcome.text.splitlines()[0]
    assert first_line == (
        "3 items need your attention across 25 emails (since Dec 15, 2026). "
        "1 other item is already handled."
    )

    first_item = outcome.brief["items"][0]
    assert (
        first_item["subject"]
        == "Accepted: Hussh Growth Sync @ Tue Dec 22, 2026 11pm - 11:30pm (IST)"
    )
    assert first_item["detail"] == (
        "Hussh Growth Sync on Tue Dec 22, 2026 from 11:00pm to 11:30pm IST. "
        "Sharu Khan accepted the invitation."
    )
    assert "an email address" not in outcome.text
    assert "organizer)" not in outcome.text
    assert "kushal@hushh.ai" not in outcome.text
    assert "kushal@hushh.ai" not in str(outcome.brief)

    surface = _mail_brief_surface(
        {
            "status": "ok",
            "is_complete": True,
            "structured": {
                "connector": "mail",
                "status": "ok",
                "sources": [
                    {"source_ref": f"mail:{idx}", "label": "Mail", "kind": "message"}
                    for idx in range(1, 5)
                ],
            },
            "mail_brief": outcome.brief,
        }
    )
    assert surface is not None
    card = surface["createSurface"]["components"][0]
    table = surface["createSurface"]["components"][1]
    assert card["subtitle"] == "3 items need attention · 1 already handled"
    assert len(table["rows"]) == 3
    rendered = str(surface)
    assert "an email address" not in rendered
    assert "organizer)" not in rendered
    assert "kushal@hushh.ai" not in rendered


def test_without_addresses_replaces_a_whole_address_with_an_apostrophe() -> None:
    for text, expected in (
        ("Reply to jane.o'neil@example.com today", "Reply to an email address today"),
        ("Reply to 'jane@example.com' today", "Reply to 'an email address' today"),
        ("Reply to 'jane.o'neil@example.com' today", "Reply to 'an email address' today"),
        ("Sync (jane.o'neil@example.com - organizer)", "Sync"),
        ("Don't email bob@example.com", "Don't email an email address"),
    ):
        assert _without_addresses(text, 200) == expected


def test_without_addresses_safety_net_redacts_quoted_and_leading_at_edge_forms() -> None:
    quoted = _without_addresses('Reply to "Jane"@example.com about Q4', 200)
    assert quoted == "Reply to an email address about Q4"
    assert "@" not in quoted
    assert "example.com" not in quoted

    leading_at = _without_addresses("Forward notice from @name@host.com today", 200)
    assert leading_at == "Forward notice from an email address today"
    assert "@" not in leading_at
    assert "host.com" not in leading_at

    # Calendar separator and clean parenthesized organizer stripping stay intact.
    calendar_subject = _without_addresses(
        "Accepted: Hussh Sync @ Tue Dec 22, 2026 11pm (kushal@hushh.ai)",
        200,
    )
    assert calendar_subject == "Accepted: Hussh Sync @ Tue Dec 22, 2026 11pm"
