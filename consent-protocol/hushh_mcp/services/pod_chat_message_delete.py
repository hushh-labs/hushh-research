"""Encrypted per-chat marks persisted in the pod's commit log.

Each deletion appends one sealed tombstone record (`chat_message_deleted`) to
the pod's existing `PodCommitLog` so message removals survive pod restarts with
zero database migrations and zero plaintext leakage. Reads fold the commit log
incrementally per `(log, owner_id)` and filter tombstoned message ids out of
conversation history projections.

A card the owner finished with leaves the same kind of record
(`chat_card_answered`), holding opaque ids only. One fold reads both, so opening
a chat walks the log once. The mark grants nothing: it only stops a finished
card from asking again on a device that cannot remember it.
"""

from __future__ import annotations

import asyncio
import inspect
import re
from datetime import datetime, timezone
from typing import Any

CHAT_MESSAGE_DELETED_KIND = "chat_message_deleted"
CHAT_CARD_ANSWERED_KIND = "chat_card_answered"
_ID_FIELD = {CHAT_MESSAGE_DELETED_KIND: "message_id", CHAT_CARD_ANSWERED_KIND: "card_id"}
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


class _PodChatMarksProjection:
    """Incremental commit-log fold for per-conversation deleted messages and answered cards."""

    def __init__(self, *, log: Any, owner_id: str) -> None:
        self._log = log
        self._owner_id = owner_id
        self._cursor: Any = None
        self._marks: dict[tuple[str, str], set[str]] = {}
        self._lock = asyncio.Lock()

    def _read(self, record: Any) -> tuple[str, str, str] | None:
        kind = (record or {}).get("kind")
        field = _ID_FIELD.get(kind) if isinstance(kind, str) else None
        payload = record.get("payload") if field else None
        if not isinstance(payload, dict) or payload.get("owner_id") != self._owner_id:
            return None
        ids = [
            value
            for value in (payload.get("conversation_id"), payload.get(field))
            if isinstance(value, str) and _ID_PATTERN.fullmatch(value)
        ]
        return (str(kind), ids[0], ids[1]) if len(ids) == 2 else None

    @staticmethod
    def _add(marks: dict[tuple[str, str], set[str]], mark: tuple[str, str, str]) -> None:
        kind, conversation, marked = mark
        bucket = marks.setdefault((kind, conversation), set())
        if len(bucket) < _MAX_TOMBSTONES_PER_CONVERSATION:
            bucket.add(marked)

    async def marks_for(self, conversation_id: str) -> tuple[set[str], set[str]]:
        async with self._lock:
            replay_overridden = "replay" in getattr(self._log, "__dict__", {})
            if not replay_overridden and inspect.iscoroutinefunction(
                getattr(self._log, "fold_since", None)
            ):
                tail: list[tuple[str, str, str]] = []

                def visit(record: dict[str, Any]) -> None:
                    if mark := self._read(record):
                        tail.append(mark)

                next_cursor = await self._log.fold_since(self._cursor, visit)
                for seen in reversed(tail):
                    self._add(self._marks, seen)
                self._cursor = next_cursor
                marks = self._marks
            else:
                marks = {}
                for record in await self._log.replay() or ():
                    if mark := self._read(record):
                        self._add(marks, mark)
            return (
                set(marks.get((CHAT_MESSAGE_DELETED_KIND, conversation_id)) or ()),
                set(marks.get((CHAT_CARD_ANSWERED_KIND, conversation_id)) or ()),
            )


_PROJECTIONS: dict[tuple[int, str], _PodChatMarksProjection] = {}


def _projection_for(log: Any, *, owner_id: str) -> _PodChatMarksProjection:
    key = (id(log), owner_id)
    projection = _PROJECTIONS.get(key)
    if projection is None or projection._log is not log:
        if len(_PROJECTIONS) >= _MAX_PROJECTIONS:
            _PROJECTIONS.pop(next(iter(_PROJECTIONS)))
        projection = _PodChatMarksProjection(log=log, owner_id=owner_id)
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


async def record_answered_card(
    log: Any,
    *,
    owner_id: str,
    conversation_id: str,
    card_id: str,
) -> dict[str, Any]:
    """Seal that the owner finished with one card. Recording it twice changes nothing."""
    clean_owner = _validate_id(owner_id, label="owner_id")
    clean_conversation = _validate_id(conversation_id, label="conversation_id")
    clean_card = _validate_id(card_id, label="card_id")
    receipt = {"conversation_id": clean_conversation, "card_id": clean_card, "answered": True}
    _, answered = await chat_marks_for_conversation(
        log, owner_id=clean_owner, conversation_id=clean_conversation
    )
    if clean_card not in answered:
        await log.append(
            CHAT_CARD_ANSWERED_KIND,
            {
                "format": 1,
                "owner_id": clean_owner,
                "conversation_id": clean_conversation,
                "card_id": clean_card,
            },
        )
    return receipt


async def chat_marks_for_conversation(
    log: Any,
    *,
    owner_id: str,
    conversation_id: str,
) -> tuple[set[str], set[str]]:
    """Return the deleted message ids and answered card ids of one owner conversation."""
    if log is None:
        return set(), set()
    fold_since = getattr(log, "fold_since", None)
    replay = getattr(log, "replay", None)
    if not inspect.iscoroutinefunction(fold_since) and not inspect.iscoroutinefunction(replay):
        return set(), set()
    clean_owner = _validate_id(owner_id, label="owner_id")
    clean_conversation = _validate_id(conversation_id, label="conversation_id")
    return await _projection_for(log, owner_id=clean_owner).marks_for(clean_conversation)


async def deleted_message_ids_for_conversation(
    log: Any,
    *,
    owner_id: str,
    conversation_id: str,
) -> set[str]:
    """Return the set of tombstoned message ids for one owner conversation."""
    deleted, _ = await chat_marks_for_conversation(
        log, owner_id=owner_id, conversation_id=conversation_id
    )
    return deleted


__all__ = [
    "CHAT_CARD_ANSWERED_KIND",
    "CHAT_MESSAGE_DELETED_KIND",
    "chat_marks_for_conversation",
    "deleted_message_ids_for_conversation",
    "record_answered_card",
    "reset_deleted_message_projections",
    "tombstone_chat_message",
]
