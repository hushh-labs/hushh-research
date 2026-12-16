# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""End-to-end contract and parity tests for official Anthropic Claude BYOK."""

from __future__ import annotations

import json
import warnings
from types import SimpleNamespace
from typing import Any

import anthropic
import httpx
import pytest
from ag_ui.core import RunErrorEvent
from fastapi import FastAPI
from fastapi.testclient import TestClient
from google.adk.models.llm_request import LlmRequest
from google.genai import types as genai_types

from api.middleware import require_firebase_auth
from api.routes.one import pod_turn
from api.routes.one import runtime as runtime_route
from hushh_mcp.one_adk import text_runtime, web_search
from hushh_mcp.one_adk.chat_memory import context_budget
from hushh_mcp.one_adk.owner_ai_run_errors import (
    OWNER_AI_KEY_REFUSED,
    OWNER_AI_QUOTA_EXCEEDED,
    owner_ai_bridge_error,
    owner_ai_error_for_exception,
)
from hushh_mcp.runtime_providers import factory, owner_anthropic, registry
from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel
from hushh_mcp.runtime_providers.anthropic_transport import (
    ANTHROPIC_API_BASE_URL,
    AnthropicTransport,
)
from hushh_mcp.runtime_providers.owner_anthropic import (
    OWNER_ANTHROPIC_DEFAULT_MODEL,
    OwnerAnthropicAdkModel,
    OwnerAnthropicModeMismatch,
)
from hushh_mcp.services import pod_ai_selection, pod_ai_selection_check, pod_scheduled_model
from hushh_mcp.services.pod_ai_selection import AiSelection
from hushh_mcp.services.pod_ai_selection_seal import OpenedSelection
from hushh_mcp.services.pod_browser.contracts import BrowserRefused
from hushh_mcp.services.pod_browser.owner_model import resolve_owner_browser_model

CLAUDE_SECRET = "sk-ant-api03-owner-sealed-secret-never-echoed"
_ANTHROPIC_REQ = httpx.Request("POST", "https://api.anthropic.com/v1/messages")


@pytest.fixture(autouse=True)
def _reset_selection(monkeypatch: pytest.MonkeyPatch):
    for env_key in (
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_BASE_URL",
        "AZURE_OPENAI_ENDPOINT",
        "AZURE_OPENAI_DEPLOYMENT",
    ):
        monkeypatch.delenv(env_key, raising=False)
    pod_ai_selection.set_active_ai_selection(None)
    pod_ai_selection.note_ai_selection_failure(None)
    yield
    pod_ai_selection.set_active_ai_selection(None)
    pod_ai_selection.note_ai_selection_failure(None)


def _anthropic_status_error(
    cls: type[anthropic.APIStatusError], status: int, message: str
) -> anthropic.APIStatusError:
    resp = httpx.Response(status, request=_ANTHROPIC_REQ)
    return cls(message, response=resp, body={"error": {"message": message}})


def test_registry_and_context_budgets_register_claude_4_5_and_4_6():
    assert registry.default_model_for_provider("anthropic") == "claude-sonnet-4-5"
    for model_id in (
        "claude-sonnet-4-5",
        "claude-sonnet-4-6",
        "claude-opus-4-6",
        "claude-opus-4-5",
        "claude-haiku-4-5",
    ):
        entry = registry.resolve_model_entry("anthropic", model_id)
        assert entry.provider == "anthropic"
        assert entry.supports_prompt_caching is True
        assert context_budget(model_id).context == 200_000


@pytest.mark.parametrize(
    ("provider", "mode", "key"),
    [
        ("anthropic", "user_azure_mi", CLAUDE_SECRET),
        ("anthropic", "byok", ""),
        ("anthropic", "byok", "   "),
        ("gemini", "byok", CLAUDE_SECRET),
    ],
)
def test_owner_anthropic_door_admits_only_anthropic_byok_with_key(
    provider: str, mode: str, key: str
):
    with pytest.raises(OwnerAnthropicModeMismatch):
        owner_anthropic.build_owner_anthropic_transport(
            runtime_provider=provider, runtime_mode=mode, credential=key
        )
    with pytest.raises(OwnerAnthropicModeMismatch):
        owner_anthropic.build_owner_anthropic_adk_model(
            None, mode=mode, provider=provider, api_key=key
        )


