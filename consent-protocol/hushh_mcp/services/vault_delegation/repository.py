"""Request metadata only. A stored decision never restores execution authority.

The engine owns active leases, usage, the current epoch, and audit. Delivery is
acknowledged after sending, so the transport must deduplicate by request ID.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, replace
from pathlib import Path
from threading import Lock, RLock
from typing import Any, Protocol
from uuid import UUID

import psycopg2
from psycopg2.extras import RealDictCursor

from .contracts import (
    MAX_SECONDS,
    DelegationError,
    Lease,
    Purpose,
    Scope,
    State,
    _canonical_origin,
    _valid_id,
)


class StorageUnavailable(DelegationError):
    """The database was lost. The command may or may not have been saved."""


class DelegationRepository(Protocol):
    def put(self, request: Lease, duration_minutes: int) -> bool: ...
    def get(self, request_id: UUID) -> tuple[Lease, int]: ...
    def decide(self, request_id: UUID, lease: Lease, reason: str | None) -> None: ...
    def pending(self, request_id: UUID) -> bool: ...
    def delivered(self, request_id: UUID) -> None: ...

    def save_credential_origin(
        self, owner_id: UUID, credential_id: UUID, origin: str | None
    ) -> None:
        """Only the unlocked owner's host may call this. None withdraws the credential."""

    def credential_origin(self, owner_id: UUID, credential_id: UUID) -> str | None:
        """The exact saved site, or None. Never derive it from a request."""


def _key(request_id: UUID) -> str:
    if not _valid_id(request_id):
        raise DelegationError("INVALID_REQUEST")
    return request_id.hex


def _credential(owner_id: UUID, credential_id: UUID, origin: str | None = None) -> tuple[str, str]:
    if (
        not _valid_id(owner_id)
        or not _valid_id(credential_id)
        or (origin is not None and not _canonical_origin(origin))
    ):
        raise DelegationError("INVALID_SCOPE")
    return owner_id.hex, credential_id.hex


@dataclass(frozen=True, slots=True, repr=False)
class _Record:
    request: Lease
    minutes: int
    decision: Lease | None = None
    reason: str | None = None
    delivered: bool = False

    def __post_init__(self) -> None:
        if type(self.request) is not Lease or self.request.state is not State.REQUESTED:
            raise DelegationError("INVALID_REQUEST")
        if type(self.minutes) is not int or not 1 <= self.minutes <= MAX_SECONDS // 60:
            raise DelegationError("INVALID_DURATION")
        if self.reason is not None and (
            type(self.reason) is not str
            or self.reason not in ("not_now", "wrong_scope", "unknown_request")
            or self.decision is None
            or self.decision.state is not State.DECLINED
        ):
            raise DelegationError("INVALID_REQUEST")

    def replay(self, original: _Record) -> bool:
        if self.request != original.request or self.minutes != original.minutes:
            raise DelegationError("INVALID_REQUEST")
        return False

    def decide(self, lease: Lease, reason: str | None) -> _Record:
        if (
            type(lease) is not Lease
            or lease.state not in (State.APPROVED, State.DECLINED)
            or Lease(lease.request_id, lease.scope, lease.requested_at, lease.revocation_epoch)
            != self.request
        ):
            raise DelegationError("INVALID_TRANSITION")
        # Approval retries can return a newer use count. Usage belongs to the engine.
        updated = replace(self, decision=replace(lease, used_count=0, used_at=None), reason=reason)
        if self.decision is not None and updated != self:
            raise DelegationError("INVALID_TRANSITION")
        return updated

    @property
    def pending(self) -> bool:
        return self.decision is None and not self.delivered


