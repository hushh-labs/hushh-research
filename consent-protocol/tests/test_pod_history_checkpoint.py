"""A private agent reads its saved history once per start, from a checkpoint.

Counts record downloads for a large synthetic history: a restart with a valid
checkpoint downloads only newer records, and concurrent readers share one load.
Negative controls keep tamper detection, owner binding, erasure, rollback refusal
and single-writer checkpoint saves intact.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import core_files_tools, tasks_feed_tools
from hushh_mcp.one_adk.core_files_tools import PodCommitLogCoreFilesStore
from hushh_mcp.one_adk.tasks_feed_tools import PodCommitLogTasksStore
from hushh_mcp.services import (
    calendar_insights_memory,
    calendar_pod_booking,
    pod_action_proposals,
    pod_agent_chat_store,
    pod_fold_checkpoint,
    pod_gmail_doorbell,
    pod_goals_projection,
    pod_mail_private_state,
    pod_message_feedback,
    pod_pkm_store,
    pod_scheduled_journal,
)
from hushh_mcp.services.calendar_insights_memory import CalendarInsightsMemory
from hushh_mcp.services.calendar_pod_booking import GRANT_KIND, PodBookingGrants
from hushh_mcp.services.pod_agent_chat_store import PodAgentChatStore
from hushh_mcp.services.pod_bounded_object import ObjectReadTooLarge
from hushh_mcp.services.pod_commit_log import (
    LocalObjectStore,
    ObjectVersion,
    PodCommitLog,
    PodLogConflict,
    PodLogCursor,
    PodLogFenced,
    PodLogTampered,
    decimal_generation,
    decimal_version,
)
from hushh_mcp.services.pod_memory_service import build_pod_memory_service
from hushh_mcp.services.pod_pkm_store import PodPkmStore
from hushh_mcp.services.pod_recovery_projection import OwnerRecoveryProjection
from hushh_mcp.services.pod_runtime_writer import LEASE_MS, RuntimeWriter
from tests.helpers.adk_test_clock import adk_test_clock

KEY = b"H" * 32
HUSHH_ID = "synthetic-pod"
OWNER = "owner-a"
HISTORY = 220
BODY = "x" * 2_000


class CountingStore(LocalObjectStore):
    """In-memory CAS ObjectStore counting sealed record downloads (calls and bytes)."""

    def __init__(self, root: str, *, delay: float = 0.0) -> None:
        self._root = Path(root)
        self._durable_sync = False
        self._blobs: dict[str, bytes] = {}
        self._generations: dict[str, int] = {}
        self.record_reads = 0
        self.record_bytes = 0
        self.delay = delay

    def reset(self) -> None:
        self.record_reads = self.record_bytes = 0

    def flip_key_byte(self, key: str, index: int = -1) -> None:
        blob = bytearray(self._blobs[key])
        blob[index] ^= 1
        self._blobs[key] = bytes(blob)

    def flip_record_byte(self, seq: int, index: int = -1) -> None:
        prefix = f"records/{seq:012d}-"
        victim = next(key for key in self._blobs if key.startswith(prefix))
        self.flip_key_byte(victim, index)

    async def get(self, key: str) -> Optional[bytes]:
        if self.delay:
            await asyncio.sleep(self.delay)
        data = self._blobs.get(key)
        if key.startswith("records/"):
            self.record_reads += 1
            self.record_bytes += len(data or b"")
        return data

    async def get_bounded(self, key: str, *, max_bytes: int) -> bytes | None:
        data = self._blobs.get(key)
        if data is not None and len(data) > max_bytes:
            raise ObjectReadTooLarge()
        return data

    async def get_with_generation(self, key: str) -> tuple[Optional[bytes], ObjectVersion]:
        data = self._blobs.get(key)
        generation = self._generations.get(key, 0)
        return data, decimal_version(generation)

    async def get_bounded_with_generation(
        self, key: str, *, max_bytes: int
    ) -> tuple[Optional[bytes], ObjectVersion]:
        data = await self.get_bounded(key, max_bytes=max_bytes)
        generation = self._generations.get(key, 0)
        return data, decimal_version(generation)

    async def put(self, key: str, data: bytes) -> None:
        if self._generations.get(key, 0):
            raise FileExistsError(f"record object already exists: {key}")
        self._blobs[key] = data
        self._generations[key] = 1

    async def put_if_generation(
        self, key: str, data: bytes, expected: ObjectVersion
    ) -> Optional[ObjectVersion]:
        wanted = decimal_generation(expected)
        generation = self._generations.get(key, 0)
        if generation != wanted:
            return None
        new_generation = generation + 1
        self._blobs[key] = data
        self._generations[key] = new_generation
        return decimal_version(new_generation)

    async def delete(self, key: str) -> bool:
        existed = key in self._blobs
        self._blobs.pop(key, None)
        self._generations.pop(key, None)
        return existed


class BulkCountingStore(CountingStore):
    """A remote-shaped store: listing plus bulk reads, like the prefix gateway."""

    async def list_page(self, prefix: str, cursor: str = "", limit: int = 100):
        stem = f"{prefix}/"
        keys = sorted(key for key in self._blobs if key.startswith(stem) and key.endswith(".bin"))
        keys = [key for key in keys if key > cursor]
        page = keys[:limit]
        return page, (page[-1] if len(keys) > limit else "")

    async def get_many(self, keys, *, prefix: str = "records") -> dict[str, Optional[bytes]]:
        await asyncio.sleep(self.delay)
        out: dict[str, Optional[bytes]] = {}
        for key in keys:
            data = self._blobs.get(key)
            self.record_reads += 1
            self.record_bytes += len(data or b"")
            out[key] = data
        return out


@pytest.fixture(autouse=True)
def _fresh_process(monkeypatch):
    monkeypatch.setenv("HUSSH_ID", HUSHH_ID)
    pod_message_feedback._FEEDBACK_PROJECTIONS.clear()
    pod_goals_projection._checkpoint.cache_clear()
    yield
    pod_message_feedback._FEEDBACK_PROJECTIONS.clear()


def _restart() -> None:
    """A new process: no in-memory projection survives."""
    pod_message_feedback._FEEDBACK_PROJECTIONS.clear()


async def _history(store: CountingStore, *, ratings: int = 20) -> PodCommitLog:
    log = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    for index in range(HISTORY):
        if index % (HISTORY // ratings) == 0:
            await _rate(log, f"msg-{index}", "up")
        else:
            await log.append("conversation_fixture", {"index": index, "body": BODY})
    store.reset()
    return log


async def _rate(log: PodCommitLog, message: str, rating: str, *, owner: str = OWNER) -> None:
    await pod_message_feedback.record_feedback(
        log,
        owner=owner,
        hushh_id=HUSHH_ID,
        conversation="conv-1",
        message=message,
        rating=rating,
        report_reason=None,
    )


async def _read(log: PodCommitLog, *, owner: str = OWNER) -> dict[str, str]:
    result = await pod_message_feedback.read_feedback(
        log, owner=owner, hushh_id=HUSHH_ID, conversation="conv-1"
    )
    return result["ratings"]


def _projection(log: PodCommitLog, owner: str = OWNER):
    return pod_message_feedback._projection_for(log, owner=owner, hushh_id=HUSHH_ID)


async def test_local_object_store_defaults_to_durable_fsync(tmp_path, monkeypatch):
    import os

    fsync_calls: list[int] = []
    real_fsync = os.fsync

    def spy_fsync(fd: int) -> None:
        fsync_calls.append(fd)
        real_fsync(fd)

    monkeypatch.setattr(os, "fsync", spy_fsync)
    store = LocalObjectStore(str(tmp_path / "durable"))
    assert store._durable_sync is True
    await store.put("probe/item.bin", b"durable-payload")
    assert await store.get("probe/item.bin") == b"durable-payload"
    assert len(fsync_calls) >= 2


async def test_local_object_store_checkpoint_roundtrip_on_disk(tmp_path):
    store = LocalObjectStore(str(tmp_path / "disk"), durable_sync=False)
    writer = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    await _rate(writer, "msg-disk-1", "up")
    await writer.append("conversation_fixture", {"index": "disk-pad", "body": BODY})
    first = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    assert first == {"msg-disk-1": "up"}
    await _rate(writer, "msg-disk-2", "down")
    _restart()
    second = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    assert second == {"msg-disk-1": "up", "msg-disk-2": "down"}


async def test_restart_downloads_only_records_newer_than_the_checkpoint(tmp_path):
    store = CountingStore(str(tmp_path))
    writer = await _history(store)

    first = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    full_reads, full_bytes = store.record_reads, store.record_bytes
    assert len(first) == 20
    assert full_reads == HISTORY  # no checkpoint yet: one full verified read

    await writer.append("conversation_fixture", {"index": "new"})
    await _rate(writer, "msg-new", "down")
    await writer.append("conversation_fixture", {"index": "newer"})
    store.reset()
    _restart()

    second = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    assert second == {**first, "msg-new": "down"}
    assert store.record_reads == 3  # only the three newer records
    assert store.record_bytes * 50 < full_bytes


async def test_concurrent_full_readers_share_one_download(tmp_path):
    store = CountingStore(str(tmp_path), delay=0.0005)
    await _history(store)
    log = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    seen: list[int] = []
    replayed, _ = await asyncio.gather(
        log.replay(), log.fold_since(None, lambda record: seen.append(record["seq"]))
    )
    assert len(replayed) == len(seen) == HISTORY
    assert store.record_reads == HISTORY  # not 2 x HISTORY


async def test_concurrent_bulk_readers_share_one_download(tmp_path):
    store = BulkCountingStore(str(tmp_path), delay=0.002)
    await _history(store)
    log = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    seen: list[int] = []
    replayed, _ = await asyncio.gather(
        log.replay(), log.fold_since(None, lambda record: seen.append(record["seq"]))
    )
    assert len(replayed) == len(seen) == HISTORY
    assert store.record_reads <= HISTORY + 2  # the head may be read by each walk


async def test_concurrent_readers_preserve_sharing_past_cache_eviction_boundary(tmp_path):
    # Strictly exceeds _RECORD_BLOB_CACHE_MAX_ENTRIES / _SHARED_READ_MAX_ENTRIES (512).
    cache_overflow_count = 520
    store = CountingStore(str(tmp_path))
    writer = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    for index in range(cache_overflow_count):
        if index % 26 == 0:
            await _rate(writer, f"msg-overflow-{index}", "up")
        else:
            await writer.append("conversation_fixture", {"index": index, "body": BODY})
    store.reset()

    log = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    seen: list[int] = []
    replayed, _ = await asyncio.gather(
        log.replay(), log.fold_since(None, lambda record: seen.append(record["seq"]))
    )
    assert len(replayed) == len(seen) == cache_overflow_count
    assert store.record_reads == cache_overflow_count

    store.reset()
    first = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    assert len(first) == 20
    await _rate(writer, "msg-overflow-new", "down")
    store.reset()
    _restart()
    second = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    assert second == {**first, "msg-overflow-new": "down"}
    assert store.record_reads == 1


async def test_changed_record_after_the_checkpoint_is_refused(tmp_path):
    store = CountingStore(str(tmp_path))
    writer = await _history(store)
    assert len(await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))) == 20
    await _rate(writer, "msg-late", "up")
    await writer.append("conversation_fixture", {"index": "after"})
    store.flip_record_byte(HISTORY + 1)
    _restart()

    log = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    with pytest.raises(PodLogTampered):
        await _projection(log).ratings_for("conv-1")
    assert await _read(log) == {}  # reads fail open, never with unverified data


async def test_changed_checkpoint_falls_back_to_the_full_verified_read(tmp_path):
    store = CountingStore(str(tmp_path))
    await _history(store)
    expected = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    store.flip_key_byte(pod_message_feedback.CHECKPOINT_KEY, -5)
    store.reset()
    _restart()

    assert await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID)) == expected
    assert store.record_reads == HISTORY


async def test_wrong_owner_checkpoint_is_ignored(tmp_path):
    store = CountingStore(str(tmp_path))
    await _history(store)
    assert len(await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))) == 20
    store.reset()
    _restart()

    other = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID), owner="owner-b")
    assert other == {}  # owner-a's ratings never leak through owner-a's checkpoint
    assert store.record_reads == HISTORY


async def test_erased_account_ratings_never_return_from_a_checkpoint(tmp_path):
    from hushh_mcp.services.pod_crypto_erase import ERASED_PROJECTION, _close_fences

    store = CountingStore(str(tmp_path))
    await _history(store)
    log = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    assert len(await _read(log)) == 20
    await log.fence_for_erasure(owner_id=HUSHH_ID, attempt_id="erase-1")
    await _close_fences(store)
    assert await store.get(pod_message_feedback.CHECKPOINT_KEY) == ERASED_PROJECTION
    _restart()

    assert await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID)) == {}
    # The erased slot is never overwritten by a later reader.
    assert await store.get(pod_message_feedback.CHECKPOINT_KEY) == ERASED_PROJECTION


async def test_rolled_back_log_refuses_a_newer_checkpoint(tmp_path):
    store = CountingStore(str(tmp_path))
    await _history(store)
    old_head = await store.get(PodCommitLog.HEAD)
    writer = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    for index in range(70):
        await writer.append("conversation_fixture", {"index": f"late-{index}"})
    assert len(await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))) == 20
    # Restore the older head: a rollback below the checkpoint's verified anchor.
    _, generation = await store.get_with_generation(PodCommitLog.HEAD)
    await store.put_if_generation(PodCommitLog.HEAD, old_head, generation)
    _restart()

    log = PodCommitLog(store, KEY, owner_id=HUSHH_ID)
    with pytest.raises(PodLogTampered):
        await _projection(log).ratings_for("conv-1")


async def test_two_writers_never_replace_a_newer_checkpoint(tmp_path, monkeypatch):
    from hushh_mcp.services import pod_fold_checkpoint

    monkeypatch.setattr(pod_message_feedback, "CHECKPOINT_INTERVAL", 1)
    store = CountingStore(str(tmp_path))
    writer = await _history(store)
    await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))  # saved at the head
    _restart()
    first = _projection(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    second = _projection(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    await first._load()
    await second._load()  # both observed the same checkpoint generation

    await _rate(writer, "msg-a", "up")
    assert (await first.ratings_for("conv-1"))["msg-a"] == "up"  # first saves
    winner = await store.get(pod_message_feedback.CHECKPOINT_KEY)
    await _rate(writer, "msg-b", "down")
    assert (await second.ratings_for("conv-1"))["msg-b"] == "down"
    assert await store.get(pod_message_feedback.CHECKPOINT_KEY) == winner  # CAS lost
    assert second._generation is None  # and it stops writing

    loaded = await pod_fold_checkpoint.load(
        PodCommitLog(store, KEY, owner_id=HUSHH_ID),
        key=pod_message_feedback.CHECKPOINT_KEY,
        owner=OWNER,
        hushh_id=HUSHH_ID,
        max_bytes=1 << 22,
        decode=pod_message_feedback._decode_checkpoint,
    )
    assert isinstance(loaded.cursor, PodLogCursor)
    assert loaded.cursor.seq == HISTORY + 1
    store.reset()
    _restart()
    ratings = await _read(PodCommitLog(store, KEY, owner_id=HUSHH_ID))
    assert ratings["msg-a"] == "up" and ratings["msg-b"] == "down"
    assert store.record_reads == 1


# -- first chat message after a start: Core Files, then memory ----------------------

MEMORY_KEY = b"M" * 32
CORE_FILES_SLOT = pod_fold_checkpoint.CORE_FILES_KEY


def _open(store: CountingStore) -> PodCommitLog:
    """A handle as a new process would hold it: no cached bytes, no snapshot."""
    return PodCommitLog(store, KEY, owner_id=HUSHH_ID)


def _files(log: PodCommitLog) -> PodCommitLogCoreFilesStore:
    return PodCommitLogCoreFilesStore(log)


async def _core_file_history(store: CountingStore, *, records: int = 40) -> PodCommitLog:
    log = _open(store)
    await _files(log).put_override(OWNER, "soul", "Old soul")
    await _files(log).put_override(OWNER, "style", "Lead with dates.")
    await _files(log).put_override(OWNER, "soul", "New soul")
    for index in range(records - 3):
        await log.append("conversation_fixture", {"index": index, "body": BODY})
    await store.delete(CORE_FILES_SLOT)  # saved history from before this checkpoint
    store.reset()
    return log


CORE_FILES = {"soul.md": "New soul", "style.md": "Lead with dates."}


def _memory(log: PodCommitLog, projection=None):
    return build_pod_memory_service(
        hushh_id=HUSHH_ID, pod_key=MEMORY_KEY, log=log, replay_projection=projection
    )


async def _first_message(store: CountingStore):
    """Boot recovery, then the two history readers of the first message, in order."""
    projection = OwnerRecoveryProjection(owner=HUSHH_ID)
    log = _open(store)
    await projection.recover(log)
    store.reset()
    files = await _files(log).list_overrides(OWNER)
    core_file_reads = store.record_reads
    memory = _memory(_open(store), projection)
    status = await memory.memory_status()
    return files, memory, status, core_file_reads


async def test_first_message_after_a_start_reads_only_new_records(tmp_path):
    store = CountingStore(str(tmp_path))
    writer = _open(store)
    memory = _memory(writer)
    await memory.set_provider_consent(True)
    await _files(writer).put_override(OWNER, "soul", "New soul")
    kept = await memory.remember("The synthetic owner likes green tea")
    stale = await memory.remember("The synthetic owner lives in Springfield")
    gone = await memory.remember("The synthetic owner owns a red bicycle")
    for index in range(120):
        if index % 5 == 0:
            await memory.remember(f"Synthetic fact number {index}")
        else:
            await writer.append("conversation_fixture", {"index": index, "body": BODY})
    moved = await memory.supersede(stale, "The synthetic owner lives in Shelbyville")
    await memory.revoke([gone])
    await memory.record_review_checkpoint(
        through_seq=90, ops={}, provider="p", model="m", outcome="ok"
    )
    head_seq = memory.last_seq
    assert head_seq >= 120
    await store.delete(CORE_FILES_SLOT)

    _, _, before, _ = await _first_message(store)  # no checkpoint: today's cost, once
    full_reads, full_bytes = store.record_reads, store.record_bytes
    assert full_reads == head_seq

    await writer.append("conversation_fixture", {"index": "new"})
    files, restarted, after, core_file_reads = await _first_message(store)
    print(f"first message reads {full_reads} -> {store.record_reads}", end=" ")
    print(f"bytes {full_bytes} -> {store.record_bytes}")
    assert core_file_reads == 1  # the one newer record
    assert store.record_reads <= 2
    assert store.record_bytes * 500 < full_bytes

    # Nothing about memory moved: tombstones, consent and the review mark all hold.
    assert files == {"soul.md": "New soul"}
    assert after == before
    assert after["facts"] == 26 and after["tombstones"] == 2
    assert after["reviewedThroughSeq"] == 90
    assert after["provider"]["consent"] == "granted"
    assert {kept, moved} <= set(restarted.store._by_id)
    assert restarted.store.is_dead(gone) and restarted.store.is_dead(stale)
    digest = await restarted.digest(100_000)
    assert "Shelbyville" in digest and "Springfield" not in digest and "bicycle" not in digest


async def test_core_file_edit_after_the_checkpoint_wins(tmp_path):
    store = CountingStore(str(tmp_path))
    writer = await _core_file_history(store)
    assert await _files(_open(store)).list_overrides(OWNER) == CORE_FILES
    await _files(writer).put_override(OWNER, "soul", "Newest soul")
    assert await _files(_open(store)).list_overrides(OWNER) == {
        **CORE_FILES,
        "soul.md": "Newest soul",
    }


def _opened_chat(log: PodCommitLog, require_access=None):
    """The real preparation code on a chat context without its HTTP session."""
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext

    chat = object.__new__(PodChatContext)
    chat.log, chat.owner, chat.hushh_id = log, OWNER, HUSHH_ID
    chat.require_access = require_access or AsyncMock()
    return chat


async def _prepared() -> None:
    from hushh_mcp.one_adk import pod_agui_context

    await asyncio.gather(*pod_agui_context._FIRST_REPLY_TASKS)


async def test_opening_the_app_reads_history_before_the_first_message(tmp_path, monkeypatch):
    from contextvars import ContextVar

    from hushh_mcp.services import pod_pkm_resolver

    request_secret: ContextVar[str] = ContextVar("request_secret", default="absent")
    seen: list[str] = []

    async def details(owner: str) -> None:
        assert owner == OWNER
        seen.append(request_secret.get())

    monkeypatch.setattr(pod_pkm_resolver, "resolve_pod_pkm_store", details)
    store = CountingStore(str(tmp_path))
    await _core_file_history(store)
    log = _open(store)
    token = request_secret.set("chat key")
    try:
        for _ in range(3):  # the app asks for its chats more than once
            _opened_chat(log).prepare_first_reply()
    finally:
        request_secret.reset(token)
    await _prepared()
    # Saved details, then the starting points for Send and the specialists: one
    # read each, one at a time so two whole-history reads never sit in memory together.
    assert store.record_reads == 120
    assert seen == ["absent"]  # one run, and nothing from the request came with it

    store.reset()
    assert await _opened_chat(log)._core_files.list_overrides(OWNER) == CORE_FILES
    assert store.record_reads == 0


async def test_a_message_sent_during_the_first_read_joins_it(tmp_path, monkeypatch):
    from hushh_mcp.services import pod_agent_chat_store, pod_pkm_resolver

    monkeypatch.setattr(pod_pkm_resolver, "resolve_pod_pkm_store", AsyncMock())
    # Only the core files read is under test. The Send and specialist starting points
    # are read after it and may or may not reuse its records, depending on timing.
    monkeypatch.setattr(pod_action_proposals.PodActionProposalStore, "prepare", AsyncMock())
    monkeypatch.setattr(pod_agent_chat_store.PodAgentChatStore, "prepare", AsyncMock())
    store = CountingStore(str(tmp_path), delay=0.001)
    await _core_file_history(store)
    log = _open(store)
    _opened_chat(log).prepare_first_reply()
    await asyncio.sleep(0.005)
    assert await _opened_chat(log)._core_files.list_overrides(OWNER) == CORE_FILES
    await _prepared()
    assert store.record_reads == 40


async def test_a_refused_preparation_reads_nothing_and_can_run_again(tmp_path, monkeypatch):
    from hushh_mcp.services import pod_pkm_resolver

    monkeypatch.setattr(pod_pkm_resolver, "resolve_pod_pkm_store", AsyncMock())
    store = CountingStore(str(tmp_path))
    await _core_file_history(store)
    log = _open(store)
    _opened_chat(log, AsyncMock(side_effect=PermissionError)).prepare_first_reply()
    await _prepared()
    assert store.record_reads == 0

    _opened_chat(log).prepare_first_reply()
    await _prepared()
    assert store.record_reads == 120  # saved details, then the Send and specialist starting points


@pytest.mark.parametrize(
    "damage", ["missing", "corrupt", "oversized", "oversized_value_error", "foreign", "bad_state"]
)
async def test_unusable_core_files_checkpoint_costs_one_full_verified_read(
    tmp_path, monkeypatch, damage
):
    store = CountingStore(str(tmp_path))
    writer = await _core_file_history(store)
    assert await _files(_open(store)).list_overrides(OWNER) == CORE_FILES
    good, generation = await store.get_with_generation(CORE_FILES_SLOT)
    value = writer._unseal(good)
    if damage == "missing":
        await store.delete(CORE_FILES_SLOT)
    elif damage == "corrupt":
        await store.put_if_generation(CORE_FILES_SLOT, good[:-1] + b"\0\0", generation)
    elif damage == "oversized":
        monkeypatch.setattr(core_files_tools, "_CHECKPOINT_MAX_BYTES", 16)
    elif damage == "oversized_value_error":  # how the hosted stores report it

        async def refuse(key, *, max_bytes):
            raise ValueError("pod object exceeds max_bytes")

        monkeypatch.setattr(store, "get_bounded_with_generation", refuse)
    elif damage == "foreign":
        value.update(owner="owner-b", state={"soul.md": "Someone else"})
        await store.put_if_generation(CORE_FILES_SLOT, writer._seal(value), generation)
    else:
        value["state"]["memory.md"] = "not an editable file"
        await store.put_if_generation(CORE_FILES_SLOT, writer._seal(value), generation)
    store.reset()

    assert await _files(_open(store)).list_overrides(OWNER) == CORE_FILES
    assert store.record_reads == 40


async def test_core_files_refuse_a_rolled_back_or_divergent_log(tmp_path):
    store = CountingStore(str(tmp_path))
    writer = await _core_file_history(store)
    old_head = await store.get(PodCommitLog.HEAD)
    await _files(writer).put_override(OWNER, "soul", "Newest soul")
    await _files(_open(store)).list_overrides(OWNER)  # checkpoint at the newest head
    _, generation = await store.get_with_generation(PodCommitLog.HEAD)
    await store.put_if_generation(PodCommitLog.HEAD, old_head, generation)
    with pytest.raises(PodLogTampered):
        await _files(_open(store)).list_overrides(OWNER)

    # A fork that regrows past the anchor still does not meet it.
    fork = _open(store)
    for index in range(3):
        await fork.append("conversation_fixture", {"index": f"fork-{index}"})
    with pytest.raises(PodLogTampered):
        await _files(_open(store)).list_overrides(OWNER)


async def test_changed_record_after_the_core_files_checkpoint_is_refused(tmp_path):
    store = CountingStore(str(tmp_path))
    writer = await _core_file_history(store)
    await _files(_open(store)).list_overrides(OWNER)
    await writer.append("conversation_fixture", {"index": "a"})
    await writer.append("conversation_fixture", {"index": "b"})
    store.flip_record_byte(41)
    with pytest.raises(PodLogTampered):
        await _files(_open(store)).list_overrides(OWNER)


async def test_erasure_closes_the_core_files_checkpoint(tmp_path):
    from hushh_mcp.services.pod_crypto_erase import ERASED_PROJECTION, _close_fences

    store = CountingStore(str(tmp_path))
    await _core_file_history(store)
    log = _open(store)
    assert await _files(log).list_overrides(OWNER) == CORE_FILES
    _, generation = await store.get_with_generation(CORE_FILES_SLOT)
    cursor = core_files_tools._core_file_snapshots[log][1]
    await log.fence_for_erasure(owner_id=HUSHH_ID, attempt_id="erase-1")
    await _close_fences(store)
    for handle in (log, _open(store)):
        with pytest.raises(PodLogFenced):
            await _files(handle).list_overrides(OWNER)
        with pytest.raises(PodLogFenced):
            await core_files_tools.pod_fold_checkpoint.save(
                handle,
                key=CORE_FILES_SLOT,
                owner=OWNER,
                hushh_id=HUSHH_ID,
                cursor=cursor,
                state=CORE_FILES,
                generation=generation,
                max_bytes=1 << 20,
            )
    assert await store.get(CORE_FILES_SLOT) == ERASED_PROJECTION


async def test_stale_process_never_replaces_a_newer_core_files_checkpoint(tmp_path, monkeypatch):
    monkeypatch.setattr(core_files_tools, "CHECKPOINT_INTERVAL", 1)
    store = CountingStore(str(tmp_path))
    writer = await _core_file_history(store)
    first, second = _open(store), _open(store)
    await _files(first).list_overrides(OWNER)
    await _files(second).list_overrides(OWNER)  # both hold the same generation
    await _files(writer).put_override(OWNER, "soul", "From first")
    await _files(first).list_overrides(OWNER)
    winner = await store.get(CORE_FILES_SLOT)
    await _files(writer).put_override(OWNER, "soul", "From second")
    assert (await _files(second).list_overrides(OWNER))["soul.md"] == "From second"
    assert await store.get(CORE_FILES_SLOT) == winner
    assert (await _files(_open(store)).list_overrides(OWNER))["soul.md"] == "From second"


async def test_failed_checkpoint_write_never_fails_the_read(tmp_path, monkeypatch):
    store = CountingStore(str(tmp_path))
    await _core_file_history(store)

    async def unavailable(key, data, expected):
        raise RuntimeError("synthetic outage")

    monkeypatch.setattr(store, "put_if_generation", unavailable)
    assert await _files(_open(store)).list_overrides(OWNER) == CORE_FILES


# -- histories longer than the bounded replay limit ----------------------------------

LIMIT = 64 * 1024


@pytest.fixture
def small_limit(monkeypatch):
    """Lower the 64 MB replay limit, so a few records stand in for a long history."""
    monkeypatch.setitem(PodCommitLog.replay_since.__kwdefaults__, "max_bytes", LIMIT)


async def _unrelated(log: PodCommitLog, *, records: int = 50) -> None:
    for index in range(records):
        await log.append("conversation_fixture", {"index": index, "body": BODY})


def _tasks(log: PodCommitLog) -> PodCommitLogTasksStore:
    return PodCommitLogTasksStore(log)


def _chat(log: PodCommitLog, agent: str = "email") -> PodAgentChatStore:
    async def allow() -> None:
        return None

    return PodAgentChatStore(
        owner_user_id=OWNER,
        hushh_id=HUSHH_ID,
        log=log,
        require_access=allow,
        agent_id=agent,
        model="synthetic-model",
    )


async def _long_task_history(store: CountingStore) -> tuple[PodCommitLog, dict[str, str]]:
    log = _open(store)
    tasks = _tasks(log)
    ids = {
        name: (await tasks.create_task(OWNER, title=name))["task_id"]
        for name in ("open", "done", "gone")
    }
    await _unrelated(log)
    await tasks.complete_task(OWNER, ids["done"])
    assert await tasks.remove_task(OWNER, ids["gone"])
    await store.delete(pod_fold_checkpoint.TASKS_KEY)
    store.reset()
    return log, ids


async def _task_state(log: PodCommitLog) -> dict[str, bool]:
    return {row["title"]: row["completed"] for row in await _tasks(log).list_tasks(OWNER)}


async def test_tasks_survive_a_history_longer_than_the_replay_limit(tmp_path, small_limit):
    store = CountingStore(str(tmp_path))
    writer, ids = await _long_task_history(store)
    with pytest.raises(PodLogConflict):  # the limit itself is unchanged
        await _open(store).replay_since(None)

    assert await _task_state(_open(store)) == {"open": False, "done": True}
    assert store.record_reads > 50  # the full fold, once
    await writer.append("conversation_fixture", {"index": "new"})
    store.reset()
    assert await _task_state(_open(store)) == {"open": False, "done": True}
    assert store.record_reads <= 2
    assert await _tasks(_open(store)).get_task(OWNER, ids["gone"]) is None
    assert await _tasks(_open(store)).list_tasks("owner-b") == []

    # A write needs the same history as a read, so it must not refuse either.
    await _tasks(_open(store)).create_task(OWNER, title="later")
    assert not await _tasks(_open(store)).remove_task(OWNER, ids["gone"])
    assert await _tasks(_open(store)).remove_task(OWNER, ids["open"])
    assert await _task_state(_open(store)) == {"done": True, "later": False}


async def test_specialist_chat_survives_a_history_longer_than_the_replay_limit(
    tmp_path, small_limit
):
    store = CountingStore(str(tmp_path))
    writer = _open(store)
    turn = await _chat(writer).prepare_turn(user_id=OWNER, message="private first question")
    conversation = turn.conversation_id
    await _unrelated(writer)
    await store.delete(pod_fold_checkpoint.SPECIALIST_CHAT_KEY)

    second = await _chat(_open(store)).prepare_turn(
        user_id=OWNER, message="second", conversation_id=conversation
    )
    assert [m.content for m in second.history] == ["private first question"]
    store.reset()
    restarted = _chat(_open(store))
    third = await restarted.prepare_turn(
        user_id=OWNER, message="third", conversation_id=conversation
    )
    assert [(m.id, m.content) for m in third.history] == [
        (turn.user_message_id, "private first question"),
        (second.user_message_id, "second"),
    ]
    assert store.record_reads <= 3
    # Another specialist never sees it, and nothing readable is at rest.
    assert (
        await _chat(_open(store), "location").get_recent_messages(conversation, user_id=OWNER) == []
    )
    sealed = await store.get(pod_fold_checkpoint.SPECIALIST_CHAT_KEY)
    assert sealed and b"private" not in sealed


async def test_specialist_chat_limit_counts_only_specialist_messages(tmp_path, monkeypatch):
    monkeypatch.setattr(pod_agent_chat_store, "_MAX_RECORDS", 2)
    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _unrelated(log, records=5)
    chat = _chat(log)
    turn = await chat.prepare_turn(user_id=OWNER, message="one")
    await chat.prepare_turn(user_id=OWNER, message="two", conversation_id=turn.conversation_id)
    await chat.prepare_turn(user_id=OWNER, message="three", conversation_id=turn.conversation_id)
    # Past the limit the oldest message is dropped from context; nothing is refused.
    for handle in (log, _open(store)):
        recent = await _chat(handle).get_recent_messages(turn.conversation_id, user_id=OWNER)
        assert [m.content for m in recent] == ["two", "three"]


@adk_test_clock()
async def test_a_specialist_answers_without_waiting_for_a_long_history(
    tmp_path, monkeypatch, caplog
):
    """QA 11466: a first Memory question read the whole history for 261 s."""
    monkeypatch.setattr(pod_agent_chat_store, "_CONTEXT_READ_SECONDS", 0.05)
    store = CountingStore(str(tmp_path))
    writer = _open(store)
    first = await _chat(writer).prepare_turn(user_id=OWNER, message="private question")
    await _unrelated(writer, records=40)
    await store.delete(pod_fold_checkpoint.SPECIALIST_CHAT_KEY)

    store.reset()
    store.delay = 0.02  # a full read takes about 0.8 s
    chat = _chat(_open(store))
    turn = await chat.prepare_turn(
        user_id=OWNER, message="second", conversation_id=first.conversation_id
    )
    reply = await chat.add_message(
        conversation_id=turn.conversation_id,
        user_id=OWNER,
        role="assistant",
        content="reply",
        status="complete",
    )
    # At most two 20ms reads within the 50ms budget plus one per append.
    assert store.record_reads <= 4
    assert turn.history == []  # it answers without earlier context
    assert "context_skipped" in caplog.text and "private" not in caplog.text

    # Both messages were saved, and a later read has the whole chat again.
    store.delay = 0.0
    recent = await _chat(_open(store)).get_recent_messages(first.conversation_id, user_id=OWNER)
    assert [m.id for m in recent] == [first.user_message_id, turn.user_message_id, reply.id]


async def test_opening_the_app_saves_a_starting_point_for_specialists(tmp_path, monkeypatch):
    from hushh_mcp.services import pod_pkm_resolver

    monkeypatch.setattr(pod_pkm_resolver, "resolve_pod_pkm_store", AsyncMock())
    store = CountingStore(str(tmp_path))
    writer = _open(store)
    first = await _chat(writer).prepare_turn(user_id=OWNER, message="question")
    await _unrelated(writer, records=40)
    await store.delete(pod_fold_checkpoint.SPECIALIST_CHAT_KEY)

    _opened_chat(_open(store)).prepare_first_reply()
    await _prepared()
    store.reset()
    turn = await _chat(_open(store)).prepare_turn(
        user_id=OWNER, message="second", conversation_id=first.conversation_id
    )
    assert [m.content for m in turn.history] == ["question"]
    assert store.record_reads <= 3


async def test_matching_records_stay_bounded(tmp_path, monkeypatch):
    monkeypatch.setattr(pod_fold_checkpoint, "MAX_MATCHING_BYTES", LIMIT)
    log = _open(CountingStore(str(tmp_path)))
    await _unrelated(log)
    with pytest.raises(PodLogConflict):
        await pod_fold_checkpoint.fold_matching(log, None, {"conversation_fixture"})


async def _chat_state(log: PodCommitLog):
    return [
        m.content for m in await _chat(log).get_recent_messages("conversation-1", user_id=OWNER)
    ]


async def _slot_history(store: CountingStore, key: str):
    """(reader, expected) for one slot, with its checkpoint saved at the head."""
    if key == pod_fold_checkpoint.TASKS_KEY:
        await _long_task_history(store)
        read, expected = _task_state, {"open": False, "done": True}
    elif key == pod_fold_checkpoint.PKM_KEY:
        log = _open(store)
        await _pkm(log, "travel")
        await _unrelated(log)
        read, expected = _pkm_state, ["travel"]
    elif key == pod_fold_checkpoint.SCHEDULES_KEY:
        log = _open(store)
        await _schedule(log, "renewal")
        await _unrelated(log)
        await store.delete(key)
        read, expected = _schedule_state, ["renewal"]
    elif key == pod_fold_checkpoint.GOALS_KEY:
        log = _open(store)
        await _save_goal(log, "Run a race")
        await _unrelated(log)
        await store.delete(key)
        read, expected = _goal_state, ["Run a race"]
    elif key == pod_fold_checkpoint.MAIL_STATE_KEY:
        log = _open(store)
        await _save_mail(log, 0)
        await _unrelated(log)
        await store.delete(key)
        read, expected = _mail_state, {"revision": 1, "sealed": {"ciphertext": "c0"}}
    elif key == pod_fold_checkpoint.GMAIL_WATCH_KEY:
        log = _open(store)
        await _save_watch(log, 7)
        await _unrelated(log)
        read, expected = _watch_state, "7"
    elif key == pod_fold_checkpoint.CALENDAR_INSIGHTS_KEY:
        log = _open(store)
        await log.append(
            "calendar.insights.v1", {"id": _INSIGHT_ID, "owner": OWNER, "kind": "note"}
        )
        await _unrelated(log)
        await store.delete(key)
        read, expected = _insights_state, [_INSIGHT_ID]
    elif key == pod_fold_checkpoint.CALENDAR_BOOKING_KEY:
        log = _open(store)
        await log.append(GRANT_KIND, {"owner": OWNER, "link_id": "link-1"})
        await _unrelated(log)
        await store.delete(key)
        read, expected = _booking_state, ["link-1"]
    elif key == pod_fold_checkpoint.ACTION_PROPOSALS_KEY:
        log = _open(store)
        assert await _claim(store, await _cancel_proposal(store, "first"))
        await _unrelated(log)
        await store.delete(key)

        async def read(opened):
            return await pod_action_proposals.PodActionProposalStore(
                log_resolver=lambda: opened, clock=lambda: 1_000.0
            ).calendar_cancellations(owner_id=OWNER, account_id="a1", account_subject="subject-1")

        expected = [
            {
                "id": "e1",
                "calendar_id": "primary",
                "status": "cancelled",
                "cancel_reason": "first",
                "executed": False,
            }
        ]
    else:
        log = _open(store)
        await _chat(log).prepare_turn(
            user_id=OWNER, message="first", conversation_id="conversation-1"
        )
        await _unrelated(log)
        await store.delete(key)
        read, expected = _chat_state, ["first"]
    assert await read(_open(store)) == expected
    return read, expected


_INSIGHT_ID = (
    "calendar-insights-v1-"
    + hashlib.sha256(json.dumps(["a1", "subject-1"]).encode()).hexdigest()
    + "-note"
)


async def _insights_state(log: PodCommitLog):
    memory = CalendarInsightsMemory(owner=OWNER, account="a1", subject="subject-1", private=True)
    object.__setattr__(memory, "_pod_log", lambda: log)  # the test's handle, not the pod's
    return [row["id"] for row in await memory.read()]


async def _booking_state(log: PodCommitLog):
    grants = PodBookingGrants(OWNER, log, provider=SimpleNamespace())
    links, _claims, _sequence = await grants.snapshot()
    return sorted(links)


async def _pkm_state(log: PodCommitLog):
    """The owner's domain names in a freshly built index, or the rebuild's refusal."""
    with tempfile.TemporaryDirectory() as directory:
        path = f"{directory}/pkm.sqlite3"
        await PodPkmStore.rebuild(log, path, owner_user_id=OWNER)
        with closing(sqlite3.connect(path)) as index:
            row = index.execute(
                "SELECT available_domains FROM pkm_index WHERE user_id=?", (OWNER,)
            ).fetchone()
    return json.loads(row[0]) if row else []


async def _pkm(log: PodCommitLog, domain: str, *, owner: str = OWNER) -> None:
    await log.append(
        "pkm_merge_summary",
        {
            "p_user_id": owner,
            "p_domain": domain,
            "p_patch": {"readable_summary": f"{domain} summary"},
            "p_domains_list": [domain],
        },
    )


async def _save_goal(log: PodCommitLog, title: str) -> None:
    await pod_goals_projection.save_goals_snapshot(
        log,
        hushh_id=HUSHH_ID,
        owner_user_id=OWNER,
        payload={"goals": [{"id": "g1", "title": title}], "tasks": []},
    )


async def _goal_state(log: PodCommitLog) -> list[str]:
    """The goals a new process reads: no in-memory summary survives a restart."""
    pod_goals_projection._checkpoint.cache_clear()
    state = await pod_goals_projection.read_goals_snapshot(
        log, hushh_id=HUSHH_ID, owner_user_id=OWNER
    )
    return [goal.title for goal in state.plan.goals] if state.plan else []


MAIL_SCOPE = [OWNER, "account-1", "credential-1", "tracking"]


async def _save_mail(log: PodCommitLog, revision: int) -> None:
    await pod_mail_private_state.save_mail_state(
        log, MAIL_SCOPE, revision, {"ciphertext": f"c{revision}"}, AsyncMock()
    )


async def _mail_state(log: PodCommitLog):
    return (await pod_mail_private_state.latest_mail_state(log, MAIL_SCOPE))[0]


async def test_a_restart_reads_goals_from_only_the_newer_records(tmp_path):
    from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND

    # UAT, 2026-12-20: the goals screen took 198 s after a fresh start (6,317 records).
    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _save_goal(log, "Run a race")
    await _unrelated(log)
    await store.delete(pod_fold_checkpoint.GOALS_KEY)
    store.reset()
    assert await _goal_state(_open(store)) == ["Run a race"]
    assert store.record_reads > 50  # no checkpoint yet: one full verified read

    store.reset()
    assert await _goal_state(_open(store)) == ["Run a race"]
    assert store.record_reads == 0
    assert b"Run a race" not in await store.get(pod_fold_checkpoint.GOALS_KEY)

    # A newer edit and a newer lockdown both win over the saved summary.
    await _save_goal(_open(store), "Learn to swim")
    await log.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": HUSHH_ID, "config": {"session_only_lockdown": True}},
    )
    store.reset()
    assert await _goal_state(_open(store)) == ["Learn to swim"]
    assert store.record_reads <= 3
    pod_goals_projection._checkpoint.cache_clear()
    assert await pod_goals_projection.read_pod_goals_projection(
        _open(store), hushh_id=HUSHH_ID, owner_user_id=OWNER, background=True
    ) == (None, 0)


async def test_a_restart_reads_mail_state_from_only_the_newer_records(tmp_path):
    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _save_mail(log, 0)
    await _unrelated(log)
    await store.delete(pod_fold_checkpoint.MAIL_STATE_KEY)
    store.reset()
    assert (await _mail_state(_open(store)))["revision"] == 1
    assert store.record_reads > 50  # no checkpoint yet: one full verified read

    store.reset()
    assert (await _mail_state(_open(store)))["revision"] == 1
    assert store.record_reads == 0

    await _save_mail(_open(store), 1)
    with pytest.raises(PodLogConflict):  # a stale device still cannot overwrite
        await _save_mail(_open(store), 1)
    store.reset()
    assert await _mail_state(_open(store)) == {"revision": 2, "sealed": {"ciphertext": "c1"}}
    assert store.record_reads <= 2


async def _save_watch(log: PodCommitLog, history: int, account_id: str = "") -> None:
    await log.append(
        pod_gmail_doorbell.WATCH_KIND,
        {
            "hushh_id": HUSHH_ID,
            "historyId": str(history),
            **({"accountId": account_id} if account_id else {}),
        },
    )


async def _watch_state(log: PodCommitLog, doorbell=None) -> str:
    doorbell = doorbell or pod_gmail_doorbell.PodGmailDoorbell(log_resolver=lambda: log)
    point = await doorbell.stored_point()
    return point["historyId"] if point else ""


async def test_each_gmail_hint_reads_only_the_newer_records(tmp_path):
    # UAT, 2026-12-20: the receipt hint took 328 s (median of 5). One long-lived
    # doorbell opens a new log on every call, so its own cursor never helped.
    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _save_watch(log, 7)
    await _save_watch(log, 8, "second-mailbox")
    await _unrelated(log)
    doorbell = pod_gmail_doorbell.PodGmailDoorbell(log_resolver=lambda: _open(store))
    store.reset()
    assert (await doorbell.stored_point())["historyId"] == "7"
    assert store.record_reads > 50  # no checkpoint yet: one full verified read

    store.reset()
    assert (await doorbell.stored_point())["historyId"] == "7"
    assert (await doorbell.stored_point(account_id="second-mailbox"))["historyId"] == "8"
    assert store.record_reads == 0

    await _save_watch(log, 9)  # a newer mark wins, and the other mailbox stays
    store.reset()
    assert (await doorbell.stored_point())["historyId"] == "9"
    assert (await doorbell.stored_point(account_id="second-mailbox"))["historyId"] == "8"
    assert store.record_reads <= 4


def _proposals(store: CountingStore, now: float = 1_000.0):
    return pod_action_proposals.PodActionProposalStore(
        log_resolver=lambda: _open(store), clock=lambda: now
    )


async def _cancel_proposal(store: CountingStore, reason: str) -> str:
    plan = {
        "account_id": "a1",
        "calendar_id": "primary",
        "event_id": "e1",
        "connection_binding": ["x", "y", "z", "subject-1"],
        "cancel_reason": reason,
    }
    issued = await _proposals(store).issue(
        kind="calendar", owner_id=OWNER, payload={"action": "cancel", "plan": plan}
    )
    return issued["proposal_id"]


async def _claim(store: CountingStore, proposal_id: str, now: float = 1_000.0):
    return await _proposals(store, now).claim(
        proposal_id=proposal_id, owner_id=OWNER, kind="calendar"
    )


async def _cancel_reasons(store: CountingStore) -> list[str]:
    found = await _proposals(store).calendar_cancellations(
        owner_id=OWNER, account_id="a1", account_subject="subject-1"
    )
    return [item["cancel_reason"] for item in found]


async def test_a_confirmation_reads_only_the_newer_records_and_still_runs_once(tmp_path):
    # UAT, 2026-12-20: six confirmations took 401 s (median), close to the 600 s expiry.
    store = CountingStore(str(tmp_path))
    first = await _cancel_proposal(store, "first")
    assert await _claim(store, first)
    await _unrelated(_open(store))
    await store.delete(pod_fold_checkpoint.ACTION_PROPOSALS_KEY)
    store.reset()
    assert await _cancel_reasons(store) == ["first"]
    assert store.record_reads > 50  # no checkpoint yet: one full verified read

    second = await _cancel_proposal(store, "second")
    store.reset()
    assert await _claim(store, second)
    assert store.record_reads <= 4
    # A saved summary never lets a claimed, settled or expired change run again.
    assert await _claim(store, second) is None
    assert await _claim(store, first) is None
    late = await _cancel_proposal(store, "late")
    assert await _claim(store, late, now=1_000.0 + 601) is None


async def test_opening_the_app_saves_a_starting_point_for_the_first_send(tmp_path, monkeypatch):
    # Dev, 2026-12-20: the first Send on a 1,090 record account spent 23 s reading
    # the whole history, because no starting point had been saved yet.
    from hushh_mcp.services import pod_pkm_resolver

    monkeypatch.setattr(pod_pkm_resolver, "resolve_pod_pkm_store", AsyncMock())
    store = CountingStore(str(tmp_path))
    assert await _claim(store, await _cancel_proposal(store, "first"))
    await _unrelated(_open(store))
    await store.delete(pod_fold_checkpoint.ACTION_PROPOSALS_KEY)
    second = await _cancel_proposal(store, "second")

    _opened_chat(_open(store)).prepare_first_reply()
    await _prepared()
    store.reset()
    assert await _claim(store, second)
    assert store.record_reads <= 4


async def test_the_newest_cancellation_still_wins_from_the_checkpoint(tmp_path, monkeypatch):
    # Ids that sort opposite to their age: sealing sorts object keys, order must survive.
    ids = iter(["z" * 32, "a" * 32])
    monkeypatch.setattr(pod_action_proposals.secrets, "token_urlsafe", lambda _n: next(ids))
    store = CountingStore(str(tmp_path))
    for reason in ("older", "newer"):
        assert await _claim(store, await _cancel_proposal(store, reason))
    await store.delete(pod_fold_checkpoint.ACTION_PROPOSALS_KEY)
    assert await _cancel_reasons(store) == ["newer"]
    store.reset()
    assert await _cancel_reasons(store) == ["newer"]
    assert store.record_reads == 0


SLOTS = [
    pod_fold_checkpoint.TASKS_KEY,
    pod_fold_checkpoint.SPECIALIST_CHAT_KEY,
    pod_fold_checkpoint.PKM_KEY,
    pod_fold_checkpoint.SCHEDULES_KEY,
    pod_fold_checkpoint.GOALS_KEY,
    pod_fold_checkpoint.MAIL_STATE_KEY,
    pod_fold_checkpoint.GMAIL_WATCH_KEY,
    pod_fold_checkpoint.ACTION_PROPOSALS_KEY,
    pod_fold_checkpoint.CALENDAR_INSIGHTS_KEY,
    pod_fold_checkpoint.CALENDAR_BOOKING_KEY,
]


def _schedules(log: PodCommitLog):
    """The scheduled-task runtime as a new process would build it."""
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleAccess, ScheduledTasks

    return ScheduledTasks(
        access=ScheduleAccess(OWNER, HUSHH_ID, "epoch", AsyncMock()),
        log=log,
        capabilities={
            "agent_files.organize_file.v1": SimpleNamespace(
                max_active_seconds=180,
                required_scopes=("pod.act", "files.manage"),
                prepare=AsyncMock(return_value={"file_revision": 1}),
            )
        },
        delivery=SimpleNamespace(require_ready=lambda: None, offer=AsyncMock()),
        admission=SimpleNamespace(),
        check_grant=AsyncMock(return_value=10_000_000),
        clock=lambda: 1000,
    )


async def _schedule(log: PodCommitLog, title: str) -> None:
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRequest

    await _schedules(log).create(
        ScheduleRequest(
            request_id=f"request-{title}",
            title=title,
            capability="agent_files.organize_file.v1",
            parameters={"file_id": "a" * 32},
            first_run_at=1100,
            timezone="America/Los_Angeles",
            authorization_expires_at=2000,
            confirmed=True,
        ),
        grant={"subject_id": "browser", "version": 1},
    )


async def _schedule_state(log: PodCommitLog) -> list[str]:
    return [row["title"] for row in await _schedules(log).journal.list()]


async def test_a_restart_lists_scheduled_tasks_from_only_the_newer_records(tmp_path):
    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _schedule(log, "renewal")
    await _unrelated(log)
    await store.delete(pod_fold_checkpoint.SCHEDULES_KEY)
    store.reset()
    assert await _schedule_state(_open(store)) == ["renewal"]
    assert store.record_reads > 50  # no checkpoint yet: one full verified read

    store.reset()
    assert await _schedule_state(_open(store)) == ["renewal"]
    assert store.record_reads == 0

    await _schedule(_open(store), "review")
    await _unrelated(_open(store), records=1)
    store.reset()
    assert await _schedule_state(_open(store)) == ["renewal", "review"]
    assert store.record_reads <= 3
    sealed = await store.get(pod_fold_checkpoint.SCHEDULES_KEY)
    assert b"renewal" not in sealed
    assert "conversation_fixture" not in json.dumps(log._unseal(sealed)["state"])


async def test_a_lockdown_newer_than_the_schedule_checkpoint_still_refuses(tmp_path):
    from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND

    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _schedule(log, "renewal")
    await _schedule_state(_open(store))
    await _schedules(_open(store)).journal.check_background()  # allowed before the change

    await log.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": HUSHH_ID, "config": {"session_only_lockdown": True}},
    )
    for _ in range(2):
        with pytest.raises(pod_scheduled_journal.ScheduleRefused, match="LOCKDOWN"):
            await _schedules(_open(store)).journal.check_background()


async def test_a_claimed_proposal_stays_claimed_after_a_restart(tmp_path, monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    store = CountingStore(str(tmp_path))
    proposals = _schedules(_open(store)).journal.proposals
    made = [
        (await proposals.issue(kind="calendar", owner_id=OWNER, payload={"n": n}))["proposal_id"]
        for n in range(2)
    ]
    claimed, waiting = ({"proposal_id": i, "owner_id": OWNER, "kind": "calendar"} for i in made)
    assert await proposals.claim(**claimed) == {"n": 0}
    await _unrelated(_open(store))
    await store.delete(pod_fold_checkpoint.SCHEDULES_KEY)
    await _schedule_state(_open(store))  # saves the checkpoint at the head

    store.reset()
    restarted = _schedules(_open(store)).journal.proposals
    assert await restarted.claim(**claimed) is None
    assert await restarted.claim(**waiting) == {"n": 1}
    assert store.record_reads <= 1
    assert await _schedules(_open(store)).journal.proposals.claim(**waiting) is None


async def test_a_checkpoint_without_proposals_never_hides_them(tmp_path, monkeypatch):
    store = CountingStore(str(tmp_path))
    proposals = _schedules(_open(store)).journal.proposals
    made = await proposals.issue(kind="calendar", owner_id=OWNER, payload={"n": 1})
    await _schedule_state(_open(store))  # saved where proposals are read elsewhere

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    held = await _schedules(_open(store)).journal.proposals.peek(
        proposal_id=made["proposal_id"], owner_id=OWNER, kind="calendar"
    )
    assert held == {"n": 1}


async def test_a_restart_builds_the_index_from_only_the_newer_records(tmp_path):
    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _pkm(log, "travel")
    await _pkm(log, "theirs", owner="owner-b")
    await _unrelated(log)
    store.reset()
    assert await _pkm_state(_open(store)) == ["travel"]
    assert store.record_reads == 52  # no checkpoint yet: one full verified read

    store.reset()
    assert await _pkm_state(_open(store)) == ["travel"]
    assert store.record_reads == 0

    await _pkm(log, "food")
    await _unrelated(log, records=1)
    store.reset()
    assert await _pkm_state(_open(store)) == ["travel", "food"]
    assert store.record_reads == 2


async def test_the_index_checkpoint_holds_only_this_owners_saved_operations(tmp_path):
    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _pkm(log, "travel")
    await _pkm(log, "theirs", owner="owner-b")
    await _unrelated(log)
    await _pkm_state(_open(store))
    sealed = await store.get(pod_fold_checkpoint.PKM_KEY)
    assert b"travel" not in sealed
    state = json.dumps(log._unseal(sealed)["state"])
    assert "travel" in state and "theirs" not in state and "conversation" not in state


async def test_a_changed_record_never_reaches_the_index_after_a_checkpoint(tmp_path):
    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _pkm(log, "travel")
    await _pkm_state(_open(store))
    await _pkm(log, "food")
    await _unrelated(log, records=1)
    store.flip_record_byte(2)
    with pytest.raises(PodLogTampered):
        await _pkm_state(_open(store))


@pytest.mark.parametrize("key", SLOTS)
@pytest.mark.parametrize("damage", ["corrupt", "oversized", "foreign", "bad_state"])
async def test_unusable_reader_checkpoint_falls_back_to_the_log(tmp_path, monkeypatch, key, damage):
    store = CountingStore(str(tmp_path))
    read, expected = await _slot_history(store, key)
    good, generation = await store.get_with_generation(key)
    log = _open(store)
    value = log._unseal(good)
    if damage == "corrupt":
        await store.put_if_generation(key, good[:-1] + bytes([good[-1] ^ 1]), generation)
    elif damage == "oversized":
        for module in (
            tasks_feed_tools,
            pod_agent_chat_store,
            pod_pkm_store,
            pod_goals_projection,
            pod_mail_private_state,
            pod_gmail_doorbell,
            pod_action_proposals,
            calendar_insights_memory,
            calendar_pod_booking,
        ):
            monkeypatch.setattr(module, "_CHECKPOINT_MAX_BYTES", 16)
        monkeypatch.setattr(pod_scheduled_journal, "MAX_CHECKPOINT_BYTES", 16)
    else:
        if damage == "foreign":
            value["hushhId"] = "another-pod"
        value["state"] = [["owner-a", "not rows"], [1, 2]]
        await store.put_if_generation(key, log._seal(value), generation)
    store.reset()
    assert await read(_open(store)) == expected
    assert store.record_reads > 50


@pytest.mark.parametrize("key", SLOTS)
async def test_reader_checkpoint_refuses_rollback_and_closes_on_erasure(tmp_path, key):
    from hushh_mcp.services.pod_crypto_erase import ERASED_PROJECTION, _close_fences

    store = CountingStore(str(tmp_path))
    log = _open(store)
    await _unrelated(log, records=1)
    old_head = await store.get(PodCommitLog.HEAD)
    read, _ = await _slot_history(store, key)
    newest, generation = await store.get_with_generation(PodCommitLog.HEAD)
    rolled = await store.put_if_generation(PodCommitLog.HEAD, old_head, generation)
    with pytest.raises(PodLogTampered):
        await read(_open(store))
    await store.put_if_generation(PodCommitLog.HEAD, newest, rolled)

    await _open(store).fence_for_erasure(owner_id=HUSHH_ID, attempt_id="erase-1")
    await _close_fences(store)
    assert await store.get(key) == ERASED_PROJECTION
    with pytest.raises(PodLogFenced):
        await read(_open(store))
    assert await store.get(key) == ERASED_PROJECTION


async def test_writer_authority_survives_a_long_unrelated_history(tmp_path, small_limit):
    clock = [1_000]
    store = CountingStore(str(tmp_path))

    def writer(name: str) -> RuntimeWriter:
        return RuntimeWriter(HUSHH_ID, name, f"rev-{name}", "update", clock=lambda: clock[0])

    first = writer("a")
    await first.append(_open(store), "fact", "a", None)
    await _unrelated(_open(store))

    # A restarted competitor reads the complete authority and is still refused.
    with pytest.raises(PodLogFenced):
        await writer("b").append(_open(store), "fact", "b", None)
    clock[0] += LEASE_MS
    successor = writer("b")
    await successor.append(_open(store), "fact", "b", None)
    assert successor.lease["generation"] == 2
    with pytest.raises(PodLogFenced):
        await first.append(_open(store), "fact", "stale", None)


def _chat_record(
    session: str, revision: int, size: int, seq: int, *, deleted: bool = False
) -> dict:
    from hushh_mcp.one_adk.pod_adk_session_repository import CHAT_CIPHERTEXT_LIKE

    payload = {"format": 1, "owner": OWNER, "hushhId": HUSHH_ID, "app": "one", "session": session}
    payload |= {"previous": revision - 1, "operation": "delete" if deleted else "write"}
    if not deleted:
        text = CHAT_CIPHERTEXT_LIKE.removesuffix("%") + "\u00e9" + "c" * size
        sealed = {"ciphertext": text, "iv": "i", "tag": "t", "algorithm": "a"}
        row = {"session_id": session, "revision": revision}
        payload["record"] = {**row, **{"payload_" + key: value for key, value in sealed.items()}}
    return {"seq": seq, "kind": "adk_session_v1", "payload": payload}


def test_the_running_chat_size_equals_the_size_of_every_chat_encoded_together():
    import random

    from hushh_mcp.one_adk import pod_adk_session_repository as repository
    from hushh_mcp.one_adk.pod_adk_projection import SessionFold

    kind, rng = repository._KIND, random.Random(7)  # noqa: S311
    entries: dict = {}
    revisions: dict = {}
    dead: set = set()
    seq, total = 0, None
    for _ in range(30):
        batch = []
        for _ in range(rng.randint(1, 8)):
            session = f"chat-{rng.randint(1, 12)}"
            if session in dead:
                continue
            seq, revisions[session] = seq + 1, revisions.get(session, 0) + 1
            gone = rng.random() < 0.08
            dead |= {session} if gone else set()
            record = _chat_record(
                session, revisions[session], rng.randint(1, 900), seq, deleted=gone
            )
            batch.append({**record, "kind": kind})
        fold = SessionFold(owner=OWNER, hushh_id=HUSHH_ID, baseline=entries, baseline_bytes=total)
        for record in reversed(batch):
            fold.visit(record)
        entries, total = fold.finish(), fold.bytes
        if entries:
            assert total == len(json.dumps(list(entries.values())).encode())
        assert (fold.live, fold.tombstones) == repository._count_live_and_tombstone(entries)


async def test_the_chat_size_limit_is_exact_and_an_append_encodes_only_its_own_chat(
    tmp_path, monkeypatch
):
    from hushh_mcp.one_adk import pod_adk_projection
    from hushh_mcp.one_adk import pod_adk_session_repository as repository

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), KEY, owner_id=HUSHH_ID)

    def open_chats():
        projection = repository.PodAdkSessionProjection(owner_id=OWNER, hushh_id=HUSHH_ID, log=log)
        return repository.PodAdkSessionRepository(projection=projection, require_access=AsyncMock())

    async def save(chats, name: str, size: int, revision: int = 0):
        sealed = _chat_record(name, revision + 1, size, 1)["payload"]["record"]
        payload = {
            key: sealed["payload_" + key] for key in ("ciphertext", "iv", "tag", "algorithm")
        }
        rows = await chats._write(
            app="one", user=OWNER, session=name, revision=revision, payload=payload
        )
        assert rows.data

    chats = open_chats()
    for index in range(20):
        await save(chats, f"chat-{index}", 2_000)
    encoded, encode = [], pod_adk_projection.encoded_bytes
    monkeypatch.setattr(
        pod_adk_projection, "encoded_bytes", lambda row: encoded.append(1) or encode(row)
    )
    await save(chats, "chat-3", 2_100, revision=1)
    await chats._projection.snapshot()
    # Both sides of its own change, checked and then read back, and the append before it.
    assert len(encoded) <= 5

    # Exactly at the limit is allowed. One more byte is not, now or after a restart.
    _, entries = await chats._projection.snapshot()
    now = len(json.dumps(list(entries.values())).encode())
    monkeypatch.setattr(repository, "_MAX_PROJECTION_BYTES", now + 10)
    with pytest.raises(repository.PodAdkSessionCapacityReached):
        await save(chats, "chat-3", 2_111, revision=2)
    await save(chats, "chat-3", 2_110, revision=2)
    await open_chats()._projection.snapshot()
    monkeypatch.setattr(repository, "_MAX_PROJECTION_BYTES", now + 9)
    with pytest.raises(repository.PodAdkSessionCapacityReached):
        await open_chats()._projection.snapshot()
