"""Closed metadata for owner-reviewed delegation. Times are integer server UTC seconds."""

import os
import re
from dataclasses import dataclass
from enum import StrEnum
from typing import TypeGuard
from uuid import UUID

DEFAULT_SECONDS = 900
HOUR_SECONDS = 3600
MAX_SECONDS = 86400
MAX_USES = 100
# Undecided requests one person may have waiting with one owner.
MAX_PENDING = 5
# Refused attempts recorded for one approval before it stops answering.
MAX_REFUSALS = 20


def delegation_enabled() -> bool:
    """Opt-in only on a positively identified Dev lane. Never infer Dev from a missing lane."""
    lanes = {
        value.strip().lower()
        for key in ("HUSHH_DEPLOY_ENV", "DEPLOY_ENV", "_DEPLOY_ENV")
        if (value := os.getenv(key, "")).strip()
    }
    environments = {os.getenv(key, "").strip().lower() for key in ("ENVIRONMENT", "APP_ENV")}
    return (
        os.getenv("VAULT_DELEGATION_ENABLED") == "true"
        and lanes == {"dev"}
        and environments <= {"", "dev", "development", "test", "local"}
    )


class DelegationError(ValueError):
    """A bounded code only. Never interpolate the rejected value or provider error."""

    def __init__(self, code: str) -> None:
        self.code = code if type(code) is str and code in _ERRORS else "LEASE_UNVERIFIED"
        super().__init__(self.code)


_ERRORS = frozenset(
    {
        "LEASE_UNVERIFIED",
        "CONNECTION_REQUIRED",
        "INVALID_DURATION",
        "INVALID_SCOPE",
        "DELEGATION_DISABLED",
        "APPROVAL_REQUIRED",
        "SCOPE_MISMATCH",
        "INVALID_TRANSITION",
        "INVALID_AUDIT_RECORD",
        "INVALID_KEY",
        "INVALID_REQUEST",
        "VAULT_LOCKED",
    }
)


class Purpose(StrEnum):
    SIGN_IN = "sign_in"
    FILL_FORM = "fill_form"


class State(StrEnum):
    REQUESTED = "requested"
    APPROVED = "approved"
    DECLINED = "declined"
    REVOKED = "revoked"
    EXPIRED = "expired"


def duration_seconds(value: int = DEFAULT_SECONDS) -> int:
    if type(value) is not int or not 1 <= value <= MAX_SECONDS:
        raise DelegationError("INVALID_DURATION")
    return value


def _valid_id(value: object) -> TypeGuard[UUID]:
    return type(value) is UUID and value.int != 0


def _counter(value: object) -> bool:
    return type(value) is int and 0 <= value <= 2**53 - 1


def _canonical_origin(value: str) -> bool:
    # Exact DNS origin only. No credentials, ports, subpaths, wildcards or numeric hosts.
    if type(value) is not str or not value.startswith("https://") or len(value) > 261:
        return False
    labels = value[8:].split(".")
    return (
        len(labels) >= 2
        and re.fullmatch("[a-z]{2,63}", labels[-1]) is not None
        and all(re.fullmatch("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part) for part in labels)
    )


@dataclass(frozen=True, slots=True, repr=False)
class Scope:
    owner_id: UUID
    requester_id: UUID
    connection_id: UUID
    credential_id: UUID
    purpose: Purpose
    origin: str
    max_uses: int = 1

    def __post_init__(self) -> None:
        if (
            not all(
                _valid_id(uid) for uid in (self.owner_id, self.requester_id, self.connection_id)
            )
            or self.owner_id == self.requester_id
        ):
            raise DelegationError("CONNECTION_REQUIRED")
        if (
            not _valid_id(self.credential_id)
            or type(self.purpose) is not Purpose
            or not _canonical_origin(self.origin)
            or type(self.max_uses) is not int
            or not 1 <= self.max_uses <= MAX_USES
        ):
            raise DelegationError("INVALID_SCOPE")


@dataclass(frozen=True, slots=True, repr=False)
class Connection:
    """A trusted graph lookup by exact IDs. Display names never resolve a recipient."""

    owner_id: UUID
    requester_id: UUID
    connection_id: UUID
    verified: bool
    connected: bool

    def matches(self, scope: Scope) -> bool:
        return (
            type(scope) is Scope
            and self.verified is True
            and self.connected is True
            and all(
                _valid_id(uid) for uid in (self.owner_id, self.requester_id, self.connection_id)
            )
            and self.owner_id == scope.owner_id
            and self.requester_id == scope.requester_id
            and self.connection_id == scope.connection_id
        )


@dataclass(frozen=True, slots=True, repr=False)
class Lease:
    request_id: UUID
    scope: Scope
    requested_at: int
    revocation_epoch: int
    state: State = State.REQUESTED
    lease_id: UUID | None = None
    issued_at: int | None = None
    expires_at: int | None = None
    used_count: int = 0
    used_at: int | None = None

    def __post_init__(self) -> None:
        if (
            not _valid_id(self.request_id)
            or type(self.scope) is not Scope
            or type(self.state) is not State
            or not all(
                _counter(n) for n in (self.requested_at, self.revocation_epoch, self.used_count)
            )
        ):
            raise DelegationError("LEASE_UNVERIFIED")
        if self.state in (State.REQUESTED, State.DECLINED):
            if self.used_count or any(
                v is not None
                for v in (self.lease_id, self.issued_at, self.expires_at, self.used_at)
            ):
                raise DelegationError("LEASE_UNVERIFIED")
            return
        if (
            self.lease_id is None
            or not _valid_id(self.lease_id)
            or self.issued_at is None
            or not _counter(self.issued_at)
            or self.expires_at is None
            or not _counter(self.expires_at)
            or self.issued_at < self.requested_at
            or not 1 <= self.expires_at - self.issued_at <= MAX_SECONDS
            or self.used_count > self.scope.max_uses
            or (self.used_count > 0) != (self.used_at is not None)
            or (
                self.used_at is not None
                and (
                    not _counter(self.used_at)
                    or not self.issued_at <= self.used_at < self.expires_at
                )
            )
        ):
            raise DelegationError("LEASE_UNVERIFIED")
