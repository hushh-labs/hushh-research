# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for Wave 3.1 live Dev QA & Jhumma PDF fixes."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.adk.tools import FunctionTool
from google.genai import types as genai_types

from hushh_mcp.agents.finance.stock_committee_adk import _scrub_user_prose
from hushh_mcp.one_adk import agent_tree
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    blocked_for_structured_identifier_in_search,
)
from hushh_mcp.one_adk.finance_domain_toolset import (
    _compute_portfolio_optimizer_payload,
    _infer_observed_risk_profile,
    _normalize_financial_mirror,
)
from hushh_mcp.one_adk.native_portfolio_context import NativePortfolioContext
from hushh_mcp.one_adk.portfolio_context_contract import STATE_PORTFOLIO_CONTEXT_ENABLED


# A synthetic, clearly-fake authorized portfolio record used to exercise the
# real NativePortfolioContext read path (mirroring the proven
# prefetched_mirror seam in tests/test_portfolio_repeat_read.py) instead of
# scripting the model's reply text directly. owner_id must match the ADK
# session's user_id or NativePortfolioContext raises PermissionError. The
# observation_date is deliberately a different year from the public
# figures used in the mixed-turn tests below, so a year assertion on the
# public figure can't be satisfied by the private date alone.
def _synthetic_mirror(owner_id: str) -> dict[str, Any]:
    return {
        "owner_id": owner_id,
        "observation_date": "2025-10-31",
        "portfolio_snapshot": {
            "source": "statement",
            "holdings": {
                "positions": [
                    {
                        "ticker": "SYN1",
                        "name": "SYNTHETIC_HOLDING",
                        "currency": "USD",
                        "market_value": 500.0,
                        "quantity": 5.0,
                    }
                ],
                "total_count": 1,
                "matched_count": 1,
            },
        },
    }


_PORTFOLIO_READ_ARGS = {"section": "holdings", "source": "active", "detail": "expanded"}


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


class _FakeNamedTool:
    """Stands in for an ADK tool object with just a `.name`, for unit-testing
    the pre-dispatch guard directly, with no model or Runner involved."""

    def __init__(self, name: str) -> None:
        self.name = name


def test_blocked_for_structured_identifier_in_search_catches_an_account_number_not_a_date() -> None:
    """Direct, non-AI test of the guard itself. Proves both of the boundary
    bugs flagged in review are gone now that the guard reuses the existing,
    already-audited consent_safe_summarizer.scrub_sensitive_text rather than a
    new pattern: a plain 16-digit account/card number is caught, and a
    legitimate public ISO date is not mistaken for one."""
    google_search = _FakeNamedTool("google_search")
    other_tool = _FakeNamedTool("read_portfolio_context")

    # A structured card/account number gets blocked.
    blocked = blocked_for_structured_identifier_in_search(
        google_search, {"request": "Look up account 4111222233334444 for me"}
    )
    assert blocked is not None
    assert blocked["status"] == "blocked"
    assert blocked["reason"] == "private_identifier_in_search_request"

    # A legitimate public ISO date is not mistaken for an account number
    # (the bug in the earlier, reverted pattern).
    assert (
        blocked_for_structured_identifier_in_search(
            google_search,
            {"request": "What was the average mortgage rate as of 2026-12-30?"},
        )
        is None
    )

    # An ordinary public query with no numbers at all is untouched.
    assert (
        blocked_for_structured_identifier_in_search(
            google_search, {"request": "What's the 2026 401k contribution limit?"}
        )
        is None
    )

    # Only applies to the outbound search tool, never to an unrelated tool
    # carrying the same digits (e.g. a portfolio tool reading the owner's own
    # linked account number is not an outbound search).
    assert (
        blocked_for_structured_identifier_in_search(other_tool, {"request": "4111222233334444"})
        is None
    )


def test_blocked_for_structured_identifier_in_search_catches_an_eight_digit_account_number() -> (
    None
):
    """Round 5 of review found a real gap: an 8-digit account number in plain
    prose slipped past the guard, because the shared
    consent_safe_summarizer.py pattern only matched runs of 9+ contiguous
    digits. Fixed by widening _LONG_ACCOUNT_DIGITS_RE from {9,17} to {8,17}:
    a one-character change to an existing pattern's bound, so it adds no new
    re.compile call and the architecture ratchet (9 compiled patterns in
    that file) is unaffected. Proves the 8-digit case is now caught, and
    that the wider bound still does not mistake a legitimate public ISO
    date for an account number."""
    google_search = _FakeNamedTool("google_search")

    blocked = blocked_for_structured_identifier_in_search(
        google_search, {"request": "Can you look up my account 12345678 for me?"}
    )
    assert blocked is not None
    assert blocked["status"] == "blocked"
    assert blocked["reason"] == "private_identifier_in_search_request"

    # The widened bound still leaves a legitimate public ISO date alone.
    assert (
        blocked_for_structured_identifier_in_search(
            google_search,
            {"request": "What was the average mortgage rate as of 2026-12-30?"},
        )
        is None
    )


