# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Production scale tests for multi-replica Sandbox Edge Gateway (#9744).

Covers:
1. Authoritative single-owner leases (migration 509 contract, PostgresSandboxLeaseStore SQL
   semantics, multi-replica race coalescing across 3+ gateways, monotonic generation fencing
   on activation/routing/renewal/teardown, and crash-recovery hydration).
2. Deterministic DNS-1123 Kubernetes SandboxClaim naming (`<pool>-<owner_hash>-g<gen>`) and
   duplicate-claim 409 rejection without deleting the winner's claim.
3. Non-blocking pooled async K8s client (`httpx.AsyncClient` + `asyncio.sleep`) surviving 120
   simultaneous cold wakes on a 2-thread executor without threadpool starvation.
4. Decoupled SandboxClaim safety TTL (1800s floor even when idle_timeout_s=300s) and
   independent active-stream / voice / scheduled renewal without evicting in-flight work.
5. Calm high-load UX contract (`503 ONE_HIGH_DEMAND`, `retry_after_seconds`, `queue_hint`,
   plain reassuring copy, interactive headroom preservation, zero slot leaks).
6. Dynamic Kubernetes EndpointSlice/Endpoints Sentinel membership discovery and fail-closed
   lease retirement broadcast across 2, 3, and 6 HPA-scaled Sentinel replicas.
