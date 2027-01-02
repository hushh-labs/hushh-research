"""Jhumma P0 Lane 3 replay controls: Calendar Undo (#1 + Claude Point B), Multi-RSVP (#3), Family Location (#9)."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.genai import types

from hushh_mcp.agents.calendar import invitation_advice, tools
from hushh_mcp.one_adk import location_chat_proposal as loc
from hushh_mcp.one_adk.capability_contract import DispatchState
from hushh_mcp.services import calendar_guest_notice as guest_notice
from hushh_mcp.services import calendar_proposal_options as proposal_options
from hushh_mcp.services import calendar_undo
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.agents.test_calendar_agent_tools import _signed_invitations
from tests.services.test_calendar_undo import (
    ARI,
    BINDING,
    FIVE,
    ME,
    TITLE,
    change,
    gym,
    run,
)
from tests.services.test_calendar_undo import calendar as calendar  # noqa: F401


class _ReceiptReviews:
    """Proposal store that also persists execution receipts across reload/re-reads."""

    def __init__(self):
        self.held: dict[str, dict] = {}
        self.receipts: dict[str, dict] = {}
        self.issued = 0

    async def purge(self, **_):
        return None

    async def issue(self, *, user_id, action, plan, expected_etag):
        self.issued += 1
        name = f"gcal_{self.issued:024d}"
        self.held[name] = {"action": action, "plan": plan, "expected_event_etag": expected_etag}
        return name, datetime.now(UTC) + timedelta(minutes=10)

    async def claim(self, *, user_id, proposal_id):
        return self.held.pop(proposal_id, None)

    async def finish(self, **_):
        return None

    async def finish_with_receipt(self, *, user_id, proposal_id, receipt, **_):
        self.receipts[proposal_id] = dict(receipt)

    async def executed_receipt(self, *, user_id, proposal_id):
        stored = self.receipts.get(proposal_id)
        return dict(stored) if stored is not None else None

    forget_executed = finish


# ---------------------------------------------------------------------------
# P0 #1 + Claude Point B: Strict pre-dispatch Undo only; guestless private save keeps Undo
# ---------------------------------------------------------------------------


async def test_p0_1_guest_move_confirmed_sends_one_notice_plain_done_no_undo_even_on_reload(
    calendar,
):
    calendar.proposals = _ReceiptReviews()
    gym(calendar, attendees=[ME, ARI])

    review, done = await change(
        calendar, "reschedule", event_id="gym", time_zone="Asia/Kolkata", **FIVE
    )

    assert "undoable" not in review
    assert calendar.google.writes == ["patch"]
    assert calendar.google.mailed == ["ari@example.com"]
    assert done["status"] == "confirmed"
    assert done["dispatch_state"] == "sent"
    assert done["affordances"]["allow_undo"] is False
    assert done["affordances"]["rendered_actions"] == []
    assert "undo" not in done

    # Reloading / re-executing the confirmed receipt still yields zero Undo.
    reloaded = await run(calendar, review["proposal_id"])
    assert reloaded["alreadyConfirmed"] is True
    assert "undo" not in reloaded
    assert calendar.google.writes == ["patch"]


async def test_p0_1_claude_point_b_unknown_guests_or_google_returned_guests_forbid_undo(calendar):
    orig_request = calendar._request

    # Case 1: Proposal had ZERO attendees, yet Google's PATCH response carries a guest.
    gym(calendar)

    async def google_returns_guest_on_patch(**call):
        answer = await orig_request(**call)
        if call["method"] == "PATCH" and isinstance(answer, dict):
            return {**answer, "attendees": [ME, ARI]}
        return answer

    calendar._request = google_returns_guest_on_patch
    review, done = await change(
        calendar, "reschedule", event_id="gym", time_zone="Asia/Kolkata", **FIVE
    )
    assert review["undoable"] is True
    assert "undo" not in done
    assert done["affordances"]["allow_undo"] is False

    # Case 2: Proposal had ZERO attendees, yet Google returned an event with missing organizer
    # (guests unknown).
    async def google_omits_organizer(**call):
        answer = await orig_request(**call)
        if call["method"] in {"POST", "GET"} and isinstance(answer, dict) and answer.get("id"):
            stripped = dict(answer)
            stripped.pop("organizer", None)
            return stripped
        return answer

    calendar._request = google_omits_organizer
    review2 = await calendar.propose(
        user_id="me",
        action="create",
        payload={**TITLE, "title": "Solo check", **FIVE},
        offer_undo=True,
    )
    done2 = await run(calendar, review2["proposal_id"])
    assert "undo" not in done2
    assert done2["dispatch_state"] != DispatchState.UNKNOWN.value
    assert done2["dispatch_state"] != DispatchState.SENT.value
    assert done2["affordances"]["allow_undo"] is False
    assert done2["affordances"]["primary_action_label"] != "Checking status"
    assert done2["affordances"]["primary_action_label"] is None

    # Case 3: Google returns attendeesOmitted=True on a reschedule response.
    calendar._request = orig_request
    gym(calendar)

    async def google_omits_attendees_on_patch(**call):
        answer = await orig_request(**call)
        if call["method"] == "PATCH":
            return {**answer, "attendeesOmitted": True}
        return answer

    calendar._request = google_omits_attendees_on_patch
    review3, done3 = await change(
        calendar, "reschedule", event_id="gym", time_zone="Asia/Kolkata", **FIVE
    )
    assert review3["undoable"] is True
    assert "undo" not in done3
    assert done3["dispatch_state"] != DispatchState.UNKNOWN.value
    assert done3["dispatch_state"] != DispatchState.SENT.value
    assert done3["affordances"]["allow_undo"] is False
    assert done3["affordances"]["primary_action_label"] != "Checking status"
    assert done3["affordances"]["primary_action_label"] is None


async def test_p0_1_saved_guest_event_without_email_dispatch_never_uses_unknown_or_checking_status(
    calendar,
):
    """Combined-tree contract: saved guest event with no email sent keeps allow_undo=False,
    NEVER settles as DispatchState.UNKNOWN, and NEVER produces 'Checking status'."""
    calendar.proposals = _ReceiptReviews()
    gym(calendar, attendees=[ME, ARI])

    # 1. Direct contract check across create, reschedule, and cancel when saved with guests
    # and sendUpdates="none" (dispatched_to_guests=False).
    guest_event = dict(calendar.google.events["gym"])
    for action in ("create", "reschedule", "cancel"):
        affordances, dispatch_state = calendar_undo.settled_execution_affordances(
            action=action,
            plan={"offer_undo": True, "send_updates": False},
            before=None if action == "create" else guest_event,
            after=guest_event,
            dispatched_to_guests=False,
        )
        assert affordances.allow_undo is False, action
        assert affordances.rendered_actions == (), action
        assert dispatch_state is not DispatchState.UNKNOWN, action
        assert dispatch_state is not DispatchState.SENT, action
        assert affordances.primary_action_label != "Checking status", action
        assert affordances.primary_action_label is None, action
        if hasattr(DispatchState, "NOT_ATTEMPTED"):
            assert dispatch_state is DispatchState.NOT_ATTEMPTED, action

    # 2. End-to-end quiet reschedule on a guest event (send_updates=False -> sendUpdates="none").
    quiet_review, quiet_done = await change(
        calendar,
        "reschedule",
        event_id="gym",
        time_zone="Asia/Kolkata",
        send_updates=False,
        **FIVE,
    )
    assert "undoable" not in quiet_review
    assert calendar.google.mailed == []
    assert quiet_done["status"] == "confirmed"
    assert "undo" not in quiet_done
    assert quiet_done["dispatch_state"] != DispatchState.UNKNOWN.value
    assert quiet_done["dispatch_state"] != DispatchState.SENT.value
    assert quiet_done["affordances"]["allow_undo"] is False
    assert quiet_done["affordances"]["rendered_actions"] == []
    assert quiet_done["affordances"]["primary_action_label"] != "Checking status"
    assert quiet_done["affordances"]["primary_action_label"] is None
    if hasattr(DispatchState, "NOT_ATTEMPTED"):
        assert quiet_done["dispatch_state"] == DispatchState.NOT_ATTEMPTED.value

    # Reloading the receipt preserves the exact non-UNKNOWN settled state and zero Undo.
    reloaded = await run(calendar, quiet_review["proposal_id"])
    assert reloaded["alreadyConfirmed"] is True
    assert "undo" not in reloaded
    assert reloaded["dispatch_state"] != DispatchState.UNKNOWN.value
    assert reloaded["affordances"]["allow_undo"] is False
    assert reloaded["affordances"]["primary_action_label"] != "Checking status"

    # 3. Owner-only reminder edit on a guest event also sends no email and never uses UNKNOWN.
    _, reminder_done = await change(
        calendar,
        "reschedule",
        event_id="gym",
        time_zone="Asia/Kolkata",
        add_reminder_minutes=[30],
    )
    assert calendar.google.mailed == []
    assert reminder_done["status"] == "confirmed"
    assert "undo" not in reminder_done
    assert reminder_done["dispatch_state"] != DispatchState.UNKNOWN.value
    assert reminder_done["dispatch_state"] != DispatchState.SENT.value
    assert reminder_done["affordances"]["allow_undo"] is False
    assert reminder_done["affordances"]["primary_action_label"] != "Checking status"
    assert reminder_done["affordances"]["primary_action_label"] is None


async def test_p0_1_stale_guest_reversal_proposals_rejected_before_writing(calendar):
    gym(calendar, attendees=[ME, ARI])

    # Stale reverse-create (old undo of a guest cancel)
    stale_create_plan = {
        **calendar._validate_plan(
            action="create",
            payload={**TITLE, **FIVE, "attendees": ["ari@example.com"], "send_updates": True},
        ),
        "connection_binding": list(BINDING),
        "undo_of": "gcal_old_cancel_0000000001",
    }
    stale_create_id, _ = await calendar.proposals.issue(
        user_id="me",
        action="create",
        plan=proposal_options.seal_review_plan(action="create", plan=stale_create_plan),
        expected_etag=None,
    )
    with pytest.raises(GoogleConnectionError) as create_exc:
        await run(calendar, stale_create_id)
    assert create_exc.value.status_code == 409
    assert create_exc.value.reason_code == "calendar_undo_not_allowed"

    # Stale reverse-reschedule on a live event that has guests
    stale_move_plan = {
        **calendar._validate_plan(
            action="reschedule",
            payload={"event_id": "gym", "time_zone": "Asia/Kolkata", **FIVE, "send_updates": False},
        ),
        "connection_binding": list(BINDING),
        "undo_of": "gcal_old_move_00000000002",
        "undo_state": calendar_undo._state_of(calendar.google.events["gym"]),
    }
    stale_move_id, _ = await calendar.proposals.issue(
        user_id="me",
        action="reschedule",
        plan=proposal_options.seal_review_plan(action="reschedule", plan=stale_move_plan),
        expected_etag=calendar.google.events["gym"]["etag"],
    )
    with pytest.raises(GoogleConnectionError) as move_exc:
        await run(calendar, stale_move_id)
    assert move_exc.value.status_code == 409
    assert move_exc.value.reason_code == "calendar_undo_not_allowed"
    assert calendar.google.writes == []


async def test_p0_1_guestless_private_reminder_keeps_undo_and_reverses_cleanly(calendar):
    gym(calendar)
    review, done = await change(
        calendar,
        "reschedule",
        event_id="gym",
        time_zone="Asia/Kolkata",
        add_reminder_minutes=[30],
    )
    assert review["undoable"] is True
    assert done["dispatch_state"] == "held"
    assert done["affordances"]["allow_undo"] is True
    assert done["affordances"]["rendered_actions"] == ["undo"]
    assert done["undo"]["tells_guests"] is False
    assert calendar.google.mailed == []

    undone = await run(calendar, done["undo"]["proposal_id"])
    assert undone["status"] == "confirmed"
    assert "undo" not in undone
    assert calendar.google.events["gym"]["reminders"]["overrides"] == [
        {"method": "popup", "minutes": 5}
    ]


def test_p0_1_event_guest_status_matrix():
    assert guest_notice.event_guest_status({"organizer": {"self": True}}) == "guestless"
    assert (
        guest_notice.event_guest_status({"organizer": {"self": True}, "attendees": []})
        == "guestless"
    )
    assert (
        guest_notice.event_guest_status({"organizer": {"self": True}, "attendees": [ME]})
        == "guestless"
    )
    assert (
        guest_notice.event_guest_status({"organizer": {"self": True}, "attendees": [ME, ARI]})
        == "has_guests"
    )
    assert (
        guest_notice.event_guest_status({"organizer": {"email": "boss@example.com"}})
        == "has_guests"
    )
    assert (
        guest_notice.event_guest_status(
            {"organizer": {"self": True}, "attendees": [], "attendeesOmitted": True}
        )
        == "unknown"
    )
    assert (
        guest_notice.event_guest_status({"organizer": {"self": True}, "attendees": None})
        == "unknown"
    )
    assert guest_notice.event_guest_status({"id": "e1", "status": "confirmed"}) == "unknown"
    assert guest_notice.event_guest_status(None) == "unknown"


# ---------------------------------------------------------------------------
# P0 #3: Multi-RSVP never pre-selects unasked opposite replies
# ---------------------------------------------------------------------------


def test_p0_3_accept_just_the_second_invitation_with_conflicting_advice(monkeypatch):
    from tests.agents.test_calendar_agent_tools import _Calendar, _context, _full_invitation

    async def conflicting_advice(*_args, **_kwargs):
        return {
            "suggestions": [
                {
                    "ordinal": 1,
                    "decision": "declined",
                    "reason": "Conflicts with core standup.",
                    "scope": "series",
                    "asked_quote": "",
                },
                {
                    "ordinal": 2,
                    "decision": "accepted",
                    "reason": "Open slot.",
                    "scope": "series",
                    "asked_quote": "Accept just the second invitation",
                },
                {
                    "ordinal": 3,
                    "decision": "declined",
                    "reason": "Optional sync.",
                    "scope": "instance",
                    "asked_quote": "",
                },
            ]
        }

    calendar_mock = _Calendar()

    async def invitations(**_):
        return {
            "events": [
                {
                    **_full_invitation(i),
                    "title": title,
                    "review_ref": f"{i}" * 64,
                    "review_revision": "b" * 64,
                    "series_available": True,
                }
                for i, title in enumerate(("Daily Standup", "Budget Review", "Optional Sync"), 1)
            ],
            "account_email": "owner@example.com",
            "pending_count": 3,
            "complete": True,
            "start_at": "2030-10-14T00:00:00Z",
            "end_at": "2030-10-15T00:00:00Z",
        }

    calendar_mock.invitations = invitations
    monkeypatch.setattr(tools, "get_google_calendar_service", lambda: calendar_mock)
    monkeypatch.setattr(invitation_advice, "run_single_turn", conflicting_advice)
    monkeypatch.setattr(invitation_advice, "build_single_turn_agent", lambda *_, **__: None)

    context = _context()
    context.state["hussh:conversation_id"] = "same-conversation"
    context.invocation_id = "turn-p0-3"
    context._invocation_context = SimpleNamespace(
        agent=SimpleNamespace(canonical_model_async=AsyncMock())
    )
    context.user_content = types.Content(
        role="user", parts=[types.Part(text="Accept just the second invitation")]
    )

    result = asyncio.run(tools.calendar_invitations(context))
    review = context.state["hussh:pending_directive:calendar_invitations"]["payload"]["review"]

    # Strictly 1 ref selected (the 2nd invitation), defaulting to "instance" (never series).
    assert review["asked"] == ["2" * 64]
    assert result["replies_on_card"] == 1
    by_ref = {row["ref"]: row for row in review["rows"]}

    assert by_ref["2" * 64]["decision"] == "accepted"
    assert by_ref["2" * 64]["scope"] == "instance"

    # Invitations 1 and 3 MUST NOT have pre-selected decision or scope; advice stays advisory.
    for unasked_ref, expected_advisory in (("1" * 64, "declined"), ("3" * 64, "declined")):
        assert "decision" not in by_ref[unasked_ref]
        assert "scope" not in by_ref[unasked_ref]
        assert by_ref[unasked_ref]["suggested_decision"] == expected_advisory


def test_p0_3_duplicate_ambiguous_asked_quote_selects_nothing(monkeypatch):
    async def ambiguous_advice(*_args, **_kwargs):
        return {
            "suggestions": [
                {
                    "ordinal": 1,
                    "decision": "accepted",
                    "reason": "Fits.",
                    "scope": "instance",
                    "asked_quote": "accept it",
                },
                {
                    "ordinal": 2,
                    "decision": "declined",
                    "reason": "Clash.",
                    "scope": "instance",
                    "asked_quote": "accept it",
                },
            ]
        }

    monkeypatch.setattr(invitation_advice, "run_single_turn", ambiguous_advice)
    monkeypatch.setattr(invitation_advice, "build_single_turn_agent", lambda *_, **__: None)

    context = _signed_invitations(monkeypatch, "Sync A", "Sync B", listed=False)
    context.invocation_id = "turn-ambiguous"
    context._invocation_context = SimpleNamespace(
        agent=SimpleNamespace(canonical_model_async=AsyncMock())
    )
    context.user_content = types.Content(role="user", parts=[types.Part(text="Please accept it")])

    result = asyncio.run(tools.calendar_invitations(context))
    review = context.state["hussh:pending_directive:calendar_invitations"]["payload"]["review"]
    assert "asked" not in review
    assert "replies_on_card" not in result
    assert all("decision" not in row for row in review["rows"])


# ---------------------------------------------------------------------------
# P0 #9: "Share with family" stays private; public link ONLY when explicitly requested
# ---------------------------------------------------------------------------


def test_p0_9_share_with_family_stays_private_and_blocks_implicit_public_link():
    ctx = SimpleNamespace(state={loc.STATE_LOCATION_CHAT_CONVERSATION: True})

    family = loc.propose_location_action(
        action="share_live",
        circles=["Family"],
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert family["status"] == loc.PROPOSAL_READY
    assert family["action"] == "share_live"
    assert family["circles"] == ["Family"]
    assert family["affordances"]["allow_public_link"] is False
    assert "explicitPublicLinkRequested" not in family
    assert loc.location_chat_proposal_from_result(family) is not None

    # share_options also never authorizes a public link.
    options = loc.propose_location_action(
        action="share_options",
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert options["status"] == loc.PROPOSAL_READY
    assert options["affordances"]["allow_public_link"] is False

    # Fresh turn: share_public with explicit_public_link_requested omitted MUST fail closed.
    fresh_ctx = SimpleNamespace(state={loc.STATE_LOCATION_CHAT_CONVERSATION: True})
    omitted_plain = loc.propose_location_action(
        action="share_public",
        duration_hours=1.0,
        terms_check="as_requested",
        tool_context=fresh_ctx,
    )
    assert omitted_plain["status"] == "invalid_proposal"

    # Non-conversational / bare call with explicit_public_link_requested omitted ALSO fails closed.
    omitted_bare = loc.propose_location_action(
        action="share_public",
        duration_hours=1.0,
    )
    assert omitted_bare["status"] == "invalid_proposal"

    # Fresh turn: share_public with intended_audience="Family" and flag omitted MUST fail closed.
    omitted_family = loc.propose_location_action(
        action="share_public",
        intended_audience="Family",
        duration_hours=1.0,
        terms_check="as_requested",
        tool_context=SimpleNamespace(state={loc.STATE_LOCATION_CHAT_CONVERSATION: True}),
    )
    assert omitted_family["status"] == "invalid_proposal"

    # Continuing from a private Family share card cannot silently escalate to share_public.
    ctx.state[loc.STATE_LOCATION_CHAT_CONTINUATION] = {
        "step": "audience",
        "action": "share_live",
        "people": [],
        "circles": ["Family"],
    }
    implicit_escalation = loc.propose_location_action(
        action="share_public",
        duration_hours=1.0,
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert implicit_escalation["status"] == "invalid_proposal"

    # Explicit denial always fails closed.
    denied = loc.propose_location_action(
        action="share_public",
        duration_hours=1.0,
        explicit_public_link_requested=False,
        terms_check="as_requested",
        tool_context=SimpleNamespace(state={loc.STATE_LOCATION_CHAT_CONVERSATION: True}),
    )
    assert denied["status"] == "invalid_proposal"

    # Separate explicit request for a public link by name is admitted with explicit tap confirmation.
    explicit_public = loc.propose_location_action(
        action="share_public",
        duration_hours=1.0,
        explicit_public_link_requested=True,
        terms_check="as_requested",
        tool_context=SimpleNamespace(state={loc.STATE_LOCATION_CHAT_CONVERSATION: True}),
    )
    assert explicit_public["status"] == loc.PROPOSAL_READY
    assert explicit_public["action"] == "share_public"
    assert explicit_public["explicitPublicLinkRequested"] is True
    assert explicit_public["affordances"]["allow_public_link"] is True
    assert explicit_public["affordances"]["requires_explicit_tap"] is True
    assert explicit_public["affordances"]["rendered_actions"] == ["create_public_link"]
    assert loc.location_chat_proposal_from_result(explicit_public) is not None


@pytest.mark.parametrize("plan", [None, {"unavailable": True, "steps": []}])
def test_public_link_without_a_reader_still_requires_explicit_request_and_tap(monkeypatch, plan):
    from hushh_mcp.one_adk import turn_dispatch

    monkeypatch.setattr(turn_dispatch, "current_plan", lambda _ctx: plan)

    def propose(**kwargs):
        return loc.propose_location_action(
            action="share_public",
            duration_hours=1.0,
            terms_check="as_requested",
            tool_context=SimpleNamespace(
                invocation_id="turn", state={loc.STATE_LOCATION_CHAT_CONVERSATION: True}
            ),
            **kwargs,
        )

    assert propose(intended_audience="Family")["status"] == "invalid_proposal"
    assert propose(explicit_public_link_requested=False)["status"] == "invalid_proposal"
    explicit = propose(explicit_public_link_requested=True)
    assert explicit["action"] == "share_public"
    assert explicit["explicitPublicLinkRequested"] is True
    assert explicit["affordances"]["requires_explicit_tap"] is True
    assert explicit["affordances"]["rendered_actions"] == ["create_public_link"]
    assert not explicit.get("autoExecute")


async def test_p0_9_voice_propose_location_action_share_public_fails_closed_without_explicit_flag():
    from hushh_mcp.one_voice.tools.base import EntityContext, ScreenContext, ToolContext
    from hushh_mcp.one_voice.tools.executor import ToolExecutor

    ctx = ToolContext(
        user_id="owner",
        conversation_id="c" * 36,
        entities=EntityContext(),
        screen=ScreenContext(),
        vault_owner_token="vault-token",  # noqa: S106 - test fixture, not a secret
    )
    ctx.services[loc.VOICE_LOCATION_CHAT_FEATURE] = True
    executor = ToolExecutor()

    omitted = await executor.call(
        ctx, "propose_location_action", {"action": "share_public", "durationHours": 1.0}
    )
    assert omitted.result.reason_code == "explicit_public_link_required"

    omitted_family = await executor.call(
        ctx,
        "propose_location_action",
        {"action": "share_public", "intendedAudience": "Family", "durationHours": 1.0},
    )
    assert omitted_family.result.reason_code == "explicit_public_link_required"

    explicit = await executor.call(
        ctx,
        "propose_location_action",
        {
            "action": "share_public",
            "durationHours": 1.0,
            "explicitPublicLinkRequested": True,
        },
    )
    proposal = explicit.result.public()["proposal"]
    assert proposal["action"] == "share_public"
    assert proposal["explicitPublicLinkRequested"] is True
    assert proposal["affordances"]["allow_public_link"] is True


def test_p0_9_skill_and_instructions_forbid_implicit_public_link_fallback():
    skill_path = (
        Path(__file__).resolve().parents[1]
        / "hushh_mcp"
        / "agents"
        / "one"
        / "skills"
        / "location-and-safety"
        / "SKILL.md"
    )
    skill_text = skill_path.read_text(encoding="utf-8")
    assert "use `share_public` for strangers" not in skill_text
    assert "explicit_public_link_requested=True" in skill_text
    assert "circles=['Family']" in skill_text
    assert "Connections / Circle / Public link" not in loc.LOCATION_CHAT_TYPED_INSTRUCTION
    assert "explicit_public_link_requested=True" in loc.LOCATION_CHAT_TYPED_INSTRUCTION
    assert "explicit_public_link_requested=True" in loc.LOCATION_CHAT_INSTRUCTION
