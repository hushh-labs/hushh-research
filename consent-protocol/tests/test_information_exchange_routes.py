# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Route-level tests for Hub and Pod Information Exchange surfaces."""

from __future__ import annotations

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, MagicMock

import pytest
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
    async def _fake_admitted(_authorization: str | None, _request):
        yield {"user_id": "owner-pod-1"}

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


def test_hub_read_and_dual_auth_routes(monkeypatch):
    fake_reads = MagicMock()
    fake_reads.list_envelopes = AsyncMock(
        return_value={"envelopes": [{"envelope_id": "env_1", "status": "released"}], "count": 1}
    )
    fake_reads.list_owner_secret_shares = AsyncMock(
        return_value={"shares": [{"share_id": "shs_1", "status": "active"}], "count": 1}
    )
    fake_reads.list_received_secret_shares = AsyncMock(
        return_value={"shares": [{"share_id": "secsh_rcv", "status": "active"}], "count": 1}
    )
    fake_reads.get_secret_share_audit = AsyncMock(
        return_value={
            "share_id": "shs_1",
            "secret_id": "sec_" + "a" * 16,
            "valid": True,
            "count": 1,
            "head_hash": "a" * 64,
            "broken_at_seq": None,
            "events": [{"seq": 1, "action": "created"}],
        }
    )
    fake_secrets = MagicMock()
    fake_secrets.access_share = AsyncMock(
        return_value={"share_id": "shs_1", "status": "active", "ciphertext_b64": "Y2lwaGVy"}
    )
    monkeypatch.setattr(hub_route, "_reads", lambda: fake_reads)
    monkeypatch.setattr(hub_route, "_secrets", lambda: fake_secrets)
    monkeypatch.setattr(
        hub_route, "require_firebase_auth_read_only", AsyncMock(return_value="recipient-fb-1")
    )

    client = _hub_client()
    list_env = client.get(
        "/api/one/information-exchange/envelopes?role=recipient",
        headers={"Authorization": "Bearer fb-jwt-token"},
    )
    assert list_env.status_code == 200
    assert list_env.json()["count"] == 1
    fake_reads.list_envelopes.assert_awaited_once_with(
        actor_user_id="recipient-fb-1", role="recipient", limit=50
    )

    list_shares = client.get(
        "/api/one/information-exchange/secrets/shares",
        headers={"Authorization": "Bearer fb-jwt-token"},
    )
    assert list_shares.status_code == 200
    assert list_shares.json()["shares"][0]["share_id"] == "shs_1"

    received = client.get(
        "/api/one/information-exchange/secrets/shares/received",
        headers={"Authorization": "Bearer fb-jwt-token"},
    )
    assert received.status_code == 200
    assert received.json()["shares"][0]["share_id"] == "secsh_rcv"
    fake_reads.list_received_secret_shares.assert_awaited_once_with(
        recipient_user_id="recipient-fb-1", limit=50
    )

    audit = client.get(
        "/api/one/information-exchange/secrets/shares/shs_1/audit",
        headers={"Authorization": "Bearer fb-jwt-token"},
    )
    assert audit.status_code == 200
    assert audit.json()["valid"] is True
    assert audit.json()["events"][0]["action"] == "created"

    access = client.post(
        "/api/one/information-exchange/secrets/shares/shs_1/access",
        headers={"Authorization": "Bearer fb-jwt-token"},
        json={"action": "revealed"},
    )
    assert access.status_code == 200
    fake_secrets.access_share.assert_awaited_once_with(
        share_id="shs_1", actor_user_id="recipient-fb-1", action="revealed", reason=""
    )

    # Unauthenticated #k= fragment-link open omits Authorization and passes actor_user_id=None.
    fake_secrets.access_share.reset_mock()
    anon_access = client.post(
        "/api/one/information-exchange/secrets/shares/cs_aaaaaaaaaaaaaaaaaaaaaa/access",
        json={"action": "revealed", "reason": "link_accessed"},
    )
    assert anon_access.status_code == 200
    fake_secrets.access_share.assert_awaited_once_with(
        share_id="cs_aaaaaaaaaaaaaaaaaaaaaa",
        actor_user_id=None,
        action="revealed",
        reason="link_accessed",
    )


def test_only_exact_prepare_path_uses_app_session():
    from api.middlewares.pod_ingress import is_app_surface

    path = "/api/one/pod/information-exchange/prepare"
    assert is_app_surface(path)
    assert not is_app_surface(path + "/untrusted")
    assert not is_app_surface("/api/one/pod/information-exchange/envelopes/allow")


def test_pod_prepare_rejects_missing_scope_before_any_connector_work(monkeypatch):
    from api.routes.one import pod_session
    from hushh_mcp.services.pod_session_authority import ROLE_APP

    authority = MagicMock()
    authority.verify_session.return_value = {"user_id": "owner", "scopes": ["pod.status"]}
    monkeypatch.setattr(pod_session, "authority_or_503", lambda: authority)
    monkeypatch.setattr(pod_route, "_require_enabled", lambda: None)
    dispatcher = MagicMock()
    monkeypatch.setattr(pod_route, "_dispatcher", dispatcher)
    app = FastAPI()
    app.include_router(pod_route.router)
    result = TestClient(app).post(
        "/api/one/pod/information-exchange/prepare",
        json={"request_id": "test_request", "query": "files"},
        headers={"Authorization": "Bearer synthetic"},
    )
    assert result.status_code == 403
    authority.verify_session.assert_called_once_with("synthetic", expected_role=ROLE_APP)
    dispatcher.assert_not_called()


@pytest.mark.asyncio
async def test_read_queries_default_pool_uses_db_connection_get_pool(monkeypatch):
    import db.connection as db_connection
    from hushh_mcp.services.information_exchange.contracts import ExchangeError
    from hushh_mcp.services.information_exchange.read_queries import (
        InformationExchangeReadQueries,
    )

    class _FakeConn:
        async def fetchval(self, _sql: str, *_args):
            return False

        async def fetch(self, _sql: str, *_args):
            return []

        async def fetchrow(self, _sql: str, *_args):
            return None

    class _FakeAcquire:
        async def __aenter__(self):
            return _FakeConn()

        async def __aexit__(self, *_exc):
            return False

    class _FakePool:
        def acquire(self):
            return _FakeAcquire()

    async def _fake_get_pool():
        return _FakePool()

    monkeypatch.setattr(db_connection, "get_pool", _fake_get_pool)
    reader = InformationExchangeReadQueries()

    envelopes = await reader.list_envelopes(actor_user_id="owner-1")
    shares = await reader.list_owner_secret_shares(owner_user_id="owner-1")
    received = await reader.list_received_secret_shares(recipient_user_id="recipient-1")
    with pytest.raises(ExchangeError) as exc_info:
        await reader.get_secret_share_audit(share_id="shs_missing", owner_user_id="owner-1")

    assert envelopes == {"envelopes": [], "count": 0}
    assert shares == {"shares": [], "count": 0}
    assert received == {"shares": [], "count": 0}
    assert exc_info.value.code == "secret_share_not_found"


def test_http_logs_unexpected_exception_type_only(caplog):
    import logging

    with caplog.at_level(logging.ERROR, logger="api.routes.one.information_exchange"):
        exc = hub_route._http(RuntimeError("private-payload-must-not-appear"))

    assert exc.status_code == 500
    assert any("RuntimeError" in rec.message for rec in caplog.records)
    assert all("private-payload-must-not-appear" not in rec.message for rec in caplog.records)
