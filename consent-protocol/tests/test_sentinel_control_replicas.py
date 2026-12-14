# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Sentinel runs as several replicas behind one load-balanced control address.

A control call reaches only one replica, so the calls that change lease records are repeated
until every replica has applied them. Otherwise a pod is known to one replica and refused as
"unclaimed" by the other, which showed up as intermittent proxy errors on Gmail reads.
"""

from __future__ import annotations

import http.client
import secrets
import threading
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from hushh_mcp.services.agent_sandbox.k8s_claim_allocator import (
    SENTINEL_REPLICA_HEADER,
    SentinelControlClient,
)
from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import SentinelProxyRuntime

_SHARED_SECRET = secrets.token_hex(16)


def _control_secret() -> str:
    return _SHARED_SECRET


POD_IP = "10.111.128.77"


def _replica(name: str) -> SentinelProxyRuntime:
    runtime = SentinelProxyRuntime(
        hmac_key=b"S" * 32,
        control_token=_control_secret(),
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        replica_id=name,
    )
    runtime.start_background()
    return runtime


class _Balancer:
    """A load balancer in front of control ports. `pick` decides the backend for each request."""

    def __init__(
        self,
        ports: list[int],
        pick: Callable[[int], int],
        *,
        name_replicas: bool = True,
    ) -> None:
        outer = self
        self.requests = 0
        self.hits: list[int] = []

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return None

            def _forward(self) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length > 0 else None
                outer.requests += 1
                backend = ports[pick(outer.requests - 1) % len(ports)]
                outer.hits.append(backend)
                conn = http.client.HTTPConnection("127.0.0.1", backend, timeout=5)
                try:
                    headers = {
                        key: value
                        for key, value in self.headers.items()
                        if key.lower() not in {"host", "content-length", "connection"}
                    }
                    if raw is not None:
                        headers["Content-Length"] = str(len(raw))
                    conn.request(self.command, self.path, body=raw, headers=headers)
                    answer = conn.getresponse()
                    payload = answer.read()
                    self.send_response(answer.status)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    replica = answer.getheader(SENTINEL_REPLICA_HEADER)
                    if replica and name_replicas:
                        self.send_header(SENTINEL_REPLICA_HEADER, replica)
                    self.end_headers()
                    self.wfile.write(payload)
                finally:
                    conn.close()

            do_GET = do_POST = do_PUT = do_DELETE = _forward  # noqa: N815

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


def _client(balancer: _Balancer) -> SentinelControlClient:
    return SentinelControlClient(base_url=balancer.url, control_token=_control_secret())


def test_a_lease_reaches_every_replica_even_when_the_balancer_alternates() -> None:
    first, second = _replica("replica-a"), _replica("replica-b")
    balancer = _Balancer([first.control_port, second.control_port], lambda n: n)
    try:
        client = _client(balancer)
        assert client.set_lease_policy_with_ip(
            lease_id="lease_x", owner_id="owner_x", pod_ip=POD_IP, domain_rules={"*": "allow"}
        )
        for replica in (first, second):
            assert replica.lease_for_ip(POD_IP) == ("lease_x", "owner_x")
            assert replica.effective_policy_for_lease("lease_x")["*"] == "allow"

        assert client.delete_lease("lease_x")
        for replica in (first, second):
            assert replica.lease_for_ip(POD_IP) is None
            assert "lease_x" not in replica._lease_policies
    finally:
        balancer.close()
        first.stop()
        second.stop()


def test_a_balancer_that_keeps_choosing_one_replica_still_succeeds_and_stops_trying() -> None:
    first, second = _replica("replica-a"), _replica("replica-b")
    balancer = _Balancer([first.control_port, second.control_port], lambda _n: 0)
    try:
        client = _client(balancer)
        assert client.set_lease_policy_with_ip(
            lease_id="lease_y", owner_id="owner_y", pod_ip=POD_IP, domain_rules={}
        )
        assert first.lease_for_ip(POD_IP) == ("lease_y", "owner_y")
        assert second.lease_for_ip(POD_IP) is None
        # It tried again a bounded number of times, then left the rest to the next lease sync.
        assert balancer.requests == SentinelControlClient.DEFAULT_SPREAD_ATTEMPTS
    finally:
        balancer.close()
        first.stop()
        second.stop()


def test_a_sentinel_that_does_not_name_its_replica_is_called_once() -> None:
    only = _replica("replica-only")
    balancer = _Balancer([only.control_port], lambda n: n, name_replicas=False)
    try:
        assert _client(balancer).set_lease_policy_with_ip(
            lease_id="lease_z", owner_id="owner_z", pod_ip=POD_IP, domain_rules={}
        )
        assert balancer.requests == 1
        assert only.lease_for_ip(POD_IP) == ("lease_z", "owner_z")
    finally:
        balancer.close()
        only.stop()


def test_a_single_replica_deployment_needs_no_extra_calls_when_told_so() -> None:
    only = _replica("replica-only")
    balancer = _Balancer([only.control_port], lambda n: n)
    try:
        client = SentinelControlClient(
            base_url=balancer.url, control_token=_control_secret(), expected_replicas=1
        )
        assert client.delete_lease("lease_unknown")
        assert balancer.requests == 1
    finally:
        balancer.close()
        only.stop()


def test_retirement_requires_all_replicas_and_can_retry_after_a_partial_response():
    first, second = _replica("a"), _replica("b")
    balancer = _Balancer([first.control_port, second.control_port], lambda n: 0 if n < 8 else n % 2)
    try:
        for server in (first, second):
            server.set_lease_policy("old", {}, owner_id="owner", pod_ip=POD_IP)
        client = _client(balancer)
        with pytest.raises(RuntimeError, match="retirement unconfirmed"):
            client.delete_lease("old")
        assert balancer.requests == 8
        assert first.lease_for_ip(POD_IP) is None
        assert second.lease_for_ip(POD_IP) == ("old", "owner")
        first.set_lease_policy("new", {}, owner_id="owner", pod_ip=POD_IP)
        assert client.delete_lease("old")
        assert first.lease_for_ip(POD_IP) == ("new", "owner")
        assert second.lease_for_ip(POD_IP) is None
    finally:
        balancer.close()
        first.stop()
        second.stop()


@pytest.mark.parametrize(
    "receipt",
    [
        {"deleted": True, "lease_id": "other"},
        {"deleted": "yes", "lease_id": "old"},
        {"deleted": False, "lease_id": "old"},
        {"deleted": True},
    ],
)
def test_retirement_checks_each_receipt(monkeypatch, receipt):
    client = SentinelControlClient(
        base_url="https://example.invalid", control_token=_control_secret(), expected_replicas=1
    )
    monkeypatch.setattr(client, "_call_named", lambda *_: (receipt, "a"))
    with pytest.raises(RuntimeError, match="retirement unconfirmed"):
        client.delete_lease("old")


@pytest.mark.parametrize("operation", ["policy", "mint"])
def test_retirement_rejects_late_policy_and_grant_writes(operation):
    server = _replica("named")
    client = SentinelControlClient(
        base_url=f"http://127.0.0.1:{server.control_port}",
        control_token=_control_secret(),
        expected_replicas=1,
    )
    try:
        server.delete_lease("old")
        server.set_lease_policy("new", {}, owner_id="owner", pod_ip=POD_IP)
        with pytest.raises(RuntimeError, match="409"):
            if operation == "policy":
                client.set_lease_policy_with_ip(
                    lease_id="old", owner_id="owner", pod_ip=POD_IP, domain_rules={}
                )
            else:
                client.mint_model_surrogate(lease_id="old", owner_id="owner", pod_ip=POD_IP)
        assert server.lease_for_ip(POD_IP) == ("new", "owner")
    finally:
        server.stop()


@pytest.mark.parametrize("replicas", [1, 2])
def test_unnamed_receipt_cannot_prove_multi_replica_retirement(monkeypatch, replicas):
    client = SentinelControlClient(
        base_url="https://example.invalid",
        control_token=_control_secret(),
        expected_replicas=replicas,
    )
    monkeypatch.setattr(
        client, "_call_named", lambda *_: ({"deleted": True, "lease_id": "old"}, "")
    )
    if replicas == 1:
        assert client.delete_lease("old")
    else:
        with pytest.raises(RuntimeError, match="retirement unconfirmed"):
            client.delete_lease("old")
