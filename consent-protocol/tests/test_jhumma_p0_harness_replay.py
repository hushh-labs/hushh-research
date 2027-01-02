# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""End-to-end Jhumma P0 Lane 1 (Harness) replay regression suite for 27.1.1.

Verifies deterministic before/after contracts with zero English keyword shims:
- Claude Point A: DispatchState.NOT_ATTEMPTED vs DispatchState.UNKNOWN timeout fail-closed.
- P0 #2: Compound Move + Message prerequisite gate in _before_one_tool / _after_one_tool.
- P0 #5 & #8: Stale Review address clearing, explicit people_scope lift, teammate task bridge.
- P0 #6: "Yes, invite Sharu Khan" KeyError fix, graceful recovery, HeldTask + guest_clarification durability.
- P0 #10: Card-grounded reply reconciliation, zero duplicate Next Steps / competing chips, Layer 1/3 alignment.
"""

from __future__ import annotations

import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from google.adk.events import Event, EventActions
from google.adk.models.llm_response import LlmResponse
from google.adk.tools import FunctionTool
from google.genai import types

from hushh_mcp.agents.calendar import guest_clarification
from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.one_adk import (
    action_tools,
    address_review,
    agent_tree,
    chat_task_state,
    closing_line,
    core_files_tools,
    native_chat_output,
    pending_email_draft,
    person_history,
    person_lookup,
    prompt_kernel,
    reply_card_reconciler,
)
from hushh_mcp.one_adk.capability_contract import (
    CardAffordances,
    DispatchState,
    SettledExecutionState,
    resolve_card_affordances,
    resolve_tool_capability,
)
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from tests.agents.test_calendar_guest_review import Chat


def _typed_state(**extra):
    return {
        "hussh:user_id": "owner-jhumma",
        "hussh:conversation_id": "conv-jhumma",
        "hussh:timezone": "America/Los_Angeles",
        STATE_EXECUTION_SURFACE: "typed_chat",
        **extra,
    }


# ---------------------------------------------------------------------------
# Claude Point A: DispatchState.NOT_ATTEMPTED vs DispatchState.UNKNOWN
# ---------------------------------------------------------------------------


def test_claude_point_a_timed_out_dispatch_never_offers_send_or_undo() -> None:
    """Timed-out email/calendar dispatch (UNKNOWN) must block BOTH Send and Undo."""
    assert SettledExecutionState().dispatch_state is DispatchState.NOT_ATTEMPTED

    mail_cap = resolve_tool_capability("open_gmail_email_draft")
    staged = resolve_card_affordances(
        mail_cap,
        SettledExecutionState(
            dispatch_state=DispatchState.NOT_ATTEMPTED,
            executed=False,
            supports_draft_save=True,
            resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
        ),
    )
    assert staged.allow_send is True
    assert staged.allow_undo is False
    assert staged.rendered_actions == ("send", "save_draft")
    assert staged.status_message is None

    # Dispatch was attempted and timed out (no answer from provider) -> fail closed on BOTH!
    for executed in (False, True):
        timed_out = resolve_card_affordances(
            mail_cap,
            SettledExecutionState(
                dispatch_state=DispatchState.UNKNOWN,
                executed=executed,
                supports_draft_save=True,
                resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
            ),
        )
        assert timed_out.allow_send is False
        assert timed_out.allow_undo is False
        assert timed_out.rendered_actions == ()
        assert timed_out.primary_action_label == "Checking status"
        assert timed_out.status_message == "Checking status"

    # HELD permits Undo; SENT forbids both Send and Undo.
    held = resolve_card_affordances(
        mail_cap,
        SettledExecutionState(
            dispatch_state=DispatchState.HELD,
            executed=True,
            resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
        ),
    )
    assert (
        held.allow_undo is True and held.allow_send is False and held.rendered_actions == ("undo",)
    )

    sent = resolve_card_affordances(
        mail_cap,
        SettledExecutionState(
            dispatch_state=DispatchState.SENT,
            executed=True,
            resolved_clarifications=frozenset({"recipient", "subject_or_body"}),
        ),
    )
    assert sent.allow_undo is False and sent.allow_send is False and sent.rendered_actions == ()


# ---------------------------------------------------------------------------
# P0 #2: Compound Move + Message Prerequisite Gate
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_2_compound_move_and_message_blocks_premature_announcement_draft(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Move + Message gate holds same-turn AND cross-turn for overlapping recipients, allows disjoint, and clears via real settlement."""
    chat = Chat(
        monkeypatch,
        rows=[
            {"displayName": "Maya Patel", "email": "maya@example.com", "publicPersonRef": "maya"},
            {
                "displayName": "Plumber Joe",
                "email": "plumber@fixit.example",
                "publicPersonRef": "p",
            },
        ],
    )
    state = chat.state

    # Step 1: Real Calendar proposal staged on Turn 1 -> sets hussh:pending_calendar_proposal + HeldTask.pending_prerequisite.
    turn1 = chat.context("Move Maya's sync to 4 PM and email Maya")
    proposal_id = "gcal_move_3pm_to_4pm"
    state[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
        "proposal_id": proposal_id,
        "account_id": "default",
        "action": "reschedule",
        "conversation_id": state["hussh:conversation_id"],
        "invocation_id": turn1.invocation_id,
    }
    reschedule_tool = SimpleNamespace(name="propose_calendar_reschedule")
    reschedule_args = {
        "event_id": "evt-sync-3pm",
        "title": "Sync with Maya",
        "start_at": "2099-11-06T16:00:00Z",
        "end_at": "2099-11-06T16:30:00Z",
        "attendee_names": ["Maya"],
    }
    # Real _propose shape: confirmation_required, no synthetic executed field!
    reschedule_response = {
        "status": "confirmation_required",
        "proposal_id": proposal_id,
        "plan": {
            "event_id": "evt-sync-3pm",
            "title": "Sync with Maya",
            "account_id": "default",
            "current_event": {
                "title": "Sync with Maya",
                "attendees": [{"displayName": "Maya Patel", "email": "maya@example.com"}],
            },
        },
        "directive": {
            "kind": "action",
            "delegateAgentId": "agent_calendar",
            "payload": {
                "type": "calendar.execute_proposal",
                "proposalId": proposal_id,
                "eventId": "evt-sync-3pm",
                "title": "Sync with Maya",
                "attendees": ["maya@example.com"],
            },
        },
    }
    agent_tree._after_one_tool(reschedule_tool, reschedule_args, turn1, reschedule_response)

    task = chat_task_state.get_held_task(state.get)
    assert task is not None
    assert task.connector == "calendar"
    assert task.pending_prerequisite["tool"] == "propose_calendar_reschedule"
    assert task.pending_prerequisite["proposal_id"] == proposal_id
    assert task.pending_prerequisite["executed"] is False
    assert "Maya" in task.pending_prerequisite["people"]
    assert "maya@example.com" not in json.dumps(task.model_dump())

    email_tool = FunctionTool(agent_tree.open_gmail_email_draft)
    # Step 2: Same-turn disjoint-recipient emails (plumber!) are ALLOWED while Maya's move card waits.
    plumber_draft_args = {
        "request": "Email the plumber about the kitchen sink",
        "recipient_names": "the plumber",
        "to": "plumber@fixit.example",
        "subject": "Kitchen sink leak",
        "body": "Hi, can you come look at our kitchen sink Thursday?",
    }
    assert agent_tree._before_one_tool(email_tool, plumber_draft_args, turn1) is None
    # Completing the unrelated plumber draft must NOT overwrite Maya's unsettled prerequisite.
    agent_tree._after_one_tool(
        email_tool,
        plumber_draft_args,
        turn1,
        {"status": "draft_opened", "envelope": {"to": "plumber@fixit.example"}},
    )
    assert (
        chat_task_state.get_held_task(state.get).pending_prerequisite["proposal_id"] == proposal_id
    )

    # Step 3: Same-turn email/DM to Maya (by name OR raw email) is BLOCKED!
    email_maya_args = {
        "request": "Email Maya that our sync moved to 4 PM",
        "recipient_names": "Maya",
        "subject": "Moved our sync to 4 PM",
        "body": "Hey Maya, I moved our 3 PM sync to 4 PM.",
    }
    blocked_email = agent_tree._before_one_tool(email_tool, email_maya_args, turn1)
    assert blocked_email is not None
    assert blocked_email["status"] == "prerequisite_pending"
    assert blocked_email["reason_code"] == "prerequisite_confirmation_required"
    assert blocked_email["pending_prerequisite"]["proposal_id"] == proposal_id
    assert blocked_email["deferred_followup"]["tool"] == "open_gmail_email_draft"
    assert blocked_email["deferred_followup"]["connector"] == "gmail"

    blocked_by_email_addr = agent_tree._before_one_tool(
        email_tool,
        {"to": "maya@example.com", "subject": "Quick note", "body": "See you at 4."},
        turn1,
    )
    assert blocked_by_email_addr is not None
    assert blocked_by_email_addr["status"] == "prerequisite_pending"

    blocked_dm = agent_tree._before_one_tool(
        SimpleNamespace(name="propose_send_message"),
        {"recipient_names": "Maya", "text": "Moved to 4 PM"},
        turn1,
    )
    assert blocked_dm is not None
    assert blocked_dm["status"] == "prerequisite_pending"

    # Same-turn read-only tools are still permitted by the prerequisite gate.
    assert agent_tree._before_one_tool(SimpleNamespace(name="calendar_events"), {}, turn1) is None

    prompt_block = chat_task_state.chat_task_instruction(state.get)
    assert "active_task" in prompt_block
    assert "pending_prerequisite" in prompt_block
    assert "deferred_followup" in prompt_block
    assert "maya@example.com" not in prompt_block
    assert "address_digests" not in prompt_block

    # Step 4 (SHOULD FIX a): On Turn 2 while move proposal is STILL pending in the real store,
    # pre-turn withdraw_rejected_review keeps pending_prerequisite active AND gate STILL blocks Maya!
    chat.card_status = "pending"
    turn2 = chat.context("Go ahead and email Maya about the move")
    await calendar_tools.withdraw_rejected_review(turn2)
    still_waiting = chat_task_state.get_held_task(state.get)
    assert still_waiting is not None
    assert still_waiting.pending_prerequisite["proposal_id"] == proposal_id

    blocked_turn2 = agent_tree._before_one_tool(email_tool, email_maya_args, turn2)
    assert blocked_turn2 is not None
    assert blocked_turn2["status"] == "prerequisite_pending"
    # Plumber email is STILL allowed on Turn 2 while Maya's card waits!
    assert agent_tree._before_one_tool(email_tool, plumber_draft_args, turn2) is None

    # Step 5 (SHOULD FIX c): Unrelated Calendar read/tool returning "completed" or a different
    # proposal_id returning "confirmed" NEVER clears Maya's waiting Calendar HeldTask!
    agent_tree._after_one_tool(
        SimpleNamespace(name="calendar_events"),
        {"days": 1},
        turn2,
        {"status": "completed", "events": []},
    )
    agent_tree._after_one_tool(
        SimpleNamespace(name="confirm_prepared_calendar_proposal"),
        {"proposal_id": "gcal_unrelated_999"},
        turn2,
        {"status": "confirmed", "already_confirmed": True, "proposal_id": "gcal_unrelated_999"},
    )
    assert (
        chat_task_state.get_held_task(state.get).pending_prerequisite["proposal_id"] == proposal_id
    )

    # Step 6 (MUST FIX 3): Owner taps Confirm outside chat (POST /api/one/calendar/proposals/execute
    # transitions store to "executed"). Next turn's real withdraw_rejected_review -> _forget_settled_review
    # immediately clears pending_prerequisite and promotes deferred_followup!
    chat.card_status = "executed"
    turn3 = chat.context("Now draft the email to Maya")
    await calendar_tools.withdraw_rejected_review(turn3)
    after_settle = chat_task_state.get_held_task(state.get)
    assert after_settle is not None
    assert after_settle.pending_prerequisite == {}
    assert after_settle.deferred_followup["tool"] == "open_gmail_email_draft"
    assert state.get(calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL) is None

    # Maya's email draft is NOW immediately allowed!
    assert agent_tree._before_one_tool(email_tool, email_maya_args, turn3) is None
    # Opening Maya's draft clears deferred_followup cleanly with zero lingering prerequisite.
    agent_tree._after_one_tool(
        email_tool,
        email_maya_args,
        turn3,
        {"status": "draft_opened", "envelope": {"to": "maya@example.com"}},
    )
    after_draft = chat_task_state.get_held_task(state.get)
    assert after_draft is not None
    assert after_draft.pending_prerequisite == {}
    assert after_draft.deferred_followup == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("terminal_status", ["cancelled", "expired"])
