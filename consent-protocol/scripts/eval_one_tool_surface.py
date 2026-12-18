#!/usr/bin/env python3
"""Accuracy gate for state-based tool families: same 30 prompts, before and after.

Usage:
    GENAI_GOOGLE_CLOUD_PROJECT=<project> GOOGLE_GENAI_USE_VERTEXAI=true \\
      PYTHONPATH=. python scripts/eval_one_tool_surface.py [--reps 2]
      [--model gemini-4-hydrogen] [--thinking-level low|medium|high]
      [--case-id mail.brief_today] [--offline] [--report-dir artifacts]
      [--split tuning|heldout] [--arms both|after|before]
      [--trace-dir ~/.local/share/hushh-harness-evals] [--account-kind synthetic|founder]
      [--no-traces] [--no-stream]

What it compares
----------------
For each fixture case (scripts/eval_cases/one_tool_surface.v1.json) the
declarations come from the production typed Pod head, assembled offline
through the real ADK Runner and callback chain for the case's connected
Workspace providers (scripts/measure_one_tool_surface.py):

- ``before``: every declaration the head sent before this change (the full
  list, without ``load_tools``).
- ``after``: the same list scoped by ``tool_scoping._ordered_scoped_declarations``
  for the case's families already in use: the core set plus those families.
  When the model calls ``load_tools`` the harness runs the real ``load_tools``,
  appends the call and its response, rescopes, and asks again (at most three
  steps), exactly as the next model step of a live turn would.

The instruction and dynamic turn tail are the ones the Pod head assembled.
Typed chat's device receipt tools are added to both lists.

Scoring and gate
----------------
The graded label is the first tool call that is not ``load_tools`` (or
``no_tool``). A case hits when every rep's label is in ``expected``. The gate
blocks on any NEW miss: a case that hits before and misses after. Missing
measurements also block. ``--offline`` runs only the deterministic checks:
every expected tool is declared at the first call or reachable through one
``load_tools`` family, and the declared size per call before and after.
First-tool selection does not prove arguments, confirmation or a full
workflow; these calls are proposals and no tool other than ``load_tools`` runs.

Splits and traces
-----------------
``--split tuning`` (default) reads the 30-prompt tuning set. ``--split heldout``
reads ``one_tool_surface.heldout.v1.json``, which is release-gate only: the tuning
split refuses to load it (scripts/one_harness_traces.py ``load_case_payload``).

Every live run writes a private run directory (scripts/one_harness_traces.py):
``<trace-dir>/runs/<run_id>/`` for tuning and ``<trace-dir>/heldout/runs/<run_id>/``
for held-out, with ``manifest.json``, ``cases/<case_id>/<rep>.json`` (the full
request, every model step, tool calls with capped results, latency, token usage and
the verdict) and ``scores.json``. ``--account-kind founder`` marks a run made from
the founder's signed-in account. Proposers read tuning runs only. Model calls stream
so first-token time is measured; ``--no-stream`` sends single requests and records
first-token time as unmeasured. ``--arms after`` runs only the candidate harness
(half the calls); the new-miss gate then needs a separate baseline run.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
import warnings
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

CONSENT_PROTOCOL_ROOT = Path(__file__).resolve().parents[1]
if str(CONSENT_PROTOCOL_ROOT) not in sys.path:
    sys.path.insert(0, str(CONSENT_PROTOCOL_ROOT))

from scripts.one_harness_traces import (  # noqa: E402
    ACCOUNT_KINDS,
    DEFAULT_TRACE_ROOT,
    RESULT_BYTE_CAP,
    CaseSet,
    HeldOutAccessError,
    RepOutcome,
    Split,
    TraceRun,
    canonical_hash,
    capped_result,
    compute_scores,
    estimate_tokens,
    file_sha256,
    load_case_payload,
    open_run,
    text_record,
)

SCHEMA_VERSION = "one.tool_surface_evals.v1"
DEFAULT_CASES_PATH = CONSENT_PROTOCOL_ROOT / "scripts" / "eval_cases" / "one_tool_surface.v1.json"
HELDOUT_CASES_PATH = (
    CONSENT_PROTOCOL_ROOT / "scripts" / "eval_cases" / "one_tool_surface.heldout.v1.json"
)
CASES_BY_SPLIT: dict[str, Path] = {"tuning": DEFAULT_CASES_PATH, "heldout": HELDOUT_CASES_PATH}
EVAL_NAME = "one_tool_surface"
ARMS: dict[str, tuple[str, ...]] = {
    "both": ("before", "after"),
    "after": ("after",),
    "before": ("before",),
}
DEFAULT_REPORT_DIR = CONSENT_PROTOCOL_ROOT / "artifacts"
DEFAULT_MODEL = "gemini-4-hydrogen"
DEFAULT_REPS = 2
MAX_LOAD_STEPS = 4
# The baseline runs dev's kernel line; the candidate adds the load_tools rule.
KERNEL_LINE_BEFORE = (
    "Progressive skills (`load_skill`): connectors are thin adapters; load domain "
    "playbooks alongside Step 1 reads."
)
KERNEL_LINE_AFTER = (
    "Progressive skills and tools: connectors are thin adapters; outside core tools, "
    "`load_skill` or `load_tools` first."
)
LOADING_TOOLS = frozenset({"load_tools", "list_skills", "load_skill", "load_skill_resource"})
CALL_GAP_SECONDS = 1.0
NO_TOOL = "no_tool"
RUN_APP_ACTION = "run_app_action"
CORE = "core"


@dataclass(frozen=True)
class SurfaceCase:
    id: str
    family: str
    prompt: str
    expected: tuple[str, ...]
    expected_family: str
    connected: tuple[str, ...]
    in_use: tuple[str, ...]


@dataclass
class Observation:
    label: str | None
    loaded: list[str] = field(default_factory=list)
    steps: int = 1
    prompt_tokens: int | None = None
    # Full per-step trace for the run directory; never copied into the summary report.
    trace: dict[str, Any] | None = None

    def summary(self) -> dict[str, Any]:
        return {key: value for key, value in vars(self).items() if key != "trace"}


def load_cases(path: Path | None = None, split: Split = "tuning") -> list[SurfaceCase]:
    """Load one split. The tuning split refuses the held-out file by path and by header."""
    from hushh_mcp.one_adk.tool_scoping import TOOL_FAMILIES

    path = Path(path) if path is not None else CASES_BY_SPLIT[split]
    if split == "tuning" and path.resolve() == HELDOUT_CASES_PATH.resolve():
        raise HeldOutAccessError("the held-out case file is release-gate only")
    payload = load_case_payload(path, split)
    if payload.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"unsupported schema_version {payload.get('schema_version')!r}")
    cases = []
    for raw in payload["cases"]:
        case = SurfaceCase(
            id=str(raw["id"]),
            family=str(raw["family"]),
            prompt=str(raw["prompt"]),
            expected=tuple(raw["expected"]),
            expected_family=str(raw["expected_family"]),
            connected=tuple(raw.get("connected") or ()),
            in_use=tuple(raw.get("in_use") or ()),
        )
        if case.expected_family != CORE and case.expected_family not in TOOL_FAMILIES:
            raise ValueError(f"case {case.id!r} names an unknown family")
        if any(family not in TOOL_FAMILIES for family in case.in_use):
            raise ValueError(f"case {case.id!r} has an unknown in_use family")
        cases.append(case)
    if len({case.id for case in cases}) != len(cases):
        raise ValueError("duplicate case id")
    return cases


def _tool_name(label: str) -> str:
    return label.partition(":")[0]


def is_hit(label: str | None, expected: Sequence[str]) -> bool:
    return (NO_TOOL in expected) if label is None else label in expected


# ---------------------------------------------------------------------------
# Declarations
# ---------------------------------------------------------------------------


def capture_surfaces(cases: Sequence[SurfaceCase]) -> dict[tuple[str, ...], dict[str, Any]]:
    """One offline Pod capture per distinct connected set, every family in use.

    With every family in use scoping removes nothing, so the post-chain list is
    exactly what the head sends; ``before`` keeps dev's roster order and drops
    only what later callbacks prune on every typed turn.
    """
    from hushh_mcp.one_adk.tool_scoping import TOOL_FAMILIES
    from scripts.measure_one_tool_surface import Profile, capture_offline

    connected_sets = sorted({case.connected for case in cases})
    profiles: list[Profile] = [
        (f"connected_{index}", connected, tuple(TOOL_FAMILIES))
        for index, connected in enumerate(connected_sets)
    ]
    surfaces = {}
    for row in capture_offline(profiles):
        sent = {item["name"] for item in row["after"]}
        row["before"] = [item for item in row["before"] if item["name"] in sent]
        if KERNEL_LINE_AFTER not in row["instruction"]:
            raise RuntimeError("kernel tools line changed; update KERNEL_LINE_* in this script")
        row["instruction_before"] = row["instruction"].replace(
            KERNEL_LINE_AFTER, KERNEL_LINE_BEFORE
        )
        surfaces[tuple(row["connected"])] = row
    return surfaces


def _function_declarations(raw: Sequence[dict[str, Any]]) -> list[Any]:
    from google.genai import types

    return [types.FunctionDeclaration(**item) for item in raw]


def case_declarations(surface: dict[str, Any]) -> tuple[list[Any], list[Any]]:
    """(before, after-candidates). After candidates add load_tools to the full list."""
    from google.genai import types

    from hushh_mcp.one_adk.receipt_client_tools import RECEIPT_TOOL_NAMES
    from hushh_mcp.one_adk.tool_scoping import LOAD_TOOLS_TOOL_NAME
    from scripts.eval_one_first_tool_context import receipt_declarations

    receipts = receipt_declarations(RECEIPT_TOOL_NAMES, types)
    before = [*_function_declarations(surface["before"]), *receipts]
    load = [item for item in surface["after"] if item["name"] == LOAD_TOOLS_TOOL_NAME]
    if len(load) != 1:
        raise RuntimeError("load_tools missing from the scoped Pod surface")
    return before, [*before, *_function_declarations(load)]


def scoped(candidates: list[Any], families: Sequence[str]) -> list[Any]:
    from hushh_mcp.one_adk.tool_scoping import scope_declarations

    return scope_declarations(list(candidates), list(families))


def _chars(declarations: Sequence[Any]) -> int:
    return sum(
        len(json.dumps(item.model_dump(exclude_none=True, mode="json"), separators=(",", ":")))
        for item in declarations
    )


def reachability(case: SurfaceCase, before: list[Any], candidates: list[Any]) -> dict[str, Any]:
    """Deterministic: is every expected tool declared now or one load_tools away?"""
    from hushh_mcp.one_adk.tool_scoping import tool_family

    first = scoped(candidates, case.in_use)
    first_names = {item.name for item in first}
    before_names = {item.name for item in before}
    rows = {}
    for label in case.expected:
        if label == NO_TOOL:
            continue
        name = _tool_name(label)
        family = tool_family(name)
        rows[label] = {
            "in_before": name in before_names,
            "declared_at_first_call": name in first_names,
            "family": family or CORE,
            "reachable": name in first_names
            or (
                family is not None and name in {item.name for item in scoped(candidates, [family])}
            ),
        }
    declared_family = case.expected_family in {CORE, *case.in_use}
    return {
        "expected_tools": rows,
        "expected_family_declared_at_first_call": declared_family,
        "all_expected_reachable": all(
            row["reachable"] for row in rows.values() if row["in_before"]
        ),
        "before": {"tools": len(before), "chars": _chars(before)},
        "after_first_call": {"tools": len(first), "chars": _chars(first)},
    }


# ---------------------------------------------------------------------------
# Live model
# ---------------------------------------------------------------------------


def _calls(response: Any) -> list[Any]:
    parts = response.candidates[0].content.parts or []
    return [part.function_call for part in parts if getattr(part, "function_call", None)]


def _label(call: Any) -> str:
    if call.name == RUN_APP_ACTION:
        return f"{RUN_APP_ACTION}:{(call.args or {}).get('action_id', '?')}"
    return str(call.name)


def aggregate_stream(
    chunks: Any, types: Any, clock: Any = time.perf_counter
) -> tuple[Any, float | None]:
    """Fold streamed chunks into one response; return it and seconds to the first part.

    Parts keep their streamed order and thought signatures so the folded content can
    be appended to the next request exactly as a single response would be.
    """
    started = clock()
    first_part_at: float | None = None
    parts: list[Any] = []
    finish_reason = None
    usage = None
    for chunk in chunks:
        if getattr(chunk, "usage_metadata", None) is not None:
            usage = chunk.usage_metadata
        candidates = getattr(chunk, "candidates", None) or []
        if not candidates:
            continue
        candidate = candidates[0]
        if getattr(candidate, "finish_reason", None) is not None:
            finish_reason = candidate.finish_reason
        content = getattr(candidate, "content", None)
        chunk_parts = list(getattr(content, "parts", None) or [])
        if chunk_parts and first_part_at is None:
            first_part_at = clock()
        parts.extend(chunk_parts)
    response = types.GenerateContentResponse(
        candidates=[
            types.Candidate(
                content=types.Content(role="model", parts=parts), finish_reason=finish_reason
            )
        ],
        usage_metadata=usage,
    )
    return response, (None if first_part_at is None else first_part_at - started)


_USAGE_FIELDS = (
    "prompt_token_count",
    "cached_content_token_count",
    "candidates_token_count",
    "thoughts_token_count",
    "tool_use_prompt_token_count",
    "total_token_count",
)


def usage_record(response: Any) -> dict[str, int | None]:
    usage = getattr(response, "usage_metadata", None)
    return {name: getattr(usage, name, None) for name in _USAGE_FIELDS}


def _declaration_json(declaration: Any) -> dict[str, Any]:
    return cast(dict[str, Any], declaration.model_dump(exclude_none=True, mode="json"))


def _contents_chars(contents: Sequence[Any]) -> int:
    return sum(
        len(json.dumps(item.model_dump(exclude_none=True, mode="json"), default=str))
        for item in contents
    )


def response_parts(response: Any) -> list[dict[str, Any]]:
    """Text and calls of one model step, in order. Thought signatures are not kept."""
    rows: list[dict[str, Any]] = []
    for part in response.candidates[0].content.parts or []:
        call = getattr(part, "function_call", None)
        if call:
            rows.append(
                {
                    "kind": "function_call",
                    "id": call.id,
                    "name": call.name,
                    "args": dict(call.args or {}),
                }
            )
        elif getattr(part, "text", None):
            rows.append({"kind": "text", "thought": bool(part.thought), "text": part.text})
    return rows


def request_record(
    instruction: str, tail: str, prompt: str, declarations: Sequence[Any]
) -> dict[str, Any]:
    """The first request of a turn: what the harness under test decides."""
    tools = [_declaration_json(item) for item in declarations]
    tools_chars = len(json.dumps(tools, separators=(",", ":")))
    turn_chars = len(tail) + len(prompt)
    return {
        "system_instruction": text_record(instruction),
        "turn_tail": text_record(tail),
        "prompt": prompt,
        "declared_tools": [item["name"] for item in tools],
        "declared_tools_sha256": canonical_hash(tools),
        "token_estimate": {
            "method": "characters / 3.87 (measured 2026-12-17)",
            "system_instruction": estimate_tokens(len(instruction)),
            "declared_tools": estimate_tokens(tools_chars),
            "turn": estimate_tokens(turn_chars),
            "total": estimate_tokens(len(instruction) + tools_chars + turn_chars),
        },
    }


def make_probe(
    *,
    model: str,
    thinking_level: str | None,
    stream: bool = True,
    result_byte_cap: int = RESULT_BYTE_CAP,
) -> Any:
    from google.adk.skills.prompt import format_skills_as_xml
    from google.genai import types

    from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills
    from hushh_mcp.one_adk.tool_scoping import (
        LOAD_TOOLS_TOOL_NAME,
        active_tool_families,
        load_tools,
    )
    from hushh_mcp.runtime_providers.factory import ManagedGeminiRuntimeBinding
    from hushh_mcp.runtime_providers.gemini_config import (
        build_generate_content_config,
        thinking_config_for,
    )
    from scripts.eval_one_first_tool import (
        TRANSIENT_RETRY_ATTEMPTS,
        _is_transient_provider_error,
        first_tool_from_response,
    )

    os.environ.setdefault("GOOGLE_GENAI_USE_VERTEXAI", "true")
    if not os.environ.get("GENAI_GOOGLE_CLOUD_PROJECT", "").strip():
        raise SystemExit("GENAI_GOOGLE_CLOUD_PROJECT is required for a live run")
    client = ManagedGeminiRuntimeBinding.from_environment().build_direct_client(
        location="global", http_options=types.HttpOptions(timeout=90_000)
    )
    thinking_config = thinking_config_for(model, thinking_level, types)

    def generate(
        instruction: str, contents: list[Any], declarations: list[Any]
    ) -> tuple[Any, dict[str, Any]]:
        config = build_generate_content_config(
            types,
            model,
            system_instruction=instruction,
            tools=[types.Tool(function_declarations=declarations)],
            temperature=0,
            thinking_config=thinking_config,
        )
        for attempt in range(1, TRANSIENT_RETRY_ATTEMPTS + 1):
            started = time.perf_counter()
            try:
                if stream:
                    response, first = aggregate_stream(
                        client.models.generate_content_stream(
                            model=model, contents=contents, config=config
                        ),
                        types,
                    )
                else:
                    response = client.models.generate_content(
                        model=model, contents=contents, config=config
                    )
                    first = None
            except Exception as exc:
                if _is_transient_provider_error(exc) and attempt < TRANSIENT_RETRY_ATTEMPTS:
                    time.sleep(CALL_GAP_SECONDS * 2)
                    continue
                raise
            total = time.perf_counter() - started
            return response, {
                "first_token_ms": None if first is None else round(first * 1000, 1),
                "total_ms": round(total * 1000, 1),
                "attempts": attempt,
                "streamed": stream,
            }
        raise RuntimeError("model_response_missing")

    def user_turn(tail: str, prompt: str) -> Any:
        parts = [types.Part(text=tail)] if tail else []
        return types.Content(role="user", parts=[*parts, types.Part(text=prompt)])

    skills = {skill.name: skill for skill in load_one_domain_skills()}

    def loading_reply(call: Any, context: Any) -> dict[str, Any]:
        """Real results for the loading steps (same bytes One's toolsets return)."""
        args = dict(call.args or {})
        if call.name == LOAD_TOOLS_TOOL_NAME:
            return load_tools(list(args.get("families") or []), context)
        if call.name == "list_skills":
            return {"result": format_skills_as_xml(list(skills.values()))}
        skill = skills.get(str(args.get("skill_name") or ""))
        if call.name == "load_skill" and skill is not None:
            return {
                "skill_name": skill.name,
                "instructions": skill.instructions,
                "frontmatter": skill.frontmatter.model_dump(),
            }
        if call.name == "load_skill":
            return {"error": "Skill not found.", "error_code": "SKILL_NOT_FOUND"}
        return {"error": "Resource not found.", "error_code": "RESOURCE_NOT_FOUND"}

    def follow(
        instruction: str,
        tail: str,
        prompt: str,
        declarations_for: Any,
        state: dict[str, Any],
    ) -> Observation:
        """Run model steps until the first tool that is not a loading step."""
        context = SimpleNamespace(state=state)
        contents = [user_turn(tail, prompt)]
        observation = Observation(label=None, steps=0)
        steps: list[dict[str, Any]] = []
        observation.trace = {"request": None, "steps": steps}
        for index in range(MAX_LOAD_STEPS):
            declarations = declarations_for(state, contents)
            if index == 0:
                observation.trace["request"] = request_record(
                    instruction, tail, prompt, declarations
                )
            step: dict[str, Any] = {
                "index": index,
                "declared_tools": [item.name for item in declarations],
                "declared_tools_chars": _chars(declarations),
                "contents_chars": _contents_chars(contents),
            }
            steps.append(step)
            response, timing = generate(instruction, contents, declarations)
            observation.steps += 1
            step["latency_ms"] = timing
            step["usage"] = usage_record(response)
            candidate = response.candidates[0] if response.candidates else None
            reason = getattr(candidate, "finish_reason", None)
            step["finish_reason"] = str(getattr(reason, "name", reason) or "") or None
            if observation.prompt_tokens is None:
                observation.prompt_tokens = step["usage"]["prompt_token_count"]
            first_tool_from_response(response)  # same completion validation as v1
            step["response_parts"] = response_parts(response)
            calls = _calls(response)
            graded = [call for call in calls if call.name not in LOADING_TOOLS]
            if graded or not calls:
                step["tool_calls"] = [
                    {
                        "name": call.name,
                        "args": dict(call.args or {}),
                        "executed": False,
                        "note": "graded proposal; the eval never runs it",
                    }
                    for call in calls
                ]
                observation.label = _label(graded[0]) if graded else None
                return observation
            contents.append(response.candidates[0].content)
            replies = []
            step["tool_calls"] = []
            for call in calls:
                result = loading_reply(call, context)
                step["tool_calls"].append(
                    {
                        "name": call.name,
                        "args": dict(call.args or {}),
                        "executed": True,
                        "result": capped_result(result, result_byte_cap),
                    }
                )
                observation.loaded.extend(
                    result.get("loaded")
                    or ([f"skill:{result['skill_name']}"] if "skill_name" in result else [])
                )
                replies.append(
                    types.Part(
                        function_response=types.FunctionResponse(
                            id=call.id, name=call.name, response=result
                        )
                    )
                )
            contents.append(types.Content(role="user", parts=replies))
        observation.label = "loading_loop"
        return observation

    def before(instruction: str, tail: str, prompt: str, declarations: list[Any]) -> Observation:
        return follow(instruction, tail, prompt, lambda _state, _contents: declarations, {})

    def after(
        instruction: str, tail: str, prompt: str, candidates: list[Any], in_use: Sequence[str]
    ) -> Observation:
        state: dict[str, Any] = {}
        if in_use:
            load_tools(list(in_use), tool_context=SimpleNamespace(state=state))

        def declarations_for(current: dict[str, Any], contents: list[Any]) -> list[Any]:
            # The production rule: stored families, then history, then continuation.
            return scoped(candidates, active_tool_families(current, contents))

        return follow(instruction, tail, prompt, declarations_for, state)

    return before, after


# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------


def _git_sha() -> str:
    completed = subprocess.run(  # noqa: S603
        ["git", "rev-parse", "HEAD"],  # noqa: S607
        cwd=CONSENT_PROTOCOL_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    return completed.stdout.strip() or "unknown"


def harness_config(
    surfaces: dict[tuple[str, ...], dict[str, Any]],
    *,
    model: str,
    thinking_level: str | None,
    arms: Sequence[str],
    stream: bool,
) -> dict[str, Any]:
    """What identifies the candidate harness, as applied to the case set's connector profiles."""
    from scripts.one_harness_traces import sha256_text

    return {
        "eval": EVAL_NAME,
        "model": model,
        "thinking_level": thinking_level,
        "temperature": 0,
        "max_load_steps": MAX_LOAD_STEPS,
        "arms": list(arms),
        "stream": stream,
        "surfaces": [
            {
                "connected": list(connected),
                "instruction_sha256": sha256_text(surface["instruction"]),
                "instruction_before_sha256": sha256_text(surface["instruction_before"]),
                "tail_sha256": sha256_text(surface["tail"]),
                "declarations_before_sha256": canonical_hash(surface["before"]),
                "declarations_after_sha256": canonical_hash(surface["after"]),
            }
            for connected, surface in sorted(surfaces.items())
        ],
    }


def _step_ints(steps: Sequence[dict[str, Any]], name: str) -> tuple[int, ...]:
    values = (step.get("usage", {}).get(name) for step in steps)
    return tuple(value for value in values if isinstance(value, int))


def rep_outcome(case: SurfaceCase, rep: int, observation: Observation) -> RepOutcome:
    steps = (observation.trace or {}).get("steps") or []
    latencies = [step.get("latency_ms") or {} for step in steps]
    totals = [item["total_ms"] for item in latencies if item.get("total_ms") is not None]
    return RepOutcome(
        case_id=case.id,
        rep=rep,
        hit=is_hit(observation.label, case.expected),
        prompt_tokens_per_step=_step_ints(steps, "prompt_token_count"),
        cached_tokens_per_step=_step_ints(steps, "cached_content_token_count"),
        first_token_ms=latencies[0].get("first_token_ms") if latencies else None,
        total_ms=round(sum(totals), 1) if totals else None,
    )


def trace_record(
    case: SurfaceCase, observed: dict[str, Observation], error: str | None = None
) -> dict[str, Any]:
    """One case/rep: every arm's request, model steps, tool calls, latency and verdict."""
    arms: dict[str, Any] = {}
    for arm, observation in observed.items():
        trace = observation.trace or {}
        steps = list(trace.get("steps") or [])
        outcome = rep_outcome(case, 0, observation)
        usage: dict[str, int] = {}
        for step in steps:
            for name, value in (step.get("usage") or {}).items():
                if isinstance(value, int):
                    usage[name] = usage.get(name, 0) + value
        arms[arm] = {
            "request": trace.get("request"),
            "steps": steps,
            "loaded": list(observation.loaded),
            "verdict": {
                "label": observation.label,
                "expected": list(case.expected),
                "hit": outcome.hit,
            },
            "latency_ms": {"first_token": outcome.first_token_ms, "total": outcome.total_ms},
            "usage_total": usage,
        }
    return {
        "case": {
            "id": case.id,
            "family": case.family,
            "prompt": case.prompt,
            "expected": list(case.expected),
            "expected_family": case.expected_family,
            "connected": list(case.connected),
            "in_use": list(case.in_use),
        },
        "arms": arms,
        "error": None if error is None else {"type": error},
    }


def _case_set(path: Path, split: Split, count: int) -> CaseSet:
    return CaseSet(
        name=path.stem,
        path=str(path.resolve().relative_to(CONSENT_PROTOCOL_ROOT))
        if path.resolve().is_relative_to(CONSENT_PROTOCOL_ROOT)
        else path.name,
        sha256=file_sha256(path),
        split=split,
        cases=count,
    )


def run(args: argparse.Namespace) -> int:
    split = cast(Split, args.split)
    case_path = Path(args.cases) if args.cases is not None else CASES_BY_SPLIT[split]
    cases = load_cases(case_path, split)
    if args.case_id:
        wanted = set(args.case_id)
        cases = [case for case in cases if case.id in wanted]
    if not cases:
        raise ValueError("no cases selected")
    arms = ARMS[args.arms]
    surfaces = capture_surfaces(cases)
    rows: list[dict[str, Any]] = []
    deterministic_ok = True
    probe = (
        None
        if args.offline
        else make_probe(
            model=args.model, thinking_level=args.thinking_level, stream=not args.no_stream
        )
    )
    trace_run: TraceRun | None = None
    if probe is not None and not args.no_traces:
        trace_run = open_run(
            args.trace_dir,
            model=args.model,
            harness_config=harness_config(
                surfaces,
                model=args.model,
                thinking_level=args.thinking_level,
                arms=arms,
                stream=not args.no_stream,
            ),
            case_set=_case_set(case_path, split, len(cases)),
            account_kind=args.account_kind,
            eval_name=EVAL_NAME,
            reps=args.reps,
            sha=_git_sha(),
            extra={
                "thinking_level": args.thinking_level,
                "arms": list(arms),
                "selected_case_ids": [case.id for case in cases] if args.case_id else None,
            },
        )
        print(f"  traces: {trace_run.path}")
    outcomes: dict[str, list[RepOutcome]] = {arm: [] for arm in arms}
    stopped = False
    for case in cases:
        surface = surfaces[case.connected]
        before_decls, candidates = case_declarations(surface)
        row: dict[str, Any] = {
            "id": case.id,
            "family": case.family,
            "prompt": case.prompt,
            "expected": list(case.expected),
            "expected_family": case.expected_family,
            "connected": list(case.connected),
            "in_use": list(case.in_use),
            "deterministic": reachability(case, before_decls, candidates),
        }
        deterministic_ok &= row["deterministic"]["all_expected_reachable"]
        if probe is not None and not stopped:
            run_before, run_after = probe
            for arm in arms:
                row[arm] = []
            rep = 0
            observed: dict[str, Observation] = {}
            try:
                for rep in range(args.reps):
                    observed = {}
                    for arm in arms:
                        if arm == "before":
                            observation = run_before(
                                surface["instruction_before"],
                                surface["tail"],
                                case.prompt,
                                before_decls,
                            )
                        else:
                            observation = run_after(
                                surface["instruction"],
                                surface["tail"],
                                case.prompt,
                                candidates,
                                case.in_use,
                            )
                        observed[arm] = observation
                        row[arm].append(observation.summary())
                        time.sleep(CALL_GAP_SECONDS)
                    if trace_run is not None:
                        trace_run.write_case(case.id, rep, trace_record(case, observed))
                    for arm, observation in observed.items():
                        outcomes[arm].append(rep_outcome(case, rep, observation))
            except Exception as exc:  # keep only a structural label, never provider text
                error = type(exc).__name__[:64]
                row["infrastructure_error"] = error
                stopped = True
                if trace_run is not None:
                    trace_run.write_case(case.id, rep, trace_record(case, observed, error))
                for arm in arms:
                    outcomes[arm].append(
                        RepOutcome(case_id=case.id, rep=rep, hit=None, error=error)
                    )
            if "infrastructure_error" not in row:
                for arm in arms:
                    row[f"hit_{arm}"] = all(is_hit(obs["label"], case.expected) for obs in row[arm])
                if len(arms) == 2:
                    row["new_miss"] = row["hit_before"] and not row["hit_after"]
                loaded = {family for obs in row.get("after", []) for family in obs["loaded"]}
                row["loaded_families"] = sorted(loaded)
                if not args.quiet:
                    hit = row.get("hit_after", row.get("hit_before"))
                    mark = "NEW MISS" if row.get("new_miss") else ("ok" if hit else "miss")
                    labels = " ".join(f"{arm}={[o['label'] for o in row[arm]]}" for arm in arms)
                    print(f"  {mark:8} {case.id:28} {labels} loaded={sorted(loaded)}")
        rows.append(row)

    live = probe is not None
    complete = live and all("infrastructure_error" not in row for row in rows) and not stopped
    new_misses = [row["id"] for row in rows if row.get("new_miss")]
    breaches: list[str] = []
    if not deterministic_ok:
        breaches.append("an expected tool is not reachable after scoping")
    if live and not complete:
        breaches.append("measurement incomplete")
    if new_misses:
        breaches.append(f"new wrong tool choices: {new_misses}")

    def _mean(side: str) -> float | None:
        values = [
            obs["prompt_tokens"]
            for row in rows
            for obs in row.get(side, [])
            if isinstance(obs.get("prompt_tokens"), int)
        ]
        return round(sum(values) / len(values), 1) if values else None

    report = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": datetime.now(UTC).isoformat(),
        "git_sha": _git_sha(),
        "model": args.model,
        "thinking_level": args.thinking_level,
        "split": split,
        "arms": list(arms),
        "reps": args.reps if live else 0,
        "mode": "live" if live else "offline_deterministic",
        "trace_run": None if trace_run is None else str(trace_run.path),
        "case_inputs_sha256": hashlib.sha256(
            json.dumps([vars(case) for case in cases], sort_keys=True).encode()
        ).hexdigest(),
        "summary": {
            "cases": len(rows),
            "hits_before": sum(1 for row in rows if row.get("hit_before")),
            "hits_after": sum(1 for row in rows if row.get("hit_after")),
            "new_misses": new_misses,
            "fixed_after": [
                row["id"] for row in rows if row.get("hit_after") and not row.get("hit_before")
            ],
            "mean_first_call_prompt_tokens": {"before": _mean("before"), "after": _mean("after")},
            "all_expected_reachable": deterministic_ok,
        },
        "gate": {"breaches": breaches, "passed": not breaches},
        "cases": rows,
    }
    if trace_run is not None:
        primary = "after" if "after" in arms else "before"
        scores = compute_scores(outcomes[primary], cases_selected=len(cases))
        trace_run.write_scores(
            {
                **scores,
                "primary_arm": primary,
                "arms": {
                    arm: compute_scores(items, cases_selected=len(cases))
                    for arm, items in outcomes.items()
                },
                "gate": report["gate"],
                "complete": complete,
            }
        )
    args.report_dir.mkdir(parents=True, exist_ok=True)
    suffix = "" if split == "tuning" else f"_{split}"
    path = args.report_dir / f"one_tool_surface_eval{suffix}_{report['mode']}.json"
    path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    summary = report["summary"]
    print(
        f"\n{report['mode']} ({split}): before {summary['hits_before']}/{len(rows)} "
        f"after {summary['hits_after']}/{len(rows)} new misses {new_misses} "
        f"tokens {summary['mean_first_call_prompt_tokens']} reachable={deterministic_ok}"
    )
    for breach in breaches:
        print(f"  GATE BREACH: {breach}")
    print(f"  report: {path}")
    if trace_run is not None:
        print(f"  run: {trace_run.path}")
    return 0 if not breaches else 1


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--reps", type=int, default=DEFAULT_REPS)
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--thinking-level", choices=("low", "medium", "high"), default=None)
    parser.add_argument("--case-id", action="append", default=[])
    parser.add_argument(
        "--split",
        choices=tuple(CASES_BY_SPLIT),
        default="tuning",
        help="tuning (proposers may read its traces) or heldout (release gate only).",
    )
    parser.add_argument(
        "--cases", type=Path, default=None, help="Override the split's case file (guarded)."
    )
    parser.add_argument("--arms", choices=tuple(ARMS), default="both")
    parser.add_argument("--report-dir", type=Path, default=DEFAULT_REPORT_DIR)
    parser.add_argument("--trace-dir", type=Path, default=DEFAULT_TRACE_ROOT)
    parser.add_argument("--account-kind", choices=ACCOUNT_KINDS, default="synthetic")
    parser.add_argument("--no-traces", action="store_true", help="Skip the run directory.")
    parser.add_argument("--no-stream", action="store_true", help="First-token time unmeasured.")
    parser.add_argument("--offline", action="store_true", help="Deterministic checks only.")
    parser.add_argument("--quiet", action="store_true")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    warnings.filterwarnings("ignore")
    return run(parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
