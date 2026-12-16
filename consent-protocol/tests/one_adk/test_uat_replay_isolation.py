"""Exercise a real Python pipe and a synthetic assembler, without a Pod or model."""

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import uat_replay_isolation as replay

MODEL = "gemini-4-hydrogen"
CASES = "hushh_mcp.one_adk.uat_replay_cases"


@pytest.fixture
def worker(tmp_path, monkeypatch):
    package = tmp_path / "hushh_mcp" / "one_adk"
    package.mkdir(parents=True)
    for folder in (package.parent, package):
        (folder / "__init__.py").touch()
    script = package / "uat_replay_isolation.py"
    script.write_bytes(replay._WORKER.read_bytes())
    monkeypatch.setattr(replay, "_WORKER", script)
    monkeypatch.setitem(
        sys.modules, CASES, SimpleNamespace(get_case=lambda k: k if k == "fixed.one" else None)
    )
    (package / "uat_replay_cases.py").write_text(
        "def get_case(name):\n    assert name == 'fixed.one'\n    return 'synthetic text'\n"
    )
    return package / "uat_replay_request.py"


@pytest.mark.asyncio
async def test_real_child_only_returns_declarations(worker, monkeypatch, capfd):
    monkeypatch.setenv("REPLAY_OWNER_CANARY", "forbidden")
    worker.write_text("""
import os, socket, sys
from pathlib import Path
assert sys.flags.isolated and sys.argv[1:] == ["fixed.one"]
assert Path.home() == Path.cwd() and os.environ["TMPDIR"] == str(Path.cwd())
assert "REPLAY_OWNER_CANARY" not in os.environ
assert os.environ["OTEL_SDK_DISABLED"] == "true"
for operation in (lambda: socket.getaddrinfo("localhost", 0),
                  lambda: socket.socket().connect(("127.0.0.1", 0))):
    try:
        operation()
    except PermissionError:
        continue
    raise AssertionError
print("private diagnostic", flush=True)
os.write(2, b"private error" * 200000)
from google.adk.models.llm_request import LlmRequest
from google.genai import types

async def assemble_request(case, *, model_name):
    assert model_name == "gemini-4-hydrogen"
    request = LlmRequest(
        model=model_name, contents=[types.Content(role="user",parts=[types.Part(text=case)])],
        config=types.GenerateContentConfig(
            system_instruction="synthetic system",
            labels={"test": "private label"},
            http_options=types.HttpOptions(headers={"x-test": "private header"}),
            thinking_config=types.ThinkingConfig(thinking_level="LOW"),
            tools=[types.Tool(function_declarations=[types.FunctionDeclaration(name="example")])],
        ),
    )
    request.tools_dict["example"] = object()
    return request
""")
    result = await replay.isolated_request("fixed.one", model_name=MODEL)
    assert result.model == MODEL and result.tools_dict == {}
    assert result.contents[0].parts[0].text == "synthetic text"
    assert result.config.tools[0].function_declarations[0].name == "example"
    assert result.config.thinking_config.thinking_level.value == "LOW"
    assert result.config.http_options is None and result.config.labels is None
    captured = capfd.readouterr()
    assert "private" not in captured.out + captured.err + result.model_dump_json()


@pytest.mark.asyncio
async def test_unknown_case_or_model_never_starts_child(worker, monkeypatch):
    spawn = AsyncMock()
    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    for case, model in [("other", MODEL), ("--input", MODEL), ("fixed.one", "other")]:
        with pytest.raises(ValueError):
            await replay.isolated_request(case, model_name=model)
    spawn.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_timeout_or_cancellation_reaps_child_and_removes_home(worker, monkeypatch, cancel):
    worker.write_text("""
import asyncio
async def assemble_request(case, *, model_name):
    await asyncio.sleep(120)
""")
    created = asyncio.Event()
    real_spawn = asyncio.create_subprocess_exec
    started = []

    async def spawn(*args, **kwargs):
        child = await real_spawn(*args, **kwargs)
        started.append((child, Path(kwargs["cwd"])))
        created.set()
        return child

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    monkeypatch.setattr(replay, "_TIMEOUT", 5 if cancel else 0.5)
    task = asyncio.create_task(replay.isolated_request("fixed.one", model_name=MODEL))
    await asyncio.wait_for(created.wait(), 3)
    if cancel:
        task.cancel()
    with pytest.raises(asyncio.CancelledError if cancel else RuntimeError):
        await asyncio.wait_for(task, 4)
    child, home = started[0]
    assert child.returncode is not None and not home.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [
        "raise ValueError('private error')",
        "import os; os.write(1, b'private log' * 300000); raise ValueError",
        "import os; os.write(1, b'x' * 3000000)",
    ],
)
async def test_bad_worker_is_bounded_and_redacted(worker, body, monkeypatch, capfd):
    # Replace the entire worker to exercise the parent's limit independently.
    replay._WORKER.write_text(body)
    monkeypatch.setattr(replay, "_MAX_BYTES", 512)
    with pytest.raises(RuntimeError, match="^replay assembly unavailable$"):
        await asyncio.wait_for(replay.isolated_request("fixed.one", model_name=MODEL), 5)
    captured = capfd.readouterr()
    assert "private" not in captured.out + captured.err


@pytest.mark.parametrize(
    "bad",
    [
        {"http_options": {"base_url": "invalid"}},
        {"tools": [{"google_search": {}}]},
        {"cached_content": "private"},
        {"tool_config": {"retrieval_config": {}}},
    ],
)
def test_transport_or_hosted_execution_cannot_cross_pipe(bad):
    contents = [{"role": "user", "parts": [{"text": "synthetic"}]}]
    with pytest.raises(ValueError):
        replay._decode(json.dumps({"config": bad, "contents": contents}).encode())


@pytest.mark.asyncio
async def test_child_rejects_oversized_json_before_emitting_it(worker, monkeypatch):
    from google.adk.models.llm_request import LlmRequest

    async def oversized(case, *, model_name):
        return LlmRequest(model=model_name, config={"system_instruction": "x" * 512})

    monkeypatch.setitem(
        sys.modules,
        "hushh_mcp.one_adk.uat_replay_request",
        SimpleNamespace(assemble_request=oversized),
    )
    monkeypatch.setattr(replay, "_MAX_BYTES", 128)
    with pytest.raises(ValueError):
        await replay._assemble("fixed.one")
