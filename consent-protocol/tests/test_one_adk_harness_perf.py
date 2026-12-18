"""Tests for ADK 2.14 harness performance optimizations and lifecycle guarantees."""

from __future__ import annotations

import asyncio
import json
import logging
from contextlib import nullcontext
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from ag_ui.core import RunFinishedEvent, TextMessageContentEvent
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.events import Event
from google.adk.events.event_actions import EventActions
from google.adk.models.google_llm import Gemini
from google.adk.models.llm_request import LlmRequest
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.adk.tools.base_tool import BaseTool
from google.genai import types as genai_types

from hushh_mcp.one_adk import pod_agui_lifetime as pod
from hushh_mcp.one_adk.agui_turn_timing import TimedADKAgent
from hushh_mcp.one_adk.chat_adk_app import _adk_context_cache_config, build_chat_adk_app
from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output
from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
from hushh_mcp.one_adk.tool_scoping import scope_leaf_tools_before_model
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission, PodUpgradeInProgress
from tests.helpers.agui_lifetime import DETACHED_ANSWER, _input, _slow_answer_agent


async def test_stream_throttles_per_token_access_checks_but_checks_terminal_events(monkeypatch):
    monkeypatch.setattr(pod, "ADMISSION", PodUpgradeAdmission(log_resolver=lambda: None))
    monkeypatch.setattr(pod, "pod_incarnation", lambda: "synthetic")
    require_access = AsyncMock()
    agent = pod.PodTimedADKAgent.__new__(pod.PodTimedADKAgent)
    agent.close = AsyncMock()
    agent.configure_pod_turn(require_access=require_access, runtime_scope=nullcontext)

    async def sdk(self, input):
        for i in range(40):
            yield TextMessageContentEvent(message_id=f"m-{i}", delta="x")
        yield RunFinishedEvent(thread_id=input.thread_id, run_id=input.run_id)

    monkeypatch.setattr(TimedADKAgent, "run", sdk)
    events = [event async for event in agent.run(_input())]
    assert len(events) == 41
    # Initial pre-stream check + 1st delta + terminal RUN_FINISHED = 3 calls (not 42).
    assert require_access.await_count <= 4


async def test_post_run_runs_in_settle_after_run_finished_while_holding_admission(monkeypatch):
    admission = PodUpgradeAdmission(log_resolver=lambda: None)
    monkeypatch.setattr(pod, "ADMISSION", admission)
    monkeypatch.setattr(pod, "pod_incarnation", lambda: "synthetic")
    ran_after_yield: list[int] = []
    yielded_finished = False
    post_started, post_release = asyncio.Event(), asyncio.Event()

    async def after_snapshot(_input):
        assert not yielded_finished

    async def post_memory(_input):
        assert yielded_finished
        post_started.set()
        await post_release.wait()
        ran_after_yield.append((await admission.status(incarnation="synthetic"))["activeWork"])

    async def sdk(self, input):
        yield RunFinishedEvent(thread_id=input.thread_id, run_id=input.run_id)

    monkeypatch.setattr(TimedADKAgent, "run", sdk)
    agent = pod.PodTimedADKAgent.__new__(pod.PodTimedADKAgent)
    agent.close = AsyncMock()
    agent.configure_pod_turn(
        require_access=AsyncMock(),
        runtime_scope=nullcontext,
        after_run=after_snapshot,
        post_run=post_memory,
    )

    turn_input = _input()
    iterator = agent.run(turn_input)
    event = await anext(iterator)
    assert isinstance(event, RunFinishedEvent)
    yielded_finished = True
    assert not post_started.is_set()

    # Stream settlement completes immediately without blocking on detached post_run,
    # releasing the thread lock while retaining upgrade admission until post_run settles.
    finishing = asyncio.create_task(iterator.aclose())
    await asyncio.wait_for(finishing, 2)
    await asyncio.wait_for(post_started.wait(), 2)
    assert turn_input.thread_id not in pod._ACTIVE_THREADS
    assert (await admission.status(incarnation="synthetic"))["activeWork"] == 1

    # A back-to-back follow-up turn on the same thread succeeds immediately (no POD_CHAT_BUSY).
    second_agent = pod.PodTimedADKAgent.__new__(pod.PodTimedADKAgent)
    second_agent.close = AsyncMock()
    second_agent.configure_pod_turn(
        require_access=AsyncMock(),
        runtime_scope=nullcontext,
    )
    second_events = [evt async for evt in second_agent.run(turn_input)]
    assert len(second_events) == 1
    assert isinstance(second_events[0], RunFinishedEvent)

    post_release.set()
    if pod._POST_RUN_TASKS:
        await asyncio.wait_for(asyncio.gather(*tuple(pod._POST_RUN_TASKS)), 2)
    assert ran_after_yield == [1]
    assert (await admission.status(incarnation="synthetic"))["activeWork"] == 0


async def test_native_runner_streams_and_settles_with_chat_app():
    sessions = InMemorySessionService()
    app = build_chat_adk_app(_slow_answer_agent(delay=0), app_name="one_native_probe")
    session = await sessions.create_session(app_name=app.name, user_id="review_fixture")
    runner = Runner(app=app, session_service=sessions)
    require_access = AsyncMock()
    admission = PodUpgradeAdmission(log_resolver=lambda: None)

    async def save():
        assert (await admission.status(incarnation="native-probe"))["activeWork"] == 1

    snapshot = AsyncMock(side_effect=save)

    def open_fixture():
        return runner.run_async(
            user_id=session.user_id,
            session_id=session.id,
            new_message=genai_types.Content(
                role="user", parts=[genai_types.Part(text="Show my holdings")]
            ),
            run_config=RunConfig(streaming_mode=StreamingMode.SSE),
        )

    try:
        stream = native_chat_frames(
            open_fixture,
            owner_id=session.user_id,
            conversation_id=session.id,
            require_access=require_access,
            settle=snapshot,
            admission=admission,
            incarnation="native-probe",
            announce_start=True,
        )
        events = []
        settling = []
        async for frame in stream:
            if frame.startswith(b"event: start"):
                continue
            if frame.startswith(b"event: settling"):
                settling.append(json.loads(frame.removeprefix(b"event: settling\ndata: ")))
                continue
            if frame.startswith(b"event: done"):
                snapshot.assert_awaited_once()
                break
            events.append(json.loads(frame.removeprefix(b"data: ")))
        else:
            raise AssertionError("The native stream ended without a completion frame")
        await stream.aclose()
    finally:
        await runner.close()
    assert any(event["author"] == "one" and event.get("partial") for event in events)
    assert settling == [{"messageId": events[-1]["id"]}]
    settled = await sessions.get_session(
        app_name=app.name, user_id=session.user_id, session_id=session.id
    )
    assert settled is not None
    texts = [
        part.text for event in settled.events if event.content for part in event.content.parts or []
    ]
    assert DETACHED_ANSWER in texts
    assert "working" not in texts


