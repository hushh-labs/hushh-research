#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Fail closed on PR target branches that bypass the PR train."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _load_policy(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _event_pr_refs(event_path: str | None) -> tuple[str, str]:
    if not event_path:
        return "", ""
    event_file = Path(event_path)
    if not event_file.exists():
        return "", ""
    payload = json.loads(event_file.read_text(encoding="utf-8"))
    pull_request = payload.get("pull_request") or {}
    base = pull_request.get("base") or {}
    head = pull_request.get("head") or {}
    return str(base.get("ref") or ""), str(head.get("ref") or "")


def _event_pr_actor(event_path: str | None) -> str:
    """Resolve the PR author login from the event payload.

    Prefer the PR author over GITHUB_ACTOR, which can be a re-runner rather than
    the person who opened the PR.
    """
    if not event_path:
        return ""
    event_file = Path(event_path)
    if not event_file.exists():
        return ""
    payload = json.loads(event_file.read_text(encoding="utf-8"))
    pull_request = payload.get("pull_request") or {}
    user = pull_request.get("user") or {}
    return str(user.get("login") or "")


def _governed_maintainers(policy: dict[str, Any]) -> set[str]:
    """Direct Main intake is explicit; it grants neither merge nor bypass."""
    main_policy = policy.get("main") or {}
    if "merge_users" in main_policy:
        users = main_policy["merge_users"]
        return {login for login in users if isinstance(login, str) and login} if isinstance(users, list) else set()
    # Compatibility for already-published policies during the staged rollout.
    return {str(login) for key in ("review_bypass_users", "merge_queue_bypass_users")
            for login in main_policy.get(key, []) if login}


DEFAULT_UAT_ALLOWED_HEAD_PREFIXES: tuple[str, ...] = (
    "train/",
    "release/",
    "ops/promote-dev-to-uat",
    "promote/dev-to-uat",
    "ops/sync-main-to-uat",
    "sync/main-to-uat",
    "ops/backsync-",
    "hotfix/uat-",
    "uat-hotfix/",
    "fix/uat-hotfix-",
)
URGENT_UAT_HOTFIX_PREFIXES: tuple[str, ...] = (
    "hotfix/uat-",
    "uat-hotfix/",
    "fix/uat-hotfix-",
)

# Branches that claim to carry reviewed Dev work into UAT. The name alone proves
# nothing, so their commits are checked against Dev as well.
UAT_PROMOTION_PREFIXES: tuple[str, ...] = (
    "train/",
    "release/",
    "ops/promote-dev-to-uat",
    "promote/dev-to-uat",
)
RELEASE_VERSION_FILE = "config/release-version.json"
# Written by `./bin/hushh release bump` (sync_versions in release_version_control.py).
RELEASE_VERSION_SURFACES = frozenset({
    "consent-protocol/pyproject.toml",
    "consent-protocol/uv.lock",
    "deploy/pod-release.json",
    "hushh-webapp/android/app/build.gradle",
    "hushh-webapp/ios/App/App.xcodeproj/project.pbxproj",
    "hushh-webapp/package-lock.json",
    "hushh-webapp/package.json",
    "hushh-webapp/packages/morphy/package.json",
})
# Rebuilt from source on a train. Governance regenerates and compares them.
GENERATED_CONTRACTS = frozenset({
    "consent-protocol/contracts/kai/one-capability-graph.v1.json",
    "contracts/architecture/runtime-topology-index.v1.json",
    "contracts/kai/one-capability-graph.v1.json",
    "hushh-webapp/contracts/kai/one-capability-graph.v1.json",
    "hushh-webapp/lib/generated/one-location-workflow-card-catalog.v1.ts",
})


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True, errors="surrogateescape"
    ).stdout


def _blob(repo: Path, commit: str, path: str) -> str:
    """Mode and object id of a path, or empty when the commit does not have it."""
    return _git(repo, "ls-tree", commit, "--", f":(top,literal){path}").split("\t", 1)[0]


