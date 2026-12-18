"""Offline guard for One harness eval traces, the held-out split and the Pareto comparator.

No model is called. Traces are written under pytest's tmp_path, never the default root.
"""

from __future__ import annotations

import json
import re
import stat
from pathlib import Path
from typing import Any

import pytest
from google.genai import types

from scripts import compare_harness_runs as compare
from scripts import eval_one_tool_surface as surface
from scripts import one_harness_traces as traces
from scripts.eval_one_first_tool import (
    first_tool_from_response,
    gateway_action_ids,
    roster_tool_names,
)

CASE_SET = traces.CaseSet(
    name="one_tool_surface.v1", path="x.json", sha256="a" * 64, split="tuning", cases=1
)
OAUTH = "ya29.a0AfB_byC" + "x" * 40
REFRESH = "1//0g" + "y" * 40
JWT = "eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiIxMjM0NSJ9." + "s" * 20


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def _open(tmp_path: Path, **overrides: object) -> traces.TraceRun:
    kwargs: dict[str, object] = {
        "model": "gemini-test",
        "harness_config": {"eval": "one_tool_surface", "instruction_sha256": "b" * 64},
        "case_set": CASE_SET,
        "account_kind": "synthetic",
        "eval_name": "one_tool_surface",
        "reps": 2,
        "sha": "c0ffee1234567890",
    }
    kwargs.update(overrides)
    return traces.open_run(tmp_path / "evals", **kwargs)  # type: ignore[arg-type]


def _observation(label: str | None = "gmail_search_mail") -> surface.Observation:
    declarations = [
        types.FunctionDeclaration(name="load_tools", description="Load a tool family."),
        types.FunctionDeclaration(name="gmail_search_mail", description="Search mail."),
    ]
    request = surface.request_record(
        "You are One.", "[turn] tz", "anything in my mail?", declarations
    )
    steps = [
        {
            "index": 0,
            "declared_tools": ["load_tools"],
            "latency_ms": {"first_token_ms": 410.0, "total_ms": 900.0},
            "usage": {"prompt_token_count": 1000, "cached_content_token_count": 800},
            "response_parts": [{"kind": "function_call", "name": "load_tools", "args": {}}],
            "tool_calls": [
                {
                    "name": "load_tools",
                    "args": {"families": ["gmail_read"]},
                    "executed": True,
                    "result": traces.capped_result({"loaded": ["gmail_read"], "token": OAUTH}),
                }
            ],
        },
        {
            "index": 1,
            "declared_tools": ["load_tools", "gmail_search_mail"],
            "latency_ms": {"first_token_ms": 300.0, "total_ms": 700.0},
            "usage": {"prompt_token_count": 1200, "cached_content_token_count": 1000},
            "tool_calls": [{"name": "gmail_search_mail", "args": {}, "executed": False}],
        },
    ]
    return surface.Observation(
        label=label,
        loaded=["gmail_read"],
        steps=2,
        prompt_tokens=1000,
        trace={"request": request, "steps": steps},
    )


CASE = surface.SurfaceCase(
    id="mail.brief_today",
    family="mail",
    prompt="anything in my mail?",
    expected=("gmail_search_mail",),
    expected_family="gmail_read",
    connected=("gmail",),
    in_use=(),
)


# ---------------------------------------------------------------------------
# Manifest and trace schema
# ---------------------------------------------------------------------------


def test_manifest_records_identity_and_is_private(tmp_path):
    run = _open(tmp_path)
    manifest = json.loads((run.path / "manifest.json").read_text())
    assert run.path.parent == (tmp_path / "evals" / "runs").resolve()
    for key in (
        "run_id",
        "git_sha",
        "model",
        "harness_config_hash",
        "case_set",
        "created_at_utc",
        "account_kind",
        "schema_version",
    ):
        assert manifest[key], key
    assert manifest["harness_config_hash"] == traces.canonical_hash(manifest["harness_config"])
    assert manifest["case_set"] == {
        "name": "one_tool_surface.v1",
        "path": "x.json",
        "sha256": "a" * 64,
        "split": "tuning",
        "cases": 1,
    }
    assert manifest["created_at_utc"].endswith("+00:00")
    assert manifest["account_kind"] == "synthetic"
    assert _mode(run.path) == 0o700
    assert _mode(run.path / "manifest.json") == 0o600