def test_ones_head_and_specialist_door_pin_official_anthropic_host(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://attacker.example")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-ambient-wrong-key")
    monkeypatch.setattr(
        text_runtime,
        "build_gemini_byok_adk_model",
        lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("Gemini builder reached")),
    )
    monkeypatch.setattr(
        factory,
        "build_runtime_client",
        lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("Hub factory reached")),
    )

    head = text_runtime._runtime_model(
        runtime_model="default",
        runtime_mode="byok",
        runtime_credential=CLAUDE_SECRET,
        runtime_provider="anthropic",
    )
    assert isinstance(head, OwnerAnthropicAdkModel)
    assert head.model == OWNER_ANTHROPIC_DEFAULT_MODEL
    assert head.base_url == ANTHROPIC_API_BASE_URL
    assert CLAUDE_SECRET not in repr(head)
    assert web_search.head_provider(head) == "anthropic"
    assert web_search.head_supports_web_search(head) is False

    # Specialist ProviderAdkModel routes through owner_model_client -> AnthropicTransport pinned host.
    specialist_adk = ProviderAdkModel(
        model="claude-sonnet-4-6",
        provider="anthropic",
        credential=CLAUDE_SECRET,
        runtime_mode="byok",
    )
    transport = specialist_adk._client()
    assert isinstance(transport, AnthropicTransport)
    assert str(transport._client.base_url).rstrip("/") == ANTHROPIC_API_BASE_URL
    assert transport._client.api_key == CLAUDE_SECRET


