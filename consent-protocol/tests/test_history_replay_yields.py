"""A long history replay must not stop the agent from answering anything else.

UAT 2026-12-22: two agents froze five times for 1.1 to 1.3 s just after start,
each time inside replay_chain. Prefetched records are already in memory, so
awaiting them never handed control back.
"""

from __future__ import annotations

import asyncio
import time

import pytest

from hushh_mcp.services.pod_log_replay import PodLogTampered, replay_chain

_RECORDS = 120
_WORK_SECONDS = 0.002


def _sha(seq, kind, payload, prev_sha):
    return f"{seq}:{kind}:{payload}:{prev_sha}"


def _history(count: int = _RECORDS):
    blobs, prev_key, prev_sha = {}, None, None
    for seq in range(1, count + 1):
        key, sha = f"k{seq}", _sha(seq, "note", seq, prev_sha)
        blobs[key.encode()] = {
            "seq": seq,
            "kind": "note",
            "payload": seq,
            "prev_key": prev_key,
            "prev_sha": prev_sha,
            "sha": sha,
        }
        prev_key, prev_sha = key, sha
    return blobs, {"seq": count, "key": prev_key, "sha": prev_sha}


async def _replay(blobs, head):
    async def in_memory(key):
        return key.encode()

    def slow_unseal(blob):
        until = time.perf_counter() + _WORK_SECONDS
        while time.perf_counter() < until:
            pass
        return blobs[blob]

    return await replay_chain(head, read_record=in_memory, unseal=slow_unseal, record_sha=_sha)


@pytest.mark.asyncio
async def test_other_work_runs_while_a_long_in_memory_history_replays():
    blobs, head = _history()
    turns = 0

    async def other_work():
        nonlocal turns
        while True:
            turns += 1
            await asyncio.sleep(0)

    task = asyncio.create_task(other_work())
    await asyncio.sleep(0)
    before = turns
    records = await _replay(blobs, head)
    during = turns - before
    task.cancel()

    assert [record["seq"] for record in records] == list(range(1, _RECORDS + 1))
    # About 240 ms of work in 20 ms slices. Without yielding this is zero.
    assert during >= 4


@pytest.mark.asyncio
async def test_yielding_does_not_weaken_tamper_detection():
    blobs, head = _history()
    blobs[b"k3"]["payload"] = "altered"

    with pytest.raises(PodLogTampered):
        await _replay(blobs, head)


@pytest.mark.asyncio
async def test_a_replay_can_be_cancelled_between_slices():
    blobs, head = _history()
    task = asyncio.create_task(_replay(blobs, head))
    await asyncio.sleep(0)
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task
