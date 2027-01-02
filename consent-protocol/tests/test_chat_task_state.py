"""Conversation facts survive turns, trimming and model switches, and never reach logs."""

from __future__ import annotations

import json
import logging
import re
import time
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from hushh_mcp.one_adk import chat_memory, chat_task_state, output_privacy
from hushh_mcp.one_adk.output_privacy import _public_state
from hushh_mcp.one_adk.private_chat_state import (
    PRIVATE_CONTAINER,
    read_private,
    with_private,
    write_private,
)
from hushh_mcp.one_adk.prompt_kernel import build_one_instruction_blocks

PEOPLE = [
    {
        "name": "Bo",
        "status": "ambiguous",
        "choices": [
            {"name": "Bo Reed", "email": "bo.home@example.com"},
            {"name": "Bo Reed", "email": "bo@studio.example"},
        ],
        "searched": ["connections"],
    },
    {
        "name": "Dev",
        "status": "discoverable_unconnected",
        "directory_matches": [{"name": "Dev Kumar", "relationship": "none"}],
        "searched": ["connections", "people_on_hussh"],
    },
]


def _state(**extra):
    return {
        "hussh:user_id": "owner",
        "hussh:conversation_id": "conversation-1",
        "temp:one_execution_surface": "typed_chat",
        **extra,
    }


def _record(state, name="list_my_connections", **response):
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name=name), SimpleNamespace(state=state), response
    )


def _facts(state) -> dict:
    text = chat_task_state.chat_task_instruction(state.get)
    return json.loads(text.split("):\n", 1)[1].split("\n", 1)[0]) if text else {}


def test_people_and_sources_reach_the_next_turn_as_data():
    state = _state()
    _record(state, status="ok", people=PEOPLE)
    _record(state, name="gmail_search_mail", status="ok")
    facts = _facts(state)
    assert [person["name"] for person in facts["people"]] == ["Bo", "Dev"]
    choices = facts["people"][0]["choices"]
    assert [one["name"] for one in choices] == [one["name"] for one in PEOPLE[0]["choices"]]
    assert all(one["mailbox_hint"] for one in choices) and "@" not in json.dumps(choices)
    assert facts["sources_searched"] == ["connections", "people_on_hussh", "gmail"]
    # A newer lookup replaces the older answer for the same person.
    _record(state, people=[{"name": "bo", "status": "matched_unique", "matched_name": "Bo Reed"}])
    assert [person["status"] for person in _facts(state)["people"]] == [
        "discoverable_unconnected",
        "matched_unique",
    ]


@pytest.mark.parametrize("model", ["gemini-4-hydrogen", "gemini-helium"])
def test_both_models_get_the_same_facts_in_the_request(model):
    state = _state()
    _record(state, people=PEOPLE)
    blocks = build_one_instruction_blocks(
        SimpleNamespace(state=state),
        base_text_identity="root",
        base_voice_identity="voice",
        model_name=model,
    )
    assert chat_task_state.chat_task_instruction(state.get) in blocks.volatile
    assert "CHAT TASK STATE" not in blocks.stable


@pytest.mark.parametrize(
    "change",
    [
        {"hussh:user_id": "someone-else"},
        {"hussh:conversation_id": "conversation-2"},
        {"temp:one_execution_surface": "voice"},
    ],
)
def test_facts_stay_with_their_owner_conversation_and_surface(change):
    state = _state()
    _record(state, people=PEOPLE)
    assert chat_task_state.chat_task_instruction({**state, **change}.get) == ""


def test_facts_expire_and_never_leave_in_public_state():
    state = _state()
    _record(state, people=PEOPLE)
    public = _public_state(state)
    assert PRIVATE_CONTAINER in state and PRIVATE_CONTAINER not in public
    assert chat_task_state.STATE_CHAT_TRACE not in public
    held = read_private(state.get, "chat_task_state")
    past = time.time() - 1
    held["people"] = [{**person, "expires_at": past} for person in held["people"]]
    held["searched"] = dict.fromkeys(held["searched"], past)
    write_private(state, "chat_task_state", held)
    assert chat_task_state.chat_task_instruction(state.get) == ""