async def test_must_fix_3_real_settlement_clears_prerequisite_on_cancel_and_expiry(
    monkeypatch: pytest.MonkeyPatch, terminal_status: str
) -> None:
    """When owner cancels or lets the Calendar card expire, _forget_settled_review clears task & follow-up."""
    chat = Chat(monkeypatch)
    state = chat.state
    turn1 = chat.context("Move Maya's sync and email Maya")
    proposal_id = f"gcal_{terminal_status}_123456"
    state[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
        "proposal_id": proposal_id,
        "account_id": "default",
        "action": "reschedule",
        "conversation_id": state["hussh:conversation_id"],
        "invocation_id": turn1.invocation_id,
    }
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-1", "title": "Sync with Maya", "attendee_names": ["Maya"]},
        turn1,
        {"status": "confirmation_required", "proposal_id": proposal_id},
    )
    # Block dependent email to Maya -> attaches deferred_followup.
    blocked = agent_tree._before_one_tool(
        SimpleNamespace(name="open_gmail_email_draft"),
        {"recipient_names": "Maya", "subject": "Moved sync", "body": "Moved to 4 PM."},
        turn1,
    )
    assert blocked is not None and blocked["status"] == "prerequisite_pending"

    # Card settles as cancelled/expired outside chat -> real pre-turn withdraw_rejected_review clears everything.
    chat.card_status = terminal_status
    turn2 = chat.context("What's next?")
    await calendar_tools.withdraw_rejected_review(turn2)
    assert chat_task_state.get_held_task(state.get) is None
    assert state.get(calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL) is None


