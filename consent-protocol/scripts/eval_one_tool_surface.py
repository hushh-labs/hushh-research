#!/usr/bin/env python3
"""Accuracy gate for state-based tool families: same 30 prompts, before and after.

Usage:
    GENAI_GOOGLE_CLOUD_PROJECT=<project> GOOGLE_GENAI_USE_VERTEXAI=true \\
      PYTHONPATH=. python scripts/eval_one_tool_surface.py [--reps 2]
      [--model gemini-4-hydrogen] [--thinking-level low|medium|high]
      [--case-id mail.brief_today] [--offline] [--report-dir artifacts]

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
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

CONSENT_PROTOCOL_ROOT = Path(__file__).resolve().parents[1]
if str(CONSENT_PROTOCOL_ROOT) not in sys.path:
    sys.path.insert(0, str(CONSENT_PROTOCOL_ROOT))

SCHEMA_VERSION = "one.tool_surface_evals.v1"
DEFAULT_CASES_PATH = CONSENT_PROTOCOL_ROOT / "scripts" / "eval_cases" / "one_tool_surface.v1.json"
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
SCHEDULE_GUIDE = "references/schedule-review.md"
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
    #: The graded call's arguments and, without one, the answer. Synthetic data only.
    args: dict[str, Any] = field(default_factory=dict)
    text: str = ""


def load_cases(path: Path = DEFAULT_CASES_PATH) -> list[SurfaceCase]:
    from hushh_mcp.one_adk.tool_scoping import TOOL_FAMILIES

    payload = json.loads(Path(path).read_text(encoding="utf-8"))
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


def make_probe(*, model: str, thinking_level: str | None) -> Any:
    from google.adk.skills.prompt import format_skills_as_xml
    from google.genai import types

    from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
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

    def generate(instruction: str, contents: list[Any], declarations: list[Any]) -> Any:
        config = build_generate_content_config(
            types,
            model,
            system_instruction=instruction,
            tools=[types.Tool(function_declarations=declarations)],
            temperature=0,
            thinking_config=thinking_config,
        )
        for attempt in range(1, TRANSIENT_RETRY_ATTEMPTS + 1):
            try:
                return client.models.generate_content(model=model, contents=contents, config=config)
            except Exception as exc:
                if _is_transient_provider_error(exc) and attempt < TRANSIENT_RETRY_ATTEMPTS:
                    time.sleep(CALL_GAP_SECONDS * 2)
                    continue
                raise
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
        path = str(args.get("file_path") or "")
        text = skill.resources.get_reference(path.removeprefix("references/")) if skill else None
        if isinstance(text, str):
            return {"skill_name": skill.name, "file_path": path, "content": text}
        return {"error": "Resource not found.", "error_code": "RESOURCE_NOT_FOUND"}

    def follow(
        instruction: str,
        tail: str,
        prompt: str,
        declarations_for: Any,
        state: dict[str, Any],
        reply_to: Callable[[str], dict[str, Any] | None] = lambda _name: None,
        max_steps: int = MAX_LOAD_STEPS,
    ) -> Observation:
        """Run model steps until the first tool that is not a loading step.

        ``reply_to`` gives a canned result for a tool the case follows past.
        """
        if SCHEDULE_GUIDE in instruction + tail:
            # As in typed Chat: loading the schedule tools also returns their guide.
            state[STATE_EXECUTION_SURFACE] = "typed_chat"
        context = SimpleNamespace(state=state)
        contents = [user_turn(tail, prompt)]
        observation = Observation(label=None, steps=0)
        for _step in range(max_steps):
            response = generate(instruction, contents, declarations_for(state, contents))
            observation.steps += 1
            if observation.prompt_tokens is None:
                usage = getattr(response, "usage_metadata", None)
                observation.prompt_tokens = getattr(usage, "prompt_token_count", None)
            first_tool_from_response(response)  # same completion validation as v1
            calls = _calls(response)
            graded = [
                call
                for call in calls
                if call.name not in LOADING_TOOLS and reply_to(call.name) is None
            ]
            if graded or not calls:
                observation.label = _label(graded[0]) if graded else None
                observation.args = dict(graded[0].args or {}) if graded else {}
                parts = response.candidates[0].content.parts or []
                observation.text = "".join(
                    part.text for part in parts if part.text and not part.thought
                )
                return observation
            contents.append(response.candidates[0].content)
            replies = []
            for call in calls:
                result = reply_to(call.name) or loading_reply(call, context)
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
        instruction: str,
        tail: str,
        prompt: str,
        candidates: list[Any],
        in_use: Sequence[str],
        **following: Any,
    ) -> Observation:
        state: dict[str, Any] = {}
        if in_use:
            load_tools(list(in_use), tool_context=SimpleNamespace(state=state))

        def declarations_for(current: dict[str, Any], contents: list[Any]) -> list[Any]:
            # The production rule: stored families, then history, then continuation.
            return scoped(candidates, active_tool_families(current, contents))

        return follow(instruction, tail, prompt, declarations_for, state, **following)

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


def run(args: argparse.Namespace) -> int:
    cases = load_cases(args.cases)
    if args.case_id:
        wanted = set(args.case_id)
        cases = [case for case in cases if case.id in wanted]
    if not cases:
        raise ValueError("no cases selected")
    surfaces = capture_surfaces(cases)
    rows: list[dict[str, Any]] = []
    deterministic_ok = True
    probe = (
        None if args.offline else make_probe(model=args.model, thinking_level=args.thinking_level)
    )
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
            row["before"], row["after"] = [], []
            try:
                for _ in range(args.reps):
                    row["before"].append(
                        vars(
                            run_before(
                                surface["instruction_before"],
                                surface["tail"],
                                case.prompt,
                                before_decls,
                            )
                        )
                    )
                    time.sleep(CALL_GAP_SECONDS)
                    row["after"].append(
                        vars(
                            run_after(
                                surface["instruction"],
                                surface["tail"],
                                case.prompt,
                                candidates,
                                case.in_use,
                            )
                        )
                    )
                    time.sleep(CALL_GAP_SECONDS)
            except Exception as exc:  # keep only a structural label, never provider text
                row["infrastructure_error"] = type(exc).__name__[:64]
                stopped = True
            if "infrastructure_error" not in row:
                row["hit_before"] = all(
                    is_hit(obs["label"], case.expected) for obs in row["before"]
                )
                row["hit_after"] = all(is_hit(obs["label"], case.expected) for obs in row["after"])
                row["new_miss"] = row["hit_before"] and not row["hit_after"]
                loaded = {family for obs in row["after"] for family in obs["loaded"]}
                row["loaded_families"] = sorted(loaded)
                if not args.quiet:
                    mark = "NEW MISS" if row["new_miss"] else ("ok" if row["hit_after"] else "miss")
                    print(
                        f"  {mark:8} {case.id:28} before={[o['label'] for o in row['before']]} "
                        f"after={[o['label'] for o in row['after']]} loaded={sorted(loaded)}"
                    )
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
        "reps": args.reps if live else 0,
        "mode": "live" if live else "offline_deterministic",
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
    args.report_dir.mkdir(parents=True, exist_ok=True)
    path = args.report_dir / f"one_tool_surface_eval_{report['mode']}.json"
    path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    summary = report["summary"]
    print(
        f"\n{report['mode']}: before {summary['hits_before']}/{len(rows)} "
        f"after {summary['hits_after']}/{len(rows)} new misses {new_misses} "
        f"tokens {summary['mean_first_call_prompt_tokens']} reachable={deterministic_ok}"
    )
    for breach in breaches:
        print(f"  GATE BREACH: {breach}")
    print(f"  report: {path}")
    return 0 if not breaches else 1


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--reps", type=int, default=DEFAULT_REPS)
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--thinking-level", choices=("low", "medium", "high"), default=None)
    parser.add_argument("--case-id", action="append", default=[])
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES_PATH)
    parser.add_argument("--report-dir", type=Path, default=DEFAULT_REPORT_DIR)
    parser.add_argument("--offline", action="store_true", help="Deterministic checks only.")
    parser.add_argument("--quiet", action="store_true")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    warnings.filterwarnings("ignore")
    return run(parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
