"""Status reads as a cache over the pod commit log.

A reader that only needs a few record kinds should not decrypt and hold the
whole history on every call. ``fold_kinds`` keeps, per log object, a folded
value plus the verified cursor it covers, and on each call folds only records
committed after that cursor (``PodCommitLog.fold_since``). The fold walks
newest first with bounded memory; only records of the requested kinds are kept,
privately, until the chain, its anchor and the erasure fence verify. They are
then handed to ``reducer`` oldest first, so a reducer reads exactly like the
existing ``*_from_records`` loops.

Safety:

* Integrity, as with ``pod_config``'s cursor cache: the first call verifies the
  whole chain; each later call reads the head, verifies only the records added
  since the cached anchor (hash chain back to that anchor, which must still be
  an ancestor of the head) and rechecks the erasure fence. Older history is not
  re-verified on every call; a full ``replay()`` still re-verifies everything.
  A fenced log raises, so no cached value is returned after erasure closed it.
* Erasure and tamper also drop the cached values: ``PodCommitLog`` clears this
  log's entries when it invalidates its read caches, so decrypted values do not
  outlive the fence in memory.
* Any failure drops the cached entry; the next call refolds the full history.
* A log whose read caches were invalidated (tamper, erasure fence) restarts
  from a full fold, keyed by ``PodCommitLog.read_epoch``.
* Entries are weakly keyed by the log object, so a reopened log starts empty
  and a dropped log frees its entries.
* With ``checkpoint`` (a ``pod_fold_checkpoint.FoldCheckpoint``), a fold with no
  cached value starts from the sealed checkpoint and folds only newer records.
  An unusable checkpoint means a full fold, as without one.
* With ``wait_seconds``, a first fold runs on its own task and is shared by every
  caller of the same log, kinds and key. A caller that stops waiting gets
  ``FoldStillRunning``; the fold carries on and fills the cache for the next one.

Contract for callers: ``reducer`` must return a new value and never mutate the
value it receives, and callers must treat the returned value as read-only. The
value is shared by every later caller until a newer record changes it.
"""

from __future__ import annotations

import asyncio
import weakref
from collections.abc import Callable, Hashable, Sequence
from functools import partial
from typing import Any, Generic, Optional, TypeVar

T = TypeVar("T")

Reducer = Callable[[T, Sequence[dict[str, Any]]], T]


class FoldStillRunning(RuntimeError):
    """A first read of the history has not finished; ask again shortly."""


# First folds in progress. The task holds its log, so ``id(log)`` stays unique. The read
# epoch is part of the slot, so a fold begun before an invalidation is never joined again.
_FirstFold = tuple[int, int, Hashable]
_FIRST_FOLDS: dict[_FirstFold, asyncio.Task[Any]] = {}


def _first_fold_done(slot: _FirstFold, task: asyncio.Task[Any]) -> None:
    if _FIRST_FOLDS.get(slot) is task:
        del _FIRST_FOLDS[slot]
    if not task.cancelled():
        task.exception()  # Retrieved: every waiter may already have stopped.


class _Entry(Generic[T]):
    __slots__ = ("checkpoint", "cursor", "epoch", "value")

    def __init__(self, cursor: Any, epoch: int, value: T, checkpoint: Any = None) -> None:
        self.cursor = cursor
        self.epoch = epoch
        self.value = value
        # The slot handle of the cold fold; later folds keep saving through it.
        self.checkpoint = checkpoint


_CACHE: weakref.WeakKeyDictionary[Any, dict[Hashable, _Entry[Any]]] = weakref.WeakKeyDictionary()


def _entries(log: Any) -> Optional[dict[Hashable, _Entry[Any]]]:
    try:
        return _CACHE.setdefault(log, {})
    except TypeError:  # an object that cannot be weakly referenced is never cached
        return None


def stop_first_folds(log: Any) -> None:
    """Stop the reads still walking ``log``, for a log this process is done with.

    Not part of ``forget``: a fold that finds tampering invalidates its own log, and
    cancelling it there would swallow that refusal.
    """
    for slot in [slot for slot in _FIRST_FOLDS if slot[0] == id(log)]:
        task = _FIRST_FOLDS.pop(slot)
        loop = task.get_loop()
        if not loop.is_closed():
            loop.call_soon_threadsafe(task.cancel)


def forget(log: Any) -> None:
    """Drop every cached fold for ``log`` (tests and explicit resets)."""
    try:
        _CACHE.pop(log, None)
    except TypeError:
        return


def _cursor_seq(cursor: Any) -> int:
    seq = getattr(cursor, "seq", 0)
    return seq if type(seq) is int else 0