@pytest.mark.asyncio
async def test_must_fix_3_real_confirm_tool_shape_and_unmonitored_proposals_never_linger() -> None:
    """Real confirm_prepared_calendar_proposal shape (status='confirmed') clears prerequisite; unmonitored tools don't record one."""
    state = _typed_state()
    ctx1 = SimpleNamespace(state=state, invocation_id="inv-c1", user_id="owner-jhumma")

    # 1. Unmonitored proposal type (propose_location_action) MUST NOT record pending_prerequisite.
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_location_action"),
        {"action": "share_private"},
        ctx1,
        {"status": "proposal_ready", "proposal_id": "loc_1", "executed": False},
    )
    loc_task = chat_task_state.get_held_task(state.get)
    assert loc_task is not None
    assert loc_task.pending_prerequisite == {}

    # 2. Monitored Calendar proposal cleared by REAL confirm_prepared_calendar_proposal response shape!
    pid = "gcal_real_confirm_001"
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-2", "title": "Design Sync", "attendee_names": ["Maya"]},
        ctx1,
        {"status": "confirmation_required", "proposal_id": pid},
    )
    assert (
        agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Design Sync moved", "body": "Moved."},
            ctx1,
        )["status"]
        == "prerequisite_pending"
    )
    ctx2 = SimpleNamespace(state=state, invocation_id="inv-c2", user_id="owner-jhumma")
    # Real shape from confirm_prepared_calendar_proposal: status="confirmed", already_confirmed=True, NO executed field!
    agent_tree._after_one_tool(
        SimpleNamespace(name="confirm_prepared_calendar_proposal"),
        {"proposal_id": pid},
        ctx2,
        {
            "status": "confirmed",
            "already_confirmed": True,
            "proposal_id": pid,
            "action": "reschedule",
            "account_id": "default",
            "event": {"id": "evt-2", "title": "Design Sync"},
        },
    )
    promoted = chat_task_state.get_held_task(state.get)
    assert promoted is not None
    assert promoted.pending_prerequisite == {}
    assert promoted.deferred_followup["tool"] == "open_gmail_email_draft"
    assert (
        agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Design Sync moved", "body": "Moved."},
            ctx2,
        )
        is None
    )


@pytest.mark.asyncio
async def test_must_fix_3_real_confirm_prepared_tool_and_executed_receipt_settlement(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Real confirm_prepared_calendar_proposal and purged-row executed_receipt both settle HeldTask."""
    chat = Chat(monkeypatch)
    state = chat.state
    pid = "gcal_receipt_settled_0001"
    turn1 = chat.context("Move Maya's sync to 4 PM")
    state[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
        "proposal_id": pid,
        "account_id": "default",
        "action": "reschedule",
        "conversation_id": state["hussh:conversation_id"],
        "invocation_id": turn1.invocation_id,
    }
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-receipt", "title": "Maya Sync", "attendee_names": ["Maya"]},
        turn1,
        {"status": "confirmation_required", "proposal_id": pid},
    )
    assert (
        agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Maya Sync moved", "body": "Moved."},
            turn1,
        )["status"]
        == "prerequisite_pending"
    )

    # Case A: Proposal row was already deleted by forget_executed (supersede returns None),
    # while executed_receipt holds the real confirmation receipt -> _forget_settled_review
    # recognizes it as confirmed and promotes deferred_followup!
    chat.card_status = None
    chat.service.proposals.executed_receipt = AsyncMock(
        return_value={
            "action": "reschedule",
            "account_id": "default",
            "event": {"id": "evt-receipt", "title": "Maya Sync"},
        }
    )
    turn2 = chat.context("Email Maya now")
    await calendar_tools.withdraw_rejected_review(turn2)
    promoted = chat_task_state.get_held_task(state.get)
    assert promoted is not None
    assert promoted.pending_prerequisite == {}
    assert promoted.deferred_followup["tool"] == "open_gmail_email_draft"

    # Case B: Calling real confirm_prepared_calendar_proposal directly settles HeldTask too!
    pid2 = "gcal_receipt_settled_0002"
    turn3 = chat.context("Move Maya's sync again")
    state[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
        "proposal_id": pid2,
        "account_id": "default",
        "action": "reschedule",
        "conversation_id": state["hussh:conversation_id"],
        "invocation_id": turn3.invocation_id,
    }
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-receipt-2", "title": "Maya Sync 2", "attendee_names": ["Maya"]},
        turn3,
        {"status": "confirmation_required", "proposal_id": pid2},
    )
    assert (
        agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Maya Sync 2 moved", "body": "Moved."},
            turn3,
        )["status"]
        == "prerequisite_pending"
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_reads_via_door", lambda: False
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.calendar_turn_refusal", AsyncMock(return_value=None)
    )
    turn4 = chat.context("Did it go through?")
    confirm_res = await calendar_tools.confirm_prepared_calendar_proposal(turn4, proposal_id=pid2)
    assert confirm_res["status"] == "confirmed"
    assert confirm_res["already_confirmed"] is True
    settled_via_confirm = chat_task_state.get_held_task(state.get)
    assert settled_via_confirm is not None
    assert settled_via_confirm.pending_prerequisite == {}
    assert settled_via_confirm.deferred_followup["tool"] == "open_gmail_email_draft"


# ---------------------------------------------------------------------------
# P0 #5 & #8: Missing Connection Next Step + Stale Review address + Teammate Bridge
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_5_and_8_stale_review_address_sticky_scope_and_teammate_bridge(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A retry respects the prior limit, clears stale Review address and preserves the waiting task."""
    chat = Chat(monkeypatch)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_information_discovery.private_information_discovery",
        lambda _owner: SimpleNamespace(
            client=SimpleNamespace(
                read=lambda *_a, **_kw: {"projection": {"status": "observed", "items": []}}
            ),
            list_connections=lambda **_: [],
        ),
    )
    monkeypatch.setattr(
        action_tools, "_information_read_user_id", AsyncMock(return_value=("owner", None))
    )

    # Waiting Calendar meeting HeldTask with teammate Neelesh.
    chat_task_state.save_held_task(
        chat.state,
        chat_task_state.HeldTask(
            connector="calendar",
            goal="create_calendar_event",
            people=[{"name": "Neelesh", "status": "not_found"}],
            event={"title": "Architecture Sync"},
            missing_field="guests: Neelesh",
            expires_at=time.time() + 3600,
        ),
        invocation_id="turn-0",
    )

    # Turn 1: Earlier narrowing set sticky people_scope="connections" AND left a stale DIRECTIVE.
    turn1 = chat.context("Check only my connections for Neelesh")
    person_lookup.apply_people_scope(turn1, "connections")
    chat.state[address_review.DIRECTIVE] = {
        "kind": "action",
        "payload": {
            "actionId": address_review.ACTION,
            "slots": {
                "choices": [{"id": "a" * 32, "hint": "stale"}],
                "expires": int(time.time()) + 300,
            },
            "needsConfirmation": True,
        },
    }

    neelesh_past = {
        "name": "Neelesh",
        "email": "neelesh@hussh.example",
        "source": person_history.PAST_MEETING,
    }
    past = AsyncMock(return_value={"Neelesh": [neelesh_past]})
    monkeypatch.setattr("hushh_mcp.one_adk.people_context.past_addresses", past)

    # Repeating a connection request cannot broaden the owner's earlier search.
    monkeypatch.setattr(address_review, "grant", AsyncMock(return_value=()))
    retry = chat.context("Connect with Neelesh")
    restricted = await action_tools.list_my_connections(
        retry, query="Neelesh", request_connection=True
    )
    assert person_lookup.search_scope(retry) == "connections"
    assert chat.state[address_review.DIRECTIVE] is None
    assert restricted["address_review_emitted"] is False
    assert restricted["active_task_bridge"]["connector"] == "calendar"
    assert "past-meeting" not in json.dumps(restricted["next_steps"])
    assert "Tap Review address" not in restricted["next_step"]
    past.assert_not_awaited()
    address_review.grant.assert_not_awaited()

    # An explicit later expansion permits lookup. A missing grant still forbids disclosure.
    turn2a = chat.context("Search beyond my connections for Neelesh too")
    res_no_grant = await action_tools.list_my_connections(
        turn2a, query="Neelesh", request_connection=True, people_scope="anywhere"
    )
    past.assert_awaited()
    assert person_lookup.search_scope(turn2a) == "anywhere"
    assert chat.state[address_review.DIRECTIVE] is None
    assert res_no_grant["address_review_emitted"] is False
    assert "Tap Review address" not in res_no_grant["next_step"]
    assert res_no_grant["active_task_bridge"]["connector"] == "calendar"
    assert res_no_grant["active_task_bridge"]["goal"] == "create_calendar_event"
    assert res_no_grant["active_task_bridge"]["missing_field"] == "guests: Neelesh"
    assert "Architecture Sync" not in json.dumps(chat.state)
    assert len(res_no_grant["next_steps"]) >= 2
    assert "neelesh@hussh.example" not in json.dumps(res_no_grant)

    # Turn 2b: Grant valid -> verified Review address card emitted AND anchored to active meeting task!
    monkeypatch.setattr(address_review, "grant", AsyncMock(return_value=("acct", "grant-ok")))
    turn2b = chat.context("Connect with Neelesh")
    res_with_grant = await action_tools.list_my_connections(
        turn2b, query="Neelesh", request_connection=True
    )
    assert res_with_grant["address_review_emitted"] is True
    assert chat.state[address_review.DIRECTIVE] is not None
    assert "Tap Review address." in res_with_grant["next_step"]
    assert res_with_grant["active_task_bridge"]["connector"] == "calendar"
    assert len(res_with_grant["next_steps"]) >= 2


