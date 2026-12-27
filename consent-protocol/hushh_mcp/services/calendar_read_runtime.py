"""Calendar read runtime: per-request timing, one pooled Google client, and coalesced display reads.

Three small pieces that sit under ``GoogleCalendarService._request`` and change nothing about what a read
means:

* ``ServerTiming``: the hops of one Calendar read (token, Google, cache) reported as a ``Server-Timing`` header,
  so a slow screen can be attributed to a hop from the browser's network panel instead of guessed.
* ``calendar_read_client``: one keep-alive ``httpx.AsyncClient`` per event loop for reads, so a board that needs
  six Google calls does not pay six TCP and TLS handshakes. Writes keep a fresh client each time.
* ``ReadFlights``: identical reads in flight share one Google call (singleflight), and, only inside a
  ``read_cache_scope`` (the display-only read routes), a short-lived copy answers repeats for a few seconds.
  Entries are keyed by owner, the exact account grant generation, method, path and query, never by owner alone,
  and every Calendar write drops that owner's entries (before and after the write), so a screen never shows a
  copy older than the owner's own last change on this process.
"""

from __future__ import annotations

import asyncio
import contextvars
import copy
import json
import os
import time
import weakref
from collections import OrderedDict
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from typing import Any

import httpx

# ---------------------------------------------------------------------------------------------------------------
# Server-Timing
# ---------------------------------------------------------------------------------------------------------------


class ServerTiming:
    """The hops of one request. Parallel calls report their longest one, with the total work in the note."""

    def __init__(self, clock: Callable[[], float] = time.perf_counter) -> None:
        self._clock = clock
        self._started = clock()
        self._longest: dict[str, float] = {}
        self._total: dict[str, float] = {}
        self._calls: dict[str, int] = {}
        self._notes: dict[str, str] = {}
        self._outcomes: dict[str, dict[str, int]] = {}

    def add(self, name: str, milliseconds: float) -> None:
        self._longest[name] = max(self._longest.get(name, 0.0), milliseconds)
        self._total[name] = self._total.get(name, 0.0) + milliseconds
        self._calls[name] = self._calls.get(name, 0) + 1

    def mark_once(self, name: str, note: str = "") -> None:
        """Record the time from the request's start to now, the first time only."""
        if name not in self._longest:
            self.add(name, self.elapsed_ms())
            if note:
                self._notes[name] = note

    def outcome(self, name: str, label: str) -> None:
        counts = self._outcomes.setdefault(name, {})
        counts[label] = counts.get(label, 0) + 1

    def elapsed_ms(self) -> float:
        return (self._clock() - self._started) * 1000

    def header(self) -> str:
        parts: list[str] = []
        for name, longest in self._longest.items():
            calls = self._calls[name]
            note = self._notes.get(name) or (
                f"{calls} calls, {self._total[name]:.0f}ms total" if calls > 1 else ""
            )
            parts.append(f"{name};dur={longest:.1f}" + (f';desc="{note}"' if note else ""))
        for name, counts in self._outcomes.items():
            summary = ", ".join(f"{count} {label}" for label, count in sorted(counts.items()))
            parts.append(f'{name};desc="{summary}"')
        parts.append(f"total;dur={self.elapsed_ms():.1f}")
        return ", ".join(parts)


_timing: contextvars.ContextVar[ServerTiming | None] = contextvars.ContextVar(
    "calendar_server_timing", default=None
)


def begin_server_timing() -> tuple[ServerTiming, contextvars.Token[ServerTiming | None]]:
    timing = ServerTiming()
    return timing, _timing.set(timing)


def end_server_timing(token: contextvars.Token[ServerTiming | None]) -> None:
    _timing.reset(token)


def current_server_timing() -> ServerTiming | None:
    return _timing.get()


@contextmanager
def timed(name: str) -> Iterator[None]:
    """Time a hop into the current request's ``Server-Timing``. A no-op outside a timed request."""
    timing = _timing.get()
    if timing is None:
        yield
        return
    started = time.perf_counter()
    try:
        yield
    finally:
        timing.add(name, (time.perf_counter() - started) * 1000)