async def test_native_runner_projects_real_browser_hand_receipt_with_adk_generated_ids(monkeypatch):
    from google.adk.agents import LlmAgent
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.one_adk.computer_use_agent import browser_task_invocation, start_browser_task
    from tests.helpers.pod_browser import task_runtime_fixture

    class Provider(BaseLlm):
        calls: int = 0

        async def generate_content_async(self, llm_request, stream=False):
            self.calls += 1
            part = (
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        name="start_browser_task",
                        args={
                            "request_id": "native-browser-1",
                            "goal": "Open the requested private page.",
                            "allowed_origins": ["https://example.com"],
                        },
                    )
                )
                if self.calls == 1
                else genai_types.Part(text="Browser task prepared.")
            )
            yield LlmResponse(content=genai_types.Content(role="model", parts=[part]))

    fixture = task_runtime_fixture(monkeypatch)
    app = build_chat_adk_app(
        LlmAgent(
            name="one", model=Provider(model="synthetic-provider"), tools=[start_browser_task]
        ),
        app_name="native_browser_probe",
    )
    sessions = InMemorySessionService()
    session = await sessions.create_session(app_name=app.name, user_id="owner")
    admission = PodUpgradeAdmission(log_resolver=lambda: None)
    settled = AsyncMock()
    identities = []

    async with Runner(app=app, session_service=sessions) as runner:

        async def open_fixture():
            async for event in runner.run_async(
                user_id=session.user_id,
                session_id=session.id,
                new_message=genai_types.Content(
                    role="user", parts=[genai_types.Part(text="Open the selected page")]
                ),
                run_config=RunConfig(streaming_mode=StreamingMode.SSE),
            ):
                identities.extend(
                    (event.invocation_id, response.id, response.response)
                    for response in event.get_function_responses()
                    if response.name == "start_browser_task"
                )
                yield event

        try:
            with browser_task_invocation(fixture.runtime, fixture.owner):
                frames = [
                    frame
                    async for frame in native_chat_frames(
                        open_fixture,
                        owner_id=session.user_id,
                        conversation_id=session.id,
                        require_access=AsyncMock(),
                        settle=settled,
                        admission=admission,
                        incarnation="native-browser",
                    )
                ]
            assert len(identities) == 1
            invocation_id, call_id, result = identities[0]
            assert invocation_id and call_id.startswith("adk-")
            assert result["status"] == "accepted"
            receipts = [
                json.loads(block.removeprefix(b"event: browser_task\ndata: "))
                for frame in frames
                for block in frame.split(b"\n\n")
                if block.startswith(b"event: browser_task\ndata: ")
            ]
            assert receipts == [
                {
                    "invocationId": invocation_id,
                    "toolCallId": call_id,
                    "status": "accepted",
                    "binding": {
                        "owner_id": "owner",
                        "task_id": result["binding"]["task_id"],
                    },
                }
            ]
            assert frames[-1] == b"event: done\ndata: {}\n\n"
            settled.assert_awaited_once()
            assert fixture.launcher.calls == 0  # Discovery never approves screen processing.
            assert fixture.admission._states["epoch"].active == 1
            assert (await admission.status(incarnation="native-browser"))["activeWork"] == 0
        finally:
            await fixture.runtime.drain()


def _native_browser_receipt_event():
    return Event(
        author="one",
        invocation_id="invocation:1",
        content=genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id="call:1",
                        name="start_browser_task",
                        response={
                            "status": "accepted",
                            "binding": {"owner_id": "owner", "task_id": "browser_" + "a" * 32},
                        },
                    )
                )
            ],
        ),
    )


def test_native_browser_receipt_is_closed_metadata_and_preserves_visible_text():
    event = _native_browser_receipt_event()
    response = event.content.parts[0].function_response.response
    response.update({"url": "https://private.example", "password": "PRIVATE_CREDENTIAL"})
    response["binding"]["token"] = "PRIVATE_GRANT"
    event.content.role = "model"
    event.content.parts.extend(
        [
            genai_types.Part(text="Visible answer"),
            genai_types.Part.from_function_call(
                name="start_browser_task", args={"goal": "PRIVATE_ARGUMENT"}
            ),
        ]
    )
    frame = encode_native_chat_output(event)
    receipt, visible, _ = frame.split(b"\n\n")
    assert json.loads(receipt.removeprefix(b"event: browser_task\ndata: ")) == {
        "invocationId": "invocation:1",
        "toolCallId": "call:1",
        "status": "accepted",
        "binding": {"owner_id": "owner", "task_id": "browser_" + "a" * 32},
    }
    assert json.loads(visible.removeprefix(b"data: "))["content"]["parts"] == [
        {"text": "Visible answer"}
    ]
    assert b"PRIVATE_" not in frame and b"private.example" not in frame


@pytest.mark.parametrize(
    "fault",
    [
        "refused",
        "missing_binding",
        "bad_task",
        "empty_owner",
        "large_owner",
        "missing_call",
        "bad_call",
        "missing_invocation",
        "foreign_agent",
        "partial",
        "other_tool",
    ],
)
def test_native_browser_receipt_refuses_unaccepted_or_uncorrelated_output(fault):
    event = _native_browser_receipt_event()
    response = event.content.parts[0].function_response
    if fault == "refused":
        response.response["status"] = "blocked"
    elif fault == "missing_binding":
        response.response.pop("binding")
    elif fault == "bad_task":
        response.response["binding"]["task_id"] = "arbitrary-task"
    elif fault == "empty_owner":
        response.response["binding"]["owner_id"] = ""
    elif fault == "large_owner":
        response.response["binding"]["owner_id"] = "a" * 257
    elif fault == "missing_call":
        response.id = None
    elif fault == "bad_call":
        response.id = "private\ncall"
    elif fault == "missing_invocation":
        event.invocation_id = ""
    elif fault == "foreign_agent":
        event.author = "computer_use"
    elif fault == "partial":
        event.partial = True
    else:
        response.name = "unrelated_tool"
    assert encode_native_chat_output(event) == b""


async def test_dev_finance_presenter_streams_catalog_offers_with_the_installed_adk(monkeypatch):
    from google.adk.agents import LlmAgent
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse

    from hushh_mcp.one_adk.chat_adk_app import build_native_visual_chat_app
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.finance_a2ui import STATE_DEV_FINANCE_VISUALS, send_a2ui_json_to_client
    from hushh_mcp.one_adk.native_chat_output import A2UI_TOOL_NAME, STATE_NATIVE_VISUAL_CHAT
    from hushh_mcp.one_adk.state_keys import STATE_USER_ID
    from hushh_mcp.services.generated_contracts import generated_contract_path

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    selected = (
        [
            {"component": "SavedPortfolio", "section": section}
            for section in ("holdings", "allocation", "performance", "sources")
        ]
        + [
            {"component": "MarketSnapshot", "view": view}
            for view in ("gainers", "losers", "movers")
        ]
        + [
            {"component": "FinanceStockPreview", "ticker": "TEST"},
            {"component": "FinancePortfolioUpload"},
            {"component": "FinancePortfolioPicker", "mode": "switch"},
            {"component": "FinancePortfolioPicker", "mode": "delete"},
            {"component": "FinancePlaidConnection"},
            {"component": "FinanceShareProposal", "audience": "connection"},
            {"component": "FinanceShareProposal", "audience": "verified_advisor"},
            {"component": "FinanceShareProposal", "audience": "received"},
        ]
    )
    submitted = selected + [{"component": "FinanceStockPreview", "ticker": "link://invalid"}]

    class FinanceModel(BaseLlm):
        called: bool = False

        async def generate_content_async(self, llm_request, stream=False):
            if self.called:
                parts = [genai_types.Part(text="Finance offers ready")]
            else:
                self.called = True
                parts = [
                    genai_types.Part(
                        function_call=genai_types.FunctionCall(
                            name=A2UI_TOOL_NAME,
                            args=selection,
                        )
                    )
                    for selection in submitted
                ]
            yield LlmResponse(
                content=genai_types.Content(role="model", parts=parts),
                turn_complete=True,
            )

    app = build_native_visual_chat_app(
        LlmAgent(name="one", model=FinanceModel(model="synthetic-finance")),
        app_name="one",
        finance_only=True,
    )
    sessions = InMemorySessionService()
    state = {
        STATE_USER_ID: "test-owner",
        "hussh:consent_token": "synthetic-request-reference",
        STATE_EXECUTION_SURFACE: "typed_chat",
        STATE_NATIVE_VISUAL_CHAT: True,
        STATE_DEV_FINANCE_VISUALS: True,
    }
    assert send_a2ui_json_to_client(
        "SavedPortfolio",
        SimpleNamespace(agent_name="finance", state=state),
        section="holdings",
    ) == {"status": "unavailable"}
    session = await sessions.create_session(app_name=app.name, user_id="test-owner", state=state)
    async with Runner(app=app, session_service=sessions) as runner:
        events = [
            event
            async for event in runner.run_async(
                user_id=session.user_id,
                session_id=session.id,
                new_message=genai_types.Content(
                    role="user", parts=[genai_types.Part(text="Show Finance")]
                ),
                state_delta=state,
                run_config=RunConfig(streaming_mode=StreamingMode.SSE),
            )
        ]
    responses = [
        part["functionResponse"]["response"]["validated_a2ui_json"][0]
        for event in events
        if (frame := encode_native_chat_output(event))
        for part in json.loads(frame.removeprefix(b"data: "))["content"]["parts"]
        if "functionResponse" in part
    ]
    catalog = json.loads(generated_contract_path("a2ui", "morphy-one.v1.catalog.json").read_text())
    offered = []
    for response in responses:
        assert response["version"] == "1.0"
        surface = response["createSurface"]
        assert surface["catalogId"] == catalog["catalogId"]
        assert "dataModel" not in surface
        (node,) = surface["components"]
        assert node.pop("id") == "root"
        assert node["component"] in catalog["components"]
        offered.append(node)
    assert sorted(offered, key=lambda offer: str(offer)) == sorted(
        selected, key=lambda offer: str(offer)
    )


