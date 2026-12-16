"""Resolve synthetic first-tool inputs only from the reviewed Pod fixture."""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from scripts.eval_one_first_tool_context import Case

_FIXTURE = Path(__file__).resolve().parents[2] / "scripts/eval_cases/one_first_tool.v1.json"
_FILE_SHA256 = "f1aea57f86476445ab345d49c7f331383a62cb1ac498561547766bd1af9f5e98"
_INPUTS_SHA256 = "d9402e5b9981bd72fbe828cb3084f586c0cf07020bfe4461472e9e9b9ed1c579"
_COUNT = 76
_UNAVAILABLE = "Reviewed replay cases unavailable"


def _inputs_digest(cases: list[Case]) -> str:
    # Match the evaluator's ordered probe inputs without importing its runner.
    inputs = []
    for case in cases:
        prefix = f"[App route context] Current screen: {case.screen}\n\n" if case.screen else ""
        inputs.append({**asdict(case), "probe_prompt": prefix + case.prompt})
    canonical = json.dumps(inputs, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _reviewed_cases() -> dict[str, Case]:
    try:
        from scripts.eval_one_first_tool_context import parse_case

        if _FIXTURE.resolve(strict=True) != _FIXTURE or not _FIXTURE.is_file():
            raise ValueError(_UNAVAILABLE)
        raw = _FIXTURE.read_bytes()
        if hashlib.sha256(raw).hexdigest() != _FILE_SHA256:
            raise ValueError(_UNAVAILABLE)
        payload = json.loads(raw)
        if (
            not isinstance(payload, dict)
            or payload.get("schema_version") != "one.first_tool_evals.v1"
        ):
            raise ValueError(_UNAVAILABLE)
        rows = payload.get("cases")
        if not isinstance(rows, list) or len(rows) != _COUNT:
            raise ValueError(_UNAVAILABLE)
        cases = [parse_case(row, index) for index, row in enumerate(rows)]
        index = {case.id: case for case in cases}
        if len(index) != _COUNT or _inputs_digest(cases) != _INPUTS_SHA256:
            raise ValueError(_UNAVAILABLE)
        return index
    except (ImportError, OSError, ValueError):
        raise ValueError(_UNAVAILABLE) from None


def get_case(case_id: str) -> Case:
    """Accept only an exact case ID. It never participates in path resolution."""
    if type(case_id) is not str or (case := _reviewed_cases().get(case_id)) is None:
        raise ValueError("Unknown replay case")
    return case


def case_inputs_sha256() -> str:
    """Attest the complete, ordered collection, including screen context."""
    _reviewed_cases()
    return _INPUTS_SHA256
