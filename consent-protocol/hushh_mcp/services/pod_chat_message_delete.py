"""Encrypted per-chat marks persisted in the pod's commit log.

Deleting a message removes its whole exchange (the owner's message, tool work and
One's reply) from the saved conversation, then appends one sealed record
(`chat_message_deleted`, opaque ids only) to the pod's `PodCommitLog`. When the
conversation cannot be rewritten at that moment (One is replying, or an older app
sent no chat key), the record alone is saved and the exchange is removed before
the next turn or the next time the chat opens, whichever comes first.

Format 1 records come from apps that deleted one side of an exchange. The other
side is still on the owner's screen, so only the marked side loses its words.
Reads fold the commit log incrementally per `(log, owner_id)`.

A card the owner finished with leaves the same kind of record
(`chat_card_answered`), holding opaque ids only. One fold reads both, so opening
a chat walks the log once. The mark grants nothing: it only stops a finished
card from asking again on a device that cannot remember it.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

logger = logging.getLogger(__name__)

CHAT_MESSAGE_DELETED_KIND = "chat_message_deleted"
CHAT_CARD_ANSWERED_KIND = "chat_card_answered"
_ID_FIELD = {CHAT_MESSAGE_DELETED_KIND: "message_id", CHAT_CARD_ANSWERED_KIND: "card_id"}
_MAX_ID_LEN = 256
_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{1,256}$")
_MAX_TOMBSTONES_PER_CONVERSATION = 5_000
_MAX_PROJECTIONS = 16
# Kinds held only in memory: exchanges to remove whole, and old one-sided deletes.
_EXCHANGE = "exchange"
_ONE_SIDE = "one_side"


@dataclass(frozen=True)
class DeletedMessages:
    """Ids the owner deleted from one conversation."""

    message_ids: frozenset[str] = frozenset()
    exchanges: frozenset[str] = frozenset()
    one_side: frozenset[str] = frozenset()


def _validate_id(value: str, *, label: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label} must be a non-empty string.")
    cleaned = value.strip()
    if not cleaned or len(cleaned) > _MAX_ID_LEN or not _ID_PATTERN.fullmatch(cleaned):
        raise ValueError(f"{label} is invalid.")
    return cleaned


def _valid_ids(values: Any) -> list[str]:
    items = values if isinstance(values, (list, tuple, set, frozenset)) else ()
    return [value for value in items if isinstance(value, str) and _ID_PATTERN.fullmatch(value)]


class _PodChatMarksProjection:
    """Incremental commit-log fold for per-conversation deleted messages and answered cards."""

    def __init__(self, *, log: Any, owner_id: str) -> None:
        self._log = log
        self._owner_id = owner_id
        self._cursor: Any = None
        self._marks: dict[tuple[str, str], set[str]] = {}
        self._lock = asyncio.Lock()

    def _read(self, record: Any) -> list[tuple[str, str, str]]:
        kind = (record or {}).get("kind")
        field = _ID_FIELD.get(kind) if isinstance(kind, str) else None
        payload = record.get("payload") if field else None
        if not isinstance(payload, dict) or payload.get("owner_id") != self._owner_id:
            return []
        conversation, marked = payload.get("conversation_id"), payload.get(field)
        if not isinstance(conversation, str) or not isinstance(marked, str):
            return []
        if not _valid_ids([conversation]) or not _valid_ids([marked]):
            return []
        marks = [(str(kind), conversation, marked)]
        if kind == CHAT_MESSAGE_DELETED_KIND:
            whole = payload.get("format") == 2
            marks.append((_EXCHANGE if whole else _ONE_SIDE, conversation, marked))
            if whole:
                for value in _valid_ids(payload.get("deleted_message_ids")):
                    marks.append((str(kind), conversation, value))
                for value in _valid_ids(payload.get("deleted_invocation_ids")):
                    marks.append((_EXCHANGE, conversation, value))
        return marks

    @staticmethod
    def _add(marks: dict[tuple[str, str], set[str]], mark: tuple[str, str, str]) -> None:
        kind, conversation, marked = mark
        bucket = marks.setdefault((kind, conversation), set())
        if len(bucket) < _MAX_TOMBSTONES_PER_CONVERSATION:
            bucket.add(marked)

    async def marks_for(self, ids: list[str]) -> dict[str, dict[str, set[str]]]:
        async with self._lock:
            replay_overridden = "replay" in getattr(self._log, "__dict__", {})
            if not replay_overridden and inspect.iscoroutinefunction(
                getattr(self._log, "fold_since", None)
            ):
                tail: list[tuple[str, str, str]] = []

                def visit(record: dict[str, Any]) -> None:
                    tail.extend(self._read(record))

                next_cursor = await self._log.fold_since(self._cursor, visit)
                for seen in reversed(tail):
                    self._add(self._marks, seen)
                self._cursor = next_cursor
                marks = self._marks
            else:
                marks = {}
                for record in await self._log.replay() or ():
                    for mark in self._read(record):
                        self._add(marks, mark)
            return {
                conversation: {
                    kind: set(marks.get((kind, conversation)) or ())
                    for kind in (
                        CHAT_MESSAGE_DELETED_KIND,
                        CHAT_CARD_ANSWERED_KIND,
                        _EXCHANGE,
                        _ONE_SIDE,
                    )
                }
                for conversation in ids
            }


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
    deleted_message_ids: Iterable[str] = (),
    deleted_invocation_ids: Iterable[str] = (),
) -> dict[str, Any]:
    """Seal which exchange the owner deleted. Opaque ids only, never its words."""
    clean_owner = _validate_id(owner_id, label="owner_id")
    clean_conversation = _validate_id(conversation_id, label="conversation_id")
    clean_message = _validate_id(message_id, label="message_id")
    deleted_at = datetime.now(timezone.utc).isoformat()
    messages = sorted({clean_message, *_valid_ids(list(deleted_message_ids))})
    invocations = sorted(_valid_ids(list(deleted_invocation_ids)))
    payload = {
        "format": 2,
        "owner_id": clean_owner,
        "conversation_id": clean_conversation,
        "message_id": clean_message,
        "deleted_message_ids": messages,
        "deleted_invocation_ids": invocations,
        "deleted_at": deleted_at,
    }
    await log.append(CHAT_MESSAGE_DELETED_KIND, payload)
    return {
        "conversation_id": clean_conversation,
        "message_id": clean_message,
        "deleted_message_ids": messages,
        "deleted_invocation_ids": invocations,
        "deleted": True,
        "deleted_at": deleted_at,
    }


async def delete_exchange(
    owner: Any, *, app_name: str, conversation_id: str, message_id: str, rewrite: bool
) -> dict[str, Any]:
    """Remove the exchange holding ``message_id``, then seal that it was deleted.

    The rewrite comes first: a crash between the two leaves the exchange gone,
    never a receipt for words that are still there.
    """
    clean_conversation = _validate_id(conversation_id, label="conversation_id")
    clean_message = _validate_id(message_id, label="message_id")
    messages: frozenset[str] = frozenset()
    invocations: frozenset[str] = frozenset()
    if rewrite:
        try:
            removed = await owner.sessions.remove_deleted_messages(
                app_name=app_name,
                user_id=owner.owner,
                session_id=clean_conversation,
                exchanges={clean_message},
            )
            messages, invocations = removed.message_ids, removed.invocation_ids
        except RuntimeError:
            # A turn kept saving. The mark below is carried out before the next one.
            pass
    receipt = await tombstone_chat_message(
        owner.log,
        owner_id=owner.owner,
        conversation_id=clean_conversation,
        message_id=clean_message,
        deleted_message_ids=messages,
        deleted_invocation_ids=invocations,
    )
    return receipt


async def finish_deletes(
    owner: Any, *, app_name: str, conversation_id: str, deleted: DeletedMessages | None = None
) -> bool:
    """Carry out deletes that were only marked. True when the conversation changed."""
    # Another process can append a deferred deletion between two local turns.
    if deleted is None:
        deleted, _ = await history_marks_for_conversation(
            getattr(owner, "log", None), owner_id=owner.owner, conversation_id=conversation_id
        )
        if not deleted.message_ids:
            return False
    removed = await owner.sessions.remove_deleted_messages(
        app_name=app_name,
        user_id=owner.owner,
        session_id=conversation_id,
        exchanges=deleted.exchanges,
        single_messages=deleted.one_side,
    )
    return bool(removed)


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
    marks = await _marks(log, owner_id=owner_id, conversation_id=conversation_id)
    return (
        marks.get(CHAT_MESSAGE_DELETED_KIND, set()),
        marks.get(CHAT_CARD_ANSWERED_KIND, set()),
    )


async def history_marks_for_conversation(
    log: Any, *, owner_id: str, conversation_id: str
) -> tuple[DeletedMessages, set[str]]:
    """Read deleted exchanges and answered cards from one consistent log position."""
    marks = await _marks(log, owner_id=owner_id, conversation_id=conversation_id)
    return DeletedMessages(
        message_ids=frozenset(marks.get(CHAT_MESSAGE_DELETED_KIND, ())),
        exchanges=frozenset(marks.get(_EXCHANGE, ())),
        one_side=frozenset(marks.get(_ONE_SIDE, ())),
    ), marks.get(CHAT_CARD_ANSWERED_KIND, set())


async def _marks(log: Any, *, owner_id: str, conversation_id: str) -> dict[str, set[str]]:
    if log is None:
        return {}
    fold_since = getattr(log, "fold_since", None)
    replay = getattr(log, "replay", None)
    if not inspect.iscoroutinefunction(fold_since) and not inspect.iscoroutinefunction(replay):
        return {}
    clean_owner = _validate_id(owner_id, label="owner_id")
    clean_conversation = _validate_id(conversation_id, label="conversation_id")
    projection = _projection_for(log, owner_id=clean_owner)
    return (await projection.marks_for([clean_conversation]))[clean_conversation]


async def readable_sessions(log: Any, owner_id: str, sessions: list[Any]) -> list[Any]:
    """Apply pending marks to read-only views in one log fold per page, without rewriting storage."""
    if not sessions or not (
        inspect.iscoroutinefunction(getattr(log, "fold_since", None))
        or inspect.iscoroutinefunction(getattr(log, "replay", None))
    ):
        return sessions
    from hushh_mcp.one_adk.chat_exchange_removal import without_deleted

    projection = _projection_for(log, owner_id=_validate_id(owner_id, label="owner_id"))
    page = await projection.marks_for([session.id for session in sessions])
    visible = []
    for session in sessions:
        marks = page[session.id]
        changed = None
        if marks[CHAT_MESSAGE_DELETED_KIND] and session.events:
            changed = without_deleted(
                session, exchanges=marks[_EXCHANGE], single_messages=marks[_ONE_SIDE]
            )
        visible.append(changed[0] if changed else session)
    return visible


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
    "DeletedMessages",
    "chat_marks_for_conversation",
    "delete_exchange",
    "deleted_message_ids_for_conversation",
    "finish_deletes",
    "history_marks_for_conversation",
    "readable_sessions",
    "record_answered_card",
    "reset_deleted_message_projections",
    "tombstone_chat_message",
]
