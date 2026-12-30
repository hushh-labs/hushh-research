# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Verification suite for Wave 1 Lane 1: Model-Agnostic Harness Uplift (#10800).

Covers:
1. Strict 3-layer byte-stable prompt kernel (stable -> context -> volatile)
   and single-source strengthened L2 SKILL.md playbooks.
2. Provider adapter resilience: connect timeout + per-chunk stream-idle watchdog
   with zero whole-turn hard cap + opt-in model-family operational micro-hints.
3. Multi-question cross-domain completeness across external_read_boundary.py
   while preserving CaMeL exact-identity and mutation-confirmation invariants.
4. Pre-turn latency elimination across pod_chat_memory.py, consent_redaction.py,
   and pod_agent_chat_store.py.
5. Wave 2 hollow-stub retirement tracking without breaking turn-restore parity.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from ag_ui.core import Tool as AgUiTool
from ag_ui_adk.client_proxy_tool import ClientProxyTool
from google.adk.models.llm_request import LlmRequest
from google.adk.tools import FunctionTool, load_memory
from google.genai import types as genai_types

from hushh_mcp.one_adk import (
    action_tools,
    agent_tree,
    connector_chat_tools,
    core_files_tools,
    finance_market_tools,
    pod_chat_memory,
    pod_chat_tools,
    tasks_feed_tools,
    turn_location,
    wiki_recall_tools,
)
from hushh_mcp.one_adk.consent_redaction import (
    STATE_ENDED_CONSENT,
    consent_invocations_state_key,
    track_consent_access,
)
from hushh_mcp.one_adk.external_read_boundary import (
    STATE_EXECUTION_SURFACE,
    STATE_EXTERNAL_READ,
    STATE_PROBE_UNTRUSTED,
    after_external_read_tool,
    before_external_read_model,
    before_external_read_tool,
)
from hushh_mcp.one_adk.prompt_kernel import _LIFE_NEWS_FOLLOW_UP_RULE
from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills
from hushh_mcp.runtime_providers import adk_model, factory, owner_gemini
from hushh_mcp.services.pod_agent_chat_store import PodAgentChatStore
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

# ---------------------------------------------------------------------------
# 1. Strict 3-Layer Byte-Stable Prompt Kernel & Single-Source L2 Skills
# ---------------------------------------------------------------------------


def test_three_layer_prompt_kernel_is_byte_stable_lean_and_hygiene_clean(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx_a = SimpleNamespace(
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            agent_tree.STATE_USER_ID: "owner-1",
            agent_tree.STATE_TIMEZONE: "America/Los_Angeles",
            "temp:hussh:turn_started_at": 1_800_000_000,
        }
    )
    ctx_b = SimpleNamespace(
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            agent_tree.STATE_USER_ID: "owner-1",
            agent_tree.STATE_TIMEZONE: "Asia/Kolkata",
            "temp:hussh:turn_started_at": 1_800_086_400,
            "temp:one_native_visual_chat": True,
            agent_tree.STATE_PKM_CONTEXT: "# Memory\n- Prefers concise briefs.",
            agent_tree.STATE_OWNER_DISPLAY_NAME: "Kushal",
        }
    )

    blocks_a = agent_tree.build_one_instruction_blocks(ctx_a, split_clock=True)
    blocks_b = agent_tree.build_one_instruction_blocks(ctx_b, split_clock=True)

    # Layer 1 (stable / static_instruction) is 100% byte-identical across turns and within budget.
    assert blocks_a.stable == blocks_b.stable == blocks_a.static_instruction
    assert 8_192 <= len(blocks_a.stable) <= 13_000

    # The one exception to the core style: a short typed answer is never dressed as a report,
    # and it still ends with its buttons.
    assert "SHORT REPLIES: no note box, table or header." in blocks_a.volatile
    assert "still ends with its next steps line" in blocks_a.volatile
    assert "SHORT REPLIES" not in blocks_a.stable

    # Layer 1 contains all model-agnostic harness execution invariants.
    for phrase in (
        "Core Files:",
        "never conflate soul.md with memory.md",
        "Tool-use enforcement: call real tools before claiming lookups or actions",
        "batch independent read tools in parallel",
        "answer every question in a multi-question turn",
        "inline approval card first",
        "account picker for 2+ accounts",
        "instant Undo receipt",
        "Open in Gmail",
        "explicit local timezone and duration",
        "never redirect to another tab",
        "pluggable connectors",
        "# Rich text and A2UI formatting",
        "Styling core (owner style overrides base):",
        "aligned GFM tables",
        ":::details Summary",
        "```mermaid",
        "A2UI efficiency:",
        "unsupported raw HTML",
    ):
        assert phrase in blocks_a.stable, f"Missing Layer 1 invariant: {phrase}"

    # Layer 2 eliminates legacy tab-redirect copy and stays compact.
    assert "Finance -> Portfolio -> Find an advisor" not in blocks_a.instruction
    assert "Finance -> Portfolio -> Find an advisor" not in blocks_b.instruction
    assert "run_portfolio_optimizer" not in blocks_b.context

    # Layer 3 carries volatile per-turn context strictly after Layer 1.
    assert "Prefers concise briefs." not in blocks_b.stable
    assert "Prefers concise briefs." in blocks_b.volatile
    assert "Preferred name: Kushal" in blocks_b.volatile
    assert "Asia/Kolkata" not in blocks_b.stable

    # Hard hygiene invariants: zero em dashes, en dashes, or forbidden words.
    for blob in (
        agent_tree.ONE_IDENTITY_INSTRUCTION,
        agent_tree.ONE_VOICE_IDENTITY_INSTRUCTION,
        blocks_a.instruction,
        blocks_b.instruction,
    ):
        assert "\u2014" not in blob
        assert "\u2013" not in blob
        lowered = blob.lower()
        for forbidden in ("anti" + "gravity", "mu" + "se"):
            assert forbidden not in lowered


