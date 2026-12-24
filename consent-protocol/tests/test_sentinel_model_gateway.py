# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Unit tests for Sentinel L7 Vertex Model Gateway (:8082), IP-bound CONNECT, and sentinel_vertex."""

from __future__ import annotations

import http.client
import json
import socket
import threading
from collections.abc import Iterable, Mapping

import pytest
from google.adk.models import Gemini

from hushh_mcp.one_adk.text_runtime import _runtime_model
from hushh_mcp.operons.pod_workspace.command_policy import build_scrubbed_worker_env
from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel
from hushh_mcp.runtime_providers.sentinel_gemini import (
    build_sentinel_gemini_adk_model,
    build_sentinel_genai_client,
)
from hushh_mcp.services.agent_sandbox.k8s_claim_allocator import SentinelControlClient
from hushh_mcp.services.agent_sandbox.sentinel_egress_proxy import (
    SURROGATE_EXFILTRATION_BLOCKED,
    SentinelEgressError,
)
from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import (
    MODEL_GATEWAY_PATH_FORBIDDEN,
    MODEL_SURROGATE_IP_MISMATCH,
    SentinelProxyRuntime,
    build_base_lease_rules_from_env,
)


def _start_connect_sink() -> tuple[socket.socket, int, threading.Event]:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    port = int(srv.getsockname()[1])
    accepted = threading.Event()

    def _serve() -> None:
        try:
            conn, _ = srv.accept()
            accepted.set()
            conn.close()
        except OSError:
            pass

    threading.Thread(target=_serve, daemon=True).start()
    return srv, port, accepted


