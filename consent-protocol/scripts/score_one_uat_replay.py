"""Score a complete UAT receipt file locally. No request is sent or authenticated.

Run with --receipts FILE --image-tag TAG. JSON goes to stdout only.
Exit 0 for passing gates, 1 for missed gates, 2 for invalid evidence.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any

if __name__ == "__main__" and str(Path(__file__).resolve().parents[1]) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts import eval_one_first_tool as original  # noqa: E402

_FIELDS = frozenset(
    "schema case_id attempt model image_tag revision case_inputs_sha256 roster_sha256 "
    "first_tool tools_executed synthetic request_id".split()
)
_TAG = re.compile(r"uat-[0-9a-f]{40}-[1-9][0-9]*-[1-9][0-9]*")


class InvalidEvidence(ValueError):
    """Only fixed reason codes may cross the CLI boundary."""


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise InvalidEvidence("duplicate_field")
    return obj


def _receipt(line: str) -> dict[str, Any]:
    try:
        row = json.loads(line, object_pairs_hook=_unique_object)
    except (json.JSONDecodeError, RecursionError):
        raise InvalidEvidence("invalid_json") from None
    if not isinstance(row, dict) or row.keys() != _FIELDS:
        raise InvalidEvidence("invalid_fields")
    if (
        row["schema"] != "one.uat.first_tool.v1"
        or row["model"] != "gemini-4-hydrogen"
        or type(row["attempt"]) is not int
        or row["attempt"] not in (1, 2)
        or type(row["tools_executed"]) is not int
        or row["tools_executed"] != 0
        or row["synthetic"] is not True
        or not isinstance(row["case_id"], str)
        or not isinstance(row["revision"], str)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", row["revision"])
        or not isinstance(row["request_id"], str)
        or not re.fullmatch(r"[0-9a-f]{32}", row["request_id"])
        or not isinstance(row["roster_sha256"], str)
        or not re.fullmatch(r"[0-9a-f]{64}", row["roster_sha256"])
    ):
        raise InvalidEvidence("invalid_receipt")
    return row


def score(lines: Iterable[str], image_tag: str) -> dict[str, Any]:
    if not _TAG.fullmatch(image_tag):
        raise InvalidEvidence("invalid_image_pin")
    from hushh_mcp.one_adk import uat_replay_cases

    try:
        digest = uat_replay_cases.case_inputs_sha256()
        cases = original.load_cases()
    except (OSError, ValueError):
        raise InvalidEvidence("invalid_fixture") from None
    if len(cases) != 76 or original._case_inputs_sha256(cases) != digest:
        raise InvalidEvidence("invalid_fixture")
    # The Pod emits a fixed miss sentinel for calls outside the fixture vocabulary.
    # Only JSON null represents a response without a call.
    labels = {label for case in cases for label in case.expected} - {original.NO_TOOL}
    labels.add("unknown_tool")
    ids = {case.id for case in cases}
    requests: set[str] = set()
    observations: dict[tuple[str, int], str | None] = {}
    revision = None
    rosters: dict[str, str] = {}
    for line in lines:
        row = _receipt(line)
        if row["image_tag"] != image_tag or row["case_inputs_sha256"] != digest:
            raise InvalidEvidence("pin_mismatch")
        pair = (row["case_id"], row["attempt"])
        if pair[0] not in ids:
            raise InvalidEvidence("unknown_case")
        if pair in observations or row["request_id"] in requests:
            raise InvalidEvidence("duplicate_receipt")
        if revision is not None and revision != row["revision"]:
            raise InvalidEvidence("mixed_batch")
        revision = row["revision"]
        roster = row["roster_sha256"]
        if rosters.setdefault(pair[0], roster) != roster:
            raise InvalidEvidence("mixed_case_roster")
        tool = row["first_tool"]
        if tool is not None and (not isinstance(tool, str) or tool not in labels):
            raise InvalidEvidence("invalid_tool")
        observations[pair] = tool
        requests.add(row["request_id"])

    # Unique known pairs with two valid attempt numbers imply complete coverage.
    if len(observations) != 2 * len(cases):
        raise InvalidEvidence("incomplete_batch")
    results = [
        original.CaseResult(
            case.id,
            case.family,
            case.prompt,
            case.expected,
            got_by_rep=[observations[case.id, attempt] for attempt in (1, 2)],
        )
        for case in cases
    ]
    families = original.family_summary(results)
    floors = original.resolve_family_gates(families)
    hits = sum(result.hit for result in results)
    rate = original._rate(hits, len(results))
    breaches = original.evaluate_gates(
        families, rate, min_overall_rate=original.DEFAULT_MIN_OVERALL_RATE, family_gates=floors
    )
    # Never serialize raw receipts, model output, request IDs or the original reports.
    return {
        "schema": "one.uat.first_tool.score.v1",
        "measurement_scope": "offline_receipt_scoring",
        "serving_execution_verified": False,
        "case_inputs_sha256": digest,
        "receipts": len(observations),
        "overall": {"cases": len(results), "hits": hits, "rate": rate},
        "families": families,
        "gates": {
            "min_overall_rate": original.DEFAULT_MIN_OVERALL_RATE,
            "min_family_rate": floors,
            "breaches": breaches,
            "passed": not breaches,
        },
    }


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise InvalidEvidence("invalid_arguments")


def main(argv: Sequence[str] | None = None) -> int:
    parser = _Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--receipts", type=Path, required=True, action="append")
    parser.add_argument("--image-tag", required=True, action="append")
    try:
        args = parser.parse_args(argv)
        if len(args.receipts) != 1 or len(args.image_tag) != 1:
            raise InvalidEvidence("invalid_arguments")
        path = args.receipts[0]
        if not path.is_file():
            raise InvalidEvidence("invalid_file")
        with path.open(encoding="utf-8") as lines:
            result = score(lines, args.image_tag[0])
    except InvalidEvidence as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        return 2
    except Exception:  # noqa: BLE001 - paths, parser details and library errors may be private
        print('{"error":"verification_unavailable"}', file=sys.stderr)
        return 2
    print(json.dumps(result, sort_keys=True))
    return 0 if result["gates"]["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
