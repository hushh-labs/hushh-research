#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Reconcile visible review Teams; never approve, merge, dispatch or grant access."""
from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "scripts/ci"))
from github_security_authority import Refused, SHA  # noqa: E402
from github_team_authority import cli_read, read_teams  # noqa: E402
from process_group import BoundedReadError, bounded_stdout  # noqa: E402
from repo_governance_plan import MAX_CHANGED_BYTES, MAX_CHANGED_PATHS, MAX_PATH_BYTES  # noqa: E402

REPO = "hushh-labs/hushh-research"
TEAMS = {"allowed-maintainers-to-approve", "pipeline-editors"}
BRANCHES = {"dev", "uat", "main"}
MAX_PR_PAGES = 5
APP_HELP = ("The hussh-ci-team-authority app needs Pull requests: Read and write, "
            "approved for this repository in the organization's GitHub App settings.")
FAILURES = (Refused, BoundedReadError, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError)


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True, timeout=30).strip()


def protected_guard():
    spec = importlib.util.spec_from_file_location("protected_edits", ROOT / "scripts/ci/verify-protected-pipeline-edits.py")
    guard = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guard)
    return guard


def select_team(pr, authority):
    """Use the authored delta and existing protected-edit classifier, without PR execution."""
    guard = protected_guard()
    head, target = pr["head"]["sha"], pr["base"]["sha"]
    for sha in (authority, target, head):
        if not SHA.fullmatch(sha):
            raise Refused("Pinned commit identity unavailable")
        if subprocess.run(["git", "cat-file", "-e", sha + "^{commit}"], cwd=ROOT, capture_output=True).returncode:
            subprocess.run(["git", "fetch", "--no-tags", "origin", sha], cwd=ROOT, check=True, capture_output=True, timeout=60)
    base = guard.authored_change_base(target, head, repository_root=ROOT)
    raw = bounded_stdout(["git", "-C", str(ROOT), "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", base, head, "--"], max_bytes=MAX_CHANGED_BYTES, timeout=30)
    files = raw.decode("utf-8").split("\0")
    if files.pop() != "" or not files or len(files) > MAX_CHANGED_PATHS or any(not name for name in files):
        raise Refused("Complete authored file inventory unavailable")
    policy = json.loads(git("show", authority + ":config/ci-governance.json"))
    protected = [name for name in files if any(guard._matches(name, rule) for rule in policy["main"]["protected_pipeline_paths"])]
    if not protected and set(files).intersection(guard.SEMANTIC_PIPELINE_PATHS):
        protected = guard.semantic_pipeline_changes(files, base=base, head=head, authority=authority, repository_root=ROOT)
    return "pipeline-editors" if protected else "allowed-maintainers-to-approve"


class Moved(Refused):
    """The PR changed while it was being routed. Its own event or the next sweep routes it."""


def same_pr(before, current):
    return (current["state"] == "open" and not current["draft"]
            and all(before[part][key] == current[part][key]
                    for part, key in (("head", "sha"), ("base", "sha"), ("base", "ref"))))


def read_file_page(path):
    # Drop patch content before retaining the page. Paths stay JSON data.
    return json.loads(bounded_stdout(
        ["gh", "api", path, "--jq", "map({filename, previous_filename, status})"],
        max_bytes=MAX_CHANGED_BYTES, timeout=30,
    ))


def target_team(prefix, count, read_page):
    """Classify both sides of renames, refusing GitHub's truncated inventories."""
    if type(count) is not int or not 0 < count <= 3000:
        raise Refused("Changed file count outside the REST inventory limit")
    seen = set()
    paths = set()
    size = 0
    for offset in range(0, count, 100):
        page = read_page(f"{prefix}/files?per_page=100&page={offset // 100 + 1}")
        if not isinstance(page, list) or len(page) != min(100, count - offset):
            raise Refused("Incomplete changed file inventory")
        for row in page:
            if not isinstance(row, dict) or row.get("status") not in {
                "added", "removed", "modified", "renamed", "copied", "changed", "unchanged",
            }:
                raise Refused("Malformed changed file metadata")
            name = row["filename"]
            previous = row.get("previous_filename")
            names = [name]
            if row["status"] == "renamed" or previous is not None:
                names.append(previous)
            for path in names:
                if not isinstance(path, str) or not path or "\0" in path:
                    raise Refused("Missing changed file identity")
                length = len(path.encode("utf-8"))
                size += length + 1
                if length > MAX_PATH_BYTES or size > MAX_CHANGED_BYTES:
                    raise Refused("Changed file inventory exceeds routing bounds")
                paths.add(path)
            if name in seen:
                raise Refused("Duplicate changed file identity")
            seen.add(name)

    guard = protected_guard()
    policy = json.loads((ROOT / "config/ci-governance.json").read_text())
    rules = policy["main"]["protected_pipeline_paths"]
    if not isinstance(rules, list) or not rules or not all(isinstance(r, str) and r for r in rules):
        raise Refused("Protected path rules unavailable")
    # Path-only routing conservatively escalates semantic manifests. The
    # independent approval gate still evaluates their precise semantic delta.
    if paths.intersection(guard.SEMANTIC_PIPELINE_PATHS) or any(
        guard._matches(path, rule) for path in paths for rule in rules
    ):
        return "pipeline-editors"
    return "allowed-maintainers-to-approve"