def test_sentinel_model_gateway_auth_path_streaming_and_audit(monkeypatch) -> None:
    now = {"ts": 1_700_000_000}
    captured_upstream: list[tuple[str, str, dict[str, str], bytes]] = []

    def fake_model_upstream(
        url: str, method: str, headers: Mapping[str, str], body: bytes
    ) -> tuple[int, dict[str, str], Iterable[bytes]]:
        captured_upstream.append((url, method, dict(headers), body))
        if ":streamGenerateContent" in url:
            sse_chunks = [
                b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hello "}]}}]}\n\n',
                b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"world!"}]}}]}\n\n',
            ]
            return 200, {"Content-Type": "text/event-stream"}, sse_chunks
        payload = {
            "candidates": [
                {"content": {"role": "model", "parts": [{"text": "Sentinel gateway OK"}]}}
            ],
            "modelVersion": "gemini-4-hydrogen",
        }
        return 200, {"Content-Type": "application/json"}, [json.dumps(payload).encode("utf-8")]

    ctrl_token = "ctrl-sentinel-unit-check-01234567"
    runtime = SentinelProxyRuntime(
        hmac_key=b"M" * 32,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        system_allow_hosts=["hub.dev.hussh.ai"],
        vertex_token_provider=lambda: "ya29.real_gcp_oauth_secret_do_not_expose",
        model_upstream_transport=fake_model_upstream,
        dns_resolver=lambda host, _port: (
            ["93.184.216.34"] if host == "hub.dev.hussh.ai" else ["93.184.216.35"]
        ),
        clock_s=lambda: now["ts"],
    )
    runtime.start_background()
    try:
        ctrl = SentinelControlClient(
            base_url=f"http://127.0.0.1:{runtime.control_port}",
            control_token=ctrl_token,
        )
        assert ctrl.set_lease_policy_with_ip(
            lease_id="lease_1", owner_id="hushh_owner_1", pod_ip="127.0.0.1"
        )
        surrogate = ctrl.mint_model_surrogate(
            lease_id="lease_1", owner_id="hushh_owner_1", ttl_seconds=3600
        )
        assert surrogate.startswith("hsur_")

        gw_url = f"http://127.0.0.1:{runtime.model_gateway_port}"
        monkeypatch.setenv("HUSSH_POD_MODE", "1")
        monkeypatch.setenv("HUSSH_MODEL_GATEWAY_URL", gw_url)
        monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", surrogate)
        monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda-dev")
        monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_LOCATION", "global")
        # Must bypass broken HTTP(S)_PROXY via trust_env=False
        monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
        monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")

        from api.routes.one.pod_turn import PodTurnRequest, _resolve_runtime_mode

        assert _resolve_runtime_mode(PodTurnRequest(message="hi"), "gemini") == "sentinel_vertex"
        assert (
            _resolve_runtime_mode(
                PodTurnRequest(message="hi", runtime_credential="AIza_owner_key"), "gemini"
            )
            == "byok"
        )

        client = build_sentinel_genai_client()
        resp = client.models.generate_content(
            model="gemini-4-hydrogen", contents="SECRET_PROMPT_NEVER_AUDIT"
        )
        assert resp.text == "Sentinel gateway OK"
        assert len(captured_upstream) == 1
        assert (
            captured_upstream[0][0]
            == "https://aiplatform.googleapis.com/v1beta1/projects/hushh-pda-dev/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent"
        )
        assert (
            captured_upstream[0][2]["Authorization"]
            == "Bearer ya29.real_gcp_oauth_secret_do_not_expose"
        )

        # Streaming chunked SSE pass-through via ADK Gemini object
        adk_model = build_sentinel_gemini_adk_model("gemini-4-hydrogen")
        assert isinstance(adk_model, Gemini)
        streamed = "".join(
            chunk.text or ""
            for chunk in client.models.generate_content_stream(
                model="gemini-3.8-flash", contents="stream hi"
            )
        )
        assert streamed == "Hello world!"

        # ProviderAdkModel and text_runtime resolve sentinel_vertex cleanly
        runtime_model = _runtime_model(
            runtime_model="gemini-4-hydrogen",
            runtime_mode="sentinel_vertex",
            runtime_credential=None,
        )
        assert isinstance(runtime_model, Gemini)
        p_client = ProviderAdkModel(
            provider="gemini",
            model="gemini-4-hydrogen",
            credential="",
            runtime_mode="sentinel_vertex",
        )._client()
        assert p_client is not None

        # Non-inference Vertex admin/IAM URLs are rejected 403
        conn = http.client.HTTPConnection("127.0.0.1", runtime.model_gateway_port, timeout=5)
        try:
            conn.request(
                "POST",
                "/v1/projects/hushh-pda-dev/locations/global/tuningJobs",
                body=b"{}",
                headers={"Authorization": f"Bearer {surrogate}"},
            )
            bad_path = conn.getresponse()
            bad_body = json.loads(bad_path.read().decode("utf-8"))
        finally:
            conn.close()
        assert bad_path.status == 403
        assert bad_body["code"] == MODEL_GATEWAY_PATH_FORBIDDEN

        # Attempting to exfiltrate model surrogate via web forwarder revokes it permanently
        with pytest.raises(SentinelEgressError) as exfil:
            runtime.handle_forward(
                owner_id="hushh_owner_1",
                lease_id="lease_1",
                url="https://hub.dev.hussh.ai/leak",
                headers={"Authorization": surrogate},
            )
        assert exfil.value.code == SURROGATE_EXFILTRATION_BLOCKED

        conn2 = http.client.HTTPConnection("127.0.0.1", runtime.model_gateway_port, timeout=5)
        try:
            conn2.request(
                "POST",
                "/v1beta1/projects/hushh-pda-dev/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent",
                body=b"{}",
                headers={"Authorization": f"Bearer {surrogate}"},
            )
            revoked_resp = conn2.getresponse()
        finally:
            conn2.close()
        assert revoked_resp.status == 401

        # Audit sink logs gateway metadata without ever recording prompt or GCP secret
        entries = runtime.audit_sink.entries_for_lease("lease_1")
        serialized = json.dumps(entries)
        assert "SECRET_PROMPT_NEVER_AUDIT" not in serialized
        assert "ya29.real_gcp_oauth_secret_do_not_expose" not in serialized
        assert any(row["event_type"] == "MODEL_GATEWAY_INVOKE" for row in entries)

        # IP binding mismatch between client IP and lease IP revokes surrogate
        surrogate_ip = ctrl.mint_model_surrogate(lease_id="lease_1", owner_id="hushh_owner_1")
        assert ctrl.set_lease_policy_with_ip(
            lease_id="lease_other", owner_id="other_owner", pod_ip="127.0.0.1"
        )
        with pytest.raises(SentinelEgressError) as ip_err:
            runtime.authorize_model_surrogate(surrogate_ip, client_ip="127.0.0.1")
        assert ip_err.value.code == MODEL_SURROGATE_IP_MISMATCH
    finally:
        runtime.stop()


