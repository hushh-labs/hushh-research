"""Security and correctness tests for the dequeued merge-queue orphan reaper."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
import yaml

import reap_orphaned_queue_runs as reaper

ROOT = Path(__file__).resolve().parents[2]
SHA_A = "a" * 40
SHA_B = "b" * 40
SHA_C = "c" * 40
BRANCH_DEAD = f"gh-readonly-queue/dev/pr-12099-{SHA_A}"
BRANCH_LIVE = f"gh-readonly-queue/dev/pr-12105-{SHA_B}"
BRANCH_REPLACED = f"gh-readonly-queue/dev/pr-12111-{SHA_C}"


def _run_row(
    run_id: int,
    branch: str,
    sha: str,
    *,
    status: str = "queued",
    event: str = "merge_group",
    path: str = reaper.QUEUE_WORKFLOW_PATH,
):
    return {
        "id": run_id,
        "path": path,
        "event": event,
        "status": status,
        "head_branch": branch,
        "head_sha": sha,
    }


def _cp(rc: int, stdout: str = "", stderr: str = "") -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess([], rc, stdout, stderr)


def test_workflow_is_supported_zero_checkout_and_least_privilege():
    workflow = yaml.safe_load((ROOT / ".github/workflows/queue-orphan-reaper.yml").read_text())
    triggers = workflow.get("on") or workflow[True]
    assert triggers == {
        "pull_request": {
            "branches": ["main", "integration/pr-train", "dev", "uat", "uat-isolated"],
            "types": ["dequeued"],
        }
    }
    assert "merge_group" not in triggers
    assert "pull_request_target" not in triggers
    assert workflow["permissions"] == {"contents": "read", "actions": "write"}
    assert workflow["concurrency"] == {
        "group": "queue-orphan-reaper-${{ github.event.pull_request.base.ref }}",
        "cancel-in-progress": False,
    }
    (job,) = workflow["jobs"].values()
    assert job["runs-on"] == "ubuntu-24.04"
    assert job["timeout-minutes"] <= 5
    assert "permissions" not in job
    assert "github.event.pull_request.head.repo.full_name == github.repository" in job["if"]
    (step,) = job["steps"]
    assert "uses" not in step
    assert step["env"] == {
        "GH_TOKEN": "${{ github.token }}",
        "BASE_SHA": "${{ github.event.pull_request.base.sha }}",
        "GITHUB_REPOSITORY": "${{ github.repository }}",
    }
    commands = step["run"]
    assert "${{" not in commands and "checkout" not in commands and "head" not in commands
    assert '[[ "$BASE_SHA" =~ ^[0-9a-f]{40}$ ]]' in commands
    assert "repos/hushh-labs/hushh-research/contents/$reaper?ref=$BASE_SHA" in commands
    assert commands.strip().endswith('python3 -I "$reaper" --apply')


def test_cancels_absent_and_replaced_refs_while_preserving_live_refs():
    runs = [
        _run_row(101, BRANCH_DEAD, SHA_A),
        _run_row(102, BRANCH_LIVE, SHA_B),
        _run_row(103, BRANCH_REPLACED, SHA_C),
        _run_row(104, BRANCH_DEAD, SHA_A, status="in_progress"),
        _run_row(105, "dev", SHA_A),
        _run_row(106, BRANCH_DEAD, SHA_A, event="pull_request"),
    ]
    cancelled: list[str] = []

    def fake_cmd(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            if "status=queued" in cmd[2]:
                return _cp(0, json.dumps({"workflow_runs": runs}))
            return _cp(0, json.dumps({"workflow_runs": []}))
        if cmd[:4] == [
            "git",
            "ls-remote",
            "--heads",
            f"https://github.com/{reaper.REPOSITORY}.git",
        ]:
            return _cp(
                0,
                f"{SHA_B}\trefs/heads/{BRANCH_LIVE}\n{SHA_A}\trefs/heads/{BRANCH_REPLACED}\n",
            )
        if cmd[:3] == ["git", "ls-remote", "--exit-code"]:
            ref = cmd[4]
            if ref == f"refs/heads/{BRANCH_DEAD}":
                return _cp(2, "")
            if ref == f"refs/heads/{BRANCH_REPLACED}":
                return _cp(0, f"{SHA_A}\t{ref}\n")
            pytest.fail(f"Must never probe live ref: {ref}")
        if cmd[:4] == ["gh", "api", "--method", "POST"]:
            cancelled.append(cmd[4])
            return _cp(0, "{}")
        pytest.fail(f"Unexpected command: {cmd}")

    summary = reaper.reap_orphaned_runs(reaper.REPOSITORY, apply=True, run_cmd=fake_cmd)
    assert summary == {
        "cancelled": [101, 103],
        "would_cancel": [],
        "skipped_live": [102],
        "skipped_unproven": [],
        "cancel_failed": [],
    }
    assert cancelled == [
        f"repos/{reaper.REPOSITORY}/actions/runs/101/cancel",
        f"repos/{reaper.REPOSITORY}/actions/runs/103/cancel",
    ]


def test_fails_safe_when_ls_remote_fails_or_ref_reappears():
    runs = [_run_row(201, BRANCH_DEAD, SHA_A)]

    def broken_bulk(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            return _cp(0, json.dumps({"workflow_runs": runs if "status=queued" in cmd[2] else []}))
        if "--heads" in cmd:
            return _cp(128, "", "network error")
        pytest.fail(f"Must not cancel or continue after ls-remote error: {cmd}")

    assert reaper.reap_orphaned_runs(reaper.REPOSITORY, apply=True, run_cmd=broken_bulk) == {
        "cancelled": [],
        "would_cancel": [],
        "skipped_live": [],
        "skipped_unproven": [201],
        "cancel_failed": [],
    }

    def reappeared_on_confirm(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            return _cp(0, json.dumps({"workflow_runs": runs if "status=queued" in cmd[2] else []}))
        if "--heads" in cmd:
            return _cp(0, "")
        if "--exit-code" in cmd:
            return _cp(0, f"{SHA_A}\trefs/heads/{BRANCH_DEAD}\n")
        pytest.fail(f"Must not cancel run whose ref reappeared: {cmd}")

    assert reaper.reap_orphaned_runs(
        reaper.REPOSITORY, apply=True, run_cmd=reappeared_on_confirm
    ) == {
        "cancelled": [],
        "would_cancel": [],
        "skipped_live": [],
        "skipped_unproven": [201],
        "cancel_failed": [],
    }


def test_dry_run_never_posts_cancel():
    runs = [_run_row(301, BRANCH_DEAD, SHA_A)]

    def fake_cmd(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            return _cp(0, json.dumps({"workflow_runs": runs if "status=queued" in cmd[2] else []}))
        if "--heads" in cmd:
            return _cp(0, "")
        if "--exit-code" in cmd:
            return _cp(2, "")
        pytest.fail(f"Dry run must never mutate: {cmd}")

    assert reaper.reap_orphaned_runs(reaper.REPOSITORY, apply=False, run_cmd=fake_cmd) == {
        "cancelled": [],
        "would_cancel": [301],
        "skipped_live": [],
        "skipped_unproven": [],
        "cancel_failed": [],
    }


def test_rejects_foreign_repository_and_unsupported_event(monkeypatch):
    with pytest.raises(ValueError, match="Unsupported repository"):
        reaper.reap_orphaned_runs("attacker/fork")

    monkeypatch.setenv("GITHUB_REPOSITORY", reaper.REPOSITORY)
    monkeypatch.setenv("GITHUB_EVENT_NAME", "push")
    monkeypatch.setattr("sys.argv", ["reap_orphaned_queue_runs.py", "--apply"])
    assert reaper.main() == 1
