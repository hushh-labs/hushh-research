"""Owner-bound frame transport shared by private-agent chat protocols.

Supports live cross-device mirroring (e.g. iPhone <-> Web) for an active turn
within the same owner-bound pod process via a bounded in-memory replay buffer
and multi-subscriber fan-out, plus lightweight per-owner run-lifecycle events.

No durable token replay across process loss is implied. Stop uses an
owner-bound producer only during preparation, before the run registry opens.

On server shutdown (SIGTERM: a deploy, scale-down or Spot preemption) the pod
drains here: new turns get the transport's busy refusal, every open turn ends
with the transport's retryable restart error, and its producer is cancelled so
no orphaned run keeps calling the model after its session moved to a new pod.
The drain is bounded and never blocks shutdown on a producer that will not stop.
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
from contextvars import ContextVar
from typing import Any, Literal

from hushh_mcp.services.chat_key import MAX_BINDING_SECONDS, current_request_chat_key
from hushh_mcp.services.pod_subject_work import CURRENT_SUBJECT, ends_on_revoke

_PRODUCERS: set[asyncio.Task[None]] = set()
_OWNED_PRODUCERS: dict[tuple[str, str], asyncio.Task[None]] = {}
_ACTIVE_HUBS: dict[tuple[str, str], _ActiveTurnHub] = {}
_OWNER_EVENT_SUBSCRIBERS: dict[str, set[asyncio.Queue[bytes]]] = {}
_DRAIN_TASK: asyncio.Task[int] | None = None
_CURRENT_HUB: ContextVar[_ActiveTurnHub | None] = ContextVar("pod_chat_turn", default=None)

_STOP_HANDOFF_SECONDS = 15.0
_STOP_SETTLE_TIMEOUT_SECONDS = 2.5
_TERMINAL_HANDOFF_SECONDS = 2.0
_MAX_FRAMES = 64
_MAX_BYTES = 1024 * 1024
_MAX_REPLAY_FRAMES = 512
_MAX_REPLAY_BYTES = 2 * 1024 * 1024
_MAX_OBSERVER_FRAMES = 512
_MAX_OBSERVER_BYTES = 2 * 1024 * 1024
_MAX_OBSERVERS_PER_TURN = 8
# A connection can die without telling the server. Once another reader follows
# the turn, one that takes nothing for this long is dropped instead of blocking it.
_STALLED_PRIMARY_SECONDS = 5.0
_MAX_OWNER_EVENT_SUBSCRIBERS = 16
_OWNER_EVENT_KEEPALIVE_SECONDS = 25.0
# GKE Spot gives a preempted pod about 25 s and Cloud Run 10 s after SIGTERM;
# cancelled producers get this long to unwind before shutdown goes on without them.
DRAIN_SECONDS = 5.0
_SHUTDOWN_POLL_SECONDS = 0.1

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


def mark_turn_stopping(owner: str, conversation: str) -> None:
    """Allow one successor to wait for this writer after an acknowledged Stop."""
    hub = _ACTIVE_HUBS.get((owner, conversation))
    if hub is not None:
        hub.begin_handoff(_STOP_HANDOFF_SECONDS)


def stop_preparing_turn(owner: str, conversation: str) -> bool:
    key = (owner, conversation)
    task = _OWNED_PRODUCERS.get(key)
    hub = _ACTIVE_HUBS.get(key)
    if task is None or task.done() or hub is None:
        return False
    # A missing inbox can also mean it has already closed. Repeated Stop must
    # never cancel the final encrypted snapshot or a previous cancellation.
    if not hub.started and hub.handoff_until is None and not hub.stop_requested:
        hub.stop_requested = True
        if not task.cancel():
            return False
    hub.begin_handoff(_STOP_HANDOFF_SECONDS)
    return True


def conversation_owned_by_other(owner: str, conversation: str) -> bool:
    """True when another owner has a live producer task on ``conversation``."""
    return any(
        turn_owner != owner and conv_id == conversation and not task.done()
        for (turn_owner, conv_id), task in list(_OWNED_PRODUCERS.items())
    )


async def stop_active_turn(
    owner: str,
    conversation: str,
    *,
    cancel_active: bool = True,
    settle_timeout: float | None = None,
) -> Literal["cancelled", "settling", "idle"]:
    """Cancel an active or preparing owner turn and wait briefly for it to settle.

    - Active generation or tool execution (``cancel_active=True`` and not yet in
      final encrypted settlement) and pre-start preparation (``not hub.started``)
      are cancelled via ``task.cancel()`` so in-flight LLM streaming or
      cancellable tool awaits unwind immediately and release the lane.
    - Final encrypted settlement (``hub.settling`` or post-inbox cleanup where
      ``cancel_active=False``) and repeated Stop calls (``hub.stop_requested``
      already True) are never cancelled so sealed writes finish intact.
    - Awaits a bounded settle window so an immediate next turn does not hit
      ``POD_CHAT_BUSY``.
    """
    key = (owner, conversation)
    task = _OWNED_PRODUCERS.get(key)
    hub = _ACTIVE_HUBS.get(key)
    if task is None or task.done() or hub is None:
        return "idle"

    hub.begin_handoff(_STOP_HANDOFF_SECONDS)
    should_cancel = (cancel_active and not hub.settling and not hub.stop_requested) or (
        not hub.started and not hub.stop_requested
    )
    if should_cancel:
        hub.stop_requested = True
        task.cancel()
        status: Literal["cancelled", "settling"] = "cancelled"
    else:
        status = "settling"

    wait_seconds = _STOP_SETTLE_TIMEOUT_SECONDS if settle_timeout is None else settle_timeout
    if wait_seconds > 0 and not task.done():
        await asyncio.wait({task}, timeout=wait_seconds)
    # Yield once if the task completed so its done callback removes _OWNED_PRODUCERS[key]
    # before /stop returns and before an immediate successor turn enters.
    if task.done() and _OWNED_PRODUCERS.get(key) is task:
        await asyncio.sleep(0)
    return status


def step_started(step_id: str) -> None:
    """The running turn started a step that can change something outside this chat."""
    hub = _CURRENT_HUB.get()
    if hub is not None:
        hub.open_steps.add(step_id)


def step_finished(step_id: str) -> None:
    hub = _CURRENT_HUB.get()
    if hub is not None:
        hub.open_steps.discard(step_id)


def step_may_have_finished(owner: str, conversation: str) -> bool:
    """True when ending this turn now cannot prove that its running step did nothing."""
    hub = _ACTIVE_HUBS.get((owner, conversation))
    return hub is not None and bool(hub.open_steps)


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


def notify_conversation_title_changed(owner: str, conversation_id: str) -> None:
    """Invalidate encrypted history metadata without exposing the title."""
    _notify_owner_event(owner, "conversation_title_changed", {"conversationId": conversation_id})


async def subscribe_owner_run_events(
    owner: str,
    *,
    keepalive_seconds: float = _OWNER_EVENT_KEEPALIVE_SECONDS,
    subject_id: str = "",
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

    def close() -> None:
        while not queue.empty():
            queue.get_nowait()
        queue.put_nowait(b"")

    try:
        with ends_on_revoke(subject_id, close):
            if queue.empty():
                yield _encode_owner_event("snapshot", {"active": active_owner_conversations(owner)})
            while True:
                try:
                    frame = await asyncio.wait_for(queue.get(), timeout=keepalive_seconds)
                    if not frame:
                        return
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

    async def publish_primary(self, frame: bytes, *, has_other_reader: Callable[[], bool]) -> None:
        if not self.attached:
            return
        if len(frame) > self.max_bytes:
            raise RuntimeError("Pod chat frame exceeds its transport bound.")
        while self.attached and (
            len(self.frames) >= self.max_frames or self.bytes + len(frame) > self.max_bytes
        ):
            self.room.clear()
            try:
                await asyncio.wait_for(self.room.wait(), timeout=_STALLED_PRIMARY_SECONDS)
            except TimeoutError:
                if has_other_reader():
                    self.drop()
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

    def drop(self) -> None:
        """End a reader that stopped reading. If it is alive, it can rejoin from the replay."""
        self.attached = False
        self.frames.clear()
        self.bytes = 0
        self.finish()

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

    def __init__(
        self,
        *,
        owner_id: str,
        conversation_id: str,
        transport: str,
        restart_frame: Callable[[], bytes] | None = None,
        stop_frame: Callable[[], bytes] | None = None,
    ) -> None:
        self.owner_id = owner_id
        self.conversation_id = conversation_id
        self.transport = transport
        self.restart_frame = restart_frame
        self.stop_frame = stop_frame
        # Set once a drain or stop ended this turn; nothing may follow its terminal frame.
        self.terminated = False
        self.terminal_emitted = False
        self.stop_requested = False
        self.revoked = False
        self.open_steps: set[str] = set()
        self.settling = False
        self.task: asyncio.Task[None] | None = None
        self.started_at = time.time()
        self.primary = _SubscriberQueue(
            is_primary=True, max_frames=_MAX_FRAMES, max_bytes=_MAX_BYTES
        )
        self.observers: set[_SubscriberQueue] = set()
        self.replay: list[bytes] = []
        self.replay_bytes = 0
        self.replay_truncated = False
        self.finished = False
        self.started = False
        self.handoff_until: float | None = None
        self.waiting = False

    def begin_handoff(self, seconds: float) -> None:
        # Neither a second Stop nor the client's pre-start retries extend this budget.
        if self.handoff_until is None:
            self.handoff_until = time.monotonic() + seconds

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

    async def publish(self, frame: bytes, *, primary_only: bool = False) -> None:
        if len(frame) > _MAX_BYTES:
            raise RuntimeError("Pod chat frame exceeds its transport bound.")
        if self.terminated:
            return
        if not primary_only:
            self._record_replay(frame)
            # Before waiting on the primary: a reader that joins during that wait
            # already has this frame in its replay and must not get it twice.
            for observer in list(self.observers):
                if not observer.push_observer(frame):
                    self.observers.discard(observer)
        if self.primary.attached:
            await self.primary.publish_primary(frame, has_other_reader=lambda: bool(self.observers))

    def fail(self, frame: bytes) -> None:
        if self.terminated:
            return
        self._record_replay(frame)
        if self.primary.attached:
            self.primary.fail(frame)
        for observer in list(self.observers):
            observer.fail(frame)

    def terminate_for_restart(self) -> bool:
        """End the turn for every subscriber with the retryable restart frame, once."""
        if self.terminated or self.finished or self.restart_frame is None:
            return False
        self.fail(self.restart_frame())
        self.terminated = True
        self.terminal_emitted = True
        return True

    def terminate_for_stop(self) -> bool:
        """End a started turn for every subscriber with a clean terminal frame, once."""
        if (
            not self.started
            or self.terminated
            or self.terminal_emitted
            or self.finished
            or self.stop_frame is None
        ):
            return False
        self.fail(self.stop_frame())
        self.terminated = True
        self.terminal_emitted = True
        return True

    def finish(self) -> None:
        self.finished = True
        self.primary.finish()
        for observer in list(self.observers):
            observer.finish()
        self.observers.clear()

    def attach_observer(self, subject_id: str = "") -> AsyncGenerator[bytes, None] | None:
        # A truncated replay would show an answer with a hole in it. The reader
        # waits for the saved answer instead.
        if self.finished or self.replay_truncated or len(self.observers) >= _MAX_OBSERVERS_PER_TURN:
            return None
        observer = _SubscriberQueue(
            is_primary=False,
            max_frames=_MAX_OBSERVER_FRAMES,
            max_bytes=_MAX_OBSERVER_BYTES,
        )
        snapshot = list(self.replay)
        self.observers.add(observer)

        def close() -> None:
            snapshot.clear()
            observer.frames.clear()
            observer.finish()

        async def _stream() -> AsyncGenerator[bytes, None]:
            try:
                with ends_on_revoke(subject_id, close):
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
    owner_id: str, conversation_id: str, *, subject_id: str = ""
) -> tuple[str, AsyncGenerator[bytes, None]] | None:
    """Attach a live mirror observer to an in-flight turn for ``(owner_id, conversation_id)``."""
    hub = _ACTIVE_HUBS.get((owner_id, conversation_id))
    if hub is None or hub.finished:
        return None
    stream = hub.attach_observer(subject_id)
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
    restart_frame: Callable[[], bytes] | None = None,
    stop_frame: Callable[[], bytes] | None = None,
    is_settling: Callable[[Event], bool] | None = None,
    primary_only: Callable[[], bool] | None = None,
    subject_id: str = "",
) -> AsyncGenerator[bytes, None]:
    """Keep preparation, timeout, detach, live mirroring, and settlement on one owner lane."""
    if pod_chat_draining():
        # Nothing ran: the app's existing busy handling retries or asks to resend.
        yield busy_frame()
        return
    key = (owner_id, conversation_id)
    existing = _OWNED_PRODUCERS.get(key)
    previous = _ACTIVE_HUBS.get(key)
    if (
        existing is not None
        and not existing.done()
        and previous is not None
        and previous.handoff_until is not None
        and not previous.waiting
    ):
        # Stop acknowledges intent. Only producer completion releases the encrypted
        # writer. A timeout or a disconnected successor must never cancel that writer.
        previous.waiting = True
        try:
            remaining = previous.handoff_until - time.monotonic()
            if remaining > 0:
                await asyncio.wait({existing}, timeout=remaining)
        finally:
            previous.waiting = False
        existing = _OWNED_PRODUCERS.get(key)
    if existing is not None and not existing.done():
        yield busy_frame()
        return
    if pod_chat_draining():
        yield busy_frame()
        return
    hub = _ActiveTurnHub(
        owner_id=owner_id,
        conversation_id=conversation_id,
        transport=transport,
        restart_frame=restart_frame,
        stop_frame=stop_frame,
    )
    holder = current_request_chat_key()
    # Retain before scheduling; completion releases even a task stopped pre-start.
    retained = holder.retain() if holder is not None else False
    timeout = holder.remaining_seconds if holder is not None else MAX_BINDING_SECONDS

    def end_for_revoke() -> bool:
        # A finished answer keeps saving, as for Stop, behind its own access checks.
        if hub.settling or hub.stop_requested or hub.task is None:
            return False
        hub.revoked = hub.stop_requested = True
        hub.begin_handoff(_STOP_HANDOFF_SECONDS)
        hub.task.cancel()
        return bool(hub.open_steps)

    async def produce() -> None:
        try:
            async with asyncio.timeout(timeout), aclosing(open_source()) as stream:
                # Exhaust the run: terminal delivery can precede encrypted cleanup.
                async for event in stream:
                    hub.started = True
                    if is_settling is not None and is_settling(event):
                        hub.settling = True
                    terminal = is_terminal(event)
                    if terminal:
                        hub.settling = True
                        hub.terminal_emitted = True
                        hub.begin_handoff(_TERMINAL_HANDOFF_SECONDS)
                    frame = encode(event)
                    if frame:
                        await hub.publish(
                            frame,
                            primary_only=not terminal
                            and primary_only is not None
                            and primary_only(),
                        )
        except asyncio.CancelledError:
            if hub.revoked:
                from hushh_mcp.runtime_providers.managed_text import ManagedTextAuthorityError

                hub.fail(
                    error_frame(
                        ManagedTextAuthorityError("Current owner invocation authority ended")
                    )
                )
                return
            if hub.stop_requested:
                hub.terminate_for_stop()
                return
            raise
        except Exception as exc:
            logger.warning("pod_chat.stream_failed err=%s", type(exc).__name__)
            hub.fail(error_frame(exc))

    async def produce_for_subject() -> None:
        _CURRENT_HUB.set(hub)
        CURRENT_SUBJECT.set(subject_id)
        with ends_on_revoke(subject_id, end_for_revoke):
            await produce()

    def settled(task: asyncio.Task[None]) -> None:
        if retained and holder is not None:
            holder.release()
        _PRODUCERS.discard(task)
        if _OWNED_PRODUCERS.get(key) is task:
            del _OWNED_PRODUCERS[key]
        if _ACTIVE_HUBS.get(key) is hub:
            del _ACTIVE_HUBS[key]
        if not task.cancelled() and task.exception() is not None:
            logger.error("pod_chat.producer_failed")
        hub.finish()
        _notify_owner_event(
            owner_id,
            "run_finished",
            {"conversationId": conversation_id, "transport": transport},
        )

    _ACTIVE_HUBS[key] = hub
    producer = asyncio.create_task(produce_for_subject())
    hub.task = producer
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


def _current_drain() -> asyncio.Task[int] | None:
    """The drain of the serving event loop; one from a finished loop is history."""
    task = _DRAIN_TASK
    if task is None:
        return None
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return task
    return task if task.get_loop() is loop else None


def pod_chat_draining() -> bool:
    """True once shutdown began; no new turn is admitted after this."""
    return _current_drain() is not None


async def _drain(timeout: float) -> int:
    from hushh_mcp.one_adk.pod_chat_titles import drain_title_jobs

    deadline = time.monotonic() + timeout
    hubs = [hub for hub in list(_ACTIVE_HUBS.values()) if not hub.finished]
    ended = sum(1 for hub in hubs if hub.terminate_for_restart())
    producers = [task for task in list(_PRODUCERS) if not task.done()]
    for task in producers:
        task.cancel()
    stuck = 0
    if producers:
        _done, pending = await asyncio.wait(producers, timeout=timeout)
        stuck = len(pending)
    await drain_title_jobs(max(0, deadline - time.monotonic()))
    # Fixed counts only: no owner, conversation or content reaches the log.
    logger.warning(
        "pod_chat.drained open_turns=%d restart_frames=%d cancelled=%d unfinished=%d",
        len(hubs),
        ended,
        len(producers),
        stuck,
    )
    return len(producers)


async def drain_pod_chat_turns(*, timeout: float = DRAIN_SECONDS) -> int:
    """Stop admitting turns and end every open one as a retryable restart.

    Idempotent: the shutdown watcher and the shutdown hook share one drain.
    Returns the number of producers that were cancelled.
    """
    global _DRAIN_TASK
    task = _current_drain()
    if task is None:
        task = _DRAIN_TASK = asyncio.get_running_loop().create_task(_drain(timeout))
    return await asyncio.shield(task)


def reset_pod_chat_drain() -> None:
    """A new serving lifetime admits turns again (app startup; tests)."""
    global _DRAIN_TASK
    _DRAIN_TASK = None


async def drain_pod_chat_on_shutdown(
    is_shutting_down: Callable[[], bool], *, poll_seconds: float = _SHUTDOWN_POLL_SECONDS
) -> int:
    """Wait for the server's exit signal, then drain. Runs for the process lifetime."""
    while not is_shutting_down():
        await asyncio.sleep(poll_seconds)
    return await drain_pod_chat_turns()
