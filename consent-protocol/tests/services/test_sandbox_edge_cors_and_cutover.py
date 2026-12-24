# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Regression tests for Edge Gateway single-origin CORS headers and cutover endpoint floors."""

from __future__ import annotations

from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from hushh_mcp.services.agent_sandbox.edge_gateway_app import (
    SANDBOX_HYDRATION_FAILED_CODE,
    ActiveOwnerLease,
    SandboxActivationError,
    SandboxEdgeGatewayManager,
    create_sandbox_edge_gateway_app,
)
from hushh_mcp.services.personal_agent_direct_admission import _next_endpoint
from hushh_mcp.services.pooled_sandbox_cutover import ensure_pooled_sandbox_placement


class _StubClaimClient:
    def create_and_wait_claim(self, **_kwargs: Any) -> Any:
        raise AssertionError("pre-seeded lease should be used")

    def delete_claim(self, _name: str) -> None:
        return None


def test_schedule_worker_requires_owner_bound_oidc_before_lease_claim(monkeypatch):
    from hushh_mcp.services import scheduler_identity

    edge = "https://sandbox-edge.example.test"
    worker = "sandbox-schedule@hushh-pda-dev.iam.gserviceaccount.com"
    manager = SandboxEdgeGatewayManager(
        claim_client=_StubClaimClient(),
        master_seed=b"m" * 32,
        deploy_env="dev",
        pod_url_base=edge,
        schedule_worker_email=worker,
    )
    wake = AsyncMock(side_effect=TimeoutError)
    monkeypatch.setattr(manager, "ensure_owner_lease", wake)

    def verify(_token, audience):
        if audience != f"{edge}/u/owner-a":
            raise ValueError("wrong audience")
        return {"email": worker, "email_verified": True}

    monkeypatch.setattr(scheduler_identity, "_verify_google_id_token", verify)
    app = create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    route = "/api/one/pod/tasks/worker"
    with TestClient(app) as client:
        assert client.post(f"/u/owner-a{route}").status_code == 403
        headers = {"Authorization": "Bearer synthetic"}
        assert client.post(f"/u/owner-b{route}", headers=headers).status_code == 403
        wake.assert_not_awaited()
        assert client.post(f"/u/owner-a{route}", headers=headers).status_code == 503
        wake.assert_awaited_once_with("owner-a")


def test_signed_schedule_worker_keeps_delivery_deadline(monkeypatch):
    from hushh_mcp.services import scheduler_identity

    manager = SandboxEdgeGatewayManager(
        claim_client=_StubClaimClient(),
        master_seed=b"m" * 32,
        deploy_env="dev",
        pod_url_base="https://sandbox-edge.example.test",
        schedule_worker_email="schedule@example.test",
    )
    owner = "owner-a"
    manager._leases[owner] = ActiveOwnerLease(
        hushh_id=owner,
        lease_id="lease_a",
        claim_name="claim_a",
        sandbox_name="sandbox_a",
        pod_ip="127.0.0.1",
        port=8000,
        pod_key_id="podk_a",
        pod_public_key="synthetic",
        last_activity_s=manager._clock_s(),
    )

    async def send(_client, request, **_kwargs):
        timeout = request.extensions["timeout"]
        expected = (
            1000 if request.url.path.endswith("/tasks/worker") else manager.proxy_read_timeout_s
        )
        assert timeout["read"] == expected
        assert timeout["connect"] == manager.proxy_connect_timeout_s
        return httpx.Response(204, request=request)

    monkeypatch.setattr(scheduler_identity, "verify_scheduler_request", lambda **_kwargs: None)
    monkeypatch.setattr(httpx.AsyncClient, "send", send)
    with TestClient(create_sandbox_edge_gateway_app(manager, enable_reaper=False)) as client:
        assert client.post("/u/owner-a/api/one/pod/tasks/worker").status_code == 204
        assert client.get("/u/owner-a/health").status_code == 204


