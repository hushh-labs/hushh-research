#!/usr/bin/env python3
"""Measure root One's tool declarations per model call, before and after scoping.

Usage:
    PYTHONPATH=. python scripts/measure_one_tool_surface.py [--count-tokens]
      [--model gemini-4-hydrogen] [--report-dir artifacts]

Builds the production typed Pod head offline (no owner access, no network
except the optional token count) and runs one synthetic turn per scenario
through the real ADK Runner and callback chain. For each scenario it captures
the declarations immediately before ``scope_tools_on_use_before_model`` (the
"before" list: every tool the head would otherwise send) and after the full
callback chain (the "after" list the model receives).

Scenarios:
  a_nothing_connected        no connector, new conversation
  b_gmail_calendar_used      Gmail and Calendar connected and used
  c_everything_connected     every connector connected, new conversation
  d_everything_used          every connector connected, every family loaded

Characters are the JSON size of each declaration. Tokens are estimated at the
measured 3.87 characters per token unless ``--count-tokens`` is given, which
asks the model for ``usage_metadata.prompt_token_count`` with and without the
declarations (two short calls per list; needs ADC and
GENAI_GOOGLE_CLOUD_PROJECT). No prompt or person data is sent: the content is
a fixed instruction to reply "ok".
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import socket
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

CONSENT_PROTOCOL_ROOT = Path(__file__).resolve().parents[1]
if str(CONSENT_PROTOCOL_ROOT) not in sys.path:
    sys.path.insert(0, str(CONSENT_PROTOCOL_ROOT))

CHARS_PER_TOKEN = 3.87  # Measured 2026-12-17: 130,717 chars -> 33,753 prompt tokens.
DEFAULT_MODEL = "gemini-4-hydrogen"
_WORKSPACE = ("calendar", "gmail", "drive", "contacts")

_OFFLINE_ENV = {
    "TESTING": "1",
    "PYTHON_DOTENV_DISABLED": "1",
    "APP_SIGNING_KEY": "x" * 32,
    "VAULT_DATA_KEY": "0" * 64,
    "HUSSH_POD_MODE": "1",
    "HUSSH_SANDBOX_PROFILE": "virgin_pool_v1",
    "HUSSH_ID": "synthetic",
    "HUSSH_LEASE_ID": "synthetic",
    "HUSHH_DEPLOY_ENV": "dev",
    "OTEL_SDK_DISABLED": "true",
    "POD_FILES_ENABLED": "1",
}


FIXED_TURN_STARTED_AT = 1_773_853_200.0  # 2026-03-18T17:00:00Z, a Wednesday


def scenarios() -> list[tuple[str, tuple[str, ...], tuple[str, ...]]]:
    from hushh_mcp.one_adk.tool_scoping import TOOL_FAMILIES

    return [
        ("a_nothing_connected", (), ()),
        ("b_gmail_calendar_read", ("gmail", "calendar"), ("gmail_read", "calendar_read")),
        (
            "b2_gmail_calendar_read_write",
            ("gmail", "calendar"),
            ("gmail_read", "calendar_read", "gmail_write", "calendar_write"),
        ),
        ("c_everything_connected", _WORKSPACE, ()),
        ("d_everything_used", _WORKSPACE, tuple(TOOL_FAMILIES)),
    ]


def _declaration_json(declaration: Any) -> dict[str, Any]:
    return cast(dict[str, Any], declaration.model_dump(exclude_none=True, mode="json"))


Profile = tuple[str, tuple[str, ...], tuple[str, ...]]


async def capture_scenarios(
    profiles: list[Profile] | None = None,
    *,
    turn_state: dict[str, Any] | None = None,
    single_memory: bool = False,
) -> list[dict[str, Any]]:
    """Run one offline turn per (label, connected, families) profile.

    Returns the before/after declaration JSON plus the assembled system
    instruction and dynamic turn tail seen by the scoping callback.
    ``turn_state`` adds synthetic turn state, such as a memory document.
    ``single_memory`` builds the head for an owner with one paged memory.md.
    """
    from types import SimpleNamespace

    from google.adk.models.llm_response import LlmResponse
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types

    from api.routes.one.pod_agent_chat import _trusted_turn_state
    from hushh_mcp.one_adk import agent_tree as tree
    from hushh_mcp.one_adk.chat_adk_app import build_native_visual_chat_app
    from hushh_mcp.one_adk.mcp_turn_scope import mcp_turn_scope
    from hushh_mcp.one_adk.native_chat_output import STATE_NATIVE_VISUAL_CHAT
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.one_adk.tool_scoping import (
        LOAD_TOOLS_TOOL_NAME,
        STATE_ACTIVE_TOOL_FAMILIES,
        scope_tools_on_use_before_model,
    )
    from hushh_mcp.one_adk.workspace_toolsets import STATE_CONNECTED_WORKSPACE_PROVIDERS
    from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel

    class OfflineHead(ProviderAdkModel):
        async def generate_content_async(self, llm_request, stream=False):  # type: ignore[no-untyped-def]
            raise AssertionError("Tool surface measurement reached inference")
            yield

    async def refuse_private_connectors(_: Any) -> bool:
        return False

    captured: dict[str, Any] = {}

    def snapshot(label: str):  # type: ignore[no-untyped-def]
        def capture(_callback_context: Any, llm_request: Any) -> Any:
            if label == "before":
                captured["instruction"] = str(llm_request.config.system_instruction or "")
            if label == "after":
                # The runtime tail (clock, timezone) is injected after scoping.
                captured["tail"] = "\n".join(
                    part.text
                    for content in llm_request.contents
                    for part in content.parts or []
                    if part.text and part.text.startswith(tree._DYNAMIC_TURN_CONTEXT_MARKER)
                )
            # "before" is the dev baseline: every declaration, without load_tools.
            captured[label] = [
                _declaration_json(declaration)
                for tool in llm_request.config.tools or []
                for declaration in tool.function_declarations or []
                if label == "after" or declaration.name != LOAD_TOOLS_TOOL_NAME
            ]
            if label == "after":
                return LlmResponse(
                    content=types.Content(role="model", parts=[types.Part(text="Offline")])
                )
            return None

        return capture

    agent = tree.build_one_text_agent(
        model=OfflineHead(provider="gemini", model=DEFAULT_MODEL, credential=""),
        allow_private_mcp=True,
        include_client_receipt_tools=False,
        include_thought_summaries=True,
        single_memory=single_memory,
    )
    callbacks = list(cast(list[Any], agent.before_model_callback))
    position = callbacks.index(scope_tools_on_use_before_model)
    callbacks.insert(position, snapshot("before"))
    agent.before_model_callback = [*callbacks, snapshot("after")]
    app = build_native_visual_chat_app(agent, app_name=tree.ONE_APP_NAME)
    sessions = InMemorySessionService()
    identity = "synthetic-tool-surface-measurement"
    owner = SimpleNamespace(
        owner=identity,
        claims={},
        authority=SimpleNamespace(environment="dev", local_token=lambda _: ""),
    )
    rows: list[dict[str, Any]] = []
    async with Runner(app=app, session_service=sessions) as runner:
        for label, connected, families in profiles or scenarios():
            state, _ = _trusted_turn_state(
                label,
                dict(
                    timezone="America/Los_Angeles",
                    screenContext={},
                    emailDraftContract=2,
                    calendarReviewContract=1,
                    emailReadReceiptContract=2,
                ),
                cast(PodChatContext, owner),
            )
            state.update(
                {
                    STATE_CONNECTED_WORKSPACE_PROVIDERS: list(connected),
                    STATE_NATIVE_VISUAL_CHAT: True,
                    "temp:hussh:split_dynamic_context": True,
                    # Fixed synthetic turn clock, as typed chat always sends one.
                    "temp:hussh:turn_started_at": FIXED_TURN_STARTED_AT,
                    **(turn_state or {}),
                }
            )
            await sessions.create_session(
                app_name=tree.ONE_APP_NAME,
                user_id=identity,
                session_id=label,
                state={STATE_ACTIVE_TOOL_FAMILIES: list(families)},
            )
            async with mcp_turn_scope(
                label,
                owner_id=identity,
                vault_only=True,
                configurations=[],
                owner_admission=refuse_private_connectors,
            ):
                async for _ in runner.run_async(
                    user_id=identity,
                    session_id=label,
                    state_delta=state,
                    new_message=types.Content(role="user", parts=[types.Part(text="hello")]),
                ):
                    pass
            rows.append(
                {
                    "scenario": label,
                    "connected": list(connected),
                    "families": list(families),
                    "before": captured.pop("before"),
                    "after": captured.pop("after"),
                    "instruction": captured.pop("instruction"),
                    "tail": captured.pop("tail"),
                }
            )
    return rows


def _chars(declarations: list[dict[str, Any]]) -> int:
    return sum(len(json.dumps(item, separators=(",", ":"))) for item in declarations)


def _live_token_counter(model: str):  # type: ignore[no-untyped-def]
    from google.genai import types

    from hushh_mcp.runtime_providers.factory import ManagedGeminiRuntimeBinding

    os.environ.setdefault("GOOGLE_GENAI_USE_VERTEXAI", "true")
    if not os.environ.get("GENAI_GOOGLE_CLOUD_PROJECT", "").strip():
        raise SystemExit("GENAI_GOOGLE_CLOUD_PROJECT is required for --count-tokens")
    client = ManagedGeminiRuntimeBinding.from_environment().build_direct_client(location="global")

    def prompt_tokens(declarations: list[dict[str, Any]] | None) -> int:
        tools: list[Any] | None = None
        if declarations:
            function_declarations = [types.FunctionDeclaration(**d) for d in declarations]
            tools = [types.Tool(function_declarations=function_declarations)]
        response = client.models.generate_content(
            model=model,
            contents="Reply with the single word ok. Do not call any tool.",
            config=types.GenerateContentConfig(max_output_tokens=64, tools=tools),
        )
        usage = response.usage_metadata
        return int(getattr(usage, "prompt_token_count", 0) or 0)

    baseline = prompt_tokens(None)
    return lambda declarations: prompt_tokens(declarations) - baseline


def downstream_pruned(rows: list[dict[str, Any]]) -> set[str]:
    """Names later callbacks drop on every typed turn (not scoping): learned from
    the scenario where every family is in use, so scoping removes nothing."""
    from hushh_mcp.one_adk.tool_scoping import LOAD_TOOLS_TOOL_NAME

    everything = next(row for row in rows if row["scenario"] == "d_everything_used")
    after = {item["name"] for item in everything["after"]}
    return {item["name"] for item in everything["before"]} - after - {LOAD_TOOLS_TOOL_NAME}


def build_report(rows: list[dict[str, Any]], *, count_tokens: Any = None) -> dict[str, Any]:
    pruned = downstream_pruned(rows)
    rows = [
        {**row, "before": [item for item in row["before"] if item["name"] not in pruned]}
        for row in rows
    ]
    scenarios_out = []
    for row in rows:
        entry: dict[str, Any] = {
            "scenario": row["scenario"],
            "connected": row["connected"],
            "families": row["families"],
        }
        for side in ("before", "after"):
            declarations = row[side]
            chars = _chars(declarations)
            block: dict[str, Any] = {
                "tools": len(declarations),
                "chars": chars,
                "tokens_estimated": round(chars / CHARS_PER_TOKEN),
                "names": [item["name"] for item in declarations],
            }
            if count_tokens is not None:
                block["tokens_measured"] = count_tokens(declarations)
            entry[side] = block
        scenarios_out.append(entry)
    return {
        "schema_version": "one.tool_surface.v1",
        "generated_at": datetime.now(UTC).isoformat(),
        "chars_per_token_estimate": CHARS_PER_TOKEN,
        "tokens": "measured" if count_tokens is not None else "estimated",
        "baseline_excludes_downstream_pruned": sorted(pruned),
        "scenarios": scenarios_out,
    }


def capture_offline(
    profiles: list[Profile] | None = None,
    *,
    turn_state: dict[str, Any] | None = None,
    single_memory: bool = False,
) -> list[dict[str, Any]]:
    """Capture with no network and a synthetic single-owner Pod environment."""
    with (
        patch.dict(os.environ, _OFFLINE_ENV, clear=True),
        patch.object(socket.socket, "connect", side_effect=AssertionError("offline capture")),
    ):
        return asyncio.run(
            capture_scenarios(profiles, turn_state=turn_state, single_memory=single_memory)
        )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count-tokens", action="store_true")
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--report-dir", type=Path, default=CONSENT_PROTOCOL_ROOT / "artifacts")
    args = parser.parse_args(argv)
    rows = capture_offline()
    counter = _live_token_counter(args.model) if args.count_tokens else None
    report = build_report(rows, count_tokens=counter)
    args.report_dir.mkdir(parents=True, exist_ok=True)
    path = args.report_dir / "one_tool_surface.json"
    path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    tokens_key = "tokens_measured" if counter is not None else "tokens_estimated"
    for entry in report["scenarios"]:
        before, after = entry["before"], entry["after"]
        print(
            f"{entry['scenario']:24} before {before['tools']:3} tools {before['chars']:7} chars "
            f"{before[tokens_key]:6} tok | after {after['tools']:3} tools {after['chars']:7} chars "
            f"{after[tokens_key]:6} tok"
        )
    print(f"report: {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