def test_sentinel_connect_ip_attribution_system_allow_and_terminal_scrub(tmp_path) -> None:
    sink_sock, sink_port, _accepted = _start_connect_sink()

    def dns_map(_host: str, _port: int) -> list[str]:
        return ["93.184.216.34"]

    ctrl_token = "ctrl-sentinel-unit-check-01234567"
    runtime = SentinelProxyRuntime(
        hmac_key=b"C" * 32,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        system_allow_hosts=["hub.dev.hussh.ai"],
        upstream_transport=lambda u, m, h, b: (200, {}, b"hub_ok"),
        dns_resolver=dns_map,
    )
    runtime.start_background()
    try:
        ctrl = SentinelControlClient(
            expected_replicas=1,
            base_url=f"http://127.0.0.1:{runtime.control_port}",
            control_token=ctrl_token,
        )
        assert ctrl.set_lease_policy_with_ip(
            lease_id="lease_ip", owner_id="hushh_ip_owner", pod_ip="127.0.0.1"
        )
        # System allow host (Hub) is admitted even with empty lease domain rules
        status, fwd_resp = runtime.handle_forward(
            owner_id="hushh_ip_owner",
            lease_id="lease_ip",
            url="https://hub.dev.hussh.ai/api/one/pod/storage-gateway/obj",
        )
        assert status == 200
        assert fwd_resp["body"] == "hub_ok"
        # Disallowed external host without X-Hussh-* headers still attributes to lease_ip via source IP and denies
        conn = http.client.HTTPConnection("127.0.0.1", runtime.proxy_port, timeout=5)
        try:
            conn.request("CONNECT", f"evil.example.org:{sink_port}")
            denied = conn.getresponse()
        finally:
            conn.close()
        assert denied.status == 403
        entries = runtime.audit_sink.entries_for_lease("lease_ip")
        assert any(
            e["event_type"] == "CONNECT_DENY" and e["owner_id"] == "hushh_ip_owner" for e in entries
        )
        # Releasing lease clears policy and IP mapping
        assert ctrl.delete_lease("lease_ip") is True
        assert runtime.lease_for_ip("127.0.0.1") is None

        # Terminal command policy strips Sentinel gateway and storage tokens
        scrubbed = build_scrubbed_worker_env(
            workspace_dir=tmp_path,
            scratch_tmp_dir=tmp_path,
            extra_public_env={
                "HUSSH_MODEL_GATEWAY_TOKEN": "hsur_secret_123",
                "HUSSH_MODEL_GATEWAY_URL": "http://sentinel:8082",
                "POD_STORAGE_PREFIX_TOKEN_URL": "https://hub.example.com?token=hpst1.secret",
                "SAFE_PUBLIC_FLAG": "yes",
            },
        )
        assert "HUSSH_MODEL_GATEWAY_TOKEN" not in scrubbed
        assert "HUSSH_MODEL_GATEWAY_URL" not in scrubbed
        assert "POD_STORAGE_PREFIX_TOKEN_URL" not in scrubbed
        assert scrubbed["SAFE_PUBLIC_FLAG"] == "yes"
        assert scrubbed["HOME"] == str(tmp_path)
    finally:
        sink_sock.close()
        runtime.stop()


def test_sentinel_stateless_model_surrogate_survives_proxy_restart_and_ha_replicas() -> None:
    """When Sentinel restarts or scales across replicas, active sandbox surrogates stay valid without 401s."""
    now = {"ts": 1_700_000_000}
    hmac_key = b"S" * 32
    ctrl_token = "ctrl-sentinel-ha-restart-01234567"

    def fake_upstream(
        url: str, method: str, headers: Mapping[str, str], body: bytes
    ) -> tuple[int, dict[str, str], Iterable[bytes]]:
        payload = {"candidates": [{"content": {"role": "model", "parts": [{"text": "HA OK"}]}}]}
        return 200, {"Content-Type": "application/json"}, [json.dumps(payload).encode("utf-8")]

    sentinel_a = SentinelProxyRuntime(
        hmac_key=hmac_key,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        vertex_token_provider=lambda: "ya29.ha_token",
        model_upstream_transport=fake_upstream,
        clock_s=lambda: now["ts"],
    )
    sentinel_b = SentinelProxyRuntime(
        hmac_key=hmac_key,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        vertex_token_provider=lambda: "ya29.ha_token",
        model_upstream_transport=fake_upstream,
        clock_s=lambda: now["ts"],
    )
    sentinel_a.start_background()
    sentinel_b.start_background()
    try:
        sentinel_a.set_lease_policy("lease_ha", {}, owner_id="ha1_owner", pod_ip="127.0.0.1")
        surrogate, _ = sentinel_a.mint_model_surrogate(
            lease_id="lease_ha", owner_id="ha1_owner", ttl_seconds=3600
        )
        # Simulate pod eviction of sentinel_a: active sandbox calls sentinel_b with empty RAM.
        conn = http.client.HTTPConnection("127.0.0.1", sentinel_b.model_gateway_port, timeout=5)
        try:
            conn.request(
                "POST",
                "/v1beta1/projects/hushh-pda-dev/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent",
                body=b"{}",
                headers={"Authorization": f"Bearer {surrogate}"},
            )
            resp = conn.getresponse()
            body = json.loads(resp.read().decode("utf-8"))
        finally:
            conn.close()
        assert resp.status == 200
        assert body["candidates"][0]["content"]["parts"][0]["text"] == "HA OK"

        # Wrong client IP is still rejected 403 even on stateless recovery.
        with pytest.raises(SentinelEgressError) as ip_err:
            sentinel_b.authorize_model_surrogate(surrogate, client_ip="10.99.0.5")
        assert ip_err.value.code == MODEL_SURROGATE_IP_MISMATCH
    finally:
        sentinel_a.stop()
        sentinel_b.stop()


def _discard(*replicas: SentinelProxyRuntime) -> None:
    """These replicas never serve, so their sockets are closed without waiting on a serve loop."""
    for replica in replicas:
        for server in (replica.proxy_server, replica.control_server, replica.model_gateway_server):
            server.server_close()


def _replica(clock: dict[str, int]) -> SentinelProxyRuntime:
    ctrl_token = "ctrl-sentinel-ha-ip-reuse-01234567"
    return SentinelProxyRuntime(
        hmac_key=b"S" * 32,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        vertex_token_provider=lambda: "ya29.ha_token",
        clock_s=lambda: clock["ts"],
    )


