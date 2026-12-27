"""Dev-only durable storage for the existing delegation state machine.

One database transaction covers each command, including its replay fence,
lease state and audit. No network I/O belongs inside a connection lookup.
Use stable, independently provisioned keys across restarts.
"""

from __future__ import annotations

import hmac
import json
from collections.abc import Callable
from contextlib import contextmanager
from uuid import UUID

from .audit import AuditHead, AuditLog, AuditRecord
from .contracts import DelegationError, Lease, Purpose, Scope, State, _valid_id
from .engine import DelegationEngine, _Refusal
from .repository import SQLRepository, StorageUnavailable


class _SQLAudit(AuditLog):
    def __init__(self, db, key):
        super().__init__(key)
        self.db = db

    def head(self, owner_id: UUID) -> AuditHead:
        start = self._start(owner_id)
        row = self.db.execute(
            "SELECT entries,tag FROM vault_delegation_heads WHERE owner_id=?", (owner_id.hex,)
        ).fetchone()
        last = self.db.execute(
            "SELECT id,tag FROM vault_delegation_audit WHERE owner_id=? ORDER BY id DESC LIMIT 1",
            (owner_id.hex,),
        ).fetchone()
        if row is None or row["entries"] == 0:
            if last is not None or (row is not None and row["tag"] != start.hex()):
                raise DelegationError("INVALID_AUDIT_RECORD")
            return AuditHead(owner_id, 0, start)
        if not last or row["entries"] != last["id"] or row["tag"] != last["tag"]:
            raise DelegationError("INVALID_AUDIT_RECORD")
        return AuditHead(owner_id, row["entries"], bytes.fromhex(row["tag"]))

    def _append(self, record: AuditRecord) -> None:
        head = self.head(record.owner_id)
        body = record.body()
        tag = hmac.digest(self._key, head.tag + body, "sha256").hex()
        self.db.execute(
            "INSERT INTO vault_delegation_audit(owner_id,id,body,tag) VALUES (?,?,?,?)",
            (record.owner_id.hex, head.count + 1, body.decode(), tag),
        )
        if (
            self.db.execute(
                """UPDATE vault_delegation_heads SET entries=entries+1, tag=?
               WHERE owner_id=? AND entries=? AND tag=?""",
                (tag, record.owner_id.hex, head.count, head.tag.hex()),
            ).rowcount
            != 1
        ):
            raise DelegationError("INVALID_AUDIT_RECORD")

    def history(self, owner_id: UUID) -> tuple[AuditRecord, ...]:
        head = self.head(owner_id)
        rows = tuple(
            AuditRecord.from_body(row["body"], row["tag"])
            for row in self.db.execute(
                "SELECT body,tag FROM vault_delegation_audit WHERE owner_id=? ORDER BY id",
                (owner_id.hex,),
            )
        )
        if not self.verify(rows, head):
            raise DelegationError("INVALID_AUDIT_RECORD")
        return rows