def _release_values(repo: Path, commit: str) -> tuple[str, str]:
    config = json.loads(_git(repo, "show", f"{commit}:{RELEASE_VERSION_FILE}"))
    year, month, sequence = (int(part) for part in config["version"].split("."))
    slot = int(config.get("android_resubmit_slot") or 0)
    return config["version"], str(year * 10_000_000 + month * 100_000 + sequence * 10 + slot)


def _only_version_changed(repo: Path, parent: str, commit: str, path: str) -> bool:
    """A manifest also pins dependencies, so only the release number may move."""
    if path == RELEASE_VERSION_FILE:
        return True
    if path not in RELEASE_VERSION_SURFACES or not _blob(repo, parent, path) or not _blob(repo, commit, path):
        return False
    old_version, old_code = _release_values(repo, parent)
    new_version, new_code = _release_values(repo, commit)
    before = _git(repo, "show", f"{parent}:{path}").split("\n")
    after = _git(repo, "show", f"{commit}:{path}").split("\n")
    return len(before) == len(after) and all(
        old == new or old.replace(old_version, new_version).replace(old_code, new_code) == new
        for old, new in zip(before, after)
    )


def promotion_violations(
    repo: Path, *, head: str, dev: str = "origin/dev", reviewed: tuple[str, ...] = ("origin/uat", "origin/main")
) -> list[str]:
    """Name every change on a promotion branch that Dev, UAT and Main never carried.

    A commit passes when it is reachable from one of those branches, when it is
    a patch-identical copy of a Dev commit, or when it only moves the release
    number or rebuilds generated contracts. A merge passes when each path it
    resolved by hand matches one of its parents or Dev. Resolve anything else
    on Dev first. Raises when git cannot answer, so the caller refuses.
    """
    known = ("--not", dev, *reviewed)
    copies = {
        line[2:] for line in _git(repo, "cherry", dev, head).splitlines() if line.startswith("- ")
    }
    violations: list[str] = []
    for line in _git(repo, "rev-list", "--parents", head, *known).splitlines():
        commit, *parents = line.split()
        if commit in copies:
            continue
        if len(parents) == 1:
            listed = _git(repo, "diff-tree", "--no-commit-id", "--no-renames", "--name-only", "-r", "-z", commit)
            extra = [
                path for path in listed.split("\0")
                if path and path not in GENERATED_CONTRACTS and not _only_version_changed(repo, parents[0], commit, path)
            ]
        elif len(parents) == 2:
            listed = _git(repo, "show", "--remerge-diff", "--no-renames", "--format=", "--name-only", "-z", commit)
            extra = [
                path for path in listed.split("\0")
                if path and path not in GENERATED_CONTRACTS
                and _blob(repo, commit, path) not in {_blob(repo, ref, path) for ref in (*parents, dev)}
            ]
        else:
            extra = ["<unsupported parent count>"]
        if extra:
            shown = ", ".join(extra[:5]) + (f" and {len(extra) - 5} more" if len(extra) > 5 else "")
            violations.append(f"{commit[:12]}: {shown}")
    return violations


def verify_promotion_source(repo: Path, *, head_ref: str, head_sha: str, intake_branch: str) -> tuple[bool, str]:
    if not re.fullmatch(r"[0-9a-f]{40}", head_sha):
        return False, f"UAT promotion head={head_ref} needs its exact head commit to prove it came from '{intake_branch}'."
    try:
        violations = promotion_violations(repo, head=head_sha, dev=f"origin/{intake_branch}")
    except (subprocess.CalledProcessError, OSError, ValueError, KeyError) as error:
        detail = (getattr(error, "stderr", "") or str(error)).strip()[:300]
        return False, f"UAT promotion head={head_ref} could not be compared with '{intake_branch}': {detail}"
    if violations:
        return (
            False,
            f"UAT promotion head={head_ref} carries work that is not on '{intake_branch}':\n  "
            + "\n  ".join(violations[:20])
            + f"\nLand it on '{intake_branch}' first, then promote. An urgent UAT-only fix uses 'hotfix/uat-<slug>'.",
        )
    return True, f"UAT promotion source verified: every change on head={head_ref} is already on '{intake_branch}'."


