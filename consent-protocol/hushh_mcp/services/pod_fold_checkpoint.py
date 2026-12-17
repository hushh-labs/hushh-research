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
from collections.abc import Callable
from dataclasses import asdict, dataclass
from typing import Any, Optional

from hushh_mcp.services.pod_bounded_object import ObjectReadTooLarge
from hushh_mcp.services.pod_commit_log import PodLogCursor, PodLogTampered
from hushh_mcp.services.pod_object_version import ObjectVersion

logger = logging.getLogger(__name__)

# Every fold checkpoint slot is listed here so erasure closes it.
FEEDBACK_KEY = "projections/feedback-v1.bin"
CORE_FILES_KEY = "projections/core-files-v1.bin"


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


__all__ = ["CORE_FILES_KEY", "FEEDBACK_KEY", "LoadedCheckpoint", "load", "save"]