# ``_PRIVATE_STATE_KEYS`` exactly as origin/dev shipped it before this state existed. An
# older backend can read a newer session during a rollout or a rollback.
DEPLOYED_PRIVATE_KEYS = frozenset(
    {
        "temp:hussh:mcp_approval",
        "hussh:mail_read_offer",
        "hussh:email_page",
        "hussh:email_selection",
        "hussh:email_memory_pending",
        "hussh:contact_attendee_offer",
        "temp:one_contact_calendar_read",
        "hussh:calendar_event_read_offer",
        "hussh:calendar_invitation_read_offer",
        "hussh:calendar_list_read_offer",
        "hussh:calendar_opening_read_offer",
        "hussh:calendar_guest_clarification",
        "temp:hussh:calendar_guest_recovery",
        "temp:hussh:calendar_request_scope",
        "temp:hussh:turn_started_at",
        "hussh:calendar_events_page",
        "hussh:calendar_event_attendees",
        "temp:hussh:calendar_meeting_evidence",
    }
)


def test_an_older_backend_never_shows_the_new_private_facts(monkeypatch):
    from ag_ui.core import EventType, StateDeltaEvent, StateSnapshotEvent

    before = _state()
    state = dict(before)
    _record(state, people=PEOPLE)
    write_private(state, "calendar_guest_rosters", {"create": {"guests": [{"name": "Ari"}]}})
    durable = {key for key in state if key not in before and not key.startswith("temp:")}
    assert durable == {PRIVATE_CONTAINER}  # Nothing new under a name an old reader lacks.

    monkeypatch.setattr(output_privacy, "_PRIVATE_STATE_KEYS", DEPLOYED_PRIVATE_KEYS)
    snapshot = output_privacy.public_event(
        StateSnapshotEvent(type=EventType.STATE_SNAPSHOT, snapshot=state)
    )
    delta = output_privacy.public_event(
        StateDeltaEvent(
            type=EventType.STATE_DELTA,
            delta=[
                {"op": "add", "path": f"/{PRIVATE_CONTAINER}", "value": state[PRIVATE_CONTAINER]},
                {"op": "add", "path": f"/{PRIVATE_CONTAINER}/one_chat/chat_task_state", "value": 1},
                {"op": "add", "path": "", "value": state},
            ],
        )
    )
    shown = snapshot.model_dump_json() + delta.model_dump_json()
    for private in ("one_chat", "bo.home@example.com", "Dev Kumar", "Ari"):
        assert private not in shown


def test_email_memory_and_chat_facts_share_the_container_without_losing_either():
    state = _state()
    _record(state, people=PEOPLE)
    receipt = {"request_id": "r", "digest": "d", "receipt_ref": "p"}
    state[PRIVATE_CONTAINER] = with_private(state, receipt)
    assert _facts(state)["people"] and state[PRIVATE_CONTAINER]["request_id"] == "r"
    _record(state, people=[{"name": "Cy", "status": "not_found"}])
    assert state[PRIVATE_CONTAINER]["request_id"] == "r"
    state[PRIVATE_CONTAINER] = with_private(state, None)
    assert "request_id" not in state[PRIVATE_CONTAINER] and len(_facts(state)["people"]) == 3
    # An older backend that clears the key costs a question, never an error.
    state[PRIVATE_CONTAINER] = None
    assert _facts(state) == {}
    assert with_private(state, None) is None


@pytest.mark.parametrize(
    "status", ["unavailable", "connection_required", "failed", "blocked", None]
)
def test_a_tool_that_failed_is_never_a_searched_source(status):
    state = _state()
    _record(state, people=PEOPLE)
    for name in ("gmail_search_mail", "search_my_contacts"):
        _record(state, name=name, **({"status": status} if status else {}))
    assert _facts(state)["sources_searched"] == ["connections", "people_on_hussh"]
    counts = state[chat_task_state.STATE_CHAT_TRACE]
    assert counts["unavailable.gmail"] == counts["unavailable.google_contacts"] == 1
    assert "searched.gmail" not in counts


def test_a_directory_outage_leaves_connections_as_searched():
    state = _state()
    row = {
        "name": "Dev",
        "status": "search_unavailable_or_timeout",
        "searched": ["connections"],
        "unavailable": ["people_on_hussh"],
    }
    _record(state, status="ok", people=[row])
    facts = _facts(state)
    assert facts["people"] == [row] and facts["sources_searched"] == ["connections"]


