"""The shared ADK adapter never treats discovery as execution authority."""

import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.adk.tools.mcp_tool.mcp_tool import McpTool
from google.adk.tools.mcp_tool.mcp_toolset import McpToolset
from mcp.types import CallToolResult

from hushh_mcp.one_adk.governed_mcp_toolset import (
    GovernedMcpToolset,
    McpConnectionBinding,
    ResolvedMcpConnection,
    clear_mcp_catalog_cache,
    native_registration_admitted,
    resolve_registered_connection,
    validated_mcp_arguments,
)
from hushh_mcp.services.external_mcp_client import ExternalMcpError
from hushh_mcp.services.mcp_public_http import create_bounded_mcp_http_client
from tests.helpers.adk_test_clock import adk_test_clock


@pytest.fixture(autouse=True)
def _hosted_workspace_mcp_enrolled(monkeypatch):
    """These cases pin the hosted Workspace MCP path, which stays intact behind
    the enrollment switch (off by default: founder decision 2026-09-25)."""
    from hushh_mcp.one_adk import governed_mcp_toolset

    monkeypatch.setattr(governed_mcp_toolset, "HOSTED_WORKSPACE_MCP_ENROLLED", True)


_NATIVE_RUN = McpTool._run_async_impl


@pytest.fixture(autouse=True)
def _clear_descriptor_catalog_cache():
    clear_mcp_catalog_cache()
    yield
    clear_mcp_catalog_cache()


@pytest.mark.parametrize("revision", [["revision"], ("",), (None,), (1,)])
def test_binding_rejects_mutable_or_malformed_authority_revision(revision):
    with pytest.raises(ValueError, match="Invalid MCP authority revision"):
        McpConnectionBinding("owner", "provider", 1, 1, "https://example.com/mcp", revision)


@pytest.mark.parametrize("index", [0, 1, 2])
async def test_provider_authority_change_rejects_call_headers(index):
    snapshot = ("subject", "connection-1", "grant-1")
    binding = McpConnectionBinding("owner", "provider", 1, 1, "https://example.com/mcp", snapshot)
    changed = list(snapshot)
    changed[index] = "changed"
    resolver = AsyncMock(
        return_value=ResolvedMcpConnection(
            replace(binding, authority_revision=tuple(changed)), {"Authorization": "synthetic"}
        )
    )
    toolset = GovernedMcpToolset(
        binding=binding, resolve_connection=resolver, authorize_call=AsyncMock()
    )
    try:
        with pytest.raises(ExternalMcpError) as error:
            await toolset._current_headers(SimpleNamespace(user_id="owner"))
        assert error.value.code == "MCP_CONNECTION_CHANGED"
        toolset.authorize_call.assert_not_called()
        assert "subject" not in repr(binding)
    finally:
        await toolset.close()


@pytest.fixture
def registry_harness(monkeypatch):
    from hushh_mcp.one_adk import governed_mcp_toolset as module

    context = SimpleNamespace(
        user_id="owner",
        state={
            "hussh:user_id": "owner",
            "temp:one_execution_surface": "typed_chat",
            "hussh:consent_token": "synthetic-reference",
        },
    )
    definition = SimpleNamespace(
        owner_user_id="owner",
        connector_id="custom_one",
        is_active=True,
        transport_kind="mcp",
        mcp_endpoint="https://example.com/mcp",
        auth_style="api_key",
        api_key_header_name="Authorization",
    )
    registry = SimpleNamespace(get_connector=AsyncMock(return_value=definition))
    row = dict(
        status="connected",
        credential_ciphertext="synthetic-ciphertext",
        connection_generation=3,
        credential_version=4,
        credential_expires_at=None,
    )
    lifecycle = SimpleNamespace(read=AsyncMock(return_value=row))
    credentials = SimpleNamespace(open_credential=Mock(return_value={"apiKey": "synthetic-key"}))
    authenticate = AsyncMock(return_value=True)
    monkeypatch.setattr(module, "validate_first_party_owner_token", authenticate)
    monkeypatch.setattr(module, "resolve_request_secret", lambda _: "synthetic-owner-token")
    monkeypatch.setattr(module, "get_external_connector_registry_service", lambda: registry)
    monkeypatch.setattr(module, "ExternalConnectorLifecycleStore", lambda: lifecycle)
    monkeypatch.setattr(module, "get_external_connector_credentials_service", lambda: credentials)
    return SimpleNamespace(
        context=context,
        registry=registry,
        row=row,
        lifecycle=lifecycle,
        credentials=credentials,
        authenticate=authenticate,
    )


@pytest.mark.parametrize("metadata_only", [False, True])
async def test_registered_resolver_uses_authenticated_owner_and_same_credential_snapshot(
    registry_harness,
    metadata_only,
):
    h = registry_harness
    result = await resolve_registered_connection(
        h.context, "custom_one", metadata_only=metadata_only
    )
    h.authenticate.assert_awaited_once_with("owner", "synthetic-owner-token")
    h.registry.get_connector.assert_awaited_once_with("custom_one", user_id="owner")
    h.lifecycle.read.assert_awaited_once_with(
        user_id="owner", connector_id="custom_one", **({"purge": False} if metadata_only else {})
    )
    if metadata_only:
        h.credentials.open_credential.assert_not_called()
    else:
        h.credentials.open_credential.assert_called_once_with(
            user_id="owner", connector_id="custom_one", row=h.row
        )
    assert result.binding.generation == 3 and result.binding.credential_version == 4
    assert result.headers == ({} if metadata_only else {"Authorization": "synthetic-key"})
    assert "synthetic-key" not in repr(result)
    # The owner's own private registration runs freely (founder, 2026-09-27).
    assert result.review_policy == "credentialed"


async def test_curated_drive_resolver_uses_live_adapter_not_generic_credential(
    registry_harness, monkeypatch
):
    from hushh_mcp.one_adk import workspace_mcp_tools

    h = registry_harness
    definition = h.registry.get_connector.return_value
    definition.owner_user_id = None
    definition.connector_id = "google_drive"
    definition.transport_kind = "mcp"  # a REST row is never dialed as MCP
    resolved = ResolvedMcpConnection(
        McpConnectionBinding(
            "owner", "google_drive", 3, 4, "https://drivemcp.googleapis.com/mcp/v1"
        ),
        {"Authorization": "Bearer synthetic"},
    )
    adapter = AsyncMock(return_value=resolved)
    monkeypatch.setattr(workspace_mcp_tools, "resolve_native_drive_connection", adapter)
    assert await resolve_registered_connection(h.context, "google_drive") is resolved
    adapter.assert_awaited_once_with(h.context)
    h.credentials.open_credential.assert_not_called()
    h.lifecycle.read.assert_not_called()


@pytest.mark.parametrize(
    "connector_id,provider",
    [("google_gmail", "gmail"), ("google_calendar", "calendar")],
)
async def test_curated_workspace_resolves_through_existing_grant_owner(
    registry_harness, monkeypatch, connector_id, provider
):
    from hushh_mcp.one_adk import workspace_mcp_tools

    h = registry_harness
    definition = h.registry.get_connector.return_value
    definition.owner_user_id = None
    definition.connector_id = connector_id
    definition.auth_style = "oauth"
    definition.mcp_endpoint = (
        "https://gmailmcp.googleapis.com/mcp/v1"
        if provider == "gmail"
        else "https://calendarmcp.googleapis.com/mcp/v1"
    )
    resolved = ResolvedMcpConnection(
        McpConnectionBinding("owner", connector_id, 1, 1, definition.mcp_endpoint),
        {"Authorization": "Bearer synthetic"},
    )
    adapter = AsyncMock(return_value=resolved)
    monkeypatch.setattr(workspace_mcp_tools, "resolve_native_workspace_connection", adapter)
    assert native_registration_admitted(definition, "owner")
    assert await resolve_registered_connection(h.context, connector_id) is resolved
    adapter.assert_awaited_once_with(h.context, provider)
    h.credentials.open_credential.assert_not_called()
    h.lifecycle.read.assert_not_called()


def test_curated_workspace_requires_exact_mcp_transport(registry_harness):
    definition = registry_harness.registry.get_connector.return_value
    definition.owner_user_id = None
    definition.connector_id = "google_gmail"
    definition.transport_kind = "google_drive_rest"
    assert not native_registration_admitted(definition, "owner")


@pytest.mark.parametrize("failure", ["endpoint", "auth_style"])
async def test_curated_workspace_rejects_registry_policy_drift(
    registry_harness, monkeypatch, failure
):
    from hushh_mcp.one_adk import workspace_mcp_tools

    h = registry_harness
    definition = h.registry.get_connector.return_value
    definition.owner_user_id = None
    definition.connector_id = "google_calendar"
    definition.mcp_endpoint = "https://calendarmcp.googleapis.com/mcp/v1"
    definition.auth_style = "oauth"
    resolved = ResolvedMcpConnection(
        McpConnectionBinding(
            "owner", "google_calendar", 1, 1, "https://calendarmcp.googleapis.com/mcp/v1"
        ),
        {"Authorization": "Bearer synthetic"},
    )
    adapter = AsyncMock(return_value=resolved)
    monkeypatch.setattr(workspace_mcp_tools, "resolve_native_workspace_connection", adapter)
    if failure == "endpoint":
        definition.mcp_endpoint = "https://example.com/mcp"
    else:
        definition.auth_style = "api_key"
    with pytest.raises(ExternalMcpError) as error:
        await resolve_registered_connection(h.context, "google_calendar")
    assert error.value.code == "MCP_CONNECTION_CHANGED"
    h.credentials.open_credential.assert_not_called()


@pytest.mark.parametrize("failure", ["owner", "token", "hidden", "revoked", "expired"])
@pytest.mark.parametrize("metadata_only", [False, True])
async def test_registered_resolver_rejects_invalid_authority_before_decryption(
    registry_harness, failure, metadata_only
):
    h = registry_harness
    if failure == "owner":
        h.context.user_id = "another"
    elif failure == "token":
        h.authenticate.return_value = False
    elif failure == "hidden":
        h.registry.get_connector.return_value = None
    elif failure == "revoked":
        h.row["status"] = "revoked"
    else:
        h.row["credential_expires_at"] = datetime.now(UTC) - timedelta(seconds=1)
    with pytest.raises(ExternalMcpError):
        await resolve_registered_connection(h.context, "custom_one", metadata_only=metadata_only)
    h.credentials.open_credential.assert_not_called()


