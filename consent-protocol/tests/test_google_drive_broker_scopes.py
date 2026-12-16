"""Signed Pod bridge must project only the Drive authority observed on the Hub."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from api.routes.one import google, pod_identity_auth
from hushh_mcp.services import (
    external_connector_google_oauth,
    external_connector_oauth_service,
    personal_agent_hosting,
    personal_agent_registry_repo,
    pod_access_audit,
)
from hushh_mcp.services.google_drive_oauth_contract import DRIVE_FILE_SCOPE, LIVE_DRIVE_SCOPE

READ_ONLY = LIVE_DRIVE_SCOPE + ".readonly"


@pytest.fixture
def bridge(monkeypatch):
    principal = SimpleNamespace(signed=True, standby=False, hushh_id="pod")
    monkeypatch.setattr(pod_identity_auth, "verify_pod_request", AsyncMock(return_value=principal))
    registry = SimpleNamespace(get_by_hushh_id=AsyncMock(return_value={"user_id": "owner"}))
    monkeypatch.setattr(personal_agent_registry_repo, "PersonalAgentRegistryRepo", lambda: registry)
    monkeypatch.setattr(
        pod_access_audit, "resolve_serving_owner_hushh_id", AsyncMock(return_value="pod")
    )
    monkeypatch.setattr(
        personal_agent_hosting, "get_owner_hosting_mode", AsyncMock(return_value="hussh_pods")
    )
    current = AsyncMock()
    drive = SimpleNamespace(current_credential=current)
    monkeypatch.setattr(
        external_connector_oauth_service,
        "get_external_connector_oauth_service",
        lambda: SimpleNamespace(drive=lambda: drive),
    )

    async def call(action="access_token", level="read"):
        payload = google.PodGoogleAccessTokenRequest(service="drive", action=action, level=level)
        req = SimpleNamespace(body=AsyncMock(return_value=payload.model_dump_json().encode()))
        return await google.broker_pod_google_access_token(req, None)

    return current, call


def observation(*scopes, profile="live", expires=3600):
    row = {
        "status": "connected",
        "connection_generation": 7,
        "credential_expires_at": datetime.now(UTC) + timedelta(seconds=expires),
    }
    credential = {
        "profile": profile,
        "subject": "subject",
        "accessToken": "synthetic",
        "grantedScopes": ["email", "openid", *scopes],
    }
    return row, credential


@pytest.mark.parametrize(
    "profile,scopes",
    [
        ("selected", [DRIVE_FILE_SCOPE]),
        ("live", [READ_ONLY]),
        ("live", [LIVE_DRIVE_SCOPE, DRIVE_FILE_SCOPE]),
    ],
)
async def test_grant_reports_exact_drive_scopes_without_refresh(bridge, profile, scopes):
    current, call = bridge
    row, credential = observation(*scopes, profile=profile, expires=-1)
    # Hub OAuth currently issues selected and full profiles. Read-only is a Pod capability.
    if READ_ONLY not in scopes:
        issuer = external_connector_google_oauth.ExternalConnectorGoogleOAuth(
            db=None, registry=None, credentials=None, state_codec=None, lifecycle=SimpleNamespace()
        )
        fields = issuer._token_fields(
            {
                "access_token": "synthetic",
                "token_type": "Bearer",
                "expires_in": 3600,
                "scope": " ".join(credential.pop("grantedScopes")),
            },
            profile=profile,
        )
        credential.update(fields)
    current.return_value = row, credential
    result = await call("grant")
    assert result["grantedScopes"] == sorted(scopes)
    assert "accessToken" not in result
    current.assert_awaited_once_with(user_id="owner", refresh=False)


@pytest.mark.parametrize(
    "scopes,profile,level",
    [
        ([DRIVE_FILE_SCOPE], "selected", "read"),
        ([DRIVE_FILE_SCOPE], "selected", "manage"),
        ([READ_ONLY], "live", "manage"),
        ([LIVE_DRIVE_SCOPE], "selected", "read"),
        ([LIVE_DRIVE_SCOPE], "live", "read_calendar_list"),
        ([], "live", "read"),
        ([LIVE_DRIVE_SCOPE, None], "live", "read"),
        ([LIVE_DRIVE_SCOPE, "foreign"], "live", "read"),
        ([LIVE_DRIVE_SCOPE, LIVE_DRIVE_SCOPE], "live", "read"),
    ],
)
async def test_insufficient_evidence_never_refreshes_or_exposes_token(
    bridge, scopes, profile, level
):
    current, call = bridge
    current.return_value = observation(*scopes, profile=profile, expires=-1)
    with pytest.raises(HTTPException) as error:
        await call(level=level)
    assert error.value.status_code == 403
    assert error.value.detail == {"code": "SCOPE_NOT_GRANTED"}
    current.assert_awaited_once_with(user_id="owner", refresh=False)


@pytest.mark.parametrize("raw", [None, LIVE_DRIVE_SCOPE, {LIVE_DRIVE_SCOPE: True}, []])
async def test_legacy_scope_string_cannot_supply_missing_grant(bridge, raw):
    current, call = bridge
    row, credential = observation()
    credential.update(scope=LIVE_DRIVE_SCOPE, grantedScopes=raw)
    current.return_value = row, credential
    with pytest.raises(HTTPException) as error:
        await call("grant")
    assert error.value.status_code == 403


@pytest.mark.parametrize("scope,level", [(READ_ONLY, "read"), (LIVE_DRIVE_SCOPE, "manage")])
async def test_authorized_fresh_token_keeps_observed_scope(bridge, scope, level):
    current, call = bridge
    current.return_value = observation(scope)
    result = await call(level=level)
    assert result["accessToken"] == "synthetic"
    assert result["grantedScopes"] == [scope]
    current.assert_awaited_once_with(user_id="owner", refresh=False)


@pytest.mark.parametrize("change", ["subject", "generation", "scope", "unchanged"])
async def test_recheck_after_refresh(bridge, change):
    current, call = bridge
    row, credential = observation(LIVE_DRIVE_SCOPE)
    if change == "subject":
        credential["subject"] = "other"
    if change == "generation":
        row["connection_generation"] += 1
    if change == "scope":
        credential["grantedScopes"] = ["openid", "email", READ_ONLY]
    current.side_effect = [observation(LIVE_DRIVE_SCOPE, expires=-1), (row, credential)]
    if change == "unchanged":
        assert (await call(level="manage"))["accessToken"] == "synthetic"
    else:
        with pytest.raises(HTTPException) as error:
            await call(level="manage")
        assert error.value.status_code in {403, 409}
    assert [c.kwargs["refresh"] for c in current.await_args_list] == [False, True]


@pytest.mark.parametrize("missing", ["subject", "generation", "verification"])
async def test_unverified_or_unbound_grant_cannot_refresh(bridge, missing):
    current, call = bridge
    row, credential = observation(LIVE_DRIVE_SCOPE, expires=-1)
    if missing == "subject":
        del credential["subject"]
    elif missing == "generation":
        del row["connection_generation"]
    else:
        row["status"] = "verifying"
    current.return_value = row, credential
    with pytest.raises(HTTPException) as error:
        await call()
    assert error.value.status_code == 403
    current.assert_awaited_once_with(user_id="owner", refresh=False)
