"""The private agent records where its event loop was stuck, and nothing private."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time

from hushh_mcp.services.pod_loop_stall import LoopStallRecorder
from mcp_modules.log_redaction import redact_log_value


def _messages(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.name.endswith("pod_loop_stall")]


def _blocking_read(owner_secret: str) -> None:
    time.sleep(0.5)


async def test_a_stuck_loop_is_recorded_once_with_the_blocking_call(caplog):
    caplog.set_level(logging.WARNING)
    recorder = LoopStallRecorder(stall_seconds=0.1)
    recorder.start()
    await asyncio.sleep(0.05)
    _blocking_read("synthetic-private-value")
    await asyncio.sleep(0.2)
    recorder.stop()

    stalled, *_, ended = _messages(caplog)
    assert stalled.startswith("pod.loop_stalled at=")
    assert "test_pod_loop_stall.py" in stalled and ":_blocking_read" in stalled
    assert "synthetic-private-value" not in stalled
    # The retained log keeps every location: redaction changes none of them.
    places = next(r.args for r in caplog.records if r.msg.startswith("pod.loop_stalled"))
    assert len(places) > 3
    assert [redact_log_value(place) for place in places] == list(places)
    assert int(ended.rsplit("=", 1)[1]) >= 400


def _deep_library_call(depth: int) -> None:
    """Reach a blocking call of ours through many library frames."""
    if depth:
        json.loads("[0]", object_hook=None, parse_int=lambda _: _deep_library_call(depth - 1))
    else:
        time.sleep(0.5)


async def test_library_frames_do_not_push_out_the_caller(caplog):
    caplog.set_level(logging.WARNING)
    recorder = LoopStallRecorder(stall_seconds=0.1)
    recorder.start()
    await asyncio.sleep(0.05)
    _deep_library_call(4)
    await asyncio.sleep(0.2)
    recorder.stop()

    stalled = _messages(caplog)[0]
    assert stalled.count("json/") <= 3
    assert "test_library_frames_do_not_push_out_the_caller" in stalled


async def test_the_other_working_thread_is_named_and_a_parked_one_is_not(caplog):
    caplog.set_level(logging.WARNING)
    release, parked = threading.Event(), threading.Event()

    def busy_worker() -> None:
        while not release.is_set():
            sum(range(1000))

    def parked_worker() -> None:
        parked.wait()

    threads = [threading.Thread(target=busy_worker), threading.Thread(target=parked_worker)]
    for thread in threads:
        thread.start()
    recorder = LoopStallRecorder(stall_seconds=0.1)
    recorder.start()
    await asyncio.sleep(0.05)
    _blocking_read("synthetic")
    await asyncio.sleep(0.2)
    recorder.stop()
    release.set()
    parked.set()
    for thread in threads:
        thread.join()

    others = [m for m in _messages(caplog) if m.startswith("pod.loop_stall_other_thread at=")]
    assert any(":busy_worker" in message for message in others)
    assert not any(":parked_worker" in message for message in others)


async def test_waiting_without_blocking_records_nothing(caplog):
    caplog.set_level(logging.WARNING)
    recorder = LoopStallRecorder(stall_seconds=0.2)
    recorder.start()
    await asyncio.sleep(0.6)
    recorder.stop()
    assert _messages(caplog) == []


async def test_a_stopped_recorder_is_silent(caplog):
    caplog.set_level(logging.WARNING)
    recorder = LoopStallRecorder(stall_seconds=0.1)
    recorder.start()
    recorder.stop()
    await asyncio.sleep(0.05)
    _blocking_read("synthetic")
    await asyncio.sleep(0.05)
    assert _messages(caplog) == []
