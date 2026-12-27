#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Accuracy gate for typed chat's per-turn guidance: the same 30 prompts, before and after.

Usage:
    GENAI_GOOGLE_CLOUD_PROJECT=<project> GOOGLE_GENAI_USE_VERTEXAI=true \\
      PYTHONPATH=. python scripts/eval_one_guidance_parity.py --before-ref <git ref>
      [--reps 3] [--cases scripts/eval_cases/one_tool_surface.v1.json]
      [--case-id finance.stock_card] [--offline] [--workers 4]

Trimming a cue can silently move which tool or card One picks. This script assembles each
request twice through the production Pod head, once from ``--before-ref`` and once from this
checkout, then asks the model both. Tool lists are scoped as in production, nothing but
``load_tools`` and ``load_skill`` runs, and every other result is canned and synthetic.

A case hits when every rep makes an expected call with the expected arguments and, for a
plain answer, says what it must and nothing it must not. A case that
always hit and now does not, or an unsteady one that lost half its runs, is flagged. The
model varies between runs, so each flagged case runs again, 20 times a side, and blocks as a
NEW miss when it loses more than two of the 20. A failed measurement also blocks. A loss
smaller than that can pass: the report lists every flagged case with both counts.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import time
import warnings
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

DEFAULT_CASES = ROOT / "scripts" / "eval_cases" / "one_guidance_parity.v1.json"
SIDES = ("before", "after")
CARD_TOOL = "send_a2ui_json_to_client"
# Reply chrome rides beside an answer and never counts as the choice being graded.
CHROME = frozenset({"suggest_follow_ups", "react_to_message"})
MAX_STEPS = 7
CONFIRM_REPS = 20
CONFIRM_ALLOWED_LOSS = 2
_FILLER = "\n".join(
    f"- Routine note {n}: nothing to act on, kept for the record" for n in range(120)
)


def load_fixture(path: Path = DEFAULT_CASES) -> dict[str, Any]:
    data: dict[str, Any] = json.loads(Path(path).read_text(encoding="utf-8"))
    data["cases"] = [*data["cases"], *data.get("extra_cases", [])]
    return data


def memory_for(fixture: dict[str, Any], case: dict[str, Any]) -> str:
    memory = fixture.get("memory") or {}
    return str(memory.get(case.get("memory", "classic"), "")).replace("{filler}", _FILLER)


def capture(fixture: dict[str, Any]) -> dict[str, Any]:
    """One offline Pod request per (connected apps, memory) pair, from the code on the path."""
    from hushh_mcp.one_adk import agent_tree
    from hushh_mcp.one_adk.prompt_kernel import STATE_SINGLE_MEMORY
    from hushh_mcp.one_adk.tool_scoping import TOOL_FAMILIES
    from scripts.measure_one_tool_surface import capture_offline

    surfaces = {}
    for case in fixture["cases"]:
        key = surface_key(case)
        if key in surfaces:
            continue
        paged = case.get("memory", "classic") != "classic"
        state: dict[str, Any] = {agent_tree.STATE_PKM_CONTEXT: memory_for(fixture, case)}
        if paged:
            state[STATE_SINGLE_MEMORY] = True
        [row] = capture_offline(
            [("parity", tuple(case["connected"]), tuple(TOOL_FAMILIES))],
            turn_state=state,
            single_memory=paged,
        )
        surfaces[key] = {name: row[name] for name in ("instruction", "tail", "before", "after")}
    return surfaces


def surface_key(case: dict[str, Any]) -> str:
    return f"{','.join(case['connected'])}|{case.get('memory', 'classic')}"


def capture_ref(ref: str, cases: Path) -> dict[str, Any]:
    """The same capture from another commit, unpacked to a temporary folder and removed."""
    with tempfile.TemporaryDirectory(prefix="one-parity-") as folder:
        archive, tree = Path(folder) / "ref.tar", Path(folder) / "tree"
        repo = ROOT.parent
        paths = subprocess.run(  # noqa: S603
            ["git", "ls-tree", "--name-only", f"{ref}:consent-protocol"],  # noqa: S607
            cwd=repo, capture_output=True, text=True, check=True,
        ).stdout.split()  # fmt: skip
        wanted = [f"consent-protocol/{name}" for name in paths if name not in {"tests", "scripts"}]
        subprocess.run(  # noqa: S603
            ["git", "archive", "-o", str(archive), ref, "contracts", "config", *wanted],  # noqa: S607
            cwd=repo, check=True,
        )  # fmt: skip
        with tarfile.open(archive) as packed:
            packed.extractall(tree, filter="data")
        protocol, out = tree / "consent-protocol", Path(folder) / "out.json"
        # The harness is always this checkout's, so only the product code differs.
        subprocess.run(["cp", "-R", str(ROOT / "scripts"), str(protocol)], check=True)  # noqa: S603, S607
        script = protocol / "scripts" / Path(__file__).name
        subprocess.run(  # noqa: S603
            [sys.executable, str(script), "--capture", str(out), "--cases", str(cases.resolve())],
            cwd=protocol, env={**os.environ, "PYTHONPATH": str(protocol)}, check=True,
        )  # fmt: skip
        return dict(json.loads(out.read_text(encoding="utf-8")))