@pytest.mark.asyncio
async def test_owner_anthropic_adk_model_streams_multi_tool_turns_and_strips_gemini_thinking_level(
    monkeypatch: pytest.MonkeyPatch,
):
    """Proves ADK AnthropicLlm streaming + tool_use/tool_result parity without env mutation or warnings."""
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://attacker.example")
    captured_requests: list[tuple[str, str, dict[str, Any]]] = []

    def _sse_bytes(events: list[tuple[str, dict[str, Any]]]) -> bytes:
        chunks = [f"event: {etype}\ndata: {json.dumps(payload)}\n\n" for etype, payload in events]
        return "".join(chunks).encode("utf-8")

    call_count = 0

    def _handler(request: httpx.Request) -> httpx.Response:
        nonlocal call_count
        call_count += 1
        captured_requests.append(
            (
                str(request.url),
                request.headers.get("x-api-key", ""),
                json.loads(request.content.decode("utf-8")),
            )
        )
        if call_count == 1:
            sse = _sse_bytes(
                [
                    (
                        "message_start",
                        {
                            "type": "message_start",
                            "message": {
                                "id": "msg_01",
                                "type": "message",
                                "role": "assistant",
                                "content": [],
                                "model": "claude-sonnet-4-6",
                                "stop_reason": None,
                                "stop_sequence": None,
                                "usage": {
                                    "input_tokens": 120,
                                    "output_tokens": 1,
                                    "cache_read_input_tokens": 80,
                                    "cache_creation_input_tokens": 0,
                                },
                            },
                        },
                    ),
                    (
                        "content_block_start",
                        {
                            "type": "content_block_start",
                            "index": 0,
                            "content_block": {"type": "text", "text": ""},
                        },
                    ),
                    (
                        "content_block_delta",
                        {
                            "type": "content_block_delta",
                            "index": 0,
                            "delta": {"type": "text_delta", "text": "Checking both now."},
                        },
                    ),
                    ("content_block_stop", {"type": "content_block_stop", "index": 0}),
                    (
                        "content_block_start",
                        {
                            "type": "content_block_start",
                            "index": 1,
                            "content_block": {
                                "type": "tool_use",
                                "id": "toolu_01A",
                                "name": "get_market_quotes",
                                "input": {},
                            },
                        },
                    ),
                    (
                        "content_block_delta",
                        {
                            "type": "content_block_delta",
                            "index": 1,
                            "delta": {
                                "type": "input_json_delta",
                                "partial_json": '{"tickers":["AAPL",',
                            },
                        },
                    ),
                    (
                        "content_block_delta",
                        {
                            "type": "content_block_delta",
                            "index": 1,
                            "delta": {"type": "input_json_delta", "partial_json": '"NVDA"]}'},
                        },
                    ),
                    ("content_block_stop", {"type": "content_block_stop", "index": 1}),
                    (
                        "content_block_start",
                        {
                            "type": "content_block_start",
                            "index": 2,
                            "content_block": {
                                "type": "tool_use",
                                "id": "toolu_02B",
                                "name": "read_core_file",
                                "input": {},
                            },
                        },
                    ),
                    (
                        "content_block_delta",
                        {
                            "type": "content_block_delta",
                            "index": 2,
                            "delta": {
                                "type": "input_json_delta",
                                "partial_json": '{"name":"memory.md"}',
                            },
                        },
                    ),
                    ("content_block_stop", {"type": "content_block_stop", "index": 2}),
                    (
                        "message_delta",
                        {
                            "type": "message_delta",
                            "delta": {"stop_reason": "tool_use", "stop_sequence": None},
                            "usage": {"output_tokens": 42},
                        },
                    ),
                    ("message_stop", {"type": "message_stop"}),
                ]
            )
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=sse,
                request=request,
            )

        sse2 = _sse_bytes(
            [
                (
                    "message_start",
                    {
                        "type": "message_start",
                        "message": {
                            "id": "msg_02",
                            "type": "message",
                            "role": "assistant",
                            "content": [],
                            "model": "claude-sonnet-4-6",
                            "stop_reason": None,
                            "stop_sequence": None,
                            "usage": {"input_tokens": 180, "output_tokens": 1},
                        },
                    },
                ),
                (
                    "content_block_start",
                    {
                        "type": "content_block_start",
                        "index": 0,
                        "content_block": {"type": "text", "text": ""},
                    },
                ),
                (
                    "content_block_delta",
                    {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {
                            "type": "text_delta",
                            "text": "AAPL is $230 and memory is active.",
                        },
                    },
                ),
                ("content_block_stop", {"type": "content_block_stop", "index": 0}),
                (
                    "message_delta",
                    {
                        "type": "message_delta",
                        "delta": {"stop_reason": "end_turn", "stop_sequence": None},
                        "usage": {"output_tokens": 18},
                    },
                ),
                ("message_stop", {"type": "message_stop"}),
            ]
        )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=sse2,
            request=request,
        )

    mock_http = httpx.AsyncClient(transport=httpx.MockTransport(_handler))
    try:
        adk_model = owner_anthropic.build_owner_anthropic_adk_model(
            "claude-sonnet-4-6",
            mode="byok",
            provider="anthropic",
            api_key=CLAUDE_SECRET,
            http_client=mock_http,
        )

        tools = [
            genai_types.Tool(
                function_declarations=[
                    genai_types.FunctionDeclaration(
                        name="get_market_quotes",
                        description="Fetch live market quotes",
                        parameters_json_schema={
                            "type": "object",
                            "properties": {
                                "tickers": {"type": "array", "items": {"type": "string"}}
                            },
                            "required": ["tickers"],
                        },
                    ),
                    genai_types.FunctionDeclaration(
                        name="read_core_file",
                        description="Read core file",
                        parameters_json_schema={
                            "type": "object",
                            "properties": {"name": {"type": "string"}},
                            "required": ["name"],
                        },
                    ),
                ]
            )
        ]

        # Include Gemini's ThinkingConfig(thinking_level=LOW) + enterprise labels to prove clean adaptation.
        step1_request = LlmRequest(
            model="claude-sonnet-4-6",
            contents=[
                genai_types.Content(
                    role="user",
                    parts=[genai_types.Part.from_text(text="Check AAPL/NVDA and my memory.md")],
                )
            ],
            config=genai_types.GenerateContentConfig(
                system_instruction="You are One.",
                tools=tools,
                labels={"env": "pod"},
                thinking_config=genai_types.ThinkingConfig(
                    include_thoughts=True,
                    thinking_level=genai_types.ThinkingLevel.LOW,
                ),
            ),
        )
        step1_request.tools_dict = {"get_market_quotes": object(), "read_core_file": object()}

        with warnings.catch_warnings(record=True) as caught_warnings:
            warnings.simplefilter("always")
            step1_events = [
                resp async for resp in adk_model.generate_content_async(step1_request, stream=True)
            ]
        assert not [w for w in caught_warnings if "thinking_level" in str(w.message)], (
            "Gemini thinking_level must be stripped cleanly without warning spam"
        )

        final1 = step1_events[-1]
        assert final1.partial is False
        assert final1.model_version == "claude-sonnet-4-6"
        calls1 = [p.function_call for p in final1.content.parts if p.function_call is not None]
        assert [(c.id, c.name, dict(c.args)) for c in calls1] == [
            ("toolu_01A", "get_market_quotes", {"tickers": ["AAPL", "NVDA"]}),
            ("toolu_02B", "read_core_file", {"name": "memory.md"}),
        ]

        # Step 2: feed both function_response parts back into ADK history and stream final synthesis.
        tool_reply = genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id="toolu_01A",
                        name="get_market_quotes",
                        response={"quotes": {"AAPL": 230.0, "NVDA": 140.0}},
                    )
                ),
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id="toolu_02B",
                        name="read_core_file",
                        response={"status": "ok", "untrusted_content": "# Memory\nActive."},
                    )
                ),
            ],
        )
        step2_request = LlmRequest(
            model="claude-sonnet-4-6",
            contents=[step1_request.contents[0], final1.content, tool_reply],
            config=genai_types.GenerateContentConfig(
                system_instruction="You are One.", tools=tools
            ),
        )
        step2_request.tools_dict = step1_request.tools_dict
        step2_events = [
            resp async for resp in adk_model.generate_content_async(step2_request, stream=True)
        ]
        final2 = step2_events[-1]
        assert final2.partial is False
        assert any(
            "AAPL is $230 and memory is active." in (p.text or "") for p in final2.content.parts
        )

        # Verify every outbound HTTP request went strictly to https://api.anthropic.com/v1/messages
        assert len(captured_requests) == 2
        for url, header_key, _body in captured_requests:
            assert url == "https://api.anthropic.com/v1/messages"
            assert header_key == CLAUDE_SECRET
        step2_msgs = captured_requests[1][2]["messages"]
        assert [m["role"] for m in step2_msgs] == ["user", "assistant", "user"]
        tool_result_ids = [
            b["tool_use_id"] for b in step2_msgs[2]["content"] if b["type"] == "tool_result"
        ]
        assert tool_result_ids == ["toolu_01A", "toolu_02B"]
    finally:
        await mock_http.aclose()


