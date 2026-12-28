"""Encrypted ADK records projected from the existing owner pod commit log.

The shared session service still owns the owner-key cipher, ADK event semantics,
privacy projection and pending-call restoration. This adapter stores its sealed
records, using the log head CAS to prevent stale snapshots replacing new events.
No hub database credentials or second action ledger enter the pod.
"""

from __future__ import annotations

import asyncio
import builtins
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from hushh_mcp.one_adk import pod_adk_checkpoint as checkpoint
from hushh_mcp.services.chat_key import CHAT_CIPHERTEXT_LIKE
from hushh_mcp.services.pod_commit_log import PodCommitLog, PodLogConflict, PodLogCursor
from hushh_mcp.services.pod_object_version import ABSENT

_KIND = "pod.adk.session.v1"
_MAX_SESSIONS = 1000
_MAX_TOMBSTONES = 50_000
_MAX_PROJECTION_BYTES = 32 * 1024 * 1024
_MAX_SEALED_BYTES = 1024 * 1024


class PodAdkSessionUnavailable(RuntimeError):
    """Stable refusal; no storage payload or credentials enter the error."""


class PodAdkMainChatExists(PodAdkSessionUnavailable):
    """This owner already has a Main chat, so no second one can claim the role."""


class PodAdkSessionPayloadTooLarge(PodAdkSessionUnavailable):
    """Single sealed conversation snapshot exceeds `_MAX_SEALED_BYTES`."""


class PodAdkSessionCapacityReached(PodAdkSessionUnavailable):
    """Live session count, tombstone cap, or projection byte limit exceeded."""


def _count_live_and_tombstone(entries: dict[Any, dict[str, Any]]) -> tuple[int, int]:
    live = sum(1 for row in entries.values() if row.get("deleted") is not True)
    return live, len(entries) - live


@dataclass
class SessionRows:
    data: list[dict[str, Any]]
    # References to the exact admitted ciphertext snapshot, never persisted.
    chat_snapshot: dict[tuple[str, str], dict] | None = field(default=None, repr=False)
    # Every live conversation, when ``data`` holds only the newest of them.
    total: int | None = None


