"""Offline contract for UAT model selection. No model, user session or tool dispatch."""

import asyncio
import hashlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from google.adk.models.llm_request import LlmRequest
from google.genai import types

from hushh_mcp.one_adk import uat_replay_model as replay


def turn(*names):
    return LlmRequest(
        model="ignored",
        contents=[types.Content(role="user", parts=[types.Part(text="synthetic")])],
        config=types.GenerateContentConfig(
            system_instruction="synthetic instructions",
            tools=[
                types.Tool(google_search=types.GoogleSearch()),
                types.Tool(
                    code_execution=types.ToolCodeExecution(),
                    function_declarations=[types.FunctionDeclaration(name=n) for n in names],
                ),
            ],
            http_options=types.HttpOptions(base_url="https://ignored.invalid"),
            cached_content="forbidden",
            tool_config=types.ToolConfig(
                function_calling_config=types.FunctionCallingConfig(mode="AUTO"),
                include_server_side_tool_invocations=True,
            ),
        ),
    )


def answer(*parts, reason="STOP"):
    return types.GenerateContentResponse(
        candidates=[
            types.Candidate(
                finish_reason=reason, content=types.Content(role="model", parts=list(parts))
            )
        ]
    )


def call(name, **args):
    return types.Part(function_call=types.FunctionCall(name=name, args=args))


