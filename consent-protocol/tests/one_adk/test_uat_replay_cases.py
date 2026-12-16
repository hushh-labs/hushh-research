"""Provider-free parity and rejection tests for the fixed UAT replay inputs."""

import hashlib
import json
import runpy
import sys
from pathlib import Path

import pytest

from hushh_mcp.one_adk import uat_replay_cases as replay


def test_matches_original_evaluator_for_every_case_and_full_digest():
    from scripts import eval_one_first_tool as evaluator

    cases = evaluator.load_cases()
    assert len(cases) == len({case.id for case in cases}) == 76
    assert [replay.get_case(case.id) for case in cases] == cases
    assert replay.case_inputs_sha256() == evaluator._case_inputs_sha256(cases)
    assert replay._FIXTURE == evaluator.DEFAULT_CASES_PATH
    assert hashlib.sha256(replay._FIXTURE.read_bytes()).hexdigest() == replay._FILE_SHA256


def test_lookup_without_runner_or_working_directory_dependency(monkeypatch):
    monkeypatch.setitem(sys.modules, "scripts.eval_one_first_tool", None)
    monkeypatch.chdir(Path(__file__).parent)
    before = Path.cwd()
    module = runpy.run_path(replay.__file__)
    assert module["get_case"]("calendar.schedule_exact").id == "calendar.schedule_exact"
    assert module["case_inputs_sha256"]() == replay._INPUTS_SHA256
    assert Path.cwd() == before


@pytest.mark.parametrize(
    "case_id",
    [
        None,
        1,
        True,
        [],
        {},
        "",
        "unknown",
        " calendar.schedule_exact",
        "../cases.json",
        "/etc/hosts",
    ],
)
def test_rejects_anything_except_exact_ids(case_id):
    with pytest.raises(ValueError, match="^Unknown replay case$"):
        replay.get_case(case_id)


def test_unavailable_parser_fails_closed(monkeypatch):
    monkeypatch.setitem(sys.modules, "scripts.eval_one_first_tool_context", None)
    with pytest.raises(ValueError, match="^Reviewed replay cases unavailable$"):
        replay.get_case("calendar.schedule_exact")
    with pytest.raises(ValueError, match="^Reviewed replay cases unavailable$"):
        replay.case_inputs_sha256()


def test_no_path_or_prompt_override():
    with pytest.raises(TypeError):
        replay.get_case("calendar.schedule_exact", prompt="override")
    with pytest.raises(TypeError):
        replay.case_inputs_sha256(path="override")


@pytest.mark.parametrize(
    "fault",
    ["missing", "redirect", "bytes", "schema", "count", "duplicate", "order", "screen", "context"],
)
def test_both_entry_points_refuse_unavailable_or_changed_fixture(monkeypatch, fault):
    raw = replay._FIXTURE.read_bytes()
    if fault == "missing":

        def unavailable(_path):
            raise FileNotFoundError("private path")

        monkeypatch.setattr(Path, "read_bytes", unavailable)
    elif fault == "redirect":
        monkeypatch.setattr(Path, "resolve", lambda self, **kwargs: self.parent / "other.json")
    elif fault == "bytes":
        monkeypatch.setattr(Path, "read_bytes", lambda self: raw + b"\n")
    else:
        payload = json.loads(raw)
        rows = payload["cases"]
        if fault == "schema":
            payload["schema_version"] = "unknown"
        elif fault == "count":
            rows.pop()
        elif fault == "duplicate":
            rows[1]["id"] = rows[0]["id"]
            monkeypatch.setattr(
                "scripts.eval_one_first_tool_context.case_inputs_sha256",
                lambda cases: replay._INPUTS_SHA256,
            )
        elif fault == "order":
            rows.reverse()
        elif fault == "screen":
            rows[0]["screen"] = "different"
        else:
            rows[0]["runtime_context"] = "unsupported"
        # Exercise independent schema, uniqueness and normalized-input checks
        # even if the raw file pin alone were updated.
        changed = json.dumps(payload).encode()
        monkeypatch.setattr(replay, "_FILE_SHA256", hashlib.sha256(changed).hexdigest())
        monkeypatch.setattr(Path, "read_bytes", lambda self: changed)
    with pytest.raises(ValueError, match="^Reviewed replay cases unavailable$"):
        replay.get_case("consent.pending_approval")
    with pytest.raises(ValueError, match="^Reviewed replay cases unavailable$"):
        replay.case_inputs_sha256()
