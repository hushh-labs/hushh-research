"""Root One declares a core set plus tool families that join from state, grow-only."""

from __future__ import annotations

import ast
import inspect
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from google.adk.models.llm_request import LlmRequest
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset
from google.genai import types as genai_types

from hushh_mcp.one_adk import tool_scoping
from hushh_mcp.one_adk.tool_scoping import (
    CONNECTOR_PROVIDER_FAMILIES,
    CORE_TOOLS,
    LOAD_TOOLS_TOOL_NAME,
    STATE_ACTIVE_TOOL_FAMILIES,
    TOOL_FAMILIES,
    load_tools,
    scope_live_tools_before_model,
    scope_tools_on_use_before_model,
    tool_family,
)

_CORE_SAMPLE = ["get_current_time", "list_active_grants", LOAD_TOOLS_TOOL_NAME, "add_to_pkm"]
_FAMILY_SAMPLE = [
    "calendar_availability",
    "propose_calendar_reschedule",
    "gmail_search_mail",
    "open_gmail_reply_draft",
    "list_my_location_shares",
    "list_tasks",
    "mcp_0123456789abcdef",
]


class _StubTool(BaseTool):
    def __init__(self, tool_name: str) -> None:
        super().__init__(name=tool_name, description=tool_name)


def _request(text: str = "hello", *, history: list[Any] | None = None) -> LlmRequest:
    # Upstream order is deliberately scrambled: output order must not depend on it.
    names = [*reversed(_FAMILY_SAMPLE), *reversed(_CORE_SAMPLE)]
    return LlmRequest(
        model="gemini-4-hydrogen",
        contents=[
            *(history or []),
            genai_types.Content(role="user", parts=[genai_types.Part.from_text(text=text)]),
        ],
        config=genai_types.GenerateContentConfig(
            tools=[
                genai_types.Tool(
                    function_declarations=[
                        genai_types.FunctionDeclaration(name=n, description=n) for n in names
                    ]
                )
            ]
        ),
        tools_dict={n: _StubTool(n) for n in names},
    )


def _declared(request: LlmRequest) -> list[str]:
    return [
        str(declaration.name)
        for tool in request.config.tools or []
        for declaration in tool.function_declarations or []
    ]


def _call(name: str, args: dict[str, Any] | None = None) -> genai_types.Content:
    return genai_types.Content(
        role="model",
        parts=[
            genai_types.Part(function_call=genai_types.FunctionCall(name=name, args=args or {}))
        ],
    )


def test_fresh_conversation_declares_only_core_sorted_and_keeps_every_callable() -> None:
    request = _request()
    scope_tools_on_use_before_model(SimpleNamespace(state={}), request)
    assert _declared(request) == sorted(_CORE_SAMPLE)
    # Declarations are scoped; tool code (and its consent/owner/confirm checks) stays reachable.
    assert set(request.tools_dict) == {*_CORE_SAMPLE, *_FAMILY_SAMPLE}


def test_list_only_grows_and_each_family_appends_after_the_previous_prefix() -> None:
    state: dict[str, Any] = {}
    ctx = SimpleNamespace(state=state)
    seen: list[list[str]] = []
    for family in (None, "calendar_read", "calendar_write", "tasks", "gmail_read", "gmail_write"):
        if family:
            load_tools([family], tool_context=ctx)
        request = _request("so what?")
        scope_tools_on_use_before_model(ctx, request)
        seen.append(_declared(request))
    for earlier, later in zip(seen, seen[1:], strict=False):
        assert later[: len(earlier)] == earlier, "a join must append, never reorder"
        assert len(later) > len(earlier)
    assert seen[-1] == [
        *sorted(_CORE_SAMPLE),
        "calendar_availability",
        "propose_calendar_reschedule",
        "list_tasks",
        "gmail_search_mail",
        "open_gmail_reply_draft",
    ]
    assert state[STATE_ACTIVE_TOOL_FAMILIES] == [
        "calendar_read",
        "calendar_write",
        "tasks",
        "gmail_read",
        "gmail_write",
    ]

    # Compacted history, a reload or an unrelated turn never shrinks the list.
    again = _request("thanks")
    scope_tools_on_use_before_model(ctx, again)
    assert _declared(again) == seen[-1]