# ---------------------------------------------------------------------------
# P0 #6: "Yes, invite Sharu Khan" Crash + State Durability + guest_clarification
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_6_yes_invite_sharu_khan_durable_across_error_and_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Settled guests survive lookup edge failures and errored retry turns without losing PendingGuests."""
    rows = [
        {"displayName": "Girisangar J", "email": "giri@example.com", "publicPersonRef": "giri"},
        {"displayName": "Sharu Khan", "email": "sharu@example.com", "publicPersonRef": "sharu"},
    ]
    chat = Chat(monkeypatch, rows)

    # Turn 1: Initial multi-guest booking request -> Girisangar J settled; Sharukh + Ankit open.
    original_msg = "Book a meeting tomorrow with Girisangar, Sharukh, and Ankit"
    chat.reader.people[original_msg] = ["Girisangar", "Sharukh", "Ankit"]
    turn1 = await chat.say(
        original_msg,
        attendee_names=["Girisangar", "Sharukh", "Ankit"],
    )
    assert turn1["status"] == "input_required"

    # Simulate an errored Turn 2 inside guest_clarification (user message recorded, no assistant answer).
    now = time.time()
    pending_payload = guest_clarification.PendingGuests(
        owner_id="owner",
        conversation_id="chat",
        app_name="one",
        session_id="session",
        invocation_id="turn-1",
        source_digest=guest_clarification.messages_digest([original_msg]),
        messages=[original_msg],
        account_id="default",
        grant_binding=["grant-1"],
        browser_time_zone="UTC",
        original_turn_at=now - 10,
        expires_at=now + 300,
    ).model_dump(mode="json")
    chat.state[guest_clarification.STATE_GUEST_CLARIFICATION] = pending_payload

    # Turn 2 crashed (user message only, zero assistant completion event) -> Turn 3 MUST still admit!
    chat.events.append(
        SimpleNamespace(
            author="user",
            content=types.Content(role="user", parts=[types.Part(text="Yes, invite Sharu Khan")]),
            invocation_id="turn-errored",
            custom_metadata=None,
        )
    )
    retry_ctx = chat.context("Yes, invite Sharu Khan")
    admitted = guest_clarification.admitted_pending(retry_ctx)
    assert admitted is not None and admitted.invocation_id == "turn-1"

    # Negative control: a normal answered intervening topic turn MUST STILL invalidate PendingGuests.
    chat.events.append(
        SimpleNamespace(
            author="one",
            content=types.Content(
                role="model", parts=[types.Part(text="Happy to help with that.")]
            ),
            invocation_id=retry_ctx.invocation_id,
            partial=False,
        )
    )
    later_ctx = chat.context("Another turn after completed reply")
    assert guest_clarification.admitted_pending(later_ctx) is None

    # Now replay "Yes, invite Sharu Khan" into guest_review -> settles Girisangar J + Sharu Khan,
    # leaving ONLY Ankit as missing_field in HeldTask.
    chat.reader.chosen["Yes, invite Sharu Khan"] = ["Sharu Khan"]
    settled_turn = await chat.say(
        "Yes, invite Sharu Khan",
        attendee_names=["Girisangar", "Sharu Khan", "Ankit"],
    )
    assert settled_turn["status"] == "input_required"
    assert {p["name"]: p["status"] for p in settled_turn["people"]} == {
        "Girisangar": "matched_unique",
        "Sharu Khan": "matched_unique",
        "Ankit": "not_found",
    }
    held = chat_task_state.get_held_task(chat.state.get)
    assert held is not None
    assert held.missing_field == "guests: Ankit"
    assert {p["name"] for p in held.people if p["status"] == "settled"} == {
        "Girisangar J",
        "Sharu Khan",
    }


# ---------------------------------------------------------------------------
# P0 #10: Card-Grounded Reconciliation + Zero Duplicate Next Steps + Kernel Alignment
# ---------------------------------------------------------------------------


def test_p0_10_reconciler_strips_ghost_buttons_dedupes_next_steps_and_suppresses_competing_chips() -> (
    None
):
    # 1. Ghost button reference stripped when action not in CardAffordances / directives.
    draft_only_aff = CardAffordances(
        allow_undo=False,
        allow_send=False,
        allow_public_link=False,
        allow_save_draft=True,
        requires_confirmation=True,
        requires_explicit_tap=True,
        missing_clarifications=(),
        primary_action_label="Save draft",
        rendered_actions=("save_draft",),
    )
    event_draft_only = Event(
        id="evt-1",
        author="one",
        invocation_id="inv-10",
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    text=(
                        "Your draft is ready. Tap the Send button on the card to deliver it. "
                        "Tap Undo on the receipt card if needed."
                    )
                )
            ],
        ),
    )
    encoded = native_chat_output.encode_native_chat_output(
        event_draft_only, affordances=[draft_only_aff]
    ).decode()
    assert "Your draft is ready." in encoded
    assert "Tap the Send button" not in encoded
    assert "Tap Undo on the receipt card" not in encoded

    # 2. When Review address IS validly emitted, Tap Review address is preserved; when absent, stripped.
    valid_review_directive = {
        "kind": "action",
        "payload": {
            "actionId": address_review.ACTION,
            "slots": {
                "choices": [{"id": "b" * 32, "hint": "n… (team.example)"}],
                "expires": int(time.time()) + 300,
            },
            "needsConfirmation": True,
        },
    }
    ctx_with_card = SimpleNamespace(
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            address_review.DIRECTIVE: valid_review_directive,
        },
        invocation_id="inv-with-card",
    )
    resp_with_card = LlmResponse(
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    text="I found Neelesh in a past meeting. Tap Review address.\n"
                    "[[next: Use Neelesh's email | Skip Neelesh]]"
                )
            ],
        )
    )
    closing_line.closing_line_after_model(ctx_with_card, resp_with_card)
    text_with_card = "".join(p.text or "" for p in resp_with_card.content.parts)
    calls_with_card = [
        p.function_call.name for p in resp_with_card.content.parts if p.function_call
    ]
    assert "Tap Review address." in text_with_card
    # Blocking review card owns the turn -> zero competing follow-up chips!
    assert calls_with_card == []

    ctx_without_card = SimpleNamespace(
        state={STATE_EXECUTION_SURFACE: "typed_chat", address_review.DIRECTIVE: None},
        invocation_id="inv-without-card",
    )
    resp_without_card = LlmResponse(
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    text="I found Neelesh in a past meeting. Tap Review address.\n\n"
                    "### Next Steps\n"
                    "- [ ] Enter Neelesh's email\n"
                    "- [ ] Skip Neelesh\n\n"
                    "[[next: Enter Neelesh's email | Skip Neelesh]]"
                )
            ],
        )
    )
    closing_line.closing_line_after_model(ctx_without_card, resp_without_card)
    text_without_card = "".join(p.text or "" for p in resp_without_card.content.parts)
    calls_without_card = [
        p.function_call.name for p in resp_without_card.content.parts if p.function_call
    ]
    assert text_without_card == "I found Neelesh in a past meeting."
    assert "Tap Review address" not in text_without_card
    assert "### Next Steps" not in text_without_card
    assert calls_without_card == ["suggest_follow_ups"]

    # 3. Native chat output suppresses suggest_follow_ups on an event carrying a blocking directive.
    event_blocking = Event(
        id="evt-2",
        author="one",
        invocation_id="inv-11",
        actions=EventActions(state_delta={address_review.DIRECTIVE: valid_review_directive}),
        content=types.Content(
            role="model",
            parts=[
                types.Part(text="I found Neelesh in a past meeting. Tap Review address."),
                types.Part(
                    function_response=types.FunctionResponse(
                        name="suggest_follow_ups",
                        response={
                            "status": "shown",
                            "suggestions": ["Option A", "Option B"],
                            "nextActions": [
                                {"label": "Option A", "prompt": "Option A", "kind": "reply"},
                                {"label": "Option B", "prompt": "Option B", "kind": "reply"},
                            ],
                        },
                    )
                ),
            ],
        ),
    )
    blocking_encoded = native_chat_output.encode_native_chat_output(event_blocking).decode()
    assert "suggest_follow_ups" not in blocking_encoded
    assert "connect.review_address" in blocking_encoded
    assert "Tap Review address." in blocking_encoded

    # 4. Layer 1 & Layer 3 alignment preserved within Root Kernel budget.
    assert len(prompt_kernel.ONE_HARNESS_EXECUTION_KERNEL) <= 1_753
    assert "[[next: ...]]" in prompt_kernel.ONE_HARNESS_EXECUTION_KERNEL
    assert "never a duplicate prose Next Steps" in prompt_kernel._SHORT_REPLY_RULE
    core_files_tools.apply_core_file_edit_proposal(
        "owner-tier3", "style.md", "# Style\n- Tone: Direct", confirmed=True
    )
    try:
        tail = core_files_tools.render_tier3_core_files_tail("owner-tier3")
        assert "closing [[next: ...]] chips" in tail
        assert "duplicate prose Next Steps checklist" in tail
    finally:
        core_files_tools.clear_owner_core_files_state("owner-tier3")

    # Direct reconciler unit check: never returns empty string when only a ghost button was present.
    assert (
        reply_card_reconciler.reconcile_unbacked_action_references("Tap Review address.", ())
        == "That action card is not available right now."
    )


# ---------------------------------------------------------------------------
# Claude Review MUST FIX 1: strip_redundant_trailing_next_steps
# ---------------------------------------------------------------------------


def test_must_fix_1_next_steps_preserves_checklists_and_non_duplicate_items() -> None:
    chips = ["Email the team", "Check calendar"]

    # 1. Exact checklist without Next Steps heading (both inline and multiline) stays 100% intact!
    packing_inline = "Packing list: [ ] Passport [ ] Charger"
    assert (
        reply_card_reconciler.strip_redundant_trailing_next_steps(
            packing_inline, ["Passport", "Charger"]
        )
        == packing_inline
    )
    packing_multiline = "Packing list:\n- [ ] Passport\n- [ ] Charger"
    assert (
        reply_card_reconciler.strip_redundant_trailing_next_steps(
            packing_multiline, ["Passport", "Charger"]
        )
        == packing_multiline
    )

    # 2. Launch plan under Next steps heading with non-duplicate items stays 100% intact!
    launch_inline = "Plan for the launch. ## Next steps 1. Call Sam Tuesday 2. Pay the $400 deposit"
    assert (
        reply_card_reconciler.strip_redundant_trailing_next_steps(launch_inline, chips)
        == launch_inline
    )
    launch_multiline = (
        "Plan for the launch.\n\n## Next steps\n1. Call Sam Tuesday\n2. Pay the $400 deposit"
    )
    assert (
        reply_card_reconciler.strip_redundant_trailing_next_steps(launch_multiline, chips)
        == launch_multiline
    )

    # 3. Mixed case: 1 item repeats a real shown chip, 1 item is unique -> duplicate drops,
    #    heading and unique item stay cleanly!
    mixed_result = reply_card_reconciler.strip_redundant_trailing_next_steps(
        launch_multiline, ["Call Sam Tuesday", "Email the team"]
    )
    assert mixed_result == "Plan for the launch.\n\n## Next steps\n1. Pay the $400 deposit"

    # 4. All-duplicate case: every item repeats a shown chip -> heading + items both drop!
    all_dup = reply_card_reconciler.strip_redundant_trailing_next_steps(
        launch_multiline, ["Call Sam Tuesday", "Pay the $400 deposit"]
    )
    assert all_dup == "Plan for the launch."

    # 5. Through closing_line_after_model with real [[next: ...]] chips:
    ctx = SimpleNamespace(
        state={STATE_EXECUTION_SURFACE: "typed_chat"},
        invocation_id="inv-mf1",
    )
    resp = LlmResponse(
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    text=(
                        "Plan for the launch.\n\n"
                        "## Next steps\n"
                        "1. Call Sam Tuesday\n"
                        "2. Pay the $400 deposit\n\n"
                        "[[next: Call Sam Tuesday | Email the team]]"
                    )
                )
            ],
        )
    )
    closing_line.closing_line_after_model(ctx, resp)
    text_out = "".join(p.text or "" for p in resp.content.parts)
    assert text_out == "Plan for the launch.\n\n## Next steps\n1. Pay the $400 deposit"


# ---------------------------------------------------------------------------
# Claude Review MUST FIX 2: reconcile_unbacked_action_references
# ---------------------------------------------------------------------------


def test_must_fix_2_ordinary_prose_code_tables_lists_and_earlier_cards_preserved() -> None:
    # ALL SEVEN exact sentences from Claude's review MUST stay 100% intact with no card in turn!
    ordinary_sentences = (
        "Select confirmed guests from the list.",
        "Use sender names to filter your inbox.",
        "Use send later if you want it to go out Monday.",
        "In Gmail, open the message. Tap Undo to bring it back.",
        "1. Open Mail. 2. Tap Send. 3. Done.",
        "1. Open Mail.\n2. Tap Send.\n3. Done.",
        "- Open Mail.\n- Tap Review address.\n- Done.",
        "| Step | Action |\n| --- | --- |\n| 1 | Tap Review address. |",
    )
    for sentence in ordinary_sentences:
        assert reply_card_reconciler.reconcile_unbacked_action_references(sentence, ()) == sentence

    # Code block indentation and double spaces MUST stay byte-for-byte intact even when
    # an unbacked ghost instruction outside the code block IS stripped!
    with_code = (
        "Tap Review address to reveal it.\n\n"
        "```python\n"
        "def greet():\n"
        "    return  'hello  world'\n"
        "```"
    )
    expected_code = "```python\ndef greet():\n    return  'hello  world'\n```"
    assert (
        reply_card_reconciler.reconcile_unbacked_action_references(with_code, ()) == expected_code
    )

    # Earlier-turn waiting draft card counted as present -> valid Send instructions survive!
    draft_ref = pending_email_draft.admit_pending_email_draft(
        {
            "pendingEmailDraft": {
                "to": "maya@example.com",
                "subject": "Quick update",
                "body": "Hello Maya",
            }
        }
    )
    ctx_earlier_draft = SimpleNamespace(
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            pending_email_draft.STATE_PENDING_EMAIL_DRAFT: draft_ref,
        },
        invocation_id="inv-earlier-draft",
    )
    earlier_actions = reply_card_reconciler.collect_turn_emitted_actions(ctx_earlier_draft)
    assert "send" in earlier_actions
    for text in (
        "Your draft from earlier is still open. Tap Send",
        "Your draft from earlier is still open. Tap Send on the card.",
        "Your draft from earlier is still open. Tap the Send button on the card.",
    ):
        resp = LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]))
        closing_line.closing_line_after_model(ctx_earlier_draft, resp)
        assert "".join(p.text or "" for p in resp.content.parts) == text

    # Earlier-turn waiting Calendar proposal counted as present -> Confirm on card survives!
    ctx_earlier_cal = SimpleNamespace(
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL: {
                "proposal_id": "gcal_waiting_1",
                "action": "reschedule",
            },
        },
        invocation_id="inv-earlier-cal",
    )
    cal_text = "Your reschedule card is still open. Click Confirm on the card below."
    cal_resp = LlmResponse(content=types.Content(role="model", parts=[types.Part(text=cal_text)]))
    closing_line.closing_line_after_model(ctx_earlier_cal, cal_resp)
    assert "".join(p.text or "" for p in cal_resp.content.parts) == cal_text

    # Positive controls: real unbacked ghost instructions ARE still stripped cleanly!
    assert (
        reply_card_reconciler.reconcile_unbacked_action_references(
            "I found Neelesh in a past meeting. Tap Review address to reveal it.", ()
        )
        == "I found Neelesh in a past meeting."
    )
    assert (
        reply_card_reconciler.reconcile_unbacked_action_references(
            "Ready to reach out. Tap Send request to connect with Priya.", ()
        )
        == "Ready to reach out."
    )
    assert (
        reply_card_reconciler.reconcile_unbacked_action_references(
            "Location ready. Click Create public link to share it.", ()
        )
        == "Location ready."
    )
    assert (
        reply_card_reconciler.reconcile_unbacked_action_references(
            "All set. Click Confirm on the card below to apply it.", ()
        )
        == "All set."
    )


# ---------------------------------------------------------------------------
# Bonus Lane 2 Interop Pass-Through
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pending_save_only_card_cannot_restore_send_guidance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Scope action guidance to the earlier draft's actual consent restriction."""
    from hushh_mcp.one_adk import email_draft_tool

    monkeypatch.setattr(email_draft_tool, "gmail_send_readiness", AsyncMock(return_value="ready"))
    state = _typed_state()
    ctx = SimpleNamespace(state=state, invocation_id="original")
    envelope = {"to": "sam@example.test", "subject": "Notes", "body": "Review this"}
    opened = await agent_tree.open_gmail_email_draft(
        "Just draft the notes", ctx, **envelope, draft_only=True
    )
    assert opened["draft_only"] and not opened["allow_send"]
    ctx.invocation_id = "followup"
    for draft, eligible in ((envelope, False), ({**envelope, "subject": "Other"}, True)):
        if eligible:
            opened = await agent_tree.open_gmail_email_draft(
                "Also email", ctx, **draft, another_email=True
            )
        shown = {**draft, "cardRef": opened["draft"]["card_ref"]}
        state[pending_email_draft.STATE_PENDING_EMAIL_DRAFT] = (
            pending_email_draft.admit_pending_email_draft({"pendingEmailDraft": shown})
        )
        actions = reply_card_reconciler.collect_turn_emitted_actions(ctx)
        assert "save_draft" in actions
        for action in ("send", "schedule"):
            assert (action in actions) is eligible
            prose = f"Tap {action.title()} on the card."
            edited = reply_card_reconciler.reconcile_unbacked_action_references(prose, actions)
            assert (edited == prose) is eligible


