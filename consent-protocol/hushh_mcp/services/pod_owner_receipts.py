# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""The owner's receipts for deleted memory, a stopped reply and a device's removed access.

These happen inside the pod, which has no database. Each leaves a random id, a kind and
a time in one sealed object, and every heartbeat offers what is waiting to the hub
(``pod_access_audit.store_owner_receipts``). The hub names the ones it stored and only
those stop being offered, so a saved receipt outlives a restart or a hub outage.

What can still be lost: a Stop receipt when the pod dies before saving it, because a Stop
has no durable record of its own, and what is waiting when a pod moves, because this object
is not copied. A receipt never says what was deleted, which chat or which device.
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections.abc import Sequence
from typing import Any, Final, Literal

logger = logging.getLogger(__name__)

OWNER_RECEIPTS_KEY: Final = "trust/owner-receipts.sealed"
_KIND: Final = "pod_owner_receipts_v1"
MAX_RECEIPTS_PER_BEAT: Final = 32
#: Only reached when the hub has been out of reach for a long time. The oldest go first.
_MAX_KEPT: Final = 500
_WRITE_ATTEMPTS: Final = 4
#: How long the owner's action may wait for its receipt. The write itself goes on.
_ACTION_WAIT_SECONDS: Final = 1.0
#: How long a beat may wait. It also carries revocations, which matter more.
_BEAT_WAIT_SECONDS: Final = 3.0

Receipt = dict[str, Any]
#: Receipts not in storage yet. The next beat writes them again.
_UNSAVED: dict[str, Receipt] = {}
_TASKS: set[asyncio.Task[None]] = set()
_restart_checked = False


def new_receipt(
    event: Literal["memory_deleted", "reply_stopped", "device_removed"],
    *,
    receipt_id: str = "",
    at_ms: int = 0,
    step_may_have_finished: bool = False,
) -> Receipt:
    receipt: Receipt = {
        "id": receipt_id or f"rcp_{uuid.uuid4().hex}",
        "event": event,
        "atMs": at_ms or int(time.time() * 1000),
    }
    if step_may_have_finished:
        receipt["stepMayHaveFinished"] = True
    return receipt


async def _pod_log() -> Any:
    """None on a pod without storage, where a receipt lives as long as the process."""
    from hushh_mcp.services.pod_memory_service import _resolve_log

    return await asyncio.to_thread(_resolve_log)


def _open(log: Any, raw: bytes | None, kind: str) -> dict[str, Any]:
    from hushh_mcp.services.pod_commit_log import PodLogTampered

    if raw is None:
        return {}
    try:
        record: dict[str, Any] = log._unseal(raw)
    except PodLogTampered:
        record = {}
    if record.get("kind") == kind:
        return record
    logger.warning("pod_owner_receipts.unreadable kind=%s", kind)
    return {}


async def _save(log: Any, settled: Sequence[str] = ()) -> list[Receipt]:
    """Write the new receipts and drop the settled ones. Returns what still waits."""
    from hushh_mcp.services.pod_commit_log import PodLogConflict

    if log is None:
        for receipt_id in settled:
            _UNSAVED.pop(receipt_id, None)
        return list(_UNSAVED.values())
    for _ in range(_WRITE_ATTEMPTS):
        raw, generation = await log.object_store.get_with_generation(OWNER_RECEIPTS_KEY)
        record = _open(log, raw, _KIND)
        before = (record.get("waiting", []), record.get("stored", []))
        known = {receipt["id"]: receipt for receipt in before[0]}
        new = dict(_UNSAVED)
        for receipt_id, receipt in new.items():
            known.setdefault(receipt_id, receipt)
        stored = [*before[1], *(receipt_id for receipt_id in settled if receipt_id in known)]
        waiting = [receipt for receipt_id, receipt in known.items() if receipt_id not in stored]
        after = (waiting[-_MAX_KEPT:], stored[-_MAX_KEPT:])
        if after != before:
            # On an open log and conditional, so a late write cannot undo an erasure.
            await log.require_open(force=True)
            sealed = log._seal({"kind": _KIND, "waiting": after[0], "stored": after[1]})
            if (
                await log.object_store.put_if_generation(OWNER_RECEIPTS_KEY, sealed, generation)
                is None
            ):
                continue
        for receipt_id in new:
            _UNSAVED.pop(receipt_id, None)
        return after[0]
    raise PodLogConflict("The receipt list kept changing")