"""

from __future__ import annotations

import asyncio
import base64
import concurrent.futures
import json
import logging
import re
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from hushh_mcp.services import sandbox_timing
from hushh_mcp.services.agent_sandbox import (
    DEFAULT_CLAIM_SAFETY_TTL_S,
    MIN_CLAIM_SAFETY_TTL_S,
    ONE_HIGH_DEMAND_CODE,
    ActiveOwnerLease,
    InMemorySandboxClaimClient,
    InMemorySandboxLeaseStore,
    LeaseGenerationFencedError,
    LiveK8sSandboxClaimClient,
    PostgresSandboxLeaseStore,
    SandboxClaimAlreadyExistsError,
    SandboxEdgeGatewayManager,
    SentinelControlClient,
    SentinelProxyRuntime,
    create_edge_gateway_from_env,
    create_sandbox_edge_gateway_app,
    create_sandbox_lease_store_from_env,
    derive_owner_pod_identity,
    deterministic_sandbox_claim_name,
)
from hushh_mcp.services.agent_sandbox.edge_gateway_app import (
    SANDBOX_CALLER_UNAUTHORIZED,
    SANDBOX_OWNER_MISMATCH,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
MIGRATION_509 = (
    REPO_ROOT / "consent-protocol" / "db" / "migrations" / "parked" / "990_sandbox_owner_leases.sql"
)
_DNS_LABEL_RE = re.compile(r"^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$")


def _auth_header(owner: str) -> dict[str, str]:
    claims = {
        "sid": f"pss_{owner}",
        "hushh_id": owner,
        "user_id": f"uid_{owner}",
        "subject_id": "tdv_1",
        "role": "app",
        "scopes": ["pkm.read"],
        "version": 1,
        "epoch": 1,
        "iat": int(time.time()),
        "exp": int(time.time()) + 3600,
    }
    body = (
        base64.urlsafe_b64encode(
            json.dumps(claims, sort_keys=True, separators=(",", ":")).encode("utf-8")
        )
        .decode("ascii")
        .rstrip("=")
    )
    mac = base64.urlsafe_b64encode(b"\xaa" * 32).decode("ascii").rstrip("=")
    return {"Authorization": f"Bearer pst1.{body}.{mac}"}


def _install_fast_activation(
    monkeypatch: pytest.MonkeyPatch,
    master_seed: bytes,
    *,
    delay_s: float = 0.0,
    on_activate: Any | None = None,
) -> None:
    orig_post = httpx.AsyncClient.post
    orig_get = httpx.AsyncClient.get

    async def _post(self: httpx.AsyncClient, url: Any, *args: Any, **kwargs: Any):
        if "/internal/v1/activate-lease" not in str(url):
            return await orig_post(self, url, *args, **kwargs)
        payload = kwargs.get("json") or {}
        if delay_s > 0:
            await asyncio.sleep(delay_s)
        owner = payload["hushh_id"]
        if callable(on_activate):
            await on_activate(owner, payload)
        _, pub_b64, kid = derive_owner_pod_identity(master_seed, owner)
        return httpx.Response(
            200,
            json={
                "status": "activating",
                "hushh_id": owner,
                "lease_id": payload["lease_id"],
                "podKeyId": kid,
                "publicKey": pub_b64,
            },
        )

    async def _get(self: httpx.AsyncClient, url: Any, *args: Any, **kwargs: Any):
        if str(url).endswith("/health") and "/u/" not in str(url):
            return httpx.Response(200, json={"status": "healthy"})
        return await orig_get(self, url, *args, **kwargs)

    monkeypatch.setattr(httpx.AsyncClient, "post", _post)
    monkeypatch.setattr(httpx.AsyncClient, "get", _get)


# ---------------------------------------------------------------------------
# 1. Migration 509 contract & PostgresSandboxLeaseStore SQL semantics
# ---------------------------------------------------------------------------


def test_migration_509_defines_authoritative_owner_leases_and_fencing_trigger() -> None:
    assert MIGRATION_509.is_file()
    sql = MIGRATION_509.read_text(encoding="utf-8")
    assert "SPDX-License-Identifier: Apache-2.0" in sql
    assert "CREATE TABLE IF NOT EXISTS public.sandbox_owner_leases" in sql
    for required_col in (
        "hushh_id TEXT PRIMARY KEY",
        "generation BIGINT NOT NULL",
        "lease_id TEXT NOT NULL",
        "claim_name TEXT NOT NULL",
        "pod_ip TEXT NOT NULL",
        "state TEXT NOT NULL",
        "gateway_instance_id TEXT NOT NULL",
        "claimed_at TIMESTAMPTZ NOT NULL",
        "heartbeat_at TIMESTAMPTZ NOT NULL",
        "expires_at TIMESTAMPTZ NOT NULL",
        "idle_timeout_seconds INTEGER NOT NULL",
    ):
        assert required_col in sql, f"Missing column contract: {required_col}"
    assert "CREATE UNIQUE INDEX IF NOT EXISTS idx_sandbox_owner_leases_live_claim_name" in sql
    assert "CREATE OR REPLACE FUNCTION public.guard_sandbox_owner_lease_generation()" in sql
    assert "BEFORE UPDATE ON public.sandbox_owner_leases" in sql
    assert "ALTER TABLE public.sandbox_owner_leases ENABLE ROW LEVEL SECURITY;" in sql


class _FakeAsyncPgPool:
    """In-memory PostgreSQL row emulator validating PostgresSandboxLeaseStore SQL & parameters."""

    def __init__(self) -> None:
        self.rows: dict[str, dict[str, Any]] = {}
        self.queries: list[str] = []
        self.closed = False
        self._lock = asyncio.Lock()

    @asynccontextmanager
    async def acquire(self):
        yield _FakeAsyncPgConn(self)

    async def close(self) -> None:
        self.closed = True


class _FakeAsyncPgConn:
    def __init__(self, pool: _FakeAsyncPgPool) -> None:
        self._pool = pool

    @asynccontextmanager
    async def transaction(self):
        async with self._pool._lock:
            yield

    async def fetchval(self, query: str, *args: Any) -> Any:
        self._pool.queries.append(query)
        row = self._pool.rows.get(str(args[0]))
        return row["generation"] if row is not None else None

    async def fetch(self, query: str, *args: Any) -> list[dict[str, Any]]:
        self._pool.queries.append(query)
        assert "WHERE state = 'active' AND expires_at > $1" in query
        now_dt = args[0]
        return [
            dict(r)
            for r in self._pool.rows.values()
            if r["state"] == "active" and r["expires_at"] > now_dt
        ]

    async def fetchrow(self, query: str, *args: Any) -> dict[str, Any] | None:
        self._pool.queries.append(query)
        if query.startswith("SELECT "):
            owner = str(args[0])
            row = self._pool.rows.get(owner)
            if row is None:
                return None
            if "AND generation = $2 AND lease_id = $3" in query:
                if (
                    row["generation"] == args[1]
                    and row["lease_id"] == args[2]
                    and row["state"] == "active"
                    and row["expires_at"] > args[3]
                ):
                    return dict(row)
                return None
            return dict(row)

        if query.startswith("INSERT INTO public.sandbox_owner_leases"):
            owner, lease_id, claim_name, gw_id, now_dt, expires_dt, idle_s = args
            if owner in self._pool.rows:
                return None
            row = {
                "hushh_id": owner,
                "generation": 1,
                "lease_id": lease_id,
                "claim_name": claim_name,
                "sandbox_name": "",
                "pod_ip": "",
                "pod_port": 8080,
                "pod_key_id": "",
                "pod_public_key": "",
                "state": "claiming",
                "gateway_instance_id": gw_id,
                "claimed_at": now_dt,
                "heartbeat_at": now_dt,
                "last_activity_at": now_dt,
                "expires_at": expires_dt,
                "claim_expires_at": None,
                "surrogate_expires_at": None,
                "idle_timeout_seconds": idle_s,
                "claim_uid": None,
            }
            self._pool.rows[owner] = row
            return dict(row)

        if "SET generation = $2, lease_id = $3, claim_name = $4" in query:
            owner, next_gen, lease_id, claim_name, gw_id, now_dt, expires_dt, idle_s, old_gen = args
            row = self._pool.rows.get(owner)
            if row is None or row["generation"] != old_gen:
                return None
            assert next_gen > old_gen
            row.update(
                generation=next_gen,
                lease_id=lease_id,
                claim_name=claim_name,
                sandbox_name="",
                pod_ip="",
                pod_port=8080,
                pod_key_id="",
                pod_public_key="",
                state="claiming",
                gateway_instance_id=gw_id,
                claimed_at=now_dt,
                heartbeat_at=now_dt,
                last_activity_at=now_dt,
                expires_at=expires_dt,
                claim_expires_at=None,
                surrogate_expires_at=None,
                idle_timeout_seconds=idle_s,
                claim_uid=None,
            )
            return dict(row)

        if "SET state = 'active'" in query:
            (
                owner,
                gen,
                lease_id,
                gw_id,
                sbx,
                pod_ip,
                pod_port,
                kid,
                pub,
                claim_uid,
                now_dt,
                expires_dt,
                claim_exp_dt,
                surr_exp_dt,
            ) = args
            row = self._pool.rows.get(owner)
            if (
                row is None
                or row["generation"] != gen
                or row["lease_id"] != lease_id
                or row["gateway_instance_id"] != gw_id
                or row["state"] != "claiming"
            ):
                return None
            row.update(
                state="active",
                sandbox_name=sbx,
                pod_ip=pod_ip,
                pod_port=pod_port,
                pod_key_id=kid,
                pod_public_key=pub,
                claim_uid=claim_uid,
                heartbeat_at=now_dt,
                last_activity_at=now_dt,
                expires_at=max(row["expires_at"], expires_dt),
                claim_expires_at=claim_exp_dt,
                surrogate_expires_at=surr_exp_dt,
            )
            return dict(row)

        if "SET heartbeat_at = $4" in query and "last_activity_at = CASE" in query:
            owner, gen, lease_id, now_dt, keeps_awake, expires_dt, claim_exp_dt = args
            row = self._pool.rows.get(owner)
            if (
                row is None
                or row["generation"] != gen
                or row["lease_id"] != lease_id
                or row["state"] != "active"
            ):
                return None
            row["heartbeat_at"] = now_dt
            if keeps_awake:
                row["last_activity_at"] = now_dt
            row["expires_at"] = max(row["expires_at"], expires_dt)
            if claim_exp_dt is not None:
                row["claim_expires_at"] = claim_exp_dt
            return dict(row)

        if "SET state = 'retiring'" in query:
            owner, gen, lease_id, now_dt, expires_dt = args
            row = self._pool.rows.get(owner)
            if (
                row is None
                or row["generation"] != gen
                or (lease_id is not None and row["lease_id"] != lease_id)
                or row["state"] not in {"claiming", "active", "retiring"}
            ):
                return None
            row["state"] = "retiring"
            row["heartbeat_at"] = now_dt
            row["expires_at"] = max(row["claimed_at"], expires_dt)
            return dict(row)

        if "SET state = 'released'" in query:
            owner, gen, lease_id, now_dt = args
            row = self._pool.rows.get(owner)
            if (
                row is None
                or row["generation"] != gen
                or (lease_id is not None and row["lease_id"] != lease_id)
            ):
                return None
            row["state"] = "released"
            row["heartbeat_at"] = now_dt
            return {"generation": row["generation"]}

        raise AssertionError(f"Unexpected SQL in test fake: {query}")


async def test_postgres_lease_store_atomic_lifecycle_fencing_and_env_factory(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = [1_700_000_000.0]
    fake_pool = _FakeAsyncPgPool()
    store = PostgresSandboxLeaseStore(pool=fake_pool, clock_s=lambda: now[0])

    # 1. Gateway A acquires generation 1 atomically.
    acq1 = await store.try_acquire_claim(
        "owner_pg_1",
        gateway_instance_id="gw-a",
        warm_pool_name="hussh-one-warm-pool",
        lease_id="lease_1",
        idle_timeout_seconds=300,
        claiming_ttl_seconds=60.0,
    )
    assert acq1.acquired is True
    assert acq1.lease.generation == 1
    assert acq1.lease.claim_name == deterministic_sandbox_claim_name(
        "hussh-one-warm-pool", "owner_pg_1", 1
    )

    # 2. Concurrent Gateway B observes claiming row and does NOT overwrite generation 1.
    acq_peer = await store.try_acquire_claim(
        "owner_pg_1",
        gateway_instance_id="gw-b",
        warm_pool_name="hussh-one-warm-pool",
        lease_id="lease_2",
        idle_timeout_seconds=300,
        claiming_ttl_seconds=60.0,
    )
    assert acq_peer.acquired is False
    assert acq_peer.lease.generation == 1
    assert acq_peer.lease.gateway_instance_id == "gw-a"

    # 3. Gateway A activates generation 1; verify & list_active_leases succeed.
    active = await store.activate_lease(
        "owner_pg_1",
        generation=1,
        lease_id="lease_1",
        gateway_instance_id="gw-a",
        sandbox_name="sbx-1",
        pod_ip="10.31.0.10",
        pod_port=8080,
        pod_key_id="podk_1",
        pod_public_key="pub_1",
        claim_uid="uid-1",
        lease_ttl_seconds=1800.0,
        claim_expires_at_s=now[0] + 1800.0,
        surrogate_expires_at_s=now[0] + 14400.0,
    )
    assert active.state == "active"
    assert await store.verify_lease("owner_pg_1", generation=1, lease_id="lease_1") is not None
    assert len(await store.list_active_leases()) == 1

    # 4. Renew extends heartbeat and expires_at while verifying generation.
    now[0] += 120.0
    renewed = await store.renew_lease(
        "owner_pg_1",
        generation=1,
        lease_id="lease_1",
        lease_ttl_seconds=1800.0,
        keeps_awake=True,
        claim_expires_at_s=now[0] + 1800.0,
    )
    assert renewed is not None
    assert renewed.claim_expires_at_s == pytest.approx(now[0] + 1800.0)

    # 5. Expire lease -> Gateway B atomically takes over with generation 2!
    now[0] += 5000.0
    acq2 = await store.try_acquire_claim(
        "owner_pg_1",
        gateway_instance_id="gw-b",
        warm_pool_name="hussh-one-warm-pool",
        lease_id="lease_2",
        idle_timeout_seconds=300,
        claiming_ttl_seconds=60.0,
    )
    assert acq2.acquired is True
    assert acq2.lease.generation == 2
    assert acq2.superseded is not None and acq2.superseded.lease_id == "lease_1"
    assert acq2.lease.claim_name.endswith("-g2")

    # 6. Stale Gateway A (generation 1) is fenced on activate, renew, verify, and retirement!
    with pytest.raises(LeaseGenerationFencedError) as fenced:
        await store.activate_lease(
            "owner_pg_1",
            generation=1,
            lease_id="lease_1",
            gateway_instance_id="gw-a",
            sandbox_name="sbx-stale",
            pod_ip="10.31.0.99",
            pod_port=8080,
            pod_key_id="podk_1",
            pod_public_key="pub_1",
            claim_uid="uid-1",
            lease_ttl_seconds=1800.0,
            claim_expires_at_s=now[0] + 1800.0,
            surrogate_expires_at_s=None,
        )
    assert fenced.value.expected_generation == 1
    assert fenced.value.actual_generation == 2
    assert (
        await store.renew_lease(
            "owner_pg_1", generation=1, lease_id="lease_1", lease_ttl_seconds=60
        )
        is None
    )
    assert await store.verify_lease("owner_pg_1", generation=1, lease_id="lease_1") is None
    assert await store.begin_retirement("owner_pg_1", generation=1, lease_id="lease_1") is None
    assert await store.complete_retirement("owner_pg_1", generation=1, lease_id="lease_1") is False

    # External pool is never closed by store.aclose().
    await store.aclose()
    assert fake_pool.closed is False

    # Env factory selects Postgres when SANDBOX_LEASE_STORE_DSN is set, InMemory otherwise.
    monkeypatch.delenv("SANDBOX_LEASE_STORE_DSN", raising=False)
    monkeypatch.delenv("HUSSH_SANDBOX_LEASE_STORE_DSN", raising=False)
    assert isinstance(create_sandbox_lease_store_from_env(), InMemorySandboxLeaseStore)
    monkeypatch.setenv("SANDBOX_LEASE_STORE_DSN", "postgresql://u:p@127.0.0.1:5432/postgres")
    monkeypatch.setenv("SANDBOX_LEASE_STORE_POOL_MAX_SIZE", "6")
    pg_store = create_sandbox_lease_store_from_env()
    assert isinstance(pg_store, PostgresSandboxLeaseStore)
    assert pg_store._max_size == 6


# ---------------------------------------------------------------------------
# 2. Deterministic SandboxClaim Naming & Duplicate-Claim 409 Rejection
# ---------------------------------------------------------------------------


def test_deterministic_claim_naming_is_dns_safe_owner_hashed_and_monotonic() -> None:
    long_pool = "hussh-one-super-long-production-warm-pool-name-exceeding-normal-length"
    name_g1 = deterministic_sandbox_claim_name(long_pool, "ha1_Owner_Upper_99", 1)
    name_g1_repeat = deterministic_sandbox_claim_name(long_pool, "ha1_Owner_Upper_99", 1)
    name_g2 = deterministic_sandbox_claim_name(long_pool, "ha1_Owner_Upper_99", 2)
    name_other = deterministic_sandbox_claim_name(long_pool, "ha1_other_owner", 1)

    assert name_g1 == name_g1_repeat
    assert name_g1 != name_g2
    assert name_g1 != name_other
    for candidate in (name_g1, name_g2, name_other):
        assert len(candidate) <= 63
        assert _DNS_LABEL_RE.fullmatch(candidate)
        assert "owner_upper" not in candidate.lower()
    assert name_g1.endswith("-g1")
    assert name_g2.endswith("-g2")


async def test_duplicate_claim_409_rejected_in_memory_and_live_k8s_without_deleting_winner() -> (
    None
):
    claim_name = deterministic_sandbox_claim_name("hussh-one-warm-pool", "alice", 1)

    # 1. InMemorySandboxClaimClient enforces 409 duplicate claim rejection.
    mem = InMemorySandboxClaimClient()
    first = await mem.acreate_and_wait_claim(claim_name=claim_name, billing_space_id="alice")
    with pytest.raises(SandboxClaimAlreadyExistsError) as dup_mem:
        await mem.acreate_and_wait_claim(claim_name=claim_name, billing_space_id="alice")
    assert dup_mem.value.status_code == 409
    assert mem.active_claims[claim_name] is first
    assert mem.deleted_claims == []

    # 2. LiveK8sSandboxClaimClient rejects 409 WITHOUT issuing DELETE for the winner's claim.
    seen_methods: list[tuple[str, str]] = []
    created_names: set[str] = set()

    def _k8s_handler(request: httpx.Request) -> httpx.Response:
        seen_methods.append((request.method, request.url.path))
        if request.method == "POST":
            body = json.loads(request.content.decode("utf-8"))
            cname = body["metadata"]["name"]
            if cname in created_names:
                return httpx.Response(409, json={"reason": "AlreadyExists"})
            created_names.add(cname)
            return httpx.Response(
                201,
                json={
                    "metadata": {"name": cname, "uid": "uid-winner"},
                    "status": {
                        "sandbox": {"name": "sbx-winner", "podIPs": ["10.40.0.5"]},
                        "conditions": [{"type": "Ready", "status": "True"}],
                    },
                },
            )
        return httpx.Response(404, json={})

    k8s = LiveK8sSandboxClaimClient(
        api_server="https://k8s.example.invalid",
        bearer_token=secrets.token_hex(8),
        on_demand_scale_pool=False,
        async_transport=httpx.MockTransport(_k8s_handler),
    )
    try:
        ep = await k8s.acreate_and_wait_claim(claim_name=claim_name, billing_space_id="alice")
        assert ep.sandbox_name == "sbx-winner"
        with pytest.raises(SandboxClaimAlreadyExistsError):
            await k8s.acreate_and_wait_claim(claim_name=claim_name, billing_space_id="alice")
        assert all(method != "DELETE" for method, _ in seen_methods)
    finally:
        await k8s.aclose()


# ---------------------------------------------------------------------------
# 3. Multi-Replica Gateway Races, Fencing & Crash-Recovery Hydration
# ---------------------------------------------------------------------------


async def test_three_gateway_replicas_coalesce_single_owner_without_duplicate_claims(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed = b"M" * 32
    now = [1_700_000_000.0]
    shared_store = InMemorySandboxLeaseStore(clock_s=lambda: now[0])
    shared_claims = InMemorySandboxClaimClient(forced_sandbox_sequence=["sbx-shared-1", "sbx-dup"])
    _install_fast_activation(monkeypatch, seed, delay_s=0.06)

    gateways = [
        SandboxEdgeGatewayManager(
            claim_client=shared_claims,
            master_seed=seed,
            lease_store=shared_store,
            gateway_instance_id=f"gw-replica-{idx}",
            clock_s=lambda: now[0],
            idle_timeout_s=300.0,
            peer_claim_poll_interval_s=0.01,
        )
        for idx in range(1, 4)
    ]

    leases = await asyncio.gather(*(gw.ensure_owner_lease("owner_multi") for gw in gateways))
    assert len(shared_claims.active_claims) == 1
    expected_claim = deterministic_sandbox_claim_name("hussh-one-warm-pool", "owner_multi", 1)
    assert expected_claim in shared_claims.active_claims
    assert {lease.lease_id for lease in leases} == {leases[0].lease_id}
    assert {lease.pod_ip for lease in leases} == {leases[0].pod_ip}
    assert {lease.generation for lease in leases} == {1}
    assert {lease.sandbox_name for lease in leases} == {"sbx-shared-1"}

    # Peer activity on replica 2 protects against premature idle reaping on replica 1.
    now[0] += 250.0
    await gateways[1].ensure_owner_lease("owner_multi")
    now[0] += 100.0  # Replica 1's local last_activity is 350s old (>300s), but store is 100s old!
    assert await gateways[0].reap_idle_leases() == []
    assert len(shared_claims.active_claims) == 1

    for gw in gateways:
        await gw.aclose()


async def test_multi_gateway_generation_fencing_on_stale_activation_and_teardown(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed = b"F" * 32
    now = [1_700_000_000.0]
    shared_store = InMemorySandboxLeaseStore(clock_s=lambda: now[0])
    shared_claims = InMemorySandboxClaimClient(forced_sandbox_sequence=["sbx-gen1", "sbx-gen2"])

    gen1_paused = asyncio.Event()
    release_gen1 = asyncio.Event()
    activated_count = 0

    async def _on_activate(_owner: str, payload: dict[str, Any]) -> None:
        nonlocal activated_count
        activated_count += 1
        if payload["sandbox_name"] == "sbx-gen1":
            gen1_paused.set()
            await release_gen1.wait()

    _install_fast_activation(monkeypatch, seed, on_activate=_on_activate)

    gw_a = SandboxEdgeGatewayManager(
        claim_client=shared_claims,
        master_seed=seed,
        lease_store=shared_store,
        gateway_instance_id="gw-stale",
        clock_s=lambda: now[0],
        claiming_lease_ttl_s=30.0,
    )
    gw_b = SandboxEdgeGatewayManager(
        claim_client=shared_claims,
        master_seed=seed,
        lease_store=shared_store,
        gateway_instance_id="gw-winner",
        clock_s=lambda: now[0],
        claiming_lease_ttl_s=30.0,
    )

    # Gateway A claims generation 1 and stalls mid-activation beyond claiming_lease_ttl_s.
    task_a = asyncio.create_task(gw_a.ensure_owner_lease("owner_fence"))
    await asyncio.wait_for(gen1_paused.wait(), timeout=2.0)

    now[0] += 45.0
    # Gateway B atomically takes over with generation 2 and activates sbx-gen2.
    lease_b = await gw_b.ensure_owner_lease("owner_fence")
    assert lease_b.generation == 2
    assert lease_b.sandbox_name == "sbx-gen2"
    assert lease_b.claim_name.endswith("-g2")

    # Release stale Gateway A: its activation is fenced, it cleans up ONLY g1, and returns g2!
    release_gen1.set()
    lease_a = await asyncio.wait_for(task_a, timeout=2.0)
    assert lease_a.generation == 2
    assert lease_a.lease_id == lease_b.lease_id
    assert lease_a.sandbox_name == "sbx-gen2"
    assert lease_b.claim_name in shared_claims.active_claims
    g1_claim = deterministic_sandbox_claim_name("hussh-one-warm-pool", "owner_fence", 1)
    assert g1_claim in shared_claims.deleted_claims

    # Stale invalidation/reap referencing old generation 1 cannot touch generation 2.
    await gw_a.invalidate_lease("owner_fence", expected_generation=1)
    assert lease_b.claim_name in shared_claims.active_claims
    stored = await shared_store.get_lease("owner_fence")
    assert stored is not None and stored.state == "active" and stored.generation == 2

    await gw_a.aclose()
    await gw_b.aclose()


async def test_gateway_crash_recovery_hydrates_active_leases_without_duplicating_pods(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed = b"R" * 32
    now = [1_700_000_000.0]
    shared_store = InMemorySandboxLeaseStore(clock_s=lambda: now[0])
    shared_claims = InMemorySandboxClaimClient(forced_sandbox_sequence=["sbx-survive-1"])
    _install_fast_activation(monkeypatch, seed)

    # Gateway 1 wakes owner_crash_rec and then dies completely (process memory lost).
    gw1 = SandboxEdgeGatewayManager(
        claim_client=shared_claims,
        master_seed=seed,
        lease_store=shared_store,
        gateway_instance_id="gw-before-crash",
        clock_s=lambda: now[0],
    )
    lease1 = await gw1.ensure_owner_lease("owner_crash_rec")
    assert lease1.generation == 1
    assert len(shared_claims.active_claims) == 1

    # Gateway 2 boots cold (empty _leases) and runs lifespan startup hydration.
    gw2 = SandboxEdgeGatewayManager(
        claim_client=shared_claims,
        master_seed=seed,
        lease_store=shared_store,
        gateway_instance_id="gw-after-restart",
        clock_s=lambda: now[0],
    )
    app2 = create_sandbox_edge_gateway_app(gw2, enable_reaper=False)
    async with app2.router.lifespan_context(app2):
        hydrated = gw2.get_lease("owner_crash_rec")
        assert hydrated is not None
        assert hydrated.lease_id == lease1.lease_id
        assert hydrated.pod_ip == lease1.pod_ip
        assert hydrated.generation == 1
        assert hydrated.sandbox_name == "sbx-survive-1"
        assert len(shared_claims.active_claims) == 1

        # A third cold replica without startup hydration also picks up on-demand (including background read).
        gw3 = SandboxEdgeGatewayManager(
            claim_client=shared_claims,
            master_seed=seed,
            lease_store=shared_store,
            gateway_instance_id="gw-ondemand",
            clock_s=lambda: now[0],
        )
        bg_lease = await gw3.resolve_running_lease("owner_crash_rec")
        assert bg_lease is not None
        assert bg_lease.lease_id == lease1.lease_id
        assert bg_lease.pod_ip == lease1.pod_ip
        assert len(shared_claims.active_claims) == 1
        await gw3.aclose()


# ---------------------------------------------------------------------------
# 4. Async Pooled K8s Client: 120 Simultaneous Cold Wakes on 2-Thread Executor
# ---------------------------------------------------------------------------


async def test_120_simultaneous_async_cold_wakes_never_starve_threadpool() -> None:
    """Prove 120 concurrent K8s SandboxClaim wakes complete asynchronously with zero threadpool wall."""
    polls: dict[str, int] = {}

    async def _k8s_async_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path.endswith("/sandboxclaims"):
            body = json.loads(request.content.decode("utf-8"))
            cname = body["metadata"]["name"]
            polls[cname] = 0
            return httpx.Response(
                201,
                json={
                    "metadata": {"name": cname, "uid": f"uid-{cname}"},
                    "status": {"sandbox": {"name": f"sbx-{cname}"}, "conditions": []},
                },
            )
        if request.method == "GET" and "/sandboxclaims/" in request.url.path:
            cname = request.url.path.rsplit("/", 1)[-1]
            polls[cname] = polls.get(cname, 0) + 1
            if polls[cname] < 2:
                return httpx.Response(
                    200,
                    json={
                        "metadata": {"name": cname, "uid": f"uid-{cname}"},
                        "status": {"sandbox": {"name": f"sbx-{cname}"}, "conditions": []},
                    },
                )
            idx = int(cname.rsplit("-g", 1)[-1]) % 200 + 10
            return httpx.Response(
                200,
                json={
                    "metadata": {"name": cname, "uid": f"uid-{cname}"},
                    "status": {
                        "sandbox": {"name": f"sbx-{cname}", "podIPs": [f"10.50.0.{idx}"]},
                        "conditions": [{"type": "Ready", "status": "True"}],
                    },
                },
            )
        return httpx.Response(404, json={})

    k8s = LiveK8sSandboxClaimClient(
        api_server="https://k8s.scale.invalid",
        bearer_token=secrets.token_hex(8),
        poll_interval_s=0.05,
        on_demand_scale_pool=False,
        async_transport=httpx.MockTransport(_k8s_async_handler),
    )
    loop = asyncio.get_running_loop()
    tiny_pool = concurrent.futures.ThreadPoolExecutor(max_workers=2)
    previous_executor = getattr(loop, "_default_executor", None)
    loop.set_default_executor(tiny_pool)
    try:
        t0 = time.monotonic()
        endpoints = await asyncio.gather(
            *(
                k8s.acreate_and_wait_claim(
                    claim_name=deterministic_sandbox_claim_name(
                        "hussh-one-warm-pool", f"owner_{i}", 1
                    ),
                    billing_space_id=f"owner_{i}",
                    idle_shutdown_seconds=1800,
                    timeout_s=10.0,
                )
                for i in range(120)
            )
        )
        elapsed = time.monotonic() - t0
        assert len(endpoints) == 120
        assert len({ep.claim_name for ep in endpoints}) == 120
        assert all(ep.ready and ep.pod_ip.startswith("10.50.0.") for ep in endpoints)
        # If this had used a 2-thread blocking sleep(0.05) x 2 polls = 0.1s per claim,
        # 120 claims would take >= 6.0s; pooled async finishes in well under 2.0s.
        assert elapsed < 2.5
    finally:
        if previous_executor is not None:
            loop.set_default_executor(previous_executor)
        else:
            loop._default_executor = None  # type: ignore[attr-defined]
        tiny_pool.shutdown(wait=True)
        await k8s.aclose()


# ---------------------------------------------------------------------------
# 5. Decoupled SandboxClaim Safety TTL & Independent Active-Stream Renewal
# ---------------------------------------------------------------------------


async def test_claim_safety_ttl_decoupled_from_idle_timeout_and_renews_active_streams(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed = b"T" * 32
    now = [1_700_000_000.0]
    store = InMemorySandboxLeaseStore(clock_s=lambda: now[0])
    claims = InMemorySandboxClaimClient(forced_sandbox_sequence=["sbx-long-stream"])
    _install_fast_activation(monkeypatch, seed)

    # Setting idle_timeout_s=300 MUST keep safety TTL >= 1200s (default 1800s > 1000s Edge timeout)!
    manager = SandboxEdgeGatewayManager(
        claim_client=claims,
        master_seed=seed,
        lease_store=store,
        idle_timeout_s=300.0,
        clock_s=lambda: now[0],
    )
    assert manager.claim_safety_ttl_s == DEFAULT_CLAIM_SAFETY_TTL_S
    assert manager._claim_shutdown_seconds() == 1800
    assert manager._claim_shutdown_seconds() >= MIN_CLAIM_SAFETY_TTL_S > 1000

    lease = await manager.ensure_owner_lease("owner_stream")
    initial_claim_exp = lease.claim_expires_at_s
    assert initial_claim_exp == pytest.approx(now[0] + 1800.0)

    # Simulate an active SSE stream / Voice WebSocket running for 1400 seconds (> 1000s, > 300s idle).
    lease.active_http_count = 1
    now[0] += 1300.0  # 500s remaining (within renewal margin of 600s) and > 300s idle timeout.

    # Idle reaper MUST NOT evict the active stream.
    assert await manager.reap_idle_leases() == []
    assert lease.claim_name in claims.active_claims

    # Independent renewal extends BOTH K8s SandboxClaim shutdownTime AND authoritative store lease.
    renewed = await manager.renew_active_leases()
    assert renewed == ["owner_stream"]
    assert lease.claim_expires_at_s > initial_claim_exp
    assert any(cname == lease.claim_name and ttl == 1800 for cname, ttl in claims.extended_claims)
    stored = await store.get_lease("owner_stream")
    assert stored is not None and stored.claim_expires_at_s is not None
    assert stored.claim_expires_at_s > now[0] + 1700.0

    # Even if claim extension momentarily fails while stream/voice is active, ensure_owner_lease
    # MUST NOT evict the active pod out from under the running stream.
    monkeypatch.setattr(claims, "aextend_claim_shutdown", AsyncMock(return_value=False))
    now[0] = lease.claim_expires_at_s - 5.0
    still_same = await manager.ensure_owner_lease("owner_stream")
    assert still_same is lease
    assert lease.claim_name in claims.active_claims

    # Once in-flight work finishes and idle_timeout_s elapses, reaper retires cleanly.
    lease.active_http_count = 0
    lease.last_activity_s = now[0] - 400.0
    now[0] += 400.0
    assert await manager.reap_idle_leases() == ["owner_stream"]
    assert lease.claim_name in claims.deleted_claims
    await manager.aclose()


# ---------------------------------------------------------------------------
# 6. Calm High-Load UX Contract (503 ONE_HIGH_DEMAND)
# ---------------------------------------------------------------------------


async def test_calm_high_demand_503_contract_interactive_priority_and_auth_precedence(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    manager = SandboxEdgeGatewayManager(
        claim_client=InMemorySandboxClaimClient(),
        master_seed=b"H" * 32,
        allowed_app_origins="https://one.hussh.si",
        max_concurrent_requests=4,
        gateway_reserved_interactive_slots=1,
    )
    for owner in ("alice", "bob", "carol", "dave", "erin"):
        manager._leases[owner] = ActiveOwnerLease(
            owner,
            f"lease_{owner}",
            f"claim_{owner}",
            f"sbx_{owner}",
            "127.0.0.1",
            8080,
            "k",
            "p",
            0,
        )

    hold = asyncio.Event()
    entered = 0
    three_in = asyncio.Event()

    async def _slow_send(request: httpx.Request, **_kwargs: Any) -> httpx.Response:
        nonlocal entered
        entered += 1
        if entered >= 3:
            three_in.set()
        await hold.wait()
        return httpx.Response(200, json={"ok": True}, request=request)

    monkeypatch.setattr(manager._get_proxy_http_client(), "send", _slow_send)
    app = create_sandbox_edge_gateway_app(manager, enable_reaper=False)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://edge.test"
    ) as client:
        # Hold 3 interactive slots (4 total ceiling, 1 reserved for interactive -> background cap = 3).
        inflight = [
            asyncio.create_task(
                client.post(
                    f"/u/{owner}/api/one/pod/agent-chat",
                    headers=_auth_header(owner),
                    content=b"{}",
                )
            )
            for owner in ("alice", "bob", "carol")
        ]
        await asyncio.wait_for(three_in.wait(), timeout=2.0)

        # Background read is shed calmly BEFORE taking the last interactive reserved slot.
        bg_shed = await client.get(
            "/u/dave/api/one/pod/live/readiness",
            headers={**_auth_header("dave"), "Origin": "https://one.hussh.si"},
        )
        assert bg_shed.status_code == 503
        assert bg_shed.headers["x-hussh-pod-state"] == "waking"
        assert int(bg_shed.headers["retry-after"]) >= 1
        assert bg_shed.headers["access-control-allow-origin"] == "https://one.hussh.si"
        bg_body = bg_shed.json()
        assert bg_body["code"] == ONE_HIGH_DEMAND_CODE
        assert bg_body["retry_after_seconds"] == int(bg_shed.headers["retry-after"])
        assert bg_body["queue_hint"]["retryable"] is True
        assert "Traceback" not in bg_body["message"]
        assert "\u2014" not in bg_body["message"] and "\u2013" not in bg_body["message"]

        # Interactive chat still gets the 4th (reserved) slot.
        fourth = asyncio.create_task(
            client.post(
                "/u/dave/api/one/pod/agent-chat", headers=_auth_header("dave"), content=b"{}"
            )
        )
        for _ in range(50):
            if manager.global_inflight() == 4:
                break
            await asyncio.sleep(0.01)
        assert manager.global_inflight() == 4

        # Unauthenticated and cross-owner callers STILL fail 401/403 before high-demand shedding.
        unauth = await client.post("/u/erin/api/one/pod/agent-chat", content=b"{}")
        assert unauth.status_code == 401
        assert unauth.json()["detail"]["code"] == SANDBOX_CALLER_UNAUTHORIZED
        cross = await client.post(
            "/u/erin/api/one/pod/agent-chat", headers=_auth_header("alice"), content=b"{}"
        )
        assert cross.status_code == 403
        assert cross.json()["detail"]["code"] == SANDBOX_OWNER_MISMATCH

        # 5th legitimate interactive request gets calm 503 ONE_HIGH_DEMAND.
        full_resp = await client.post(
            "/u/erin/api/one/pod/agent-chat",
            headers={**_auth_header("erin"), "Origin": "https://one.hussh.si"},
            content=b"{}",
        )
        assert full_resp.status_code == 503
        full_body = full_resp.json()
        assert full_body["code"] == ONE_HIGH_DEMAND_CODE
        assert full_body["queue_hint"]["active_requests"] == 4
        assert full_body["queue_hint"]["capacity"] == 4

        hold.set()
        results = await asyncio.gather(*inflight, fourth)
        assert {r.status_code for r in results} == {200}

    assert manager.global_inflight() == 0
    assert any("reason=gateway_high_demand" in r.getMessage() for r in caplog.records)
    await manager.aclose()


async def test_wake_saturation_returns_calm_high_demand_and_releases_store_claim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed = b"W" * 32
    store = InMemorySandboxLeaseStore()
    claims = InMemorySandboxClaimClient()
    wake_started = asyncio.Event()
    wake_release = asyncio.Event()

    async def _on_activate(_owner: str, _payload: dict[str, Any]) -> None:
        wake_started.set()
        await wake_release.wait()

    _install_fast_activation(monkeypatch, seed, on_activate=_on_activate)

    manager = SandboxEdgeGatewayManager(
        claim_client=claims,
        master_seed=seed,
        lease_store=store,
        max_concurrent_requests=10,
        max_concurrent_wakes=1,
    )
    app = create_sandbox_edge_gateway_app(manager, enable_reaper=False)

    async def _ok_send(request: httpx.Request, **_kwargs: Any) -> httpx.Response:
        return httpx.Response(200, json={"ok": True}, request=request)

    monkeypatch.setattr(manager._get_proxy_http_client(), "send", _ok_send)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://edge.test"
    ) as client:
        first_wake = asyncio.create_task(
            client.post(
                "/u/alice/api/one/pod/agent-chat", headers=_auth_header("alice"), content=b"{}"
            )
        )
        await asyncio.wait_for(wake_started.wait(), timeout=2.0)

        # Second simultaneous cold wake hits max_concurrent_wakes=1 -> calm 503 ONE_HIGH_DEMAND.
        second_wake = await client.post(
            "/u/bob/api/one/pod/agent-chat", headers=_auth_header("bob"), content=b"{}"
        )
        assert second_wake.status_code == 503
        body = second_wake.json()
        assert body["code"] == ONE_HIGH_DEMAND_CODE
        assert body["queue_hint"]["state"] == "warming_capacity"
        assert body["queue_hint"]["retryable"] is True

        # Bob's store row must be cleanly released (not left dangling in 'claiming').
        bob_row = await store.get_lease("bob")
        assert bob_row is not None and bob_row.state == "released"

        wake_release.set()
        assert (await first_wake).status_code == 200

    assert manager.global_wakes_inflight() == 0
    assert manager.global_inflight() == 0
    await manager.aclose()


# ---------------------------------------------------------------------------
# 7. Dynamic Sentinel HPA Discovery & Fail-Closed Retirement (2, 3, 6 Replicas)
# ---------------------------------------------------------------------------


async def test_k8s_sentinel_endpointslice_and_endpoints_discovery() -> None:
    def _slice_handler(request: httpx.Request) -> httpx.Response:
        if "/endpointslices" in request.url.path:
            return httpx.Response(
                200,
                json={
                    "items": [
                        {
                            "ports": [
                                {"name": "proxy", "port": 3128},
                                {"name": "control", "port": 8081},
                            ],
                            "endpoints": [
                                {
                                    "addresses": ["10.48.1.11"],
                                    "conditions": {"ready": True, "serving": True},
                                },
                                {
                                    "addresses": ["10.48.1.12"],
                                    "conditions": {
                                        "ready": False,
                                        "serving": True,
                                        "terminating": True,
                                    },
                                },
                                {
                                    "addresses": ["10.48.1.13"],
                                    "conditions": {
                                        "ready": False,
                                        "serving": False,
                                        "terminating": False,
                                    },
                                },
                                {"addresses": ["10.48.1.10"], "conditions": {"ready": True}},
                            ],
                        }
                    ]
                },
            )
        return httpx.Response(404, json={})

    k8s_slice = LiveK8sSandboxClaimClient(
        api_server="https://k8s.example.invalid",
        bearer_token=secrets.token_hex(8),
        async_transport=httpx.MockTransport(_slice_handler),
    )
    try:
        urls = await k8s_slice.alist_sentinel_control_urls()
        assert urls == [
            "http://10.48.1.10:8081",
            "http://10.48.1.11:8081",
            "http://10.48.1.12:8081",
        ]
    finally:
        await k8s_slice.aclose()

    # Fallback to legacy v1 Endpoints when EndpointSlices returns 404.
    def _endpoints_handler(request: httpx.Request) -> httpx.Response:
        if "/endpointslices" in request.url.path:
            return httpx.Response(404, json={})
        if request.url.path.endswith("/endpoints/sentinel-egress-proxy"):
            return httpx.Response(
                200,
                json={
                    "subsets": [
                        {
                            "ports": [{"name": "control", "port": 8081}],
                            "addresses": [{"ip": "10.48.2.21"}, {"ip": "10.48.2.20"}],
                        }
                    ]
                },
            )
        return httpx.Response(404, json={})

    k8s_ep = LiveK8sSandboxClaimClient(
        api_server="https://k8s.example.invalid",
        bearer_token=secrets.token_hex(8),
        async_transport=httpx.MockTransport(_endpoints_handler),
    )
    try:
        urls = await k8s_ep.alist_sentinel_control_urls()
        assert urls == ["http://10.48.2.20:8081", "http://10.48.2.21:8081"]
    finally:
        await k8s_ep.aclose()


@pytest.mark.parametrize("replica_count", [2, 3, 6])
async def test_sentinel_dynamic_broadcast_covers_hpa_replicas_and_fails_closed(
    replica_count: int,
) -> None:
    """Prove policy sync & retirement cover 2, 3, and 6 HPA Sentinel replicas and fail closed."""
    token = "sentinel-hpa-test-control-token-01"
    replicas = [
        SentinelProxyRuntime(
            hmac_key=b"S" * 32,
            control_token=token,
            proxy_port=0,
            control_port=0,
            model_gateway_port=0,
            replica_id=f"sentinel-hpa-{i}",
        )
        for i in range(replica_count)
    ]
    for rep in replicas:
        rep.start_background()

    active_urls = [f"http://127.0.0.1:{rep.control_port}" for rep in replicas]

    async def _discover() -> list[str]:
        return list(active_urls)

    client = SentinelControlClient(
        base_url=active_urls[0],
        control_token=token,
        endpoint_provider=lambda: list(active_urls),
        async_endpoint_provider=_discover,
    )
    try:
        pod_ip = "10.120.0.42"
        lease_id = f"lease_hpa_{replica_count}"

        # 1. Policy write fans out directly to ALL discovered replicas.
        assert await client.aset_lease_policy_with_ip(
            lease_id=lease_id,
            owner_id="owner_hpa",
            pod_ip=pod_ip,
            domain_rules={"*": "allow"},
        )
        for rep in replicas:
            assert rep.lease_for_ip(pod_ip) == (lease_id, "owner_hpa")

        # 2. Async retirement removes lease from EVERY single replica (2, 3, and 6!).
        assert await client.adelete_lease(lease_id) is True
        for rep in replicas:
            assert rep.lease_for_ip(pod_ip) is None
            assert lease_id not in rep._lease_policies

        # 3. Fail-closed check: if even 1 active replica is unreachable during retirement,
        #    adelete_lease MUST raise rather than silently accepting partial confirmation.
        lease_partial = f"lease_partial_{replica_count}"
        assert await client.aset_lease_policy_with_ip(
            lease_id=lease_partial,
            owner_id="owner_hpa",
            pod_ip=pod_ip,
            domain_rules={},
        )
        replicas[-1].stop()
        with pytest.raises(RuntimeError, match="Sentinel retirement unconfirmed"):
            await client.adelete_lease(lease_partial)

        # Also verify sync delete_lease fails closed when an endpoint is down.
        with pytest.raises(RuntimeError, match="Sentinel retirement unconfirmed"):
            client.delete_lease(lease_partial)

        # 4. Fail-closed check: empty or broken endpoint discovery MUST refuse retirement.
        active_urls.clear()
        with pytest.raises(RuntimeError, match="Sentinel retirement unconfirmed"):
            await client.adelete_lease(lease_partial)
    finally:
        await client.aclose()
        for rep in replicas:
            try:
                rep.stop()
            except Exception:  # noqa: BLE001
                pass


def _configure_minimal_edge_env(
    monkeypatch: pytest.MonkeyPatch,
    *,
    k8s_client_factory: Any | None = None,
) -> None:
    """Populate a clean baseline environment for ``create_edge_gateway_from_env`` tests."""
    for key in (
        "HUSSH_K8S_API_SERVER",
        "HUSSH_SANDBOX_CLAIM_SAFETY_TTL_SECONDS",
        "HUSSH_SENTINEL_DYNAMIC_DISCOVERY",
        "HUSSH_SENTINEL_EXPECTED_REPLICAS",
        "HUSSH_SENTINEL_CONTROL_ENDPOINTS",
        "HUSSH_SANDBOX_GATEWAY_MAX_INSTANCES",
        "HUSSH_SANDBOX_GATEWAY_REQUIRE_SHARED_LEASES",
        "SANDBOX_LEASE_STORE_DSN",
        "HUSSH_SANDBOX_LEASE_STORE_DSN",
        "SENTINEL_CONTROL_URL",
        "SENTINEL_CONTROL_TOKEN",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HUSSH_SANDBOX_IDENTITY_MASTER_KEY", "k" * 48)
    factory = k8s_client_factory or (
        lambda cls, **kw: cls(
            api_server="https://k8s.example.invalid",
            bearer_token=secrets.token_hex(8),
            namespace=kw.get("namespace", "hussh-agents"),
        )
    )
    monkeypatch.setattr(LiveK8sSandboxClaimClient, "from_incluster", classmethod(factory))


def test_create_edge_gateway_from_env_wires_scale_config_and_sentinel_discovery(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_minimal_edge_env(monkeypatch)
    monkeypatch.setenv("HUSSH_SANDBOX_IDLE_TIMEOUT_SECONDS", "300")
    monkeypatch.setenv("HUSSH_SANDBOX_GATEWAY_MAX_CONCURRENT_REQUESTS", "64")
    monkeypatch.setenv("HUSSH_SANDBOX_GATEWAY_MAX_CONCURRENT_WAKES", "32")
    monkeypatch.setenv("SANDBOX_LEASE_STORE_DSN", "postgresql://u:p@127.0.0.1:5432/postgres")
    monkeypatch.setenv("SENTINEL_CONTROL_URL", "http://10.48.0.10:8081")
    monkeypatch.setenv("SENTINEL_CONTROL_TOKEN", "sentinel-env-token-01")
    monkeypatch.setenv("HUSSH_SENTINEL_DYNAMIC_DISCOVERY", "1")

    app = create_edge_gateway_from_env()
    mgr: SandboxEdgeGatewayManager = app.state.manager
    assert mgr.idle_timeout_s == 300.0
    assert mgr.claim_safety_ttl_s == 1800
    assert mgr.max_concurrent_requests == 64
    assert mgr.max_concurrent_wakes == 32
    assert isinstance(mgr.lease_store, PostgresSandboxLeaseStore)
    assert mgr.sentinel_control is not None
    assert mgr.sentinel_control.uses_dynamic_discovery is True
    assert mgr.sentinel_control.has_direct_endpoints is True


async def test_default_two_replica_env_uses_legacy_retirement_without_endpointslice_rbac(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default 2-replica env uses legacy ILB spread without needing EndpointSlice RBAC."""
    token = "sentinel-legacy-2rep-token-01"
    rep_a = SentinelProxyRuntime(
        hmac_key=b"L" * 32,
        control_token=token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        replica_id="sentinel-legacy-a",
    )
    rep_b = SentinelProxyRuntime(
        hmac_key=b"L" * 32,
        control_token=token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        replica_id="sentinel-legacy-b",
    )
    rep_a.start_background()
    rep_b.start_background()

    k8s_discovery_calls: list[str] = []

    def _forbid_discovery(request: httpx.Request) -> httpx.Response:
        k8s_discovery_calls.append(request.url.path)
        return httpx.Response(403, json={"reason": "Forbidden"})

    _configure_minimal_edge_env(
        monkeypatch,
        k8s_client_factory=lambda cls, **kw: cls(
            api_server="https://k8s.example.invalid",
            bearer_token=secrets.token_hex(8),
            namespace=kw.get("namespace", "hussh-agents"),
            async_transport=httpx.MockTransport(_forbid_discovery),
            sync_transport=httpx.MockTransport(_forbid_discovery),
        ),
    )

    # Simulate an alternating ILB across the 2 real Sentinel replicas.
    ilb_targets = [
        f"http://127.0.0.1:{rep_a.control_port}",
        f"http://127.0.0.1:{rep_b.control_port}",
    ]
    call_idx = 0

    async def _ilb_handler(request: httpx.Request) -> httpx.Response:
        nonlocal call_idx
        target = ilb_targets[call_idx % 2]
        call_idx += 1
        async with httpx.AsyncClient(trust_env=False) as forwarder:
            return await forwarder.request(
                request.method,
                f"{target}{request.url.raw_path.decode('ascii')}",
                content=request.content,
                headers={
                    k: v
                    for k, v in request.headers.items()
                    if k.lower() not in {"host", "content-length", "connection"}
                },
            )

    monkeypatch.setenv("SENTINEL_CONTROL_URL", "http://sentinel-ilb.internal:8081")
    monkeypatch.setenv("SENTINEL_CONTROL_TOKEN", token)
    # HUSSH_SENTINEL_DYNAMIC_DISCOVERY intentionally unset; expected_replicas defaults to 2.
    app = create_edge_gateway_from_env()
    mgr: SandboxEdgeGatewayManager = app.state.manager
    try:
        assert mgr.sentinel_control is not None
        assert mgr.sentinel_control.expected_replicas == 2
        assert mgr.sentinel_control.uses_dynamic_discovery is False
        assert mgr.sentinel_control.has_direct_endpoints is False
        mgr.sentinel_control._async_transport = httpx.MockTransport(_ilb_handler)

        pod_ip = "10.120.1.9"
        assert await mgr.sentinel_control.aset_lease_policy_with_ip(
            lease_id="lease_legacy_2",
            owner_id="owner_legacy",
            pod_ip=pod_ip,
            domain_rules={"*": "allow"},
        )
        assert rep_a.lease_for_ip(pod_ip) == ("lease_legacy_2", "owner_legacy")
        assert rep_b.lease_for_ip(pod_ip) == ("lease_legacy_2", "owner_legacy")

        assert await mgr.sentinel_control.adelete_lease("lease_legacy_2") is True
        assert rep_a.lease_for_ip(pod_ip) is None
        assert rep_b.lease_for_ip(pod_ip) is None
        assert k8s_discovery_calls == []
    finally:
        await mgr.aclose()
        rep_a.stop()
        rep_b.stop()