@pytest.mark.asyncio
async def test_lane_2_mail_draft_interop_pass_through(monkeypatch: pytest.MonkeyPatch) -> None:
    """Optional draft_only / allow_send / offer_revision / draft_revision fields pass through cleanly."""
    from hushh_mcp.one_adk import email_draft_tool

    monkeypatch.setattr(
        email_draft_tool,
        "gmail_send_readiness",
        AsyncMock(return_value="ready"),
    )
    state = {"hussh:user_id": "owner-lane2"}
    ctx = SimpleNamespace(state=state, invocation_id="inv-l2")

    opened = await agent_tree.open_gmail_email_draft(
        "Draft a note to Sam without sending",
        ctx,
        to="sam@example.com",
        subject="Notes",
        body="Draft body for review.",
        draft_only=True,
        allow_send=False,
        offer_revision=2,
        draft_revision=3,
    )
    assert opened["status"] == "draft_opened"
    assert opened["primary_action"] == "save_draft"
    assert opened["draft_only"] is True
    assert opened["allow_send"] is False
    assert opened["offer_revision"] == 2
    assert opened["draft_revision"] == 3
    assert "Confirm and send" not in opened["message"]

    projected = native_chat_output._mail_draft_tool_response("open_gmail_email_draft", opened)
    assert projected is not None
    assert projected["draft_only"] is True
    assert projected["allow_send"] is False
    assert projected["offer_revision"] == 2
    assert projected["draft_revision"] == 3

    # Reply draft interop pass-through (including opaque string revision tokens).
    reply_projected = native_chat_output._mail_draft_tool_response(
        "open_gmail_reply_draft",
        {
            "status": "draft_opened",
            "source_mail_ref": "rs1.abcdefghijklmnop1234",
            "to": "sam@example.com",
            "subject": "Re: Notes",
            "body": "Sounds good.",
            "draft_only": True,
            "allow_send": False,
            "offer_revision": "off_000000000000000000000004",
            "draft_revision": "drf_000000000000000000000001",
        },
    )
    assert reply_projected is not None
    assert reply_projected["draft_only"] is True
    assert reply_projected["allow_send"] is False
    assert reply_projected["offer_revision"] == "off_000000000000000000000004"
    assert reply_projected["draft_revision"] == "drf_000000000000000000000001"

    # String revision tokens in open_gmail_email_draft pass through cleanly too.
    opened_str_rev = await agent_tree.open_gmail_email_draft(
        "Draft a note to Sam without sending",
        ctx,
        to="sam@example.com",
        subject="Notes",
        body="Draft body for review.",
        draft_only=True,
        offer_revision="off_000000000000000000000002",
        draft_revision="drf_000000000000000000000009",
    )
    assert opened_str_rev["status"] == "draft_opened"
    assert opened_str_rev["draft_only"] is True
    assert opened_str_rev["allow_send"] is False
    assert opened_str_rev["offer_revision"] == "off_000000000000000000000002"
    assert opened_str_rev["draft_revision"] == "drf_000000000000000000000009"
    projected_str_rev = native_chat_output._mail_draft_tool_response(
        "open_gmail_email_draft", opened_str_rev
    )
    assert projected_str_rev is not None
    assert projected_str_rev["offer_revision"] == "off_000000000000000000000002"
    assert projected_str_rev["draft_revision"] == "drf_000000000000000000000009"

    # draft_only=True + scheduled_send_at must clarify instead of opening a conflicting Schedule card.
    conflict = await agent_tree.open_gmail_email_draft(
        "Draft only and send at 9 AM tomorrow",
        ctx,
        to="sam@example.com",
        subject="Notes",
        body="Draft body.",
        draft_only=True,
        scheduled_send_at="2099-11-06T09:00:00",
    )
    assert conflict["status"] == "clarification_required"
    assert conflict["code"] == "draft_only_schedule_conflict"

    # When draft_opened_result accepts draft_only (Lane 2 contract), open_gmail_email_draft forwards it.
    seen_draft_only: list[bool] = []
    real_draft_opened_result = email_draft_tool.draft_opened_result

    async def _lane2_draft_opened_result(user_id, envelope, *, prefilled, draft_only=False):
        seen_draft_only.append(bool(draft_only))
        return await real_draft_opened_result(user_id, envelope, prefilled=prefilled)

    monkeypatch.setattr(email_draft_tool, "draft_opened_result", _lane2_draft_opened_result)
    opened_forwarded = await agent_tree.open_gmail_email_draft(
        "Save draft only for Sam",
        ctx,
        to="sam@example.com",
        subject="Notes",
        body="Body.",
        draft_only=True,
    )
    assert opened_forwarded["status"] == "draft_opened"
    assert seen_draft_only == [True]


