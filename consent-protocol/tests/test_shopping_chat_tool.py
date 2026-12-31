"""Private retail reads require an active owner Pod session and use the shared A2UI presenter."""

from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock

import pytest
from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types

from hushh_mcp.one_adk import agent_tree, shopping_tool, tool_scoping
from hushh_mcp.one_adk.external_read_boundary import (
    after_external_read_tool,
    before_external_read_tool,
)
from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
from hushh_mcp.one_adk.morphy_a2ui_toolset import (
    build_morphy_a2ui_presenter_tool,
    native_a2ui_history_descriptors,
    send_a2ui_json_to_client,
)
from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output
from hushh_mcp.one_adk.pod_chat_tools import PodChatSessionAccess, pod_chat_session_scope
from hushh_mcp.services.shopping import availability


def _context(user="owner", surface="typed_chat"):
    return SimpleNamespace(
        user_id=user,
        invocation_id="turn",
        agent_name="one",
        state={
            "hussh:user_id": user,
            "hussh:consent_token": "test-session",
            "temp:one_execution_surface": surface,
            "temp:one_native_visual_chat": True,
        },
    )


def _result_event(name, value):
    return Event(
        id=name,
        invocation_id="turn",
        author="one",
        content=types.Content(
            role="user", parts=[types.Part.from_function_response(name=name, response=value)]
        ),
    )


@pytest.mark.parametrize(
    ("pod", "enabled", "surface", "principal"),
    [
        (False, True, "typed_chat", "owner"),
        (True, False, "typed_chat", "owner"),
        (True, True, "voice", "owner"),
        (True, True, "typed_chat", "other"),
    ],
)
async def test_ineligible_context_never_contacts_a_retailer(
    monkeypatch, pod, enabled, surface, principal
):
    monkeypatch.setattr(availability, "personal_sandbox_workspace_runtime", lambda: pod)
    monkeypatch.setattr(availability, "shopping_comparison_enabled", lambda: enabled)
    read = AsyncMock()
    monkeypatch.setattr(shopping_tool, "search_offers", read)
    access = PodChatSessionAccess("owner", None, AsyncMock())
    with pod_chat_session_scope(access):
        result = await shopping_tool.search_product_offers(
            "kettle", "kitchen", _context(principal, surface)
        )
    assert result["status"] in {"blocked", "unavailable"}
    read.assert_not_awaited()


