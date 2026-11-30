"""Connected browser transport boundaries; no cloud-readiness claim."""

import asyncio
import socket

import pytest

from hushh_mcp.services.pod_browser.contracts import BrowserRefused


async def test_connected_bridge_services_fetch_while_browser_action_waits_and_closes():
    from hushh_mcp.services.pod_browser.connected_transport import ConnectedBrowserTransport

    left, right = socket.socketpair()
    calls = []

    async def fetch(payload):
        calls.append(payload)
        return {"body": "synthetic"}

    async def execute(payload):
        assert payload == {"operation": "navigate"}
        return await worker.exchange({"url": "https://example.com"})

    host = await ConnectedBrowserTransport.connect(left, fetch)
    worker = await ConnectedBrowserTransport.connect(right, execute)
    try:
        assert await host.exchange({"operation": "navigate"}) == {"body": "synthetic"}
        assert calls == [{"url": "https://example.com"}]
    finally:
        await host.close()
        await worker.close()
    assert left.fileno() == right.fileno() == -1
    assert host._pump.done() and worker._pump.done()


@pytest.mark.parametrize("peer_reset", [False, True])
async def test_connected_bridge_concurrent_close_waits_for_actual_handler_cleanup(
    monkeypatch, peer_reset
):
    from hushh_mcp.services.pod_browser.connected_transport import ConnectedBrowserTransport

    left, right = socket.socketpair()
    entered, cancelling, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def handler(_payload):
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelling.set()
            await release.wait()

    host = await ConnectedBrowserTransport.connect(left, handler)
    worker = await ConnectedBrowserTransport.connect(right, handler)
    if peer_reset:
        original_wait = worker._writer.wait_closed

        async def reset_after_close():
            await original_wait()
            raise ConnectionResetError("synthetic terminated browser peer")

        monkeypatch.setattr(worker._writer, "wait_closed", reset_after_close)
    turn = asyncio.create_task(host.exchange({"operation": "navigate"}))
    closers = []
    try:
        await asyncio.wait_for(entered.wait(), 1)
        closers.append(asyncio.create_task(worker.close()))
        await asyncio.wait_for(cancelling.wait(), 1)
        closers.append(asyncio.create_task(worker.close()))
        await asyncio.sleep(0)
        assert not any(task.done() for task in closers)
        release.set()
        await asyncio.wait_for(asyncio.gather(*closers), 1)
        assert worker._inbound.done() and worker._pump.done()
        with pytest.raises(BrowserRefused, match="BRIDGE_CLOSED"):
            await turn
    finally:
        release.set()
        await asyncio.gather(host.close(), worker.close(), *closers, return_exceptions=True)
        await asyncio.gather(turn, return_exceptions=True)


@pytest.mark.parametrize("fault", ["oversized", "unsolicited_reply", "cancel"])
async def test_connected_bridge_fences_lost_or_invalid_delivery_without_replay(fault):
    import json

    from hushh_mcp.services.pod_browser.connected_transport import ConnectedBrowserTransport
    from hushh_mcp.services.pod_browser.mailbox import MAX_ENVELOPE_BYTES

    left, right = socket.socketpair()
    right.setblocking(False)
    calls = []

    async def unexpected(payload):
        calls.append(payload)
        return {}

    host = await ConnectedBrowserTransport.connect(left, unexpected)
    task = asyncio.create_task(host.exchange({"operation": "navigate"}, timeout=1))
    try:
        # Receiving this request proves dispatch before the cancellation/fault.
        assert await asyncio.wait_for(asyncio.get_running_loop().sock_recv(right, 4096), 1)
        if fault == "cancel":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            body = json.dumps({"id": 99, "kind": "response", "payload": {}}).encode()
            packet = (
                (MAX_ENVELOPE_BYTES + 1).to_bytes(4, "big")
                if fault == "oversized"
                else len(body).to_bytes(4, "big") + body
            )
            await asyncio.get_running_loop().sock_sendall(right, packet)
            with pytest.raises(BrowserRefused, match="BRIDGE_CLOSED"):
                await asyncio.wait_for(task, 1)
        with pytest.raises(BrowserRefused, match="BRIDGE_CLOSED"):
            await host.exchange({"operation": "navigate"})
        assert calls == []
    finally:
        await host.close()
        right.close()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("fault", ["none", "wrong_owner", "revoked_after_frame", "lost_reply"])