@pytest.mark.parametrize("section", ["holdings", "allocation"])
async def test_native_followup_reads_the_active_portfolio_inside_a_fresh_runner(section):
    from google.adk.agents import LlmAgent
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse
    from google.adk.tools import FunctionTool

    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection
    from hushh_mcp.one_adk.native_portfolio_context import (
        NativePortfolioContext,
        resolve_native_portfolio,
    )
    from hushh_mcp.one_adk.portfolio_context_contract import (
        PORTFOLIO_CONTEXT_TOOL,
        PRIVATE_PORTFOLIO_ANSWER,
        STATE_NATIVE_PORTFOLIO_READ,
        STATE_PORTFOLIO_CONTEXT_ENABLED,
    )
    from hushh_mcp.one_adk.receipt_client_tools import receipt_after_model, receipt_before_model

    query = {"section": section, "source": "active", "detail": "expanded"}
    holdings = [
        {
            "ticker": f"TEST{position}",
            "name": "SYNTHETIC_PORTFOLIO",
            "currency": "USD",
            "market_value": float(position),
        }
        for position in range(57)
    ]
    facts = {
        "status": "ok",
        "selection": "active",
        "source": "statement",
        "date_kind": "statement_end",
        "as_of": "2026-10-31",
        "currency": "USD",
        "holdings": {
            "positions": holdings,
            "total_count": len(holdings),
            "matched_count": len(holdings),
            "investment_rows": len(holdings),
            "unique_tickers": len(holdings),
        },
    }
    private_marker = "TEST56"
    if section == "allocation":
        facts.pop("holdings")
        facts["allocation"] = [{"bucket": "Equities", "percent": 60, "value": 617.46}]
        facts["allocation_total"] = 1029.1
        private_marker = "617.46"
    state = {
        "hussh:user_id": "owner",
        "hussh:conversation_id": "thread",
        "hussh:consent_token": "synthetic",
        STATE_PORTFOLIO_CONTEXT_ENABLED: 2,
        STATE_NATIVE_PORTFOLIO_READ: True,
    }
    reads = NativePortfolioContext("owner", "thread", "run", b"binding")

    class FollowupModel(BaseLlm):
        asked: bool = False

        async def generate_content_async(self, llm_request, stream=False):
            if self.asked:
                prompt = llm_request.contents[-1].parts[0].text
                assert private_marker in prompt
                if section == "allocation":
                    assert '"allocation_total": 1029.1' in prompt
                assert llm_request.config.tool_config.function_calling_config.mode == "NONE"
                part = genai_types.Part(text="SYNTHETIC_PORTFOLIO answered")
            else:
                assert "SYNTHETIC_PORTFOLIO" not in str(llm_request.contents)
                self.asked = True
                part = genai_types.Part(
                    function_call=genai_types.FunctionCall(name=PORTFOLIO_CONTEXT_TOOL, args=query)
                )
            yield LlmResponse(
                content=genai_types.Content(role="model", parts=[part]), turn_complete=True
            )

    app = build_chat_adk_app(
        LlmAgent(
            name="one",
            model=FollowupModel(model="synthetic"),
            tools=[FunctionTool(reads.read_portfolio_context)],
            before_model_callback=receipt_before_model,
            after_model_callback=receipt_after_model,
        ),
        app_name="one",
    )
    sessions = InMemorySessionService()
    await sessions.create_session(app_name="one", user_id="owner", session_id="thread")
    replies = []
    try:
        async with Runner(app=app, session_service=sessions) as runner:

            async def source():
                async for event in runner.run_async(
                    user_id="owner",
                    session_id="thread",
                    state_delta=state,
                    run_config=RunConfig(streaming_mode=StreamingMode.SSE),
                    new_message=genai_types.Content(
                        role="user",
                        parts=[genai_types.Part(text=f"Show my current {section} values.")],
                    ),
                ):
                    yield event

            async for frame in native_chat_frames(
                source,
                owner_id="owner",
                conversation_id="thread",
                require_access=AsyncMock(),
                settle=AsyncMock(),
                admission=PodUpgradeAdmission(log_resolver=lambda: None),
                incarnation="portfolio-test",
                announce_start=True,
                portfolio_offer=reads.offer,
            ):
                replies.append(frame)
                if frame.startswith(b"event: portfolio_context\n"):
                    request = json.loads(frame.split(b"data: ", 1)[1])
                    assert request["request"] == query
                    assert (request.get("allocationValues") is True) == (section == "allocation")
                    kwargs = dict(
                        owner="owner",
                        thread="thread",
                        run="run",
                        request_id=request["requestId"],
                        result=facts,
                    )
                    assert not resolve_native_portfolio(**kwargs, binding=b"foreign-device")
                    if section == "allocation":
                        invalid = {**kwargs, "result": {**facts, "allocation_total": 1}}
                        with pytest.raises(
                            ValueError, match="disagree with the reported percentages"
                        ):
                            resolve_native_portfolio(**invalid, binding=b"binding")
                    assert resolve_native_portfolio(**kwargs, binding=b"binding")
                    assert not resolve_native_portfolio(**kwargs, binding=b"binding")
    finally:
        reads.finish()
    assert replies[-1].startswith(b"event: done\n")
    output = b"".join(replies)
    assert b"SYNTHETIC_PORTFOLIO answered" in output
    assert private_marker.encode() not in output
    stored = await sessions.get_session(app_name="one", user_id="owner", session_id="thread")
    assert stored is not None
    redacted = durable_external_read_projection(stored).model_dump_json()
    assert PRIVATE_PORTFOLIO_ANSWER in redacted
    assert "SYNTHETIC_PORTFOLIO" not in redacted
    assert private_marker not in redacted
    assert "one_secret_ref:" not in redacted


