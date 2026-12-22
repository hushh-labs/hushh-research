# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Verify host-aware dark-stage Hub audience and storage-prefix pairing."""

from __future__ import annotations

import pytest
from starlette.requests import Request

from api.routes.one.pod_identity_auth import expected_pod_hub_audience_for_request
from hushh_mcp.runtime_settings import pod_hub_stage_audience_for_host
from hushh_mcp.services.hosted_ace_placement import retained_hosted_ace_placement
from hushh_mcp.services.pod_capability_broker import _resolve_prefix_gateway_base_url
from hushh_mcp.services.pooled_sandbox_cutover import sandbox_pool_cutover_enabled


def _make_request(headers: dict[str, str]) -> Request:
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/one/pod/custody/storage-token",
        "query_string": b"",
        "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers.items()],
    }
    return Request(scope)


def test_stage_hub_audience_matches_exact_host_and_ignores_forwarded_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live_url = "https://consent-protocol-rpphvsc3tq-uc.a.run.app"
    stage_url = "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app"
    monkeypatch.setenv("HUSSH_HUB_BASE_URL", live_url)
    monkeypatch.setenv("HUSSH_STAGE_HUB_BASE_URL", stage_url)
    monkeypatch.delenv("POD_HUB_EXPECTED_AUDIENCE", raising=False)

    stage_req = _make_request({"host": "stage---consent-protocol-rpphvsc3tq-uc.a.run.app"})
    assert expected_pod_hub_audience_for_request(stage_req) == stage_url

    stage_api_req = _make_request({"host": "stage.api.hussh.ai"})
    assert expected_pod_hub_audience_for_request(stage_api_req) == stage_url
    assert pod_hub_stage_audience_for_host("stage.api.hussh.si") == stage_url

    live_req = _make_request(
        {
            "host": "consent-protocol-rpphvsc3tq-uc.a.run.app",
            "x-forwarded-host": "stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
        }
    )
    assert expected_pod_hub_audience_for_request(live_req) == live_url
    assert pod_hub_stage_audience_for_host("api.hussh.ai") is None
    assert pod_hub_stage_audience_for_host("evil.example.com") is None

    monkeypatch.delenv("HUSSH_STAGE_HUB_BASE_URL", raising=False)
    assert pod_hub_stage_audience_for_host("stage.api.hussh.ai") is None


def test_prefix_gateway_base_url_pairs_with_dark_stage_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    live_prefix = "https://consent-protocol-rpphvsc3tq-uc.a.run.app/api/one/pod/storage-gateway"
    stage_prefix = (
        "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app/api/one/pod/storage-gateway"
    )
    monkeypatch.setenv("HUSSH_HUB_STORAGE_PREFIX_BASE_URL", live_prefix)
    monkeypatch.setenv("HUSSH_STAGE_HUB_STORAGE_PREFIX_BASE_URL", stage_prefix)
    monkeypatch.setenv(
        "HUSSH_STAGE_HUB_BASE_URL", "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app"
    )

    assert (
        _resolve_prefix_gateway_base_url("stage---consent-protocol-rpphvsc3tq-uc.a.run.app")
        == stage_prefix
    )
    assert _resolve_prefix_gateway_base_url("stage.api.hussh.ai") == stage_prefix
    assert _resolve_prefix_gateway_base_url("stage.api.hussh.si") == stage_prefix
    assert (
        _resolve_prefix_gateway_base_url("consent-protocol-rpphvsc3tq-uc.a.run.app") == live_prefix
    )
    assert _resolve_prefix_gateway_base_url("api.hussh.ai") == live_prefix
    assert _resolve_prefix_gateway_base_url(None) == live_prefix


def test_production_lane_enables_pooled_sandbox_cutover_and_placement(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "true")
    monkeypatch.setenv("HUSSH_AGENT_SANDBOX_CUTOVER_ENABLED", "1")
    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", "https://sandbox-edge-gateway.a.run.app")
    monkeypatch.setenv("HUSSH_SANDBOX_IDENTITY_MASTER_KEY", "x" * 64)

    assert sandbox_pool_cutover_enabled() is True

    import hashlib

    owner_id = "user_prod_123"
    hushh_id = "ha1_abcdefghijklmnopqrstuvwxyz234567"
    url = f"https://sandbox-edge-gateway.a.run.app/u/{hushh_id}"
    row = {
        "user_id": owner_id,
        "hushh_id": hushh_id,
        "deployment_target": "ace",
        "backend": "ace",
        "a2a_route": url,
        "backend_metadata": {
            "tenancy": "hussh-hosted",
            "url": url,
            "ingress": "direct",
            "endpointVersion": 1,
            "hostedAceAdmission": {
                "version": 1,
                "environment": "production",
                "ownerId": owner_id,
                "ownerHash": "sha256:" + hashlib.sha256(owner_id.encode("utf-8")).hexdigest(),
                "hushhId": hushh_id,
                "url": url,
            },
        },
    }
    placement = retained_hosted_ace_placement(row)
    assert placement is not None
    assert placement.environment == "production"
    assert placement.url == url


