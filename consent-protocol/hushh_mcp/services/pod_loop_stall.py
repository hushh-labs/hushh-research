"""Record where the private agent's event loop was stuck when it stops answering.

Measured on Dev 2026-12-20: the first connector read after a fresh image held
the whole agent for 10.9 s and 4.5 s, health checks included, while it used
about one second of processor time. It was waiting, and nothing recorded on
what. A watcher thread samples the loop thread's stack once per stall. Only
code locations are logged: no arguments, locals or source text.
"""

from __future__ import annotations

import asyncio
import logging
import sys
import threading
import time
from pathlib import PurePath

logger = logging.getLogger(__name__)

STALL_SECONDS = 1.0
_TICK_SECONDS = 0.25
_MAX_FRAMES = 14


def _where(thread_id: int) -> list[str]:
    """The stuck thread's innermost code locations, innermost first."""
    frame = sys._current_frames().get(thread_id)
    places: list[str] = []
    while frame is not None and len(places) < _MAX_FRAMES:
        code = frame.f_code
        name = "/".join(PurePath(code.co_filename).parts[-2:])
        places.append(f"{name}:{frame.f_lineno}:{code.co_name}")
        frame = frame.f_back
    return places or ["unknown"]


class LoopStallRecorder:
    """One heartbeat on the loop and one daemon thread that notices it stop."""

    def __init__(self, *, stall_seconds: float = STALL_SECONDS) -> None:
        self._stall_seconds = stall_seconds
        self._tick_seconds = min(_TICK_SECONDS, stall_seconds / 4)
        self._beat = time.monotonic()
        self._stopped = threading.Event()
        self._task: asyncio.Task[None] | None = None

    def start(self) -> None:
        """Watch the running loop. Call from that loop, once."""
        self._beat = time.monotonic()
        self._task = asyncio.get_running_loop().create_task(self._tick())
        threading.Thread(
            target=self._watch,
            args=(threading.get_ident(),),
            name="pod-loop-stall",
            daemon=True,
        ).start()

    def stop(self) -> None:
        self._stopped.set()
        if self._task is not None:
            self._task.cancel()

    async def _tick(self) -> None:
        while True:
            self._beat = time.monotonic()
            await asyncio.sleep(self._tick_seconds)

    def _watch(self, loop_thread: int) -> None:
        stuck_since: float | None = None
        while not self._stopped.wait(self._tick_seconds):
            beat = self._beat
            if stuck_since is not None and beat != stuck_since:
                logger.warning(
                    "pod.loop_stall_ended duration_ms=%d", int((beat - stuck_since) * 1000)
                )
                stuck_since = None
            if stuck_since is None and time.monotonic() - beat >= self._stall_seconds:
                stuck_since = beat
                places = _where(loop_thread)
                # One argument each: log redaction cuts a single value at 160 characters.
                logger.warning("pod.loop_stalled at=" + " < ".join(["%s"] * len(places)), *places)