async def test_sentinel_dynamic_discovery_opt_in_discovers_and_fails_closed_on_403_and_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """HUSSH_SENTINEL_DYNAMIC_DISCOVERY=1 discovers replicas via K8s and fails closed on 403/empty."""
    token = "sentinel-dyn-optin-token-01"
    replicas = [
        SentinelProxyRuntime(
            hmac_key=b"D" * 32,
            control_token=token,
            proxy_port=0,
            control_port=0,
            model_gateway_port=0,
            replica_id=f"sentinel-dyn-{i}",
        )
        for i in range(3)
    ]
    for rep in replicas:
        rep.start_background()

    mode = ["ok_slice"]

    def _k8s_handler(request: httpx.Request) -> httpx.Response:
        if "/endpointslices" in request.url.path:
            if mode[0] == "ok_slice":
                return httpx.Response(
                    200,
                    json={
                        "items": [
                            {
                                "ports": [{"name": "control", "port": rep.control_port}],
                                "endpoints": [
                                    {"addresses": ["127.0.0.1"], "conditions": {"ready": True}}
                                ],
                            }
                            for rep in replicas
                        ]
                    },
                )
            if mode[0] == "forbidden":
                return httpx.Response(403, json={"reason": "Forbidden"})
            if mode[0] == "empty":
                return httpx.Response(200, json={"items": []})
            if mode[0] == "fallback_403":
                return httpx.Response(404, json={"reason": "NotFound"})
        if "/endpoints/" in request.url.path and mode[0] == "fallback_403":
            return httpx.Response(403, json={"reason": "Forbidden"})
        return httpx.Response(404, json={})

    _configure_minimal_edge_env(
        monkeypatch,
        k8s_client_factory=lambda cls, **kw: cls(
            api_server="https://k8s.example.invalid",
            bearer_token=secrets.token_hex(8),
            namespace=kw.get("namespace", "hussh-agents"),
            async_transport=httpx.MockTransport(_k8s_handler),
            sync_transport=httpx.MockTransport(_k8s_handler),
        ),
    )
    monkeypatch.setenv("SENTINEL_CONTROL_URL", "http://10.48.0.10:8081")
    monkeypatch.setenv("SENTINEL_CONTROL_TOKEN", token)
    monkeypatch.setenv("HUSSH_SENTINEL_DYNAMIC_DISCOVERY", "1")
    monkeypatch.setenv("HUSSH_SENTINEL_EXPECTED_REPLICAS", "3")

    app = create_edge_gateway_from_env()
    mgr: SandboxEdgeGatewayManager = app.state.manager
    try:
        assert mgr.sentinel_control is not None
        assert mgr.sentinel_control.uses_dynamic_discovery is True
        assert mgr.sentinel_control.has_direct_endpoints is True
        assert mgr.sentinel_control.expected_replicas == 3

        pod_ip = "10.120.2.15"
        assert await mgr.sentinel_control.aset_lease_policy_with_ip(
            lease_id="lease_dyn_3",
            owner_id="owner_dyn",
            pod_ip=pod_ip,
            domain_rules={"*": "allow"},
        )
        for rep in replicas:
            assert rep.lease_for_ip(pod_ip) == ("lease_dyn_3", "owner_dyn")

        assert await mgr.sentinel_control.adelete_lease("lease_dyn_3") is True
        for rep in replicas:
            assert rep.lease_for_ip(pod_ip) is None

        # HTTP 403 on EndpointSlice MUST fail closed for both async and sync retirement.
        mode[0] = "forbidden"
        with pytest.raises(RuntimeError, match="Sentinel retirement unconfirmed: discovery failed"):
            await mgr.sentinel_control.adelete_lease("lease_dyn_403")
        with pytest.raises(RuntimeError, match="Sentinel retirement unconfirmed: discovery failed"):
            mgr.sentinel_control.delete_lease("lease_dyn_403")

        # Empty discovery result MUST fail closed.
        mode[0] = "empty"
        with pytest.raises(
            RuntimeError, match="Sentinel retirement unconfirmed: zero active endpoints"
        ):
            await mgr.sentinel_control.adelete_lease("lease_dyn_empty")
        with pytest.raises(
            RuntimeError, match="Sentinel retirement unconfirmed: zero active endpoints"
        ):
            mgr.sentinel_control.delete_lease("lease_dyn_empty")

        # 404 on EndpointSlice + 403 on fallback core Endpoints MUST also fail closed.
        mode[0] = "fallback_403"
        with pytest.raises(RuntimeError, match="Sentinel retirement unconfirmed: discovery failed"):
            await mgr.sentinel_control.adelete_lease("lease_dyn_ep_403")
    finally:
        await mgr.aclose()
        for rep in replicas:
            rep.stop()