async def test_connected_executor_retains_host_authority_and_cleans_up(fault):
    from hushh_mcp.services.pod_browser.connected_executor import (
        ConnectedBrowserExecutor,
        ConnectedBrowserWorker,
    )
    from hushh_mcp.services.pod_browser.contracts import BrowserAction
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
    from tests.helpers.pod_browser import Authority, Executor, binding

    left, right = socket.socketpair()
    auth = Authority(approved=True)
    broker = BrowserNetworkBroker(
        binding=binding(), allowed_origins=frozenset({"https://example.com"}), authority=auth
    )
    stops = []

    async def terminate():
        stops.append("terminated")

    class Driver(Executor):
        async def execute(self, action, *, scope=None):
            frame = await super().execute(action)
            if fault == "revoked_after_frame":
                auth.revoked = True
            if fault == "lost_reply":
                await worker._channel.close()
            return frame

    worker = ConnectedBrowserWorker(
        binding(owner_id="other") if fault == "wrong_owner" else binding()
    )
    driver = Driver()
    task = asyncio.create_task(worker.serve(right, driver))
    host = await ConnectedBrowserExecutor.connect(
        left, binding=binding(), broker=broker, terminate=terminate
    )
    try:
        if fault == "wrong_owner":
            with pytest.raises(BrowserRefused, match="EXECUTOR_REFUSED"):
                await host.initialize()
            assert "initialize" not in driver.calls
        else:
            await host.initialize()
            action = BrowserAction(operation="observe", sequence=1, control_epoch=1)
            if fault == "none":
                assert (await host.execute(action)).sequence == 1
            else:
                code = "BINDING_REFUSED" if fault == "revoked_after_frame" else "OUTCOME_UNCERTAIN"
                with pytest.raises(BrowserRefused, match=code):
                    await host.execute(action)
    finally:
        await asyncio.gather(host.close(), host.close())
        await asyncio.wait_for(task, 1)
    assert stops == ["terminated"]
    assert driver.calls[-1] == "close"
    assert broker._closed and host._watcher.done()
    assert left.fileno() == right.fileno() == -1


async def test_connected_worker_network_binds_owner_and_sanitizes_private_errors():
    import httpcore

    from hushh_mcp.services.pod_browser.connected_executor import (
        ConnectedBrowserExecutor,
        ConnectedBrowserWorker,
    )
    from hushh_mcp.services.pod_browser.contracts import BrowserAction, BrowserRequest
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
    from tests.helpers.pod_browser import Authority, Executor, binding

    left, right = socket.socketpair()
    auth = Authority(approved=True)
    broker = BrowserNetworkBroker(
        binding=binding(), allowed_origins=frozenset({"https://example.com"}), authority=auth
    )

    class Pool:
        calls = 0

        async def handle_async_request(self, request):
            self.calls += 1
            return httpcore.Response(200, headers=[(b"content-type", b"text/plain")], content=b"ok")

        async def aclose(self):
            pass

    await broker._pool.aclose()
    pool = broker._pool = Pool()
    worker = ConnectedBrowserWorker(binding())

    class Driver(Executor):
        async def execute(self, action, *, scope=None):
            request = BrowserRequest(url="https://example.com/", method="GET")
            assert (await worker.fetch(request)).body == b"ok"
            changed = request.model_dump(mode="json")
            response = await worker._channel.exchange(
                {"binding": binding(incarnation="old").model_dump(mode="json"), "request": changed}
            )
            assert response == {"error": "BROWSER_NETWORK_REFUSED"}
            if action.sequence == 2:
                raise RuntimeError("private-password-cookie-page-content")
            return await super().execute(action)

    async def terminate():
        pass

    driver = Driver()
    serving = asyncio.create_task(worker.serve(right, driver))
    host = await ConnectedBrowserExecutor.connect(
        left, binding=binding(), broker=broker, terminate=terminate
    )
    try:
        await host.initialize()
        assert (
            await host.execute(BrowserAction(operation="observe", sequence=1, control_epoch=1))
        ).sequence == 1
        with pytest.raises(BrowserRefused, match="^BROWSER_EXECUTOR_REFUSED$"):
            await host.execute(BrowserAction(operation="observe", sequence=2, control_epoch=1))
        assert pool.calls == 2  # the two forged incarnation requests never reached the network
    finally:
        await host.close()
        await asyncio.wait_for(serving, 1)


