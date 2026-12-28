"""Check positive queue removal evidence and both dispatch boundaries."""

import json
import subprocess
from pathlib import Path
from unittest.mock import Mock

import pytest

import gha_workflow as gha
import stale_queue_group as guard

JOBS = gha.load_yaml(Path(__file__).resolve().parents[2] / ".github/workflows/ci.yml")["jobs"]
BASE, HEAD, NEW = (c * 40 for c in "abc")


@pytest.mark.parametrize(
    "case,stop",
    [
        ("removed", True), ("replaced", True), ("uat", True), ("live", False),
        ("main", False), ("pull_request", False), ("owner", False), ("release", False),
        ("recovery", False), ("wrong ref", False), ("wrong head", False),
        ("wrong repo", False), ("wrong destination", False), ("missing event", False),
        ("moving base", False), ("landed", False), ("empty", False), ("malformed", False),
        ("duplicate", False), ("foreign", False), ("error", False), ("timeout", False),
        ("warning", False), ("missing base", False), ("shadow", False),
    ],
)
def test_queue_advertisement(case, stop, tmp_path, monkeypatch):
    branch = case if case in ("uat", "main") else "dev"
    base = f"refs/heads/{branch}"
    ref = f"refs/heads/gh-readonly-queue/{branch}/pr-9-{BASE}"
    event_name = "pull_request" if case == "pull_request" else "merge_group"
    mode = "shadow" if case == "shadow" else "cloudbuild"
    group = dict(base_ref=base, base_sha=BASE, head_ref=ref, head_sha=HEAD)
    if case == "wrong destination":
        group["base_ref"] = "refs/heads/uat"
    event = dict(action="checks_requested", repository={"full_name": guard.REPOSITORY},
                 merge_group=group)
    path = tmp_path / "event.json"
    if case != "missing event":
        path.write_text(json.dumps(event))
    for key, value in dict(
        GITHUB_EVENT_PATH=str(path), GITHUB_EVENT_NAME=event_name, CI_COMPUTE_MODE=mode,
        GITHUB_REF=ref + ("x" if case == "wrong ref" else ""),
        GITHUB_SHA=NEW if case == "wrong head" else HEAD,
        GITHUB_REPOSITORY="elsewhere" if case == "wrong repo" else guard.REPOSITORY,
    ).items():
        monkeypatch.setenv(key, value)

    ctx = {
        "github": {"event_name": event_name, "event": event, "token": "fixture"},
        "inputs": {"uat_candidate_sha": HEAD if case == "release" else "",
                   "production_recovery_sha": HEAD if case == "recovery" else ""},
        "needs": {"preflight-gate": {"outputs": {"compute": mode, "owner_route": str(case == "owner").lower()}}},
    }
    jobs = [job for name, job in JOBS.items() if name.startswith("protocol-")]
    assert len(jobs) == 11
    step = jobs[0]["steps"][1]
    assert all(job["steps"][1] == step for job in jobs)
    assert step["run"] == "python3 scripts/ci/stale_queue_group.py"
    assert not step.get("continue-on-error")
    enabled = gha.evaluate(step["if"], ctx)
    submit = next(s for s in JOBS["cloudbuild-lanes"]["steps"] if s.get("id") == "lanes")
    token = gha.render(submit["env"]["GH_TOKEN"], ctx)
    assert bool(token) == (enabled and case not in ("main", "shadow"))
    assert enabled == (case not in ("owner", "pull_request", "release", "recovery"))

    control = f"{BASE}\t{base}\n"
    reply = {
        "live": control + f"{HEAD}\t{ref}\n",
        "replaced": control + f"{NEW}\t{ref}\n",
        "moving base": f"{NEW}\t{base}\n",
        "landed": f"{HEAD}\t{base}\n",
        "empty": "",
        "malformed": control + f"invalid\t{ref}\n",
        "duplicate": control * 2,
        "foreign": control + f"{NEW}\t{ref}-other\n",
        "missing base": f"{NEW}\t{ref}\n",
    }.get(case, control)
    lookup = Mock(return_value=subprocess.CompletedProcess(
        [], 1 if case == "error" else 0, reply, "warning" if case == "warning" else ""
    ))
    if case == "timeout":
        lookup.side_effect = subprocess.TimeoutExpired("git", 5)
    monkeypatch.setattr(guard.subprocess, "run", lookup)
    for coordinator in (False, True):
        monkeypatch.setenv("GH_TOKEN", token if coordinator else "")
        if not coordinator and not enabled:
            continue
        # In shadow mode only the native GitHub lanes are authoritative.
        if stop or (case == "shadow" and not coordinator):
            with pytest.raises(SystemExit) as error:
                guard.check(coordinator=coordinator)
            assert error.value.code
            assert lookup.call_args.args[0][-2:] == [base, ref]
        else:
            guard.check(coordinator=coordinator)
    if not enabled or case == "main":
        lookup.assert_not_called()