class PodAdkSessionProjection:
    """Process-local ciphertext cache; rebuildable from the owner recovery log.

    Deletion is logical: tombstones prevent read/list/resurrection, while earlier
    ciphertext remains in the recovery chain until whole-pod erasure. This is not
    a physical conversation-erasure receipt. Sealed checkpoints accelerate
    restart; long tails fold with bounded memory and verified revision ancestry.
    Session count and ciphertext projection size remain explicit capacity limits.
    """

    def __init__(self, *, owner_id: str, hushh_id: str, log: PodCommitLog) -> None:
        if not owner_id or not hushh_id or log._owner_id != hushh_id:
            raise PodAdkSessionUnavailable("Pod conversation owner mismatch.")
        self.owner_id, self.hushh_id, self.log = owner_id, hushh_id, log
        self._cursor: PodLogCursor | None = None
        self._entries: dict[tuple[str, str], dict] = {}
        self._entries_bytes = 0
        self._lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()
        self._loaded = False
        self._checkpoint_generation = ABSENT
        self._checkpoint_seq = 0
        # Only an owner-key sealed optimization, never an authority or checkpoint.
        self.chat_role_cache: dict[str, str] | None = None
        from hushh_mcp.services.pod_chat_task_journal import ChatTaskProjection

        self.chat_tasks = ChatTaskProjection()

    async def snapshot(
        self, *, force_save: bool = False
    ) -> tuple[int, dict[tuple[str, str], dict]]:
        async with self._lock:
            from hushh_mcp.one_adk.pod_adk_projection import SessionFold

            baseline, anchor = self._entries, self._cursor
            baseline_bytes = self._entries_bytes if self._loaded else None
            generation = self._checkpoint_generation
            checkpoint_seq = self._checkpoint_seq
            if not self._loaded:
                anchor, rows, generation = await checkpoint.load(
                    self.log, owner=self.owner_id, hushh_id=self.hushh_id
                )
                baseline = self._checkpoint_entries(rows, anchor)
                checkpoint_seq = anchor.seq if anchor else 0
            fold = SessionFold(
                owner=self.owner_id,
                hushh_id=self.hushh_id,
                baseline=baseline,
                baseline_bytes=baseline_bytes,
            )
            cursor = await self.log.fold_since(anchor, fold.visit)
            entries = fold.finish()
            if cursor and (force_save or cursor.seq - checkpoint_seq >= checkpoint.INTERVAL):
                saved = await checkpoint.save(
                    self.log,
                    owner=self.owner_id,
                    hushh_id=self.hushh_id,
                    cursor=cursor,
                    entries=entries,
                    generation=generation,
                )
                if saved is None:
                    # Reload the winning CAS before our next refresh.
                    self._loaded = False
                    return cursor.seq, dict(entries)
                generation, checkpoint_seq = saved, cursor.seq
            self._entries, self._cursor, self._entries_bytes = entries, cursor, fold.bytes
            self._checkpoint_generation, self._checkpoint_seq = generation, checkpoint_seq
            self._loaded = True
            return cursor.seq if cursor else 0, dict(entries)

    def encoded_bytes(self, seq: int, entries: dict[tuple[str, str], dict]) -> int:
        """The encoded size of the snapshot taken at ``seq``."""
        from hushh_mcp.one_adk.pod_adk_projection import encoded_bytes

        # A read by another request may have moved the projection past that snapshot.
        if self._loaded and self._cursor and self._cursor.seq == seq:
            return self._entries_bytes
        return sum(map(encoded_bytes, entries.values()))

    @staticmethod
    def _checkpoint_entries(rows: list, cursor) -> dict:
        entries = {}
        for item in rows:
            if not isinstance(item, list) or len(item) != 3:
                raise PodAdkSessionUnavailable("Pod conversation checkpoint invalid.")
            app, session, row = item
            PodAdkSessionRepository._validate_identity(app, session)
            if (
                not cursor
                or (app, session) in entries
                or not isinstance(row, dict)
                or row.get("session_id") != session
                or type(row.get("revision")) is not int
                or not 0 < row["revision"] <= cursor.seq
            ):
                raise PodAdkSessionUnavailable("Pod conversation checkpoint invalid.")
            if row.get("deleted") is not True:
                if type(row.get("_sequence")) is not int or not 0 < row["_sequence"] <= cursor.seq:
                    raise PodAdkSessionUnavailable("Pod conversation checkpoint invalid.")
                PodAdkSessionRepository._validate_payload(
                    {
                        key: row.get("payload_" + key)
                        for key in ("ciphertext", "iv", "tag", "algorithm")
                    }
                )
            entries[app, session] = row
        live_count, tombstone_count = _count_live_and_tombstone(entries)
        if (
            live_count > _MAX_SESSIONS
            or tombstone_count > _MAX_TOMBSTONES
            or len(json.dumps(list(entries.values())).encode()) > _MAX_PROJECTION_BYTES
        ):
            raise PodAdkSessionCapacityReached("Pod conversation capacity reached.")
        return entries


