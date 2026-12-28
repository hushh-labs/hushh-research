#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Cancel orphaned queued or in-progress Queue Validation runs whose merge-group ref is gone.

Reuses the exact positive-absence rule from queue_combined_result.py's
queue_group_superseded(): a ref is treated as superseded only when
`git ls-remote --exit-code` returns 2 with empty stdout (absent) or returns
a single valid row whose SHA differs from the run's head_sha.
Any network, API, or parsing failure fails safe and cancels nothing.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from typing import Any

REPOSITORY = "hushh-labs/hushh-research"
QUEUE_WORKFLOW_FILE = "queue-validation.yml"
QUEUE_WORKFLOW_PATH = f".github/workflows/{QUEUE_WORKFLOW_FILE}"
QUEUE_DESTINATIONS = ("main", "dev", "uat", "uat-isolated", "integration/pr-train")
QUEUE_BRANCH_RE = re.compile(
    r"^gh-readonly-queue/(?P<target>"
    + "|".join(re.escape(b) for b in QUEUE_DESTINATIONS)
    + r")/pr-[1-9][0-9]*-[0-9a-f]{40}$"
)
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
REAPABLE_STATUSES = ("queued", "waiting", "pending", "requested", "in_progress")
SUPPORTED_EVENTS = frozenset({"pull_request", "merge_group"})
CLOUDBUILD_PROJECT = "hussh-ci-compute"
CLOUDBUILD_REGIONS = ("us-central1", "global")
RUN_PAGE_SIZE = 100
MAX_RUN_PAGES = 10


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


def extract_queue_target(head_branch: str) -> str | None:
    """Return the validated target branch from a GitHub merge-queue ref name."""
    match = QUEUE_BRANCH_RE.fullmatch(head_branch)
    return match.group("target") if match is not None else None