# ---------------------------------------------------------------------------------------------------------------
# One keep-alive client for reads
# ---------------------------------------------------------------------------------------------------------------

_LIMITS = httpx.Limits(max_connections=64, max_keepalive_connections=32, keepalive_expiry=30.0)
_pools: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, dict[float, tuple[Any, httpx.AsyncClient]]
] = weakref.WeakKeyDictionary()


def _shared_client(timeout: float) -> httpx.AsyncClient:
    # A client is bound to the loop that opened its connections, so each loop keeps its own.
    pool = _pools.setdefault(asyncio.get_running_loop(), {})
    factory = httpx.AsyncClient
    entry = pool.get(timeout)
    if entry is None or entry[0] is not factory or getattr(entry[1], "is_closed", False):
        entry = (factory, factory(timeout=timeout, limits=_LIMITS))
        pool[timeout] = entry
    return entry[1]


@asynccontextmanager
async def calendar_http_client(*, reads: bool, timeout: float) -> AsyncIterator[httpx.AsyncClient]:
    """Reads share a pooled keep-alive client. A write never reuses a connection: it gets a fresh one."""
    if not reads:
        async with httpx.AsyncClient(timeout=timeout) as client:
            yield client
        return
    yield _shared_client(timeout)


async def close_calendar_http_clients() -> None:
    """Close the pooled clients on shutdown."""
    pools = list(_pools.values())
    _pools.clear()
    for pool in pools:
        for _factory, client in pool.values():
            close = getattr(client, "aclose", None)
            if close is not None:
                try:
                    await close()
                except Exception:  # noqa: BLE001 - shutdown must not fail on a half-closed client
                    pass


# ---------------------------------------------------------------------------------------------------------------
# Coalesced display reads
# ---------------------------------------------------------------------------------------------------------------

_cache_scope: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "calendar_read_cache_scope", default=False
)
_bypass: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "calendar_read_cache_bypass", default=False
)


@contextmanager
def read_cache_scope(*, refresh: bool = False) -> Iterator[None]:
    """Allow the short-lived copy for display-only reads in this request. ``refresh`` skips it for this request."""
    scope = _cache_scope.set(True)
    bypass = _bypass.set(refresh)
    try:
        yield
    finally:
        _bypass.reset(bypass)
        _cache_scope.reset(scope)


def read_cache_active() -> bool:
    return _cache_scope.get()


def _ttl_seconds() -> float:
    try:
        return max(0.0, float(os.getenv("CALENDAR_READ_CACHE_TTL_SECONDS", "30")))
    except ValueError:
        return 30.0