def read_open_prs(page):
    # Keep only identities and requests. Titles and descriptions never leave gh.
    projection = ("map({number, state, draft, user: {login: .user.login},"
                  " head: {sha: .head.sha}, requested_teams: [.requested_teams[] | {slug}],"
                  " base: {ref: .base.ref, sha: .base.sha, repo: {full_name: .base.repo.full_name}}})")
    return json.loads(bounded_stdout(
        ["gh", "api", f"repos/{REPO}/pulls?state=open&per_page=100&page={page}", "--jq", projection],
        max_bytes=MAX_CHANGED_BYTES, timeout=30,
    ))


def route_target(source, *, apply=False, read=cli_read, read_page=read_file_page, write=None, teams=None):
    """Request only. Leave approval decisions and existing reviewers untouched."""
    number = source["number"]
    if (type(number) is not int or number <= 0 or source["base"]["repo"]["full_name"] != REPO
            or source["base"]["ref"] not in BRANCHES
            or not all(SHA.fullmatch(source[part]["sha"]) for part in ("base", "head"))):
        raise Refused("Invalid routing identity")
    prefix = f"repos/{REPO}/pulls/{number}"

    def current():
        pr = read(prefix)
        if pr["base"]["repo"]["full_name"] != REPO or not same_pr(source, pr):
            raise Moved("Pull request changed during automatic routing")
        return pr

    count = current()["changed_files"]
    team = target_team(prefix, count, read_page)

    def requested():
        pr = current()
        if pr["changed_files"] != count:
            raise Moved("Changed file inventory moved during routing")
        return team in {item["slug"] for item in pr["requested_teams"]}

    def answered():
        """GitHub clears a team request once a member reviews. Do not ask again for the same head."""
        reviews = read(prefix + "/reviews?per_page=100")
        if not isinstance(reviews, list) or len(reviews) >= 100:
            raise Refused("Review inventory unavailable or incomplete")
        members = {login.lower() for login in (teams() if teams else read_teams(read))[team]}
        return any(
            review["commit_id"] == source["head"]["sha"]
            and review["state"] in {"APPROVED", "CHANGES_REQUESTED", "COMMENTED"}
            and (review.get("user") or {}).get("login", "").lower() in members - {source["user"]["login"].lower()}
            for review in reviews
        )

    result = {"pr": number, "head": source["head"]["sha"], "team": team, "applied": False}
    if requested() or answered():
        return result
    if not apply:
        return {**result, "missing": True}
    try:
        write(prefix + "/requested_reviewers", "POST", {"team_reviewers": [team]})
    except subprocess.CalledProcessError as error:
        if re.search(r"\(HTTP (403|404|422)\)", str(error.stderr)):
            raise Refused(f"GitHub refused the review group request. {APP_HELP}") from None
        raise
    if not requested():
        raise Refused("Review request unconfirmed")
    return {**result, "applied": True}


def route_open(head=None, *, apply=False, read=cli_read, read_prs=read_open_prs, read_page=read_file_page, write=None):
    """Route ready PRs with this head, or every ready PR that has no managed group yet."""
    if head is not None and not SHA.fullmatch(head):
        raise Refused("Invalid routing identity")
    prs = []
    for page in range(1, MAX_PR_PAGES + 1):
        rows = read_prs(page)
        prs.extend(rows)
        if len(rows) < 100:
            break
    else:
        raise Refused("Open pull request inventory exceeds routing bounds")
    selected = [
        pr for pr in prs
        if not pr["draft"] and pr["base"]["ref"] in BRANCHES
        and (pr["head"]["sha"] == head if head else not TEAMS & {team["slug"] for team in pr["requested_teams"]})
    ]
    roster = []

    def teams():
        if not roster:
            roster.append(read_teams(read))
        return roster[0]

    results, failures = [], []
    for pr in selected:
        try:
            results.append(route_target(pr, apply=apply, read=read, read_page=read_page, write=write, teams=teams))
        except Moved as error:
            print(f"PR #{pr['number']}: {error}")
        except FAILURES as error:
            failures.append(f"PR #{pr['number']}: {error}")
    return results, failures