@pytest.mark.parametrize("failure", [None, "snapshot", "checkpoint", "final_access"])
async def test_native_turn_timing_tracks_completed_boundaries_only(monkeypatch, caplog, failure):
    from hushh_mcp.one_adk.native_pod_chat import AdmittedNativePodTurn, run_native_pod_chat
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.services import sandbox_timing

    monkeypatch.setattr(
        "hushh_mcp.one_adk.pod_custody_mcp.custody_configurations", AsyncMock(return_value=[])
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.native_pod_chat.supersede_unanswered_reviews", AsyncMock()
    )
    marker = "private-timing-fixture"
    owner = PodChatContext.__new__(PodChatContext)
    owner.owner = marker
    owner.sessions = InMemorySessionService()
    owner.runtime_scope = nullcontext
    owner.require_access = AsyncMock()
    owner._mcp_owner_admission = AsyncMock(return_value=False)

    async def snapshot(*, force_save):
        if failure == ("checkpoint" if force_save else "snapshot"):
            raise RuntimeError(marker)
        if force_save and failure == "final_access":
            owner.require_access.side_effect = PermissionError(marker)

    owner.projection = SimpleNamespace(snapshot=AsyncMock(side_effect=snapshot))
    state = {"hussh:user_id": marker, "hussh:conversation_id": marker}
    turn = AdmittedNativePodTurn(marker, "timing-run", state, marker)

    async def prepare():
        app = build_chat_adk_app(_slow_answer_agent(delay=0), app_name="one")
        return app, None, AsyncMock()

    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    token = sandbox_timing.bind_pod_request("edge_" + "a" * 32)
    try:
        frames = [
            frame
            async for frame in run_native_pod_chat(
                owner,
                turn,
                prepare=prepare,
                settle=owner._finish_turn,
                admission=PodUpgradeAdmission(log_resolver=lambda: None),
                incarnation="timing",
            )
        ]
    finally:
        sandbox_timing.reset_pod_request(token)
    assert frames[-1].startswith(b"event: error" if failure else b"event: done")
    saves = [call.kwargs["force_save"] for call in owner.projection.snapshot.await_args_list]
    assert saves == ([False] if failure == "snapshot" else [False, True])
    messages = [r.getMessage() for r in caplog.records if r.name == sandbox_timing.__name__]
    assert all(marker not in message and DETACHED_ANSWER not in message for message in messages)
    # First-turn setup is measured phase by phase (#9744 rule 3), numbers only.
    expected = [
        "native_app_setup",
        "native_connector_setup",
        "native_review_settle",
        "native_memory_setup",
        "native_session_check",
        "native_first_output",
        "native_runner_close",
        "native_source_closed",
        "native_settle_started",
    ]
    if failure != "snapshot":
        expected.append("chat_snapshot")
    if failure not in ("snapshot", "checkpoint"):
        expected.extend(["chat_checkpoint", "native_settle_returned"])
    if not failure:
        expected.append("native_session_settled")
    assert [message.split("phase=")[1].split()[0] for message in messages] == expected


@pytest.mark.parametrize("fail_save", [False, True])
async def test_native_settling_ends_cancellation_only_after_the_runner_exits(fail_save):
    saving, release, signaled = asyncio.Event(), asyncio.Event(), asyncio.Event()
    exhausted = False
    admission = PodUpgradeAdmission(log_resolver=lambda: None)

    async def source():
        nonlocal exhausted
        yield Event(
            id="answer",
            author="one",
            content=genai_types.Content(role="model", parts=[genai_types.Part(text="Answer")]),
        )
        exhausted = True

    async def settle():
        saving.set()
        await release.wait()
        if fail_save:
            raise RuntimeError("synthetic save failure")

    frames = []

    async def read():
        async for frame in native_chat_frames(
            source,
            owner_id="fixture-owner",
            conversation_id="save-test",
            require_access=AsyncMock(),
            settle=settle,
            admission=admission,
            incarnation="save-test",
            announce_start=True,
        ):
            if frame.startswith(b"event: settling"):
                assert exhausted
                signaled.set()
            frames.append(frame)

    reader = asyncio.create_task(read())
    try:
        await asyncio.wait_for(saving.wait(), 2)
        assert (await admission.status(incarnation="save-test"))["activeWork"] == 1
        await asyncio.wait_for(signaled.wait(), 2)
        assert len(frames) == 3
        assert frames[0].startswith(b"event: start")
        assert b"Answer" in frames[1]
        assert frames[2] == b'event: settling\ndata: {"messageId":"answer"}\n\n'
    finally:
        release.set()
        await asyncio.wait_for(reader, 2)
    assert len(frames) == 4
    assert frames[-1].startswith(b"event: error" if fail_save else b"event: done")


@pytest.mark.parametrize("tail", ["review", "tool", "error", "unfinished", "partial", "revoked"])
async def test_native_settling_requires_an_admitted_final_answer(tail):
    async def source():
        yield Event(
            author="one",
            partial=tail == "partial",
            content=genai_types.Content(role="model", parts=[genai_types.Part(text="Text")]),
        )
        if tail in ("review", "tool"):
            name = "adk_request_confirmation" if tail == "review" else "calendar_free_slots"
            yield Event(
                author="one",
                content=genai_types.Content(
                    role="model", parts=[genai_types.Part.from_function_call(name=name, args={})]
                ),
            )
        elif tail == "error":
            yield Event(author="one", error_code="FAILED")
        elif tail == "unfinished":
            yield Event(author="one", long_running_tool_ids={"waiting"})

    access = AsyncMock(
        side_effect=[None, None, None, PermissionError()] if tail == "revoked" else None
    )
    frames = [
        frame
        async for frame in native_chat_frames(
            source,
            owner_id="fixture-owner",
            conversation_id="admission-test",
            require_access=access,
            settle=AsyncMock(),
            announce_start=True,
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="admission-test",
        )
    ]
    assert b"event: settling" not in b"".join(frames)
    if tail == "review":
        assert frames[-1].startswith(b"event: review")
    elif tail in ("error", "unfinished", "revoked"):
        assert frames[-1].startswith(b"event: error")


async def test_native_stream_refuses_to_complete_when_access_ends_before_settlement():
    async def open_fixture():
        yield Event(
            author="one",
            partial=True,
            content=genai_types.Content(role="model", parts=[genai_types.Part(text="visible")]),
        )

    require_access = AsyncMock(side_effect=[None, None, PermissionError("private-refusal-detail")])
    snapshot = AsyncMock()
    frames = [
        frame
        async for frame in native_chat_frames(
            open_fixture,
            owner_id="fixture-owner",
            conversation_id="fixture-turn",
            require_access=require_access,
            settle=snapshot,
        )
    ]
    assert b"visible" in frames[0]
    assert frames[1] == b'event: error\ndata: {"code":"AGENT_ERROR"}\n\n'
    snapshot.assert_not_awaited()


async def test_native_stream_cannot_start_while_the_private_runtime_is_updating(monkeypatch):
    admission = PodUpgradeAdmission(log_resolver=lambda: None)
    acquire = AsyncMock(side_effect=PodUpgradeInProgress("synthetic update"))
    monkeypatch.setattr(admission, "acquire_turn", acquire)
    source = AsyncMock()
    snapshot = AsyncMock()
    frames = [
        frame
        async for frame in native_chat_frames(
            source,
            owner_id="fixture-owner",
            conversation_id="fixture-update",
            require_access=AsyncMock(),
            settle=snapshot,
            admission=admission,
            incarnation="native-update",
        )
    ]
    assert frames == [b'event: error\ndata: {"code":"POD_CHAT_UPDATING"}\n\n']
    source.assert_not_called()
    snapshot.assert_not_awaited()


async def test_native_stream_does_not_offer_review_for_an_unfinished_operation():
    async def open_fixture():
        yield Event(
            author="one",
            content=genai_types.Content(role="model", parts=[genai_types.Part(text="Working")]),
        )
        yield Event(author="one", long_running_tool_ids={"native-pending-work"})

    snapshot = AsyncMock()
    frames = [
        frame
        async for frame in native_chat_frames(
            open_fixture,
            owner_id="fixture-owner",
            conversation_id="fixture-pending-work",
            require_access=AsyncMock(),
            settle=snapshot,
        )
    ]
    assert frames[-1] == b'event: error\ndata: {"code":"AGENT_RUNTIME_UNFINISHED_WORK"}\n\n'
    snapshot.assert_not_awaited()