def test_an_account_read_counts_only_when_the_facts_arrived():
    from hushh_mcp.one_adk.account_context_contract import ACCOUNT_CONTEXT_TOOL

    # The device channel answers "read_complete" whatever was inside it.
    for read, expected in ((False, "account.unavailable"), (True, "account.read")):
        state = _state()
        if read:
            chat_task_state.record_account_read(state)
        _record(state, name=ACCOUNT_CONTEXT_TOOL, status="read_complete", content_redacted=True)
        assert state[chat_task_state.STATE_CHAT_TRACE] == {expected: 1}


@pytest.mark.parametrize("force_digits", [False, True])
def test_the_turn_trace_never_shows_part_of_a_caller_chosen_id(caplog, monkeypatch, force_digits):
    from hushh_mcp.one_adk import agui_turn_timing
    from mcp_modules.log_redaction import SensitiveLogFilter, redact_log_value

    conversation_id = "zora@example.com"
    invocation_id = "zora.private"
    state = _state(**{"hussh:conversation_id": conversation_id})
    if force_digits:
        digits = {conversation_id: "012345678901", invocation_id: "987654321098"}
        monkeypatch.setattr(agui_turn_timing, "opaque_correlation_id", digits.__getitem__)
    with (
        caplog.filtering(SensitiveLogFilter()),
        caplog.at_level(logging.INFO, logger=chat_task_state.__name__),
        patch.object(chat_task_state.logger, "info", wraps=chat_task_state.logger.info) as info,
    ):
        chat_task_state.log_turn_trace(SimpleNamespace(state=state, invocation_id=invocation_id))

    # The log filter treats all-digit hex labels as phone numbers. Check the
    # producer's labels before filtering, and privacy on both sides of it.
    info.assert_called_once()
    template, *args = info.call_args.args
    raw = template % tuple(args)
    label_pattern = re.compile(r"\b(conversation|turn)=(\S+)")
    labels = label_pattern.findall(raw)
    assert labels == [
        ("conversation", agui_turn_timing.opaque_correlation_id(conversation_id)),
        ("turn", agui_turn_timing.opaque_correlation_id(invocation_id)),
    ]
    for _, label in labels:
        assert re.fullmatch(r"[0-9a-f]{12}", label)
    [line] = [r.getMessage() for r in caplog.records if "one.chat_turn_trace" in r.getMessage()]
    assert label_pattern.findall(line) == [(key, redact_log_value(value)) for key, value in labels]
    for private in ("zora", "example", "private"):
        assert private not in raw
        assert private not in line


def test_the_turn_trace_holds_counts_and_codes_but_no_personal_data(caplog):
    roster = {
        "owner_id": "owner",
        "conversation_id": "conversation-1",
        "session_id": "session",
        "action": "create",
        "expires_at": time.time() + 60,
        "guests": [
            {"name": "Ari", "email": "ari@example.com"},
            {"name": "Bo", "email": "", "lookup": PEOPLE[0]},
        ],
        "revision": 2,
        "proposal_id": "",
    }
    state = _state(
        **{
            "hussh:pkm_context": "PRIVATE MEMORY",
            chat_memory._REQUEST_BYTES_KEY: {"model": "gemini-helium", "bytes": 1},
        }
    )
    write_private(state, "calendar_guest_rosters", {"create": roster})
    _record(state, people=PEOPLE)
    with caplog.at_level(logging.INFO, logger=chat_task_state.__name__):
        chat_task_state.log_turn_trace(SimpleNamespace(state=state, invocation_id="turn-12345678"))
    [line] = [r.getMessage() for r in caplog.records if "one.chat_turn_trace" in r.getMessage()]
    for expected in (
        "model=gemini-helium",
        "status.ambiguous:1",
        "searched.people_on_hussh:1",
        "memory=supplied",
        "account_read=not_offered",
        "review_gate=blocked open_guests=1 guest_revision=2",
    ):
        assert expected in line
    assert "conversation=- " not in line and "turn=- " not in line
    for private in ("@", "Bo", "Ari", "Dev", "PRIVATE", "owner"):
        assert private not in line


def test_a_gemini_switch_keeps_the_history_estimate_with_a_wider_margin():
    state = {chat_memory._CALIBRATION_KEY: {"model": "gemini-helium", "bytes": 100, "tokens": 30}}

    def ratio(model):
        return chat_memory._calibration_ratio(SimpleNamespace(model=model), state)

    assert ratio("gemini-helium") == pytest.approx(0.345)
    assert ratio("gemini-4-hydrogen") == pytest.approx(0.345 * 1.25)
    assert ratio("another-provider-model") == 1.0


