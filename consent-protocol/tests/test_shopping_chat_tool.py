from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import shopping_tool


@pytest.mark.parametrize("surface,principal", [("voice", "alice"), ("typed_chat", "bob")])
async def test_foreign_or_wrong_surface_cannot_read(monkeypatch, surface, principal):
    lookup = AsyncMock()
    monkeypatch.setattr(shopping_tool, "read_comparison", lookup)
    ctx = SimpleNamespace(
        user_id=principal, state={"hussh:user_id": "alice", "temp:one_execution_surface": surface}
    )
    result = await shopping_tool.compare_hd600_offers(ctx)
    assert result["status"] in {"unlock_required", "unavailable"}
    lookup.assert_not_awaited()


@pytest.mark.parametrize("authorized", [False, True])
async def test_authority_and_fixed_public_lookup(monkeypatch, authorized):
    validate = AsyncMock(return_value=authorized)
    read = AsyncMock(return_value={"listings": [], "cardOffers": [], "checkedAt": "test-time"})
    monkeypatch.setattr(shopping_tool, "validate_first_party_owner_token", validate)
    monkeypatch.setattr(shopping_tool, "read_comparison", read)
    monkeypatch.setattr(shopping_tool, "resolve_request_secret", lambda _: "test-credential")
    ctx = SimpleNamespace(
        user_id="alice",
        state={"hussh:user_id": "alice", "temp:one_execution_surface": "typed_chat"},
    )
    result = await shopping_tool.compare_hd600_offers(ctx)
    validate.assert_awaited_once_with("alice", "test-credential")
    if authorized:
        read.assert_awaited_once_with()
        assert result["status"] == "checked" and result["detailPath"] == "/one/shopping"
    else:
        read.assert_not_awaited()
        assert result == {"status": "unlock_required"}


def test_typed_chat_registers_comparison_in_browser_skill(monkeypatch):
    from google.genai import types

    from hushh_mcp.one_adk import agent_tree, tool_scoping

    monkeypatch.setattr(agent_tree, "pod_mode", lambda: False)
    roster = agent_tree._one_roster_tools(specialist_model="test-model", allow_planning_review=True)
    assert shopping_tool.compare_hd600_offers in roster
    name = shopping_tool.compare_hd600_offers.__name__
    tool = types.FunctionDeclaration(name=name)
    assert tool_scoping.scope_declarations([tool], []) == []
    load_skill = types.FunctionCall(
        name="load_skill", args={"skill_name": "browser-and-blind-broker"}
    )
    history = [types.Content(role="model", parts=[types.Part(function_call=load_skill)])]
    assert tool_scoping.scope_declarations(
        [tool], tool_scoping.active_tool_families({}, history)
    ) == [tool]


async def test_disabling_shopping_blocks_an_existing_chat_before_owner_or_retailer_reads(
    monkeypatch,
):
    validate = AsyncMock()
    read = AsyncMock()
    monkeypatch.setenv("SHOPPING_COMPARISON_ENABLED", "0")
    monkeypatch.setattr(shopping_tool, "validate_first_party_owner_token", validate)
    monkeypatch.setattr(shopping_tool, "read_comparison", read)
    ctx = SimpleNamespace(
        user_id="alice",
        state={
            "hussh:user_id": "alice",
            "temp:one_execution_surface": "typed_chat",
        },
    )
    assert await shopping_tool.compare_hd600_offers(ctx) == {"status": "unavailable"}
    validate.assert_not_awaited()
    read.assert_not_awaited()


@pytest.mark.parametrize(
    ("author", "partial", "tool", "status", "sku", "shown"),
    [
        ("one", False, "compare_hd600_offers", "checked", "615104340459", True),
        ("one", False, "compare_hd600_offers", "unlock_required", "615104340459", False),
        ("one", False, "compare_hd600_offers", "checked", "other", False),
        ("one", False, "other", "checked", "615104340459", False),
        ("one", True, "compare_hd600_offers", "checked", "615104340459", False),
        ("other", False, "compare_hd600_offers", "checked", "615104340459", False),
    ],
)
def test_chat_controls_follow_the_completed_tool_in_stream_and_history(
    author, partial, tool, status, sku, shown
):
    import json

    from google.adk.events import Event
    from google.genai import types

    from hushh_mcp.one_adk.history_projection import project_conversation_history
    from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output

    def event(key, actor, role, part, **kwargs):
        return Event(
            id=key,
            invocation_id="t1",
            author=actor,
            content=types.Content(role=role, parts=[part]),
            **kwargs,
        )

    asked = event("ask", "user", "user", types.Part(text="Compare these headphones"))
    result = event(
        "result",
        author,
        "user",
        types.Part.from_function_response(
            name=tool,
            response={"upc": sku, "status": status, "internal": "hidden-value"},
        ),
        partial=partial,
    )
    reply = event("reply", "one", "model", types.Part(text="Here are the results."))
    frame = encode_native_chat_output(result)
    assert b"hidden-value" not in frame
    if shown:
        data = json.loads(
            next(line[6:] for line in frame.splitlines() if line.startswith(b"data: "))
        )
        assert data["content"]["parts"] == [
            {"functionResponse": {"name": tool, "response": {"status": "checked"}}}
        ]
    else:
        assert b"compare_hd600_offers" not in frame
    history = project_conversation_history(
        [asked, result, reply],
        "conversation",
        50,
        project_event=lambda e: ("".join(p.text or "" for p in e.content.parts), None),
    )
    answer = next(m for m in history["messages"] if m["role"] == "assistant")
    assert bool((answer.get("metadata") or {}).get("shoppingChecked")) is shown
