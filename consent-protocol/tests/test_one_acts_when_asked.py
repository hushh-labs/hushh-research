"""One does reversible in-app steps when the owner asks in their own typed message.

Opening a screen, switching chats and starting a new chat are things a person
does with one tap and can undo with one tap. In the owner's own typed turn One
runs them directly. The confirmation card stays whenever this invocation has
read text the owner did not write (mail, documents, calendar, other chats, a
connector probe), whenever the surface is not the owner's typed chat, and
whenever the invocation cannot be identified.
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from google.adk.sessions import Session

from hushh_mcp.one_adk import pod_chat_tools
from hushh_mcp.one_adk.action_tools import run_app_action
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_CALENDAR_REVIEW_EPOCH,
    STATE_CHAT_INSPECTION,
    STATE_EXECUTION_SURFACE,
    STATE_EXTERNAL_READ,
    STATE_OWNER_AVAILABILITY_ONLY,
    STATE_PROBE_UNTRUSTED,
    STATE_RECEIPT_HANDBACK,
    owner_typed_turn_untainted,
)
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID

_INVOCATION = "inv_owner_turn"


def _ctx(
    extra: dict[str, Any] | None = None,
    *,
    surface: str = "typed_chat",
    invocation: str | None = _INVOCATION,
) -> SimpleNamespace:
    state: dict[str, Any] = {
        STATE_EXECUTION_SURFACE: surface,
        STATE_USER_ID: "owner_1",
        "hussh:conversation_id": "conv_here",
    }
    state.update(extra or {})
    return SimpleNamespace(user_id="owner_1", state=state, invocation_id=invocation, session=None)


_TAINTS: dict[str, dict[str, Any]] = {
    "mail_or_drive_read": {STATE_EXTERNAL_READ: _INVOCATION},
    "calendar_text_read": {STATE_CALENDAR_REVIEW_EPOCH: {"invocation": _INVOCATION, "epoch": 1}},
    "connector_probe": {STATE_PROBE_UNTRUSTED: _INVOCATION},
    "other_chat_inspected": {STATE_CHAT_INSPECTION: _INVOCATION},
    "receipt_handback": {STATE_RECEIPT_HANDBACK: _INVOCATION},
    # An owner-availability-only read is still a read in this invocation.
    "owner_availability_read": {
        STATE_EXTERNAL_READ: _INVOCATION,
        STATE_OWNER_AVAILABILITY_ONLY: _INVOCATION,
    },
}


def test_owner_typed_turn_signal_is_strict():
    assert owner_typed_turn_untainted(_ctx()) is True
    # A previous invocation's read does not taint this owner's new message.
    assert owner_typed_turn_untainted(_ctx({STATE_EXTERNAL_READ: "inv_earlier"})) is True
    for name, taint in _TAINTS.items():
        assert owner_typed_turn_untainted(_ctx(taint)) is False, name
    for surface in ("voice", "scheduled_task", "live_audio"):
        assert owner_typed_turn_untainted(_ctx(surface=surface)) is False, surface
    assert owner_typed_turn_untainted(_ctx(invocation=None)) is False
    assert owner_typed_turn_untainted(_ctx(invocation="")) is False


@pytest.mark.asyncio
async def test_owner_asked_navigation_runs_without_a_card():
    ctx = _ctx()
    result = await run_app_action("route.profile", {}, ctx)
    assert result["status"] == "ready_to_run"
    assert result["directive"]["needsConfirmation"] is False
    # The app opens it after the reply settles, so One may not claim it is open.
    message = result["message"].lower()
    assert "when your reply finishes" in message
    assert "already open" in message
    assert "confirm" not in message


@pytest.mark.asyncio
@pytest.mark.parametrize("taint", sorted(_TAINTS))
async def test_navigation_after_untrusted_content_keeps_the_card(taint: str):
    result = await run_app_action("route.profile", {}, _ctx(_TAINTS[taint]))
    assert result["status"] == "confirm_pending"
    assert result["directive"]["needsConfirmation"] is True


@pytest.mark.asyncio
async def test_navigation_without_an_identified_owner_turn_keeps_the_card():
    result = await run_app_action("route.profile", {}, _ctx(invocation=None))
    assert result["status"] == "confirm_pending"
    assert result["directive"]["needsConfirmation"] is True


@pytest.mark.asyncio
async def test_voice_navigation_is_unchanged():
    result = await run_app_action("route.profile", {}, _ctx(surface="voice"))
    assert result["status"] == "ready_to_run"
    assert result["directive"]["needsConfirmation"] is False


def _sessions() -> Any:
    rows = {
        "conv_tax": Session(
            id="conv_tax",
            app_name="hussh_one",
            user_id="owner_1",
            state={"hussh:thread_title": "Tax Planning"},
        ),
        "conv_foreign": Session(
            id="conv_foreign",
            app_name="hussh_one",
            user_id="someone_else",
            state={"hussh:thread_title": "Not yours"},
        ),
    }

    async def get_session(*, app_name: str, user_id: str, session_id: str) -> Session | None:
        row = rows.get(session_id)
        if row is None or row.app_name != app_name or row.user_id != user_id:
            return None
        return row

    return SimpleNamespace(get_session=get_session)


def _access() -> pod_chat_tools.PodChatSessionAccess:
    return pod_chat_tools.PodChatSessionAccess(
        owner_id="owner_1",
        sessions=_sessions(),
        require_access=AsyncMock(),
        main_conversation_id="conv_main",
    )


@pytest.mark.asyncio
async def test_owner_asked_switch_and_new_chat_run_without_a_card():
    ctx = _ctx()
    with pod_chat_tools.pod_chat_session_scope(_access()):
        switched = await pod_chat_tools.switch_chat("conv_tax", ctx)
    assert switched["status"] == "ok"
    payload = ctx.state[f"{STATE_PENDING_DIRECTIVE}:chat_switch"]["payload"]
    assert payload["needsConfirmation"] is False
    assert switched["directive"]["payload"]["needsConfirmation"] is False
    assert "confirm" not in switched["message"].lower()
    assert "when your reply finishes" in switched["message"].lower()

    started = await pod_chat_tools.start_new_chat(ctx, title="Roadmap")
    assert started["status"] == "ok"
    assert ctx.state[f"{STATE_PENDING_DIRECTIVE}:chat_new"]["payload"]["needsConfirmation"] is False
    assert "confirm" not in started["message"].lower()


@pytest.mark.asyncio
@pytest.mark.parametrize("taint", sorted(_TAINTS))
async def test_chat_navigation_after_untrusted_content_keeps_the_card(taint: str):
    ctx = _ctx(_TAINTS[taint])
    with pod_chat_tools.pod_chat_session_scope(_access()):
        switched = await pod_chat_tools.switch_chat("conv_tax", ctx)
    assert switched["directive"]["payload"]["needsConfirmation"] is True
    assert "confirm" in switched["message"].lower()
    started = await pod_chat_tools.start_new_chat(ctx)
    assert started["directive"]["payload"]["needsConfirmation"] is True
    assert "confirm" in started["message"].lower()


@pytest.mark.asyncio
async def test_switch_never_opens_another_owners_chat():
    ctx = _ctx()
    with pod_chat_tools.pod_chat_session_scope(_access()):
        result = await pod_chat_tools.switch_chat("conv_foreign", ctx)
    assert result["status"] == "not_found"
    assert f"{STATE_PENDING_DIRECTIVE}:chat_switch" not in ctx.state


@pytest.mark.asyncio
async def test_chat_navigation_is_typed_chat_only():
    ctx = _ctx(surface="scheduled_task")
    with pod_chat_tools.pod_chat_session_scope(_access()):
        assert (await pod_chat_tools.switch_chat("conv_tax", ctx))["status"] == "blocked"
    assert (await pod_chat_tools.start_new_chat(ctx))["status"] == "blocked"


def test_gmail_skill_opens_the_connection_with_the_real_action():
    from pathlib import Path

    from hushh_mcp.services.action_gateway import get_action_gateway_action

    skill = (
        Path(__file__).resolve().parents[1]
        / "hushh_mcp/agents/one/skills/gmail-correspondence/SKILL.md"
    ).read_text(encoding="utf-8")
    assert 'run_app_action("route.mail_connections")' in skill
    assert "Connections -> Gmail" not in skill
    entry = get_action_gateway_action("route.mail_connections")
    assert entry is not None
    assert entry["execution_policy"] == "allow_direct"
    assert entry["execution_target"]["status"] == "wired"
