"""Bounded SSE lifecycle for an already-authorized pod turn.

The caller owns admission and public error classification. A keyed producer
outlives its reader. This module neither authorizes work nor releases its permit.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncGenerator, AsyncIterator, Awaitable, Callable
from contextlib import ExitStack, aclosing, suppress
from contextvars import Context
from functools import partial
from time import monotonic
from typing import Any

import anyio

from hushh_mcp.runtime_providers.puppy_reasoning import bind_reasoning_sink
from hushh_mcp.services.chat_key import retain_request_chat_key
from hushh_mcp.services.pod_subject_work import ends_on_revoke

logger = logging.getLogger(__name__)
TokenSink = Callable[[str], Awaitable[None]]
Turn = Callable[[TokenSink], Awaitable[dict[str, Any]]]
_STREAM_TURN_TASKS: set[asyncio.Task[None]] = set()
TurnKey = tuple[str, str, str, str, str, str]
# Transport handles only: admission, consent and update permits retain their owners.
_CANCELLABLE_TURNS: dict[TurnKey, asyncio.Task[None]] = {}
# Settled cancellation receipts carry only the exact transport binding. They
# survive disconnect/explicit-stop races, expire without polling and never
# imply that an unknown, failed or still-running producer stopped.
_CANCELLED_TURNS: dict[TurnKey, float] = {}
CANCEL_RECEIPT_TTL_SECONDS = 60
MAX_CANCEL_RECEIPTS = 64
_METADATA = (
    "conversation",
    "model",
    "modelReported",
    "provider",
    "grounded",
    "runtimeMode",
    "degraded",
    "directiveCount",
)
# Display-only reasoning is bounded apart from the answer; past it, drop quietly.
MAX_THINKING_CHARS = 65_536


def _prune_cancel_receipts() -> None:
    cutoff = monotonic() - CANCEL_RECEIPT_TTL_SECONDS
    for key, settled_at in tuple(_CANCELLED_TURNS.items()):
        if settled_at <= cutoff:
            _CANCELLED_TURNS.pop(key, None)


def _record_cancelled(key: TurnKey) -> None:
    _prune_cancel_receipts()
    if len(_CANCELLED_TURNS) >= MAX_CANCEL_RECEIPTS:
        _CANCELLED_TURNS.pop(next(iter(_CANCELLED_TURNS)))
    _CANCELLED_TURNS[key] = monotonic()


def _settled(task: asyncio.Task[None]) -> None:
    _STREAM_TURN_TASKS.discard(task)
    if not task.cancelled() and task.exception() is not None:
        logger.error("pod_turn.stream_cleanup_failed")


async def _stop(task: asyncio.Task[None]) -> None:
    if not task.done() and task.cancelling() == 0:
        task.cancel()
    # Starlette's ASGI disconnect repeatedly cancels its enclosing AnyIO scope.
    # Shield cleanup so the device-stop delivery and admission release settle.
    # Retain a slow producer: update handoff remains held until its work settles.
    with anyio.CancelScope(shield=True):
        try:
            with suppress(asyncio.CancelledError):
                await asyncio.wait_for(asyncio.shield(task), timeout=10)
        except TimeoutError:
            logger.error("pod_turn.stream_cleanup_pending update_handoff=held")


class TooManyReaders(Exception):
    """A reply already has every reader it may have."""


def _frame(kind: str, data: dict[str, Any]) -> str:
    return f"event: {kind}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


class _Replay:
    """Single-loop append log. Readers advance independently, even after EOF."""

    def __init__(self, vault_binding: bytes | None):
        self.vault_binding = vault_binding
        self.frames: list[str] = []
        self.size = 0
        self.changed = asyncio.Event()
        self.ending: str | None = None
        self.revoked = False
        self.readers = 0
        self.timer: asyncio.TimerHandle | None = None
        self.guards = ExitStack()

    def publish(self, kind: str, data: dict[str, Any]) -> None:
        if self.ending is not None:
            return
        frame = _frame(kind, data)
        if kind != "error" and (len(self.frames) >= 32768 or self.size + len(frame) > 2_097_152):
            raise ValueError("Puppy stream exceeded its replay budget")
        self.frames.append(frame)
        self.size += len(frame)
        if kind in {"done", "error"}:
            self.ending = frame
        self.changed.set()

    def revoke(self, code: str) -> None:
        """Forget the reply. Readers get this ending next, not the rest of the text."""
        self.revoked = True
        self.frames.clear()
        self.ending = _frame("error", {"code": code, "message": "Access was removed."})
        self.changed.set()

    async def read(self, cursor: int) -> AsyncGenerator[str]:
        if self.readers >= MAX_READERS:
            return
        self.readers += 1
        try:
            while True:
                while cursor < len(self.frames):
                    frame = self.frames[cursor]
                    cursor += 1
                    last = frame is self.ending
                    yield frame
                    if last:
                        return
                if self.ending is not None:
                    yield self.ending
                    return
                self.changed.clear()
                try:
                    await asyncio.wait_for(self.changed.wait(), timeout=10.0)
                except asyncio.TimeoutError:
                    yield ": hb\n\n"
        finally:
            self.readers -= 1


_REPLAYS: dict[TurnKey, _Replay] = {}
_REPLAY_TTL_SECONDS = 180
_MAX_REPLAYS = 32
MAX_READERS = 8


def _forget(key: TurnKey, replay: _Replay) -> None:
    if replay.timer:
        replay.timer.cancel()
    replay.guards.close()
    if _REPLAYS.get(key) is replay:
        del _REPLAYS[key]


def rejoin_stream_turn(
    key: TurnKey, cursor: int, vault_binding: bytes | None
) -> AsyncGenerator[str] | None:
    replay = _REPLAYS.get(key)
    if (
        replay is None
        or replay.revoked
        or replay.vault_binding != vault_binding
        or not 0 <= cursor <= len(replay.frames)
    ):
        return None
    if replay.readers >= MAX_READERS:
        raise TooManyReaders
    return replay.read(cursor)


async def stream_turn_events(
    turn: Turn,
    *,
    public_error: Callable[[Exception], dict[str, str]],
    cancellation_key: TurnKey | None = None,
    vault_binding: bytes | None = None,
) -> AsyncIterator[str]:
    """Keyless legacy requests still stop when their only reader disconnects."""
    _prune_cancel_receipts()
    if cancellation_key is not None:
        if cancellation_key not in _REPLAYS and len(_REPLAYS) >= _MAX_REPLAYS:
            for prior, log in _REPLAYS.items():
                if log.timer:
                    _forget(prior, log)
                    break
        if (
            cancellation_key in _REPLAYS
            or cancellation_key in _CANCELLED_TURNS
            or len(_REPLAYS) >= _MAX_REPLAYS
        ):
            yield 'event: error\ndata: {"code":"PUPPY_BUSY","message":"Puppy is finishing other work."}\n\n'
            return
    replay = _Replay(vault_binding)
    emitted = False
    remaining = MAX_THINKING_CHARS

    async def thinking(value: str) -> None:
        nonlocal remaining
        if remaining and value:
            delta = value[:remaining]
            remaining -= len(delta)
            replay.publish("thinking", {"text": delta})

    async def on_token(value: str) -> None:
        nonlocal emitted
        replay.publish("token", {"text": value})
        emitted = True

    async def run() -> None:
        try:
            with retain_request_chat_key(), bind_reasoning_sink(thinking):
                result = await turn(on_token)
            if not emitted and result.get("text"):
                await on_token(result["text"])
            replay.publish("done", {key: result[key] for key in _METADATA if key in result})
        except Exception as exc:  # noqa: BLE001 - private details stay off the wire
            logger.warning("pod_turn.stream_failed reason=%s", type(exc).__name__)
            replay.publish("error", public_error(exc))

    def completed(finished: asyncio.Task[None]) -> None:
        if finished.cancelled():
            replay.publish("error", {"code": "PUPPY_CANCELLED", "message": "Request stopped."})
        elif replay.ending is None:
            replay.publish("error", {"code": "PUPPY_TURN_FAILED"})
        if cancellation_key and _CANCELLABLE_TURNS.get(cancellation_key) is finished:
            _CANCELLABLE_TURNS.pop(cancellation_key)
            if finished.cancelled():
                _record_cancelled(cancellation_key)
                _forget(cancellation_key, replay)
            else:
                replay.timer = asyncio.get_running_loop().call_later(
                    _REPLAY_TTL_SECONDS, _forget, cancellation_key, replay, context=Context()
                )

    task = asyncio.create_task(run())
    _STREAM_TURN_TASKS.add(task)
    task.add_done_callback(_settled)
    if cancellation_key is not None:
        _CANCELLABLE_TURNS[cancellation_key] = task
        _REPLAYS[cancellation_key] = replay
        armed = False

        def removed(code: str) -> None:
            # A device refused before the turn began is the turn's own to report.
            if armed:
                replay.revoke(code)

        *_, phone, computer, _request = cancellation_key
        for device, code in ((phone, "PUPPY_ACCESS_REFUSED"), (computer, "PUPPY_REVOKED")):
            replay.guards.enter_context(ends_on_revoke(device, partial(removed, code)))
        armed = True
    task.add_done_callback(completed)
    try:
        async with aclosing(replay.read(0)) as frames:
            async for frame in frames:
                yield frame
    finally:
        if cancellation_key is None:
            await _stop(task)


async def cancel_stream_turn(key: TurnKey) -> bool:
    """Join only the producer selected by the route's verified subject binding."""
    _prune_cancel_receipts()
    task = _CANCELLABLE_TURNS.get(key)
    if task is None:
        return key in _CANCELLED_TURNS
    if task.done():
        return task.cancelled()
    await _stop(task)
    return task.cancelled()
