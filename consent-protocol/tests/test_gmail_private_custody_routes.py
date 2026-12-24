"""Sovereign-pod Connector Custody and Gmail private-custody fail-fast tests."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest


def test_transition_target_admits_web_ios_and_android_for_confidential_sandbox_and_byoc():
    from hushh_mcp.services.google_connector_transition_store import (
        _transition_target,
        legacy_publication_closed,
    )

    for profile in ("hussh_web", "hussh_ios", "hussh_android"):
        assert _transition_target("ace", profile) is True
        assert _transition_target("user_gcp", profile) is True
        assert (
            legacy_publication_closed(
                {
                    "deployment_target": "ace",
                    "backend_metadata": {"googleConnectorTransition": {"profile": profile}},
                }
            )
            is True
        )


def test_gmail_route_maps_google_private_custody_refusal_to_http_409_never_500():
    from api.routes.finance.gmail import _to_http_exception
    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.google_connector_transition_store import (
        PRIVATE_AGENT_REQUIRED_REASON,
        TransitionRefused,
    )

    err = GoogleConnectionError(
        "Use your private agent to connect Google.",
        status_code=409,
        reason_code=PRIVATE_AGENT_REQUIRED_REASON,
    )
    mapped = _to_http_exception(err, operation="connect_complete")
    assert mapped.status_code == 409
    assert mapped.detail == {
        "code": PRIVATE_AGENT_REQUIRED_REASON,
        "reason_code": PRIVATE_AGENT_REQUIRED_REASON,
        "message": "Use your private agent to connect Google.",
        "retryable": False,
    }

    refused = _to_http_exception(
        TransitionRefused("GOOGLE_TRANSITION_BUSY", 409), operation="connect_start"
    )
    assert refused.status_code == 409
    assert refused.detail["code"] == "GOOGLE_TRANSITION_BUSY"
    assert refused.detail["retryable"] is False


@pytest.mark.asyncio
async def test_gmail_start_and_native_start_fail_fast_with_409_before_auth_code_is_issued(
    monkeypatch: pytest.MonkeyPatch,
):
    from hushh_mcp.services.gmail_receipts_service import GmailReceiptsService
    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.google_connector_transition_store import PRIVATE_AGENT_REQUIRED_REASON

    class _FakeDb:
        def execute_raw(self, sql: str, params: dict | None = None):
            assert "personal_agent_registry" in sql
            return SimpleNamespace(
                data=[
                    {
                        "deployment_target": "ace",
                        "backend_metadata": {"googleConnectorTransition": {"profile": "hussh_ios"}},
                    }
                ]
            )

    svc = GmailReceiptsService()
    svc._db = _FakeDb()
    monkeypatch.setattr(svc, "is_configured", lambda: True)
    monkeypatch.setattr(
        svc, "_resolve_oauth_redirect_uri", lambda uri: "https://uat.one.hussh.ai/cb"
    )
    monkeypatch.setattr(svc, "_oauth_client_id", lambda: "client-id.apps.googleusercontent.com")

    with pytest.raises(GoogleConnectionError) as web_err:
        await svc.start_connect(
            user_id="private-owner",
            redirect_uri=None,
            login_hint=None,
            include_granted_scopes=False,
        )
    assert web_err.value.status_code == 409
    assert web_err.value.reason_code == PRIVATE_AGENT_REQUIRED_REASON

    with pytest.raises(GoogleConnectionError) as native_err:
        await svc.start_native_connect(purpose="read", user_id="private-owner")
    assert native_err.value.status_code == 409
    assert native_err.value.reason_code == PRIVATE_AGENT_REQUIRED_REASON


@pytest.mark.asyncio
async def test_gmail_status_reports_private_agent_required_when_custody_moved(
    monkeypatch: pytest.MonkeyPatch,
):
    from hushh_mcp.services.gmail_receipts_service import GmailApiError, GmailReceiptsService

    class _FakeDb:
        def execute_raw(self, sql: str, params: dict | None = None):
            if "personal_agent_registry" in sql:
                return SimpleNamespace(
                    data=[
                        {
                            "deployment_target": "ace",
                            "backend_metadata": {
                                "googleConnectorTransition": {"profile": "hussh_web"}
                            },
                        }
                    ]
                )
            return SimpleNamespace(data=[])

    svc = GmailReceiptsService()
    svc._db = _FakeDb()
    monkeypatch.setattr(svc, "_read_status_snapshot", AsyncMock(return_value=(None, None)))
    monkeypatch.setattr(
        svc,
        "_require_hub_content",
        AsyncMock(side_effect=GmailApiError("private", status_code=409)),
    )

    payload = await svc.get_status(user_id="private-owner")
    assert payload["connected"] is False
    assert payload["private_agent_required"] is True


@pytest.mark.asyncio
async def test_personal_agent_status_exposes_canonical_connector_custody(
    monkeypatch: pytest.MonkeyPatch,
):
    from api.routes.one.personal_agent import resolve_personal_agent_status

    class _FakeRegistry:
        def __init__(self, row: dict | None):
            self._row = row

        async def get_by_user(self, _uid: str):
            return self._row

    monkeypatch.setattr(
        "hushh_mcp.services.pooled_sandbox_cutover.sandbox_pool_cutover_enabled",
        lambda: False,
    )

    monkeypatch.setattr(
        "api.routes.one.personal_agent.resolve_observed_hosting_mode",
        AsyncMock(return_value="hussh_pods"),
    )
    sandbox_status = await resolve_personal_agent_status(
        user_id="sandbox-user",
        registry=_FakeRegistry({"status": "active", "deployment_target": "ace"}),
    )
    assert sandbox_status["hostingMode"] == "hussh_pods"
    assert sandbox_status["connectorCustody"] == "private_agent"

    monkeypatch.setattr(
        "api.routes.one.personal_agent.resolve_observed_hosting_mode",
        AsyncMock(return_value="byoc"),
    )
    byoc_status = await resolve_personal_agent_status(
        user_id="byoc-user",
        registry=_FakeRegistry({"status": "active", "deployment_target": "user_gcp"}),
    )
    assert byoc_status["connectorCustody"] == "private_agent"

    monkeypatch.setattr(
        "api.routes.one.personal_agent.resolve_observed_hosting_mode",
        AsyncMock(return_value="unplaced"),
    )
    unplaced_status = await resolve_personal_agent_status(
        user_id="unplaced-user",
        registry=_FakeRegistry(None),
    )
    assert unplaced_status["hostingMode"] == "unplaced"
    assert unplaced_status["connectorCustody"] == "private_agent"