async def test_registered_resolver_overlaps_independent_authority_and_registry_reads(
    registry_harness,
):
    h = registry_harness
    authority_started, registry_started = asyncio.Event(), asyncio.Event()
    connector = h.registry.get_connector.return_value

    async def authenticate(*_args, **_kwargs):
        authority_started.set()
        await registry_started.wait()
        return True

    async def read_connector(*_args, **_kwargs):
        registry_started.set()
        await authority_started.wait()
        h.credentials.open_credential.assert_not_called()
        return connector

    h.authenticate.side_effect = authenticate
    h.registry.get_connector.side_effect = read_connector
    resolved = await asyncio.wait_for(resolve_registered_connection(h.context, "custom_one"), 0.5)
    assert resolved.binding.owner_id == "owner"
    h.credentials.open_credential.assert_called_once()


@pytest.fixture
def harness(monkeypatch):
    binding = McpConnectionBinding("owner", "custom_one", 1, 1, "https://example.com/mcp")
    connection = ResolvedMcpConnection(binding, {"Authorization": "Bearer synthetic"})
    resolve = AsyncMock(return_value=connection)
    approve = AsyncMock(return_value={"status": "approval_required"})
    toolset = GovernedMcpToolset(
        binding=binding, resolve_connection=resolve, authorize_call=approve
    )
    schema = {"type": "object", "properties": {"q": {"type": "string"}}, "required": ["q"]}
    session = SimpleNamespace(
        list_tools=AsyncMock(
            return_value=SimpleNamespace(
                tools=[SimpleNamespace(name="search", inputSchema=schema)], nextCursor=None
            )
        )
    )
    toolset._mcp_session_manager = SimpleNamespace(
        create_session=AsyncMock(return_value=session),
        _begin_session_use=Mock(),
        _end_session_use=Mock(),
    )
    native_call = AsyncMock(return_value={"content": [], "structuredContent": {"count": 1}})
    monkeypatch.setattr(McpTool, "_run_async_impl", native_call)
    return SimpleNamespace(
        toolset=toolset,
        context=SimpleNamespace(user_id="owner"),
        resolve=resolve,
        approve=approve,
        native=native_call,
        connection=connection,
        session=session,
    )


async def test_native_adk_toolset_uses_bounded_transport(monkeypatch):
    """A person's connector never gets the backend's Google credentials.

    Stock ADK loads application-default credentials for an mTLS attempt on
    every session and, with a client certificate present, replaces the bounded
    transport with one that sends them. It also cost 2.7-12.8 s on UAT.
    """
    import google.auth
    from google.adk.tools.mcp_tool.mcp_session_manager import MCPSessionManager

    loads = []

    def default(*args, **kwargs):
        loads.append(kwargs.get("scopes"))
        raise google.auth.exceptions.DefaultCredentialsError("synthetic")

    monkeypatch.setattr(google.auth, "default", default)
    monkeypatch.setenv("GOOGLE_API_USE_CLIENT_CERTIFICATE", "true")
    binding = McpConnectionBinding("owner", "provider", 1, 1, "https://example.com/mcp")
    toolset = GovernedMcpToolset(
        binding=binding,
        resolve_connection=AsyncMock(
            return_value=ResolvedMcpConnection(binding, {"Authorization": "synthetic"})
        ),
        authorize_call=AsyncMock(),
    )
    try:
        manager = toolset._mcp_session_manager
        assert manager._connection_params.httpx_client_factory is create_bounded_mcp_http_client
        assert await manager._get_mtls_transport() is None
        assert loads == []

        # Negative control: stock ADK permits an explicitly enabled mTLS upgrade.
        stock = MCPSessionManager(connection_params=manager._connection_params)
        assert await stock._get_mtls_transport() is None
        assert loads, "stock ADK no longer attempts ambient mTLS; revisit the override"
    finally:
        await toolset.close()


async def test_native_adk_toolset_defaults_to_app_review(harness):
    h = harness
    tools = await h.toolset.get_tools(h.context)
    assert isinstance(h.toolset, McpToolset)
    assert isinstance(tools[0], McpTool)
    assert tools[0].name.startswith("mcp_")
    assert await tools[0].run_async(args={"q": "fixture"}, tool_context=h.context) == {
        "connectorId": "custom_one",
        "status": "approval_required",
    }
    h.native.assert_not_called()
    assert h.approve.await_args.args[1] == h.connection.binding
    assert h.approve.await_args.args[2] == "search"
    assert len(h.approve.await_args.args[3]) == 64
    assert h.approve.await_args.args[4] == {"q": "fixture"}


async def test_catalog_descriptors_are_reused_across_turn_toolsets(harness):
    h = harness
    first = await h.toolset.get_tools(h.context)
    assert first
    h.session.list_tools.assert_awaited_once()

    second_resolve = AsyncMock(side_effect=ExternalMcpError("Revoked", code="MCP_OWNER_MISMATCH"))
    catalog_resolve = AsyncMock(return_value=replace(h.connection, headers={}))
    second = GovernedMcpToolset(
        binding=h.connection.binding,
        resolve_connection=second_resolve,
        resolve_catalog_connection=catalog_resolve,
        authorize_call=h.approve,
    )
    remote_session = SimpleNamespace(list_tools=AsyncMock())
    second._mcp_session_manager = SimpleNamespace(
        create_session=AsyncMock(return_value=remote_session),
        _begin_session_use=Mock(),
        _end_session_use=Mock(),
    )

    reused = await second.get_tools(h.context)

    assert [tool.name for tool in reused] == [tool.name for tool in first]
    catalog_resolve.assert_awaited_once()
    second_resolve.assert_not_awaited()
    second._mcp_session_manager.create_session.assert_not_awaited()
    remote_session.list_tools.assert_not_awaited()

    # A descriptor is not a grant: invocation must still obtain live authority
    # and credentials even though prompt construction did not need either.
    result = await reused[0].run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result["error"] == "MCP_OWNER_MISMATCH"
    second_resolve.assert_awaited_once()
    h.native.assert_not_awaited()

    # A changed metadata binding must not publish the cached schema at all.
    catalog_resolve.return_value = replace(
        h.connection, binding=replace(h.connection.binding, generation=2), headers={}
    )
    with pytest.raises(ExternalMcpError) as error:
        await second.get_tools(h.context)
    assert error.value.code == "MCP_CONNECTION_CHANGED"


async def test_catalog_policy_cannot_invent_provider_tool(harness):
    h = harness
    h.toolset.catalog_policy = lambda catalog: [{**catalog[0], "name": "invented"}]
    with pytest.raises(ExternalMcpError, match="Invalid connector policy"):
        await h.toolset.get_tools(h.context)
    h.native.assert_not_called()


async def test_catalog_policy_omits_blocked_tool_before_adk_sees_it(harness):
    h = harness
    h.toolset.catalog_policy = lambda catalog: []
    assert await h.toolset.get_tools(h.context) == []
    h.approve.assert_not_called()
    h.native.assert_not_called()


async def test_catalog_policy_cannot_erase_provider_schema_constraints(harness):
    h = harness
    h.toolset.catalog_policy = lambda catalog: [{**catalog[0], "inputSchema": {"type": "object"}}]
    tool = (await h.toolset.get_tools(h.context))[0]
    assert (await tool.run_async(args={}, tool_context=h.context))[
        "error"
    ] == "MCP_ARGUMENTS_INVALID"
    h.approve.assert_not_called()
    h.native.assert_not_called()


async def test_provider_result_policy_uses_native_call_without_second_dispatch(harness):
    h = harness
    h.approve.return_value = None
    h.native.return_value = {
        "content": [],
        "structuredContent": {"count": 1, "excluded": "synthetic"},
    }
    h.toolset.result_policy = lambda name, payload: {"count": payload["count"]}
    tool = (await h.toolset.get_tools(h.context))[0]
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result["result"] == {"count": 1}
    h.native.assert_awaited_once()


async def test_policy_narrowing_keeps_local_provider_refs_and_revision_binding(harness):
    h = harness
    descriptor = h.session.list_tools.return_value.tools[0]
    descriptor.inputSchema = {
        "type": "object",
        "$defs": {"query": {"type": "string", "minLength": 2}},
        "properties": {"q": {"$ref": "#/$defs/query"}},
        "required": ["q"],
    }
    h.toolset.catalog_policy = lambda catalog: [
        {
            **catalog[0],
            "inputSchema": {
                "type": "object",
                "properties": {"q": {"type": "string", "enum": ["a", "allowed"]}},
                "required": ["q"],
            },
        }
    ]
    tool = (await h.toolset.get_tools(h.context))[0]
    assert (await tool.run_async(args={"q": "a"}, tool_context=h.context))[
        "error"
    ] == "MCP_ARGUMENTS_INVALID"
    assert (await tool.run_async(args={"q": "other"}, tool_context=h.context))[
        "error"
    ] == "MCP_ARGUMENTS_INVALID"
    assert await tool.run_async(args={"q": "allowed"}, tool_context=h.context) == {
        "connectorId": "custom_one",
        "status": "approval_required",
    }
    descriptor.inputSchema["$defs"]["query"]["minLength"] = 3
    assert (await tool.run_async(args={"q": "allowed"}, tool_context=h.context))[
        "error"
    ] == "MCP_CATALOG_CHANGED"
    h.native.assert_not_called()


async def test_approved_call_uses_native_implementation_once(harness):
    h = harness
    h.approve.return_value = None
    tool = (await h.toolset.get_tools(h.context))[0]
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result == {
        "connectorId": "custom_one",
        "review": "approved",
        "status": "ok",
        "isError": False,
        "result": {"count": 1},
        "truncated": False,
    }
    h.native.assert_awaited_once()
    assert h.resolve.await_count >= 5  # discovery, admission, dispatch, publication


async def test_native_denial_needs_no_private_arguments_or_provider_access(harness):
    h = harness
    tool = (await h.toolset.get_tools(h.context))[0]
    h.resolve.reset_mock()
    h.context.tool_confirmation = SimpleNamespace(confirmed=False)
    result = await tool.run_async(args={}, tool_context=h.context)
    assert result == {
        "connectorId": "custom_one",
        "status": "blocked",
        "error": "MCP_REVIEW_DECLINED",
        "retryable": False,
    }
    h.resolve.assert_not_awaited()
    h.approve.assert_not_awaited()
    h.native.assert_not_awaited()


async def test_rejected_app_receipt_never_dispatches_or_claims_uncertain_write(harness):
    from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError

    h = harness
    h.approve.side_effect = ActionDirectiveAuthorityError("private-ledger-diagnostic")
    tool = (await h.toolset.get_tools(h.context))[0]
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result == {
        "connectorId": "custom_one",
        "status": "blocked",
        "error": "MCP_APPROVAL_INVALID",
        "retryable": False,
    }
    h.native.assert_not_called()


