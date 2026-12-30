# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Authoritative single-owner lease store for multi-replica Sandbox Edge Gateways (#9744).

Provides an atomic fencing-token (monotonic ``generation``) coordination layer backed by
PostgreSQL (``public.sandbox_owner_leases``, migration 509) when configured, with a
deterministic in-memory fallback for single-node local development and offline tests.
"""

from __future__ import annotations

import asyncio
import datetime
import hashlib
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from threading import RLock
from typing import Any, Literal, Protocol

LeaseState = Literal["claiming", "active", "retiring", "released"]

DEFAULT_LEASE_STORE_POOL_MAX_SIZE = 4
_DNS_LABEL_RE = re.compile(r"^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$")
_POOL_SLUG_CLEAN_RE = re.compile(r"[^a-z0-9-]+")
_OWNER_HASH_LEN = 12
# Reserve 12 chars for "-g" + up to 10 decimal digits of monotonic generation.
_MAX_GEN_SUFFIX_LEN = 12
_MAX_POOL_SLUG_LEN = 63 - 1 - _OWNER_HASH_LEN - _MAX_GEN_SUFFIX_LEN  # 38 chars


class LeaseGenerationFencedError(RuntimeError):
    """Raised when a stale gateway attempts to mutate a superseded owner generation."""

    def __init__(
        self,
        hushh_id: str,
        *,
        expected_generation: int,
        actual_generation: int | None = None,
        detail: str = "",
    ) -> None:
        self.hushh_id = hushh_id
        self.expected_generation = int(expected_generation)
        self.actual_generation = actual_generation
        msg = detail or (
            f"Owner lease generation fenced for {hushh_id}: "
            f"expected={self.expected_generation} actual={actual_generation}"
        )
        super().__init__(msg)


def deterministic_sandbox_claim_prefix(warm_pool_name: str, owner_id: str) -> str:
    """Build the DNS-safe deterministic prefix ``<pool>-<owner_hash>`` for an owner."""
    clean_owner = str(owner_id or "").strip()
    if not clean_owner:
        raise ValueError("owner_id is required for deterministic claim naming")
    owner_hash = hashlib.sha256(clean_owner.encode("utf-8")).hexdigest()[:_OWNER_HASH_LEN]
    raw_pool = str(warm_pool_name or "sandbox").strip().lower()
    pool_slug = _POOL_SLUG_CLEAN_RE.sub("-", raw_pool).strip("-")
    if not pool_slug:
        pool_slug = "sandbox"
    pool_slug = pool_slug[:_MAX_POOL_SLUG_LEN].rstrip("-") or "sandbox"
    return f"{pool_slug}-{owner_hash}"


def deterministic_sandbox_claim_name(
    warm_pool_name: str,
    owner_id: str,
    generation: int,
) -> str:
    """Build deterministic DNS-1123 ``SandboxClaim`` name ``<pool>-<owner_hash>-g<generation>``.

    Kubernetes itself rejects duplicate ``POST`` calls for the same ``(pool, owner, generation)``
    with HTTP 409 Conflict even under concurrent gateway races.
    """
    gen = int(generation)
    if gen < 1:
        raise ValueError(f"generation must be >= 1, got {generation!r}")
    prefix = deterministic_sandbox_claim_prefix(warm_pool_name, owner_id)
    suffix = f"-g{gen}"
    max_prefix = 63 - len(suffix)
    if len(prefix) > max_prefix:
        prefix = prefix[:max_prefix].rstrip("-")
    claim_name = f"{prefix}{suffix}"
    if not _DNS_LABEL_RE.fullmatch(claim_name):
        raise ValueError(f"Deterministic claim name is not a valid DNS label: {claim_name!r}")
    return claim_name


@dataclass(frozen=True)
class StoredOwnerLease:
    """Authoritative row snapshot from ``sandbox_owner_leases``."""

    hushh_id: str
    generation: int
    lease_id: str
    claim_name: str
    sandbox_name: str
    pod_ip: str
    pod_port: int
    pod_key_id: str
    pod_public_key: str
    state: LeaseState
    gateway_instance_id: str
    claimed_at_s: float
    heartbeat_at_s: float
    last_activity_at_s: float
    expires_at_s: float
    idle_timeout_seconds: int
    claim_expires_at_s: float | None = None
    surrogate_expires_at_s: float | None = None
    claim_uid: str | None = None


@dataclass(frozen=True)
class LeaseAcquireResult:
    """Outcome of an atomic single-owner claim/takeover attempt."""

    acquired: bool
    lease: StoredOwnerLease
    superseded: StoredOwnerLease | None = None


class SandboxLeaseStore(Protocol):
    """Port for authoritative multi-replica single-owner sandbox lease coordination."""

    def now_s(self) -> float: ...

    async def get_lease(self, hushh_id: str) -> StoredOwnerLease | None: ...

    async def list_active_leases(
        self, *, now_epoch_s: float | None = None
    ) -> list[StoredOwnerLease]: ...

    async def try_acquire_claim(
        self,
        hushh_id: str,
        *,
        gateway_instance_id: str,
        warm_pool_name: str,
        lease_id: str,
        idle_timeout_seconds: int,
        claiming_ttl_seconds: float,
        now_epoch_s: float | None = None,
    ) -> LeaseAcquireResult: ...

    async def activate_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        gateway_instance_id: str,
        sandbox_name: str,
        pod_ip: str,
        pod_port: int,
        pod_key_id: str,
        pod_public_key: str,
        claim_uid: str | None,
        lease_ttl_seconds: float,
        claim_expires_at_s: float | None,
        surrogate_expires_at_s: float | None,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease: ...

    async def renew_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        lease_ttl_seconds: float,
        keeps_awake: bool = True,
        claim_expires_at_s: float | None = None,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None: ...

    async def verify_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None: ...

    async def begin_retirement(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str | None = None,
        retirement_ttl_seconds: float = 120.0,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None: ...

    async def complete_retirement(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str | None = None,
        now_epoch_s: float | None = None,
    ) -> bool: ...

    async def aclose(self) -> None: ...


class InMemorySandboxLeaseStore:
    """Deterministic in-memory single-owner lease store for local dev & multi-gateway tests.

    Mirrors the exact monotonic generation fencing, atomic takeover, and crash-recovery
    semantics of ``PostgresSandboxLeaseStore`` so multiple ``SandboxEdgeGatewayManager``
    instances sharing one store reproduce multi-replica Cloud Run behavior deterministically.
    """

    def __init__(self, *, clock_s: Callable[[], float] | None = None) -> None:
        self._clock_s = clock_s or time.time
        self._lock = RLock()
        self._rows: dict[str, StoredOwnerLease] = {}

    def now_s(self) -> float:
        return float(self._clock_s())

    async def get_lease(self, hushh_id: str) -> StoredOwnerLease | None:
        clean_id = str(hushh_id or "").strip()
        with self._lock:
            return self._rows.get(clean_id)

    async def list_active_leases(
        self, *, now_epoch_s: float | None = None
    ) -> list[StoredOwnerLease]:
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        with self._lock:
            return [
                row
                for row in self._rows.values()
                if row.state == "active" and row.expires_at_s > now
            ]

    async def try_acquire_claim(
        self,
        hushh_id: str,
        *,
        gateway_instance_id: str,
        warm_pool_name: str,
        lease_id: str,
        idle_timeout_seconds: int,
        claiming_ttl_seconds: float,
        now_epoch_s: float | None = None,
    ) -> LeaseAcquireResult:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        ttl = max(1.0, float(claiming_ttl_seconds))
        idle_s = max(1, int(idle_timeout_seconds))
        with self._lock:
            existing = self._rows.get(clean_id)
            if existing is not None:
                live = existing.state != "released" and existing.expires_at_s > now
                if live:
                    return LeaseAcquireResult(acquired=False, lease=existing)
                next_gen = existing.generation + 1
                superseded = existing if existing.state != "released" else None
            else:
                next_gen = 1
                superseded = None

            claim_name = deterministic_sandbox_claim_name(warm_pool_name, clean_id, next_gen)
            created = StoredOwnerLease(
                hushh_id=clean_id,
                generation=next_gen,
                lease_id=lease_id,
                claim_name=claim_name,
                sandbox_name="",
                pod_ip="",
                pod_port=8080,
                pod_key_id="",
                pod_public_key="",
                state="claiming",
                gateway_instance_id=gateway_instance_id,
                claimed_at_s=now,
                heartbeat_at_s=now,
                last_activity_at_s=now,
                expires_at_s=now + ttl,
                idle_timeout_seconds=idle_s,
                claim_expires_at_s=None,
                surrogate_expires_at_s=None,
                claim_uid=None,
            )
            self._rows[clean_id] = created
            return LeaseAcquireResult(acquired=True, lease=created, superseded=superseded)

    async def activate_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        gateway_instance_id: str,
        sandbox_name: str,
        pod_ip: str,
        pod_port: int,
        pod_key_id: str,
        pod_public_key: str,
        claim_uid: str | None,
        lease_ttl_seconds: float,
        claim_expires_at_s: float | None,
        surrogate_expires_at_s: float | None,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        ttl = max(1.0, float(lease_ttl_seconds))
        with self._lock:
            existing = self._rows.get(clean_id)
            if (
                existing is None
                or existing.generation != generation
                or existing.lease_id != lease_id
                or existing.gateway_instance_id != gateway_instance_id
                or existing.state != "claiming"
            ):
                raise LeaseGenerationFencedError(
                    clean_id,
                    expected_generation=generation,
                    actual_generation=existing.generation if existing is not None else None,
                )
            activated = replace(
                existing,
                sandbox_name=sandbox_name,
                pod_ip=pod_ip,
                pod_port=int(pod_port),
                pod_key_id=pod_key_id,
                pod_public_key=pod_public_key,
                claim_uid=claim_uid,
                state="active",
                heartbeat_at_s=now,
                last_activity_at_s=now,
                expires_at_s=max(existing.expires_at_s, now + ttl),
                claim_expires_at_s=claim_expires_at_s,
                surrogate_expires_at_s=surrogate_expires_at_s,
            )
            self._rows[clean_id] = activated
            return activated

    async def renew_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        lease_ttl_seconds: float,
        keeps_awake: bool = True,
        claim_expires_at_s: float | None = None,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        ttl = max(1.0, float(lease_ttl_seconds))
        with self._lock:
            existing = self._rows.get(clean_id)
            if (
                existing is None
                or existing.generation != generation
                or existing.lease_id != lease_id
                or existing.state != "active"
            ):
                return None
            next_claim_exp = (
                claim_expires_at_s
                if claim_expires_at_s is not None
                else existing.claim_expires_at_s
            )
            renewed = replace(
                existing,
                heartbeat_at_s=now,
                last_activity_at_s=now if keeps_awake else existing.last_activity_at_s,
                expires_at_s=max(existing.expires_at_s, now + ttl),
                claim_expires_at_s=next_claim_exp,
            )
            self._rows[clean_id] = renewed
            return renewed

    async def verify_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        with self._lock:
            existing = self._rows.get(clean_id)
            if (
                existing is None
                or existing.generation != generation
                or existing.lease_id != lease_id
                or existing.state != "active"
                or existing.expires_at_s <= now
            ):
                return None
            return existing

    async def begin_retirement(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str | None = None,
        retirement_ttl_seconds: float = 120.0,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        ttl = max(5.0, float(retirement_ttl_seconds))
        with self._lock:
            existing = self._rows.get(clean_id)
            if (
                existing is None
                or existing.generation != generation
                or (lease_id is not None and existing.lease_id != lease_id)
                or existing.state not in {"claiming", "active", "retiring"}
            ):
                return None
            retiring = replace(
                existing,
                state="retiring",
                heartbeat_at_s=now,
                expires_at_s=max(existing.claimed_at_s, now + ttl),
            )
            self._rows[clean_id] = retiring
            return retiring

    async def complete_retirement(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str | None = None,
        now_epoch_s: float | None = None,
    ) -> bool:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        with self._lock:
            existing = self._rows.get(clean_id)
            if (
                existing is None
                or existing.generation != generation
                or (lease_id is not None and existing.lease_id != lease_id)
            ):
                return False
            if existing.state == "released":
                return True
            self._rows[clean_id] = replace(
                existing,
                state="released",
                heartbeat_at_s=now,
            )
            return True

    async def aclose(self) -> None:
        return None


def _to_utc_dt(epoch_s: float | None) -> datetime.datetime | None:
    if epoch_s is None:
        return None
    return datetime.datetime.fromtimestamp(float(epoch_s), tz=datetime.timezone.utc)


def _from_dt(value: Any) -> float:
    if isinstance(value, datetime.datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=datetime.timezone.utc)
        return float(value.timestamp())
    return float(value)


def _from_optional_dt(value: Any) -> float | None:
    if value is None:
        return None
    return _from_dt(value)


def _row_to_stored_lease(row: Any) -> StoredOwnerLease:
    return StoredOwnerLease(
        hushh_id=str(row["hushh_id"]),
        generation=int(row["generation"]),
        lease_id=str(row["lease_id"]),
        claim_name=str(row["claim_name"]),
        sandbox_name=str(row["sandbox_name"] or ""),
        pod_ip=str(row["pod_ip"] or ""),
        pod_port=int(row["pod_port"] or 8080),
        pod_key_id=str(row["pod_key_id"] or ""),
        pod_public_key=str(row["pod_public_key"] or ""),
        state=row["state"],
        gateway_instance_id=str(row["gateway_instance_id"]),
        claimed_at_s=_from_dt(row["claimed_at"]),
        heartbeat_at_s=_from_dt(row["heartbeat_at"]),
        last_activity_at_s=_from_dt(row["last_activity_at"]),
        expires_at_s=_from_dt(row["expires_at"]),
        idle_timeout_seconds=int(row["idle_timeout_seconds"]),
        claim_expires_at_s=_from_optional_dt(row["claim_expires_at"]),
        surrogate_expires_at_s=_from_optional_dt(row["surrogate_expires_at"]),
        claim_uid=str(row["claim_uid"]) if row["claim_uid"] else None,
    )


_SQL_GET_LEASE = (
    "SELECT hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid "
    "FROM public.sandbox_owner_leases WHERE hushh_id = $1"
)
_SQL_LIST_ACTIVE_LEASES = (
    "SELECT hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid "
    "FROM public.sandbox_owner_leases WHERE state = 'active' AND expires_at > $1"
)
_SQL_LOCK_LEASE_FOR_UPDATE = (
    "SELECT hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid "
    "FROM public.sandbox_owner_leases WHERE hushh_id = $1 FOR UPDATE"
)
_SQL_INSERT_CLAIM_LEASE = (
    "INSERT INTO public.sandbox_owner_leases ("
    "  hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, "
    "  pod_port, pod_key_id, pod_public_key, state, gateway_instance_id, "
    "  claimed_at, heartbeat_at, last_activity_at, expires_at, "
    "  claim_expires_at, surrogate_expires_at, idle_timeout_seconds, "
    "  claim_uid, updated_at"
    ") VALUES ("
    "  $1, 1, $2, $3, '', '', 8080, '', '', 'claiming', $4, "
    "  $5, $5, $5, $6, NULL, NULL, $7, NULL, $5"
    ") ON CONFLICT (hushh_id) DO NOTHING "
    "RETURNING hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid"
)
_SQL_TAKEOVER_CLAIM_LEASE = (
    "UPDATE public.sandbox_owner_leases "
    "SET generation = $2, lease_id = $3, claim_name = $4, "
    "    sandbox_name = '', pod_ip = '', pod_port = 8080, "
    "    pod_key_id = '', pod_public_key = '', state = 'claiming', "
    "    gateway_instance_id = $5, claimed_at = $6, heartbeat_at = $6, "
    "    last_activity_at = $6, expires_at = $7, claim_expires_at = NULL, "
    "    surrogate_expires_at = NULL, idle_timeout_seconds = $8, "
    "    claim_uid = NULL, updated_at = $6 "
    "WHERE hushh_id = $1 AND generation = $9 "
    "RETURNING hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid"
)
_SQL_ACTIVATE_LEASE = (
    "UPDATE public.sandbox_owner_leases "
    "SET state = 'active', sandbox_name = $5, pod_ip = $6, pod_port = $7, "
    "    pod_key_id = $8, pod_public_key = $9, claim_uid = $10, "
    "    heartbeat_at = $11, last_activity_at = $11, "
    "    expires_at = GREATEST(expires_at, $12), "
    "    claim_expires_at = $13, surrogate_expires_at = $14, updated_at = $11 "
    "WHERE hushh_id = $1 AND generation = $2 AND lease_id = $3 "
    "  AND gateway_instance_id = $4 AND state = 'claiming' "
    "RETURNING hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid"
)
_SQL_RENEW_LEASE = (
    "UPDATE public.sandbox_owner_leases "
    "SET heartbeat_at = $4, "
    "    last_activity_at = CASE WHEN $5 THEN $4 ELSE last_activity_at END, "
    "    expires_at = GREATEST(expires_at, $6), "
    "    claim_expires_at = COALESCE($7, claim_expires_at), "
    "    updated_at = $4 "
    "WHERE hushh_id = $1 AND generation = $2 AND lease_id = $3 AND state = 'active' "
    "RETURNING hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid"
)
_SQL_VERIFY_LEASE = (
    "SELECT hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid "
    "FROM public.sandbox_owner_leases "
    "WHERE hushh_id = $1 AND generation = $2 AND lease_id = $3 "
    "  AND state = 'active' AND expires_at > $4"
)
_SQL_BEGIN_RETIREMENT = (
    "UPDATE public.sandbox_owner_leases "
    "SET state = 'retiring', heartbeat_at = $4, "
    "    expires_at = GREATEST(claimed_at, $5), updated_at = $4 "
    "WHERE hushh_id = $1 AND generation = $2 "
    "  AND ($3::text IS NULL OR lease_id = $3) "
    "  AND state IN ('claiming', 'active', 'retiring') "
    "RETURNING hushh_id, generation, lease_id, claim_name, sandbox_name, pod_ip, pod_port, "
    "pod_key_id, pod_public_key, state, gateway_instance_id, claimed_at, heartbeat_at, "
    "last_activity_at, expires_at, claim_expires_at, surrogate_expires_at, "
    "idle_timeout_seconds, claim_uid"
)


class PostgresSandboxLeaseStore:
    """PostgreSQL-backed authoritative single-owner lease store (``public.sandbox_owner_leases``).

    Designed for standalone multi-replica ``sandbox-edge-gateway`` deployments backed by
    ``SANDBOX_LEASE_STORE_DSN`` or an externally injected ``asyncpg`` pool / coordinator client.
    Uses row-level ``SELECT ... FOR UPDATE`` + unique primary key serialization and strict
    monotonic ``generation`` fencing on every state transition.
    """

    def __init__(
        self,
        *,
        dsn: str | None = None,
        pool: Any | None = None,
        min_size: int = 1,
        max_size: int = DEFAULT_LEASE_STORE_POOL_MAX_SIZE,
        connect_timeout_s: float = 5.0,
        command_timeout_s: float = 5.0,
        clock_s: Callable[[], float] | None = None,
    ) -> None:
        clean_dsn = str(dsn or "").strip()
        if pool is None and not clean_dsn:
            raise ValueError("PostgresSandboxLeaseStore requires either dsn or pool")
        self._dsn = clean_dsn or None
        self._pool: Any | None = pool
        self._owns_pool = pool is None
        self._min_size = max(0, int(min_size))
        self._max_size = max(1, min(16, int(max_size)))
        self._connect_timeout_s = max(1.0, float(connect_timeout_s))
        self._command_timeout_s = max(1.0, float(command_timeout_s))
        self._clock_s = clock_s or time.time
        self._pool_lock: asyncio.Lock | None = None
        self._pool_loop: asyncio.AbstractEventLoop | None = None

    def now_s(self) -> float:
        return float(self._clock_s())

    async def _get_pool(self) -> Any:
        if self._pool is not None:
            return self._pool
        loop = asyncio.get_running_loop()
        if self._pool_lock is None or self._pool_loop is not loop:
            self._pool_lock = asyncio.Lock()
            self._pool_loop = loop
        async with self._pool_lock:
            if self._pool is not None:
                return self._pool
            import asyncpg  # noqa: PLC0415

            self._pool = await asyncpg.create_pool(
                dsn=self._dsn,
                min_size=min(self._min_size, self._max_size),
                max_size=self._max_size,
                timeout=self._connect_timeout_s,
                command_timeout=self._command_timeout_s,
            )
            return self._pool

    async def get_lease(self, hushh_id: str) -> StoredOwnerLease | None:
        clean_id = str(hushh_id or "").strip()
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(_SQL_GET_LEASE, clean_id)
        return _row_to_stored_lease(row) if row is not None else None

    async def list_active_leases(
        self, *, now_epoch_s: float | None = None
    ) -> list[StoredOwnerLease]:
        now_dt = _to_utc_dt(self.now_s() if now_epoch_s is None else float(now_epoch_s))
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            rows = await conn.fetch(_SQL_LIST_ACTIVE_LEASES, now_dt)
        return [_row_to_stored_lease(r) for r in rows]

    async def try_acquire_claim(
        self,
        hushh_id: str,
        *,
        gateway_instance_id: str,
        warm_pool_name: str,
        lease_id: str,
        idle_timeout_seconds: int,
        claiming_ttl_seconds: float,
        now_epoch_s: float | None = None,
    ) -> LeaseAcquireResult:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        ttl = max(1.0, float(claiming_ttl_seconds))
        idle_s = max(1, int(idle_timeout_seconds))
        now_dt = _to_utc_dt(now)
        expires_dt = _to_utc_dt(now + ttl)
        pool = await self._get_pool()

        async with pool.acquire() as conn:
            for _ in range(2):
                async with conn.transaction():
                    existing_row = await conn.fetchrow(_SQL_LOCK_LEASE_FOR_UPDATE, clean_id)
                    if existing_row is None:
                        claim_name = deterministic_sandbox_claim_name(warm_pool_name, clean_id, 1)
                        inserted = await conn.fetchrow(
                            _SQL_INSERT_CLAIM_LEASE,
                            clean_id,
                            lease_id,
                            claim_name,
                            gateway_instance_id,
                            now_dt,
                            expires_dt,
                            idle_s,
                        )
                        if inserted is not None:
                            return LeaseAcquireResult(
                                acquired=True,
                                lease=_row_to_stored_lease(inserted),
                                superseded=None,
                            )
                        # Concurrent replica inserted first; retry loop to lock & read it.
                        continue

                    existing = _row_to_stored_lease(existing_row)
                    if existing.state != "released" and existing.expires_at_s > now:
                        return LeaseAcquireResult(acquired=False, lease=existing)

                    next_gen = existing.generation + 1
                    claim_name = deterministic_sandbox_claim_name(
                        warm_pool_name, clean_id, next_gen
                    )
                    updated = await conn.fetchrow(
                        _SQL_TAKEOVER_CLAIM_LEASE,
                        clean_id,
                        next_gen,
                        lease_id,
                        claim_name,
                        gateway_instance_id,
                        now_dt,
                        expires_dt,
                        idle_s,
                        existing.generation,
                    )
                    if updated is None:
                        continue
                    superseded = existing if existing.state != "released" else None
                    return LeaseAcquireResult(
                        acquired=True,
                        lease=_row_to_stored_lease(updated),
                        superseded=superseded,
                    )
        raise RuntimeError(f"Failed to acquire or observe owner lease for {clean_id}")

    async def activate_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        gateway_instance_id: str,
        sandbox_name: str,
        pod_ip: str,
        pod_port: int,
        pod_key_id: str,
        pod_public_key: str,
        claim_uid: str | None,
        lease_ttl_seconds: float,
        claim_expires_at_s: float | None,
        surrogate_expires_at_s: float | None,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        ttl = max(1.0, float(lease_ttl_seconds))
        now_dt = _to_utc_dt(now)
        expires_dt = _to_utc_dt(now + ttl)
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                _SQL_ACTIVATE_LEASE,
                clean_id,
                int(generation),
                lease_id,
                gateway_instance_id,
                sandbox_name,
                pod_ip,
                int(pod_port),
                pod_key_id,
                pod_public_key,
                claim_uid,
                now_dt,
                expires_dt,
                _to_utc_dt(claim_expires_at_s),
                _to_utc_dt(surrogate_expires_at_s),
            )
            if row is None:
                actual = await conn.fetchval(
                    "SELECT generation FROM public.sandbox_owner_leases WHERE hushh_id = $1",
                    clean_id,
                )
                raise LeaseGenerationFencedError(
                    clean_id,
                    expected_generation=generation,
                    actual_generation=int(actual) if actual is not None else None,
                )
        return _row_to_stored_lease(row)

    async def renew_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        lease_ttl_seconds: float,
        keeps_awake: bool = True,
        claim_expires_at_s: float | None = None,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        ttl = max(1.0, float(lease_ttl_seconds))
        now_dt = _to_utc_dt(now)
        expires_dt = _to_utc_dt(now + ttl)
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                _SQL_RENEW_LEASE,
                clean_id,
                int(generation),
                lease_id,
                now_dt,
                bool(keeps_awake),
                expires_dt,
                _to_utc_dt(claim_expires_at_s),
            )
        return _row_to_stored_lease(row) if row is not None else None

    async def verify_lease(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None:
        clean_id = str(hushh_id or "").strip()
        now_dt = _to_utc_dt(self.now_s() if now_epoch_s is None else float(now_epoch_s))
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                _SQL_VERIFY_LEASE,
                clean_id,
                int(generation),
                lease_id,
                now_dt,
            )
        return _row_to_stored_lease(row) if row is not None else None

    async def begin_retirement(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str | None = None,
        retirement_ttl_seconds: float = 120.0,
        now_epoch_s: float | None = None,
    ) -> StoredOwnerLease | None:
        clean_id = str(hushh_id or "").strip()
        now = self.now_s() if now_epoch_s is None else float(now_epoch_s)
        ttl = max(5.0, float(retirement_ttl_seconds))
        now_dt = _to_utc_dt(now)
        expires_dt = _to_utc_dt(now + ttl)
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                _SQL_BEGIN_RETIREMENT,
                clean_id,
                int(generation),
                lease_id,
                now_dt,
                expires_dt,
            )
        return _row_to_stored_lease(row) if row is not None else None

    async def complete_retirement(
        self,
        hushh_id: str,
        *,
        generation: int,
        lease_id: str | None = None,
        now_epoch_s: float | None = None,
    ) -> bool:
        clean_id = str(hushh_id or "").strip()
        now_dt = _to_utc_dt(self.now_s() if now_epoch_s is None else float(now_epoch_s))
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "UPDATE public.sandbox_owner_leases "
                "SET state = 'released', heartbeat_at = $4, updated_at = $4 "
                "WHERE hushh_id = $1 AND generation = $2 "
                "  AND ($3::text IS NULL OR lease_id = $3) "
                "RETURNING generation",
                clean_id,
                int(generation),
                lease_id,
                now_dt,
            )
        return row is not None

    async def aclose(self) -> None:
        if self._owns_pool and self._pool is not None:
            await self._pool.close()
            self._pool = None


def create_sandbox_lease_store_from_env(
    *,
    clock_s: Callable[[], float] | None = None,
    require_shared: bool = False,
) -> SandboxLeaseStore:
    """Instantiate PostgreSQL lease store when ``SANDBOX_LEASE_STORE_DSN`` is set, else in-memory.

    When ``require_shared=True``, fails closed with ``RuntimeError`` instead of falling back
    to process-local in-memory leases.
    """
    dsn = (os.environ.get("SANDBOX_LEASE_STORE_DSN") or "").strip() or (
        os.environ.get("HUSSH_SANDBOX_LEASE_STORE_DSN") or ""
    ).strip()
    if dsn:
        raw_max = (os.environ.get("SANDBOX_LEASE_STORE_POOL_MAX_SIZE") or "").strip()
        try:
            max_size = (
                max(1, min(16, int(raw_max))) if raw_max else DEFAULT_LEASE_STORE_POOL_MAX_SIZE
            )
        except ValueError:
            max_size = DEFAULT_LEASE_STORE_POOL_MAX_SIZE
        return PostgresSandboxLeaseStore(dsn=dsn, max_size=max_size, clock_s=clock_s)
    if require_shared:
        raise RuntimeError(
            "Shared PostgreSQL lease store (SANDBOX_LEASE_STORE_DSN) is required; "
            "refusing process-local in-memory lease fallback."
        )
    return InMemorySandboxLeaseStore(clock_s=clock_s)
