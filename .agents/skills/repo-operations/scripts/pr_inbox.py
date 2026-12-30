#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Read-only open pull-request inbox classifier for hussh-research.

Surfaces green unqueued PRs, zombie auto-merge PRs (not actually inside a merge
queue), external fork PRs ready for review/enqueue, PRs awaiting review or owner
Admin merge, direct-uat policy violations, stale backlogs, and potential
multi-base twin pairs without performing any GitHub mutations.
"""

from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import subprocess
import sys
import time
from typing import Any, Callable

DEFAULT_REPO = "hushh-labs/hushh-research"
DEFAULT_PAGE_SIZE = 12
MAX_PAGE_SIZE = 25
MAX_PAGES = 30
MAX_RETRIES = 4
DEFAULT_STALE_DAYS = 14
TRANSIENT_HTTP_RE = re.compile(r"\bHTTP (429|500|502|503|504)\b")
ALLOWED_UAT_HEAD_PREFIXES = (
    "train/",
    "release/",
    "ops/promote-dev-to-uat",
    "ops/sync-main-to-uat",
    "ops/backsync-",
    "hotfix/uat-",
)

OPEN_PRS_QUERY = """query($owner:String!, $name:String!, $first:Int!, $cursor:String) {
  repository(owner:$owner, name:$name) {
    pullRequests(states:OPEN, first:$first, after:$cursor, orderBy:{field:UPDATED_AT, direction:DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        baseRefName
        headRefName
        headRefOid
        isDraft
        isCrossRepository
        mergeable
        mergeStateStatus
        reviewDecision
        updatedAt
        additions
        deletions
        changedFiles
        author { login }
        autoMergeRequest { enabledAt enabledBy { login } mergeMethod }
        mergeQueueEntry { id position state }
        commits(last:1) {
          nodes {
            commit {
              statusCheckRollup { state }
            }
          }
        }
      }
    }
  }
}"""

BUCKET_ORDER = (
    "in_merge_queue",
    "external_fork_ready",
    "zombie_auto_merge",
    "green_unqueued",
    "needs_approval",
    "ci_running",
    "ci_failing",
    "conflicted",
    "draft",
    "other",
)


def _default_run_gh(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["gh", *args],
        capture_output=True,
        text=True,
        timeout=45,
        check=False,
    )


def _current_viewer(run_gh: Callable[[list[str]], subprocess.CompletedProcess[str]]) -> str:
    completed = run_gh(["api", "user"])
    if completed.returncode != 0:
        return ""
    try:
        payload = json.loads(completed.stdout or "{}")
    except ValueError:
        return ""
    return str(payload.get("login") or "")


def fetch_open_prs(
    repo: str,
    *,
    page_size: int = DEFAULT_PAGE_SIZE,
    run_gh: Callable[[list[str]], subprocess.CompletedProcess[str]] = _default_run_gh,
    sleep: Callable[[float], None] = time.sleep,
) -> list[dict[str, Any]]:
    """Fetch open PR metadata via lean paginated GraphQL with transient backoff."""
    if "/" not in repo or len(repo.split("/")) != 2:
        raise ValueError(f"Invalid repository slug: {repo!r}")
    if page_size < 1 or page_size > MAX_PAGE_SIZE:
        raise ValueError(f"page_size must be between 1 and {MAX_PAGE_SIZE}")
    owner, name = repo.split("/", 1)
    nodes: list[dict[str, Any]] = []
    cursor: str | None = None
    for page in range(MAX_PAGES):
        cmd = [
            "api",
            "graphql",
            "-f",
            f"query={OPEN_PRS_QUERY}",
            "-f",
            f"owner={owner}",
            "-f",
            f"name={name}",
            "-F",
            f"first={page_size}",
        ]
        if cursor:
            cmd.extend(["-f", f"cursor={cursor}"])
        payload: dict[str, Any] | None = None
        last_error = ""
        for attempt in range(MAX_RETRIES):
            completed = run_gh(cmd)
            if completed.returncode == 0:
                try:
                    parsed = json.loads(completed.stdout or "{}")
                except ValueError as err:
                    last_error = f"invalid JSON on page {page + 1}: {err}"
                else:
                    if not parsed.get("errors"):
                        payload = parsed
                        break
                    last_error = f"GraphQL error on page {page + 1}"
            else:
                stderr = (completed.stderr or "").strip()
                last_error = stderr.splitlines()[0] if stderr else f"exit {completed.returncode}"
                if not TRANSIENT_HTTP_RE.search(stderr) and attempt == 0 and "timeout" not in stderr.lower():
                    raise RuntimeError(f"GitHub query failed on page {page + 1}: {last_error}")
            if attempt + 1 < MAX_RETRIES:
                sleep(2.0 * (attempt + 1))
        if payload is None:
            raise RuntimeError(f"GitHub query failed after {MAX_RETRIES} attempts: {last_error}")
        conn = (
            payload.get("data", {})
            .get("repository", {})
            .get("pullRequests", {})
        )
        page_nodes = conn.get("nodes")
        if not isinstance(page_nodes, list):
            raise RuntimeError("Malformed pullRequests payload from GitHub GraphQL")
        nodes.extend(row for row in page_nodes if isinstance(row, dict))
        page_info = conn.get("pageInfo") or {}
        if not page_info.get("hasNextPage"):
            break
        cursor = page_info.get("endCursor")
        if not cursor:
            break
    return nodes


def _extract_ci_state(node: dict[str, Any]) -> str:
    commits = (node.get("commits") or {}).get("nodes") or []
    if not commits:
        return "NONE"
    rollup = ((commits[0] or {}).get("commit") or {}).get("statusCheckRollup")
    if not isinstance(rollup, dict):
        return "NONE"
    return str(rollup.get("state") or "NONE").upper()


def is_direct_uat_non_train(base_ref: str, head_ref: str) -> bool:
    return base_ref == "uat" and not head_ref.startswith(ALLOWED_UAT_HEAD_PREFIXES)


def classify_pr(
    node: dict[str, Any],
    *,
    now: datetime,
    stale_days: int = DEFAULT_STALE_DAYS,
    viewer: str = "",
) -> dict[str, Any]:
    number = int(node["number"])
    author = str((node.get("author") or {}).get("login") or "unknown")
    base = str(node.get("baseRefName") or "")
    head = str(node.get("headRefName") or "")
    head_sha = str(node.get("headRefOid") or "")
    is_draft = bool(node.get("isDraft"))
    is_fork = bool(node.get("isCrossRepository"))
    mergeable = str(node.get("mergeable") or "UNKNOWN").upper()
    merge_state = str(node.get("mergeStateStatus") or "UNKNOWN").upper()
    review = node.get("reviewDecision")
    ci_state = _extract_ci_state(node)
    auto_merge = bool(node.get("autoMergeRequest"))
    queue_entry = node.get("mergeQueueEntry")
    in_queue = isinstance(queue_entry, dict) and bool(queue_entry.get("id"))
    updated_raw = str(node.get("updatedAt") or "")
    age_days = 0.0
    if updated_raw:
        try:
            updated_dt = datetime.fromisoformat(updated_raw.replace("Z", "+00:00"))
            age_days = max(0.0, round((now - updated_dt).total_seconds() / 86400.0, 1))
        except ValueError:
            age_days = 0.0
    stale = age_days >= float(stale_days)
    direct_uat_violation = is_direct_uat_non_train(base, head)

    if in_queue:
        bucket = "in_merge_queue"
        hint = "monitor Queue Validation to terminal state"
    elif is_draft:
        bucket = "draft"
        hint = "author draft; preserve until marked ready"
    elif is_fork and ci_state == "SUCCESS" and mergeable == "MERGEABLE":
        bucket = "external_fork_ready"
        hint = "explicit current-head Approve review first, then enqueue"
    elif auto_merge:
        bucket = "zombie_auto_merge"
        if mergeable == "CONFLICTING":
            hint = "auto-merge stalled into conflict; verify whether superseded twin or rebase"
        elif ci_state == "SUCCESS" and base == "main" and viewer and author == viewer:
            hint = "auto-merge waits forever on self-review; use two-step admin-merge"
        elif ci_state == "SUCCESS" and base in {"dev", "uat"}:
            hint = "check if already landed twin; otherwise Approve (if other author) + enqueue"
        elif ci_state in {"FAILURE", "ERROR"}:
            hint = "auto-merge blocked on failing CI; diagnose or close if superseded"
        else:
            hint = "auto-merge active without mergeQueueEntry; review or explicitly enqueue"
    elif mergeable == "CONFLICTING":
        bucket = "conflicted"
        hint = "verify diff for unique unmerged work before closing or rebasing"
    elif ci_state in {"PENDING", "EXPECTED"}:
        bucket = "ci_running"
        hint = "watch PR Validation via event-driven shell watcher"
    elif ci_state == "SUCCESS" and mergeable == "MERGEABLE":
        if merge_state in {"CLEAN", "HAS_HOOKS", "UNSTABLE"}:
            bucket = "green_unqueued"
            if viewer and author == viewer and base in {"dev", "uat"}:
                hint = "enqueue directly via gh pr merge --merge --match-head-commit"
            elif base in {"dev", "uat"}:
                hint = "explicit current-head Approve review required (author != enqueuer), then enqueue"
            else:
                hint = "enqueue via gh pr merge --merge --match-head-commit"
        else:
            bucket = "needs_approval"
            if base == "main" and viewer and author == viewer:
                hint = "run two-step ./bin/hushh agents admin-merge preflight then --apply"
            else:
                hint = "needs current-head independent or pipeline-editors review"
    elif ci_state in {"FAILURE", "ERROR"}:
        bucket = "ci_failing"
        hint = "retarget to dev (PR Base Policy)" if direct_uat_violation else "inspect failing check logs"
    else:
        bucket = "other"
        hint = "mergeability still computing or no check rollup reported"

    return {
        "number": number,
        "title": str(node.get("title") or ""),
        "author": author,
        "base": base,
        "head": head,
        "head_sha": head_sha[:10],
        "bucket": bucket,
        "ci_state": ci_state,
        "mergeable": mergeable,
        "merge_state": merge_state,
        "review_decision": review,
        "auto_merge": auto_merge,
        "in_queue": in_queue,
        "is_fork": is_fork,
        "is_draft": is_draft,
        "age_days": age_days,
        "stale": stale,
        "direct_uat_non_train": direct_uat_violation,
        "changed_files": int(node.get("changedFiles") or 0),
        "additions": int(node.get("additions") or 0),
        "deletions": int(node.get("deletions") or 0),
        "hint": hint,
    }


def detect_potential_twins(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Flag open multi-base PR groups sharing author, exact branch/SHA, or non-trivial diff shape.

    Results are advisory only: verify titles and diffs before closing any PR.
    """
    groups: dict[tuple[Any, ...], list[dict[str, Any]]] = defaultdict(list)
    for row in records:
        if row["changed_files"] > 0 and (row["additions"] + row["deletions"]) >= 20:
            groups[(row["author"], row["changed_files"], row["additions"], row["deletions"])].append(row)
    findings: list[dict[str, Any]] = []
    for (author, files, adds, dels), items in sorted(
        groups.items(), key=lambda kv: -max(i["number"] for i in kv[1])
    ):
        bases = {i["base"] for i in items}
        if len(items) > 1 and len(bases) > 1:
            findings.append({
                "author": author,
                "changed_files": files,
                "additions": adds,
                "deletions": dels,
                "prs": [
                    {"number": i["number"], "base": i["base"], "bucket": i["bucket"], "title": i["title"]}
                    for i in sorted(items, key=lambda x: -x["number"])
                ],
            })
    return findings


