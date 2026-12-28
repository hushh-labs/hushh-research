"""Security boundary for automatic team requests on pull requests."""

import importlib.util
import json
import subprocess
from pathlib import Path
from unittest.mock import Mock

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
ROUTER = ".agents/skills/repo-operations/scripts/pr_review_routing.py"
spec = importlib.util.spec_from_file_location("target_routing", ROOT / ROUTER)
routing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(routing)
PREFIX = f"repos/{routing.REPO}/pulls/42"


def test_only_base_sources_run_with_the_review_token():
    workflow = yaml.safe_load((ROOT / ".github/workflows/pr-review-routing.yml").read_text())
    assert (workflow.get("on") or workflow[True]) == {
        "pull_request": {
            "branches": ["dev", "uat", "main"],
            "types": ["opened", "synchronize", "reopened", "ready_for_review"],
        }
    }
    assert workflow["permissions"] == {"contents": "read", "pull-requests": "write"}
    assert workflow["concurrency"] == {
        "group": "review-routing-${{ github.event.number }}", "cancel-in-progress": True,
    }
    (job,) = workflow["jobs"].values()
    assert job["runs-on"] == "ubuntu-24.04"
    assert "permissions" not in job
    assert " ".join(job["if"].split()) == (
        "github.repository == 'hushh-labs/hushh-research' && !github.event.pull_request.draft"
        " && github.event.pull_request.head.repo.full_name == github.repository"
        " && !(contains(github.event.pull_request.requested_teams.*.slug, 'allowed-maintainers-to-approve')"
        " && contains(github.event.pull_request.requested_teams.*.slug, 'pipeline-editors'))"
    )
    (step,) = job["steps"]
    assert "uses" not in step
    assert step["env"] == {
        "BASE_SHA": "${{ github.event.pull_request.base.sha }}", "GH_TOKEN": "${{ github.token }}",
    }
    commands = step["run"]
    assert "${{" not in commands and "checkout" not in commands and "head" not in commands
    assert '[[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]]' in commands
    assert '"repos/hushh-labs/hushh-research/contents/$file?ref=$BASE_SHA" > "$file"' in commands
    assert f"router={ROUTER}\n" in commands
    assert commands.strip().endswith('python3 -I "$router" --pull-request-event --apply')
    guard = commands.index('grep -q -- --pull-request-event "$router"')
    assert guard < commands.index("exit 0") < commands.index('python3 -I "$router"')


def pr(head="a", count=1, repo=routing.REPO):
    return {
        "state": "open", "draft": False, "changed_files": count,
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
    event = {"number": 42, "pull_request": pr()}

    def read(path):
        assert path == PREFIX
        return live

    def write(path, method, body):
        assert (path, method, body) == (
            PREFIX + "/requested_reviewers", "POST", {"team_reviewers": [team]},
        )
        live["requested_teams"].append({"slug": team})

    for expected in (True, False):
        result = routing.route_target(
            event, read=read, write=write, apply=True,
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
            {"number": 42, "pull_request": pr(count=count)}, apply=True,
            read=lambda _: pr(count=count), read_page=lambda _: rows, write=write,
        )
    write.assert_not_called()


def test_head_change_during_pagination_refuses_before_write():
    write = Mock()
    with pytest.raises(routing.Refused):
        routing.route_target(
            {"number": 42, "pull_request": pr()}, apply=True, write=write,
            read=Mock(side_effect=[pr(), pr("c")]),
            read_page=lambda _: [{"filename": "docs/file", "status": "modified"}],
        )
    write.assert_not_called()


@pytest.mark.parametrize("repo", ["someone/fork", None])
def test_fork_or_deleted_source_refuses_before_any_read(repo):
    read, write = Mock(), Mock()
    event = {"number": 42, "pull_request": pr(repo=repo)}
    if repo is None:
        event["pull_request"]["head"]["repo"] = None
    with pytest.raises(routing.Refused):
        routing.route_target(event, apply=True, read=read, write=write, read_page=Mock())
    read.assert_not_called()
    write.assert_not_called()


def refused_write(status):
    def write(*args):
        raise subprocess.CalledProcessError(1, "gh", stderr=f"gh: refused (HTTP {status})")
    return write


def route_docs(write):
    return routing.route_target(
        {"number": 42, "pull_request": pr()}, apply=True, read=lambda _: pr(), write=write,
        read_page=lambda _: [{"filename": "docs/file", "status": "modified"}],
    )


@pytest.mark.parametrize("status", [403, 422])
def test_token_without_team_access_reports_a_manual_request(status):
    result = route_docs(refused_write(status))
    assert result["manual"] is True and result["applied"] is False


def test_other_write_failures_still_fail():
    with pytest.raises(subprocess.CalledProcessError):
        route_docs(refused_write(500))


@pytest.mark.parametrize("event_name,code", [("pull_request", 0), ("pull_request_target", 1), ("push", 1)])
def test_command_accepts_only_the_pull_request_event(monkeypatch, tmp_path, capsys, event_name, code):
    payload = tmp_path / "event.json"
    payload.write_text(json.dumps({"number": 42}))
    monkeypatch.setenv("GITHUB_EVENT_NAME", event_name)
    monkeypatch.setenv("GITHUB_REPOSITORY", routing.REPO)
    monkeypatch.setenv("GITHUB_EVENT_PATH", str(payload))
    monkeypatch.setattr("sys.argv", ["router", "--pull-request-event", "--apply"])
    monkeypatch.setattr(routing, "route_target", lambda *a, **k: {
        "pr": 42, "head": "a" * 40, "team": "pipeline-editors", "applied": False, "manual": True,
    })
    assert routing.main() == code
    if code == 0:
        assert "::warning::" in capsys.readouterr().out


def test_focused_governance_also_exercises_the_router_when_only_its_script_changes():
    from repo_governance_plan import build_selection

    for path in (ROUTER, "scripts/ci/test_pr_review_routing_workflow.py"):
        selection = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert selection.error is None
        assert "comment-secret-guard" in selection.check_ids