class DurableDelegationEngine(DelegationEngine):
    """Read authoritative rows after acquiring the writer lock, never from a cache."""

    def __init__(
        self, repository: SQLRepository, *, signing_key: bytes, audit_key: bytes, **options
    ):
        # The repository is the only source for a credential's site. An option cannot replace it.
        super().__init__(
            signing_key=signing_key,
            audit_key=audit_key,
            credential_origin=repository.credential_origin,
            **options,
        )
        self.repository = repository
        self.db = repository._db
        self._audit = _SQLAudit(self.db, audit_key)
        key_check = hmac.digest(
            signing_key, b"vault-delegation-store-v1\0" + audit_key, "sha256"
        ).hex()
        with repository._transaction(write=True):
            self.db.execute(
                """INSERT INTO vault_delegation_clock(singleton,key_check,last_seen)
                VALUES(1,?,0) ON CONFLICT(singleton) DO NOTHING""",
                (key_check,),
            )
            row = self.db.execute(
                "SELECT key_check FROM vault_delegation_clock WHERE singleton=1"
            ).fetchone()
            if not row or not hmac.compare_digest(row["key_check"], key_check):
                raise DelegationError("INVALID_KEY")

    @contextmanager
    def _atomic(self):
        refusal = None
        with self.repository._transaction(write=True):
            try:
                yield
            except _Refusal as error:
                # A recorded denial is a completed decision. Storage errors roll back.
                refusal = error
        if refusal is not None:
            raise refusal

    @staticmethod
    def _retry_stop[Result](stop: Callable[[], Result]) -> Result:
        """Try once more on a new connection. Stopping twice is as safe as stopping once."""
        try:
            return stop()
        except StorageUnavailable:
            return stop()

    def revoke(self, *, owner_id: UUID, lease_id: UUID) -> Lease:
        revoke = super().revoke
        return self._retry_stop(lambda: revoke(owner_id=owner_id, lease_id=lease_id))

    def revoke_all(self, *, owner_id: UUID) -> int:
        revoke_all = super().revoke_all
        return self._retry_stop(lambda: revoke_all(owner_id=owner_id))

    def _now(self) -> int:
        now = super()._now()
        if (
            self.db.execute(
                "UPDATE vault_delegation_clock SET last_seen=? WHERE singleton=1 AND last_seen<=?",
                (now, now),
            ).rowcount
            != 1
        ):
            raise DelegationError("LEASE_UNVERIFIED")
        return now

    def _stop_time(self) -> int:
        # Take the writer row first, so a stop is ordered against every use.
        seen = self.db.execute(
            """UPDATE vault_delegation_clock SET last_seen=last_seen
            WHERE singleton=1 RETURNING last_seen"""
        ).fetchall()
        if len(seen) != 1:
            raise DelegationError("LEASE_UNVERIFIED")
        self._last_time = max(self._last_time, seen[0]["last_seen"])
        now = super()._stop_time()
        self.db.execute("UPDATE vault_delegation_clock SET last_seen=? WHERE singleton=1", (now,))
        return now

    def _epoch(self, owner_id: UUID) -> int:
        if not _valid_id(owner_id):
            raise DelegationError("LEASE_UNVERIFIED")
        row = self.db.execute(
            "SELECT epoch FROM vault_delegation_heads WHERE owner_id=?", (owner_id.hex,)
        ).fetchone()
        if row is None:
            if self.db.execute(
                "SELECT 1 FROM vault_delegation_leases WHERE owner_id=? LIMIT 1", (owner_id.hex,)
            ).fetchone():
                raise DelegationError("LEASE_UNVERIFIED")
            self.db.execute(
                "INSERT INTO vault_delegation_heads(owner_id,tag) VALUES(?,?)",
                (owner_id.hex, self._audit.head(owner_id).tag.hex()),
            )
            return 0
        epoch = row["epoch"]
        if type(epoch) is not int or epoch < 0 or self._stopped(owner_id, epoch) is not None:
            raise DelegationError("LEASE_UNVERIFIED")
        return epoch

    def _bump(self, owner_id: UUID, epoch: int, now: int) -> None:
        self.db.execute(
            "INSERT INTO vault_delegation_stops(owner_id,epoch,stopped_at) VALUES(?,?,?)",
            (owner_id.hex, epoch, now),
        )
        if (
            self.db.execute(
                "UPDATE vault_delegation_heads SET epoch=epoch+1 WHERE owner_id=? AND epoch=?",
                (owner_id.hex, epoch),
            ).rowcount
            != 1
        ):
            raise DelegationError("LEASE_UNVERIFIED")

    def _stopped(self, owner_id: UUID, epoch: int):
        row = self.db.execute(
            "SELECT stopped_at FROM vault_delegation_stops WHERE owner_id=? AND epoch=?",
            (owner_id.hex, epoch),
        ).fetchone()
        return row["stopped_at"] if row else None

    def _lookup(self, request_id: UUID):
        row = self.db.execute(
            "SELECT * FROM vault_delegation_leases WHERE request_id=?", (request_id.hex,)
        ).fetchone()
        if row is None:
            return None
        data = json.loads(row["snapshot"])
        scope = data.pop("scope")
        for key in ("owner_id", "requester_id", "credential_id", "connection_id"):
            scope[key] = UUID(scope[key])
        scope["purpose"] = Purpose(scope["purpose"])
        data["request_id"] = UUID(data["request_id"])
        data["state"] = State(data["state"])
        if data["lease_id"] is not None:
            data["lease_id"] = UUID(data["lease_id"])
        lease = Lease(scope=Scope(**scope), **data)
        if (
            lease.scope.owner_id.hex != row["owner_id"]
            or lease.scope.requester_id.hex != row["requester_id"]
            or (lease.lease_id.hex if lease.lease_id else None) != row["lease_id"]
        ):
            raise DelegationError("LEASE_UNVERIFIED")
        return lease, bytes.fromhex(row["seal"])

    def _store(self, lease: Lease, seal: bytes) -> None:
        # The owner may have withdrawn the site, or deleted the account, since the lookup.
        if lease.state is State.REQUESTED and not self._bound(lease.scope):
            raise DelegationError("LEASE_UNVERIFIED")
        self.db.execute(
            """INSERT INTO vault_delegation_leases(
            request_id,owner_id,requester_id,lease_id,snapshot,seal)
            VALUES(?,?,?,?,?,?) ON CONFLICT(request_id) DO UPDATE SET
            lease_id=excluded.lease_id,snapshot=excluded.snapshot,seal=excluded.seal""",
            (
                lease.request_id.hex,
                lease.scope.owner_id.hex,
                lease.scope.requester_id.hex,
                lease.lease_id.hex if lease.lease_id else None,
                self._snapshot(lease),
                seal.hex(),
            ),
        )

    def _find_request(self, lease_id: UUID):
        row = self.db.execute(
            "SELECT request_id FROM vault_delegation_leases WHERE lease_id=?", (lease_id.hex,)
        ).fetchone()
        return UUID(row["request_id"]) if row else None

    def _owner_requests(self, owner_id: UUID):
        return [
            UUID(row["request_id"])
            for row in self.db.execute(
                "SELECT request_id FROM vault_delegation_leases WHERE owner_id=?", (owner_id.hex,)
            )
        ]

    def _refused(self, subject: UUID) -> int:
        row = self.db.execute(
            "SELECT refused FROM vault_delegation_refusals WHERE subject=?", (subject.hex,)
        ).fetchone()
        return row["refused"] if row else 0

    def _mark_refusal(self, subject: UUID) -> None:
        self.db.execute(
            """INSERT INTO vault_delegation_refusals(subject,refused) VALUES(?,1)
            ON CONFLICT(subject) DO UPDATE
            SET refused=vault_delegation_refusals.refused+1""",
            (subject.hex,),
        )

    def _mark_use(self, lease: Lease, operation_id: UUID | None, now: int) -> None:
        if (
            not _valid_id(lease.lease_id)
            or not _valid_id(operation_id)
            or self.db.execute(
                """INSERT INTO vault_delegation_uses(lease_id,operation_id)
               VALUES(?,?) ON CONFLICT(lease_id,operation_id) DO NOTHING""",
                (lease.lease_id.hex, operation_id.hex),
            ).rowcount
            != 1
        ):
            self._refuse(lease, now)
