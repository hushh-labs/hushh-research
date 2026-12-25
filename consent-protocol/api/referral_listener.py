"""Referral NOTIFY listener: LISTEN one_referral_changed, push to open streams.

The Referrals tab used to poll. A referral changes state from something the
OTHER person did -- they finished setup, they opened an agent, their credited
minutes crossed the bar -- and the referrer is touching nothing while any of
that happens, so a number that only moves on a reload is wrong the moment it is
drawn.

This is the bridge: Postgres raises NOTIFY on the write, every backend instance
holds one LISTEN connection, and each pushes to the queues of whichever
referrers happen to have a stream open on that instance.

WHY A DOORBELL, NOT A PAYLOAD. What arrives on the queue is "your referrals
changed" and a reason. It carries nothing about the referred person, because a
NOTIFY payload travels to every listening connection on the database, and
because deciding what a referrer may see already has one owner -- the
authenticated summary endpoint. Copying that decision into a trigger would mean
maintaining it in two places and getting it wrong in the one nobody reads.

Modelled on api/consent_listener.py, which has run this same shape in
production; the differences are the channel, the queue key, and the fact that
nothing here sends a push notification.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import random
from typing import Any, Dict

from db import listener_connection as listener_transport

logger = logging.getLogger(__name__)

CHANNEL = "one_referral_changed"

# One bounded queue per authenticated stream on THIS instance. Bounded, because
# a client that stops reading must not be able to grow a queue without limit --
# and because a referrer who has fallen behind by more than a few doorbells
# learns nothing extra from the older ones.
_QUEUE_MAXSIZE = 16
_RETRY_SECONDS = 5
_MAX_RETRY_SECONDS = 60
_HEALTH_INTERVAL_SECONDS = 30
_HEALTH_TIMEOUT_SECONDS = 5

_queues: Dict[str, set[asyncio.Queue]] = {}
_queues_lock = asyncio.Lock()
_listener_active = False
_listener_generation = 0
_serving_loop: asyncio.AbstractEventLoop | None = None


def get_referral_queue(user_id: str) -> asyncio.Queue:
    """The queue a referrer's open stream reads from."""
    queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=_QUEUE_MAXSIZE)
    _queues.setdefault(user_id, set()).add(queue)
    return queue


async def release_referral_queue(user_id: str, queue: asyncio.Queue) -> None:
    """Remove only this device's stream; other devices keep their own queue."""
    async with _queues_lock:
        subscribers = _queues.get(user_id)
        if subscribers is not None:
            subscribers.discard(queue)
            if not subscribers:
                _queues.pop(user_id, None)


def get_referral_listener_status() -> dict:
    return {
        "active": _listener_active,
        "channel": CHANNEL,
        "queue_count": sum(len(queues) for queues in _queues.values()),
    }


def get_referral_listener_state() -> tuple[bool, int]:
    """Read stream health without traversing every subscriber."""
    return _listener_active, _listener_generation


def _set_listener_active(active: bool) -> None:
    """Close existing streams on loss; reconnect performs an authenticated resync."""
    global _listener_active, _listener_generation
    was_active = _listener_active
    _listener_active = active
    if was_active and not active:
        _listener_generation += 1
        loop = _serving_loop
        queues = tuple(queue for subscribers in _queues.values() for queue in subscribers)
        if loop is not None and loop.is_running():
            loop.call_soon_threadsafe(_wake_disconnected_streams, queues)
        else:
            _wake_disconnected_streams(queues)


def _wake_disconnected_streams(queues: tuple[asyncio.Queue, ...]) -> None:
    for queue in queues:
        if queue.full():
            queue.get_nowait()
        queue.put_nowait({"listener_unavailable": True})


async def _wait_for_referral_connection(connection) -> None:
    """Wake on termination in both shared-lease and legacy listener modes."""
    add_termination = getattr(connection, "add_termination_listener", None)
    if add_termination is None:
        await listener_transport.wait_for_listener_connection(connection, _HEALTH_INTERVAL_SECONDS)
        await asyncio.wait_for(connection.fetchval("SELECT 1"), timeout=_HEALTH_TIMEOUT_SECONDS)
        return
    unavailable = asyncio.Event()

    def terminated(_connection) -> None:
        unavailable.set()

    add_termination(terminated)
    try:
        if connection.is_closed():
            raise ConnectionError("Referral LISTEN session is unavailable")
        try:
            await asyncio.wait_for(unavailable.wait(), timeout=_HEALTH_INTERVAL_SECONDS)
        except TimeoutError:
            # Detect a silent half-open socket, not just an observed close.
            await asyncio.wait_for(connection.fetchval("SELECT 1"), timeout=_HEALTH_TIMEOUT_SECONDS)
            return
        raise ConnectionError("Referral LISTEN session is unavailable")
    finally:
        with contextlib.suppress(Exception):
            connection.remove_termination_listener(terminated)