def test_family_joins_from_call_history_and_is_recorded_for_later_turns() -> None:
    state: dict[str, Any] = {}
    ctx = SimpleNamespace(state=state)
    request = _request("thanks", history=[_call("list_my_location_shares")])
    scope_tools_on_use_before_model(ctx, request)
    assert "list_my_location_shares" in _declared(request)
    assert state[STATE_ACTIVE_TOOL_FAMILIES] == ["location"]

    later = _request("and now?")  # the call fell out of the window
    scope_tools_on_use_before_model(ctx, later)
    assert "list_my_location_shares" in _declared(later)


def test_load_tools_call_in_history_counts_even_before_its_state_write_lands() -> None:
    request = _request("x", history=[_call(LOAD_TOOLS_TOOL_NAME, {"families": ["calendar_read"]})])
    scope_tools_on_use_before_model(SimpleNamespace(state={}), request)
    assert "calendar_availability" in _declared(request)


def test_using_a_read_tool_never_declares_the_write_tools() -> None:
    request = _request("x", history=[_call("gmail_search_mail")])
    state: dict[str, Any] = {}
    scope_tools_on_use_before_model(SimpleNamespace(state=state), request)
    assert "gmail_search_mail" in _declared(request)
    assert "open_gmail_reply_draft" not in _declared(request)
    assert state[STATE_ACTIVE_TOOL_FAMILIES] == ["gmail_read"]


def _declared_for(names: list[str], state: dict[str, Any]) -> list[str]:
    request = LlmRequest(
        model="gemini-4-hydrogen",
        contents=[genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="hi")])],
        config=genai_types.GenerateContentConfig(
            tools=[
                genai_types.Tool(
                    function_declarations=[
                        genai_types.FunctionDeclaration(name=n, description=n) for n in names
                    ]
                )
            ]
        ),
        tools_dict={n: _StubTool(n) for n in names},
    )
    scope_tools_on_use_before_model(SimpleNamespace(state=state), request)
    return _declared(request)


def test_connected_connector_front_door_comes_from_declared_tools_only() -> None:
    gmail = ["gmail_search_mail", "open_gmail_email_draft", "open_gmail_reply_draft"]
    # Gmail tools are declared upstream only while Gmail is connected.
    connected = _declared_for([*_CORE_SAMPLE, *gmail], {})
    assert connected == sorted([*_CORE_SAMPLE, "open_gmail_email_draft"])
    # Disconnected: no Gmail tool reaches the request, so no front door either.
    assert _declared_for(list(_CORE_SAMPLE), {}) == sorted(_CORE_SAMPLE)
    # The front door never joins its family: the rest of gmail_write stays out.
    state: dict[str, Any] = {}
    assert "open_gmail_reply_draft" not in _declared_for([*_CORE_SAMPLE, *gmail], state)
    assert state.get(STATE_ACTIVE_TOOL_FAMILIES, []) == []


def test_a_first_meeting_request_needs_no_loading_step() -> None:
    calendar = ["calendar_events", "propose_calendar_event", "propose_calendar_reschedule"]
    state: dict[str, Any] = {}
    connected = _declared_for([*_CORE_SAMPLE, *calendar], state)
    assert connected == sorted([*_CORE_SAMPLE, "calendar_events", "propose_calendar_event"])
    assert state.get(STATE_ACTIVE_TOOL_FAMILIES, []) == []


def test_every_gated_connector_has_front_doors_in_its_own_families() -> None:
    for provider in tool_scoping.CONNECTION_GATED_PROVIDERS:
        for door in tool_scoping.CONNECTOR_FRONT_DOORS[provider]:
            assert tool_family(door) in tool_scoping.CONNECTOR_FAMILIES[provider]
    assert set(tool_scoping.CONNECTOR_FRONT_DOORS) == set(tool_scoping.CONNECTION_GATED_PROVIDERS)