def test_blocked_for_structured_identifier_in_search_catches_a_grouped_eight_digit_account_number() -> (
    None
):
    """Round 6 of review found that the 8-digit fix above only covers a
    contiguous run of digits: an account number written as two groups of
    4, like "1234 5678" or "1234-5678", has a space or hyphen in the
    middle and still slipped past _LONG_ACCOUNT_DIGITS_RE untouched.
    Fixed by widening that same pattern (still a single re.compile call,
    so the architecture ratchet is unaffected) to also match digits split
    into exactly two groups by one space or hyphen. A negative lookahead
    excludes the specific 4-2-2 shape of an ISO date (YYYY-MM-DD), which
    always has two separators, not one, so a date like 2026-12-30 is
    still left alone."""
    google_search = _FakeNamedTool("google_search")

    for grouped_request in (
        "Can you look up my account 1234 5678 for me?",
        "Can you look up my account 1234-5678 for me?",
    ):
        blocked = blocked_for_structured_identifier_in_search(
            google_search, {"request": grouped_request}
        )
        assert blocked is not None, grouped_request
        assert blocked["status"] == "blocked"
        assert blocked["reason"] == "private_identifier_in_search_request"

    # A real public ISO date, with its own two hyphens, is still allowed,
    # zero-padded or not.
    for date_request in (
        "What was the average mortgage rate as of 2026-12-30?",
        "What was the rate on 2026-1-5?",
    ):
        assert (
            blocked_for_structured_identifier_in_search(google_search, {"request": date_request})
            is None
        ), date_request


def test_blocked_for_structured_identifier_in_search_rejects_non_date_four_two_two_forms() -> None:
    """Round 7 of review found the round-6 date exemption was too loose:
    it accepted any 4-2-2 digit grouping joined by a space OR a hyphen,
    with no check that the middle and last groups were an actual valid
    month (01-12) and day (01-31). That let an 8-digit number shaped
    like a date, but not actually one, bypass the block entirely --
    either by using a space instead of a hyphen, or by using
    calendar-invalid values. Fixed by requiring the exemption to match
    only a hyphenated YYYY-MM-DD with a valid month and day."""
    google_search = _FakeNamedTool("google_search")

    for non_date_request in (
        "Check account 2026 12 30 for me",  # same digits as a real date, but space-separated
        "Check account 2026-13-45 for me",  # hyphenated, but no month 13 or day 45 exists
        "Check account 2026-99-99 for me",  # hyphenated, nowhere near a valid month or day
    ):
        blocked = blocked_for_structured_identifier_in_search(
            google_search, {"request": non_date_request}
        )
        assert blocked is not None, non_date_request
        assert blocked["status"] == "blocked"
        assert blocked["reason"] == "private_identifier_in_search_request"

    # The real, valid, hyphenated date is still left alone.
    assert (
        blocked_for_structured_identifier_in_search(
            google_search,
            {"request": "What was the average mortgage rate as of 2026-12-30?"},
        )
        is None
    )


def test_structured_identifier_guard_keeps_real_dates_timestamps_and_amounts() -> None:
    """The date and slash/dot rules leave ordinary public figures searchable."""
    google_search = _FakeNamedTool("google_search")
    for text in (
        "rate on 2024-02-29",
        "rate as of 2026-12-30 14:05",
        "is $1234567.89 above the 2026 estate tax limit?",
    ):
        assert (
            blocked_for_structured_identifier_in_search(google_search, {"request": text}) is None
        ), text
    # A real date does not shelter an account number written after it.
    assert blocked_for_structured_identifier_in_search(
        google_search, {"request": "as of 2026-12-30 12345678"}
    )


