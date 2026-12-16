"""Score a complete UAT receipt file locally. No request is sent or authenticated.

Run with --receipts FILE --image-tag TAG. JSON goes to stdout only.
Exit 0 for passing gates, 1 for missed gates, 2 for invalid evidence.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import socket
import sys
from collections.abc import Iterable, Sequence
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from typing import Any
from unittest.mock import patch

if __name__ == "__main__":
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


def _allowed_labels() -> set[str]:
    # A gateway name alone is not a graded action. Only null denotes no call.
    # As in the original offline context audit, isolate declaration imports from
    # operator configuration and refuse network access even during initialization.
    with (
        patch.dict(
            os.environ,
            {
                "TESTING": "1",
                "PYTHON_DOTENV_DISABLED": "1",
                "OTEL_SDK_DISABLED": "true",
                "APP_SIGNING_KEY": "x" * 32,
                "VAULT_DATA_KEY": "0" * 64,
            },
            clear=True,
        ),
        patch.object(socket.socket, "connect", side_effect=AssertionError("offline")),
        patch.object(socket, "getaddrinfo", side_effect=AssertionError("offline")),
        redirect_stdout(StringIO()),
        redirect_stderr(StringIO()),
    ):
        names = set(original.roster_tool_names()) - {original.RUN_APP_ACTION, original.NO_TOOL}
        return names | {f"{original.RUN_APP_ACTION}:{a}" for a in original.gateway_action_ids()}


def score(lines: Iterable[str], image_tag: str) -> dict[str, Any]:
    if not _TAG.fullmatch(image_tag):
        raise InvalidEvidence("invalid_image_pin")
    cases = original.load_cases()
    if len(cases) != 76:
        raise InvalidEvidence("invalid_fixture")
    digest = original._case_inputs_sha256(cases)
    ids = {case.id for case in cases}
    requests: set[str] = set()
    observations: dict[tuple[str, int], str | None] = {}
    identity = None
    for line in lines:
        row = _receipt(line)
        if row["image_tag"] != image_tag or row["case_inputs_sha256"] != digest:
            raise InvalidEvidence("pin_mismatch")
        pair = (row["case_id"], row["attempt"])
        if pair[0] not in ids:
            raise InvalidEvidence("unknown_case")
        if pair in observations or row["request_id"] in requests:
            raise InvalidEvidence("duplicate_receipt")
        current = (row["revision"], row["roster_sha256"])
        if identity is not None and identity != current:
            raise InvalidEvidence("mixed_batch")
        identity = current
        tool = row["first_tool"]
        if tool is not None and not isinstance(tool, str):
            raise InvalidEvidence("invalid_tool")
        observations[pair] = tool
        requests.add(row["request_id"])

    # Unique known pairs with two valid attempt numbers imply complete coverage.
    if len(observations) != 2 * len(cases):
        raise InvalidEvidence("incomplete_batch")
    labels = _allowed_labels()
    if any(tool is not None and tool not in labels for tool in observations.values()):
        raise InvalidEvidence("unknown_tool")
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