def test_held_task_persists_across_reloads_and_serializes_active_task():
    state = _state()
    ctx = SimpleNamespace(state=state, invocation_id="inv-1")
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="propose_calendar_reschedule"),
        ctx,
        {
            "status": "confirmation_required",
            "proposal_id": "gcal_12345",
            "executed": False,
            "plan": {
                "title": "Product Sync",
                "start_at": "2099-11-06T16:00:00Z",
                "end_at": "2099-11-06T16:30:00Z",
            },
            "people": [
                {"name": "Maya", "status": "settled", "email": "maya@example.com"},
            ],
        },
        args={"title": "Product Sync", "attendee_names": ["Maya"]},
    )
    # Survives temp: strip / reload (lives inside PRIVATE_CONTAINER) and never leaks raw email.
    reloaded = {k: v for k, v in state.items() if not k.startswith("temp:")}
    reloaded["temp:one_execution_surface"] = "typed_chat"
    assert PRIVATE_CONTAINER in reloaded
    assert "maya@example.com" not in json.dumps(reloaded)

    task = chat_task_state.get_held_task(reloaded.get)
    assert task is not None
    assert task.connector == "calendar"
    assert task.goal == "reschedule_calendar_event"
    assert task.event["proposal_id"] == "gcal_12345"
    assert task.pending_prerequisite["tool"] == "propose_calendar_reschedule"
    assert task.pending_prerequisite["executed"] is False

    facts = _facts(reloaded)
    assert facts["active_task"]["connector"] == "calendar"
    assert facts["active_task"]["goal"] == "reschedule_calendar_event"
    assert facts["active_task"]["pending_prerequisite"]["proposal_id"] == "gcal_12345"
    assert "invocation_id" not in facts["active_task"]["pending_prerequisite"]


def test_held_task_clears_on_completion_expiry_and_typed_topic_change():
    # 1. Clears on completion when no deferred_followup remains.
    state = _state()
    ctx1 = SimpleNamespace(state=state, invocation_id="inv-1")
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="propose_calendar_reschedule"),
        ctx1,
        {"status": "confirmation_required", "proposal_id": "gcal_1", "executed": False},
        args={"title": "Sync"},
    )
    assert chat_task_state.get_held_task(state.get) is not None
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="confirm_prepared_calendar_proposal"),
        SimpleNamespace(state=state, invocation_id="inv-2"),
        {"status": "executed", "proposal_id": "gcal_1", "executed": True},
    )
    assert chat_task_state.get_held_task(state.get) is None

    # 2. Clears on expiry.
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="propose_location_action"),
        SimpleNamespace(state=state, invocation_id="inv-3"),
        {"status": "proposal_ready", "executed": False},
        args={"action": "share_private"},
    )
    raw = read_private(state.get, "held_task")
    raw["task"]["expires_at"] = time.time() - 5
    write_private(state, "held_task", raw)
    assert chat_task_state.get_held_task(state.get) is None

    # 3. Clears on explicit topic change (unrelated primary domain tool on a later turn, zero overlap).
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="propose_calendar_event"),
        SimpleNamespace(state=state, invocation_id="inv-4"),
        {
            "status": "input_required",
            "people": [{"name": "Ankit", "status": "not_found"}],
            "plan": {"title": "Sprint Review"},
        },
        args={"title": "Sprint Review", "attendee_names": ["Ankit"]},
    )
    assert chat_task_state.get_held_task(state.get) is not None
    # Supporting people lookup on a later turn does NOT clear the active calendar task.
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="list_my_connections"),
        SimpleNamespace(state=state, invocation_id="inv-5"),
        {"status": "ok", "people": [{"name": "Ankit", "status": "address_from_history"}]},
        args={"query": "Ankit"},
    )
    bridged = chat_task_state.get_held_task(state.get)
    assert bridged is not None and bridged.connector == "calendar"
    # Switching to an unrelated primary domain tool (finance) with zero overlap clears it.
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="get_market_quotes"),
        SimpleNamespace(state=state, invocation_id="inv-6"),
        {"status": "ok", "quotes": [{"ticker": "NVDA", "price": 140.0}]},
        args={"tickers": ["NVDA"]},
    )
    assert chat_task_state.get_held_task(state.get) is None


