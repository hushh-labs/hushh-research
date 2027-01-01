# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Scheduling interleavings at the private sandbox gateway. No live claims."""

import asyncio
import base64
import contextlib
import json
import threading
import time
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


# Per-owner bulkhead and background admission (#9744 decision record, rules 1 and 2).
_CHAT = "api/one/pod/agent-chat"
_READINESS = "api/one/pod/live/readiness"
_READ_ONLY_GOOGLE = (
    "calendar/events",
    "calendar/schedule/today",
    "calendar/schedule/availability",
    "gmail/followups/account",
    "gmail/followups/inbox",
)


def _auth(owner: str) -> dict[str, str]:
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


def _proxied(manager, hang: asyncio.Event | None = None, seen: list | None = None):
    """Fake the pod behind the edge. `hang` holds answers from port 8080 until set."""

    async def send(request, **kwargs):
        if seen is not None:
            seen.append(request)
        if hang is not None and request.url.port == 8080:
            await hang.wait()
        return httpx.Response(200, json={"ok": True}, request=request)

    return send


def _client(app):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://edge")


async def _wait_for(condition, timeout=2.0):
    async with asyncio.timeout(timeout):
        while not condition():
            await asyncio.sleep(0.005)


async def test_stuck_owner_is_bounded_and_cannot_block_another_owner(monkeypatch):
    manager = _manager()
    manager._leases.update(alice=_lease("alice"), bob=_lease("bob"))
    manager._leases["bob"].port = 9090
    hang = asyncio.Event()
    monkeypatch.setattr(manager._get_proxy_http_client(), "send", _proxied(manager, hang))
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    limit = edge.OWNER_INFLIGHT_LIMIT
    async with _client(app) as client:
        stuck = [
            asyncio.create_task(
                client.post(f"/u/alice/{_CHAT}", headers=_auth("alice"), content=b"{}")
            )
            for _ in range(limit)
        ]
        await _wait_for(lambda: manager._leases["alice"].active_http_count == limit)
        # The stuck owner's next request is refused soon, honestly, instead of hanging.
        refused = await asyncio.wait_for(
            client.post(f"/u/alice/{_CHAT}", headers=_auth("alice"), content=b"{}"), 2
        )
        assert refused.status_code == 503
        assert refused.headers["x-hussh-pod-state"] == "waking"
        assert int(refused.headers["retry-after"]) > 0
        assert refused.json()["code"] == edge.SANDBOX_OWNER_BUSY_CODE
        # Another owner is untouched by the stuck owner's requests.
        other = await asyncio.wait_for(client.get(f"/u/bob/{_READINESS}", headers=_auth("bob")), 2)
        assert other.status_code == 200
        hang.set()
        assert {r.status_code for r in await asyncio.gather(*stuck)} == {200}
    assert manager.owner_inflight("alice") == 0
    assert manager.owner_inflight("bob") == 0


async def test_background_reads_cannot_take_the_slots_reserved_for_chat(monkeypatch):
    manager = _manager()
    manager._leases["alice"] = _lease("alice")
    hang = asyncio.Event()
    monkeypatch.setattr(manager._get_proxy_http_client(), "send", _proxied(manager, hang))
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    background_cap = edge.OWNER_INFLIGHT_LIMIT - edge.OWNER_RESERVED_INTERACTIVE_SLOTS
    async with _client(app) as client:
        reads = [
            asyncio.create_task(client.get(f"/u/alice/{_READINESS}", headers=_auth("alice")))
            for _ in range(background_cap)
        ]
        await _wait_for(lambda: manager.owner_inflight("alice") == background_cap)
        refused = await asyncio.wait_for(
            client.get(f"/u/alice/{_READINESS}", headers=_auth("alice")), 2
        )
        assert refused.status_code == 503
        assert refused.json()["code"] == edge.SANDBOX_OWNER_BUSY_CODE
        chat = asyncio.create_task(
            client.post(f"/u/alice/{_CHAT}", headers=_auth("alice"), content=b"{}")
        )
        await _wait_for(lambda: manager.owner_inflight("alice") == background_cap + 1)
        hang.set()
        assert (await chat).status_code == 200
        await asyncio.gather(*reads)
    assert manager.owner_inflight("alice") == 0