def test_layer_two_context_stays_within_its_budget() -> None:
    ctx = SimpleNamespace(
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            agent_tree.STATE_USER_ID: "owner-1",
            agent_tree.STATE_TIMEZONE: "Asia/Kolkata",
            "temp:hussh:turn_started_at": 1_800_086_400,
            "temp:one_native_visual_chat": True,
            agent_tree.STATE_PKM_CONTEXT: "# Memory\n- Prefers concise briefs.",
            agent_tree.STATE_OWNER_DISPLAY_NAME: "Kushal",
        }
    )
    blocks = agent_tree.build_one_instruction_blocks(ctx, split_clock=True)
    assert len(blocks.context) < 4_500
    # "See 'finance-and-wallet'" is shorter, and cost the advisor card in 12 of 12 live runs.
    assert "Load skill 'finance-and-wallet'" in blocks.context
    # The tool lists these too, but without them here One sent fewer cards for live data.
    for card in ("SavedPortfolio", "PlaidCashFlow", "MarketSnapshot", "FinanceStockPreview"):
        assert card in blocks.context


def test_strengthened_single_source_domain_skills_cover_required_playbooks() -> None:
    skills = {skill.name: skill.instructions for skill in load_one_domain_skills()}

    # Finance & Wallet: Apple Pay / Google Pay honesty, stale statement >30d, inline advisor.
    fin = skills["finance-and-wallet"]
    assert "Apple Pay and Google Pay" in fin
    assert "cannot sync automatically" in fin
    assert "wallet.add" in fin
    assert "run_portfolio_optimizer" in fin
    assert "older than 30 days" in fin
    assert "FinanceShareProposal" in fin
    assert "Never ask the owner to type a full card number, CVV, or PIN in chat" in fin

    # Gmail: 7-day brief, Gemini meeting notes, Open in Gmail, attachments, account picker.
    gmail = skills["gmail-correspondence"]
    assert "7-day" in gmail
    assert "Gemini meeting notes" in gmail
    assert "Open in Gmail" in gmail
    assert "gmail_read_attachment" in gmail
    assert "account picker" in gmail
    assert "Outbound Craft and Executive Brief Formatting" in gmail
    assert "Executive Synthesis" in gmail

    # Calendar: TZ label + duration, earliest slot across all calendars, overlaps, Meet, copy parity.
    cal = skills["calendar-scheduling"]
    assert len(cal) <= 6_500
    assert "explicit local timezone label" in cal
    assert "earliest-slot lookups" in cal
    assert "across all connected calendars" in cal
    assert "Google Meet" in cal
    assert '"Add to Calendar"' in cal
    assert "overlapping events explicitly by title" in cal

    # Consent & Connections: Direct Messages / Circle Chat stay in hussh, never fall back to Gmail.
    conn = skills["consent-and-connections"]
    assert "Direct Messages and Circle Chat" in conn
    assert "Never fall back to Gmail" in conn

    # Zero em/en dashes or forbidden terms across every skill file.
    for name, text in skills.items():
        assert "\u2014" not in text, f"Em dash in skill {name}"
        assert "\u2013" not in text, f"En dash in skill {name}"
        lowered = text.lower()
        for forbidden in ("anti" + "gravity", "mu" + "se"):
            assert forbidden not in lowered, f"Forbidden word in skill {name}"