def test_sentinel_expected_replicas_gt_2_fails_closed_without_discovery_or_static_endpoints(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Scaling Sentinel past 2 replicas cannot silently fall back to legacy 2-replica spread."""
    _configure_minimal_edge_env(monkeypatch)
    scale_token = secrets.token_hex(12)
    monkeypatch.setenv("SENTINEL_CONTROL_URL", "http://10.48.0.10:8081")
    monkeypatch.setenv("SENTINEL_CONTROL_TOKEN", scale_token)
    monkeypatch.setenv("HUSSH_SENTINEL_EXPECTED_REPLICAS", "3")

    # 1. Dynamic discovery unset and no explicit endpoints -> FAILS CLOSED at startup.
    with pytest.raises(RuntimeError, match="HUSSH_SENTINEL_DYNAMIC_DISCOVERY=1"):
        create_edge_gateway_from_env()

    # 2. Explicitly disabling dynamic discovery at >2 replicas without endpoints -> FAILS CLOSED.
    monkeypatch.setenv("HUSSH_SENTINEL_DYNAMIC_DISCOVERY", "0")
    with pytest.raises(RuntimeError, match="HUSSH_SENTINEL_DYNAMIC_DISCOVERY=1"):
        create_edge_gateway_from_env()

    # 3. Direct SentinelControlClient construction at expected_replicas > 2 -> FAILS CLOSED.
    with pytest.raises(RuntimeError, match="HUSSH_SENTINEL_DYNAMIC_DISCOVERY=1"):
        SentinelControlClient(
            base_url="http://10.48.0.10:8081",
            control_token=scale_token,
            expected_replicas=3,
        )

    # 4. Fewer explicit static endpoints than expected_replicas -> FAILS CLOSED.
    monkeypatch.setenv(
        "HUSSH_SENTINEL_CONTROL_ENDPOINTS",
        "http://10.48.1.10:8081,http://10.48.1.11:8081",
    )
    with pytest.raises(RuntimeError, match="requires at least 3 explicit"):
        create_edge_gateway_from_env()

    # 5. Full explicit static endpoints for all 3 replicas -> SUCCEEDS without K8s discovery.
    monkeypatch.setenv(
        "HUSSH_SENTINEL_CONTROL_ENDPOINTS",
        "http://10.48.1.10:8081,http://10.48.1.11:8081,http://10.48.1.12:8081",
    )
    app_static = create_edge_gateway_from_env()
    mgr_static: SandboxEdgeGatewayManager = app_static.state.manager
    assert mgr_static.sentinel_control is not None
    assert mgr_static.sentinel_control.expected_replicas == 3
    assert mgr_static.sentinel_control.uses_dynamic_discovery is False
    assert mgr_static.sentinel_control.has_direct_endpoints is True

    # 6. Static endpoints also continue working at default 2 replicas without dynamic discovery.
    monkeypatch.delenv("HUSSH_SENTINEL_EXPECTED_REPLICAS", raising=False)
    monkeypatch.delenv("HUSSH_SENTINEL_DYNAMIC_DISCOVERY", raising=False)
    monkeypatch.setenv(
        "HUSSH_SENTINEL_CONTROL_ENDPOINTS",
        "http://10.48.1.10:8081,http://10.48.1.11:8081",
    )
    app_static_2 = create_edge_gateway_from_env()
    mgr_static_2: SandboxEdgeGatewayManager = app_static_2.state.manager
    assert mgr_static_2.sentinel_control is not None
    assert mgr_static_2.sentinel_control.expected_replicas == 2
    assert mgr_static_2.sentinel_control.uses_dynamic_discovery is False
    assert mgr_static_2.sentinel_control.has_direct_endpoints is True


def test_multi_replica_gateway_refuses_startup_without_shared_lease_store(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Multi-replica gateway refuses in-memory fallback without SANDBOX_LEASE_STORE_DSN."""
    _configure_minimal_edge_env(monkeypatch)

    # 1. Single-instance default (unset max_instances & require_shared) -> smooth in-memory fallback.
    app_single = create_edge_gateway_from_env()
    mgr_single: SandboxEdgeGatewayManager = app_single.state.manager
    assert isinstance(mgr_single.lease_store, InMemorySandboxLeaseStore)
    assert mgr_single._owns_lease_store is True

    # Explicit max_instances=1 also stays single-instance smooth.
    monkeypatch.setenv("HUSSH_SANDBOX_GATEWAY_MAX_INSTANCES", "1")
    app_single_1 = create_edge_gateway_from_env()
    assert isinstance(app_single_1.state.manager.lease_store, InMemorySandboxLeaseStore)

    # Direct env lease-store helper fails closed when require_shared=True without DSN.
    with pytest.raises(RuntimeError, match="SANDBOX_LEASE_STORE_DSN"):
        create_sandbox_lease_store_from_env(require_shared=True)

    # 2. Multi-instance max_instances > 1 without SANDBOX_LEASE_STORE_DSN -> REFUSES startup.
    monkeypatch.setenv("HUSSH_SANDBOX_GATEWAY_MAX_INSTANCES", "3")
    with pytest.raises(RuntimeError, match="SANDBOX_LEASE_STORE_DSN"):
        create_edge_gateway_from_env()

    # Cannot bypass max_instances > 1 by setting REQUIRE_SHARED_LEASES=0 or blank DSN.
    monkeypatch.setenv("HUSSH_SANDBOX_GATEWAY_REQUIRE_SHARED_LEASES", "0")
    monkeypatch.setenv("SANDBOX_LEASE_STORE_DSN", "   ")
    with pytest.raises(RuntimeError, match="SANDBOX_LEASE_STORE_DSN"):
        create_edge_gateway_from_env()

    # 3. Explicit REQUIRE_SHARED_LEASES=1 refuses startup even at max_instances=1.
    monkeypatch.delenv("SANDBOX_LEASE_STORE_DSN", raising=False)
    monkeypatch.setenv("HUSSH_SANDBOX_GATEWAY_MAX_INSTANCES", "1")
    monkeypatch.setenv("HUSSH_SANDBOX_GATEWAY_REQUIRE_SHARED_LEASES", "1")
    with pytest.raises(RuntimeError, match="SANDBOX_LEASE_STORE_DSN"):
        create_edge_gateway_from_env()

    # 4. Multi-replica startup SUCCEEDS when SANDBOX_LEASE_STORE_DSN is configured.
    monkeypatch.setenv("HUSSH_SANDBOX_GATEWAY_MAX_INSTANCES", "3")
    monkeypatch.setenv("SANDBOX_LEASE_STORE_DSN", "postgresql://u:p@127.0.0.1:5432/postgres")
    app_pg = create_edge_gateway_from_env()
    mgr_pg: SandboxEdgeGatewayManager = app_pg.state.manager
    assert isinstance(mgr_pg.lease_store, PostgresSandboxLeaseStore)
    assert mgr_pg._owns_lease_store is True

    # 5. Multi-replica startup SUCCEEDS when an explicit lease_store is injected.
    monkeypatch.delenv("SANDBOX_LEASE_STORE_DSN", raising=False)
    injected_store = PostgresSandboxLeaseStore(pool=_FakeAsyncPgPool())
    app_injected = create_edge_gateway_from_env(lease_store=injected_store)
    mgr_injected: SandboxEdgeGatewayManager = app_injected.state.manager
    assert mgr_injected.lease_store is injected_store
    assert mgr_injected._owns_lease_store is False


async def test_active_voice_websocket_renews_claim_ttl_and_high_demand_closes_with_1013(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Voice WebSocket sessions renew claim TTL independently and close cleanly 1013 at capacity."""
    from fastapi.testclient import TestClient
    from starlette.websockets import WebSocketDisconnect

    seed = b"V" * 32
    now = [1_700_000_000.0]
    store = InMemorySandboxLeaseStore(clock_s=lambda: now[0])
    claims = InMemorySandboxClaimClient(forced_sandbox_sequence=["sbx-voice-1"])
    _install_fast_activation(monkeypatch, seed)

    manager = SandboxEdgeGatewayManager(
        claim_client=claims,
        master_seed=seed,
        lease_store=store,
        idle_timeout_s=300.0,
        max_concurrent_requests=1,
        clock_s=lambda: now[0],
    )
    lease = await manager.ensure_owner_lease("owner_voice")
    lease.active_ws_count = 1
    now[0] += 1350.0  # > 1000s Edge timeout, within renewal margin of 1800s safety TTL.

    # Voice session must NOT be reaped and must renew both claim shutdownTime and store TTL.
    assert await manager.reap_idle_leases() == []
    assert await manager.renew_active_leases() == ["owner_voice"]
    assert any(cname == lease.claim_name for cname, _ in claims.extended_claims)

    # Occupy the sole global slot; incoming WebSocket must close calmly with 1013 Try Again Later.
    held = manager.try_acquire_gateway_slot(background=False)
    assert held is not None
    app = create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    try:
        with TestClient(app) as client:
            with pytest.raises(WebSocketDisconnect) as exc:
                with client.websocket_connect("/u/owner_voice/api/one/pod/live"):
                    pass
            assert exc.value.code == 1013
    finally:
        held.release()
        lease.active_ws_count = 0
        await manager.aclose()
    assert manager.global_inflight() == 0