def require_group(pr_number, *, read=cli_read, classify=select_team):
    """An admin landing still needs its review group. The stricter group covers the ordinary one."""
    plan = route(pr_number, read=read, classify=classify)
    requested = {team["slug"] for team in read(f"repos/{REPO}/pulls/{pr_number}")["requested_teams"]}
    if plan["add"] and "pipeline-editors" not in requested:
        raise Refused(f"The {plan['team']} group is not on this PR. "
                      f"Run ./bin/hushh agents review-route --pr {pr_number} --apply")
    return plan["team"]


def native_codeowner_teams(pr_number, pr):
    """Confirm retained requests' native origin against the same complete PR view."""
    query = """query($number:Int!) { repository(owner:"hushh-labs",name:"hushh-research") {
      pullRequest(number:$number) { state isDraft headRefOid baseRefOid baseRefName
        reviewRequests(first:100) { totalCount pageInfo {hasNextPage} nodes {
          asCodeOwner requestedReviewer { __typename ... on Team {slug organization {login}} }
        } }
      }
    } }"""
    try:
        payload = json.loads(bounded_stdout(
            ["gh", "api", "graphql", "-f", f"query={query}", "-F", f"number={pr_number}"],
            max_bytes=2 * 1024 * 1024, timeout=30,
        ))
        current = payload["data"]["repository"]["pullRequest"]
        requests = current["reviewRequests"]
        nodes = requests["nodes"]
        complete = (
            not payload.get("errors") and type(current["isDraft"]) is bool and isinstance(nodes, list)
            and type(requests["totalCount"]) is int
            and requests["totalCount"] == len(nodes) <= 100
            and requests["pageInfo"]["hasNextPage"] is False
            and all(isinstance(node, dict) and type(node.get("asCodeOwner")) is bool
                    and isinstance(node.get("requestedReviewer"), dict) for node in nodes)
        )
        observed = {"state": current["state"].lower(), "draft": current["isDraft"],
                    "head": {"sha": current["headRefOid"]},
                    "base": {"sha": current["baseRefOid"], "ref": current["baseRefName"]}}
        if not complete or not same_pr(pr, observed):
            raise Refused("Native review requests are incomplete or their source changed")
        return {node["requestedReviewer"]["slug"] for node in nodes
                if node["asCodeOwner"] and node["requestedReviewer"]["__typename"] == "Team"
                and node["requestedReviewer"]["organization"]["login"] == REPO.split("/")[0]}
    except (KeyError, TypeError, AttributeError, json.JSONDecodeError) as error:
        raise Refused("Native review request metadata is unavailable") from error


