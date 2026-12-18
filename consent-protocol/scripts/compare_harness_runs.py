#!/usr/bin/env python3
"""Compare One harness eval runs by Pareto dominance: accuracy against context cost.

Usage:
    PYTHONPATH=. python scripts/compare_harness_runs.py RUN_DIR RUN_DIR [RUN_DIR ...]
      [--objectives accuracy,tokens[,latency]] [--allow-mixed] [--json]

Each RUN_DIR is a run directory written by a live eval
(scripts/one_harness_traces.py): it holds ``manifest.json`` and ``scores.json``.
The table shows accuracy, mean prompt tokens per turn, p50 first-token time and
which candidates are dominated. Candidate A dominates B when A is at least as good
on every objective and strictly better on one: higher accuracy, fewer prompt tokens,
lower p50 first-token time (only with ``latency`` in ``--objectives``). A run missing
a measurement for an objective is reported as unmeasured and takes no part in
dominance.

Runs are comparable only on the same split and the same case file bytes; mixing
them exits 2 unless ``--allow-mixed`` is given. Reading run directories never reads
case files, so this comparator cannot expose held-out prompts.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path

CONSENT_PROTOCOL_ROOT = Path(__file__).resolve().parents[1]
if str(CONSENT_PROTOCOL_ROOT) not in sys.path:
    sys.path.insert(0, str(CONSENT_PROTOCOL_ROOT))

from scripts.one_harness_traces import read_json  # noqa: E402

OBJECTIVES = ("accuracy", "tokens", "latency")
DEFAULT_OBJECTIVES = ("accuracy", "tokens")
# +1: higher is better; -1: lower is better.
_DIRECTION = {"accuracy": 1, "tokens": -1, "latency": -1}


@dataclass(frozen=True)
class Candidate:
    label: str
    path: str
    split: str | None
    case_set_sha256: str | None
    harness_config_hash: str | None
    model: str | None
    accuracy: float | None
    tokens: float | None
    latency: float | None
    cases: int | None


def load_candidate(run_dir: Path) -> Candidate:
    run_dir = Path(run_dir)
    scores = read_json(run_dir / "scores.json")
    manifest_path = run_dir / "manifest.json"
    manifest = read_json(manifest_path) if manifest_path.exists() else {}
    case_set = manifest.get("case_set") or {}
    first_token = scores.get("first_token_ms") or {}
    return Candidate(
        label=str(scores.get("run_id") or manifest.get("run_id") or run_dir.name),
        path=str(run_dir),
        split=scores.get("split") or case_set.get("split"),
        case_set_sha256=scores.get("case_set_sha256") or case_set.get("sha256"),
        harness_config_hash=scores.get("harness_config_hash")
        or manifest.get("harness_config_hash"),
        model=scores.get("model") or manifest.get("model"),
        accuracy=_number(scores.get("accuracy")),
        tokens=_number(scores.get("mean_prompt_tokens")),
        latency=_number(first_token.get("p50")),
        cases=scores.get("cases"),
    )


def _number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _value(candidate: Candidate, objective: str) -> float | None:
    values = {
        "accuracy": candidate.accuracy,
        "tokens": candidate.tokens,
        "latency": candidate.latency,
    }
    return values[objective]


def dominates(a: Candidate, b: Candidate, objectives: Sequence[str]) -> bool:
    """A dominates B: no worse on every objective, strictly better on one."""
    strictly_better = False
    for objective in objectives:
        left, right = _value(a, objective), _value(b, objective)
        if left is None or right is None:
            return False
        signed_left = left * _DIRECTION[objective]
        signed_right = right * _DIRECTION[objective]
        if signed_left < signed_right:
            return False
        if signed_left > signed_right:
            strictly_better = True
    return strictly_better


@dataclass(frozen=True)
class ParetoRow:
    candidate: Candidate
    status: str  # frontier | dominated | unmeasured
    dominated_by: tuple[str, ...]
    unmeasured: tuple[str, ...]


def pareto(candidates: Sequence[Candidate], objectives: Sequence[str]) -> list[ParetoRow]:
    rows: list[ParetoRow] = []
    for candidate in candidates:
        unmeasured = tuple(name for name in objectives if _value(candidate, name) is None)
        dominated_by: tuple[str, ...] = ()
        if not unmeasured:
            dominated_by = tuple(
                other.label
                for other in candidates
                if other is not candidate and dominates(other, candidate, objectives)
            )
        if unmeasured:
            status = "unmeasured"
        elif dominated_by:
            status = "dominated"
        else:
            status = "frontier"
        rows.append(ParetoRow(candidate, status, dominated_by, unmeasured))
    return rows


def comparability_problems(candidates: Sequence[Candidate]) -> list[str]:
    problems = []
    splits = {candidate.split for candidate in candidates}
    if len(splits) > 1:
        problems.append(f"runs span splits {sorted(str(item) for item in splits)}")
    case_sets = {candidate.case_set_sha256 for candidate in candidates}
    if len(case_sets) > 1 or None in case_sets:
        problems.append("runs were scored on different or unrecorded case files")
    return problems


def _format(value: float | None, digits: int) -> str:
    return "-" if value is None else f"{value:.{digits}f}"


def render(rows: Sequence[ParetoRow], objectives: Sequence[str]) -> str:
    header = (
        f"{'run':44} {'accuracy':>8} {'tokens':>9} {'p50 ft ms':>9}  status (objectives: "
        f"{', '.join(objectives)})"
    )
    lines = [header, "-" * len(header)]
    for row in rows:
        status = row.status
        if row.dominated_by:
            status += " by " + ", ".join(row.dominated_by)
        if row.unmeasured:
            status += " (" + ", ".join(row.unmeasured) + " missing)"
        candidate = row.candidate
        lines.append(
            f"{candidate.label[:44]:44} "
            f"{_format(candidate.accuracy, 3):>8} "
            f"{_format(candidate.tokens, 1):>9} "
            f"{_format(candidate.latency, 1):>9}  {status}"
        )
    return "\n".join(lines)


def parse_objectives(raw: str) -> tuple[str, ...]:
    names = tuple(item.strip() for item in raw.split(",") if item.strip())
    unknown = [name for name in names if name not in OBJECTIVES]
    if unknown or not names:
        raise argparse.ArgumentTypeError(f"objectives must be drawn from {OBJECTIVES}")
    return names


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("runs", nargs="+", type=Path)
    parser.add_argument(
        "--objectives",
        type=parse_objectives,
        default=DEFAULT_OBJECTIVES,
        help="Comma list from accuracy,tokens,latency (default accuracy,tokens).",
    )
    parser.add_argument("--allow-mixed", action="store_true")
    parser.add_argument("--json", action="store_true")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    if len(args.runs) < 2:
        print("compare needs at least two run directories", file=sys.stderr)
        return 2
    candidates = [load_candidate(path) for path in args.runs]
    problems = comparability_problems(candidates)
    if problems and not args.allow_mixed:
        for problem in problems:
            print(f"not comparable: {problem}", file=sys.stderr)
        return 2
    rows = pareto(candidates, args.objectives)
    if args.json:
        payload = {"objectives": list(args.objectives), "runs": [asdict(row) for row in rows]}
        print(json.dumps(payload, indent=2))
    else:
        print(render(rows, args.objectives))
        for problem in problems:
            print(f"warning: {problem}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
