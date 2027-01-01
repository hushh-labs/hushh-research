# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""End-to-end Jhumma P0 Lane 1 (Harness) replay regression suite for 27.1.1.

Verifies deterministic before/after contracts with zero English keyword shims:
- Claude Point A: DispatchState.NOT_ATTEMPTED vs DispatchState.UNKNOWN timeout fail-closed.
- P0 #2: Compound Move + Message prerequisite gate in _before_one_tool / _after_one_tool.
- P0 #5 & #8: Stale Review address clearing, sticky people_scope lift, teammate task bridge.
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
from google.genai import types

from hushh_mcp.agents.calendar import guest_clarification
from hushh_mcp.one_adk import (
    action_tools,
    address_review,
    agent_tree,
    chat_task_state,
    closing_line,
    core_files_tools,
    native_chat_output,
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


def test_p0_2_compound_move_and_message_blocks_premature_announcement_draft() -> None:
    """One never drafts a 'moved' email/message in the same turn as an unconfirmed reschedule."""
    state = _typed_state()
    ctx = SimpleNamespace(state=state, invocation_id="inv-move-1", user_id="owner-jhumma")

    # Step 1: Calendar reschedule stages an unexecuted proposal -> _after_one_tool records prerequisite.
    reschedule_tool = SimpleNamespace(name="propose_calendar_reschedule")
    reschedule_args = {
        "event_id": "evt-sync-3pm",
        "title": "Sync with Maya",
        "start_at": "2099-11-06T16:00:00Z",
        "end_at": "2099-11-06T16:30:00Z",
        "attendee_names": ["Maya"],
    }
    reschedule_response = {
        "status": "confirmation_required",
        "proposal_id": "gcal_move_3pm_to_4pm",
        "executed": False,
        "people": [{"name": "Maya", "status": "settled", "email": "maya@example.com"}],
    }
    agent_tree._after_one_tool(reschedule_tool, reschedule_args, ctx, reschedule_response)

    task = chat_task_state.get_held_task(state.get)
    assert task is not None
    assert task.connector == "calendar"
    assert task.pending_prerequisite["tool"] == "propose_calendar_reschedule"
    assert task.pending_prerequisite["proposal_id"] == "gcal_move_3pm_to_4pm"
    assert task.pending_prerequisite["executed"] is False

    # Step 2: Same-turn read-only tools are still permitted.
    assert agent_tree._before_one_tool(SimpleNamespace(name="calendar_events"), {}, ctx) is None

    # Step 3: Same-turn dependent email draft announcing the move is BLOCKED!
    email_draft_args = {
        "recipient_names": "Maya",
        "subject": "Moved our sync to 4 PM",
        "body": "Hey Maya, I moved our 3 PM sync to 4 PM.",
    }
    blocked_email = agent_tree._before_one_tool(
        SimpleNamespace(name="open_gmail_email_draft"), email_draft_args, ctx
    )
    assert blocked_email is not None
    assert blocked_email["status"] == "prerequisite_pending"
    assert blocked_email["reason_code"] == "prerequisite_confirmation_required"
    assert blocked_email["pending_prerequisite"]["proposal_id"] == "gcal_move_3pm_to_4pm"
    assert blocked_email["deferred_followup"]["tool"] == "open_gmail_email_draft"
    assert blocked_email["deferred_followup"]["connector"] == "gmail"

    # Same-turn direct message announcement is also blocked.
    blocked_dm = agent_tree._before_one_tool(
        SimpleNamespace(name="propose_send_message"),
        {"recipient_names": "Maya", "text": "Moved to 4 PM"},
        ctx,
    )
    assert blocked_dm is not None
    assert blocked_dm["status"] == "prerequisite_pending"

    # HeldTask preserves both pending_prerequisite and deferred_followup in CHAT TASK STATE.
    prompt_block = chat_task_state.chat_task_instruction(state.get)
    assert "active_task" in prompt_block
    assert "pending_prerequisite" in prompt_block
    assert "deferred_followup" in prompt_block
    assert "maya@example.com" not in prompt_block

    # Step 4: After owner confirms reschedule (executed=True), prerequisite clears while
    # deferred_followup remains active until the follow-up completes.
    ctx_confirm = SimpleNamespace(state=state, invocation_id="inv-move-2", user_id="owner-jhumma")
    agent_tree._after_one_tool(
        SimpleNamespace(name="confirm_prepared_calendar_proposal"),
        {"proposal_id": "gcal_move_3pm_to_4pm"},
        ctx_confirm,
        {"status": "executed", "proposal_id": "gcal_move_3pm_to_4pm", "executed": True},
    )
    after_confirm = chat_task_state.get_held_task(state.get)
    assert after_confirm is not None
    assert after_confirm.pending_prerequisite == {}
    assert after_confirm.deferred_followup["tool"] == "propose_send_message"

    # Completing the deferred follow-up clears HeldTask cleanly.
    agent_tree._after_one_tool(
        SimpleNamespace(name="propose_send_message"),
        {},
        SimpleNamespace(state=state, invocation_id="inv-move-3", user_id="owner-jhumma"),
        {"status": "sent", "executed": True},
    )
    assert chat_task_state.get_held_task(state.get) is None


# ---------------------------------------------------------------------------
# P0 #5 & #8: Missing Connection Next Step + Stale Review address + Teammate Bridge
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_5_and_8_stale_review_address_sticky_scope_and_teammate_bridge(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Sticky people_scope lifts on request_connection, stale Review address clears, and HeldTask bridges."""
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
    monkeypatch.setattr(
        "hushh_mcp.one_adk.people_context.past_addresses",
        AsyncMock(return_value={"Neelesh": [neelesh_past]}),
    )

    # Turn 2a: Grant unavailable -> stale scope lifts, stale DIRECTIVE is cleared, NO "Tap Review address",
    # concrete tappable next_steps anchored to the waiting Architecture Sync meeting ARE emitted!
    monkeypatch.setattr(address_review, "grant", AsyncMock(return_value=()))
    turn2a = chat.context("Connect with Neelesh")
    res_no_grant = await action_tools.list_my_connections(
        turn2a, query="Neelesh", request_connection=True
    )
    assert person_lookup.search_scope(turn2a) == "anywhere"
    assert chat.state[address_review.DIRECTIVE] is None
    assert res_no_grant["address_review_emitted"] is False
    assert "Tap Review address" not in res_no_grant["next_step"]
    assert res_no_grant["active_task_bridge"]["connector"] == "calendar"
    assert res_no_grant["active_task_bridge"]["title"] == "Architecture Sync"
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
                types.Part(text="Your draft is ready. Tap Send to deliver it. Tap Undo if needed.")
            ],
        ),
    )
    encoded = native_chat_output.encode_native_chat_output(
        event_draft_only, affordances=[draft_only_aff]
    ).decode()
    assert "Your draft is ready." in encoded
    assert "Tap Send" not in encoded
    assert "Tap Undo" not in encoded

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
