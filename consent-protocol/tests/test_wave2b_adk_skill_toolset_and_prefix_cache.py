"""Wave 2B verification: ADK 2.15 progressive SkillToolset, root tool deduplication,
and 100% per-turn prompt & tool prefix-cache immutability across multi-step turns.
"""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest
from ag_ui_adk import AGUIToolset
from google.adk.events import Event
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.adk.tools.function_tool import FunctionTool
from google.genai import types as genai_types

from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.drive_result_privacy import (
    _validated_adk_trace,
    extract_safe_adk_trace,
)
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.history_projection import _ACTIVITY_TOOLS, _safe_turn_activity
from hushh_mcp.one_adk.skill_toolset import (
    EXPECTED_ONE_SKILL_NAMES,
    ONE_SKILL_TOOL_NAMES,
    ONE_SKILLS_DIR,
    OneSkillToolset,
    load_one_domain_skills,
    load_voice_gateway_skill_instructions,
)
from hushh_mcp.one_adk.tool_scoping import (
    CLEAN_ROOT_TOOL_INVENTORY,
    deduplicate_llm_request_tools,
    deduplicate_root_roster_tools,
)

# Verified legacy root agent_one system_instruction footprint prior to Wave 2B.
_LEGACY_MONOLITH_CHAR_BASELINE = 33_196


class _RecordingMultiStepLlm(BaseLlm):
    """Deterministic BaseLlm recording outgoing LlmRequest snapshots on every step."""

    model: str = "gemini-2.5-flash"
    steps: list[list[genai_types.Part]] = []
    recorded_system_instructions: list[str] = []
    recorded_tool_names: list[list[str]] = []
    recorded_declaration_names: list[list[str]] = []
    recorded_tool_json: list[str] = []
    recorded_contents: list[list[genai_types.Content]] = []

    def model_post_init(self, __context: Any) -> None:
        self.recorded_system_instructions = []
        self.recorded_tool_names = []
        self.recorded_declaration_names = []
        self.recorded_tool_json = []
        self.recorded_contents = []

    async def generate_content_async(self, llm_request: LlmRequest, stream: bool = False):
        del stream
        config = llm_request.config
        sys_inst = ""
        if config is not None and config.system_instruction is not None:
            if isinstance(config.system_instruction, str):
                sys_inst = config.system_instruction
            elif isinstance(config.system_instruction, genai_types.Content):
                sys_inst = "\n".join(p.text or "" for p in (config.system_instruction.parts or []))
            else:
                sys_inst = str(config.system_instruction)

        tools = list((config.tools if config is not None else None) or [])
        decl_names = [
            str(d.name or "")
            for t in tools
            for d in (getattr(t, "function_declarations", None) or [])
        ]
        tool_group_names = [
            str(
                getattr(t, "name", None)
                or ",".join(
                    str(d.name or "") for d in (getattr(t, "function_declarations", None) or [])
                )
            )
            for t in tools
        ]
        serialized_tools = json.dumps(
            [t.model_dump(mode="json", exclude_none=True) for t in tools],
            sort_keys=True,
        )

        self.recorded_system_instructions.append(sys_inst)
        self.recorded_tool_names.append(tool_group_names)
        self.recorded_declaration_names.append(decl_names)
        self.recorded_tool_json.append(serialized_tools)
        self.recorded_contents.append(
            [c.model_copy(deep=True) for c in (llm_request.contents or [])]
        )

        idx = len(self.recorded_system_instructions) - 1
        parts = (
            self.steps[idx]
            if idx < len(self.steps)
            else [genai_types.Part.from_text(text="Completed multi-step turn.")]
        )
        yield LlmResponse(
            content=genai_types.Content(role="model", parts=parts),
            turn_complete=not any(p.function_call is not None for p in parts),
        )