async def test_a_burst_of_reads_waits_for_a_slot_instead_of_failing(monkeypatch):
    manager = _manager()
    manager._leases["alice"] = _lease("alice")
    hang = asyncio.Event()
    monkeypatch.setattr(manager._get_proxy_http_client(), "send", _proxied(manager, hang))
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    cap = edge.OWNER_INFLIGHT_LIMIT - edge.OWNER_RESERVED_INTERACTIVE_SLOTS
    async with _client(app) as client:
        burst = [
            asyncio.create_task(client.get(f"/u/alice/{_READINESS}", headers=_auth("alice")))
            for _ in range(cap + 2)
        ]
        await _wait_for(lambda: len(manager._owner_slot_waiters.get("alice", [])) == 2)
        assert manager.owner_inflight("alice") == cap
        hang.set()
        assert {r.status_code for r in await asyncio.gather(*burst)} == {200}
    assert manager.owner_inflight("alice") == 0
    assert manager._owner_slot_waiters == {}


async def test_waiting_for_a_slot_is_bounded_in_number_and_time(monkeypatch):
    monkeypatch.setattr(edge, "OWNER_SLOT_WAIT_S", 0.2)
    manager = _manager()
    held = [
        manager.try_acquire_owner_slot("alice", background=False)
        for _ in range(edge.OWNER_INFLIGHT_LIMIT)
    ]
    waiting = [
        asyncio.create_task(manager.acquire_owner_slot("alice", background=False))
        for _ in range(edge.OWNER_SLOT_WAITERS_LIMIT)
    ]
    await _wait_for(
        lambda: len(manager._owner_slot_waiters.get("alice", [])) == edge.OWNER_SLOT_WAITERS_LIMIT
    )
    # One more than may wait is refused without waiting, and nobody waits past the deadline.
    monkeypatch.setattr(edge, "OWNER_SLOT_WAIT_S", 60)
    async with asyncio.timeout(1):
        assert await manager.acquire_owner_slot("alice", background=False) is None
        assert await asyncio.gather(*waiting) == [None] * edge.OWNER_SLOT_WAITERS_LIMIT
    assert manager._owner_slot_waiters == {}
    for slot in held:
        slot.release()
    assert manager.owner_inflight("alice") == 0


async def test_a_freed_slot_goes_to_the_person_before_a_background_read():
    manager = _manager()
    held = [
        manager.try_acquire_owner_slot("alice", background=False)
        for _ in range(edge.OWNER_INFLIGHT_LIMIT)
    ]
    read = asyncio.create_task(manager.acquire_owner_slot("alice", background=True))
    await _wait_for(lambda: len(manager._owner_slot_waiters.get("alice", [])) == 1)
    chat = asyncio.create_task(manager.acquire_owner_slot("alice", background=False))
    await _wait_for(lambda: len(manager._owner_slot_waiters["alice"]) == 2)
    held.pop().release()
    assert await chat is not None
    # The reserve holds while waiting too: the read gets a slot only below the background cap.
    held.pop().release()
    held.pop().release()
    await asyncio.sleep(0)
    assert not read.done()
    held.pop().release()
    assert await read is not None
    assert manager.owner_inflight("alice") == 6


async def test_a_slot_handed_to_someone_who_left_is_given_back():
    manager = _manager()
    held = [
        manager.try_acquire_owner_slot("alice", background=False)
        for _ in range(edge.OWNER_INFLIGHT_LIMIT)
    ]
    gone = asyncio.create_task(manager.acquire_owner_slot("alice", background=False))
    await _wait_for(lambda: len(manager._owner_slot_waiters.get("alice", [])) == 1)
    held.pop().release()
    gone.cancel()
    with pytest.raises(asyncio.CancelledError):
        await gone
    for slot in held:
        slot.release()
    assert manager.owner_inflight("alice") == 0
    assert manager._owner_slot_waiters == {}


@pytest.mark.parametrize("failure", ["read_timeout", "unexpected"])
async def test_owner_slot_is_released_when_the_upstream_fails(monkeypatch, failure):
    manager = _manager()
    manager._leases["alice"] = _lease("alice")

    async def send(request, **kwargs):
        if failure == "read_timeout":
            raise httpx.ReadTimeout("synthetic")
        raise RuntimeError("synthetic")

    monkeypatch.setattr(manager._get_proxy_http_client(), "send", send)
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    async with _client(app) as client:
        if failure == "unexpected":
            with pytest.raises(RuntimeError):
                await client.post(f"/u/alice/{_CHAT}", headers=_auth("alice"), content=b"{}")
        else:
            assert (
                await client.post(f"/u/alice/{_CHAT}", headers=_auth("alice"), content=b"{}")
            ).status_code == 503
    assert manager.owner_inflight("alice") == 0
    assert manager._leases["alice"].active_http_count == 0


