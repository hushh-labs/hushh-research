"""Encrypted per-message delete tombstones persisted in the pod's commit log.

Each deletion appends one sealed tombstone record (`chat_message_deleted`) to
the pod's existing `PodCommitLog` so message removals survive pod restarts with
zero database migrations and zero plaintext leakage. Reads fold the commit log
incrementally per `(log, owner_id)` and filter tombstoned message ids out of
conversation history projections.
"""

from __future__ import annotations

import asyncio
import inspect
import re
from datetime import datetime, timezone
from typing import Any

CHAT_MESSAGE_DELETED_KIND = "chat_message_deleted"
_MAX_ID_LEN = 256
_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{1,256}$")
_MAX_TOMBSTONES_PER_CONVERSATION = 5_000
_MAX_PROJECTIONS = 16


def _validate_id(value: str, *, label: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label} must be a non-empty string.")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > _MAX_ID_LEN or not _ID_PATTERN.fullmatch(cleaned):
        raise ValueError(f"{label} is invalid.")
    return cleaned


class _PodDeletedMessagesProjection:
    """Incremental commit-log fold for per-conversation deleted message ids."""

    def __init__(self, *, log: Any, owner_id: str) -> None:
        self._log = log
        self._owner_id = owner_id
        self._cursor: Any = None
        self._deleted_by_conversation: dict[str, set[str]] = {}
        self._lock = asyncio.Lock()

    def _record_tombstone(self, conversation_id: str, message_id: str) -> None:
        bucket = self._deleted_by_conversation.setdefault(conversation_id, set())
        if len(bucket) < _MAX_TOMBSTONES_PER_CONVERSATION:
            bucket.add(message_id)

    async def deleted_for(self, conversation_id: str) -> set[str]:
        async with self._lock:
            replay_overridden = "replay" in getattr(self._log, "__dict__", {})
            if not replay_overridden and inspect.iscoroutinefunction(
                getattr(self._log, "fold_since", None)
            ):
                tail: list[tuple[str, str]] = []

                def visit(record: dict[str, Any]) -> None:
                    if (record or {}).get("kind") != CHAT_MESSAGE_DELETED_KIND:
                        return
                    payload = record.get("payload")
                    if not isinstance(payload, dict) or payload.get("owner_id") != self._owner_id:
                        return
                    conv = payload.get("conversation_id")
                    msg = payload.get("message_id")
                    if (
                        isinstance(conv, str)
                        and _ID_PATTERN.fullmatch(conv)
                        and isinstance(msg, str)
                        and _ID_PATTERN.fullmatch(msg)
                    ):
                        tail.append((conv, msg))

                next_cursor = await self._log.fold_since(self._cursor, visit)
                for conv, msg in reversed(tail):
                    self._record_tombstone(conv, msg)
                self._cursor = next_cursor
                return set(self._deleted_by_conversation.get(conversation_id) or ())

            records = await self._log.replay()
            found: set[str] = set()
            for record in records or ():
                if (record or {}).get("kind") != CHAT_MESSAGE_DELETED_KIND:
                    continue
                payload = record.get("payload")
                if (
                    not isinstance(payload, dict)
                    or payload.get("owner_id") != self._owner_id
                    or payload.get("conversation_id") != conversation_id
                ):
                    continue
                msg = payload.get("message_id")
                if isinstance(msg, str) and _ID_PATTERN.fullmatch(msg):
                    found.add(msg)
                    if len(found) >= _MAX_TOMBSTONES_PER_CONVERSATION:
                        break
            return found


_PROJECTIONS: dict[tuple[int, str], _PodDeletedMessagesProjection] = {}


def _projection_for(log: Any, *, owner_id: str) -> _PodDeletedMessagesProjection:
    key = (id(log), owner_id)
    projection = _PROJECTIONS.get(key)
    if projection is None or projection._log is not log:
        if len(_PROJECTIONS) >= _MAX_PROJECTIONS:
            _PROJECTIONS.pop(next(iter(_PROJECTIONS)))
        projection = _PodDeletedMessagesProjection(log=log, owner_id=owner_id)
        _PROJECTIONS[key] = projection
    return projection


def reset_deleted_message_projections() -> None:
    """Clear in-process projection caches (used by tests simulating pod restarts)."""
    _PROJECTIONS.clear()


async def tombstone_chat_message(
    log: Any,
    *,
    owner_id: str,
    conversation_id: str,
    message_id: str,
) -> dict[str, Any]:
    """Append an encrypted per-message tombstone to the pod's commit log."""
    clean_owner = _validate_id(owner_id, label="owner_id")
    clean_conversation = _validate_id(conversation_id, label="conversation_id")
    clean_message = _validate_id(message_id, label="message_id")
    deleted_at = datetime.now(timezone.utc).isoformat()
    payload = {
        "format": 1,
        "owner_id": clean_owner,
        "conversation_id": clean_conversation,
        "message_id": clean_message,
        "deleted_at": deleted_at,
    }
    await log.append(CHAT_MESSAGE_DELETED_KIND, payload)
    return {
        "conversation_id": clean_conversation,
        "message_id": clean_message,
        "deleted": True,
        "deleted_at": deleted_at,
    }


async def deleted_message_ids_for_conversation(
    log: Any,
    *,
    owner_id: str,
    conversation_id: str,
) -> set[str]:
    """Return the set of tombstoned message ids for one owner conversation."""
    if log is None:
        return set()
    fold_since = getattr(log, "fold_since", None)
    replay = getattr(log, "replay", None)
    if not inspect.iscoroutinefunction(fold_since) and not inspect.iscoroutinefunction(replay):
        return set()
    clean_owner = _validate_id(owner_id, label="owner_id")
    clean_conversation = _validate_id(conversation_id, label="conversation_id")
    return await _projection_for(log, owner_id=clean_owner).deleted_for(clean_conversation)


__all__ = [
    "CHAT_MESSAGE_DELETED_KIND",
    "deleted_message_ids_for_conversation",
    "reset_deleted_message_projections",
    "tombstone_chat_message",
]
