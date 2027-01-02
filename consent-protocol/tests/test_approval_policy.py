"""Which chat actions run at once, which take a yes, and which only a tap approves."""

from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from google.adk.events import Event
from google.genai import types

from api.routes.one.agent_context import sanitize_voice_settings
from hushh_mcp.one_adk import approval_policy as policy
from hushh_mcp.one_adk import tasks_feed_tools
from hushh_mcp.one_adk.action_card_history import turn_action_cards
from hushh_mcp.one_adk.action_tools import run_app_action, start_app_goal
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    STATE_PROBE_UNTRUSTED,
)
from hushh_mcp.one_adk.goal_plan_proposal import (
    goal_plan_proposal_from_result,
    review_saved_goal_workspace,
)
from hushh_mcp.one_adk.native_chat_output import _validate_client_directive
from hushh_mcp.one_adk.state_keys import (
    STATE_PENDING_DIRECTIVE,
    STATE_USER_ID,
    STATE_VOICE_CONTEXT,
)
from hushh_mcp.one_adk.workspace_mcp_tools import WORKSPACE_CHAT_ADMISSION_STATE

_REGISTRY = (
    Path(__file__).resolve().parents[2] / "hushh-webapp/lib/agent/approval-policy.ts"
).read_text()


def _ctx(
    *, settings: dict[str, Any] | None = None, surface: str = "typed_chat", read: bool = False
) -> SimpleNamespace:
    state: dict[str, Any] = {
        STATE_USER_ID: "owner",
        STATE_EXECUTION_SURFACE: surface,
        WORKSPACE_CHAT_ADMISSION_STATE: True,
        STATE_VOICE_CONTEXT: {
            "screen": "chat",
            "available_action_ids": [],
            "voice_settings": settings or {},
        },
    }
    if read:
        state[STATE_PROBE_UNTRUSTED] = "turn-1"
    return SimpleNamespace(
        invocation_id="turn-1",
        user_id="owner",
        state=state,
        session=SimpleNamespace(id="session-1"),
    )


def test_the_server_copy_matches_the_apps_list() -> None:
    body = _REGISTRY.split("export const APPROVAL_POLICY", 1)[1].split("\n};", 1)[0]
    rows = dict(re.findall(r'^  "([a-z_.]+)": (.+),$', body, re.M))
    auto = {action for action, rule in rows.items() if rule == "auto"}
    smart = {
        action: rule.split('"')[1] for action, rule in rows.items() if rule.startswith("smart(")
    }
    always = {rule.split('"')[1] for rule in rows.values() if "always: true" in rule}

    assert len(rows) == 86
    assert auto == policy.AUTO_EXECUTE_ACTIONS
    assert smart == policy.SMART_APPROVAL_ACTIONS
    assert always == policy.ALWAYS_ALLOW_CATEGORIES
    for action, rule in rows.items():
        if rule == "strict" or rule.startswith("directional"):
            assert policy.approval_tier(action) == "strict_tap_only", action

    location = _REGISTRY.split("const LOCATION_AUTO", 1)[1].split("]);", 1)[0]
    assert set(re.findall(r'"([a-z_]+)"', location)) == policy.AUTO_EXECUTE_LOCATION_ACTIONS


@pytest.mark.parametrize("action", ["", "something.new", "connected_systems.chat.turn"])
def test_an_action_nobody_classified_needs_a_tap(action: str) -> None:
    assert policy.approval_tier(action) == "strict_tap_only"
    assert not policy.runs_when_asked(_ctx(), action)


@pytest.mark.parametrize(
    ("action", "slots", "tier"),
    [
        ("location.set_sharing_enabled", {"enabled": False}, "auto_execute"),
        ("location.set_sharing_enabled", {"enabled": True}, "strict_tap_only"),
        ("location.set_sharing_enabled", {}, "strict_tap_only"),
        ("location.set_auto_share", {"enabled": "off"}, "auto_execute"),
        ("location.set_auto_share", {"enabled": "on"}, "strict_tap_only"),
        ("location.set_precision", {"precision": "approximate"}, "auto_execute"),
        ("location.set_precision", {"precision": "precise"}, "strict_tap_only"),
        # The server does not know when the share ends now, so it never guesses "shorter".
        ("location.change_share_duration", {"duration_hours": 1}, "strict_tap_only"),
    ],
)
def test_turning_a_location_setting_down_is_automatic_and_up_needs_a_tap(action, slots, tier):
    assert policy.approval_tier(action, slots) == tier