# ---------------------------------------------------------------------------
# Claude Lane 1 v2 Real PodActionProposalStore Regressions (Expiry, Uncertain,
# Multi-Card Keyed by proposal_id, and Executing Stay-Held)
# ---------------------------------------------------------------------------


def _wire_real_proposal_store(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
    start_now: float = 1_000_000.0,
):
    from hushh_mcp.services.pod_action_proposals import PodActionProposalStore
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    monkeypatch.setenv("HUSSH_ID", "ha1_lane1_v3_test")
    log = PodCommitLog(
        LocalObjectStore(str(tmp_path / "store")),
        b"\x21" * 32,
        owner_id="ha1_lane1_v3_test",
    )
    clock = [start_now]
    book = PodActionProposalStore(log_resolver=lambda: log, clock=lambda: clock[0])
    chat = Chat(monkeypatch)

    async def _sup(*, user_id: str, proposal_id: str, expire: bool = True):
        return await book.supersede(
            proposal_id=proposal_id, owner_id=user_id, kind="calendar", expire=expire
        )

    async def _rec(*, user_id: str, proposal_id: str):
        return await book.executed_receipt(
            proposal_id=proposal_id, owner_id=user_id, kind="calendar"
        )

    chat.service.proposals = SimpleNamespace(supersede=_sup, executed_receipt=_rec)
    return chat, book, clock