def build_report(
    nodes: list[dict[str, Any]],
    *,
    repo: str,
    now: datetime,
    stale_days: int = DEFAULT_STALE_DAYS,
    base_filter: str | None = None,
    author_filter: str | None = None,
    viewer: str = "",
) -> dict[str, Any]:
    records = [classify_pr(node, now=now, stale_days=stale_days, viewer=viewer) for node in nodes]
    if base_filter:
        records = [r for r in records if r["base"] == base_filter]
    if author_filter:
        records = [r for r in records if r["author"].lower() == author_filter.lower()]
    counts = Counter(r["bucket"] for r in records)
    by_base = Counter(r["base"] for r in records)
    return {
        "repository": repo,
        "generated_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "viewer": viewer or None,
        "stale_days_threshold": stale_days,
        "filters": {"base": base_filter, "author": author_filter},
        "total_open": len(records),
        "stale_count": sum(1 for r in records if r["stale"]),
        "auto_merge_count": sum(1 for r in records if r["auto_merge"]),
        "direct_uat_non_train_count": sum(1 for r in records if r["direct_uat_non_train"]),
        "by_base": dict(sorted(by_base.items())),
        "by_bucket": {bucket: counts.get(bucket, 0) for bucket in BUCKET_ORDER if counts.get(bucket, 0)},
        "potential_twins": detect_potential_twins(records),
        "prs": records,
    }