async def _save_in_background() -> None:
    try:
        await _save(await _pod_log())
    except Exception as exc:  # noqa: BLE001 - the action stands; the next beat tries again
        logger.warning("pod_owner_receipts.not_saved reason=%s", type(exc).__name__)


def start_receipt(receipt: Receipt) -> asyncio.Task[None]:
    """Save a receipt in the background, for a caller that still has something to cut off."""
    _UNSAVED.setdefault(receipt["id"], receipt)
    task = asyncio.create_task(_save_in_background())
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)
    return task


async def keep_receipt(receipt: Receipt) -> None:
    """Save a receipt for something already over and recorded nowhere else. Bounded."""
    await asyncio.wait({start_receipt(receipt)}, timeout=_ACTION_WAIT_SECONDS)


async def _find_lost_receipts(log: Any) -> None:
    """Once per process: a stop between a deletion or removal and its receipt loses neither.

    Both write the receipt's id in their own durable record, and ``_save`` skips the ones
    already waiting or stored.
    """
    global _restart_checked
    if _restart_checked or log is None:
        return
    from hushh_mcp.services.pod_memory_document import MEMORY_DOCUMENT_KEY, MEMORY_DOCUMENT_KIND
    from hushh_mcp.services.pod_session_authority import active_session_authority

    raw, _ = await log.object_store.get_with_generation(MEMORY_DOCUMENT_KEY)
    deletion = _open(log, raw, MEMORY_DOCUMENT_KIND).get("deletion_receipt")
    found = [deletion] if deletion else []
    authority = active_session_authority()
    removed = (
        [tomb for tomb in authority.store.tombstones() if tomb.receipt_id] if authority else []
    )
    for tomb in sorted(removed, key=lambda tomb: tomb.recorded_at_ms)[-MAX_RECEIPTS_PER_BEAT:]:
        # What the device was running then is no longer known.
        found.append(
            new_receipt(
                "device_removed",
                receipt_id=tomb.receipt_id,
                at_ms=tomb.recorded_at_ms,
                step_may_have_finished=True,
            )
        )
    for receipt in found:
        _UNSAVED.setdefault(receipt["id"], receipt)
    _restart_checked = True


async def waiting_receipts() -> list[Receipt]:
    """What the next beat offers. Never raises.

    Only the newest, so receipts the hub will never take (over a year old) cannot hold
    back the others.
    """
    try:
        async with asyncio.timeout(_BEAT_WAIT_SECONDS):
            log = await _pod_log()
            await _find_lost_receipts(log)
            waiting = await _save(log)
    except Exception as exc:  # noqa: BLE001 - a beat never waits for or fails on a receipt
        logger.info("pod_owner_receipts.not_read reason=%s", type(exc).__name__)
        waiting = list(_UNSAVED.values())
    return waiting[-MAX_RECEIPTS_PER_BEAT:]


async def receipts_stored(receipt_ids: Any) -> None:
    """The hub stored these. Until this is saved they are offered again, which is harmless."""
    if not isinstance(receipt_ids, list) or not receipt_ids:
        return
    try:
        async with asyncio.timeout(_BEAT_WAIT_SECONDS):
            await _save(await _pod_log(), receipt_ids)
    except Exception as exc:  # noqa: BLE001 - offered again on the next beat
        logger.info("pod_owner_receipts.not_settled reason=%s", type(exc).__name__)
