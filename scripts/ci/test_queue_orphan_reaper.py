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
    run_attempt: int = 1,
):
    return {
        "id": run_id,
        "path": path,
        "event": event,
        "status": status,
        "head_branch": branch,
        "head_sha": sha,
        "run_attempt": run_attempt,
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
        _run_row(105, BRANCH_LIVE, SHA_B, status="in_progress"),
        _run_row(106, "dev", SHA_A),
        _run_row(107, BRANCH_DEAD, SHA_A, event="pull_request"),
    ]
    cancelled: list[str] = []

    runs_by_id = {r["id"]: r for r in runs}

    def fake_cmd(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            if "/compare/" in cmd[2]:
                return _cp(0, json.dumps({"status": "diverged"}))
            if "/actions/runs/" in cmd[2]:
                rid = int(cmd[2].rsplit("/", 1)[1])
                return _cp(0, json.dumps(runs_by_id[rid]))
            if "status=queued" in cmd[2]:
                return _cp(0, json.dumps({"workflow_runs": [r for r in runs if r["status"] != "in_progress"]}))
            if "status=in_progress" in cmd[2]:
                return _cp(0, json.dumps({"workflow_runs": [r for r in runs if r["status"] == "in_progress"]}))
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
        "cancelled": [101, 103, 104],
        "would_cancel": [],
        "skipped_live": [102, 105],
        "skipped_unproven": [],
        "cancel_failed": [],
    }
    assert cancelled == [
        f"repos/{reaper.REPOSITORY}/actions/runs/101/cancel",
        f"repos/{reaper.REPOSITORY}/actions/runs/103/cancel",
        f"repos/{reaper.REPOSITORY}/actions/runs/104/cancel",
    ]


