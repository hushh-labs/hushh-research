"""Synthetic evidence only. No browser, model or serving endpoint."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from uuid import UUID

import pytest

from hushh_mcp.one_adk import uat_replay_cases
from scripts import eval_one_first_tool as original
from scripts import score_one_uat_replay as replay

TAG = "uat-" + "a" * 40 + "-123-2"
CASES = original.load_cases()
DIGEST = uat_replay_cases.case_inputs_sha256()


@pytest.fixture
def rows():
    return [
        {
            "schema": "one.uat.first_tool.v1",
            "case_id": case.id,
            "attempt": attempt,
            "model": "gemini-4-hydrogen",
            "image_tag": TAG,
            "revision": "pod-001-a",
            "case_inputs_sha256": DIGEST,
            "roster_sha256": "1" * 64,
            "first_tool": None if case.expected[0] == "no_tool" else case.expected[0],
            "tools_executed": 0,
            "synthetic": True,
            "request_id": UUID(int=index * 2 + attempt, version=4).hex,
        }
        for index, case in enumerate(CASES)
        for attempt in (1, 2)
    ]


def run(rows):
    return replay.score(map(json.dumps, rows), TAG)


def test_standalone_offline_redacted_score_in_any_order(rows, tmp_path):
    path = tmp_path / "input.jsonl"
    path.write_text("\n".join(map(json.dumps, reversed(rows))), encoding="utf-8")
    output = subprocess.run(  # noqa: S603 - current interpreter and fixed repository script
        [
            sys.executable,
            "-B",
            str(Path(replay.__file__)),
            "--receipts",
            str(path),
            "--image-tag",
            TAG,
        ],
        check=True,
        cwd=tmp_path,
        text=True,
        capture_output=True,
        timeout=45,
    )
    assert output.stderr == ""
    result = json.loads(output.stdout)
    assert result["case_inputs_sha256"] == DIGEST
    assert result["receipts"] == 152 and result["overall"]["hits"] == 76
    assert result["gates"]["passed"] is True
    assert result["serving_execution_verified"] is False
    assert result["gates"]["min_family_rate"] == original.resolve_family_gates(result["families"])
    assert all(
        value not in output.stdout for value in (TAG, rows[0]["request_id"], CASES[0].prompt)
    )
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize("family", ["consent", "drive", "delegation"])
def test_one_bad_second_attempt_fails_strict_family(rows, family):
    index = next(
        i for i, c in enumerate(CASES) if c.family == family and "no_tool" not in c.expected
    )
    rows[2 * index + 1]["first_tool"] = None
    result = run(rows)
    assert result["overall"]["hits"] == 75
    assert result["families"][family]["misses"] == [CASES[index].id]
    assert result["gates"]["passed"] is False


def test_null_only_and_non_strict_family_floor(rows):
    index = next(i for i, c in enumerate(CASES) if c.expected == ("no_tool",))
    rows[2 * index]["first_tool"] = "get_current_time"
    assert run(rows)["overall"]["hits"] == 75
    rows[2 * index]["first_tool"] = None
    for i, case in enumerate(CASES):
        if case.family == "receipts":
            rows[2 * i]["first_tool"] = "calendar_events"
    result = run(rows)
    assert result["overall"]["rate"] >= 0.9
    assert result["families"]["receipts"]["rate"] < 0.8
    assert not result["gates"]["passed"]


@pytest.mark.parametrize(
    ("field", "bad"),
    [
        ("schema", "v2"),
        ("case_id", "unknown"),
        ("attempt", True),
        ("attempt", 1.0),
        ("attempt", 3),
        ("model", "other"),
        ("image_tag", TAG + "1"),
        ("revision", ""),
        ("revision", "pod-002-b"),
        ("roster_sha256", "g" * 64),
        ("roster_sha256", "2" * 64),
        ("case_inputs_sha256", "f" * 64),
        ("first_tool", False),
        ("first_tool", "no_tool"),
        ("first_tool", "run_app_action"),
        ("first_tool", "run_app_action:unknown"),
        ("first_tool", "invented_tool"),
        ("tools_executed", False),
        ("tools_executed", 1),
        ("synthetic", 1),
        ("synthetic", False),
        ("request_id", "bad"),
        ("extra", "private"),
    ],
)
def test_rejects_bad_or_mixed_fields(rows, field, bad):
    rows[-1][field] = bad
    with pytest.raises(replay.InvalidEvidence):
        run(rows)


def test_rosters_may_vary_between_cases_but_revision_must_be_global(rows):
    rows[0]["roster_sha256"] = rows[1]["roster_sha256"] = "3" * 64
    interleaved = rows[::2] + rows[1::2]
    assert run(interleaved)["gates"]["passed"]
    rows[1]["roster_sha256"] = "4" * 64
    with pytest.raises(replay.InvalidEvidence, match="mixed_case_roster"):
        run(interleaved)
    rows[1]["roster_sha256"] = rows[0]["roster_sha256"]
    rows[0]["revision"] = rows[1]["revision"] = "pod-002-b"
    with pytest.raises(replay.InvalidEvidence, match="mixed_batch"):
        run(interleaved)


def test_sentinel_always_misses_including_when_no_call_expected(rows, monkeypatch):
    monkeypatch.delattr(original, "roster_tool_names")
    monkeypatch.delattr(original, "gateway_action_ids")
    for row in rows:
        if row["attempt"] == 2:
            row["first_tool"] = "unknown_tool"
    result = run(rows)
    assert result["overall"]["hits"] == 0
    assert "unknown_tool" not in json.dumps(result)


def test_rejects_rehashed_unreviewed_cases(rows, monkeypatch):
    changed = list(reversed(CASES))
    monkeypatch.setattr(original, "load_cases", lambda: changed)
    digest = original._case_inputs_sha256(changed)
    for row in rows:
        row["case_inputs_sha256"] = digest
    with pytest.raises(replay.InvalidEvidence, match="invalid_fixture"):
        run(rows)


def test_rejects_unavailable_reviewed_fixture(rows, monkeypatch):
    monkeypatch.setattr(uat_replay_cases, "_FILE_SHA256", "0" * 64)
    with pytest.raises(replay.InvalidEvidence, match="invalid_fixture"):
        run(rows)


def test_completeness_and_duplicate_checks(rows):
    with pytest.raises(replay.InvalidEvidence, match="incomplete"):
        run(rows[:-1])
    with pytest.raises(replay.InvalidEvidence, match="duplicate"):
        run([*rows, rows[0]])
    rows[-1]["request_id"] = rows[0]["request_id"]
    with pytest.raises(replay.InvalidEvidence, match="duplicate"):
        run(rows)
    rows[-1]["request_id"] = "a" * 32
    rows[-1]["attempt"] = 1
    with pytest.raises(replay.InvalidEvidence, match="duplicate"):
        run(rows)
    del rows[0]["first_tool"]
    with pytest.raises(replay.InvalidEvidence, match="invalid_fields"):
        run(rows)


def test_duplicate_json_key_cannot_hide_a_tool_execution(rows):
    line = '{"tools_executed": 1,' + json.dumps(rows[0])[1:]
    with pytest.raises(replay.InvalidEvidence, match="duplicate_field"):
        replay.score([line], TAG)


def test_cli_rejects_bad_pin_arguments_and_private_errors(rows, tmp_path, capsys):
    path = tmp_path / "private-data"
    path.write_text("private-data", encoding="utf-8")
    args = ["--receipts", str(path), "--image-tag", TAG]
    for options in (
        args,
        args + ["--extra", "private-data"],
        args + ["--image-tag", TAG],
        args[:-1] + ["private-data"],
    ):
        assert replay.main(options) == 2
        captured = capsys.readouterr()
        assert captured.out == "" and "private-data" not in captured.err
        assert set(json.loads(captured.err)) == {"error"}
    rows[0]["first_tool"] = "private-data"
    path.write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
    assert replay.main(args) == 2
    assert "private-data" not in capsys.readouterr().err


def test_below_overall_threshold_returns_one(rows, tmp_path, capsys):
    for row in rows:
        row["first_tool"] = None
    path = tmp_path / "input.jsonl"
    path.write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
    assert replay.main(["--receipts", str(path), "--image-tag", TAG]) == 1
    result = json.loads(capsys.readouterr().out)
    assert any(reason.startswith("overall") for reason in result["gates"]["breaches"])