def test_native_output_only_projects_visible_one_parts_and_read_only_surfaces():
    visual = {
        "version": "1.0",
        "createSurface": {
            "surfaceId": "holdings",
            "catalogId": "hussh.ai:morphy-one/v1",
            "sendDataModel": False,
        },
    }
    round_trip = {
        **visual,
        "createSurface": {**visual["createSurface"], "sendDataModel": True},
    }
    event = Event(
        author="one",
        actions=EventActions(state_delta={"private_snapshot": "internal-state"}),
        content=genai_types.Content(
            role="model",
            parts=[
                genai_types.Part(text="visible"),
                genai_types.Part(
                    text="private-thought", thought=True, thought_signature=b"signature"
                ),
                genai_types.Part.from_function_call(
                    name="share", args={"topic": "private-argument"}
                ),
                genai_types.Part.from_function_response(
                    name="read_portfolio_context",
                    response={"holdings": "private-tool-result"},
                ),
                genai_types.Part.from_function_response(
                    name="send_a2ui_json_to_client",
                    response={"validated_a2ui_json": [visual], "private": "private-extra"},
                ),
                genai_types.Part.from_function_response(
                    name="send_a2ui_json_to_client",
                    response={
                        "validated_a2ui_json": [
                            {
                                "version": "1.0",
                                "callRendererFunction": {"callFunction": "disallowed"},
                            },
                            round_trip,
                        ]
                    },
                ),
                genai_types.Part.from_function_response(
                    name="send_a2ui_json_to_client",
                    response={"validated_a2ui_json": [round_trip]},
                ),
            ],
        ),
    )
    frame = encode_native_chat_output(event)
    assert json.loads(frame.removeprefix(b"data: "))["content"]["parts"] == [
        {"text": "visible"},
        {
            "functionResponse": {
                "name": "send_a2ui_json_to_client",
                "response": {"validated_a2ui_json": [visual]},
            }
        },
    ]
    assert b"internal-state" not in frame
    assert encode_native_chat_output(event.model_copy(update={"author": "finance"})) == b""


def test_native_mail_brief_only_displays_cited_findings_across_environments(monkeypatch):
    result = {
        "status": "ok",
        "is_complete": True,
        "structured": {
            "connector": "mail",
            "status": "ok",
            "sources": [{"source_ref": "mail:1", "label": "Mail", "kind": "message"}],
        },
        "mail_brief": {
            "checked_at": "2026-11-28",
            "requested": ["action_items"],
            "counts_by_category": {"action_items": 2},
            "coverage": {
                "checked": 2,
                "analyzed": 2,
                "unreadable": 0,
                "unnamed_sender_messages": 0,
                "more_mail_outside_page": False,
                "text_shortened": False,
            },
            "items": [
                {"source_ref": ref, "subject": title, "category": "action_items", "state": "active"}
                for ref, title in [("mail:1", "Review contract"), ("mail:2", "Uncited finding")]
            ],
        },
    }
    event = Event(
        author="one",
        content=genai_types.Content(
            parts=[genai_types.Part.from_function_response(name="ask_email_agent", response=result)]
        ),
    )
    for env in ("dev", "uat", "stage_dark", "production"):
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", env)
        frame = encode_native_chat_output(event)
        surface = json.loads(frame[6:])["content"]["parts"][0]["functionResponse"]["response"]
        card = surface["validated_a2ui_json"][0]["createSurface"]
        assert card["catalogId"] == "hussh.ai:morphy-one/v1"
        assert card["components"][1]["rows"] == [["Review contract", "active"]]

    uncited_only = {
        **result,
        "mail_brief": {
            **result["mail_brief"],
            "items": [
                {
                    "source_ref": "mail:uncited",
                    "subject": "Uncited finding",
                    "category": "action_items",
                    "state": "active",
                }
            ],
        },
    }
    uncited_event = Event(
        author="one",
        content=genai_types.Content(
            parts=[
                genai_types.Part.from_function_response(
                    name="ask_email_agent", response=uncited_only
                )
            ]
        ),
    )
    assert encode_native_chat_output(uncited_event) == b""


def test_native_location_review_only_emits_a_valid_proposal_for_an_admitted_turn():
    from hushh_mcp.one_adk.location_chat_proposal import TOOL_NAME, propose_location_action

    proposal = propose_location_action("share_live", ["Kushal"], duration_hours=1)
    event = Event(
        author="one",
        content=genai_types.Content(
            parts=[genai_types.Part.from_function_response(name=TOOL_NAME, response=proposal)]
        ),
    )
    assert encode_native_chat_output(event) == b""
    projected = json.loads(encode_native_chat_output(event, location_chat_review=True)[6:])
    assert projected["content"]["parts"] == [
        {"functionResponse": {"name": TOOL_NAME, "response": proposal}}
    ]
    assert (
        encode_native_chat_output(
            event.model_copy(update={"partial": True}), location_chat_review=True
        )
        == b""
    )
    malformed = Event(
        author="one",
        content=genai_types.Content(
            parts=[
                genai_types.Part.from_function_response(
                    name=TOOL_NAME, response={**proposal, "latitude": 24}
                )
            ]
        ),
    )
    assert encode_native_chat_output(malformed, location_chat_review=True) == b""


@pytest.mark.parametrize(
    ("instant", "zone", "count", "unit", "expected"),
    [
        ("2026-12-08T20:00:00+00:00", "Asia/Kolkata", 2, "years", "2028-12-09"),
        ("2028-02-29T11:00:00+00:00", "UTC", 1, "years", "2029-02-28"),
        ("2026-01-31T11:00:00+00:00", "UTC", 1, "months", "2026-02-28"),
        ("2026-12-31T11:00:00+00:00", "UTC", 1, "days", "2027-01-01"),
        ("2026-12-08T20:00:00+00:00", "", 2, "years", None),
    ],
)
def test_goal_target_uses_the_admitted_local_calendar_day(instant, zone, count, unit, expected):
    from hushh_mcp.one_adk.goal_plan_proposal import propose_goal_plan

    context = SimpleNamespace(
        state={
            "temp:hussh:turn_started_at": datetime.fromisoformat(instant).timestamp(),
            "hussh:timezone": zone,
        }
    )
    proposal = propose_goal_plan(
        "Buy a car",
        "Choose and purchase a car",
        ["Estimate ownership costs"],
        target_after_count=count,
        target_after_unit=unit,
        tool_context=context,
    )
    assert proposal["status"] == "proposal_ready"
    assert proposal.get("target_date") == expected


def test_goal_target_rejects_past_invalid_and_conflicting_dates():
    from hushh_mcp.one_adk.goal_plan_proposal import propose_goal_plan

    context = SimpleNamespace(
        state={
            "temp:hussh:turn_started_at": datetime.fromisoformat(
                "2026-12-08T20:00:00+00:00"
            ).timestamp(),
            "hussh:timezone": "Asia/Kolkata",
        }
    )
    args = ("Buy a car", "Purchase a car", ["Compare ownership costs"])
    assert (
        propose_goal_plan(*args, target_date="2028-02-29", tool_context=context)["target_date"]
        == "2028-02-29"
    )
    assert (
        propose_goal_plan(*args, target_date="2026-12-09", tool_context=context)["target_date"]
        == "2026-12-09"
    )
    for invalid in ("2027-02-29", "2026-12-08"):
        assert propose_goal_plan(*args, target_date=invalid, tool_context=context) == {
            "status": "invalid_proposal"
        }
    assert "target_date" not in propose_goal_plan(*args, target_date="2028-02-29")
    assert propose_goal_plan(
        *args,
        target_date="2028-02-29",
        target_after_count=1,
        target_after_unit="years",
        tool_context=context,
    ) == {"status": "invalid_proposal"}


