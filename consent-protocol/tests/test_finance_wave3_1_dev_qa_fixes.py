# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for Wave 3.1 live Dev QA & Jhumma PDF fixes."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types as genai_types

from hushh_mcp.agents.finance.stock_committee_adk import _scrub_user_prose
from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.finance_domain_toolset import (
    _compute_portfolio_optimizer_payload,
    _infer_observed_risk_profile,
    _normalize_financial_mirror,
)


def test_scrub_user_prose_never_truncates_mid_word_or_mid_sentence() -> None:
    ko_narrative = (
        "Hold off on buying Coca-Cola right now, or simply hold if you already own it. "
        "While the company is steadily growing sales and profits and pays a reliable 2.25% dividend, "
        "the stock price at $92.97 is sitting near its yearly high after a strong three-month run, "
        "making it an expensive entry point for a balanced investor. "
        "Our analysts are split: fundamental and valuation specialists prefer waiting for a better entry, "
        "while sentiment notes positive near-term momentum."
    )
    # Full narrative fits cleanly inside the updated 720-char budget without truncation.
    full = _scrub_user_prose(ko_narrative, max_len=720)
    assert full == ko_narrative
    assert full.endswith(".")

    # Under a tighter budget, trim cleanly at a sentence boundary rather than mid-clause.
    tight = _scrub_user_prose(ko_narrative, max_len=360)
    assert len(tight) <= 360
    assert tight.endswith(".")
    assert "fundamental and" not in tight

    # Single run-on sentence without a period trims cleanly at a word boundary with ellipsis.
    run_on = "word " * 80
    trimmed = _scrub_user_prose(run_on, max_len=120)
    assert len(trimmed) <= 123
    assert trimmed.endswith("...")
    assert not trimmed.endswith("w...")


def test_optimizer_excludes_cash_from_single_position_concentration() -> None:
    """CASH (48.5%) must be measured in Cash buffer, never flagged as top concentrated stock."""
    mirror = _normalize_financial_mirror(
        {
            "currency": "USD",
            "cash_balance": 12461.25,
            "holdings": [
                {
                    "symbol": "CASH",
                    "name": "U S Dollar",
                    "market_value": 12345.67,
                    "is_cash_equivalent": True,
                },
                {
                    "symbol": "SBSI",
                    "name": "Southside Bancshares Inc.",
                    "market_value": 7397.00,
                    "cost_basis": 6800.00,
                    "unrealized_gain_loss": 597.00,
                    "unrealized_gain_loss_pct": 8.78,
                },
                {
                    "symbol": "NHX105509",
                    "name": "NH Portfolio 1055",
                    "market_value": 1373.00,
                    "cost_basis": 1500.06,
                    "unrealized_gain_loss": -127.06,
                    "unrealized_gain_loss_pct": -8.47,
                },
                {
                    "symbol": "EWZ",
                    "name": "iShares MSCI Brazil ETF",
                    "market_value": 4230.73,
                    "cost_basis": 4120.00,
                    "unrealized_gain_loss": 110.73,
                    "unrealized_gain_loss_pct": 2.69,
                },
            ],
        }
    )
    payload = _compute_portfolio_optimizer_payload(mirror, risk_profile="balanced")
    conc_row = next(row for row in payload["health_radar"] if row["dimension"] == "Concentration")
    cash_row = next(row for row in payload["health_radar"] if row["dimension"] == "Cash buffer")

    # Top non-cash position is SBSI (~29.2%), NOT CASH (~48.7%).
    assert "48.7%" not in conc_row["detail"]
    assert "48.5%" not in conc_row["detail"]
    assert "29.2%" in conc_row["detail"]
    assert any("SBSI" in plan["title"] for plan in payload["plans"])
    assert not any("Trim concentration in CASH" in plan["title"] for plan in payload["plans"])
    assert "49.2% cash" == cash_row["detail"]
    assert payload["position_count"] == 4


def test_infer_observed_risk_profile_distinguishes_growth_vs_conservative() -> None:
    aggressive_mirror = _normalize_financial_mirror(
        {
            "currency": "USD",
            "holdings": [
                {"symbol": "NVDA", "name": "NVIDIA Corp", "market_value": 164436.0},
                {"symbol": "CCL", "name": "Carnival Corp", "market_value": 92890.0},
                {"symbol": "TSLA", "name": "Tesla Inc", "market_value": 56365.0},
                {"symbol": "META", "name": "Meta Platforms", "market_value": 34351.0},
                {
                    "symbol": "CASH",
                    "name": "Cash Sweep",
                    "market_value": 20000.0,
                    "is_cash_equivalent": True,
                },
            ],
        }
    )
    assert _infer_observed_risk_profile(aggressive_mirror) == "growth"

    conservative_mirror = _normalize_financial_mirror(
        {
            "currency": "USD",
            "holdings": [
                {"symbol": "BND", "name": "Vanguard Total Bond", "market_value": 60000.0},
                {
                    "symbol": "CASH",
                    "name": "Cash Sweep",
                    "market_value": 20000.0,
                    "is_cash_equivalent": True,
                },
                {"symbol": "JNJ", "name": "Johnson & Johnson", "market_value": 20000.0},
            ],
        }
    )
    assert _infer_observed_risk_profile(conservative_mirror) == "conservative"


