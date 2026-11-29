# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Route-level tests for Hub and Pod Information Exchange surfaces."""

from __future__ import annotations

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, MagicMock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_vault_owner_token
from api.routes.one import information_exchange as hub_route
from api.routes.one import pod_information_exchange as pod_route
from hushh_mcp.services.information_exchange.contracts import CoverageAssessment
from hushh_mcp.services.information_exchange.preparation_dispatcher import PreparationResult


def _hub_client() -> TestClient:
    app = FastAPI()
    app.include_router(hub_route.router)
    app.dependency_overrides[require_vault_owner_token] = lambda: {
        "user_id": "owner-1",
        "agent_id": "self",
        "token": "HCT:test",
    }
    return TestClient(app)


def test_hub_prepare_route_dispatches_cleanly_for_private_pod_owner(monkeypatch):
    fake_dispatcher = MagicMock()
    fake_dispatcher.prepare = AsyncMock(
        return_value=PreparationResult(
            request_id="req_hub_1",
            status="ready",
            execution_mode="pod_direct",
            hosting_mode="byoc",
            assessment=CoverageAssessment(
                coverage_status="matched",
                requested_periods=["2025-01"],
                covered_periods=["2025-01"],
                missing_periods=[],
                matched_files=[],
                summary="Verified inside owner BYOC pod.",
            ),
            scanned_count=1,
            message="Verified inside owner BYOC pod.",
        )
    )
    monkeypatch.setattr(hub_route, "_dispatcher", lambda: fake_dispatcher)

    client = _hub_client()
    resp = client.post(
        "/api/one/information-exchange/prepare",
        json={
            "request_id": "req_hub_1",
            "query": "2025 Schwab statements",
            "requested_periods": ["2025-01"],
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["execution_mode"] == "pod_direct"
    assert body["hosting_mode"] == "byoc"
    assert body["assessment"]["coverage_status"] == "matched"


def test_pod_prepare_route_runs_in_pod_with_verified_session(monkeypatch):
    @asynccontextmanager
    async def _fake_admitted(_owner_id: str, timeout: float = 90.0):
        yield

    fake_session = MagicMock(owner_id="owner-pod-1")
    fake_dispatcher = MagicMock()
    fake_dispatcher.prepare = AsyncMock(
        return_value=PreparationResult(
            request_id="req_pod_2",
            status="ready",
            execution_mode="pod_direct",
            hosting_mode="hussh_pods",
            assessment=CoverageAssessment(
                coverage_status="no_match",
                requested_periods=["2025-04"],
                covered_periods=[],
                missing_periods=["2025-04"],
                matched_files=[],
                summary="No matching April 2025 statements in Drive.",
            ),
            scanned_count=0,
            message="No matching April 2025 statements in Drive.",
        )
    )
    monkeypatch.setattr(pod_route, "_require_enabled", lambda: None)
    monkeypatch.setattr(pod_route, "verified_session", lambda _auth, role="app": fake_session)
    monkeypatch.setattr(pod_route, "_admitted", _fake_admitted)
    monkeypatch.setattr(pod_route, "_dispatcher", lambda: fake_dispatcher)

    app = FastAPI()
    app.include_router(pod_route.router)
    client = TestClient(app)
    resp = client.post(
        "/api/one/pod/information-exchange/prepare",
        headers={"Authorization": "Bearer pst1.test"},
        json={
            "request_id": "req_pod_2",
            "query": "April 2025 statements",
            "requested_periods": ["2025-04"],
        },
    )
    assert resp.status_code == 200
    assert resp.json()["assessment"]["coverage_status"] == "no_match"