def test_a_reused_pod_ip_never_fails_the_new_lease_on_a_replica_that_missed_the_release() -> None:
    """Control calls reach one replica, so the other keeps its old IP record when a pod IP is reused."""
    clock = {"ts": 1_700_000_000}
    replica_a, replica_b = _replica(clock), _replica(clock)
    ip = "10.111.128.130"
    try:
        # The first owner's lease was announced to both replicas; its release reached only A.
        for replica in (replica_a, replica_b):
            replica.set_lease_policy("lease_old", {}, owner_id="owner_old", pod_ip=ip)
        replica_a.delete_lease("lease_old")

        # Hours later the pod IP is reused by a new owner. The policy and the token both go to A.
        clock["ts"] += 3 * 3600
        replica_a.set_lease_policy("lease_new", {}, owner_id="owner_new", pod_ip=ip)
        token, _ = replica_a.mint_model_surrogate(
            lease_id="lease_new", owner_id="owner_new", ttl_seconds=3600
        )

        # The pod's calls land on either replica. Both must accept it, every time.
        for _ in range(3):
            assert replica_a.authorize_model_surrogate(token, client_ip=ip).lease_id == "lease_new"
            assert replica_b.authorize_model_surrogate(token, client_ip=ip).lease_id == "lease_new"
    finally:
        _discard(replica_a, replica_b)


def test_a_token_minted_on_a_replica_that_never_saw_the_pod_is_bound_to_the_pod_by_the_gateway() -> (
    None
):
    """Policy and token are requested together and may land on different replicas."""
    clock = {"ts": 1_700_000_000}
    replica_a, replica_b = _replica(clock), _replica(clock)
    ip = "10.111.128.131"
    try:
        replica_a.set_lease_policy("lease_split", {}, owner_id="owner_split", pod_ip=ip)
        token, _ = replica_b.mint_model_surrogate(
            lease_id="lease_split", owner_id="owner_split", ttl_seconds=3600, pod_ip=ip
        )
        assert replica_a.authorize_model_surrogate(token, client_ip=ip).lease_id == "lease_split"
        assert replica_b.authorize_model_surrogate(token, client_ip=ip).lease_id == "lease_split"
        # Bound to the pod: any other address is refused on both replicas.
        for replica in (replica_a, replica_b):
            with pytest.raises(SentinelEgressError) as other:
                replica.authorize_model_surrogate(token, client_ip="10.111.128.200")
            assert other.value.code == MODEL_SURROGATE_IP_MISMATCH
    finally:
        _discard(replica_a, replica_b)


def test_an_older_lease_token_is_still_refused_once_a_newer_lease_owns_the_ip() -> None:
    """The newest lease owns an address. An older token presented from it is a mismatch."""
    clock = {"ts": 1_700_000_000}
    replica = _replica(clock)
    ip = "10.111.128.132"
    try:
        replica.set_lease_policy("lease_first", {}, owner_id="owner_first", pod_ip=ip)
        old_token, _ = replica.mint_model_surrogate(
            lease_id="lease_first", owner_id="owner_first", ttl_seconds=3600
        )
        clock["ts"] += 600
        replica.set_lease_policy("lease_second", {}, owner_id="owner_second", pod_ip=ip)
        with pytest.raises(SentinelEgressError) as stale:
            replica.authorize_model_surrogate(old_token, client_ip=ip)
        assert stale.value.code == MODEL_SURROGATE_IP_MISMATCH
    finally:
        _discard(replica)


def test_sentinel_model_gateway_aborts_upstream_when_client_disconnects() -> None:
    """Client disconnect immediately aborts upstream consumption and logs an abort audit."""
    started = threading.Event()
    upstream_closed = threading.Event()
    stop_test = threading.Event()

    def slow_upstream(
        url: str, method: str, headers: Mapping[str, str], body: bytes
    ) -> tuple[int, dict[str, str], Iterable[bytes]]:
        def _gen():
            started.set()
            try:
                yield b'{"candidates":['
                for _ in range(80):
                    if stop_test.wait(timeout=0.05):
                        break
                    yield b" "
                yield b"]}"
            finally:
                upstream_closed.set()

        return 200, {"Content-Type": "application/json"}, _gen()

    ctrl_token = "ctrl-sentinel-abort-check-01234567"
    runtime = SentinelProxyRuntime(
        hmac_key=b"A" * 32,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        vertex_token_provider=lambda: "ya29.abort_test_token",
        model_upstream_transport=slow_upstream,
        clock_s=lambda: 1_700_000_000,
    )
    runtime.start_background()
    try:
        runtime.set_lease_policy("lease_abort", {}, owner_id="ha1_owner", pod_ip="127.0.0.1")
        surrogate, _ = runtime.mint_model_surrogate(
            lease_id="lease_abort", owner_id="ha1_owner", ttl_seconds=3600
        )
        raw_sock = socket.create_connection(("127.0.0.1", runtime.model_gateway_port), timeout=5)
        req_bytes = (
            "POST /v1beta1/projects/hushh-pda-uat/locations/global/publishers/google/"
            "models/gemini-4-hydrogen:generateContent HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{runtime.model_gateway_port}\r\n"
            f"Authorization: Bearer {surrogate}\r\n"
            "Content-Type: application/json\r\n"
            "Content-Length: 2\r\n"
            "\r\n"
            "{}"
        ).encode("ascii")
        raw_sock.sendall(req_bytes)
        assert started.wait(timeout=2.0)
        raw_sock.close()
        assert upstream_closed.wait(timeout=3.0)

        wait_ev = threading.Event()
        for _ in range(30):
            entries = runtime.audit_sink.entries_for_lease("lease_abort")
            if any(row["event_type"] == "MODEL_GATEWAY_CLIENT_ABORTED" for row in entries):
                break
            wait_ev.wait(0.1)
        entries = runtime.audit_sink.entries_for_lease("lease_abort")
        assert any(row["event_type"] == "MODEL_GATEWAY_CLIENT_ABORTED" for row in entries)
    finally:
        stop_test.set()
        runtime.stop()


