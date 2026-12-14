"""Owner-bound frame transport shared by private-agent chat protocols.

Supports live cross-device mirroring (e.g. iPhone <-> Web) for an active turn
within the same owner-bound pod process via a bounded in-memory replay buffer
and multi-subscriber fan-out, plus lightweight per-owner run-lifecycle events.

No durable token replay across process loss is implied. Stop uses an
owner-bound producer only during preparation, before the run registry opens.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections import deque
from collections.abc import AsyncGenerator, Callable
from contextlib import aclosing
from typing import Any

from hushh_mcp.services.chat_key import MAX_BINDING_SECONDS, current_request_chat_key

_PRODUCERS: set[asyncio.Task[None]] = set()
_OWNED_PRODUCERS: dict[tuple[str, str], asyncio.Task[None]] = {}
_ACTIVE_HUBS: dict[tuple[str, str], _ActiveTurnHub] = {}
_OWNED_TERMINAL: set[tuple[str, str]] = set()
_OWNED_STOPPING: set[tuple[str, str]] = set()
_OWNED_SETTLED_EVENTS: dict[tuple[str, str], asyncio.Event] = {}
_OWNER_EVENT_SUBSCRIBERS: dict[str, set[asyncio.Queue[bytes]]] = {}

_SETTLE_WAIT_SECONDS = 2.5
_MAX_FRAMES = 64
_MAX_BYTES = 1024 * 1024
_MAX_REPLAY_FRAMES = 512
_MAX_REPLAY_BYTES = 2 * 1024 * 1024
_MAX_OBSERVER_FRAMES = 512
_MAX_OBSERVER_BYTES = 2 * 1024 * 1024
_MAX_OBSERVERS_PER_TURN = 8
_MAX_OWNER_EVENT_SUBSCRIBERS = 16
_OWNER_EVENT_KEEPALIVE_SECONDS = 25.0

logger = logging.getLogger(__name__)


def turn_is_preparing(owner: str, conversation: str) -> bool:
    task = _OWNED_PRODUCERS.get((owner, conversation))
    return task is not None and not task.done()


def has_active_chat_turn(owner: str | None = None) -> bool:
    """True while any interactive chat turn is running (optionally filtered to one owner)."""
    for (turn_owner, _conversation), task in list(_OWNED_PRODUCERS.items()):
        if task.done():
            continue
        if owner is None or turn_owner == owner:
            return True
    return False


def _has_stop_requested(key: tuple[str, str]) -> bool:
    """True when the owner already requested Stop for an active inbox on ``key``."""
    try:
        from hushh_mcp.one_adk.queued_input import registry
    except Exception:  # noqa: BLE001 - transport stays resilient if registry is absent
        return False
    with registry._lock:
        inboxes = list(registry._inboxes.get(key) or ())
        return any(bool(getattr(inbox, "stop_requested", False)) for inbox in inboxes)


def stop_preparing_turn(owner: str, conversation: str) -> bool:
    key = (owner, conversation)
    task = _OWNED_PRODUCERS.get(key)
    if task is None or task.done():
        return False
    _OWNED_STOPPING.add(key)
    task.cancel()
    return True


def active_owner_conversations(owner: str) -> list[dict[str, Any]]:
    """Return active live turns owned by ``owner`` (metadata only; no message text)."""
    active: list[dict[str, Any]] = []
    for (turn_owner, conversation_id), hub in list(_ACTIVE_HUBS.items()):
        if turn_owner != owner or hub.finished:
            continue
        task = _OWNED_PRODUCERS.get((turn_owner, conversation_id))
        if task is None or task.done():
            continue
        active.append(
            {
                "conversationId": conversation_id,
                "transport": hub.transport,
                "startedAt": hub.started_at,
            }
        )
    return active


def _encode_owner_event(event_name: str, payload: dict[str, Any]) -> bytes:
    encoded = json.dumps(payload, separators=(",", ":"))
    return f"event: {event_name}\ndata: {encoded}\n\n".encode()


def _notify_owner_event(owner: str, event_name: str, payload: dict[str, Any]) -> None:
    subscribers = _OWNER_EVENT_SUBSCRIBERS.get(owner)
    if not subscribers:
        return
    frame = _encode_owner_event(event_name, payload)
    for queue in list(subscribers):
        try:
            queue.put_nowait(frame)
        except asyncio.QueueFull:
            # Drop stale notification if a background tab stopped draining,
            # keeping the newest event so it can resync.
            with contextlib.suppress(asyncio.QueueEmpty):
                queue.get_nowait()
            with contextlib.suppress(asyncio.QueueFull):
                queue.put_nowait(frame)


async def subscribe_owner_run_events(
    owner: str, *, keepalive_seconds: float = _OWNER_EVENT_KEEPALIVE_SECONDS
) -> AsyncGenerator[bytes, None]:
    """Stream lightweight per-owner turn start/finish events for cross-device mirroring."""
    subscribers = _OWNER_EVENT_SUBSCRIBERS.setdefault(owner, set())
    if len(subscribers) >= _MAX_OWNER_EVENT_SUBSCRIBERS:
        # Evict oldest slot defensively isn't needed with a set; yield snapshot and end cleanly
        # only if an abusive loop opened >16 concurrent tabs.
        yield _encode_owner_event("snapshot", {"active": active_owner_conversations(owner)})
        return
    queue: asyncio.Queue[bytes] = asyncio.Queue(maxsize=32)
    subscribers.add(queue)
    try:
        yield _encode_owner_event("snapshot", {"active": active_owner_conversations(owner)})
        while True:
            try:
                frame = await asyncio.wait_for(queue.get(), timeout=keepalive_seconds)
                yield frame
            except TimeoutError:
                yield b": keepalive\n\n"
    finally:
        subscribers.discard(queue)
        if not subscribers:
            _OWNER_EVENT_SUBSCRIBERS.pop(owner, None)


class _SubscriberQueue:
    def __init__(self, *, is_primary: bool, max_frames: int, max_bytes: int) -> None:
        self.frames: deque[bytes] = deque()
        self.bytes = 0
        self.attached, self.finished = True, False
        self.is_primary = is_primary
        self.max_frames = max_frames
        self.max_bytes = max_bytes
        self.wake, self.room = asyncio.Event(), asyncio.Event()

    async def publish_primary(self, frame: bytes) -> None:
        if not self.attached:
            return
        if len(frame) > self.max_bytes:
            raise RuntimeError("Pod chat frame exceeds its transport bound.")
        while self.attached and (
            len(self.frames) >= self.max_frames or self.bytes + len(frame) > self.max_bytes
        ):
            self.room.clear()
            await self.room.wait()
        if self.attached:
            self.frames.append(frame)
            self.bytes += len(frame)
            self.wake.set()

    def push_observer(self, frame: bytes) -> bool:
        """Non-blocking fan-out for mirror observers. Returns False if slow observer closed."""
        if not self.attached or self.finished:
            return False
        if len(self.frames) >= self.max_frames or self.bytes + len(frame) > self.max_bytes:
            # Never stall the owner's primary turn for a lagging observer tab.
            self.finished = True
            self.wake.set()
            return False
        self.frames.append(frame)
        self.bytes += len(frame)
        self.wake.set()
        return True

    def fail(self, frame: bytes) -> None:
        if not self.attached or self.finished:
            return
        # Preserve normally buffered stages. A full/stalled backlog cannot
        # extend authority waiting for room to publish its terminal error.
        if len(self.frames) >= self.max_frames or self.bytes + len(frame) > self.max_bytes:
            self.frames.clear()
            self.bytes = 0
        self.frames.append(frame)
        self.bytes += len(frame)
        self.wake.set()

    def finish(self) -> None:
        self.finished = True
        self.wake.set()

    async def read(
        self, on_detach: Callable[[], None] | None = None
    ) -> AsyncGenerator[bytes, None]:
        try:
            while True:
                if self.frames:
                    frame = self.frames.popleft()
                    self.bytes -= len(frame)
                    self.room.set()
                    yield frame
                elif self.finished:
                    return
                else:
                    self.wake.clear()
                    await self.wake.wait()
        finally:
            self.attached = False
            self.frames.clear()
            self.bytes = 0
            self.room.set()
            if on_detach is not None:
                on_detach()


class _ActiveTurnHub:
    """Single-producer, multi-subscriber live frame hub with bounded replay."""

    def __init__(self, *, owner_id: str, conversation_id: str, transport: str) -> None:
        self.owner_id = owner_id
        self.conversation_id = conversation_id
        self.transport = transport
        self.started_at = time.time()
        self.primary = _SubscriberQueue(
            is_primary=True, max_frames=_MAX_FRAMES, max_bytes=_MAX_BYTES
        )
        self.observers: set[_SubscriberQueue] = set()
        self.replay: list[bytes] = []
        self.replay_bytes = 0
        self.replay_truncated = False
        self.finished = False

    def _record_replay(self, frame: bytes) -> None:
        if self.replay_truncated:
            return
        if (
            len(self.replay) >= _MAX_REPLAY_FRAMES
            or self.replay_bytes + len(frame) > _MAX_REPLAY_BYTES
        ):
            self.replay_truncated = True
            return
        self.replay.append(frame)
        self.replay_bytes += len(frame)

    async def publish(self, frame: bytes) -> None:
        if len(frame) > _MAX_BYTES:
            raise RuntimeError("Pod chat frame exceeds its transport bound.")
        self._record_replay(frame)
        if self.primary.attached:
            await self.primary.publish_primary(frame)
        for observer in list(self.observers):
            if not observer.push_observer(frame):
                self.observers.discard(observer)

    def fail(self, frame: bytes) -> None:
        self._record_replay(frame)
        if self.primary.attached:
            self.primary.fail(frame)
        for observer in list(self.observers):
            observer.fail(frame)

    def finish(self) -> None:
        self.finished = True
        self.primary.finish()
        for observer in list(self.observers):
            observer.finish()
        self.observers.clear()

    def attach_observer(self) -> AsyncGenerator[bytes, None] | None:
        if self.finished or len(self.observers) >= _MAX_OBSERVERS_PER_TURN:
            return None
        observer = _SubscriberQueue(
            is_primary=False,
            max_frames=_MAX_OBSERVER_FRAMES,
            max_bytes=_MAX_OBSERVER_BYTES,
        )
        snapshot = list(self.replay)
        self.observers.add(observer)

        async def _stream() -> AsyncGenerator[bytes, None]:
            try:
                for frame in snapshot:
                    yield frame
                async with aclosing(
                    observer.read(on_detach=lambda: self.observers.discard(observer))
                ) as live:
                    async for frame in live:
                        yield frame
            finally:
                self.observers.discard(observer)

        return _stream()


def attach_pod_chat_frames(
    owner_id: str, conversation_id: str
) -> tuple[str, AsyncGenerator[bytes, None]] | None:
    """Attach a live mirror observer to an in-flight turn for ``(owner_id, conversation_id)``."""
    hub = _ACTIVE_HUBS.get((owner_id, conversation_id))
    if hub is None or hub.finished:
        return None
    stream = hub.attach_observer()
    if stream is None:
        return None
    return hub.transport, stream


async def stream_pod_chat_frames[Event](
    open_source: Callable[[], AsyncGenerator[Event, None]],
    *,
    owner_id: str,
    conversation_id: str,
    encode: Callable[[Event], bytes],
    is_terminal: Callable[[Event], bool],
    busy_frame: Callable[[], bytes],
    error_frame: Callable[[Exception], bytes],
    transport: str = "ag-ui",
) -> AsyncGenerator[bytes, None]:
    """Keep preparation, timeout, detach, live mirroring, and settlement on one owner lane."""
    key = (owner_id, conversation_id)
    existing = _OWNED_PRODUCERS.get(key)
    if existing is not None and not existing.done():
        existing_is_terminal = key in _OWNED_TERMINAL
        existing_is_cancelling = key in _OWNED_STOPPING or existing.cancelling() > 0
        existing_stop_requested = _has_stop_requested(key)
        if existing_stop_requested and not existing_is_cancelling:
            # An explicit Stop ended the prior turn's authority; cancel the unwinding
            # producer promptly so the incoming turn can claim the lane cleanly.
            _OWNED_STOPPING.add(key)
            existing.cancel()
            existing_is_cancelling = True
        if existing_is_terminal or existing_is_cancelling or existing_stop_requested:
            settled_event = _OWNED_SETTLED_EVENTS.get(key)
            if settled_event is not None:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(settled_event.wait(), timeout=_SETTLE_WAIT_SECONDS)
            else:
                with contextlib.suppress(TimeoutError, asyncio.CancelledError, Exception):
                    await asyncio.wait_for(asyncio.shield(existing), timeout=_SETTLE_WAIT_SECONDS)
            existing = _OWNED_PRODUCERS.get(key)
    if existing is not None and not existing.done():
        yield busy_frame()
        return
    hub = _ActiveTurnHub(owner_id=owner_id, conversation_id=conversation_id, transport=transport)
    holder = current_request_chat_key()
    # Retain before scheduling; completion releases even a task stopped pre-start.
    retained = holder.retain() if holder is not None else False
    timeout = holder.remaining_seconds if holder is not None else MAX_BINDING_SECONDS

    async def produce() -> None:
        try:
            async with asyncio.timeout(timeout), aclosing(open_source()) as stream:
                # Exhaust the run: terminal delivery can precede encrypted cleanup.
                async for event in stream:
                    if is_terminal(event):
                        _OWNED_TERMINAL.add(key)
                    frame = encode(event)
                    if frame:
                        await hub.publish(frame)
        except Exception as exc:
            hub.fail(error_frame(exc))

    def settled(task: asyncio.Task[None]) -> None:
        if retained and holder is not None:
            holder.release()
        _PRODUCERS.discard(task)
        if _OWNED_PRODUCERS.get(key) is task:
            del _OWNED_PRODUCERS[key]
        if _ACTIVE_HUBS.get(key) is hub:
            del _ACTIVE_HUBS[key]
        _OWNED_TERMINAL.discard(key)
        _OWNED_STOPPING.discard(key)
        settled_event = _OWNED_SETTLED_EVENTS.pop(key, None)
        if settled_event is not None:
            settled_event.set()
        if not task.cancelled() and task.exception() is not None:
            logger.error("pod_chat.producer_failed")
        hub.finish()
        _notify_owner_event(
            owner_id,
            "run_finished",
            {"conversationId": conversation_id, "transport": transport},
        )

    _OWNED_TERMINAL.discard(key)
    _OWNED_STOPPING.discard(key)
    _OWNED_SETTLED_EVENTS[key] = asyncio.Event()
    _ACTIVE_HUBS[key] = hub
    producer = asyncio.create_task(produce())
    _PRODUCERS.add(producer)
    _OWNED_PRODUCERS[key] = producer
    producer.add_done_callback(settled)
    _notify_owner_event(
        owner_id,
        "run_started",
        {
            "conversationId": conversation_id,
            "transport": transport,
            "startedAt": hub.started_at,
        },
    )
    async with aclosing(hub.primary.read()) as stream:
        async for frame in stream:
            yield frame