def test_goal_plan_tool_offers_two_approaches_with_a_legacy_checklist():
    from google.adk.tools.function_tool import FunctionTool

    from hushh_mcp.one_adk.goal_plan_proposal import propose_goal_plan

    schema = FunctionTool(propose_goal_plan)._get_declaration().parameters_json_schema
    assert schema["required"] == ["title", "outcome", "steps"]
    assert "approaches" in schema["properties"]
    assert "tool_context" not in schema["properties"]

    primary = {
        "label": "Save and buy",
        "tradeoff": "Requires more savings before purchase.",
        "steps": ["Set a savings goal", "Compare ownership costs"],
    }
    alternative = {
        "label": "Compare financing",
        "tradeoff": "Compare the total cost across loan terms.",
        "steps": ["Request comparable quotes"],
    }
    args = ("Buy a car", "Choose and purchase a car", [])
    context = SimpleNamespace(
        state={
            "temp:hussh:turn_started_at": datetime.fromisoformat(
                "2026-12-08T20:00:00+00:00"
            ).timestamp(),
            "hussh:timezone": "Asia/Kolkata",
        }
    )
    proposal = propose_goal_plan(
        *args, target_date="2028-12-09", approaches=[primary, alternative], tool_context=context
    )
    assert proposal["status"] == "proposal_ready"
    assert proposal["steps"] == primary["steps"]
    assert proposal["approaches"] == [primary, alternative]
    assert proposal["target_date"] == "2028-12-09"

    # Reordering the same tasks does not create a second approach.
    duplicate = {**alternative, "steps": list(reversed(primary["steps"]))}
    assert propose_goal_plan(*args, approaches=[primary, duplicate]) == {
        "status": "invalid_proposal"
    }
    assert propose_goal_plan(*args, approaches=[primary]) == {"status": "invalid_proposal"}
    assert propose_goal_plan(*args, approaches=[primary, alternative, duplicate]) == {
        "status": "invalid_proposal"
    }
    too_many = {**alternative, "steps": [f"Task {index}" for index in range(9)]}
    assert propose_goal_plan(*args, approaches=[primary, too_many]) == {
        "status": "invalid_proposal"
    }


def test_saved_goal_view_guidance_travels_with_the_chat_tool(monkeypatch):
    from google.adk.tools.function_tool import FunctionTool

    from hushh_mcp.one_adk.agent_tree import _one_roster_tools
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.goal_plan_proposal import (
        SAVED_GOALS_TOOL,
        goal_conversation_instruction,
        review_saved_goal_workspace,
    )

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    assert review_saved_goal_workspace not in _one_roster_tools(specialist_model="test-model")
    roster = _one_roster_tools(specialist_model="test-model", allow_planning_review=True)
    (review,) = [tool for tool in roster if tool is review_saved_goal_workspace]
    declaration = FunctionTool(review)._get_declaration()
    assert declaration.name == SAVED_GOALS_TOOL
    description = " ".join(declaration.description.split())
    assert "typed Chat only" in description
    assert 'intent="view"' in description and "progress" in description

    context = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})
    for environment in ("dev", "uat", "stage_dark", "production"):
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", environment)
        planning = goal_conversation_instruction(context.state.get)
        assert bool(planning) is (environment == "dev")
        assert SAVED_GOALS_TOOL not in planning
        assert review("goal", "view", tool_context=context) == {
            "status": "workspace_requested",
            "type": "goals.workspace",
            "workspace": {"target": "goal", "intent": "view", "query": ""},
        }
    for surface in ("voice", "scheduled_task"):
        context.state[STATE_EXECUTION_SURFACE] = surface
        assert review("goal", "view", tool_context=context) == {"status": "invalid_proposal"}


def test_saved_goal_workspace_is_an_owner_review_offer_only(monkeypatch):
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.goal_plan_proposal import (
        goal_plan_proposal_from_result,
        review_saved_goal_workspace,
    )

    context = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})
    workspace = {"target": "goal", "intent": "complete", "query": "Plan launch"}
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    offer = review_saved_goal_workspace(**workspace, tool_context=context)
    assert offer == {
        "status": "workspace_requested",
        "type": "goals.workspace",
        "workspace": workspace,
    }
    assert (
        goal_plan_proposal_from_result(
            {**offer, "workspace": {**workspace, "goal_id": "ignored", "revision": 99}},
            workspace=True,
        )
        == offer
    )
    assert goal_plan_proposal_from_result(offer) is None
    assert review_saved_goal_workspace(
        "goal", "edit", "Plan launch", updates={"title": "Launch checklist"}, tool_context=context
    )["workspace"]["updates"] == {"title": "Launch checklist"}
    assert review_saved_goal_workspace(
        "goal", "complete", updates={"title": "Do not change"}, tool_context=context
    ) == {"status": "invalid_proposal"}
    added = {"steps": ["Collect documents", "Submit application", "Verify status"]}
    edit = review_saved_goal_workspace("goal", "edit", "Plan", added, context)
    assert goal_plan_proposal_from_result(edit, workspace=True)["workspace"]["updates"] == added
    for invalid in ([], [""], ["extra"] * 9):
        assert review_saved_goal_workspace("goal", "edit", "Plan", {"steps": invalid}, context) == {
            "status": "invalid_proposal"
        }
    assert review_saved_goal_workspace("task", "edit", tool_context=context) == {
        "status": "invalid_proposal"
    }
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    assert review_saved_goal_workspace(**workspace, tool_context=context) == offer
    background = SimpleNamespace(state={STATE_EXECUTION_SURFACE: "scheduled_task"})
    assert review_saved_goal_workspace(**workspace, tool_context=background) == {
        "status": "invalid_proposal"
    }
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    assert review_saved_goal_workspace(**workspace, tool_context=context) == offer


def test_dev_goal_question_survives_native_chat_projection(monkeypatch):
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
    from hushh_mcp.one_adk.goal_plan_proposal import (
        GOAL_PLAN_TOOL,
        goal_conversation_instruction,
        propose_goal_plan,
    )

    state = {STATE_EXECUTION_SURFACE: "typed_chat"}
    args = ("Prepare for the launch review", "Arrive with a recommendation", ["Read the agenda"])
    question = {
        "question": "Which decision are you preparing for?",
        "answers": [
            "I own the launch date.",
            "I own support coverage.",
            "I own both decisions.",
            "I am attending to take notes.",
        ],
    }
    context = SimpleNamespace(state=state)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    assert "one clarification" in goal_conversation_instruction(state.get)
    draft = propose_goal_plan(*args, tool_context=context, clarification=question)
    assert draft["clarification"] == question
    assert draft["steps"] == ["Read the agenda"]

    def project(payload):
        event = Event(
            author="one",
            content=genai_types.Content(
                parts=[
                    genai_types.Part.from_function_response(name=GOAL_PLAN_TOOL, response=payload)
                ]
            ),
        )
        return encode_native_chat_output(event)

    output = json.loads(project(draft)[6:])
    assert output["content"]["parts"][0]["functionResponse"]["response"] == draft
    first_choice = propose_goal_plan(
        *args[:2], [], tool_context=context, clarification=question, approaches=[]
    )
    assert first_choice["steps"] == [] and "approaches" not in first_choice
    projected = json.loads(project(first_choice)[6:])["content"]["parts"][0]
    assert projected["functionResponse"]["response"]["clarification"] == question
    invalid_question = {
        **question,
        "answers": ["I own support coverage.", " I own support coverage. "],
    }
    assert project({**draft, "clarification": invalid_question}) == b""
    approaches = [
        {"label": "Write", "tradeoff": "Prepare alone first.", "steps": ["Draft recommendation"]},
        {"label": "Interview", "tradeoff": "Gather firsthand input.", "steps": ["Talk to support"]},
        {
            "label": "Pilot",
            "tradeoff": "Collect evidence before deciding.",
            "steps": ["Run a pilot"],
        },
    ]
    choice = propose_goal_plan(*args[:2], [], approaches=approaches, tool_context=context)
    assert choice["approaches"] == approaches
    assert (
        json.loads(project(choice)[6:])["content"]["parts"][0]["functionResponse"]["response"]
        == choice
    )
    assert (
        project({**choice, "approaches": [*approaches, {**approaches[-1], "label": "Repeat"}]})
        == b""
    )

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    assert propose_goal_plan(*args[:2], [], approaches=approaches, tool_context=context) == {
        "status": "invalid_proposal"
    }
    assert project(choice) == b""
    assert not goal_conversation_instruction(state.get)
    assert propose_goal_plan(*args, tool_context=context, clarification=question) == {
        "status": "invalid_proposal"
    }
    assert propose_goal_plan(*args, tool_context=context)["status"] == "proposal_ready"
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    assert propose_goal_plan(*args, clarification=question) == {"status": "invalid_proposal"}