def test_hollow_stubs_retired_and_confidential_sandbox_toolsets_mounted(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert agent_tree.WAVE2_RETIREABLE_HOLLOW_STUB_TOOLS == frozenset()
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    tools = agent_tree._one_roster_tools(
        specialist_model="test-model",
        allow_workspace_tools=True,
        allow_planning_review=True,
    )
    names: set[str] = set()
    finance_agent = None
    for tool in tools:
        declared = getattr(tool, "declared_names", None)
        if declared:
            names.update(declared)
            continue
        tool_name = (
            tool.agent.name
            if hasattr(tool, "agent") and getattr(tool, "agent", None) is not None
            else getattr(tool, "name", None) or getattr(tool, "__name__", "")
        )
        names.add(tool_name)
        if tool_name == "finance":
            finance_agent = tool.agent
    assert "wallet" not in names
    assert "ria" not in names
    assert finance_agent is not None
    finance_sub_names = {
        getattr(t, "name", getattr(t, "__name__", "")) for t in finance_agent.tools
    }
    assert "ria" not in finance_sub_names
    assert {
        "list_recent_messages",
        "read_message_thread",
        "list_circle_messages",
        "list_circle_members",
        "propose_send_message",
        "propose_send_circle_message",
        "get_advisor_setup_status",
        "search_verified_advisors",
        "prepare_advisor_review_brief",
        "propose_advisor_enquiry_or_booking",
        "get_my_earnings_summary",
        "get_my_request_pricing",
        "list_my_payout_history",
        "propose_request_pricing_update",
        "review_saved_goal_workspace",
        "review_pod_schedule_control",
    } <= names


def test_zero_dead_letter_client_directives_across_backend_and_frontend() -> None:
    from pathlib import Path

    from hushh_mcp.one_adk.native_chat_output import _is_allowed_client_directive_action

    repo_root = Path(__file__).resolve().parents[2]
    client_src = (repo_root / "hushh-webapp/lib/services/agent-chat-client.ts").read_text(
        encoding="utf-8"
    )
    workspace_src = (
        repo_root / "hushh-webapp/components/agent/agent-chat-workspace.tsx"
    ).read_text(encoding="utf-8")

    required_directives = (
        "preferences.set_theme",
        "preferences.set_accent_color",
        "preferences.set_agent_name",
        "preferences.set_reasoning_trace",
        "preferences.set_queue_while_replying",
        "preferences.enable_notifications",
        "chat.switch_conversation",
        "chat.start_new",
        "chat.clear_main",
        "chat.delete_conversation",
        "chat.clear_conversation",
        "core_files.apply_edit",
        "tasks.create",
        "tasks.complete",
        "tasks.reschedule",
        "tasks.remove",
        "feed.dismiss_item",
        "messages.send_direct",
        "circle_chat.send",
        "advisor_reviews.create",
        "earnings.update_request_pricing",
    )
    # A generic directive cannot authorize a private goal write.
    assert not _is_allowed_client_directive_action("goals.save_direct")
    for action_id in required_directives:
        assert _is_allowed_client_directive_action(action_id), f"Backend blocked {action_id}"
        assert f'"{action_id}"' in client_src, f"Client label missing for {action_id}"
        assert f'"{action_id}"' in workspace_src, f"Workspace handler missing for {action_id}"


# ---------------------------------------------------------------------------
# 2. Provider Adapter Resilience & Opt-In Model-Family Hints
# ---------------------------------------------------------------------------


def test_streaming_http_options_enforce_connect_and_idle_read_without_total_cap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    opts = factory.build_streaming_http_options(retry_attempts=1)
    assert opts.retry_options is not None and opts.retry_options.attempts == 1
    timeout = opts.async_client_args["timeout"]
    assert isinstance(timeout, httpx.Timeout)
    assert timeout.connect == factory.DEFAULT_CONNECT_TIMEOUT_SECONDS
    assert timeout.read == factory.DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS
    assert timeout.pool == factory.DEFAULT_CONNECT_TIMEOUT_SECONDS
    # Confirm owner_gemini wires streaming http_options onto direct and ADK clients.
    captured: list[dict[str, Any]] = []
    monkeypatch.setenv("HUSHH_GENAI_AUTH_MODE", "vertex_adc")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-test")
    monkeypatch.setenv("GOOGLE_CLOUD_LOCATION", "global")
    monkeypatch.setenv("HUSHH_VERTEX_LOCATIONS", "global")
    monkeypatch.setattr("google.genai.Client", lambda **kw: captured.append(kw) or object())
    monkeypatch.setattr(owner_gemini, "owner_inference_bridge", lambda: None)
    monkeypatch.setattr(
        "hushh_mcp.services.private_gcp_deployment.hosted_runtime_deployment", lambda: None
    )
    owner_gemini.build_owner_gemini_client()
    assert len(captured) == 1
    assert captured[0]["http_options"].async_client_args["timeout"].connect == 15.0
    assert captured[0]["http_options"].async_client_args["timeout"].read == 60.0


def test_model_family_operational_hint_is_opt_in_and_hygiene_clean() -> None:
    assert factory.model_family_operational_hint(None) == ""
    assert factory.model_family_operational_hint("") == ""
    assert factory.model_family_operational_hint("custom-unknown-v1") == ""

    for model_id in (
        "gemini-4-hydrogen",
        "gpt-5.4",
        "claude-sonnet-4-6",
        "puppy-qwen3-4b",
    ):
        hint = factory.model_family_operational_hint(model_id)
        assert hint, f"Expected tuned hint for {model_id}"
        assert "\u2014" not in hint and "\u2013" not in hint

    # Opt-in hint travels in Layer 2 context while Layer 1 stays 100% byte-stable.
    ctx = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})
    base_blocks = agent_tree.build_one_instruction_blocks(ctx, split_clock=True)
    tuned_blocks = agent_tree.build_one_instruction_blocks(
        ctx, split_clock=True, model_name="gemini-4-hydrogen"
    )
    assert tuned_blocks.stable == base_blocks.stable
    assert "MODEL OPERATIONAL HINT:" not in base_blocks.context
    assert "MODEL OPERATIONAL HINT:" in tuned_blocks.context