@pytest.mark.parametrize("when", ["before", "during"])
async def test_expired_pod_session_withholds_prices(monkeypatch, when):
    monkeypatch.setattr(availability, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(availability, "shopping_comparison_enabled", lambda: True)
    read = AsyncMock(return_value={"status": "no_match"})
    monkeypatch.setattr(shopping_tool, "search_offers", read)
    checks = [PermissionError()] if when == "before" else [None, PermissionError()]
    with pod_chat_session_scope(PodChatSessionAccess("owner", None, AsyncMock(side_effect=checks))):
        result = await shopping_tool.search_product_offers("kettle", "kitchen", _context())
    assert result["status"] == "blocked" and "surface" not in result
    assert read.await_count == (0 if when == "before" else 1)


async def test_rebound_session_never_discloses_previous_read(monkeypatch):
    monkeypatch.setattr(availability, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(availability, "shopping_comparison_enabled", lambda: True)
    checks = [
        (PodChatSessionAccess(owner, None, AsyncMock()), None) for owner in ["owner", "other"]
    ]
    monkeypatch.setattr(shopping_tool, "_require_session_access", AsyncMock(side_effect=checks))
    monkeypatch.setattr(shopping_tool, "search_offers", AsyncMock(return_value={"status": "found"}))
    result = await shopping_tool.search_product_offers("kettle", "kitchen", _context())
    assert result == {"status": "blocked", "code": "POD_CHAT_OWNER_MISMATCH"}


@pytest.mark.parametrize("bps", [None, 200])
async def test_price_card_uses_native_stream_and_encrypted_history(monkeypatch, bps):
    monkeypatch.setattr(availability, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(availability, "shopping_comparison_enabled", lambda: True)
    read = AsyncMock(
        return_value={
            "status": "found",
            "source": "catalog.example",
            "checkedAt": "2026-12-30T12:30:00Z",
            "offers": [
                {
                    "product": "Kettle",
                    "variant": "Black",
                    "cents": 8995,
                    "url": "https://catalog.example/products/kettle",
                }
            ],
            "partial": False,
        }
    )
    monkeypatch.setattr(shopping_tool, "search_offers", read)
    ctx = _context()
    tool = shopping_tool.ShoppingCatalogTool()
    args = {
        "product": "kettle",
        "catalog": "kitchen",
        "budget_cents": 10000,
        "reward_basis_points": bps,
    }
    assert before_external_read_tool(tool, args, ctx) is None
    with pod_chat_session_scope(PodChatSessionAccess("owner", None, AsyncMock())):
        result = await shopping_tool.search_product_offers(**args, tool_context=ctx)
    read.assert_awaited_once_with("kettle", "kitchen", 10000, owner_id="owner", can_dispatch=ANY)

    after_external_read_tool(tool, args, ctx, result)
    assert before_external_read_tool(tool, args, ctx)["resultsReady"] is True
    assert before_external_read_tool(build_morphy_a2ui_presenter_tool(), {}, ctx) is None
    receipt = send_a2ui_json_to_client(ctx, a2ui_json=result["surface"])
    assert receipt["status"] == "card_offered"
    raw = _result_event(tool.name, result)
    presented = _result_event("send_a2ui_json_to_client", receipt)
    assert b"$89.95" not in encode_native_chat_output(raw)
    assert b"$89.95" in encode_native_chat_output(presented)
    session = Session(id="chat", app_name="hussh_one", user_id="owner", events=[raw, presented])
    history = durable_external_read_projection(session)
    raw_part, shown_part = [event.content.parts[0] for event in history.events]
    assert raw_part.function_response.response["content_redacted"]
    assert "offers" not in raw_part.function_response.response
    [card] = native_a2ui_history_descriptors(shown_part)
    assert card["activityType"] == "one.a2ui_surface.v1"
    _, table = card["content"]["message"]["createSurface"]["components"]
    expected = ["Kettle", "Black", "$89.95"]
    if bps is not None:
        expected.extend(["$1.80", "$88.15"])
    assert table["rows"] == [expected]
    assert result["offers"][0]["url"] == "https://catalog.example/products/kettle"


@pytest.mark.parametrize(
    ("on_pod", "workspace", "typed", "offered"),
    [
        (True, True, True, True),
        (True, True, False, False),
        (True, False, True, False),
        (False, False, True, False),
    ],
)
def test_catalog_tool_is_disclosed_only_by_private_chat_skill(
    monkeypatch, on_pod, workspace, typed, offered
):
    monkeypatch.setattr(availability, "personal_sandbox_workspace_runtime", lambda: workspace)

    monkeypatch.setattr(agent_tree, "pod_mode", lambda: on_pod)
    monkeypatch.setattr(availability, "shopping_comparison_enabled", lambda: True)
    roster = agent_tree._one_roster_tools(
        specialist_model="test-model", allow_planning_review=typed
    )
    tools = [tool for tool in roster if isinstance(tool, shopping_tool.ShoppingCatalogTool)]
    assert bool(tools) is offered
    if offered:
        declaration = tools[0]._get_declaration()
        assert declaration is not None
        assert all(c["id"] in declaration.description for c in shopping_tool.catalog_options())
        assert tool_scoping.scope_declarations([declaration], []) == []
        call = types.FunctionCall(
            name="load_skill", args={"skill_name": "browser-and-blind-broker"}
        )
        history = [types.Content(role="model", parts=[types.Part(function_call=call)])]
        assert tool_scoping.scope_declarations(
            [declaration], tool_scoping.active_tool_families({}, history)
        ) == [declaration]


async def test_revoked_chat_access_stops_before_variant_pages(monkeypatch):
    from hushh_mcp.services.shopping import search
    from hushh_mcp.services.shopping.quote_cache import QuoteCache

    monkeypatch.setattr(shopping_tool, "owner_shopping_available", lambda: True)
    monkeypatch.setattr(search, "quote_cache", QuoteCache())
    urls = []

    async def document(client, url):
        urls.append(url)
        if url.endswith("/cart.js"):
            return {"currency": "USD"}
        return {"resources": {"results": {"products": [{"handle": "kettle"}]}}}

    monkeypatch.setattr(search, "_json", document)
    access = AsyncMock(side_effect=[None, None, PermissionError(), PermissionError()])
    with pod_chat_session_scope(PodChatSessionAccess("owner", None, access)):
        reply = await shopping_tool.search_product_offers("kettle", "kitchen", _context())
    assert reply["status"] == "blocked" and "surface" not in reply
    assert len(urls) == 2 and all("/products/" not in url for url in urls)
