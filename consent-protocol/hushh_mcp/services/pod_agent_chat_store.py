"""Specialist conversation projection over the pod's existing sealed commit log.

No session database or provider memory is introduced. Each message is one durable
log event; a verified fold reconstructs conversation history, starting from a sealed
owner-bound checkpoint when one is usable. Only specialist messages count toward the
history limits, never the owner's other saved records. Failed/lost acknowledgements
are not retry-deduplicated. The existing log owns encryption and append fencing.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections import Counter
from collections.abc import Awaitable, Callable
from dataclasses import asdict
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.agent_chat_service import (
    AgentChatMessage,
    PreparedAgentChatTurn,
    load_one_agent_runtime_manifest,
)
from hushh_mcp.services.pod_commit_log import PodCommitLog, PodLogFenced

_EVENT_KIND = "pod_agent_chat.message.v1"
# Only the newest messages are held for reading; the owner's log keeps them all.
_MAX_RECORDS = 10000
_MAX_PER_CONVERSATION = 100  # the most any reader asks for at once
# Without a saved starting point a read covers the owner's whole history. A question
# waits this long for earlier context, then goes on without it.
_CONTEXT_READ_SECONDS = 8.0
_MAX_PAYLOAD_BYTES = 262144
_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024

logger = logging.getLogger(__name__)


class PodAgentChatStoreError(RuntimeError):
    """Value-free conversation authority or persistence failure."""


class PodAgentChatStore:
    """A turn-bound owner adapter implementing the specialist chat-store port."""

    def __init__(
        self,
        *,
        owner_user_id: str,
        hushh_id: str,
        log: PodCommitLog,
        require_access: Callable[[], Awaitable[None]],
        agent_id: str,
        model: str | None = None,
    ) -> None:
        if (
            not isinstance(owner_user_id, str)
            or not owner_user_id.strip()
            or not isinstance(hushh_id, str)
            or not hushh_id.strip()
            or getattr(log, "_owner_id", None) != hushh_id
            or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", agent_id)
        ):
            raise PodAgentChatStoreError("Pod chat owner binding invalid")
        self._owner_user_id = owner_user_id
        self._hushh_id = hushh_id
        self._log = log
        self._require_access = require_access
        self._agent_id = agent_id
        self.model = model or load_one_agent_runtime_manifest().model.name
        if not isinstance(self.model, str) or not self.model.strip():
            raise PodAgentChatStoreError("Pod chat model unavailable")
        self._lock = asyncio.Lock()
        self._cursor: Any | None = None
        self._messages_by_seq: dict[int, tuple[str, AgentChatMessage]] = {}
        self._message_id_to_seq: dict[str, int] = {}
        self._cached_head_seq: int = 0
        self._synced: bool = False
        self._checkpoint = pod_fold_checkpoint.FoldCheckpoint(
            log,
            key=pod_fold_checkpoint.SPECIALIST_CHAT_KEY,
            owner=owner_user_id,
            hushh_id=hushh_id,
            max_bytes=_CHECKPOINT_MAX_BYTES,
            decode=self._decode_checkpoint,
        )

    async def _admit(self, user_id: str) -> None:
        # Check caller identity before callback, hydration, or any object-store I/O.
        if (
            user_id != self._owner_user_id
            or getattr(self._log, "_owner_id", None) != self._hushh_id
        ):
            raise PodAgentChatStoreError("Pod chat owner mismatch")
        await self._require_access()
        await self._log.require_open()

    def _decode(self, payload: Any) -> tuple[str, AgentChatMessage]:
        try:
            if (
                not isinstance(payload, dict)
                or set(payload)
                != {"version", "ownerUserId", "hushhId", "agentId", "message", "errorCode"}
                or type(payload["version"]) is not int
                or payload["version"] != 1
                or payload["ownerUserId"] != self._owner_user_id
                or payload["hushhId"] != self._hushh_id
                or not isinstance(payload["agentId"], str)
                or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", payload["agentId"])
            ):
                raise ValueError
            message = AgentChatMessage(**payload["message"])
            if (
                message.user_id != self._owner_user_id
                or not isinstance(message.id, str)
                or not message.id
                or not isinstance(message.conversation_id, str)
                or not message.conversation_id
                or message.role not in {"user", "assistant", "system", "tool"}
                or message.status not in {"complete", "interrupted", "error"}
                or not isinstance(message.content, str)
                or (message.metadata is not None and not isinstance(message.metadata, dict))
                or (message.model is not None and not isinstance(message.model, str))
                or not isinstance(message.created_at, str)
                or (message.completed_at is not None and not isinstance(message.completed_at, str))
                or (payload["errorCode"] is not None and not isinstance(payload["errorCode"], str))
            ):
                raise ValueError
            if len(json.dumps(payload, allow_nan=False).encode()) > _MAX_PAYLOAD_BYTES:
                raise ValueError
            return payload["agentId"], message
        except (TypeError, ValueError, KeyError):
            raise PodAgentChatStoreError("Pod chat record invalid") from None

    def _decode_checkpoint(self, state: Any, cursor: Any) -> list[tuple[int, str, Any]]:
        """Strict: any surprise discards the checkpoint for a full verified fold."""
        if not isinstance(state, list) or len(state) > _MAX_RECORDS:
            raise ValueError("messages")
        rows: list[tuple[int, str, Any]] = []
        previous, ids = 0, set()
        for seq, agent, message in state:
            if type(seq) is not int or not previous < seq <= cursor.seq:
                raise ValueError("message order")
            try:
                # The same owner, shape and size checks a logged message passes.
                name, decoded = self._decode(
                    {
                        "version": 1,
                        "ownerUserId": self._owner_user_id,
                        "hushhId": self._hushh_id,
                        "agentId": agent,
                        "message": message,
                        "errorCode": None,
                    }
                )
            except PodAgentChatStoreError:
                raise ValueError("message") from None
            if decoded.id in ids:
                raise ValueError("message identity")
            ids.add(decoded.id)
            rows.append((seq, name, decoded))
            previous = seq
        return rows

    def _record_local_message(self, seq: int, agent: str, message: AgentChatMessage) -> None:
        existing_seq = self._message_id_to_seq.get(message.id)
        if existing_seq is not None and existing_seq != seq:
            raise PodAgentChatStoreError("Pod chat record identity duplicated")
        self._message_id_to_seq[message.id] = seq
        self._messages_by_seq[seq] = (agent, message)
        if seq > self._cached_head_seq:
            self._cached_head_seq = seq

    def _ordered_cached_messages(self) -> list[tuple[int, str, AgentChatMessage]]:
        return [
            (seq, entry[0], entry[1])
            for seq, entry in sorted(self._messages_by_seq.items(), key=lambda item: item[0])
        ]

    def _drop_oldest_context(self) -> None:
        """Keep the newest messages per chat and overall, so a long history never refuses."""
        kept: dict[int, tuple[str, AgentChatMessage]] = {}
        per_conversation: Counter[tuple[str, str]] = Counter()
        for seq in sorted(self._messages_by_seq, reverse=True):
            if len(kept) >= _MAX_RECORDS:
                break
            agent, message = self._messages_by_seq[seq]
            chat = (agent, message.conversation_id)
            if per_conversation[chat] < _MAX_PER_CONVERSATION:
                per_conversation[chat] += 1
                kept[seq] = (agent, message)
        self._messages_by_seq = kept
        self._message_id_to_seq = {entry[1].id: seq for seq, entry in kept.items()}

    def _has_cached_conversation(self, conversation_id: str) -> bool:
        return any(
            agent == self._agent_id and message.conversation_id == conversation_id
            for agent, message in self._messages_by_seq.values()
        )

    def _replay_overridden(self) -> bool:
        return "replay" in getattr(self._log, "__dict__", {})

    async def _replay(self, user_id: str) -> list[tuple[int, str, AgentChatMessage]]:
        await self._admit(user_id)
        if not self._replay_overridden() and callable(getattr(self._log, "fold_since", None)):
            cursor, saved = self._cursor, None
            if not self._synced:
                cursor, saved = await self._checkpoint.start()
            records, next_cursor = await pod_fold_checkpoint.fold_matching(
                self._log, cursor, {_EVENT_KIND}
            )
            rows = list(saved or ())
            for record in records:
                agent, message = self._decode(record.get("payload"))
                rows.append((int(record["seq"]), agent, message))
            ids = dict(self._message_id_to_seq)
            if any(ids.setdefault(message.id, seq) != seq for seq, _, message in rows):
                raise PodAgentChatStoreError("Pod chat record identity duplicated")
            await self._admit(user_id)
            # Publish only after the fold and the owner's access are both verified.
            for seq, agent, message in rows:
                self._record_local_message(seq, agent, message)
            self._cursor = next_cursor
            if next_cursor is not None and int(next_cursor.seq) > self._cached_head_seq:
                self._cached_head_seq = int(next_cursor.seq)
            self._synced = True
            self._drop_oldest_context()
            messages = self._ordered_cached_messages()
            await self._checkpoint.save_if_due(
                next_cursor,
                lambda: [
                    [seq, agent, asdict(message)]
                    for seq, agent, message in messages
                    if seq <= next_cursor.seq
                ],
            )
            return messages

        records = await self._log.replay()
        # Fallback full replay path for minimal log doubles without fold_since.
        seen: set[str] = set()
        self._messages_by_seq.clear()
        self._message_id_to_seq.clear()
        self._cached_head_seq = 0
        for record in records:
            seq = int(record["seq"])
            if seq > self._cached_head_seq:
                self._cached_head_seq = seq
            if record.get("kind") != _EVENT_KIND:
                continue
            agent, message = self._decode(record.get("payload"))
            if message.id in seen:
                raise PodAgentChatStoreError("Pod chat record identity duplicated")
            seen.add(message.id)
            self._record_local_message(seq, agent, message)
        self._synced = True
        self._drop_oldest_context()
        await self._admit(user_id)
        return self._ordered_cached_messages()

    async def prepare(self) -> None:
        """Read the history once in the background and save the starting point."""
        async with self._lock:
            await self._replay(self._owner_user_id)

    async def _append(
        self,
        *,
        user_id: str,
        conversation_id: str,
        role: str,
        content: str,
        status: str,
        model: str | None = None,
        error_code: str | None = None,
        metadata: dict | None = None,
    ) -> tuple[int, AgentChatMessage]:
        now = datetime.now(timezone.utc).isoformat()
        message = AgentChatMessage(
            id=str(uuid4()),
            conversation_id=conversation_id,
            user_id=user_id,
            role=role,
            status=status,
            content=content,
            model=model or self.model,
            created_at=now,
            completed_at=now if status == "complete" else None,
            metadata=metadata,
        )
        payload = {
            "version": 1,
            "ownerUserId": user_id,
            "hushhId": self._hushh_id,
            "agentId": self._agent_id,
            "message": asdict(message),
            "errorCode": error_code,
        }
        self._decode(payload)
        # Detach mutable caller metadata before the first awaited operation.
        payload = json.loads(json.dumps(payload, allow_nan=False))
        await self._admit(user_id)
        try:
            record = await self._log.append(_EVENT_KIND, payload)
        except PodLogFenced:
            raise
        except Exception:
            raise PodAgentChatStoreError("Pod chat append unavailable") from None
        await self._admit(user_id)
        return record["seq"], self._decode(payload)[1]

    async def prepare_turn(
        self,
        *,
        user_id: str,
        message: str,
        conversation_id: str | None = None,
    ) -> PreparedAgentChatTurn:
        async with self._lock:
            committed: list[tuple[int, str, AgentChatMessage]] | None = None
            try:
                async with asyncio.timeout(_CONTEXT_READ_SECONDS):
                    committed = await self._replay(user_id)
            except TimeoutError:
                logger.warning("pod_agent_chat.context_skipped reason=slow_history")
            prev_head_seq = self._cached_head_seq
            # The hub/browser keeps its root conversation id across pod turns.
            # A specialist-local generated id is not couriered back as that root
            # id, so replacing an unknown supplied id would lose every follow-up.
            # (agent_id, conversation_id) is the namespace; history never crosses it.
            selected_id = conversation_id if conversation_id is not None else str(uuid4())
            seq, current = await self._append(
                user_id=user_id,
                conversation_id=selected_id,
                role="user",
                content=message,
                status="complete",
            )
            # When our CAS append landed immediately after the observed head
            # sequence, no concurrent process wrote in between, so we reuse the
            # verified projection directly (1x replay per turn instead of 3x).
            # If another writer interleaved (seq > prev_head_seq + 1), replay
            # incrementally from the watermark to fold those committed records.
            if committed is None:
                self._record_local_message(seq, self._agent_id, current)
                committed = []
            elif seq == prev_head_seq + 1:
                self._record_local_message(seq, self._agent_id, current)
                committed = self._ordered_cached_messages()
            else:
                committed = await self._replay(user_id)
            history = [
                item
                for number, agent, item in committed
                if number < seq and agent == self._agent_id and item.conversation_id == selected_id
            ][-20:]
            return PreparedAgentChatTurn(selected_id, current.id, history, self.model)

    async def add_message(
        self,
        *,
        conversation_id: str,
        user_id: str,
        role: str,
        content: str,
        status: str,
        model: str | None = None,
        error_code: str | None = None,
        metadata: dict | None = None,
    ) -> AgentChatMessage:
        async with self._lock:
            await self._admit(user_id)
            if not self._has_cached_conversation(conversation_id):
                records = await self._replay(user_id)
                matching = [
                    entry
                    for entry in records
                    if entry[1] == self._agent_id and entry[2].conversation_id == conversation_id
                ]
                if not matching:
                    raise PodAgentChatStoreError("Pod chat conversation unavailable")
            seq, message = await self._append(
                user_id=user_id,
                conversation_id=conversation_id,
                role=role,
                content=content,
                status=status,
                model=model,
                error_code=error_code,
                metadata=metadata,
            )
            self._record_local_message(seq, self._agent_id, message)
            return message

    async def get_recent_messages(
        self,
        conversation_id: str,
        *,
        user_id: str,
        limit: int = 20,
    ) -> list[AgentChatMessage]:
        async with self._lock:
            records = await self._replay(user_id)
            matching = [
                entry
                for entry in records
                if entry[1] == self._agent_id and entry[2].conversation_id == conversation_id
            ]
            return [message for _, _, message in matching][
                -max(1, min(int(limit), _MAX_PER_CONVERSATION)) :
            ]
