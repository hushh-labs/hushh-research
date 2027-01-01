# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Phase 3b-3 regression tests: Personal Sandbox Google Workspace, Action, Push & Schedule parity.

Proves that an activated Hussh Personal Sandbox (`virgin_pool_v1`, `hosted_ace_runtime()`)
supports Gmail, Google Calendar, Google Drive, owner-confirmed actions, todo sources,
Gmail push/maintenance, and scheduled model execution locally inside the isolated sandbox,
while strictly keeping:
  1. Google Contacts (`contacts`, `search_my_contacts`, `google_people`) BYOC-only (`owner_cloud_agent()`),
  2. Legacy hosted GCP/Azure pods refused (`hosted_pod_unavailable`), and
  3. Sentinel egress allowlist covering Google OAuth/OIDC/Gmail/Calendar/Drive without `people.googleapis.com`.
"""

from __future__ import annotations

import inspect
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.pod_connector_tools import (
    calendar_turn_refusal,
    pod_connector_roster,
    pod_tool_owner,
)
from hushh_mcp.one_adk.request_secrets import store_request_secret
from hushh_mcp.services.pod_gmail_local import PodLocalEmailReadPort, email_read_port
from hushh_mcp.services.pod_gmail_mailbox import pod_mailbox_actions
from hushh_mcp.services.pod_google_connections import calendar_runs_locally
from hushh_mcp.services.pod_owner_cloud import (
    hosted_ace_runtime,
    owner_cloud_agent,
    personal_sandbox_workspace_runtime,
    private_pod_runtime,
)

OWNER_UID = "user_personal_sandbox_parity"
HUSHH_ID = "ha1_sandbox_workspace_parity_001"


def _activate_personal_sandbox(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_SANDBOX_PROFILE", "virgin_pool_v1")
    monkeypatch.setenv("HUSSH_LEASE_ID", "lease_parity_001")
    monkeypatch.setenv("HUSSH_ID", HUSHH_ID)
    monkeypatch.delenv("HUSSH_POD_KMS_KEY", raising=False)
    monkeypatch.delenv("HUSSH_POD_KEY_VAULT_KEY", raising=False)
    monkeypatch.delenv("HUSSH_POD_AWS_KMS_KEY_ARN", raising=False)
    monkeypatch.delenv("HUSSH_POD_CELL_ID", raising=False)
    monkeypatch.delenv("HUSSH_POD_SLOT_ID", raising=False)
    monkeypatch.delenv("HUSSH_POD_GCP_DEPLOYMENT_JSON", raising=False)


def _owner_tool_context(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_connector_tools.pod_owner_user_id", lambda: OWNER_UID
    )
    secret_ref = store_request_secret("pod-session:test-local-token")
    return SimpleNamespace(
        user_id=OWNER_UID,
        state={
            agent_tree.STATE_USER_ID: OWNER_UID,
            agent_tree.STATE_EXECUTION_SURFACE: "typed_chat",
            "hussh:consent_token": secret_ref,
            agent_tree.STATE_DATA_DOOR_GRANTS: {},
        },
    )


def test_personal_sandbox_runtime_classification(monkeypatch: pytest.MonkeyPatch) -> None:
    _activate_personal_sandbox(monkeypatch)
    assert hosted_ace_runtime() is True
    assert private_pod_runtime() is True
    assert owner_cloud_agent() is False
    assert personal_sandbox_workspace_runtime() is True
    assert calendar_runs_locally() is True


@pytest.mark.asyncio
async def test_personal_sandbox_admits_gmail_calendar_drive_and_refuses_contacts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _activate_personal_sandbox(monkeypatch)
    ctx = _owner_tool_context(monkeypatch)

    assert await pod_tool_owner(ctx, "gmail") == OWNER_UID
    assert await pod_tool_owner(ctx, "calendar") == OWNER_UID
    assert await pod_tool_owner(ctx, "drive") == OWNER_UID
    # Contacts stays strictly BYOC-only (`owner_cloud_agent()`).
    assert await pod_tool_owner(ctx, "contacts") is None

    assert await calendar_turn_refusal(ctx) is None

    roster_names = {tool.__name__ for tool in pod_connector_roster()}
    assert "read_google_drive" in roster_names
    assert "discover_workspace_tools" in roster_names
    assert "discover_google_drive_tools" not in roster_names
    assert "propose_gmail_mailbox_change" in roster_names
    assert "propose_gmail_todo" in roster_names
    assert "search_my_contacts" not in roster_names


@pytest.mark.asyncio
async def test_personal_sandbox_dispatches_email_and_documents_specialists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _activate_personal_sandbox(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("GMAIL_CHAT_READS", "true")
    monkeypatch.setenv("GOOGLE_DRIVE_CHAT_READS", "true")
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", OWNER_UID)

    dispatched: list[tuple[str, str]] = []

    async def fake_specialist(agent_id: str, request: str, _tc: object) -> dict[str, str]:
        dispatched.append((agent_id, request))
        return {"status": "ok", "agent_id": agent_id}

    monkeypatch.setattr(agent_tree, "_specialist_turn", fake_specialist)
    ctx = _owner_tool_context(monkeypatch)

    mail_res = await agent_tree.ask_email_agent("Summarize recent emails", ctx)
    docs_res = await agent_tree.ask_documents_agent("Find Q4 board deck", ctx)

    # What the mail read never counts goes with it, so One does not answer zero for it.
    assert "attachments, receipts or invoices" in mail_res.pop("not_counted")
    assert mail_res == {"status": "ok", "agent_id": "agent_email"}
    assert docs_res == {"status": "ok", "agent_id": "agent_documents"}
    assert dispatched == [
        ("agent_email", "Summarize recent emails"),
        ("agent_documents", "Find Q4 board deck"),
    ]


def test_personal_sandbox_uses_local_email_port_and_mailbox_actions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _activate_personal_sandbox(monkeypatch)
    monkeypatch.setattr("hushh_mcp.services.pod_owner_cloud.pod_owner_user_id", lambda: OWNER_UID)

    local_tok = "pod-session:" + "tok"
    port = email_read_port(OWNER_UID, scope_token="", turn_token=local_tok)
    assert isinstance(port, PodLocalEmailReadPort)
    assert pod_mailbox_actions() is not None


@pytest.mark.asyncio
async def test_personal_sandbox_refuses_contacts_connector_put(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from api.routes.one.pod_connectors import run_connector_put

    _activate_personal_sandbox(monkeypatch)
    monkeypatch.setattr(
        "api.routes.one.pod_connectors._admit",
        AsyncMock(return_value={"user_id": OWNER_UID}),
    )

    local_tok = "pod-session:" + "tok"
    resp = await run_connector_put(
        "contacts",
        envelope={"invalid": True},
        consent_token=local_tok,
    )
    assert resp.status_code == 422
    assert b"CONTACTS_OWNER_CLOUD_ONLY" in resp.body


def test_edge_gateway_sentinel_allowlist_includes_oidc_and_excludes_people() -> None:
    from hushh_mcp.services.agent_sandbox import edge_gateway_app

    src = inspect.getsource(edge_gateway_app)
    assert '"oauth2.googleapis.com": "allow"' in src
    assert '"openidconnect.googleapis.com": "allow"' in src
    assert '"gmail.googleapis.com": "allow"' in src
    assert '"www.googleapis.com": "allow"' in src
    assert "people.googleapis.com" not in src


def _activate_empty_broker_store(monkeypatch: pytest.MonkeyPatch) -> None:
    """Start each broker case with a readable, empty local store and no cached grant."""
    from hushh_mcp.services import pod_connector_credentials as creds

    _activate_personal_sandbox(monkeypatch)
    monkeypatch.setenv("HUSSH_HUB_BASE_URL", "https://hub.example.test")
    monkeypatch.setattr(creds, "_ACTIVE", {})
    monkeypatch.setattr(creds, "_HUB_GRANT_CACHE", {})
    monkeypatch.setattr(creds, "_LOAD_FAILED", False)


@pytest.mark.asyncio
async def test_unreadable_calendar_store_fails_before_broker(monkeypatch):
    from hushh_mcp.services import pod_connector_credentials as creds
    from hushh_mcp.services import pod_memory_service
    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections
    from hushh_mcp.services.pod_hub_client import PodHubClient

    _activate_personal_sandbox(monkeypatch)
    monkeypatch.setenv("HUSSH_HUB_BASE_URL", "https://hub.example.test")
    monkeypatch.setattr(creds, "_LOAD_FAILED", True)
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: None)
    monkeypatch.setattr(
        PodHubClient, "post", lambda *a, **kw: pytest.fail("unexpected broker call")
    )
    with pytest.raises(GoogleConnectionError) as error:
        await PodGoogleConnections(owner_user_id=OWNER_UID).calendar_list_access_token(
            user_id=OWNER_UID
        )
    assert error.value.status_code == 503
    assert not error.value.reason_code


@pytest.mark.asyncio
async def test_personal_sandbox_bridges_hub_short_lived_token_while_byoc_stays_isolated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.services import pod_connector_credentials as creds
    from hushh_mcp.services.pod_connector_tokens import PodGoogleTokenSource
    from hushh_mcp.services.pod_hub_client import PodHubClient

    _activate_empty_broker_store(monkeypatch)

    hub_calls: list[tuple[str, str, str]] = []

    def fake_broker(
        self: object,
        *,
        service: str,
        action: str = "access_token",
        level: str = "read",
        account_id: str = "default",
        force_refresh: bool = False,
    ) -> dict[str, object]:
        hub_calls.append((service, action, level))
        return {
            "status": "connected",
            "connected": True,
            "credentialId": f"hub-{service}:abc123",
            "generation": 1,
            "accountSubject": "jhumma@hushh.ai",
            "accountEmail": "jhumma@hushh.ai",
            "grantedScopes": [
                "https://www.googleapis.com/auth/calendar.events",
                "https://www.googleapis.com/auth/calendar.freebusy",
            ],
            "connectedAtMs": 1,
            **(
                {"accessToken": "ya29.short-lived-pod-token", "expiresInS": 900}
                if action == "access_token"
                else {}
            ),
        }

    monkeypatch.setattr(PodHubClient, "broker_google_connector_token", fake_broker)

    held = creds.active_connector_credential("calendar")
    assert held is not None
    assert held.client_profile == creds.HUB_BRIDGED_PROFILE
    assert held.refresh_token == ""
    assert held.account_email == "jhumma@hushh.ai"

    token = await PodGoogleTokenSource().access_token("calendar", "read")
    assert token == "ya29.short-lived-pod-token"
    assert ("calendar", "grant", "read") in hub_calls
    assert ("calendar", "access_token", "read") in hub_calls

    # Switch to external customer-owned cloud (BYOC): Hub bridge must never fire.
    creds.clear_hub_bridged_credential_cache()
    hub_calls.clear()
    monkeypatch.delenv("HUSSH_SANDBOX_PROFILE", raising=False)
    monkeypatch.delenv("HUSSH_LEASE_ID", raising=False)
    monkeypatch.setenv(
        "HUSSH_POD_KMS_KEY",
        "projects/cust-proj/locations/us-central1/keyRings/r/cryptoKeys/k",
    )
    assert owner_cloud_agent() is True
    assert creds.active_connector_credential("calendar") is None
    assert hub_calls == []


@pytest.mark.asyncio
async def test_personal_sandbox_multi_account_calendar_and_inline_mail_directive(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace
    from typing import Any

    from hushh_mcp.agents.email.chat_tools import _error_payload
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections
    from hushh_mcp.services.pod_hub_client import PodHubClient

    _activate_empty_broker_store(monkeypatch)

    def fake_broker(
        self: Any,
        *,
        service: str,
        action: str = "access_token",
        level: str = "read",
        account_id: str = "default",
        force_refresh: bool = False,
    ) -> dict[str, Any]:
        del self, force_refresh
        if action == "accounts" and service == "calendar":
            return {
                "status": "ok",
                "accountLimit": 5,
                "accounts": [
                    {
                        "account_id": "default",
                        "google_email": "primary@hussh.si",
                        "status": "connected",
                        "connected": True,
                    },
                    {
                        "account_id": "acct-work-2",
                        "google_email": "work@hussh.si",
                        "status": "connected",
                        "connected": True,
                        "gmail_read_enabled": True,
                    },
                ],
            }
        return {
            "status": "connected",
            "connected": True,
            "credentialId": f"hub-{service}:{account_id}",
            "generation": 1,
            "accountSubject": f"sub-{account_id}",
            "accountEmail": "work@hussh.si" if account_id == "acct-work-2" else "primary@hussh.si",
            "grantedScopes": [
                "https://www.googleapis.com/auth/calendar.events",
                "https://www.googleapis.com/auth/calendar.freebusy",
                "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
                "https://www.googleapis.com/auth/gmail.readonly",
            ],
            "connectedAtMs": 1,
            **(
                {"accessToken": f"ya29.{account_id}.{level}", "expiresInS": 900}
                if action == "access_token"
                else {}
            ),
        }

    monkeypatch.setattr(PodHubClient, "broker_google_connector_token", fake_broker)

    conns = PodGoogleConnections(owner_user_id="user_sandbox_1")
    inv = await conns.calendar_accounts_status(user_id="user_sandbox_1", include_pictures=False)
    # The Hub advertises five here, but the serving Calendar runtime admits three.
    assert inv["account_limit"] == 3
    assert len(inv["accounts"]) == 2
    work_conn = conns.for_calendar_account("acct-work-2", expected_email="work@hussh.si")
    work_tok = await work_conn.access_token(
        user_id="user_sandbox_1", service="calendar", access_level="read"
    )
    assert work_tok == "ya29.acct-work-2.read"

    assert (
        await work_conn.calendar_list_access_token(user_id="user_sandbox_1")
        == "ya29.acct-work-2.read_calendar_list"
    )

    ctx = SimpleNamespace(state={"temp:one_execution_surface": "typed_chat"})
    err = _error_payload("connect_required", ctx)  # type: ignore[arg-type]
    assert err["status"] == "connect_required"
    assert ctx.state["hussh:pending_directive:gmail_mailbox"]["payload"]["type"] == "gmail.connect"
    assert ctx.state["hussh:pending_directive:gmail_mailbox"]["payload"]["purpose"] == "read"


def _connected_grant():
    return {
        "status": "connected",
        "connected": True,
        "credentialId": "grant-1",
        "generation": 1,
        "accountSubject": "subject-1",
        "grantedScopes": [
            "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
            "https://www.googleapis.com/auth/gmail.readonly",
        ],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "body", "mail", "calendar"),
    [
        (401, {"detail": {"code": "POD_IDENTITY_REQUIRED"}}, "retryable", None),
        (
            409,
            {"detail": {"code": "calendar_connection_changed"}},
            "retryable",
            "calendar_connection_changed",
        ),
        (503, {"detail": {"code": "unknown_reauth_state"}}, "retryable", None),
        (200, _connected_grant(), "retryable", None),
        (200, {**_connected_grant(), "generation": 2}, "retryable", None),
        *[
            (
                200,
                {**_connected_grant(), "accessToken": "superseded", field: replacement},
                "retryable",
                "calendar_connection_changed",
            )
            for field, replacement in (
                ("credentialId", "grant-2"),
                ("generation", 2),
                ("accountSubject", "subject-2"),
            )
        ],
        (200, {"status": "needs_reauth"}, "reconnect_required", "google_reauthorization_required"),
        (200, {"status": "absent"}, "connect_required", "google_not_connected"),
        (
            403,
            {"detail": {"code": "SCOPE_NOT_GRANTED"}},
            "reconnect_required",
            "google_permission_required",
        ),
        (
            401,
            {"detail": {"code": "google_reauthorization_required"}},
            "reconnect_required",
            "google_reauthorization_required",
        ),
    ],
)
async def test_broker_read_recovery_requires_a_grant_outcome(
    monkeypatch, status, body, mail, calendar
):
    from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.pod_gmail_local import PodGmailConnection
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections
    from hushh_mcp.services.pod_hub_client import PodHubClient

    _activate_empty_broker_store(monkeypatch)

    def respond(self, path, *, json):
        assert path == "/api/one/google/pod-access-token"
        assert json["accountId"] == "work"
        if json["action"] == "grant":
            return SimpleNamespace(status_code=200, json=_connected_grant)
        assert json["action"] == "access_token"
        return SimpleNamespace(status_code=status, json=lambda: body)

    monkeypatch.setattr(PodHubClient, "post", respond)
    with pytest.raises(GmailMetadataError) as gmail:
        await PodGmailConnection(OWNER_UID, account_id="work")._token(OWNER_UID, "read")
    assert gmail.value.code == mail
    connection = PodGoogleConnections(owner_user_id=OWNER_UID, account_id="work")
    with pytest.raises(GoogleConnectionError) as cal:
        await connection.access_token(user_id=OWNER_UID, service="calendar", access_level="read")
    assert cal.value.reason_code == calendar
    if calendar is None:
        assert cal.value.status_code >= 500
    elif calendar == "calendar_connection_changed":
        assert cal.value.status_code == 409


@pytest.mark.asyncio
@pytest.mark.parametrize("account", ["default", "work"])
@pytest.mark.parametrize(
    ("status", "body"),
    [
        (401, {}),
        (503, {}),
        (200, {"status": "unknown"}),
        (200, {"status": "connected"}),
        (200, {**_connected_grant(), "connected": False}),
    ],
)
async def test_failed_grant_observation_is_not_a_disconnection(monkeypatch, account, status, body):
    from hushh_mcp.services import pod_connector_credentials as creds
    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.pod_gmail_local import PodGmailConnection
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections
    from hushh_mcp.services.pod_hub_client import PodHubClient

    _activate_empty_broker_store(monkeypatch)

    def refuse(self, path, *, json):
        assert json["action"] == "grant"
        assert json["accountId"] == account
        return SimpleNamespace(status_code=status, json=lambda: body)

    monkeypatch.setattr(PodHubClient, "post", refuse)
    connection = PodGmailConnection(OWNER_UID, account_id=account)
    port = PodLocalEmailReadPort(OWNER_UID, owner_session=True, connection=connection)
    assert await port.preflight_mail_read_status(user_id=OWNER_UID) == "unavailable"
    calendar = PodGoogleConnections(owner_user_id=OWNER_UID, account_id=account)
    with pytest.raises(GoogleConnectionError) as error:
        await calendar.access_token(user_id=OWNER_UID, service="calendar", access_level="read")
    assert error.value.status_code == 503
    assert not error.value.reason_code
    assert not creds._HUB_GRANT_CACHE


@pytest.mark.asyncio
@pytest.mark.parametrize("lifetime", [120, None])
async def test_pod_never_extends_brokered_token_lifetime(monkeypatch, lifetime):
    from hushh_mcp.services.pod_connector_tokens import PodGoogleTokenSource
    from hushh_mcp.services.pod_hub_client import PodHubClient

    _activate_empty_broker_store(monkeypatch)
    tokens = iter(("short", "fresh"))

    def respond(self, path, *, json):
        body = _connected_grant()
        if json["action"] == "access_token":
            body["accessToken"] = next(tokens)
            if lifetime is not None:
                body["expiresInS"] = lifetime
        return SimpleNamespace(status_code=200, json=lambda: body)

    monkeypatch.setattr(PodHubClient, "post", respond)
    now = 0.0
    source = PodGoogleTokenSource(clock=lambda: now)
    assert await source.access_token("calendar", "read_calendar_list") == "short"
    if lifetime:
        now = 10.0
        assert await source.access_token("calendar", "read_calendar_list") == "short"
    now = 180.0
    assert await source.access_token("calendar", "read_calendar_list") == "fresh"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change",
    [
        {"credentialId": "grant-2"},
        {"generation": 2},
        {"accountSubject": "subject-2"},
        None,
    ],
)
async def test_broker_token_is_bound_to_the_observed_grant(monkeypatch, change):
    from hushh_mcp.services.google_connection_service import GoogleConnectionError
    from hushh_mcp.services.pod_connector_tokens import PodGoogleTokenSource
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections
    from hushh_mcp.services.pod_hub_client import PodHubClient

    _activate_empty_broker_store(monkeypatch)
    calls = []

    def respond(self, path, *, json):
        if json["action"] == "grant":
            return SimpleNamespace(status_code=200, json=_connected_grant)
        calls.append(json["accountId"])
        if len(calls) == 1 and change is None:
            return SimpleNamespace(status_code=401, json=lambda: {})
        result = {**_connected_grant(), "accessToken": "owner" if len(calls) > 1 else "unexpected"}
        if len(calls) == 1:
            result.update(change)
        return SimpleNamespace(status_code=200, json=lambda: result)

    monkeypatch.setattr(PodHubClient, "post", respond)
    connection = PodGoogleConnections(owner_user_id=OWNER_UID, token_source=PodGoogleTokenSource())
    with pytest.raises(GoogleConnectionError) as error:
        await connection.calendar_list_access_token(user_id=OWNER_UID)
    if change is None:
        # A bare broker refusal says nothing about the owner's grant.
        assert error.value.status_code == 502
        assert not error.value.reason_code
    else:
        assert error.value.status_code == 409
        assert error.value.reason_code == "calendar_connection_changed"
    assert await connection.calendar_list_access_token(user_id=OWNER_UID) == "owner"
    assert calls == ["default", "default"]


@pytest.mark.asyncio
async def test_pod_drive_discovery_uses_only_connected_authorized_local_schemas(monkeypatch):
    from google.adk.tools import FunctionTool

    from hushh_mcp.one_adk import external_read_boundary as boundary
    from hushh_mcp.one_adk import workspace_mcp_tools as workspace
    from hushh_mcp.one_adk.workspace_toolsets import DriveToolset
    from hushh_mcp.services import pod_connector_credentials as credentials
    from hushh_mcp.services import pod_drive
    from hushh_mcp.services.google_drive_rest_transport import REST_TOOLS
    from hushh_mcp.services.pod_connector_tokens import NOT_CONNECTED, ConnectorTokenError

    _activate_personal_sandbox(monkeypatch)
    ctx = _owner_tool_context(monkeypatch)
    states = {"gmail": credentials.STATUS_CONNECTED}
    monkeypatch.setattr(credentials, "connector_states", lambda: states)
    monkeypatch.setattr(credentials, "connector_account_credentials", lambda _: [])
    monkeypatch.setattr("hushh_mcp.services.pod_hub_client.hub_base_url", lambda: "")
    token = AsyncMock(return_value="synthetic")
    monkeypatch.setattr(
        pod_drive, "google_token_source", lambda: SimpleNamespace(access_token=token)
    )

    def reject_hub(*args, **kwargs):
        pytest.fail("Pod discovery must not access Hub data")

    for name in ("_owner", "_grant_binding", "_service", "get_external_connector_oauth_service"):
        monkeypatch.setattr(workspace, name, reject_hub)

    roster = agent_tree._one_roster_tools(allow_workspace_tools=True)
    assert agent_tree.ask_documents_agent in roster
    assert workspace.discover_workspace_tools not in roster
    assert workspace.READ_WORKSPACE_TOOL not in roster
    (drive,) = [entry for entry in roster if isinstance(entry, DriveToolset)]
    assert await drive.get_tools(ctx) == []
    states["drive"] = credentials.STATUS_CONNECTED
    offered = await drive.get_tools(ctx)
    names = [tool.name for tool in offered]
    assert names.count("discover_workspace_tools") == 1
    assert "read_google_drive" in names
    assert {"discover_google_drive_tools", "read_workspace_tool"}.isdisjoint(names)
    tool = offered[names.index("discover_workspace_tools")]
    assert tool.func is workspace.discover_workspace_tools

    def providers(entry):
        declaration = entry._get_declaration()
        if declaration.parameters_json_schema:
            return declaration.parameters_json_schema["properties"]["provider"]["enum"]
        return declaration.parameters.properties["provider"].enum

    assert providers(tool) == ["drive"]
    assert set(providers(FunctionTool(workspace.discover_workspace_tools))) == {
        "gmail",
        "calendar",
        "drive",
    }

    async def discover(provider="drive"):
        return await tool.run_async(args={"provider": provider}, tool_context=ctx)

    for provider in ("gmail", "calendar", "contacts"):
        assert await discover(provider) == {"status": "blocked", "reason": "unsupported_provider"}
    ctx.user_id = "different-owner"
    assert (await discover())["status"] == "blocked"
    ctx.user_id = OWNER_UID
    reference = ctx.state.pop("hussh:consent_token")
    assert (await discover())["status"] == "blocked"
    ctx.state["hussh:consent_token"] = reference
    token.assert_not_awaited()
    ctx.invocation_id = "drive-lookup"
    args = {"provider": "drive"}
    assert boundary.before_external_read_tool(tool, args, ctx) is None
    result = await discover()
    boundary.after_external_read_tool(tool, args, ctx, result)
    native = offered[names.index("read_google_drive")]
    assert (
        boundary.before_external_read_tool(
            native, {"tool_name": "search_files", "arguments": {"query": "notes"}}, ctx
        )
        is None
    )
    assert result["status"] == "ok" and result["provider"] == "drive"
    assert result["tools"] and {item["name"] for item in result["tools"]} <= set(REST_TOOLS)
    token.assert_awaited_once_with("drive", "read")

    del states["drive"]
    assert await drive.get_tools(ctx) == []
    token.side_effect = ConnectorTokenError(NOT_CONNECTED)
    assert (await discover())["status"] == "permission_required"
    token.side_effect = RuntimeError("private details")
    failed = await discover()
    assert failed["status"] == "unavailable" and "private details" not in str(failed)


def test_hub_bridged_connector_grant_revocation_takes_effect_on_next_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Proof #5: zero-lag connector grant revocation by default, with opt-in bounded TTL."""
    from hushh_mcp.services import pod_connector_credentials as creds
    from hushh_mcp.services.pod_hub_client import PodHubClient

    _activate_empty_broker_store(monkeypatch)
    assert creds._HUB_GRANT_TTL_S == 0.0

    state = {"connected": True}
    calls: list[str] = []

    def fake_broker(
        self: object,
        *,
        service: str,
        action: str = "access_token",
        level: str = "read",
        account_id: str = "default",
        force_refresh: bool = False,
    ) -> dict[str, object]:
        del self, level, account_id, force_refresh
        calls.append(f"{service}:{action}")
        if not state["connected"]:
            return {"status": "absent", "connected": False}
        return _connected_grant()

    monkeypatch.setattr(PodHubClient, "broker_google_connector_token", fake_broker)

    first = creds.active_connector_credential("calendar")
    assert first is not None and first.status == creds.STATUS_CONNECTED
    assert not creds._HUB_GRANT_CACHE

    # Revoke connector on Hub: the very next request must observe absent immediately.
    state["connected"] = False
    second = creds.active_connector_credential("calendar")
    assert second is None
    assert not creds._HUB_GRANT_CACHE
    assert calls == ["calendar:grant", "calendar:grant"]

    # Opt-in bounded TTL coalesces rapid reads and invalidates immediately on disconnect/reauth.
    monkeypatch.setenv("HUSHH_POD_HUB_GRANT_TTL_S", "30")
    creds.invalidate_hub_grant_cache()
    state["connected"] = True
    third = creds.active_connector_credential("calendar")
    fourth_cached = creds.active_connector_credential("calendar")
    assert third is not None and fourth_cached is third
    assert calls == ["calendar:grant", "calendar:grant", "calendar:grant"]
    state["connected"] = False
    creds.invalidate_hub_grant_cache("calendar")
    fifth = creds.active_connector_credential("calendar")
    assert fifth is None
    assert calls == ["calendar:grant", "calendar:grant", "calendar:grant", "calendar:grant"]