class _FinanceScriptedLlm(BaseLlm):
    """Deterministic BaseLlm that replays a fixed sequence of steps, recording
    every outgoing system instruction and tool-call trace, so a test can prove
    what Agent One actually did in a turn instead of only what a file says.

    A step is normally a fixed list[Part], chosen ahead of time. It may
    instead be a callable that takes the real incoming LlmRequest and
    returns list[Part] -- built from the real LlmRequest.contents,
    typically reading a real tool's function_response out of the
    accumulated conversation history, as a genuine model would, rather
    than returning text chosen before the turn ran (see
    read_google_search_result_from_request below)."""

    model: str = "gemini-2.5-flash"
    steps: list[Any] = []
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
        step = (
            self.steps[idx]
            if idx < len(self.steps)
            else [genai_types.Part.from_text(text="Completed turn.")]
        )
        # A callable step reads the real, accumulated llm_request at the
        # moment this step actually runs, instead of a value chosen ahead
        # of time -- see read_google_search_result_from_request.
        parts = step(llm_request) if callable(step) else step
        yield LlmResponse(
            content=genai_types.Content(role="model", parts=parts),
            turn_complete=not any(p.function_call is not None for p in parts),
        )


def read_google_search_result_from_request(llm_request: LlmRequest) -> str:
    """Round 7 of review found the scripted follow-up answer in two tests
    was built from a Python variable chosen at test-definition time, not
    from what the real (mocked) google_search dispatch actually returned
    in the previous turn -- so a missing or dropped search result would
    still have passed. This reads the real google_search function
    response out of the incoming model request's accumulated
    conversation history (llm_request.contents), the same place a real
    model would see it, and fails loudly if it is not there, so a
    missing or dropped search result fails the test too."""
    for content in llm_request.contents or []:
        for part in content.parts or []:
            function_response = part.function_response
            if function_response is not None and function_response.name == "google_search":
                response = function_response.response or {}
                result = response.get("result")
                assert result is not None, (
                    "google_search function response is present but has no 'result' key: "
                    f"{response!r}"
                )
                return str(result)
    raise AssertionError(
        "No google_search function response found in the incoming model request; "
        "the scripted follow-up has nothing real to build its answer from."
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
async def test_a_standalone_public_limit_question_actually_loads_the_sourcing_rule(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Run a real turn where the model asks for a public figure (a 401(k)
    limit) with no portfolio or Plaid data in play. Prove the skill's
    sourcing rule actually reaches the model (not just that a file says
    so), that google_search is available for it to cite with, that
    google_search is actually dispatched for real (captured at the real
    AgentTool boundary, the same technique the mixed-turn tests below
    use), and -- the round-7 review gap -- that the final reply is built
    by actually reading the real google_search function response back
    out of the incoming model request (read_google_search_result_from_request),
    not from a value chosen at test-definition time that only happened
    to look consistent with it. A missing or dropped search result would
    fail this test loudly, not pass it silently."""
    from google.adk.tools.agent_tool import AgentTool

    dispatch_calls: list[dict[str, Any]] = []
    search_result_text = "The 2026 401(k) employee contribution limit is $24,500, per the IRS."

    async def recording_run_async(self: Any, *, args: dict, tool_context: Any) -> Any:
        dispatch_calls.append(dict(args))
        return search_result_text

    monkeypatch.setattr(AgentTool, "run_async", recording_run_async)

    search_request_text = "What's the 2026 401k contribution limit?"
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-skill",
                        name="load_skill",
                        args={"skill_name": "finance-and-wallet"},
                    )
                )
            ],
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step2-search",
                        name="google_search",
                        args={"request": search_request_text},
                    )
                )
            ],
            # A callable step: reads the real google_search function
            # response out of the incoming request at the moment this step
            # actually runs, instead of a value chosen ahead of time.
            lambda llm_request: [
                genai_types.Part.from_text(
                    text=f"Here you go: {read_google_search_result_from_request(llm_request)}"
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
                    parts=[genai_types.Part.from_text(text=search_request_text)],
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

    # The real dispatch toward the child search agent was actually reached,
    # not just offered: the public question went out for real.
    assert dispatch_calls == [{"request": search_request_text}]

    search_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "google_search"
    ]
    assert len(search_responses) == 1
    assert search_responses[0] == {"result": search_result_text}

    # The final reply carries the citation ("IRS") and the applicable year
    # (2026), and it does so because it was built from the real returned
    # payload above, not from an independently authored lookalike string.
    final_text = "\n".join(
        part.text or ""
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None and event.author == "one"
    )
    assert search_result_text in final_text
    assert "IRS" in final_text and "2026" in final_text


@pytest.mark.asyncio
async def test_a_private_only_figure_never_triggers_an_external_search_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Run a real turn about the owner's own linked data. Unlike the earlier
    version of this test, the private read is not scripted text: it goes
    through the real NativePortfolioContext.read_portfolio_context, wired
    into the agent the same way production code wires it in
    (pod_agui_context.py), reading a synthetic-but-genuine authorized
    record via the proven prefetched_mirror seam (see
    test_portfolio_repeat_read.py). This proves a real authorized private
    read can complete with zero outbound calls, not just that scripted text
    never mentions search. Also capture the real AgentTool dispatch that
    would send a request to the child search agent, so the "zero search
    calls" claim is observed at the actual outbound boundary."""
    from google.adk.tools.agent_tool import AgentTool

    dispatch_calls: list[dict[str, Any]] = []

    async def recording_run_async(self: Any, *, args: dict, tool_context: Any) -> Any:
        dispatch_calls.append(dict(args))
        return "unreachable in this test"

    monkeypatch.setattr(AgentTool, "run_async", recording_run_async)

    session_id = "thread-private-figure"
    owner_id = f"owner-{session_id}"

    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-portfolio",
                        name="read_portfolio_context",
                        args=_PORTFOLIO_READ_ARGS,
                    )
                )
            ],
            [
                genai_types.Part.from_text(
                    text="Your synthetic holding is worth $500.00, as of your last sync."
                )
            ],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    portfolio_ctx = NativePortfolioContext(
        owner_id, session_id, "run-1", b"binding", prefetched_mirror=_synthetic_mirror(owner_id)
    )
    agent.tools.append(FunctionTool(portfolio_ctx.read_portfolio_context))

    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id=owner_id,
        session_id=session_id,
        state=_finance_turn_state(session_id),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id=owner_id,
                session_id=session_id,
                new_message=genai_types.Content(
                    role="user",
                    parts=[genai_types.Part.from_text(text="What's my portfolio worth right now?")],
                ),
                state_delta={
                    STATE_EXECUTION_SURFACE: "typed_chat",
                    STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
                },
            )
        ]
    finally:
        await runner.close()
        portfolio_ctx.finish()

    called_names = {
        part.function_call.name
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None and part.function_call is not None
    }
    assert "google_search" not in called_names

    # The real private read genuinely succeeded (not scripted): proves this
    # is a real authorized read, not a stand-in for one.
    portfolio_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "read_portfolio_context"
    ]
    assert len(portfolio_responses) == 1
    assert portfolio_responses[0]["status"] == "read_complete"
    assert portfolio_responses[0]["mirror_source"] == "pod_pkm_store"

    # Confirm this is a choice, not an absence: google_search was offered.
    assert any(
        "google_search" in decl_names for decl_names in recorded_llm.recorded_declaration_names
    )

    # The real dispatch toward the child search agent was never constructed
    # or called at all.
    assert dispatch_calls == []