def test_sentinel_disconnect_watcher_invokes_registered_upstream_closer() -> None:
    """TCP FIN from a peer triggers the registered upstream closer within one poll window."""
    from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import (
        _start_client_disconnect_watcher,
        _UpstreamCancelHandle,
    )

    server_sock, client_sock = socket.socketpair()
    done = threading.Event()
    closed = threading.Event()
    handle = _UpstreamCancelHandle()
    handle.register(closed.set)
    watcher = _start_client_disconnect_watcher(server_sock, handle, done, poll_interval_s=0.05)
    try:
        assert not closed.is_set()
        client_sock.close()
        assert closed.wait(timeout=1.5)
        assert handle.aborted.is_set()
    finally:
        done.set()
        server_sock.close()
        if watcher is not None:
            watcher.join(timeout=1.0)


def test_single_turn_gene_routes_through_sentinel_gateway_in_pod_mode(monkeypatch) -> None:
    """Single-turn ADK genes (such as one_document_period) route via Sentinel :8082 in pod mode."""
    from pathlib import Path

    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent
    from hushh_mcp.one_adk.document_period_assessment import (
        GENE_ID,
        DocumentPeriodAssessmentOutput,
    )

    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_URL", "http://sentinel.internal:8082")
    monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", "hsur_" + "a" * 48)
    monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda-dev")
    monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_LOCATION", "global")

    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "hushh_mcp/agents/one/agent.yaml")
    )
    gene = next(child for child in manifest.subagents if child.id == GENE_ID)
    agent = build_single_turn_agent(gene, output_schema=DocumentPeriodAssessmentOutput)
    assert isinstance(agent.model, Gemini)
    assert agent.model.client is not None


def test_multi_replica_sentinel_extends_stateless_surrogate_across_replicas() -> None:
    """Policy sync propagates lease surrogate TTL across independent Sentinel replicas past initial token expiry."""
    now = {"ts": 1_700_000_000}
    hmac_key = b"H" * 32
    ctrl_token = "ctrl-sentinel-multi-replica-012345"
    sentinel_a = SentinelProxyRuntime(
        hmac_key=hmac_key,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        clock_s=lambda: now["ts"],
    )
    sentinel_b = SentinelProxyRuntime(
        hmac_key=hmac_key,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        clock_s=lambda: now["ts"],
    )
    sentinel_a.start_background()
    sentinel_b.start_background()
    try:
        ctrl_a = SentinelControlClient(
            base_url=f"http://127.0.0.1:{sentinel_a.control_port}",
            control_token=ctrl_token,
        )
        ctrl_b = SentinelControlClient(
            expected_replicas=1,
            base_url=f"http://127.0.0.1:{sentinel_b.control_port}",
            control_token=ctrl_token,
        )
        surrogate = ctrl_a.mint_model_surrogate(
            lease_id="lease_multi",
            owner_id="ha1_multi",
            ttl_seconds=3600,
            pod_ip="10.42.0.9",
        )
        # Advance 65 minutes past the initial 3600s token payload timestamp.
        now["ts"] += 3900
        with pytest.raises(SentinelEgressError):
            sentinel_b.authorize_model_surrogate(surrogate, client_ip="10.42.0.9")

        # Syncing active lease policy with surrogate_ttl_seconds to replica B extends lease validity.
        assert ctrl_b.set_lease_policy_with_ip(
            lease_id="lease_multi",
            owner_id="ha1_multi",
            pod_ip="10.42.0.9",
            surrogate_ttl_seconds=14400,
        )
        grant = sentinel_b.authorize_model_surrogate(surrogate, client_ip="10.42.0.9")
        assert grant.lease_id == "lease_multi"
        assert grant.owner_id == "ha1_multi"

        # Deleting the lease revokes the extended surrogate immediately.
        assert ctrl_b.delete_lease("lease_multi")
        with pytest.raises(SentinelEgressError):
            sentinel_b.authorize_model_surrogate(surrogate, client_ip="10.42.0.9")
    finally:
        sentinel_a.stop()
        sentinel_b.stop()