@pytest.mark.asyncio
@pytest.mark.parametrize("card_listed", [True, False])
async def test_real_store_expired_card_and_uncertain_release_hold_without_claiming_change(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
    card_listed: bool,
) -> None:
    """Expired (11 min) and 'uncertain' cards release Maya's hold without promoting follow-up; unrelated mail never blocked."""
    # Case 1: Real PodActionProposalStore moved clock past 10 minutes (11 min).
    chat, book, clock = _wire_real_proposal_store(monkeypatch, tmp_path / "expired")
    st = chat.state
    t1 = chat.context("Move Maya's sync and email Maya")
    issued = await book.issue(
        kind="calendar", owner_id="owner", payload={"action": "reschedule", "plan": {}}
    )
    pid = issued["proposal_id"]
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-00000001", "title": "Sync with Maya", "attendee_names": ["Maya"]},
        t1,
        {"status": "confirmation_required", "proposal_id": pid},
    )
    if card_listed:
        st[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
            "proposal_id": pid,
            "account_id": "default",
            "action": "reschedule",
            "conversation_id": "chat",
            "invocation_id": t1.invocation_id,
            "prepared_at": 0,
        }

    def mail_maya(ctx):
        return agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Moved", "body": "Moved."},
            ctx,
        )

    def unrelated_budget(ctx):
        return agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {
                "to": "finance@example.com",
                "subject": "Budget file",
                "body": "Here is the budget file.",
            },
            ctx,
        )

    # Before expiry: Maya is blocked, unrelated "Budget file" to finance is ALLOWED!
    assert (mail_maya(t1) or {}).get("status") == "prerequisite_pending"
    assert unrelated_budget(t1) is None

    # Advance real store clock 11 minutes -> store reports expired, hold releases cleanly, no follow-up promoted.
    clock[0] += 660
    assert (
        await book.supersede(proposal_id=pid, owner_id="owner", kind="calendar", expire=False)
        == "expired"
    )
    t2 = chat.context("ok what now")
    await calendar_tools.withdraw_rejected_review(t2)
    assert mail_maya(t2) is None
    assert unrelated_budget(t2) is None
    assert chat_task_state.get_held_task(st.get) is None

    # Case 2: Even if a legacy store STILL answers "pending" after 10 minutes, prerequisite expires_at
    # releases the hold in BOTH _forget_settled_review AND direct check_prerequisite_gate!
    legacy_chat = Chat(monkeypatch)
    legacy_chat.card_status = "pending"
    t0 = 2_000_000.0
    lt1 = legacy_chat.context("Move Maya's sync")
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="propose_calendar_reschedule"),
        lt1,
        {
            "status": "confirmation_required",
            "proposal_id": "gcal_legacy_pending_01",
            "expires_at": t0 + 600.0,
        },
        args={"event_id": "evt-legacy-1", "title": "Sync with Maya", "attendee_names": ["Maya"]},
        now=t0,
    )
    assert (
        chat_task_state.check_prerequisite_gate(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Moved", "body": "Moved."},
            lt1,
            now=t0 + 60.0,
        )["status"]
        == "prerequisite_pending"
    )
    # Direct check_prerequisite_gate at 11 minutes releases hold even without withdraw_rejected_review!
    assert (
        chat_task_state.check_prerequisite_gate(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Budget file", "body": "Attached."},
            lt1,
            now=t0 + 660.0,
        )
        is None
    )
    assert chat_task_state.get_held_task(legacy_chat.state.get, now=t0 + 660.0) is None

    # And _forget_settled_review / withdraw_rejected_review releases a "pending" store answer at 11 min too!
    lt2 = legacy_chat.context("Move Maya's sync again")
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="propose_calendar_reschedule"),
        lt2,
        {
            "status": "confirmation_required",
            "proposal_id": "gcal_legacy_pending_02",
            "expires_at": t0 + 600.0,
        },
        args={"event_id": "evt-legacy-2", "title": "Sync with Maya", "attendee_names": ["Maya"]},
        now=t0,
    )
    if card_listed:
        legacy_chat.state[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
            "proposal_id": "gcal_legacy_pending_02",
            "account_id": "default",
            "action": "reschedule",
            "conversation_id": "chat",
            "invocation_id": lt2.invocation_id,
            "expires_at": t0 + 600.0,
        }
    assert (
        chat_task_state.check_prerequisite_gate(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Moved", "body": "Moved."},
            lt2,
            now=t0 + 60.0,
        )["status"]
        == "prerequisite_pending"
    )
    lt3 = legacy_chat.context("ok what now")
    await calendar_tools.withdraw_rejected_review(lt3, now=t0 + 660.0)
    assert chat_task_state.get_held_task(legacy_chat.state.get, now=t0 + 660.0) is None
    assert legacy_chat.state.get(calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL) is None

    # Case 3: Real PodActionProposalStore settles as "uncertain" -> releases hold without promoting follow-up.
    u_chat, u_book, _ = _wire_real_proposal_store(monkeypatch, tmp_path / "uncertain")
    ut1 = u_chat.context("Move Maya's sync and email Maya")
    u_pid = (
        await u_book.issue(
            kind="calendar", owner_id="owner", payload={"action": "reschedule", "plan": {}}
        )
    )["proposal_id"]
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-uncertain-1", "title": "Sync with Maya", "attendee_names": ["Maya"]},
        ut1,
        {"status": "confirmation_required", "proposal_id": u_pid},
    )
    if card_listed:
        u_chat.state[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
            "proposal_id": u_pid,
            "account_id": "default",
            "action": "reschedule",
            "conversation_id": "chat",
            "invocation_id": ut1.invocation_id,
            "prepared_at": 0,
        }
    assert (mail_maya(ut1) or {}).get("status") == "prerequisite_pending"
    await u_book.claim(proposal_id=u_pid, owner_id="owner", kind="calendar")
    await u_book.settle(proposal_id=u_pid, status="uncertain")
    ut2 = u_chat.context("ok what now")
    await calendar_tools.withdraw_rejected_review(ut2)
    assert mail_maya(ut2) is None
    assert chat_task_state.get_held_task(u_chat.state.get) is None
    assert (
        await u_book.supersede(proposal_id=u_pid, owner_id="owner", kind="calendar", expire=False)
        == "uncertain"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("card_listed", [True, False])
async def test_real_store_two_cards_in_one_turn_settle_independently(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
    card_listed: bool,
) -> None:
    """Two cards in one turn (Maya + Sam) stay tracked by proposal_id; tapping Sam leaves Maya held."""
    chat, book, _ = _wire_real_proposal_store(monkeypatch, tmp_path)
    st = chat.state
    t1 = chat.context("Move Maya's sync and Sam's sync, then email them")
    p_maya = (
        await book.issue(
            kind="calendar", owner_id="owner", payload={"action": "reschedule", "plan": {}}
        )
    )["proposal_id"]
    p_sam = (
        await book.issue(
            kind="calendar", owner_id="owner", payload={"action": "reschedule", "plan": {}}
        )
    )["proposal_id"]
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-maya-1", "title": "Sync with Maya", "attendee_names": ["Maya"]},
        t1,
        {"status": "confirmation_required", "proposal_id": p_maya},
    )
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-sam-2", "title": "Sync with Sam", "attendee_names": ["Sam"]},
        t1,
        {"status": "confirmation_required", "proposal_id": p_sam},
    )
    if card_listed:
        st[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
            "proposal_id": p_maya,
            "account_id": "default",
            "action": "reschedule",
            "conversation_id": "chat",
            "invocation_id": t1.invocation_id,
            "prepared_at": 0,
            "others": [
                {
                    "proposal_id": p_sam,
                    "account_id": "default",
                    "action": "reschedule",
                    "conversation_id": "chat",
                    "invocation_id": t1.invocation_id,
                    "prepared_at": 0,
                }
            ],
        }

    def mail_maya(ctx):
        return agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Moved", "body": "We moved it."},
            ctx,
        )

    def mail_sam(ctx):
        return agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Sam", "subject": "Moved", "body": "We moved it."},
            ctx,
        )

    def mail_bob(ctx):
        return agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Bob", "subject": "Budget file", "body": "Attached."},
            ctx,
        )

    # Same turn: BOTH Maya and Sam are held against their own proposal_id, while Bob is ALLOWED!
    assert mail_bob(t1) is None
    blocked_sam = mail_sam(t1)
    assert blocked_sam is not None and blocked_sam["pending_prerequisite"]["proposal_id"] == p_sam
    blocked_maya = mail_maya(t1)
    assert (
        blocked_maya is not None and blocked_maya["pending_prerequisite"]["proposal_id"] == p_maya
    )

    # Tap ONLY Sam -> Sam settles as executed; Maya remains pending!
    await book.claim(proposal_id=p_sam, owner_id="owner", kind="calendar")
    await book.settle(proposal_id=p_sam, status="executed", receipt={"action": "reschedule"})
    t2 = chat.context("ok what now")
    await calendar_tools.withdraw_rejected_review(t2)

    assert mail_sam(t2) is None
    assert mail_bob(t2) is None
    still_blocked_maya = mail_maya(t2)
    assert (
        still_blocked_maya is not None
        and still_blocked_maya["status"] == "prerequisite_pending"
        and still_blocked_maya["pending_prerequisite"]["proposal_id"] == p_maya
    )
    held_mid = chat_task_state.get_held_task(st.get)
    assert held_mid is not None and bool(held_mid.deferred_followup)
    assert [p["proposal_id"] for p in held_mid.pending_prerequisites] == [p_maya]
    assert (
        await book.supersede(proposal_id=p_maya, owner_id="owner", kind="calendar", expire=False)
        == "pending"
    )

    # Now tap Maya -> Maya's hold releases and Maya's deferred follow-up is promoted!
    await book.claim(proposal_id=p_maya, owner_id="owner", kind="calendar")
    await book.settle(proposal_id=p_maya, status="executed", receipt={"action": "reschedule"})
    t3 = chat.context("Now email Maya")
    await calendar_tools.withdraw_rejected_review(t3)
    assert mail_maya(t3) is None
    held_done = chat_task_state.get_held_task(st.get)
    assert held_done is not None
    assert held_done.pending_prerequisites == []
    assert held_done.pending_prerequisite == {}
    assert held_done.deferred_followup["tool"] == "open_gmail_email_draft"


