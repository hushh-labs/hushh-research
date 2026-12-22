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
    ctx = _ctx()
    ctx.state["hussh:timezone"] = "Asia/Kolkata"
    messages_port = _FakeMessagesPort(
        {
            "conversations": [
                {
                    "conversationId": "c-1",
                    "peerDisplayName": "Priya Nair",
                    "lastMessageAt": sent,
                    "latestMessage": message,
                    "recentMessages": [message],
                }
            ]
        }
    )
    circle_port = _FakeCirclePort({"circles": [{"name": "Team", "recentMessages": [message]}]})
    with mct.pod_messages_circle_scope(messages_port=messages_port, circle_chat_port=circle_port):
        inbox = await mct.list_recent_messages(ctx)
        thread = await mct.read_message_thread("Priya Nair", ctx)
        circle = await mct.list_circle_messages(ctx, "Team")
        circles = await mct.list_circle_messages(ctx)
    assert inbox["threads"][0]["last_message_at"] == local
    assert inbox["threads"][0]["latest_message"]["createdAt"] == local
    assert thread["messages"][0]["createdAt"] == local
    assert thread["messages"][0]["editedAt"] == local
    assert circle["messages"][0]["createdAt"] == local
    assert circles["circles"][0]["recent_messages"][0]["createdAt"] == local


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
