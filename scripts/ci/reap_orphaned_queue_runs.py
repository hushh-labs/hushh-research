#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Cancel queued Queue Validation runs whose merge-group ref is gone.

Reuses the exact positive-absence rule from queue_combined_result.py's
queue_group_superseded(): a ref is treated as superseded only when
`git ls-remote --exit-code` returns 2 with empty stdout (absent) or returns
a single valid row whose SHA differs from the queued run's head_sha.
Any network, API, or parsing failure fails safe and cancels nothing.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable
from typing import Any

REPOSITORY = "hushh-labs/hushh-research"
QUEUE_WORKFLOW_FILE = "queue-validation.yml"
QUEUE_WORKFLOW_PATH = f".github/workflows/{QUEUE_WORKFLOW_FILE}"
QUEUE_DESTINATIONS = ("main", "dev", "uat", "uat-isolated", "integration/pr-train")
QUEUE_BRANCH_RE = re.compile(
    r"^gh-readonly-queue/(?:"
    + "|".join(re.escape(b) for b in QUEUE_DESTINATIONS)
    + r")/pr-[1-9][0-9]*-[0-9a-f]{40}$"
)
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
REAPABLE_STATUSES = ("queued", "waiting", "pending", "requested")


def _parse_ls_remote_rows(stdout: str) -> list[list[str]]:
    return [line.split() for line in stdout.strip().splitlines() if line.strip()]


def list_live_queue_refs(
    repo_url: str,
    *,
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> dict[str, str] | None:
    """Return {ref_name: sha} for all live queue refs, or None on error."""
    try:
        result = run_cmd(
            ["git", "ls-remote", "--heads", repo_url, "refs/heads/gh-readonly-queue/*"],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    live: dict[str, str] = {}
    for row in _parse_ls_remote_rows(result.stdout):
        if len(row) != 2 or not SHA_RE.fullmatch(row[0]):
            return None
        if not row[1].startswith("refs/heads/gh-readonly-queue/"):
            return None
        live[row[1]] = row[0]
    return live


def ref_is_positively_superseded(
    repo_url: str,
    head_ref: str,
    head_sha: str,
    *,
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> bool:
    """Exact queue_group_superseded() contract against repo_url.

    Returns True only when `git ls-remote --exit-code` positively proves the
    ref was deleted (rc=2, empty stdout) or replaced by another valid commit.
    """
    if not head_ref.startswith("refs/heads/gh-readonly-queue/") or not SHA_RE.fullmatch(head_sha):
        return False
    try:
        result = run_cmd(
            ["git", "ls-remote", "--exit-code", repo_url, head_ref],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    if result.returncode == 2 and not result.stdout.strip():
        return True
    if result.returncode != 0:
        return False
    rows = _parse_ls_remote_rows(result.stdout)
    return (
        len(rows) == 1
        and len(rows[0]) == 2
        and rows[0][1] == head_ref
        and SHA_RE.fullmatch(rows[0][0]) is not None
        and rows[0][0] != head_sha
    )


def _gh_api(
    path: str,
    *,
    method: str = "GET",
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> subprocess.CompletedProcess[str]:
    cmd = ["gh", "api", path] if method == "GET" else ["gh", "api", "--method", method, path]
    return run_cmd(cmd, capture_output=True, text=True, timeout=30)


def _is_candidate_run(run: Any) -> bool:
    if not isinstance(run, dict):
        return False
    run_id = run.get("id")
    run_path = str(run.get("path", "")).split("@", 1)[0]
    head_branch = run.get("head_branch")
    head_sha = run.get("head_sha")
    return (
        type(run_id) is int
        and run_id > 0
        and run_path == QUEUE_WORKFLOW_PATH
        and run.get("event") == "merge_group"
        and run.get("status") in REAPABLE_STATUSES
        and isinstance(head_branch, str)
        and QUEUE_BRANCH_RE.fullmatch(head_branch) is not None
        and isinstance(head_sha, str)
        and SHA_RE.fullmatch(head_sha) is not None
    )


def fetch_queued_runs(
    repository: str,
    *,
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> list[dict[str, Any]]:
    """Fetch queued/waiting/pending/requested Queue Validation runs."""
    seen: dict[int, dict[str, Any]] = {}
    for status in REAPABLE_STATUSES:
        path = (
            f"repos/{repository}/actions/workflows/{QUEUE_WORKFLOW_FILE}"
            f"/runs?event=merge_group&status={status}&per_page=100"
        )
        try:
            result = _gh_api(path, run_cmd=run_cmd)
        except (OSError, subprocess.SubprocessError):
            continue
        if result.returncode != 0:
            continue
        try:
            payload = json.loads(result.stdout)
        except ValueError:
            continue
        rows = payload.get("workflow_runs")
        if not isinstance(rows, list):
            continue
        for row in rows:
            if _is_candidate_run(row):
                seen[row["id"]] = row
    return sorted(seen.values(), key=lambda item: item["id"])


def reap_orphaned_runs(
    repository: str,
    *,
    apply: bool = False,
    repo_url: str | None = None,
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> dict[str, list[int]]:
    """Identify and optionally cancel orphaned queued Queue Validation runs."""
    summary: dict[str, list[int]] = {
        "cancelled": [],
        "would_cancel": [],
        "skipped_live": [],
        "skipped_unproven": [],
        "cancel_failed": [],
    }
    if repository != REPOSITORY:
        raise ValueError(f"Unsupported repository: {repository}")
    remote = repo_url or f"https://github.com/{repository}.git"
    runs = fetch_queued_runs(repository, run_cmd=run_cmd)
    if not runs:
        return summary
    live_refs = list_live_queue_refs(remote, run_cmd=run_cmd)
    if live_refs is None:
        summary["skipped_unproven"].extend(run["id"] for run in runs)
        return summary

    for run in runs:
        run_id = run["id"]
        head_ref = f"refs/heads/{run['head_branch']}"
        head_sha = run["head_sha"]
        if live_refs.get(head_ref) == head_sha:
            summary["skipped_live"].append(run_id)
            continue
        if not ref_is_positively_superseded(remote, head_ref, head_sha, run_cmd=run_cmd):
            summary["skipped_unproven"].append(run_id)
            continue
        if not apply:
            summary["would_cancel"].append(run_id)
            continue
        try:
            response = _gh_api(
                f"repos/{repository}/actions/runs/{run_id}/cancel",
                method="POST",
                run_cmd=run_cmd,
            )
        except (OSError, subprocess.SubprocessError):
            summary["cancel_failed"].append(run_id)
            continue
        if response.returncode == 0:
            summary["cancelled"].append(run_id)
        else:
            summary["cancel_failed"].append(run_id)
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Cancel orphaned runs")
    args = parser.parse_args()
    repository = os.environ.get("GITHUB_REPOSITORY", REPOSITORY)
    event_name = os.environ.get("GITHUB_EVENT_NAME")
    if event_name is not None and event_name != "pull_request":
        print(f"Skipping orphan reap for unsupported event {event_name!r}.", file=sys.stderr)
        return 1
    try:
        summary = reap_orphaned_runs(repository, apply=args.apply)
    except ValueError as error:
        print(f"Queue orphan reaper refused: {error}", file=sys.stderr)
        return 1
    print(json.dumps(summary, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
