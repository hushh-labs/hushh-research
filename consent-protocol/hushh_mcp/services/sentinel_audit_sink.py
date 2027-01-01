# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Bounded Sentinel ledger with a single group-commit writer per replica."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import queue
import shutil
import sys
import threading
import time
from collections import deque
from collections.abc import Callable, Mapping
from concurrent.futures import Future
from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING, Any

from hushh_mcp.operons.agent_sandbox.tamper_evident_audit import (
    _GENESIS_HASH,
    AuditEntry,
    TamperEvidentAuditLedger,
    _compute_entry_hash,
)

if TYPE_CHECKING:
    from hushh_mcp.services.agent_sandbox.sentinel_egress_proxy import SentinelEgressError

Archive = Callable[[Path, dict[str, str]], None]
_Request = tuple[dict[str, Any], Future[AuditEntry]]


def _unavailable() -> SentinelEgressError:
    from hushh_mcp.services.agent_sandbox.sentinel_egress_proxy import (
        AUDIT_UNAVAILABLE,
        SentinelEgressError,
    )

    return SentinelEgressError(AUDIT_UNAVAILABLE, "Audit ledger unavailable", status=503)


def gcs_archive(bucket_name: str) -> Archive:
    from google.api_core.exceptions import PreconditionFailed
    from google.cloud import storage

    bucket = storage.Client().bucket(bucket_name)

    def upload(path: Path, metadata: dict[str, str]) -> None:
        digest = metadata["sha256"]
        blob = bucket.blob(f"sentinel/v1/{digest}.jsonl")
        blob.metadata = metadata
        try:
            blob.upload_from_filename(
                str(path), if_generation_match=0, checksum="auto", timeout=10, retry=None
            )
        except PreconditionFailed:
            # Crash after upload but before checkpoint. Verify the existing generation too.
            pass
        blob.reload(timeout=10, retry=None)
        if not blob.generation or blob.metadata != metadata or blob.size != path.stat().st_size:
            raise OSError("Audit archive metadata mismatch")
        data = blob.download_as_bytes(
            if_generation_match=blob.generation, timeout=10, retry=None, raw_download=True
        )
        if hashlib.sha256(data).hexdigest() != digest:
            raise OSError("Audit archive digest mismatch")

    return upload