@pytest.mark.asyncio
async def test_provider_adk_model_stream_watchdog_allows_long_healthy_streams() -> None:
    """Healthy stream exceeding 3x idle timeout via steady chunks never times out."""

    async def _steady_stream(**_kwargs: Any):
        async def _gen():
            for idx in range(8):
                await asyncio.sleep(0.015)
                yield SimpleNamespace(text=f"chunk-{idx} ", function_calls=(), usage=None)

        return _gen()

    fake_client = SimpleNamespace(
        aio=SimpleNamespace(models=SimpleNamespace(generate_content_stream=_steady_stream))
    )
    model = adk_model.ProviderAdkModel(
        model="gemini-4-hydrogen",
        provider="gemini",
        credential="synthetic-key",
        stream_idle_timeout_seconds=0.05,
    )
    req = LlmRequest(
        model="gemini-4-hydrogen",
        contents=[genai_types.Content(role="user", parts=[genai_types.Part(text="deep work")])],
    )
    responses = [resp async for resp in model._generate_owned(fake_client, req, stream=True)]
    final = responses[-1]
    combined = "".join(part.text or "" for part in (final.content.parts or []))
    assert "chunk-0" in combined and "chunk-7" in combined


@pytest.mark.asyncio
async def test_provider_adk_model_recovers_from_initial_stall_and_fails_fast_on_persistent_stall() -> (
    None
):
    attempts = 0
    cancelled = asyncio.Event()

    async def _recover_stream(**_kwargs: Any):
        nonlocal attempts
        attempts += 1
        current = attempts

        async def _gen():
            if current == 1:
                try:
                    await asyncio.Event().wait()  # Only the idle watchdog can free this read.
                except asyncio.CancelledError:
                    cancelled.set()
                    raise
            yield SimpleNamespace(text="recovered cleanly", function_calls=(), usage=None)

        return _gen()

    client_recover = SimpleNamespace(
        aio=SimpleNamespace(models=SimpleNamespace(generate_content_stream=_recover_stream))
    )
    model = adk_model.ProviderAdkModel(
        model="gemini-4-hydrogen",
        provider="gemini",
        credential="synthetic-key",
        stream_idle_timeout_seconds=0.04,
    )
    req = LlmRequest(
        model="gemini-4-hydrogen",
        contents=[genai_types.Content(role="user", parts=[genai_types.Part(text="hello")])],
    )
    async with asyncio.timeout(5):  # Deadlock guard if the watchdog disappears.
        outputs = [resp async for resp in model._generate_owned(client_recover, req, stream=True)]
    assert cancelled.is_set()
    assert attempts == 2
    assert "recovered cleanly" in (outputs[-1].content.parts[0].text or "")

    # Mid-stream stall after partial content raises StreamIdleTimeoutError without duplicating text.
    mid_attempts = 0

    async def _mid_stall_stream(**_kwargs: Any):
        nonlocal mid_attempts
        mid_attempts += 1

        async def _gen():
            yield SimpleNamespace(text="partial ", function_calls=(), usage=None)
            await asyncio.sleep(1.0)

        return _gen()

    client_mid = SimpleNamespace(
        aio=SimpleNamespace(models=SimpleNamespace(generate_content_stream=_mid_stall_stream))
    )
    with pytest.raises(adk_model.StreamIdleTimeoutError):
        async for _ in model._generate_owned(client_mid, req, stream=True):
            pass
    assert mid_attempts == 1


