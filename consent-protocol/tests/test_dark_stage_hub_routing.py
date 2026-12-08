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

    live_req = _make_request(
        {
            "host": "consent-protocol-rpphvsc3tq-uc.a.run.app",
            "x-forwarded-host": "stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
        }
    )
    assert expected_pod_hub_audience_for_request(live_req) == live_url
    assert pod_hub_stage_audience_for_host("evil.example.com") is None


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
    assert (
        _resolve_prefix_gateway_base_url("consent-protocol-rpphvsc3tq-uc.a.run.app") == live_prefix
    )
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