class InMemoryRepository:
    def __init__(self) -> None:
        self._lock = Lock()
        self._rows: dict[str, _Record] = {}
        self._origins: dict[tuple[str, str], str] = {}

    def save_credential_origin(
        self, owner_id: UUID, credential_id: UUID, origin: str | None
    ) -> None:
        key = _credential(owner_id, credential_id, origin)
        with self._lock:
            if origin is None:
                self._origins.pop(key, None)
            else:
                self._origins[key] = origin

    def credential_origin(self, owner_id: UUID, credential_id: UUID) -> str | None:
        with self._lock:
            return self._origins.get(_credential(owner_id, credential_id))

    def _read(self, request_id: UUID) -> _Record:
        row = self._rows.get(_key(request_id))
        if row is None:
            raise DelegationError("INVALID_REQUEST")
        return row

    def put(self, request: Lease, duration_minutes: int) -> bool:
        record = _Record(request, duration_minutes)
        with self._lock:
            existing = self._rows.setdefault(_key(request.request_id), record)
            return existing is record or existing.replay(record)

    def get(self, request_id: UUID) -> tuple[Lease, int]:
        with self._lock:
            row = self._read(request_id)
            return row.request, row.minutes

    def decide(self, request_id: UUID, lease: Lease, reason: str | None) -> None:
        with self._lock:
            self._rows[_key(request_id)] = self._read(request_id).decide(lease, reason)

    def pending(self, request_id: UUID) -> bool:
        with self._lock:
            return self._read(request_id).pending

    def delivered(self, request_id: UUID) -> None:
        with self._lock:
            self._rows[_key(request_id)] = replace(self._read(request_id), delivered=True)


# Children first. Each statement binds the one erased account.
_ERASE_PRINCIPAL = (
    """DELETE FROM vault_delegation_uses WHERE lease_id IN (
        SELECT lease_id FROM vault_delegation_leases WHERE owner_id=? OR requester_id=?)""",
    """DELETE FROM vault_delegation_refusals WHERE subject IN (
        SELECT lease_id FROM vault_delegation_leases WHERE owner_id=? OR requester_id=?
        UNION SELECT request_id FROM vault_delegation_leases WHERE owner_id=? OR requester_id=?)""",
    "DELETE FROM vault_delegation_leases WHERE owner_id=? OR requester_id=?",
    "DELETE FROM vault_delegation_requests WHERE owner_id=? OR requester_id=?",
    "DELETE FROM vault_delegation_credentials WHERE owner_id=?",
    "DELETE FROM vault_delegation_stops WHERE owner_id=?",
    "DELETE FROM vault_delegation_heads WHERE owner_id=?",
    "DELETE FROM vault_delegation_audit WHERE owner_id=?",
)