def test_edge_gateway_deduplicates_upstream_lowercase_cors_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager = SandboxEdgeGatewayManager(
        claim_client=_StubClaimClient(),
        master_seed=b"m" * 32,
        allowed_app_origins="https://dev.one.hussh.ai",
    )
    hushh_id = "ha1_testowner1234567890"
    manager._leases[hushh_id] = ActiveOwnerLease(
        hushh_id=hushh_id,
        lease_id="lease_1",
        claim_name="claim-1",
        sandbox_name="sbx-1",
        pod_ip="10.0.0.9",
        port=8080,
        pod_key_id="podk_edge123",
        pod_public_key="pub_edge123",
        last_activity_s=100.0,
    )

    async def _fake_send(
        self: httpx.AsyncClient, request: httpx.Request, **_kw: Any
    ) -> httpx.Response:
        return httpx.Response(
            status_code=200,
            headers=[
                ("content-type", "application/json"),
                ("access-control-allow-origin", "https://dev.one.hussh.ai"),
                ("access-control-expose-headers", "X-Browser-Pod-Incarnation"),
                ("vary", "Origin"),
                ("x-hussh-pod-key-id", "podk_stale"),
            ],
            json={"challengeId": "psc_ok"},
            request=request,
        )

    monkeypatch.setattr(httpx.AsyncClient, "send", _fake_send)
    app = create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    with TestClient(app) as client:
        resp = client.post(
            f"/u/{hushh_id}/api/one/pod/session/challenge",
            headers={"Origin": "https://dev.one.hussh.ai"},
            json={"subjectId": "tdv_1"},
        )

    assert resp.status_code == 200
    raw_names = [name.decode("latin-1").lower() for name, _ in resp.headers.raw]
    assert raw_names.count("access-control-allow-origin") == 1
    assert raw_names.count("access-control-expose-headers") == 1
    assert raw_names.count("vary") == 1
    assert raw_names.count("x-hussh-pod-key-id") == 1
    assert resp.headers["X-Hussh-Pod-Key-Id"] == "podk_edge123"


@pytest.mark.asyncio
async def test_ensure_pooled_sandbox_placement_preserves_endpoint_version_floor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv("HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED", "1")
    monkeypatch.setenv(
        "HUSSH_SANDBOX_EDGE_PUBLIC_URL",
        "https://sandbox-edge-gateway-aqahj4iyha-uc.a.run.app",
    )
    monkeypatch.setenv("HUSSH_SANDBOX_IDENTITY_MASTER_KEY", "s" * 48)

    prior_row = {
        "user_id": "uid_cutover_floor",
        "hushh_id": "ha1_cutoverfloor123",
        "status": "unprovisioned",
        "deployment_target": None,
        "backend": None,
        "backend_metadata": {
            "endpoint": {
                "version": 3,
                "url": "https://old-azure-pod.hussh.ai",
                "podKeyId": "podk_oldazure",
            },
            "endpointVersion": 1,
        },
    }

    class _MemRepo:
        def __init__(self) -> None:
            self.saved: dict[str, Any] | None = None

        async def get(self, _uid: str) -> dict[str, Any] | None:
            return self.saved or prior_row

        async def upsert(self, **kwargs: Any) -> None:
            self.saved = dict(kwargs)

    class _NoopJobs:
        async def _current(self, _uid: str) -> None:
            return None

    class _NoopGrants:
        issue_or_reuse_standing_pkm_read = AsyncMock(return_value=None)

    repo = _MemRepo()
    updated = await ensure_pooled_sandbox_placement(
        user_id="uid_cutover_floor",
        existing_row=prior_row,
        registry=repo,
        job_repo=_NoopJobs(),
        grant_service=_NoopGrants(),
        allow_non_ace_hosted_cutover=True,
    )

    assert updated is not None
    meta = updated["backend_metadata"]
    assert meta["endpoint"]["version"] == 3
    next_ep = _next_endpoint(
        meta["endpoint"],
        url=meta["url"],
        pod_key_id=updated["pod_key_id"],
    )
    assert next_ep is not None
    assert next_ep["version"] == 4


