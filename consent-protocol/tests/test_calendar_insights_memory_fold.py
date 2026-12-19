"""Calendar Insights notes in a private agent fold only new records.

Every Calendar activity request reads these notes. Reading them must not decrypt
the owner's whole history each time, and must still return exactly what a full
replay would: the owner's and this Google identity's notes, latest write wins.
"""

from __future__ import annotations

from typing import Optional

import pytest

from hushh_mcp.services.calendar_insights_memory import CalendarInsightsMemory
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog, PodLogFenced

OWNER = "ha1_insights"


class _CountingStore(LocalObjectStore):
    def __init__(self, root: str) -> None:
        super().__init__(root)
        self.record_reads = 0

    async def get(self, key: str) -> Optional[bytes]:
        if key.startswith("records/"):
            self.record_reads += 1
        return await super().get(key)


@pytest.fixture
def pod(monkeypatch, tmp_path):
    store = _CountingStore(str(tmp_path / "s"))
    log = PodCommitLog(store, b"\x31" * 32, owner_id=OWNER)
    monkeypatch.setattr(CalendarInsightsMemory, "_pod_log", staticmethod(lambda: log))
    return store, log


def _memory(owner: str = OWNER, subject: str = "subject-a") -> CalendarInsightsMemory:
    return CalendarInsightsMemory(owner=owner, account="acct-1", subject=subject, private=True)


async def _note(memory: CalendarInsightsMemory, event_id: str, text: str) -> None:
    await memory.put("note", calendar_id="primary", event_id=event_id, fields={"text": text})


async def test_reads_match_full_replay_and_warm_reads_touch_no_history(pod):
    store, log = pod
    mine, other_subject, other_owner = _memory(), _memory(subject="b"), _memory(owner="x")
    for index in range(30):
        await log.append("unrelated_noise_v1", {"index": index})
    await _note(mine, "e1", "first")
    await _note(other_subject, "e1", "not this identity")
    await _note(other_owner, "e1", "not this owner")
    await _note(mine, "e2", "second")
    await _note(mine, "e1", "first, edited")

    rows = await mine.read()
    assert sorted((row["event_id"], row["text"]) for row in rows) == [
        ("e1", "first, edited"),
        ("e2", "second"),
    ]

    store.record_reads = 0
    for _ in range(5):
        assert await mine.read() == rows
    assert store.record_reads == 0

    await log.append("unrelated_noise_v1", {"index": 99})
    store.record_reads = 0
    await mine.read()
    assert store.record_reads == 1


async def test_handed_out_rows_never_change_later_reads(pod):
    memory = _memory()
    await _note(memory, "e1", "kept")
    rows = await memory.read()
    rows[0]["text"] = "tampered"
    rows.clear()
    assert [row["text"] for row in await memory.read()] == ["kept"]


async def test_no_cached_note_is_returned_after_the_erasure_fence(pod):
    _store, log = pod
    memory = _memory()
    await _note(memory, "e1", "kept")
    assert await memory.read()
    await log.fence_for_erasure(owner_id=OWNER, attempt_id="synthetic-attempt")
    with pytest.raises(PodLogFenced):
        await memory.read()