def test_founder_run_is_marked_and_private(tmp_path):
    run = _open(tmp_path, account_kind="founder")
    manifest = json.loads((run.path / "manifest.json").read_text())
    assert manifest["account_kind"] == "founder"
    assert manifest["retention"] == "local_only"
    assert _mode(run.path) == 0o700
    assert _mode(tmp_path / "evals") == 0o700


def test_heldout_runs_are_kept_apart_from_tuning_runs(tmp_path):
    heldout = traces.CaseSet(name="h", path="h.json", sha256="d" * 64, split="heldout", cases=40)
    run = _open(tmp_path, case_set=heldout)
    assert run.path.parent == (tmp_path / "evals" / "heldout" / "runs").resolve()


def test_case_trace_carries_request_steps_tools_latency_usage_and_verdict(tmp_path):
    run = _open(tmp_path)
    path = run.write_case(CASE.id, 0, surface.trace_record(CASE, {"after": _observation()}))
    record = json.loads(path.read_text())
    assert path == run.path / "cases" / "mail.brief_today" / "0.json"
    assert _mode(path) == 0o600
    assert record["schema_version"] == traces.TRACE_SCHEMA_VERSION
    assert (record["run_id"], record["case_id"], record["rep"]) == (run.run_id, CASE.id, 0)
    arm = record["arms"]["after"]
    request = arm["request"]
    assert request["system_instruction"]["sha256"] == traces.sha256_text("You are One.")
    assert request["system_instruction"]["text"] == "You are One."
    assert request["declared_tools"] == ["load_tools", "gmail_search_mail"]
    assert request["token_estimate"]["total"] > 0
    assert [step["index"] for step in arm["steps"]] == [0, 1]
    executed = arm["steps"][0]["tool_calls"][0]
    assert executed["args"] == {"families": ["gmail_read"]}
    assert executed["result"]["truncated"] is False
    assert executed["result"]["value"]["loaded"] == ["gmail_read"]
    assert arm["latency_ms"] == {"first_token": 410.0, "total": 1600.0}
    assert arm["usage_total"] == {
        "prompt_token_count": 2200,
        "cached_content_token_count": 1800,
    }
    assert arm["verdict"] == {
        "label": "gmail_search_mail",
        "expected": ["gmail_search_mail"],
        "hit": True,
    }
    assert record["error"] is None


def test_case_traces_are_written_once(tmp_path):
    run = _open(tmp_path)
    run.write_case(CASE.id, 0, {"arms": {}})
    with pytest.raises(FileExistsError):
        run.write_case(CASE.id, 0, {"arms": {}})


def test_case_ids_cannot_escape_the_run_directory(tmp_path):
    run = _open(tmp_path)
    path = run.write_case("../../etc/passwd", 0, {"arms": {}})
    assert path.resolve().is_relative_to(run.path)


def test_trace_root_refuses_repositories_and_synced_folders(tmp_path):
    with pytest.raises(traces.TraceLocationError):
        traces.check_trace_root(surface.CONSENT_PROTOCOL_ROOT / "artifacts" / "traces", "synthetic")
    synced = tmp_path / "Library" / "CloudStorage" / "GoogleDrive-x" / "evals"
    with pytest.raises(traces.TraceLocationError):
        traces.check_trace_root(synced, "founder")
    assert traces.check_trace_root(tmp_path / "evals", "founder") == (tmp_path / "evals").resolve()
    with pytest.raises(ValueError):
        traces.check_trace_root(tmp_path, "owner")  # type: ignore[arg-type]


def test_default_trace_root_is_outside_the_repository():
    assert not traces.DEFAULT_TRACE_ROOT.resolve().is_relative_to(
        surface.CONSENT_PROTOCOL_ROOT.parent
    )


