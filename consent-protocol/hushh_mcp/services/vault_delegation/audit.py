"""Owner-local metadata history. The engine serializes writes under its lock.

The trusted head is separate from exported rows. A future durable store must
protect it independently against rollback, and never accept a caller's head.
"""

from __future__ import annotations

import hmac
import json
from dataclasses import dataclass, replace
from uuid import UUID

from .contracts import DelegationError, Lease, Purpose, Scope, _counter, _valid_id

_EVENTS = frozenset(
    {"requested", "approved", "declined", "revoked", "expired", "consumed", "refused"}
)
_REVOKE_ALL = "emergency_revoked_all"


def public_request_payload(request_id: UUID) -> dict[str, str]:
    """The entire chat and notification projection, even after approval."""
    if not _valid_id(request_id):
        raise DelegationError("INVALID_REQUEST")
    return {"request_id": str(request_id)}


@dataclass(frozen=True, slots=True, repr=False)
class AuditHead:
    owner_id: UUID
    count: int
    tag: bytes


@dataclass(frozen=True, slots=True, repr=False)
class AuditRecord:
    event: str
    owner_id: UUID
    at: int
    revocation_epoch: int
    request_id: UUID | None = None
    requester_id: UUID | None = None
    credential_id: UUID | None = None
    purpose: Purpose | None = None
    expires_at: int | None = None
    used_at: int | None = None
    used_count: int = 0
    tag: bytes = b""

    @classmethod
    def from_body(cls, payload: str, tag: str) -> AuditRecord:
        event, owner, at, epoch, request, requester, credential, purpose, expires, used, count = (
            json.loads(payload)
        )
        record = cls(
            event,
            UUID(owner),
            at,
            epoch,
            UUID(request) if request else None,
            UUID(requester) if requester else None,
            UUID(credential) if credential else None,
            Purpose(purpose) if purpose else None,
            expires,
            used,
            count,
            bytes.fromhex(tag),
        )
        if record.body() != payload.encode():
            raise DelegationError("INVALID_AUDIT_RECORD")
        return record

    def body(self) -> bytes:
        # No generic serializer or str() fallback for objects from the caller.
        ids = (self.request_id, self.requester_id, self.credential_id)
        if (
            not _valid_id(self.owner_id)
            or type(self.event) is not str
            or any(not _counter(n) for n in (self.at, self.revocation_epoch, self.used_count))
            or any(n is not None and not _counter(n) for n in (self.expires_at, self.used_at))
        ):
            raise DelegationError("INVALID_AUDIT_RECORD")
        if self.event == _REVOKE_ALL:
            if (
                any(v is not None for v in (*ids, self.purpose, self.expires_at, self.used_at))
                or self.used_count
            ):
                raise DelegationError("INVALID_AUDIT_RECORD")
        elif (
            self.event not in _EVENTS
            or type(self.purpose) is not Purpose
            or any(not _valid_id(v) for v in ids)
        ):
            raise DelegationError("INVALID_AUDIT_RECORD")
        return json.dumps(
            [
                self.event,
                self.owner_id.hex,
                self.at,
                self.revocation_epoch,
                *(v.hex if v else None for v in ids),
                self.purpose,
                self.expires_at,
                self.used_at,
                self.used_count,
            ],
            separators=(",", ":"),
        ).encode()


class AuditLog:
    def __init__(self, key: bytes):
        if type(key) is not bytes or len(key) < 32:
            raise DelegationError("INVALID_KEY")
        self._key = key
        self._rows: dict[UUID, list[AuditRecord]] = {}
        self._heads: dict[UUID, AuditHead] = {}

    def _start(self, owner_id: UUID) -> bytes:
        if not _valid_id(owner_id):
            raise DelegationError("INVALID_AUDIT_RECORD")
        return hmac.digest(self._key, b"vault-delegation-audit-v1\0" + owner_id.bytes, "sha256")

    def head(self, owner_id: UUID) -> AuditHead:
        start = self._start(owner_id)
        return self._heads.get(owner_id, AuditHead(owner_id, 0, start))

    def append(self, event: str, lease: Lease, *, at: int) -> None:
        if (
            type(lease) is not Lease
            or type(lease.scope) is not Scope
            or type(event) is not str
            or event not in _EVENTS
        ):
            raise DelegationError("INVALID_AUDIT_RECORD")
        scope = lease.scope
        self._append(
            AuditRecord(
                event=event,
                owner_id=scope.owner_id,
                at=at,
                revocation_epoch=lease.revocation_epoch,
                request_id=lease.request_id,
                requester_id=scope.requester_id,
                credential_id=scope.credential_id,
                purpose=scope.purpose,
                expires_at=lease.expires_at,
                used_at=lease.used_at,
                used_count=lease.used_count,
            )
        )

    def revoke_all(self, *, owner_id: UUID, epoch: int, at: int) -> None:
        self._append(AuditRecord(_REVOKE_ALL, owner_id, at, epoch))

    def _append(self, record: AuditRecord) -> None:
        head = self.head(record.owner_id)
        tag = hmac.digest(self._key, head.tag + record.body(), "sha256")
        rows = self._rows.setdefault(record.owner_id, [])
        if len(rows) != head.count or (rows and rows[-1].tag != head.tag):
            raise DelegationError("INVALID_AUDIT_RECORD")
        rows.append(replace(record, tag=tag))
        self._heads[record.owner_id] = AuditHead(record.owner_id, head.count + 1, tag)

    def history(self, owner_id: UUID) -> tuple[AuditRecord, ...]:
        head = self.head(owner_id)
        rows = tuple(self._rows.get(owner_id, ()))
        if not self.verify(rows, head):
            raise DelegationError("INVALID_AUDIT_RECORD")
        return rows

    def verify(self, rows: tuple[AuditRecord, ...], trusted_head: AuditHead) -> bool:
        if (
            type(trusted_head) is not AuditHead
            or type(trusted_head.tag) is not bytes
            or type(trusted_head.count) is not int
            or type(rows) is not tuple
            or len(rows) != trusted_head.count
        ):
            return False
        try:
            previous = self._start(trusted_head.owner_id)
            for row in rows:
                if type(row) is not AuditRecord or type(row.tag) is not bytes:
                    return False
                previous = hmac.digest(self._key, previous + row.body(), "sha256")
                if row.owner_id != trusted_head.owner_id or not hmac.compare_digest(
                    previous, row.tag
                ):
                    return False
            return hmac.compare_digest(previous, trusted_head.tag)
        except DelegationError:
            return False
