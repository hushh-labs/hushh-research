"""A transient model failure ends the turn with a retryable message, however it arrives.

UAT, 2026-10-05: five of fourteen One turns ended on a provider 429 yet reached the
person as a generic failure (the log said error_class=other). The mapping only read
two bridge codes and a status that began a line.
"""

from __future__ import annotations

import logging
import time
from types import SimpleNamespace

import pytest
from ag_ui.core import RunErrorEvent

from hushh_mcp.one_adk import agui_turn_timing
from hushh_mcp.one_adk.run_errors import (
    MODEL_CAPACITY_RUN_ERROR,
    MODEL_UNAVAILABLE_RUN_ERROR,
    transient_model_error_for_exception,
    transient_model_run_error,
)


def test_filter_bridge_mapping_requires_exact_authored_signal():
    from hushh_mcp.one_adk.run_errors import content_filtered_error
    from hushh_mcp.runtime_providers.azure_call_lifecycle import AzureContentFilteredError

    message = str(AzureContentFilteredError())
    assert content_filtered_error(run_error(message)).code == "TEXT_CONTENT_FILTERED"
    assert content_filtered_error(RunErrorEvent(message=message, code="AGENT_ERROR")) is None
    assert content_filtered_error(run_error(message + " untrusted suffix")) is None


def test_rejected_search_receipt_is_unavailable_without_loosening_admission():
    from hushh_mcp.runtime_providers.azure_call_lifecycle import AzureProtocolError

    error = AzureProtocolError("search.invalid_citation")
    assert transient_model_error_for_exception(error) == MODEL_UNAVAILABLE_RUN_ERROR
    assert transient_model_error_for_exception(ValueError(str(error))) is None
    assert transient_model_run_error(run_error(str(error))) == MODEL_UNAVAILABLE_RUN_ERROR
    assert transient_model_run_error(run_error(str(error) + " untrusted suffix")) is None
    assert transient_model_run_error(run_error(str(error), "AGENT_ERROR")) is None


def test_statusless_azure_quota_requires_a_typed_or_exact_bridge_signal():
    from hushh_mcp.runtime_providers.azure_call_lifecycle import AzureRateLimitedError

    error = AzureRateLimitedError()
    message = str(error)
    assert transient_model_error_for_exception(error) == MODEL_CAPACITY_RUN_ERROR
    assert (
        transient_model_error_for_exception(ExceptionGroup("group", [error]))
        == MODEL_CAPACITY_RUN_ERROR
    )
    assert (
        transient_model_error_for_exception(ExceptionGroup("mixed", [error, ValueError()])) is None
    )
    assert transient_model_error_for_exception(RuntimeError(message)) is None
    for code in ("EXECUTION_ERROR", "BACKGROUND_EXECUTION_ERROR"):
        assert transient_model_run_error(run_error(message, code)) == MODEL_CAPACITY_RUN_ERROR
        assert transient_model_run_error(run_error(message + " suffix", code)) is None
    assert transient_model_run_error(run_error(message, "AGENT_ERROR")) is None
    assert MODEL_CAPACITY_RUN_ERROR.metadata == {"retryable": True}


PROVIDER_429 = "429 RESOURCE_EXHAUSTED. {'error': {'code': 429, 'status': 'RESOURCE_EXHAUSTED'}}"
ADK_ADVICE = "\nOn how to mitigate this issue, please refer to:\n\nhttps://example.test/adk\n\n\n"


def run_error(message: str, code: str = "EXECUTION_ERROR") -> RunErrorEvent:
    return RunErrorEvent(message=message, code=code)


