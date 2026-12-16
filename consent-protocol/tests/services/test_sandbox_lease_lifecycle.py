# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Scheduling interleavings at the private sandbox gateway. No live claims."""

import asyncio
import threading
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from hushh_mcp.services.agent_sandbox import edge_gateway_app as edge
from hushh_mcp.services.agent_sandbox.k8s_claim_allocator import (
    InMemorySandboxClaimClient,
    LiveK8sSandboxClaimClient,
)


def _lease(owner: str, generation: str = "first") -> edge.ActiveOwnerLease:
    return edge.ActiveOwnerLease(
        owner,
        f"{owner}_{generation}",
        f"claim-{owner}-{generation}",
        "standby",
        "127.0.0.1",
        8080,
        "key",
        "public",
        0,
    )


def _manager(**kwargs):
    return edge.SandboxEdgeGatewayManager(
        claim_client=InMemorySandboxClaimClient(),
        master_seed=bytes(32),
        clock_s=lambda: 1000,
        idle_timeout_s=600,
        **kwargs,
    )


@pytest.mark.parametrize(
    "phase,field",
    [
        ("missing", "status"),
        ("missing", "hushh_id"),
        ("missing", "lease_id"),
        ("missing", "podKeyId"),
        ("missing", "publicKey"),
        ("wrong", "status"),
        ("wrong", "hushh_id"),
        ("wrong", "lease_id"),
        ("wrong", "podKeyId"),
        ("wrong", "publicKey"),
        ("wrong", "owner_id"),
        ("health", "hushh_id"),
        ("health", "hushhId"),
        ("health", "lease_id"),
        ("health", "podPublicKey"),
        ("health", "podKeyId"),
        ("health", "status"),
        ("valid", "healthy"),
        ("valid", "ok"),
    ],
)
async def test_activation_receipt_binds_only_the_claimed_owner(monkeypatch, phase, field):
    sentinel = Mock(spec=["delete_lease"])
    manager = _manager(sentinel_control=sentinel)
    other = _lease("bob")
    manager._leases["bob"] = other
    _, public, key_id = edge.derive_owner_pod_identity(bytes(32), "alice")
    assigned_lease = None
    receipt = {}
    health = {"status": field if phase == "valid" else "healthy"}

    if phase == "health":
        health[field] = "other"

    async def activate(self, url, *, json, headers):
        nonlocal assigned_lease
        assigned_lease = json["lease_id"]
        receipt.update(
            status="activating",
            hushh_id=json["hushh_id"],
            lease_id=json["lease_id"],
            podKeyId=key_id,
            publicKey=public,
        )
        if phase == "missing":
            del receipt[field]
        elif phase == "wrong":
            receipt[field] = "other"
        return httpx.Response(200, json=receipt)

    get = AsyncMock(return_value=httpx.Response(200, json=health))
    monkeypatch.setattr(httpx.AsyncClient, "post", activate)
    monkeypatch.setattr(httpx.AsyncClient, "get", get)
    if phase == "valid":
        lease = await manager.ensure_owner_lease("alice")
        assert lease.lease_id == receipt["lease_id"]
        assert lease.pod_key_id == key_id
        assert await manager.ensure_owner_lease("alice") is lease
        get.assert_awaited_once()
        sentinel.delete_lease.assert_not_called()
        assert not manager.claim_client.deleted_claims
    else:
        with pytest.raises(edge.SandboxActivationError):
            await manager.ensure_owner_lease("alice")
        assert manager.get_lease("alice") is None
        assert len(manager.claim_client.deleted_claims) == 1
        assert not manager.claim_client.active_claims
        sentinel.delete_lease.assert_called_once_with(assigned_lease)
        assert get.await_count == int(phase == "health")
    assert manager.get_lease("bob") is other


async def test_idle_sweep_rechecks_exact_candidate_after_owner_lock():
    manager = _manager()
    # A sweep suspended on one owner must not tear down another owner's new work.
    for action in ["renew", "http", "socket", "replace", "idle"] * 200:
        first = _lease("alice")
        target = _lease("bob")
        manager._leases = {"alice": first, "bob": target}
        async with manager._lock_for("alice"):
            sweep = asyncio.create_task(manager.reap_idle_leases())
            await asyncio.sleep(0)
            assert not sweep.done()
            if action == "renew":
                await manager.ensure_owner_lease("bob")
            elif action == "http":
                target.active_http_count = 1
            elif action == "socket":
                target.active_ws_count = 1
            elif action == "replace":
                manager._leases["bob"] = _lease("bob", "next")
        assert await sweep == (["alice", "bob"] if action == "idle" else ["alice"]), action
        assert ("bob" in manager._leases) == (action != "idle")
        assert manager.claim_client.deleted_claims == (
            [first.claim_name, target.claim_name] if action == "idle" else [first.claim_name]
        )
        manager.claim_client.deleted_claims.clear()