def test_native_goal_plan_projects_only_valid_review_fields():
    from hushh_mcp.one_adk.goal_plan_proposal import GOAL_PLAN_TOOL, propose_goal_plan

    proposal = propose_goal_plan(
        "Plan launch",
        "Agenda approved",
        [],
        target_date="2028-02-29",
        tool_context=SimpleNamespace(
            state={
                "temp:hussh:turn_started_at": datetime.fromisoformat(
                    "2026-12-08T20:00:00+00:00"
                ).timestamp(),
                "hussh:timezone": "Asia/Kolkata",
            },
        ),
        approaches=[
            {
                "label": "Write first",
                "tradeoff": "Review a complete agenda.",
                "steps": ["Draft agenda"],
            },
            {
                "label": "Meet first",
                "tradeoff": "Collect priorities early.",
                "steps": ["Interview the team"],
            },
        ],
    )

    def event(result):
        return Event(
            author="one",
            content=genai_types.Content(
                parts=[
                    genai_types.Part.from_function_response(name=GOAL_PLAN_TOOL, response=result)
                ]
            ),
        )

    tampered = {
        **proposal,
        "taskIds": ["untrusted-id"],
        "approaches": [
            proposal["approaches"][0],
            {**proposal["approaches"][1], "target_date": "2029-01-01", "taskIds": ["untrusted-id"]},
        ],
    }
    source = event({"result": tampered})
    projected = json.loads(encode_native_chat_output(source)[6:])
    assert projected["content"]["parts"] == [
        {"functionResponse": {"name": GOAL_PLAN_TOOL, "response": proposal}}
    ]
    assert encode_native_chat_output(event({**proposal, "steps": [""]})) == b""
    assert encode_native_chat_output(event({**proposal, "target_date": "2027-02-29"})) == b""
    assert encode_native_chat_output(event({**proposal, "approaches": []})) == b""
    assert encode_native_chat_output(source.model_copy(update={"partial": True})) == b""


def test_native_file_schedule_projects_only_settled_review_fields():
    from hushh_mcp.one_adk.file_schedule_proposal import FILE_SCHEDULE_TOOL, propose_file_schedule

    proposal = propose_file_schedule("2026-12-09T16:00:00+05:30", "weekly")

    def event(result):
        return Event(
            author="one",
            content=genai_types.Content(
                parts=[
                    genai_types.Part.from_function_response(
                        name=FILE_SCHEDULE_TOOL, response=result
                    )
                ],
            ),
        )

    source = event({"result": {**proposal, "file_id": "untrusted", "authorization": "untrusted"}})
    projected = json.loads(encode_native_chat_output(source)[6:])
    assert projected["content"]["parts"] == [
        {"functionResponse": {"name": FILE_SCHEDULE_TOOL, "response": proposal}}
    ]
    assert encode_native_chat_output(source.model_copy(update={"partial": True})) == b""
    assert (
        encode_native_chat_output(event({**proposal, "run_at": "2026-02-30T10:30:00+00:00"})) == b""
    )
    assert encode_native_chat_output(event({**proposal, "repeat": "hourly"})) == b""


@pytest.mark.parametrize("location_chat_review", [False, True])
def test_native_browser_notice_composes_with_gated_location_and_visual_output(location_chat_review):
    from hushh_mcp.one_adk.location_chat_proposal import TOOL_NAME, propose_location_action

    event = _native_browser_receipt_event()
    event.content.role = "model"
    proposal = propose_location_action("share_live", ["Kushal"], duration_hours=1)
    visual = {
        "version": "1.0",
        "createSurface": {
            "surfaceId": "native-merge-probe",
            "catalogId": "hussh.ai:morphy-one/v1",
            "sendDataModel": False,
        },
    }
    event.content.parts.extend(
        [
            genai_types.Part.from_function_response(name=TOOL_NAME, response=proposal),
            genai_types.Part.from_function_response(
                name="send_a2ui_json_to_client", response={"validated_a2ui_json": [visual]}
            ),
            genai_types.Part(text="Visible answer"),
        ]
    )
    encoded = encode_native_chat_output(event, location_chat_review=location_chat_review)
    assert encoded.startswith(b"event: browser_task\ndata: ")
    notice, visible, _ = encoded.split(b"\n\n")
    assert json.loads(notice.removeprefix(b"event: browser_task\ndata: ")) == {
        "invocationId": "invocation:1",
        "toolCallId": "call:1",
        "status": "accepted",
        "binding": {"owner_id": "owner", "task_id": "browser_" + "a" * 32},
    }
    assert json.loads(visible.removeprefix(b"data: "))["content"]["parts"] == [
        *(
            [{"functionResponse": {"name": TOOL_NAME, "response": proposal}}]
            if location_chat_review
            else []
        ),
        {
            "functionResponse": {
                "name": "send_a2ui_json_to_client",
                "response": {"validated_a2ui_json": [visual]},
            }
        },
        {"text": "Visible answer"},
    ]
    assert (
        encode_native_chat_output(
            event.model_copy(update={"author": "computer_use"}),
            location_chat_review=location_chat_review,
        )
        == b""
    )


def test_context_cache_config_targets_native_gemini_only(monkeypatch):
    monkeypatch.setenv("HUSHH_ADK_CONTEXT_CACHE_FORCE_TEST", "1")
    monkeypatch.delenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", raising=False)

    assert _adk_context_cache_config(SimpleNamespace(model="gemini-2.5-flash")) is not None
    gemini_model = Gemini.model_construct(model="gemini-2.5-flash")
    assert _adk_context_cache_config(SimpleNamespace(model=gemini_model)) is not None

    class CustomLlm(Gemini):
        pass

    assert (
        _adk_context_cache_config(SimpleNamespace(model=CustomLlm.model_construct(model="x")))
        is None
    )
    assert _adk_context_cache_config(SimpleNamespace(model=object())) is None

    monkeypatch.setenv("HUSHH_ADK_CONTEXT_CACHE_DISABLED", "1")
    assert _adk_context_cache_config(SimpleNamespace(model=gemini_model)) is None


