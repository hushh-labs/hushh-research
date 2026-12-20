"""Record where the private agent's event loop was stuck when it stops answering.

Measured on Dev 2026-12-20: the first connector read after a fresh image held
the whole agent for 10.9 s and 4.5 s, health checks included, while it used
about one second of processor time. It was waiting, and nothing recorded on
what. A watcher thread samples the loop thread's stack once per stall, and the
other working threads, because a loop can also be stuck waiting for one of them
to let go of the interpreter. Only code locations are logged: no arguments,
locals or source text.
"""

from __future__ import annotations

import asyncio
import logging
import sys
import threading
import time
from pathlib import PurePath
from types import FrameType

logger = logging.getLogger(__name__)

STALL_SECONDS = 1.0
_TICK_SECONDS = 0.25
_MAX_FRAMES = 14
#: Library frames kept from the innermost end. Past these only this repo's frames
#: are logged, so a long HTTP client stack cannot push out the caller that matters.
_LIBRARY_FRAMES = 3
_OTHER_THREADS = 3
_OTHER_FRAMES = 4
#: Innermost functions of a thread that is parked, not working.
_PARKED = {
    ("threading.py", "wait"),
    ("threading.py", "_wait_for_tstate_lock"),
    ("queue.py", "get"),
    ("thread.py", "_worker"),
    ("selectors.py", "select"),
}


def _where(frame: FrameType | None, limit: int = _MAX_FRAMES) -> list[str]:
    """One thread's innermost code locations, innermost first."""
    places: list[str] = []
    library = 0
    while frame is not None and len(places) < limit:
        code = frame.f_code
        path = PurePath(code.co_filename)
        ours = not {"site-packages", "lib"} & set(path.parts) and not code.co_filename.startswith(
            "<"
        )
        library += not ours
        if ours or library <= _LIBRARY_FRAMES:
            places.append(f"{'/'.join(path.parts[-2:])}:{frame.f_lineno}:{code.co_name}")
        frame = frame.f_back
    return places or ["unknown"]


def _working_threads(frames: dict[int, FrameType], skip: set[int]) -> list[list[str]]:
    """Where the other threads that are doing something are, a few frames each."""
    return [
        _where(frame, _OTHER_FRAMES)
        for thread_id, frame in frames.items()
        if thread_id not in skip
        and (PurePath(frame.f_code.co_filename).name, frame.f_code.co_name) not in _PARKED
    ][:_OTHER_THREADS]


def _log_places(label: str, places: list[str]) -> None:
    # One argument each: log redaction cuts a single value at 160 characters.
    logger.warning(label + " at=" + " < ".join(["%s"] * len(places)), *places)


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
                frames = sys._current_frames()
                _log_places("pod.loop_stalled", _where(frames.get(loop_thread)))
                for places in _working_threads(frames, {loop_thread, threading.get_ident()}):
                    _log_places("pod.loop_stall_other_thread", places)
