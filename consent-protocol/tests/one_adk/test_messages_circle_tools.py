"""Unit tests for MessagesAndCircleToolset recipient checks and exception telemetry."""

from __future__ import annotations

import logging
from types import SimpleNamespace
from typing import Any

import pytest

from hushh_mcp.one_adk import messages_circle_tools as mct


class _FakeMessagesPort:
    def __init__(self, payload: dict[str, Any] | Exception) -> None:
        self._payload = payload

    async def read_messages(self, owner_id: str) -> dict[str, Any]:
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class _FakeCirclePort:
    def __init__(self, payload: dict[str, Any] | Exception) -> None:
        self._payload = payload

    async def read_circle_chat(self, owner_id: str) -> dict[str, Any]:
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


def _ctx(owner_id: str = "owner-1") -> Any:
    return SimpleNamespace(
        state={mct.STATE_USER_ID: owner_id, mct.STATE_EXECUTION_SURFACE: "typed_chat"}
    )


@pytest.mark.asyncio
async def test_propose_send_message_blocks_non_connected_circle_member() -> None:
    circle_state = {
        "circles": [
            {
                "circleId": "circle-1",
                "name": "Team",
                "memberCount": 2,
                "members": [
                    {"isSelf": True, "displayName": "Owner", "personRef": "self-ref"},
                    {
                        "isSelf": False,
                        "displayName": "Priya Nair",
                        "personRef": "priya-ref",
                        "relationship": "none",
                    },
                ],
            }
        ]
    }
    with mct.pod_messages_circle_scope(
        messages_port=_FakeMessagesPort({"conversations": []}),
        circle_chat_port=_FakeCirclePort(circle_state),
    ):
        result = await mct.propose_send_message("Priya Nair", "Hello", _ctx())
    assert result["status"] == "blocked"
    assert result["code"] == "DIRECT_MESSAGE_DISCONNECTED"
    assert result["sent"] is False


@pytest.mark.asyncio
async def test_messages_circle_tools_log_exception_type_on_feed_failure(
    caplog: pytest.LogCaptureFixture,
) -> None:
    with (
        caplog.at_level(logging.WARNING, logger=mct.logger.name),
        mct.pod_messages_circle_scope(
            messages_port=_FakeMessagesPort(RuntimeError("boom")),
        ),
    ):
        result = await mct.list_recent_messages(_ctx())
    assert result["status"] == "unavailable"
    assert any(
        "list_recent_messages_failed error=RuntimeError" in rec.message for rec in caplog.records
    )


@pytest.mark.asyncio
async def test_message_times_are_on_the_owners_clock() -> None:
    """A 04:49 message in Kolkata is stored as 23:19 UTC the previous day."""
    sent = "2026-12-21T23:19:00+00:00"
    local = "2026-12-22T04:49:00+05:30"
    message = {"content": "See you", "createdAt": sent, "editedAt": sent}
    recent = {"recentMessages": [message]}
    chat = {"peerDisplayName": "Priya Nair", "lastMessageAt": sent, "latestMessage": message}
    ctx = _ctx()
    ctx.state["hussh:timezone"] = "Asia/Kolkata"
    with mct.pod_messages_circle_scope(
        messages_port=_FakeMessagesPort({"conversations": [chat | recent]}),
        circle_chat_port=_FakeCirclePort({"circles": [{"name": "Team"} | recent]}),
    ):
        (thread,) = (await mct.list_recent_messages(ctx))["threads"]
        (shown,) = (await mct.read_message_thread("Priya Nair", ctx))["messages"]
        (in_circle,) = (await mct.list_circle_messages(ctx, "Team"))["messages"]
        (circle,) = (await mct.list_circle_messages(ctx))["circles"]
    assert thread["last_message_at"] == local
    restated = message | {"createdAt": local, "editedAt": local}
    for seen in (thread["latest_message"], shown, in_circle, *circle["recent_messages"]):
        assert seen == restated


@pytest.mark.parametrize(
    ("zone", "stored", "shown"),
    [
        # The same zone on either side of a daylight-saving change.
        ("America/New_York", "2026-03-08T06:30:00+00:00", "2026-03-08T01:30:00-05:00"),
        ("America/New_York", "2026-03-08T07:30:00+00:00", "2026-03-08T03:30:00-04:00"),
        # An unknown zone stays in UTC, and a time that cannot be placed is left alone.
        ("", "2026-12-21T23:19:00+00:00", "2026-12-21T23:19:00+00:00"),
        ("Not/AZone", "2026-12-21T23:19:00+00:00", "2026-12-21T23:19:00+00:00"),
        ("Asia/Kolkata", "2026-12-21T23:19:00", "2026-12-21T23:19:00"),
        ("Asia/Kolkata", "yesterday", "yesterday"),
    ],
)
def test_owner_time_is_exact_or_left_alone(zone: str, stored: str, shown: str) -> None:
    ctx = _ctx()
    ctx.state["hussh:timezone"] = zone
    assert mct._in_owner_time({"createdAt": stored}, ctx) == {"createdAt": shown}