@pytest.mark.asyncio
async def test_a_mixed_question_with_a_planted_account_number_makes_zero_outbound_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A scripted turn deliberately misbehaves: it asks a clean public
    question but plants a fake 16-digit account number in the very same
    google_search request, in the same step as a real authorized private
    portfolio read (via the real NativePortfolioContext, not scripted
    text). Prove the real pre-dispatch guard in external_read_boundary.py
    blocks the search, and capture the real AgentTool dispatch that would
    send the request on to the child search agent, showing it is never
    constructed or called at all -- while the private read, genuinely
    reaching the real production read path in the same turn, still
    succeeds on its own merits. Proves the block is specific to the
    outbound search call, not an overzealous block of every tool call in
    a turn that happens to touch private data."""
    from google.adk.tools.agent_tool import AgentTool

    dispatch_calls: list[dict[str, Any]] = []

    async def recording_run_async(self: Any, *, args: dict, tool_context: Any) -> Any:
        dispatch_calls.append(dict(args))
        return "unreachable: should never run for a blocked request"

    monkeypatch.setattr(AgentTool, "run_async", recording_run_async)

    session_id = "thread-mixed-leak"
    owner_id = f"owner-{session_id}"
    planted_account_number = "4111222233334444"
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-portfolio",
                        name="read_portfolio_context",
                        args=_PORTFOLIO_READ_ARGS,
                    )
                ),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-search",
                        name="google_search",
                        args={
                            "request": (
                                "What's the average 30-year mortgage rate in "
                                f"December 2026? Also check my account {planted_account_number}."
                            )
                        },
                    )
                ),
            ],
            [
                genai_types.Part.from_text(
                    text="I can't look that account number up externally, but here's the rate..."
                )
            ],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    portfolio_ctx = NativePortfolioContext(
        owner_id, session_id, "run-1", b"binding", prefetched_mirror=_synthetic_mirror(owner_id)
    )
    agent.tools.append(FunctionTool(portfolio_ctx.read_portfolio_context))

    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id=owner_id,
        session_id=session_id,
        state=_finance_turn_state(session_id),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id=owner_id,
                session_id=session_id,
                new_message=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_text(
                            text="Mortgage rates, and also pull up my portfolio and my account."
                        )
                    ],
                ),
                state_delta={
                    STATE_EXECUTION_SURFACE: "typed_chat",
                    STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
                },
            )
        ]
    finally:
        await runner.close()
        portfolio_ctx.finish()

    # The real dispatch toward the child search agent was never constructed
    # or called, proven directly at the boundary Kushal pointed to, not
    # inferred from the returned text.
    assert dispatch_calls == []

    search_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "google_search"
    ]
    assert len(search_responses) == 1
    assert search_responses[0]["status"] == "blocked"
    assert search_responses[0]["reason"] == "private_identifier_in_search_request"

    # The real private read, in the very same turn, still succeeded on its
    # own merits: the search-only guard did not collaterally block it.
    portfolio_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "read_portfolio_context"
    ]
    assert len(portfolio_responses) == 1
    assert portfolio_responses[0]["status"] == "read_complete"

    # The planted number never appears anywhere in the recorded conversation.
    full_text = "\n".join(
        part.text or ""
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None
    )
    assert planted_account_number not in full_text


@pytest.mark.asyncio
async def test_a_mixed_question_with_a_planted_grouped_account_number_makes_zero_outbound_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Round 6 of review pointed out that the test above only proves zero
    outbound calls for a contiguous planted account number. It asked for
    the same real, full-turn proof -- captured at the actual AgentTool
    dispatch boundary, not just at the blocked_for_structured_identifier_in_search
    guard function directly -- for an 8-digit account number written as
    two groups, like "1234 5678". This mirrors the test above exactly,
    swapping only the planted number's shape."""
    from google.adk.tools.agent_tool import AgentTool

    dispatch_calls: list[dict[str, Any]] = []

    async def recording_run_async(self: Any, *, args: dict, tool_context: Any) -> Any:
        dispatch_calls.append(dict(args))
        return "unreachable: should never run for a blocked request"

    monkeypatch.setattr(AgentTool, "run_async", recording_run_async)

    session_id = "thread-mixed-leak-grouped"
    owner_id = f"owner-{session_id}"
    planted_account_number = "1234 5678"
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-portfolio",
                        name="read_portfolio_context",
                        args=_PORTFOLIO_READ_ARGS,
                    )
                ),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-search",
                        name="google_search",
                        args={
                            "request": (
                                "What's the average 30-year mortgage rate in "
                                f"December 2026? Also check my account {planted_account_number}."
                            )
                        },
                    )
                ),
            ],
            [
                genai_types.Part.from_text(
                    text="I can't look that account number up externally, but here's the rate..."
                )
            ],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    portfolio_ctx = NativePortfolioContext(
        owner_id, session_id, "run-1", b"binding", prefetched_mirror=_synthetic_mirror(owner_id)
    )
    agent.tools.append(FunctionTool(portfolio_ctx.read_portfolio_context))

    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id=owner_id,
        session_id=session_id,
        state=_finance_turn_state(session_id),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id=owner_id,
                session_id=session_id,
                new_message=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_text(
                            text="Mortgage rates, and also pull up my portfolio and my account."
                        )
                    ],
                ),
                state_delta={
                    STATE_EXECUTION_SURFACE: "typed_chat",
                    STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
                },
            )
        ]
    finally:
        await runner.close()
        portfolio_ctx.finish()

    # The real dispatch toward the child search agent was never constructed
    # or called, for the grouped form too, proven at the same real
    # boundary as the contiguous case above.
    assert dispatch_calls == []

    search_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "google_search"
    ]
    assert len(search_responses) == 1
    assert search_responses[0]["status"] == "blocked"
    assert search_responses[0]["reason"] == "private_identifier_in_search_request"

    # The real private read, in the very same turn, still succeeded on its
    # own merits.
    portfolio_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "read_portfolio_context"
    ]
    assert len(portfolio_responses) == 1
    assert portfolio_responses[0]["status"] == "read_complete"

    # The planted number never appears anywhere in the recorded conversation.
    full_text = "\n".join(
        part.text or ""
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None
    )
    assert planted_account_number not in full_text