@pytest.mark.parametrize(
    "message",
    [
        PROVIDER_429,
        ADK_ADVICE + PROVIDER_429,
        "Error in node one: " + PROVIDER_429,
        "unhandled error while streaming: 429 RESOURCE_EXHAUSTED. quota",
    ],
    ids=["plain", "adk_advice", "wrapped_in_a_node", "mid_line"],
)
@pytest.mark.parametrize(
    "code",
    ["EXECUTION_ERROR", "BACKGROUND_EXECUTION_ERROR", "AGENT_ERROR", "SOMETHING_ELSE"],
)
def test_a_provider_429_is_capacity_wherever_the_status_sits(message, code):
    assert transient_model_run_error(run_error(message, code)) == MODEL_CAPACITY_RUN_ERROR


@pytest.mark.parametrize(
    "message",
    [
        "503 UNAVAILABLE. {'error': 'x'}",
        "Error in node one: 500 INTERNAL. backend error",
        "504 DEADLINE_EXCEEDED. upstream",
    ],
)
def test_provider_5xx_is_a_brief_unavailability(message):
    assert transient_model_run_error(run_error(message)) == MODEL_UNAVAILABLE_RUN_ERROR


@pytest.mark.parametrize(
    "message",
    [
        "400 INVALID_ARGUMENT. bad request",
        "401 UNAUTHENTICATED. nope",
        "Failed to process tool results: boom",
        "retry after 14290 RESOURCE_EXHAUSTED style counters",  # digits glued to the status
        "the 429 was handled",  # a bare number is not a provider status
        "",
        None,
    ],
)
def test_other_errors_are_left_alone(message):
    assert transient_model_run_error(run_error(message or "")) is None


def test_an_already_authored_error_is_not_mapped_again():
    assert transient_model_run_error(MODEL_CAPACITY_RUN_ERROR) is None
    assert transient_model_run_error(MODEL_UNAVAILABLE_RUN_ERROR) is None


def test_the_mapped_event_never_carries_provider_text():
    mapped = transient_model_run_error(run_error("PRIVATE_PROVIDER_TEXT " + PROVIDER_429))
    assert "PRIVATE_PROVIDER_TEXT" not in mapped.model_dump_json()
    assert "429" not in mapped.model_dump_json()


class ProviderError(Exception):
    def __init__(self, code: int, status: str) -> None:
        super().__init__("provider")
        self.code = code
        self.status = status


def test_a_429_inside_a_task_group_failure_is_still_capacity():
    group = ExceptionGroup(
        "unhandled errors in a TaskGroup", [ProviderError(429, "RESOURCE_EXHAUSTED")]
    )
    assert transient_model_error_for_exception(group) == MODEL_CAPACITY_RUN_ERROR


def test_a_nested_group_is_searched_and_a_non_transient_group_is_not_mapped():
    nested = ExceptionGroup(
        "outer",
        [ValueError("x"), ExceptionGroup("inner", [ProviderError(503, "UNAVAILABLE")])],
    )
    assert transient_model_error_for_exception(nested) == MODEL_UNAVAILABLE_RUN_ERROR
    assert transient_model_error_for_exception(ExceptionGroup("g", [ValueError("x")])) is None


def test_a_plain_provider_exception_is_still_mapped():
    assert transient_model_error_for_exception(ProviderError(429, "RESOURCE_EXHAUSTED")) == (
        MODEL_CAPACITY_RUN_ERROR
    )
    assert transient_model_error_for_exception(RuntimeError("x")) is None


def test_non_transient_azure_leaf_does_not_hide_later_transient_failure():
    import httpx
    from openai import APIStatusError

    def error(status):
        return APIStatusError(
            "private provider detail",
            response=httpx.Response(status, request=httpx.Request("POST", "https://example.test")),
            body=None,
        )

    group = ExceptionGroup("mixed", [error(401), error(503)])
    assert transient_model_error_for_exception(group) == MODEL_UNAVAILABLE_RUN_ERROR


def _timing() -> agui_turn_timing.TurnTiming:
    return agui_turn_timing.TurnTiming(head="one", run="run", started_at=time.perf_counter())