def test_multi_replica_sentinel_base_lease_rules_prevent_connect_split_brain(monkeypatch) -> None:
    """Replica B admits claimed X-Hussh-Lease-Id CONNECT tunnels even when PUT /policy hit Replica A."""
    dev_rules = build_base_lease_rules_from_env({"HUSHH_DEPLOY_ENV": "dev"})
    prod_rules = build_base_lease_rules_from_env({"HUSHH_DEPLOY_ENV": "production"})
    assert dev_rules.get("*") == "allow"
    assert prod_rules.get("*") is None
    assert prod_rules.get("gmail.googleapis.com") == "allow"

    sink_sock, sink_port, accepted = _start_connect_sink()
    real_create_connection = socket.create_connection
    monkeypatch.setattr(
        socket,
        "create_connection",
        lambda addr, *args, **kwargs: (
            _connect_local_sink(sink_port)
            if addr[0] == "93.184.216.34"
            else real_create_connection(addr, *args, **kwargs)
        ),
    )

    ctrl_token = "ctrl-sentinel-connect-ha-01234567"
    sentinel_b = SentinelProxyRuntime(
        hmac_key=b"B" * 32,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        default_mode="deny",
        base_lease_rules=dev_rules,
        dns_resolver=lambda _host, _port: ["93.184.216.34"],
    )
    sentinel_b.start_background()
    try:
        # Unclaimed CONNECT without X-Hussh-Lease-Id is still denied 403.
        conn_unclaimed = http.client.HTTPConnection("127.0.0.1", sentinel_b.proxy_port, timeout=5)
        try:
            conn_unclaimed.request("CONNECT", "practicetestautomation.com:443")
            resp_unclaimed = conn_unclaimed.getresponse()
        finally:
            conn_unclaimed.close()
        assert resp_unclaimed.status == 403

        # Claimed CONNECT with X-Hussh-Lease-Id succeeds on Replica B even before PUT /policy arrives.
        conn_claimed = http.client.HTTPConnection("127.0.0.1", sentinel_b.proxy_port, timeout=5)
        try:
            conn_claimed.request(
                "CONNECT",
                "practicetestautomation.com:443",
                headers={"X-Hussh-Lease-Id": "lease_ha_1", "X-Hussh-Owner-Id": "ha1_owner_1"},
            )
            resp_claimed = conn_claimed.getresponse()
        finally:
            conn_claimed.close()
        assert resp_claimed.status == 200
        assert accepted.wait(timeout=1.5)

        # Revoking the lease immediately blocks further CONNECT tunnels on Replica B.
        sentinel_b.delete_lease("lease_ha_1")
        conn_revoked = http.client.HTTPConnection("127.0.0.1", sentinel_b.proxy_port, timeout=5)
        try:
            conn_revoked.request(
                "CONNECT",
                "practicetestautomation.com:443",
                headers={"X-Hussh-Lease-Id": "lease_ha_1", "X-Hussh-Owner-Id": "ha1_owner_1"},
            )
            resp_revoked = conn_revoked.getresponse()
        finally:
            conn_revoked.close()
        assert resp_revoked.status == 403
    finally:
        sink_sock.close()
        sentinel_b.stop()


def _connect_local_sink(port: int) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(5.0)
    sock.connect(("127.0.0.1", port))
    return sock


