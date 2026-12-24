"""At the chat limit, One says what happened and how to go on."""

from __future__ import annotations

from collections.abc import AsyncGenerator

import pytest
from ag_ui.core import RunErrorEvent
from google.adk.events import Event

from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.one_adk.output_privacy import (
    CHAT_LIMIT_REACHED_CODE,
    normalize_history_error,
    safe_exception_event,
)
from hushh_mcp.one_adk.pod_adk_session_repository import (
    PodAdkSessionCapacityReached,
    PodAdkSessionUnavailable,
)


async def _allow() -> None:
    return None


async def _frames(error: Exception) -> list[bytes]:
    async def source() -> AsyncGenerator[Event, None]:
        raise error
        yield  # pragma: no cover

    return [
        frame
        async for frame in native_chat_frames(
            source,
            owner_id="owner_limit",
            conversation_id="conv_limit",
            require_access=_allow,
            settle=_allow,
            announce_start=True,
        )
    ]


@pytest.mark.asyncio
async def test_native_chat_names_the_chat_limit() -> None:
    frames = await _frames(PodAdkSessionCapacityReached("Pod conversation capacity reached."))
    assert frames[-1] == b'event: error\ndata: {"code":"CHAT_LIMIT_REACHED"}\n\n'


@pytest.mark.asyncio
async def test_other_storage_failures_stay_generic() -> None:
    frames = await _frames(PodAdkSessionUnavailable("Pod conversation checkpoint invalid."))
    assert frames[-1] == b'event: error\ndata: {"code":"AGENT_ERROR"}\n\n'


def test_ag_ui_chat_names_the_chat_limit_with_the_way_on() -> None:
    event = safe_exception_event(PodAdkSessionCapacityReached("Pod conversation capacity reached."))
    assert event.code == CHAT_LIMIT_REACHED_CODE
    assert "1,000 chats" in event.message
    assert "Open an older chat" in event.message and "delete one" in event.message


def test_bridged_capacity_text_maps_to_the_chat_limit() -> None:
    bridged = RunErrorEvent(message="Pod conversation capacity reached.", code="EXECUTION_ERROR")
    mapped = normalize_history_error(bridged)
    assert isinstance(mapped, RunErrorEvent) and mapped.code == CHAT_LIMIT_REACHED_CODE


def test_unrelated_failures_keep_the_generic_message() -> None:
    assert safe_exception_event(RuntimeError("boom")).code == "AGENT_ERROR"