async def test_owner_slot_is_released_when_the_client_disconnects_mid_stream(monkeypatch):
    manager = _manager()
    manager._leases["alice"] = _lease("alice")

    class Endless(httpx.AsyncByteStream):
        async def __aiter__(self):
            while True:
                yield b"event: delta\n\n"
                await asyncio.sleep(0)

    async def send(request, **kwargs):
        headers = {"content-type": "text/event-stream"}
        return httpx.Response(200, headers=headers, stream=Endless(), request=request)

    monkeypatch.setattr(manager._get_proxy_http_client(), "send", send)
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": f"/u/alice/{_CHAT}",
        "raw_path": f"/u/alice/{_CHAT}".encode(),
        "query_string": b"",
        "root_path": "",
        "headers": [
            (b"host", b"edge"),
            (b"authorization", _auth("alice")["Authorization"].encode("ascii")),
        ],
        "client": ("127.0.0.1", 1),
        "server": ("edge", 80),
    }
    delivered = []
    disconnected = asyncio.Event()

    async def receive():
        if not delivered:
            delivered.append(True)
            return {"type": "http.request", "body": b"{}", "more_body": False}
        await disconnected.wait()
        return {"type": "http.disconnect"}

    async def send_to_client(message):
        if message["type"] == "http.response.body" and message.get("body"):
            # The person closed the app: the next write fails.
            disconnected.set()
            raise OSError("client gone")

    with contextlib.suppress(OSError):
        await asyncio.wait_for(app(scope, receive, send_to_client), 2)
    await _wait_for(lambda: manager.owner_inflight("alice") == 0)
    await _wait_for(lambda: manager._leases["alice"].active_http_count == 0)


async def test_chat_events_give_their_slot_back_without_a_disconnect(monkeypatch):
    now = [1000.0]
    manager = _manager()
    manager._clock_s = lambda: now[0]
    manager._leases["alice"] = _lease("alice")

    class Keepalives(httpx.AsyncByteStream):
        async def __aiter__(self):
            while True:
                yield b": keepalive\n\n"
                now[0] += 25

    async def send(request, **kwargs):
        headers = {"content-type": "text/event-stream"}
        return httpx.Response(200, headers=headers, stream=Keepalives(), request=request)

    monkeypatch.setattr(manager._get_proxy_http_client(), "send", send)
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    async with _client(app) as client:
        response = await asyncio.wait_for(
            client.get("/u/alice/api/one/pod/agent-chat/events", headers=_auth("alice")), 2
        )
    assert response.text.count("keepalive") == 4
    assert manager.owner_inflight("alice") == 0
    assert manager._leases["alice"].active_http_count == 0


async def test_open_devices_leave_every_request_slot_free(monkeypatch):
    manager = _manager()
    manager._leases["alice"] = _lease("alice")
    monkeypatch.setattr(manager._get_proxy_http_client(), "send", _proxied(manager))
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    held = [
        manager.try_acquire_owner_slot("alice", background=False)
        for _ in range(edge.OWNER_INFLIGHT_LIMIT)
    ]
    async with _client(app) as client:
        events = "/u/alice/api/one/pod/agent-chat/events"
        assert (await client.get(events, headers=_auth("alice"))).status_code == 200
        live = [
            manager.try_acquire_owner_slot("alice/live", background=True)
            for _ in range(edge.OWNER_INFLIGHT_LIMIT - edge.OWNER_RESERVED_INTERACTIVE_SLOTS)
        ]
        assert (await client.get(events, headers=_auth("alice"))).status_code == 503
        held.pop().release()
        chat = await client.post(f"/u/alice/{_CHAT}", headers=_auth("alice"), content=b"{}")
        assert chat.status_code == 200
    for slot in [*held, *live]:
        slot.release()
    assert manager._owner_inflight == {}


async def test_background_read_on_a_stopped_agent_never_claims(monkeypatch):
    manager = _manager()
    claim = AsyncMock(side_effect=AssertionError("background read claimed a pod"))
    monkeypatch.setattr(manager, "ensure_owner_lease", claim)
    send = AsyncMock()
    monkeypatch.setattr(manager._get_proxy_http_client(), "send", send)
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    async with _client(app) as client:
        for path in (
            _READINESS,
            "api/one/pod/goals-plan",
            "api/one/pod/connectors/gmail/accounts",
            "api/one/pod/connectors/drive",
        ):
            response = await client.get(f"/u/alice/{path}", headers=_auth("alice"))
            assert response.status_code == 503, path
            assert response.headers["x-hussh-pod-state"] == "waking"
            assert int(response.headers["retry-after"]) > 0
            assert response.json()["code"] == edge.SANDBOX_NOT_RUNNING_CODE
        for path in ("gmail/followups/brief", *(f"read-only/{p}" for p in _READ_ONLY_GOOGLE)):
            response = await client.post(
                f"/u/alice/api/one/pod/{path}", headers=_auth("alice"), content=b"{}"
            )
            assert response.status_code == 503, path
            assert response.json()["code"] == edge.SANDBOX_NOT_RUNNING_CODE
    claim.assert_not_awaited()
    send.assert_not_awaited()
    assert not manager.claim_client.active_claims
    assert manager.owner_inflight("alice") == 0


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", _CHAT),
        ("GET", "health"),
        ("GET", "api/one/pod/connectors/calendar"),
        ("GET", "api/one/pod/connectors/calendar/accounts"),
        ("PUT", "api/one/pod/goals-plan"),
        ("POST", "api/one/pod/actions/gmail/proposals"),
    ],
)
async def test_chat_wake_and_writes_still_start_a_stopped_agent(monkeypatch, method, path):
    manager = _manager()
    lease = _lease("alice")
    claim = AsyncMock(return_value=lease)
    monkeypatch.setattr(manager, "ensure_owner_lease", claim)
    monkeypatch.setattr(manager._get_proxy_http_client(), "send", _proxied(manager))
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    async with _client(app) as client:
        response = await client.request(
            method, f"/u/alice/{path}", headers=_auth("alice"), content=b"{}"
        )
    assert response.status_code == 200
    claim.assert_awaited_once_with("alice")


