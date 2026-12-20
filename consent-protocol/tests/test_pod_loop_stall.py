"""The private agent records where its event loop was stuck, and nothing private."""

from __future__ import annotations

import asyncio
import logging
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

    stalled, ended = _messages(caplog)
    assert stalled.startswith("pod.loop_stalled at=")
    assert "test_pod_loop_stall.py" in stalled and ":_blocking_read" in stalled
    assert "synthetic-private-value" not in stalled
    # The retained log keeps every location: redaction changes none of them.
    places = next(r.args for r in caplog.records if r.msg.startswith("pod.loop_stalled"))
    assert len(places) > 3
    assert [redact_log_value(place) for place in places] == list(places)
    assert int(ended.rsplit("=", 1)[1]) >= 400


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
