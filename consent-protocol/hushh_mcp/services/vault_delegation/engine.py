"""Lease state machine with an in-memory default for trusted adapters. No credential or transport I/O.

Actor IDs, owner gestures, unlock and broker custody must come from authenticated
adapters. Lease snapshots are internal. Only the random lease ID goes to the broker.
The durable adapter overrides storage operations, never transition rules.
"""

from __future__ import annotations

import hmac
import json
import time
from collections.abc import Callable
from dataclasses import asdict, replace
from threading import Lock
from typing import NoReturn
from uuid import UUID, uuid4

from .audit import AuditLog, AuditRecord
from .contracts import (
    DEFAULT_SECONDS,
    MAX_PENDING,
    MAX_REFUSALS,
    MAX_SECONDS,
    Connection,
    DelegationError,
    Lease,
    Scope,
    State,
    _valid_id,
    delegation_enabled,
    duration_seconds,
)


def _server_clock() -> int:
    return int(time.time())


def _ignore(_: Lease) -> None:
    pass


class _Refusal(DelegationError):
    """A completed security decision. Commit its audit even though access was denied."""


class DelegationEngine:
    def __init__(
        self,
        *,
        signing_key: bytes,
        audit_key: bytes,
        connection: Callable[[UUID, UUID], Connection | None],
        credential_origin: Callable[[UUID, UUID], str | None],
        clock: Callable[[], int] = _server_clock,
    ) -> None:
        if (
            type(signing_key) is not bytes
            or type(audit_key) is not bytes
            or min(len(signing_key), len(audit_key)) < 32
            or hmac.compare_digest(signing_key, audit_key)
        ):
            raise DelegationError("LEASE_UNVERIFIED")
        self._key = signing_key
        self._audit = AuditLog(audit_key)
        self._connection = connection
        # Trusted lookup of (owner, credential) to the exact site saved with it.
        self._credential_origin = credential_origin
        self._clock = clock
        self._last_time = 0
        self._lock = Lock()
        self._requests: dict[UUID, tuple[Lease, bytes]] = {}
        self._handles: dict[UUID, UUID] = {}
        self._epochs: dict[UUID, int] = {}
        self._revoked_at: dict[tuple[UUID, int], int] = {}
        self._consumed: set[tuple[UUID, UUID]] = set()
        self._refusals: dict[UUID, int] = {}

    def _atomic(self):
        return self._lock

    def _lookup(self, request_id: UUID) -> tuple[Lease, bytes] | None:
        return self._requests.get(request_id)

    def _find_request(self, lease_id: UUID):
        return self._handles.get(lease_id)

    def _stopped(self, owner_id: UUID, epoch: int):
        return self._revoked_at.get((owner_id, epoch))

    def _store(self, lease: Lease, seal: bytes) -> None:
        self._requests[lease.request_id] = (lease, seal)
        if lease.lease_id is not None:
            self._handles[lease.lease_id] = lease.request_id

    def _bump(self, owner_id: UUID, epoch: int, now: int) -> None:
        self._revoked_at[owner_id, epoch] = now
        self._epochs[owner_id] = epoch + 1

    def _mark_use(self, lease: Lease, operation_id: UUID | None, now: int) -> None:
        if operation_id is not None:
            if not _valid_id(lease.lease_id) or not _valid_id(operation_id):
                self._refuse(lease, now)
            pair = (lease.lease_id, operation_id)
            if pair in self._consumed:
                self._refuse(lease, now)
            self._consumed.add(pair)

    def _refused(self, subject: UUID) -> int:
        return self._refusals.get(subject, 0)

    def _mark_refusal(self, subject: UUID) -> None:
        self._refusals[subject] = self._refused(subject) + 1

    def _owner_requests(self, owner_id: UUID):
        return [
            key for key, (lease, _) in self._requests.items() if lease.scope.owner_id == owner_id
        ]

    def _now(self) -> int:
        if not delegation_enabled():
            raise DelegationError("DELEGATION_DISABLED")
        return self._tick()

    def _stop_time(self) -> int:
        """Stopping access must work with the feature off or the clock broken."""
        try:
            return self._tick()
        except DelegationError:
            return self._last_time

    def _tick(self) -> int:
        try:
            now = self._clock()
        except Exception:
            raise DelegationError("LEASE_UNVERIFIED") from None
        if type(now) is not int or not 0 < now <= 2**53 - 1 or now < self._last_time:
            raise DelegationError("LEASE_UNVERIFIED")
        self._last_time = now
        return now

    def _epoch(self, owner_id: UUID) -> int:
        if not _valid_id(owner_id):
            raise DelegationError("LEASE_UNVERIFIED")
        if owner_id not in self._epochs:
            # Missing revocation state must never resurrect a prior lease.
            if self._audit.head(owner_id).count:
                raise DelegationError("LEASE_UNVERIFIED")
            self._epochs[owner_id] = 0
        epoch = self._epochs[owner_id]
        if type(epoch) is not int or epoch < 0 or (owner_id, epoch) in self._revoked_at:
            raise DelegationError("LEASE_UNVERIFIED")
        return epoch

    def _connected(self, scope: Scope) -> bool:
        try:
            peer = self._connection(scope.owner_id, scope.requester_id)
            return type(peer) is Connection and peer.matches(scope) is True
        except Exception:
            return False

    def _bound(self, scope: Scope) -> bool:
        """The requester proposes a site. Only the owner's saved record decides it."""
        try:
            saved = self._credential_origin(scope.owner_id, scope.credential_id)
            return type(saved) is str and saved == scope.origin
        except Exception:
            return False

    def _waiting(self, scope: Scope, now: int) -> int:
        epoch = self._epoch(scope.owner_id)
        waiting = 0
        for request_id in self._owner_requests(scope.owner_id):
            row = self._lookup(request_id)
            if row is None:
                raise DelegationError("LEASE_UNVERIFIED")
            lease = row[0]
            waiting += (
                lease.state is State.REQUESTED
                and lease.scope.requester_id == scope.requester_id
                and lease.revocation_epoch == epoch
                and now - lease.requested_at < MAX_SECONDS
            )
        return waiting

    @staticmethod
    def _snapshot(lease: Lease) -> str:
        return json.dumps(asdict(lease), sort_keys=True, separators=(",", ":"), default=str)

    def _seal(self, lease: Lease) -> bytes:
        payload = self._snapshot(lease)
        return hmac.digest(self._key, b"vault_credential_lease_v1\0" + payload.encode(), "sha256")

    def _commit(self, event: str, lease: Lease, now: int) -> Lease:
        seal = self._seal(lease)
        self._audit.append(event, lease, at=now)
        self._store(lease, seal)
        return lease

    def _refuse(self, lease: Lease, now: int, code: str = "LEASE_UNVERIFIED") -> NoReturn:
        # The first refusals are evidence. Endless repeats would only bury it.
        subject = lease.lease_id or lease.request_id
        if self._refused(subject) < MAX_REFUSALS:
            self._mark_refusal(subject)
            self._audit.append("refused", lease, at=now)
        raise _Refusal(code)

    def _read(self, request_id: UUID, now: int) -> Lease:
        if not _valid_id(request_id):
            raise DelegationError("LEASE_UNVERIFIED")
        row = self._lookup(request_id)
        if row is None:
            raise DelegationError("LEASE_UNVERIFIED")
        lease, seal = row
        if (
            type(seal) is not bytes
            or lease.request_id != request_id
            or not hmac.compare_digest(seal, self._seal(lease))
        ):
            raise DelegationError("LEASE_UNVERIFIED")
        epoch = self._epoch(lease.scope.owner_id)
        if epoch < lease.revocation_epoch:
            raise DelegationError("LEASE_UNVERIFIED")
        if lease.state is State.APPROVED:
            if lease.expires_at is None:
                raise DelegationError("LEASE_UNVERIFIED")
            # Materialize the first terminal event even when nobody inspected
            # the lease between hard expiry and a subsequent emergency stop.
            if epoch != lease.revocation_epoch:
                stopped = self._stopped(lease.scope.owner_id, lease.revocation_epoch)
                if type(stopped) is not int or stopped > now:
                    raise DelegationError("LEASE_UNVERIFIED")
                if stopped < lease.expires_at:
                    return self._commit("revoked", replace(lease, state=State.REVOKED), now)
            if now >= lease.expires_at:
                return self._commit("expired", replace(lease, state=State.EXPIRED), now)
        return lease

    def _by_handle(self, lease_id: UUID, now: int) -> Lease:
        if not _valid_id(lease_id):
            raise DelegationError("LEASE_UNVERIFIED")
        request_id = self._find_request(lease_id)
        if request_id is None:
            raise DelegationError("LEASE_UNVERIFIED")
        lease = self._read(request_id, now)
        if lease.lease_id != lease_id:
            raise DelegationError("LEASE_UNVERIFIED")
        return lease

    def request(
        self,
        *,
        requester_id: UUID,
        request_id: UUID,
        scope: Scope,
        record: Callable[[Lease], None] = _ignore,
    ) -> Lease:
        """`record` saves request metadata with the lease. If it fails, nothing is granted."""
        with self._atomic():
            self._now()
        # Lookups run unlocked, so a slow one can never hold up an emergency stop.
        if (
            type(scope) is not Scope
            or not _valid_id(requester_id)
            or requester_id != scope.requester_id
            or requester_id == scope.owner_id
            or not self._connected(scope)
        ):
            raise DelegationError("CONNECTION_REQUIRED")
        if not _valid_id(request_id) or not self._bound(scope):
            raise DelegationError("LEASE_UNVERIFIED")
        with self._atomic():
            now = self._now()
            if self._lookup(request_id) is not None:
                prior = self._read(request_id, now)
                if prior.scope != scope:
                    raise DelegationError("LEASE_UNVERIFIED")
                record(prior)
                return prior
            if self._waiting(scope, now) >= MAX_PENDING:
                raise DelegationError("INVALID_REQUEST")
            lease = Lease(request_id, scope, now, self._epoch(scope.owner_id))
            record(lease)
            return self._commit("requested", lease, now)

    def _review(self, owner_id: UUID, reviewed: Lease, now: int) -> Lease:
        if (
            not _valid_id(owner_id)
            or type(reviewed) is not Lease
            or reviewed.scope.owner_id != owner_id
        ):
            raise DelegationError("LEASE_UNVERIFIED")
        current = self._read(reviewed.request_id, now)
        expected = Lease(
            current.request_id, current.scope, current.requested_at, current.revocation_epoch
        )
        if reviewed != expected:
            raise DelegationError("LEASE_UNVERIFIED")
        return current

    def approve(
        self,
        *,
        owner_id: UUID,
        reviewed: Lease,
        unlocked: bool,
        confirmed: bool,
        duration: int = DEFAULT_SECONDS,
        record: Callable[[Lease], None] = _ignore,
    ) -> Lease:
        with self._atomic():
            now = self._now()
            lease = self._review(owner_id, reviewed, now)
            ttl = duration_seconds(duration)
            if unlocked is not True or confirmed is not True:
                self._refuse(lease, now)
        connected = self._connected(lease.scope)
        bound = connected and self._bound(lease.scope)
        with self._atomic():
            now = self._now()
            lease = self._review(owner_id, reviewed, now)
            if not connected:
                self._refuse(lease, now, "CONNECTION_REQUIRED")
            if not bound:
                self._refuse(lease, now)
            if self._epoch(owner_id) != lease.revocation_epoch:
                self._refuse(lease, now)
            if (
                lease.state is State.APPROVED
                and lease.issued_at is not None
                and lease.expires_at == lease.issued_at + ttl
            ):
                record(lease)
                return lease
            if lease.state is not State.REQUESTED or now - lease.requested_at >= MAX_SECONDS:
                self._refuse(lease, now)
            handle = uuid4()
            approved = replace(
                lease, state=State.APPROVED, lease_id=handle, issued_at=now, expires_at=now + ttl
            )
            record(approved)
            self._commit("approved", approved, now)
            return approved

    def decline(
        self,
        *,
        owner_id: UUID,
        reviewed: Lease,
        record: Callable[[Lease], None] = _ignore,
    ) -> Lease:
        with self._atomic():
            now = self._now()
            lease = self._review(owner_id, reviewed, now)
            if lease.state is State.DECLINED:
                record(lease)
                return lease
            if lease.state is not State.REQUESTED:
                self._refuse(lease, now)
            declined = replace(lease, state=State.DECLINED)
            record(declined)
            return self._commit("declined", declined, now)

    def consume(
        self,
        *,
        requester_id: UUID,
        lease_id: UUID,
        scope: Scope,
        custody_verified: bool,
        operation_id: UUID | None = None,
    ) -> Lease:
        """Commit one authorization. Replaying an operation cannot authorize a second fill."""
        with self._atomic():
            now = self._now()
            lease = self._by_handle(lease_id, now)
            if not _valid_id(requester_id) or requester_id != lease.scope.requester_id:
                raise DelegationError("LEASE_UNVERIFIED")
            if self._refused(lease_id) >= MAX_REFUSALS:
                # Too many refused attempts. The owner can approve a new request.
                raise DelegationError("LEASE_UNVERIFIED")
            if custody_verified is not True or lease.state is not State.APPROVED:
                self._refuse(lease, now)
            if type(scope) is not Scope or scope != lease.scope:
                self._refuse(lease, now, "SCOPE_MISMATCH")
        trusted = self._connected(lease.scope) and self._bound(lease.scope)
        with self._atomic():
            # Recheck expiry, revocation and use count after the unlocked lookups.
            now = self._now()
            lease = self._by_handle(lease_id, now)
            if not trusted or self._epoch(lease.scope.owner_id) != lease.revocation_epoch:
                self._refuse(lease, now)
            if lease.state is not State.APPROVED or lease.used_count >= lease.scope.max_uses:
                self._refuse(lease, now)
            self._mark_use(lease, operation_id, now)
            used = replace(lease, used_count=lease.used_count + 1, used_at=now)
            self._commit("consumed", used, now)
            return used

    def revoke(self, *, owner_id: UUID, lease_id: UUID) -> Lease:
        with self._atomic():
            now = self._stop_time()
            lease = self._by_handle(lease_id, now)
            if not _valid_id(owner_id) or owner_id != lease.scope.owner_id:
                raise DelegationError("LEASE_UNVERIFIED")
            if lease.state is not State.APPROVED:
                return lease  # Already revoked or expired.
            return self._commit("revoked", replace(lease, state=State.REVOKED), now)

    def revoke_all(self, *, owner_id: UUID) -> int:
        with self._atomic():
            now = self._stop_time()
            epoch = self._epoch(owner_id)
            self._audit.revoke_all(owner_id=owner_id, epoch=epoch + 1, at=now)
            self._bump(owner_id, epoch, now)
            return epoch + 1

    def get(self, *, owner_id: UUID, request_id: UUID) -> Lease:
        with self._atomic():
            now = self._now()
            if not _valid_id(owner_id):
                raise DelegationError("LEASE_UNVERIFIED")
            lease = self._read(request_id, now)
            if lease.scope.owner_id != owner_id:
                raise DelegationError("LEASE_UNVERIFIED")
            return lease

    def history(self, *, owner_id: UUID) -> tuple[AuditRecord, ...]:
        with self._atomic():
            now = self._now()
            if not _valid_id(owner_id):
                raise DelegationError("LEASE_UNVERIFIED")
            for request_id in self._owner_requests(owner_id):
                self._read(request_id, now)
            return self._audit.history(owner_id)
