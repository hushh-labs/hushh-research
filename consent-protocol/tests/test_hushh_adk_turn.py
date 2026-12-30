import asyncio
from contextvars import ContextVar
from types import SimpleNamespace

import pytest
from google.adk.agents import LlmAgent
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.adk.tools import ToolContext
from google.adk.tools.agent_tool import AgentTool
from google.genai import types
from pydantic import BaseModel, PrivateAttr

from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.hushh_adk.events import (
    AdkEventCleanupError,
    AdkEventTimeoutError,
    bounded_adk_events,
)
from hushh_mcp.hushh_adk.tools import hushh_tool
from hushh_mcp.hushh_adk.turn import (
    SpecialistAdkCallLimitError,
    SpecialistAdkTurnError,
    hushh_tool_error_callback,
    run_specialist_adk_turn,
)
from tests.helpers.adk_test_clock import adk_test_clock


def response(text=None, call=None):
    parts = [types.Part.from_text(text=text)] if text else []
    if call:
        parts.append(types.Part(function_call=types.FunctionCall(name=call, args={})))
    return LlmResponse(content=types.Content(role="model", parts=parts))


class ScriptedLlm(BaseLlm):
    _steps: list = PrivateAttr()
    _requests: list = PrivateAttr(default_factory=list)

    def __init__(self, steps):
        super().__init__(model="fixture")
        self._steps = list(steps)

    async def generate_content_async(self, llm_request, stream=False):
        self._requests.append(llm_request)
        step = self._steps.pop(0)
        if isinstance(step, Exception):
            raise step
        yield step


def agent(model, **kwargs):
    return LlmAgent(name="specialist", model=model, instruction="Fixture", **kwargs)


async def run(built, **kwargs):
    return await run_specialist_adk_turn(
        agent=built,
        app_name="hushh_test",
        user_id="owner",
        consent_token="private-token",  # noqa: S106 - synthetic authority fixture
        message="fixture request",
        **kwargs,
    )


@pytest.mark.asyncio
async def test_real_runner_executes_tool_with_context_and_preserves_state():
    async def read_record(tool_context: ToolContext) -> dict:
        context = HushhContext.current()
        assert context.consent_token == "private-token"
        assert context.scope_tokens == {"scope": "scoped-token"}
        assert context.service_ports["fixture"] == "port"
        assert "private-token" not in repr(tool_context.state.to_dict())
        tool_context.state["result"] = "done"
        return {"ok": True}

    model = ScriptedLlm([response(call="read_record"), response(text="Done")])
    initial = {"nested": {"keep": True}}
    result = await run(
        agent(model, tools=[read_record]),
        state=initial,
        scope_tokens={"scope": "scoped-token"},
        service_ports={"fixture": "port"},
    )
    assert result.final_text == "Done"
    assert result.llm_calls == 2
    assert result.state["result"] == "done"
    assert [call.name for call in result.tool_calls] == ["read_record"]
    assert result.tool_results[0].response == {"ok": True}
    assert initial == {"nested": {"keep": True}}
    assert HushhContext.current() is None


@pytest.mark.asyncio
async def test_task_output_is_not_confused_with_interim_text_or_nested_outputs():
    class Report(BaseModel):
        value: str

    model = ScriptedLlm(
        [
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="finish_task", args={"value": "done"}
                            )
                        )
                    ],
                )
            )
        ]
    )
    result = await run(agent(model, mode="task", output_schema=Report))
    assert result.structured_output == {"value": "done"}
    assert result.final_text == ""
    assert result.tool_calls[-1].name == "finish_task"
    chat = await run(agent(ScriptedLlm([response(text="Chat answer")]), mode="chat"))
    assert chat.final_text == "Chat answer" and chat.structured_output is None


@pytest.mark.asyncio
async def test_history_bounds_and_new_session_each_turn():
    model = ScriptedLlm([response(text="First"), response(text="Second")])
    history = [{"role": "user", "content": str(i) + "x" * 2500} for i in range(20)]
    await run(agent(model), history=history)
    first = model._requests[0].contents
    assert len(first) == 13
    assert first[0].parts[0].text.startswith("8x")
    assert all(len(item.parts[0].text) == 2000 for item in first[:-1])
    await run(agent(model))
    assert len(model._requests[1].contents) == 1


