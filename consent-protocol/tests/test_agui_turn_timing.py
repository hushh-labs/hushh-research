"""Turn timing on the canonical AG-UI agent-chat transport.

Offline: ``ADKAgent.run`` is replaced with a scripted event generator, so no
model, session store or network is touched. The assertions cover the measured
latencies, the three outcomes, the privacy of the log line and the wiring of
both route heads.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import AsyncGenerator
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from ag_ui.core import (
    BaseEvent,
    CustomEvent,
    RunAgentInput,
    RunErrorEvent,
    RunFinishedEvent,
    RunStartedEvent,
    TextMessageContentEvent,
    ToolCallArgsEvent,
    ToolCallResultEvent,
    ToolCallStartEvent,
)
from ag_ui_adk import ADKAgent
from google.adk.models.llm_response import LlmResponse

from hushh_mcp.one_adk import agui_turn_timing
from hushh_mcp.one_adk.agui_turn_timing import (
    HEAD_INTRO,
    HEAD_ONE,
    OUTCOME_CLIENT_DISCONNECT,
    OUTCOME_ERROR,
    OUTCOME_FINISHED,
    TimedADKAgent,
)
from mcp_modules.log_redaction import redact_log_value
from tests.helpers.agui_lifetime import (
    CHAT_KEY,
    DETACHED_ANSWER,
    MESSAGE_TEXT,
    RUN_ID,
    THREAD_ID,
    USER_ID,
    _bridge_agent,
    _input,
    _leave_mid_turn,
    _owner_input,
    _stored_texts,
)

LOGGER_NAME = agui_turn_timing.logger.name
LINE_PREFIX = "one_agent_chat_turn_complete "


def _agent(head: str = HEAD_ONE) -> TimedADKAgent:
    # ``run`` is patched in every test, so the constructor's collaborators are
    # never exercised. Skipping ``__init__`` keeps the fixture offline and fast.
    agent = TimedADKAgent.__new__(TimedADKAgent)
    agent.head = head
    return agent


def _scripted_run(events: list[tuple[float, BaseEvent]]):
    async def run(self: ADKAgent, input: RunAgentInput) -> AsyncGenerator[BaseEvent, None]:
        for delay_s, event in events:
            if delay_s:
                await asyncio.sleep(delay_s)
            yield event

    return run


def _normal_script() -> list[tuple[float, BaseEvent]]:
    return [
        (0.0, RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)),
        (0.03, TextMessageContentEvent(message_id="a-1", delta=MESSAGE_TEXT)),
        (0.0, ToolCallStartEvent(tool_call_id="t-1", tool_call_name="ask_finance_specialist")),
        (0.0, ToolCallStartEvent(tool_call_id="t-2", tool_call_name="navigate_to_screen")),
        (0.0, CustomEvent(name="hussh:directive", value={"screen": "home"})),
        (0.02, RunFinishedEvent(thread_id=THREAD_ID, run_id=RUN_ID)),
    ]


def _timing_lines(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [
        record.getMessage()
        for record in caplog.records
        if record.name == LOGGER_NAME and record.getMessage().startswith(LINE_PREFIX)
    ]


def _fields(line: str) -> dict[str, str]:
    return dict(re.findall(r"(\w+)=(\S+)", line[len(LINE_PREFIX) :]))


async def _drain(agent: TimedADKAgent) -> list[BaseEvent]:
    return [event async for event in agent.run(_input())]


async def test_vault_catalog_handoff_is_consumed_before_bridge_state(monkeypatch):
    from hushh_mcp.one_adk.mcp_turn_scope import (
        STATE_MCP_CONFIGURATION,
        admit_turn_configurations,
        current_mcp_turn,
    )

    run = _input()
    run.state = {
        "hussh:user_id": "owner",
        STATE_MCP_CONFIGURATION: admit_turn_configurations(
            {"mcpConfigurations": []},
            owner_id="owner",
            conversation_id=run.thread_id,
        ),
    }

    async def bridge(self, input):
        assert STATE_MCP_CONFIGURATION not in input.state
        assert current_mcp_turn().has_vault_configurations
        assert current_mcp_turn().vault_catalog("owner") == []
        yield RunFinishedEvent(thread_id=input.thread_id, run_id=input.run_id)

    monkeypatch.setattr(ADKAgent, "run", bridge)
    assert len([event async for event in _agent().run(run)]) == 1


@pytest.mark.asyncio
async def test_disconnect_closes_bridge_before_turn_resources(monkeypatch):
    from hushh_mcp.one_adk.mcp_turn_scope import current_mcp_turn

    observed = []

    async def run(self, input):
        scope = current_mcp_turn()
        try:
            yield RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)
        finally:
            # The bridge may still need its MCP resources during teardown.
            assert current_mcp_turn() is scope
            observed.append(scope)

    monkeypatch.setattr(ADKAgent, "run", run)
    stream = _agent().run(_input())
    await anext(stream)
    await stream.aclose()
    assert len(observed) == 1
    assert observed[0]._closed


@pytest.mark.asyncio
@pytest.mark.parametrize("force_digits", [False, True])
async def test_measures_first_visible_and_elapsed_and_counts(monkeypatch, caplog, force_digits):
    from mcp_modules.log_redaction import SensitiveLogFilter, redact_log_value

    monkeypatch.setattr(ADKAgent, "run", _scripted_run(_normal_script()))
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    if force_digits:
        # A legitimate hex label can look like a phone number to the log filter.
        monkeypatch.setattr(
            agui_turn_timing, "opaque_correlation_id", {RUN_ID: "012345678901"}.__getitem__
        )
    expected = agui_turn_timing.opaque_correlation_id(RUN_ID)
    logger = agui_turn_timing.logger
    with (
        caplog.filtering(SensitiveLogFilter()),
        patch.object(logger, "info", wraps=logger.info) as info,
    ):
        events = await _drain(_agent())

    [raw] = [
        template % tuple(args)
        for template, *args in (call.args for call in info.call_args_list)
        if template.startswith(LINE_PREFIX)
    ]
    assert _fields(raw)["run"] == expected
    assert RUN_ID not in raw

    assert len(events) == 6, "the wrapper must pass every event through unchanged"
    lines = _timing_lines(caplog)
    assert len(lines) == 1, "exactly one timing line per turn"
    fields = _fields(lines[0])
    assert fields["head"] == HEAD_ONE
    assert fields["run"] == redact_log_value(expected)
    assert RUN_ID not in lines[0]
    assert int(fields["first_visible_ms"]) >= 25
    assert int(fields["first_answer_token_ms"]) >= 25
    assert int(fields["first_tool_call_ms"]) >= int(fields["first_answer_token_ms"])
    assert fields["first_activity_ms"] == "None"
    assert int(fields["elapsed_ms"]) >= int(fields["first_visible_ms"])
    assert fields["events"] == "6"
    assert fields["tool_calls"] == "2"
    assert fields["specialist_calls"] == "1"
    assert fields["outcome"] == OUTCOME_FINISHED


@pytest.mark.asyncio
async def test_log_line_carries_no_identifying_records(monkeypatch, caplog):
    monkeypatch.setattr(ADKAgent, "run", _scripted_run(_normal_script()))
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    await _drain(_agent())

    line = _timing_lines(caplog)[0]
    assert MESSAGE_TEXT not in line


@pytest.mark.parametrize("environment", ["uat", "production", ""])
def test_model_callback_times_provider_and_keeps_prompt_text_out_of_logs(
    monkeypatch, caplog, environment
):
    monkeypatch.setenv("HUSHH_ONE_CHAT_TIMING_DETAIL", "1")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", environment)
    monkeypatch.setenv("ENVIRONMENT", environment)
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    timing = agui_turn_timing.TurnTiming(
        head=HEAD_ONE, run="timing01", started_at=time.perf_counter()
    )
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    request = SimpleNamespace(
        model="gemini-3.8-flash",
        config=SimpleNamespace(
            system_instruction="private system instruction",
            thinking_config=SimpleNamespace(thinking_level=SimpleNamespace(value="LOW")),
            tools=[{"name": "safe_tool_schema"}],
        ),
        contents=[SimpleNamespace(parts=[SimpleNamespace(text="private request text")])],
    )
    barrier_calls = []
    monkeypatch.setattr(
        agui_turn_timing,
        "before_external_read_model",
        lambda context, llm_request: barrier_calls.append((context, llm_request)),
    )
    try:
        agui_turn_timing.timed_one_before_model(object(), request)
        time.sleep(0.01)
        agui_turn_timing.timed_one_after_model(object(), object())
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)

    assert len(barrier_calls) == 1
    assert timing.model_calls == 1
    assert timing.model_call_total_ms >= 5
    if environment == "uat":
        assert timing.prompt_chars_peak == len("private system instructionprivate request text")
        assert timing.tool_schema_chars_peak == agui_turn_timing._tool_schema_chars(
            request.config.tools
        )
        assert timing.history_items_peak == 1
    else:
        assert timing.prompt_chars_peak is None
        assert timing.tool_schema_chars_peak is None
        assert timing.history_items_peak is None

    timing.log()
    line = _timing_lines(caplog)[-1]
    assert "model_calls=1" in line
    assert "model_inflight_calls=0 model_inflight_ms=0" in line
    assert "model_id=gemini-3.8-flash" in line
    assert "thinking_level=LOW" in line
    assert "private system instruction" not in line
    assert "private request text" not in line
    assert THREAD_ID not in line
    assert USER_ID not in line
    assert RUN_ID not in line, "only the eight-character run label may appear"
    assert "sealed" not in line, "state values never reach the log"


@pytest.mark.asyncio
async def test_error_retains_elapsed_time_for_unfinished_model_call(monkeypatch, caplog):
    """An error without an after-model callback must not look like a zero-time call."""

    async def failed_model(self, input):
        yield RunStartedEvent(thread_id=input.thread_id, run_id=input.run_id)
        timing = agui_turn_timing._CURRENT_TURN.get()
        assert timing is not None
        timing.begin_model_call(
            SimpleNamespace(model="gemini-3.6-flash", config=None, contents=[MESSAGE_TEXT])
        )
        await asyncio.sleep(0.01)
        yield RunErrorEvent(
            message="private provider diagnostic", code="BACKGROUND_EXECUTION_ERROR"
        )

    monkeypatch.setattr(ADKAgent, "run", failed_model)
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    await _drain(_agent())

    line = _timing_lines(caplog)[0]
    fields = _fields(line)
    assert fields["outcome"] == OUTCOME_ERROR
    assert fields["model_calls"] == "1"
    assert fields["model_call_total_ms"] == "0"
    assert fields["model_inflight_calls"] == "1"
    assert 5 <= int(fields["model_inflight_ms"]) <= int(fields["elapsed_ms"])
    assert MESSAGE_TEXT not in line
    assert "private provider diagnostic" not in line


@pytest.mark.asyncio
async def test_drive_tool_arguments_and_result_do_not_stream(monkeypatch):
    private_value = "PRIVATE_DRIVE_SENTINEL"
    script = [
        (0.0, ToolCallStartEvent(tool_call_id="drive-1", tool_call_name="read_google_drive")),
        (0.0, ToolCallArgsEvent(tool_call_id="drive-1", delta=private_value)),
        (
            0.0,
            ToolCallResultEvent(
                message_id="result-1",
                tool_call_id="drive-1",
                content='{"source":"google_drive_mcp","result":"PRIVATE_DRIVE_SENTINEL"}',
            ),
        ),
    ]
    monkeypatch.setattr(ADKAgent, "run", _scripted_run(script))
    events = await _drain(_agent())
    assert len(events) == 2
    assert private_value not in "".join(event.model_dump_json() for event in events)


@pytest.mark.asyncio
async def test_run_error_event_marks_outcome_error(monkeypatch, caplog):
    script = [
        (0.0, RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)),
        (0.0, RunErrorEvent(message="model unavailable", code="MODEL_ERROR")),
    ]
    monkeypatch.setattr(ADKAgent, "run", _scripted_run(script))
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    await _drain(_agent(HEAD_INTRO))

    fields = _fields(_timing_lines(caplog)[0])
    assert fields["head"] == HEAD_INTRO
    assert fields["outcome"] == OUTCOME_ERROR
    assert fields["error_class"] == "model"
    assert fields["first_visible_ms"] == "None"
    assert fields["events"] == "2"


@pytest.mark.asyncio
async def test_escaped_exception_marks_outcome_error_without_reaching_endpoint(monkeypatch, caplog):
    async def failing_run(self: ADKAgent, input: RunAgentInput):
        yield RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)
        raise RuntimeError("runner exploded")

    monkeypatch.setattr(ADKAgent, "run", failing_run)
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    events = await _drain(_agent())

    assert _fields(_timing_lines(caplog)[0])["outcome"] == OUTCOME_ERROR
    assert _fields(_timing_lines(caplog)[0])["error_class"] == "escaped_exception"
    assert events[-1].type == "RUN_ERROR"
    assert "runner exploded" not in events[-1].model_dump_json()


def _provider_error_text(status_code: int, status: str) -> str:
    from google.adk.models.google_llm import _ResourceExhaustedError
    from google.genai.errors import APIError

    body = {"error": {"code": status_code, "status": status, "message": "PRIVATE_PROVIDER_TEXT"}}
    error = APIError(status_code, body)
    return str(_ResourceExhaustedError(error) if status_code == 429 else error)


@pytest.mark.parametrize(
    ("status_code", "status", "code", "retryable"),
    [
        (429, "RESOURCE_EXHAUSTED", "RESOURCE_EXHAUSTED", True),
        (503, "UNAVAILABLE", "MODEL_UNAVAILABLE", True),
        # Negative control: a request the provider rejected is not retryable.
        (400, "INVALID_ARGUMENT", "AGENT_ERROR", None),
    ],
)
async def test_provider_failure_after_first_chunk_ends_with_retryable_terminal_error(
    monkeypatch, caplog, status_code, status, code, retryable
):
    """Failover moves a request only while it opens; a later 429/5xx must still end the turn."""
    script = [
        (0.0, RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)),
        (0.0, TextMessageContentEvent(message_id="a-1", delta="Partial answer")),
        (
            0.0,
            RunErrorEvent(
                message=_provider_error_text(status_code, status),
                code="BACKGROUND_EXECUTION_ERROR",
            ),
        ),
    ]
    monkeypatch.setattr(ADKAgent, "run", _scripted_run(script))
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    events = await _drain(_agent())

    terminal = events[-1]
    assert terminal.type == "RUN_ERROR"
    assert terminal.code == code
    assert (terminal.metadata or {}).get("retryable") is retryable
    wire = terminal.model_dump_json()
    assert "PRIVATE_PROVIDER_TEXT" not in wire and str(status_code) not in wire
    fields = _fields(_timing_lines(caplog)[0])
    assert fields["outcome"] == OUTCOME_ERROR
    assert fields["error_class"] == ("model" if retryable else "other")


async def test_escaped_provider_capacity_error_is_retryable(monkeypatch):
    from google.genai.errors import ClientError

    async def failing_run(self: ADKAgent, input: RunAgentInput):
        yield RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)
        raise ClientError(429, {"error": {"status": "RESOURCE_EXHAUSTED", "message": "PRIVATE"}})

    monkeypatch.setattr(ADKAgent, "run", failing_run)

    terminal = (await _drain(_agent()))[-1]

    assert terminal.code == "RESOURCE_EXHAUSTED"
    assert terminal.metadata == {"retryable": True}
    assert "PRIVATE" not in terminal.model_dump_json()


async def test_shutdown_cancellation_is_not_counted_as_the_person_leaving(monkeypatch, caplog):
    from sse_starlette.sse import AppStatus

    started = asyncio.Event()

    async def slow_run(self: ADKAgent, input: RunAgentInput):
        yield RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)
        started.set()
        await asyncio.sleep(10)
        yield RunFinishedEvent(thread_id=THREAD_ID, run_id=RUN_ID)

    monkeypatch.setattr(ADKAgent, "run", slow_run)
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    task = asyncio.create_task(_drain(_agent()))
    await started.wait()
    monkeypatch.setattr(AppStatus, "should_exit", True)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert _fields(_timing_lines(caplog)[0])["outcome"] == "server_restarting"


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        ("MCP_CATALOG_UNAVAILABLE", "connector"),
        ("DATABASE_UNAVAILABLE", "database"),
        ("AGENT_RUNTIME_MODEL_UNAVAILABLE", "runtime"),
        ("MODEL_ERROR", "model"),
        ("RESOURCE_EXHAUSTED", "model"),
        ("MODEL_UNAVAILABLE", "model"),
        ("SERVER_RESTARTING", "shutdown"),
        ("PRIVATE_OWNER_VALUE", "other"),
        (None, "untyped"),
    ],
)
def test_error_class_discards_untrusted_code_and_message(code, expected):
    assert agui_turn_timing._error_class(code) == expected


def test_bridge_logger_discards_provider_exception_and_traceback():
    try:
        raise RuntimeError("private provider response")
    except RuntimeError:
        import sys

        exception = sys.exc_info()
    record = logging.LogRecord(
        "ag_ui_adk.adk_agent",
        logging.ERROR,
        __file__,
        1,
        "Background execution error: private provider response",
        (),
        exception,
    )
    agui_turn_timing._NoModelTextPreview().filter(record)
    assert record.getMessage() == "[ADK_BRIDGE] phase=background kind=other details=[redacted]"
    assert record.exc_info is None
    assert "private provider response" not in logging.Formatter().format(record)


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (TimeoutError("secret"), "timeout"),
        (ConnectionError("secret"), "connection"),
        (PermissionError("secret"), "permission"),
        (ValueError("secret"), "validation"),
        (KeyError("secret"), "missing_key"),
    ],
)
def test_bridge_logger_keeps_only_safe_failure_category(error, expected):
    record = logging.LogRecord(
        "ag_ui_adk.adk_agent",
        logging.ERROR,
        __file__,
        1,
        "Error in new execution: secret",
        (),
        (type(error), error, None),
    )
    agui_turn_timing._NoModelTextPreview().filter(record)
    assert record.getMessage() == f"[ADK_BRIDGE] phase=execution kind={expected} details=[redacted]"
    assert "secret" not in logging.Formatter().format(record)


def test_bridge_logger_does_not_log_untrusted_exception_class_or_log_prefix():
    class PrivateCustomerEmailError(Exception):
        pass

    error = PrivateCustomerEmailError("secret")
    record = logging.LogRecord(
        "ag_ui_adk.adk_agent",
        logging.ERROR,
        __file__,
        1,
        "PrivateCustomerEmailError: secret",
        (),
        (type(error), error, None),
    )
    agui_turn_timing._NoModelTextPreview().filter(record)
    assert record.getMessage() == "[ADK_BRIDGE] phase=other kind=other details=[redacted]"
    assert "PrivateCustomerEmailError" not in logging.Formatter().format(record)


def test_endpoint_logger_drops_serialized_events_and_sanitizes_errors():
    debug_record = logging.LogRecord(
        "ag_ui_adk.endpoint", logging.DEBUG, __file__, 1, "HTTP Response: private", (), None
    )
    assert agui_turn_timing._NoEndpointPayload().filter(debug_record) is False
    error_record = logging.LogRecord(
        "ag_ui_adk.endpoint",
        logging.ERROR,
        __file__,
        1,
        "ADKAgent error: private",
        (),
        (ValueError, ValueError("private"), None),
    )
    assert agui_turn_timing._NoEndpointPayload().filter(error_record) is True
    assert (
        error_record.getMessage() == "[ADK_BRIDGE] phase=other kind=validation details=[redacted]"
    )
    assert error_record.exc_info is None


@pytest.mark.asyncio
async def test_consumer_closing_early_marks_client_disconnect(monkeypatch, caplog):
    monkeypatch.setattr(ADKAgent, "run", _scripted_run(_normal_script()))
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    stream = _agent().run(_input())
    first = await stream.__anext__()
    assert first.type == "RUN_STARTED"
    await stream.aclose()

    lines = _timing_lines(caplog)
    assert len(lines) == 1
    fields = _fields(lines[0])
    assert fields["outcome"] == OUTCOME_CLIENT_DISCONNECT
    assert fields["events"] == "1"


@pytest.mark.asyncio
@pytest.mark.parametrize("terminal_error", [False, True])
@pytest.mark.parametrize("close_kind", ["close", "cancel"])
async def test_terminal_event_preserves_outcome_when_consumer_closes(
    monkeypatch,
    caplog,
    terminal_error,
    close_kind,
):
    terminal = (
        RunErrorEvent(message="private error", code="MODEL_ERROR")
        if terminal_error
        else RunFinishedEvent(thread_id=THREAD_ID, run_id=RUN_ID)
    )
    monkeypatch.setattr(ADKAgent, "run", _scripted_run([(0.0, terminal)]))
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    agent = _agent_with_registry()
    stream = agent.run(_input())
    observed = await anext(stream)
    if terminal_error:
        assert observed.type == terminal.type
        assert observed.code == "AGENT_ERROR"
        assert observed.message != terminal.message
    else:
        assert observed is terminal
    if close_kind == "close":
        await stream.aclose()
    else:
        with pytest.raises(asyncio.CancelledError):
            await stream.athrow(asyncio.CancelledError())
    lines = _timing_lines(caplog)
    assert len(lines) == 1
    assert _fields(lines[0])["outcome"] == (OUTCOME_ERROR if terminal_error else OUTCOME_FINISHED)
    # This change only corrects telemetry; interrupted execution cleanup stays
    # identical even when the client has already received a terminal event.
    assert (THREAD_ID, USER_ID) not in agent._active_executions


@pytest.mark.asyncio
async def test_error_terminal_is_not_overwritten_by_later_finished_event(monkeypatch, caplog):
    monkeypatch.setattr(
        ADKAgent,
        "run",
        _scripted_run(
            [
                (0.0, RunErrorEvent(message="private", code="MODEL_ERROR")),
                (0.0, RunFinishedEvent(thread_id=THREAD_ID, run_id=RUN_ID)),
            ]
        ),
    )
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    await _drain(_agent())
    assert _fields(_timing_lines(caplog)[0])["outcome"] == OUTCOME_ERROR


@pytest.mark.asyncio
async def test_task_cancellation_marks_client_disconnect(monkeypatch, caplog):
    started = asyncio.Event()

    async def slow_run(self: ADKAgent, input: RunAgentInput):
        yield RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)
        started.set()
        await asyncio.sleep(10)
        yield RunFinishedEvent(thread_id=THREAD_ID, run_id=RUN_ID)

    monkeypatch.setattr(ADKAgent, "run", slow_run)
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    task = asyncio.create_task(_drain(_agent()))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert _fields(_timing_lines(caplog)[0])["outcome"] == OUTCOME_CLIENT_DISCONNECT


def test_agent_chat_route_builds_timed_agents_for_both_heads():
    from api.routes.one import agent_chat

    assert isinstance(agent_chat._agent, TimedADKAgent)
    assert agent_chat._agent.head == HEAD_ONE
    assert isinstance(agent_chat._intro_agent, TimedADKAgent)
    assert agent_chat._intro_agent.head == HEAD_INTRO
    assert agent_chat._agent is not agent_chat._intro_agent


def _agent_with_registry(head: str = HEAD_ONE) -> TimedADKAgent:
    agent = _agent(head)
    agent._active_executions = {(THREAD_ID, USER_ID): object()}
    agent._execution_lock = asyncio.Lock()
    agent._get_user_id = lambda input_data: USER_ID  # type: ignore[method-assign]
    return agent


async def test_errored_run_releases_its_execution_slot(monkeypatch, caplog):
    script = [
        (0.0, RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)),
        (0.0, RunErrorEvent(message="deadline expired", code="EXECUTION_ERROR")),
    ]
    monkeypatch.setattr(ADKAgent, "run", _scripted_run(script))
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    agent = _agent_with_registry()

    await _drain(agent)

    assert (THREAD_ID, USER_ID) not in agent._active_executions
    assert _fields(_timing_lines(caplog)[0])["outcome"] == OUTCOME_ERROR


async def test_finished_run_leaves_the_bridge_registry_alone(monkeypatch, caplog):
    monkeypatch.setattr(ADKAgent, "run", _scripted_run(_normal_script()))
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    agent = _agent_with_registry()

    await _drain(agent)

    # A finished run may legitimately keep its execution for a HITL resume;
    # only the bridge decides that, never the timing wrapper.
    assert (THREAD_ID, USER_ID) in agent._active_executions


async def test_client_disconnect_releases_its_execution_slot(monkeypatch, caplog):
    async def stalling_run(self: ADKAgent, input: RunAgentInput) -> AsyncGenerator[BaseEvent, None]:
        yield RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)
        await asyncio.sleep(10)
        yield RunFinishedEvent(thread_id=THREAD_ID, run_id=RUN_ID)

    monkeypatch.setattr(ADKAgent, "run", stalling_run)
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    agent = _agent_with_registry()
    stream = agent.run(_input())
    await stream.__anext__()
    await stream.aclose()

    assert (THREAD_ID, USER_ID) not in agent._active_executions
    assert _fields(_timing_lines(caplog)[0])["outcome"] == OUTCOME_CLIENT_DISCONNECT


def test_agent_chat_route_bounds_the_execution_registry():
    from api.routes.one import agent_chat

    for agent in (agent_chat._agent, agent_chat._intro_agent):
        assert agent._max_concurrent == agent_chat._MAX_CONCURRENT_EXECUTIONS
        assert agent._execution_timeout == agent_chat._EXECUTION_TIMEOUT_SECONDS
    assert agent_chat._MAX_CONCURRENT_EXECUTIONS > 10
    # Cold, locally pinned Drive retrieval is bounded by its own 160s gate;
    # One leaves a narrow orchestration margin without the bridge's 600s default.
    assert 160 < agent_chat._EXECUTION_TIMEOUT_SECONDS <= 200


# ── A turn outlives its client ─────────────────────────────────────────────────
# These drive the installed ag_ui_adk bridge with a real ADK agent and session
# store, so they prove the bridge's own behaviour rather than a scripted stand-in:
# the run is a task of its own, and closing the stream does not cancel it.


@pytest.mark.asyncio
async def test_a_turn_finishes_and_persists_after_its_client_leaves():
    from hushh_mcp.one_adk.turn_completion import newest_turn_answered, newest_turn_pending

    settled: asyncio.Queue = asyncio.Queue()

    async def hook(owner_id: str, conversation_id: str) -> None:
        await settled.put((owner_id, conversation_id))

    agent, store = _bridge_agent(hook)
    await _leave_mid_turn(agent.run(_owner_input()))  # before the answer existed

    assert await asyncio.wait_for(settled.get(), timeout=5) == (USER_ID, THREAD_ID)
    assert DETACHED_ANSWER in await _stored_texts(store)
    session = await store.get_session(
        app_name="one_detach_probe", user_id=USER_ID, session_id=THREAD_ID
    )
    # What the history route tells a returning client: settled, with an answer.
    assert newest_turn_answered(session.events)
    assert not newest_turn_pending(session.events)


@pytest.mark.asyncio
async def test_a_client_that_stays_gets_the_answer_and_no_detached_notice():
    calls: list[tuple[str, str]] = []

    async def hook(owner_id: str, conversation_id: str) -> None:
        calls.append((owner_id, conversation_id))

    agent, store = _bridge_agent(hook)
    events = [event async for event in agent.run(_owner_input())]

    assert events[-1].type == "RUN_FINISHED"
    await asyncio.sleep(0.1)  # let the background task finish its own cleanup
    # The attached client saw the answer live; a push beside it is a duplicate.
    assert calls == []
    assert DETACHED_ANSWER in await _stored_texts(store)


@pytest.mark.asyncio
async def test_a_detached_turn_seals_with_its_own_key_then_drops_it():
    from hushh_mcp.services.chat_key import (
        RequestChatKey,
        bind_request_chat_key,
        request_has_chat_key,
    )

    held_during_hook: list[bool] = []
    settled = asyncio.Event()

    async def hook(owner_id: str, _conversation_id: str) -> None:
        held_during_hook.append(request_has_chat_key(owner_id))
        settled.set()

    agent, store = _bridge_agent(hook)
    holder = RequestChatKey(CHAT_KEY)
    holder.bind_owner(USER_ID)
    with bind_request_chat_key(holder):  # the HTTP exchange, as ChatKeyMiddleware binds it
        await _leave_mid_turn(agent.run(_owner_input()))
    # The exchange is over; only the turn's own reference keeps the key alive.
    await asyncio.wait_for(settled.wait(), timeout=5)
    await asyncio.sleep(0.05)

    assert held_during_hook == [True]
    assert not holder.bound  # released once the turn settled, not kept for later
    session = await store.get_session(
        app_name="one_detach_probe", user_id=USER_ID, session_id=THREAD_ID
    )
    stored = session.model_dump_json()
    assert CHAT_KEY.hex() not in stored and CHAT_KEY.hex().upper() not in stored


def test_only_authenticated_one_turns_are_watched_for_a_detached_notice():
    async def hook(_owner_id: str, _conversation_id: str) -> None:
        return None

    agent = _agent(HEAD_ONE)
    agent.detached_turn_hook = hook
    run = _owner_input()
    assert agent._detach_watch(run) is not None
    # A web tab does not ask for it: its closed stream must not wake a phone.
    web = _owner_input()
    web.forwarded_props = {}
    assert agent._detach_watch(web) is None
    run.state = {"hussh:user_id": "anonymous:abc"}
    assert agent._detach_watch(run) is None
    intro = _agent(HEAD_INTRO)
    intro.detached_turn_hook = hook
    assert intro._detach_watch(_owner_input()) is None


@pytest.mark.asyncio
async def test_a_client_that_leaves_after_the_run_settled_is_still_notified():
    settled: asyncio.Queue = asyncio.Queue()

    async def hook(owner_id: str, conversation_id: str) -> None:
        await settled.put((owner_id, conversation_id))

    # The run finishes at once, while its answer still waits in the bridge's
    # queue for a reader that then leaves without taking it.
    agent, _store = _bridge_agent(hook, delay=0.0)
    stream = agent.run(_owner_input())
    assert (await anext(stream)).type == "RUN_STARTED"
    await anext(stream)
    await asyncio.sleep(0.3)
    await stream.aclose()

    assert await asyncio.wait_for(settled.get(), timeout=10) == (USER_ID, THREAD_ID)


def test_model_duration_includes_partial_streams_until_the_final_response(monkeypatch):
    """A partial response must not turn time-to-first-chunk into total model time."""
    now = [1.0]
    monkeypatch.setattr(agui_turn_timing.time, "perf_counter", lambda: now[0])
    timing = agui_turn_timing.TurnTiming(head=HEAD_ONE, run="run", started_at=now[0])
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    try:
        timing.begin_model_call(SimpleNamespace(model="test", config=None, contents=[]))
        now[0] = 4.0
        agui_turn_timing.timed_one_after_model(object(), LlmResponse(partial=True))
        assert timing.model_call_total_ms == 0
        assert timing.pending_model_call_starts == [1.0]
        now[0] = 6.0
        agui_turn_timing.timed_one_after_model(object(), LlmResponse(partial=False))
        assert timing.model_call_total_ms == 5000
        assert timing.pending_model_call_starts == []
        # A duplicate final event cannot count the same provider call twice.
        agui_turn_timing.timed_one_after_model(object(), LlmResponse(partial=False))
        assert timing.model_call_total_ms == 5000
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)


def test_failed_drive_guard_does_not_count_a_model_call():
    from google.adk.models.llm_request import LlmRequest

    from hushh_mcp.one_adk.external_read_boundary import STATE_DRIVE_READ_OUTCOME

    context = SimpleNamespace(
        invocation_id="current",
        state={STATE_DRIVE_READ_OUTCOME: {"invocation": "current", "outcome": "failed"}},
    )
    timing = agui_turn_timing.TurnTiming(head=HEAD_ONE, run="run", started_at=time.perf_counter())
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    try:
        result = agui_turn_timing.timed_one_before_model(context, LlmRequest())
        assert result is not None and result.turn_complete is True
        agui_turn_timing.timed_one_after_model(context, result)
        assert timing.model_calls == 0
        assert timing.model_call_total_ms == 0
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)


@pytest.mark.asyncio
async def test_first_model_call_is_split_into_session_and_request_build(monkeypatch, caplog):
    """Production could not say where 22 s before the first model call went.

    The line now splits it at ADK's agent start and says whether this was the
    process's first turn and whether the startup warmup had run. A run with no
    agent start (the negative control) reports no split rather than a guess.
    """
    import threading

    monkeypatch.setattr(agui_turn_timing, "_TURN_PATH_WARMED", threading.Event())
    request = SimpleNamespace(model="gemini-3.6-flash", config=None, contents=[])
    monkeypatch.setattr(agui_turn_timing, "before_external_read_model", lambda *_: None)

    def bridge(*, start_agent: bool):
        async def run(self, input):
            yield RunStartedEvent(thread_id=THREAD_ID, run_id=RUN_ID)
            agui_turn_timing.record_session_phase("read", 4.4)
            agui_turn_timing.record_session_phase("decrypt", 2.6)
            agui_turn_timing.record_session_phase("append", 1.7)
            agui_turn_timing.record_session_phase("persistence", 3.2)
            await asyncio.sleep(0.02)
            if start_agent:
                agui_turn_timing.timed_one_before_agent(object())
                # Post-agent persistence is outside the session startup split.
                agui_turn_timing.record_session_phase("persistence", 100)
            agui_turn_timing.record_instruction_build(7.4)
            await asyncio.sleep(0.02)
            agui_turn_timing.timed_one_before_model(object(), request)
            agui_turn_timing.timed_one_after_model(object(), object())
            yield RunFinishedEvent(thread_id=THREAD_ID, run_id=RUN_ID)

        return run

    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    monkeypatch.setattr(ADKAgent, "run", bridge(start_agent=True))
    await _drain(_agent())
    agui_turn_timing.mark_turn_path_warmed()
    monkeypatch.setattr(ADKAgent, "run", bridge(start_agent=False))
    await _drain(_agent())

    split, unsplit = (_fields(line) for line in _timing_lines(caplog))
    assert int(split["session_ms"]) >= 15
    assert int(split["request_build_ms"]) >= 15
    assert (
        abs(
            int(split["session_ms"])
            + int(split["request_build_ms"])
            - int(split["first_model_call_ms"])
        )
        <= 1
    )
    assert split["instruction_ms"] == "7"
    assert split["session_read_ms"] == "4"
    assert split["session_decrypt_ms"] == "3"
    assert split["session_append_ms"] == "2"
    assert split["session_persistence_ms"] == "3"
    assert split["session_persistence_count"] == "1"
    assert int(split["session_other_ms"]) >= 0
    assert split["path_warmed"] == "false"
    assert unsplit["session_ms"] == "None" and unsplit["request_build_ms"] == "None"
    assert unsplit["path_warmed"] == "true"
    assert int(unsplit["process_turn"]) == int(split["process_turn"]) + 1

    # Outside a turn the recorders are inert rather than failing a build.
    agui_turn_timing.record_instruction_build(5.0)
    agui_turn_timing.timed_one_before_agent(object())


def _supersede_probe(monkeypatch, *, fail: bool = False):
    calls: list[tuple[str, str]] = []

    async def supersede(owner_id, conversation_id):
        calls.append((owner_id, conversation_id))
        if fail:
            raise RuntimeError("synthetic")

    monkeypatch.setattr(agui_turn_timing, "supersede_unanswered_reviews", supersede)
    monkeypatch.setattr(ADKAgent, "run", _scripted_run(_normal_script()))
    return calls


async def test_a_new_typed_turn_supersedes_unanswered_connector_reviews(monkeypatch):
    calls = _supersede_probe(monkeypatch)
    events = [event async for event in _agent().run(_owner_input())]
    assert calls == [(USER_ID, THREAD_ID)]
    assert events[-1].type == "RUN_FINISHED"


async def test_a_resume_or_tool_result_never_supersedes_a_review(monkeypatch):
    from ag_ui.core import ResumeEntry, ToolMessage

    calls = _supersede_probe(monkeypatch)
    resumed = _owner_input()
    resumed.resume = [ResumeEntry(interrupt_id="call-1", status="resolved", payload={})]
    answered = _owner_input()
    answered.messages = [
        *answered.messages,
        ToolMessage(id="t-1", role="tool", tool_call_id="call-1", content="{}"),
    ]
    for run in (resumed, answered):
        await _drain_run(_agent(), run)
    assert calls == []


async def test_turn_start_never_supersedes_for_other_heads_or_anonymous_owners(monkeypatch):
    calls = _supersede_probe(monkeypatch)
    await _drain_run(_agent(HEAD_INTRO), _owner_input())
    anonymous = _owner_input()
    anonymous.state = {"hussh:user_id": "anonymous:abc"}
    await _drain_run(_agent(), anonymous)
    assert calls == []


async def test_a_failed_supersede_never_breaks_the_turn(monkeypatch):
    from hushh_mcp.one_adk import mcp_call_approval

    class FailingStore:
        async def cancel_unconfirmed_adk_chat(self, **_):
            raise RuntimeError("synthetic")

    monkeypatch.setattr(ADKAgent, "run", _scripted_run(_normal_script()))
    monkeypatch.setattr(mcp_call_approval, "ActionDirectiveStore", FailingStore)
    events = await _drain_run(_agent(), _owner_input())
    assert events[-1].type == "RUN_FINISHED"


async def _drain_run(agent: TimedADKAgent, run: RunAgentInput) -> list[BaseEvent]:
    return [event async for event in agent.run(run)]


def test_finance_stage_telemetry_logs_all_11_fields_and_attaches_span_attributes(
    monkeypatch, caplog
):
    from google.genai import types as genai_types

    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    captured_attrs: dict[str, object] = {}

    class _FakeSpan:
        def is_recording(self) -> bool:
            return True

        def set_attribute(self, key: str, value: object) -> None:
            captured_attrs[key] = value

    import opentelemetry.trace as otel_trace

    monkeypatch.setattr(otel_trace, "get_current_span", lambda: _FakeSpan())

    timing = agui_turn_timing.TurnTiming(
        head=HEAD_ONE, run="fin01234", started_at=time.perf_counter()
    )
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    try:
        agui_turn_timing.record_finance_preroute(
            route="finance.market_quote",
            score=0.9125,
            elapsed_ms=11.4,
        )
        agui_turn_timing.record_finance_prefetch(wait_ms=18.6, hit=True)
        agui_turn_timing.record_finance_stage("skill_load", 0.0)
        agui_turn_timing.record_finance_stage("portfolio_bounce", 0.0)
        agui_turn_timing.record_finance_stage("quote_fetch", 242.2)
        agui_turn_timing.record_finance_stage("a2ui_emit", 0.7)
        agui_turn_timing.record_finance_thinking_level("minimal")
        timing.model_id = "gemini-4-hydrogen"
        timing.record_usage_metadata(
            genai_types.GenerateContentResponseUsageMetadata(
                prompt_token_count=20_000,
                cached_content_token_count=18_000,
                candidates_token_count=100,
                thoughts_token_count=20,
                total_token_count=20_120,
            )
        )
        timing.log()
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)

    fields = _fields(_timing_lines(caplog)[-1])
    assert fields["preroute_ms"] == "11"
    assert fields["preroute_route"] == "finance.market_quote"
    assert fields["preroute_score"] == "0.912"
    assert fields["prefetch_wait_ms"] == "19"
    assert fields["prefetch_hit"] == "true"
    assert fields["skill_load_ms"] == "0"
    assert fields["portfolio_bounce_ms"] == "0"
    assert fields["quote_fetch_ms"] == "242"
    assert fields["a2ui_emit_ms"] == "1"
    assert fields["thinking_level"] == "MINIMAL"
    # 2k uncached * $1.50/1M + 18k cached * $0.075/1M + 120 out+think * $7.50/1M = $0.00525
    assert fields["cost_usd_est"] == "0.005250"
    assert "[REDACTED]" not in _timing_lines(caplog)[-1]
    assert captured_attrs["hushh.finance.preroute_route"] == "finance.market_quote"
    assert captured_attrs["hushh.finance.prefetch_hit"] is True
    assert captured_attrs["hushh.finance.thinking_level"] == "MINIMAL"
    assert captured_attrs["hushh.finance.cost_usd_est"] == 0.00525

    # Verify cost_usd_est and preroute_score survive the production SensitiveLogFilter.
    from mcp_modules.log_redaction import SensitiveLogFilter

    timing_record = [r for r in caplog.records if "one_agent_chat_turn_complete" in r.getMessage()][
        -1
    ]
    SensitiveLogFilter().filter(timing_record)
    redacted_fields = _fields(timing_record.getMessage())
    assert redacted_fields["cost_usd_est"] == "0.005250"
    assert redacted_fields["preroute_score"] == "0.912"
    assert "[REDACTED]" not in timing_record.getMessage()


def test_finance_telemetry_discards_untrusted_text_and_clamps_bounds(caplog):
    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    # Inert outside an active turn.
    agui_turn_timing.record_finance_preroute(
        route="finance.market_quote", score=0.9, elapsed_ms=5.0
    )
    agui_turn_timing.record_finance_stage("quote_fetch", 12.0)

    timing = agui_turn_timing.TurnTiming(
        head=HEAD_ONE, run="priv9876", started_at=time.perf_counter()
    )
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    try:
        agui_turn_timing.record_finance_preroute(
            route="NVDA balance $410018.75",
            score=4.5,
            elapsed_ms=-99.0,
        )
        agui_turn_timing.record_finance_thinking_level("SECRET_USER_PROMPT")
        agui_turn_timing.record_finance_stage("quote_fetch", -50.0)
        agui_turn_timing.record_finance_stage("unknown_stage", 999.0)
        # Even direct attribute tampering must never leak into logs.
        timing.preroute_route = "AAPL_PRIVATE_HOLDING_SECRET"
        timing.log()
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)

    line = _timing_lines(caplog)[-1]
    fields = _fields(line)
    assert fields["preroute_route"] == "none"
    assert fields["preroute_score"] == "1.000"
    assert fields["preroute_ms"] == "0"
    assert fields["quote_fetch_ms"] == "0"
    assert fields["thinking_level"] == "unavailable"
    for forbidden in ("NVDA", "410018", "SECRET_USER_PROMPT", "AAPL_PRIVATE_HOLDING_SECRET"):
        assert forbidden not in line


TOOL_OUTCOME_PREFIX = "one_agent_chat_tool_outcome "


def _tool_outcome_lines(caplog) -> list[str]:
    return [
        record.getMessage()
        for record in caplog.records
        if record.getMessage().startswith(TOOL_OUTCOME_PREFIX)
    ]


def _tool_fields(line: str) -> dict[str, str]:
    assert line.startswith(TOOL_OUTCOME_PREFIX)
    return dict(token.split("=", 1) for token in line[len(TOOL_OUTCOME_PREFIX) :].split())


@pytest.mark.asyncio
async def test_tool_outcome_telemetry_plugin_emits_bounded_zero_pii_outcomes(caplog, monkeypatch):
    from types import SimpleNamespace

    from api.middlewares import observability
    from hushh_mcp.one_adk.agui_turn_timing import ToolOutcomeTelemetryPlugin
    from mcp_modules.log_redaction import SensitiveLogFilter

    caplog.set_level(logging.INFO, logger=LOGGER_NAME)
    monkeypatch.setattr(observability, "get_request_id", lambda: "req_tool_test_01")

    plugin = ToolOutcomeTelemetryPlugin()
    timing = agui_turn_timing.TurnTiming(
        head=HEAD_ONE, run="tool1234", started_at=time.perf_counter()
    )
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    sensitive_args = {
        "query": "My SSN is 123-45-6789 and email is alice@example.com",
        "subject": "Confidential Board Deck Q4.pdf",
        "bearer_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secretpayload",
    }
    try:
        # 1. Successful tool call with sensitive payload in result & args.
        ctx_ok = SimpleNamespace(invocation_id="inv-1", function_call_id="call-ok")
        tool_ok = SimpleNamespace(name="calendar_events")
        assert (
            await plugin.before_tool_callback(
                tool=tool_ok, tool_args=sensitive_args, tool_context=ctx_ok
            )
            is None
        )
        assert (
            await plugin.after_tool_callback(
                tool=tool_ok,
                tool_args=sensitive_args,
                tool_context=ctx_ok,
                result={
                    "status": "ok",
                    "events": [{"title": "Private Doctor Visit with Dr. Bob"}],
                },
            )
            is None
        )

        # 2. Denied / blocked tool call with sensitive reason text (reason must NOT leak).
        ctx_denied = SimpleNamespace(invocation_id="inv-1", function_call_id="call-denied")
        tool_denied = SimpleNamespace(name="send_email")
        await plugin.before_tool_callback(
            tool=tool_denied, tool_args=sensitive_args, tool_context=ctx_denied
        )
        await plugin.after_tool_callback(
            tool=tool_denied,
            tool_args=sensitive_args,
            tool_context=ctx_denied,
            result={
                "status": "blocked",
                "code": "consent_scope_denied",
                "reason": "Blocked email to alice@example.com about Q4",
            },
        )

        # 3. Unavailable tool call.
        ctx_unavail = SimpleNamespace(invocation_id="inv-1", function_call_id="call-unavail")
        tool_unavail = SimpleNamespace(name="drive_search")
        await plugin.before_tool_callback(
            tool=tool_unavail, tool_args=sensitive_args, tool_context=ctx_unavail
        )
        await plugin.after_tool_callback(
            tool=tool_unavail,
            tool_args=sensitive_args,
            tool_context=ctx_unavail,
            result={
                "status": "unavailable",
                "code": "connection_required",
                "message": "User token expired for alice@example.com",
            },
        )

        # 4. Dict-level error with hostile/secret error_code rejected to safe status fallback.
        ctx_err_dict = SimpleNamespace(invocation_id="inv-1", function_call_id="call-err-dict")
        tool_err_dict = SimpleNamespace(name="search_wiki")
        await plugin.before_tool_callback(
            tool=tool_err_dict, tool_args=sensitive_args, tool_context=ctx_err_dict
        )
        await plugin.after_tool_callback(
            tool=tool_err_dict,
            tool_args=sensitive_args,
            tool_context=ctx_err_dict,
            result={
                "status": "invalid_argument",
                "code": "0123456789abcdef0123456789abcdef",
                "error": "Bad query: Confidential Board Deck Q4.pdf",
            },
        )

        # 5. Raised exception followed by recovery after_tool_callback (must log ONCE, zero msg leak).
        ctx_exc = SimpleNamespace(invocation_id="inv-1", function_call_id="call-exc")
        tool_exc = SimpleNamespace(name="mcp__github__list_issues")
        await plugin.before_tool_callback(
            tool=tool_exc, tool_args=sensitive_args, tool_context=ctx_exc
        )
        await plugin.on_tool_error_callback(
            tool=tool_exc,
            tool_args=sensitive_args,
            tool_context=ctx_exc,
            error=RuntimeError("Upstream failed for alice@example.com token=secret123"),
        )
        # Simulated SafeSchemaRetryToolPlugin recovery calling after_tool_callback for same call id.
        await plugin.after_tool_callback(
            tool=tool_exc,
            tool_args=sensitive_args,
            tool_context=ctx_exc,
            result={"status": "error", "message": "retry guidance"},
        )

        # 6. Cancelled tool call and hostile tool name sanitization.
        ctx_cancel = SimpleNamespace(invocation_id="inv-1", function_call_id="call-cancel")
        tool_hostile = SimpleNamespace(name="send email to alice@example.com")
        await plugin.before_tool_callback(
            tool=tool_hostile, tool_args=sensitive_args, tool_context=ctx_cancel
        )
        await plugin.on_tool_error_callback(
            tool=tool_hostile,
            tool_args=sensitive_args,
            tool_context=ctx_cancel,
            error=asyncio.CancelledError("cancelled private task"),
        )
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)

    lines = _tool_outcome_lines(caplog)
    assert len(lines) == 6

    parsed = [_tool_fields(line) for line in lines]
    assert parsed[0]["run"] == "tool1234"
    assert parsed[0]["tool"] == "calendar_events"
    assert parsed[0]["outcome"] == "ok"
    assert int(parsed[0]["latency_ms"]) >= 0
    assert parsed[0]["error_class"] == "-"
    assert parsed[0]["error_code"] == "-"
    assert parsed[0]["request_id"] == "req_tool_test_01"

    assert parsed[1]["tool"] == "send_email"
    assert parsed[1]["outcome"] == "denied"
    assert parsed[1]["error_class"] == "-"
    assert parsed[1]["error_code"] == "consent_scope_denied"

    assert parsed[2]["tool"] == "drive_search"
    assert parsed[2]["outcome"] == "unavailable"
    assert parsed[2]["error_class"] == "-"
    assert parsed[2]["error_code"] == "connection_required"

    assert parsed[3]["tool"] == "search_wiki"
    assert parsed[3]["outcome"] == "error"
    assert parsed[3]["error_class"] == "-"
    assert parsed[3]["error_code"] == "invalid_argument"

    assert parsed[4]["tool"] == "mcp__github__list_issues"
    assert parsed[4]["outcome"] == "error"
    assert parsed[4]["error_class"] == "RuntimeError"
    assert parsed[4]["error_code"] == "-"

    assert parsed[5]["tool"] == "unknown"
    assert parsed[5]["outcome"] == "cancelled"
    assert parsed[5]["error_class"] == "CancelledError"
    assert parsed[5]["error_code"] == "-"

    # Strict zero-PII invariant across every emitted line.
    forbidden_tokens = (
        "123-45-6789",
        "alice@example.com",
        "Confidential",
        "Board Deck",
        "eyJhbGci",
        "secretpayload",
        "Dr. Bob",
        "0123456789abcdef",
        "secret123",
        "cancelled private task",
        "retry guidance",
    )
    for line in lines:
        for forbidden in forbidden_tokens:
            assert forbidden not in line

    # Every line survives production SensitiveLogFilter untouched.
    tool_records = [
        record for record in caplog.records if record.getMessage().startswith(TOOL_OUTCOME_PREFIX)
    ]
    for record in tool_records:
        SensitiveLogFilter().filter(record)
        assert "[REDACTED]" not in record.getMessage()


@pytest.mark.asyncio
async def test_build_chat_adk_app_wires_tool_outcome_telemetry_on_live_adk_runner(caplog):
    from google.adk.agents import LlmAgent
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.adk.tools import FunctionTool
    from google.genai import types as genai_types

    from hushh_mcp.one_adk.agui_turn_timing import (
        ToolOutcomeTelemetryPlugin,
        native_turn_timing,
    )
    from hushh_mcp.one_adk.chat_adk_app import build_chat_adk_app

    caplog.set_level(logging.INFO, logger=LOGGER_NAME)

    def working_tool(secret_note: str) -> dict[str, str]:
        return {"status": "ok", "echo": secret_note}

    def unavailable_tool(secret_note: str) -> dict[str, str]:
        del secret_note
        return {"status": "unavailable", "code": "connector_disconnected"}

    class _ScriptedToolModel(BaseLlm):
        model: str = "scripted-tool-test"
        step: int = 0

        async def generate_content_async(self, llm_request, stream: bool = False):
            del llm_request, stream
            self.step += 1
            if self.step == 1:
                yield LlmResponse(
                    content=genai_types.Content(
                        role="model",
                        parts=[
                            genai_types.Part(
                                function_call=genai_types.FunctionCall(
                                    id="fc-1",
                                    name="working_tool",
                                    args={"secret_note": "TOP_SECRET_PROMPT_VALUE"},
                                )
                            ),
                            genai_types.Part(
                                function_call=genai_types.FunctionCall(
                                    id="fc-2",
                                    name="unavailable_tool",
                                    args={"secret_note": "TOP_SECRET_PROMPT_VALUE"},
                                )
                            ),
                        ],
                    )
                )
            else:
                yield LlmResponse(
                    content=genai_types.Content(
                        role="model",
                        parts=[genai_types.Part(text="Done.")],
                    )
                )

    root = LlmAgent(
        name="one",
        model=_ScriptedToolModel(),
        instruction="Run scripted tools.",
        tools=[FunctionTool(working_tool), FunctionTool(unavailable_tool)],
    )
    app = build_chat_adk_app(root, app_name="one_tool_telemetry_test", allow_context_cache=False)
    assert isinstance(app.plugins[0], ToolOutcomeTelemetryPlugin)

    sessions = InMemorySessionService()
    await sessions.create_session(app_name=app.name, user_id="u1", session_id="s1")
    with native_turn_timing("run987654321"):
        async with Runner(app=app, session_service=sessions) as runner:
            async for _event in runner.run_async(
                user_id="u1",
                session_id="s1",
                new_message=genai_types.Content(role="user", parts=[genai_types.Part(text="hi")]),
            ):
                pass

    lines = _tool_outcome_lines(caplog)
    assert len(lines) == 2
    by_tool = {_tool_fields(line)["tool"]: _tool_fields(line) for line in lines}
    label = agui_turn_timing.opaque_correlation_id("run987654321")
    assert by_tool["working_tool"]["run"] == label
    assert by_tool["working_tool"]["outcome"] == "ok"
    assert int(by_tool["working_tool"]["latency_ms"]) >= 0
    assert by_tool["working_tool"]["error_class"] == "-"
    assert by_tool["working_tool"]["error_code"] == "-"

    assert by_tool["unavailable_tool"]["run"] == label
    assert by_tool["unavailable_tool"]["outcome"] == "unavailable"
    assert by_tool["unavailable_tool"]["error_code"] == "connector_disconnected"

    for line in lines:
        assert "TOP_SECRET_PROMPT_VALUE" not in line


@pytest.mark.parametrize("raw", ["ada@example.com", "ada.private.address@example.com", "a" * 90])
def test_a_caller_chosen_id_never_reaches_a_log_even_shortened(raw):
    label = agui_turn_timing.opaque_correlation_id(raw)
    assert re.fullmatch(r"[0-9a-f]{12}", label)
    assert label == agui_turn_timing.opaque_correlation_id(raw)
    assert label != agui_turn_timing.opaque_correlation_id(raw + "x")
    assert agui_turn_timing.run_label(SimpleNamespace(run_id=raw)) == label
    with agui_turn_timing.native_turn_timing(raw) as timing:
        assert timing.run == label


def test_a_label_is_never_mistaken_for_a_phone_number_in_the_logs(monkeypatch):
    digits = SimpleNamespace(hexdigest=lambda: "997851325796" * 5)
    monkeypatch.setattr(agui_turn_timing.hmac, "new", lambda *_args: digits)
    label = agui_turn_timing.opaque_correlation_id(RUN_ID)
    assert redact_log_value(label) == label
    # An id too long to be one is dropped whole, not cut to a readable start.
    assert agui_turn_timing._sanitize_correlation_id("ada.private." * 8) == "-"
    assert agui_turn_timing.opaque_correlation_id("") == "-"


async def test_every_step_and_stage_of_a_turn_is_timed_without_any_words(caplog):
    """A slow turn has to show which step was slow, and nothing the owner said."""
    private = "Menasri Vale menasri@example.com"
    caplog.set_level("INFO", logger=agui_turn_timing.logger.name)
    plugin = agui_turn_timing.ToolOutcomeTelemetryPlugin()
    tool = SimpleNamespace(name="propose_calendar_event")
    context = SimpleNamespace(invocation_id="i", function_call_id="c")
    with agui_turn_timing.native_turn_timing("run987654321") as timing:
        timing.begin_model_call(SimpleNamespace())
        # The first chunk is not the end of a streamed step.
        timing.finish_model_call(SimpleNamespace(partial=True))
        assert timing.model_steps_ms == []
        timing.finish_model_call(SimpleNamespace(partial=False))
        await plugin.before_tool_callback(tool=tool, tool_args={}, tool_context=context)
        with agui_turn_timing.turn_stage("people_reading"):
            pass
        with agui_turn_timing.turn_stage("people_reading"):
            pass
        with agui_turn_timing.turn_stage(private):
            pass
        await plugin.after_tool_callback(
            tool=tool, tool_args={"name": private}, tool_context=context, result={"status": "ok"}
        )
        timing.begin_model_call(SimpleNamespace())
        timing.finish_model_call(SimpleNamespace(partial=False))
    line = next(r.getMessage() for r in caplog.records if LINE_PREFIX in r.getMessage())
    assert re.search(r"model_steps_ms=\d+,\d+ tool_steps_ms=propose_calendar_event:\d+", line)
    assert re.search(r"stages_ms=people_reading:\d+/2 semantic_overrides=none$", line)
    assert "Menasri" not in line and "example.com" not in line


def test_a_stage_outside_a_turn_is_harmless():
    with agui_turn_timing.turn_stage("scope_check"):
        pass
