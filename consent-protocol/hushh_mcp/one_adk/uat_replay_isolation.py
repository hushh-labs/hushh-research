"""Assemble one fixed synthetic request outside the serving Pod process."""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from google.adk.models.llm_request import LlmRequest

_MODEL = "gemini-4-hydrogen"
_WORKER = Path(__file__).resolve()
_MAX_BYTES = 1024 * 1024
_TIMEOUT = 30
_CONFIG = {
    "system_instruction",
    "tools",
    "tool_config",
    "thinking_config",
    "temperature",
    "max_output_tokens",
    "top_p",
    "top_k",
    "candidate_count",
    "stop_sequences",
    "presence_penalty",
    "frequency_penalty",
    "seed",
    "safety_settings",
}


def _environment(home: str) -> dict[str, str]:
    # Build from scratch. No inherited deployment config, credential paths or owner root settings.
    return {
        "HOME": home,
        "TMPDIR": home,
        "TESTING": "1",
        "PYTHON_DOTENV_DISABLED": "1",
        "APP_SIGNING_KEY": "x" * 32,
        "VAULT_DATA_KEY": "0" * 64,
        "HUSSH_POD_MODE": "1",
        "HUSSH_SANDBOX_PROFILE": "virgin_pool_v1",
        "HUSSH_ID": "synthetic",
        "HUSSH_LEASE_ID": "synthetic",
        "HUSHH_DEPLOY_ENV": "uat",
        "OTEL_SDK_DISABLED": "true",
        "HF_HUB_OFFLINE": "1",
    }


def _offline(event, args):
    # Child-only Python guard. Keep the local socketpair used by asyncio available.
    if event in {
        "socket.connect",
        "socket.getaddrinfo",
        "socket.gethostbyname",
        "socket.gethostbyaddr",
        "socket.getnameinfo",
        "socket.sendto",
        "socket.sendmsg",
        "socket.bind",
        "subprocess.Popen",
        "os.system",
        "os.posix_spawn",
        "os.exec",
        "os.fork",
    }:
        raise PermissionError("offline assembly")


def _decode(data: bytes) -> LlmRequest:
    from google.adk.models.llm_request import LlmRequest
    from google.genai.types import GenerateContentConfig

    payload = json.loads(data)
    if not isinstance(payload, dict) or set(payload) != {"config", "contents"}:
        raise ValueError
    config = payload["config"]
    if not isinstance(config, dict) or not config.keys() <= _CONFIG:
        raise ValueError
    if not config.get("tool_config", {}).keys() <= {"function_calling_config"}:
        raise ValueError
    for tool in config.get("tools", []):
        if set(tool) != {"function_declarations"} or not tool["function_declarations"]:
            raise ValueError
    # First-turn text only. No file URIs, binary attachments, call results or history.
    contents = payload["contents"]
    if len(contents) != 1 or contents[0].get("role") != "user":
        raise ValueError
    for content in (contents[0], config.get("system_instruction")):
        if isinstance(content, str) or content is None:
            continue
        if not content.keys() <= {"role", "parts"} or not content.get("parts"):
            raise ValueError
        if any(
            set(part) != {"text"} or not isinstance(part["text"], str) for part in content["parts"]
        ):
            raise ValueError
    return LlmRequest(
        model=_MODEL,
        config=GenerateContentConfig.model_validate(config),
        contents=contents,
        tools_dict={},
    )


async def _assemble(case_id: str) -> bytes:
    from hushh_mcp.one_adk.uat_replay_cases import get_case
    from hushh_mcp.one_adk.uat_replay_request import assemble_request

    request = await assemble_request(get_case(case_id), model_name=_MODEL)
    if request.model != _MODEL:
        raise ValueError
    payload = {
        "config": request.config.model_dump(mode="json", include=_CONFIG, exclude_none=True),
        "contents": [c.model_dump(mode="json", exclude_none=True) for c in request.contents],
    }
    data = bytearray()
    for chunk in json.JSONEncoder(separators=(",", ":"), allow_nan=False).iterencode(payload):
        # ensure_ascii is on, so a character is exactly one output byte.
        if len(data) + len(chunk) > _MAX_BYTES:
            raise ValueError
        data.extend(chunk.encode("ascii"))
    return bytes(data)


def _main() -> None:
    # Keep the protocol pipe separate from Python and native stdout/stderr diagnostics.
    with os.fdopen(os.dup(1), "wb") as output:
        os.dup2(2, 1)
        sys.addaudithook(_offline)
        sys.path.insert(0, str(_WORKER.parents[2]))
        output.write(asyncio.run(_assemble(sys.argv[1])) + b"\n")


async def _run(case_id: str, home: str) -> bytes:
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-I",
        "-B",
        str(_WORKER),
        case_id,
        env=_environment(home),
        cwd=home,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=_MAX_BYTES,
        start_new_session=True,
    )
    try:
        stream = process.stdout
        if stream is None:
            raise RuntimeError
        data = await stream.readuntil(b"\n")
        if await stream.read(1) or await process.wait():
            raise ValueError
        return data
    finally:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            # Resume a paused pipe after rejected oversized output before reaping.
            async with asyncio.timeout(2):
                if process.stdout is not None:
                    while await process.stdout.read(65536):
                        pass
                await process.wait()


async def isolated_request(case_id: str, *, model_name: str) -> LlmRequest:
    """Only a known fixture ID crosses argv. Never pass a model, prompt or transport."""
    from hushh_mcp.one_adk.uat_replay_cases import get_case

    if (
        type(case_id) is not str
        or not re.fullmatch(r"[a-z0-9_.-]{1,64}", case_id)
        or type(model_name) is not str
        or model_name != _MODEL
        or get_case(case_id) is None
    ):
        raise ValueError("invalid replay selection")
    try:
        with tempfile.TemporaryDirectory(prefix="one-replay-") as home:
            async with asyncio.timeout(_TIMEOUT):
                data = await _run(case_id, str(Path(home).resolve(strict=True)))
            return _decode(data)
    except Exception:
        # No child diagnostics or Pydantic input excerpts in the serving process.
        raise RuntimeError("replay assembly unavailable") from None


if __name__ == "__main__":
    _main()