@pytest.mark.parametrize("dependency", ["sentinel", "claim"])
async def test_release_failure_isolated_and_failed_leg_retried(dependency):
    sentinel = Mock(spec=["delete_lease"])
    sentinel.delete_lease.return_value = True
    manager = _manager(sentinel_control=sentinel)
    manager.claim_client.delete_claim = Mock()
    failure = (
        sentinel.delete_lease if dependency == "sentinel" else manager.claim_client.delete_claim
    )
    failure.side_effect = [TimeoutError("no private details"), True, True]
    leases = [_lease(k) for k in ("alice", "bob")]
    manager._leases.update(alice=leases[0], bob=leases[1])
    assert await manager.reap_idle_leases() == ["bob"]
    assert not manager._leases
    await manager.reap_idle_leases()
    await manager.reap_idle_leases()
    for dep, fn, field in [
        ("claim", manager.claim_client.delete_claim, "claim_name"),
        ("sentinel", sentinel.delete_lease, "lease_id"),
    ]:
        expected = [getattr(x, field) for x in leases]
        if dependency == dep:
            expected.append(expected[0])
        assert [c.args[0] for c in fn.call_args_list] == expected


async def test_reaper_survives_failed_retirement():
    sentinel = Mock(spec=["delete_lease"])
    sentinel.delete_lease.side_effect = [TimeoutError(), True]
    manager = _manager(sentinel_control=sentinel)
    manager.idle_timeout_s = 0.1
    manager._leases["alice"] = _lease("alice")
    app = edge.create_sandbox_edge_gateway_app(manager)
    async with app.router.lifespan_context(app):
        async with asyncio.timeout(2):
            while sentinel.delete_lease.call_count < 2:
                await asyncio.sleep(0.01)
        assert manager.claim_client.deleted_claims == ["claim-alice-first"]


async def test_cancelled_creation_waits_for_allocator_before_cleanup(monkeypatch):
    manager = _manager()
    started, proceed = threading.Event(), threading.Event()
    create = manager.claim_client.create_and_wait_claim

    def slow_create(**kwargs):
        started.set()
        assert proceed.wait(3)
        return create(**kwargs)

    monkeypatch.setattr(manager.claim_client, "create_and_wait_claim", slow_create)
    activate = AsyncMock()
    monkeypatch.setattr(manager, "_activate_claimed_sandbox", activate)
    work = asyncio.create_task(manager.ensure_owner_lease("alice"))
    assert await asyncio.to_thread(started.wait, 2)
    work.cancel()
    await asyncio.sleep(0)
    work.cancel()
    proceed.set()
    with pytest.raises(asyncio.CancelledError):
        await work
    assert len(manager.claim_client.deleted_claims) == 1
    assert not manager.claim_client.active_claims and not manager._leases
    activate.assert_not_awaited()


@pytest.mark.parametrize("status", [201, 409])
def test_failed_allocation_cleans_only_an_acknowledged_claim(status, monkeypatch):
    client = LiveK8sSandboxClaimClient(
        api_server="https://example.invalid",
        on_demand_scale_pool=False,
    )
    calls = []

    def request(method, path, *args):
        calls.append(method)
        if method == "POST":
            return status, {}
        if method == "GET":
            raise TimeoutError("synthetic")
        return 404, {}

    monkeypatch.setattr(client, "_request_json", request)
    with pytest.raises(TimeoutError if status == 201 else RuntimeError):
        client.create_and_wait_claim(claim_name="claim-unique", billing_space_id="alice")
    assert calls == (["POST", "GET", "DELETE"] if status == 201 else ["POST"])


async def test_sentinel_write_finishes_before_revoke():
    calls = []
    writing, finish = threading.Event(), threading.Event()

    class Sentinel:
        def mint_model_surrogate(self, **kwargs):
            writing.set()
            assert finish.wait(2)
            calls.append("mint")
            return "synthetic"

        def set_lease_policy_with_ip(self, **kwargs):
            assert writing.wait(2)
            raise RuntimeError("stop activation")

        def delete_lease(self, lease_id):
            calls.append("revoke")
            return True

    manager = _manager(sentinel_control=Sentinel())
    task = asyncio.create_task(manager.ensure_owner_lease("alice"))
    assert await asyncio.to_thread(writing.wait, 1)
    await asyncio.sleep(0.05)
    finish.set()
    with pytest.raises(RuntimeError, match="stop activation"):
        await task
    assert calls == ["mint", "revoke"]
    assert not manager.claim_client.active_claims


async def test_failed_claim_rollback_is_retried_before_another_admission(monkeypatch):
    client = LiveK8sSandboxClaimClient(
        api_server="https://example.invalid", on_demand_scale_pool=False
    )
    manager = _manager()
    manager.claim_client = client
    deleted = []
    posts = []

    def request(method, path, *args):
        if method == "POST":
            posts.append(args[0]["metadata"]["name"])
            return 201, {}
        if method == "GET":
            raise TimeoutError("synthetic")
        deleted.append(path.split("/")[-1])
        if len(deleted) < 3:
            raise TimeoutError("synthetic")
        return 404, {}

    monkeypatch.setattr(client, "_request_json", request)
    with pytest.raises(RuntimeError, match="rollback pending"):
        await manager.ensure_owner_lease("alice")
    with pytest.raises(TimeoutError):
        await manager.ensure_owner_lease("alice")
    assert not manager._leases
    assert await manager.reap_idle_leases() == []
    assert len(posts) == 1
    assert deleted == posts * 3
