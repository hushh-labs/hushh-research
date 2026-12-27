"""Behavioral checks for the opt-in Main dispatcher and its read-only landing signal."""

import json
from pathlib import Path
from unittest.mock import Mock, call

import pytest
import yaml

import auto_deploy_rings as rings

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github/workflows"
TIP, MAIN, BASE = "a" * 40, "b" * 40, "c" * 40


def workflow(name):
    data = yaml.safe_load((WORKFLOWS / f"{name}.yml").read_text())
    return data, data.get("on", data.get(True))


def test_signal_controller_and_manual_boundaries():
    marker, triggers = workflow("ring-landing")
    assert triggers == {"push": {"branches": ["dev", "uat"],
                                 "paths-ignore": ["docs/**", "**/*.md", "**/*.mdx", ".agents/**"]}}
    assert not marker["permissions"]
    assert marker["jobs"]["signal"]["steps"] == [{"run": 'echo "Protected ring tip changed"'}]
    controller, triggers = workflow("auto-deploy-rings")
    assert triggers == {"workflow_run": {"workflows": [marker["name"]], "types": ["completed"],
                                          "branches": ["dev", "uat"]}}
    assert controller["permissions"] == {"contents": "read"}
    job = controller["jobs"]["dispatch"]
    assert job["concurrency"] == {"group": "deploy-${{ github.event.workflow_run.head_branch }}-auto",
                                  "cancel-in-progress": False}
    assert job["environment"]["name"] == "auto-deploy-${{ github.event.workflow_run.head_branch }}"
    assert "refs/heads/main" in job["if"] and "github.ref_protected" in job["if"]
    for name in ("AUTO_DEPLOY_DEV", "AUTO_DEPLOY_UAT"):
        for gate in (job, marker["jobs"]["signal"]):
            assert f"vars.{name} == 'true'" in gate["if"]
    checkout, relay = job["steps"]
    assert checkout["with"]["ref"] == "${{ github.sha }}" and not checkout["with"]["persist-credentials"]
    assert relay["run"] == "python3 -I scripts/ci/auto_deploy_rings.py"
    assert relay["env"] == {"GH_TOKEN": "${{ secrets.RING_DISPATCH_TOKEN }}"}
    for name in ("deploy-production", "ship-ios-testflight", "release-ios-appstore",
                 "ship-android-playstore-v1", "deploy-dev", "deploy-uat"):
        caller, triggers = workflow(name)
        assert set(triggers) == {"workflow_dispatch"}
        if name in ("deploy-dev", "deploy-uat"):
            assert caller["jobs"]["release"]["uses"].endswith(f"{name}-implementation.yml@main")
            assert caller["jobs"]["release-control-center"]["uses"].endswith("release-control-center-sync.yml")
    impl = workflow("deploy-uat-implementation")[0]["jobs"]["inspect-prerequisites"]
    assert impl["needs"] == "deployment-security"
    assert impl["steps"][-1]["with"]["name"] == "uat-inspection-${{ github.run_id }}-${{ github.run_attempt }}"


def signal():
    event = {"workflow_run": {"id": 20, "head_branch": "dev", "head_sha": TIP, "event": "push",
             "run_attempt": 1, "conclusion": "success", "repository": {"full_name": rings.REPO},
             "head_repository": {"full_name": rings.REPO}, "path": ".github/workflows/ring-landing.yml"}}
    env = dict(GITHUB_REPOSITORY=rings.REPO, GITHUB_EVENT_NAME="workflow_run", GITHUB_SHA=MAIN,
               GH_TOKEN="fixture", GITHUB_REF="refs/heads/main", GITHUB_RUN_ATTEMPT="1",
               GITHUB_WORKFLOW_REF=f"{rings.REPO}/.github/workflows/auto-deploy-rings.yml@refs/heads/main")
    return event, env


@pytest.mark.parametrize("field,value", [
    ("event", "pull_request"), ("head_repository", {"full_name": "fork/repo"}),
    ("path", ".github/workflows/other.yml"), ("head_branch", "production"),
    ("run_attempt", 2), ("head_sha", "uat"), ("conclusion", "cancelled"),
])
def test_wrong_origin_never_reaches_dispatch(monkeypatch, field, value):
    event, env = signal()
    event["workflow_run"][field] = value
    monkeypatch.setattr(rings, "read", Mock(side_effect=AssertionError))
    with pytest.raises(RuntimeError):
        rings.source(event, env)


def test_skipped_signal_and_controller_rerun_are_refused(monkeypatch):
    event, env = signal()
    job = {"name": "signal", "conclusion": "skipped"}
    monkeypatch.setattr(rings, "read", lambda path: {"total_count": 1, "jobs": [job]})
    with pytest.raises(RuntimeError):
        rings.source(event, env)
    job["conclusion"] = "success"
    assert rings.source(event, env) == ("dev", TIP)
    with pytest.raises(RuntimeError):
        rings.source(event, {**env, "GITHUB_RUN_ATTEMPT": "2"})