def render_text(report: dict[str, Any], *, max_per_bucket: int = 12) -> str:
    lines = [
        f"PR Inbox ({report['repository']}) @ {report['generated_at']} [read-only]",
        (
            f"Total open: {report['total_open']} | By base: {report['by_base']} | "
            f"Auto-merge set: {report['auto_merge_count']} | "
            f"Stale (>={report['stale_days_threshold']}d): {report['stale_count']} | "
            f"Direct UAT non-train: {report['direct_uat_non_train_count']}"
        ),
        "",
        "Buckets:",
    ]
    for bucket, count in report["by_bucket"].items():
        lines.append(f"  - {bucket}: {count}")

    actionable_buckets = (
        "in_merge_queue",
        "external_fork_ready",
        "green_unqueued",
        "needs_approval",
        "zombie_auto_merge",
        "ci_running",
    )
    by_bucket: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in report["prs"]:
        by_bucket[row["bucket"]].append(row)

    for bucket in actionable_buckets:
        items = by_bucket.get(bucket)
        if not items:
            continue
        lines.append("")
        lines.append(f"[{bucket}] ({len(items)}):")
        for row in sorted(items, key=lambda r: (r["age_days"], -r["number"]))[:max_per_bucket]:
            flags = []
            if row["is_fork"]:
                flags.append("fork")
            if row["auto_merge"]:
                flags.append("auto")
            if row["direct_uat_non_train"]:
                flags.append("direct-uat")
            flag_str = f" ({','.join(flags)})" if flags else ""
            lines.append(
                f"  #{row['number']} [{row['base']}] {row['author']} {row['age_days']}d "
                f"{row['ci_state']}/{row['mergeable']}{flag_str} - {row['title'][:64]}"
            )
            lines.append(f"      -> {row['hint']}")
        if len(items) > max_per_bucket:
            lines.append(f"  ... and {len(items) - max_per_bucket} more (use --json for full list)")

    twins = report.get("potential_twins") or []
    if twins:
        lines.append("")
        lines.append(f"[potential_multi_base_twins] ({len(twins)} - verify titles/diffs before closing):")
        for group in twins:
            members = ", ".join(f"#{p['number']}({p['base']})" for p in group["prs"])
            lines.append(
                f"  - {group['author']} ({group['changed_files']}f +{group['additions']}/-{group['deletions']}): {members}"
            )
    return "\n".join(lines)