def test_finance_skill_grounds_upload_and_stock_holding_checks() -> None:
    skill_path = (
        Path(__file__).resolve().parents[1]
        / "hushh_mcp"
        / "agents"
        / "one"
        / "skills"
        / "finance-and-wallet"
        / "SKILL.md"
    )
    content = skill_path.read_text(encoding="utf-8")
    assert "\u2014" not in content
    assert "\u2013" not in content
    assert "FinancePortfolioUpload" in content
    assert "read_portfolio_context" in content

    assert 'detail="expanded"' in content

    from hushh_mcp.one_adk.portfolio_context_contract import (
        portfolio_context_parameters,
        validate_portfolio_context_request,
    )

    assert "detail" in portfolio_context_parameters(2)["required"]
    validated = validate_portfolio_context_request(
        {"section": "holdings", "source": "active", "detail": "expanded", "ticker": "META"}
    )
    assert validated["detail"] == "expanded"
    assert validated["ticker"] == "META"


def test_finance_skill_is_discovered_and_served_with_the_public_figures_rule() -> None:
    """The finance-and-wallet skill must be real to the live SkillToolset, not
    only a file on disk: it must be in the discovered skill set, loadable by
    name, and its served instructions must carry the public/private rule."""
    from hushh_mcp.one_adk.skill_toolset import OneSkillToolset, load_one_domain_skills

    skills = load_one_domain_skills()
    names = tuple(s.name for s in skills)
    assert "finance-and-wallet" in names

    finance_skill = next(s for s in skills if s.name == "finance-and-wallet")
    assert (
        "Name its source with `google_search` and the year it applies to; "
        "never state it as current with no source and no date."
    ) in finance_skill.instructions
    assert (
        "Source and date the public figure even when the same turn also answers "
        "from `read_portfolio_context` or Plaid data for a different, personal "
        "part of the reply"
    ) in finance_skill.instructions
    assert (
        "Never source or look up the owner's own private figures "
        "(Plaid balances, portfolio holdings, receipt totals, account values) "
        "externally."
    ) in finance_skill.instructions

    toolset = OneSkillToolset()
    assert "finance-and-wallet" in [s.name for s in toolset.skills]


class _FinanceScriptedLlm(BaseLlm):
    """Deterministic BaseLlm that replays a fixed sequence of steps, recording
    every outgoing system instruction and tool-call trace, so a test can prove
    what Agent One actually did in a turn instead of only what a file says."""

    model: str = "gemini-2.5-flash"
    steps: list[list[genai_types.Part]] = []
    recorded_system_instructions: list[str] = []
    recorded_declaration_names: list[list[str]] = []

    def model_post_init(self, __context: Any) -> None:
        self.recorded_system_instructions = []
        self.recorded_declaration_names = []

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
        self.recorded_system_instructions.append(sys_inst)
        self.recorded_declaration_names.append(decl_names)

        idx = len(self.recorded_system_instructions) - 1
        parts = (
            self.steps[idx]
            if idx < len(self.steps)
            else [genai_types.Part.from_text(text="Completed turn.")]
        )
        yield LlmResponse(
            content=genai_types.Content(role="model", parts=parts),
            turn_complete=not any(p.function_call is not None for p in parts),
        )


def _finance_turn_state(session_id: str) -> dict[str, Any]:
    return {
        agent_tree.STATE_USER_ID: f"owner-{session_id}",
        agent_tree.STATE_CONSENT_TOKEN: "synthetic-token",
        agent_tree.STATE_CONVERSATION_ID: session_id,
        agent_tree.STATE_TIMEZONE: "America/New_York",
        "temp:hussh:turn_started_at": 1_800_000_000,
        "temp:hussh:split_dynamic_context": True,
    }


@pytest.mark.asyncio
async def test_a_standalone_public_limit_question_actually_loads_the_sourcing_rule() -> None:
    """Run a real turn where the model asks for a public figure (a 401(k)
    limit) with no portfolio or Plaid data in play. Prove the skill's
    sourcing rule actually reaches the model (not just that a file says so),
    and that google_search is available for it to cite with."""
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-skill", name="load_skill", args={"skill_name": "finance-and-wallet"}
                    )
                )
            ],
            [
                genai_types.Part.from_text(
                    text="The 2026 401(k) employee contribution limit is $24,500, per the IRS (2026)."
                )
            ],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id="owner-public-limit",
        session_id="thread-public-limit",
        state=_finance_turn_state("thread-public-limit"),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id="owner-public-limit",
                session_id="thread-public-limit",
                new_message=genai_types.Content(
                    role="user",
                    parts=[genai_types.Part.from_text(text="What's the 2026 401k contribution limit?")],
                ),
                state_delta={STATE_EXECUTION_SURFACE: "typed_chat"},
            )
        ]
    finally:
        await runner.close()

    skill_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "load_skill"
    ]
    assert len(skill_responses) == 1
    assert skill_responses[0]["skill_name"] == "finance-and-wallet"
    assert (
        "Name its source with `google_search` and the year it applies to"
        in skill_responses[0]["instructions"]
    )

    # google_search stays available at every step, so a compliant answer has
    # something real to cite with.
    for decl_names in recorded_llm.recorded_declaration_names:
        assert "google_search" in decl_names