def test_skill_toolset_discovers_all_authored_domain_skills_without_em_dashes() -> None:
    skills = load_one_domain_skills()
    names = tuple(s.name for s in skills)
    assert names == EXPECTED_ONE_SKILL_NAMES
    assert ONE_SKILLS_DIR.is_dir()

    toolset = OneSkillToolset()
    assert set(toolset.exposed_tool_names) == set(ONE_SKILL_TOOL_NAMES)
    assert [s.name for s in toolset.skills] == list(EXPECTED_ONE_SKILL_NAMES)

    for skill in skills:
        assert skill.description and len(skill.description) <= 1024
        assert skill.instructions and len(skill.instructions) >= 400
        assert "\u2014" not in skill.description and "\u2013" not in skill.description
        assert "\u2014" not in skill.instructions and "\u2013" not in skill.instructions

    # Skill tools are registered in both live adk_trace and restored turn activity.
    assert ONE_SKILL_TOOL_NAMES.issubset(_ACTIVITY_TOOLS)
    list_trace = extract_safe_adk_trace(
        "list_skills", "<available_skills><skill>a</skill><skill>b</skill></available_skills>"
    )
    assert list_trace == {
        "tool": "list_skills",
        "provider": "memory",
        "status": "ok",
        "item_count": 2,
    }
    assert _validated_adk_trace({"adk_trace": list_trace}) == list_trace

    cal_trace = extract_safe_adk_trace(
        "load_skill",
        {"skill_name": "calendar-scheduling", "instructions": "# Calendar"},
    )
    assert cal_trace == {"tool": "load_skill", "provider": "calendar", "status": "ok"}
    assert _validated_adk_trace({"adk_trace": cal_trace}) == cal_trace

    # Negative control: missing skill error surfaces status="failed" in adk_trace.
    err_trace = extract_safe_adk_trace(
        "load_skill",
        {"error": "Skill 'nonexistent' not found.", "error_code": "SKILL_NOT_FOUND"},
    )
    assert err_trace == {"tool": "load_skill", "provider": "memory", "status": "failed"}

    # Restored history activity includes load_skill steps cleanly.
    call_evt = Event(
        id="e-call",
        invocation_id="inv-skill",
        author="one",
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="c-skill-1",
                        name="load_skill",
                        args={"skill_name": "calendar-scheduling"},
                    )
                )
            ],
        ),
    )
    resp_evt = Event(
        id="e-resp",
        invocation_id="inv-skill",
        author="one",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part.from_function_response(
                    name="load_skill",
                    response={"skill_name": "calendar-scheduling", "instructions": "ok"},
                )
            ],
        ),
    )
    resp_evt.content.parts[0].function_response.id = "c-skill-1"
    restored = _safe_turn_activity([call_evt, resp_evt])
    assert restored is not None
    assert restored["content"]["steps"] == [
        {"id": "c-skill-1", "tool": "load_skill", "status": "done"}
    ]