def _sync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class DurableAuditSink(TamperEvidentAuditLedger):
    def __init__(
        self,
        hmac_key: bytes,
        *,
        audit_log_path: Path | None = None,
        clock_ms: Callable[[], int] | None = None,
        segment_bytes: int = 4 << 20,
        recent_limit: int = 2000,
        volume_bytes: int = 256 << 20,
        archive: Archive | None = None,
    ) -> None:
        super().__init__(hmac_key, clock_ms=clock_ms)
        if min(segment_bytes, recent_limit, volume_bytes) <= 0 or (archive and not audit_log_path):
            raise ValueError("Invalid Sentinel audit storage configuration")
        self.audit_log_path = audit_log_path
        self._archive = archive
        self._volume = volume_bytes
        self._limit = segment_bytes
        self._recent: deque[AuditEntry] = deque(maxlen=recent_limit)
        self._head = (0, _GENESIS_HASH)
        self._used = 0
        self._warned = False
        self._failed = False
        self._closed = False
        self._lock = threading.Lock()
        self._pending: queue.Queue[_Request | None] = queue.Queue(maxsize=256)
        self._writer: threading.Thread | None = None
        self._start_segment()
        if audit_log_path:
            audit_log_path.parent.mkdir(parents=True, exist_ok=True)
            self._recover(audit_log_path)
        self._published = self._head

    def _start_segment(self) -> None:
        self._size = 0
        self._digest = hashlib.sha256()
        self._base = self._head

    def _check_entry(self, entry: AuditEntry, previous: tuple[int, str]) -> None:
        fields = asdict(entry)
        signature = fields.pop("entry_hash")
        if (
            entry.seq != previous[0] + 1
            or entry.prev_hash != previous[1]
            or not hmac.compare_digest(signature, _compute_entry_hash(self._key, **fields))
        ):
            raise _unavailable()

    def _checkpoint_mac(self, metadata: dict[str, str]) -> str:
        data = json.dumps(metadata, sort_keys=True, separators=(",", ":")).encode()
        return hmac.new(self._key, b"sentinel-archive-v1:" + data, hashlib.sha256).hexdigest()

    def _recover(self, path: Path) -> None:
        checkpoint = path.with_name(path.name + ".checkpoint")
        archived: dict[str, str] = {}
        if checkpoint.exists():
            archived = json.loads(checkpoint.read_bytes())
            signature = archived.pop("mac")
            if not hmac.compare_digest(signature, self._checkpoint_mac(archived)):
                raise _unavailable()
            self._head = (int(archived["last_seq"]), archived["head_hash"])
            self._start_segment()
        for sealed in sorted(path.parent.glob(path.name + ".*.sealed")):
            end = int(sealed.name.split(".")[-2])
            # A crash can leave a verified segment beside its committed checkpoint.
            if archived and end == int(archived["last_seq"]):
                with sealed.open("rb") as f:
                    if hashlib.file_digest(f, "sha256").hexdigest() != archived["sha256"]:
                        raise _unavailable()
                sealed.unlink()
                _sync_dir(path.parent)
                continue
            self._load(sealed)
            if self._head[0] != end:
                raise _unavailable()
            self._archive_segment(sealed, path)
            self._start_segment()
        if path.exists():
            self._load(path)
            if self._size >= self._limit:
                self._seal(path)

    def _load(self, path: Path) -> None:
        with path.open("rb") as handle:
            for raw in handle:
                if not raw.endswith(b"\n"):
                    raise _unavailable()
                entry = AuditEntry(**json.loads(raw))
                self._check_entry(entry, self._head)
                self._head = (entry.seq, entry.entry_hash)
                self._recent.append(entry)
                self._digest.update(raw)
                self._size += len(raw)
                self._used += len(raw)

    def _seal(self, path: Path) -> None:
        sealed = path.with_name(f"{path.name}.{self._head[0]:020d}.sealed")
        if sealed.exists():
            raise _unavailable()
        path.rename(sealed)
        _sync_dir(path.parent)
        self._archive_segment(sealed, path)
        self._start_segment()

    def _archive_segment(self, sealed: Path, path: Path) -> None:
        if not self._archive:
            return
        metadata = {
            "sha256": self._digest.hexdigest(),
            "first_seq": str(self._base[0] + 1),
            "last_seq": str(self._head[0]),
            "prev_hash": self._base[1],
            "head_hash": self._head[1],
        }
        self._archive(sealed, metadata)
        checkpoint = path.with_name(path.name + ".checkpoint")
        temp = checkpoint.with_suffix(".tmp")
        with temp.open("w", encoding="utf-8") as out:
            json.dump({**metadata, "mac": self._checkpoint_mac(metadata)}, out)
            out.flush()
            os.fsync(out.fileno())
        temp.replace(checkpoint)
        _sync_dir(path.parent)
        sealed.unlink()
        _sync_dir(path.parent)
        self._used -= self._size

    def _space(self, additional: int = 0) -> int:
        if self.audit_log_path is None:
            return self._volume
        free = min(self._volume - self._used, shutil.disk_usage(self.audit_log_path.parent).free)
        if free - additional <= 65536:
            raise _unavailable()
        return free

    def readiness(self) -> dict[str, Any]:
        try:
            free = self._space()
        except OSError as exc:
            raise _unavailable() from exc
        with self._lock:
            if self._failed or self._closed or (self._writer and not self._writer.is_alive()):
                raise _unavailable()
            seq, head = self._published
        return {
            "audit_entries": seq,
            "audit_head": head,
            "audit_free_bytes": free,
            "chain_valid": True,
        }

    def entries(self) -> tuple[AuditEntry, ...]:
        with self._lock:
            return tuple(self._recent)

    def verify_chain(self) -> None:
        self.entries_for_lease()

    def entries_for_lease(self, lease_id: str | None = None) -> list[dict[str, Any]]:
        entries = self.entries()
        rows = []
        for i, entry in enumerate(entries):
            previous = (
                (entries[i - 1].seq, entries[i - 1].entry_hash)
                if i
                else (entry.seq - 1, entry.prev_hash)
            )
            self._check_entry(entry, previous)
            if not lease_id or entry.lease_id == lease_id:
                rows.append(asdict(entry))
        return rows

    def append(
        self,
        *,
        lease_id: str,
        owner_id: str,
        event_type: str,
        payload: Mapping[str, Any] | None = None,
    ) -> AuditEntry:
        fields: dict[str, Any] = {
            "lease_id": lease_id.strip(),
            "owner_id": owner_id.strip(),
            "event_type": event_type.strip(),
            "payload": dict(payload or {}),
        }
        if not fields["lease_id"] or not fields["owner_id"] or not fields["event_type"]:
            raise ValueError("lease_id, owner_id, and event_type are required")
        if len(json.dumps(fields, allow_nan=False)) > 32768:
            raise _unavailable()
        future: Future[AuditEntry] = Future()
        with self._lock:
            if self._failed or self._closed:
                raise _unavailable()
            if not self.audit_log_path:
                entry = self._entry(fields)
                self._recent.append(entry)
                self._published = self._head
                return entry
            if not self._writer:
                self._writer = threading.Thread(
                    target=self._run, name="sentinel-audit", daemon=True
                )
                self._writer.start()
            try:
                self._pending.put_nowait((fields, future))
            except queue.Full as exc:
                raise _unavailable() from exc
        try:
            return future.result(timeout=40)
        except TimeoutError as exc:
            with self._lock:
                self._failed = True
            raise _unavailable() from exc

    def _entry(self, fields: dict[str, Any]) -> AuditEntry:
        seq, prev_hash = self._head
        fields.update(seq=seq + 1, timestamp_ms=int(self._clock_ms()), prev_hash=prev_hash)
        entry = AuditEntry(entry_hash=_compute_entry_hash(self._key, **fields), **fields)
        self._head = (entry.seq, entry.entry_hash)
        return entry

    def _run(self) -> None:
        while (item := self._pending.get()) is not None:
            batch = [item]
            until = time.monotonic() + 0.005
            stopping = False
            while len(batch) < 64:
                try:
                    item = self._pending.get(timeout=max(0, until - time.monotonic()))
                except queue.Empty:
                    break
                if item is None:
                    stopping = True
                    break
                batch.append(item)
            try:
                if self._failed:
                    raise _unavailable()
                entries = [self._entry(fields) for fields, _ in batch]
                self._commit(entries)
                with self._lock:
                    if self._failed:
                        raise _unavailable()
                    self._recent.extend(entries)
                    self._published = self._head
                    for (_, future), entry in zip(batch, entries, strict=True):
                        future.set_result(entry)
            except Exception as exc:
                with self._lock:
                    first_failure = not self._failed
                    self._failed = True
                if first_failure:
                    print(
                        json.dumps(
                            {
                                "severity": "ERROR",
                                "event": "sentinel_audit_unavailable",
                                "reason": type(exc).__name__,
                            }
                        ),
                        file=sys.stderr,
                        flush=True,
                    )
                for _, future in batch:
                    future.set_exception(_unavailable())
            if stopping:
                return

    def _commit(self, entries: list[AuditEntry]) -> None:
        path = self.audit_log_path
        if path is None:
            raise _unavailable()
        data = b"".join(
            json.dumps(asdict(e), separators=(",", ":"), sort_keys=True).encode() + b"\n"
            for e in entries
        )
        free = self._space(len(data)) - len(data)
        high = free <= self._volume * 0.4
        if high and not self._warned:
            print(
                json.dumps(
                    {
                        "severity": "WARNING",
                        "event": "sentinel_audit_volume_high",
                        "used_bytes": self._volume - free,
                        "limit_bytes": self._volume,
                    }
                ),
                file=sys.stderr,
                flush=True,
            )
        self._warned = high
        with path.open("ab") as out:
            if out.tell() != self._size or out.write(data) != len(data):
                raise _unavailable()
            out.flush()
            os.fsync(out.fileno())
        if not self._size:
            _sync_dir(path.parent)
        self._digest.update(data)
        self._size += len(data)
        self._used += len(data)
        if self._size >= self._limit:
            self._seal(path)

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
        if self._writer:
            self._pending.put(None)
            self._writer.join()
        if self._archive and self.audit_log_path and self._size and not self._failed:
            self._seal(self.audit_log_path)