@pytest.mark.asyncio
async def test_task_history_stays_with_its_root_not_an_isolated_child():
    class Report(BaseModel):
        value: str

    child_model = ScriptedLlm([response(text="Public result")])
    child = LlmAgent(name="child", model=child_model)
    model = ScriptedLlm(
        [
            response(call="child"),
            LlmResponse(
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(
                            function_call=types.FunctionCall(
                                name="finish_task", args={"value": "done"}
                            )
                        )
                    ],
                )
            ),
        ]
    )
    result = await run(
        agent(model, mode="task", output_schema=Report, tools=[AgentTool(agent=child)]),
        history=[{"role": "user", "content": "PRIVATE_ROOT_HISTORY"}],
    )
    assert result.structured_output == {"value": "done"}
    assert len(child_model._requests) == 1
    assert all("PRIVATE_ROOT_HISTORY" in str(request.contents) for request in model._requests)
    assert all(
        "PRIVATE_ROOT_HISTORY" not in str(request.contents) for request in child_model._requests
    )


@pytest.mark.asyncio
async def test_scoped_async_tool_and_expected_error_callback(monkeypatch):
    checks = []

    async def validate(token, *, expected_scope):
        checks.append((token, expected_scope))
        return True, None, SimpleNamespace(user_id="owner")

    monkeypatch.setattr("hushh_mcp.hushh_adk.tools.validate_token_with_db", validate)

    @hushh_tool(scope="attr.identity.legal_name")
    async def scoped_read() -> dict:
        assert HushhContext.current().user_id == "owner"
        raise ValueError("private argument details")

    model = ScriptedLlm([response(call="scoped_read"), response(text="Please correct the input")])
    result = await run(
        agent(model, tools=[scoped_read], on_tool_error_callback=hushh_tool_error_callback)
    )
    assert len(checks) == 1
    assert result.tool_results[0].response == {"error": "invalid_argument"}
    assert "private argument details" not in repr(result.tool_results)


@pytest.mark.asyncio
async def test_nested_agent_state_and_model_call_count():
    async def propose(tool_context: ToolContext) -> dict:
        assert HushhContext.current().user_id == "owner"
        tool_context.state["hussh:specialist_directive"] = {"kind": "prompt"}
        tool_context.actions.skip_summarization = True
        return {"status": "confirmation_required"}

    child_model = ScriptedLlm([response(call="propose")])
    child = LlmAgent(name="child", model=child_model, tools=[propose])
    parent_model = ScriptedLlm([response(call="child"), response(text="Please confirm")])
    result = await run(agent(parent_model, tools=[AgentTool(agent=child)]))
    assert result.llm_calls == 3
    assert result.state["hussh:specialist_directive"] == {"kind": "prompt"}
    assert len(child_model._requests) == 1  # stop-at-prompt honored
    assert [call.name for call in result.tool_calls] == ["child", "propose"]
    assert [result.name for result in result.tool_results] == ["propose", "child"]
    assert result.tool_results[0].response == {"status": "confirmation_required"}


@pytest.mark.asyncio
async def test_model_failure_after_tool_never_replays_side_effect():
    writes = []

    async def write_once() -> dict:
        writes.append("committed")
        return {"ok": True}

    model = ScriptedLlm([response(call="write_once"), RuntimeError("provider unavailable")])
    with pytest.raises(SpecialistAdkTurnError) as caught:
        await run(agent(model, tools=[write_once]))
    assert isinstance(caught.value.__cause__, RuntimeError)
    assert str(caught.value.__cause__) == "provider unavailable"
    assert caught.value.partial_turn.tool_results[0].response == {"ok": True}
    assert writes == ["committed"]
    assert len(model._requests) == 2
    assert HushhContext.current() is None