def test_completion_matching_requires_proposal_or_event_match_never_bare_connector():
    state = _state()
    ctx1 = SimpleNamespace(state=state, invocation_id="inv-1")
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="propose_calendar_reschedule"),
        ctx1,
        {"status": "confirmation_required", "proposal_id": "gcal_waiting_1"},
        args={"event_id": "evt-waiting-1", "title": "Maya Sync", "attendee_names": ["Maya"]},
    )
    # Unrelated Calendar read tool answering "completed" MUST NOT wipe the waiting task.
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="calendar_events"),
        SimpleNamespace(state=state, invocation_id="inv-2"),
        {"status": "completed", "events": []},
    )
    assert chat_task_state.get_held_task(state.get).pending_prerequisite["proposal_id"] == (
        "gcal_waiting_1"
    )
    # A different Calendar proposal answering "confirmed" MUST NOT wipe the waiting task.
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="confirm_prepared_calendar_proposal"),
        SimpleNamespace(state=state, invocation_id="inv-3"),
        {"status": "confirmed", "already_confirmed": True, "proposal_id": "gcal_other_2"},
    )
    assert chat_task_state.get_held_task(state.get).pending_prerequisite["proposal_id"] == (
        "gcal_waiting_1"
    )
    # Exact proposal_id confirmation clears it cleanly.
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="confirm_prepared_calendar_proposal"),
        SimpleNamespace(state=state, invocation_id="inv-4"),
        {"status": "confirmed", "already_confirmed": True, "proposal_id": "gcal_waiting_1"},
    )
    assert chat_task_state.get_held_task(state.get) is None


def _mail_state():
    from hushh_mcp.services.email_delegated_read import make_mail_read_offer

    state = _state()
    state["hussh:mail_read_offer"] = make_mail_read_offer(
        {
            "account": "default",
            "mailbox": "inbox",
            "message_ids": ["ma", "mb"],
            "thread_ids": ["private_a", "private_b"],
            "ordinal_accounts": ["default", "work"],
            "pod_credential_id": "credential_one",
        },
        owner_id="owner",
        conversation_id="conversation-1",
    )
    return state


@pytest.mark.parametrize("model", ["gemini-4-hydrogen", "gemini-helium"])
def test_held_mail_targets_survive_reopen_only_for_the_current_owner_and_offer(model):
    """A Mail follow-up keeps its exact selection without putting IDs in the prompt or card."""
    from google.adk.sessions import Session
    from google.genai import types

    from hushh_mcp.one_adk import agent_tree
    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
    from hushh_mcp.services.email_delegated_read import current_mail_read_offer

    state = _mail_state()
    _record(state, name="ask_email_agent", status="ok")
    saved = durable_external_read_projection(
        Session(app_name="one", user_id="owner", id="conversation-1", state=state)
    )
    restored = json.loads(json.dumps(saved.state))
    restored["temp:one_execution_surface"] = "typed_chat"
    raw = restored["hussh:mail_read_offer"]
    offer = current_mail_read_offer(raw, owner_id="owner", conversation_id="conversation-1")
    assert offer is not None
    assert (offer.message_id_at(2), offer.thread_id_at(2), offer.account_id_at(2)) == (
        "mb",
        "private_b",
        "work",
    )
    assert _facts(restored)["active_task"]["mail_count"] == 2
    blocks = build_one_instruction_blocks(
        SimpleNamespace(state=restored),
        base_text_identity="root",
        base_voice_identity="voice",
        model_name=model,
    )
    assert "mail_brief" in blocks.volatile and "mail_brief" not in blocks.stable
    restored["temp:hussh:split_dynamic_context"] = True
    request = SimpleNamespace(
        contents=[types.Content(role="user", parts=[types.Part(text="Which can wait?")])],
        model=model,
    )
    agent_tree.inject_dynamic_turn_context_before_model(SimpleNamespace(state=restored), request)
    text = request.contents[-1].parts[-1].text
    assert "mail_brief" in text
    for secret in ("private_b", "credential_one"):
        assert secret not in text + blocks.volatile + json.dumps(_public_state(restored))
        assert secret not in json.dumps(read_private(restored.get, "held_task"))
    for change in (
        {"hussh:conversation_id": "other"},
        {"hussh:user_id": "other"},
        {"temp:one_execution_surface": "voice"},
        {"hussh:mail_read_offer": None},
        {"hussh:mail_read_offer": {**raw, "message_ids": ["mb", "ma"]}},
        {"hussh:mail_read_offer": {**raw, "ordinal_accounts": ["work", "default"]}},
        {"hussh:mail_read_offer": {**raw, "pod_credential_id": "credential_two"}},
    ):
        assert "mail_brief" not in chat_task_state.chat_task_instruction({**restored, **change}.get)
    assert chat_task_state.get_held_task(restored.get, now=time.time() + 3601) is None


