"""Owner verification before proposing chat navigation."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import pod_chat_tools as chat


@pytest.mark.asyncio
async def test_switch_requires_verified_owner_and_existing_session():
    ctx = SimpleNamespace(
        user_id="owner",
        state={chat.STATE_EXECUTION_SURFACE: "typed_chat", chat.STATE_USER_ID: "owner"},
    )
    assert (await chat.switch_chat("other", ctx))["status"] == "unavailable"
    store = SimpleNamespace(get_session=AsyncMock(return_value=None))
    verify = AsyncMock()
    with chat.pod_chat_session_scope(chat.PodChatSessionAccess("foreign", store, verify)):
        assert (await chat.switch_chat("other", ctx))["status"] == "blocked"
    store.get_session.assert_not_called()
    with chat.pod_chat_session_scope(chat.PodChatSessionAccess("owner", store, verify)):
        assert (await chat.switch_chat("other", ctx))["status"] == "not_found"
    assert verify.await_count == 2
    assert f"{chat.STATE_PENDING_DIRECTIVE}:chat_switch" not in ctx.state