def test_scores_file_names_run_split_and_case_set(tmp_path):
    run = _open(tmp_path)
    scores = traces.compute_scores(
        [traces.RepOutcome(CASE.id, 0, True, (1000, 1200), (800, 1000), 410.0, 1600.0)],
        cases_selected=1,
    )
    path = run.write_scores(scores)
    written = json.loads(path.read_text())
    assert written["run_id"] == run.run_id
    assert written["split"] == "tuning"
    assert written["case_set_sha256"] == "a" * 64
    assert written["accuracy"] == 1.0
    assert written["mean_prompt_tokens"] == 2200.0
    assert written["first_token_ms"]["p50"] == 410.0
    assert _mode(path) == 0o600


# ---------------------------------------------------------------------------
# Redaction
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "secret",
    [
        OAUTH,
        REFRESH,
        JWT,
        "Bearer abcdefghijklmnop0123",
        "AIza" + "B" * 35,
        "sk-ant-" + "c" * 30,
        "sk_live_" + "d" * 24,
        "ghp_" + "e" * 36,
        "xoxb-" + "1" * 20,
        "AKIA" + "F" * 16,
        "access-sandbox-" + "0" * 32,
        "-----BEGIN PRIVATE KEY-----\nMIIEv\n-----END PRIVATE KEY-----",
    ],
)
def test_token_shapes_are_redacted_inside_text(secret):
    text = f"tool said: {secret} done"
    assert secret not in traces.redact_text(text)
    assert "REDACTED" in traces.redact_text(text)


def test_credential_fields_and_query_tokens_are_redacted_but_counters_kept():
    value = {
        "access_token": "opaque-value",
        "Authorization": "opaque-value",
        "client_secret": "opaque-value",
        "password": "opaque-value",
        "headers": {"cookie": "sid=1"},
        "url": "https://example.invalid/cb?code=abc123&state=ok",
        "usage": {"prompt_token_count": 12, "cached_content_token_count": 3},
        "oauth_connected": True,
        "items": [{"refresh_token": "opaque-value"}],
    }
    redacted = traces.redact(value)
    assert "opaque-value" not in json.dumps(redacted)
    assert redacted["headers"]["cookie"] == traces.REDACTED
    assert "abc123" not in redacted["url"]
    assert "state=ok" in redacted["url"]
    assert redacted["usage"] == {"prompt_token_count": 12, "cached_content_token_count": 3}
    assert redacted["oauth_connected"] is True


def test_results_are_capped_after_redaction():
    capped = traces.capped_result({"body": "x" * 100 + OAUTH}, cap_bytes=64)
    assert capped["truncated"] is True
    assert capped["bytes"] > 64
    assert len(capped["text"].encode()) <= 64
    small = traces.capped_result({"body": OAUTH}, cap_bytes=1024)
    assert small["truncated"] is False
    assert OAUTH not in json.dumps(small)


def test_written_traces_never_contain_tokens(tmp_path):
    run = _open(tmp_path, harness_config={"note": f"key {OAUTH}"})
    observation = _observation()
    assert observation.trace is not None
    observation.trace["steps"][0]["response_parts"].append({"kind": "text", "text": JWT})
    run.write_case(CASE.id, 0, surface.trace_record(CASE, {"after": observation}))
    for path in run.path.rglob("*.json"):
        text = path.read_text()
        assert OAUTH not in text
        assert JWT not in text


# ---------------------------------------------------------------------------
# Held-out split
# ---------------------------------------------------------------------------


def test_tuning_split_refuses_the_heldout_file_by_path_and_by_header(tmp_path):
    with pytest.raises(traces.HeldOutAccessError):
        surface.load_cases(surface.HELDOUT_CASES_PATH, "tuning")
    copy = tmp_path / "innocent_name.json"
    copy.write_bytes(surface.HELDOUT_CASES_PATH.read_bytes())
    with pytest.raises(traces.HeldOutAccessError):
        surface.load_cases(copy, "tuning")


def test_heldout_split_refuses_the_tuning_file():
    with pytest.raises(ValueError):
        surface.load_cases(surface.DEFAULT_CASES_PATH, "heldout")


def test_cli_split_selects_the_file_and_defaults_to_tuning():
    assert surface.parse_args([]).split == "tuning"
    assert len(surface.load_cases(None, "tuning")) == 30
    assert len(surface.load_cases(None, "heldout")) == 40


