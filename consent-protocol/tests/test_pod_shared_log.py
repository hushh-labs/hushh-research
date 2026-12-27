"""The private agent keeps one log object, so verified history is read once.

A new log object per request emptied every fold cache, so each Calendar page
walked the whole history again. On a large account that outlived the gateway and
filled the owner's request slots.
"""

from __future__ import annotations

import asyncio
import base64
from typing import Optional

import pytest

from hushh_mcp.services import pod_fold_checkpoint, pod_log_fold, pod_storage
from hushh_mcp.services.calendar_insights_memory import HISTORY_LOADING, CalendarInsightsMemory
from hushh_mcp.services.calendar_pod_booking import GRANT_KIND, PodBookingGrants
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.pod_commit_log import LocalObjectStore
from hushh_mcp.services.pod_custody_port import clear_pod_log_key_cache
from hushh_mcp.services.pod_log_fold import FoldStillRunning, fold_kinds
from hushh_mcp.services.pod_memory_service import _resolve_log

OWNER = "ha1_shared"


class _CountingStore(LocalObjectStore):
    record_reads = 0
    delay = 0.0

    async def get(self, key: str) -> Optional[bytes]:
        if key.startswith("records/"):
            type(self).record_reads += 1
            if type(self).delay:
                await asyncio.sleep(type(self).delay)
        return await super().get(key)


@pytest.fixture
def pod(monkeypatch, tmp_path):
    monkeypatch.setenv("POD_STORAGE_BACKEND", "commit_log")
    monkeypatch.setenv("POD_STORAGE_LOCAL_ROOT", str(tmp_path))
    monkeypatch.setenv("HUSSH_ID", OWNER)
    monkeypatch.setenv("HUSSH_POD_LOG_KEY", base64.b64encode(b"\x42" * 32).decode())
    _CountingStore.record_reads, _CountingStore.delay = 0, 0.0
    monkeypatch.setattr(pod_storage, "_object_store", lambda: _CountingStore(str(tmp_path)))
    pod_storage.forget_shared_pod_log()
    yield _CountingStore
    pod_storage.forget_shared_pod_log()


def _memory() -> CalendarInsightsMemory:
    return CalendarInsightsMemory(owner=OWNER, account="a1", subject="s1", private=True)


async def _history(records: int = 40) -> None:
    log = _resolve_log()
    for index in range(records):
        await log.append("unrelated_noise_v1", {"index": index})
    await _memory().put("note", calendar_id="primary", event_id="e1", fields={"text": "kept"})


def test_every_request_gets_the_same_log_until_the_key_is_cleared(pod):
    first = _resolve_log()
    assert _resolve_log() is first
    clear_pod_log_key_cache()
    assert _resolve_log() is not first


async def test_clearing_the_key_also_drops_the_sealed_record_cache(pod, monkeypatch):
    cleared: list[int] = []
    monkeypatch.setattr(
        pod, "clear_immutable_record_cache", lambda self: cleared.append(1), raising=False
    )
    held = _resolve_log()
    await _history(3)
    epoch = held.read_epoch

    clear_pod_log_key_cache()

    assert cleared and held.read_epoch > epoch
    assert _resolve_log() is not held


async def test_a_second_request_reads_no_history(pod):
    await _history()
    pod_storage.forget_shared_pod_log()
    assert [row["text"] for row in await _memory().read()] == ["kept"]
    pod.record_reads = 0
    assert [row["text"] for row in await _memory().read()] == ["kept"]
    assert pod.record_reads == 0


async def test_a_restart_starts_from_the_sealed_checkpoint(pod):
    await _history(80)
    pod_storage.forget_shared_pod_log()
    await _memory().read()
    saved = await _resolve_log().object_store.get(pod_fold_checkpoint.CALENDAR_INSIGHTS_KEY)
    assert saved is not None and b"kept" not in saved

    pod_storage.forget_shared_pod_log()  # a new process
    pod.record_reads = 0
    assert [row["text"] for row in await _memory().read()] == ["kept"]
    assert pod.record_reads <= 2


async def test_booking_links_restart_from_their_checkpoint(pod):
    log = _resolve_log()
    await log.append(GRANT_KIND, {"owner": OWNER, "link_id": "l1", "revision": 1})
    for index in range(80):
        await log.append("unrelated_noise_v1", {"index": index})
    pod_storage.forget_shared_pod_log()
    first = await PodBookingGrants(OWNER, _resolve_log(), provider=object()).snapshot()

    pod_storage.forget_shared_pod_log()
    pod.record_reads = 0
    again = await PodBookingGrants(OWNER, _resolve_log(), provider=object()).snapshot()
    assert again == first
    assert pod.record_reads <= 2


async def test_a_slow_first_read_finishes_after_the_caller_stops_waiting(pod):
    await _history(20)
    pod_storage.forget_shared_pod_log()
    log, pod.delay, pod.record_reads = _resolve_log(), 0.02, 0

    async def read():
        return await fold_kinds(
            log,
            kinds=frozenset({"unrelated_noise_v1"}),
            key="count",
            initial=0,
            reducer=lambda count, batch: count + len(batch),
            wait_seconds=0.05,
        )

    with pytest.raises(FoldStillRunning):
        await read()
    with pytest.raises(FoldStillRunning):  # joins the same walk
        await read()
    await asyncio.sleep(1.0)
    walked = pod.record_reads
    assert (await read())[0] == 20
    assert pod.record_reads == walked <= 22  # one walk for every caller


async def test_history_still_loading_is_said_plainly(pod, monkeypatch):
    from hushh_mcp.services import calendar_insights_memory

    await _history(20)
    pod_storage.forget_shared_pod_log()
    pod.delay = 0.05
    monkeypatch.setattr(calendar_insights_memory, "_HISTORY_WAIT_SECONDS", 0.01)
    with pytest.raises(GoogleConnectionError) as failure:
        await _memory().read()
    assert failure.value.reason_code == HISTORY_LOADING
    assert failure.value.status_code == 503
    await asyncio.sleep(1.5)
    assert [row["text"] for row in await _memory().read()] == ["kept"]


async def test_a_warm_log_keeps_saving_its_checkpoint(pod):
    await _history(80)
    pod_storage.forget_shared_pod_log()
    await _memory().read()  # the cold read saves the slot
    await _history(pod_fold_checkpoint.INTERVAL + 1)
    await _memory().read()  # warm: only the newer records, and the slot moves on
    pod_storage.forget_shared_pod_log()  # a new process
    pod.record_reads = 0

    assert [row["text"] for row in await _memory().read()] == ["kept"]
    assert pod.record_reads <= 2


async def test_a_fold_begun_before_a_key_clear_is_never_joined_again(pod):
    await _history()
    pod_storage.forget_shared_pod_log()
    pod.delay = 0.01
    log = _resolve_log()
    reading = dict(
        kinds=frozenset({"unrelated_noise_v1"}),
        key="stale",
        initial=0,
        reducer=lambda total, rows: total + len(rows),
        wait_seconds=0.001,
    )
    with pytest.raises(FoldStillRunning):
        await fold_kinds(log, **reading)
    (stale,) = [task for slot, task in pod_log_fold._FIRST_FOLDS.items() if slot[0] == id(log)]

    clear_pod_log_key_cache()
    await asyncio.sleep(0.05)

    assert stale.cancelled()
    assert not [slot for slot in pod_log_fold._FIRST_FOLDS if slot[0] == id(log)]