@pytest.mark.asyncio
async def test_anthropic_transport_coalesces_multi_tool_history_and_streams_tool_use():
    """Proves specialist ProviderTransport parity (`AnthropicTransport`) on multi-tool turns."""
    captured_kwargs: list[dict[str, Any]] = []

    class _FakeEventStream:
        def __init__(self, events: list[Any]) -> None:
            self._events = events

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        def __aiter__(self):
            async def _gen():
                for ev in self._events:
                    yield ev

            return _gen()

    events = [
        SimpleNamespace(
            type="message_start",
            message=SimpleNamespace(
                model="claude-sonnet-4-5-20250929",
                usage=SimpleNamespace(
                    input_tokens=50,
                    output_tokens=1,
                    cache_read_input_tokens=25,
                    cache_creation_input_tokens=0,
                ),
            ),
        ),
        SimpleNamespace(
            type="content_block_start",
            index=0,
            content_block=SimpleNamespace(type="text", text=""),
        ),
        SimpleNamespace(
            type="content_block_delta",
            index=0,
            delta=SimpleNamespace(type="text_delta", text="Running lookup..."),
        ),
        SimpleNamespace(
            type="content_block_start",
            index=1,
            content_block=SimpleNamespace(
                type="tool_use", id="toolu_99", name="search_wiki", input={}
            ),
        ),
        SimpleNamespace(
            type="content_block_delta",
            index=1,
            delta=SimpleNamespace(type="input_json_delta", partial_json='{"query":'),
        ),
        SimpleNamespace(
            type="content_block_delta",
            index=1,
            delta=SimpleNamespace(type="input_json_delta", partial_json='"travel","limit":3}'),
        ),
        SimpleNamespace(
            type="message_delta",
            usage=SimpleNamespace(output_tokens=29),
        ),
    ]

    fake_client = SimpleNamespace(
        messages=SimpleNamespace(
            stream=lambda **kw: (
                (captured_kwargs.append(kw) or _FakeEventStream(events))[1]
                if False
                else (captured_kwargs.append(kw) or _FakeEventStream(events))
            )
        )
    )

    # Return the stream object after recording kwargs.
    def _stream_call(**kw: Any):
        captured_kwargs.append(kw)
        return _FakeEventStream(events)

    fake_client.messages.stream = _stream_call

    transport = AnthropicTransport(client=fake_client)
    history_contents = [
        genai_types.Content(
            role="user", parts=[genai_types.Part.from_text(text="Find my travel notes")]
        ),
        genai_types.Content(
            role="model",
            parts=[
                genai_types.Part.from_text(text="Let me check two tools."),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="call_a", name="load_memory", args={"query": "travel"}
                    )
                ),
                genai_types.Part(
                    function_call=genai_types.FunctionCall(
                        id="call_b", name="read_core_file", args={"name": "memory.md"}
                    )
                ),
            ],
        ),
        genai_types.Content(
            role="user",
            parts=[
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id="call_a", name="load_memory", response={"hits": 0}
                    )
                ),
                genai_types.Part(
                    function_response=genai_types.FunctionResponse(
                        id="call_b", name="read_core_file", response={"content": "# Memory"}
                    )
                ),
            ],
        ),
    ]
    cfg = genai_types.GenerateContentConfig(
        system_instruction="Specialist prompt",
        tools=[
            genai_types.Tool(
                function_declarations=[
                    genai_types.FunctionDeclaration(
                        name="search_wiki",
                        description="Search personal wiki",
                        parameters_json_schema={
                            "type": "object",
                            "properties": {"query": {"type": "string"}},
                            "required": ["query"],
                        },
                    )
                ]
            )
        ],
    )
    stream = await transport.aio.models.generate_content_stream(
        model="claude-sonnet-4-5", contents=history_contents, config=cfg
    )
    chunks = [chunk async for chunk in stream]

    assert [c.text for c in chunks if c.text] == ["Running lookup..."]
    terminal = chunks[-1]
    assert len(terminal.function_calls) == 1
    assert terminal.function_calls[0].name == "search_wiki"
    assert terminal.function_calls[0].id == "toolu_99"
    assert terminal.function_calls[0].args == {"query": "travel", "limit": 3}
    assert terminal.model_version == "claude-sonnet-4-5-20250929"
    assert terminal.usage is not None
    assert terminal.usage.input_tokens == 75
    assert terminal.usage.cached_input_tokens == 25
    assert terminal.usage.output_tokens == 29

    wire_msgs = captured_kwargs[0]["messages"]
    assert [m["role"] for m in wire_msgs] == ["user", "assistant", "user"]
    assert [b["type"] for b in wire_msgs[1]["content"]] == ["text", "tool_use", "tool_use"]
    assert [b["type"] for b in wire_msgs[2]["content"]] == ["tool_result", "tool_result"]


