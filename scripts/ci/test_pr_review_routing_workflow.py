"""Security boundary for automatic team requests on pull requests."""

import importlib.util
import json
import subprocess
from pathlib import Path
from unittest.mock import Mock, patch

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
ROUTER = ".agents/skills/repo-operations/scripts/pr_review_routing.py"
spec = importlib.util.spec_from_file_location("target_routing", ROOT / ROUTER)
routing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routing)
PREFIX = f"repos/{routing.REPO}/pulls/42"
ROSTER = {"allowed-maintainers-to-approve": ["maintainer", "owner"], "pipeline-editors": ["owner"]}


def test_only_main_code_can_reach_the_review_request_key():
    """Guards the App key: no PR event, branch or fork may run the job that holds write access."""
    workflow = yaml.safe_load((ROOT / ".github/workflows/pr-review-routing.yml").read_text())
    assert set(workflow.get("on") or workflow[True]) == {"workflow_run", "schedule"}
    (job,) = workflow["jobs"].values()
    assert "github.ref == 'refs/heads/main'" in job["if"] and job["environment"] == "ci-security"
    checkout = job["steps"][0]["with"]
    assert checkout["ref"] == "${{ github.sha }}" and checkout["persist-credentials"] is False
    minted = {}
    for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
        for name, item in (yaml.safe_load(path.read_text()).get("jobs") or {}).items():
            for step in item.get("steps") or []:
                if "CI_TEAM_APP_PRIVATE_KEY" in json.dumps(step.get("with") or {}):
                    assert item["environment"] == "ci-security"
                    minted[path.name] = {k: v for k, v in step["with"].items() if k.startswith("permission-")}
    assert minted == {
        "deployment-security.yml": {"permission-members": "read"},
        "pr-review-routing.yml": {"permission-members": "read", "permission-pull-requests": "write"},
    }


def pr(head="a", count=1, repo=routing.REPO):
    return {
        "number": 42, "state": "open", "draft": False, "changed_files": count, "user": {"login": "author"},
        "base": {"repo": {"full_name": routing.REPO}, "ref": "dev", "sha": "b" * 40},
        "head": {"repo": {"full_name": repo}, "sha": head * 40},
        "requested_teams": [{"slug": "other-team"}],
    }


@pytest.mark.parametrize("name,team", [
    ("docs/$(exit 1)\nREADME.md", "allowed-maintainers-to-approve"),
    (".github/workflows/check.yml", "pipeline-editors"),
    ("hushh-webapp/package.json", "pipeline-editors"),
])
def test_paths_are_only_data_and_requests_are_idempotent(monkeypatch, name, team):
    def forbidden(*args, **kwargs):
        pytest.fail("Automatic routing must never fetch or execute PR code")

    monkeypatch.setattr(routing.subprocess, "run", forbidden)
    monkeypatch.setattr(routing, "bounded_stdout", forbidden)
    live = pr()

    def read(path):
        assert path in {PREFIX, PREFIX + "/reviews?per_page=100&page=1"}
        return live if path == PREFIX else []

    def write(path, method, body):
        assert (path, method, body) == (
            PREFIX + "/requested_reviewers", "POST", {"team_reviewers": [team]},
        )
        live["requested_teams"].append({"slug": team})

    for expected in (True, False):
        result = routing.route_target(
            pr(), read=read, write=write, apply=True, teams=lambda: ROSTER,
            read_page=lambda _: [{"filename": name, "status": "added"}],
        )
        assert result["applied"] is expected
    assert live["requested_teams"] == [{"slug": "other-team"}, {"slug": team}]


def test_rename_on_last_page_preserves_protected_origin():
    first = [{"filename": f"docs/{i}", "status": "added"} for i in range(100)]
    last = [{"filename": "moved.py", "previous_filename": "scripts/ci/guard.py", "status": "renamed"}]
    pages = {f"{PREFIX}/files?per_page=100&page=1": first, f"{PREFIX}/files?per_page=100&page=2": last}
    assert routing.target_team(PREFIX, 101, pages.__getitem__) == "pipeline-editors"


@pytest.mark.parametrize("count,rows", [
    (3001, []), (1, []), (1, [{"filename": "new", "status": "renamed"}]),
    (1, [{"filename": "file", "status": None}]),
    (1, [{"filename": "x" * (routing.MAX_PATH_BYTES + 1), "status": "added"}]),
    (2, [{"filename": "dup", "status": "added"}] * 2),
])
def test_incomplete_inventory_refuses_before_write(count, rows):
    write = Mock()
    with pytest.raises(routing.Refused):
        routing.route_target(
            pr(count=count), apply=True,
            read=lambda _: pr(count=count), read_page=lambda _: rows, write=write,
        )
    write.assert_not_called()


def test_head_change_during_pagination_refuses_before_write():
    write = Mock()
    with pytest.raises(routing.Refused):
        routing.route_target(
            pr(), apply=True, write=write,
            read=Mock(side_effect=[pr(), pr("c")]),
            read_page=lambda _: [{"filename": "docs/file", "status": "modified"}],
        )
    write.assert_not_called()


def refused_write(status):
    def write(*args):
        raise subprocess.CalledProcessError(1, "gh", stderr=f"gh: refused (HTTP {status})")
    return write


def route_docs(write, *, reviews=(), listed=None):
    """Route one listed docs PR through the same entrypoint as the workflow."""
    live = listed or pr()

    def read(path):
        return list(reviews) if "/reviews" in path else live
    with patch.object(routing, "read_teams", return_value=ROSTER):
        return routing.route_open(
            "a" * 40, apply=True, read=read, read_prs=lambda _: [live], write=write,
            read_page=lambda _: [{"filename": "docs/file", "status": "modified"}],
        )