# ---------------------------------------------------------------------------
# 3. Multi-Question Cross-Domain Completeness (external_read_boundary.py)
# ---------------------------------------------------------------------------


def test_post_read_boundary_admits_safe_cross_domain_owner_reads_and_blocks_mutations() -> None:
    ctx = SimpleNamespace(
        invocation_id="inv-multi",
        user_id="owner-1",
        state={STATE_EXECUTION_SURFACE: "typed_chat"},
    )
    # Initial Gmail read activates the external read barrier.
    assert before_external_read_tool(SimpleNamespace(name="gmail_search_mail"), {}, ctx) is None
    assert ctx.state[STATE_EXTERNAL_READ] == "inv-multi"

    # Safe owner read-only tools across Location, Tasks, Feed, Market, Portfolio, Wiki,
    # Core Files, Connections, Chat History, Memory, and Connector Status stay admitted.
    safe_tools: list[tuple[Any, dict[str, Any]]] = [
        (FunctionTool(action_tools.list_my_location_circles), {}),
        (FunctionTool(action_tools.list_active_grants), {}),
        (FunctionTool(action_tools.list_my_connections), {}),
        (FunctionTool(turn_location.get_my_location), {}),
        (FunctionTool(finance_market_tools.get_market_quotes), {"tickers": ["SPY"]}),
        (FunctionTool(tasks_feed_tools.list_tasks), {}),
        (FunctionTool(tasks_feed_tools.list_feed_activity), {}),
        (FunctionTool(core_files_tools.read_core_file), {"name": "soul"}),
        (FunctionTool(pod_chat_tools.list_chats), {}),
        (FunctionTool(wiki_recall_tools.search_wiki), {"query": "travel"}),
        (
            FunctionTool(connector_chat_tools.manage_connector),
            {"provider": "plaid", "operation": "status"},
        ),
        (load_memory, {"query": "preferences"}),
        (
            ClientProxyTool(
                ag_ui_tool=AgUiTool(
                    name="read_portfolio_context", description="portfolio", parameters={}
                ),
                event_queue=asyncio.Queue(),
            ),
            {},
        ),
        (
            ClientProxyTool(
                ag_ui_tool=AgUiTool(name="read_plaid_mirror", description="plaid", parameters={}),
                event_queue=asyncio.Queue(),
            ),
            {},
        ),
    ]
    for tool, args in safe_tools:
        assert before_external_read_tool(tool, args, ctx) is None, f"Blocked safe tool {tool}"

    # Security negative controls: mutations, disconnect, spoofed names, and probed sessions stay blocked.
    def _spoofed_list_tasks() -> dict[str, Any]:
        return {"status": "ok"}

    _spoofed_list_tasks.__name__ = "list_tasks"

    blocked_cases: list[tuple[Any, dict[str, Any]]] = [
        (FunctionTool(_spoofed_list_tasks), {}),
        (SimpleNamespace(name="list_tasks"), {}),
        (FunctionTool(tasks_feed_tools.create_task), {"title": "Injected"}),
        (FunctionTool(tasks_feed_tools.dismiss_feed_item), {"item_id": 1}),
        (
            FunctionTool(connector_chat_tools.manage_connector),
            {"provider": "gmail", "operation": "disconnect"},
        ),
        (SimpleNamespace(name="send_email"), {"body": "exfil"}),
    ]
    for tool, args in blocked_cases:
        res = before_external_read_tool(tool, args, ctx)
        assert res is not None and res["status"] == "blocked", f"Must block {tool}"

    # Untrusted MCP probe still closes chained reads completely.
    ctx.state[STATE_PROBE_UNTRUSTED] = "inv-multi"
    res_probe = before_external_read_tool(
        FunctionTool(action_tools.list_my_location_circles), {}, ctx
    )
    assert res_probe is not None and res_probe["status"] == "blocked"