@pytest.mark.asyncio
async def test_nested_calls_share_global_budget():
    child = LlmAgent(name="child", model=ScriptedLlm([response(text="child done")]))
    parent = agent(
        ScriptedLlm([response(call="child"), response(text="must not run")]),
        tools=[AgentTool(agent=child)],
    )
    with pytest.raises(SpecialistAdkTurnError) as caught:
        await run(parent, max_llm_calls=2)
    assert isinstance(caught.value.__cause__.__cause__, SpecialistAdkCallLimitError)
    assert caught.value.partial_turn.llm_calls == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_real_runner_stall_cancels_model_and_restores_context(cancel):
    started = asyncio.Event()
    stopped = asyncio.Event()

    class SlowLlm(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            assert HushhContext.current().user_id == "owner"
            started.set()
            try:
                await asyncio.sleep(10)
                yield response(text="late")
            finally:
                stopped.set()

    task = asyncio.create_task(
        run(
            agent(SlowLlm(model="fixture")),
            first_event_timeout_s=0.03,
            between_event_timeout_s=0.03,
        )
    )
    await started.wait()
    if cancel:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        with pytest.raises(SpecialistAdkTurnError) as caught:
            await task
        assert isinstance(caught.value.__cause__, TimeoutError)
    assert stopped.is_set()
    assert HushhContext.current() is None


@pytest.mark.asyncio
async def test_runner_rejects_single_turn_mode_without_rewriting_agent():
    model = ScriptedLlm([response(text="must not run")])
    built = agent(model, mode="single_turn")
    with pytest.raises(SpecialistAdkTurnError) as caught:
        await run(built)
    assert isinstance(caught.value.__cause__, ValueError)
    assert built.mode == "single_turn"
    assert not model._requests


@pytest.mark.parametrize(
    "error,expected",
    [
        (PermissionError("private"), {"error": "consent_denied"}),
        (ValueError("private"), {"error": "invalid_argument"}),
        (RuntimeError("private"), None),
    ],
)
def test_error_callback_does_not_leak_values(error, expected):
    assert hushh_tool_error_callback(tool=None, args={}, tool_context=None, error=error) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["first", "gap", "total", "cancel"])
async def test_bounded_source_closes_on_timeouts_and_cancellation(phase):
    closed = asyncio.Event()

    async def source():
        try:
            if phase == "gap":
                yield "initial"
            if phase == "total":
                while True:
                    await asyncio.sleep(0.005)
                    yield "progress"
            await asyncio.sleep(10)
            yield "late"
        finally:
            closed.set()

    async def consume():
        async for _ in bounded_adk_events(
            source(), first_event_timeout_s=0.03, between_event_timeout_s=0.03, total_timeout_s=0.06
        ):
            pass

    if phase == "cancel":
        task = asyncio.create_task(consume())
        await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        with pytest.raises(AdkEventTimeoutError):
            await consume()
    assert closed.is_set()


@pytest.mark.asyncio
async def test_source_uses_one_context_and_does_not_prefetch_after_yield():
    context = ContextVar("test_source_scope", default=None)
    writes = []
    closed = []

    async def source():
        token = context.set("active")
        try:
            yield "initial"
            writes.append("unexpected prefetch")
        finally:
            context.reset(token)
            closed.append(True)

    events = bounded_adk_events(source())
    assert await anext(events) == "initial"
    await asyncio.sleep(0.01)
    await events.aclose()
    assert writes == []
    assert closed == [True]


@pytest.mark.asyncio
async def test_cancellation_resistant_source_reports_unconfirmed_cleanup(monkeypatch):
    monkeypatch.setattr("hushh_mcp.hushh_adk.events._CLOSE_TIMEOUT_S", 0.02)
    release = asyncio.Event()
    stopped = asyncio.Event()

    async def source():
        try:
            try:
                await asyncio.sleep(10)
            except asyncio.CancelledError:
                await release.wait()
            yield "late"
        finally:
            stopped.set()

    try:
        with pytest.raises(AdkEventCleanupError, match="termination unconfirmed"):
            async for _ in bounded_adk_events(source(), first_event_timeout_s=0.01):
                pass
    finally:
        release.set()
        await asyncio.wait_for(stopped.wait(), timeout=1)