def test_in_progress_reap_preserves_current_run_and_cancels_owned_cloudbuild(monkeypatch):
    import io

    runs = [
        _run_row(501, BRANCH_DEAD, SHA_A, status="in_progress"),
        _run_row(502, BRANCH_LIVE, SHA_B, status="in_progress"),
    ]
    runs[0]["run_attempt"] = 2
    runs_by_id = {r["id"]: r for r in runs}

    def fake_cmd(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            if "/compare/" in cmd[2]:
                return _cp(0, json.dumps({"status": "diverged"}))
            if "/actions/runs/" in cmd[2]:
                rid = int(cmd[2].rsplit("/", 1)[1])
                return _cp(0, json.dumps(runs_by_id[rid]))
            return _cp(0, json.dumps({"workflow_runs": runs if "status=in_progress" in cmd[2] else []}))
        if "--heads" in cmd:
            return _cp(0, f"{SHA_B}\trefs/heads/{BRANCH_LIVE}\n")
        if "--exit-code" in cmd:
            return _cp(2, "")
        if cmd[:4] == ["gh", "api", "--method", "POST"]:
            return _cp(0, "{}")
        pytest.fail(f"Unexpected command: {cmd}")

    cb_requests: list[tuple[str, str]] = []

    def fake_opener(req):
        cb_requests.append((req.method, req.full_url))
        tags = ["hussh-ci", "ev-merge_group", "run-501-a2", f"sha-{SHA_A}"]
        if req.method == "GET" and "/locations/us-central1/" in req.full_url:
            return io.BytesIO(
                json.dumps({"builds": [{"id": "cb-reg-1", "tags": tags, "substitutions": {"_SHA": SHA_A}}]}).encode()
            )
        if req.method == "GET" and "/locations/global/" in req.full_url:
            return io.BytesIO(
                json.dumps({"builds": [{"id": "cb-glb-1", "tags": tags, "substitutions": {"_SHA": SHA_A}}]}).encode()
            )
        return io.BytesIO(b"{}")

    monkeypatch.setenv("CLOUDSDK_AUTH_ACCESS_TOKEN", "test-token")
    summary = reaper.reap_orphaned_runs(
        reaper.REPOSITORY,
        apply=True,
        current_run_id=502,
        run_cmd=fake_cmd,
        cloudbuild_opener=fake_opener,
    )
    assert summary == {
        "cancelled": [501],
        "would_cancel": [],
        "skipped_live": [502],
        "skipped_unproven": [],
        "cancel_failed": [],
    }
    post_urls = [url for method, url in cb_requests if method == "POST"]
    assert len(post_urls) == 2
    assert any("/locations/us-central1/builds/cb-reg-1:cancel" in url for url in post_urls)
    assert any("/locations/global/builds/cb-glb-1:cancel" in url for url in post_urls)

    # Active-consumer protection: when a live ref shares SHA_A, Cloud Build jobs are preserved.
    cb_shared_requests: list[tuple[str, str]] = []

    def shared_sha_cmd(cmd, **kwargs):
        if "--heads" in cmd:
            return _cp(0, f"{SHA_A}\trefs/heads/{BRANCH_LIVE}\n")
        return fake_cmd(cmd, **kwargs)

    reaper.reap_orphaned_runs(
        reaper.REPOSITORY,
        apply=True,
        current_run_id=502,
        run_cmd=shared_sha_cmd,
        cloudbuild_opener=lambda req: (cb_shared_requests.append((req.method, req.full_url)) or io.BytesIO(b"{}")),
    )
    assert cb_shared_requests == []


def test_paginates_beyond_100_runs_and_skips_ambiguous_refetch():
    page1 = [_run_row(1000 + i, BRANCH_LIVE, SHA_B) for i in range(100)]
    orphan = _run_row(2001, BRANCH_DEAD, SHA_A)
    ambiguous = _run_row(2002, BRANCH_DEAD, SHA_A)
    page2 = [orphan, ambiguous]
    cancelled: list[str] = []

    def fake_cmd(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            if "/compare/" in cmd[2]:
                return _cp(0, json.dumps({"status": "diverged"}))
            if cmd[2].endswith("/actions/runs/2001"):
                return _cp(0, json.dumps(orphan))
            if cmd[2].endswith("/actions/runs/2002"):
                # Already completed right before cancel -> skip cleanly.
                return _cp(0, json.dumps({**ambiguous, "status": "completed"}))
            if "status=queued" in cmd[2] and cmd[2].endswith("&page=1"):
                return _cp(0, json.dumps({"workflow_runs": page1}))
            if "status=queued" in cmd[2] and cmd[2].endswith("&page=2"):
                return _cp(0, json.dumps({"workflow_runs": page2}))
            return _cp(0, json.dumps({"workflow_runs": []}))
        if "--heads" in cmd:
            return _cp(0, f"{SHA_B}\trefs/heads/{BRANCH_LIVE}\n")
        if "--exit-code" in cmd:
            return _cp(2, "")
        if cmd[:4] == ["gh", "api", "--method", "POST"]:
            cancelled.append(cmd[4])
            return _cp(0, "{}")
        pytest.fail(f"Unexpected command: {cmd}")

    summary = reaper.reap_orphaned_runs(reaper.REPOSITORY, apply=True, run_cmd=fake_cmd)
    assert summary["cancelled"] == [2001]
    assert summary["skipped_unproven"] == [2002]
    assert len(summary["skipped_live"]) == 100
    assert cancelled == [f"repos/{reaper.REPOSITORY}/actions/runs/2001/cancel"]


def test_refetch_attempt_mismatch_or_missing_ownership_skips_cancel(monkeypatch):
    import io

    listed = _run_row(3001, BRANCH_DEAD, SHA_A, status="in_progress", run_attempt=1)
    bad_attempt = {**_run_row(3002, BRANCH_DEAD, SHA_A, status="queued"), "run_attempt": 0}
    owned_for_cb = _run_row(3003, BRANCH_DEAD, SHA_A, status="in_progress", run_attempt=1)
    cancelled: list[str] = []

    def fake_cmd(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            if "/compare/" in cmd[2]:
                return _cp(0, json.dumps({"status": "diverged"}))
            if cmd[2].endswith("/actions/runs/3001"):
                # Fresh run moved to attempt 2 while attempt 1 was listed -> refuse cancel.
                return _cp(0, json.dumps({**listed, "run_attempt": 2}))
            if cmd[2].endswith("/actions/runs/3003"):
                return _cp(0, json.dumps(owned_for_cb))
            if "status=in_progress" in cmd[2]:
                return _cp(0, json.dumps({"workflow_runs": [listed, owned_for_cb]}))
            if "status=queued" in cmd[2]:
                return _cp(0, json.dumps({"workflow_runs": [bad_attempt]}))
            return _cp(0, json.dumps({"workflow_runs": []}))
        if "--heads" in cmd:
            return _cp(0, "")
        if "--exit-code" in cmd:
            return _cp(2, "")
        if cmd[:4] == ["gh", "api", "--method", "POST"]:
            cancelled.append(cmd[4])
            return _cp(0, "{}")
        pytest.fail(f"Unexpected command: {cmd}")

    cb_posts: list[str] = []

    def untrusted_cb_opener(req):
        if req.method == "GET":
            # Build is missing ownership tags/sha -> must not be cancelled.
            return io.BytesIO(json.dumps({"builds": [{"id": "cb-untagged"}]}).encode())
        cb_posts.append(req.full_url)
        return io.BytesIO(b"{}")

    monkeypatch.setenv("CLOUDSDK_AUTH_ACCESS_TOKEN", "test-token")
    summary = reaper.reap_orphaned_runs(
        reaper.REPOSITORY,
        apply=True,
        run_cmd=fake_cmd,
        cloudbuild_opener=untrusted_cb_opener,
    )
    assert summary["cancelled"] == [3003]
    assert summary["skipped_unproven"] == [3001]
    assert cancelled == [f"repos/{reaper.REPOSITORY}/actions/runs/3003/cancel"]
    assert cb_posts == []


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
            if "/compare/" in cmd[2]:
                return _cp(0, json.dumps({"status": "diverged"}))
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


def test_never_cancels_merged_headgreen_member_or_unproven_compare_and_encodes_slashed_target(monkeypatch):
    import io

    # Simulate PR #12139 run 52187315263 still in_progress after HEADGREEN deleted its queue ref
    # and merged its commit into dev (compare status: behind / identical).
    merged_branch = f"gh-readonly-queue/dev/pr-12139-{SHA_A}"
    train_branch = f"gh-readonly-queue/integration/pr-train/pr-12140-{SHA_B}"
    ahead_branch = f"gh-readonly-queue/main/pr-12141-{SHA_C}"

    for compare_result, should_cancel in (
        (_cp(0, json.dumps({"status": "behind"})), False),
        (_cp(0, json.dumps({"status": "identical"})), False),
        (_cp(1, "", "HTTP 500"), False),
        (_cp(0, "not-json"), False),
        (_cp(0, json.dumps(["not", "a", "dict"])), False),
        (_cp(0, json.dumps({})), False),
        (_cp(0, json.dumps({"status": "unknown"})), False),
        (OSError("gh unavailable"), False),
        (_cp(0, json.dumps({"status": "diverged"})), True),
        (_cp(0, json.dumps({"status": "ahead"})), True),
    ):
        run = _run_row(52187315263, merged_branch, SHA_A, status="in_progress")
        cancelled: list[str] = []
        cb_calls: list[str] = []
        compare_paths: list[str] = []

        def fake_cmd(cmd, **kwargs):
            if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
                if "/compare/" in cmd[2]:
                    compare_paths.append(cmd[2])
                    if isinstance(compare_result, Exception):
                        raise compare_result
                    return compare_result
                if cmd[2].endswith("/actions/runs/52187315263"):
                    return _cp(0, json.dumps(run))
                return _cp(0, json.dumps({"workflow_runs": [run] if "status=in_progress" in cmd[2] else []}))
            if "--heads" in cmd:
                return _cp(0, "")
            if "--exit-code" in cmd:
                return _cp(2, "")
            if cmd[:4] == ["gh", "api", "--method", "POST"]:
                cancelled.append(cmd[4])
                return _cp(0, "{}")
            pytest.fail(f"Unexpected command: {cmd}")

        def fake_cb_opener(req):
            cb_calls.append(req.full_url)
            tags = ["hussh-ci", "ev-merge_group", "run-52187315263-a1", f"sha-{SHA_A}"]
            if req.method == "GET":
                return io.BytesIO(
                    json.dumps({"builds": [{"id": "cb-12139", "tags": tags, "substitutions": {"_SHA": SHA_A}}]}).encode()
                )
            return io.BytesIO(b"{}")

        monkeypatch.setenv("CLOUDSDK_AUTH_ACCESS_TOKEN", "test-token")
        summary = reaper.reap_orphaned_runs(
            reaper.REPOSITORY,
            apply=True,
            run_cmd=fake_cmd,
            cloudbuild_opener=fake_cb_opener,
        )
        assert compare_paths and compare_paths[0] == f"repos/{reaper.REPOSITORY}/compare/dev...{SHA_A}"
        if should_cancel:
            assert summary["cancelled"] == [52187315263]
            assert summary["skipped_unproven"] == []
            assert cancelled == [f"repos/{reaper.REPOSITORY}/actions/runs/52187315263/cancel"]
            assert any(":cancel" in url for url in cb_calls)
        else:
            assert summary["cancelled"] == []
            assert summary["skipped_unproven"] == [52187315263]
            assert cancelled == []
            assert cb_calls == []

    # Verify slashed destination branch integration/pr-train is URL-encoded as integration%2Fpr-train.
    encoded_paths: list[str] = []
    train_run = _run_row(7001, train_branch, SHA_B, status="queued")
    main_run = _run_row(7002, ahead_branch, SHA_C, status="queued")
    by_id = {7001: train_run, 7002: main_run}

    def train_cmd(cmd, **kwargs):
        if cmd[:2] == ["gh", "api"] and "--method" not in cmd:
            if "/compare/" in cmd[2]:
                encoded_paths.append(cmd[2])
                return _cp(0, json.dumps({"status": "ahead"}))
            if "/actions/runs/" in cmd[2]:
                return _cp(0, json.dumps(by_id[int(cmd[2].rsplit("/", 1)[1])]))
            return _cp(0, json.dumps({"workflow_runs": [train_run, main_run] if "status=queued" in cmd[2] else []}))
        if "--heads" in cmd:
            return _cp(0, "")
        if "--exit-code" in cmd:
            return _cp(2, "")
        if cmd[:4] == ["gh", "api", "--method", "POST"]:
            return _cp(0, "{}")
        pytest.fail(f"Unexpected command: {cmd}")

    summary = reaper.reap_orphaned_runs(reaper.REPOSITORY, apply=True, run_cmd=train_cmd)
    assert summary["cancelled"] == [7001, 7002]
    assert f"repos/{reaper.REPOSITORY}/compare/integration%2Fpr-train...{SHA_B}" in encoded_paths
    assert f"repos/{reaper.REPOSITORY}/compare/main...{SHA_C}" in encoded_paths


def test_rejects_foreign_repository_and_unsupported_event(monkeypatch):
    with pytest.raises(ValueError, match="Unsupported repository"):
        reaper.reap_orphaned_runs("attacker/fork")

    monkeypatch.setenv("GITHUB_REPOSITORY", reaper.REPOSITORY)
    monkeypatch.setenv("GITHUB_EVENT_NAME", "push")
    monkeypatch.setattr("sys.argv", ["reap_orphaned_queue_runs.py", "--apply"])
    assert reaper.main() == 1

    monkeypatch.setenv("GITHUB_EVENT_NAME", "merge_group")
    monkeypatch.setattr(
        reaper,
        "reap_orphaned_runs",
        lambda repo, **kwargs: {
            "cancelled": [],
            "would_cancel": [],
            "skipped_live": [],
            "skipped_unproven": [],
            "cancel_failed": [],
        },
    )
    assert reaper.main() == 0

    queue_workflow = yaml.safe_load((ROOT / ".github/workflows/queue-validation.yml").read_text())
    submit_step = queue_workflow["jobs"]["request-admission"]["steps"][1]["run"]
    assert ".queue-authority/scripts/ci/reap_orphaned_queue_runs.py" in submit_step
    assert 'python3 -I "$reaper" --apply' in submit_step