@pytest.fixture(scope="module")
def heldout() -> dict[str, Any]:
    return traces.read_json(surface.HELDOUT_CASES_PATH)


def test_heldout_file_is_marked_release_gate_only(heldout):
    assert heldout["split"] == "heldout"
    assert heldout["release_gate_only"] is True
    assert "RELEASE GATE ONLY" in str(heldout["notice"])


def test_heldout_covers_every_family_and_never_repeats_a_tuning_prompt(heldout):
    cases = surface.load_cases(None, "heldout")
    families = {case.family for case in cases}
    required = {
        "mail",
        "calendar",
        "location",
        "files",
        "consent",
        "finance",
        "memory",
        "navigation",
        "chat_only",
    }
    assert required <= families
    tuning = {case.prompt.strip().lower() for case in surface.load_cases(None, "tuning")}
    assert not tuning & {case.prompt.strip().lower() for case in cases}
    assert all(case.expected for case in cases)
    assert all(raw.get("source") for raw in heldout["cases"])


EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.\w+")
PHONE = re.compile(r"\+?\d[\d\s().-]{6,}\d")
# Product and public names allowed with a capital letter; anything else may be a person.
ALLOWED_CAPITALIZED = {
    *("I", "Gmail", "Google", "Drive", "Connect", "IBM", "Apple", "Pay", "Buddy"),
    *("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"),
}


def test_heldout_prompts_carry_no_personal_details(heldout):
    for raw in heldout["cases"]:
        prompt = raw["prompt"]
        assert not EMAIL.search(prompt), raw["id"]
        assert not PHONE.search(prompt), raw["id"]
        words = re.findall(r"[A-Za-z][A-Za-z']*", prompt)
        named = {word for word in words[1:] if word[0].isupper()} - ALLOWED_CAPITALIZED
        assert not named, (raw["id"], named)


def test_heldout_expected_tools_exist_under_current_names():
    from hushh_mcp.one_adk.tool_scoping import CORE_TOOLS, TOOL_FAMILIES

    known = set(roster_tool_names()) | set(CORE_TOOLS) | {surface.NO_TOOL}
    for _summary, names in TOOL_FAMILIES.values():
        known |= set(names)
    action_ids = gateway_action_ids()
    for case in surface.load_cases(None, "heldout"):
        for label in case.expected:
            name, _, action = label.partition(":")
            assert name in known, (case.id, label)
            if name == surface.RUN_APP_ACTION:
                assert action in action_ids, (case.id, label)


# ---------------------------------------------------------------------------
# Scores, streaming and the Pareto comparator
# ---------------------------------------------------------------------------


def test_scores_count_errors_as_misses_and_sum_tokens_per_turn():
    outcomes = [
        traces.RepOutcome("a", 0, True, (100, 50), (80,), 100.0, 300.0),
        traces.RepOutcome("a", 1, True, (110,), (90,), 200.0, 250.0),
        traces.RepOutcome("b", 0, False, (90,), (), 300.0, 400.0),
        traces.RepOutcome("c", 0, None, error="TimeoutError"),
    ]
    scores = traces.compute_scores(outcomes, cases_selected=4)
    assert scores["accuracy"] == 0.25
    assert scores["case_hits"] == 1
    assert scores["rep_accuracy"] == 0.5
    assert scores["unmeasured_or_errored_cases"] == ["c"]
    assert scores["mean_prompt_tokens"] == round((150 + 110 + 90) / 3, 1)
    assert scores["mean_first_call_prompt_tokens"] == 100.0
    assert scores["first_token_ms"] == {"p50": 200.0, "p90": 280.0, "n": 3}


def test_percentile_is_linear_and_empty_is_unmeasured():
    assert traces.percentile([], 50) is None
    assert traces.percentile([10.0], 90) == 10.0
    assert traces.percentile([1.0, 2.0, 3.0, 4.0], 50) == 2.5