def test_sentinel_live_websocket_upgrade_auth_location_and_bidirectional_tunnel(
    monkeypatch,
) -> None:
    import base64
    import hashlib

    from api.routes.one import pod_capabilities
    from hushh_mcp.runtime_providers import live_compatibility, sentinel_gemini

    captured_dial: list[tuple[str, int]] = []
    captured_upgrade: list[bytes] = []

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(4)
    upstream_port = int(srv.getsockname()[1])

    def _fake_vertex_ws() -> None:
        conn, _ = srv.accept()
        try:
            conn.settimeout(5.0)
            req = bytearray()
            while b"\r\n\r\n" not in req:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                req.extend(chunk)
            captured_upgrade.append(bytes(req))
            ws_key = ""
            for line in req.decode("ascii").split("\r\n"):
                if line.lower().startswith("sec-websocket-key:"):
                    ws_key = line.split(":", 1)[1].strip()
            accept = base64.b64encode(
                hashlib.sha1(
                    (ws_key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii"),
                    usedforsecurity=False,
                ).digest()
            ).decode("ascii")
            conn.sendall(
                (
                    "HTTP/1.1 101 Switching Protocols\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                    "SETUP_COMPLETE_FRAME"
                ).encode("ascii")
            )
            echoed = conn.recv(1024)
            if echoed:
                conn.sendall(b"ECHO:" + echoed)
        finally:
            conn.close()

    def _dial(host: str, port: int) -> socket.socket:
        captured_dial.append((host, port))
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(5.0)
        s.connect(("127.0.0.1", upstream_port))
        return s

    ctrl_token = "test-control-value-aaaa"
    stub_upstream_bearer = "stub-upstream-value"
    runtime = SentinelProxyRuntime(
        hmac_key=b"V" * 32,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        vertex_token_provider=lambda: stub_upstream_bearer,
        live_ws_dialer=_dial,
    )
    runtime.start_background()
    try:
        ctrl = SentinelControlClient(
            base_url=f"http://127.0.0.1:{runtime.control_port}", control_token=ctrl_token
        )
        assert ctrl.set_lease_policy_with_ip(
            lease_id="lease_live_1", owner_id="ha1_voice_owner", pod_ip="127.0.0.1"
        )
        surrogate = ctrl.mint_model_surrogate(
            lease_id="lease_live_1", owner_id="ha1_voice_owner", ttl_seconds=3600
        )

        ws_path = "/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent"

        # 1. Unauthenticated upgrade rejected with 401 before dialing upstream.
        conn = http.client.HTTPConnection("127.0.0.1", runtime.model_gateway_port, timeout=5)
        conn.request(
            "GET",
            ws_path,
            headers={"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Key": "abc=="},
        )
        assert conn.getresponse().status == 401
        conn.close()
        assert captured_dial == []

        # 2. Invalid/global location rejected with 400 (SSRF / non-regional guard).
        conn = http.client.HTTPConnection("127.0.0.1", runtime.model_gateway_port, timeout=5)
        conn.request(
            "GET",
            ws_path,
            headers={
                "Authorization": f"Bearer {surrogate}",
                "Upgrade": "websocket",
                "Connection": "Upgrade",
                "Sec-WebSocket-Key": "abc==",
                "X-Hussh-Vertex-Location": "evil.example.com",
            },
        )
        assert conn.getresponse().status == 400
        conn.close()
        assert captured_dial == []

        # 3. Non-allowlisted /ws/ path fails closed with 403.
        conn = http.client.HTTPConnection("127.0.0.1", runtime.model_gateway_port, timeout=5)
        conn.request(
            "GET",
            "/ws/google.cloud.aiplatform.v1beta1.OtherService/OtherMethod",
            headers={
                "Authorization": f"Bearer {surrogate}",
                "Upgrade": "websocket",
                "Connection": "Upgrade",
                "Sec-WebSocket-Key": "abc==",
            },
        )
        assert conn.getresponse().status == 403
        conn.close()

        # 4. Valid surrogate swaps Authorization outside sandbox and tunnels bidirectionally.
        t = threading.Thread(target=_fake_vertex_ws, daemon=True)
        t.start()
        raw_sock = socket.create_connection(("127.0.0.1", runtime.model_gateway_port), timeout=5.0)
        try:
            sample_ws_key = base64.b64encode(b"the sample nonce").decode("ascii")
            raw_sock.sendall(
                (
                    f"GET {ws_path} HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{runtime.model_gateway_port}\r\n"
                    f"Authorization: Bearer {surrogate}\r\n"
                    "Upgrade: websocket\r\n"
                    "Connection: Upgrade\r\n"
                    f"Sec-WebSocket-Key: {sample_ws_key}\r\n"
                    "Sec-WebSocket-Version: 13\r\n"
                    "X-Hussh-Vertex-Location: us-central1\r\n\r\n"
                ).encode("ascii")
            )
            resp = b""
            while b"SETUP_COMPLETE_FRAME" not in resp:
                resp += raw_sock.recv(4096)
            assert resp.startswith(b"HTTP/1.1 101 Switching Protocols\r\n")
            raw_sock.sendall(b"CLIENT_AUDIO_PING")
            assert raw_sock.recv(4096) == b"ECHO:CLIENT_AUDIO_PING"
        finally:
            raw_sock.close()
        t.join(timeout=3.0)

        assert captured_dial == [("us-central1-aiplatform.googleapis.com", 443)]
        upstream_text = captured_upgrade[0].decode("ascii")
        assert f"Authorization: Bearer {stub_upstream_bearer}" in upstream_text
        assert surrogate not in upstream_text

        events = [entry.event_type for entry in runtime.audit_sink.entries()]
        assert "MODEL_GATEWAY_LIVE_OPEN" in events
        assert "MODEL_GATEWAY_LIVE_CLOSE" in events

        # 5. Client WS base URL preserves ws://, disables proxy, and forwards regional header.
        monkeypatch.setenv("HUSSH_POD_MODE", "1")
        monkeypatch.delenv("GOOGLE_CLOUD_PROJECT", raising=False)
        monkeypatch.delenv("GENAI_GOOGLE_CLOUD_PROJECT", raising=False)
        monkeypatch.setenv(
            "HUSSH_MODEL_GATEWAY_URL", f"http://127.0.0.1:{runtime.model_gateway_port}"
        )
        monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", surrogate)
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
        monkeypatch.delenv("HUSSH_SENTINEL_VERTEX_PROJECT", raising=False)

        assert pod_capabilities.vertex_model_configured() is True
        assert sentinel_gemini.sentinel_vertex_project() == "hushh-pda"

        client = build_sentinel_genai_client(location="us-central1")
        assert (
            client._api_client._websocket_base_url(client._api_client._http_options)
            == f"ws://127.0.0.1:{runtime.model_gateway_port}"
        )
        assert client._api_client._websocket_ssl_ctx == {"proxy": None}
        assert client._api_client._http_options.headers["X-Hussh-Vertex-Location"] == "us-central1"

        # 6. Hosted managed AI profile and explicit local pin participate in precedence.
        monkeypatch.delenv("ONE_LIVE_MODEL_OVERRIDE", raising=False)
        monkeypatch.delenv("AGENT_ONE_ADK_MODEL", raising=False)
        monkeypatch.delenv("VERTEX_LIVE_MODEL_ID", raising=False)
        assert live_compatibility.configured_one_live_model() == "gemini-3.8-live"
        monkeypatch.delenv("HUSHH_DEPLOY_ENV", raising=False)
        monkeypatch.setenv("VERTEX_LIVE_MODEL_ID", "gemini-live-2.5-flash-native-audio")
        assert (
            live_compatibility.configured_one_live_model() == "gemini-live-2.5-flash-native-audio"
        )
    finally:
        runtime.stop()
        srv.close()


def test_sentinel_model_gateway_allows_hosted_embedding_predict_and_blocks_other_predict(
    monkeypatch,
) -> None:
    """Sentinel :8082 forwards regional gemini-embedding-001:predict and refuses other :predict paths."""
    from hushh_mcp.runtime_providers import managed_azure
    from hushh_mcp.services import hosted_retrieval_embedding as hosted

    captured_upstream: list[tuple[str, str, dict[str, str], bytes]] = []

    def fake_model_upstream(
        url: str, method: str, headers: Mapping[str, str], body: bytes
    ) -> tuple[int, dict[str, str], Iterable[bytes]]:
        captured_upstream.append((url, method, dict(headers), body))
        payload = {
            "predictions": [
                {"embeddings": {"values": [2.0] + [0.0] * (hosted.HOSTED_EMBEDDING_DIMENSIONS - 1)}}
            ]
        }
        return 200, {"Content-Type": "application/json"}, [json.dumps(payload).encode("utf-8")]

    ctrl_token = "test-control-value-embed"
    runtime = SentinelProxyRuntime(
        hmac_key=b"E" * 32,
        control_token=ctrl_token,
        proxy_port=0,
        control_port=0,
        model_gateway_port=0,
        vertex_token_provider=lambda: "stub-embed-upstream-value",
        model_upstream_transport=fake_model_upstream,
    )
    runtime.start_background()
    try:
        ctrl = SentinelControlClient(
            base_url=f"http://127.0.0.1:{runtime.control_port}",
            control_token=ctrl_token,
        )
        assert ctrl.set_lease_policy_with_ip(
            lease_id="lease_embed_1", owner_id="hushh_owner_embed", pod_ip="127.0.0.1"
        )
        surrogate = ctrl.mint_model_surrogate(
            lease_id="lease_embed_1", owner_id="hushh_owner_embed", ttl_seconds=3600
        )

        # Negative control 1: non-embedding model :predict is rejected with 403.
        conn = http.client.HTTPConnection("127.0.0.1", runtime.model_gateway_port, timeout=5)
        conn.request(
            "POST",
            "/v1beta1/projects/hushh-pda-dev/locations/us-central1/publishers/google/models/gemini-4-hydrogen:predict",
            body=b"{}",
            headers={"Authorization": f"Bearer {surrogate}", "Content-Type": "application/json"},
        )
        assert conn.getresponse().status == 403
        conn.close()

        # Negative control 2: global location :predict is rejected with 403.
        conn = http.client.HTTPConnection("127.0.0.1", runtime.model_gateway_port, timeout=5)
        conn.request(
            "POST",
            "/v1beta1/projects/hushh-pda-dev/locations/global/publishers/google/models/gemini-embedding-001:predict",
            body=b"{}",
            headers={"Authorization": f"Bearer {surrogate}", "Content-Type": "application/json"},
        )
        assert conn.getresponse().status == 403
        conn.close()
        assert captured_upstream == []

        # Positive path: HostedEmbeddingClient in pod mode embeds end-to-end via Sentinel :8082.
        gw_url = f"http://127.0.0.1:{runtime.model_gateway_port}"
        monkeypatch.setenv("HUSSH_POD_MODE", "1")
        monkeypatch.setenv("HUSSH_MODEL_GATEWAY_URL", gw_url)
        monkeypatch.setenv("HUSSH_MODEL_GATEWAY_TOKEN", surrogate)
        monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda-dev")
        monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
        monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:1")
        monkeypatch.setattr(
            managed_azure.ManagedAzureBinding, "from_environment", classmethod(lambda cls: None)
        )

        embedder = hosted.HostedEmbeddingClient()
        vector = embedder.embed_query("open my calendar")
        assert len(vector) == hosted.HOSTED_EMBEDDING_DIMENSIONS
        assert vector[0] == pytest.approx(1.0)
        assert len(captured_upstream) == 1
        upstream_url, upstream_method, upstream_headers, upstream_body = captured_upstream[0]
        assert upstream_method == "POST"
        assert (
            upstream_url
            == "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/hushh-pda-dev/locations/us-central1/publishers/google/models/gemini-embedding-001:predict"
        )
        assert upstream_headers["Authorization"] == "Bearer stub-embed-upstream-value"
        assert surrogate not in upstream_headers["Authorization"]
        assert b"open my calendar" in upstream_body
    finally:
        runtime.stop()