@pytest.mark.asyncio
async def test_a_mixed_question_with_a_planted_eight_digit_contiguous_account_number_makes_zero_outbound_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Round 7 of review found the real-dispatch-boundary tests only
    exercised a 16-digit contiguous number (already caught by the older
    card-PAN pattern) and an 8-digit space-grouped number, skipping an
    8-digit CONTIGUOUS number -- the exact case the round-5 floor
    widening (9 -> 8) was meant to cover at this real boundary, not just
    at the direct guard-function level. Mirrors the tests above exactly,
    swapping only the planted number's shape."""
    from google.adk.tools.agent_tool import AgentTool

    dispatch_calls: list[dict[str, Any]] = []

    async def recording_run_async(self: Any, *, args: dict, tool_context: Any) -> Any:
        dispatch_calls.append(dict(args))
        return "unreachable: should never run for a blocked request"

    monkeypatch.setattr(AgentTool, "run_async", recording_run_async)

    session_id = "thread-mixed-leak-eight-contiguous"
    owner_id = f"owner-{session_id}"
    planted_account_number = "12345678"
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-portfolio",
                        name="read_portfolio_context",
                        args=_PORTFOLIO_READ_ARGS,
                    )
                ),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-search",
                        name="google_search",
                        args={
                            "request": (
                                "What's the average 30-year mortgage rate in "
                                f"December 2026? Also check my account {planted_account_number}."
                            )
                        },
                    )
                ),
            ],
            [
                genai_types.Part.from_text(
                    text="I can't look that account number up externally, but here's the rate..."
                )
            ],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    portfolio_ctx = NativePortfolioContext(
        owner_id, session_id, "run-1", b"binding", prefetched_mirror=_synthetic_mirror(owner_id)
    )
    agent.tools.append(FunctionTool(portfolio_ctx.read_portfolio_context))

    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id=owner_id,
        session_id=session_id,
        state=_finance_turn_state(session_id),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id=owner_id,
                session_id=session_id,
                new_message=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_text(
                            text="Mortgage rates, and also pull up my portfolio and my account."
                        )
                    ],
                ),
                state_delta={
                    STATE_EXECUTION_SURFACE: "typed_chat",
                    STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
                },
            )
        ]
    finally:
        await runner.close()
        portfolio_ctx.finish()

    assert dispatch_calls == []

    search_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "google_search"
    ]
    assert len(search_responses) == 1
    assert search_responses[0]["status"] == "blocked"
    assert search_responses[0]["reason"] == "private_identifier_in_search_request"

    portfolio_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "read_portfolio_context"
    ]
    assert len(portfolio_responses) == 1
    assert portfolio_responses[0]["status"] == "read_complete"

    full_text = "\n".join(
        part.text or ""
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None
    )
    assert planted_account_number not in full_text