def commit_proven_unmerged_in_target(
    repository: str,
    head_branch: str,
    head_sha: str,
    *,
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> bool:
    """Return True only when GitHub Compare positively proves head_sha is not in target.

    Under HEADGREEN merge queues, GitHub deletes gh-readonly-queue/<target>/pr-...
    as soon as a batch merges, while an earlier member's merge_group run may still
    be in_progress. Compare status 'identical' or 'behind' proves head_sha is
    already merged into <target>, so cancellation must be skipped. Any API, JSON,
    or schema error fails closed (returns False).
    """
    target_branch = extract_queue_target(head_branch)
    if target_branch is None or not SHA_RE.fullmatch(head_sha):
        return False
    quoted_target = urllib.parse.quote(target_branch, safe="")
    path = f"repos/{repository}/compare/{quoted_target}...{head_sha}"
    try:
        result = _gh_api(path, run_cmd=run_cmd)
    except (OSError, subprocess.SubprocessError):
        return False
    if result.returncode != 0:
        return False
    try:
        payload = json.loads(result.stdout)
    except ValueError:
        return False
    if not isinstance(payload, dict):
        return False
    status = payload.get("status")
    return isinstance(status, str) and status in ("ahead", "diverged")


def _positive_attempt(run: Any) -> int | None:
    if not isinstance(run, dict):
        return None
    attempt = run.get("run_attempt")
    return attempt if type(attempt) is int and attempt > 0 else None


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
        and _positive_attempt(run) is not None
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
    """Fetch all pages of queued/waiting/pending/requested/in_progress Queue Validation runs."""
    seen: dict[int, dict[str, Any]] = {}
    for status in REAPABLE_STATUSES:
        for page in range(1, MAX_RUN_PAGES + 1):
            path = (
                f"repos/{repository}/actions/workflows/{QUEUE_WORKFLOW_FILE}"
                f"/runs?event=merge_group&status={status}&per_page={RUN_PAGE_SIZE}&page={page}"
            )
            try:
                result = _gh_api(path, run_cmd=run_cmd)
            except (OSError, subprocess.SubprocessError):
                break
            if result.returncode != 0:
                break
            try:
                payload = json.loads(result.stdout)
            except ValueError:
                break
            rows = payload.get("workflow_runs")
            if not isinstance(rows, list):
                break
            for row in rows:
                if _is_candidate_run(row):
                    seen[row["id"]] = row
            if len(rows) < RUN_PAGE_SIZE:
                break
    return sorted(seen.values(), key=lambda item: item["id"])


def _refetch_run(
    repository: str,
    run_id: int,
    *,
    expected_branch: str,
    expected_sha: str,
    expected_attempt: int,
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
) -> dict[str, Any] | None:
    """Re-fetch exact run metadata immediately before cancelling; return None on any ambiguity."""
    if type(expected_attempt) is not int or expected_attempt <= 0:
        return None
    try:
        result = _gh_api(f"repos/{repository}/actions/runs/{run_id}", run_cmd=run_cmd)
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    try:
        fresh = json.loads(result.stdout)
    except ValueError:
        return None
    if not _is_candidate_run(fresh):
        return None
    fresh_attempt = _positive_attempt(fresh)
    if (
        fresh.get("id") != run_id
        or fresh.get("head_branch") != expected_branch
        or fresh.get("head_sha") != expected_sha
        or fresh_attempt != expected_attempt
    ):
        return None
    return fresh


def _cancel_cloudbuild_for_run(
    run_id: int,
    run_attempt: int,
    *,
    head_sha: str,
    active_shas: set[str] | frozenset[str] = frozenset(),
    token: str | None = None,
    opener: Callable[[urllib.request.Request], Any] | None = None,
) -> list[str]:
    """Best-effort cancel of owned Cloud Build jobs for an orphaned in_progress run.

    Never cancels builds whose tested SHA still has an active live queue ref or
    live workflow run (preserving adopted/attached builds for active consumers).
    """
    if not SHA_RE.fullmatch(head_sha) or head_sha in active_shas:
        return []
    access_token = token if token is not None else os.environ.get("CLOUDSDK_AUTH_ACCESS_TOKEN", "")
    if not access_token:
        return []
    open_url = opener or (lambda req: urllib.request.urlopen(req, timeout=15))  # noqa: S310
    tag = f"run-{run_id}-a{max(1, run_attempt)}"
    filter_expr = (
        f'tags="hussh-ci" AND tags="ev-merge_group" AND tags="{tag}" '
        'AND (status="WORKING" OR status="QUEUED" OR status="PENDING")'
    )
    cancelled: list[str] = []
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
    }
    for region in CLOUDBUILD_REGIONS:
        base = f"https://cloudbuild.googleapis.com/v1/projects/{CLOUDBUILD_PROJECT}/locations/{region}/builds"
        query = urllib.parse.urlencode({"filter": filter_expr, "pageSize": 100})
        try:
            with open_url(urllib.request.Request(f"{base}?{query}", headers=headers, method="GET")) as resp:
                payload = json.loads(resp.read().decode("utf-8") or "{}")
        except (OSError, ValueError, urllib.error.URLError):
            continue
        for build in payload.get("builds") or []:
            if not isinstance(build, dict):
                continue
            build_id = build.get("id")
            if not isinstance(build_id, str) or not re.fullmatch(r"[a-zA-Z0-9-]+", build_id):
                continue
            tags = build.get("tags")
            if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
                continue
            if tag not in tags or "hussh-ci" not in tags or "ev-merge_group" not in tags:
                continue
            run_tags = [t for t in tags if t.startswith("run-")]
            if run_tags != [tag]:
                continue
            sha_tags = [t.removeprefix("sha-") for t in tags if t.startswith("sha-")]
            if sha_tags != [head_sha] or any(s in active_shas for s in sha_tags):
                continue
            subs = build.get("substitutions")
            if isinstance(subs, dict) and "_SHA" in subs:
                if subs.get("_SHA") != head_sha or subs.get("_SHA") in active_shas:
                    continue
            try:
                req = urllib.request.Request(
                    f"{base}/{build_id}:cancel",
                    data=b"{}",
                    headers=headers,
                    method="POST",
                )
                with open_url(req):
                    cancelled.append(build_id)
            except (OSError, urllib.error.URLError):
                continue
    return cancelled