class SQLRepository:
    """One transaction boundary shared by request metadata and authorization."""

    _db: Any

    def _transaction(self, *, write: bool = False):
        raise NotImplementedError

    @staticmethod
    def _read(db, request_id: UUID) -> _Record:
        row = db.execute(
            "SELECT * FROM vault_delegation_requests WHERE request_id = ?", (_key(request_id),)
        ).fetchone()
        if row is None:
            raise DelegationError("INVALID_REQUEST")
        scope = Scope(
            UUID(row["owner_id"]),
            UUID(row["requester_id"]),
            UUID(row["connection_id"]),
            UUID(row["credential_id"]),
            Purpose(row["purpose"]),
            row["origin"],
            row["max_uses"],
        )
        request = Lease(request_id, scope, row["requested_at"], row["revocation_epoch"])
        if row["delivered"] not in (0, 1):
            raise DelegationError("LEASE_UNVERIFIED")
        record = _Record(request, row["duration_minutes"], delivered=bool(row["delivered"]))
        if row["decision"] is None:
            if any(row[k] is not None for k in ("reason", "lease_id", "issued_at", "expires_at")):
                raise DelegationError("LEASE_UNVERIFIED")
            return record
        decision = replace(
            request,
            state=State(row["decision"]),
            lease_id=UUID(row["lease_id"]) if row["lease_id"] is not None else None,
            issued_at=row["issued_at"],
            expires_at=row["expires_at"],
        )
        return record.decide(decision, row["reason"])

    def save_credential_origin(
        self, owner_id: UUID, credential_id: UUID, origin: str | None
    ) -> None:
        key = _credential(owner_id, credential_id, origin)
        with self._transaction(write=True) as db:
            if origin is None:
                db.execute(
                    "DELETE FROM vault_delegation_credentials WHERE owner_id=? AND credential_id=?",
                    key,
                )
            else:
                db.execute(
                    """INSERT INTO vault_delegation_credentials(owner_id,credential_id,origin)
                    VALUES(?,?,?) ON CONFLICT(owner_id,credential_id)
                    DO UPDATE SET origin=excluded.origin""",
                    (*key, origin),
                )

    def credential_origin(self, owner_id: UUID, credential_id: UUID) -> str | None:
        with self._transaction() as db:
            row = db.execute(
                """SELECT origin FROM vault_delegation_credentials
                WHERE owner_id=? AND credential_id=?""",
                _credential(owner_id, credential_id),
            ).fetchone()
            return row["origin"] if row else None

    def erase_principal(self, principal_id: UUID) -> None:
        """Delete everything held for one account, as owner and as requester.

        Run it after account deletion has blocked sign-in and vault writes, and
        repeat it until it returns. It is one short transaction and safe to repeat.
        Another owner's sealed history keeps the requester's opaque ID: it is that
        owner's own security record, and removing entries would break its seal.
        """
        if not _valid_id(principal_id):
            raise DelegationError("INVALID_REQUEST")
        key = principal_id.hex
        with self._transaction(write=True) as db:
            # Every authority write takes this row first. Waiting for it here means no
            # request or use that started earlier can add a row after the deletes below.
            db.execute("UPDATE vault_delegation_clock SET last_seen=last_seen WHERE singleton=1")
            for statement in _ERASE_PRINCIPAL:
                db.execute(statement, (key,) * statement.count("?"))

    def put(self, request: Lease, duration_minutes: int) -> bool:
        record = _Record(request, duration_minutes)
        scope = request.scope
        with self._transaction(write=True) as db:
            result = db.execute(
                """INSERT INTO vault_delegation_requests
                   (request_id,owner_id,requester_id,connection_id,credential_id,purpose,
                    origin,max_uses,requested_at,revocation_epoch,duration_minutes)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(request_id) DO NOTHING""",
                (
                    _key(request.request_id),
                    scope.owner_id.hex,
                    scope.requester_id.hex,
                    scope.connection_id.hex,
                    scope.credential_id.hex,
                    scope.purpose.value,
                    scope.origin,
                    scope.max_uses,
                    request.requested_at,
                    request.revocation_epoch,
                    duration_minutes,
                ),
            )
            return result.rowcount == 1 or self._read(db, request.request_id).replay(record)

    def get(self, request_id: UUID) -> tuple[Lease, int]:
        with self._transaction() as db:
            row = self._read(db, request_id)
            return row.request, row.minutes

    def decide(self, request_id: UUID, lease: Lease, reason: str | None) -> None:
        with self._transaction(write=True) as db:
            row = self._read(db, request_id)
            row.decide(lease, reason)
            if row.decision is not None:
                return
            result = db.execute(
                """UPDATE vault_delegation_requests
                   SET decision=?,reason=?,lease_id=?,issued_at=?,expires_at=?
                   WHERE request_id=? AND decision IS NULL""",
                (
                    lease.state.value,
                    reason,
                    lease.lease_id.hex if lease.lease_id else None,
                    lease.issued_at,
                    lease.expires_at,
                    _key(request_id),
                ),
            )
            if result.rowcount != 1:
                raise DelegationError("INVALID_TRANSITION")

    def pending(self, request_id: UUID) -> bool:
        with self._transaction() as db:
            return self._read(db, request_id).pending

    def delivered(self, request_id: UUID) -> None:
        with self._transaction(write=True) as db:
            if not self._read(db, request_id).delivered:
                db.execute(
                    "UPDATE vault_delegation_requests SET delivered=1 WHERE request_id=? AND delivered=0",
                    (_key(request_id),),
                )