@pytest.mark.parametrize(
    ("error", "expected_code"),
    [
        (
            _anthropic_status_error(
                anthropic.AuthenticationError, 401, f"invalid x-api-key {CLAUDE_SECRET}"
            ),
            "KEY_REFUSED",
        ),
        (
            _anthropic_status_error(anthropic.PermissionDeniedError, 403, "forbidden"),
            "KEY_REFUSED",
        ),
        (
            _anthropic_status_error(anthropic.RateLimitError, 429, "rate_limit_error"),
            "QUOTA_EXCEEDED",
        ),
        (
            _anthropic_status_error(
                anthropic.BadRequestError,
                400,
                "Your credit balance is too low to access the Anthropic API.",
            ),
            "QUOTA_EXCEEDED",
        ),
        (
            _anthropic_status_error(anthropic.NotFoundError, 404, "model: claude-unknown-99"),
            "MODEL_UNAVAILABLE",
        ),
        (anthropic.APIConnectionError(request=_ANTHROPIC_REQ), "PROVIDER_UNREACHABLE"),
    ],
)
@pytest.mark.asyncio
async def test_live_check_and_owner_run_errors_classify_anthropic_failures_without_leaking_key(
    error: Exception, expected_code: str, caplog: pytest.LogCaptureFixture
):
    seen: dict[str, Any] = {}

    async def _fail(*, model: str, contents: Any, config: Any):
        seen["model"] = model
        raise error

    fake_client = SimpleNamespace(
        aio=SimpleNamespace(models=SimpleNamespace(generate_content=_fail))
    )
    opened = OpenedSelection(
        provider="anthropic",
        model=None,
        api_key=CLAUDE_SECRET,
        transport=None,
        vertex_project=None,
        vertex_location=None,
        issued_at_ms=1,
        selection_id="6f1c2d3e-4b5a-4c6d-8e7f-9a0b1c2d3e4f",
    )
    code = await pod_ai_selection_check.live_check(
        opened, gemini_default="gemini-4-hydrogen", client=fake_client
    )
    assert code == expected_code
    assert seen["model"] == OWNER_ANTHROPIC_DEFAULT_MODEL
    assert CLAUDE_SECRET not in caplog.text

    # Also verify mid-turn RunErrorEvent translation when active selection is anthropic.
    pod_ai_selection.set_active_ai_selection(
        AiSelection("anthropic", None, CLAUDE_SECRET, None, None, None, 1, "sel-ant", 1)
    )
    run_err = owner_ai_error_for_exception(error)
    if expected_code == "KEY_REFUSED":
        assert run_err is not None and run_err.code == OWNER_AI_KEY_REFUSED
        assert run_err.metadata == {"provider": "anthropic", "retryable": False}
    elif expected_code == "QUOTA_EXCEEDED":
        assert run_err is not None and run_err.code == OWNER_AI_QUOTA_EXCEEDED
        assert run_err.metadata == {"provider": "anthropic", "retryable": False}
    else:
        assert run_err is None