def test_only_the_owners_own_untouched_typed_words_skip_the_question() -> None:
    assert policy.runs_when_asked(_ctx(), "tasks.remove")
    assert not policy.runs_when_asked(_ctx(read=True), "tasks.remove")
    assert not policy.runs_when_asked(_ctx(surface="live_voice"), "tasks.remove")
    assert not policy.runs_when_asked(
        _ctx(settings={"require_tap_confirmation": True}), "tasks.remove"
    )


def test_always_allow_never_covers_an_action_that_needs_a_tap() -> None:
    tampered = {
        "always_allow": ["connect_requests", "circle_messages", "location.share_selected", "wallet"]
    }
    assert sanitize_voice_settings(tampered)["always_allow"] == ["connect_requests"]
    assert "always_allow" not in sanitize_voice_settings({})

    context = _ctx(settings=tampered)
    assert not policy.always_allowed(context, "connect.send_request")
    context.state["temp:one_verified_approvals"] = ["connect_requests"]
    assert policy.always_allowed(context, "connect.send_request")
    tainted = _ctx(settings=tampered, read=True)
    tainted.state["temp:one_verified_approvals"] = ["connect_requests"]
    assert not policy.always_allowed(tainted, "connect.send_request")
    assert not policy.always_allowed(_ctx(), "connect.send_request")
    for action in (
        "circle_chat.send",
        "location.share_selected",
        "wallet.reveal",
        "profile.delete_account",
        "tasks.remove",
        "unknown.action",
    ):
        assert not policy.always_allowed(context, action), action


@pytest.mark.asyncio
async def test_remove_my_task_runs_without_a_card_unless_other_text_was_read() -> None:
    port = SimpleNamespace(
        get_task=AsyncMock(return_value={"task_id": "t1", "title": "Grocery"}),
        remove_task=AsyncMock(return_value=True),
    )
    for read, asks in ((False, False), (True, True)):
        context = _ctx(read=read)
        with patch.object(tasks_feed_tools, "_active_tasks_port", return_value=port):
            result = await tasks_feed_tools.propose_remove_task("t1", context)
        payload = context.state[f"{STATE_PENDING_DIRECTIVE}:tasks_remove"]["payload"]
        assert payload["needsConfirmation"] is asks
        assert result["removed"] is False
        assert (result["status"] == "confirmation_required") is asks
        assert ("Do not say it is done" in result["message"]) is not asks


@pytest.mark.asyncio
async def test_cancel_my_request_runs_from_chat_and_reaches_the_app() -> None:
    context = _ctx()
    result = await run_app_action("connect.cancel_request", {"person": "Ankit"}, context)
    key = f"{STATE_PENDING_DIRECTIVE}:connect.cancel_request"
    directive = context.state[key]

    assert directive["payload"]["needsConfirmation"] is False
    assert "Do not say it is done" in result["next_step"]
    # The private chat only passes it on from the server's own state, never a tool's text.
    assert _validate_client_directive(directive, state_key=key) is not None
    assert _validate_client_directive(directive) is None


@pytest.mark.asyncio
async def test_accepting_a_request_asks_and_says_a_typed_yes_works() -> None:
    context = _ctx()
    result = await run_app_action("connect.accept_request", {"person": "Ankit"}, context)
    assert result["directive"]["needsConfirmation"] is True
    assert "say so in their own words" in result["next_step"]
    assert "one short question" in result["next_step"]


@pytest.mark.parametrize(
    ("action", "terms", "runs"),
    [
        ("stop", {}, True),
        ("decline", {}, True),
        ("disable_auto_approve", {}, True),
        # The app compares the end times and asks unless every share ends sooner.
        ("set_duration", {}, True),
        ("manage_places", {"place_op": "delete"}, True),
        ("manage_places", {"place_op": "save"}, False),
        ("manage_links", {"stop_all": True}, True),
        ("manage_links", {}, False),
        ("manage_circles", {"circle_op": "remove", "has_people": True}, True),
        ("manage_circles", {"circle_op": "add", "has_people": True}, False),
        ("manage_circles", {"circle_op": "create", "has_people": True}, False),
        ("manage_settings", {"precision": "city"}, True),
        ("manage_settings", {"precision": "precise"}, False),
        ("manage_settings", {"sharing_off": True}, True),
        ("share_live", {}, False),
        ("approve", {}, False),
        ("extend", {}, False),
        ("enable_auto_approve", {}, False),
        ("sos_stop", {}, False),
        ("ask", {}, False),
    ],
)
def test_a_location_card_runs_by_itself_only_to_give_less_away(action, terms, runs) -> None:
    assert policy.location_runs_when_asked(_ctx(), action, **terms) is runs
    assert not policy.location_runs_when_asked(_ctx(read=True), action, **terms)


