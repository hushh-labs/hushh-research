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