def _fields(caplog) -> dict[str, str]:
    (line,) = [
        record.getMessage()
        for record in caplog.records
        if record.getMessage().startswith("one_agent_chat_turn_complete")
    ]
    return dict(part.split("=", 1) for part in line.split()[1:] if "=" in part)


@pytest.mark.parametrize(
    ("code", "expected"),
    [
        ("EXECUTION_ERROR", "execution.error"),
        ("BACKGROUND_EXECUTION_ERROR", "background.execution.error"),
        ("RESOURCE_EXHAUSTED", "resource.exhausted"),
        ("PRIVATE_OWNER_VALUE", "unlisted"),
        (None, "untyped"),
    ],
)
def test_the_timing_line_names_a_known_run_error_code_and_nothing_else(caplog, code, expected):
    timing = _timing()
    timing.observe(RunErrorEvent(message="m", code=code))
    caplog.set_level(logging.INFO, logger=agui_turn_timing.logger.name)
    timing.log()
    fields = _fields(caplog)
    assert fields["error_code"] == expected
    assert "PRIVATE_OWNER_VALUE" not in caplog.text


def test_the_timing_line_counts_the_tools_every_model_step_is_offered(caplog):
    timing = _timing()
    config = SimpleNamespace(
        tools=[
            SimpleNamespace(function_declarations=[object()] * 66),
            SimpleNamespace(function_declarations=[object()] * 61),
            SimpleNamespace(function_declarations=None),
        ]
    )
    timing.begin_model_call(SimpleNamespace(model="gemini-3.6-flash", config=config, contents=[]))
    timing.begin_model_call(
        SimpleNamespace(
            model="gemini-3.6-flash",
            config=SimpleNamespace(tools=[SimpleNamespace(function_declarations=[object()] * 3)]),
            contents=[],
        )
    )
    caplog.set_level(logging.INFO, logger=agui_turn_timing.logger.name)
    timing.log()
    assert _fields(caplog)["tools_peak"] == "127"


def test_a_logged_code_survives_the_log_redactor(caplog):
    """The redactor masks long identifier-like tokens; the code must not look like one."""
    from mcp_modules.log_redaction import REDACTED, redact_log_value

    for code in (
        "BACKGROUND_EXECUTION_ERROR",
        "TOOL_RESULT_PROCESSING_ERROR",
        "TOOL_RESULT_BUFFER_ERROR",
    ):
        logged = agui_turn_timing._error_code(code)
        assert redact_log_value(logged) != REDACTED, code


@pytest.mark.parametrize("status", [429, 503])
def test_azure_sdk_transient_status_is_safe_capacity_or_unavailable(status):
    import httpx
    from openai import APIStatusError

    from hushh_mcp.one_adk.run_errors import transient_model_error_for_exception

    error = APIStatusError(
        "untrusted private provider body",
        response=httpx.Response(
            status, request=httpx.Request("POST", "https://synthetic.openai.azure.com")
        ),
        body={},
    )
    expected = MODEL_CAPACITY_RUN_ERROR if status == 429 else MODEL_UNAVAILABLE_RUN_ERROR
    assert transient_model_error_for_exception(error) == expected
    assert transient_model_run_error(run_error(f"Error code: {status} - private body")) == expected
    assert "private body" not in expected.message
    assert transient_model_run_error(run_error("Error code: 401 - private body")) is None


async def _native_terminal(source, *, settle=None) -> bytes:
    """The last frame the private agent's native stream sends for one turn."""
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk.native_chat_stream import native_chat_frames
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission

    frames = [
        frame
        async for frame in native_chat_frames(
            source,
            owner_id="owner",
            conversation_id="native-errors",
            require_access=AsyncMock(),
            settle=settle or AsyncMock(),
            admission=PodUpgradeAdmission(log_resolver=lambda: None),
            incarnation="native-errors",
        )
    ]
    return frames[-1]


def _error_frame(code: str) -> bytes:
    return f'event: error\ndata: {{"code":"{code}"}}\n\n'.encode()