def reap_orphaned_runs(
    repository: str,
    *,
    apply: bool = False,
    repo_url: str | None = None,
    current_run_id: int | None = None,
    run_cmd: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run,
    cloudbuild_opener: Callable[[urllib.request.Request], Any] | None = None,
) -> dict[str, list[int]]:
    """Identify and optionally cancel orphaned queued or in-progress Queue Validation runs."""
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

    # Track every SHA that still has a live queue ref or non-orphaned run so
    # Cloud Build cancellation never disrupts an active attached consumer.
    active_shas: set[str] = set(live_refs.values())
    for run in runs:
        head_ref = f"refs/heads/{run['head_branch']}"
        if (current_run_id is not None and run["id"] == current_run_id) or (
            live_refs.get(head_ref) == run["head_sha"]
        ):
            active_shas.add(run["head_sha"])

    for run in runs:
        run_id = run["id"]
        if current_run_id is not None and run_id == current_run_id:
            summary["skipped_live"].append(run_id)
            continue
        head_ref = f"refs/heads/{run['head_branch']}"
        head_sha = run["head_sha"]
        if live_refs.get(head_ref) == head_sha:
            summary["skipped_live"].append(run_id)
            continue
        if not ref_is_positively_superseded(remote, head_ref, head_sha, run_cmd=run_cmd):
            summary["skipped_unproven"].append(run_id)
            continue
        if not commit_proven_unmerged_in_target(
            repository, run["head_branch"], head_sha, run_cmd=run_cmd
        ):
            summary["skipped_unproven"].append(run_id)
            continue
        if not apply:
            summary["would_cancel"].append(run_id)
            continue
        listed_attempt = _positive_attempt(run)
        if listed_attempt is None:
            summary["skipped_unproven"].append(run_id)
            continue
        fresh = _refetch_run(
            repository,
            run_id,
            expected_branch=run["head_branch"],
            expected_sha=head_sha,
            expected_attempt=listed_attempt,
            run_cmd=run_cmd,
        )
        if fresh is None:
            summary["skipped_unproven"].append(run_id)
            continue
        if not ref_is_positively_superseded(remote, head_ref, head_sha, run_cmd=run_cmd):
            summary["skipped_unproven"].append(run_id)
            continue
        if not commit_proven_unmerged_in_target(
            repository, fresh["head_branch"], head_sha, run_cmd=run_cmd
        ):
            summary["skipped_unproven"].append(run_id)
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
            if fresh.get("status") == "in_progress":
                fresh_attempt = _positive_attempt(fresh)
                if fresh_attempt is not None:
                    _cancel_cloudbuild_for_run(
                        run_id,
                        fresh_attempt,
                        head_sha=head_sha,
                        active_shas=active_shas,
                        opener=cloudbuild_opener,
                    )
        else:
            summary["cancel_failed"].append(run_id)
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Cancel orphaned runs")
    args = parser.parse_args()
    repository = os.environ.get("GITHUB_REPOSITORY", REPOSITORY)
    event_name = os.environ.get("GITHUB_EVENT_NAME")
    if event_name is not None and event_name not in SUPPORTED_EVENTS:
        print(f"Skipping orphan reap for unsupported event {event_name!r}.", file=sys.stderr)
        return 1
    raw_run_id = os.environ.get("GITHUB_RUN_ID", "").strip()
    current_run_id = int(raw_run_id) if raw_run_id.isdigit() and int(raw_run_id) > 0 else None
    try:
        summary = reap_orphaned_runs(repository, apply=args.apply, current_run_id=current_run_id)
    except ValueError as error:
        print(f"Queue orphan reaper refused: {error}", file=sys.stderr)
        return 1
    print(json.dumps(summary, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