def evaluate(
    policy: dict[str, Any],
    *,
    base_ref: str,
    head_ref: str,
    actor: str = "",
) -> tuple[bool, str]:
    branch_flow = policy.get("branch_flow") or {}
    main_branch = str(branch_flow.get("promotion_branch") or "main")
    uat_branch = str(branch_flow.get("uat_branch") or "uat")
    train_branch = str(branch_flow.get("train_branch") or "integration/pr-train")
    intake_branch = str(branch_flow.get("intake_branch") or train_branch)
    allowed_main_heads = set(branch_flow.get("main_allowed_head_branches") or [train_branch])
    allowed_uat_prefixes = tuple(
        str(prefix)
        for prefix in (branch_flow.get("uat_allowed_head_prefixes") or DEFAULT_UAT_ALLOWED_HEAD_PREFIXES)
        if prefix
    )

    if not base_ref:
        return False, "PR base ref is missing; cannot enforce branch target policy."

    if base_ref == uat_branch:
        if head_ref and any(head_ref.startswith(prefix) for prefix in allowed_uat_prefixes):
            if head_ref.startswith(URGENT_UAT_HOTFIX_PREFIXES):
                return (
                    True,
                    f"PR base policy passed: urgent UAT hotfix head={head_ref} targeting {uat_branch} admitted "
                    f"(mandatory immediate back-sync into '{intake_branch}' required after merge).",
                )
            return (
                True,
                f"PR base policy passed: governed promotion/sync head={head_ref} targeting {uat_branch} admitted.",
            )
        return (
            False,
            f"Direct feature/fix PRs into '{uat_branch}' are blocked (head={head_ref or '<unknown>'}). "
            f"Ordinary developer and agent work MUST target '{intake_branch}' (gh pr create --base {intake_branch}). "
            f"Promote converged '{intake_branch}' work via './bin/hushh agents release-parity --require-clean-upstream --text' "
            f"and a Release Train PR ('train/YY.M.N'), or use 'ops/sync-main-to-uat-*' for Main parity syncs. "
            f"Only urgent UAT-only emergencies may use 'hotfix/uat-<slug>' (and must be back-synced to '{intake_branch}' immediately).",
        )

    if policy.get("authorization", {}).get("native_teams"):
        # Opening a proposal grants no merge authority. Trusted queue admission
        # checks the actual requester against current production membership.
        return True, f"PR destination {base_ref} recorded; live-team merge admission remains required."
    if base_ref == main_branch and head_ref not in allowed_main_heads:
        # Governed maintainers may merge directly into main from any branch. The
        # CI Status Gate, merge queue, and Main Post-Merge Smoke Gate still
        # apply, so this only removes the train-branch detour, not the safety
        # gates. Non-maintainers must still target the train branch.
        maintainers = _governed_maintainers(policy)
        if actor and actor in maintainers:
            return (
                True,
                f"PR base policy passed: governed maintainer '{actor}' may propose "
                f"head={head_ref or '<unknown>'} directly into {main_branch}.",
            )
        allowed = ", ".join(sorted(allowed_main_heads))
        return (
            False,
            f"Direct PRs into {main_branch} are blocked for non-maintainers. "
            f"Target {intake_branch}, or promote {allowed} into {main_branch}.",
        )
    return True, f"PR base policy passed for head={head_ref or '<unknown>'} base={base_ref}."


