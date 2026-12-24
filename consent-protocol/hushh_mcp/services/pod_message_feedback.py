"""A person's thumbs on their own agent's answers, kept in their own agent.

The hub stores ratings in ``one_agent_message_feedback`` for Shared owners. For an
owner whose agent runs in their own cloud the hub refuses that route, so the rating
is recorded here instead: one record per change in the pod's sealed commit log,
folded newest-wins per (conversation, message). Like the hub table it carries ids
and two closed enums only, never a prompt, an answer or any free text.

Contract:

* **Owner-bound.** The pod has one owner; every record names that owner and this
  pod's ``hushh_id``, and a record for anyone else is ignored on read.
* **Existing conversations only.** A rating names a conversation the pod's own
  encrypted conversation store holds, checked against the ciphertext projection
  without decrypting it.
* **Bounded.** Ids are length-capped and charset-checked; a conversation keeps at
  most ``MAX_RATINGS_PER_CONVERSATION`` ratings on read.
* **Restart reads only the tail.** A sealed, owner-bound checkpoint
  (``CHECKPOINT_KEY``) holds the folded ratings and a verified cursor; a new
  process folds only newer records from that exact anchor. A missing or invalid
  checkpoint means one full verified fold. Erasure closes the slot.
* **Reads fail open.** An opinion about a turn is not part of the turn, so a read
  failure returns no ratings rather than stopping a conversation from loading.
"""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

from hushh_mcp.services.message_feedback_service import (
    VALID_RATINGS,
    VALID_REPORT_REASONS,
    MessageFeedbackError,
)
from hushh_mcp.services.pod_fold_checkpoint import FEEDBACK_KEY as CHECKPOINT_KEY

logger = logging.getLogger(__name__)

POD_FEEDBACK_KIND = "pod.one.feedback.v1"
MAX_RATINGS_PER_CONVERSATION = 500
_ID = re.compile(r"^[A-Za-z0-9_.:-]{1,200}$")
_FEEDBACK_PROJECTIONS: dict[tuple[int, str, str], "_PodFeedbackProjection"] = {}
_MAX_PROJECTIONS = 16


# CHECKPOINT_KEY: sealed restart checkpoint for the ratings fold. Older
# releases never read it, and erasure closes it.
CHECKPOINT_INTERVAL = 64
_CHECKPOINT_MAX_BYTES = 4 * 1024 * 1024
_MAX_CHECKPOINT_CONVERSATIONS = 20_000


def _decode_checkpoint(state: Any, cursor: Any) -> dict[str, dict[str, str]]:
    """Strict: any surprise discards the checkpoint for a full verified fold."""
    if not isinstance(state, list) or len(state) > _MAX_CHECKPOINT_CONVERSATIONS:
        raise ValueError("ratings")
    out: dict[str, dict[str, str]] = {}
    for item in state:
        if not isinstance(item, list) or len(item) != 2:
            raise ValueError("conversation")
        conv, pairs = item
        if (
            not isinstance(conv, str)
            or not _ID.fullmatch(conv)
            or conv in out
            or not isinstance(pairs, list)
            or len(pairs) > MAX_RATINGS_PER_CONVERSATION
        ):
            raise ValueError("conversation")
        ratings: dict[str, str] = {}
        for pair in pairs:
            if (
                not isinstance(pair, list)
                or len(pair) != 2
                or not isinstance(pair[0], str)
                or not _ID.fullmatch(pair[0])
                or pair[0] in ratings
                or pair[1] not in VALID_RATINGS
            ):
                raise ValueError("rating")
            ratings[pair[0]] = pair[1]
        out[conv] = ratings
    return out


def _encode_checkpoint(ratings: dict[str, dict[str, str]]) -> list:
    # Pairs keep newest-wins order; the sealed JSON sorts object keys.
    return [[conv, [[m, r] for m, r in rows.items()]] for conv, rows in ratings.items()]