class SQLiteRepository(SQLRepository):
    """Local reference adapter. Close the connection when its owner shuts down."""

    def __init__(self, path: str | Path) -> None:
        self._lock = RLock()
        try:
            schema = Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")
            db = sqlite3.connect(path, check_same_thread=False)
        except (OSError, sqlite3.Error, ValueError):
            raise DelegationError("LEASE_UNVERIFIED") from None
        try:
            db.row_factory = sqlite3.Row
            db.executescript(schema)
            db.executescript(Path(__file__).with_name("authority.sql").read_text(encoding="utf-8"))
        except sqlite3.Error:
            db.close()
            raise DelegationError("LEASE_UNVERIFIED") from None
        self._db = db

    def close(self) -> None:
        with self._lock:
            self._db.close()

    @contextmanager
    def _transaction(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        try:
            with self._lock:
                # Nested metadata and authority writes belong to the outer command.
                if self._db.in_transaction:
                    yield self._db
                    return
                with self._db as db:
                    if write:
                        db.execute("BEGIN IMMEDIATE")
                    yield db
        except DelegationError:
            raise
        except (sqlite3.Error, ValueError, TypeError, IndexError, AttributeError, OverflowError):
            raise DelegationError("LEASE_UNVERIFIED") from None


class _PostgresStatements:
    """Bind positional parameters in the shared static SQL. Never interpolate values."""

    def __init__(self, connection):
        self.connection = connection

    def execute(self, sql, params=()):
        cursor = self.connection.cursor(cursor_factory=RealDictCursor)
        cursor.execute(sql.replace("?", "%s"), params)
        return cursor


class PostgresRepository(SQLRepository):
    """Own one connection to a separately provisioned private schema, and replace it if lost.

    The clock UPDATE in every authority operation obtains a row lock before
    reading leases. Hold it through commit, including metadata and replay writes.
    That lock already allows one writer at a time, so a pool would add no throughput.
    """

    def __init__(self, dsn: str) -> None:
        if type(dsn) is not str or not dsn:
            raise DelegationError("LEASE_UNVERIFIED")
        self._dsn = dsn
        self._db = _PostgresStatements(None)
        self._lock = RLock()
        self._active = False
        self._closed = False
        with self._transaction():
            pass

    def _open(self):
        connection = psycopg2.connect(
            self._dsn,
            connect_timeout=3,
            # Notice a silently lost server. These have no effect on a Unix socket.
            keepalives_idle=5,
            keepalives_interval=2,
            keepalives_count=2,
            tcp_user_timeout=5000,
        )
        try:
            # Reads after the clock row lock must see the latest commit. A stricter server
            # default would make an emergency stop fail whenever another write is running.
            connection.set_session(isolation_level="READ COMMITTED")
            with connection, connection.cursor() as cursor:
                # A stalled process must not keep every owner's stop waiting on its lock.
                cursor.execute("SET idle_in_transaction_session_timeout = '5s'")
                # Longer than the line above, so a waiting stop outlives a stalled writer.
                cursor.execute("SET statement_timeout = '10s'")
        except psycopg2.Error:
            connection.close()
            raise
        return connection

    def _ready(self) -> None:
        """Reconnect before any command work starts, so nothing is ever replayed here."""
        if self._closed:
            raise DelegationError("LEASE_UNVERIFIED")
        if self._db.connection is not None:
            try:
                self._db.execute("SELECT 1")
                return
            except psycopg2.Error:
                self._db.connection.close()
                self._db.connection = None
        self._db.connection = self._open()

    @staticmethod
    def reference_schema() -> str:
        base = Path(__file__).with_name("schema.sql").read_text(encoding="utf-8")
        authority = Path(__file__).with_name("authority.sql").read_text(encoding="utf-8")
        return base.replace(") STRICT;", ");").replace(" INTEGER", " BIGINT") + "\n" + authority

    @contextmanager
    def _transaction(self, *, write: bool = False):
        try:
            with self._lock:
                if self._active:
                    yield self._db
                    return
                self._ready()
                self._active = True
                try:
                    with self._db.connection:
                        yield self._db
                finally:
                    self._active = False
        except DelegationError:
            raise
        except (psycopg2.OperationalError, psycopg2.InterfaceError):
            raise StorageUnavailable("LEASE_UNVERIFIED") from None
        except (
            psycopg2.Error,
            ValueError,
            TypeError,
            KeyError,
            IndexError,
            AttributeError,
            OverflowError,
        ):
            raise DelegationError("LEASE_UNVERIFIED") from None

    def close(self):
        with self._lock:
            self._closed = True
            if self._db.connection is not None:
                self._db.connection.close()
