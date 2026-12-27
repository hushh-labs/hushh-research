#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Current team authority for new operations; historical receipts keep their policy.

Only the Main-owned broker receives the App token. Explicit operation and queue requests use the existing protected Main broker.
There is no automatic PR observer or roster export; membership is never written.
"""

from __future__ import annotations

import copy
from datetime import datetime, timezone
from pathlib import Path
import sys
import json
import os
import re
import subprocess
import time
import urllib.request
import urllib.error

from github_security_authority import NoRedirect, Refused, UnavailableRead, retry_read

REPOSITORY = "hushh-labs/hushh-research"
WORKFLOW = ".github/workflows/deployment-security.yml"
POLICY_PATH = Path(__file__).resolve().parents[2] / "config/ci-governance.json"
DEFAULT_OWNER_RING_TEAMS = ("pipeline-editors", "deploy-production")
TEAM_IDS = {
    "allowed-maintainers-to-approve": 17036409,
    "pipeline-editors": 19355842,
    "deploy-dev": 19355843,
    "deploy-uat": 19355844,
    "deploy-production": 19355846,
}
LOGIN = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}")
# A normal download finishes well inside one attempt. Both together fit the five minute job.
FETCH_ATTEMPTS = 2
FETCH_TIMEOUT_SECONDS = 90
HEAD_SHA_EMPTY_RETRY_DELAYS = (1, 2, 4)
AUTHORITY_WAIT_SECONDS = 420
AUTHORITY_QUEUE_WAIT_SECONDS = 1800
_QUEUED_RUN_STATUSES = frozenset({"queued", "pending", "waiting", "requested"})
_ACTIVE_QUEUE_RUN_STATUSES = _QUEUED_RUN_STATUSES | frozenset({"in_progress"})
_STRUCTURED_REFUSAL_NAMES = frozenset({
    "QueueEntryRejected",
    "PolicyError",
    "GuardResolutionError",
})


def _reraise_structured_refusal(error, queue_refused):
    if isinstance(error, queue_refused) or type(error).__name__ in _STRUCTURED_REFUSAL_NAMES:
        raise Refused(str(error)) from None


class PendingObservation(Refused):
    """The exact Main publication has not completed; bounded read retry is safe."""


def require(condition, message):
    if not condition:
        raise Refused(message)


def cli_read(path):
    return retry_read(lambda: _cli_read(path))


def _cli_read(path):
    try:
        result = subprocess.run(
            ["gh", "api", path], capture_output=True, text=True, timeout=30
        )
    except subprocess.TimeoutExpired:
        raise UnavailableRead() from None
    except OSError:
        raise Refused("Team authority CLI is unavailable") from None
    require(len(result.stdout) <= 2 * 1024 * 1024, "Team authority API response exceeded its bound")
    if result.returncode != 0:
        match = re.search(r"\bHTTP (\d{3})\b", result.stderr or "")
        status = int(match[1]) if match else None
        if result.returncode != 4 and status in {None, 404, 408, 429, 500, 502, 503, 504}:
            raise UnavailableRead(status)
        detail = f"HTTP {status}" if status is not None else "CLI authentication"
        raise Refused(f"Team authority API read refused ({detail})")
    try:
        return json.loads(result.stdout)
    except (ValueError, UnicodeError):
        raise Refused("Team authority API response is malformed") from None


def team_reader(token):
    require(bool(token), "Read-only membership App token is unavailable")

    def read_once(path):
        require(
            path.startswith("orgs/hushh-labs/teams/")
            and ".." not in path
            and "#" not in path,
            "Membership request left its boundary",
        )
        request = urllib.request.Request(
            "https://api.github.com/" + path,
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        try:
            with urllib.request.build_opener(NoRedirect).open(
                request, timeout=20
            ) as response:
                raw = response.read(256 * 1024 + 1)
        except urllib.error.HTTPError as error:
            error.close()
            if error.code in {500, 502, 503, 504}:
                raise UnavailableRead(error.code) from None
            raise Refused(
                f"Membership lookup refused (HTTP {error.code}); no authority granted"
            ) from None
        except (urllib.error.URLError, TimeoutError):
            raise Refused("Membership lookup failed; no authority granted") from None
        require(len(raw) <= 256 * 1024, "Membership response exceeded its bound")
        return json.loads(raw)

    return lambda path: retry_read(lambda: read_once(path))


def require_owner_ring_ceiling(policy, teams):
    auth = (policy or {}).get("authorization") if isinstance(policy, dict) else None
    if not isinstance(auth, dict) or "owner_ring_ceiling_users" not in auth:
        return
    raw_ceiling = auth.get("owner_ring_ceiling_users")
    require(
        isinstance(raw_ceiling, list)
        and bool(raw_ceiling)
        and all(
            isinstance(user, str) and LOGIN.fullmatch(user)
            for user in raw_ceiling
        )
        and len({user.lower() for user in raw_ceiling}) == len(raw_ceiling),
        "Committed owner-ring ceiling is missing or malformed",
    )
    raw_teams = auth.get("owner_ring_teams", list(DEFAULT_OWNER_RING_TEAMS))
    require(
        isinstance(raw_teams, list)
        and set(DEFAULT_OWNER_RING_TEAMS) <= set(raw_teams)
        and set(raw_teams) <= set(TEAM_IDS),
        "Committed owner-ring teams must cover pipeline-editors and deploy-production",
    )
    ceiling = set(raw_ceiling)
    for slug in raw_teams:
        require(
            set(teams[slug]) <= ceiling,
            "Owner/production team authority exceeds committed ceiling",
        )


def require_team_invariants(teams, policy=None):
    require(set(teams) == set(TEAM_IDS), "Team authority is incomplete")
    maintainers = set(teams["allowed-maintainers-to-approve"])
    require(
        all(set(users) <= maintainers for users in teams.values()),
        "Deployment/protected authority exceeds the maintainer team",
    )
    require_owner_ring_ceiling(policy, teams)


def read_teams(read, *, policy=None):
    result = {}
    for slug, identity in TEAM_IDS.items():
        prefix = f"orgs/hushh-labs/teams/{slug}"
        team = read(prefix)
        require(
            isinstance(team, dict)
            and team.get("id") == identity
            and team.get("slug") == slug
            and team.get("parent") is None,
            "Team identity or inherited authority changed",
        )
        members = read(prefix + "/members?per_page=100")
        require(
            isinstance(members, list) and 0 < len(members) < 100,
            "Team member inventory is empty or incomplete",
        )
        users, ids = [], set()
        for member in members:
            require(
                isinstance(member, dict)
                and member.get("type") == "User"
                and LOGIN.fullmatch(str(member.get("login", "")))
                and type(member.get("id")) is int
                and member["id"] > 0
                and member["id"] not in ids,
                "Team member identity is malformed",
            )
            users.append(member["login"])
            ids.add(member["id"])
        require(
            len({user.lower() for user in users}) == len(users),
            "Team contains duplicate identities",
        )
        result[slug] = sorted(users)
    require_team_invariants(result, policy=policy)
    return result


def project_policy(policy, teams):
    """Project current teams into existing interfaces, never mutate their roster."""
    require(set(teams) == set(TEAM_IDS), "Team authority is incomplete")
    require_owner_ring_ceiling(policy, teams)
    result = copy.deepcopy(policy)
    owners, production = teams["pipeline-editors"], teams["deploy-production"]
    result["main"].update(
        merge_users=list(production),
        protected_pipeline_edit_users=list(owners),
        review_bypass_users=list(owners),
        merge_queue_bypass_users=list(owners),
    )
    for lane in ("pr_train", "uat_merge"):
        result[lane]["review_bypass_users"] = list(teams["allowed-maintainers-to-approve"])
        if "protected_pipeline_edit_users" in result[lane]:
            result[lane]["protected_pipeline_edit_users"] = list(owners)
    for lane in ("dev", "uat", "production"):
        result[lane]["manual_dispatch_users"] = list(teams[f"deploy-{lane}"])
    return result


def local_policy(policy, *, actor=None, read=cli_read):
    """Authenticate the human CLI; hosted jobs require Main-owned observations."""
    require(
        os.environ.get("GITHUB_ACTIONS") != "true",
        "Hosted authorization requires a verified Main-owned team observation",
    )
    observed = read("user")
    require(
        isinstance(observed, dict)
        and observed.get("type") == "User"
        and LOGIN.fullmatch(str(observed.get("login", ""))),
        "Authenticated operator identity is unavailable",
    )
    if actor is not None:
        require(
            actor == observed["login"],
            "Requested operator is not the authenticated CLI user",
        )
    return project_policy(policy, read_teams(read, policy=policy))


def enforced(policy):
    return policy.get("authorization", {}).get("mode") == "enforce"


def encode_binding(source, producer):
    """GitHub stores at most 255 external-id characters; never put labels here."""
    kind = {
        SOURCE_WORKFLOWS["PR Validation"]: "pr",
        SOURCE_WORKFLOWS["Queue Validation"]: "queue",
    }[source["workflow"]]
    value = json.dumps(
        [
            1,
            source["run_id"],
            source["attempt"],
            source["sha"],
            kind,
            producer["run_id"],
            producer["attempt"],
            producer["sha"],
        ],
        separators=(",", ":"),
    )
    require(len(value) <= 255, "Team binding exceeds GitHub's storage limit")
    return value


def decode_binding(value):
    try:
        raw = json.loads(value)
        if isinstance(raw, dict):  # Complete historical observations stay readable.
            return raw
        require(
            isinstance(raw, list)
            and len(raw) == 8
            and raw[0] == 1
            and raw[4] in {"pr", "queue"}
            and all(type(raw[i]) is int and raw[i] > 0 for i in (1, 2, 5, 6))
            and all(SHA.fullmatch(str(raw[i])) for i in (3, 7)),
            "Team check binding is malformed",
        )
        return {
            "source": {
                "run_id": raw[1],
                "attempt": raw[2],
                "sha": raw[3],
                "workflow": SOURCE_WORKFLOWS[
                    "PR Validation" if raw[4] == "pr" else "Queue Validation"
                ],
            },
            "producer": {
                "run_id": raw[5],
                "attempt": raw[6],
                "sha": raw[7],
                "workflow": WORKFLOW,
            },
        }
    except (ValueError, TypeError, IndexError):
        raise Refused("Team check binding is malformed") from None


def main_publication(read, producer, *, archive=None, allow_failed_observation=False):
    """Verify a completed Main job and its exact immutable publication artifact."""
    from github_security_receipt import archive_read, unpack

    prefix = f"repos/{REPOSITORY}"
    run = read(f"{prefix}/actions/runs/{producer['run_id']}")
    workflow = read(f"{prefix}/actions/workflows/deployment-security.yml")
    require(
        run.get("id") == producer["run_id"]
        and run.get("run_attempt") == producer["attempt"]
        and run.get("head_sha") == producer["sha"]
        and run.get("workflow_id") == workflow.get("id")
        and workflow.get("path") == WORKFLOW
        and run.get("path", "").split("@", 1)[0] == WORKFLOW
        and run.get("head_branch") == "main"
        and run.get("event") == "workflow_run"
        and all(
            run.get(key, {}).get("full_name") == REPOSITORY
            for key in ("repository", "head_repository")
        ),
        "Team check lacks its exact Main-owned producer",
    )
    if run.get("status") != "completed":
        raise PendingObservation("Waiting for Main's publication receipt")
    required_result = (
        "failure"
        if allow_failed_observation and run.get("conclusion") == "failure"
        else "success"
    )
    require(run.get("conclusion") == required_result, "Main team authorization failed")
    ancestry = read(f"{prefix}/compare/{producer['sha']}...main?per_page=1&page=2")
    require(
        ancestry.get("status") in {"identical", "ahead"}
        and ancestry.get("merge_base_commit", {}).get("sha") == producer["sha"],
        "Team producer revision is outside Main",
    )
    jobs = read(
        f"{prefix}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100"
    )
    job_rows = jobs.get("jobs", [])
    require(
        jobs.get("total_count") == len(job_rows) <= 100
        and sum(
            row.get("name") == "Verify live team authority"
            and row.get("conclusion") == required_result
            and row.get("status") == "completed"
            and row.get("run_id") == run["id"]
            and row.get("run_attempt") == run["run_attempt"]
            for row in job_rows
        )
        == 1,
        "Main membership job did not pass on the recorded attempt",
    )
    result = read(f"{prefix}/actions/runs/{run['id']}/artifacts?per_page=100")
    artifacts = result.get("artifacts", [])
    require(
        type(result.get("total_count")) is int
        and result["total_count"] == len(artifacts) <= 100,
        "Team artifact inventory is incomplete",
    )
    artifacts = [
        row
        for row in artifacts
        if row.get("name") == f"team-authorization-{run['id']}-{run['run_attempt']}"
    ]
    require(len(artifacts) == 1, "Exact team authority artifact is missing")
    artifact = artifacts[0]
    require(
        artifact.get("expired") is False
        and artifact.get("workflow_run", {}).get("id") == run["id"]
        and type(artifact.get("size_in_bytes")) is int
        and 0 < artifact["size_in_bytes"] <= 64 * 1024,
        "Team authority artifact ownership or size is invalid",
    )
    raw = (archive or archive_read)(artifact["id"])
    require(len(raw) == artifact["size_in_bytes"], "Team artifact size changed")
    receipt = unpack(
        raw, artifact.get("digest", ""), filename="team-authorization.json"
    )
    require(receipt.get("producer") == producer, "Main publication producer changed")
    require(
        required_result != "failure" or receipt.get("state") == "failure",
        "Failed Main execution is not a published failure observation",
    )
    require(
        read(f"{prefix}/actions/runs/{run['id']}") == run,
        "Main producer attempt changed",
    )
    return receipt, run


def consume_main(read, expected, *, state="success", archive=None):
    """Read the exact Main publication, never a same-name green aggregate.

    A source gate consumes its initial pending publication. Waiting there for
    terminal authorization would deadlock the completion worker. Admin consumes
    terminal success instead. Both prove immutable Main artifact provenance.
    """
    from github_security_receipt import timestamp

    require(state in {"in_progress", "success"}, "Invalid authority phase")
    source = source_identity(read, expected)
    identity = {
        "run_id": source["id"],
        "attempt": source["run_attempt"],
        "sha": source["head_sha"],
        "workflow": source["path"].split("@", 1)[0],
    }
    prefix = f"repos/{REPOSITORY}"
    inventory = read(
        f"{prefix}/commits/{source['head_sha']}/check-runs?check_name=Team%20Authorization%20Gate&filter=all&per_page=100"
    )
    rows = inventory.get("check_runs", [])
    require(
        type(inventory.get("total_count")) is int
        and inventory["total_count"] == len(rows) <= 100,
        "Team check inventory is incomplete",
    )
    matches = [
        row
        for row in rows
        if row.get("name") == CHECK and row.get("app", {}).get("id") == 15368
    ]
    if not matches:
        raise PendingObservation(
            "Waiting for Main's exact-attempt authority publication"
        )
    require(len(matches) == 1, "Team authority checks are ambiguous")
    check = matches[0]
    try:
        binding = decode_binding(check.get("external_id", ""))
    except (ValueError, TypeError):
        raise Refused("Team check binding is malformed") from None
    if binding.get("source") != identity:
        raise PendingObservation(
            "Waiting for Main to replace the previous source attempt"
        )
    producer = binding.get("producer", {})
    require(
        type(producer.get("run_id")) is int
        and producer["run_id"] > 0
        and type(producer.get("attempt")) is int
        and producer["attempt"] > 0
        and producer.get("workflow") == WORKFLOW
        and SHA.fullmatch(str(producer.get("sha", ""))),
        "Team authority producer binding is malformed",
    )
    receipt, run = main_publication(read, producer, archive=archive)
    require(
        receipt.get("schema_version") == 1
        and receipt.get("source") == identity
        and receipt.get("producer") == producer
        and receipt.get("check_id") == check.get("id")
        and receipt.get("state") == state
        and check.get("head_sha") == identity["sha"]
        and check.get("details_url")
        == f"https://github.com/{REPOSITORY}/actions/runs/{run['id']}"
        and check.get("status")
        == ("in_progress" if state == "in_progress" else "completed")
        and (state == "in_progress" or check.get("conclusion") == "success")
        and timestamp(run["run_started_at"])
        <= timestamp(receipt["recorded_at"])
        <= timestamp(run["updated_at"]),
        "Team authority receipt or phase does not match",
    )
    require(
        source_identity(read, expected) == source
        and read(f"{prefix}/actions/runs/{run['id']}") == run,
        "Team/source attempt changed during receipt verification",
    )
    return receipt


def await_start(env, *, read=cli_read, monotonic=None, sleep=None):
    import time

    monotonic, sleep = monotonic or time.monotonic, sleep or time.sleep
    require(
        env.get("GITHUB_ACTIONS") == "true"
        and env.get("GITHUB_REPOSITORY") == REPOSITORY
        and env.get("GITHUB_EVENT_NAME") in {"pull_request", "merge_group"},
        "Team startup barrier requires the actual validation operation",
    )
    expected = {
        "id": int(env["GITHUB_RUN_ID"]),
        "run_attempt": int(env["GITHUB_RUN_ATTEMPT"]),
    }
    run = read(f"repos/{REPOSITORY}/actions/runs/{expected['id']}")
    require(
        run.get("event") == env["GITHUB_EVENT_NAME"]
        and (
            run["event"] == "pull_request"
            or run.get("head_sha") == env.get("GITHUB_SHA")
        ),
        "Validation event or queue source changed",
    )
    # PR GITHUB_SHA is the tested merge commit; the check belongs to the PR head.
    expected["head_sha"] = run.get("head_sha")
    deadline = monotonic() + 120
    while True:
        try:
            return consume_main(read, expected, state="in_progress")
        except PendingObservation:
            if monotonic() >= deadline:
                raise Refused(
                    "Main authority publication did not arrive; retry the failed validation after repairing its worker"
                ) from None
            sleep(5)


CHECK = "Team Authorization Gate"
SOURCE_WORKFLOWS = {
    "PR Validation": ".github/workflows/ci.yml",
    "Queue Validation": ".github/workflows/queue-validation.yml",
}
SOURCE_WORKFLOW_EVENTS = {
    (".github/workflows/ci.yml", "pull_request"): ".github/workflows/ci.yml",
    (".github/workflows/queue-validation.yml", "merge_group"): ".github/workflows/queue-validation.yml",
}
SHA = re.compile(r"[0-9a-f]{40}")


def source_identity(read, expected, *, sleep=time.sleep):
    """Resolve the current attempt; event fields alone never grant authority."""
    require(
        isinstance(expected, dict)
        and type(expected.get("id")) is int
        and type(expected.get("run_attempt")) is int,
        "Source validation identity is missing",
    )
    run = read(f"repos/{REPOSITORY}/actions/runs/{expected['id']}")
    run_path = str(run.get("path", "")).split("@", 1)[0]
    path = SOURCE_WORKFLOW_EVENTS.get((run_path, run.get("event")))
    require(
        path is not None
        and run.get("repository", {}).get("full_name") == REPOSITORY
        and SHA.fullmatch(str(run.get("head_sha", "")))
        and run.get("id") == expected["id"]
        and run.get("run_attempt") == expected["run_attempt"]
        and run.get("head_sha") == expected.get("head_sha"),
        "Source workflow, repository, SHA or current attempt changed",
    )
    workflow = read(f"repos/{REPOSITORY}/actions/workflows/{path.rsplit('/', 1)[1]}")
    require(
        workflow.get("path") == path and workflow.get("id") == run.get("workflow_id"),
        "Source is not the canonical validation workflow",
    )
    inventory_path = (
        f"repos/{REPOSITORY}/actions/workflows/{path.rsplit('/', 1)[1]}"
        f"/runs?head_sha={run['head_sha']}&per_page=100"
    )
    candidates = []
    for attempt in range(len(HEAD_SHA_EMPTY_RETRY_DELAYS) + 1):
        inventory = read(inventory_path)
        rows = inventory.get("workflow_runs", [])
        require(
            type(inventory.get("total_count")) is int
            and inventory["total_count"] == len(rows) <= 100,
            "Validation attempt inventory is incomplete",
        )
        candidates = [
            row
            for row in rows
            if row.get("event") == run["event"]
            and row.get("head_sha") == run["head_sha"]
            and row.get("path", "").split("@", 1)[0] == path
        ]
        # Direct ID lookup above already proved run["id"] exists; an empty list
        # or one omitting run["id"] is a transient head_sha index lag.
        if candidates and any(row.get("id") == run["id"] for row in candidates):
            break
        if attempt < len(HEAD_SHA_EMPTY_RETRY_DELAYS):
            sleep(HEAD_SHA_EMPTY_RETRY_DELAYS[attempt])
    require(
        candidates
        and all(isinstance(row.get("run_started_at"), str) for row in candidates),
        "Current validation chronology is unavailable",
    )
    latest = max(
        candidates,
        key=lambda row: (row["run_started_at"], row["id"], row["run_attempt"]),
    )
    require(
        (latest["id"], latest["run_attempt"]) == (run["id"], run["run_attempt"]),
        "A newer validation attempt superseded this authorization",
    )
    return run


def validation_passed(read, run):
    require(
        run.get("status") == "completed" and run.get("conclusion") == "success",
        "Current source validation did not succeed",
    )
    jobs = read(
        f"repos/{REPOSITORY}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100"
    )
    rows = jobs.get("jobs", [])
    require(
        type(jobs.get("total_count")) is int
        and jobs["total_count"] == len(rows) <= 100,
        "Source job inventory is incomplete",
    )
    gates = [row for row in rows if row.get("name") == "CI Status Gate"]
    require(
        len(gates) == 1
        and gates[0].get("status") == "completed"
        and gates[0].get("conclusion") == "success"
        and gates[0].get("run_id") == run["id"]
        and gates[0].get("run_attempt") == run["run_attempt"],
        "Current source CI Status Gate is missing or unsuccessful",
    )


def fetch_objects(*revisions):
    require(
        revisions and all(SHA.fullmatch(str(value)) for value in revisions),
        "Immutable Git object identities are required",
    )
    command = ["git", "fetch", "--no-tags", "origin", *dict.fromkeys(revisions)]
    for attempt in range(FETCH_ATTEMPTS):
        try:
            subprocess.run(command, capture_output=True, check=True, timeout=FETCH_TIMEOUT_SECONDS)
            return
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
            reason = "timed out" if isinstance(error, subprocess.TimeoutExpired) else "failed"
            print(f"Git object download {reason}, attempt {attempt + 1} of {FETCH_ATTEMPTS}", file=sys.stderr)
    raise Refused(f"Git object download {reason} {FETCH_ATTEMPTS} times")


def authorize_pr(read, run, policy):
    import queue_combined_result as queue

    guard = queue._module("verify-protected-pipeline-edits.py", "team_protected_guard")
    # Read GitHub's current run association, not every PR sharing its commit.
    # The same branch/head may legitimately have PRs into multiple destinations.
    rows = run.get("pull_requests")
    if isinstance(rows, list) and not rows:
        fork_pr = queue._fork_pull_matches_run(REPOSITORY, run, run["head_sha"], read)
        require(fork_pr is not None, "Current validation run lacks its PR association")
        pr_number = fork_pr["number"]
    else:
        require(
            isinstance(rows, list) and 0 < len(rows) < 100,
            "Current validation run lacks its PR association",
        )
        matches = [row for row in rows if row.get("head", {}).get("sha") == run["head_sha"]]
        require(len(matches) == 1, "Validation must identify its exact PR")
        pr_number = matches[0]["number"]
    pr = read(f"repos/{REPOSITORY}/pulls/{pr_number}")
    branch = pr.get("base", {}).get("ref")
    require(
        pr.get("state") == "open"
        and pr.get("head", {}).get("sha") == run["head_sha"]
        and pr.get("base", {}).get("repo", {}).get("full_name") == REPOSITORY
        and pr.get("head", {}).get("repo", {}).get("full_name")
        == run.get("head_repository", {}).get("full_name")
        and pr.get("head", {}).get("ref") == run.get("head_branch"),
        "PR head, repository or destination changed",
    )
    if branch == "main":
        require(
            pr.get("user", {}).get("login") in policy["main"]["merge_users"],
            "Direct Main intake requires the production merger team",
        )
    head, base = run["head_sha"], pr["base"]["sha"]
    fetch_objects(base, head)
    authored = guard.authored_change_base(base, head, repository_root=Path.cwd())
    changed = queue.git(
        "diff", "--no-renames", "--name-only", authored, head
    ).splitlines()
    semantic = guard.semantic_pipeline_changes(
        changed, base=authored, head=head, authority=base, repository_root=Path.cwd()
    )
    protected = semantic or any(
        guard._matches(path, rule)
        for path in changed
        for rule in policy["main"]["protected_pipeline_paths"]
    )
    owners = policy["main"]["protected_pipeline_edit_users"]
    if protected and pr.get("user", {}).get("login") not in owners:
        require(
            guard._owner_approvals(REPOSITORY, pr["number"], head, owners, read=read),
            "Protected changes require a current-head pipeline-editor approval",
        )
    return {
        "kind": "pull_request",
        "number": pr["number"],
        "head": head,
        "base": base,
        "branch": branch,
    }


def authorize_queue(read, run, policy):
    import queue_combined_result as queue

    branch_ref = run.get("head_branch", "")
    matches = [
        branch
        for branch in queue.DESTINATIONS
        if branch_ref.startswith(f"gh-readonly-queue/{branch}/")
    ]
    require(len(matches) == 1, "Queue destination is ambiguous")
    branch = matches[0]
    remote = read(f"repos/{REPOSITORY}/git/ref/heads/{branch_ref}")
    require(
        remote.get("object", {}).get("sha") == run["head_sha"],
        "Queue ref was superseded",
    )
    base = read(f"repos/{REPOSITORY}/git/ref/heads/{branch}")["object"]["sha"]
    try:
        entries = queue.queue_entries(REPOSITORY, branch)
        heads = [entry.get("pullRequest", {}).get("headRefOid") for entry in entries]
        fetch_objects(base, run["head_sha"], *heads)
        included = queue.members(base, run["head_sha"], entries, branch)
        queue.authorize(
            REPOSITORY,
            branch,
            base,
            included,
            policy=policy,
            authority_revision=os.environ["GITHUB_SHA"],
        )
        state = {
            "repository": REPOSITORY,
            "branch": branch,
            "base": base,
            "head": run["head_sha"],
            "members": included,
        }
        queue.current_validations(state, read=read)
    except Exception as error:
        _reraise_structured_refusal(error, queue.Refused)
        raise
    # Predecessors in this group may land while it is checked. That moves the
    # destination to one of this group's own synthetic commits, never past the
    # group head; every member, including the landed ones, was authorized and
    # validated above. Any other motion still refuses.
    landed_prefix = {member["combined"] for member in included[:-1]}
    after = read(f"repos/{REPOSITORY}/git/ref/heads/{branch}")["object"]["sha"]
    require(
        (after == base or after in landed_prefix)
        and read(f"repos/{REPOSITORY}/git/ref/heads/{branch_ref}")["object"]["sha"]
        == run["head_sha"],
        "Destination or queue ref advanced during authorization",
    )
    return state


OPERATION_SURFACES = {
    ".github/workflows/capacity-maintenance.yml": {"uat", "production"},
    ".github/workflows/capacity-maintenance-clock.yml": {"uat", "production"},
    ".github/workflows/main-post-merge-smoke.yml": {"production"},
    ".github/workflows/provision-wallet-pass-certificate.yml": {"production"},
    ".github/workflows/validate-plg-source.yml": {"production"},
    ".github/workflows/validate-plg-frontend-source.yml": {"production"},
    ".github/workflows/verify-protected-lists.yml": {"uat"},
    ".github/workflows/deploy-production.yml": {"production"},
    ".github/workflows/deploy-uat.yml": {"uat", "production"},
    ".github/workflows/deploy-dev.yml": {"dev", "production"},
    ".github/workflows/deploy-personal-backend.yml": {"uat"},
    ".github/workflows/retire-legacy-uat-services.yml": {"uat"},
    ".github/workflows/retire-drive-workers.yml": {"uat", "production"},
    ".github/workflows/rollback.yml": {"uat", "production"},
    ".github/workflows/ship-ios-testflight.yml": {"uat"},
    ".github/workflows/release-ios-appstore.yml": {"production"},
    ".github/workflows/ship-android-playstore-v1.yml": {"production"},
    ".github/workflows/publish-hushh-mcp.yml": {"production"},
}


def operation_source(read, request):
    require(set(request) in ({"kind", "surface", "id", "run_attempt", "head_sha"},
                             {"kind", "surface", "id", "run_attempt", "head_sha", "protected"})
            and type(request.get("protected", False)) is bool
            and request["kind"] == "operation", "Malformed operation permission request")
    from github_security_authority import positive, SHA
    identifier, attempt = positive(request["id"], "operation run"), positive(request["run_attempt"], "operation attempt")
    run = read(f"repos/{REPOSITORY}/actions/runs/{identifier}")
    path = run.get("path", "").split("@", 1)[0]
    require(run.get("id") == identifier and run.get("run_attempt") == attempt
            and SHA.fullmatch(str(request["head_sha"])) and run.get("head_sha") == request["head_sha"]
            and run.get("status") == "in_progress" and run.get("head_branch") == "main"
            and run.get("event") in {"workflow_dispatch", "repository_dispatch"}
            and request["surface"] in OPERATION_SURFACES.get(path, set())
            and all(run.get(k, {}).get("full_name") == REPOSITORY for k in ("repository", "head_repository")),
            "Operation workflow, source, scope or attempt is not admitted")
    workflow = read(f"repos/{REPOSITORY}/actions/workflows/{path.rsplit('/', 1)[1]}")
    require(workflow.get("id") == run.get("workflow_id") and workflow.get("path") == path,
            "Operation is not the canonical workflow")
    ancestry = read(f"repos/{REPOSITORY}/compare/{request['head_sha']}...main?per_page=1&page=2")
    require(ancestry.get("status") in {"identical", "ahead"}
            and ancestry.get("merge_base_commit", {}).get("sha") == request["head_sha"],
            "Operation tooling is outside Main history")
    return run


def produce_operation_request(env, read, request, *, policy=None):
    from deployment_security import verify_run
    producer = verify_run(read, env, broker=True)
    run = operation_source(read, request)
    active_policy = (
        json.loads(POLICY_PATH.read_text(encoding="utf-8"))
        if policy is None
        else policy
    )
    member_read = team_reader(env.get("CI_TEAM_MEMBERS_TOKEN", ""))
    teams = read_teams(member_read)
    require_owner_ring_ceiling(active_policy, teams)
    admitted = set(teams[f"deploy-{request['surface']}"])
    for field in ("actor", "triggering_actor"):
        user = run.get(field, {})
        require(user.get("type") == "User" and type(user.get("id")) is int and user["id"] > 0
                and user.get("login") in admitted, "Current operation actor is outside its deployment team")
        if request.get("protected"):
            require(user["login"] in teams["pipeline-editors"],
                    "Emergency operation requires current pipeline-editor authority")
    rechecked = read_teams(member_read)
    require_owner_ring_ceiling(active_policy, rechecked)
    require(operation_source(read, request) == run and rechecked == teams,
            "Operation identity or membership changed")
    return {"schema_version": 1, "request": request, "producer": producer,
            "decision": {"surface": request["surface"], "actor": run["actor"],
                         "triggering_actor": run["triggering_actor"]},
            "recorded_at": datetime.now(timezone.utc).isoformat()}


def _is_active_queue_source(source):
    return (
        source.get("event") == "merge_group"
        and source.get("status") in _ACTIVE_QUEUE_RUN_STATUSES
        and source.get("conclusion") is None
    )


def _queue_source_fingerprint(source):
    # A live merge_group run can transition between queued/waiting and
    # in_progress (bumping updated_at) across job-runner handoffs while
    # authorization runs. Keep every other field immutable and still require
    # the run to remain active and non-terminal.
    return {k: v for k, v in source.items() if k not in {"status", "updated_at"}}


def produce_queue_request(env, read, request):
    """Current queue permission, executed only by the explicit trusted Main broker."""
    from deployment_security import verify_run

    require(set(request) == {"kind", "phase", "id", "run_attempt", "head_sha"}
            and request["kind"] == "queue"
            and request["phase"] in {"admission", "finish"}, "Malformed merge authorization request")
    producer = verify_run(read, env, broker=True)
    source = source_identity(read, request)
    require(_is_active_queue_source(source),
            "Merge authorization needs the current running queue attempt")
    policy = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    teams_read = team_reader(env.get("CI_TEAM_MEMBERS_TOKEN", ""))
    teams = read_teams(teams_read, policy=policy)
    decision = authorize_queue(read, source, project_policy(policy, teams))
    refreshed_source = source_identity(read, request)
    require(
        read_teams(teams_read, policy=policy) == teams
        and _is_active_queue_source(refreshed_source)
        and _queue_source_fingerprint(refreshed_source)
        == _queue_source_fingerprint(source),
        "Queue or membership changed during authorization",
    )
    return {"schema_version": 1, "request": request, "producer": producer,
            "decision": decision, "recorded_at": datetime.now(timezone.utc).isoformat()}


def _dispatch_authority(env, request):
    """Store one dispatch intent. An uncertain POST must never be retried."""
    queue_request = request.get("kind") == "queue"
    phase = request.get("phase", request.get("surface"))
    if not queue_request:
        step = env.get("GITHUB_ACTION", "operation")
        require(re.fullmatch(r"[A-Za-z0-9_-]{1,100}", step), "Operation step identity is invalid")
        phase += "-" + step + ("-protected" if request.get("protected") else "")
    intent = Path(env["RUNNER_TEMP"], f"merge-authorization-{phase}-intent.json")
    if intent.exists():
        prior = json.loads(intent.read_text())
        require(prior.get("request") == request and prior.get("state") == "dispatched"
                and type(prior.get("run_id")) is int, "Prior dispatch is uncertain; inspect its intent before retry")
        identifier = prior["run_id"]
    else:
        with intent.open("x") as output:
            json.dump({"request": request, "state": "dispatching"}, output)
        # A lost POST response is uncertain. Never retry it in this attempt.
        result = subprocess.run(["gh", "api", "-H", "X-GitHub-Api-Version: 2026-03-10", "--method", "POST",
            f"repos/{REPOSITORY}/actions/workflows/deployment-security.yml/dispatches",
            "-f", "ref=main", "-f", "inputs[source_request]=" + json.dumps(request)],
            capture_output=True, text=True, timeout=30)
        require(result.returncode == 0, "Permission dispatch uncertain; inspect its intent before retry")
        dispatched = json.loads(result.stdout)
        identifier = dispatched.get("workflow_run_id")
        require(type(identifier) is int and identifier > 0 and dispatched.get("html_url") ==
                f"https://github.com/{REPOSITORY}/actions/runs/{identifier}", "Permission dispatch response unproved")
        intent.write_text(json.dumps({"request": request, "run_id": identifier, "state": "dispatched"}))
    return identifier


def _request_authority(env, request, *, dispatched_id=None, read=cli_read, monotonic=None, sleep=None):
    """One explicit Main request per queue boundary; no PR observer or roster export."""
    import time
    from github_security_receipt import archive_read, unpack, timestamp
    monotonic, sleep = monotonic or time.monotonic, sleep or time.sleep
    queue_request = request.get("kind") == "queue"
    verify = source_identity if queue_request else operation_source
    require(env.get("GITHUB_REPOSITORY") == REPOSITORY,
            "Only canonical workflows request team admission")
    verify(read, request)
    if dispatched_id is None:
        identifier = _dispatch_authority(env, request)
    else:
        require(queue_request and request["phase"] == "admission" and request["run_attempt"] == 1
                and type(dispatched_id) is int and dispatched_id > 0, "Invalid admission dispatch")
        identifier = dispatched_id
    started = monotonic()
    queue_deadline = started + AUTHORITY_QUEUE_WAIT_SECONDS
    execution_deadline = None
    unavailable = set()

    def observe_run(phase_deadline):
        # Only this idempotent GET retries; the POST and all identity checks do not.
        read_deadline = min(phase_deadline, monotonic() + AUTHORITY_WAIT_SECONDS)
        first = True
        while first or monotonic() < read_deadline:
            first = False
            try:
                return read(f"repos/{REPOSITORY}/actions/runs/{identifier}")
            except UnavailableRead as error:
                remaining = read_deadline - monotonic()
                if remaining <= 0:
                    break
                if error.status not in unavailable:
                    print(f"{error}; waiting for the original permission run, without redispatch.")
                    unavailable.add(error.status)
                sleep(min(5, remaining))
        raise Refused(
            f"Merge permission run could not be read within its deadline: "
            f"https://github.com/{REPOSITORY}/actions/runs/{identifier}"
        )

    run = {}
    while True:
        phase_deadline = execution_deadline if execution_deadline is not None else queue_deadline
        if monotonic() >= phase_deadline:
            break
        run = observe_run(phase_deadline)
        require(run.get("id") == identifier and run.get("run_attempt") == 1 and run.get("path", "").split("@", 1)[0] == WORKFLOW
                and run.get("head_branch") == "main" and run.get("event") == "workflow_dispatch"
                and run.get("repository", {}).get("full_name") == REPOSITORY,
                "Merge permission producer changed")
        status = run.get("status")
        if status == "completed":
            break
        if status in _QUEUED_RUN_STATUSES:
            phase_deadline = execution_deadline if execution_deadline is not None else queue_deadline
        elif status == "in_progress":
            if execution_deadline is None:
                execution_deadline = monotonic() + AUTHORITY_WAIT_SECONDS
            phase_deadline = execution_deadline
        else:
            raise Refused("Merge permission producer state is unavailable")
        remaining = phase_deadline - monotonic()
        if remaining <= 0:
            break
        sleep(min(5, remaining))
    require(run.get("status") == "completed" and run.get("conclusion") == "success",
            f"Merge permission is not successful: https://github.com/{REPOSITORY}/actions/runs/{identifier}")
    ancestry = read(f"repos/{REPOSITORY}/compare/{run['head_sha']}...main?per_page=1&page=2")
    require(ancestry.get("status") in {"identical", "ahead"}
            and ancestry.get("merge_base_commit", {}).get("sha") == run["head_sha"],
            "Merge permission producer is outside Main history")
    inventory = read(f"repos/{REPOSITORY}/actions/runs/{identifier}/artifacts?per_page=100")
    artifacts = inventory.get("artifacts", [])
    require(inventory.get("total_count") == len(artifacts) <= 100, "Merge permission inventory incomplete")
    selected = [a for a in artifacts if a.get("name") == f"deployment-security-{identifier}-1"]
    require(len(selected) == 1 and selected[0].get("expired") is False
            and selected[0].get("workflow_run", {}).get("id") == identifier,
            "Merge permission publication missing or expired")
    artifact = selected[0]
    raw = archive_read(artifact["id"])
    require(len(raw) == artifact.get("size_in_bytes"), "Merge permission artifact size changed")
    receipt = unpack(raw, artifact.get("digest", ""), filename="merge-authorization.json")
    require(receipt.get("schema_version") == 1 and receipt.get("request") == request
            and receipt.get("producer") == {"repository": REPOSITORY, "run_id": identifier,
                "attempt": 1, "workflow_path": WORKFLOW, "workflow_sha": run["head_sha"]},
            "Merge permission publication does not bind this operation")
    require(timestamp(run["run_started_at"]) <= timestamp(receipt["recorded_at"]) <= timestamp(run["updated_at"]),
            "Merge permission publication chronology invalid")
    require(observe_run(monotonic() + AUTHORITY_WAIT_SECONDS) == run,
            "Merge permission producer changed after publication")
    verify(read, request)
    return receipt["decision"]


def _queue_request(env, phase):
    require(env.get("GITHUB_REPOSITORY") == REPOSITORY
            and env.get("GITHUB_EVENT_NAME") == "merge_group" and phase in {"admission", "finish"},
            "Only canonical merge-group boundaries request queue authorization")
    return {"kind": "queue", "phase": phase, "id": int(env["GITHUB_RUN_ID"]),
            "run_attempt": int(env["GITHUB_RUN_ATTEMPT"]), "head_sha": env["GITHUB_SHA"]}


def dispatch_queue_admission(env, *, read=cli_read):
    """Return a locator only. The admission job must verify the complete Main receipt."""
    request = _queue_request(env, "admission")
    require(request["run_attempt"] == 1, "Reruns request fresh permission inline")
    source = source_identity(read, request)
    require(source.get("event") == "merge_group" and source.get("status") == "in_progress",
            "Admission dispatch requires the current running queue attempt")
    return _dispatch_authority(env, request)


def request_queue_authority(env, phase, **kwargs):
    request = _queue_request(env, phase)
    # A partial rerun may retain a successful upstream job's old outputs.
    # Never consume them for a different attempt or for the final boundary.
    if phase == "admission" and request["run_attempt"] == 1 and "QUEUE_ADMISSION_RUN_ID" in env:
        value = env["QUEUE_ADMISSION_RUN_ID"]
        require(isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,19}", value),
                "Missing or malformed admission dispatch ID")
        return _request_authority(env, request, dispatched_id=int(value), **kwargs)
    return _request_authority(env, request, **kwargs)


def request_operation_authority(env, surface, actor, *, protected=False, **kwargs):
    require(env.get("GITHUB_REF") == "refs/heads/main", "Manual operations require Main execution")
    request = {"kind": "operation", "surface": surface,
        "id": int(env["GITHUB_RUN_ID"]), "run_attempt": int(env["GITHUB_RUN_ATTEMPT"]),
        "head_sha": env["GITHUB_SHA"]}
    if protected:
        request["protected"] = True
    decision = _request_authority(env, request, **kwargs)
    require(actor in {decision["actor"]["login"], decision["triggering_actor"]["login"]},
            "Requested actor does not match the authenticated operation")
    return decision


def write_check(token, payload, *, read=cli_read):
    """Update one managed check per SHA; uncertain writes are never replayed."""
    require(bool(token), "Main check publisher token is missing")
    inventory = read(
        f"repos/{REPOSITORY}/commits/{payload['head_sha']}/check-runs?check_name=Team%20Authorization%20Gate&filter=all&per_page=100"
    )
    rows = inventory.get("check_runs", [])
    require(
        type(inventory.get("total_count")) is int
        and inventory["total_count"] == len(rows) <= 100,
        "Authorization check inventory is incomplete",
    )
    matches, truncated = [], set()
    for row in rows:
        if row.get("name") != CHECK or row.get("app", {}).get("id") != 15368:
            continue
        external = row.get("external_id", "")
        try:
            binding = decode_binding(external)
        except Refused:
            # The first observer stored verbose JSON, which GitHub truncated at
            # 255 characters. Recover only from that exact Main job's immutable
            # artifact; a matching display name or URL alone is not ownership.
            require(
                isinstance(external, str)
                and len(external) == 255
                and external.startswith('{"producer":'),
                "Unknown team check requires explicit reconciliation",
            )
            match = re.fullmatch(
                r"https://github.com/hushh-labs/hushh-research/actions/runs/([1-9][0-9]*)",
                row.get("details_url", ""),
            )
            require(match is not None, "Truncated team check lacks its Main run")
            old = read(f"repos/{REPOSITORY}/actions/runs/{match[1]}")
            producer = {
                "run_id": old["id"],
                "attempt": old["run_attempt"],
                "sha": old["head_sha"],
                "workflow": WORKFLOW,
            }
            record, _ = main_publication(read, producer, allow_failed_observation=True)
            binding = {"source": record.get("source"), "producer": producer}
            require(
                record.get("check_id") == row.get("id")
                and binding["source"].get("sha") == payload["head_sha"]
                and json.dumps(binding, sort_keys=True, separators=(",", ":"))[:255]
                == external,
                "Truncated check does not match its immutable Main publication",
            )
            truncated.add(row["id"])
        producer = binding.get("producer", {})
        next_source = decode_binding(payload["external_id"]).get("source", {})
        require(
            not (
                binding.get("source", {}).get("workflow")
                == SOURCE_WORKFLOWS["Queue Validation"]
                and next_source.get("workflow") == SOURCE_WORKFLOWS["PR Validation"]
            ),
            "PR authorization cannot overwrite a queue-bound decision",
        )
        if (
            binding.get("source", {}).get("sha") == payload["head_sha"]
            and producer.get("workflow") == WORKFLOW
            and type(producer.get("run_id")) is int
        ):
            prior = read(f"repos/{REPOSITORY}/actions/runs/{producer['run_id']}")
            require(
                prior.get("path", "").split("@", 1)[0] == WORKFLOW
                and prior.get("head_branch") == "main"
                and prior.get("event") == "workflow_run"
                and prior.get("head_sha") == producer.get("sha")
                and prior.get("repository", {}).get("full_name") == REPOSITORY,
                "Previous authorization check lacks Main producer provenance",
            )
            matches.append(row)
    require(
        len([row for row in matches if row["id"] not in truncated]) <= 1,
        "Authorization checks are ambiguous; reconcile before mutation",
    )
    matches.sort(key=lambda row: (row["id"] not in truncated, row["id"]), reverse=True)
    path = f"repos/{REPOSITORY}/check-runs"
    body, method = dict(payload), "POST"
    if matches:
        path += f"/{matches[0]['id']}"
        body.pop("head_sha")
        method = "PATCH"
    request = urllib.request.Request(
        "https://api.github.com/" + path,
        data=json.dumps(body).encode(),
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    try:
        with urllib.request.build_opener(NoRedirect).open(
            request, timeout=20
        ) as response:
            raw = response.read(256 * 1024 + 1)
    except urllib.error.HTTPError as error:
        error.close()
        raise Refused(
            f"Authorization publication refused (HTTP {error.code})"
        ) from None
    except (urllib.error.URLError, TimeoutError):
        raise Refused(
            "Authorization publication outcome is uncertain; inspect before retry"
        ) from None
    require(
        len(raw) <= 256 * 1024, "Authorization publication response exceeded its bound"
    )
    result = json.loads(raw)
    require(
        type(result.get("id")) is int
        and (not matches or result["id"] == matches[0]["id"]),
        "Authorization publication is unconfirmed",
    )
    # Retire only duplicate observations proven above. Renaming removes them
    # from the gate inventory while preserving their historical evidence.
    for duplicate in matches[1:]:
        retire = urllib.request.Request(
            f"https://api.github.com/repos/{REPOSITORY}/check-runs/{duplicate['id']}",
            data=json.dumps(
                {
                    "name": "Team authority observation (superseded)",
                    "status": "completed",
                    "conclusion": "neutral",
                    "output": {
                        "title": "Superseded observation",
                        "summary": f"Reconciled into check {result['id']}; no release authority.",
                    },
                }
            ).encode(),
            method="PATCH",
            headers=dict(request.header_items()),
        )
        try:
            with urllib.request.build_opener(NoRedirect).open(
                retire, timeout=20
            ) as response:
                retired = json.loads(response.read(256 * 1024 + 1))
            require(
                retired.get("id") == duplicate["id"]
                and retired.get("name") == "Team authority observation (superseded)",
                "Duplicate observation retirement is unconfirmed",
            )
        except (urllib.error.URLError, TimeoutError):
            raise Refused(
                "Duplicate observation retirement is uncertain; inspect before retry"
            ) from None
    return result["id"]


def publish_main(env, read=cli_read, memberships=None, publish=None, *, policy=None):
    """Main inspects source objects as data; candidate code is never executed."""
    require(
        env.get("GITHUB_REPOSITORY") == REPOSITORY
        and env.get("GITHUB_REF") == "refs/heads/main"
        and env.get("GITHUB_EVENT_NAME") == "workflow_run"
        and env.get("GITHUB_WORKFLOW_REF")
        == f"{REPOSITORY}/{WORKFLOW}@refs/heads/main",
        "Team authorization must execute from the Main-owned worker",
    )
    event = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())
    expected = event.get("workflow_run", {})
    run = source_identity(read, expected)
    # A late start event must not clear a completed decision. GitHub supplies
    # current run state; source attempt is checked again immediately before POST.
    action = event.get("action")
    if action == "in_progress" and run.get("status") == "completed":
        result = {"state": "superseded-start-event"}
        Path(env["RUNNER_TEMP"], "team-authorization.json").write_text(
            json.dumps(result) + "\n"
        )
        return result
    require(action in {"in_progress", "completed"}, "Unsupported authorization event")
    identity = {
        "run_id": run["id"],
        "attempt": run["run_attempt"],
        "sha": run["head_sha"],
        "workflow": run["path"].split("@", 1)[0],
    }
    state, reason = "in_progress", "Validation is running; authorization is pending."
    details = None
    if action == "completed":
        state = "failure"
        try:
            validation_passed(read, run)
            active_policy = (
                json.loads(POLICY_PATH.read_text(encoding="utf-8"))
                if policy is None
                else policy
            )
            teams = read_teams(
                memberships or team_reader(env.get("CI_TEAM_MEMBERS_TOKEN")),
                policy=active_policy,
            )
            projected_policy = project_policy(active_policy, teams)
            details = (
                authorize_pr(read, run, projected_policy)
                if run["event"] == "pull_request"
                else authorize_queue(read, run, projected_policy)
            )
            require(
                read_teams(
                    memberships or team_reader(env.get("CI_TEAM_MEMBERS_TOKEN")),
                    policy=active_policy,
                )
                == teams,
                "Team authority changed during validation",
            )
            state, reason = (
                "success",
                "Live team authority verified; functional qualification remains CI Status Gate.",
            )
        except (Refused, ValueError, subprocess.SubprocessError) as error:
            reason = str(error)
    require(
        source_identity(read, expected) == run,
        "Source attempt or state changed before publication",
    )
    producer = {
        "run_id": int(env["GITHUB_RUN_ID"]),
        "attempt": int(env["GITHUB_RUN_ATTEMPT"]),
        "sha": env["GITHUB_SHA"],
        "workflow": WORKFLOW,
    }
    receipt = {
        "schema_version": 1,
        "source": identity,
        "producer": producer,
        "state": state,
        "reason": reason,
        "decision": details,
        "recorded_at": datetime.now(timezone.utc).isoformat(),
    }
    external = encode_binding(identity, producer)
    payload = {
        "name": CHECK,
        "head_sha": run["head_sha"],
        "status": "in_progress" if state == "in_progress" else "completed",
        "external_id": external,
        "details_url": f"https://github.com/{REPOSITORY}/actions/runs/{producer['run_id']}",
        "output": {"title": CHECK, "summary": reason[:2000]},
    }
    if state != "in_progress":
        payload["conclusion"] = state
    output = Path(env["RUNNER_TEMP"], "team-authorization.json")
    output.write_text(
        json.dumps({**receipt, "publication": "pending"}, indent=2) + "\n"
    )
    output.chmod(0o600)
    receipt["check_id"] = (
        publish or (lambda value: write_check(env.get("GH_TOKEN"), value, read=read))
    )(payload)
    Path(env["RUNNER_TEMP"], "team-authorization.json").write_text(
        json.dumps(receipt, indent=2) + "\n"
    )
    return receipt


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--verify-start"]:
            policy = json.loads(
                (
                    Path(__file__).resolve().parents[2] / "config/ci-governance.json"
                ).read_text()
            )
            result = (
                await_start(dict(os.environ))
                if enforced(policy)
                else {"state": "observation-only"}
            )
        else:
            require(not sys.argv[1:], "Unknown team authority command")
            result = publish_main(dict(os.environ))
        print(json.dumps({key: result.get(key) for key in ("state", "check_id")}))
        if result.get("state") == "failure":
            raise SystemExit(1)
    except (
        Refused,
        ValueError,
        subprocess.SubprocessError,
        urllib.error.URLError,
    ) as error:
        print(f"Team authorization refused: {error}", file=sys.stderr)
        raise SystemExit(1)
