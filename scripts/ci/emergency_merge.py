#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Emergency landing for organization admins, and the check that finds every use.

`merge` lands one exact PR head on dev, uat or main when CI is failed or stuck.
`audit` runs after each landing. A PR that landed without a green CI Status Gate,
through this command or the GitHub button, gets full checks and one open issue.
Neither one deploys, and neither one authorizes a deploy or a release.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time

from github_team_authority import REPOSITORY, SHA, Refused, cli_read, require

BRANCHES = ("dev", "uat", "main")
GATE = "CI Status Gate"
ACTIONS_APP = 15368
MAX_COMMITS = 25
MAX_CHECK_PAGES = 5


def write(path, method, body):
    """One request with a JSON body. Text never passes through a shell. Never retried."""
    result = subprocess.run(
        ["gh", "api", "-H", "X-GitHub-Api-Version: 2026-03-10", "--method", method, path, "--input", "-"],
        input=json.dumps(body), capture_output=True, text=True, timeout=60,
    )
    if result.returncode:
        status = re.search(r"HTTP \d{3}", result.stderr or "")
        raise Refused(f"GitHub refused {method} {path} ({status[0] if status else 'no confirmed answer'})")
    return json.loads(result.stdout) if result.stdout.strip() else {}


def org_admin(read):
    """The live role of the signed-in person. No list in this repository grants it."""
    login = read("user").get("login")
    role = read("user/memberships/orgs/hushh-labs")
    require(
        bool(login) and role.get("user", {}).get("login") == login
        and role.get("organization", {}).get("login") == "hushh-labs"
        and role.get("state") == "active" and role.get("role") == "admin",
        "Only an active organization admin may use the emergency merge",
    )
    return login


def checks(read, sha):
    """The newest run of every check on one commit, as {name: result}."""
    newest = {}
    for page in range(1, MAX_CHECK_PAGES + 1):
        rows = read(f"repos/{REPOSITORY}/commits/{sha}/check-runs?per_page=100&page={page}")["check_runs"]
        for row in rows:
            if row["app"]["id"] == ACTIONS_APP and row["id"] > newest.get(row["name"], (0, ""))[0]:
                newest[row["name"]] = row["id"], row["conclusion"] or row["status"]
        if len(rows) < 100:
            return {name: result for name, (_, result) in newest.items()}
    raise Refused("Check inventory exceeds its bound")


def not_green(results):
    listed = {GATE: "missing", **results}
    return [f"{name}: {result}" for name, result in sorted(listed.items())
            if result not in {"success", "skipped", "neutral"} or (name == GATE and result != "success")]


def bullets(rows):
    shown = [f"- {row.replace('`', '')}" for row in rows[:20]]
    return "\n".join(shown + ([f"- and {len(rows) - 20} more"] if len(rows) > 20 else []))


def run_full_checks(read, send, branch, sha):
    """Start full checks once per landed commit. They test the branch tip at that moment."""
    runs = read(f"repos/{REPOSITORY}/actions/workflows/ci.yml/runs"
                f"?event=workflow_dispatch&head_sha={sha}&per_page=20")["workflow_runs"]
    if runs:
        return runs[0]["html_url"]
    started = send(f"repos/{REPOSITORY}/actions/workflows/ci.yml/dispatches", "POST",
                   {"ref": branch, "inputs": {"scope": "all"}})
    require(str(started.get("html_url", "")).startswith(f"https://github.com/{REPOSITORY}/actions/runs/"),
            "Full checks were requested but their run is unconfirmed; check the Actions page")
    return started["html_url"]


def review_group(number):
    from queue_combined_result import Refused as QueueRefused, require_review_group

    try:
        return require_review_group(number)
    except QueueRefused as error:
        raise Refused(str(error)) from None