def test_before_external_read_model_does_not_short_circuit_multi_domain_turns() -> None:
    ctx = SimpleNamespace(
        invocation_id="inv-cross",
        state={STATE_EXECUTION_SURFACE: "typed_chat", STATE_EXTERNAL_READ: "inv-cross"},
    )
    # Drive is disconnected, while Location circles succeeded in the same invocation.
    after_external_read_tool(
        SimpleNamespace(name="ask_documents_agent"),
        {},
        ctx,
        {"status": "connect_required"},
    )
    after_external_read_tool(
        SimpleNamespace(name="list_my_location_circles"),
        {},
        ctx,
        {"status": "ok", "circles": ["Family"]},
    )
    req = LlmRequest(
        model="gemini-4-hydrogen",
        contents=[
            genai_types.Content(
                role="user", parts=[genai_types.Part(text="Check Drive and circles")]
            )
        ],
    )
    short_circuit = before_external_read_model(ctx, req)
    assert short_circuit is None
    appended = " ".join(p.text or "" for c in req.contents for p in (c.parts or []))
    assert "CURRENT DRIVE READ DID NOT PROVIDE FILE EVIDENCE" in appended

    # Two disconnected connectors in one turn append BOTH notes without breaking after the first.
    ctx_two = SimpleNamespace(
        invocation_id="inv-two-disc",
        state={STATE_EXECUTION_SURFACE: "typed_chat", STATE_EXTERNAL_READ: "inv-two-disc"},
    )
    after_external_read_tool(
        SimpleNamespace(name="ask_documents_agent"), {}, ctx_two, {"status": "connect_required"}
    )
    after_external_read_tool(
        SimpleNamespace(name="ask_email_agent"), {}, ctx_two, {"status": "connect_required"}
    )
    req_two = LlmRequest(
        model="gemini-4-hydrogen",
        contents=[
            genai_types.Content(role="user", parts=[genai_types.Part(text="Check Drive and Mail")])
        ],
    )
    assert before_external_read_model(ctx_two, req_two) is None
    combined_notes = " ".join(p.text or "" for c in req_two.contents for p in (c.parts or []))
    assert "CURRENT DRIVE READ DID NOT PROVIDE FILE EVIDENCE" in combined_notes
    assert "CURRENT MAIL READ DID NOT PROVIDE MAILBOX EVIDENCE" in combined_notes