class _PodFeedbackProjection:
    """Incremental feedback fold anchored to the pod commit log's verified cursor.

    The first read in a process starts from the sealed checkpoint, so only records
    newer than it are downloaded. Without a usable checkpoint it folds the full
    verified log once and saves one.
    """

    def __init__(self, *, log: Any, owner: str, hushh_id: str) -> None:
        self._log = log
        self._owner = owner
        self._hushh_id = hushh_id
        self._cursor: Any = None
        self._ratings_by_conversation: dict[str, dict[str, str]] = {}
        self._lock = asyncio.Lock()
        self._loaded = False
        self._generation: Any = None
        self._saved_seq = 0

    async def _load(self) -> None:
        from hushh_mcp.services import pod_fold_checkpoint

        loaded = await pod_fold_checkpoint.load(
            self._log,
            key=CHECKPOINT_KEY,
            owner=self._owner,
            hushh_id=self._hushh_id,
            max_bytes=_CHECKPOINT_MAX_BYTES,
            decode=_decode_checkpoint,
        )
        self._generation = loaded.generation
        if loaded.cursor is not None:
            self._cursor, self._ratings_by_conversation = loaded.cursor, loaded.state
            self._saved_seq = loaded.cursor.seq
        self._loaded = True

    async def _save(self, cursor: Any) -> None:
        from hushh_mcp.services import pod_fold_checkpoint

        written = await pod_fold_checkpoint.save(
            self._log,
            key=CHECKPOINT_KEY,
            owner=self._owner,
            hushh_id=self._hushh_id,
            cursor=cursor,
            state=_encode_checkpoint(self._ratings_by_conversation),
            generation=self._generation,
            max_bytes=_CHECKPOINT_MAX_BYTES,
        )
        if written is None:
            # Lost the CAS to another process, or over budget: keep the slot as it
            # is and stop writing from this process. Reads stay correct either way.
            self._generation = None
            return
        self._generation, self._saved_seq = written, cursor.seq

    async def ratings_for(self, conversation: str) -> dict[str, str]:
        async with self._lock:
            if not self._loaded and callable(
                getattr(getattr(self._log, "_store", None), "put_if_generation", None)
            ):
                await self._load()
            tail: list[dict[str, Any]] = []

            def visit(record: dict[str, Any]) -> None:
                if (record or {}).get("kind") != POD_FEEDBACK_KIND:
                    return
                payload = record.get("payload")
                if (
                    not isinstance(payload, dict)
                    or payload.get("owner") != self._owner
                    or payload.get("hushhId") != self._hushh_id
                ):
                    return
                tail.append(payload)

            next_cursor = await self._log.fold_since(self._cursor, visit)
            for payload in reversed(tail):
                conv = payload.get("conversation")
                message = payload.get("message")
                if (
                    not isinstance(conv, str)
                    or not _ID.fullmatch(conv)
                    or not isinstance(message, str)
                    or not _ID.fullmatch(message)
                ):
                    continue
                ratings = self._ratings_by_conversation.setdefault(conv, {})
                rating = payload.get("rating")
                ratings.pop(message, None)
                if rating in VALID_RATINGS:
                    ratings[message] = rating
                while len(ratings) > MAX_RATINGS_PER_CONVERSATION:
                    ratings.pop(next(iter(ratings)))
            self._cursor = next_cursor
            if (
                next_cursor is not None
                and self._generation is not None
                and (
                    self._saved_seq == 0 or next_cursor.seq - self._saved_seq >= CHECKPOINT_INTERVAL
                )
            ):
                await self._save(next_cursor)
            return dict(self._ratings_by_conversation.get(conversation) or {})


def _projection_for(log: Any, *, owner: str, hushh_id: str) -> _PodFeedbackProjection:
    key = (id(log), owner, hushh_id)
    projection = _FEEDBACK_PROJECTIONS.get(key)
    if projection is None or projection._log is not log:
        if len(_FEEDBACK_PROJECTIONS) >= _MAX_PROJECTIONS:
            _FEEDBACK_PROJECTIONS.pop(next(iter(_FEEDBACK_PROJECTIONS)))
        projection = _PodFeedbackProjection(log=log, owner=owner, hushh_id=hushh_id)
        _FEEDBACK_PROJECTIONS[key] = projection
    return projection


def _clean_id(value: str | None, *, code: str, label: str) -> str:
    text = str(value or "").strip()
    if not _ID.fullmatch(text):
        raise MessageFeedbackError(f"{label} is required.", code=code)
    return text