@pytest.mark.asyncio
@adk_test_clock()
async def test_nested_progress_extends_idle_without_prefetch():
    loop = asyncio.get_running_loop()
    progress = [None]
    writes = []

    async def source():
        for _ in range(4):
            await asyncio.sleep(0.025)
            progress[0] = loop.time()
        yield "nested result"
        writes.append("must await demand")
        yield "next result"

    events = bounded_adk_events(
        source(),
        first_event_timeout_s=0.06,
        total_timeout_s=0.5,
        progress_timestamp=lambda: progress[0],
    )
    assert await anext(events) == "nested result"
    await asyncio.sleep(0.03)
    assert writes == []
    await events.aclose()
    assert writes == []


@pytest.mark.asyncio
@adk_test_clock()
async def test_stalled_child_expires_after_last_real_progress():
    loop = asyncio.get_running_loop()
    progress = [None]
    stopped = asyncio.Event()

    async def source():
        try:
            await asyncio.sleep(0.03)
            progress[0] = loop.time()
            await asyncio.Event().wait()
            yield "unreachable"
        finally:
            stopped.set()

    with pytest.raises(AdkEventTimeoutError) as expired:
        async for _ in bounded_adk_events(
            source(),
            first_event_timeout_s=0.06,
            total_timeout_s=0.5,
            progress_timestamp=lambda: progress[0],
        ):
            pass
    assert expired.value.phase == "first_event"
    assert expired.value.elapsed_seconds == 0.09
    assert loop.time() - progress[0] == pytest.approx(0.06)
    assert stopped.is_set()


@pytest.mark.asyncio
@adk_test_clock()
async def test_progress_cannot_extend_total_deadline():
    loop = asyncio.get_running_loop()
    progress = [None]
    stopped = asyncio.Event()

    async def source():
        try:
            while True:
                await asyncio.sleep(0.015)
                progress[0] = loop.time()
            yield "unreachable"
        finally:
            stopped.set()

    with pytest.raises(AdkEventTimeoutError) as expired:
        async for _ in bounded_adk_events(
            source(),
            first_event_timeout_s=0.05,
            total_timeout_s=0.12,
            progress_timestamp=lambda: progress[0],
        ):
            pass
    assert expired.value.phase == "total"
    assert expired.value.elapsed_seconds == 0.12
    assert progress[0] is not None
    assert stopped.is_set()


@pytest.mark.asyncio
@adk_test_clock()
async def test_outer_event_racing_progress_is_not_lost_or_prefetched():
    loop = asyncio.get_running_loop()
    progress = [None]
    visited = []

    async def source():
        for index in range(3):
            await asyncio.sleep(0.02)
            progress[0] = loop.time()
            visited.append(index)
            yield index

    events = bounded_adk_events(
        source(),
        first_event_timeout_s=0.05,
        between_event_timeout_s=0.05,
        total_timeout_s=0.5,
        progress_timestamp=lambda: progress[0],
    )
    for index in range(3):
        assert await anext(events) == index
        await asyncio.sleep(0.02)
        assert visited == list(range(index + 1))
    with pytest.raises(StopAsyncIteration):
        await anext(events)