async def test_background_read_on_a_running_agent_does_not_keep_it_awake(monkeypatch):
    now = [1000.0]
    manager = edge.SandboxEdgeGatewayManager(
        claim_client=InMemorySandboxClaimClient(),
        master_seed=bytes(32),
        clock_s=lambda: now[0],
        idle_timeout_s=600,
    )
    lease = _lease("alice")
    lease.last_activity_s = 400.0
    manager._leases["alice"] = lease
    seen: list[httpx.Request] = []
    monkeypatch.setattr(manager._get_proxy_http_client(), "send", _proxied(manager, seen=seen))
    app = edge.create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    async with _client(app) as client:
        assert (
            await client.get(f"/u/alice/{_READINESS}", headers=_auth("alice"))
        ).status_code == 200
        assert lease.last_activity_s == 400.0
        assert lease.active_http_count == 0
        # Background reads get a short upstream deadline; chat keeps the stream deadline.
        assert seen[-1].extensions["timeout"]["read"] == edge.BACKGROUND_READ_TIMEOUT_S
        for path, deadline in (
            ("read-only/gmail/followups/inbox", edge.BACKGROUND_READ_TIMEOUT_S),
            ("gmail/followups/brief", manager.proxy_read_timeout_s),
        ):
            response = await client.post(
                f"/u/alice/api/one/pod/{path}", headers=_auth("alice"), content=b"{}"
            )
            assert response.status_code == 200
            assert seen[-1].url.path == f"/api/one/pod/{path}"
            assert seen[-1].extensions["timeout"]["read"] == deadline
            assert lease.last_activity_s == 400.0
        # With nothing in flight, the idle reaper may now retire it.
        assert await manager.reap_idle_leases() == ["alice"]
        manager._leases["alice"] = lease
        assert (
            await client.post(f"/u/alice/{_CHAT}", headers=_auth("alice"), content=b"{}")
        ).status_code == 200
        assert lease.last_activity_s == 1000.0
        assert seen[-1].extensions["timeout"]["read"] == manager.proxy_read_timeout_s


@pytest.mark.parametrize(
    ("method", "path", "background"),
    [
        ("GET", "api/one/pod/live/readiness", True),
        ("GET", "api/one/pod/live/readiness/", True),
        ("GET", "api/one/pod/goals-plan", True),
        ("PUT", "api/one/pod/goals-plan", False),
        ("GET", "api/one/pod/connectors/drive", True),
        ("GET", "api/one/pod/connectors/contacts/accounts", True),
        ("DELETE", "api/one/pod/connectors/gmail", False),
        ("GET", "api/one/pod/connectors/custom", False),
        ("POST", "api/one/pod/gmail/followups/brief", True),
        ("POST", "api/one/pod/gmail/followups/draft", False),
        *(("POST", f"api/one/pod/{p}", False) for p in _READ_ONLY_GOOGLE),
        ("GET", "api/one/pod/read-only/calendar/events", False),
        ("POST", "api/one/pod/read-only/calendar/schedule/event", False),
        ("POST", "api/one/pod/read-only/gmail/followups/draft", False),
        ("POST", "api/one/pod/read-only/gmail/followups/inbox/extra", False),
        ("POST", "api/one/pod/agent-chat", False),
        ("GET", "api/one/pod/agent-chat/events", True),
        ("GET", "api/one/pod/agent-chat/runs/c1/stream", False),
        ("GET", "health", False),
        ("POST", "api/one/pod/tasks/worker", False),
    ],
)
def test_background_routes_are_one_explicit_typed_set(method, path, background):
    assert (edge.background_route(method, path) is not None) is background