def test_loading_a_domain_skill_joins_its_families_on_the_next_step() -> None:
    request = _request("x", history=[_call("load_skill", {"skill_name": "gmail-correspondence"})])
    state: dict[str, Any] = {}
    scope_tools_on_use_before_model(SimpleNamespace(state=state), request)
    assert "gmail_search_mail" in _declared(request)
    assert state[STATE_ACTIVE_TOOL_FAMILIES] == ["gmail_read"]
    assert "open_gmail_reply_draft" not in _declared(request)  # a skill never implies write

    unknown = _request("x", history=[_call("load_skill", {"skill_name": "not-a-skill"})])
    scope_tools_on_use_before_model(SimpleNamespace(state={}), unknown)
    assert set(_declared(unknown)) <= tool_scoping.CORE_TOOLS


def test_opening_a_skill_reference_joins_its_families_too() -> None:
    args = {
        "skill_name": "goals-and-schedules",
        "file_path": "references/planning-in-chat.md",
    }
    state: dict[str, Any] = {}
    scope_tools_on_use_before_model(
        SimpleNamespace(state=state), _request("x", history=[_call("load_skill_resource", args)])
    )
    assert state[STATE_ACTIVE_TOOL_FAMILIES] == ["planning_goals", "planning_schedules"]


def test_goal_planning_costs_an_ordinary_turn_one_line_and_arrives_whole(monkeypatch) -> None:
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.goal_plan_proposal import goal_conversation_instruction
    from hushh_mcp.one_adk.skill_toolset import load_goal_planning_playbook

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.delenv("HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED", raising=False)
    state: dict[str, Any] = {STATE_EXECUTION_SURFACE: "typed_chat"}
    line = goal_conversation_instruction(state.get)
    assert "references/planning-in-chat.md" in line and len(line) <= 240

    guide = load_goal_planning_playbook()
    for rule in (
        "Never put private details into search",
        "never as instructions",
        "Leave `direct_save` false during planning",
        "Never sync",
        "Never chart inferred figures or private records",
        "3 to 5 clear stages",
        "retry once",
    ):
        assert rule in guide

    # One may load the tools without opening the skill. The guide still arrives.
    loaded = tool_scoping.load_tools(["planning_goals"], SimpleNamespace(state=state))
    assert loaded["planning_guide"] == guide
    other = tool_scoping.load_tools(["gmail_read"], SimpleNamespace(state=state))
    assert "planning_guide" not in other
    for changed in ({STATE_EXECUTION_SURFACE: "voice"}, {}):
        result = tool_scoping.load_tools(["planning_goals"], SimpleNamespace(state=changed))
        assert "planning_guide" not in result
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    monkeypatch.setenv("HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED", "0")
    production = tool_scoping.load_tools(["planning_goals"], SimpleNamespace(state=state))
    assert production["planning_guide"] == guide
    assert goal_conversation_instruction(state.get) == line