@pytest.fixture
def sentinel(monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda-uat")
    monkeypatch.setattr(replay, "pod_sentinel_model_enabled", lambda: True)
    options = SimpleNamespace(httpx_client=Mock(), httpx_async_client=AsyncMock())
    client = SimpleNamespace(
        _api_client=SimpleNamespace(_http_options=options),
        aio=SimpleNamespace(
            models=SimpleNamespace(generate_content=AsyncMock()), aclose=AsyncMock()
        ),
        close=Mock(),
    )
    monkeypatch.setattr(replay, "build_sentinel_genai_client", Mock(return_value=client))
    return client


def assert_closed(client):
    client.aio.aclose.assert_awaited_once()
    client.close.assert_called_once()
    client._api_client._http_options.httpx_client.close.assert_called_once()
    client._api_client._http_options.httpx_async_client.aclose.assert_awaited_once()


@pytest.mark.parametrize("failure", ["production", "missing", "wrong", "disabled"])
async def test_refuse_outside_uat_before_client_creation(monkeypatch, sentinel, failure):
    if failure == "production":
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    elif failure == "missing":
        monkeypatch.delenv("HUSSH_SENTINEL_VERTEX_PROJECT")
        monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    elif failure == "wrong":
        monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda-dev")
    else:
        monkeypatch.setattr(replay, "pod_sentinel_model_enabled", lambda: False)
    with pytest.raises(RuntimeError, match="unavailable"):
        await replay.select_first_tool(turn("calendar_summary"))
    replay.build_sentinel_genai_client.assert_not_called()


async def test_declarations_only_one_attempt_with_original_roster_hash(sentinel):
    request = turn("run_app_action", "calendar_summary")
    execution = Mock(side_effect=AssertionError("must not run"))
    request.tools_dict["calendar_summary"] = execution
    generate = sentinel.aio.models.generate_content
    generate.return_value = answer(
        types.Part(text="preface"), call("calendar_summary"), call("other")
    )
    label, digest = await replay.select_first_tool(request)
    assert label == "calendar_summary"
    assert (
        digest
        == hashlib.sha256(json.dumps(["calendar_summary", "run_app_action"]).encode()).hexdigest()
    )
    replay.build_sentinel_genai_client.assert_called_once_with(location="global")
    generate.assert_awaited_once()
    kwargs = generate.await_args.kwargs
    assert kwargs["model"] == "gemini-4-hydrogen"
    assert kwargs["contents"] == request.contents
    cfg = kwargs["config"]
    assert cfg.system_instruction == "synthetic instructions"
    assert cfg.automatic_function_calling.disable is True
    assert cfg.automatic_continuation is False
    assert cfg.thinking_config.thinking_level == types.ThinkingLevel.LOW
    assert cfg.tool_config.function_calling_config.mode == "AUTO"
    assert cfg.tool_config.include_server_side_tool_invocations is None
    assert cfg.http_options.retry_options.attempts == 1
    assert 0 < cfg.http_options.timeout <= 60000
    assert cfg.http_options.base_url is None and cfg.cached_content is None
    assert len(cfg.tools) == 1
    assert set(cfg.tools[0].model_dump(exclude_none=True)) == {"function_declarations"}
    assert [d.name for d in cfg.tools[0].function_declarations] == [
        "run_app_action",
        "calendar_summary",
    ]
    assert request.config.tools[0].google_search is not None
    execution.assert_not_called()
    assert_closed(sentinel)


@pytest.mark.parametrize("reason", ["CONTINUATION", "STOP"])
async def test_sdk_never_follows_a_continuation_token(sentinel, reason):
    # Exercise the real SDK continuation loop; stub only its HTTP boundary.
    from google.genai.models import AsyncModels

    candidate = {"finishReason": reason, "content": {"role": "model", "parts": [{"text": "reply"}]}}
    if reason == "CONTINUATION":
        candidate["continuationToken"] = "bmV4dA=="
    send = AsyncMock(
        side_effect=[
            types.HttpResponse(body=json.dumps({"candidates": [candidate]}), headers={}),
            AssertionError("unexpected continuation request"),
        ]
    )
    sentinel.aio.models = AsyncModels(
        SimpleNamespace(vertexai=True, async_request=send, _verify_response=Mock())
    )
    request = turn("calendar_summary")
    if reason == "STOP":
        assert (await replay.select_first_tool(request))[0] is None
    else:
        with pytest.raises(RuntimeError, match="selection failed"):
            await replay.select_first_tool(request)
    send.assert_awaited_once()
    assert send.await_args.args[3].retry_options.attempts == 1
    assert_closed(sentinel)


@pytest.mark.parametrize(
    "level,expected",
    [
        (None, "LOW"),
        ("THINKING_LEVEL_UNSPECIFIED", "LOW"),
        ("MINIMAL", "LOW"),
        ("LOW", "LOW"),
        ("MEDIUM", "MEDIUM"),
        ("HIGH", "HIGH"),
    ],
)
async def test_replay_preserves_admitted_thinking(sentinel, level, expected):
    request = turn("calendar_summary")
    request.config.thinking_config = types.ThinkingConfig(
        thinking_level=level, include_thoughts=True
    )
    generate = sentinel.aio.models.generate_content
    generate.return_value = answer(types.Part(text="reply"))
    await replay.select_first_tool(request)
    thinking = generate.await_args.kwargs["config"].thinking_config
    assert thinking.thinking_level == expected
    assert thinking.include_thoughts is True
    assert request.config.thinking_config.thinking_level == level


@pytest.mark.parametrize(
    "part,expected",
    [
        (types.Part(text="synthetic response"), None),
        (call("run_app_action", action_id="consent.revoke"), "run_app_action:consent.revoke"),
        (call("run_app_action", action_id="private text"), "run_app_action:?"),
        (call("run_app_action:consent.revoke"), "unknown_tool"),
        (call("private text"), "unknown_tool"),
    ],
)
async def test_only_canonical_labels_leave_model(sentinel, part, expected):
    sentinel.aio.models.generate_content.return_value = answer(part)
    result, _ = await replay.select_first_tool(turn("run_app_action"))
    assert result == expected
    assert_closed(sentinel)


async def test_gateway_must_be_declared(sentinel):
    sentinel.aio.models.generate_content.return_value = answer(
        call("run_app_action", action_id="consent.revoke")
    )
    assert (await replay.select_first_tool(turn("calendar_summary")))[0] == "unknown_tool"


@pytest.mark.parametrize(
    "response",
    [
        None,
        types.GenerateContentResponse(),
        answer(),
        answer(types.Part(text=" ")),
        answer(types.Part(text="hidden", thought=True)),
        answer(call("")),
        answer(types.Part(text="unfinished"), reason=None),
        answer(call("calendar_summary"), reason=None),
        answer(call("calendar_summary"), reason="MAX_TOKENS"),
        answer(types.Part(text="blocked"), reason="SAFETY"),
    ],
)
async def test_unusable_output_is_not_a_no_tool_result(sentinel, response):
    sentinel.aio.models.generate_content.return_value = response
    with pytest.raises(RuntimeError, match="selection failed"):
        await replay.select_first_tool(turn("calendar_summary"))
    assert_closed(sentinel)


@pytest.mark.parametrize("failure", ["timeout", "cancel", "error"])
async def test_never_retry_and_release_both_transports(sentinel, monkeypatch, failure):
    async def fail(**kwargs):
        if failure == "timeout":
            await asyncio.Event().wait()
        if failure == "cancel":
            raise asyncio.CancelledError
        raise RuntimeError("provider detail")

    monkeypatch.setattr(replay, "_TIMEOUT_SECONDS", 0.025)
    generate = sentinel.aio.models.generate_content
    generate.side_effect = fail
    with pytest.raises(asyncio.CancelledError if failure == "cancel" else RuntimeError) as raised:
        await replay.select_first_tool(turn("calendar_summary"))
    assert "provider detail" not in str(raised.value)
    generate.assert_awaited_once()
    assert_closed(sentinel)


@pytest.mark.parametrize("invalid", ["history", "native_only", "file", "system_file", "empty"])
async def test_refuse_non_synthetic_shapes_before_client_creation(sentinel, invalid):
    request = turn("calendar_summary")
    media = types.Part.from_uri(file_uri="gs://ignored.invalid/file", mime_type="text/plain")
    if invalid == "history":
        request.contents.insert(0, types.Content(role="model", parts=[types.Part(text="history")]))
    elif invalid == "native_only":
        request.config.tools = request.config.tools[:1]
    elif invalid == "file":
        request.contents[0].parts.append(media)
    elif invalid == "system_file":
        request.config.system_instruction = types.Content(parts=[media])
    else:
        request.contents[0].parts = [types.Part(text=" ")]
    with pytest.raises(ValueError):
        await replay.select_first_tool(request)
    replay.build_sentinel_genai_client.assert_not_called()
