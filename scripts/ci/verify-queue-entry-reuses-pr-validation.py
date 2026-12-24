#!/usr/bin/env python3
"""Read exact PR validation attempts for combined-result queue admission.

The current queue owner is queue_combined_result.py. It validates every queued
member and reruns affected checks when retained evidence cannot prove the new
combined inputs. This module supplies its bounded attempt/gate readers and
preserves the legacy identical-tree CLI for historical callers. Branch age alone
is not a merge refusal; this legacy reuse path only accepts identical trees.

Missing, cancelled, failed or replaced required evidence never grants clearance.
Run --self-test for the import-free decision checks.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime

PR_VALIDATION_WORKFLOW_PATH = ".github/workflows/ci.yml"
PR_VALIDATION_WORKFLOW_NAME = "PR Validation"
GATE_JOB_NAME = "CI Status Gate"
QUEUE_REF_RE = re.compile(r"^(?:refs/heads/)?gh-readonly-queue/.+/pr-(\d+)-[0-9a-f]{40}$")


class QueueEntryRejected(Exception):
    """The merge group cannot reuse a PR Validation result."""


@dataclass(frozen=True)
class WorkflowRun:
    run_id: int
    path: str
    name: str
    event: str
    head_sha: str
    status: str
    conclusion: str
    created_at: str
    attempt: int
    started_at: str
    updated_at: str


def parse_pr_number(head_ref: str) -> int:
    match = QUEUE_REF_RE.match(head_ref.strip())
    if not match:
        raise QueueEntryRejected(
            f"merge-group head ref {head_ref!r} does not name a single queued PR "
            "(expected gh-readonly-queue/<base>/pr-<N>-<sha>)"
        )
    return int(match.group(1))


def require_identical_trees(merge_group_tree: str, pr_head_tree: str, pr_number: int) -> None:
    if not merge_group_tree or merge_group_tree != pr_head_tree:
        raise QueueEntryRejected(
            f"the merge group's content differs from PR #{pr_number}'s head, so PR Validation "
            "never ran on it. Update the PR branch from its base, let PR Validation go green, "
            "and re-queue. (This also happens when another entry is queued ahead of it.)"
        )


def latest_pr_validation_run(runs: list[WorkflowRun], pr_head_sha: str) -> WorkflowRun:
    candidates = [
        run
        for run in runs
        if run.path == PR_VALIDATION_WORKFLOW_PATH
        and run.event == "pull_request"
        and run.head_sha == pr_head_sha
        and (run.name == PR_VALIDATION_WORKFLOW_NAME or run.name.startswith("PR #"))
    ]
    if not candidates:
        raise QueueEntryRejected(f"no PR Validation run exists for PR head {pr_head_sha}")
    # Reruns retain their original run ID and creation time. A later attempt of
    # an older run must supersede newer green evidence, including while pending.
    def chronology(run):
        try:
            values = [datetime.fromisoformat(value.replace("Z", "+00:00"))
                      for value in (run.started_at, run.updated_at)]
            if type(run.attempt) is not int or run.attempt < 1 or any(v.tzinfo is None for v in values):
                raise ValueError("missing current attempt")
            if values[1] < values[0]:
                raise ValueError("attempt update precedes start")
            return values[0], run.run_id
        except (AttributeError, TypeError, ValueError):
            raise QueueEntryRejected("PR validation attempt chronology is unavailable") from None

    return max(candidates, key=chronology)


def validation_runs(payload: dict) -> list[WorkflowRun]:
    rows = payload.get("workflow_runs")
    if (not isinstance(rows, list) or type(payload.get("total_count")) is not int
            or payload["total_count"] != len(rows) or len(rows) > 100):
        raise QueueEntryRejected("Validation-run inventory is incomplete")
    return [
        WorkflowRun(
            run_id=int(item["id"]), path=str(item.get("path", "")).split("@", 1)[0],
            name=str(item.get("name", "")), event=str(item.get("event", "")),
            head_sha=str(item.get("head_sha", "")), status=str(item.get("status", "")),
            conclusion=str(item.get("conclusion", "")), created_at=str(item.get("created_at", "")),
            attempt=item.get("run_attempt"), started_at=str(item.get("run_started_at", "")),
            updated_at=str(item.get("updated_at", "")),
        ) for item in rows
    ]


def require_unchanged_authority(run: WorkflowRun, current: list[WorkflowRun], sha: str) -> None:
    if latest_pr_validation_run(current, sha) != run:
        raise QueueEntryRejected("Competing validation attempt changed during queue admission")


def require_gate_success(run: WorkflowRun, jobs: list[dict]) -> None:
    if run.status != "completed":
        raise QueueEntryRejected(
            f"PR Validation run {run.run_id} is still {run.status}; wait for it before queueing"
        )
    if run.conclusion != "success":
        gate_present = any(job.get("name") == GATE_JOB_NAME for job in jobs)
        suffix = ("inspect the failed jobs before retrying" if gate_present else
                  "its final status gate is missing; execution is incomplete, not successful")
        raise QueueEntryRejected(
            f"PR Validation run {run.run_id} concluded {run.conclusion or 'unknown'}; {suffix}"
        )
    gates = [job for job in jobs if job.get("name") == GATE_JOB_NAME]
    if len(gates) != 1:
        raise QueueEntryRejected(f"PR Validation run {run.run_id} has no {GATE_JOB_NAME} job")
    conclusions = {str(job.get("conclusion")) for job in gates}
    if conclusions != {"success"}:
        raise QueueEntryRejected(
            f"{GATE_JOB_NAME} in PR Validation run {run.run_id} concluded "
            f"{', '.join(sorted(conclusions))}, not success"
        )


def _run(*args: str) -> str:
    # Fixed argv (gh/git with values from the merge_group event), never a shell.
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout.strip()  # noqa: S603


def _gh_json(path: str) -> dict:
    return json.loads(_run("gh", "api", "-H", "Accept: application/vnd.github+json", path))


def verify(repo: str, head_ref: str, merge_group_sha: str) -> str:
    pr_number = parse_pr_number(head_ref)
    pull = _gh_json(f"repos/{repo}/pulls/{pr_number}")
    pr_head_sha = str(pull["head"]["sha"])

    _run("git", "fetch", "--no-tags", "--quiet", "origin", f"+refs/pull/{pr_number}/head:refs/remotes/origin/pr-head")
    fetched = _run("git", "rev-parse", "refs/remotes/origin/pr-head")
    if fetched != pr_head_sha:
        raise QueueEntryRejected(
            f"PR #{pr_number} head moved while queued ({fetched} vs {pr_head_sha}); re-queue it"
        )
    require_identical_trees(
        _run("git", "rev-parse", f"{merge_group_sha}^{{tree}}"),
        _run("git", "rev-parse", f"{pr_head_sha}^{{tree}}"),
        pr_number,
    )

    payload = _gh_json(
        f"repos/{repo}/actions/runs?head_sha={pr_head_sha}&event=pull_request&per_page=100"
    )
    runs = validation_runs(payload)
    run = latest_pr_validation_run(runs, pr_head_sha)
    inventory = _gh_json(f"repos/{repo}/actions/runs/{run.run_id}/attempts/{run.attempt}/jobs?per_page=100")
    jobs = inventory.get("jobs")
    if (not isinstance(jobs, list) or type(inventory.get("total_count")) is not int
            or inventory["total_count"] != len(jobs) or len(jobs) > 100):
        raise QueueEntryRejected("Current-attempt job inventory is incomplete")
    require_gate_success(run, jobs)
    current = _gh_json(f"repos/{repo}/actions/runs/{run.run_id}")
    if any(current.get(key) != expected for key, expected in {
        "id": run.run_id, "run_attempt": run.attempt, "head_sha": run.head_sha,
        "status": "completed", "conclusion": "success",
        "run_started_at": run.started_at, "updated_at": run.updated_at,
    }.items()) or _gh_json(f"repos/{repo}/pulls/{pr_number}")["head"]["sha"] != pr_head_sha:
        raise QueueEntryRejected("PR head or validation attempt changed during queue admission")
    require_unchanged_authority(run, validation_runs(_gh_json(
        f"repos/{repo}/actions/runs?head_sha={pr_head_sha}&event=pull_request&per_page=100"
    )), pr_head_sha)
    return (
        f"PR #{pr_number}: merge group {merge_group_sha} has the same tree as PR head "
        f"{pr_head_sha}, whose PR Validation run {run.run_id} passed {GATE_JOB_NAME}."
    )


def _expect(condition: bool, message: str) -> None:
    # Not `assert`: `python -O` strips asserts, and a self-test must not pass vacuously.
    if not condition:
        raise AssertionError(message)


def _attempt_order_self_test(run, older, newer, sha) -> WorkflowRun:
    rerun = run(1, older.created_at, attempt=2, status="in_progress",
                started_at="2026-09-03T00:00:00Z", updated_at="2026-09-03T00:00:00Z")
    _expect(latest_pr_validation_run([rerun, newer], sha) == rerun,
            "later rerun of an older run supersedes newer green evidence")
    late_completion = run(1, older.created_at, updated_at="2026-09-03T00:00:00Z")
    newer_failure = run(2, newer.created_at, conclusion="failure")
    _expect(latest_pr_validation_run([late_completion, newer_failure], sha) == newer_failure,
            "older run finishing later cannot hide a newer failed attempt")
    try:
        require_unchanged_authority(newer, [rerun, newer], sha)
    except QueueEntryRejected:
        pass
    else:
        raise AssertionError("accepted a competing attempt appearing during admission")
    for bad in (run(1, older.created_at, attempt=0), run(1, older.created_at, updated_at="")):
        try:
            latest_pr_validation_run([bad, newer], sha)
        except QueueEntryRejected:
            pass
        else:
            raise AssertionError("accepted unverifiable attempt chronology")
    return rerun


def self_test() -> int:
    sha = "a" * 40
    _expect(parse_pr_number(f"refs/heads/gh-readonly-queue/main/pr-7140-{sha}") == 7140, "main queue ref")
    _expect(
        parse_pr_number(f"gh-readonly-queue/integration/pr-train/pr-12-{sha}") == 12,
        "pr-train queue ref",
    )
    for base in ("dev", "uat"):
        _expect(parse_pr_number(f"refs/heads/gh-readonly-queue/{base}/pr-12-{sha}") == 12,
                f"{base} queue ref")
    for bad in ("refs/heads/main", f"gh-readonly-queue/main/pr-x-{sha}", "gh-readonly-queue/main/pr-1-abc"):
        try:
            parse_pr_number(bad)
        except QueueEntryRejected:
            pass
        else:
            raise AssertionError(f"accepted non-queue ref {bad!r}")

    require_identical_trees("t1", "t1", 1)
    for merge_tree, head_tree in (("t1", "t2"), ("", "")):
        try:
            require_identical_trees(merge_tree, head_tree, 1)
        except QueueEntryRejected:
            pass
        else:
            raise AssertionError("accepted a merge group whose content CI never saw")

    def run(run_id: int, created: str, **overrides: str) -> WorkflowRun:
        fields = {
            "path": PR_VALIDATION_WORKFLOW_PATH,
            "name": PR_VALIDATION_WORKFLOW_NAME,
            "event": "pull_request",
            "head_sha": sha,
            "status": "completed",
            "conclusion": "success",
            "attempt": 1,
            "started_at": created,
            "updated_at": created,
        }
        fields.update(overrides)
        return WorkflowRun(run_id=run_id, created_at=created, **fields)  # type: ignore[arg-type]

    older, newer = run(1, "2026-09-01T00:00:00Z"), run(2, "2026-09-02T00:00:00Z")
    decoys = [
        run(9, "2026-09-09T00:00:00Z", path=".github/workflows/queue-validation.yml"),
        run(8, "2026-09-09T00:00:00Z", event="workflow_dispatch"),
        run(7, "2026-09-09T00:00:00Z", head_sha="b" * 40),
    ]
    _expect(latest_pr_validation_run([older, newer, *decoys], sha) == newer, "newest PR Validation run wins")
    descriptive = run(10, "2026-09-03T00:00:00Z", name="PR #11441 · dev · ci(governance): run-name")
    _expect(
        latest_pr_validation_run([older, newer, descriptive, *decoys], sha) == descriptive,
        "descriptive PR run-name on canonical ci.yml pull_request run is accepted",
    )
    rerun = _attempt_order_self_test(run, older, newer, sha)
    try:
        latest_pr_validation_run(decoys, sha)
    except QueueEntryRejected:
        pass
    else:
        raise AssertionError("accepted a run that is not PR Validation on this head")

    require_gate_success(newer, [{"name": GATE_JOB_NAME, "conclusion": "success"}])
    rejections = (
        (newer, [{"name": GATE_JOB_NAME, "conclusion": "failure"}]),
        (newer, [{"name": GATE_JOB_NAME, "conclusion": "skipped"}]),
        (newer, [{"name": "Protocol (Python)", "conclusion": "success"}]),
        (newer, []),
        (run(3, "2026-09-03T00:00:00Z", status="in_progress"), [{"name": GATE_JOB_NAME, "conclusion": "success"}]),
        (rerun, [{"name": GATE_JOB_NAME, "conclusion": "success"}]),
        (run(3, newer.created_at, conclusion="failure"), [{"name": GATE_JOB_NAME, "conclusion": "success"}]),
        (newer, [{"name": GATE_JOB_NAME, "conclusion": "success"}] * 2),
    )
    for candidate, jobs in rejections:
        try:
            require_gate_success(candidate, jobs)
        except QueueEntryRejected:
            pass
        else:
            raise AssertionError(f"accepted gate jobs {jobs!r} on run status {candidate.status}")

    try:
        require_gate_success(run(3, newer.created_at, conclusion="failure"), [])
    except QueueEntryRejected as error:
        _expect("concluded failure" in str(error) and "final status gate is missing" in str(error),
                "a completed incomplete run is not reported as still running")
    else:
        raise AssertionError("accepted incomplete failed execution")

    print("verify-queue-entry-reuses-pr-validation self-test passed.")
    return 0


def main() -> int:
    if "--self-test" in sys.argv[1:]:
        return self_test()
    repo = os.environ["GITHUB_REPOSITORY"]
    head_ref = os.environ["MERGE_GROUP_HEAD_REF"]
    merge_group_sha = os.environ["MERGE_GROUP_HEAD_SHA"]
    try:
        print(verify(repo, head_ref, merge_group_sha))
    except QueueEntryRejected as rejected:
        print(f"::error::Queue entry rejected: {rejected}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