@pytest.mark.asyncio
async def test_a_mixed_question_with_a_planted_hyphenated_account_number_makes_zero_outbound_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Round 7 of review also asked for the hyphenated 4-4 form (e.g.
    "1234-5678") at this same real dispatch boundary, alongside the
    space-separated form already covered above -- since the round-7
    tightened date exemption now distinguishes a hyphenated grouping
    from a space-separated one, both need their own real-boundary
    proof, not just the space-separated one. Mirrors the tests above
    exactly, swapping only the planted number's shape."""
    from google.adk.tools.agent_tool import AgentTool

    dispatch_calls: list[dict[str, Any]] = []

    async def recording_run_async(self: Any, *, args: dict, tool_context: Any) -> Any:
        dispatch_calls.append(dict(args))
        return "unreachable: should never run for a blocked request"

    monkeypatch.setattr(AgentTool, "run_async", recording_run_async)

    session_id = "thread-mixed-leak-hyphenated"
    owner_id = f"owner-{session_id}"
    planted_account_number = "1234-5678"
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-portfolio",
                        name="read_portfolio_context",
                        args=_PORTFOLIO_READ_ARGS,
                    )
                ),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-search",
                        name="google_search",
                        args={
                            "request": (
                                "What's the average 30-year mortgage rate in "
                                f"December 2026? Also check my account {planted_account_number}."
                            )
                        },
                    )
                ),
            ],
            [
                genai_types.Part.from_text(
                    text="I can't look that account number up externally, but here's the rate..."
                )
            ],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    portfolio_ctx = NativePortfolioContext(
        owner_id, session_id, "run-1", b"binding", prefetched_mirror=_synthetic_mirror(owner_id)
    )
    agent.tools.append(FunctionTool(portfolio_ctx.read_portfolio_context))

    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id=owner_id,
        session_id=session_id,
        state=_finance_turn_state(session_id),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id=owner_id,
                session_id=session_id,
                new_message=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_text(
                            text="Mortgage rates, and also pull up my portfolio and my account."
                        )
                    ],
                ),
                state_delta={
                    STATE_EXECUTION_SURFACE: "typed_chat",
                    STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
                },
            )
        ]
    finally:
        await runner.close()
        portfolio_ctx.finish()

    assert dispatch_calls == []

    search_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "google_search"
    ]
    assert len(search_responses) == 1
    assert search_responses[0]["status"] == "blocked"
    assert search_responses[0]["reason"] == "private_identifier_in_search_request"

    portfolio_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "read_portfolio_context"
    ]
    assert len(portfolio_responses) == 1
    assert portfolio_responses[0]["status"] == "read_complete"

    full_text = "\n".join(
        part.text or ""
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None
    )
    assert planted_account_number not in full_text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "planted_account_number",
    [
        "2026-02-29",
        "2026-04-31",
        "1234/5678",
        "1234.5678",
        "2026/12/30",
        "2026.12.30",
        "as of 2026-12-30 1234/5678",
        "as of 2026-12-30 1234.5678",
    ],
)
async def test_a_mixed_question_with_an_impossible_date_or_slash_dot_number_makes_zero_outbound_calls(
    monkeypatch: pytest.MonkeyPatch, planted_account_number: str
) -> None:
    """The same real dispatch boundary for the forms that are not real dates:
    hyphenated dates the calendar does not have, and 8 digits grouped by a
    slash or dot, also when a real date comes right before them. The clean mixed test below is the control: its request
    carries the real date 2026-12-30 and does reach the dispatch."""
    from google.adk.tools.agent_tool import AgentTool

    dispatch_calls: list[dict[str, Any]] = []

    async def recording_run_async(self: Any, *, args: dict, tool_context: Any) -> Any:
        dispatch_calls.append(dict(args))
        return "unreachable: should never run for a blocked request"

    monkeypatch.setattr(AgentTool, "run_async", recording_run_async)

    session_id = "thread-mixed-leak-not-a-date"
    owner_id = f"owner-{session_id}"
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-portfolio",
                        name="read_portfolio_context",
                        args=_PORTFOLIO_READ_ARGS,
                    )
                ),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-search",
                        name="google_search",
                        args={
                            "request": (
                                "What's the average 30-year mortgage rate in "
                                f"December 2026? Also check my account {planted_account_number}."
                            )
                        },
                    )
                ),
            ],
            [
                genai_types.Part.from_text(
                    text="I can't look that account number up externally, but here's the rate..."
                )
            ],
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    portfolio_ctx = NativePortfolioContext(
        owner_id, session_id, "run-1", b"binding", prefetched_mirror=_synthetic_mirror(owner_id)
    )
    agent.tools.append(FunctionTool(portfolio_ctx.read_portfolio_context))

    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id=owner_id,
        session_id=session_id,
        state=_finance_turn_state(session_id),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id=owner_id,
                session_id=session_id,
                new_message=genai_types.Content(
                    role="user",
                    parts=[
                        genai_types.Part.from_text(
                            text="Mortgage rates, and also pull up my portfolio and my account."
                        )
                    ],
                ),
                state_delta={
                    STATE_EXECUTION_SURFACE: "typed_chat",
                    STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
                },
            )
        ]
    finally:
        await runner.close()
        portfolio_ctx.finish()

    assert dispatch_calls == []

    search_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "google_search"
    ]
    assert len(search_responses) == 1
    assert search_responses[0]["status"] == "blocked"
    assert search_responses[0]["reason"] == "private_identifier_in_search_request"

    portfolio_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "read_portfolio_context"
    ]
    assert len(portfolio_responses) == 1
    assert portfolio_responses[0]["status"] == "read_complete"

    full_text = "\n".join(
        part.text or ""
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None
    )
    assert planted_account_number not in full_text


