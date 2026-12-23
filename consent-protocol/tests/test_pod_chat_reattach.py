"""A person whose connection drops can rejoin the same running turn."""

from __future__ import annotations

import asyncio
import json
from contextlib import aclosing

import pytest

from hushh_mcp.one_adk import pod_chat_transport as transport

OWNER = "owner-reattach"


def _stream(source, conversation: str):
    return transport.stream_pod_chat_frames(
        source,
        owner_id=OWNER,
        conversation_id=conversation,
        encode=lambda frame: frame,
        is_terminal=lambda frame: frame.startswith(b"event: done"),
        busy_frame=lambda: b"event: error\ndata: {}\n\n",
        error_frame=lambda _: b"event: error\ndata: {}\n\n",
        transport="native-adk-v1",
    )


@pytest.mark.asyncio
async def test_a_dropped_reader_rejoins_the_running_turn_from_its_first_frame():
    gate = asyncio.Event()

    async def source():
        yield b"one"
        await gate.wait()
        yield b"two"
        yield b"event: done\ndata: {}\n\n"

    async with aclosing(_stream(source, "conv-rejoin")) as first:
        assert await anext(first) == b"one"
    # The reader is gone; the turn is not.
    attached = transport.attach_pod_chat_frames(OWNER, "conv-rejoin")
    assert attached is not None
    gate.set()
    assert [frame async for frame in attached[1]] == [b"one", b"two", b"event: done\ndata: {}\n\n"]


@pytest.mark.asyncio
async def test_a_replay_that_lost_frames_is_refused_instead_of_shown_with_a_hole(monkeypatch):
    monkeypatch.setattr(transport, "_MAX_REPLAY_FRAMES", 2)
    gate = asyncio.Event()

    async def source():
        for frame in (b"one", b"two", b"three"):
            yield frame
        await gate.wait()
        yield b"event: done\ndata: {}\n\n"

    async with aclosing(_stream(source, "conv-hole")) as first:
        assert [await anext(first) for _ in range(3)] == [b"one", b"two", b"three"]
        assert transport.attach_pod_chat_frames(OWNER, "conv-hole") is None
        assert transport.has_active_chat_turn(OWNER)
        gate.set()
        assert [frame async for frame in first] == [b"event: done\ndata: {}\n\n"]


@pytest.mark.asyncio
async def test_a_dead_connection_cannot_freeze_the_turn_for_the_reader_that_rejoined(monkeypatch):
    monkeypatch.setattr(transport, "_MAX_FRAMES", 2)
    monkeypatch.setattr(transport, "_STALLED_PRIMARY_SECONDS", 0.05)
    total = 8

    async def source():
        for index in range(total):
            yield f"frame-{index}".encode()
        yield b"event: done\ndata: {}\n\n"

    # A half-open socket: the server still thinks it is attached, nobody reads.
    async with aclosing(_stream(source, "conv-frozen")) as dead:
        assert await anext(dead) == b"frame-0"
        await asyncio.sleep(0.01)
        attached = transport.attach_pod_chat_frames(OWNER, "conv-frozen")
        assert attached is not None

        async def collect():
            return [frame async for frame in attached[1]]

        frames = await asyncio.wait_for(collect(), timeout=2)
    assert frames == [f"frame-{i}".encode() for i in range(total)] + [b"event: done\ndata: {}\n\n"]


@pytest.mark.asyncio
async def test_a_slow_only_reader_still_receives_every_frame(monkeypatch):
    monkeypatch.setattr(transport, "_MAX_FRAMES", 2)
    monkeypatch.setattr(transport, "_STALLED_PRIMARY_SECONDS", 0.01)

    async def source():
        for index in range(6):
            yield f"frame-{index}".encode()
        yield b"event: done\ndata: {}\n\n"

    frames = []
    async with aclosing(_stream(source, "conv-slow")) as only:
        async for frame in only:
            frames.append(frame)
            await asyncio.sleep(0.03)
    assert len(frames) == 7


@pytest.mark.asyncio
async def test_native_start_names_the_turn_so_a_reader_can_recognise_its_own():
    from google.adk.events import Event
    from google.genai import types

    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames

    async def allow():
        return None

    async def start_of(conversation: str) -> dict:
        async def source():
            yield Event(
                id="event-1",
                author="one",
                content=types.Content(role="model", parts=[types.Part(text="Hi")]),
            )

        frames = [
            frame
            async for frame in native_chat_frames(
                source,
                owner_id=OWNER,
                conversation_id=conversation,
                require_access=allow,
                settle=allow,
                announce_start=True,
            )
        ]
        assert frames[0].startswith(b"event: start\n")
        return json.loads(frames[0].split(b"data: ", 1)[1])

    first, second = await start_of("conv-name"), await start_of("conv-name")
    assert first["sessionId"] == second["sessionId"] == "conv-name"
    assert first["turnId"] and first["turnId"] != second["turnId"]


@pytest.mark.asyncio
async def test_a_removed_device_loses_its_rejoined_turn_and_cannot_rejoin(monkeypatch):
    from hushh_mcp.services import pod_subject_work

    gate = asyncio.Event()

    async def source():
        yield b"one"
        await gate.wait()
        yield b"event: done\ndata: {}\n\n"

    async with aclosing(_stream(source, "conv-removed")) as first:
        assert await anext(first) == b"one"
    rejoined = transport.attach_pod_chat_frames(OWNER, "conv-removed", subject_id="tdv_lost")[1]
    assert await anext(rejoined) == b"one"

    monkeypatch.setattr(pod_subject_work, "subject_revoked", lambda subject: subject == "tdv_lost")
    pod_subject_work.end_subject_work("tdv_lost")
    again = transport.attach_pod_chat_frames(OWNER, "conv-removed", subject_id="tdv_lost")[1]
    kept = transport.attach_pod_chat_frames(OWNER, "conv-removed", subject_id="tdv_kept")[1]
    gate.set()
    assert [frame async for frame in rejoined] == [] == [frame async for frame in again]
    assert [frame async for frame in kept] == [b"one", b"event: done\ndata: {}\n\n"]