def test_mixed_day_clears_mail_selection_without_replacing_the_pending_move():
    """One current approval survives read-only turns and only its own receipt can settle it."""
    state = _mail_state()
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="propose_calendar_reschedule"),
        SimpleNamespace(state=state, invocation_id="move"),
        {
            "status": "confirmation_required",
            "proposal_id": "gcal_current",
            "plan": {"start_at": "2099-11-06T22:00:00Z"},
        },
        args={"start_at": "2099-11-06T17:00:00Z", "proposal_id": "gcal_unverified"},
    )
    original = chat_task_state.get_held_task(state.get)
    assert original.event["start_at"] == "2099-11-06T22:00:00Z"
    assert original.pending_prerequisite["proposal_id"] == "gcal_current"
    _record(state, name="ask_email_agent", status="ok")
    restored = json.loads(json.dumps(state))
    assert _facts(restored)["active_task"]["active_domain"] == "mail_brief"
    _record(restored, name="read_my_day", status="ok")
    assert restored["hussh:mail_read_offer"] is None
    assert _facts(restored)["active_task"]["active_domain"] == "day_brief"
    assert "mail_count" not in _facts(restored)["active_task"]
    task = chat_task_state.get_held_task(restored.get)
    assert task.connector == "calendar" and task.expires_at == original.expires_at
    assert task.pending_prerequisites == original.pending_prerequisites
    # A rollback to a strict earlier reader must still see the proposal.
    old = read_private(restored.get, "held_task")["task"]
    assert "brief" not in old
    assert (
        chat_task_state.HeldTask.model_validate(old).pending_prerequisites
        == task.pending_prerequisites
    )
    chat_task_state.record_chat_task_facts(
        SimpleNamespace(name="confirm_prepared_calendar_proposal"),
        SimpleNamespace(state=restored, invocation_id="confirmation"),
        {"status": "confirmed", "proposal_id": "gcal_other"},
        args={"proposal_id": "gcal_current"},
    )
    assert (
        chat_task_state.get_held_task(restored.get).pending_prerequisites
        == task.pending_prerequisites
    )
    assert (
        chat_task_state.settle_held_task_prerequisite(
            restored, proposal_id="gcal_current", outcome="cancelled"
        )
        is None
    )


def test_unbound_brief_and_legacy_pointer_cannot_restore_or_replace_review_authority():
    """Old flat task state and an empty thread never give a Mail hint or an approval."""
    state = _mail_state()
    write_private(
        state,
        "held_task",
        {
            "binding": ["owner", "conversation-1"],
            "active_domain": "mail_brief",
            "expires_at": time.time() + 10,
        },
    )
    assert chat_task_state.get_held_task(state.get) is None
    state["hussh:conversation_id"] = ""
    assert (
        chat_task_state.save_held_task(state, chat_task_state.HeldTask(connector="gmail")) is None
    )
    _record(state, name="read_my_day", status="ok")
    assert chat_task_state.get_held_task(state.get) is None
    assert state["hussh:mail_read_offer"]


def test_brief_loss_never_drops_a_calendar_receipt_or_revives_an_old_ordinal():
    """An invalid hint or revoked Mail offer must leave the held proposal intact."""
    state = _mail_state()
    _record(
        state,
        name="propose_calendar_event",
        status="confirmation_required",
        proposal_id="gcal_held",
    )
    _record(state, name="ask_email_agent", status="ok")
    assert _facts(state)["active_task"]["mail_count"] == 2
    restored = json.loads(json.dumps(state))
    read_private(restored.get, "held_task")["brief"] = {"domain": "unknown"}
    for status in ("connection_changed", "no_match"):
        _record(state, name="ask_email_agent", status=status)
        assert state["hussh:mail_read_offer"] is None
    for candidate in (state, restored):
        task = _facts(candidate)["active_task"]
        assert task["pending_prerequisite"]["proposal_id"] == "gcal_held"
        assert "mail_count" not in task and "active_domain" not in task