def _security_line() -> str:
    """Agents read the inbox before they claim work, so open advisories are shown here too."""
    script = Path(__file__).resolve().parents[2] / "dependency-security-hygiene/scripts/open_advisories.py"
    try:
        done = subprocess.run([sys.executable, "-B", str(script), "--brief"], capture_output=True, text=True, timeout=20)
        if done.returncode == 0 and done.stdout.strip():
            return done.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    return "Security: not checked. Run ./bin/hushh agents security."


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=DEFAULT_REPO, help="GitHub owner/name slug")
    parser.add_argument("--base", choices=("dev", "uat", "main"), help="Filter by base branch")
    parser.add_argument("--author", help="Filter by PR author login")
    parser.add_argument("--stale-days", type=int, default=DEFAULT_STALE_DAYS, help="Staleness threshold in days")
    parser.add_argument("--page-size", type=int, default=DEFAULT_PAGE_SIZE, help="GraphQL page size (1..25)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--json", action="store_true", help="Output structured JSON")
    mode.add_argument("--text", action="store_true", help="Output concise human summary (default)")
    args = parser.parse_args(argv)

    viewer = _current_viewer(_default_run_gh)
    nodes = fetch_open_prs(args.repo, page_size=args.page_size)
    report = build_report(
        nodes,
        repo=args.repo,
        now=datetime.now(timezone.utc),
        stale_days=args.stale_days,
        base_filter=args.base,
        author_filter=args.author,
        viewer=viewer,
    )
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(render_text(report))
        print(_security_line())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