async def fold_kinds(
    log: Any,
    *,
    kinds: frozenset[str],
    key: Hashable,
    initial: T,
    reducer: Reducer[T],
    checkpoint: Any = None,
    encode: Callable[[T], Any] = lambda value: value,
    wait_seconds: Optional[float] = None,
) -> tuple[T, int]:
    """Return ``(value, head_seq)`` for records of ``kinds`` folded by ``reducer``.

    ``head_seq`` is the log head the value covers, for ``append(expected_seq=...)``.
    ``key`` must identify the reducer and every argument it closes over (for
    example the owner), because the value is cached under ``(kinds, key)``.
    A log without ``fold_since`` (a test double) is read with ``replay()``.
    ``wait_seconds`` bounds how long this caller waits for a first fold.
    """
    if wait_seconds is not None and callable(getattr(log, "fold_since", None)):
        cached_entries = _entries(log)
        held = cached_entries.get((kinds, key)) if cached_entries is not None else None
        read_epoch = int(getattr(log, "read_epoch", 0))
        if cached_entries is not None and (held is None or held.epoch != read_epoch):
            slot_id = (id(log), read_epoch, (kinds, key))
            loop = asyncio.get_running_loop()
            task = _FIRST_FOLDS.get(slot_id)
            if task is None or task.done() or task.get_loop() is not loop:
                task = loop.create_task(
                    fold_kinds(
                        log,
                        kinds=kinds,
                        key=key,
                        initial=initial,
                        reducer=reducer,
                        checkpoint=checkpoint,
                        encode=encode,
                    )
                )
                _FIRST_FOLDS[slot_id] = task
                task.add_done_callback(partial(_first_fold_done, slot_id))
            finished, _ = await asyncio.wait({task}, timeout=wait_seconds)
            if not finished:
                raise FoldStillRunning("the history is still being read")
            if task.cancelled():
                raise FoldStillRunning("the history is being read again")
            task.result()  # A refusal such as tampering or a closed fence surfaces here.
            # Invalidated while waiting: the next call starts again, still bounded.
            if int(getattr(log, "read_epoch", 0)) != read_epoch:
                raise FoldStillRunning("the history is being read again")
            # Fall through: an ordinary fold adds anything committed meanwhile.

    fold_since = getattr(log, "fold_since", None)
    if not callable(fold_since):
        records = await log.replay()
        matching = [record for record in records if (record or {}).get("kind") in kinds]
        head_seq = int(records[-1]["seq"]) if records else 0
        return (reducer(initial, matching) if matching else initial), head_seq

    entries = _entries(log)
    slot = (kinds, key)
    epoch = int(getattr(log, "read_epoch", 0))
    cached = entries.get(slot) if entries is not None else None
    if cached is not None and cached.epoch != epoch:
        cached = None
    start_cursor = cached.cursor if cached is not None else None
    base: T = cached.value if cached is not None else initial
    if cached is not None:
        # Only a cold fold reads the sealed slot. Its handle keeps saving as the log grows.
        checkpoint = cached.checkpoint
    elif checkpoint is not None:
        start_cursor, saved = await checkpoint.start()
        base = saved if start_cursor is not None else initial

    newest_first: list[dict[str, Any]] = []

    def _visit_reverse(record: dict[str, Any]) -> None:
        # Provisional until fold_since returns: kept private, never published.
        if (record or {}).get("kind") in kinds:
            newest_first.append(record)

    try:
        cursor = await fold_since(start_cursor, _visit_reverse)
        newest_first.reverse()
        value = reducer(base, newest_first) if newest_first else base
        if checkpoint is not None:
            await checkpoint.save_if_due(cursor, lambda: encode(value))
    except Exception:
        # A refused or failed fold never leaves a value that later calls trust.
        if entries is not None:
            entries.pop(slot, None)
        raise

    if entries is not None and int(getattr(log, "read_epoch", 0)) == epoch:
        current = entries.get(slot)
        # Never regress: a slower fold of an older head must not replace a newer one.
        if (
            current is None
            or current.epoch != epoch
            or (_cursor_seq(cursor) >= _cursor_seq(current.cursor))
        ):
            entries[slot] = _Entry(cursor, epoch, value, checkpoint)
    return value, _cursor_seq(cursor)


def keep_records(
    compact: Optional[Callable[[tuple[dict[str, Any], ...]], tuple[dict[str, Any], ...]]] = None,
) -> Reducer[tuple[dict[str, Any], ...]]:
    """A reducer that keeps the matching records themselves, oldest first.

    Readers then run their existing ``*_from_records`` function on the kept
    records, so the result is identical to reading the full history. ``compact``
    may drop kept records that can no longer change any result.
    """

    def _reduce(
        state: tuple[dict[str, Any], ...], batch: Sequence[dict[str, Any]]
    ) -> tuple[dict[str, Any], ...]:
        merged = (*state, *batch)
        return compact(merged) if compact is not None else merged

    return _reduce


__all__ = ["FoldStillRunning", "fold_kinds", "forget", "keep_records", "stop_first_folds"]