def _push(user_id: str, data: Dict[str, Any]) -> None:
    """Hand one doorbell to a waiting stream, if there is one on this instance.

    Never blocks and never raises. A full queue is dropped on purpose: the
    client's next read of the summary is a full refresh anyway, so a missed
    doorbell costs a few seconds of staleness, while blocking the LISTEN
    callback would stall every other referrer's stream behind it.
    """
    for queue in tuple(_queues.get(user_id, ())):
        try:
            if queue.full():
                queue.get_nowait()  # retain the newest state-change doorbell
            queue.put_nowait(data)
        except Exception:
            logger.exception("referral_listener.push_failed")


def _broadcast(message: Dict[str, Any]) -> None:
    # This doorbell contains no balances, membership or identity information.
    for user_id in list(_queues):
        _push(user_id, message)


def _deliver(user_id: str, message: Dict[str, Any]) -> None:
    if user_id:
        _push(user_id, message)
        reason = str(message.get("reason") or "").strip().lower()
        if any(
            tok in reason for tok in ("join", "qualif", "milestone", "reward", "award", "signup")
        ):
            try:
                from hushh_mcp.services.push_notifications import send_referral_activity_push

                loop = _serving_loop
                if loop is not None and loop.is_running():
                    loop.run_in_executor(
                        None, lambda: send_referral_activity_push(user_id, reason=reason)
                    )
            except Exception as exc:  # noqa: BLE001
                logger.debug(
                    "referral_listener.push_dispatch_skipped error_type=%s",
                    type(exc).__name__,
                )
    else:
        _broadcast(message)


def _notify_callback(connection, pid, channel, payload: str) -> None:
    """Sync callback asyncpg invokes on NOTIFY. Must not block or raise."""
    try:
        data = json.loads(payload or "{}")
    except Exception:  # noqa: BLE001
        logger.warning("referral_listener.bad_payload")
        return

    if not isinstance(data, dict):
        return
    user_id = str(data.get("referrer_user_id") or "").strip()
    message = {"reason": str(data.get("reason") or "changed")}
    if not user_id and message["reason"] not in {
        "leaderboard_published",
        "weekly_prizes_enabled",
        "circle_wars_changed",
    }:
        return

    loop = _serving_loop
    if loop is not None and loop.is_running():
        # asyncpg may deliver on a different loop than the one serving requests.
        loop.call_soon_threadsafe(_deliver, user_id, message)
    else:
        _deliver(user_id, message)


async def run_referral_listener() -> None:
    """Long-running task: LISTEN one_referral_changed for this instance.

    One connection per instance, not per stream. Postgres broadcasts a NOTIFY to
    every listening connection on the database, so each instance receives every
    referral change and pushes only to the referrers it happens to be serving --
    which is what makes this work across several Cloud Run instances without any
    instance-to-instance messaging.
    """
    global _serving_loop

    with contextlib.suppress(RuntimeError):
        _serving_loop = asyncio.get_running_loop()

    from db.connection import get_pool

    failures = 0
    while True:
        conn = None
        pool = None
        try:
            pool = await get_pool()
            conn = await listener_transport.acquire_listener_connection(pool)
            await conn.execute(f"LISTEN {CHANNEL}")
            await conn.add_listener(CHANNEL, _notify_callback)
            _set_listener_active(True)
            failures = 0
            logger.info("Referral NOTIFY listener active (%s)", CHANNEL)
            while True:
                await _wait_for_referral_connection(conn)
        except asyncio.CancelledError:
            logger.info("Referral listener cancelled")
            return
        except Exception as exc:  # noqa: BLE001
            failures += 1
            logger.exception("Referral listener error: %s", exc)
        finally:
            _set_listener_active(False)
            if conn is not None:
                with contextlib.suppress(Exception):
                    await conn.remove_listener(CHANNEL, _notify_callback)
                with contextlib.suppress(Exception):
                    await conn.execute(f"UNLISTEN {CHANNEL}")
                with contextlib.suppress(Exception):
                    await listener_transport.release_listener_connection(pool, conn)
        base_delay = _RETRY_SECONDS * 2 ** min(failures - 1, 4)
        delay = min(base_delay * random.uniform(0.8, 1.2), _MAX_RETRY_SECONDS)  # noqa: S311
        await asyncio.sleep(delay)
