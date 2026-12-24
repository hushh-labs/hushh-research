"""Resolve synthetic first-tool inputs only from the reviewed Pod fixture."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from scripts.eval_one_first_tool_context import Case

_FIXTURE = Path(__file__).resolve().parents[2] / "scripts/eval_cases/one_first_tool.v1.json"
_FILE_SHA256 = "f1aea57f86476445ab345d49c7f331383a62cb1ac498561547766bd1af9f5e98"
_INPUTS_SHA256 = "d9402e5b9981bd72fbe828cb3084f586c0cf07020bfe4461472e9e9b9ed1c579"
_COUNT = 76
_UNAVAILABLE = "Reviewed replay cases unavailable"


def _reviewed_cases() -> dict[str, Case]:
    try:
        from scripts.eval_one_first_tool_context import (
            case_inputs_sha256 as _inputs_digest,
        )
        from scripts.eval_one_first_tool_context import (
            parse_case,
        )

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


def receipt_label(first: str | None) -> str | None:
    """Preserve a miss without emitting arbitrary names. Only null is a no-call."""
    if first is None:
        return None
    if first != "no_tool" and any(first in case.expected for case in _reviewed_cases().values()):
        return first
    return "unknown_tool"