@pytest.mark.asyncio
async def test_edge_gateway_and_virgin_standby_propagate_production_deploy_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    import http.client
    import json
    import os
    from unittest.mock import MagicMock

    import httpx

    from hushh_mcp.services.agent_sandbox.edge_gateway_app import (
        ClaimedSandboxEndpoint,
        SandboxEdgeGatewayManager,
        derive_owner_pod_identity,
    )
    from hushh_mcp.services.agent_sandbox.virgin_standby import VirginStandbyRuntime

    captured_payload: dict = {}

    async def _fake_post(self: httpx.AsyncClient, url: str, **kwargs):
        captured_payload.update(kwargs.get("json") or {})
        owner = captured_payload["hushh_id"]
        _, public, key_id = derive_owner_pod_identity(b"p" * 32, owner)
        return httpx.Response(
            status_code=200,
            json={
                "status": "activating",
                "hushh_id": owner,
                "lease_id": captured_payload["lease_id"],
                "podKeyId": key_id,
                "publicKey": public,
            },
            request=httpx.Request("POST", url),
        )

    async def _fake_get(self: httpx.AsyncClient, url: str, **_kwargs):
        return httpx.Response(
            status_code=200,
            json={"status": "healthy"},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "post", _fake_post)
    monkeypatch.setattr(httpx.AsyncClient, "get", _fake_get)

    manager = SandboxEdgeGatewayManager(
        claim_client=MagicMock(),
        master_seed=b"p" * 32,
        deploy_env="production",
        hub_url="https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
    )
    rules = manager._build_lease_domain_rules()
    assert "*" not in rules
    assert rules["stage---consent-protocol-rpphvsc3tq-uc.a.run.app"] == "allow"

    await manager._activate_claimed_sandbox(
        hushh_id="ha1_prod_test_owner",
        lease_id="lease_prod_1",
        endpoint=ClaimedSandboxEndpoint(
            claim_name="claim-prod-1",
            sandbox_name="sbx-prod-1",
            namespace="hussh-agents",
            pod_ip="10.0.0.15",
            port=8080,
        ),
    )
    assert captured_payload["deploy_env"] == "production"

    # Snapshot os.environ keys that VirginStandbyRuntime mutates so tests stay isolated.
    saved_env = dict(os.environ)
    for key in (
        "HUSHH_DEPLOY_ENV",
        "ENVIRONMENT",
        "ONE_MAIN_CHAT_LOCATION_ENABLED",
        "POD_COMPUTER_USE_ENABLED",
        "HUSSH_SANDBOX_ACTIVATION_TOKEN",
    ):
        monkeypatch.delenv(key, raising=False)

    handoff_called: list[tuple[str, int]] = []
    runtime = VirginStandbyRuntime(
        bind_host="127.0.0.1",
        port=0,
        activation_guard="",
        tmp_dir=tmp_path,
        asgi_launcher=lambda host, port: handoff_called.append((host, port)),
        uid=10001,
    )
    runtime.start_background()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=5)
        try:
            conn.request(
                "POST",
                "/internal/v1/activate-lease",
                body=json.dumps(captured_payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            resp = conn.getresponse()
            assert resp.status == 200
        finally:
            conn.close()
        assert runtime._serve_thread is not None
        runtime._serve_thread.join(timeout=5)
        assert handoff_called
        assert os.environ.get("HUSHH_DEPLOY_ENV") == "production"
        assert os.environ.get("ENVIRONMENT") == "production"
        assert os.environ.get("ONE_MAIN_CHAT_LOCATION_ENABLED") == "true"
        assert os.environ.get("POD_COMPUTER_USE_ENABLED") is None
    finally:
        runtime.stop()
        os.environ.clear()
        os.environ.update(saved_env)


def test_production_cors_includes_dark_stage_and_capacitor_origins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import server as consent_server

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    monkeypatch.setenv("CORS_ALLOWED_ORIGINS", "https://one.hushh.ai")

    origins = consent_server._parse_cors_allowed_origins()
    for expected in (
        "https://one.hushh.ai",
        "https://stage.one.hussh.si",
        "https://stage.one.hussh.ai",
        "https://stage.one.hushh.si",
        "https://stage.one.hushh.ai",
        "app://localhost",
        "capacitor://localhost",
        "ionic://localhost",
        "https://localhost",
    ):
        assert expected in origins
    assert "*" not in origins


def test_explicit_production_passkey_rp_allowlist_merges_dark_stage_hosts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.services.vault_keys_service import VaultKeysService
    from hushh_mcp.services.webauthn_service import get_webauthn_settings

    monkeypatch.setenv(
        "PASSKEY_ALLOWED_RP_IDS",
        "localhost,127.0.0.1,one.hushh.ai,one.hussh.ai,one.hussh.si",
    )
    allowed = VaultKeysService._get_allowed_passkey_rp_ids()
    for host in (
        "one.hushh.ai",
        "stage.one.hussh.ai",
        "stage.one.hussh.si",
        "stage.one.hushh.ai",
        "stage.one.hushh.si",
    ):
        assert host in allowed
    assert "uat.one.hushh.ai" not in allowed

    monkeypatch.delenv("WEBAUTHN_ORIGINS", raising=False)
    monkeypatch.delenv("WEBAUTHN_RP_ID", raising=False)
    webauthn = get_webauthn_settings()
    assert "https://stage.one.hussh.ai" in webauthn.origins
    assert "https://stage.one.hussh.si" in webauthn.origins