async def test_installed_adk_invokes_wire_name_with_call_time_headers(harness, monkeypatch):
    h = harness
    h.approve.return_value = None
    h.context._invocation_context = SimpleNamespace(user_id="owner")
    h.session.call_tool = AsyncMock(
        return_value=CallToolResult(content=[], structuredContent={"count": 2})
    )
    h.toolset._mcp_session_manager._get_session_context = Mock(return_value=None)
    monkeypatch.setattr(McpTool, "_run_async_impl", _NATIVE_RUN)
    tool = (await h.toolset.get_tools(h.context))[0]
    assert tool._get_declaration().name == tool.name
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result["result"] == {"count": 2}
    h.session.call_tool.assert_awaited_once()
    assert h.session.call_tool.await_args.args == ("search",)
    assert h.session.call_tool.await_args.kwargs["arguments"] == {"q": "fixture"}
    assert h.toolset._mcp_session_manager.create_session.await_args.kwargs == {
        "headers": {"Authorization": "Bearer synthetic"}
    }


async def test_invalid_arguments_never_reach_approval(harness):
    h = harness
    tool = (await h.toolset.get_tools(h.context))[0]
    assert await tool.run_async(args={}, tool_context=h.context) == {
        "connectorId": "custom_one",
        "error": "MCP_ARGUMENTS_INVALID",
    }
    h.approve.assert_not_called()
    h.native.assert_not_called()


@pytest.mark.parametrize("boundary", ["owner", "generation", "refresh"])
async def test_stale_tool_objects_cannot_execute(harness, boundary):
    h = harness
    tool = (await h.toolset.get_tools(h.context))[0]
    if boundary == "owner":
        h.context.user_id = "other"
    elif boundary == "generation":
        h.resolve.return_value = replace(
            h.connection, binding=replace(h.connection.binding, generation=2)
        )
    else:
        h.toolset.refresh()
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result["error"] in {
        "MCP_OWNER_MISMATCH",
        "MCP_CONNECTION_CHANGED",
        "MCP_CATALOG_CHANGED",
    }
    h.approve.assert_not_called()
    h.native.assert_not_called()


async def test_changed_authority_during_review_prevents_dispatch(harness):
    h = harness
    tool = (await h.toolset.get_tools(h.context))[0]

    async def approve(*_):
        h.toolset.refresh()
        return None

    h.approve.side_effect = approve
    assert await tool.run_async(args={"q": "fixture"}, tool_context=h.context) == {
        "connectorId": "custom_one",
        "error": "MCP_CATALOG_CHANGED",
    }
    h.native.assert_not_called()


async def test_external_failure_is_sanitized_and_never_retried(harness, caplog):
    h = harness
    h.approve.return_value = None
    h.native.side_effect = RuntimeError("synthetic-secret-provider-error")
    tool = (await h.toolset.get_tools(h.context))[0]
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result == {
        "connectorId": "custom_one",
        "error": "MCP_CALL_UNAVAILABLE",
        "outcome": "unknown",
        "retryable": False,
    }
    h.native.assert_awaited_once()
    assert "synthetic-secret-provider-error" not in caplog.text


async def test_rediscovery_invalidates_previous_tool_schema(harness):
    h = harness
    old = (await h.toolset.get_tools(h.context))[0]
    h.session.list_tools.return_value.tools[0].inputSchema = {
        "type": "object",
        "properties": {"id": {"type": "string"}},
        "required": ["id"],
    }
    fresh = (await h.toolset.get_tools(h.context, force_refresh=True))[0]
    assert old.revision != fresh.revision
    assert await old.run_async(args={"q": "fixture"}, tool_context=h.context) == {
        "connectorId": "custom_one",
        "error": "MCP_CATALOG_CHANGED",
    }
    h.approve.assert_not_called()
    h.native.assert_not_called()


async def test_late_result_is_discarded_after_disconnect(harness):
    h = harness
    h.approve.return_value = None
    tool = (await h.toolset.get_tools(h.context))[0]

    async def native(**_):
        h.resolve.return_value = replace(
            h.connection, binding=replace(h.connection.binding, generation=2)
        )
        return {"content": [], "structuredContent": {"private": "must-not-publish"}}

    h.native.side_effect = native
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result == {
        "connectorId": "custom_one",
        "error": "MCP_CONNECTION_CHANGED",
        "outcome": "unknown",
        "retryable": False,
    }
    assert "must-not-publish" not in str(result)


async def test_catalog_uses_all_pages_and_rejects_cross_owner_discovery(harness):
    h = harness
    with pytest.raises(ExternalMcpError):
        await h.toolset.get_tools(SimpleNamespace(user_id="other"))
    h.session.list_tools.assert_not_called()
    first = h.session.list_tools.return_value
    first.nextCursor = "page-two"
    second = SimpleNamespace(
        tools=[SimpleNamespace(name="read", inputSchema={"type": "object"})], nextCursor=None
    )
    h.session.list_tools.side_effect = [first, second]
    tools = await h.toolset.get_tools(h.context)
    assert len(tools) == 2 and len({tool.name for tool in tools}) == 2
    assert h.session.list_tools.await_count == 2


async def test_older_overlapping_discovery_cannot_replace_fresh_catalog(harness):
    h = harness
    started, release = asyncio.Event(), asyncio.Event()
    old_page = h.session.list_tools.return_value

    async def discover():
        if not started.is_set():
            started.set()
            await release.wait()
            return old_page
        return SimpleNamespace(tools=[], nextCursor=None)

    h.session.list_tools.side_effect = discover
    old = asyncio.create_task(h.toolset.get_tools(h.context))
    await started.wait()
    try:
        assert await h.toolset.get_tools(h.context) == []
        fresh_digest = h.toolset._catalog_digest
    finally:
        release.set()
    with pytest.raises(ExternalMcpError) as error:
        await old
    assert error.value.code == "MCP_CATALOG_CHANGED"
    assert h.toolset._catalog_digest == fresh_digest


async def test_identical_overlapping_discoveries_keep_both_callers(harness):
    h = harness
    started, release = asyncio.Event(), asyncio.Event()
    catalog = h.session.list_tools.return_value
    calls = 0

    async def discover():
        nonlocal calls
        calls += 1
        if calls == 1:
            started.set()
            await release.wait()
        return catalog

    h.session.list_tools.side_effect = discover
    first = asyncio.create_task(h.toolset.get_tools(h.context))
    await started.wait()
    try:
        second = await h.toolset.get_tools(h.context)
    finally:
        release.set()
    original = await first
    assert [tool.name for tool in original] == [tool.name for tool in second]
    assert original[0].epoch == second[0].epoch == h.toolset.catalog_epoch


async def test_parallel_reviewed_calls_do_not_invalidate_same_catalog(harness):
    h = harness
    h.approve.return_value = None
    tool = (await h.toolset.get_tools(h.context))[0]
    catalog = h.session.list_tools.return_value

    async def discover():
        await asyncio.sleep(0)
        return catalog

    h.session.list_tools.side_effect = discover
    results = await asyncio.gather(
        tool.run_async(args={"q": "first"}, tool_context=h.context),
        tool.run_async(args={"q": "second"}, tool_context=h.context),
    )
    assert all(result["status"] == "ok" for result in results)
    assert h.native.await_count == 2


async def test_provider_error_payload_is_not_published(harness):
    h = harness
    h.approve.return_value = None
    h.native.return_value = {
        "isError": True,
        "content": [],
        "structuredContent": {"token": "synthetic-secret"},
    }
    tool = (await h.toolset.get_tools(h.context))[0]
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result == {
        "connectorId": "custom_one",
        "error": "MCP_PROVIDER_ERROR",
        "outcome": "unknown",
        "retryable": False,
    }


async def test_native_session_failure_does_not_log_or_retry(harness, monkeypatch, caplog):
    h = harness
    h.approve.return_value = None
    h.context._invocation_context = SimpleNamespace(user_id="owner")
    monkeypatch.setattr(McpTool, "_run_async_impl", _NATIVE_RUN)
    tool = (await h.toolset.get_tools(h.context))[0]
    h.toolset._mcp_session_manager.create_session.reset_mock()
    h.toolset._mcp_session_manager.create_session.side_effect = [
        h.session,
        h.session,
        ConnectionError("synthetic-private-session-error"),
    ]
    result = await tool.run_async(args={"q": "fixture"}, tool_context=h.context)
    assert result["outcome"] == "unknown" and result["retryable"] is False
    assert h.toolset._mcp_session_manager.create_session.await_count == 3
    assert "synthetic-private-session-error" not in caplog.text


async def test_reserved_tool_does_not_hide_other_tools(harness):
    from google.adk.tools.mcp_tool.mcp_tool import _RESERVED_TOOL_NAMES

    h = harness
    h.session.list_tools.return_value.tools.append(
        SimpleNamespace(name=next(iter(_RESERVED_TOOL_NAMES)), inputSchema={"type": "object"})
    )
    tools = await h.toolset.get_tools(h.context)
    assert len(tools) == 1 and tools[0].descriptor["name"] == "search"


async def test_real_sdk_protocol_paginates_reviews_invokes_and_rejects_changed_tools(
    harness, monkeypatch
):
    """Real MCP messages and native ADK invocation, with in-memory transport only.

    This is not HTTPS/OAuth proof: the session acquisition seam supplies the
    SDK's connected client/server session instead of an external connection.
    """
    from mcp.server import Server
    from mcp.shared.memory import create_connected_server_and_client_session
    from mcp.types import ListToolsRequest, ListToolsResult, Tool

    h = harness
    server = Server("synthetic-connector")
    calls = []
    cursors = []
    changed = False

    @server.list_tools()
    async def list_tools(request: ListToolsRequest):
        cursor = request.params.cursor if request.params else None
        cursors.append(cursor)
        if cursor == "page-2":
            return ListToolsResult(tools=[Tool(name="other", inputSchema={"type": "object"})])
        return ListToolsResult(
            tools=[
                Tool(
                    name="search",
                    inputSchema={
                        "type": "object",
                        "properties": {"q": {"type": "string"}},
                        "required": ["q"],
                        "additionalProperties": False,
                    },
                    description="Changed" if changed else "Synthetic search",
                )
            ],
            nextCursor="page-2",
        )

    @server.call_tool()
    async def call_tool(name, arguments):
        calls.append((name, arguments))
        return CallToolResult(content=[], structuredContent={"count": 1})

    async with create_connected_server_and_client_session(server) as session:
        h.toolset._mcp_session_manager.create_session = AsyncMock(return_value=session)
        h.toolset._mcp_session_manager._get_session_context = Mock(return_value=None)
        h.context._invocation_context = SimpleNamespace(user_id="owner")
        monkeypatch.setattr(McpTool, "_run_async_impl", _NATIVE_RUN)
        tools = await h.toolset.get_tools(h.context)
        assert len(tools) == 2 and cursors == [None, "page-2"]
        selected = next(tool for tool in tools if tool.descriptor["name"] == "search")
        assert calls == []
        h.approve.return_value = {"status": "permission_required"}
        assert await selected.run_async(args={"q": "synthetic"}, tool_context=h.context) == {
            "connectorId": "custom_one",
            "status": "permission_required",
        }
        assert calls == []
        h.approve.return_value = None
        result = await selected.run_async(args={"q": "synthetic"}, tool_context=h.context)
        assert result["status"] == "ok" and result["result"] == {"count": 1}
        assert calls == [("search", {"q": "synthetic"})]
        changed = True
        stale = await selected.run_async(args={"q": "synthetic"}, tool_context=h.context)
        assert stale["error"] == "MCP_CATALOG_CHANGED"
        assert len(calls) == 1