@pytest.fixture
def relay(monkeypatch):
    api = Mock()
    api.dispatch.return_value = 51
    for name in ("dispatch", "inspect_uat", "wait", "current"):
        monkeypatch.setattr(rings, name, getattr(api, name))
    return api


def report(reason="qualified_current_ci", **updates):
    return {"reason_code": reason, "ready": reason == "qualified_current_ci", "base_sha": BASE,
            "ci_run_id": 51, "ci_run_attempt": 1, **updates}


def test_dev_uses_shared_main_caller_only(relay):
    rings.release("dev", TIP, MAIN)
    relay.dispatch.assert_called_once_with("dev", TIP, MAIN, {
        "target": "shared-dev", "scope": "auto", "operation": "deploy", "ref": "dev", "sha": TIP})
    relay.inspect_uat.assert_not_called()


@pytest.mark.parametrize("reason", ["qualification_missing", "qualification_base_changed",
                                     "qualification_base_unpublished", "qualification_in_flight",
                                     "qualified_current_ci"])
def test_uat_qualifies_once_then_uses_verified_pins(relay, reason):
    relay.inspect_uat.side_effect = [report(reason), report()]
    rings.release("uat", TIP, MAIN)
    expected = [call("uat", TIP, MAIN, dict(operation="deploy", target="shared-uat", scope="auto",
                sha=TIP, ci_run_id="51", ci_run_attempt="1", ci_base_sha=BASE, source_branch="uat"))]
    if reason == "qualification_in_flight":
        relay.wait.assert_called_once_with(51, "ci.yml", "uat", TIP, 1)
    elif reason != "qualified_current_ci":
        expected.insert(0, call("uat", TIP, MAIN, {"scope": "all", "uat_base_sha": BASE}, qualification=True))
    assert relay.dispatch.call_args_list == expected


@pytest.mark.parametrize("changed", [{"base_sha": TIP}, {"ci_run_id": 52}, {"ci_run_attempt": 2}, {"ready": False}])
def test_qualification_drift_stops_before_mutation(relay, changed):
    relay.inspect_uat.side_effect = [report("qualification_in_flight"), report(**changed)]
    with pytest.raises(RuntimeError):
        rings.release("uat", TIP, MAIN)
    relay.dispatch.assert_not_called()


def test_failed_qualification_and_source_only_never_dispatch(relay):
    relay.inspect_uat.return_value = report("source_only_update")
    rings.release("uat", TIP, MAIN)
    for reason in ("qualification_failed", "qualification_unverified", "unknown"):
        relay.inspect_uat.return_value = report(reason)
        with pytest.raises(RuntimeError):
            rings.release("uat", TIP, MAIN)
    relay.dispatch.assert_not_called()


def test_exact_dispatch_readback_and_no_retry(monkeypatch):
    monkeypatch.setattr(rings, "protected_tip", lambda name: MAIN if name == "main" else TIP)
    response = json.dumps(dict(workflow_run_id=32, html_url=f"https://github.com/{rings.REPO}/actions/runs/32"))
    cli = Mock(side_effect=["other", rings.OPERATOR, rings.OPERATOR, response,
                            rings.OPERATOR, TimeoutError("unknown")])
    monkeypatch.setattr(rings, "gh", cli)
    wait = Mock()
    monkeypatch.setattr(rings, "wait", wait)
    with pytest.raises(RuntimeError):
        rings.dispatch("dev", TIP, MAIN, {})
    with pytest.raises(rings.Superseded):
        rings.dispatch("dev", BASE, MAIN, {})
    assert rings.dispatch("dev", TIP, MAIN, {}) == 32
    wait.assert_called_once_with(32, "deploy-dev.yml", "main", MAIN, operator=rings.OPERATOR)
    assert cli.call_args.kwargs["payload"]["ref"] == "main"
    with pytest.raises(TimeoutError):
        rings.dispatch("dev", TIP, MAIN, {})
    assert cli.call_count == 6


def test_child_run_is_bound_to_dispatch_and_actor(monkeypatch):
    user = {"login": rings.OPERATOR, "type": "User"}
    run = dict(id=32, run_attempt=1, repository={"full_name": rings.REPO}, event="workflow_dispatch",
               path=".github/workflows/deploy-dev.yml", head_branch="main", head_sha=MAIN, actor=user,
               triggering_actor=user, status="completed", conclusion="success")
    def check():
        rings.wait(32, "deploy-dev.yml", "main", MAIN, operator=rings.OPERATOR)
    monkeypatch.setattr(rings, "read", lambda path: run)
    check()
    for delta in ({"head_sha": TIP}, {"conclusion": "failure"}, {"run_attempt": 2},
                  {"actor": dict(type="Bot", login=rings.OPERATOR)}, {"path": "other"}):
        monkeypatch.setattr(rings, "read", lambda path: {**run, **delta})
        with pytest.raises(RuntimeError):
            check()