@pytest.mark.asyncio
@pytest.mark.parametrize("card_listed", [True, False])
async def test_real_store_executing_card_keeps_waiting_until_executed(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
    card_listed: bool,
) -> None:
    """Status 'executing' must NOT clear the hold before Google answers; only 'executed' opens the gate."""
    chat, book, _ = _wire_real_proposal_store(monkeypatch, tmp_path)
    st = chat.state
    t1 = chat.context("Move Maya's sync and email Maya")
    pid = (
        await book.issue(
            kind="calendar", owner_id="owner", payload={"action": "reschedule", "plan": {}}
        )
    )["proposal_id"]
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_calendar_reschedule"),
        {"event_id": "evt-exec-1", "title": "Sync with Maya", "attendee_names": ["Maya"]},
        t1,
        {"status": "confirmation_required", "proposal_id": pid},
    )
    if card_listed:
        st[calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL] = {
            "proposal_id": pid,
            "account_id": "default",
            "action": "reschedule",
            "conversation_id": "chat",
            "invocation_id": t1.invocation_id,
            "prepared_at": 0,
        }

    def mail_maya(ctx):
        return agent_tree._before_one_tool(
            SimpleNamespace(name="open_gmail_email_draft"),
            {"recipient_names": "Maya", "subject": "Moved", "body": "Moved."},
            ctx,
        )

    assert (mail_maya(t1) or {}).get("status") == "prerequisite_pending"

    # Owner tapped Confirm, server claimed proposal (executing), Google has NOT answered yet.
    await book.claim(proposal_id=pid, owner_id="owner", kind="calendar")
    t2 = chat.context("ok what now")
    await calendar_tools.withdraw_rejected_review(t2)

    assert (mail_maya(t2) or {}).get("status") == "prerequisite_pending"
    held_exec = chat_task_state.get_held_task(st.get)
    assert held_exec is not None and bool(held_exec.deferred_followup)
    assert held_exec.pending_prerequisite["proposal_id"] == pid
    if card_listed:
        assert st.get(calendar_tools._STATE_PENDING_CALENDAR_PROPOSAL) is not None
    assert (
        await book.supersede(proposal_id=pid, owner_id="owner", kind="calendar", expire=False)
        == "executing"
    )

    # Once Google answers and store settles as 'executed', the gate opens and keeps deferred_followup!
    await book.settle(proposal_id=pid, status="executed", receipt={"action": "reschedule"})
    t3 = chat.context("Now email Maya")
    await calendar_tools.withdraw_rejected_review(t3)
    assert mail_maya(t3) is None
    held_done = chat_task_state.get_held_task(st.get)
    assert held_done is not None and bool(held_done.deferred_followup)
    assert held_done.pending_prerequisite == {}
    assert held_done.pending_prerequisites == []