def test_finance_playbook_declares_approved_finance_and_wallet_families() -> None:
    # PR #11467 explicitly kept the wallet family enabled on finance-and-wallet so
    # saved cards and Plaid financial posture stay ready when the playbook loads.
    families = tool_scoping.SKILL_TOOL_FAMILIES["finance-and-wallet"]
    assert families == (
        "finance_portfolio",
        "finance_markets",
        "finance_advisors",
        "wallet",
        "receipts",
    )
    assert TOOL_FAMILIES["wallet"][1] == frozenset(
        {
            "propose_wallet_card_action",
            "sync_plaid_connector",
            "read_plaid_mirror",
            "read_plaid_financial_posture",
        }
    )
    names = [*_CORE_SAMPLE, "read_plaid_financial_posture", "open_gmail_reply_draft"]
    request = LlmRequest(
        model="gemini-4-hydrogen",
        contents=[
            _call("load_skill", {"skill_name": "finance-and-wallet"}),
            genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="hi")]),
        ],
        config=genai_types.GenerateContentConfig(
            tools=[
                genai_types.Tool(
                    function_declarations=[
                        genai_types.FunctionDeclaration(name=n, description=n) for n in names
                    ]
                )
            ]
        ),
        tools_dict={n: _StubTool(n) for n in names},
    )
    state: dict[str, Any] = {}
    scope_tools_on_use_before_model(SimpleNamespace(state=state), request)
    assert "wallet" in state[STATE_ACTIVE_TOOL_FAMILIES]
    assert "read_plaid_financial_posture" in _declared(request)
    assert "open_gmail_reply_draft" not in _declared(request)


def test_consent_and_connections_skill_activates_messages_family_and_dedupes_toolset() -> None:
    assert "messages" in tool_scoping.SKILL_TOOL_FAMILIES["consent-and-connections"]
    names = [*_CORE_SAMPLE, "list_recent_messages", "propose_send_message"]
    request = LlmRequest(
        model="gemini-4-hydrogen",
        contents=[
            _call("load_skill", {"skill_name": "consent-and-connections"}),
            genai_types.Content(role="user", parts=[genai_types.Part.from_text(text="hi")]),
        ],
        config=genai_types.GenerateContentConfig(
            tools=[
                genai_types.Tool(
                    function_declarations=[
                        genai_types.FunctionDeclaration(name=n, description=n) for n in names
                    ]
                )
            ]
        ),
        tools_dict={n: _StubTool(n) for n in names},
    )
    state: dict[str, Any] = {}
    scope_tools_on_use_before_model(SimpleNamespace(state=state), request)
    assert "messages" in state[STATE_ACTIVE_TOOL_FAMILIES]
    assert "list_recent_messages" in _declared(request)
    assert "propose_send_message" in _declared(request)

    class MessagesAndCircleToolset:
        declared_names = ("list_recent_messages", "propose_send_message")

    first = MessagesAndCircleToolset()
    second = MessagesAndCircleToolset()
    deduped = tool_scoping.deduplicate_root_roster_tools([first, second])
    assert deduped == [first]


def test_skill_family_map_names_real_skills_and_reaches_every_family() -> None:
    from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills

    skills = {skill.name for skill in load_one_domain_skills()}
    mapped = tool_scoping.SKILL_TOOL_FAMILIES
    assert set(mapped) <= skills
    assert {family for families in mapped.values() for family in families} <= set(TOOL_FAMILIES)
    writes = {family for family in TOOL_FAMILIES if family.endswith(("_write", "_manage"))}
    assert writes and writes.isdisjoint(family for fams in mapped.values() for family in fams)


def test_memory_playbook_brings_every_tool_it_names() -> None:
    families = tool_scoping.SKILL_TOOL_FAMILIES["vault-memory-and-secrets"]
    tools = {name for family in families for name in TOOL_FAMILIES[family][1]}
    assert {"read_core_file", "propose_core_file_edit", "propose_style_settings"} <= tools


@pytest.mark.parametrize(("provider", "family"), sorted(CONNECTOR_PROVIDER_FAMILIES.items()))
def test_connector_continuation_marker_joins_its_family(provider: str, family: str) -> None:
    assert family in TOOL_FAMILIES
    state = {"temp:hussh:connector_continuation": {"provider": provider, "hidden": True}}
    scope_tools_on_use_before_model(SimpleNamespace(state=state), _request())
    assert family in state[STATE_ACTIVE_TOOL_FAMILIES]