def test_edge_gateway_fails_fast_with_unavailable_on_terminal_hydration_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manager = SandboxEdgeGatewayManager(
        claim_client=_StubClaimClient(),
        master_seed=b"m" * 32,
        allowed_app_origins="https://dev.one.hussh.ai",
    )

    async def _fail_activation(_hushh_id: str) -> ActiveOwnerLease:
        raise SandboxActivationError(
            "Hub storage gateway returned 503",
            code=SANDBOX_HYDRATION_FAILED_CODE,
            phase="unlocking",
        )

    monkeypatch.setattr(manager, "ensure_owner_lease", _fail_activation)
    app = create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    with TestClient(app) as client:
        resp = client.get(
            "/u/ha1_testowner1234567890/health",
            headers={"Origin": "https://dev.one.hussh.ai"},
        )

    assert resp.status_code == 503
    assert resp.headers.get("x-hussh-pod-state") == "unavailable"
    assert resp.headers.get("access-control-allow-origin") == "https://dev.one.hussh.ai"
    assert resp.json()["detail"]["code"] == SANDBOX_HYDRATION_FAILED_CODE
    assert resp.json()["detail"]["phase"] == "unlocking"


def test_edge_gateway_hides_docs_in_production_and_attaches_security_headers(monkeypatch):
    monkeypatch.delenv("ENABLE_PROD_API_DOCS", raising=False)
    prod_manager = SandboxEdgeGatewayManager(
        claim_client=_StubClaimClient(),
        master_seed=b"m" * 32,
        deploy_env="production",
    )
    prod_app = create_sandbox_edge_gateway_app(prod_manager, enable_reaper=False)
    with TestClient(prod_app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        assert health.headers.get("x-content-type-options") == "nosniff"
        assert health.headers.get("x-frame-options") == "DENY"
        assert health.headers.get("referrer-policy") == "strict-origin-when-cross-origin"
        assert "usb=()" in (health.headers.get("permissions-policy") or "")
        assert (
            health.headers.get("content-security-policy")
            == "default-src 'none'; frame-ancestors 'none'"
        )
        assert (
            health.headers.get("strict-transport-security") == "max-age=31536000; includeSubDomains"
        )
        for doc_path in ("/docs", "/redoc", "/openapi.json"):
            assert client.get(doc_path).status_code == 404, doc_path

    # Negative control: dev edge gateway keeps docs reachable.
    dev_manager = SandboxEdgeGatewayManager(
        claim_client=_StubClaimClient(),
        master_seed=b"m" * 32,
        deploy_env="dev",
    )
    dev_app = create_sandbox_edge_gateway_app(dev_manager, enable_reaper=False)
    with TestClient(dev_app) as client:
        assert client.get("/docs").status_code == 200
        assert client.get("/docs").headers.get("content-security-policy") is None


def _make_edge_pst1(owner: str, *, exp_offset_s: int = 3600, role: str = "app") -> str:
    import base64
    import json
    import time

    claims = {
        "sid": "pss_edge_test_1",
        "hushh_id": owner,
        "user_id": f"uid_{owner}",
        "subject_id": "tdv_1",
        "role": role,
        "scopes": ["pkm.read", "pod.status"],
        "version": 1,
        "epoch": 1,
        "iat": int(time.time()),
        "exp": int(time.time()) + exp_offset_s,
    }
    body = (
        base64.urlsafe_b64encode(
            json.dumps(claims, sort_keys=True, separators=(",", ":")).encode("utf-8")
        )
        .decode("ascii")
        .rstrip("=")
    )
    mac = base64.urlsafe_b64encode(b"\xaa" * 32).decode("ascii").rstrip("=")
    return f"pst1.{body}.{mac}"


def test_edge_gateway_rejects_unauthenticated_and_cross_owner_callers_before_slot_or_cold_wake(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Proof #6: Unauthenticated or Owner-A callers must be rejected 401/403 before acquiring
    Owner B's inflight slot or waking Owner B's cold sandbox pod."""
    import base64
    import json
    import time

    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    from hushh_mcp.services.agent_sandbox.edge_gateway_app import (
        SANDBOX_CALLER_UNAUTHORIZED,
        SANDBOX_OWNER_MISMATCH,
    )

    priv = Ed25519PrivateKey.generate()
    pub_b64 = base64.b64encode(
        priv.public_key().public_bytes(
            encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw
        )
    ).decode("ascii")

    manager = SandboxEdgeGatewayManager(
        claim_client=_StubClaimClient(),
        master_seed=b"m" * 32,
        deploy_env="dev",
        allowed_app_origins="https://one.hussh.si",
        consent_ed25519_public_keys=json.dumps({"kid-edge-1": pub_b64}),
    )

    slot_acquisitions: list[str] = []
    real_try_acquire = manager.try_acquire_owner_slot

    def spy_acquire(hushh_id: str, *, background: bool):
        slot_acquisitions.append(hushh_id)
        return real_try_acquire(hushh_id, background=background)

    wake = AsyncMock(
        return_value=ActiveOwnerLease(
            hushh_id="owner-b",
            lease_id="lease-b",
            claim_name="claim-b",
            sandbox_name="sbx-b",
            pod_ip="127.0.0.1",
            port=8080,
            pod_key_id="podk_b",
            pod_public_key="pub_b",
            last_activity_s=manager._clock_s(),
        )
    )
    monkeypatch.setattr(manager, "try_acquire_owner_slot", spy_acquire)
    monkeypatch.setattr(manager, "ensure_owner_lease", wake)

    async def fake_send(_self: httpx.AsyncClient, request: httpx.Request, **_kw: Any):
        return httpx.Response(200, json={"ok": True, "path": request.url.path}, request=request)

    monkeypatch.setattr(httpx.AsyncClient, "send", fake_send)

    app = create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    owner_a_token = _make_edge_pst1("owner-a")
    owner_b_token = _make_edge_pst1("owner-b")
    expired_b_token = _make_edge_pst1("owner-b", exp_offset_s=-300)

    with TestClient(app) as client:
        # 1. Unauthenticated requests to Owner B protected routes -> 401 BEFORE slot or wake.
        for method, path in (
            ("POST", "/u/owner-b/api/one/pod/agent-chat"),
            ("GET", "/u/owner-b/api/one/pod/status"),
            ("GET", "/u/owner-b/api/one/pod/goals-plan"),
            ("POST", "/u/owner-b/api/one/pod/turn"),
        ):
            r = client.request(
                method, path, headers={"Origin": "https://one.hussh.si"}, content=b"{}"
            )
            assert r.status_code == 401, path
            assert r.json()["detail"]["code"] == SANDBOX_CALLER_UNAUTHORIZED
            assert r.headers.get("access-control-allow-origin") == "https://one.hussh.si"

        # 2. Malformed / garbage / expired bearer -> 401 BEFORE slot or wake.
        for bad_auth in ("Bearer junk", "Basic dXNlcjpwYXNz", f"Bearer {expired_b_token}"):
            r = client.post(
                "/u/owner-b/api/one/pod/agent-chat",
                headers={"Authorization": bad_auth},
                content=b"{}",
            )
            assert r.status_code == 401
            assert r.json()["detail"]["code"] == SANDBOX_CALLER_UNAUTHORIZED

        # 3. Owner A's valid session token targeting Owner B -> 403 BEFORE slot or wake.
        for method, path in (
            ("POST", "/u/owner-b/api/one/pod/agent-chat"),
            ("GET", "/u/owner-b/api/one/pod/status"),
            ("GET", "/u/owner-b/health"),
        ):
            r = client.request(
                method,
                path,
                headers={"Authorization": f"Bearer {owner_a_token}"},
                content=b"{}" if method == "POST" else None,
            )
            assert r.status_code == 403, path
            assert r.json()["detail"]["code"] == SANDBOX_OWNER_MISMATCH

        # 4. Cross-owner or forged signature on /session/admit -> 403 / 401 BEFORE slot or wake.
        now_ms = int(time.time() * 1000)
        owner_a_binding = {
            "kind": "pod_binding_v1",
            "hushh_id": "owner-a",
            "expires_at_ms": now_ms + 60_000,
        }
        owner_a_sig = "ed25519.kid-edge-1." + base64.urlsafe_b64encode(
            priv.sign(json.dumps(owner_a_binding, sort_keys=True, separators=(",", ":")).encode())
        ).decode("ascii").rstrip("=")
        cross_admit = client.post(
            "/u/owner-b/api/one/pod/session/admit",
            json={"binding": owner_a_binding, "signature": owner_a_sig},
        )
        assert cross_admit.status_code == 403
        assert cross_admit.json()["detail"]["code"] == SANDBOX_OWNER_MISMATCH

        owner_b_binding = {
            "kind": "pod_binding_v1",
            "hushh_id": "owner-b",
            "expires_at_ms": now_ms + 60_000,
        }
        forged_sig = "ed25519.kid-edge-1." + base64.urlsafe_b64encode(b"\x00" * 64).decode(
            "ascii"
        ).rstrip("=")
        forged_admit = client.post(
            "/u/owner-b/api/one/pod/session/admit",
            json={"binding": owner_b_binding, "signature": forged_sig},
        )
        assert forged_admit.status_code == 401
        assert forged_admit.json()["detail"]["code"] == SANDBOX_CALLER_UNAUTHORIZED

        # Assert ZERO slots were acquired and ZERO cold wakes were triggered by all rejections!
        assert slot_acquisitions == []
        assert manager.owner_inflight("owner-b") == 0
        wake.assert_not_awaited()

        # 5. Positive control: Owner B's valid session token wakes & proxies cleanly.
        ok = client.post(
            "/u/owner-b/api/one/pod/agent-chat",
            headers={"Authorization": f"Bearer {owner_b_token}"},
            content=b"{}",
        )
        assert ok.status_code == 200
        assert slot_acquisitions == ["owner-b"]
        wake.assert_awaited_once_with("owner-b")

        # 6. Positive control: Owner B's validly signed /session/admit passes edge gate.
        valid_b_sig = "ed25519.kid-edge-1." + base64.urlsafe_b64encode(
            priv.sign(json.dumps(owner_b_binding, sort_keys=True, separators=(",", ":")).encode())
        ).decode("ascii").rstrip("=")
        admit_ok = client.post(
            "/u/owner-b/api/one/pod/session/admit",
            json={"binding": owner_b_binding, "signature": valid_b_sig},
        )
        assert admit_ok.status_code == 200

        # 7. Positive control: Hub OIDC JWT bound to Owner B passes, while Owner A aud fails 403.
        def _fake_jwt(aud: str) -> str:
            h = base64.urlsafe_b64encode(b'{"alg":"RS256"}').decode().rstrip("=")
            p = (
                base64.urlsafe_b64encode(
                    json.dumps(
                        {
                            "iss": "https://accounts.google.com",
                            "aud": aud,
                            "exp": int(time.time()) + 300,
                        }
                    ).encode()
                )
                .decode()
                .rstrip("=")
            )
            s = base64.urlsafe_b64encode(b"\xbb" * 32).decode().rstrip("=")
            return f"{h}.{p}.{s}"

        jwt_wrong = client.get(
            "/u/owner-b/pod/info",
            headers={"Authorization": f"Bearer {_fake_jwt('https://edge.test/u/owner-a')}"},
        )
        assert jwt_wrong.status_code == 403
        assert jwt_wrong.json()["detail"]["code"] == SANDBOX_OWNER_MISMATCH

        jwt_ok = client.get(
            "/u/owner-b/pod/info",
            headers={"Authorization": f"Bearer {_fake_jwt('https://edge.test/u/owner-b')}"},
        )
        assert jwt_ok.status_code == 200


def test_puppy_relay_websocket_rejects_cross_owner_pst1_before_cold_wake(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Proof #6 (WebSocket): Owner A's pst1 token must not wake Owner B's cold pod."""
    from starlette.websockets import WebSocketDisconnect

    monkeypatch.setenv("HUSSH_PUPPY_SANDBOX_RELAY_ENABLED", "1")
    manager = SandboxEdgeGatewayManager(
        claim_client=_StubClaimClient(),
        master_seed=b"m" * 32,
        deploy_env="dev",
    )
    wake = AsyncMock(side_effect=AssertionError("cross-owner websocket must not wake pod"))
    monkeypatch.setattr(manager, "ensure_owner_lease", wake)
    app = create_sandbox_edge_gateway_app(manager, enable_reaper=False)
    owner_a_device_token = _make_edge_pst1("owner-a", role="device")
    with TestClient(app) as client:
        with pytest.raises(WebSocketDisconnect) as exc:
            with client.websocket_connect(
                "/u/owner-b/api/one/puppy/relay",
                headers={"Authorization": f"Bearer {owner_a_device_token}"},
            ):
                pass
        assert exc.value.code == 1008
    wake.assert_not_awaited()