def route(pr_number, *, apply=False, read=cli_read, write=None, classify=select_team,
          native_read=native_codeowner_teams):
    prefix = f"repos/{REPO}/pulls/{pr_number}"
    pr = read(prefix)
    if pr["state"] != "open" or pr["draft"] or pr["base"]["repo"]["full_name"] != REPO:
        raise Refused("Routing requires an open, ready canonical pull request")
    authority = read(f"repos/{REPO}/git/ref/heads/main")["object"]["sha"]
    expected = classify(pr, authority)
    if expected not in TEAMS:
        raise Refused("Unrecognized review Team")
    teams = read_teams(read)
    def approval_current():
        reviews = read(prefix + "/reviews?per_page=100")
        if not isinstance(reviews, list) or len(reviews) >= 100:
            raise Refused("Review inventory unavailable or incomplete")
        latest = {}
        for review in reviews:
            if review["state"] in {"APPROVED", "CHANGES_REQUESTED", "DISMISSED"}:
                latest[review["user"]["login"].lower()] = review
        eligible = {login.lower() for login in teams[expected]}
        return any(login in eligible and review["state"] == "APPROVED" and review["commit_id"] == pr["head"]["sha"] for login, review in latest.items())

    approved = approval_current()
    current = {team["slug"] for team in pr["requested_teams"]}
    remove = sorted((current & TEAMS) - {expected})
    add = expected not in current and not approved
    result = {"pr": pr_number, "head": pr["head"]["sha"], "team": expected, "add": add, "remove": remove, "already_approved": approved, "applied": False}
    if not apply or not (add or remove):
        return result
    actor = read("user")["login"]
    permissions = read(f"repos/{REPO}/collaborators/{actor}/permission")
    if permissions.get("permission") not in {"write", "admin", "maintain"}:
        raise Refused("Routing requires current repository write access")
    fresh = read(prefix)
    if not same_pr(pr, fresh):
        raise Refused("Pull request changed; replan before requesting review")
    approved = approval_current()
    current = {team["slug"] for team in fresh["requested_teams"]}
    add = expected not in current and not approved
    remove = sorted((current & TEAMS) - {expected})
    result.update(add=add, remove=remove, already_approved=approved)
    if add:
        write(prefix + "/requested_reviewers", "POST", {"team_reviewers": [expected]})
    observed = read(prefix)
    approved = approval_current()
    if not same_pr(pr, observed) or (not approved and expected not in {team["slug"] for team in observed["requested_teams"]}):
        raise Refused("Review request unconfirmed; inspect current state before retrying")
    remove = sorted(set(remove) & {team["slug"] for team in observed["requested_teams"]})
    if remove:
        write(prefix + "/requested_reviewers", "DELETE", {"reviewers": [], "team_reviewers": remove})
    final = read(prefix)
    approved = approval_current()
    if not same_pr(pr, final):
        raise Refused("Pull request changed during routing; replan")
    final_teams = {team["slug"] for team in final["requested_teams"]}
    if not approved and expected not in final_teams:
        raise Refused("Expected review Team request is unconfirmed")
    retained = (TEAMS & final_teams) - {expected}
    if retained:
        if expected == "pipeline-editors":
            raise Refused(
                "Protected PR still has a non-pipeline-editor review Team attached "
                f"({', '.join(sorted(retained))}); remove catch-all CODEOWNERS entries "
                "on the target branch before routing"
            )
        native_teams = native_read(pr_number, pr)
        confirmed = read(prefix)
        approved = approval_current()
        confirmed_teams = {team["slug"] for team in confirmed["requested_teams"]}
        confirmed_retained = (TEAMS & confirmed_teams) - {expected}
        if not same_pr(pr, confirmed) or not confirmed_retained <= retained:
            raise Refused("Pull request or review routing changed during native verification")
        if not approved and expected not in confirmed_teams:
            raise Refused("Expected review Team request is unconfirmed")
        if not confirmed_retained <= native_teams:
            raise Refused("Additional managed review Team remains without native code-owner evidence")
        if confirmed_retained:
            result["retained_native_codeowners"] = sorted(confirmed_retained)
        result["already_approved"] = approved
    result["applied"] = True
    return result


def write_request(path, method, body):
    subprocess.run(["gh", "api", path, "--method", method, "--input", "-"], input=json.dumps(body), text=True, capture_output=True, check=True, timeout=30)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--pr", type=int)
    source.add_argument("--open", action="store_true", help="Request missing groups on ready PRs (review routing workflow)")
    parser.add_argument("--head", default="", help="With --open, only the PRs at this exact head")
    parser.add_argument("--apply", action="store_true", help="Request the routed Team (manual --pr also reconciles managed Teams)")
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--json", action="store_true")
    output.add_argument("--text", action="store_true")
    args = parser.parse_args()
    if args.pr is not None and args.pr <= 0:
        parser.error("--pr must be positive")
    try:
        if args.open:
            results, failures = route_open(args.head or None, apply=args.apply, write=write_request)
            for result in results:
                print(f"PR #{result['pr']}: {result['team']} · {'requested' if result['applied'] else 'missing' if result.get('missing') else 'already covered'}")
            for failure in failures:
                print(f"::error::{failure}")
            return 1 if failures else 0
        result = route(args.pr, apply=args.apply, write=write_request)
        status = "reconciled" if result["applied"] else "no writes"
        if result.get("retained_native_codeowners"):
            if result["already_approved"]:
                status = "approval recorded"
            status += "; native code-owner request retained: " + ", ".join(result["retained_native_codeowners"])
        print(json.dumps(result, indent=2) if args.json else f"PR #{result['pr']}: {result['team']} · {status}")
        return 0
    except FAILURES as error:
        print(f"Review routing refused: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