async def test_connected_worker_bounds_and_serializes_a_page_subresource_burst():
    from hushh_mcp.services.pod_browser.connected_executor import ConnectedBrowserWorker
    from hushh_mcp.services.pod_browser.connected_transport import ConnectedBrowserTransport
    from hushh_mcp.services.pod_browser.contracts import BrowserRequest, BrowserResponse
    from tests.helpers.pod_browser import binding

    left, right = socket.socketpair()
    entered, release = asyncio.Event(), asyncio.Event()
    calls = 0

    async def fetch(_payload):
        nonlocal calls
        calls += 1
        entered.set()
        await release.wait()
        return BrowserResponse(status=200, headers=(), body=b"asset").model_dump(mode="json")

    host = await ConnectedBrowserTransport.connect(left, fetch)
    worker = ConnectedBrowserWorker(binding())
    worker._channel = await ConnectedBrowserTransport.connect(right, fetch)
    requests = [
        asyncio.create_task(worker.fetch(BrowserRequest(url="https://example.com/a", method="GET")))
        for _ in range(6)
    ]
    try:
        await asyncio.wait_for(entered.wait(), 1)
        release.set()
        results = await asyncio.wait_for(asyncio.gather(*requests), 2)
        assert all(response.body == b"asset" for response in results)
        assert calls == 6
    finally:
        release.set()
        await asyncio.gather(host.close(), worker._channel.close())
        await asyncio.gather(*requests, return_exceptions=True)