@pytest.mark.asyncio
async def test_root_one_system_instruction_reduced_by_at_least_50_pct_and_zero_duplicate_tools(
    monkeypatch,
) -> None:
    current_instruction = str(agent_tree._ONE_MANIFEST.system_instruction)
    assert "\u2014" not in current_instruction and "\u2013" not in current_instruction

    legacy_baseline = _LEGACY_MONOLITH_CHAR_BASELINE
    assert len(current_instruction) <= legacy_baseline * 0.50, (
        f"Expected >=50% reduction from {legacy_baseline} chars, got {len(current_instruction)}"
    )
    assert len(current_instruction.split()) <= 1_550

    # Tier 0 immutable Root Kernel stays lean (above Vertex 2,048-token cache floor,
    # well below the retired 39.5k-char monolith), while Live Audio pre-attaches the
    # single-source app-navigation-and-voice-gateway SKILL.md from disk.
    assert 8_192 <= len(agent_tree.ONE_IDENTITY_INSTRUCTION) <= 14_500, (
        f"Tier 0 ONE_IDENTITY_INSTRUCTION out of budget: {len(agent_tree.ONE_IDENTITY_INSTRUCTION)} chars"
    )
    voice_skill = load_voice_gateway_skill_instructions()
    assert voice_skill and voice_skill in agent_tree.ONE_VOICE_IDENTITY_INSTRUCTION
    assert voice_skill not in agent_tree.ONE_IDENTITY_INSTRUCTION

    # Tier 2 L3 references keep calendar-scheduling L2 crisp and zero em/en dash.
    cal_skill = next(s for s in load_one_domain_skills() if s.name == "calendar-scheduling")
    assert len(cal_skill.instructions) <= 6_500
    cal_refs = ONE_SKILLS_DIR / "calendar-scheduling" / "references"
    for ref_name in ("insights-changes-and-notes.md", "invitations-and-provenance.md"):
        ref_text = (cal_refs / ref_name).read_text(encoding="utf-8")
        assert len(ref_text) >= 400
        assert "\u2014" not in ref_text and "\u2013" not in ref_text

    # Verify clean root inventory & zero duplicate tool names across hub & pod rosters.
    assert CLEAN_ROOT_TOOL_INVENTORY["progressive_skills"] == (
        "list_skills",
        "load_skill",
        "load_skill_resource",
    )
    roster = agent_tree._one_roster_tools(
        specialist_model="gemini-2.5-flash",
        allow_workspace_tools=True,
        allow_receipt_tools=True,
        allow_planning_review=True,
    )
    concrete_names: list[str] = []
    filtered = []
    for item in roster:
        cls_name = type(item).__name__
        if cls_name == "RegisteredMcpToolset":
            continue
        from hushh_mcp.one_adk.workspace_toolsets import WorkspaceDomainToolset

        if isinstance(item, OneSkillToolset):
            concrete_names.extend(item.exposed_tool_names)
        elif getattr(item, "declared_names", None) and callable(getattr(item, "tool_filter", None)):
            filtered.append(item)
        elif isinstance(item, WorkspaceDomainToolset) or getattr(item, "declared_names", None):
            concrete_names.extend(item.declared_names)
        elif isinstance(item, AGUIToolset):
            concrete_names.extend(item.tool_filter or [])
        elif getattr(item, "agent", None) is not None:
            concrete_names.append(item.agent.name)
        else:
            concrete_names.append(str(getattr(item, "name", None) or getattr(item, "__name__", "")))
    # Filtered toolsets declare every potential tool. ADK resolves ownership per turn.
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    context = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})
    for enabled in ("0", "1"):
        monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", enabled)
        names = concrete_names.copy()
        for toolset in filtered:
            names.extend(tool.name for tool in await toolset.get_tools(context))
        assert len(names) == len(set(names)), f"Duplicate tool names in root roster: {names}"
        assert {
            "get_market_quotes",
            "search_verified_advisors",
            "prepare_advisor_review_brief",
        } <= set(names)

    # Negative control: injected duplicate tools & duplicate FunctionDeclarations are collapsed.
    dup_fn = FunctionTool(agent_tree.get_current_time)
    deduped_roster = deduplicate_root_roster_tools(
        [
            dup_fn,
            dup_fn,
            OneSkillToolset(),
            OneSkillToolset(),
            AGUIToolset(tool_filter=["receipt_spending", "get_current_time", "receipt_spending"]),
            AGUIToolset(tool_filter=["receipt_spending"]),
        ]
    )
    assert sum(isinstance(t, OneSkillToolset) for t in deduped_roster) == 1
    agui_sets = [t for t in deduped_roster if isinstance(t, AGUIToolset)]
    assert len(agui_sets) == 1
    assert agui_sets[0].tool_filter == ["receipt_spending"]

    req = LlmRequest(
        model="gemini-2.5-flash",
        config=genai_types.GenerateContentConfig(
            tools=[
                genai_types.Tool(
                    function_declarations=[
                        genai_types.FunctionDeclaration(name="load_skill", description="first"),
                        genai_types.FunctionDeclaration(name="calendar_events", description="cal"),
                        genai_types.FunctionDeclaration(name="load_skill", description="dup"),
                    ]
                )
            ]
        ),
    )
    deduplicate_llm_request_tools(SimpleNamespace(state={}), req)
    after_names = [d.name for d in req.config.tools[0].function_declarations]
    assert after_names == ["load_skill", "calendar_events"]