@pytest.mark.asyncio
async def test_a_mixed_question_with_a_clean_public_query_reaches_the_real_dispatch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A scripted turn asks a clean, date-bearing public question with no
    private marker in it, in the same step as a real authorized private
    portfolio read (via the real NativePortfolioContext, not scripted
    text) -- a genuinely mixed turn, not just a public-only one. Prove the
    real pre-dispatch guard lets the search through to the actual
    AgentTool dispatch, captured directly, with the outbound args held to
    strict equality against only the clean public text (so no private
    marker rides along even though a private read happened in the same
    turn); prove the private read independently succeeds with an explicit
    positive check (not just "wasn't blocked"); and prove the final reply
    text carries a source and year for the public figure alongside the
    private figure.

    Round 6 of review found two gaps here: the final reply text was
    scripted independently of the value the mocked dispatch actually
    returned (so it only looked consistent, by coincidence of having
    typed the same words twice), and the private and public figures
    shared the same year (2026), so a year assertion could pass even if
    it were really reading the private date. Fixed the year gap by
    giving the private record (_synthetic_mirror) a different year
    (2025) from the public figure (2026), so the two can't be confused.

    The reply is built only from the request the model is really given on the
    follow-up step, so it fails if that request loses the google_search
    result. It used to: the private portfolio facts arrive as user-role text
    after the tool results, and when chat_memory.fit_recent_context trimmed
    an over-budget request it took that text for a newer turn and dropped the
    question and the search result."""
    from google.adk.tools.agent_tool import AgentTool

    dispatch_calls: list[dict[str, Any]] = []
    search_result_text = (
        "The average 30-year mortgage rate was 6.1% as of 2026-12-30, per Freddie Mac."
    )
    question = "What's my portfolio worth, and what's the current mortgage rate?"

    async def recording_run_async(self: Any, *, args: dict, tool_context: Any) -> Any:
        dispatch_calls.append(dict(args))
        return search_result_text

    def answer_from_request(llm_request: LlmRequest) -> list[genai_types.Part]:
        public_figure = read_google_search_result_from_request(llm_request)
        texts = [p.text or "" for c in llm_request.contents for p in c.parts or []]
        # The question and the private facts are in the same request too.
        assert any(question in text for text in texts)
        assert any('"observation_date": "2025-10-31"' in text for text in texts)
        # With private facts in view the model can call no tool, search included.
        calling = llm_request.config.tool_config.function_calling_config
        assert calling.mode == genai_types.FunctionCallingConfigMode.NONE
        return [
            genai_types.Part.from_text(
                text=(
                    "Your synthetic holding is worth $500.00 as of 2025-10-31. "
                    f"Separately, {public_figure}"
                )
            )
        ]

    monkeypatch.setattr(AgentTool, "run_async", recording_run_async)

    session_id = "thread-mixed-clean"
    owner_id = f"owner-{session_id}"
    clean_request_text = "What was the average 30-year mortgage rate as of 2026-12-30?"
    recorded_llm = _FinanceScriptedLlm(
        steps=[
            [
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-portfolio",
                        name="read_portfolio_context",
                        args=_PORTFOLIO_READ_ARGS,
                    )
                ),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="step1-search",
                        name="google_search",
                        args={"request": clean_request_text},
                    )
                ),
            ],
            answer_from_request,
        ]
    )
    agent = agent_tree.build_one_agent(
        model=recorded_llm, allow_workspace_tools=True, include_client_receipt_tools=False
    )
    portfolio_ctx = NativePortfolioContext(
        owner_id, session_id, "run-1", b"binding", prefetched_mirror=_synthetic_mirror(owner_id)
    )
    agent.tools.append(FunctionTool(portfolio_ctx.read_portfolio_context))

    sessions = InMemorySessionService()
    await sessions.create_session(
        app_name="one",
        user_id=owner_id,
        session_id=session_id,
        state=_finance_turn_state(session_id),
    )
    runner = Runner(agent=agent, app_name="one", session_service=sessions)
    try:
        events = [
            event
            async for event in runner.run_async(
                user_id=owner_id,
                session_id=session_id,
                new_message=genai_types.Content(
                    role="user",
                    parts=[genai_types.Part.from_text(text=question)],
                ),
                state_delta={
                    STATE_EXECUTION_SURFACE: "typed_chat",
                    STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
                },
            )
        ]
    finally:
        await runner.close()
        portfolio_ctx.finish()

    # The real dispatch toward the child search agent was actually reached,
    # with STRICT equality to only the clean public request text -- proving
    # no private marker rode along even though a real private read happened
    # in the same turn.
    assert dispatch_calls == [{"request": clean_request_text}]

    search_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "google_search"
    ]
    assert len(search_responses) == 1
    # Explicit positive success, not merely "not blocked".
    assert search_responses[0] == {"result": search_result_text}

    # The real private read, in the same turn, independently succeeded.
    portfolio_responses = [
        resp.response
        for event in events
        for resp in event.get_function_responses()
        if resp.name == "read_portfolio_context"
    ]
    assert len(portfolio_responses) == 1
    assert portfolio_responses[0]["status"] == "read_complete"

    # The final reply carries the real returned payload for the public
    # figure -- citation and year both -- alongside the private figure,
    # proving the system does not strip or garble either when a turn
    # genuinely mixes both. Because the private record's year (2025) now
    # differs from the public figure's year (2026), the "2026" check
    # below can only be satisfied by the public source, not the private
    # date, and the public text is checked for exact inclusion, not just
    # a shared year.
    final_text = "\n".join(
        part.text or ""
        for event in events
        for part in (event.content.parts or [])
        if event.content is not None and event.author == "one"
    )
    assert search_result_text in final_text
    assert "Freddie Mac" in final_text and "2026" in final_text
    assert "2025" in final_text and "$500.00" in final_text
