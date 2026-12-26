"""One's Feed dismissal reports what really happened and never asks twice."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from hushh_mcp.one_adk import tasks_feed_tools
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.one_adk.workspace_mcp_tools import WORKSPACE_CHAT_ADMISSION_STATE

CARD_KEY = f"{STATE_PENDING_DIRECTIVE}:feed_dismiss"


def _ctx() -> SimpleNamespace:
    return SimpleNamespace(
        user_id="owner_feed",
        state={
            STATE_USER_ID: "owner_feed",
            STATE_EXECUTION_SURFACE: "typed_chat",
            WORKSPACE_CHAT_ADMISSION_STATE: True,
            "hussh:conversation_id": "conv_main",
        },
    )


class _Port:
    def __init__(self, result: dict[str, Any]) -> None:
        self.result = result
        self.calls = 0

    async def dismiss(self, owner_id: str, *, item_id: int) -> dict[str, Any]:
        assert owner_id == "owner_feed" and item_id == 7
        self.calls += 1
        return self.result


async def _dismiss(port: _Port) -> tuple[dict[str, Any], dict[str, Any]]:
    ctx = _ctx()
    with tasks_feed_tools.pod_tasks_feed_scope(feed_port=port):
        result = await tasks_feed_tools.dismiss_feed_item("7", ctx)
    return result, ctx.state


@pytest.mark.asyncio
async def test_a_dismissal_one_already_made_shows_no_card() -> None:
    result, state = await _dismiss(_Port({"status": "ok", "dismissal_token": "tok-7"}))

    assert result["status"] == "ok" and result["dismissed"] is True
    assert result["message"] == "Dismissed that Feed item."
    assert CARD_KEY not in state
    assert "directive" not in result


@pytest.mark.asyncio
async def test_an_item_that_was_already_dismissed_is_a_success_without_a_card() -> None:
    # The Feed service answers a second dismissal with no new Undo token.
    result, state = await _dismiss(_Port({"status": "ok", "dismissal_token": None}))

    assert result["status"] == "ok" and result["dismissed"] is True
    assert result["message"] == "That Feed item was already dismissed."
    assert result["undoable"] is False
    assert CARD_KEY not in state


@pytest.mark.asyncio
async def test_a_pod_handoff_asks_once_and_does_not_claim_it_is_done() -> None:
    port = _Port({"dismissed": True, "dismissal_token": "", "client_handoff": True})
    result, state = await _dismiss(port)

    assert result["status"] == "confirmation_required"
    assert result["dismissed"] is False
    assert "Dismissed" not in result["message"]
    assert state[CARD_KEY]["payload"] == {
        "actionId": "feed.dismiss_item",
        "type": "feed.item_dismissed",
        "itemId": 7,
        "needsConfirmation": True,
    }


@pytest.mark.asyncio
async def test_a_missing_item_is_still_reported_as_missing() -> None:
    result, state = await _dismiss(_Port({"dismissed": False, "dismissal_token": ""}))

    assert result["code"] == "FEED_ITEM_NOT_FOUND"
    assert CARD_KEY not in state


@pytest.mark.asyncio
async def test_task_and_feed_tool_messages_name_no_arguments() -> None:
    ctx = _ctx()
    with tasks_feed_tools.pod_tasks_feed_scope(
        tasks_port=tasks_feed_tools.InMemoryPodTasksStore(), feed_port=_Port({})
    ):
        results = [
            await tasks_feed_tools.dismiss_feed_item("not-a-number", ctx),
            await tasks_feed_tools.create_task("Plan", ctx, due_at="someday-ish"),
            await tasks_feed_tools.complete_task("", ctx, completed=True),
            await tasks_feed_tools.propose_remove_task("", ctx),
        ]
    for result in results:
        assert result["status"] != "ok"
        message = result["message"]
        assert "_id" not in message and "due_at" not in message and "ISO" not in message