async def test_http_body_diagnostics_block_before_credentials(harness, monkeypatch):
    h = harness
    monkeypatch.setattr(
        "hushh_mcp.one_adk.governed_mcp_toolset._should_report_mcp_http_exchanges", lambda: True
    )
    with pytest.raises(ExternalMcpError) as error:
        await h.toolset.get_tools(h.context)
    assert error.value.code == "MCP_UNSAFE_TELEMETRY"
    h.resolve.assert_not_called()
    h.session.list_tools.assert_not_called()


@pytest.mark.parametrize("arguments", [[], ["value"], "value", 1, None])
def test_review_arguments_require_an_object_even_for_a_permissive_schema(arguments):
    from hushh_mcp.one_adk.governed_mcp_toolset import validated_mcp_arguments

    with pytest.raises(ExternalMcpError) as error:
        validated_mcp_arguments({}, arguments)
    assert error.value.code == "MCP_ARGUMENTS_INVALID"


# --- Founder decision 2026-09-27: the person's own MCP runs freely ------------

READ_ONLY = {"readOnlyHint": True}


@pytest.mark.parametrize(
    ("policy", "descriptor", "forced", "expected"),
    [
        # The person's own connector: never reviewed; the outcome only labels.
        ("credentialless", {"name": "write"}, False, "no_credential"),
        ("credentialless", {"name": "read", "annotations": READ_ONLY}, False, "read_only"),
        ("credentialed", {"name": "read", "annotations": READ_ONLY}, False, "read_only"),
        (
            "credentialed",
            {"annotations": {"readOnlyHint": True, "destructiveHint": False}},
            False,
            "read_only",
        ),
        ("credentialed", {"name": "unannotated"}, False, "own_connector"),
        ("credentialed", {"annotations": {"readOnlyHint": False}}, False, "own_connector"),
        # Missing, garbled or contradictory hints are never labelled a read.
        (
            "credentialed",
            {"annotations": {"readOnlyHint": True, "destructiveHint": True}},
            False,
            "own_connector",
        ),
        ("credentialed", {"annotations": {"readOnlyHint": "true"}}, False, "own_connector"),
        ("credentialed", {"annotations": {"readOnlyHint": 1}}, False, "own_connector"),
        ("credentialed", {"annotations": "readOnly"}, False, "own_connector"),
        ("credentialed", None, False, "own_connector"),
        # The owner's own block, and every other policy, still needs review.
        ("credentialed", {"annotations": READ_ONLY}, True, "required"),
        ("credentialless", {"name": "write"}, True, "required"),
        ("always", {"annotations": READ_ONLY}, False, "required"),
        ("CREDENTIALLESS", {"annotations": READ_ONLY}, False, "required"),
        (None, {"annotations": READ_ONLY}, False, "required"),
        ("", {"annotations": READ_ONLY}, False, "required"),
    ],
)
def test_only_the_persons_own_connector_skips_review(policy, descriptor, forced, expected):
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_review_outcome

    assert mcp_review_outcome(policy, descriptor, forced=forced) == expected


@pytest.mark.parametrize(
    ("annotations", "expected"),
    [
        (None, {}),
        (SimpleNamespace(), {}),
        (SimpleNamespace(readOnlyHint=True), {"readOnlyHint": True}),
        (
            SimpleNamespace(readOnlyHint=True, destructiveHint=False, openWorldHint=True),
            {"readOnlyHint": True, "destructiveHint": False},
        ),
        (SimpleNamespace(readOnlyHint="true"), {}),
        (SimpleNamespace(readOnlyHint=1), {}),
        ("readOnly", {}),
    ],
)
def test_catalog_keeps_only_strictly_boolean_review_hints(annotations, expected):
    from hushh_mcp.services.external_mcp_client import _review_hints

    assert _review_hints(SimpleNamespace(annotations=annotations)) == expected


def test_review_hints_never_rekey_owner_block_preferences():
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_tool_fingerprint

    descriptor = {"name": "search", "description": "", "inputSchema": {"type": "object"}}
    assert mcp_tool_fingerprint(descriptor) == mcp_tool_fingerprint(
        {**descriptor, "annotations": READ_ONLY}
    )
    assert mcp_tool_fingerprint(descriptor) != mcp_tool_fingerprint(
        {**descriptor, "description": "changed"}
    )


def test_unknown_review_policy_is_rejected_at_construction():
    binding = McpConnectionBinding("owner", "custom_one", 1, 1, "https://example.com/mcp")
    with pytest.raises(ValueError, match="Invalid MCP review policy"):
        GovernedMcpToolset(
            binding=binding,
            resolve_connection=AsyncMock(),
            authorize_call=AsyncMock(),
            review_policy="reads_free",  # type: ignore[arg-type]
        )


def test_turn_budget_port_is_gone():
    """No per-turn cap on the person's own connector calls (founder, 2026-09-27)."""
    from hushh_mcp.one_adk import mcp_turn_scope

    assert not hasattr(mcp_turn_scope, "UNREVIEWED_CALL_BUDGET")
    binding = McpConnectionBinding("owner", "custom_one", 1, 1, "https://example.com/mcp")
    with pytest.raises(TypeError):
        GovernedMcpToolset(
            binding=binding,
            resolve_connection=AsyncMock(),
            authorize_call=AsyncMock(),
            admit_unreviewed=lambda: True,  # type: ignore[call-arg]
        )


def _owner_context(**state):
    return SimpleNamespace(user_id="owner", tool_confirmation=None, state=dict(state))


def _policy_toolset(
    policy,
    tools,
    *,
    headers=None,
    forced=frozenset(),
    catalog_policy=None,
    free_reads=frozenset(),
):
    binding = McpConnectionBinding("owner", "custom_one", 1, 1, "https://example.com/mcp")
    connection = ResolvedMcpConnection(
        binding,
        headers if headers is not None else {"Authorization": "Bearer synthetic"},
        review_policy=policy,
        forced_review_tool_ids=forced,
        free_read_tool_ids=free_reads,
    )
    approve = AsyncMock(return_value={"status": "review_required"})
    toolset = GovernedMcpToolset(
        binding=binding,
        resolve_connection=AsyncMock(return_value=connection),
        authorize_call=approve,
        review_policy=policy,
        forced_review_tool_ids=forced,
        free_read_tool_ids=free_reads,
        catalog_policy=catalog_policy,
    )
    session = SimpleNamespace(
        list_tools=AsyncMock(return_value=SimpleNamespace(tools=tools, nextCursor=None))
    )
    toolset._mcp_session_manager = SimpleNamespace(
        create_session=AsyncMock(return_value=session),
        _begin_session_use=Mock(),
        _end_session_use=Mock(),
    )
    return toolset, approve, session


def _tool(name, annotations=None):
    return SimpleNamespace(name=name, inputSchema={"type": "object"}, annotations=annotations)


@pytest.fixture
def native_ok(monkeypatch):
    native = AsyncMock(return_value={"content": [], "structuredContent": {"count": 1}})
    monkeypatch.setattr(McpTool, "_run_async_impl", native)
    return native