@pytest.mark.asyncio
@pytest.mark.parametrize("action", sorted(policy.CHAT_CONNECTION_ACTIONS))
async def test_an_answer_to_a_connection_never_opens_connect_first(action: str) -> None:
    """The older journey route put an "Open Connect" card in front of what chat does itself."""
    context = _ctx()
    result = await start_app_goal(action, {"person": "Neelesh Rao"}, context)
    assert result["status"] in {"ready_to_run", "confirm_pending"}
    directive = context.state[f"{STATE_PENDING_DIRECTIVE}:{action}"]["payload"]
    assert directive["actionId"] == action
    assert directive["needsConfirmation"] is (action not in policy.AUTO_EXECUTE_ACTIONS)
    assert not any("route." in str(value) for value in context.state.values())


def _finish_task(context: SimpleNamespace, **request: str) -> dict[str, Any]:
    return review_saved_goal_workspace(
        request.get("target", "task"),
        request.get("intent", "complete"),
        request.get("query", "Buy shoes"),
        tool_context=context,
    )


def test_a_task_the_owner_finished_in_their_own_words_needs_no_card() -> None:
    result = _finish_task(_ctx())
    assert result["workspace"]["runs_now"] is True and "Do not say it is done" in result["message"]
    projected = goal_plan_proposal_from_result(result, workspace=True)
    assert projected["workspace"]["runs_now"] is True and "message" not in projected

    for context, request in (
        (_ctx(read=True), {}),
        (_ctx(settings={"require_tap_confirmation": True}), {}),
        (_ctx(), {"query": " "}),
        (_ctx(), {"intent": "view"}),
        (_ctx(), {"target": "goal"}),
    ):
        assert "runs_now" not in _finish_task(context, **request)["workspace"]


def test_chat_history_never_brings_back_the_right_to_run() -> None:
    event = Event(
        id="event-1",
        author="one",
        content=types.Content(
            role="user",
            parts=[
                types.Part.from_function_response(
                    name="review_saved_goal_workspace", response=_finish_task(_ctx())
                )
            ],
        ),
    )
    [card] = turn_action_cards([event], latest=True)
    assert card["payload"]["workspace"] == {
        "target": "task",
        "intent": "complete",
        "query": "Buy shoes",
    }


@pytest.mark.parametrize(
    "action, category",
    [
        ("connect.send_request", "connect_requests"),
        ("people.profile.connect", "connect_requests"),
        ("consent.request", "info_requests"),
        ("ria.client_workspace.request_access", "info_requests"),
        ("location.send_request", "location_requests"),
        ("messages.send_direct", "direct_messages"),
    ],
)
def test_verified_approval_never_overrides_taps_or_external_reads(action, category):
    for tap, read, expected in [(False, False, True), (True, False, False), (False, True, False)]:
        context = _ctx(settings={"require_tap_confirmation": tap}, read=read)
        context.state["temp:one_verified_approvals"] = [category]
        assert policy.always_allowed(context, action) is expected


@pytest.mark.parametrize("people", [["Menasri"], ["Menasri", "Pema"]])
def test_location_approval_only_covers_a_single_person(people):
    from hushh_mcp.one_adk import location_chat_proposal as location

    context = _ctx()
    context.state["temp:one_verified_approvals"] = ["location_requests"]
    context.state[location.STATE_LOCATION_CHAT_CONVERSATION] = True
    result = location.propose_location_action(
        action="ask",
        people=people,
        duration_hours=1,
        terms_check="as_requested",
        complete_turn=True,
        tool_context=context,
    )
    assert result["status"] == "proposal_ready"
    assert result.get("autoExecute", False) is (len(people) == 1)


@pytest.mark.parametrize("bad_type", [["gmail.create_todos"], {"type": "x"}, 7, None])
def test_a_malformed_card_is_skipped_and_the_next_one_shows(bad_type) -> None:
    from hushh_mcp.one_adk.native_chat_output import _read_directives

    def _event(delta):
        return SimpleNamespace(
            partial=False, id="e1", content=None, actions=SimpleNamespace(state_delta=delta)
        )

    good = {
        "kind": "action",
        "delegateAgentId": "agent_kai",
        "payload": {"type": "gmail.connect", "url": "/one/connectors", "label": "Connect Gmail"},
    }
    delta = {
        f"{STATE_PENDING_DIRECTIVE}:a_broken": {"kind": "action", "payload": {"type": bad_type}},
        f"{STATE_PENDING_DIRECTIVE}:b_good": good,
    }
    alone, _ = _read_directives(_event({f"{STATE_PENDING_DIRECTIVE}:b_good": good}))
    shown, _ = _read_directives(_event(delta))
    assert alone and shown == alone