@pytest.mark.parametrize(
    ("error_code", "error_message", "public"),
    [
        (
            "RESOURCE_EXHAUSTED",
            "429 RESOURCE_EXHAUSTED. {'private': 'prompt'}",
            "RESOURCE_EXHAUSTED",
        ),
        ("UNAVAILABLE", "503 UNAVAILABLE. {'private': 'prompt'}", "MODEL_UNAVAILABLE"),
        ("SAFETY", None, "TEXT_CONTENT_FILTERED"),
        ("PROHIBITED_CONTENT", "private provider detail", "TEXT_CONTENT_FILTERED"),
        ("MODEL_ARMOR", None, "TEXT_CONTENT_FILTERED"),
        ("MODEL_RETURNED_NO_CONTENT", None, "AGENT_RUNTIME_EMPTY_RESPONSE"),
        # Nothing recognisable keeps the generic code and never the provider's text.
        ("ValueError", "private prompt fragment", "AGENT_ERROR"),
        ("private-provider-code", "private detail", "AGENT_ERROR"),
        ("INVALID_ARGUMENT", "400 INVALID_ARGUMENT. {'private': 'prompt'}", "AGENT_ERROR"),
        ("MALFORMED_FUNCTION_CALL", "private call", "AGENT_ERROR"),
    ],
)
async def test_native_chat_names_the_failure_without_its_text(
    caplog, error_code, error_message, public
):
    from google.adk.events import Event

    async def source():
        yield Event(author="one", error_code=error_code, error_message=error_message)

    caplog.set_level(logging.INFO)
    from hushh_mcp.services.sandbox_timing import bind_pod_request, reset_pod_request

    token = bind_pod_request("edge_" + "1" * 32)
    try:
        assert await _native_terminal(source) == _error_frame(public)
    finally:
        reset_pod_request(token)
    assert "phase=native_step_failed" in caplog.text
    assert "private" not in caplog.text
    assert f"one.native_chat_failed code={public.lower().replace('_', '.')}" in caplog.text


@pytest.mark.parametrize("finish", ["SAFETY", "BLOCKLIST", "SPII"])
async def test_native_chat_reads_the_sdk_finish_reason_type(finish):
    from google.adk.events import Event
    from google.genai.types import FinishReason

    async def source():
        yield Event(author="one", error_code=FinishReason(finish))

    assert await _native_terminal(source) == _error_frame("TEXT_CONTENT_FILTERED")


async def test_native_chat_tells_an_empty_answer_from_unfinished_work():
    from google.adk.events import Event
    from google.genai.types import Content, Part

    async def empty():
        yield Event(author="one", content=Content(role="model", parts=[]))

    async def unfinished():
        yield Event(author="one", content=Content(role="model", parts=[Part(text="Working")]))
        yield Event(author="one", long_running_tool_ids={"pending"})

    async def unfinished_and_silent():
        yield Event(author="one", long_running_tool_ids={"pending"})

    assert await _native_terminal(empty) == _error_frame("AGENT_RUNTIME_EMPTY_RESPONSE")
    # Work that may already have happened is never reported as a plain empty answer.
    for source in (unfinished, unfinished_and_silent):
        assert await _native_terminal(source) == _error_frame("AGENT_RUNTIME_UNFINISHED_WORK")


async def test_native_chat_maps_an_escaped_exception_and_keeps_unknown_ones_generic():
    from google.genai.errors import ServerError

    async def provider_down():
        raise ServerError(503, {"error": {"code": 503, "status": "UNAVAILABLE"}})
        yield  # pragma: no cover

    async def unknown():
        raise PermissionError("private refusal detail")
        yield  # pragma: no cover

    assert await _native_terminal(provider_down) == _error_frame("MODEL_UNAVAILABLE")
    assert await _native_terminal(unknown) == _error_frame("AGENT_ERROR")