def merge(number, head, reason, *, apply=False, read=cli_read, send=write, group=review_group):
    reason = " ".join((reason or "").split())
    require(type(number) is int and number > 0 and SHA.fullmatch(head or ""), "Give the PR number and its full head SHA")
    require(10 <= len(reason) <= 500 and reason.isprintable(), "Give a plain reason of 10 to 500 characters")
    pr_path = f"repos/{REPOSITORY}/pulls/{number}"

    def candidate():
        person, pr = org_admin(read), read(pr_path)
        require(pr["base"]["repo"]["full_name"] == REPOSITORY and pr["base"]["ref"] in BRANCHES,
                "The emergency merge covers dev, uat and main only")
        require(pr["state"] == "open" and pr["draft"] is False, "The PR must be open and ready for review")
        require(pr["head"]["sha"] == head, "The PR head changed; review the new head first")
        require(pr["mergeable"] is True, "GitHub has not confirmed a clean merge; resolve conflicts or try again")
        return person, pr["base"]["ref"], group(number)

    person, branch, team = candidate()
    failing = not_green(checks(read, head))
    print(f"Emergency merge of PR #{number} into {branch}\n  head: {head}\n  admin: {person}\n"
          f"  review group: {team}\n  reason: {reason}\n  not green:")
    print(bullets(failing) if failing else "  nothing. The ordinary queue or admin-merge should be used instead.")
    if not apply:
        print("Plan only. With --apply: post the reason, merge this head, start full checks, record the result.\n"
              "This never deploys and never authorizes a deploy or a release.")
        return None
    require(candidate() == (person, branch, team), "The PR or your access changed; plan again")
    comments = f"repos/{REPOSITORY}/issues/{number}/comments"
    send(comments, "POST", {"body": f"**Emergency merge by an organization admin**\n\nReason: {reason}\n\n"
         f"Head: {head}\n\nNot green at this moment:\n{bullets(failing) or '- nothing'}"})
    try:
        send(f"{pr_path}/merge", "PUT", {"sha": head, "merge_method": "merge"})
        refusal = ""
    except (Refused, subprocess.SubprocessError, OSError, ValueError) as error:
        refusal = str(error)  # GitHub may still have merged. Read back before deciding.
    landed = read(pr_path)
    require(landed.get("merged") is True and landed["head"]["sha"] == head,
            f"The merge is not confirmed; inspect the PR and do not repeat blindly. {refusal}")
    sha = landed["merge_commit_sha"]
    print(f"Landed on {branch} as {sha}. Nothing was deployed.")
    try:
        run = run_full_checks(read, send, branch, sha)
    except (Refused, subprocess.SubprocessError, OSError, ValueError, KeyError) as error:
        run = f"not started ({error}). The landing check starts them."
    send(comments, "POST", {"body": f"**Emergency merge landed**\n\nCommit: {sha}\n\nFull checks: {run}\n\n"
         "This did not deploy anything and does not authorize a deploy or a release."})
    print(f"Full checks: {run}")
    return sha


def landed_commits(read, before, after):
    """First-parent commits of one push, oldest first."""
    commits, sha = [], after
    while sha != before:
        require(len(commits) < MAX_COMMITS, "The push is larger than this check covers or rewrote history")
        commits.append(sha)
        parents = read(f"repos/{REPOSITORY}/git/commits/{sha}")["parents"]
        require(bool(parents), "The previous branch tip is not in this history")
        sha = parents[0]["sha"]
    return commits[::-1]


def landed_pr(read, branch, sha, *, sleep=time.sleep):
    for attempt in range(4):
        for pr in read(f"repos/{REPOSITORY}/commits/{sha}/pulls?per_page=100"):
            if pr["merge_commit_sha"] == sha and pr["merged_at"] and pr["base"]["ref"] == branch:
                return read(f"repos/{REPOSITORY}/pulls/{pr['number']}")
        if attempt < 3:
            sleep(10)
    raise Refused(f"Commit {sha} reached {branch} without a merged PR; inspect it")


def audit(branch, before, after, *, read=cli_read, send=write, sleep=time.sleep):
    require(branch in BRANCHES and SHA.fullmatch(before) and SHA.fullmatch(after), "Landing event is invalid")
    found = []
    for sha in landed_commits(read, before, after):
        pr = landed_pr(read, branch, sha, sleep=sleep)
        results = checks(read, pr["head"]["sha"])
        # A queue landing is also proven by the gate on its combined commit.
        if results.get(GATE) == "success" or checks(read, sha).get(GATE) == "success":
            continue
        found.append(pr["number"])
        run = run_full_checks(read, send, branch, sha)
        title = f"PR #{pr['number']} landed on {branch} without green checks"
        existing = read(f"repos/{REPOSITORY}/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100")
        if any(issue["title"] == title for issue in existing):
            continue
        send(f"repos/{REPOSITORY}/issues", "POST", {"title": title, "body":
             f"PR #{pr['number']} landed on {branch} before its checks passed.\n\n"
             f"Merged by: `{(pr.get('merged_by') or {}).get('login', 'unknown')}`\n\nCommit: {sha}\n\n"
             f"Not green on its head:\n{bullets(not_green(results))}\n\nFull checks: {run}\n\n"
             "Close this when the full checks pass or the change is fixed or reverted."})
        print(f"::warning::{title}")
    return found


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    landing = commands.add_parser("merge", help="Plan or run one emergency merge")
    landing.add_argument("--pr", type=int, required=True)
    landing.add_argument("--sha", required=True)
    landing.add_argument("--reason", required=True)
    landing.add_argument("--apply", action="store_true")
    commands.add_parser("audit", help="Check the commits of one push event (landing workflow)")
    args = parser.parse_args()
    try:
        if args.command == "merge":
            merge(args.pr, args.sha, args.reason, apply=args.apply)
        else:
            with open(os.environ["GITHUB_EVENT_PATH"], encoding="utf-8") as source:
                event = json.load(source)
            found = audit(event["ref"].removeprefix("refs/heads/"), event["before"], event["after"])
            print(f"Landings without green checks: {len(found)}")
    except (Refused, subprocess.SubprocessError, OSError, ValueError, KeyError, TypeError) as error:
        print(f"{'::error::' if args.command == 'audit' else ''}Refused: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