@pytest.mark.asyncio
@pytest.mark.parametrize("track_progress", [True, False])
@adk_test_clock()
async def test_real_nested_agent_progress_prevents_false_idle_timeout(monkeypatch, track_progress):
    if not track_progress:

        def without_progress(source, **kwargs):
            kwargs["progress_timestamp"] = None
            return bounded_adk_events(source, **kwargs)

        monkeypatch.setattr("hushh_mcp.hushh_adk.turn.bounded_adk_events", without_progress)

    class SlowModel(ScriptedLlm):
        async def generate_content_async(self, llm_request, stream=False):
            await asyncio.sleep(1.0)
            async for item in super().generate_content_async(llm_request, stream):
                yield item

    async def read_value():
        await asyncio.sleep(1.0)
        return {"value": "fixture"}

    child = LlmAgent(
        name="child",
        model=SlowModel([response(call="read_value"), response(text="child answer")]),
        tools=[read_value],
    )
    built = agent(
        ScriptedLlm([response(call="child")]),
        tools=[AgentTool(agent=child, skip_summarization=True)],
    )
    pending = run(
        built,
        # ADK schema initialization has a separate startup allowance.
        # Each child operation is 1s, but their combined hidden work exceeds 2s.
        # Leave scheduling/schema overhead headroom on parallel hosted runners.
        first_event_timeout_s=20.0,
        between_event_timeout_s=2.0,
        total_timeout_s=30.0,
    )
    if not track_progress:
        with pytest.raises(SpecialistAdkTurnError) as failure:
            await pending
        assert isinstance(failure.value.__cause__, AdkEventTimeoutError)
        return
    result = await pending
    assert result.final_text == "child answer"
    assert result.llm_calls == 3
    assert [receipt.name for receipt in result.tool_results] == ["read_value", "child"]


class StreamingLlm(BaseLlm):
    """Answers in pieces when asked to stream, the way a streaming model does, then the whole answer."""

    _pieces: list = PrivateAttr()
    _streamed: list = PrivateAttr(default_factory=list)

    def __init__(self, pieces):
        super().__init__(model="fixture")
        self._pieces = list(pieces)

    async def generate_content_async(self, llm_request, stream=False):
        self._streamed.append(stream)
        if stream:
            for piece in self._pieces:
                yield LlmResponse(
                    content=types.Content(role="model", parts=[types.Part.from_text(text=piece)]),
                    partial=True,
                )
        yield response(text="".join(self._pieces))


@pytest.mark.asyncio
async def test_a_watched_turn_reports_the_answer_as_it_grows_and_still_returns_the_whole_answer():
    model = StreamingLlm(['{"body": "Hel', "lo there", '"}'])
    heard: list[str] = []
    result = await run(agent(model), on_partial_text=heard.append)
    assert heard == ['{"body": "Hel', '{"body": "Hello there', '{"body": "Hello there"}']
    assert result.final_text == '{"body": "Hello there"}'
    assert model._streamed == [True]


@pytest.mark.asyncio
async def test_an_unwatched_turn_does_not_ask_the_model_to_stream():
    model = StreamingLlm(["whole"])
    result = await run(agent(model))
    assert result.final_text == "whole"
    assert model._streamed == [False]


@pytest.mark.asyncio
async def test_a_watcher_that_fails_never_breaks_the_turn():
    model = StreamingLlm(["a", "b"])

    def broken(_text: str) -> None:
        raise RuntimeError("the screen went away")

    result = await run(agent(model), on_partial_text=broken)
    assert result.final_text == "ab"


@pytest.mark.parametrize("started_in", ["task", "thread"])
async def test_a_helper_runs_no_further_step_once_its_device_is_removed(monkeypatch, started_in):
    """Nothing is cancelled here, so only the check in front of each tool can refuse."""
    from hushh_mcp.services import pod_subject_work

    removed: set[str] = set()
    ran: list[str] = []
    monkeypatch.setattr(pod_subject_work, "subject_revoked", lambda device: device in removed)

    async def first() -> dict:
        ran.append("first")
        removed.add("tdv_lost")
        return {"ok": True}

    async def second() -> dict:
        ran.append("second")
        return {"ok": True}

    async def helper() -> str:
        steps = [response(call="first"), response(call="second"), response(text="Done")]
        built = agent(ScriptedLlm(steps), tools=[first, second])
        if started_in == "thread":
            return (await asyncio.to_thread(lambda: asyncio.run(run(built)))).final_text
        return (await asyncio.create_task(run(built))).final_text

    assert await pod_subject_work.run_until_revoked("tdv_other", helper()) == "Done"
    assert ran == ["first", "second"]
    removed.clear()
    ran.clear()
    assert await pod_subject_work.run_until_revoked("tdv_lost", helper()) == "Done"
    assert ran == ["first"]