@pytest.mark.asyncio
async def test_multi_step_turn_load_skill_and_prefix_cache_immutability() -> None:
    """Run Step 1 -> tool call -> Step 2 -> load_skill -> Step 3 and prove 100%
    byte-identical system_instruction and tool declarations across all 3 steps.
    """
    recorded_llm = _RecordingMultiStepLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-clock",
                        name="get_current_time",
                        args={"timezone_hint": "America/Los_Angeles"},
                    )
                )
            ],
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step2-skill",
                        name="load_skill",
                        args={"skill_name": "calendar-scheduling"},
                    )
                )
            ],
            [
                genai_types.Part.from_text(
                    text="Loaded calendar-scheduling and checked your local clock."
                )
            ],
        ]
    )

    agent = agent_tree.build_one_agent(
        model=recorded_llm,
        allow_workspace_tools=True,
        include_client_receipt_tools=False,
    )
    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id="owner-wave2b",
        session_id="thread-wave2b",
        state={
            agent_tree.STATE_USER_ID: "owner-wave2b",
            agent_tree.STATE_CONSENT_TOKEN: "synthetic-token",
            agent_tree.STATE_CONVERSATION_ID: "thread-wave2b",
            agent_tree.STATE_TIMEZONE: "America/Los_Angeles",
            "temp:hussh:turn_started_at": 1_800_000_000,
            "temp:hussh:split_dynamic_context": True,
        },
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id="owner-wave2b",
                session_id="thread-wave2b",
                new_message=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_text(
                            text="Help me coordinate a multi-account midnight meeting tomorrow."
                        )
                    ],
                ),
                state_delta={STATE_EXECUTION_SURFACE: "typed_chat"},
            )
        ]
    finally:
        await runner.close()

    assert len(recorded_llm.recorded_system_instructions) == 3

    # 1. Verify load_skill executed on demand in Step 2 and injected domain playbook into Step 3 contents.
    skill_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "load_skill"
    ]
    assert len(skill_responses) == 1
    assert skill_responses[0]["skill_name"] == "calendar-scheduling"
    assert "Calendar Scheduling Playbook" in skill_responses[0]["instructions"]
    assert "23:30" in skill_responses[0]["instructions"]

    step3_fn_responses = [
        part.function_response.response
        for content in recorded_llm.recorded_contents[2]
        for part in (content.parts or [])
        if part.function_response and part.function_response.name == "load_skill"
    ]
    assert len(step3_fn_responses) == 1
    assert "Calendar Scheduling Playbook" in step3_fn_responses[0]["instructions"]

    # 2. Zero duplicate tool names on every step and all 3 skill tools present.
    for step_idx, decl_names in enumerate(recorded_llm.recorded_declaration_names, start=1):
        assert len(decl_names) == len(set(decl_names)), (
            f"Duplicate tool declarations in Step {step_idx}: {decl_names}"
        )
        assert ONE_SKILL_TOOL_NAMES.issubset(set(decl_names))

    # 3. 100% prefix-cache immutability across Step 1, Step 2, and Step 3!
    sys_1, sys_2, sys_3 = recorded_llm.recorded_system_instructions
    assert sys_1 == sys_2 == sys_3
    assert "\u2014" not in sys_1 and "\u2013" not in sys_1

    assert (
        recorded_llm.recorded_tool_names[0]
        == recorded_llm.recorded_tool_names[1]
        == recorded_llm.recorded_tool_names[2]
    )
    assert (
        recorded_llm.recorded_declaration_names[0]
        == recorded_llm.recorded_declaration_names[1]
        == recorded_llm.recorded_declaration_names[2]
    )
    assert (
        recorded_llm.recorded_tool_json[0]
        == recorded_llm.recorded_tool_json[1]
        == recorded_llm.recorded_tool_json[2]
    )