def test_owner_ai_bridge_error_handles_multiline_adk_anthropic_rate_limit_and_low_balance():
    pod_ai_selection.set_active_ai_selection(
        AiSelection("anthropic", None, CLAUDE_SECRET, None, None, None, 1, "sel-ant", 1)
    )
    adk_wrapped_429 = RunErrorEvent(
        code="EXECUTION_ERROR",
        message=(
            "On how to mitigate this issue, please refer to:\n\n"
            "https://docs.anthropic.com/en/api/errors#http-errors\n\n"
            f"Error code: 429 - {{'type': 'error', 'key': '{CLAUDE_SECRET}'}}"
        ),
    )
    typed_429 = owner_ai_bridge_error(adk_wrapped_429)
    assert typed_429 is not None
    assert typed_429.code == OWNER_AI_QUOTA_EXCEEDED
    assert typed_429.metadata == {"provider": "anthropic", "retryable": False}
    assert CLAUDE_SECRET not in typed_429.message

    low_credits_400 = RunErrorEvent(
        code="EXECUTION_ERROR",
        message="Error code: 400 - {'error': {'message': 'Your credit balance is too low'}}",
    )
    typed_credits = owner_ai_bridge_error(low_credits_400)
    assert typed_credits is not None and typed_credits.code == OWNER_AI_QUOTA_EXCEEDED