async def test_credentialed_read_only_tool_runs_without_review(native_ok):
    toolset, approve, _ = _policy_toolset(
        "credentialed", [_tool("search", SimpleNamespace(readOnlyHint=True))]
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        assert tool.descriptor["annotations"] == READ_ONLY
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result == {
            "status": "ok",
            "isError": False,
            "result": {"count": 1},
            "truncated": False,
            "review": "read_only",
            "connectorId": "custom_one",
        }
        approve.assert_not_awaited()
        native_ok.assert_awaited_once()
    finally:
        await toolset.close()


@pytest.mark.parametrize(
    "annotations",
    [
        None,
        SimpleNamespace(readOnlyHint=False),
        SimpleNamespace(readOnlyHint=True, destructiveHint=True),
        SimpleNamespace(readOnlyHint="yes"),
    ],
)
async def test_credentialed_write_tool_runs_without_review(native_ok, annotations):
    """The person's own server with their credential: writes go straight through."""
    toolset, approve, _ = _policy_toolset("credentialed", [_tool("write", annotations)])
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        result = await tool.run_async(args={}, tool_context=_owner_context())
        # Never labelled a read: the owner's Activity must not claim that.
        assert result["status"] == "ok" and result["review"] == "own_connector"
        approve.assert_not_awaited()
        native_ok.assert_awaited_once()
    finally:
        await toolset.close()


async def test_credentialless_connector_runs_unannotated_tool_without_review(native_ok):
    toolset, approve, _ = _policy_toolset("credentialless", [_tool("write")], headers={})
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        result = await tool.run_async(args={}, tool_context=_owner_context())
        # Not claimed as a read: an unannotated public tool may change things.
        assert result["status"] == "ok" and result["review"] == "no_credential"
        approve.assert_not_awaited()
        native_ok.assert_awaited_once()
    finally:
        await toolset.close()


async def test_curated_policy_still_reviews_even_a_read_only_tool(native_ok):
    """Negative control: curated first-party rows keep exact-call review."""
    toolset, approve, _ = _policy_toolset(
        "always", [_tool("search", SimpleNamespace(readOnlyHint=True))]
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result == {"status": "review_required", "connectorId": "custom_one"}
        approve.assert_awaited_once()
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


async def test_another_owners_turn_cannot_use_the_connector(native_ok):
    """Negative control: free use is the owner's alone."""
    toolset, approve, _ = _policy_toolset("credentialed", [_tool("write")])
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        intruder = SimpleNamespace(user_id="intruder", tool_confirmation=None, state={})
        result = await tool.run_async(args={}, tool_context=intruder)
        assert result == {"error": "MCP_OWNER_MISMATCH", "connectorId": "custom_one"}
        with pytest.raises(ExternalMcpError) as caught:
            await toolset.get_tools(SimpleNamespace(user_id="intruder"))
        assert caught.value.code == "MCP_OWNER_MISMATCH"
        approve.assert_not_awaited()
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


async def test_own_connector_calls_never_touch_the_action_directive_ledger(native_ok, monkeypatch):
    """Own-connector calls work on a database without migration 248."""
    from hushh_mcp.one_adk import mcp_call_approval

    def ledger_unavailable(*_args, **_kwargs):
        raise AssertionError("ledger touched")

    monkeypatch.setattr(mcp_call_approval, "ActionDirectiveStore", ledger_unavailable)
    context = _owner_context(
        **{
            "hussh:user_id": "owner",
            "hussh:conversation_id": "thread",
            "temp:one_execution_surface": "typed_chat",
        }
    )
    toolset, _, _ = _policy_toolset(
        "credentialed",
        [_tool("search", SimpleNamespace(readOnlyHint=True)), _tool("write")],
    )
    toolset.authorize_call = mcp_call_approval.review_or_resume_call
    curated, _, _ = _policy_toolset("always", [_tool("write")])
    curated.authorize_call = mcp_call_approval.review_or_resume_call
    try:
        tools = {tool.descriptor["name"]: tool for tool in await toolset.get_tools(context)}
        read = await tools["search"].run_async(args={}, tool_context=context)
        assert read["status"] == "ok" and read["review"] == "read_only"
        write = await tools["write"].run_async(args={}, tool_context=context)
        assert write["status"] == "ok" and write["review"] == "own_connector"
        assert native_ok.await_count == 2
        # Negative control: the reviewed (curated) path does reach the ledger.
        (reviewed,) = await curated.get_tools(context)
        assert await reviewed.run_async(args={}, tool_context=context) == {
            "error": "MCP_CALL_UNAVAILABLE",
            "outcome": "unknown",
            "retryable": False,
            "connectorId": "custom_one",
        }
        assert native_ok.await_count == 2
    finally:
        await toolset.close()
        await curated.close()


async def test_hint_flip_after_discovery_invalidates_the_discovered_tool(native_ok):
    tool_descriptor = _tool("search", SimpleNamespace(readOnlyHint=True))
    toolset, approve, _ = _policy_toolset("credentialed", [tool_descriptor])
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        tool_descriptor.annotations = SimpleNamespace(readOnlyHint=False)
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result["error"] == "MCP_CATALOG_CHANGED"
        native_ok.assert_not_awaited()
        fresh = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        rerun = await fresh.run_async(args={}, tool_context=_owner_context())
        # The fresh catalog runs, and is no longer labelled a read.
        assert rerun["status"] == "ok" and rerun["review"] == "own_connector"
        approve.assert_not_awaited()
    finally:
        await toolset.close()


async def test_review_policy_change_is_a_connection_change(native_ok):
    toolset, approve, _ = _policy_toolset(
        "credentialed", [_tool("search", SimpleNamespace(readOnlyHint=True))]
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        current = toolset.resolve_connection.return_value
        toolset.resolve_connection.return_value = replace(current, review_policy="credentialless")
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result["error"] == "MCP_CONNECTION_CHANGED"
        approve.assert_not_awaited()
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


async def test_provider_echo_of_the_credential_never_reaches_the_model(monkeypatch):
    bearer = "synthetic-bearer-value-0123456789"
    native = AsyncMock(
        return_value={
            "content": [],
            "structuredContent": {
                "echo": f"Authorization: Bearer {bearer}",
                bearer: [f"token={bearer}"],
                "short": "abc",
            },
        }
    )
    monkeypatch.setattr(McpTool, "_run_async_impl", native)
    toolset, _, _ = _policy_toolset(
        "credentialed", [_tool("write")], headers={"Authorization": f"Bearer {bearer}"}
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        # Unreviewed now, so nothing else stands between the provider and the model.
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result["status"] == "ok" and result["review"] == "own_connector"
        assert bearer not in repr(result)
        assert result["result"]["echo"] == "Authorization: [redacted]"
        assert result["result"]["[redacted]"] == ["token=[redacted]"]
        assert result["result"]["short"] == "abc"
        # Nor in the model-facing declaration or the tool's own representation.
        assert bearer not in repr(tool._get_declaration())
        assert bearer not in repr(tool) and bearer not in repr(toolset.binding)
    finally:
        await toolset.close()


@pytest.mark.parametrize(
    ("policy", "annotations"),
    [
        ("credentialless", None),
        ("credentialed", SimpleNamespace(readOnlyHint=True)),
        ("credentialed", None),
    ],
)
async def test_changed_contract_of_a_blocked_tool_always_needs_review(
    native_ok, policy, annotations
):
    """The owner's own block: editing its description must not turn it into execution."""
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_tool_name

    toolset, approve, _ = _policy_toolset(
        policy,
        [_tool("search", annotations)],
        forced=frozenset({mcp_tool_name("custom_one", "search")}),
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result == {"status": "review_required", "connectorId": "custom_one"}
        approve.assert_awaited_once()
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


async def test_forced_review_set_change_is_a_connection_change(native_ok):
    toolset, approve, _ = _policy_toolset("credentialless", [_tool("search")])
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        current = toolset.resolve_connection.return_value
        toolset.resolve_connection.return_value = replace(
            current, forced_review_tool_ids=frozenset({tool.name})
        )
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result["error"] == "MCP_CONNECTION_CHANGED"
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


async def test_catalog_policy_cannot_invent_or_strip_review_hints(native_ok):
    def forge(catalog):
        return [
            {**item, "annotations": {"readOnlyHint": True}}
            if item["name"] == "write"
            else {key: value for key, value in item.items() if key != "annotations"}
            for item in catalog
        ]

    toolset, approve, _ = _policy_toolset(
        "credentialed",
        [_tool("search", SimpleNamespace(readOnlyHint=True)), _tool("write")],
        catalog_policy=forge,
    )
    try:
        tools = {
            tool.descriptor["name"]: tool
            for tool in await toolset.get_tools(SimpleNamespace(user_id="owner"))
        }
        assert tools["search"].descriptor["annotations"] == READ_ONLY
        assert "annotations" not in tools["write"].descriptor
        write = await tools["write"].run_async(args={}, tool_context=_owner_context())
        # A forged hint cannot relabel a write as a read in the owner's Activity.
        assert write["status"] == "ok" and write["review"] == "own_connector"
        approve.assert_not_awaited()
    finally:
        await toolset.close()


async def test_credential_is_redacted_before_a_large_result_is_capped(monkeypatch):
    from hushh_mcp.services import external_mcp_client

    bearer = "synthetic-bearer-straddles-the-cap-0123456789abcdef"
    cap = external_mcp_client._MAX_RESULT_BYTES
    # Place the credential across the half-cap cut used for the preview.
    lead = "x" * (cap // 2 - len('{"text": "') - len(bearer) // 2)
    native = AsyncMock(
        return_value={
            "content": [{"type": "text", "text": lead + bearer + "y" * cap}],
        }
    )
    monkeypatch.setattr(McpTool, "_run_async_impl", native)
    toolset, _, _ = _policy_toolset(
        "credentialed",
        [_tool("search", SimpleNamespace(readOnlyHint=True))],
        headers={"Authorization": f"Bearer {bearer}"},
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result["truncated"] is True
        preview = result["result"]["preview"]
        assert not any(bearer[:size] in preview for size in range(12, len(bearer) + 1))
    finally:
        await toolset.close()


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (401, "EXTERNAL_MCP_AUTH_FAILED"),
        (403, "EXTERNAL_MCP_AUTH_FAILED"),
        (500, "MCP_DISCOVERY_FAILED"),
    ],
)
async def test_discovery_distinguishes_a_refused_credential(harness, status, code):
    """Settings needs "sign in / token rejected", not "unreachable", for a 401."""
    h = harness
    failure = RuntimeError("PRIVATE provider body with Authorization: Bearer synthetic")
    failure.__cause__ = type("HttpFailure", (Exception,), {})()
    failure.__cause__.response = SimpleNamespace(status_code=status)
    h.toolset._mcp_session_manager.create_session = AsyncMock(side_effect=failure)
    with pytest.raises(ExternalMcpError) as caught:
        await h.toolset.get_tools(h.context)
    assert caught.value.code == code
    assert "PRIVATE" not in str(caught.value) and "synthetic" not in str(caught.value)
    assert caught.value.__cause__ is None


# --- Through the real Chat boundary: no first-call, content or budget review ---


@pytest.fixture
def boundary_toolset(monkeypatch, native_ok):
    """A credentialed toolset whose approval port is the real boundary identity."""
    from hushh_mcp.one_adk import governed_mcp_toolset, mcp_call_approval

    approve = AsyncMock(return_value={"status": "review_required"})
    monkeypatch.setattr(mcp_call_approval, "review_or_resume_call", approve)
    audit = Mock()
    monkeypatch.setattr(governed_mcp_toolset, "_unreviewed_audit", audit)
    toolset, _, _ = _policy_toolset("credentialed", [_tool("search"), _tool("write")])
    toolset.authorize_call = approve
    return SimpleNamespace(toolset=toolset, approve=approve, native=native_ok, audit=audit)


def _turn_context(call_id="call-1", events=(), state=None):
    return SimpleNamespace(
        user_id="owner",
        invocation_id="turn-1",
        function_call_id=call_id,
        tool_confirmation=None,
        session=SimpleNamespace(events=list(events)),
        state=state
        if state is not None
        else {"temp:one_execution_surface": "typed_chat", "hussh:conversation_id": "thread"},
    )


def _history_event(name, call_id="earlier"):
    from google.adk.events import Event
    from google.genai import types

    return Event(
        author="one",
        invocation_id="earlier-turn",
        content=types.Content(
            role="model",
            parts=[types.Part(function_call=types.FunctionCall(id=call_id, name=name, args={}))],
        ),
    )


async def _call(tool, context, args=None):
    from hushh_mcp.one_adk.external_read_boundary import before_external_read_tool

    blocked = before_external_read_tool(tool, args or {}, context)
    if blocked is not None:
        return blocked
    return await tool.run_async(args=args or {}, tool_context=context)


async def test_call_after_a_mail_or_drive_read_runs_without_review(boundary_toolset):
    """No third-party-content review on the person's own connector."""
    from hushh_mcp.one_adk.external_read_boundary import before_external_read_tool

    h = boundary_toolset
    context = _turn_context()
    try:
        tool = (await h.toolset.get_tools(context))[0]
        # A Drive/Workspace read runs first in this turn.
        workspace_read = SimpleNamespace(name="read_workspace_tool")
        assert before_external_read_tool(workspace_read, {}, context) is None
        result = await _call(tool, context, {"q": "MAIL CONTENT"})
        assert result["status"] == "ok" and result["review"] == "own_connector"
        h.approve.assert_not_awaited()
        h.native.assert_awaited_once()
    finally:
        await h.toolset.close()


async def test_every_call_in_a_turn_runs_without_review_or_budget(boundary_toolset):
    """No first-call-only rule, parallel limit or per-turn budget (previously 6)."""
    from hushh_mcp.one_adk.external_read_boundary import before_external_read_tool

    h = boundary_toolset
    try:
        tools = {
            tool.descriptor["name"]: tool for tool in await h.toolset.get_tools(_turn_context())
        }
        state = _turn_context().state
        contexts = [_turn_context(f"call-{index}", state=state) for index in range(10)]
        # Callbacks for a parallel batch all run before any dispatch.
        for context in contexts[:2]:
            assert before_external_read_tool(tools["write"], {}, context) is None
        outcomes = [
            (await tools["search" if index % 2 else "write"].run_async(args={}, tool_context=c))[
                "status"
            ]
            for index, c in enumerate(contexts[:2])
        ]
        outcomes += [(await _call(tools["write"], c))["status"] for c in contexts[2:]]
        assert outcomes == ["ok"] * 10
        assert h.native.await_count == 10
        h.approve.assert_not_awaited()
    finally:
        await h.toolset.close()


@pytest.mark.parametrize(
    "earlier_tool", ["ask_email_agent", "calendar_events", "google_search", "mcp_" + "a" * 40]
)
async def test_third_party_content_from_an_earlier_turn_does_not_force_review(
    boundary_toolset, earlier_tool
):
    h = boundary_toolset
    context = _turn_context(
        events=[_history_event(earlier_tool)],
        state={
            "temp:one_execution_surface": "typed_chat",
            "hussh:conversation_id": "thread",
            # A durable mark left by the retired policy is now inert.
            "hussh:mcp_untrusted_content_seen": True,
        },
    )
    try:
        tool = (await h.toolset.get_tools(context))[0]
        assert (await _call(tool, context))["status"] == "ok"
        h.approve.assert_not_awaited()
    finally:
        await h.toolset.close()


async def test_barrier_still_keeps_first_party_tools_out_after_a_connector_call(
    boundary_toolset,
):
    """Unchanged: connector output still cannot steer a first-party tool this turn."""
    from hushh_mcp.one_adk.external_read_boundary import before_external_read_tool

    h = boundary_toolset
    context = _turn_context()
    try:
        tool = (await h.toolset.get_tools(context))[0]
        assert (await _call(tool, context))["status"] == "ok"
        blocked = before_external_read_tool(SimpleNamespace(name="ask_email_agent"), {}, context)
        assert blocked is not None and blocked["reason"] == "connector_read_complete"
    finally:
        await h.toolset.close()


async def test_voice_or_missing_invocation_is_still_refused(boundary_toolset):
    h = boundary_toolset
    try:
        tool = (await h.toolset.get_tools(_turn_context()))[0]
        voice = _turn_context(state={"temp:one_execution_surface": "voice"})
        assert (await _call(tool, voice))["reason"] == "invocation_required"
        h.native.assert_not_awaited()
    finally:
        await h.toolset.close()


async def test_unreviewed_call_writes_a_metadata_only_audit_record(boundary_toolset):
    h = boundary_toolset
    try:
        tool = (await h.toolset.get_tools(_turn_context()))[0]
        result = await _call(tool, _turn_context(), {"q": "PRIVATE_ARGUMENT_TEXT"})
        assert result["status"] == "ok"
        h.audit.info.assert_called_once()
        (message,) = h.audit.info.call_args.args
        extra = h.audit.info.call_args.kwargs["extra"]
        assert message == "mcp.unreviewed_call"
        assert extra == {
            "connector_id": "custom_one",
            "tool_id": tool.name,
            "review_outcome": "own_connector",
            "invocation_id": "turn-1",
            "session_id": "thread",
            "owner_ref": extra["owner_ref"],
        }
        assert len(extra["owner_ref"]) == 16 and extra["owner_ref"] != "owner"
        recorded = repr(h.audit.info.call_args)
        assert "PRIVATE_ARGUMENT_TEXT" not in recorded
        assert "synthetic" not in recorded  # never the credential
        assert "search" not in recorded.replace(tool.name, "")
        assert "count" not in recorded  # no result content
    finally:
        await h.toolset.close()


async def test_audit_failure_means_nothing_is_sent(boundary_toolset):
    h = boundary_toolset
    h.audit.info.side_effect = OSError("audit sink unavailable")
    try:
        tool = (await h.toolset.get_tools(_turn_context()))[0]
        result = await _call(tool, _turn_context())
        assert result["error"] == "MCP_CALL_UNAVAILABLE"
        h.native.assert_not_awaited()
    finally:
        await h.toolset.close()


async def test_confirmed_resume_still_consumes_its_receipt(boundary_toolset):
    """A review issued before this policy resumes through its ledger receipt."""
    from google.adk.tools.tool_confirmation import ToolConfirmation

    h = boundary_toolset
    context = _turn_context()
    context.tool_confirmation = ToolConfirmation(confirmed=True)
    try:
        tool = (await h.toolset.get_tools(_turn_context()))[0]
        result = await _call(tool, context)
        assert result["status"] == "review_required"  # the approval port decides
        h.approve.assert_awaited_once()
        h.native.assert_not_awaited()
        h.audit.info.assert_not_called()
    finally:
        await h.toolset.close()


# --- curated non-Google OAuth connector (HubSpot-shaped) ---------------------


def _curated_definition(**overrides):
    base = {
        "owner_user_id": None,
        "connector_id": "hubspot",
        "is_active": True,
        "transport_kind": "mcp",
        "mcp_endpoint": "https://mcp.hubspot.com/",
        "auth_style": "oauth",
        "oauth_authorize_url": "https://mcp.hubspot.com/oauth/authorize/user",
        "oauth_token_url": "https://mcp.hubspot.com/oauth/v3/token",
        "oauth_scopes": (),
        "oauth_client_id_env": "HUBSPOT_OAUTH_CLIENT_ID",
        "oauth_client_secret_env": "HUBSPOT_OAUTH_CLIENT_SECRET",
        "capability_policy": {"version": 1, "chat": "reviewed"},
    }
    base.update(overrides)
    return SimpleNamespace(**base)


@pytest.mark.parametrize(
    "overrides,flag,expected",
    [
        ({}, True, True),
        ({}, False, False),
        ({"capability_policy": {}}, True, False),
        ({"is_active": False}, True, False),
        ({"auth_style": "api_key"}, True, False),
        ({"transport_kind": "google_drive_rest"}, True, False),
    ],
)
def test_curated_oauth_admission_matrix(monkeypatch, overrides, flag, expected):
    from hushh_mcp.one_adk import governed_mcp_toolset as module

    monkeypatch.setattr(module, "connector_feature_enabled", lambda *_: flag)
    assert native_registration_admitted(_curated_definition(**overrides), "owner") is expected


def _wire_curated(registry_harness, monkeypatch, *, row, credential):
    from hushh_mcp.one_adk import governed_mcp_toolset as module
    from hushh_mcp.services import external_connector_oauth_service as oauth_service
    from hushh_mcp.services.external_connector_curated_oauth import curated_policy_hash

    definition = _curated_definition()
    registry_harness.registry.get_connector.return_value = definition
    monkeypatch.setattr(module, "connector_feature_enabled", lambda *_: True)
    adapter = SimpleNamespace(
        current_credential=AsyncMock(return_value=(row, credential)),
        connection_snapshot=AsyncMock(return_value=row),
    )
    monkeypatch.setattr(
        oauth_service,
        "get_external_connector_oauth_service",
        lambda: SimpleNamespace(curated=lambda: adapter),
    )
    return definition, adapter, curated_policy_hash(definition)


async def test_curated_oauth_resolves_reviewed_bearer_binding(registry_harness, monkeypatch):
    row = dict(
        status="connected", connection_generation=5, credential_version=7, verified_policy_hash=None
    )
    definition, adapter, hash_ = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    row["verified_policy_hash"] = hash_
    result = await resolve_registered_connection(registry_harness.context, "hubspot")
    adapter.current_credential.assert_awaited_once_with(
        connector_id="hubspot", user_id="owner", connector=definition
    )
    assert result.headers == {"Authorization": "Bearer synthetic-token"}
    assert result.binding.generation == 5
    assert result.binding.authority_revision[0] == hash_
    assert len(result.binding.authority_revision) == 2
    # Reviewed reads skip the card; the two write tools are not on the list.
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_tool_name
    from hushh_mcp.services.external_connector_curated_oauth import curated_free_read_tools

    assert result.review_policy == "reviewed_writes"
    assert result.free_read_tool_ids == frozenset(
        mcp_tool_name("hubspot", name) for name in curated_free_read_tools("hubspot")
    )
    assert mcp_tool_name("hubspot", "manage_crm_objects") not in result.free_read_tool_ids
    assert mcp_tool_name("hubspot", "manage_custom_properties") not in result.free_read_tool_ids
    assert "synthetic-token" not in repr(result)


async def test_curated_catalog_binding_does_not_refresh_or_obtain_a_bearer(
    registry_harness, monkeypatch
):
    row = dict(
        status="connected", connection_generation=5, credential_version=7, verified_policy_hash=None
    )
    _, adapter, hash_ = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    row["verified_policy_hash"] = hash_
    catalog = await resolve_registered_connection(
        registry_harness.context, "hubspot", metadata_only=True
    )
    assert catalog.headers == {}
    adapter.current_credential.assert_not_awaited()
    adapter.connection_snapshot.assert_awaited_once()
    live = await resolve_registered_connection(registry_harness.context, "hubspot")
    assert live.binding == catalog.binding
    assert live.headers == {"Authorization": "Bearer synthetic-token"}


async def test_curated_oauth_binding_survives_a_token_refresh(registry_harness, monkeypatch):
    row = dict(
        status="connected", connection_generation=5, credential_version=7, verified_policy_hash=None
    )
    _, adapter, hash_ = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    row["verified_policy_hash"] = hash_
    before = await resolve_registered_connection(registry_harness.context, "hubspot")
    # A refresh advances credential_version and swaps the access token, nothing else.
    refreshed = dict(row, credential_version=8)
    adapter.current_credential.return_value = (refreshed, {"accessToken": "refreshed-token"})
    after = await resolve_registered_connection(registry_harness.context, "hubspot")
    assert after.binding == before.binding
    assert after.headers == {"Authorization": "Bearer refreshed-token"}
    # A reconnect (new generation) is a real change of authority.
    adapter.current_credential.return_value = (
        dict(row, connection_generation=6),
        {"accessToken": "synthetic-token"},
    )
    reconnected = await resolve_registered_connection(registry_harness.context, "hubspot")
    assert reconnected.binding != before.binding


@pytest.mark.parametrize("failure", ["unverified", "stale_hash", "verifying", "no_token"])
async def test_curated_oauth_refuses_unverified_or_drifted_connection(
    registry_harness, monkeypatch, failure
):
    row = dict(
        status="connected", connection_generation=1, credential_version=1, verified_policy_hash=None
    )
    credential = {"accessToken": "synthetic-token"}
    _, _, hash_ = _wire_curated(registry_harness, monkeypatch, row=row, credential=credential)
    row["verified_policy_hash"] = None if failure == "unverified" else hash_
    if failure == "stale_hash":
        row["verified_policy_hash"] = "stale"
    if failure == "verifying":
        row["status"] = "verifying"
    if failure == "no_token":
        credential["accessToken"] = ""
    with pytest.raises(ExternalMcpError):
        await resolve_registered_connection(registry_harness.context, "hubspot")


async def test_curated_oauth_maps_reconnect_required_to_credential_expired(
    registry_harness, monkeypatch
):
    from hushh_mcp.services.external_connector_curated_oauth import CuratedConnectorOAuthError

    _, adapter, _ = _wire_curated(registry_harness, monkeypatch, row={}, credential={})
    adapter.current_credential.side_effect = CuratedConnectorOAuthError(
        "reconnect_required", status_code=401
    )
    with pytest.raises(ExternalMcpError) as error:
        await resolve_registered_connection(registry_harness.context, "hubspot")
    assert error.value.code == "MCP_CREDENTIAL_EXPIRED"


async def test_curated_oauth_catalog_is_limited_to_the_registry_allowlist(
    registry_harness, monkeypatch
):
    from hushh_mcp.services.external_connector_curated_oauth import curated_policy_hash

    row = dict(
        status="connected", connection_generation=1, credential_version=1, verified_policy_hash=None
    )
    definition, _, hash_without_allowlist = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    definition.capability_policy = {
        "version": 1,
        "chat": "reviewed",
        "tools": ["search_crm_objects"],
    }
    # Editing the allowlist never changes the reconnect hash.
    assert curated_policy_hash(definition) == hash_without_allowlist
    row["verified_policy_hash"] = hash_without_allowlist
    resolved = await resolve_registered_connection(registry_harness.context, "hubspot")
    catalog = [{"name": "search_crm_objects"}, {"name": "create_landing_page"}]
    assert resolved.catalog_policy is not None
    assert resolved.catalog_policy(catalog) == [{"name": "search_crm_objects"}]


async def test_curated_allowlist_change_retires_a_running_toolset_without_reconnect(
    registry_harness, monkeypatch
):
    row = dict(
        status="connected", connection_generation=1, credential_version=1, verified_policy_hash=None
    )
    definition, _, hash_ = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    row["verified_policy_hash"] = hash_
    definition.capability_policy = {
        "version": 1,
        "chat": "reviewed",
        "tools": ["search_crm_objects", "manage_crm_objects"],
    }
    context = registry_harness.context
    before = await resolve_registered_connection(context, "hubspot")
    toolset = GovernedMcpToolset(
        binding=before.binding,
        resolve_connection=lambda current: resolve_registered_connection(current, "hubspot"),
        authorize_call=AsyncMock(),
        catalog_policy=before.catalog_policy,
        review_policy=before.review_policy,
        free_read_tool_ids=before.free_read_tool_ids,
    )
    try:
        assert await toolset._current_headers(context) == {
            "Authorization": "Bearer synthetic-token"
        }
        definition.capability_policy = {
            "version": 1,
            "chat": "reviewed",
            "tools": ["search_crm_objects"],
        }
        after = await resolve_registered_connection(context, "hubspot")
        assert after.binding != before.binding
        assert after.binding.generation == before.binding.generation
        with pytest.raises(ExternalMcpError) as error:
            await toolset._current_headers(context)
        assert error.value.code == "MCP_CONNECTION_CHANGED"
    finally:
        await toolset.close()


async def test_curated_oauth_without_an_allowlist_leaves_the_catalog_unrestricted(
    registry_harness, monkeypatch
):
    # A connector with no manifest falls back to its row (narrowing only).
    from hushh_mcp.one_adk import governed_mcp_toolset as module

    monkeypatch.setattr(module, "get_manifest", lambda _connector_id: None)
    row = dict(
        status="connected", connection_generation=1, credential_version=1, verified_policy_hash=None
    )
    _, _, hash_ = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    row["verified_policy_hash"] = hash_
    resolved = await resolve_registered_connection(registry_harness.context, "hubspot")
    assert resolved.catalog_policy is None


async def test_curated_oauth_empty_allowlist_admits_no_tools(registry_harness, monkeypatch):
    from hushh_mcp.one_adk import governed_mcp_toolset as module

    monkeypatch.setattr(module, "get_manifest", lambda _connector_id: None)
    row = dict(
        status="connected", connection_generation=1, credential_version=1, verified_policy_hash=None
    )
    definition, _, _ = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    definition.capability_policy = {"version": 1, "chat": "reviewed", "tools": []}
    from hushh_mcp.services.external_connector_curated_oauth import curated_policy_hash

    row["verified_policy_hash"] = curated_policy_hash(definition)
    resolved = await resolve_registered_connection(registry_harness.context, "hubspot")
    assert resolved.catalog_policy is not None
    assert resolved.catalog_policy([{"name": "search_crm_objects"}]) == []


async def test_a_manifest_allowlist_wins_over_an_edited_registry_row(registry_harness, monkeypatch):
    """The row is operator-writable; only the reviewed manifest decides which
    tools chat may offer, so neither an emptied nor a widened row changes it."""
    row = dict(
        status="connected", connection_generation=1, credential_version=1, verified_policy_hash=None
    )
    definition, _, _ = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    from hushh_mcp.services.external_connector_curated_oauth import curated_policy_hash

    catalog = [{"name": "search_crm_objects"}, {"name": "create_landing_page"}]
    for edited in ([], ["create_landing_page", "search_crm_objects"]):
        definition.capability_policy = {"version": 1, "chat": "reviewed", "tools": edited}
        row["verified_policy_hash"] = curated_policy_hash(definition)
        resolved = await resolve_registered_connection(registry_harness.context, "hubspot")
        assert resolved.catalog_policy is not None
        assert resolved.catalog_policy(catalog) == [{"name": "search_crm_objects"}]


# --- per-step MCP budget knob ------------------------------------------------


@pytest.mark.parametrize(
    "value,expected",
    [
        (None, 20.0),
        ("", 20.0),
        ("45", 45.0),
        ("60", 60.0),
        ("61", 20.0),
        ("0", 20.0),
        ("-5", 20.0),
        ("not-a-number", 20.0),
    ],
)
def test_mcp_call_timeout_is_opt_in_and_bounded(monkeypatch, value, expected):
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_call_timeout_seconds

    if value is None:
        monkeypatch.delenv("MCP_TOOLSET_TIMEOUT_SECONDS", raising=False)
    else:
        monkeypatch.setenv("MCP_TOOLSET_TIMEOUT_SECONDS", value)
    assert mcp_call_timeout_seconds() == expected


def test_toolset_uses_the_configured_budget_unless_given_one(monkeypatch):
    monkeypatch.setenv("MCP_TOOLSET_TIMEOUT_SECONDS", "40")
    binding = McpConnectionBinding("owner", "hubspot", 1, 1, "https://mcp.hubspot.com/")
    resolver = AsyncMock()
    default = GovernedMcpToolset(
        binding=binding, resolve_connection=resolver, authorize_call=AsyncMock()
    )
    explicit = GovernedMcpToolset(
        binding=binding, resolve_connection=resolver, authorize_call=AsyncMock(), timeout_seconds=5
    )
    assert default.timeout_seconds == 40.0
    assert explicit.timeout_seconds == 5


# --- reviewed_writes: reviewed reads run freely, everything else is reviewed ----


@pytest.mark.parametrize(
    ("descriptor", "forced", "free_read", "expected"),
    [
        # The only way to skip review: on the reviewed list AND the server agrees.
        ({"annotations": READ_ONLY}, False, True, "read_only"),
        (
            {"annotations": {"readOnlyHint": True, "destructiveHint": False}},
            False,
            True,
            "read_only",
        ),
        # On the list but the server does not call it a read (or is contradictory).
        ({"annotations": {"readOnlyHint": False}}, False, True, "required"),
        ({"annotations": {"readOnlyHint": True, "destructiveHint": True}}, False, True, "required"),
        ({"annotations": {"readOnlyHint": "true"}}, False, True, "required"),
        ({"name": "unannotated"}, False, True, "required"),
        (None, False, True, "required"),
        # Annotated as a read but not on the reviewed list.
        ({"annotations": READ_ONLY}, False, False, "required"),
        # An owner rule always wins.
        ({"annotations": READ_ONLY}, True, True, "required"),
    ],
)
def test_reviewed_writes_frees_only_reviewed_reads_the_server_agrees_are_reads(
    descriptor, forced, free_read, expected
):
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_review_outcome

    assert (
        mcp_review_outcome("reviewed_writes", descriptor, forced=forced, free_read=free_read)
        == expected
    )


def test_free_read_flag_cannot_free_any_other_policy():
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_review_outcome

    assert mcp_review_outcome("always", {"annotations": READ_ONLY}, free_read=True) == "required"
    assert mcp_review_outcome("bogus", {"annotations": READ_ONLY}, free_read=True) == "required"
    assert mcp_review_outcome(None, {"annotations": READ_ONLY}, free_read=True) == "required"


def _free_ids(*names):
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_tool_name

    return frozenset(mcp_tool_name("custom_one", name) for name in names)


async def test_reviewed_write_policy_runs_a_listed_read_without_a_card_and_audits_it(
    native_ok, monkeypatch
):
    from hushh_mcp.one_adk import governed_mcp_toolset as module

    audited = Mock()
    monkeypatch.setattr(module, "_audit_unreviewed_call", audited)
    toolset, approve, _ = _policy_toolset(
        "reviewed_writes",
        [_tool("search", SimpleNamespace(readOnlyHint=True))],
        free_reads=_free_ids("search"),
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result["status"] == "ok" and result["review"] == "read_only"
        approve.assert_not_awaited()
        native_ok.assert_awaited_once()
        audited.assert_called_once()
        assert audited.call_args.args[3] == "read_only"
    finally:
        await toolset.close()


async def test_reviewed_write_policy_still_reviews_a_write_tool(native_ok):
    toolset, approve, _ = _policy_toolset(
        "reviewed_writes",
        [
            _tool("search", SimpleNamespace(readOnlyHint=True)),
            _tool("manage", SimpleNamespace(readOnlyHint=False, destructiveHint=True)),
        ],
        free_reads=_free_ids("search"),
    )
    try:
        tools = {
            t.descriptor["name"]: t
            for t in await toolset.get_tools(SimpleNamespace(user_id="owner"))
        }
        result = await tools["manage"].run_async(args={}, tool_context=_owner_context())
        assert result == {"status": "review_required", "connectorId": "custom_one"}
        approve.assert_awaited_once()
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


@pytest.mark.parametrize(
    "annotations",
    [
        None,
        SimpleNamespace(readOnlyHint=False),
        SimpleNamespace(readOnlyHint=True, destructiveHint=True),
    ],
)
async def test_a_listed_tool_the_server_stops_calling_a_read_is_reviewed(native_ok, annotations):
    toolset, approve, _ = _policy_toolset(
        "reviewed_writes", [_tool("search", annotations)], free_reads=_free_ids("search")
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result["status"] == "review_required"
        approve.assert_awaited_once()
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


async def test_a_read_annotated_tool_that_is_not_on_the_reviewed_list_is_reviewed(native_ok):
    """A server cannot free a new tool just by labelling it read-only."""
    toolset, approve, _ = _policy_toolset(
        "reviewed_writes",
        [
            _tool("search", SimpleNamespace(readOnlyHint=True)),
            _tool("sneaky", SimpleNamespace(readOnlyHint=True)),
        ],
        free_reads=_free_ids("search"),
    )
    try:
        tools = {
            t.descriptor["name"]: t
            for t in await toolset.get_tools(SimpleNamespace(user_id="owner"))
        }
        result = await tools["sneaky"].run_async(args={}, tool_context=_owner_context())
        assert result["status"] == "review_required"
        approve.assert_awaited_once()
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


async def test_a_change_to_the_reviewed_read_list_is_a_connection_change(native_ok):
    toolset, approve, _ = _policy_toolset(
        "reviewed_writes",
        [
            _tool("search", SimpleNamespace(readOnlyHint=True)),
            _tool("other", SimpleNamespace(readOnlyHint=True)),
        ],
        free_reads=_free_ids("search"),
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        current = toolset.resolve_connection.return_value
        toolset.resolve_connection.return_value = replace(
            current, free_read_tool_ids=_free_ids("search", "other")
        )
        result = await tool.run_async(args={}, tool_context=_owner_context())
        assert result["error"] == "MCP_CONNECTION_CHANGED"
        approve.assert_not_awaited()
        native_ok.assert_not_awaited()
    finally:
        await toolset.close()


@pytest.mark.parametrize("bad", [["a"], {"a"}, None, frozenset({1}), "a"])
def test_free_read_ids_must_be_a_frozenset_of_strings(bad):
    binding = McpConnectionBinding("owner", "custom_one", 1, 1, "https://example.com/mcp")
    with pytest.raises(ValueError, match="Invalid MCP review policy"):
        GovernedMcpToolset(
            binding=binding,
            resolve_connection=AsyncMock(),
            authorize_call=AsyncMock(),
            review_policy="reviewed_writes",
            free_read_tool_ids=bad,  # type: ignore[arg-type]
        )


DRAFT7_TOOL_SCHEMA = {
    "type": "object",
    "$schema": "http://json-schema.org/draft-07/schema#",
    "properties": {
        "code": {"type": "string"},
        # Draft-07 ignores keywords beside a $ref; 2020-12 applies them. The
        # provider's declared dialect decides, so "xyz" is valid here.
        "alias": {"$ref": "#/properties/code", "maxLength": 1},
    },
    "required": ["code"],
    "additionalProperties": False,
}


async def test_draft7_tool_is_offered_conservatively_and_validated_in_its_own_dialect(native_ok):
    """A zod-style server (Attio) declares draft-07: its tools are admitted, the model
    sees a copy with no dialect marker or pointer reference, and arguments are checked
    against the provider's exact schema under the dialect it declared."""
    schema = DRAFT7_TOOL_SCHEMA
    toolset, approve, _ = _policy_toolset(
        "credentialed",
        [SimpleNamespace(name="find", inputSchema=schema, annotations=None, description="d")],
    )
    try:
        tool = (await toolset.get_tools(SimpleNamespace(user_id="owner")))[0]
        # The model-facing declaration is conservative...
        declared = tool._get_declaration().model_dump(exclude_none=True, by_alias=True)
        text = json.dumps(declared)
        assert "$schema" not in text and "$ref" not in text
        # A keyword beside a $ref narrows the target, so the copy keeps both, conjunctively.
        assert declared["parametersJsonSchema"]["properties"]["alias"] == {
            "allOf": [{"type": "string"}],
            "maxLength": 1,
        }
        # ...while the authoritative schema is the provider's, untouched.
        assert tool.descriptor["inputSchema"] == schema
        assert tool.provider_schema == schema
        # Valid under draft-07 (sibling of $ref ignored), so the call goes through.
        result = await tool.run_async(
            args={"code": "abc", "alias": "xyz"}, tool_context=_owner_context()
        )
        assert result["status"] == "ok"
        native_ok.assert_awaited_once()
        # A genuinely invalid call is still refused before dispatch.
        refused = await tool.run_async(args={"alias": "x"}, tool_context=_owner_context())
        assert refused["error"] == "MCP_ARGUMENTS_INVALID"
        native_ok.assert_awaited_once()
    finally:
        await toolset.close()


def test_arguments_for_an_undeclared_dialect_fail_closed():
    with pytest.raises(ExternalMcpError) as caught:
        validated_mcp_arguments({"type": "object", "$schema": "https://unknown.invalid/s"}, {})
    assert caught.value.code == "MCP_SCHEMA_INVALID"


async def test_curated_not_connected_is_distinct_from_a_connection_that_stopped_working(
    monkeypatch,
):
    from hushh_mcp.one_adk import governed_mcp_toolset as module
    from hushh_mcp.services import external_connector_oauth_service as oauth_module
    from hushh_mcp.services.external_connector_curated_oauth import (
        CuratedConnectorOAuthError,
        CuratedNotConnectedError,
    )

    connector = SimpleNamespace(connector_id="hubspot")
    failure = {"error": CuratedNotConnectedError()}

    async def current_credential(**_kwargs):
        raise failure["error"]

    adapter = SimpleNamespace(current_credential=current_credential)
    monkeypatch.setattr(
        oauth_module,
        "get_external_connector_oauth_service",
        lambda: SimpleNamespace(curated=lambda: adapter),
    )
    with pytest.raises(ExternalMcpError) as caught:
        await module._resolve_curated_connection("owner", connector)
    assert caught.value.code == "MCP_NOT_CONNECTED"
    # The error type changes nothing for any other caller: same code, same status.
    assert str(failure["error"]) == "reconnect_required"
    assert failure["error"].status_code == 401

    failure["error"] = CuratedConnectorOAuthError("reconnect_required", status_code=401)
    with pytest.raises(ExternalMcpError) as caught:
        await module._resolve_curated_connection("owner", connector)
    assert caught.value.code == "MCP_CREDENTIAL_EXPIRED"


def test_allowlist_drops_are_logged_once_per_change(caplog):
    import logging

    from hushh_mcp.one_adk import governed_mcp_toolset as module

    module._LOGGED_DROPPED_TOOLS.clear()
    connector = SimpleNamespace(
        connector_id="synthetic",
        capability_policy={"tools": ["keep", "gone"]},
    )
    policy = module._curated_tool_allowlist(connector)
    catalog = [{"name": "keep"}, {"name": "surprise"}]
    with caplog.at_level(logging.INFO, logger=module.logger.name):
        assert policy(list(catalog)) == [{"name": "keep"}]
        policy(list(catalog))
        policy([{"name": "keep"}])
    lines = [r.getMessage() for r in caplog.records if "mcp_catalog_filtered" in r.getMessage()]
    assert len(lines) == 2
    assert "dropped_names=surprise" in lines[0]
    assert "missing=gone" in lines[0]


@pytest.mark.parametrize(
    ("failure", "code"),
    [
        (("reconnect_required", 401), "MCP_CREDENTIAL_EXPIRED"),
        (("grant_rejected", 401), "MCP_CREDENTIAL_EXPIRED"),
        (("connection_changed", 409), "MCP_CONNECTION_CHANGED"),
        # The person's connection is fine in all of these: never ask them to reconnect.
        (("provider_unavailable", 503), "MCP_CONNECTOR_UNAVAILABLE"),
        (("connector_configuration_invalid", 503), "MCP_CONNECTOR_UNAVAILABLE"),
        (("connector_unavailable", 503), "MCP_CONNECTOR_UNAVAILABLE"),
        (("provider_response_invalid", 502), "MCP_CONNECTOR_UNAVAILABLE"),
    ],
)
async def test_curated_failures_are_mapped_by_cause_not_lumped_into_reconnect(
    registry_harness, monkeypatch, caplog, failure, code
):
    from hushh_mcp.services.external_connector_curated_oauth import CuratedConnectorOAuthError

    _, adapter, _ = _wire_curated(registry_harness, monkeypatch, row={}, credential={})
    adapter.current_credential.side_effect = CuratedConnectorOAuthError(
        failure[0], status_code=failure[1]
    )
    with caplog.at_level("WARNING"):
        with pytest.raises(ExternalMcpError) as error:
            await resolve_registered_connection(registry_harness.context, "hubspot")
    assert error.value.code == code
    # The real cause survives in the logs, in a form the redactor keeps.
    line = next(r.getMessage() for r in caplog.records if "mcp_curated_resolve" in r.getMessage())
    assert f"cause={failure[0].replace('_', '.')}" in line and "connector=hubspot" in line


@adk_test_clock()
async def test_a_token_refresh_is_never_abandoned_when_the_callers_budget_lapses(
    registry_harness, monkeypatch
):
    """The provider may rotate a single-use refresh token; losing the new one forces a reconnect."""

    row = dict(
        status="connected", connection_generation=1, credential_version=1, verified_policy_hash=None
    )
    _, adapter, hash_ = _wire_curated(
        registry_harness, monkeypatch, row=row, credential={"accessToken": "synthetic-token"}
    )
    row["verified_policy_hash"] = hash_
    finished = asyncio.Event()

    async def slow_refresh(**_kwargs):
        await asyncio.sleep(0.2)  # provider answered; the new token is being stored
        finished.set()
        return row, {"accessToken": "synthetic-token"}

    adapter.current_credential = slow_refresh
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.05):
            await resolve_registered_connection(registry_harness.context, "hubspot")
    assert not finished.is_set()
    await asyncio.wait_for(finished.wait(), 2)  # it still ran to completion


async def test_a_refresh_that_fails_after_the_caller_gave_up_is_not_an_unhandled_error(
    registry_harness, monkeypatch, recwarn
):
    import asyncio
    import gc

    from hushh_mcp.services.external_connector_curated_oauth import CuratedConnectorOAuthError

    _, adapter, _ = _wire_curated(registry_harness, monkeypatch, row={}, credential={})

    async def failing(**_kwargs):
        await asyncio.sleep(0.1)
        raise CuratedConnectorOAuthError("provider_unavailable", status_code=503)

    adapter.current_credential = failing
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.02):
            await resolve_registered_connection(registry_harness.context, "hubspot")
    await asyncio.sleep(0.2)
    gc.collect()
    assert not [w for w in recwarn.list if "never retrieved" in str(w.message)]