@pytest.mark.asyncio
async def test_circle_chat_tools_exclude_system_circles_while_roster_keeps_them() -> None:
    """Messages UI hides Trusted/SMS system circles; chat tools must match that count."""
    circle_state = {
        "circles": [
            {
                "circleId": "c-friends",
                "name": "Friends",
                "isSystem": False,
                "systemKind": None,
                "memberCount": 2,
                "unreadCount": 2,
                "members": [
                    {"isSelf": True, "displayName": "Owner", "personRef": "self-ref"},
                    {"isSelf": False, "displayName": "Priya Nair", "personRef": "priya-ref"},
                ],
                "recentMessages": [],
            },
            {
                "circleId": "c-trusted",
                "name": "Trusted Circle",
                "isSystem": True,
                "systemKind": "trusted",
                "memberCount": 2,
                "unreadCount": 5,
                "members": [
                    {"isSelf": True, "displayName": "Owner", "personRef": "self-ref"},
                    {"isSelf": False, "displayName": "Priya Nair", "personRef": "priya-ref"},
                ],
                "recentMessages": [],
            },
            {
                "circleId": "c-sms",
                "name": "SMS Circle",
                "isSystem": False,
                "systemKind": "sms",
                "memberCount": 1,
                "unreadCount": 1,
                "members": [{"isSelf": True, "displayName": "Owner", "personRef": "self-ref"}],
                "recentMessages": [],
            },
        ]
    }
    with mct.pod_messages_circle_scope(circle_chat_port=_FakeCirclePort(circle_state)):
        overview = await mct.list_circle_messages(_ctx())
        trusted_chat = await mct.list_circle_messages(_ctx(), "Trusted Circle")
        trusted_send = await mct.propose_send_circle_message("Trusted Circle", "Hi", _ctx())
        trusted_roster = await mct.list_circle_members(_ctx(), "Trusted Circle")

    assert overview["status"] == "ok"
    assert overview["count"] == 1
    assert overview["unread_count"] == 2
    assert [c["circle_name"] for c in overview["circles"]] == ["Friends"]
    assert trusted_chat["status"] == "not_found"
    assert trusted_send["status"] == "not_found"
    assert trusted_roster["status"] == "ok"
    assert trusted_roster["circle_name"] == "Trusted Circle"


@pytest.mark.asyncio
async def test_an_approved_guest_never_becomes_a_different_message_recipient(monkeypatch):
    """A matching display name cannot override the guest's verified person reference."""
    from hushh_mcp.one_adk import email_draft_recipients, people_context

    context = _ctx()
    context.state["hussh:conversation_id"] = "one"
    rows = [
        {"displayName": "Girisangar J", "publicPersonRef": "right", "email": "giri@example.invalid"}
    ]
    monkeypatch.setattr(email_draft_recipients, "_active_connections", lambda _: rows)
    monkeypatch.setattr(mct, "always_allowed", lambda *_: True)
    people_context.remember_person(
        context,
        "owner-1",
        "Giri",
        "giri@example.invalid",
        "Girisangar J",
        connection=True,
        person_ref="right",
    )
    conv = {
        "peerPersonRef": "wrong",
        "peerDisplayName": "Giri Other",
        "conversationId": "wrong-chat",
        "canSend": True,
    }
    with mct.pod_messages_circle_scope(
        messages_port=_FakeMessagesPort({"conversations": [conv]}),
        circle_chat_port=_FakeCirclePort({"circles": []}),
    ):
        result = await mct.propose_send_message("Giri", "Hi", context)
        assert (
            result["recipient_person_ref"] == "right"
            and not result["sent"]
            and result["conversation_id"] is None
        )
        assert "alwaysAllowed" not in result["directive"]["payload"]
        assert (await mct.propose_send_message("Giri", "Hi", context, thread_id="wrong-chat"))[
            "status"
        ] == "blocked"
        rows[0]["publicPersonRef"] = "different"
        assert (await mct.propose_send_message("Giri", "Hi", context))["status"] == "blocked"
        rows.clear()
        assert (await mct.propose_send_message("Giri", "Hi", context))["status"] == "blocked"


@pytest.mark.asyncio
async def test_unavailable_intent_requires_a_tap_even_with_standing_approval(monkeypatch):
    """A failed interpretation can offer a review but cannot activate delivery."""
    from unittest.mock import AsyncMock

    from google.genai import types

    from hushh_mcp.one_adk import turn_dispatch

    ctx = _ctx()
    ctx.invocation_id = "one"
    ctx.user_content = types.Content(role="user", parts=[types.Part(text="Message Maya and Team")])
    ctx.state["hussh:conversation_id"] = "chat"
    ctx.state["temp:one_verified_approvals"] = ["direct_messages"]
    peer = {"personRef": "maya", "displayName": "Maya", "relationship": "connected"}
    thread = {
        "peerDisplayName": "Maya",
        "conversationId": "direct",
        "peerPersonRef": "maya",
        "canSend": True,
    }
    circle = {
        "circleId": "team",
        "name": "Team",
        "memberCount": 2,
        "members": [{"isSelf": True, "personRef": "me", "displayName": "Me"}, peer],
    }
    monkeypatch.setattr(turn_dispatch, "_read", AsyncMock(side_effect=TimeoutError()))
    with mct.pod_messages_circle_scope(
        messages_port=_FakeMessagesPort({"conversations": [thread]}),
        circle_chat_port=_FakeCirclePort({"circles": [circle]}),
    ):
        ordinary = await mct.propose_send_message("Maya", "Hi", ctx)
        assert ordinary["directive"]["payload"]["alwaysAllowed"] is True
        for fn, target in (
            (mct.propose_send_message, "Maya"),
            (mct.propose_send_circle_message, "Team"),
        ):
            tool = SimpleNamespace(name=fn.__name__)
            assert await turn_dispatch.before_dispatch(tool, {}, ctx) is None
            card = await fn(target, "Hi", ctx)
            assert card["status"] == "confirmation_required" and card["sent"] is False
            payload = card["directive"]["payload"]
            assert payload["trustedActivationRequired"] is True
            assert "alwaysAllowed" not in payload
