"""Authority of the emergency merge, and the check that finds every use of it."""

import copy
import json

import pytest
import yaml
from pathlib import Path

import emergency_merge as emergency

BASE, HEAD, LANDED = (letter * 40 for letter in "abc")
REPO = f"repos/{emergency.REPOSITORY}"
REASON = "Sign in is down and the check runner is stuck"
RUN = f"https://github.com/{emergency.REPOSITORY}/actions/runs/9"


def gate(result, identifier=1, app=emergency.ACTIONS_APP):
    return {"id": identifier, "name": emergency.GATE, "status": "completed", "conclusion": result, "app": {"id": app}}


class GitHub:
    """A small stand-in for the API. Every write is recorded."""

    def __init__(self, *, role="admin", state="active", branch="main", merges=True):
        self.member = {"state": state, "role": role, "user": {"login": "admin"},
                       "organization": {"login": "hushh-labs"}}
        self.pr = {"number": 7, "state": "open", "draft": False, "mergeable": True, "merged": False,
                   "merged_at": None, "merge_commit_sha": None, "merged_by": None,
                   "head": {"sha": HEAD}, "base": {"ref": branch, "repo": {"full_name": emergency.REPOSITORY}}}
        self.gates = {HEAD: [gate("failure")], LANDED: []}
        self.runs, self.issues, self.writes, self.merges = [], [], [], merges

    def land(self):
        self.pr.update(merged=True, state="closed", merged_at="now", merge_commit_sha=LANDED,
                       merged_by={"login": "admin"})

    def read(self, path):
        path = path.removeprefix(REPO + "/")
        if path == "user":
            return {"login": "admin"}
        if path.startswith("user/memberships"):
            return self.member
        if path == "pulls/7":
            return copy.deepcopy(self.pr)
        if "/check-runs" in path:
            return {"check_runs": self.gates[path.split("/")[1]]}
        if path.endswith("/pulls?per_page=100"):
            return [copy.deepcopy(self.pr)]
        if path.startswith("git/commits/"):
            return {"parents": [{"sha": BASE}]}
        if "/runs?" in path:
            return {"workflow_runs": self.runs}
        if path.startswith("issues?"):
            return self.issues
        raise AssertionError(path)

    def write(self, path, method, body):
        path = path.removeprefix(REPO + "/")
        self.writes.append((method, path, body))
        if path.endswith("/merge"):
            if not self.merges:
                raise emergency.Refused("refused by GitHub")
            self.land()
        if path.endswith("/dispatches"):
            self.runs.append({"html_url": RUN})
            return {"html_url": RUN}
        if path == "issues":
            self.issues.append(body)
        return {}

    def merge(self, head=HEAD, reason=REASON, apply=True, group=lambda _: "pipeline-editors"):
        return emergency.merge(7, head, reason, apply=apply, read=self.read, send=self.write, group=group)

    def audit(self, branch="main"):
        return emergency.audit(branch, BASE, LANDED, read=self.read, send=self.write, sleep=lambda _: None)


@pytest.mark.parametrize("setup", [{"role": "member"}, {"state": "pending"}, {"branch": "uat-isolated"}])
def test_only_an_active_org_admin_may_override_and_only_on_three_branches(setup):
    """Guards who may override, and where."""
    github = GitHub(**setup)
    with pytest.raises(emergency.Refused):
        github.merge()
    assert not github.writes


@pytest.mark.parametrize("case", ["head", "reason", "draft", "conflict", "group"])
def test_an_unproven_request_changes_nothing(case):
    """Guards the exact head, the written reason and the review group."""
    github, call = GitHub(), {}
    if case == "head":
        call["head"] = "d" * 40
    elif case == "reason":
        call["reason"] = "   "
    elif case == "group":
        def missing(_):
            raise emergency.Refused("group is not on this PR")
        call["group"] = missing
    else:
        github.pr.update(draft=case == "draft", mergeable=case != "conflict")
    with pytest.raises(emergency.Refused):
        github.merge(**call)
    assert not github.writes


def test_a_plan_writes_nothing_and_a_landing_records_the_reason_first():
    """Guards the record: reason, exact head, full checks and result, in that order."""
    github = GitHub()
    assert github.merge(apply=False) is None and not github.writes
    assert github.merge() == LANDED
    reason, merge, checks, result = github.writes
    assert REASON in reason[2]["body"] and HEAD in reason[2]["body"]
    assert merge == ("PUT", "pulls/7/merge", {"sha": HEAD, "merge_method": "merge"})
    assert checks[2] == {"ref": "main", "inputs": {"scope": "all"}}
    assert LANDED in result[2]["body"] and RUN in result[2]["body"]


def test_an_unconfirmed_merge_is_never_repeated():
    """Guards against a second merge request when GitHub refuses or does not answer."""
    github = GitHub(merges=False)
    with pytest.raises(emergency.Refused, match="not confirmed"):
        github.merge()
    assert [path for _, path, _ in github.writes] == ["issues/7/comments", "pulls/7/merge"]


@pytest.mark.parametrize("head,combined,clean", [
    ([gate("success")], [], True),
    ([gate("failure")], [gate("success")], True),
    ([gate("success", 1), gate("failure", 2)], [], False),
    ([gate("success", app=1)], [], False),
    ([], [], False),
])
def test_a_landing_without_a_green_gate_gets_one_issue_and_one_full_run(head, combined, clean):
    """Guards detection of the GitHub button: newest official gate only, and no duplicates."""
    github = GitHub()
    github.land()
    github.gates = {HEAD: head, LANDED: combined}
    assert github.audit() == ([] if clean else [7])
    assert github.audit() == ([] if clean else [7])
    assert [path for _, path, _ in github.writes] == (
        [] if clean else ["actions/workflows/ci.yml/dispatches", "issues"])
    if not clean:
        body = github.issues[0]["body"]
        assert "PR #7" in body and "`admin`" in body and emergency.GATE in body


def test_the_landing_check_runs_main_code_and_blocks_nothing():
    """Guards the workflow: a landed change cannot replace the code that checks it."""
    path = Path(__file__).resolve().parents[2] / ".github/workflows/landing-check.yml"
    workflow = yaml.safe_load(path.read_text())
    assert workflow.get("on", workflow.get(True)) == {"push": {"branches": ["dev", "uat", "main"]}}
    (job,) = workflow["jobs"].values()
    assert job["steps"][0]["with"]["ref"] == "main"
    assert "secrets." not in json.dumps(workflow)