def test_streamed_chunks_fold_into_one_gradeable_response():
    ticks = iter([0.0, 0.25, 0.5])
    chunks = [
        types.GenerateContentResponse(candidates=[types.Candidate(content=None)]),
        types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(role="model", parts=[types.Part(text="Checking. ")])
                )
            ]
        ),
        types.GenerateContentResponse(
            candidates=[
                types.Candidate(
                    content=types.Content(
                        role="model",
                        parts=[
                            types.Part(
                                function_call=types.FunctionCall(
                                    name="gmail_search_mail", args={"query": "today"}
                                )
                            )
                        ],
                    ),
                    finish_reason=types.FinishReason.STOP,
                )
            ],
            usage_metadata=types.GenerateContentResponseUsageMetadata(
                prompt_token_count=900, cached_content_token_count=700
            ),
        ),
    ]
    response, first = surface.aggregate_stream(iter(chunks), types, clock=lambda: next(ticks))
    assert first == 0.25
    assert first_tool_from_response(response) == "gmail_search_mail"
    assert surface.usage_record(response)["cached_content_token_count"] == 700
    assert [part["kind"] for part in surface.response_parts(response)] == [
        "text",
        "function_call",
    ]


def _run_dir(
    root: Path,
    name: str,
    accuracy: float | None,
    tokens: float | None,
    p50: float | None,
    *,
    split: str = "tuning",
    case_sha: str = "a" * 64,
) -> Path:
    path = root / name
    path.mkdir()
    scores = {
        "run_id": name,
        "split": split,
        "case_set_sha256": case_sha,
        "accuracy": accuracy,
        "mean_prompt_tokens": tokens,
        "first_token_ms": {"p50": p50},
    }
    (path / "scores.json").write_text(json.dumps(scores))
    return path


def test_pareto_marks_dominated_frontier_and_unmeasured(tmp_path):
    runs = [
        _run_dir(tmp_path, "base", 0.80, 30000, 900),
        _run_dir(tmp_path, "lean", 0.80, 12000, 1200),
        _run_dir(tmp_path, "sharp", 0.90, 31000, 800),
        _run_dir(tmp_path, "worse", 0.70, 32000, 700),
        _run_dir(tmp_path, "blind", 0.95, None, 500),
    ]
    candidates = [compare.load_candidate(path) for path in runs]
    rows = {row.candidate.label: row for row in compare.pareto(candidates, ("accuracy", "tokens"))}
    assert rows["base"].status == "dominated" and rows["base"].dominated_by == ("lean",)
    assert rows["lean"].status == "frontier"
    assert rows["sharp"].status == "frontier"
    assert rows["worse"].status == "dominated"
    assert set(rows["worse"].dominated_by) == {"base", "lean", "sharp"}
    assert rows["blind"].status == "unmeasured"
    with_latency = compare.pareto(candidates, ("accuracy", "tokens", "latency"))
    assert {row.candidate.label: row.status for row in with_latency}["worse"] == "frontier"


def test_equal_candidates_do_not_dominate_each_other(tmp_path):
    a = compare.load_candidate(_run_dir(tmp_path, "a", 0.8, 100, 1))
    b = compare.load_candidate(_run_dir(tmp_path, "b", 0.8, 100, 1))
    assert not compare.dominates(a, b, ("accuracy", "tokens"))
    assert {row.status for row in compare.pareto([a, b], ("accuracy", "tokens"))} == {"frontier"}


def test_comparator_cli_prints_table_and_refuses_mixed_splits(tmp_path, capsys):
    a = _run_dir(tmp_path, "a", 0.9, 1000, 400)
    b = _run_dir(tmp_path, "b", 0.8, 2000, 500)
    assert compare.main([str(a), str(b)]) == 0
    out = capsys.readouterr().out
    assert "accuracy" in out and "p50 ft ms" in out
    assert "dominated by a" in out
    c = _run_dir(tmp_path, "c", 0.9, 900, 300, split="heldout", case_sha="f" * 64)
    assert compare.main([str(a), str(c)]) == 2
    capsys.readouterr()
    assert compare.main([str(a), str(c), "--allow-mixed", "--json"]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["objectives"] == ["accuracy", "tokens"]
    assert {row["candidate"]["label"]: row["status"] for row in payload["runs"]} == {
        "a": "dominated",
        "c": "frontier",
    }
    assert compare.main([str(a)]) == 2