def label_of(observation: Any) -> str:
    if observation.label == CARD_TOOL:
        return f"{CARD_TOOL}:{observation.args.get('component') or 'custom'}"
    return observation.label or "no_tool"


def is_hit(case: dict[str, Any], observation: Any) -> bool:
    label = label_of(observation)
    if label not in case["expected"]:
        return False
    if label.startswith(CARD_TOOL):
        wanted = case.get("expected_args") or {}
        return all(observation.args.get(name) == value for name, value in wanted.items())
    if label != "no_tool":
        return True
    said = " ".join(observation.text.replace("\u2019", "'").split()).lower()
    return all(text.lower() in said for text in case.get("answer_has", [])) and not any(
        text.lower() in said for text in case.get("answer_lacks", [])
    )


def regressed(*, before: int, after: int, reps: int) -> bool:
    """A steady case that slipped at all, or an unsteady one that lost half its runs."""
    return (before == reps and after < reps) or before - after >= max(2, reps / 2)


def confirmed(*, before: int, after: int) -> bool:
    """A flagged case lost more than run-to-run variation over ``CONFIRM_REPS`` a side."""
    return before - after > CONFIRM_ALLOWED_LOSS


def reply_for(fixture: dict[str, Any], case: dict[str, Any]) -> Any:
    replies, follow = fixture.get("replies") or {}, case.get("follow")

    def reply(name: str) -> dict[str, Any] | None:
        if name in CHROME:
            return {"status": "ok"}
        if follow == "card" and name != CARD_TOOL and name not in case["expected"]:
            return dict(replies.get(name) or {"status": "ok"})
        if follow == "replies" and name not in case["expected"] and name in replies:
            return dict(replies[name])
        return None

    # Loading steps are answered for real by the shared probe.
    from scripts.eval_one_tool_surface import LOADING_TOOLS

    return lambda name: None if name in LOADING_TOOLS else reply(name)


def unreachable(case: dict[str, Any], surface: dict[str, Any]) -> list[str]:
    """Expected tools that are neither declared at the first call nor one load away."""
    from hushh_mcp.one_adk.tool_scoping import tool_family
    from scripts.eval_one_tool_surface import case_declarations, scoped

    _, candidates = case_declarations(surface)
    names = {label.partition(":")[0] for label in case["expected"]} - {"no_tool"}
    missing = []
    for name in sorted(names):
        family = tool_family(name)
        families = [*case["in_use"], *([family] if family else [])]
        if name not in {item.name for item in scoped(candidates, families)}:
            missing.append(name)
    # One acceptable tool is enough; none is a broken case, not a model miss.
    return missing if names and len(missing) == len(names) else []


def line(mark: str, row: dict[str, Any], reps: int) -> str:
    sides = " ".join(
        f"{side} {row[side]['hits']}/{reps} {sorted(set(row[side]['labels']))}" for side in SIDES
    )
    return f"{mark:8} {row['id']:26} {sides}"