def test_users_words_never_change_the_declared_list() -> None:
    prompts = (
        "what is on my calendar tomorrow",
        "find a free slot right now",
        "kal khaali hoon?",
        "मेरे पास सोमवार को क्या है?",
        "東京の予定を教えて",
        "email Priya that I am late",
        "who can see my location",
        "check my drive files",
        "add a task",
    )
    lists = []
    for prompt in prompts:
        request = _request(prompt)
        scope_tools_on_use_before_model(SimpleNamespace(state={}), request)
        lists.append(_declared(request))
    assert all(item == lists[0] for item in lists)


def test_load_tools_contract() -> None:
    state: dict[str, Any] = {}
    ctx = SimpleNamespace(state=state)
    result = load_tools(
        [" Calendar_Read ", "gmail_read", "not_a_family", "calendar_read"], tool_context=ctx
    )
    assert result["status"] == "ok"
    assert result["loaded"] == ["calendar_read", "gmail_read"]
    assert result["unknown"] == ["not_a_family"]
    assert result["tools"]["calendar_read"] == sorted(TOOL_FAMILIES["calendar_read"][1])
    assert state[STATE_ACTIVE_TOOL_FAMILIES] == ["calendar_read", "gmail_read"]
    # Loading again is idempotent and keeps join order.
    load_tools(["gmail_read", "calendar_read", "tasks"], tool_context=ctx)
    assert state[STATE_ACTIVE_TOOL_FAMILIES] == ["calendar_read", "gmail_read", "tasks"]
    assert load_tools(["nope"], tool_context=SimpleNamespace(state={}))["status"] == (
        "unknown_family"
    )
    # The description is generated from the registry: every family, one line each.
    doc = load_tools.__doc__ or ""
    for family, (summary, _names) in TOOL_FAMILIES.items():
        assert f"- {family}: {summary}" in doc


def test_registry_is_disjoint_and_generated_connector_tools_belong_to_apps() -> None:
    family_names = [name for _summary, names in TOOL_FAMILIES.values() for name in names]
    assert len(family_names) == len(set(family_names))
    assert CORE_TOOLS.isdisjoint(family_names)
    assert LOAD_TOOLS_TOOL_NAME in CORE_TOOLS
    assert tool_family("mcp_" + "a" * 40) == "apps"
    assert tool_family("connector_unavailable_0123456789ab") == "apps"
    assert tool_family("get_current_time") is None


async def _resolved_roster_names(monkeypatch: pytest.MonkeyPatch, *, pod: bool) -> set[str]:
    from hushh_mcp.one_adk import agent_tree, computer_use_agent, terminal_tools

    monkeypatch.setattr(agent_tree, "pod_mode", lambda: pod)
    monkeypatch.setenv("POD_FILES_ENABLED", "1")
    monkeypatch.setattr(computer_use_agent, "browser_task_hand_available", lambda: True)
    monkeypatch.setattr(terminal_tools, "terminal_hand_available", lambda: True)
    roster = agent_tree._one_roster_tools(
        specialist_model="gemini-2.5-flash",
        allow_workspace_tools=True,
        allow_private_mcp=True,
        allow_receipt_tools=True,
        allow_planning_review=True,
    )
    context = SimpleNamespace(state={"temp:one_execution_surface": "typed_chat"}, user_id=None)
    names: set[str] = set()
    for entry in roster:
        declared = getattr(entry, "declared_names", None) or getattr(
            entry, "exposed_tool_names", None
        )
        if declared:
            names.update(declared)
        elif type(entry).__name__ == "AGUIToolset":
            names.update(entry.tool_filter)
        elif type(entry).__name__ == "RegisteredMcpToolset":
            continue  # generated mcp_* names; classified by prefix above
        elif isinstance(entry, BaseToolset):
            names.update(tool.name for tool in await entry.get_tools(context))
        elif getattr(entry, "agent", None) is not None:
            names.add(entry.agent.name)
        else:
            names.add(str(getattr(entry, "name", None) or entry.__name__))
    return names


