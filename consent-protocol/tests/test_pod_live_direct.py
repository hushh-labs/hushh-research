# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Unit tests for direct-to-pod ADK Live Voice readiness, ticket, and WS door."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from api.routes.one import pod_live_direct


@pytest.fixture(autouse=True)
def _clean_tickets():
    pod_live_direct._POD_LIVE_TICKETS.clear()
    yield
    pod_live_direct._POD_LIVE_TICKETS.clear()


@pytest.mark.parametrize(
    ("env_name", "k_service", "container_app", "expected"),
    [
        ("local", "", "", True),
        ("development", "", "", True),
        ("uat", "", "", False),
        ("staging", "", "", False),
        ("production", "", "", False),
        ("local", "one-pod-123", "", False),
        ("local", "", "ca-pod-123", False),
    ],
)
def test_local_floci_sandbox_mode_is_fail_closed_outside_local(
    monkeypatch, env_name: str, k_service: str, container_app: str, expected: bool
):
    monkeypatch.setenv("ENVIRONMENT", env_name)
    monkeypatch.setenv("HUSSH_LOCAL_FLOCI_POD", "1")
    if k_service:
        monkeypatch.setenv("K_SERVICE", k_service)
    else:
        monkeypatch.delenv("K_SERVICE", raising=False)
    if container_app:
        monkeypatch.setenv("CONTAINER_APP_NAME", container_app)
    else:
        monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)
    assert pod_live_direct._is_local_floci_sandbox_mode() is expected


def test_single_use_ticket_consumes_once_and_refuses_replay():
    ticket, record = pod_live_direct.issue_pod_live_ticket(
        user_id="uid-1",
        hushh_id="ha1_owner_1",
        consent_token="tok-1",  # noqa: S106
        local_floci_direct=True,
    )
    assert record.session_id.startswith("voice_")
    first = pod_live_direct.consume_pod_live_ticket(ticket)
    assert first == record
    assert pod_live_direct.consume_pod_live_ticket(ticket) is None
    assert pod_live_direct.consume_pod_live_ticket("") is None


def test_direct_readiness_and_session_in_local_floci_mode(monkeypatch):
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("ENVIRONMENT", "local")
    monkeypatch.setenv("HUSSH_LOCAL_FLOCI_POD", "1")
    monkeypatch.setenv("HUSSH_ID", "ha1_local_owner")
    monkeypatch.setenv("ACE_SANDBOX_ID", "local-floci-ace")
    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "true")
    monkeypatch.setenv("GENAI_GOOGLE_CLOUD_PROJECT", "hushh-vertex-personal54")
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)

    import pod_server

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    readiness = client.get(
        "/api/one/pod/live/readiness",
        headers={"X-Hussh-Local-Uid": "uid-local-1"},
    )
    assert readiness.status_code == 200
    body = readiness.json()
    assert body["enabled"] is True
    assert body["status"] == "ready"
    assert body["platform"] == "ace"
    assert body["ws_path"] == "/api/one/pod/live/ws"
    assert body["model"]

    session = client.post(
        "/api/one/pod/live/session",
        headers={"X-Hussh-Local-Uid": "uid-local-1"},
        json={},
    )
    assert session.status_code == 200
    sbody = session.json()
    assert sbody["ticket"]
    assert sbody["ws_path"] == "/api/one/pod/live/ws"

    # Unauthenticated WS without ticket must close 1008 before accept.
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/one/pod/live/ws"):
            pass


def test_direct_readiness_honestly_disables_azure_byoc(monkeypatch):
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("ENVIRONMENT", "local")
    monkeypatch.setenv("HUSSH_LOCAL_FLOCI_POD", "1")
    monkeypatch.setenv("CONTAINER_APP_NAME", "")
    monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "true")
    monkeypatch.setattr(pod_live_direct, "workload_platform", lambda: "azure")

    import pod_server

    client = TestClient(pod_server.app, raise_server_exceptions=False)
    readiness = client.get("/api/one/pod/live/readiness")
    assert readiness.status_code == 200
    body = readiness.json()
    assert body["enabled"] is False
    assert body["platform"] == "azure"
    assert body["reason"] == "voice_disabled"
    assert "Azure" in (body["guidance"] or "")


@pytest.mark.asyncio
async def test_hosted_live_session_requires_consent_token_and_binds_grants(monkeypatch):
    from fastapi import HTTPException

    monkeypatch.setattr(pod_live_direct, "voice_available", lambda: True)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.agent_tree.resolve_active_live_model",
        lambda: "gemini-3.8-live",
    )

    with pytest.raises(HTTPException) as missing:
        await pod_live_direct.create_pod_live_session(
            payload=pod_live_direct.PodLiveSessionRequest(),
            x_consent_token=None,
            owner=("uid-hosted-1", "ha1_hosted_1", False, "tdv_web"),
        )
    assert missing.value.status_code == 403
    assert missing.value.detail["code"] == "POD_VOICE_CONSENT_REQUIRED"

    minted = await pod_live_direct.create_pod_live_session(
        payload=pod_live_direct.PodLiveSessionRequest(
            data_door_grants={"invoke": "synthetic-invoke"}
        ),
        x_consent_token="synthetic-pkm-read",  # noqa: S106
        owner=("uid-hosted-1", "ha1_hosted_1", False, "tdv_web"),
    )
    record = pod_live_direct.consume_pod_live_ticket(minted.ticket)
    assert record is not None
    assert record.consent_token == "synthetic-pkm-read"  # noqa: S105
    assert record.data_door_grants == {"invoke": "synthetic-invoke"}
    assert record.local_floci_direct is False
