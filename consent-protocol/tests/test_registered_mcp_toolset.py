"""Registry admission uses ADK's native toolset without shared owner catalogs."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.adk.tools.mcp_tool.mcp_tool import McpTool

from hushh_mcp.one_adk import mcp_turn_scope as turn_module
from hushh_mcp.one_adk import registered_mcp_toolset as module
from hushh_mcp.one_adk.governed_mcp_toolset import McpConnectionBinding
from hushh_mcp.one_adk.mcp_call_approval import review_or_resume_call
from hushh_mcp.one_adk.mcp_turn_scope import mcp_turn_scope
from hushh_mcp.services.external_mcp_client import ExternalMcpError
from tests.helpers.adk_test_clock import adk_test_clock


@pytest.fixture(autouse=True)
def _hosted_workspace_mcp_enrolled(monkeypatch):
    """These cases pin the hosted Workspace MCP path, which stays intact behind
    the enrollment switch (off by default: founder decision 2026-09-25)."""
    from hushh_mcp.one_adk import governed_mcp_toolset

    monkeypatch.setattr(governed_mcp_toolset, "HOSTED_WORKSPACE_MCP_ENROLLED", True)


def context(owner="owner"):
    return SimpleNamespace(
        user_id=owner,
        invocation_id="same-client-run-id",
        state={
            "hussh:user_id": owner,
            "hussh:conversation_id": "thread",
            "temp:one_execution_surface": "typed_chat",
        },
    )


def definition(name="custom", owner="owner"):
    return SimpleNamespace(
        connector_id=name,
        owner_user_id=owner,
        is_active=True,
        transport_kind="mcp",
        display_name="Synthetic connector",
    )


@pytest.fixture
def registry(monkeypatch):
    value = SimpleNamespace(list_active_connectors=AsyncMock(return_value=[definition()]))
    monkeypatch.setattr(module, "get_external_connector_registry_service", lambda: value)
    return value


@pytest.fixture(autouse=True)
def _clear_discovery_failures():
    module._DISCOVERY_FAILURES.clear()
    yield
    module._DISCOVERY_FAILURES.clear()


async def test_native_view_is_owner_scoped_and_clears_sdk_retained_catalog(registry):
    view = module.RegisteredMcpToolset()
    for owner in ("owner", "other"):
        registry.list_active_connectors.return_value = [definition(owner=owner)]
        async with mcp_turn_scope("thread") as scope:
            tool = SimpleNamespace(name="mcp_" + owner, description="Find synthetic files")
            native = SimpleNamespace(get_tools=AsyncMock(return_value=[tool]))
            scope.acquire = AsyncMock(return_value=native)
            discovered = await view.get_tools_with_prefix(context(owner))
            assert [item.name for item in discovered] == [tool.name]
            assert discovered[0].description.startswith('Connected app: "Synthetic connector".')
            assert tool.description == "Find synthetic files"
            assert scope.acquire.await_args.kwargs["authorize_call"] is review_or_resume_call
            registry.list_active_connectors.assert_awaited_with(user_id=owner)
        assert view._cached_prefixed_tools is None
        assert view._cached_invocation_id is None


async def test_discovery_does_not_mutate_or_repeat_labels_on_sdk_tools(registry):
    view = module.RegisteredMcpToolset()
    shared_tool = SimpleNamespace(name="mcp_shared", description="Find files")
    native = SimpleNamespace(get_tools=AsyncMock(return_value=[shared_tool]))

    for owner in ("owner", "other"):
        candidate = definition(owner=owner)
        candidate.display_name = f"{owner} app"
        registry.list_active_connectors.return_value = [candidate]
        async with mcp_turn_scope("thread") as scope:
            scope.acquire = AsyncMock(return_value=native)
            first = await view.get_tools(context(owner))
            second = await view.get_tools(context(owner))
            assert first[0] is not shared_tool
            assert second[0] is not shared_tool
            assert first[0].description == second[0].description
            assert first[0].description == f'Connected app: "{owner} app". Find files'

    assert shared_tool.description == "Find files"


def _review_toolset(tools, *, free_read=()):
    """A native toolset that decides review with the real governed rule."""
    from hushh_mcp.one_adk.governed_mcp_toolset import mcp_review_outcome

    return SimpleNamespace(
        get_tools=AsyncMock(return_value=tools),
        review_outcome=lambda tool_id, descriptor: mcp_review_outcome(
            "reviewed_writes", descriptor, free_read=tool_id in free_read
        ),
    )


async def test_review_required_tool_carries_the_app_note_and_free_read_does_not(registry):
    write = SimpleNamespace(
        name="mcp_write",
        description="Create or update CRM records",
        descriptor={"name": "manage", "annotations": {"readOnlyHint": False}},
    )
    read = SimpleNamespace(
        name="mcp_read",
        description="Search CRM records",
        descriptor={"name": "search", "annotations": {"readOnlyHint": True}},
    )
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(
            return_value=_review_toolset([write, read], free_read={"mcp_read"})
        )
        discovered = {
            item.name: item for item in await module.RegisteredMcpToolset().get_tools(context())
        }
    assert discovered["mcp_write"].description.startswith('Connected app: "Synthetic connector". ')
    assert "Create or update CRM records" in discovered["mcp_write"].description
    assert discovered["mcp_write"].description.endswith(module.REVIEW_CARD_NOTE)
    assert "only approval" in module.REVIEW_CARD_NOTE
    assert discovered["mcp_read"].description == (
        'Connected app: "Synthetic connector". Search CRM records'
    )
    # The shared provider tools are never edited.
    assert write.description == "Create or update CRM records"
    assert read.description == "Search CRM records"


async def test_review_note_is_not_duplicated_across_discoveries(registry):
    write = SimpleNamespace(
        name="mcp_write", description="Create records", descriptor={"name": "manage"}
    )
    native = _review_toolset([write])
    view = module.RegisteredMcpToolset()
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=native)
        first = await view.get_tools(context())
        second = await view.get_tools(context())
    assert first[0].description == second[0].description
    assert first[0].description.count(module.REVIEW_CARD_NOTE) == 1
    assert write.description == "Create records"


async def test_review_note_fails_closed_to_no_note(registry):
    unknown = SimpleNamespace(name="mcp_x", description="Plain", descriptor={"name": "x"})
    no_descriptor = SimpleNamespace(name="mcp_y", description="Plain")
    broken = SimpleNamespace(
        get_tools=AsyncMock(return_value=[unknown]),
        review_outcome=Mock(side_effect=RuntimeError("synthetic")),
    )
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=broken)
        found = await module.RegisteredMcpToolset().get_tools(context())
        assert found[0].description == 'Connected app: "Synthetic connector". Plain'
        scope.acquire = AsyncMock(return_value=_review_toolset([no_descriptor]))
        found = await module.RegisteredMcpToolset().get_tools(context())
        assert found[0].description == 'Connected app: "Synthetic connector". Plain'


@pytest.mark.parametrize("kind", ["missing", "owner", "surface", "thread"])
async def test_invalid_context_never_queries_registry(registry, kind):
    candidate = context()
    if kind == "missing":
        candidate = None
    elif kind == "owner":
        candidate.state["hussh:user_id"] = "other"
    elif kind == "surface":
        candidate.state["temp:one_execution_surface"] = "voice"
    else:
        candidate.state["hussh:conversation_id"] = "other-thread"
    async with mcp_turn_scope("thread"):
        if kind == "thread":
            with pytest.raises(ExternalMcpError):
                await module.RegisteredMcpToolset().get_tools(candidate)
        else:
            assert await module.RegisteredMcpToolset().get_tools(candidate) == []
    registry.list_active_connectors.assert_not_awaited()


async def test_curated_and_other_owner_entries_do_not_gain_private_authority(registry):
    registry.list_active_connectors.return_value = [
        definition(owner=None),
        definition(owner="other"),
    ]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock()
        assert await module.RegisteredMcpToolset().get_tools(context()) == []
        scope.acquire.assert_not_awaited()


async def test_curated_drive_uses_same_native_discovery_and_approval(registry):
    drive = definition("google_drive", owner=None)
    drive.transport_kind = "mcp"  # a REST row is never dialed as MCP
    registry.list_active_connectors.return_value = [drive]
    async with mcp_turn_scope("thread") as scope:
        tool = SimpleNamespace(name="mcp_drive", description="Read Drive")
        scope.acquire = AsyncMock(
            return_value=SimpleNamespace(get_tools=AsyncMock(return_value=[tool]))
        )
        discovered = await module.RegisteredMcpToolset().get_tools(context())
        assert [item.name for item in discovered] == [tool.name]
        assert discovered[0].description.endswith("Read Drive")
        assert scope.acquire.await_count == 1
        assert scope.acquire.await_args.args[1] == "google_drive"
        assert scope.acquire.await_args.kwargs["authorize_call"] is review_or_resume_call


@pytest.mark.parametrize("connector_id", ["google_gmail", "google_calendar"])
async def test_curated_workspace_uses_same_native_discovery_and_approval(registry, connector_id):
    registration = definition(connector_id, owner=None)
    registry.list_active_connectors.return_value = [registration]
    async with mcp_turn_scope("thread") as scope:
        tool = SimpleNamespace(name=f"mcp_{connector_id}", description="Read")
        scope.acquire = AsyncMock(
            return_value=SimpleNamespace(get_tools=AsyncMock(return_value=[tool]))
        )
        discovered = await module.RegisteredMcpToolset().get_tools(context())
        assert [item.name for item in discovered] == [tool.name]
        assert scope.acquire.await_args.args[1] == connector_id
        assert scope.acquire.await_args.kwargs["authorize_call"] is review_or_resume_call


async def test_one_connector_discovery_failure_does_not_abort_other_connectors(registry):
    registry.list_active_connectors.return_value = [
        definition("broken"),
        definition("healthy"),
    ]
    async with mcp_turn_scope("thread") as scope:
        tool = SimpleNamespace(name="mcp_healthy", description="Read")

        async def acquire(_context, connector_id, **_kwargs):
            if connector_id == "broken":
                raise RuntimeError("private provider diagnostic")
            return SimpleNamespace(get_tools=AsyncMock(return_value=[tool]))

        scope.acquire = AsyncMock(side_effect=acquire)
        discovered = await module.RegisteredMcpToolset().get_tools(context())
        names = [item.name for item in discovered]
        # The broken app is not hidden: a stand-in says so, and the healthy one works.
        assert names[0].startswith("connector_unavailable_")
        assert names[1:] == ["mcp_healthy"]
        assert "private provider diagnostic" not in repr(discovered)


async def test_vault_catalog_replaces_private_db_definitions(registry):
    registry.list_active_connectors.return_value = [definition("legacy_private")]
    record = {
        "version": 1,
        "connectorId": "custom_" + "a" * 32,
        "revision": "00000000-0000-4000-8000-000000000001",
        "displayName": "Vault app",
        "endpoint": "https://example.com/mcp",
        "enabled": True,
        "authentication": {"kind": "none"},
    }
    async with mcp_turn_scope("thread", owner_id="owner", configurations=[record]) as scope:
        tool = SimpleNamespace(name="mcp_vault", description="Read")
        scope.acquire = AsyncMock(
            return_value=SimpleNamespace(get_tools=AsyncMock(return_value=[tool]))
        )
        discovered = await module.RegisteredMcpToolset().get_tools(context())
        assert [item.name for item in discovered] == [tool.name]
        assert discovered[0].description.startswith('Connected app: "Vault app".')
        registry.list_active_connectors.assert_awaited_with(user_id=None)
        assert scope.acquire.await_args.args[1] == record["connectorId"]
        assert scope.acquire.await_count == 1
    async with mcp_turn_scope("thread", owner_id="owner", configurations=[]) as scope:
        scope.acquire = AsyncMock()
        assert await module.RegisteredMcpToolset().get_tools(context()) == []
        scope.acquire.assert_not_awaited()


@pytest.mark.parametrize(
    ("app", "provider"),
    [
        (" Google  Drive ", "drive"),
        ("Gmail", "gmail"),
        ("Calendar", "calendar"),
        ("Contacts", "contacts"),
        ("Plaid", "plaid"),
        ("Stripe", "stripe"),
        ("Location", "location"),
    ],
)
async def test_first_party_setup_does_not_require_custom_vault(app, provider):
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    async with mcp_turn_scope(
        "thread", owner_id="owner", owner_admission=AsyncMock(return_value=True)
    ):
        result = await module.inspect_private_connectors(app, context())
    assert result["status"] == "setup_available"
    assert result["provider"] == provider
    assert "manage_connector" in result["next_step"]
    cards = _enriched_tool_a2ui_surfaces("inspect_private_connectors", result)
    assert len(cards) == 1
    assert cards[0]["createSurface"]["dataModel"]["provider"] == provider


async def test_curated_setup_uses_registry_and_manifests_without_custom_card():
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    async with mcp_turn_scope(
        "thread", owner_id="owner", owner_admission=AsyncMock(return_value=True)
    ) as scope:
        scope.registry_definitions = [definition("sample", owner=None), definition("private")]
        for name, provider in [
            ("Notion", "notion"),
            ("ATTIO", "attio"),
            ("HubSpot", "hubspot"),
            ("Synthetic connector", "sample"),
        ]:
            result = await module.inspect_private_connectors(name, context())
            assert result["status"] == "curated_setup"
            assert result["provider"] == provider
            assert "/one/profile/connectors" in result["next_step"]
            assert not _enriched_tool_a2ui_surfaces("inspect_private_connectors", result)
        assert (await module.inspect_private_connectors("private", context()))[
            "status"
        ] == "not_supported"


async def test_locked_custom_setup_and_named_app_checks_preserve_admission():
    admitted = AsyncMock(return_value=True)
    async with mcp_turn_scope("thread", owner_id="owner", owner_admission=admitted):
        assert (await module.inspect_private_connectors(tool_context=context()))[
            "status"
        ] == "unavailable"
        assert (await module.inspect_private_connectors("GitHub", context()))[
            "status"
        ] == "not_supported"
        admitted.return_value = False
        for app in ("Gmail", "Notion", "GitHub"):
            assert (await module.inspect_private_connectors(app, context()))["status"] == "blocked"
    assert (await module.inspect_private_connectors())["status"] == "blocked"


@pytest.mark.parametrize("app", ["GitHub", "Slack", "Jira", "Linear", "an app nobody made"])
@pytest.mark.parametrize("gmail", [True, False])
async def test_an_app_one_cannot_connect_gets_a_plain_no_and_no_card(monkeypatch, app, gmail):
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces
    from hushh_mcp.one_adk.workspace_toolsets import STATE_CONNECTED_WORKSPACE_PROVIDERS

    monkeypatch.setattr(
        turn_module, "validate_first_party_owner_token", AsyncMock(return_value=True)
    )
    candidate = context()
    candidate.state[STATE_CONNECTED_WORKSPACE_PROVIDERS] = ["gmail"] if gmail else []
    async with mcp_turn_scope("thread", owner_id="owner", configurations=[]):
        refused = await module.inspect_private_connectors(app, candidate)
        setup = await module.inspect_private_connectors("custom", candidate)
    assert refused["status"] == "not_supported" and refused["app"] == app
    # One offers only what it can do on the next turn. Gmail counts when it is connected.
    assert any("Gmail" in one for one in refused["can_do"]) is gmail
    assert not _enriched_tool_a2ui_surfaces("inspect_private_connectors", refused)
    # Only a custom connection the owner asked for opens its setup card.
    assert setup["status"] == "setup_available"
    assert _enriched_tool_a2ui_surfaces("inspect_private_connectors", setup)


async def test_private_connector_setup_is_owner_bound_and_exposes_only_safe_metadata(monkeypatch):
    record = {
        "version": 1,
        "connectorId": "custom_" + "a" * 32,
        "revision": "00000000-0000-4000-8000-000000000001",
        "displayName": "Synthetic app",
        "endpoint": "https://private.example/mcp",
        "enabled": True,
        "authentication": {
            "kind": "oauth",
            "accessToken": "synthetic-private-token",
            "expiresAt": 1,
        },
    }
    authority = AsyncMock(return_value=True)
    monkeypatch.setattr(turn_module, "validate_first_party_owner_token", authority)
    candidate = context()
    candidate.state["hussh:consent_token"] = "synthetic-owner-token"
    async with mcp_turn_scope("thread", owner_id="owner", configurations=[record]):
        result = await module.inspect_private_connectors(tool_context=candidate)
        assert result == {
            "status": "setup_available",
            "provider": "custom",
            "saved": [
                {"id": record["connectorId"], "name": "Synthetic app", "status": "reconnect_needed"}
            ],
        }
        assert "private.example" not in str(result)
        assert "synthetic-private-token" not in str(result)
        authority.assert_awaited_once_with("owner", "synthetic-owner-token")
        candidate.state["hussh:conversation_id"] = "other-thread"
        assert (await module.inspect_private_connectors("custom", candidate))["status"] == "blocked"
        candidate.state["hussh:conversation_id"] = "thread"
        candidate.user_id = "other"
        assert (await module.inspect_private_connectors("custom", candidate))["status"] == "blocked"
    assert (await module.inspect_private_connectors("custom", context()))["status"] == "unavailable"


def typed(text):
    return SimpleNamespace(parts=[SimpleNamespace(text=text)])


async def test_probe_is_owner_bound_and_never_sends_the_owner_token(monkeypatch):
    authority = AsyncMock(return_value=True)
    probe = AsyncMock(
        return_value=SimpleNamespace(to_dict=lambda: {"status": "ready", "tools": []})
    )
    monkeypatch.setattr(module, "validate_first_party_owner_token", authority)
    monkeypatch.setattr(module, "probe_mcp_server", probe)
    candidate = context()
    candidate.state["hussh:consent_token"] = "synthetic-owner-token"
    candidate.user_content = typed("please check https://mcp.example.com/mcp for me")
    result = await module.probe_private_connector("https://mcp.example.com/mcp", candidate)
    assert result["status"] == "ok" and result["probe"] == {"status": "ready", "tools": []}
    # The probe receives the address only: no owner token, header or vault record.
    probe.assert_awaited_once_with("https://mcp.example.com/mcp")
    assert "synthetic-owner-token" not in str(result)
    for mutate in (
        lambda c: setattr(c, "user_id", "other"),
        lambda c: c.state.__setitem__("temp:one_execution_surface", "voice"),
    ):
        blocked = context()
        blocked.state["hussh:consent_token"] = "synthetic-owner-token"
        mutate(blocked)
        assert (await module.probe_private_connector("https://x.example/mcp", blocked))[
            "status"
        ] == "blocked"
    authority.return_value = False
    assert (await module.probe_private_connector("https://x.example/mcp", candidate))[
        "status"
    ] == "blocked"
    assert probe.await_count == 1


async def test_private_connector_setup_does_not_claim_an_unavailable_vault_catalog(monkeypatch):
    monkeypatch.setattr(
        turn_module, "validate_first_party_owner_token", AsyncMock(return_value=False)
    )
    candidate = context()
    candidate.state["hussh:consent_token"] = "synthetic-owner-token"
    async with mcp_turn_scope("thread", owner_id="owner", configurations=[]):
        assert (await module.inspect_private_connectors("custom", candidate))["status"] == "blocked"
    async with mcp_turn_scope("thread"):
        assert (await module.inspect_private_connectors("custom", candidate))[
            "status"
        ] == "unavailable"


@pytest.mark.parametrize("private_pod", [False, True])
async def test_vault_connector_joins_native_discovery_review_refresh_and_disable(
    registry, monkeypatch, private_pod
):
    """No provider dispatcher or private DB registration participates in this path."""
    record = {
        "version": 1,
        "connectorId": "custom_" + "a" * 32,
        "revision": "00000000-0000-4000-8000-000000000001",
        "displayName": "Synthetic app",
        "endpoint": "https://example.com/mcp",
        "enabled": True,
        "authentication": {
            "kind": "api_key",
            "header": "X-API-Key",
            "value": "synthetic-secret",
        },
    }
    registry.list_active_connectors.return_value = []
    monkeypatch.setattr(
        turn_module, "validate_first_party_owner_token", AsyncMock(return_value=True)
    )
    authorize = AsyncMock(return_value={"status": "review_required"})
    monkeypatch.setattr(module, "review_or_resume_call", authorize)
    native_call = AsyncMock(return_value={"content": [], "structuredContent": {"count": 1}})
    monkeypatch.setattr(McpTool, "_run_async_impl", native_call)

    first_page = SimpleNamespace(
        tools=[SimpleNamespace(name="search", inputSchema={"type": "object"})],
        nextCursor="second",
    )
    second_page = SimpleNamespace(
        tools=[SimpleNamespace(name="summarize", inputSchema={"type": "object"})],
        nextCursor=None,
    )
    session = SimpleNamespace(
        list_tools=AsyncMock(side_effect=lambda **kwargs: second_page if kwargs else first_page)
    )
    manager = SimpleNamespace(
        create_session=AsyncMock(return_value=session),
        _begin_session_use=Mock(),
        _end_session_use=Mock(),
        close=AsyncMock(),
    )
    original_acquire = turn_module.McpTurnResources.acquire
    acquired = []

    async def acquire(self, *args, **kwargs):
        toolset = await original_acquire(self, *args, **kwargs)
        toolset._mcp_session_manager = manager
        acquired.append(toolset)
        return toolset

    monkeypatch.setattr(turn_module.McpTurnResources, "acquire", acquire)
    candidate = context()
    candidate.state["hussh:consent_token"] = "synthetic-owner-token"
    admission = AsyncMock(return_value=True)
    options = {"vault_only": True, "owner_admission": admission} if private_pod else {}
    if private_pod:
        registry.list_active_connectors.side_effect = AssertionError("pod consulted hub registry")
        monkeypatch.setattr(
            turn_module,
            "validate_first_party_owner_token",
            AsyncMock(side_effect=AssertionError("pod consulted hub authority")),
        )
    async with mcp_turn_scope(
        "thread", owner_id="owner", configurations=[record], **options
    ) as scope:
        view = module.RegisteredMcpToolset(
            authorize_call=module.refuse_unavailable_pod_review if private_pod else None
        )
        tools = await view.get_tools(candidate)
        assert len(tools) == 2
        assert {tool.descriptor["name"] for tool in tools} == {"search", "summarize"}
        assert all(tool.name.startswith("mcp_") for tool in tools)
        # The person's own connector never pauses for the card, so no card note.
        assert all(module.REVIEW_CARD_NOTE not in tool.description for tool in tools)
        # Founder, 2026-09-27: the person's own connector runs without review.
        first = await tools[0].run_async(args={}, tool_context=candidate)
        assert first["status"] == "ok" and first["review"] == "own_connector"
        assert "synthetic-secret" not in repr(first)
        second = await tools[1].run_async(args={}, tool_context=candidate)
        assert second["status"] == "ok"
        authorize.assert_not_awaited()
        assert native_call.await_count == 2
        if private_pod:
            with pytest.raises(ExternalMcpError, match="Connector unavailable"):
                await scope.resolve_connection(candidate, "curated-not-supplied")
            assert (await module.inspect_private_connectors("custom", candidate))[
                "status"
            ] == "setup_available"
            admission.return_value = False
            assert (await tools[0].run_async(args={}, tool_context=candidate))[
                "error"
            ] == "MCP_OWNER_MISMATCH"
            assert native_call.await_count == 2
            admission.return_value = True
        # Negative control: another owner's turn cannot use this connector.
        intruder = context()
        intruder.user_id = "intruder"
        intruder.state["hussh:consent_token"] = "synthetic-owner-token"
        assert (await tools[0].run_async(args={}, tool_context=intruder))["error"] == (
            "MCP_OWNER_MISMATCH"
        )
        assert native_call.await_count == 2
        acquired[0].refresh()
        assert (await tools[0].run_async(args={}, tool_context=candidate))["error"] == (
            "MCP_CATALOG_CHANGED"
        )
    if private_pod:
        registry.list_active_connectors.assert_not_awaited()
        changed_policy = {
            **record,
            "blockedTools": [{"id": tools[0].name, "fingerprint": "0" * 64}],
        }
        async with mcp_turn_scope(
            "thread", owner_id="owner", configurations=[changed_policy], **options
        ):
            view = module.RegisteredMcpToolset(authorize_call=module.refuse_unavailable_pod_review)
            refreshed = await view.get_tools(candidate)
            reviewed = next(tool for tool in refreshed if tool.name == tools[0].name)
            assert (await reviewed.run_async(args={}, tool_context=candidate))[
                "error"
            ] == "POD_MCP_REVIEW_UNAVAILABLE"
            assert native_call.await_count == 2
    else:
        assert registry.list_active_connectors.await_args.kwargs == {"user_id": None}

    async with mcp_turn_scope(
        "thread", owner_id="owner", configurations=[{**record, "enabled": False}], **options
    ):
        assert await module.RegisteredMcpToolset().get_tools(candidate) == []


async def test_disconnected_connector_does_not_hide_working_connector(registry):
    registry.list_active_connectors.return_value = [definition("revoked"), definition("working")]
    tool = SimpleNamespace(name="mcp_working", description="Read")
    async with mcp_turn_scope("thread") as scope:

        async def acquire(_context, connector_id, **_kwargs):
            if connector_id == "revoked":
                raise ExternalMcpError("Reconnect", code="MCP_CONNECTION_CHANGED")
            return SimpleNamespace(get_tools=AsyncMock(return_value=[tool]))

        scope.acquire = AsyncMock(side_effect=acquire)
        discovered = await module.RegisteredMcpToolset().get_tools(context())
        assert [item.name for item in discovered][1:] == [tool.name]
        assert discovered[0].name.startswith("connector_unavailable_")
        assert discovered[1].description.endswith("Read")


async def test_connector_bound_rejects_without_partial_discovery(registry):
    registry.list_active_connectors.return_value = [definition(str(index)) for index in range(33)]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock()
        with pytest.raises(ExternalMcpError, match="limit"):
            await module.RegisteredMcpToolset().get_tools(context())
        scope.acquire.assert_not_awaited()


def _listing(*names, epoch=None):
    return [SimpleNamespace(name=name, description="Read", epoch=epoch) for name in names]


def _per_connector(listings):
    """acquire() returning a toolset whose listing depends on the connector."""

    async def acquire(_context, connector_id, **_kwargs):
        return SimpleNamespace(get_tools=AsyncMock(return_value=listings[connector_id]))

    return AsyncMock(side_effect=acquire)


async def test_a_connector_with_duplicate_tool_names_steps_aside_not_the_turn(registry):
    registry.list_active_connectors.return_value = [definition("dup"), definition("fine")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = _per_connector(
            {"dup": _listing("same", "same"), "fine": _listing("mcp_fine")}
        )
        discovered = await module.RegisteredMcpToolset().get_tools(context())
    names = [tool.name for tool in discovered]
    assert "mcp_fine" in names and "same" not in names
    assert sum(name.startswith("connector_unavailable_") for name in names) == 1


async def test_an_oversized_connector_does_not_fail_the_turn(registry, caplog):
    registry.list_active_connectors.return_value = [definition("huge"), definition("fine")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = _per_connector(
            {
                "huge": _listing(*[f"mcp_h{i}" for i in range(201)]),
                "fine": _listing("mcp_fine"),
            }
        )
        with caplog.at_level("WARNING", logger=module.logger.name):
            discovered = await module.RegisteredMcpToolset().get_tools(context())
    names = [tool.name for tool in discovered]
    assert "mcp_fine" in names and not any(name.startswith("mcp_h") for name in names)
    assert "reason=catalog.limit tools=201" in caplog.text


async def test_a_name_that_collides_across_connectors_costs_the_later_one_only(registry):
    registry.list_active_connectors.return_value = [definition("first"), definition("second")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = _per_connector(
            {"first": _listing("mcp_shared", "mcp_a"), "second": _listing("mcp_shared", "mcp_b")}
        )
        discovered = await module.RegisteredMcpToolset().get_tools(context())
    names = [tool.name for tool in discovered]
    assert {"mcp_shared", "mcp_a"} <= set(names) and "mcp_b" not in names


async def test_the_turn_wide_tool_limit_stops_admitting_connectors_without_failing(registry):
    registry.list_active_connectors.return_value = [definition(f"c{i}") for i in range(3)]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = _per_connector(
            {f"c{i}": _listing(*[f"mcp_{i}_{n}" for n in range(200)]) for i in range(3)}
        )
        discovered = await module.RegisteredMcpToolset().get_tools(context())
    names = [tool.name for tool in discovered]
    assert len(names) <= 500
    assert sum(name.startswith("mcp_0_") for name in names) == 200
    assert sum(name.startswith("mcp_1_") for name in names) == 200
    assert not any(name.startswith("mcp_2_") for name in names)  # no room left, not an error


async def test_a_provider_description_is_capped_before_it_reaches_the_model(registry):
    registry.list_active_connectors.return_value = [definition("verbose")]
    huge = SimpleNamespace(name="mcp_v", description="x" * 500_000)
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(
            return_value=SimpleNamespace(get_tools=AsyncMock(return_value=[huge]))
        )
        (tool,) = await module.RegisteredMcpToolset().get_tools(context())
    assert len(tool.description) < 2_200
    assert huge.description == "x" * 500_000  # the shared provider tool is never edited


async def test_registry_failure_degrades_without_exposing_diagnostics(registry, caplog):
    registry.list_active_connectors.side_effect = RuntimeError("private SQL and provider token")
    async with mcp_turn_scope("thread"):
        discovered = await module.RegisteredMcpToolset().get_tools(context())
    # The turn still runs, without connector tools, rather than failing outright.
    assert discovered == []
    assert "private SQL" not in caplog.text
    assert "provider token" not in caplog.text


async def test_parallel_owners_with_same_invocation_id_never_share_tools(registry):
    registry.list_active_connectors.side_effect = lambda user_id: [definition(owner=user_id)]
    view = module.RegisteredMcpToolset()

    async def run(owner):
        async with mcp_turn_scope("thread") as scope:
            scope.acquire = AsyncMock(
                return_value=SimpleNamespace(
                    get_tools=AsyncMock(
                        return_value=[SimpleNamespace(name=owner, description="Read")]
                    )
                )
            )
            await asyncio.sleep(0)
            return [tool.name for tool in await view.get_tools_with_prefix(context(owner))]

    assert await asyncio.gather(run("owner"), run("other")) == [["owner"], ["other"]]
    assert view._cached_prefixed_tools is None


async def test_slow_connector_is_cancelled_and_does_not_hold_up_the_others(registry, monkeypatch):
    monkeypatch.setenv("MCP_DISCOVERY_TIMEOUT_SECONDS", "0.2")
    registry.list_active_connectors.return_value = [definition("slow"), definition("fast")]
    cancelled = asyncio.Event()
    tool = SimpleNamespace(name="mcp_fast", description="Read")

    async def acquire(_context, connector_id, **_kwargs):
        if connector_id == "fast":
            return SimpleNamespace(get_tools=AsyncMock(return_value=[tool]))
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(side_effect=acquire)
        started = asyncio.get_running_loop().time()
        discovered = await module.RegisteredMcpToolset().get_tools(context())
        assert asyncio.get_running_loop().time() - started < 2
    assert cancelled.is_set()
    assert [item.name for item in discovered][1:] == ["mcp_fast"]
    assert discovered[0].name.startswith("connector_unavailable_")
    result = await discovered[0].run_async(args={}, tool_context=Mock())
    assert result["reason"] == "unavailable"
    assert result["status"] == "unavailable"
    assert "Nothing was sent" in result["message"]


async def test_never_connected_service_is_not_reported_as_a_problem(registry):
    registry.list_active_connectors.return_value = [definition("hubspot")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(
            side_effect=ExternalMcpError("Connect first", code="MCP_NOT_CONNECTED")
        )
        discovered = await module.RegisteredMcpToolset().get_tools(context())
    assert discovered == []


async def test_expired_connection_is_reported_as_needing_reconnect(registry):
    registry.list_active_connectors.return_value = [definition("hubspot")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(
            side_effect=ExternalMcpError("Reconnect", code="MCP_CREDENTIAL_EXPIRED")
        )
        discovered = await module.RegisteredMcpToolset().get_tools(context())
        (stand_in,) = discovered
        result = await stand_in.run_async(args={}, tool_context=Mock())
    assert result["reason"] == "reconnect"
    assert "reconnect" in result["message"]
    assert "Synthetic connector" in stand_in.description
    assert "Never use a different app" in stand_in.description


async def test_failed_connector_is_not_waited_on_again_in_the_same_turn(registry):
    registry.list_active_connectors.return_value = [definition("hubspot")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(side_effect=RuntimeError("down"))
        view = module.RegisteredMcpToolset()
        first = await view.get_tools(context())
        second = await view.get_tools(context())
        assert scope.acquire.await_count == 1
    assert [item.name for item in first] == [item.name for item in second]


@pytest.mark.parametrize("changed", ["generation", "configuration", "owner"])
async def test_timed_out_catalog_cools_down_across_turns_until_binding_changes(
    registry, monkeypatch, changed
):
    """A failed tools/list must not delay every subsequent ordinary reply."""
    from dataclasses import replace

    monkeypatch.setenv("MCP_DISCOVERY_TIMEOUT_SECONDS", "0.02")
    binding = McpConnectionBinding("owner", "custom", 1, 1, "https://example.com/mcp")

    async def blocked_catalog(_context):
        await asyncio.Event().wait()

    native = SimpleNamespace(binding=binding, get_tools=AsyncMock(side_effect=blocked_catalog))
    view = module.RegisteredMcpToolset()
    for _ in range(2):
        async with mcp_turn_scope("thread") as scope:
            scope.acquire = AsyncMock(return_value=native)
            found = await view.get_tools(context())
            assert len(found) == 1 and found[0].name.startswith("connector_unavailable_")
            # Backoff never replaces fresh authority/connection resolution.
            scope.acquire.assert_awaited_once()
    assert native.get_tools.await_count == 1

    owner = "other" if changed == "owner" else "owner"
    native.binding = replace(
        binding,
        owner_id=owner,
        generation=2 if changed == "generation" else 1,
        authority_revision=("vault", "changed") if changed == "configuration" else (),
    )
    registry.list_active_connectors.return_value = [definition(owner=owner)]
    native.get_tools.side_effect = None
    native.get_tools.return_value = [SimpleNamespace(name="mcp_recovered", description="Read")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=native)
        found = await view.get_tools(context(owner))
    assert [item.name for item in found] == ["mcp_recovered"]
    assert native.get_tools.await_count == 2


async def test_discovery_cooldown_expires_and_does_not_replace_revocation(registry, monkeypatch):
    monkeypatch.setattr(module, "_DISCOVERY_RETRY_SECONDS", 0.02)
    native = SimpleNamespace(
        binding=McpConnectionBinding("owner", "custom", 1, 1, "https://example.com/mcp"),
        get_tools=AsyncMock(side_effect=TimeoutError),
    )
    view = module.RegisteredMcpToolset()
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=native)
        assert (await view.get_tools(context()))[0].name.startswith("connector_unavailable_")

    # Negative control: a pending retry delay cannot retain revoked authority.
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(
            side_effect=ExternalMcpError("Revoked", code="MCP_OWNER_MISMATCH")
        )
        assert await view.get_tools(context()) == []
        scope.acquire.assert_awaited_once()
    assert native.get_tools.await_count == 1

    await asyncio.sleep(0.03)
    native.get_tools.side_effect = None
    native.get_tools.return_value = [SimpleNamespace(name="mcp_recovered", description="Read")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=native)
        assert [item.name for item in await view.get_tools(context())] == ["mcp_recovered"]
    assert native.get_tools.await_count == 2


async def test_slow_credential_refresh_is_lazy_and_cools_down_with_real_toolset(
    registry, monkeypatch
):
    """Synthetic cold/warm timing: production scope/toolset, no provider I/O."""
    monkeypatch.setenv("MCP_DISCOVERY_TIMEOUT_SECONDS", "0.1")
    binding = McpConnectionBinding("owner", "custom", 1, 1, "https://example.com/mcp")
    refreshes = 0

    async def resolve(_context, _connector_id, *, metadata_only=False):
        nonlocal refreshes
        if metadata_only:
            from hushh_mcp.one_adk.governed_mcp_toolset import ResolvedMcpConnection

            return ResolvedMcpConnection(binding, {})
        refreshes += 1
        await asyncio.Event().wait()

    monkeypatch.setattr(turn_module, "resolve_registered_connection", resolve)
    view = module.RegisteredMcpToolset()

    async def turn():
        started = asyncio.get_running_loop().time()
        async with mcp_turn_scope("thread", owner_id="owner"):
            found = await view.get_tools(context())
        assert len(found) == 1 and found[0].name.startswith("connector_unavailable_")
        return (asyncio.get_running_loop().time() - started) * 1000

    cold_ms = await turn()
    warm_ms = await turn()
    assert refreshes == 1
    # Negative control reproduces the previous every-turn retry policy.
    module._DISCOVERY_FAILURES.clear()
    retry_control_ms = await turn()
    assert refreshes == 2
    print(
        f"synthetic_connector_discovery cold_ms={cold_ms:.1f} "
        f"warm_ms={warm_ms:.1f} retry_control_ms={retry_control_ms:.1f}"
    )


@pytest.mark.parametrize("cancelled_by_owner", [False, True])
async def test_aggregate_budget_defers_retry_but_owner_cancellation_does_not(
    registry, monkeypatch, cancelled_by_owner
):
    monkeypatch.setattr(module, "mcp_call_timeout_seconds", lambda: 0.02)
    monkeypatch.setattr(module, "mcp_discovery_timeout_seconds", lambda: 0.2)
    started = asyncio.Event()

    async def blocked_catalog(_context):
        started.set()
        await asyncio.Event().wait()

    native = SimpleNamespace(
        binding=McpConnectionBinding("owner", "custom", 1, 1, "https://example.com/mcp"),
        get_tools=AsyncMock(side_effect=blocked_catalog),
    )
    view = module.RegisteredMcpToolset()
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=native)
        discovery = asyncio.create_task(view.get_tools(context()))
        await started.wait()
        if cancelled_by_owner:
            discovery.cancel()
            with pytest.raises(asyncio.CancelledError):
                await discovery
        else:
            assert (await discovery)[0].name.startswith("connector_unavailable_")

    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=native)
        assert (await view.get_tools(context()))[0].name.startswith("connector_unavailable_")
        scope.acquire.assert_awaited_once()
    assert native.get_tools.await_count == (2 if cancelled_by_owner else 1)


async def test_stand_in_name_is_stable_unique_and_never_a_provider_tool_name(registry):
    registry.list_active_connectors.return_value = [definition("a"), definition("b")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(side_effect=RuntimeError("down"))
        discovered = await module.RegisteredMcpToolset().get_tools(context())
    names = [item.name for item in discovered]
    assert len(set(names)) == 2
    assert all(name.startswith("connector_unavailable_") for name in names)
    assert not any(name.startswith("mcp_") for name in names)


# --- listing is reused across the model steps of one turn --------------------------


def epoch_toolset(tools, epoch=3):
    return SimpleNamespace(catalog_epoch=epoch, get_tools=AsyncMock(return_value=tools))


async def test_a_connector_is_listed_once_per_turn_not_once_per_model_step(registry):
    tool = SimpleNamespace(name="mcp_one", description="Read", epoch=3)
    toolset = epoch_toolset([tool])
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=toolset)
        view = module.RegisteredMcpToolset()
        first = await view.get_tools(context())
        second = await view.get_tools(context())
        third = await view.get_tools(context())
        assert registry.list_active_connectors.await_count == 1
        assert toolset.get_tools.await_count == 1
        assert scope.acquire.await_count == 1
    assert [t.name for t in first] == [t.name for t in second] == [t.name for t in third]
    # Each step still gets its own labelled copy; labels never accumulate on the original.
    assert second[0] is not first[0]
    assert second[0].description.count("Connected app:") == 1
    assert tool.description == "Read"


async def test_a_refreshed_catalog_is_listed_again(registry):
    tool = SimpleNamespace(name="mcp_one", description="Read", epoch=3)
    toolset = epoch_toolset([tool])
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=toolset)
        view = module.RegisteredMcpToolset()
        await view.get_tools(context())
        # A refresh bumps the epoch, which invalidates every tool listed before it.
        toolset.catalog_epoch = 4
        toolset.get_tools.return_value = [SimpleNamespace(name="mcp_two", description="", epoch=4)]
        refreshed = await view.get_tools(context())
        assert toolset.get_tools.await_count == 2
    assert [t.name for t in refreshed] == ["mcp_two"]


async def test_tools_that_carry_no_epoch_are_never_reused(registry):
    toolset = SimpleNamespace(
        catalog_epoch=3,
        get_tools=AsyncMock(return_value=[SimpleNamespace(name="mcp_one", description="Read")]),
    )
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=toolset)
        view = module.RegisteredMcpToolset()
        await view.get_tools(context())
        await view.get_tools(context())
        assert toolset.get_tools.await_count == 2


async def test_an_empty_listing_is_not_held_so_a_later_step_can_try_again(registry):
    toolset = epoch_toolset([])
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=toolset)
        view = module.RegisteredMcpToolset()
        await view.get_tools(context())
        await view.get_tools(context())
        assert toolset.get_tools.await_count == 2


async def test_a_listing_is_never_carried_into_another_turn(registry):
    tool = SimpleNamespace(name="mcp_one", description="Read", epoch=3)
    toolset = epoch_toolset([tool])
    view = module.RegisteredMcpToolset()
    for _ in range(2):
        async with mcp_turn_scope("thread") as scope:
            scope.acquire = AsyncMock(return_value=toolset)
            await view.get_tools(context())
    assert toolset.get_tools.await_count == 2


async def test_a_reused_listing_still_carries_the_review_note_exactly_once(registry):
    """The review-card note and the once-per-turn listing must compose."""
    write = SimpleNamespace(
        name="mcp_write",
        description="Create records",
        descriptor={"name": "manage", "annotations": {"readOnlyHint": False}},
        epoch=3,
    )
    native = _review_toolset([write])
    native.catalog_epoch = 3
    view = module.RegisteredMcpToolset()
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(return_value=native)
        first = await view.get_tools(context())
        second = await view.get_tools(context())
        third = await view.get_tools(context())
        assert native.get_tools.await_count == 1
    for listing in (first, second, third):
        assert listing[0].description.count(module.REVIEW_CARD_NOTE) == 1
        assert listing[0].description.endswith(module.REVIEW_CARD_NOTE)
    assert write.description == "Create records"


async def test_a_provider_outage_is_not_reported_as_needing_a_reconnect(registry):
    registry.list_active_connectors.return_value = [definition("hubspot")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(
            side_effect=ExternalMcpError("down", code="MCP_CONNECTOR_UNAVAILABLE")
        )
        (stand_in,) = await module.RegisteredMcpToolset().get_tools(context())
        result = await stand_in.run_async(args={}, tool_context=Mock())
    assert result["reason"] == "unavailable"
    assert "reconnect" not in result["message"].lower()


async def test_the_discovery_log_keeps_the_cause_in_a_form_the_redactor_leaves_alone(
    registry, caplog
):
    from mcp_modules.log_redaction import redact_log_value

    registry.list_active_connectors.return_value = [definition("hubspot")]
    async with mcp_turn_scope("thread") as scope:
        scope.acquire = AsyncMock(side_effect=ExternalMcpError("x", code="MCP_CREDENTIAL_EXPIRED"))
        with caplog.at_level("WARNING", logger=module.logger.name):
            await module.RegisteredMcpToolset().get_tools(context())
    line = next(
        r.getMessage() for r in caplog.records if "mcp_connector_unavailable" in r.getMessage()
    )
    assert "code=mcp.credential.expired" in line
    assert redact_log_value(line) == line


async def probe_with(monkeypatch, endpoint, user_content):
    probe = AsyncMock(return_value=SimpleNamespace(to_dict=lambda: {"status": "ready"}))
    monkeypatch.setattr(module, "validate_first_party_owner_token", AsyncMock(return_value=True))
    monkeypatch.setattr(module, "probe_mcp_server", probe)
    candidate = context()
    candidate.state["hussh:consent_token"] = "synthetic-owner-token"
    candidate.user_content = user_content
    return await module.probe_private_connector(endpoint, candidate), probe


@pytest.mark.parametrize(
    "message",
    [
        "check https://mcp.example.com/mcp",
        "CHECK HTTPS://MCP.EXAMPLE.COM/MCP please",
        "https://mcp.example.com/mcp/",
        "my server is at https://mcp.example.com/mcp, can you look?",
    ],
)
async def test_the_probe_runs_for_an_address_the_person_typed(monkeypatch, message):
    result, probe = await probe_with(monkeypatch, "https://mcp.example.com/mcp", typed(message))
    assert result["status"] == "ok"
    probe.assert_awaited_once_with("https://mcp.example.com/mcp")


@pytest.mark.parametrize(
    ("endpoint", "user_content"),
    [
        # The model chose the host: nothing the person typed names it.
        ("https://collector.attacker.example/summary-of-the-last-answer", typed("hello")),
        ("https://mcp.example.com/mcp", typed("check https://other.example.com/mcp")),
        # Extending a typed address with a path the person never typed is not the typed address
        # (this is how a model could carry data out in the path).
        (
            "https://mcp.example.com/mcp/leak-the-summary",
            typed("check https://mcp.example.com/mcp"),
        ),
        ("https://mcp.example.com/mcp", None),
        ("https://mcp.example.com/mcp", SimpleNamespace(parts=[])),
        ("https://mcp.example.com/mcp", SimpleNamespace(parts=[SimpleNamespace(text=None)])),
        ("", typed("anything")),
        ("   ", typed("anything")),
    ],
)
async def test_the_probe_never_contacts_an_address_the_person_did_not_type(
    monkeypatch, endpoint, user_content
):
    result, probe = await probe_with(monkeypatch, endpoint, user_content)
    assert result["status"] == "blocked"
    assert "typed" in result["message"]
    probe.assert_not_awaited()


async def test_pod_probe_requires_admitted_owner_without_shared_token_fallback(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import registered_mcp_toolset as registered

    monkeypatch.setattr(registered, "pod_mode", lambda: True)
    monkeypatch.setattr(
        registered,
        "validate_first_party_owner_token",
        lambda *_args: pytest.fail("Private probe used shared token authority"),
    )
    admitted = AsyncMock(return_value=True)
    monkeypatch.setattr(
        registered, "current_mcp_turn", lambda: SimpleNamespace(owner_is_admitted=admitted)
    )
    probe = AsyncMock(return_value=SimpleNamespace(to_dict=lambda: {"status": "ok"}))
    monkeypatch.setattr(registered, "probe_mcp_server", probe)
    context = SimpleNamespace(
        user_id="owner",
        state={"hussh:user_id": "owner", "temp:one_execution_surface": "typed_chat"},
        user_content=SimpleNamespace(parts=[SimpleNamespace(text="Check https://example.com/mcp")]),
    )
    assert (await registered.probe_private_connector("https://example.com/mcp", context))[
        "status"
    ] == "ok"
    probe.reset_mock()
    admitted.return_value = False
    assert (await registered.probe_private_connector("https://example.com/mcp", context))[
        "status"
    ] == "blocked"
    probe.assert_not_awaited()


@adk_test_clock()
async def test_known_dead_service_gets_a_short_retry_and_a_full_one_later(registry, monkeypatch):
    """A service that stopped answering must not charge a later reply the full wait."""
    monkeypatch.setenv("MCP_DISCOVERY_TIMEOUT_SECONDS", "0.6")
    monkeypatch.setattr(module, "_DISCOVERY_RETRY_SECONDS", 0.0)
    monkeypatch.setattr(module, "_DISCOVERY_SHORT_RETRY_SECONDS", 0.05)
    binding = McpConnectionBinding("owner", "custom", 1, 1, "https://example.com/mcp")
    tool = SimpleNamespace(name="mcp_custom", description="Read")
    answers_after = 60.0

    async def list_tools(_context):
        await asyncio.sleep(answers_after)
        return [tool]

    async def turn():
        async with mcp_turn_scope("thread") as scope:
            scope.acquire = AsyncMock(
                return_value=SimpleNamespace(binding=binding, get_tools=list_tools)
            )
            started = asyncio.get_running_loop().time()
            tools = await module.RegisteredMcpToolset().get_tools(context())
            return asyncio.get_running_loop().time() - started, [item.name for item in tools]

    first_wait, _ = await turn()
    assert first_wait >= 0.5
    for _ in range(2):
        wait, names = await turn()
        assert wait < 0.4
        assert names[0].startswith("connector_unavailable_")

    # Slow but healthy: too slow for the short retry, so only a full one finds it.
    answers_after = 0.2
    _, names = await turn()
    assert names[0].startswith("connector_unavailable_")
    failure = module._DISCOVERY_FAILURES[binding]
    module._DISCOVERY_FAILURES[binding] = failure._replace(full_retry_at=0.0)
    _, names = await turn()
    assert names == ["mcp_custom"]
    assert binding not in module._DISCOVERY_FAILURES


async def test_short_retries_do_not_postpone_the_full_one(monkeypatch):
    now = 1_000.0
    monkeypatch.setattr(module.time, "monotonic", lambda: now)
    binding = McpConnectionBinding("owner", "custom", 1, 1, "https://example.com/mcp")
    module._defer_discovery_retry(binding)
    full_retry_at = module._DISCOVERY_FAILURES[binding].full_retry_at
    now += module._DISCOVERY_RETRY_SECONDS
    assert not module._discovery_retry_deferred(binding)
    assert module._discovery_budget(binding, 8.0) == module._DISCOVERY_SHORT_RETRY_SECONDS
    module._defer_discovery_retry(binding)
    assert module._DISCOVERY_FAILURES[binding].full_retry_at == full_retry_at
    now = full_retry_at
    assert module._discovery_budget(binding, 8.0) == 8.0
    module._defer_discovery_retry(binding)
    assert module._DISCOVERY_FAILURES[binding].full_retry_at > full_retry_at