def self_test(policy: dict[str, Any]) -> int:
    branch_flow = policy.get("branch_flow") or {}
    main_branch = str(branch_flow.get("promotion_branch") or "main")
    uat_branch = str(branch_flow.get("uat_branch") or "uat")
    train_branch = str(branch_flow.get("train_branch") or "integration/pr-train")
    intake_branch = str(branch_flow.get("intake_branch") or train_branch)
    maintainers = sorted(_governed_maintainers(policy))
    a_maintainer = maintainers[0] if maintainers else "maintainer"
    team_authority = policy.get("authorization", {}).get("native_teams") is True
    # Intake can propose changes; current team permission is enforced at merge.
    # Direct PRs to uat are strictly gated to release trains, Main parity syncs, and urgent hotfixes.
    # (base_ref, head_ref, actor, expected)
    cases = [
        (main_branch, train_branch, "", True),
        (main_branch, "feature/example", "", team_authority),
        (main_branch, "feature/example", "not-a-maintainer", team_authority),
        (main_branch, "feature/example", a_maintainer, True),
        (train_branch, "feature/example", "", True),
        (intake_branch, "feature/example", "", True),
        (uat_branch, "feat/random-feature", a_maintainer, False),
        (uat_branch, "fix/ordinary-bug", a_maintainer, False),
        (uat_branch, "codex/agent-branch", a_maintainer, False),
        (uat_branch, "train/26.12.1", a_maintainer, True),
        (uat_branch, "ops/promote-dev-to-uat-26-12-1", a_maintainer, True),
        (uat_branch, "ops/sync-main-to-uat-26-12-1", a_maintainer, True),
        (uat_branch, "hotfix/uat-crash-recovery", a_maintainer, True),
        ("feature/stack-base", "feature/follow-up", "", True),
    ]
    failures: list[str] = []
    for base_ref, head_ref, actor, expected in cases:
        ok, message = evaluate(policy, base_ref=base_ref, head_ref=head_ref, actor=actor)
        print(message)
        if ok != expected:
            failures.append(
                f"expected {expected} for head={head_ref} base={base_ref} actor={actor!r}, got {ok}"
            )
    explicit = {**policy, "main": {"merge_users": ["allowed"],
                "review_bypass_users": ["legacy"], "merge_queue_bypass_users": ["legacy"]}}
    for actor, expected in (("allowed", True), ("legacy", False)):
        ok, _ = evaluate(explicit, base_ref=main_branch, head_ref="ops/example", actor=actor)
        if ok != (True if team_authority else expected):
            failures.append("Explicit Main intake must be independent of bypass lists")
    if failures:
        for failure in failures:
            print(f"ERROR: {failure}", file=sys.stderr)
        return 1
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify PR target branch policy.")
    parser.add_argument("--base-ref", default="")
    parser.add_argument("--head-ref", default="")
    parser.add_argument("--head-sha", default="", help="Exact PR head commit; required for a UAT promotion branch")
    parser.add_argument("--actor", default="")
    parser.add_argument("--policy-file", default=str(_repo_root() / "config/ci-governance.json"))
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()

    policy = _load_policy(Path(args.policy_file))
    if args.self_test:
        return self_test(policy)

    base_ref = args.base_ref
    head_ref = args.head_ref
    if not base_ref:
        base_ref, head_ref = _event_pr_refs(os.environ.get("GITHUB_EVENT_PATH"))

    actor = args.actor or os.environ.get("GITHUB_ACTOR", "")
    if not actor:
        actor = _event_pr_actor(os.environ.get("GITHUB_EVENT_PATH"))

    ok, message = evaluate(policy, base_ref=base_ref, head_ref=head_ref, actor=actor)
    print(message)
    branch_flow = policy.get("branch_flow") or {}
    if ok and base_ref == str(branch_flow.get("uat_branch") or "uat") and head_ref.startswith(UAT_PROMOTION_PREFIXES):
        ok, message = verify_promotion_source(
            _repo_root(), head_ref=head_ref, head_sha=args.head_sha,
            intake_branch=str(branch_flow.get("intake_branch") or "dev"),
        )
        print(message)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