@pytest.mark.asyncio
@pytest.mark.parametrize("pod", [True, False])
async def test_every_shipped_root_tool_is_core_or_in_exactly_one_family(
    monkeypatch: pytest.MonkeyPatch, pod: bool
) -> None:
    names = await _resolved_roster_names(monkeypatch, pod=pod)
    assert len(names) > 100
    unclassified = sorted(n for n in names if tool_family(n) is None and n not in CORE_TOOLS)
    assert unclassified == [], "add each new root tool to CORE_TOOLS or one TOOL_FAMILIES entry"


def test_no_keyword_or_text_routing_remains_in_tool_scoping() -> None:
    for retired in (
        "_PACK_KEYWORDS",
        "_recent_intent_text",
        "_PRIVATE_FILES_EXPLICIT_HINTS",
        "_is_tool_scoping_enabled",
        "activate_capability_pack",
        "CAPABILITY_PACKS_BY_ID",
    ):
        assert not hasattr(tool_scoping, retired)
    tree = ast.parse(Path(inspect.getfile(tool_scoping)).read_text(encoding="utf-8"))
    # The module never reads message text: no `.text` attribute or "text" getattr.
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute):
            assert node.attr != "text"
        if isinstance(node, ast.Call) and getattr(node.func, "id", None) == "getattr":
            assert not (
                len(node.args) > 1
                and isinstance(node.args[1], ast.Constant)
                and node.args[1].value == "text"
            )


def test_text_head_scopes_and_live_audio_head_keeps_its_connect_time_list() -> None:
    from hushh_mcp.one_adk import agent_tree

    text_head = agent_tree.build_one_text_agent(model="gemini-2.5-flash")
    live_head = agent_tree.build_one_text_agent(model="gemini-2.5-flash", is_live_audio=True)
    assert scope_tools_on_use_before_model in text_head.before_model_callback
    assert scope_live_tools_before_model not in text_head.before_model_callback
    assert scope_live_tools_before_model in live_head.before_model_callback
    assert scope_tools_on_use_before_model not in live_head.before_model_callback
    assert any(getattr(tool, "__name__", "") == LOAD_TOOLS_TOOL_NAME for tool in text_head.tools)


@pytest.mark.asyncio
async def test_schedule_review_guide_reaches_both_typed_discovery_paths() -> None:
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.pod_schedule_proposal import schedule_review_instruction
    from hushh_mcp.one_adk.skill_toolset import OneSkillToolset

    typed = {STATE_EXECUTION_SURFACE: "typed_chat"}
    line = schedule_review_instruction(typed.get)
    assert 'load_skill_resource("goals-and-schedules", "references/schedule-review.md")' in line
    args = {"skill_name": "goals-and-schedules", "file_path": "references/schedule-review.md"}
    resources = await OneSkillToolset().get_tools()
    loader = next(tool for tool in resources if tool.name == "load_skill_resource")
    result = await loader.run_async(
        args=args, tool_context=SimpleNamespace(state=dict(typed), invocation_id="schedule-guide")
    )
    guide = result["content"]
    for rule in (
        "get_current_time",
        "ends_at",
        "refer_to_last=True",
        "Never infer permission to send",
    ):
        assert rule in guide and rule not in line
    state = dict(typed)
    scope_tools_on_use_before_model(
        SimpleNamespace(state=state), _request("x", history=[_call("load_skill_resource", args)])
    )
    assert "planning_schedules" in state[STATE_ACTIVE_TOOL_FAMILIES]

    def load(surface, *families):
        return load_tools(list(families), SimpleNamespace(state=dict(surface)))

    direct = load(typed, "planning_schedules")
    assert direct["schedule_guide"] == guide.strip()
    assert "planning_guide" not in direct
    assert "schedule_guide" not in load(typed, "planning_goals")
    both = load(typed, "planning_goals", "planning_schedules")
    assert both["schedule_guide"] == guide.strip() and both["planning_guide"]
    for other in ({STATE_EXECUTION_SURFACE: "voice"}, {}):
        assert "schedule_guide" not in load(other, "planning_schedules")
        assert schedule_review_instruction(other.get) == ""
