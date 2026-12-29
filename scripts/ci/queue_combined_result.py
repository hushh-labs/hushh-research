"""Current merge-group membership and approvals for the existing queue gate.

The repository uses GitHub's MERGE queue strategy. Git parents establish which
PRs are included; the queue API establishes who requested each merge. Neither
the PR author nor a queue-ref suffix establishes that authority.
"""

from __future__ import annotations

import base64
from datetime import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import quote

SHA = re.compile(r"[a-f0-9]{40}")
DESTINATIONS = {"main", "dev", "uat", "uat-isolated", "integration/pr-train"}
MAX_MEMBERS = 100
# Same names as verify-pr-base-policy.py; a test fails if they drift apart.
URGENT_UAT_HOTFIX_PREFIXES = ("hotfix/uat-", "uat-hotfix/", "fix/uat-hotfix-")


class Refused(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise Refused(message)


def git(*args):
    return subprocess.check_output(["git", *args], text=True, timeout=30).strip()


def api(path):
    from github_team_authority import cli_read
    from github_security_authority import Refused as AuthorityRefused

    try:
        return cli_read(path)
    except AuthorityRefused as error:
        raise Refused(str(error)) from None


def event_context():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    group = event.get("merge_group", {})
    repository = os.environ.get("GITHUB_REPOSITORY")
    base_ref = str(group.get("base_ref", ""))
    branch = base_ref.removeprefix("refs/heads/")
    require(
        os.environ.get("GITHUB_EVENT_NAME") == "merge_group"
        and event.get("action") == "checks_requested"
        and repository == "hushh-labs/hushh-research"
        and event.get("repository", {}).get("full_name") == repository
        and base_ref == f"refs/heads/{branch}" and branch in DESTINATIONS
        and all(SHA.fullmatch(str(group.get(key, ""))) for key in ("base_sha", "head_sha"))
        and git("rev-parse", "HEAD") == group["head_sha"] == os.environ.get("GITHUB_SHA"),
        "Queue event or checked-out combined source is invalid",
    )
    return repository, branch, group


def queue_entries(repository, branch):
    owner, name = repository.split("/")
    query = """query($owner:String!,$name:String!,$branch:String!) {
      repository(owner:$owner,name:$name) { mergeQueue(branch:$branch) {
        entries(first:100) { totalCount pageInfo {hasNextPage} nodes {
          id position enqueuer {login} pullRequest {
            number headRefOid baseRefName state isDraft reviewDecision author {login}
          }
        } }
      } }
    }"""
    payload = json.loads(subprocess.check_output(
        ["gh", "api", "graphql", "-f", f"query={query}", "-f", f"owner={owner}",
         "-f", f"name={name}", "-f", f"branch={branch}"], text=True, timeout=30,
    ))
    require(not payload.get("errors"), "Queue authority lookup failed")
    connection = payload.get("data", {}).get("repository", {}).get("mergeQueue")
    connection = (connection or {}).get("entries", {})
    entries = connection.get("nodes")
    require(
        isinstance(entries, list) and len(entries) <= MAX_MEMBERS
        and type(connection.get("totalCount")) is int
        and connection["totalCount"] == len(entries)
        and connection.get("pageInfo", {}).get("hasNextPage") is False,
        "Queue membership inventory is incomplete",
    )
    return entries


def first_parent_chain(base, head, parents=git):
    """Return [base, M_1, ..., M_k=head] along first-parent synthetic queue commits."""
    current, chain, seen = head, [head], set()
    while current != base:
        require(len(chain) <= MAX_MEMBERS and current not in seen, "Queue merge chain is unbounded")
        seen.add(current)
        row = parents("show", "-s", "--format=%P", current).split()
        require(len(row) == 2 and all(SHA.fullmatch(item) for item in row),
                "Queue strategy or merge shape is unsupported")
        current = row[0]
        chain.append(current)
    return list(reversed(chain))


def queue_merge_chain(live_base, group_base, group_head, parents=git):
    """Resolve the synthetic queue first-parent chain spanning live_base, group_base, and group_head.

    On speculative entries (pos >= 2), GitHub sets merge_group.base_sha to the
    predecessor entry's synthetic head while refs/heads/<branch> (live_base)
    remains earlier on the same first-parent queue chain until predecessors land.
    On batched entries after partial settlement, live_base can advance past
    group_base along group_chain. Divergent out-of-chain destination commits fail
    closed.
    """
    group_chain = first_parent_chain(group_base, group_head, parents)
    require(len(group_chain) >= 2, "Queue group is empty or repeats a PR")
    if live_base in group_chain[:-1]:
        return group_chain
    try:
        prefix = first_parent_chain(live_base, group_base, parents)
    except Refused:
        raise Refused("Destination advanced; validate the rebuilt merge group") from None
    return prefix[:-1] + group_chain


def members(base, head, entries, branch, parents=git):
    """Walk each synthetic merge, not just the last PR encoded in its ref."""
    current, result, seen = head, [], set()
    while current != base:
        require(len(result) < MAX_MEMBERS and current not in seen, "Queue merge chain is unbounded")
        seen.add(current)
        row = parents("show", "-s", "--format=%P", current).split()
        require(len(row) == 2 and all(SHA.fullmatch(item) for item in row),
                "Queue strategy or merge shape is unsupported")
        matches = [entry for entry in entries
                   if isinstance(entry, dict) and (entry.get("pullRequest") or {}).get("headRefOid") == row[1]]
        require(len(matches) == 1, "Combined result has a missing or ambiguous queued PR")
        entry = matches[0]
        pr = entry["pullRequest"]
        require(
            isinstance(entry.get("id"), str) and entry["id"]
            and type(entry.get("position")) is int
            and isinstance((entry.get("enqueuer") or {}).get("login"), str)
            and entry["enqueuer"]["login"]
            and type(pr.get("number")) is int and pr["number"] > 0
            and pr.get("baseRefName") == branch and pr.get("state") == "OPEN"
            and pr.get("isDraft") is False and "reviewDecision" in pr
            and pr["reviewDecision"] in {"APPROVED", "REVIEW_REQUIRED", None}
            and isinstance((pr.get("author") or {}).get("login"), str)
            and pr["author"]["login"],
            "Queued PR identity or current review is unavailable",
        )
        result.append({"entry": entry["id"], "requester": entry["enqueuer"]["login"],
                       "number": pr["number"], "head": row[1], "combined": current,
                       "author": (pr.get("author") or {}).get("login", ""),
                       "review": pr["reviewDecision"]})
        current = row[0]
    require(result and len({item["number"] for item in result}) == len(result),
            "Queue group is empty or repeats a PR")
    return list(reversed(result))


def _module(filename, name):
    path = Path(__file__).with_name(filename)
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def authority_policy(repository, branch, base, *, owner_admin=False):
    """Use protected Main for Dev/UAT and the isolated Admin operator."""
    if branch not in {"dev", "uat"} and not (branch == "uat-isolated" and owner_admin):
        return base, json.loads(git("show", f"{base}:config/ci-governance.json"))
    ref = api(f"repos/{repository}/git/ref/heads/main")
    authority = ref.get("object", {})
    revision = authority.get("sha", "")
    require(authority.get("type") == "commit" and SHA.fullmatch(str(revision)),
            "Protected Main authority could not be verified")
    content = api(f"repos/{repository}/contents/config/ci-governance.json?ref={revision}")
    encoded = content.get("content")
    require(content.get("path") == "config/ci-governance.json"
            and content.get("encoding") == "base64" and isinstance(encoded, str)
            and len(encoded) <= 350_000, "Protected Main policy is unavailable")
    try:
        raw = base64.b64decode("".join(encoded.split()), validate=True)
        policy = json.loads(raw)
    except (ValueError, UnicodeDecodeError) as error:
        raise Refused("Protected Main policy is malformed") from error
    require(isinstance(policy, dict), "Protected Main policy is malformed")
    return revision, policy


def policy_fingerprint(policy, branch):
    material = dict(policy)
    if branch != "main":
        # This switch controls only Main's native writer restriction. It is
        # not read by queue authorization for any other destination.
        material["main"] = {key: value for key, value in policy["main"].items()
                            if key != "restrict_writes_to_merge_users"}
    return hashlib.sha256(json.dumps(material, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def settled_queue_state(recorded, observed):
    """Accept exact unchanged state or an exact first-parent predecessor prefix settlement."""
    if same_queue_state(recorded, observed):
        return True
    if not all(SHA.fullmatch(str(state.get("policy_revision", ""))) for state in (recorded, observed)):
        return False
    fingerprint = recorded.get("policy_fingerprint")
    if not isinstance(fingerprint, str) or not re.fullmatch(r"[a-f0-9]{64}", fingerprint):
        return False
    if any(
        recorded.get(key) != observed.get(key)
        for key in ("repository", "branch", "policy_fingerprint", "head", "tree")
    ):
        return False
    rec_members = recorded.get("members")
    obs_members = observed.get("members")
    if not (isinstance(rec_members, list) and isinstance(obs_members, list) and obs_members):
        return False
    split_idx = len(rec_members) - len(obs_members)
    if not 1 <= split_idx < len(rec_members):
        return False
    return (
        rec_members[split_idx - 1].get("combined") == observed.get("base")
        and rec_members[split_idx:] == obs_members
    )


def settled_validations(recorded_state, recorded_validations, observed_state, observed_validations):
    if recorded_state.get("base") == observed_state.get("base"):
        return recorded_validations == observed_validations
    obs_members = observed_state.get("members")
    if not (isinstance(obs_members, list) and isinstance(recorded_validations, list)):
        return False
    remaining = {m.get("number") for m in obs_members if isinstance(m, dict)}
    expected = [v for v in recorded_validations if isinstance(v, dict) and v.get("number") in remaining]
    return len(expected) == len(obs_members) and expected == observed_validations


def same_queue_state(recorded, observed):
    if not all(SHA.fullmatch(str(state.get("policy_revision", ""))) for state in (recorded, observed)):
        return False
    if "policy_fingerprint" not in recorded:
        # Historical receipts retain their exact revision requirement.
        return recorded == {key: value for key, value in observed.items()
                            if key != "policy_fingerprint"}
    fingerprint = recorded["policy_fingerprint"]
    if not isinstance(fingerprint, str) or not re.fullmatch(r"[a-f0-9]{64}", fingerprint):
        return False
    return {key: value for key, value in recorded.items() if key != "policy_revision"} == {
        key: value for key, value in observed.items() if key != "policy_revision"
    }


def current_head_reviewers(member, policy, latest):
    """Prove approval against the current head and canonical maintainer authority.

    Native reviewDecision is null when GitHub has no review-count requirement;
    neither that absence nor an APPROVED label grants authority. Reuse the same
    governed ordinary-review cohort, independently of review-request labels.
    """
    governance = _module("apply-governance.py", "queue_reviewer_cohort")
    teams = [team for team in governance.MANAGED_TEAMS
             if team.get("slug") == "allowed-maintainers-to-approve"]
    require(len(teams) == 1, "Canonical maintainer review authority is unavailable")
    reviewers = teams[0]["select"](policy)
    require(isinstance(reviewers, list) and reviewers
            and all(isinstance(login, str) and login for login in reviewers),
            "Canonical maintainer review cohort is malformed")
    return sorted(login for login, row in latest.items()
                  if login in reviewers and login != member["author"]
                  and row["state"] == "APPROVED" and row["commit_id"] == member["head"])


def source_branch(repository, member):
    """Read the live source branch name for this exact queued head."""
    head = (api(f"repos/{repository}/pulls/{member['number']}") or {}).get("head") or {}
    require(head.get("sha") == member["head"] and isinstance(head.get("ref"), str) and head["ref"],
            "Queued UAT source branch is unavailable")
    return head["ref"]


def authorize(repository, branch, base, included, *, policy=None, authority_revision=None):
    if policy is None:
        policy = json.loads(git("show", f"{base}:config/ci-governance.json"))
    main = policy["main"]
    # Explicit merger authority is separate from authorship and deployment.
    allowed = main.get("merge_users", policy["production"]["manual_dispatch_users"])
    require(isinstance(allowed, list) and allowed, "Main merger cohort is missing")
    guard = _module("verify-protected-pipeline-edits.py", "queue_protected_owner")
    protected_owners = guard.resolve_allowed_users(main)
    protected_paths = main.get("protected_pipeline_paths") or guard.DEFAULT_PROTECTED_PATHS
    for member in included:
        require(branch != "main" or member["requester"] in allowed,
                "The actual queue requester is not authorized to merge Main")
        # Both admission and finalization use Main's projected team membership.
        # Inspect withdrawals before any owner or maintainer self-approval.
        latest = guard.uncontested_reviews(
            repository, member["number"], member["head"], author=member["author"],
            owners=protected_owners, read=api,
        )
        owner_approval = guard.owner_queue_approval(
            author=member["author"], requester=member["requester"],
            review=member["review"], main_policy=main,
        )
        lane = None
        if branch in {"dev", "uat"}:
            lane = (policy.get("branch_flow", {}).get("prepared_branches", {})
                    .get(branch, {}).get("policy_key"))
            require(lane in {"pr_train", "uat_merge"}, "Destination maintainer policy is unavailable")
        maintainers = policy.get(lane, {}).get("review_bypass_users", []) if lane else []
        require(isinstance(maintainers, list), "Maintainer cohort is malformed")
        maintainer_self = (bool(lane) and member["author"] == member["requester"]
                           and member["requester"] in maintainers)
        self_authorized = bool(owner_approval or maintainer_self)
        independent = ([] if self_authorized else
                       current_head_reviewers(member, policy, latest))
        require(independent or self_authorized,
                "Queued PR needs current review or its owner's explicit self-approval")
        member["approval_source"] = ("owner_queue_request" if owner_approval else
                                     "maintainer_queue_request" if maintainer_self else
                                     "current_head_review")
        member["current_head_reviewers"] = independent
        if branch == "uat":
            # Runs in Main's permission job, so the pull request cannot edit this
            # rule. Membership is the live team, not a saved list.
            head_ref = source_branch(repository, member)
            require(not head_ref.startswith(URGENT_UAT_HOTFIX_PREFIXES)
                    or member["requester"] in protected_owners,
                    "Only pipeline editors may land an urgent UAT hotfix")
        # Compare the actual contribution at its merge parent, including renames
        # as deletion/addition, so a protected file cannot evade approval.
        changed = git("diff", "--no-renames", "--name-only", f"{member['combined']}^1", member["combined"]).splitlines()
        semantic = guard.semantic_pipeline_changes(
            changed, base=(git("rev-parse", f"{member['combined']}^1") if any(path in changed for path in guard.SEMANTIC_PIPELINE_PATHS) else None),
            head=member["combined"], authority=authority_revision or base, repository_root=Path.cwd(),
        )
        protected = bool(semantic) or any(guard._matches(path, rule) for path in changed for rule in protected_paths)
        approvals = owner_approval or (guard.approved_owners(latest, member["head"], protected_owners) if protected else [])
        require(not protected or approvals, "Protected changes need the configured pipeline editors' current-head approval")
        member["protected_approvals"] = approvals
    return included


def destination_head(branch):
    destination = git("ls-remote", "origin", f"refs/heads/{branch}").split()
    require(
        len(destination) == 2
        and destination[1] == f"refs/heads/{branch}"
        and SHA.fullmatch(destination[0]),
        "Destination ref could not be verified",
    )
    return destination[0]


def _settle_destination(repository, branch, head, chain, live_base, included,
                        policy_revision, policy):
    """Follow only exact in-chain predecessor landings; anything else refuses."""
    after = destination_head(branch)
    if after == live_base:
        return live_base, included, policy_revision, policy
    require(
        live_base in chain
        and after in chain[:-1]
        and chain.index(after) > chain.index(live_base),
        "Destination advanced; validate the rebuilt merge group",
    )
    included = members(after, head, queue_entries(repository, branch), branch)
    policy_revision, policy = authority_policy(repository, branch, after)
    require(bool(policy.get("authorization", {}).get("native_teams")),
            "Queue authority mode changed while predecessors landed")
    return after, included, policy_revision, policy


def snapshot():
    repository, branch, group = event_context()
    # A replaced queue ref must not retain this run's authority.
    head_ref = str(group.get("head_ref", ""))
    require(head_ref.startswith(f"refs/heads/gh-readonly-queue/{branch}/"), "Unexpected queue ref")
    remote = git("ls-remote", "origin", head_ref).split()
    require(len(remote) == 2 and remote == [group["head_sha"], head_ref], "Queue group changed during validation")
    live_base = destination_head(branch)
    chain = queue_merge_chain(live_base, group["base_sha"], group["head_sha"])
    included = members(live_base, group["head_sha"], queue_entries(repository, branch), branch)
    policy_revision, policy = authority_policy(repository, branch, live_base)
    if policy.get("authorization", {}).get("native_teams"):
        from github_team_authority import request_queue_authority
        decision = request_queue_authority(dict(os.environ), os.environ.get("QUEUE_AUTHORIZATION_PHASE", "admission"))
        # The Main permission run can wait minutes for a runner. Predecessors
        # that land meanwhile advance the destination along this group's own
        # first-parent chain; settle to that newer base instead of refusing.
        live_base, included, policy_revision, policy = _settle_destination(
            repository, branch, group["head_sha"], chain, live_base, included,
            policy_revision, policy,
        )
        decision_base = decision.get("base")
        decision_members = decision["members"]
        # An early Main check can see a speculative predecessor before this
        # runner starts. Accept only its exact first-parent prefix, never a
        # different base or a missing, reordered or replaced member.
        if (os.environ.get("QUEUE_ADMISSION_RUN_ID") and decision_base not in chain
                and isinstance(decision_base, str) and SHA.fullmatch(decision_base)):
            prefix = first_parent_chain(decision_base, chain[0])
            chain = prefix[:-1] + chain
        require(
            decision.get("repository") == repository
            and decision.get("branch") == branch
            and decision.get("head") == group["head_sha"]
            and decision_base in chain[: chain.index(live_base) + 1]
            and [m["combined"] for m in decision_members] == chain[chain.index(decision_base) + 1:],
            "Main merge permission does not match this combined source",
        )
        remaining = decision_members[chain.index(live_base) - chain.index(decision_base):]
        # Compare all live queue fields before adding Main's approval evidence.
        require(
            len(remaining) == len(included)
            and all(all(key in signed and signed[key] == value for key, value in current.items())
                    for signed, current in zip(remaining, included, strict=True)),
            "Main merge permission does not match current queue members",
        )
        included = remaining
    else:
        authorize(repository, branch, live_base, included, policy=policy, authority_revision=policy_revision)
    after_destination = git("ls-remote", "origin", f"refs/heads/{branch}").split()
    require(
        after_destination == [live_base, f"refs/heads/{branch}"],
        "Destination advanced; validate the rebuilt merge group",
    )
    return {"repository": repository, "branch": branch, "base": live_base,
            "policy_revision": policy_revision,
            "policy_fingerprint": policy_fingerprint(policy, branch),
            "head": group["head_sha"], "tree": git("rev-parse", "HEAD^{tree}"),
            "members": included}


def _parse_iso_utc(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


def _fork_pull_matches_run(
    repository, record, expected_head, read, *, expected_number=None, expected_branch=None
):
    """Resolve a cross-repo fork PR when GitHub omits run['pull_requests'].

    GitHub's Actions REST API always returns pull_requests=[] for cross-repository
    fork pull_request runs. Rely strictly on server-side GitHub metadata and fail
    closed on same-repo runs, deleted forks, base mismatches, or ambiguous branch
    reuse active on or after the run's creation timestamp.
    """
    if record.get("event") != "pull_request" or record.get("head_sha") != expected_head:
        return None
    head_repo = record.get("head_repository")
    if not isinstance(head_repo, dict):
        return None
    head_full_name = head_repo.get("full_name")
    if (not isinstance(head_full_name, str) or "/" not in head_full_name
            or head_full_name == repository):
        return None
    owner_prefix = head_full_name.split("/", 1)[0]
    head_owner = (head_repo.get("owner") or {}).get("login")
    if (not isinstance(head_owner, str) or head_owner != owner_prefix
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}", head_owner)):
        return None
    head_branch = record.get("head_branch")
    if (not isinstance(head_branch, str) or not head_branch or len(head_branch) > 255
            or ".." in head_branch
            or any(ch in head_branch for ch in ("\0", "\r", "\n", " ", "?", "#"))):
        return None
    run_created = _parse_iso_utc(record.get("created_at"))
    if run_created is None:
        return None
    encoded_head = quote(f"{head_owner}:{head_branch}", safe=":")
    rows = read(f"repos/{repository}/pulls?state=all&head={encoded_head}&per_page=100")
    if (not isinstance(rows, list) or len(rows) >= 100
            or not all(isinstance(row, dict) for row in rows)):
        return None
    matches = []
    for row in rows:
        number = row.get("number")
        if type(number) is not int or number <= 0:
            return None
        pr_head = row.get("head") or {}
        pr_base = row.get("base") or {}
        is_candidate = (
            (pr_head.get("repo") or {}).get("full_name") == head_full_name
            and pr_head.get("ref") == head_branch
            and (pr_base.get("repo") or {}).get("full_name") == repository
            and row.get("state") == "open"
            and pr_head.get("sha") == expected_head
            and (expected_number is None or number == expected_number)
            and (expected_branch is None or pr_base.get("ref") == expected_branch)
        )
        if is_candidate:
            pr_created = _parse_iso_utc(row.get("created_at"))
            if pr_created is None or pr_created > run_created:
                return None
            matches.append(row)
            continue
        closed_at = _parse_iso_utc(row.get("closed_at"))
        if (row.get("state") != "closed"
                or pr_head.get("sha") == expected_head
                or closed_at is None
                or closed_at >= run_created):
            return None
    return matches[0] if len(matches) == 1 else None


def _landed_pull_matches_run(repository, record, member, branch, read):
    """Resolve a queued PR that landed while this group was being inspected.

    GitHub lists only open PRs in run['pull_requests'], so a predecessor that the
    queue merges during authorization reads back as []. Accept it only when the
    server reports that exact PR merged into this destination at this group's
    own synthetic commit for it, from the run's head repository and branch at
    the member head, and no other PR on that branch could own the run.
    """
    combined = member.get("combined")
    if (record.get("event") != "pull_request" or record.get("head_sha") != member.get("head")
            or not SHA.fullmatch(str(combined)) or branch not in DESTINATIONS):
        return False
    head_repo = record.get("head_repository")
    if not isinstance(head_repo, dict):
        return False
    head_full_name = head_repo.get("full_name")
    head_owner = (head_repo.get("owner") or {}).get("login")
    if (not isinstance(head_full_name, str) or not isinstance(head_owner, str)
            or head_full_name.split("/", 1)[0] != head_owner
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}", head_owner)):
        return False
    head_branch = record.get("head_branch")
    if (not isinstance(head_branch, str) or not head_branch or len(head_branch) > 255
            or ".." in head_branch
            or any(ch in head_branch for ch in ("\0", "\r", "\n", " ", "?", "#"))):
        return False
    run_created = _parse_iso_utc(record.get("created_at"))
    if run_created is None:
        return False
    encoded_head = quote(f"{head_owner}:{head_branch}", safe=":")
    rows = read(f"repos/{repository}/pulls?state=all&head={encoded_head}&per_page=100")
    if (not isinstance(rows, list) or len(rows) >= 100
            or not all(isinstance(row, dict) for row in rows)):
        return False
    landed = 0
    for row in rows:
        number = row.get("number")
        if type(number) is not int or number <= 0:
            return False
        pr_head = row.get("head") or {}
        pr_base = row.get("base") or {}
        if number == member.get("number"):
            pr_created = _parse_iso_utc(row.get("created_at"))
            if not (
                (pr_head.get("repo") or {}).get("full_name") == head_full_name
                and pr_head.get("ref") == head_branch
                and pr_head.get("sha") == member["head"]
                and (pr_base.get("repo") or {}).get("full_name") == repository
                and pr_base.get("ref") == branch
                and row.get("state") == "closed"
                and _parse_iso_utc(row.get("merged_at")) is not None
                and row.get("merge_commit_sha") == combined
                and pr_created is not None and pr_created <= run_created
            ):
                return False
            landed += 1
            continue
        # Any other PR from this branch must have closed, at another head,
        # before the run existed; otherwise it could own this evidence.
        closed_at = _parse_iso_utc(row.get("closed_at"))
        if (row.get("state") != "closed"
                or pr_head.get("sha") == member["head"]
                or closed_at is None
                or closed_at >= run_created):
            return False
    return landed == 1


HEAD_SHA_EMPTY_RETRY_DELAYS = (1, 2, 4)


def _read_pr_validation_runs(prefix, head, owner, read, *, sleep=time.sleep):
    """Retry transient empty head_sha index reads while failing closed."""
    path = f"{prefix}/runs?head_sha={head}&event=pull_request&per_page=100"
    for attempt in range(len(HEAD_SHA_EMPTY_RETRY_DELAYS) + 1):
        runs = owner.validation_runs(read(path))
        has_pr_validation = any(
            run.path == owner.PR_VALIDATION_WORKFLOW_PATH
            and run.event == "pull_request"
            and run.head_sha == head
            and (
                run.name == owner.PR_VALIDATION_WORKFLOW_NAME
                or run.name.startswith("PR #")
            )
            for run in runs
        )
        if has_pr_validation or attempt == len(HEAD_SHA_EMPTY_RETRY_DELAYS):
            return runs
        sleep(HEAD_SHA_EMPTY_RETRY_DELAYS[attempt])


def current_validations(state, read=api, *, sleep=time.sleep):
    """Every included PR must retain its latest successful, complete attempt."""
    owner = _module("verify-queue-entry-reuses-pr-validation.py", "queue_attempt_owner")
    result = []
    for member in state["members"]:
        prefix = f"repos/{state['repository']}/actions"
        runs = _read_pr_validation_runs(
            prefix, member["head"], owner, read, sleep=sleep
        )
        run = owner.latest_pr_validation_run(runs, member["head"])
        inventory = read(f"{prefix}/runs/{run.run_id}/attempts/{run.attempt}/jobs?per_page=100")
        jobs = inventory.get("jobs")
        require(isinstance(jobs, list) and inventory.get("total_count") == len(jobs)
                and len(jobs) <= 100 and all(isinstance(job, dict) for job in jobs),
                "Current-attempt job inventory is incomplete")
        owner.require_gate_success(run, jobs)
        # A current run for another PR (for example two bases sharing a head)
        # cannot supply this PR's intake evidence.
        record = read(f"{prefix}/runs/{run.run_id}")
        pulls = record.get("pull_requests")
        direct_match = isinstance(pulls, list) and any(
            row.get("number") == member["number"]
            and row.get("head", {}).get("sha") == member["head"] for row in pulls
        )
        fork_match = (
            isinstance(pulls, list) and not pulls
            and isinstance(state.get("branch"), str) and state["branch"] in DESTINATIONS
            and _fork_pull_matches_run(
                state["repository"], record, member["head"], read,
                expected_number=member["number"], expected_branch=state["branch"],
            ) is not None
        )
        # A predecessor in this group may land mid-inspection; GitHub then
        # drops it from pull_requests. Prove it landed at this group's commit.
        landed_match = (
            isinstance(pulls, list) and not pulls and not fork_match
            and isinstance(state.get("branch"), str)
            and _landed_pull_matches_run(state["repository"], record, member, state["branch"], read)
        )
        require(direct_match or fork_match or landed_match,
                "Validation run does not identify this queued PR")
        require(record.get("run_attempt") == run.attempt
                and record.get("status") == "completed" and record.get("conclusion") == "success",
                "Validation attempt changed during queue inspection")
        refreshed = _read_pr_validation_runs(
            prefix, member["head"], owner, read, sleep=sleep
        )
        owner.require_unchanged_authority(run, refreshed, member["head"])
        result.append({"number": member["number"], "head": member["head"],
                       "run": run.run_id, "attempt": run.attempt})
    return result


API_FILE_TRUNCATION_FLOOR = 3000
FULL_PR_MATRIX_JOBS = frozenset({
    "Secret Scan",
    "DCO",
    "PR Base Policy",
    "Path filters",
    "UI Contracts",
    "Governance",
    "Preflight Gate",
    "Web Core (Next.js)",
    "Web Targeted Contracts (node)",
    "iOS Web Export (Linux)",
    "iOS Native (Xcode)",
    "Android Native (Gradle)",
    "Protocol (Python)",
    "Protocol (Python) (2/3)",
    "Protocol (Python) (3/3)",
    "Protocol Database (1/8)",
    "Protocol Database (2/8)",
    "Protocol Database (3/8)",
    "Protocol Database (4/8)",
    "Protocol Database (5/8)",
    "Protocol Database (6/8)",
    "Protocol Database (7/8)",
    "Protocol Database (8/8)",
    "MCP Package",
    "Integration",
    "CI Status Gate",
})
CLOUDBUILD_COORDINATOR_JOB = "Cloud Build Lanes"
CLOUDBUILD_MIRRORED_JOB_IDS = {
    "Governance": "repo-governance",
    "Web Core (Next.js)": "web-core-check",
    "Web Targeted Contracts (node)": "web-targeted-check",
    "Android Native (Gradle)": "android-native-check",
    "Protocol (Python)": "protocol-check",
    "Protocol (Python) (2/3)": "protocol-check-two",
    "Protocol (Python) (3/3)": "protocol-check-three",
    "Protocol Database (1/8)": "protocol-database-check",
    "Protocol Database (2/8)": "protocol-database-check-two",
    "Protocol Database (3/8)": "protocol-database-check-three",
    "Protocol Database (4/8)": "protocol-database-check-four",
    "Protocol Database (5/8)": "protocol-database-check-five",
    "Protocol Database (6/8)": "protocol-database-check-six",
    "Protocol Database (7/8)": "protocol-database-check-seven",
    "Protocol Database (8/8)": "protocol-database-check-eight",
    "MCP Package": "mcp-package-check",
    "Integration": "integration-check",
}
CLOUDBUILD_FULL_MATRIX_JOB_IDS = frozenset(CLOUDBUILD_MIRRORED_JOB_IDS.values()) | {
    "web-full-suite-check",
}
# Preflight Checks replaced these jobs and fails unless each check succeeded.
SPLIT_PREFLIGHT_JOBS = frozenset({
    "Secret Scan", "DCO", "PR Base Policy", "Path filters", "UI Contracts",
})
PREFLIGHT_CHECKS_JOB = "Preflight Checks"
PREFLIGHT_CHECKS_STEPS = ("Require every authority check", "Require every UI contract step")
AUTH_HEALTH_PATHS = frozenset({
    "deploy/observability/auth_health_job.py",
    "deploy/observability/auth_health_inventory.py",
    "deploy/observability/setup_auth_health.py",
    "deploy/observability/auth_health_uat_common.py",
    "deploy/observability/auth_health_uat_job_install.py",
    "deploy/observability/auth_health_uat_timer_activation.py",
    "deploy/observability/auth_health_uat_installer.py",
    "consent-protocol/tests/test_auth_health_deployment.py",
    "consent-protocol/tests/test_auth_health_inventory.py",
    "consent-protocol/tests/test_auth_health_lease_rest.py",
    "consent-protocol/tests/auth_health_uat_cloud_fakes.py",
    "consent-protocol/tests/auth_health_uat_installer_fixtures.py",
    "consent-protocol/tests/test_auth_health_uat_activation.py",
    "consent-protocol/tests/test_auth_health_uat_installation.py",
    "consent-protocol/tests/test_auth_health_wif_scopes.py",
    "consent-protocol/tests/test_phone_list_health.py",
})


def receipt_matches(receipt, state, validation):
    """Reuse needs the tested tree AND identical selection/authority inputs.

    Version 2 proves the actual selected inventories, including PR-only profiles.
    Legacy receipts are not upgraded by assumption: combined checks run again.
    """
    return isinstance(receipt, dict) and receipt == {
        "version": 2, "repository": state["repository"], "event": "pull_request",
        "run": validation["run"], "attempt": validation["attempt"],
        "pr": validation["number"], "head": validation["head"],
        "base": state["base"], "tree": state["tree"],
        "selection_exact": True, "level": "focused", "result": "success",
    }


def _cloudbuild_full_matrix_succeeded(
    state,
    validation,
    jobs,
    succeeded,
    required,
    read,
    *,
    artifacts=None,
    read_artifact=None,
    require_auth_health=False,
):
    """Fail-closed check that Cloud Build Lanes proved every mirrored full-matrix lane."""
    if CLOUDBUILD_COORDINATOR_JOB not in succeeded:
        return False
    non_mirrored = required - set(CLOUDBUILD_MIRRORED_JOB_IDS)
    if not non_mirrored.issubset(succeeded):
        return False
    for job in jobs:
        name = str(job.get("name", ""))
        if name in CLOUDBUILD_MIRRORED_JOB_IDS or name.startswith("Web Unit Contracts"):
            if job.get("status") != "completed" or job.get("conclusion") not in {
                "success",
                "skipped",
            }:
                return False
    rows = artifacts
    if rows is None:
        inventory = read(
            f"repos/{state['repository']}/actions/runs/{validation['run']}/artifacts?per_page=100"
        )
        rows = inventory.get("artifacts")
        if not (
            isinstance(rows, list)
            and inventory.get("total_count") == len(rows)
            and len(rows) <= 100
        ):
            return False
    artifact_name = f"cloudbuild-telemetry-{validation['run']}-{validation['attempt']}"
    matches = [row for row in rows if isinstance(row, dict) and row.get("name") == artifact_name]
    if len(matches) != 1 or matches[0].get("expired") is not False:
        return False
    try:
        if read_artifact is not None:
            raw = read_artifact(state["repository"], matches[0])
        else:
            from release_artifact_receipts import immutable_archive, _status_bytes

            archive = immutable_archive(
                state["repository"],
                matches[0],
                run_command=lambda argv, **kw: subprocess.run(
                    argv, check=True, capture_output=True, **kw
                ),
                timeout=60,
            )
            raw = _status_bytes(archive, "cloudbuild-telemetry.json")
        payload = json.loads(raw)
    except Exception:
        return False
    if not isinstance(payload, dict):
        return False
    if (
        payload.get("mode") != "cloudbuild"
        or payload.get("event") != "pull_request"
        or payload.get("base_sha") != state["base"]
    ):
        return False
    cb_jobs = payload.get("jobs")
    cb_lanes = payload.get("lanes")
    if not (isinstance(cb_jobs, dict) and isinstance(cb_lanes, dict) and cb_lanes):
        return False
    if not CLOUDBUILD_FULL_MATRIX_JOB_IDS.issubset(cb_jobs):
        return False
    if any(value != "success" for value in cb_jobs.values()):
        return False
    if any(value != "success" for value in cb_lanes.values()):
        return False
    lane_jobs = {str(lane_id).split("@", 1)[0] for lane_id in cb_lanes}
    if not CLOUDBUILD_FULL_MATRIX_JOB_IDS.issubset(lane_jobs):
        return False
    unit_lanes = [
        lane_id
        for lane_id in cb_lanes
        if lane_id == "web-full-suite-check" or str(lane_id).startswith("web-full-suite-check@")
    ]
    if not unit_lanes:
        return False
    if require_auth_health:
        if "Governance" in succeeded:
            governance_jobs = [job for job in jobs if job.get("name") == "Governance"]
            if len(governance_jobs) != 1:
                return False
            steps = governance_jobs[0].get("steps")
            if not isinstance(steps, list) or not any(
                isinstance(step, dict)
                and step.get("name") == "Run exact auth-health contracts"
                and step.get("conclusion") == "success"
                for step in steps
            ):
                return False
        elif payload.get("auth_health") is not True or cb_jobs.get("repo-governance") != "success":
            return False
    return True


def _api_truncated_full_matrix_reusable(
    receipt, state, validation, read=api, *, artifacts=None, read_artifact=None
):
    """Admit >=3,000-file PR receipts only when every governed PR lane succeeded.

    GitHub's /pulls/<n>/files REST API caps at 3,000 entries, so paths-filter
    cannot match the complete git diff on large release trains. Intra-job
    selectors already use local git diff; reusing the receipt is safe only when
    the exact merge tree matches AND every governed PR validation lane executed
    and succeeded on the same attempt (either directly on GitHub or through a
    verified Cloud Build Lanes coordinator verdict artifact).
    """
    if not (isinstance(receipt, dict) and receipt == {
        "version": 2, "repository": state["repository"], "event": "pull_request",
        "run": validation["run"], "attempt": validation["attempt"],
        "pr": validation["number"], "head": validation["head"],
        "base": state["base"], "tree": state["tree"],
        "selection_exact": False, "level": "focused", "result": "success",
    }):
        return False
    try:
        changed = set(
            git("diff", "--no-renames", "--name-only", "-z", state["base"], state["tree"]).split("\0")
        ) - {""}
    except subprocess.SubprocessError:
        return False
    if len(changed) < API_FILE_TRUNCATION_FLOOR:
        return False
    inventory = read(
        f"repos/{state['repository']}/actions/runs/{validation['run']}/attempts/{validation['attempt']}/jobs?per_page=100"
    )
    jobs = inventory.get("jobs")
    if not (isinstance(jobs, list) and inventory.get("total_count") == len(jobs)
            and len(jobs) <= 100 and all(isinstance(job, dict) for job in jobs)):
        return False
    succeeded = {
        str(job.get("name", ""))
        for job in jobs
        if job.get("status") == "completed" and job.get("conclusion") == "success"
    }
    required = FULL_PR_MATRIX_JOBS
    present = {str(job.get("name", "")) for job in jobs}
    if PREFLIGHT_CHECKS_JOB in present:
        preflight_jobs = [job for job in jobs if job.get("name") == PREFLIGHT_CHECKS_JOB]
        if len(preflight_jobs) != 1:
            return False
        preflight_steps = preflight_jobs[0].get("steps")
        if not isinstance(preflight_steps, list):
            return False
        for step_name in PREFLIGHT_CHECKS_STEPS:
            matched = [
                step
                for step in preflight_steps
                if isinstance(step, dict) and step.get("name") == step_name
            ]
            if len(matched) != 1 or matched[0].get("conclusion") != "success":
                return False
        # Any split job that still ran must also have passed.
        required = (required - (SPLIT_PREFLIGHT_JOBS - present)) | {PREFLIGHT_CHECKS_JOB}
    database = [job["name"] for job in jobs if str(job.get("name", "")).startswith("Protocol Database (")]
    if sorted(database) != sorted(name for name in required if name.startswith("Protocol Database (")):
        return False
    unit_jobs = [job for job in jobs if str(job.get("name", "")).startswith("Web Unit Contracts")]
    github_matrix_ok = (
        required.issubset(succeeded)
        and bool(unit_jobs)
        and all(
            job.get("status") == "completed" and job.get("conclusion") == "success"
            for job in unit_jobs
        )
    )
    require_auth_health = bool(changed & AUTH_HEALTH_PATHS)
    if github_matrix_ok:
        if require_auth_health:
            governance_jobs = [job for job in jobs if job.get("name") == "Governance"]
            if len(governance_jobs) != 1:
                return False
            steps = governance_jobs[0].get("steps")
            if not isinstance(steps, list) or not any(
                isinstance(step, dict)
                and step.get("name") == "Run exact auth-health contracts"
                and step.get("conclusion") == "success"
                for step in steps
            ):
                return False
        return True
    return _cloudbuild_full_matrix_succeeded(
        state,
        validation,
        jobs,
        succeeded,
        required,
        read,
        artifacts=artifacts,
        read_artifact=read_artifact,
        require_auth_health=require_auth_health,
    )


def reusable(state, validations, read=api, *, reasons=None):
    def explain(reason):
        if reasons is not None:
            reasons.append(reason)
        return False
    # A single PR receipt cannot prove a multi-PR selection/approval context.
    if len(validations) != 1:
        return explain("multiple_prs_require_combined_selection")
    validation = validations[0]
    inventory = read(f"repos/{state['repository']}/actions/runs/{validation['run']}/artifacts?per_page=100")
    rows = inventory.get("artifacts")
    require(isinstance(rows, list) and inventory.get("total_count") == len(rows)
            and len(rows) <= 100, "Validation artifact inventory is incomplete")
    name = f"ci-combined-inputs-{validation['run']}-{validation['attempt']}"
    matches = [row for row in rows if row.get("name") == name]
    if not matches or (len(matches) == 1 and matches[0].get("expired") is True):
        return explain("combined_input_receipt_missing_or_expired")
    require(len(matches) == 1 and matches[0].get("expired") is False,
            "Combined-input receipt is ambiguous")
    from release_artifact_receipts import immutable_archive, _status_bytes

    archive = immutable_archive(state["repository"], matches[0],
        run_command=lambda argv, **kw: subprocess.run(argv, check=True, capture_output=True, **kw),
        timeout=60)
    receipt = json.loads(_status_bytes(archive, "ci-combined-inputs.json"))
    matches = receipt_matches(receipt, state, validation) or _api_truncated_full_matrix_reusable(
        receipt, state, validation, read=read, artifacts=rows
    )
    if not matches:
        # Explain only machine fields, never provider/account payloads. Exact
        # matching remains the existing receipt owner's decision.
        expected = {"base": state["base"], "tree": state["tree"],
                    "head": validation["head"], "attempt": validation["attempt"]}
        changed = [key for key, value in expected.items()
                   if not isinstance(receipt, dict) or receipt.get(key) != value]
        if not changed and isinstance(receipt, dict) and receipt.get("selection_exact") is False:
            if receipt_matches({**receipt, "selection_exact": True}, state, validation):
                return explain("narrowed_or_affected_ci_requires_full_run")
        return explain("combined_inputs_differ:" + ",".join(changed or ["selection_or_receipt_contract"]))
    return True



def exact_selection(base):
    """Prove the actual API inventory matches the tested merge inventory.

    Branch ancestry alone is neither necessary nor sufficient. Keep unknown
    inputs conservative, including the PR-only backend suppression profile.
    """
    if os.environ.get("QUEUE_AUTH_HEALTH_ONLY") != "false":
        return False
    try:
        with open(os.environ.get("QUEUE_SELECTION_FILE", ""), encoding="utf-8") as source:
            encoded = source.read(1_000_001)
        if len(encoded) > 1_000_000:
            return False
        raw = json.loads(encoded)
        if not isinstance(raw, str) or len(raw.encode()) > 500_000:
            return False
        paths = json.loads(raw)
    except (OSError, ValueError):
        return False
    if (not isinstance(paths, list) or not paths or len(paths) > 6000
            or any(not isinstance(path, str) or not path
                   or any(char in path for char in ("\0", "\n", "\r")) for path in paths)):
        return False
    actual = set(paths)
    # Web, governance and integration now select against the tested merge.
    # paths-filter exposes renames as deleted+added. Compare the same complete
    # inventory; dropping the old path would obscure a changed owner boundary.
    return actual == set(git("diff", "--no-renames", "--name-only", "-z", base, "HEAD").split("\0")) - {""}


def record_receipt():
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    pr = event["pull_request"]
    head, base = pr["head"]["sha"], pr["base"]["sha"]
    parents = git("show", "-s", "--format=%P", "HEAD").split()
    require(os.environ["GITHUB_EVENT_NAME"] == "pull_request"
            and git("rev-parse", "HEAD") == os.environ["GITHUB_SHA"]
            and len(parents) == 2 and parents[1] == head,
            "Receipt requires the actual tested PR merge")
    # A PR to dev may defer expensive or rarely affected lanes to the merge queue.
    # That run proved less than the queue requires, so it can never stand in
    # for combined validation. Missing or unknown values fail closed.
    lanes_complete = os.environ.get("QUEUE_LANES_DEFERRED") == "false"
    exact = parents[0] == base and lanes_complete and exact_selection(base)
    if not lanes_complete:
        print("Some lanes were deferred to the merge queue; this run is not queue proof.")
    print("PR selection matches the tested combined inputs." if exact else
          "PR selection is not reusable; queue will validate its combined inputs.")
    return {"version": 2, "repository": os.environ["GITHUB_REPOSITORY"],
            "event": "pull_request", "run": int(os.environ["GITHUB_RUN_ID"]),
            "attempt": int(os.environ["GITHUB_RUN_ATTEMPT"]), "pr": pr["number"],
            "head": head, "base": base, "tree": git("rev-parse", "HEAD^{tree}"),
            "selection_exact": exact, "level": os.environ["CI_VALIDATION_LEVEL"],
            "result": "success"}


def require_review_group(number):
    """Refuse an admin landing whose review group was never asked."""
    path = Path(__file__).resolve().parents[2] / ".agents/skills/repo-operations/scripts/pr_review_routing.py"
    spec = importlib.util.spec_from_file_location("admin_review_group", path)
    routing = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(routing)
    try:
        return routing.require_group(number)
    except routing.FAILURES as error:
        raise Refused(f"Review group is not confirmed: {error}") from None


def owner_admin_snapshot(number, expected_head):
    """Explicit owner route reuses the queue's exact-attempt and tree receipts."""
    repository = "hushh-labs/hushh-research"
    actor = api("user").get("login")
    pr = api(f"repos/{repository}/pulls/{number}")
    branch = pr.get("base", {}).get("ref")
    require(branch in {"main", "dev", "uat", "uat-isolated"},
            "Owner Admin route requires a governed Main, Dev or UAT destination")
    base = api(f"repos/{repository}/git/ref/heads/{branch}")["object"]["sha"]
    require(
        SHA.fullmatch(str(expected_head))
        and pr.get("state") == "open"
        and pr.get("draft") is False
        and pr.get("head", {}).get("sha") == expected_head
        and pr.get("base", {}).get("ref") == branch
        and pr["base"]["sha"] == base
        and pr.get("head", {}).get("repo", {}).get("full_name") == repository,
        "Owner merge needs the open exact-head PR and current destination",
    )
    # Fetch objects only; never change the developer's checked-out branch.
    subprocess.run(
        ["git", "fetch", "origin", branch, f"refs/pull/{number}/merge"],
        check=True,
        timeout=90,
    )
    policy_revision, policy = authority_policy(repository, branch, base, owner_admin=True)
    if policy.get("authorization", {}).get("native_teams"):
        from github_team_authority import local_policy
        policy = local_policy(policy, actor=actor, read=api)
    if branch == "main":
        main = policy["main"]
    else:
        prepared = _module("prepared_branch_governance.py", "admin_prepared_policy")
        require(policy["branch_flow"]["prepared_branches"].get(branch, {}).get("owner_admin_ruleset_name"),
                "Prepared owner Admin route is not authored")
        main = prepared.branch_policy(policy, branch)
    guard = _module("verify-protected-pipeline-edits.py", "admin_protected_owner")
    require(
        actor == pr.get("user", {}).get("login")
        and actor in main.get("merge_users", [])
        and actor in main.get("merge_queue_bypass_users", [])
        and actor in main.get("review_bypass_users", [])
        and actor in guard.resolve_allowed_users(main),
        "Only the named owner may explicitly approve their own exact-head Admin merge",
    )
    require_review_group(number)
    governance = _module("apply-governance.py", "admin_live_governance")
    governance.reconcile_owner_admin_ruleset(policy, branch=branch, verify_only=True)
    # A shell inherited from a Dev/UAT task must not inspect that lane instead.
    from tempfile import NamedTemporaryFile
    parity_env = {k: v for k, v in os.environ.items() if not k.startswith("GITHUB_") or k == "GITHUB_TOKEN"}
    with NamedTemporaryFile(mode="w", suffix=".json") as policy_file:
        json.dump(policy, policy_file)
        policy_file.flush()
        parity_env.update(GITHUB_BRANCH=branch, GITHUB_REPO=repository,
                          GITHUB_CI_GOVERNANCE_FILE=policy_file.name)
        subprocess.run(["bash", "scripts/ci/verify-main-branch-protection.sh"],
                       check=True, timeout=120, env=parity_env)
    guard.uncontested_reviews(
        repository, number, expected_head, author=actor,
        owners=guard.resolve_allowed_users(policy["main"]), read=api
    )
    query = """query($number:Int!) { repository(owner:"hushh-labs",name:"hushh-research") {
      pullRequest(number:$number) { reviewThreads(first:100) { totalCount
        pageInfo {hasNextPage} nodes {isResolved} } } } }"""
    result = json.loads(
        subprocess.check_output(
            ["gh", "api", "graphql", "-f", f"query={query}", "-F", f"number={number}"],
            text=True,
            timeout=30,
        )
    )
    require(not result.get("errors"), "Conversation lookup failed")
    threads = result["data"]["repository"]["pullRequest"]["reviewThreads"]
    require(
        threads.get("totalCount") == len(threads.get("nodes", []))
        and threads.get("pageInfo", {}).get("hasNextPage") is False
        and all(t.get("isResolved") is True for t in threads["nodes"]),
        "Resolve conversations before owner Admin approval",
    )
    require(
        subprocess.run(
            ["git", "merge-base", "--is-ancestor", base, expected_head],
            check=False,
            timeout=30,
        ).returncode
        == 0,
        "Owner direct merge needs the current destination base; ordinary reviewed PRs may use the queue",
    )
    tree = git("merge-tree", "--write-tree", base, expected_head)
    require(SHA.fullmatch(tree), "Current combined merge tree is not proven")
    state = {
        "repository": repository,
        "branch": branch,
        "base": base,
        "head": expected_head,
        "tree": tree,
        "members": [{"number": number, "head": expected_head, "requester": actor}],
    }
    validations = current_validations(state)
    reasons: list[str] = []
    if not reusable(state, validations, read=api, reasons=reasons):
        if "narrowed_or_affected_ci_requires_full_run" in reasons:
            raise Refused(
                "Owner direct merge requires a full CI run; this head ran narrowed/affected-only tests"
            )
        raise Refused(
            "Current destination merge tree lacks exact successful CI input evidence; validate the updated candidate"
        )
    return {
        "state": state,
        "validations": validations,
        "approval_source": "explicit_owner_admin",
        "policy_revision": policy_revision,
    }

def owner_admin_merge(number, expected_head, receipt, apply=False):
    require(type(number) is int and number > 0, "Owner merge needs a PR number")
    proof = owner_admin_snapshot(number, expected_head)
    receipt.write_text(json.dumps(proof, sort_keys=True) + "\n")
    if not apply:
        print("Owner Admin preflight verified; no merge or deployment performed.")
        return
    require(
        owner_admin_snapshot(number, expected_head) == proof,
        "Source, destination, actor or CI changed before merge",
    )
    repository = proof["state"]["repository"]
    body = {"sha": expected_head, "merge_method": "merge"}
    # One request only. A lost response is reconciled, never blindly replayed.
    proof["outcome"] = "submitted_or_uncertain"
    receipt.write_text(json.dumps(proof, sort_keys=True) + "\n")
    exit_code = None
    try:
        result = subprocess.run(
            ["gh", "api", f"repos/{repository}/pulls/{number}/merge", "--method", "PUT", "--input", "-"],
            input=json.dumps(body), text=True, capture_output=True, timeout=60,
        )
        exit_code = result.returncode
    except (subprocess.TimeoutExpired, OSError):
        pass  # The provider may already have committed; read back before deciding.
    try:
        observed = api(f"repos/{repository}/pulls/{number}")
    except (subprocess.SubprocessError, OSError, ValueError) as error:
        proof["outcome"] = "not_confirmed"
        receipt.write_text(json.dumps(proof, sort_keys=True) + "\n")
        raise Refused("Admin merge outcome uncertain; use the saved receipt to inspect, never blindly retry") from error
    if observed.get("merged") is not True:
        proof["outcome"] = "not_confirmed"
        receipt.write_text(json.dumps(proof, sort_keys=True) + "\n")
        raise Refused(
            "Admin merge was not confirmed; inspect the recorded PR before any retry"
        )
    landed = observed.get("merge_commit_sha")
    # The PR API guards the head, not our captured base. Persist confirmed
    # landing before inspecting the combined result; never replay this merge.
    proof.update(outcome="merged_unqualified", landed=landed, request_exit_code=exit_code)
    receipt.write_text(json.dumps(proof, sort_keys=True) + "\n")
    commit = api(f"repos/{repository}/git/commits/{landed}")
    proof["observed_commit"] = {
        "tree": commit.get("tree", {}).get("sha"),
        "parents": [parent["sha"] for parent in commit.get("parents", [])],
    }
    receipt.write_text(json.dumps(proof, sort_keys=True) + "\n")
    require(
        commit.get("tree", {}).get("sha") == proof["state"]["tree"]
        and [p["sha"] for p in commit.get("parents", [])]
        == [proof["state"]["base"], expected_head],
        "Landed result differs from tested inputs; inspect before proceeding",
    )
    proof.update(outcome="merged", landed=landed, request_exit_code=exit_code)
    receipt.write_text(json.dumps(proof, sort_keys=True) + "\n")
    next_step = "Main smoke remains required; " if proof["state"]["branch"] == "main" else ""
    print(f"Owner-approved PR merged at {landed}. {next_step}No deployment requested.")

SUPERSEDED_CANCEL_WAIT_SECONDS = 120


def queue_group_superseded():
    """True only on positive proof that GitHub replaced or deleted this group ref.

    `git ls-remote --exit-code` returns 2 when the ref is absent. Any other
    failure is unknown and never treated as superseded.
    """
    _, _, group = event_context()
    head_ref = str(group.get("head_ref", ""))
    if not head_ref.startswith("refs/heads/gh-readonly-queue/"):
        return False
    result = subprocess.run(["git", "ls-remote", "--exit-code", "origin", head_ref],
                            capture_output=True, text=True, timeout=30)
    if result.returncode == 2 and not result.stdout.strip():
        return True
    if result.returncode != 0:
        return False
    rows = [line.split() for line in result.stdout.strip().splitlines()]
    return (len(rows) == 1 and len(rows[0]) == 2 and rows[0][1] == head_ref
            and SHA.fullmatch(rows[0][0]) is not None and rows[0][0] != group["head_sha"])


def cancel_superseded_run(error, *, sleep=None):
    """End a replaced group as cancelled instead of failed.

    GitHub only merges the current group ref, so this run can no longer admit
    anything. Cancellation is never an approval: if the cancel request fails
    or does not take effect, the original refusal is raised unchanged.
    """
    run_id = os.environ.get("GITHUB_RUN_ID", "")
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    if not re.fullmatch(r"[1-9][0-9]{0,19}", run_id) or repository != "hushh-labs/hushh-research":
        raise error
    print(f"Queue group was replaced by GitHub ({error}); cancelling this superseded run.")
    result = subprocess.run(["gh", "api", "--method", "POST",
                             f"repos/{repository}/actions/runs/{run_id}/cancel"],
                            capture_output=True, text=True, timeout=30)
    if result.returncode != 0:
        raise error
    (sleep or time.sleep)(SUPERSEDED_CANCEL_WAIT_SECONDS)
    raise error


def main():
    try:
        _main()
    except Exception as error:
        if len(sys.argv) > 1 and sys.argv[1] in {"plan", "finish"}:
            try:
                superseded = queue_group_superseded()
            except Exception:
                superseded = False
            if superseded:
                cancel_superseded_run(error)
        raise


def _main():
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "operation", choices=("plan", "finish", "record", "owner-merge")
    )
    parser.add_argument("--receipt", required=True, type=Path)
    parser.add_argument("--pr", type=int)
    parser.add_argument("--sha")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.operation == "owner-merge":
        owner_admin_merge(args.pr, args.sha, args.receipt, args.apply)
        return
    if args.operation == "record":
        value = record_receipt()
    else:
        state = snapshot()
        validations = current_validations(state)
        if args.operation == "plan":
            reuse_reasons = []
            reuse = reusable(state, validations, reasons=reuse_reasons)
            value = {"state": state, "validations": validations, "reuse": reuse, "reuse_reasons": reuse_reasons}
            with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                output.write(f"reuse={'true' if reuse else 'false'}\n")
            print(
                "Reusing proven combined inputs."
                if reuse
                else "Validating combined result: " + "; ".join(reuse_reasons)
            )
        else:
            value = json.loads(args.receipt.read_text())
            changed = sorted(key for key in value["state"].keys() | state.keys()
                             if value["state"].get(key) != state.get(key))
            require(settled_queue_state(value["state"], state),
                    f"Queue inputs changed ({', '.join(changed)}); rebuild the group")
            require(settled_validations(value["state"], value["validations"], state, validations),
                    "Latest PR validation run or attempt changed; rebuild the group")
            if value["state"]["policy_revision"] != state["policy_revision"]:
                print(f"Main advanced to {state['policy_revision']}; queue policy inputs are unchanged.")
            if value["reuse"]:
                require(value["state"].get("base") == state.get("base") and reusable(state, validations),
                        "Combined-input proof changed")
            else:
                require(
                    os.environ.get("COMBINED_RESULT") == "success",
                    "Combined-result checks must succeed",
                )
            print("Combined result and current merge authority verified.")
            return
    args.receipt.write_text(json.dumps(value, sort_keys=True) + "\n")


if __name__ == "__main__":
    main()