def normalize_feedback(
    *, conversation_ref: str, message_ref: str, rating: str | None, report_reason: str | None
) -> tuple[str, str, str | None, str | None]:
    """Validate exactly as the hub service does; a report is always a ``down``."""
    conversation = _clean_id(conversation_ref, code="CONVERSATION_REQUIRED", label="A conversation")
    message = _clean_id(message_ref, code="MESSAGE_REQUIRED", label="A message")
    reason = str(report_reason or "").strip().lower() or None
    if reason is not None:
        if reason not in VALID_REPORT_REASONS:
            raise MessageFeedbackError(
                "Report reason is not recognised.", code="REPORT_REASON_INVALID"
            )
        rating = "down"
    normalized = str(rating or "").strip().lower() or None
    if normalized is not None and normalized not in VALID_RATINGS:
        raise MessageFeedbackError("Rating is not recognised.", code="RATING_INVALID")
    return conversation, message, normalized, reason


def fold_ratings(
    records: list[dict[str, Any]], *, owner: str, hushh_id: str, conversation: str
) -> dict[str, str]:
    """Newest-wins ratings for one conversation; a cleared rating drops out."""
    ratings: dict[str, str] = {}
    for record in records or []:
        if (record or {}).get("kind") != POD_FEEDBACK_KIND:
            continue
        payload = record.get("payload")
        if (
            not isinstance(payload, dict)
            or payload.get("owner") != owner
            or payload.get("hushhId") != hushh_id
            or payload.get("conversation") != conversation
        ):
            continue
        message = payload.get("message")
        if not isinstance(message, str) or not _ID.fullmatch(message):
            continue
        rating = payload.get("rating")
        ratings.pop(message, None)
        if rating in VALID_RATINGS:
            ratings[message] = rating
    while len(ratings) > MAX_RATINGS_PER_CONVERSATION:
        ratings.pop(next(iter(ratings)))
    return ratings


async def conversation_exists(app_name: str, conversation: str) -> bool:
    """Whether the pod's encrypted conversation store holds this conversation."""
    from hushh_mcp.one_adk import pod_agui_context

    projection = pod_agui_context._projection
    if projection is None:
        return False
    _, entries = await projection.snapshot()
    row = entries.get((app_name, conversation))
    return bool(row) and not row.get("deleted")


async def record_feedback(
    log: Any,
    *,
    owner: str,
    hushh_id: str,
    conversation: str,
    message: str,
    rating: str | None,
    report_reason: str | None,
) -> dict[str, Any]:
    payload = {
        "format": 1,
        "owner": owner,
        "hushhId": hushh_id,
        "conversation": conversation,
        "message": message,
        "rating": rating,
        **({"reportReason": report_reason} if report_reason else {}),
    }
    await log.append(POD_FEEDBACK_KIND, payload)
    recorded: dict[str, Any] = {
        "conversation_id": conversation,
        "message_id": message,
        "rating": rating,
    }
    if report_reason:
        # Ids and the reason enum only, in the owner's own agent log.
        logger.warning(
            "pod_agent_response_reported reason=%s conversation=%s message=%s",
            report_reason,
            conversation,
            message,
        )
        recorded["reported"] = True
        recorded["report_reason"] = report_reason
    return recorded


async def read_feedback(log: Any, *, owner: str, hushh_id: str, conversation: str) -> dict:
    clean = str(conversation or "").strip()
    if not _ID.fullmatch(clean):
        return {"conversation_id": clean, "ratings": {}}
    try:
        if callable(getattr(log, "fold_since", None)):
            ratings = await _projection_for(log, owner=owner, hushh_id=hushh_id).ratings_for(clean)
            return {"conversation_id": clean, "ratings": ratings}
        records = await log.replay()
    except Exception:  # noqa: BLE001 - an opinion never stops a conversation loading
        logger.warning("pod_agent_feedback_read_failed")
        return {"conversation_id": clean, "ratings": {}}
    return {
        "conversation_id": clean,
        "ratings": fold_ratings(records, owner=owner, hushh_id=hushh_id, conversation=clean),
    }


__all__ = [
    "CHECKPOINT_KEY",
    "MAX_RATINGS_PER_CONVERSATION",
    "POD_FEEDBACK_KIND",
    "conversation_exists",
    "fold_ratings",
    "normalize_feedback",
    "read_feedback",
    "record_feedback",
]