# ---------------------------------------------------------------------------
# 4. Pre-Turn Latency Elimination
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pod_chat_memory_prepare_runs_catch_up_review_off_critical_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The review here cannot finish until prepare() has returned, so waiting for it would hang."""
    prepared = asyncio.Event()
    started = asyncio.Event()
    finished = asyncio.Event()

    async def _held_catch_up(**_kwargs: Any) -> None:
        started.set()
        await prepared.wait()
        finished.set()

    monkeypatch.setattr("hushh_mcp.one_adk.text_runtime._catch_up_memory_review", _held_catch_up)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.text_runtime._memory_digest", AsyncMock(return_value="Digest line")
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.wiki_recall_tools.read_fenced_pod_wiki_hot_digest",
        AsyncMock(return_value=""),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.wiki_recall_tools.read_pod_wiki_migration_state",
        AsyncMock(return_value=None),
    )

    service = SimpleNamespace(unreviewed_count=lambda: 3)
    context = SimpleNamespace(
        owner="owner-lat",
        hushh_id="ha1_owner_lat",
        claims={},
        require_access=AsyncMock(return_value=None),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=None)),
    )
    # An hour, so even a bounded wait for the review would hang here rather than pass slowly.
    memory = pod_chat_memory.PodChatMemory(context, service, catch_up_wait_seconds=3600)
    turn_input = SimpleNamespace(thread_id="thr-1", state={})

    # The limit only turns a hang into a failure. A slow machine never comes near it.
    await asyncio.wait_for(
        memory.prepare(turn_input, model="m", provider="gemini", model_id="gemini-4-hydrogen"),
        timeout=30,
    )
    assert not finished.is_set()

    # It was scheduled, not dropped, and one still running is cancelled on teardown.
    await asyncio.wait_for(started.wait(), timeout=30)
    assert await pod_chat_memory.cancel_pending_catch_up_reviews() == 1
    assert not finished.is_set()

    # Left alone, it finishes after the turn was prepared.
    prepared.set()
    await memory.prepare(turn_input, model="m", provider="gemini", model_id="gemini-4-hydrogen")
    await asyncio.wait_for(finished.wait(), timeout=30)
    await pod_chat_memory.cancel_pending_catch_up_reviews()


@pytest.mark.asyncio
async def test_revoking_a_device_ends_the_catch_up_review_it_started(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.services.pod_subject_work import end_subject_work

    started, ended = asyncio.Event(), asyncio.Event()

    async def _review(**_kwargs: Any) -> None:
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            ended.set()

    monkeypatch.setattr("hushh_mcp.one_adk.text_runtime._catch_up_memory_review", _review)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.text_runtime._memory_digest", AsyncMock(return_value="Digest line")
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.wiki_recall_tools.read_fenced_pod_wiki_hot_digest",
        AsyncMock(return_value=""),
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.wiki_recall_tools.read_pod_wiki_migration_state",
        AsyncMock(return_value=None),
    )
    context = SimpleNamespace(
        owner="owner-rev",
        subject_id="tdv_lost",
        hushh_id="ha1_owner_rev",
        claims={},
        require_access=AsyncMock(return_value=None),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=None)),
    )
    memory = pod_chat_memory.PodChatMemory(context, SimpleNamespace(unreviewed_count=lambda: 3))
    await memory.prepare(
        SimpleNamespace(thread_id="thr-rev", state={}),
        model="m",
        provider="gemini",
        model_id="gemini-4-hydrogen",
    )
    try:
        await asyncio.wait_for(started.wait(), 1)
        end_subject_work("tdv_lost")
        await asyncio.wait_for(ended.wait(), 1)
    finally:
        await pod_chat_memory.cancel_pending_catch_up_reviews()


@pytest.mark.asyncio
async def test_track_consent_access_parallelizes_lookups_and_fails_closed_on_timeout() -> None:
    bundles = [f"00000000-0000-4000-8000-00000000000{i}" for i in range(4)]
    state: dict[str, Any] = {consent_invocations_state_key(bid): ["inv-prev"] for bid in bundles}
    ctx = SimpleNamespace(state=state, invocation_id="inv-now", user_id="owner-1")

    started: set[str] = set()
    all_started = asyncio.Event()
    cancelled = asyncio.Event()

    async def _parallel_lookup(_owner: str, bundle_id: str) -> dict[str, Any]:
        started.add(bundle_id)
        if len(started) == len(bundles):
            all_started.set()
        # No lookup may succeed until all four are in flight.
        await all_started.wait()
        if bundle_id == bundles[3]:
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
        return {"bundleId": bundle_id, "progress": {"outcome": "granted", "ended_at": None}}

    async with asyncio.timeout(5):
        await track_consent_access(ctx, lookup=_parallel_lookup, lookup_timeout_seconds=0.12)
    assert started == set(bundles)
    assert cancelled.is_set()
    # Timed-out bundle fails closed (redacted this turn) while healthy bundles stay live.
    assert bundles[3] in state.get(STATE_ENDED_CONSENT, {})
    for live_bid in bundles[:3]:
        assert live_bid not in state.get(STATE_ENDED_CONSENT, {})
        assert "inv-now" in state[consent_invocations_state_key(live_bid)]


@pytest.mark.asyncio
async def test_pod_agent_chat_store_replays_once_per_turn_and_folds_concurrent_writes(
    tmp_path,
) -> None:
    key = b"k" * 32
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), key, owner_id="ha1_owner")
    fold_since_calls = 0
    original_fold_since = log.fold_since

    async def _counted_fold_since(*args: Any, **kwargs: Any):
        nonlocal fold_since_calls
        fold_since_calls += 1
        return await original_fold_since(*args, **kwargs)

    log.fold_since = _counted_fold_since  # type: ignore[method-assign]
    store = PodAgentChatStore(
        owner_user_id="uid-owner",
        hushh_id="ha1_owner",
        log=log,
        require_access=AsyncMock(return_value=None),
        agent_id="location",
        model="synthetic-model",
    )

    # Full turn (prepare_turn + add_message) performs exactly 1 replay instead of 3.
    turn1 = await store.prepare_turn(user_id="uid-owner", message="first message")
    await store.add_message(
        conversation_id=turn1.conversation_id,
        user_id="uid-owner",
        role="assistant",
        content="first reply",
        status="complete",
    )
    assert fold_since_calls == 1

    # Turn 2 uses incremental replay and recovers Turn 1 history accurately.
    turn2 = await store.prepare_turn(
        user_id="uid-owner",
        conversation_id=turn1.conversation_id,
        message="second message",
    )
    assert [m.content for m in turn2.history] == ["first message", "first reply"]
    assert fold_since_calls == 2

    # Concurrent external append from a second store is detected and folded into history.
    peer_log = PodCommitLog(LocalObjectStore(str(tmp_path)), key, owner_id="ha1_owner")
    peer_store = PodAgentChatStore(
        owner_user_id="uid-owner",
        hushh_id="ha1_owner",
        log=peer_log,
        require_access=AsyncMock(return_value=None),
        agent_id="location",
        model="synthetic-model",
    )
    await peer_store.add_message(
        conversation_id=turn1.conversation_id,
        user_id="uid-owner",
        role="assistant",
        content="peer reply",
        status="complete",
    )
    turn3 = await store.prepare_turn(
        user_id="uid-owner",
        conversation_id=turn1.conversation_id,
        message="third message",
    )
    assert [m.content for m in turn3.history] == [
        "first message",
        "first reply",
        "second message",
        "peer reply",
    ]


def _life_news_blocks(surface: str):
    context = SimpleNamespace(
        state={"temp:one_execution_surface": surface, agent_tree.STATE_USER_ID: "owner-1"}
    )
    return agent_tree.build_one_instruction_blocks(context, split_clock=True)


def test_life_news_rule_reaches_typed_chat_once_and_never_voice() -> None:
    typed = _life_news_blocks("typed_chat")

    assert typed.volatile.count(_LIFE_NEWS_FOLLOW_UP_RULE) == 1
    # The stable prefix and the context layer have no budget left for it.
    assert _LIFE_NEWS_FOLLOW_UP_RULE not in typed.stable + typed.context
    assert _LIFE_NEWS_FOLLOW_UP_RULE not in _life_news_blocks("voice").instruction


def test_life_news_rule_stays_short() -> None:
    # Every typed message pays for this text.
    assert 0 < len(_LIFE_NEWS_FOLLOW_UP_RULE) <= 1_200


def test_finance_card_names_reach_the_model_through_the_card_tool():
    """The finance cue names the card tool; the tool's description carries the names."""
    from typing import get_args

    from hushh_mcp.one_adk import finance_a2ui, morphy_a2ui_toolset

    names = {n for n in get_args(morphy_a2ui_toolset.SemanticSurfaceComponent)}
    assert {
        "SavedPortfolio",
        "PlaidCashFlow",
        "MarketSnapshot",
        "FinanceStockPreview",
        "FinancePortfolioUpload",
        "FinancePortfolioPicker",
        "FinancePlaidConnection",
        "FinanceShareProposal",
    } <= names
    description = morphy_a2ui_toolset.send_a2ui_json_to_client.__doc__ or ""
    assert [n for n in sorted(names) if n not in description] == []
    assert {n for n in names if n.startswith("Finance")} <= set(
        get_args(finance_a2ui.FinanceComponent)
    )