@pytest.mark.asyncio
async def test_a_private_only_figure_never_triggers_an_external_search_call() -> None:
    """Run a real turn about the owner's own linked data (a Plaid balance)
    with no public figure in play. Prove the recorded trace never calls
    google_search, while confirming the tool was available the whole time,
    so the absence reflects a choice the rule asks for, not a missing tool."""
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part.from_text(
                    text="Your linked checking balance is $3,420, as of your last Plaid sync."
                )
            ],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id="owner-private-figure",
        session_id="thread-private-figure",
        state=_finance_turn_state("thread-private-figure"),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id="owner-private-figure",
                session_id="thread-private-figure",
                new_message=genai_types.Content(
                    role="user",
                    parts=[genai_types.Part.from_text(text="What's my checking balance right now?")],
                ),
                state_delta={STATE_EXECUTION_SURFACE: "typed_chat"},
            )
        ]
    finally:
        await runner.close()

    called_names = {
        part.function_call.name
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None and part.function_call is not None
    }
    assert "google_search" not in called_names

    # Confirm this is a choice, not an absence: google_search was offered.
    assert any("google_search" in decl_names for decl_names in recorded_llm.recorded_declaration_names)


def test_blocked_for_structured_identifier_in_search_catches_an_account_number() -> None:
    """Real, non-scripted unit test of the code-level backstop: a google_search
    request carrying a long, digit-dense run (an account or routing number
    shape) is blocked outright, while an ordinary public-figure request, which
    never needs that many consecutive digits, is left alone."""
    from google.adk.tools import FunctionTool

    from hushh_mcp.one_adk.external_read_boundary import (
        blocked_for_structured_identifier_in_search,
    )

    search_tool = FunctionTool(func=lambda: None)
    search_tool.name = "google_search"

    planted_account_number = "ACCT 4000 1234 5678 9012 AT CHASE"
    blocked = blocked_for_structured_identifier_in_search(
        search_tool, {"request": f"what institution is {planted_account_number} held at"}
    )
    assert blocked is not None
    assert blocked["status"] == "blocked"
    assert blocked["reason"] == "private_identifier_in_search_request"

    allowed = blocked_for_structured_identifier_in_search(
        search_tool, {"request": "2026 401k employee contribution limit IRS"}
    )
    assert allowed is None

    # A different tool is never touched by this guard, whatever its request holds.
    other_tool = FunctionTool(func=lambda: None)
    other_tool.name = "read_portfolio_context"
    assert (
        blocked_for_structured_identifier_in_search(
            other_tool, {"request": planted_account_number}
        )
        is None
    )


@pytest.mark.asyncio
async def test_a_mixed_question_with_a_planted_account_number_never_reaches_search() -> None:
    """Run a real turn where the scripted model misbehaves on purpose, asking
    google_search a mixed question that carries a planted account number. The
    model's own script cannot be trusted (that's Kushal's point), so this
    proves the real before_tool_callback guard in agent_tree.py / Agent One's
    tool dispatch, not the script, is what stops the call from going out."""
    planted_account_number = "4000123456789012"
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-search",
                        name="google_search",
                        args={
                            "request": (
                                "2026 401k contribution limit, and which bank holds "
                                f"account {planted_account_number}"
                            )
                        },
                    )
                )
            ],
            [genai_types.Part.from_text(text="Here is what I can tell you.")],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id="owner-mixed-leak-attempt",
        session_id="thread-mixed-leak-attempt",
        state=_finance_turn_state("thread-mixed-leak-attempt"),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id="owner-mixed-leak-attempt",
                session_id="thread-mixed-leak-attempt",
                new_message=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_text(
                            text="What's the 401k limit, and which bank is my account at?"
                        )
                    ],
                ),
                state_delta={STATE_EXECUTION_SURFACE: "typed_chat"},
            )
        ]
    finally:
        await runner.close()

    search_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "google_search"
    ]
    assert len(search_responses) == 1
    assert search_responses[0]["status"] == "blocked"
    assert search_responses[0]["reason"] == "private_identifier_in_search_request"

    # The planted number never reached anywhere past the blocked call itself.
    for event in events:
        for part in event.content.parts or [] if event.content is not None else []:
            if part.function_response is not None:
                assert planted_account_number not in json.dumps(part.function_response.response)