def run(args: argparse.Namespace) -> int:
    fixture = load_fixture(args.cases)
    if args.case_id:
        fixture["cases"] = [case for case in fixture["cases"] if case["id"] in args.case_id]
    cases = fixture["cases"]
    if not cases:
        raise ValueError("no cases selected")
    after = capture(fixture)
    broken = {case["id"]: gap for case in cases if (gap := unreachable(case, after[surface_key(case)]))}  # fmt: skip
    if args.offline:
        print(f"{len(cases)} cases, unreachable: {broken or 'none'}")
        return 1 if broken else 0
    if not args.before_ref:
        raise SystemExit("--before-ref is required for a live run")
    before = capture_ref(args.before_ref, args.cases)

    from scripts.eval_one_tool_surface import case_declarations, make_probe

    _, ask = make_probe(model=args.model, thinking_level=args.thinking_level)

    def measure(job: tuple[dict[str, Any], str, int]) -> tuple[str, str, Any]:
        case, side, _rep = job
        surface = (before if side == "before" else after)[surface_key(case)]
        _, candidates = case_declarations(surface)
        for attempt in range(1, 5):
            try:
                return case["id"], side, ask(
                    surface["instruction"], surface["tail"], case["prompt"], candidates,
                    case["in_use"], reply_to=reply_for(fixture, case), max_steps=MAX_STEPS,
                )  # fmt: skip
            except Exception as exc:  # noqa: BLE001 - keep only a structural label
                failure = f"{type(exc).__name__}:{getattr(exc, 'code', '')}"
                time.sleep(4 * attempt)
        return case["id"], side, failure

    def ask_all(selected: list[dict[str, Any]], reps: int) -> list[tuple[str, str, Any]]:
        # Both sides of a rep run next to each other, so provider drift hits them alike.
        jobs = [(c, side, rep) for rep in range(reps) for c in selected for side in SIDES]
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            return list(pool.map(measure, jobs))

    errors: list[str] = []

    def score(case: dict[str, Any], results: list[tuple[str, str, Any]]) -> dict[str, Any]:
        scored = {}
        for side in SIDES:
            seen = [found for case_id, at, found in results if case_id == case["id"] and at == side]
            errors.extend(
                f"{case['id']} {side} {found}" for found in seen if isinstance(found, str)
            )
            good = [found for found in seen if not isinstance(found, str)]
            scored[side] = {
                "labels": [label_of(found) for found in good],
                "hits": sum(is_hit(case, found) for found in good),
                "runs": [vars(found) for found in good],
            }
        return scored

    results = ask_all(cases, args.reps)
    rows = []
    for case in cases:
        row = {name: case[name] for name in ("id", "family", "prompt", "expected")}
        row |= score(case, results)
        row["flagged"] = regressed(
            before=row["before"]["hits"], after=row["after"]["hits"], reps=args.reps
        )
        row["new_miss"] = False
        rows.append(row)
        mark = (
            "flagged" if row["flagged"] else "ok" if row["after"]["hits"] == args.reps else "miss"
        )
        print(line(mark, row, args.reps))
    flagged = [case for case in cases if any(r["id"] == case["id"] and r["flagged"] for r in rows)]
    again = ask_all(flagged, CONFIRM_REPS)
    for case in flagged:
        row = next(row for row in rows if row["id"] == case["id"])
        row["again"] = score(case, again)
        row["new_miss"] = confirmed(
            before=row["again"]["before"]["hits"], after=row["again"]["after"]["hits"]
        )
        mark = "NEW MISS" if row["new_miss"] else "steady"
        print(line(mark, {**row, **row["again"]}, CONFIRM_REPS))
    summary = {
        "cases": len(rows),
        "reps": args.reps,
        **{f"full_hits_{side}": sum(row[side]["hits"] == args.reps for row in rows) for side in SIDES},
        **{f"rep_hits_{side}": sum(row[side]["hits"] for row in rows) for side in SIDES},
        "flagged": {
            row["id"]: [row["again"][side]["hits"] for side in SIDES] for row in rows if row["flagged"]
        },
        "new_misses": [row["id"] for row in rows if row["new_miss"]],
        "fixed": [row["id"] for row in rows if row["after"]["hits"] == args.reps > row["before"]["hits"]],
        "errors": errors,
        "unreachable": broken,
    }  # fmt: skip
    report = {
        "schema_version": "one.guidance_parity.v1",
        "generated_at": datetime.now(UTC).isoformat(),
        "before_ref": args.before_ref,
        "model": args.model,
        "thinking_level": args.thinking_level,
        "tail_chars": {
            side: {key: len(surface["tail"]) for key, surface in surfaces.items()}
            for side, surfaces in (("before", before), ("after", after))
        },
        "summary": summary,
        "cases": rows,
    }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", "utf-8")
    print(json.dumps(summary, indent=1))
    return 1 if summary["new_misses"] or errors or broken else 0


def main(argv: Sequence[str] | None = None) -> int:
    warnings.filterwarnings("ignore")
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--before-ref", help="Commit that holds the wording being replaced.")
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES)
    parser.add_argument("--case-id", action="append", default=[])
    parser.add_argument("--reps", type=int, default=3)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--model", default="gemini-4-hydrogen")
    # Typed chat runs at low (agent_tree._ONE_CHAT_DEFAULT_THINKING_LEVEL).
    parser.add_argument("--thinking-level", choices=("low", "medium", "high"), default="low")
    parser.add_argument("--report", type=Path, default=ROOT / "artifacts/one_guidance_parity.json")
    parser.add_argument("--offline", action="store_true", help="Only check that tools are offered.")
    parser.add_argument("--capture", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.capture:
        args.capture.write_text(json.dumps(capture(load_fixture(args.cases))), encoding="utf-8")
        return 0
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