@pytest.mark.parametrize("repo", [routing.REPO, "someone/fork"])
def test_ready_pull_requests_get_their_group_including_forks(repo):
    """Guards group selection for the ordinary route, whoever owns the source branch."""
    live = pr(repo=repo)

    def write(path, method, body):
        live["requested_teams"] += [{"slug": slug} for slug in body["team_reviewers"]]
    results, failures = route_docs(write, listed=live)
    assert not failures and results[0]["applied"]
    assert {"slug": "allowed-maintainers-to-approve"} in live["requested_teams"]


@pytest.mark.parametrize("login,state,commit,asks", [
    ("maintainer", "APPROVED", "a", False), ("maintainer", "CHANGES_REQUESTED", "a", False),
    ("maintainer", "APPROVED", "c", True), ("maintainer", "DISMISSED", "a", True),
    ("outsider", "APPROVED", "a", True),
])
def test_only_an_eligible_current_head_review_stops_a_new_request(login, state, commit, asks):
    """Guards review freshness: a stale, dismissed or ineligible review never replaces the group."""
    write = Mock(side_effect=refused_write(403))
    review = {"user": {"login": login}, "state": state, "commit_id": commit * 40}
    route_docs(write, reviews=[review])
    assert write.called is asks


@pytest.mark.parametrize("status,kind", [
    (401, "permission"), (403, "permission"), (404, "unroutable"), (422, "unroutable"), (500, "failed"),
])
def test_a_refused_request_ends_red(monkeypatch, capsys, status, kind):
    """Guards visibility: a request GitHub refuses can never look routed."""
    results, failures = route_docs(refused_write(status))
    assert not results and failures == [{"pr": 42, "kind": kind, "http": status}]
    monkeypatch.setattr("sys.argv", ["router", "--open", "--apply"])
    monkeypatch.setattr(routing, "route_open", lambda *a, **k: (results, failures))
    assert routing.main() == 1
    output = capsys.readouterr().out
    assert "::error::" in output and "gh: refused" not in output
    assert ("Pull requests: Read and write" in output) is (kind == "permission")


def test_sweep_requires_complete_review_history_and_isolates_failures(monkeypatch, capsys):
    """A stale PR or incomplete history cannot suppress a sibling's request or mask denied access."""
    monkeypatch.setattr(routing, "read_teams", lambda _: ROSTER)
    monkeypatch.setattr(routing, "MAX_REVIEW_PAGES", 2)
    live = {n: dict(pr(), number=n) for n in range(42, 48)}
    older = [{"id": i, "state": "PENDING"} for i in range(1, 101)]
    approval = {"id": 101, "user": {"login": "maintainer"}, "state": "APPROVED", "commit_id": "a" * 40}
    last = {42: [approval], 43: older, 44: [dict(r, id=r["id"] + 100) for r in older], 47: []}

    def read(path):
        if path.endswith("heads/main"):
            return {"object": {"sha": "d" * 40}}
        number, _, suffix = path.split("/pulls/")[1].partition("/")
        n = int(number)
        if not suffix:
            return live[n]
        if suffix == "reviews?per_page=100&page=1":
            return older if n in last else []
        assert suffix == "reviews?per_page=100&page=2"
        return last[n]

    def write(path, method, body):
        n = int(path.split("/")[-2])
        if n == 45:
            live[n]["state"] = "closed"
            refused_write(422)()
        if n == 46:
            refused_write(403)()
        assert n == 47
        live[n]["requested_teams"].append({"slug": body["team_reviewers"][0]})

    results, failures = routing.route_open(
        apply=True, read=read, read_prs=lambda _: [{}, *live.values()], write=write,
        read_page=lambda _: [{"filename": "docs/file", "status": "modified"}],
    )
    assert [f["pr"] for f in failures] == [None, 43, 44, 46]
    assert [r["pr"] for r in results] == [42, 45, 47]
    monkeypatch.setattr("sys.argv", ["router", "--open", "--apply", "--json"])
    monkeypatch.setattr(routing, "route_open", lambda *a, **k: (results, failures))
    assert routing.main() == 1
    assert json.loads(capsys.readouterr().out)["summary"] == {
        "requested": 1, "covered": 1, "missing": 0, "stale": 1, "unroutable": 0, "permission": 1, "failed": 3,
    }
    assert routing.report_open(results, [], False) == 0
    older[-1] = dict(approval, id=100)
    last[42] = [dict(approval, state="DISMISSED")]
    assert routing.route(42, read=read, classify=lambda *_: "allowed-maintainers-to-approve")["add"]


@pytest.mark.parametrize("requested,refused", [
    ([], True), (["allowed-maintainers-to-approve"], False), (["pipeline-editors"], False),
])
def test_admin_landing_refuses_without_its_group(monkeypatch, requested, refused):
    """Guards admin routes: a PR nobody was asked to review cannot land through them."""
    live = pr()
    live["requested_teams"] = [{"slug": slug} for slug in requested]
    monkeypatch.setattr(routing, "read_teams", lambda _: ROSTER)

    def read(path):
        if path.endswith("heads/main"):
            return {"object": {"sha": "d" * 40}}
        return [] if "/reviews" in path else live
    call = lambda: routing.require_group(42, read=read, classify=lambda *_: "allowed-maintainers-to-approve")  # noqa: E731
    if refused:
        with pytest.raises(routing.Refused, match="review-route --pr 42 --apply"):
            call()
    else:
        assert call() == "allowed-maintainers-to-approve"


def test_focused_governance_also_exercises_the_router_when_only_its_script_changes():
    from repo_governance_plan import build_selection

    for path in (ROUTER, "scripts/ci/test_pr_review_routing_workflow.py"):
        selection = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert selection.error is None
        assert "comment-secret-guard" in selection.check_ids