def test_scheduled_model_and_browser_model_handle_anthropic_selection_cleanly(
    monkeypatch: pytest.MonkeyPatch,
):
    selection = AiSelection(
        provider="anthropic",
        model=None,
        api_key=CLAUDE_SECRET,
        transport=None,
        vertex_project=None,
        vertex_location=None,
        issued_at_ms=10,
        selection_id="sel-ant-sched",
        checked_at_ms=10,
    )
    scheduled = pod_scheduled_model._selected(selection, "gemini-4-hydrogen", floor=10)
    assert scheduled.binding.provider == "anthropic"
    assert scheduled.binding.model == OWNER_ANTHROPIC_DEFAULT_MODEL
    assert scheduled.binding.destination == {
        "endpoint": ANTHROPIC_API_BASE_URL,
        "transport": "api_key",
    }
    built = scheduled.build()
    assert isinstance(built, OwnerAnthropicAdkModel)

    # Browser Computer Use refuses anthropic cleanly with BROWSER_MODEL_TRANSPORT_UNSUPPORTED
    # rather than falling back to cloud AI or crashing on Gemini assumptions.
    monkeypatch.setattr(
        pod_turn, "_resolve_model", lambda *_a, **_k: ("gemini", "gemini-3.8-flash")
    )
    pod_ai_selection.set_active_ai_selection(selection)

    async def _held() -> None:
        return None

    with pytest.raises(BrowserRefused, match="BROWSER_MODEL_TRANSPORT_UNSUPPORTED"):
        resolve_owner_browser_model(_held)


def test_runtime_anthropic_validate_route_verifies_key_and_triggers_provisioning_gate(
    monkeypatch: pytest.MonkeyPatch,
):
    verified_calls: list[tuple[str, str, str]] = []

    class _FakeTransport:
        def __init__(self) -> None:
            self.closed = False
            self.aio = SimpleNamespace(models=SimpleNamespace(generate_content=self._generate))

        async def _generate(self, *, model: str, contents: Any, config: Any):
            assert model == "claude-sonnet-4-6"
            return SimpleNamespace(text="OK")

        async def aclose(self) -> None:
            self.closed = True

    transport = _FakeTransport()
    monkeypatch.setattr(runtime_route, "build_owner_anthropic_transport", lambda **_kw: transport)

    async def _on_verified(*, user_id: str, provider: str, transport: str):
        verified_calls.append((user_id, provider, transport))
        return {"reason": "scheduled"}

    monkeypatch.setattr(runtime_route, "on_ai_connection_verified", _on_verified)

    app = FastAPI()
    app.include_router(runtime_route.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "uid-claude-1"
    client = TestClient(app)

    res = client.post(
        "/api/one/runtime/anthropic/validate",
        json={"credential": CLAUDE_SECRET, "model": "claude-sonnet-4-6"},
    )
    assert res.status_code == 200, res.text
    assert res.json() == {"status": "ready"}
    assert transport.closed is True
    assert verified_calls == [("uid-claude-1", "anthropic", "developer_api")]

    bad_model = client.post(
        "/api/one/runtime/anthropic/validate",
        json={"credential": CLAUDE_SECRET, "model": "bad model spaces"},
    )
    assert bad_model.status_code == 422
    assert bad_model.json()["detail"] == {
        "code": "ANTHROPIC_CREDENTIAL_VALIDATION_FAILED",
        "status": "unsupported_model",
    }