def test_scope_leaf_tools_prunes_unrelated_domains_and_keeps_history(monkeypatch):
    core_padding = [f"core_tool_{i}" for i in range(25)]
    all_names = [
        *core_padding,
        "run_app_action",
        "ask_consent_agent",
        "calendar_summary",
        "propose_calendar_event",
        "list_my_location_circles",
        "create_drive_file",
        "list_active_grants",
    ]
    tool = genai_types.Tool(
        function_declarations=[
            genai_types.FunctionDeclaration(name=name, description=name) for name in all_names
        ]
    )

    class _StubTool(BaseTool):
        def __init__(self, tool_name: str) -> None:
            super().__init__(name=tool_name, description=tool_name)

    def make_request(text: str, *, history_tool: str | None = None) -> LlmRequest:
        parts = [genai_types.Part(text=text)]
        contents = [genai_types.Content(role="user", parts=parts)]
        if history_tool:
            contents.insert(
                0,
                genai_types.Content(
                    role="model",
                    parts=[
                        genai_types.Part(
                            function_call=genai_types.FunctionCall(name=history_tool, args={})
                        )
                    ],
                ),
            )
        return LlmRequest(
            model="gemini-2.5-flash",
            contents=contents,
            config=genai_types.GenerateContentConfig(tools=[tool]),
            tools_dict={name: _StubTool(name) for name in all_names},
        )

    # Prefix-cache default: without opt-in flag, tool declarations stay stable across turns.
    monkeypatch.delenv("HUSHH_ONE_TOOL_SCOPING_ENABLED", raising=False)
    default_req = make_request("analyze NVDA stock price")
    scope_leaf_tools_before_model(None, default_req)
    assert {d.name for d in default_req.config.tools[0].function_declarations} == set(all_names)

    monkeypatch.setenv("HUSHH_ONE_TOOL_SCOPING_ENABLED", "1")
    generic_req = make_request("analyze NVDA stock price")
    scope_leaf_tools_before_model(None, generic_req)
    kept_generic = {d.name for d in generic_req.config.tools[0].function_declarations}
    expected = {
        *core_padding,
        "run_app_action",
        "ask_consent_agent",
        "calendar_summary",
        "propose_calendar_event",
    }
    assert kept_generic == expected
    assert set(generic_req.tools_dict) == expected
    # Calendar interpretation belongs to One, including fresh turns with no
    # lexical calendar marker and short same-conversation references.
    for wording in (
        "Am I free Friday afternoon?",
        "What calls do I have Monday?",
        "Block 30 minutes Friday",
        "kal khaali hoon?",
        "move that one",
        "shfit the 2nd one",
        "मेरे पास सोमवार को क्या है?",
    ):
        request = make_request(wording)
        scope_leaf_tools_before_model(None, request)
        kept = {
            decl.name for tool in request.config.tools for decl in tool.function_declarations or []
        }
        assert {"calendar_summary", "propose_calendar_event"} <= kept
        assert {"calendar_summary", "propose_calendar_event"} <= set(request.tools_dict)
        assert "create_drive_file" not in kept

    cal_req = make_request("what meetings are on my calendar tomorrow?")
    scope_leaf_tools_before_model(None, cal_req)
    kept_cal = {d.name for d in cal_req.config.tools[0].function_declarations}
    assert "calendar_summary" in kept_cal
    assert "propose_calendar_event" in kept_cal
    assert "create_drive_file" not in kept_cal

    hist_req = make_request("thanks!", history_tool="list_active_grants")
    scope_leaf_tools_before_model(None, hist_req)
    kept_hist = {d.name for d in hist_req.config.tools[0].function_declarations}
    assert "list_active_grants" in kept_hist

    # Small synthetic fixture requests (<= 25 declarations) stay untouched.
    small_tool = genai_types.Tool(
        function_declarations=[
            genai_types.FunctionDeclaration(
                name="create_drive_file", description="create_drive_file"
            )
        ]
    )
    small_req = LlmRequest(
        model="gemini-2.5-flash",
        contents=[genai_types.Content(role="user", parts=[genai_types.Part(text="hi")])],
        config=genai_types.GenerateContentConfig(tools=[small_tool]),
        tools_dict={"create_drive_file": _StubTool("create_drive_file")},
    )
    scope_leaf_tools_before_model(None, small_req)
    assert [d.name for d in small_req.config.tools[0].function_declarations] == [
        "create_drive_file"
    ]


async def test_pod_chat_context_and_app_handle_fenced_pod_session_refused(monkeypatch):
    import subprocess
    import sys
    from pathlib import Path

    from fastapi import HTTPException

    from api.routes.one import pod_session
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.services.pod_session_authority import PodSessionRefused

    claims = {"user_id": "owner-1", "hushh_id": "ha1_owner", "exp": 9_999_999_999}
    authority = SimpleNamespace(
        require_held=AsyncMock(
            side_effect=PodSessionRefused(
                "fenced",
                "this incarnation no longer holds the pod",
                status=503,
            )
        )
    )
    monkeypatch.setattr(
        pod_session, "verified_session", lambda *args, **kwargs: (authority, claims)
    )

    ctx = PodChatContext.__new__(PodChatContext)
    ctx.authorization = "Bearer pod-session:test"
    ctx.authority = authority
    ctx.claims = claims

    refused_exc = None
    try:
        await ctx._require_session_access()
    except HTTPException as exc:
        refused_exc = exc

    assert refused_exc is not None
    assert refused_exc.status_code == 503
    assert refused_exc.detail == {
        "code": "fenced",
        "message": "this incarnation no longer holds the pod",
    }

    # Import pod_server in an isolated interpreter so its module-level
    # HUSSH_POD_MODE=1 default never leaks into hub tests in this worker.
    probe = subprocess.run(  # noqa: S603
        [
            sys.executable,
            "-c",
            (
                "import asyncio, json, pod_server; "
                "from hushh_mcp.services.pod_session_authority import PodSessionRefused; "
                "handler = pod_server.app.exception_handlers[PodSessionRefused]; "
                "res = asyncio.run(handler(None, PodSessionRefused("
                "'fenced', 'this incarnation no longer holds the pod', status=503))); "
                "assert res.status_code == 503; "
                "assert json.loads(res.body.decode()) == "
                "{'detail': {'code': 'fenced', 'message': 'this incarnation no longer holds the pod'}}"
            ),
        ],
        cwd=str(Path(__file__).resolve().parents[1]),
        capture_output=True,
        text=True,
        check=False,
    )
    assert probe.returncode == 0, probe.stderr or probe.stdout


async def test_schedule_fenced_pod_retirement_is_cloud_only_and_idempotent():
    import os
    import signal

    from hushh_mcp.services.pod_session_authority import (
        _reset_fenced_pod_retirement_for_tests,
        schedule_fenced_pod_retirement,
    )

    calls: list[tuple[int, int]] = []
    _reset_fenced_pod_retirement_for_tests()
    try:
        # Local dev / test platforms must never receive SIGTERM.
        assert (
            schedule_fenced_pod_retirement(
                "local_test",
                platform_fn=lambda: "local",
                kill_fn=lambda pid, sig: calls.append((pid, sig)),
                delay_seconds=0.005,
            )
            is False
        )
        await asyncio.sleep(0.02)
        assert calls == []

        # Managed cloud pods retire once after flushing response, preferring arbiter ppid.
        assert (
            schedule_fenced_pod_retirement(
                "http_session_refused",
                platform_fn=lambda: "gcp",
                kill_fn=lambda pid, sig: calls.append((pid, sig)),
                delay_seconds=0.01,
            )
            is True
        )
        assert (
            schedule_fenced_pod_retirement(
                "duplicate",
                platform_fn=lambda: "gcp",
                kill_fn=lambda pid, sig: calls.append((pid, sig)),
                delay_seconds=0.01,
            )
            is False
        )
        await asyncio.sleep(0.04)
        expected_target = os.getppid() if os.getppid() >= 1 else os.getpid()
        assert calls == [(expected_target, signal.SIGTERM)]

        # If signaling parent raises PermissionError, fall back to os.getpid().
        calls.clear()
        _reset_fenced_pod_retirement_for_tests()

        def _deny_parent(pid: int, sig: int) -> None:
            if pid == os.getppid() and pid != os.getpid():
                raise PermissionError("parent owned differently")
            calls.append((pid, sig))

        assert (
            schedule_fenced_pod_retirement(
                "fallback_pid",
                platform_fn=lambda: "azure",
                kill_fn=_deny_parent,
                delay_seconds=0.01,
            )
            is True
        )
        await asyncio.sleep(0.04)
        assert calls == [(os.getpid(), signal.SIGTERM)]
    finally:
        _reset_fenced_pod_retirement_for_tests()