class PodAdkSessionRepository:
    max_sealed_bytes: int = _MAX_SEALED_BYTES

    def __init__(
        self,
        *,
        projection: PodAdkSessionProjection,
        require_access: Callable[[], Awaitable[None]],
    ) -> None:
        self._projection = projection
        self._owner_id, self._hushh_id = projection.owner_id, projection.hushh_id
        self._log, self._require_access = projection.log, require_access

    async def _admit_owner(self, user: str) -> None:
        if user != self._owner_id or self._log._owner_id != self._hushh_id:
            raise PodAdkSessionUnavailable("Pod conversation owner mismatch.")
        await self._require_access()

    async def _admit(self, user: str) -> None:
        await self._admit_owner(user)
        await self._log.require_open()

    async def _snapshot(self, user: str) -> tuple[int, dict[tuple[str, str], dict]]:
        # The projection opens and fences its own log read. Recheck both the
        # caller and the log afterward before exposing any sealed records.
        await self._admit_owner(user)
        result = await self._projection.snapshot()
        await self._admit(user)
        return result

    @staticmethod
    def _validate_identity(app: Any, session: Any) -> None:
        if (
            not isinstance(app, str)
            or not 1 <= len(app) <= 128
            or not isinstance(session, str)
            or not 1 <= len(session) <= 256
        ):
            raise PodAdkSessionUnavailable("Pod conversation identity invalid.")

    @staticmethod
    def _validate_payload(payload: dict[str, Any]) -> None:
        if (
            set(payload) != {"ciphertext", "iv", "tag", "algorithm"}
            or not all(isinstance(v, str) and v for v in payload.values())
            or not payload["ciphertext"].startswith(CHAT_CIPHERTEXT_LIKE.removesuffix("%"))
        ):
            raise PodAdkSessionUnavailable("Owner-encrypted conversation required.")
        if len(json.dumps(payload).encode()) > _MAX_SEALED_BYTES:
            raise PodAdkSessionPayloadTooLarge("Pod conversation snapshot exceeds sealed limit.")

    async def _write(
        self,
        *,
        app: str,
        user: str,
        session: str,
        revision: int,
        payload: dict[str, str],
        preserve_order: bool = False,
        main_exists: Callable[[dict], bool] | None = None,
    ) -> SessionRows:
        from hushh_mcp.one_adk.pod_adk_projection import encoded_bytes

        self._validate_identity(app, session)
        if type(revision) is not int or revision < 0:
            raise PodAdkSessionUnavailable("Pod conversation revision invalid.")
        self._validate_payload(payload)
        async with self._projection._write_lock:
            for attempt in range(8):
                seq, entries = await self._snapshot(user)
                previous = entries.get((app, session))
                live_count, _ = _count_live_and_tombstone(entries)
                if previous is None and live_count >= _MAX_SESSIONS:
                    raise PodAdkSessionCapacityReached("Pod conversation capacity reached.")
                if (previous and previous.get("deleted")) or (
                    previous["revision"] if previous else 0
                ) != revision:
                    return SessionRows([])
                # Evaluate against the exact log head used for the create CAS. A
                # concurrent first turn on another device must recheck on retry.
                if main_exists and any(
                    main_exists(value)
                    for (name, _), value in entries.items()
                    if name == app and not value.get("deleted")
                ):
                    raise PodAdkMainChatExists("Main chat already exists.")
                row = {
                    "session_id": session,
                    "revision": revision + 1,
                    **{"payload_" + key: value for key, value in payload.items()},
                }
                if preserve_order:
                    # A generated title is metadata for the existing turn, not a
                    # new conversation activity that moves it to the top of history.
                    if previous is None or type(previous.get("_sequence")) is not int:
                        raise PodAdkSessionUnavailable("Pod conversation order invalid.")
                    row["_sequence"] = previous["_sequence"]
                size = self._projection.encoded_bytes(seq, entries) + encoded_bytes(
                    {**row, "_sequence": row.get("_sequence", seq + 1)}
                )
                if previous:
                    size -= encoded_bytes(previous)
                if size > _MAX_PROJECTION_BYTES:
                    raise PodAdkSessionCapacityReached("Pod conversation capacity reached.")
                record = {
                    "format": 1,
                    "owner": user,
                    "hushhId": self._hushh_id,
                    "app": app,
                    "session": session,
                    "previous": revision,
                    "operation": "write",
                    "record": row,
                }
                await self._admit(user)
                try:
                    await self._log.append(_KIND, record, expected_seq=seq)
                except PodLogConflict:
                    await asyncio.sleep(min(0.12, 0.015 * (attempt + 1)))
                    continue
                await self._admit(user)
                return SessionRows([{"revision": revision + 1}])
            raise PodAdkSessionUnavailable("Pod conversation changed concurrently.")

    async def create(
        self,
        *,
        app: str,
        user: str,
        session: str,
        ciphertext: str,
        iv: str,
        tag: str,
        algorithm: str,
        main_exists: Callable[[dict], bool] | None = None,
    ) -> SessionRows:
        return await self._write(
            app=app,
            user=user,
            session=session,
            revision=0,
            main_exists=main_exists,
            payload={
                "ciphertext": ciphertext,
                "iv": iv,
                "tag": tag,
                "algorithm": algorithm,
            },
        )

    async def get(self, *, app: str, user: str, session: str, chat_marker: str) -> SessionRows:
        self._validate_identity(app, session)
        _, entries = await self._snapshot(user)
        row = entries.get((app, session))
        return SessionRows([dict(row)] if row and not row.get("deleted") else [], entries)

    async def list(
        self,
        *,
        app: str,
        user: str,
        chat_marker: str,
        limit: int | None = None,
    ) -> SessionRows:
        _, entries = await self._snapshot(user)
        rows = [
            dict(value)
            for (owner_app, _), value in entries.items()
            if owner_app == app and not value.get("deleted")
        ]
        rows.sort(key=lambda row: row["_sequence"], reverse=True)
        window = 100 if limit is None else max(1, min(int(limit), 100))
        return SessionRows(rows[:window], entries, total=len(rows))

    async def scan_page(
        self, *, app: str, user: str, chat_marker: str, after_session_id: str, limit: int
    ) -> SessionRows:
        _, entries = await self._snapshot(user)
        rows = [
            dict(value)
            for (owner_app, session), value in entries.items()
            if owner_app == app and session > after_session_id and not value.get("deleted")
        ]
        return SessionRows(sorted(rows, key=lambda row: row["session_id"])[:limit], entries)

    async def delete(self, *, app: str, user: str, session: str, chat_marker: str) -> SessionRows:
        self._validate_identity(app, session)
        for _ in range(3):
            seq, entries = await self._snapshot(user)
            row = entries.get((app, session))
            if not row or row.get("deleted"):
                return SessionRows([])
            record = {
                "format": 1,
                "owner": user,
                "hushhId": self._hushh_id,
                "app": app,
                "session": session,
                "previous": row["revision"],
                "operation": "delete",
            }
            await self._admit(user)
            try:
                await self._log.append(_KIND, record, expected_seq=seq)
            except PodLogConflict:
                continue
            await self._admit(user)
            return SessionRows([{"session_id": session}])
        raise PodAdkSessionUnavailable("Pod conversation changed concurrently.")

    async def legacy(self, *, app: str, user: str, session: str, chat_marker: str) -> SessionRows:
        # This namespace admits only owner-key ciphertext, never legacy records.
        await self._admit(user)
        return SessionRows([])

    async def replace(
        self,
        *,
        app: str,
        user: str,
        session: str,
        revision: int,
        chat_marker: str,
        ciphertext: str,
        iv: str,
        tag: str,
        algorithm: str,
        generated: bool = False,
    ) -> SessionRows:
        return await self._write(
            app=app,
            user=user,
            session=session,
            revision=revision,
            preserve_order=generated,
            payload={
                "ciphertext": ciphertext,
                "iv": iv,
                "tag": tag,
                "algorithm": algorithm,
            },
        )

    async def import_sealed_sessions(
        self, *, user: str, sessions: builtins.list[dict[str, Any]]
    ) -> tuple[int, int]:
        """Idempotently import sealed Hub session tuples with zero decryption."""
        await self._admit(user)
        validated: builtins.list[dict[str, str]] = []
        for item in sessions:
            if not isinstance(item, dict):
                raise PodAdkSessionUnavailable("Pod conversation record invalid.")
            item_user = str(item.get("user_id") or user).strip()
            if item_user != user:
                raise PodAdkSessionUnavailable("Pod conversation owner mismatch.")
            app_name = str(item.get("app_name") or "").strip()
            session_id = str(item.get("session_id") or "").strip()
            self._validate_identity(app_name, session_id)
            payload = {
                "ciphertext": item.get("payload_ciphertext"),
                "iv": item.get("payload_iv"),
                "tag": item.get("payload_tag"),
                "algorithm": item.get("payload_algorithm"),
            }
            self._validate_payload(payload)
            validated.append(
                {
                    "app": app_name,
                    "session": session_id,
                    "ciphertext": str(payload["ciphertext"]),
                    "iv": str(payload["iv"]),
                    "tag": str(payload["tag"]),
                    "algorithm": str(payload["algorithm"]),
                    "updated_at": str(item.get("updated_at") or ""),
                }
            )
        if not validated:
            return 0, 0
        _, entries = await self._snapshot(user)
        imported = 0
        skipped = 0
        pending: builtins.list[dict[str, str]] = []
        seen_keys: set[tuple[str, str]] = set()
        for entry in validated:
            key = (entry["app"], entry["session"])
            if key in entries or key in seen_keys:
                skipped += 1
                continue
            seen_keys.add(key)
            pending.append(entry)
        pending.reverse()
        if pending and all(item["updated_at"] for item in pending):
            pending.sort(key=lambda item: item["updated_at"])
        for entry in pending:
            result = await self.create(
                app=entry["app"],
                user=user,
                session=entry["session"],
                ciphertext=entry["ciphertext"],
                iv=entry["iv"],
                tag=entry["tag"],
                algorithm=entry["algorithm"],
            )
            if result.data:
                imported += 1
            else:
                skipped += 1
        return imported, skipped
