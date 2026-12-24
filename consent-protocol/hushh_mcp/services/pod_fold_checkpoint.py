"""Sealed, owner-bound checkpoint for one incremental fold of the pod commit log.

The log stays the only authority. A checkpoint holds a verified cursor and the
fold's derived state, sealed with the log key. Every use folds the tail from that
exact anchor, so seal, order, hash chain, anchor key and sha, rollback and
divergence refusal and the live erasure fence are all checked as before.

* A missing, oversized, unreadable, foreign or malformed checkpoint is ignored and
  the caller folds the full verified log.
* An erased slot (``pod_crypto_erase.ERASED_PROJECTION``) is never overwritten.
* Saves use the slot's generation, so a stale process never replaces a newer
  checkpoint; a lost or failed save only costs a longer fold next time.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Collection
from dataclasses import asdict, dataclass
from typing import Any, Optional

from hushh_mcp.services.pod_bounded_object import ObjectReadTooLarge
from hushh_mcp.services.pod_commit_log import (
    PodLogConflict,
    PodLogCursor,
    PodLogTampered,
)
from hushh_mcp.services.pod_object_version import ObjectVersion

logger = logging.getLogger(__name__)

# Every fold checkpoint slot is listed here so erasure closes it.
FEEDBACK_KEY = "projections/feedback-v1.bin"
CORE_FILES_KEY = "projections/core-files-v1.bin"
TASKS_KEY = "projections/tasks-v1.bin"
SPECIALIST_CHAT_KEY = "projections/specialist-chat-v1.bin"
PKM_KEY = "projections/pkm-v1.bin"
SCHEDULES_KEY = "projections/schedules-v1.bin"
GOALS_KEY = "projections/goals-v1.bin"
MAIL_STATE_KEY = "projections/mail-state-v1.bin"
GMAIL_WATCH_KEY = "projections/gmail-watch-v1.bin"
ACTION_PROPOSALS_KEY = "projections/action-proposals-v1.bin"
PERSONAL_LEDGER_KEY = "projections/personal-ledger-v1.bin"
CALENDAR_INSIGHTS_KEY = "projections/calendar-insights-v1.bin"
CALENDAR_BOOKING_KEY = "projections/calendar-booking-v1.bin"

INTERVAL = 64
MAX_MATCHING_BYTES = 64 * 1024 * 1024


@dataclass(frozen=True)
class LoadedCheckpoint:
    """``cursor`` is None when no usable checkpoint exists; fold from the start."""

    cursor: Optional[PodLogCursor]
    state: Any
    generation: Optional[ObjectVersion]  # None: never write this slot


def _erased(blob: bytes) -> bool:
    from hushh_mcp.services.pod_crypto_erase import ERASED_PROJECTION

    return blob == ERASED_PROJECTION


async def load(
    log: Any,
    *,
    key: str,
    owner: str,
    hushh_id: str,
    max_bytes: int,
    decode: Callable[[Any, PodLogCursor], Any],
) -> LoadedCheckpoint:
    """Read a checkpoint; any doubt about it means a full verified fold instead."""
    await log.require_open()
    empty = LoadedCheckpoint(None, None, None)
    reader = getattr(log._store, "get_bounded_with_generation", None)
    if not callable(reader):
        return empty
    try:
        blob, generation = await reader(key, max_bytes=max_bytes)
    except (ObjectReadTooLarge, ValueError):
        # The S3 and prefix-token stores report an oversized object as ValueError.
        logger.warning("pod.fold_checkpoint_ignored reason=too_large")
        return empty
    if blob is None:
        return LoadedCheckpoint(None, None, generation)
    if _erased(blob):
        return empty
    try:
        if len(blob) > max_bytes:
            raise ValueError("size")
        value = log._unseal(blob)
        if (
            set(value) != {"kind", "owner", "hushhId", "cursor", "state"}
            or value["kind"] != key
            or value["owner"] != owner
            or value["hushhId"] != hushh_id
            or log._owner_id != hushh_id
            or not isinstance(value["cursor"], dict)
            or set(value["cursor"]) != {"seq", "key", "sha"}
        ):
            raise ValueError("binding")
        cursor = PodLogCursor(**value["cursor"])
        # The same strict shape checks the log applies to its own head.
        log._read_head(json.dumps(asdict(cursor), sort_keys=True).encode("utf-8"))
        state = decode(value["state"], cursor)
    except (PodLogTampered, ValueError, TypeError, KeyError):
        logger.warning("pod.fold_checkpoint_ignored reason=invalid")
        # Replace an unusable optimization slot with a fresh verified one.
        return LoadedCheckpoint(None, None, generation)
    await log.require_open()
    return LoadedCheckpoint(cursor, state, generation)


async def save(
    log: Any,
    *,
    key: str,
    owner: str,
    hushh_id: str,
    cursor: PodLogCursor,
    state: Any,
    generation: Optional[ObjectVersion],
    max_bytes: int,
) -> Optional[ObjectVersion]:
    """CAS-write a verified fold; ``None`` means not written (reload before the next save)."""
    if generation is None:
        return None
    await log.require_open()
    blob = log._seal(
        {
            "kind": key,
            "owner": owner,
            "hushhId": hushh_id,
            "cursor": asdict(cursor),
            "state": state,
        }
    )
    if len(blob) > max_bytes:
        return None  # The log remains the recovery source at capacity.
    try:
        written = await log._store.put_if_generation(key, blob, generation)
    except Exception:  # noqa: BLE001 - an optimization write never fails the read
        logger.warning("pod.fold_checkpoint_write_unconfirmed")
        written = None
    await log.require_open()
    return written


async def fold_matching(
    log: Any, cursor: Optional[PodLogCursor], kinds: Collection[str]
) -> tuple[list[dict[str, Any]], Optional[PodLogCursor]]:
    """Verified records of ``kinds`` after ``cursor``, oldest first, and the new cursor.

    The whole chain back to the anchor is verified, but only matching records are
    held and counted against the byte bound, so a long unrelated history never
    refuses. Nothing is returned unless the complete fold verified.
    """
    matching: list[dict[str, Any]] = []
    size = 0

    def visit(record: dict[str, Any]) -> None:
        nonlocal size
        if record.get("kind") not in kinds:
            return
        size += len(json.dumps(record.get("payload"), ensure_ascii=False).encode("utf-8"))
        if size > MAX_MATCHING_BYTES:
            raise PodLogConflict("the matching record byte limit was exceeded")
        matching.append(record)

    next_cursor = await log.fold_since(cursor, visit)
    matching.reverse()
    return matching, next_cursor


class FoldCheckpoint:
    """One reader's slot: start from it once, then save every ``INTERVAL`` records."""

    def __init__(
        self,
        log: Any,
        *,
        key: str,
        owner: str,
        hushh_id: str,
        max_bytes: int,
        decode: Callable[[Any, PodLogCursor], Any],
    ) -> None:
        self._log, self._decode = log, decode
        self._binding: dict[str, Any] = {
            "key": key,
            "owner": owner,
            "hushh_id": hushh_id,
            "max_bytes": max_bytes,
        }
        self._generation: Optional[ObjectVersion] = None
        self._saved_seq = 0

    async def start(self) -> tuple[Optional[PodLogCursor], Any]:
        """The verified anchor and its state, or ``(None, None)`` for a full fold."""
        store = getattr(self._log, "_store", None)
        if not self._binding["hushh_id"] or not callable(getattr(store, "put_if_generation", None)):
            return None, None
        loaded = await load(self._log, decode=self._decode, **self._binding)
        self._generation = loaded.generation
        self._saved_seq = loaded.cursor.seq if loaded.cursor else 0
        return loaded.cursor, loaded.state

    async def save_if_due(self, cursor: Optional[PodLogCursor], encode: Callable[[], Any]) -> None:
        if (
            cursor is None
            or self._generation is None
            or (self._saved_seq and cursor.seq - self._saved_seq < INTERVAL)
        ):
            return
        # A lost or failed save leaves None: this reader never writes the slot again.
        generation, self._generation = self._generation, None
        written = await save(
            self._log, cursor=cursor, state=encode(), generation=generation, **self._binding
        )
        if written is not None:
            self._generation, self._saved_seq = written, cursor.seq


__all__ = [
    "ACTION_PROPOSALS_KEY",
    "CALENDAR_BOOKING_KEY",
    "CALENDAR_INSIGHTS_KEY",
    "CORE_FILES_KEY",
    "FEEDBACK_KEY",
    "GMAIL_WATCH_KEY",
    "GOALS_KEY",
    "MAIL_STATE_KEY",
    "PERSONAL_LEDGER_KEY",
    "PKM_KEY",
    "SCHEDULES_KEY",
    "SPECIALIST_CHAT_KEY",
    "TASKS_KEY",
    "FoldCheckpoint",
    "LoadedCheckpoint",
    "fold_matching",
    "load",
    "save",
]