class ReadFlights:
    """Singleflight plus a short TTL copy for identical reads. Values are deep-copied on the way out."""

    def __init__(
        self, *, max_entries: int = 256, clock: Callable[[], float] = time.monotonic
    ) -> None:
        self._max = max_entries
        self._clock = clock
        self._entries: OrderedDict[tuple[Any, ...], tuple[float, Any]] = OrderedDict()
        self._flights: dict[tuple[Any, ...], asyncio.Future[Any]] = {}
        self._generation: dict[str, int] = {}

    @staticmethod
    def key(
        *, user_id: str, binding: tuple[str, ...], method: str, path: str, params: Any
    ) -> tuple[Any, ...]:
        return (
            user_id,
            tuple(binding),
            method.upper(),
            path,
            json.dumps(params or {}, sort_keys=True, default=str, separators=(",", ":")),
        )

    def invalidate_user(self, user_id: str) -> None:
        """Drop every copy for this owner, and make any read already in flight unfit to be stored."""
        self._generation[user_id] = self._generation.get(user_id, 0) + 1
        for key in [key for key in self._entries if key[0] == user_id]:
            self._entries.pop(key, None)
        # A read that began before the write must not be joined by a read that begins after it.
        for key in [key for key in self._flights if key[0] == user_id]:
            self._flights.pop(key, None)

    def clear(self) -> None:
        self._entries.clear()
        self._flights.clear()
        self._generation.clear()

    async def load(self, key: tuple[Any, ...], loader: Callable[[], Awaitable[Any]]) -> Any:
        timing = _timing.get()
        ttl = _ttl_seconds()
        stored = read_cache_active() and ttl > 0
        if _bypass.get() or not read_cache_active():
            # An explicit refresh (or a read that did not opt in) answers from the provider and, for a refresh,
            # leaves the fresher copy behind.
            generation = self._generation.get(key[0], 0)
            value = await loader()
            if timing is not None:
                timing.outcome("cache", "bypass" if _bypass.get() else "off")
            if _bypass.get() and stored and generation == self._generation.get(key[0], 0):
                self._store(key, value, ttl)
            return value
        hit = self._entries.get(key)
        if hit is not None and hit[0] > self._clock():
            self._entries.move_to_end(key)
            if timing is not None:
                timing.outcome("cache", "hit")
            return copy.deepcopy(hit[1])
        flight = self._flights.get(key)
        joined = flight is not None
        if flight is None:
            generation = self._generation.get(key[0], 0)
            flight = asyncio.ensure_future(loader())
            self._flights[key] = flight
            flight.add_done_callback(
                lambda task: self._settle(key, generation, ttl if stored else 0.0, task)
            )
        if timing is not None:
            timing.outcome("cache", "joined" if joined else "miss")
        # One caller going away must not cancel the read the others are waiting on.
        return copy.deepcopy(await asyncio.shield(flight))

    def _settle(
        self, key: tuple[Any, ...], generation: int, ttl: float, task: asyncio.Future[Any]
    ) -> None:
        if self._flights.get(key) is task:
            del self._flights[key]
        if task.cancelled() or task.exception() is not None:
            return
        # A write since this read began makes its answer unfit to keep.
        if ttl > 0 and generation == self._generation.get(key[0], 0):
            self._store(key, copy.deepcopy(task.result()), ttl)

    def _store(self, key: tuple[Any, ...], value: Any, ttl: float) -> None:
        self._entries[key] = (self._clock() + ttl, value)
        self._entries.move_to_end(key)
        while len(self._entries) > self._max:
            self._entries.popitem(last=False)


_flights = ReadFlights()

_DIGEST_INDEX_TTL_S = 300.0
_DIGEST_INDEX_MAX = 2048
# (user_id, account_id, subject, digest) -> (expires_at, calendar_id, event_id)
_digest_index: OrderedDict[tuple[str, str, str, str], tuple[float, str, str]] = OrderedDict()


def remember_event_digest(
    *,
    user_id: str,
    account_id: str,
    subject: str,
    digest: str,
    calendar_id: str,
    event_id: str,
    ttl_s: float = _DIGEST_INDEX_TTL_S,
) -> None:
    """Remember the provider (calendar_id, event_id) behind a keyed digest for this owner."""
    if not (user_id and digest and calendar_id and event_id):
        return
    key = (user_id, account_id or "default", subject, digest)
    _digest_index[key] = (time.monotonic() + ttl_s, calendar_id, event_id)
    _digest_index.move_to_end(key)
    while len(_digest_index) > _DIGEST_INDEX_MAX:
        _digest_index.popitem(last=False)


def lookup_event_digest(
    *,
    user_id: str,
    account_id: str,
    subject: str,
    digest: str,
) -> tuple[str, str] | None:
    """Return cached (calendar_id, event_id) for this owner+subject digest, or None if cold/expired."""
    key = (user_id, account_id or "default", subject, digest)
    entry = _digest_index.get(key)
    if entry is None:
        return None
    if entry[0] <= time.monotonic():
        _digest_index.pop(key, None)
        return None
    _digest_index.move_to_end(key)
    return entry[1], entry[2]


def invalidate_event_digests(user_id: str | None = None) -> None:
    if user_id is None:
        _digest_index.clear()
        return
    for key in [k for k in _digest_index if k[0] == user_id]:
        _digest_index.pop(key, None)


def read_flights() -> ReadFlights:
    return _flights


def invalidate_calendar_reads(user_id: str) -> None:
    """Called around every Calendar write: nothing remembered for this owner outlives it."""
    from hushh_mcp.services.mail_meeting_settlement import (  # noqa: PLC0415
        forget as forget_meetings,
    )

    _flights.invalidate_user(user_id)
    invalidate_event_digests(user_id)
    forget_meetings(user_id)