@pytest.mark.parametrize("method,body", [("GET", b""), ("POST", b"synthetic")])
async def test_broker_supplies_authoritative_http_framing(method, body):
    import httpcore

    from hushh_mcp.services.pod_browser.contracts import BrowserRequest
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
    from tests.helpers.pod_browser import Authority, binding

    auth = Authority(approved=True)
    broker = BrowserNetworkBroker(
        binding=binding(), allowed_origins=frozenset({"https://example.com"}), authority=auth
    )
    await broker._pool.aclose()
    # Exercise httpcore's real HTTP/1.1 serializer, without external sockets.
    broker._pool = httpcore.AsyncConnectionPool(
        network_backend=httpcore.AsyncMockBackend(
            [b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"]
        )
    )
    try:
        response = await broker.fetch(
            BrowserRequest(url="https://example.com/", method=method, body=body)
        )
        assert response.status == 200 and response.body == b"ok"
    finally:
        await broker.close()


@pytest.mark.parametrize("revoke_before_network", [False, True])
async def test_private_entry_bridge_scrubs_worker_buffers_and_rechecks_before_network(
    revoke_before_network,
):
    import time

    import httpcore

    from hushh_mcp.services.pod_browser.connected_executor import (
        ConnectedBrowserExecutor,
        ConnectedBrowserWorker,
    )
    from hushh_mcp.services.pod_browser.contracts import (
        BrowserAction,
        BrowserExecutionScope,
        BrowserRequest,
    )
    from hushh_mcp.services.pod_browser.credential_contracts import (
        CredentialLease,
        CredentialUseRequest,
    )
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
    from tests.helpers.pod_browser import Authority, Executor, binding

    bound = binding(expires_at=int(time.time()) + 600)
    left, right = socket.socketpair()
    broker = BrowserNetworkBroker(
        binding=bound,
        allowed_origins=frozenset({"https://example.com"}),
        authority=Authority(approved=True),
    )

    class Pool:
        calls = 0

        async def handle_async_request(self, request):
            self.calls += 1
            return httpcore.Response(200, content=b"ok")

        async def aclose(self):
            pass

    await broker._pool.aclose()
    pool = broker._pool = Pool()
    worker = ConnectedBrowserWorker(bound)
    worker_leases = []

    class Driver(Executor):
        refuse_target = True

        async def verify_credential_targets(self, request):
            if self.refuse_target:
                raise BrowserRefused("BROWSER_CREDENTIAL_TARGET_REFUSED")

        async def fill_credentials(self, request, lease, *, scope, check):
            worker_leases.append(lease)
            await check()
            assert lease.password == bytearray(b"synthetic-private-password")
            await worker.fetch(
                BrowserRequest(
                    url="https://example.com/session",
                    method="POST",
                    body=b"synthetic-form",
                    scope=scope,
                )
            )
            return {"submitted": True, "cleared": True}

    driver = Driver()
    serving = asyncio.create_task(worker.serve(right, driver))

    async def terminate():
        pass

    host = await ConnectedBrowserExecutor.connect(
        left, binding=bound, broker=broker, terminate=terminate
    )
    scope = BrowserExecutionScope(
        sequence=1, control_epoch=2, actor="agent", deadline_at=time.time() + 20
    )
    host.bind_scope_validator(
        lambda candidate: candidate.require_action(
            BrowserAction(
                operation="click",
                sequence=scope.sequence,
                control_epoch=scope.control_epoch,
                x=10,
                y=70,
            ),
            bound,
        )
    )
    request = CredentialUseRequest(
        operation_id="credential_bridge",
        handle="sec_" + "a" * 16,
        origin="https://example.com",
        control_epoch=1,
        targets={
            "username": {"x": 10, "y": 10},
            "password": {"x": 10, "y": 40},
            "submit": {"x": 10, "y": 70},
        },
    )
    checks = 0

    async def current():
        nonlocal checks
        checks += 1
        if revoke_before_network and checks > 1:
            raise BrowserRefused("BROWSER_CREDENTIAL_REVISION_STALE")

    lease = CredentialLease(
        bytearray(b"synthetic-user"), bytearray(b"synthetic-private-password"), current
    )
    try:
        await host.initialize()
        with pytest.raises(BrowserRefused, match="CREDENTIAL_TARGET_REFUSED"):
            await host.verify_credential_targets(request)
        with pytest.raises(BrowserRefused, match="CREDENTIAL_TARGET_REFUSED"):
            await host.prepare_credential_lease(request)
        assert "close" not in driver.calls  # pre-effect refusal preserves manual fallback
        driver.refuse_target = False
        await host.verify_credential_targets(request)
        public = await host.prepare_credential_lease(request)
        from uuid import uuid4

        from hushh_mcp.services import pod_sealed_envelope as sealed
        from hushh_mcp.services.pod_browser.credential_transient import PURPOSE

        lease.username.clear()
        lease.password.clear()
        lease.envelope = sealed.seal(
            {"username": "synthetic-user", "password": "synthetic-private-password"},
            purpose=PURPOSE,
            pod_public_key_raw=sealed.b64url_decode(public["public_key"], length=32),
            aad={
                "purpose": PURPOSE.name,
                "ownerId": bound.owner_id,
                "credentialId": request.handle,
                "recordRevision": 1,
                "sourceContentRevision": 1,
                "sourceManifestRevision": 1,
                "podId": bound.pod_id,
                "leaseKeyId": public["id"],
                "taskId": bound.task_id,
                "incarnation": bound.incarnation,
                "controlEpoch": request.control_epoch,
                "origin": request.origin,
                "operationId": request.operation_id,
                "expiresAt": min(int(time.time()) + 60, public["expires_at"]),
                "nonce": str(uuid4()),
            },
        )
        if revoke_before_network:
            with pytest.raises(BrowserRefused):
                await host.fill_credentials(request, lease, scope=scope, check=current)
        else:
            assert await host.fill_credentials(request, lease, scope=scope, check=current) == {
                "submitted": True,
                "cleared": True,
            }
        assert pool.calls == (0 if revoke_before_network else 1)
        assert worker_leases
        assert all(not any(item.password) and not any(item.username) for item in worker_leases)
        assert broker._credential_check is None and host._scope is None
        assert "type" not in driver.calls and "observe" not in driver.calls
    finally:
        lease.clear()
        await host.close()
        await asyncio.wait_for(serving, 1)


@pytest.mark.parametrize(
    "shadow_kind",
    ["open", "user-agent", "closed", "unknown", "missing", "iframe", "embedded_document"],
)
async def test_private_entry_observation_refuses_unverifiable_shadow_roots(shadow_kind):
    from hushh_mcp.services.pod_browser.playwright_credentials import require_clear_inputs

    class CDP:
        async def send(self, method, params):
            if method == "DOM.getDocument":
                assert params == {"depth": -1, "pierce": True}
                if shadow_kind == "missing":
                    return {}
                if shadow_kind == "iframe":
                    return {"root": {"nodeType": 9, "children": [{"nodeName": "IFRAME"}]}}
                if shadow_kind == "embedded_document":
                    return {
                        "root": {"nodeType": 9, "children": [{"contentDocument": {"nodeType": 9}}]}
                    }
                return {
                    "root": {
                        "nodeType": 9,
                        "children": [{"shadowRoots": [{"shadowRootType": shadow_kind}]}],
                    }
                }
            if method == "Page.createIsolatedWorld":
                return {"executionContextId": 1}
            assert method == "Runtime.evaluate"
            return {"result": {"value": True}}

    if shadow_kind in ("open", "user-agent"):
        await require_clear_inputs(None, cdp=CDP(), frame_id="top", private_entry=True)
    else:
        # A page-world traversal returning true cannot attest closed/unknown roots.
        with pytest.raises(BrowserRefused, match="SECRET_OBSERVATION_UNVERIFIABLE"):
            await require_clear_inputs(None, cdp=CDP(), frame_id="top", private_entry=True)
    # The same clear-field page remains eligible for explicit owner handback.
    await require_clear_inputs(None, cdp=CDP(), frame_id="top")


async def test_credential_fill_skips_hub_recheck_on_static_subresources_and_passes_no_wait_after():
    import hashlib
    import time
    from types import SimpleNamespace

    from hushh_mcp.services.pod_browser.contracts import (
        BrowserBinding,
        BrowserExecutionScope,
        BrowserNetworkPermit,
        BrowserRequest,
    )
    from hushh_mcp.services.pod_browser.credential_contracts import (
        CredentialDescriptor,
        CredentialLease,
        CredentialUseRequest,
    )
    from hushh_mcp.services.pod_browser.credential_network import CredentialSubmission
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
    from hushh_mcp.services.pod_browser.playwright_credentials import PrivateEntryTargets

    binding = BrowserBinding(
        owner_id="owner",
        pod_id="pod",
        incarnation="inc",
        task_id="browser_" + "d" * 32,
        environment="development",
        expires_at=int(time.time()) + 600,
    )
    scope = BrowserExecutionScope(
        sequence=2, control_epoch=2, actor="agent", deadline_at=int(time.time()) + 60
    )

    class Authority:
        async def check_binding(self, _binding):
            return None

        async def check_no_pending_dispatch(self, _binding):
            return None

        async def authorize_request(self, _binding, _request, _commitment):
            return BrowserNetworkPermit(effect_receipt_required=False)

        async def authorize_credential_request(self, _binding, _request, _commitment, _cred):
            return BrowserNetworkPermit(effect_receipt_required=True)

        async def journal_dispatch(self, _binding, _request, _commitment):
            return None

        async def settle_dispatch(self, _binding, _request, _commitment, *, uncertain):
            return None

    class FakeResponse:
        status = 200
        headers = [(b"content-type", b"text/css")]

        async def aiter_stream(self):
            yield b"body {}"

        async def aclose(self):
            return None

    class FakePool:
        async def handle_async_request(self, _req):
            return FakeResponse()

        async def aclose(self):
            return None

    broker = BrowserNetworkBroker(
        binding=binding,
        allowed_origins=frozenset({"https://example.com"}),
        authority=Authority(),
    )
    broker._pool = FakePool()
    broker.bind_scope_validator(lambda _s: None)

    rechecks = 0

    async def count_recheck():
        nonlocal rechecks
        rechecks += 1

    request = CredentialUseRequest(
        operation_id="credential_" + "e" * 32,
        handle="sec_" + "1" * 16,
        origin="https://example.com",
        control_epoch=1,
        targets={
            "username": {"x": 10, "y": 10},
            "password": {"x": 10, "y": 40},
            "submit": {"x": 10, "y": 70},
        },
    )
    submission = CredentialSubmission(
        binding,
        CredentialDescriptor(handle=request.handle, origin=request.origin, record_revision=1),
        request,
        scope,
        {
            "action_url": "https://example.com/authenticate",
            "encoding": "application/x-www-form-urlencoded",
        },
        count_recheck,
    )
    broker.bind_credential_authority(submission)
    broker.bind_credential_check(count_recheck)
    try:
        # Pre-completion GETs still recheck live credential authority before IO.
        await broker.fetch(
            BrowserRequest(
                url="https://example.com/css/login.css",
                method="GET",
                body=b"",
                headers=(),
                scope=scope,
            )
        )
        assert rechecks == 1

        body = b"username=tomsmith&password=pw"
        await broker.fetch(
            BrowserRequest(
                url="https://example.com/authenticate",
                method="POST",
                body=body,
                headers=(("Content-Type", "application/x-www-form-urlencoded"),),
                scope=scope,
            ),
            credential_proof={
                "kind": "submit",
                "operation_id": request.operation_id,
                "request_id": "req-1",
                "action_url": "https://example.com/authenticate",
                "body_sha256": hashlib.sha256(body).hexdigest(),
            },
        )
        assert submission.completed is True
        assert rechecks == 3

        # Once the credential POST + redirects have completed, static GET subresources
        # on the landing page do not repeat remote hub rechecks per asset.
        await broker.fetch(
            BrowserRequest(
                url="https://example.com/css/app.css",
                method="GET",
                body=b"",
                headers=(),
                scope=scope,
            )
        )
        assert rechecks == 3
    finally:
        await broker.close()

    click_kwargs: list[dict] = []

    class FakeElement:
        def __init__(self):
            self.filled: list[str] = []

        async def fill(self, value: str):
            self.filled.append(value)

        async def click(self, **kwargs):
            click_kwargs.append(kwargs)

    targets = PrivateEntryTargets(
        SimpleNamespace(url="https://example.com/login"),
        request,
        navigation_cleanup=SimpleNamespace(arm=lambda _req: asyncio.sleep(0)),
    )
    targets.elements = {
        "username": FakeElement(),
        "password": FakeElement(),
        "submit": FakeElement(),
    }
    targets.recheck = lambda: asyncio.sleep(0)  # type: ignore[method-assign]
    lease = CredentialLease(bytearray(b"tomsmith"), bytearray(b"secret"), lambda: asyncio.sleep(0))
    try:
        await targets.fill_submit(lease, check=lambda: asyncio.sleep(0))
    finally:
        lease.clear()
    assert click_kwargs == [{"no_wait_after": True}]


async def test_trusted_value_retries_once_with_refreshed_main_frame_id_after_navigation():
    from hushh_mcp.services.pod_browser.playwright_secret_cleanup import trusted_value

    worlds: list[str] = []

    class SwappingCdp:
        def __init__(self, *, fail_twice: bool = False) -> None:
            self.fail_twice = fail_twice
            self.attempts = 0

        async def send(self, method: str, params: dict | None = None):
            if method == "Page.getFrameTree":
                return {"frameTree": {"frame": {"id": "frame-after-redirect"}}}
            if method == "Page.createIsolatedWorld":
                assert params is not None
                worlds.append(params["frameId"])
                self.attempts += 1
                if self.attempts == 1 or self.fail_twice:
                    raise RuntimeError("Execution context was destroyed")
                return {"executionContextId": 77}
            if method == "Runtime.evaluate":
                return {"result": {"value": True}}
            raise AssertionError(method)

    assert await trusted_value(SwappingCdp(), "frame-before-redirect", "x => x", True) is True
    assert worlds == ["frame-before-redirect", "frame-after-redirect"]

    with pytest.raises(RuntimeError, match="Execution context was destroyed"):
        await trusted_value(SwappingCdp(fail_twice=True), "frame-before-redirect", "x => x", True)
