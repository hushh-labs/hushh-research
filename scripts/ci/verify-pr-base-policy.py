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
from collections.abc import Iterator
from pathlib import Path
from typing import Any

try:
    import release_version_control as release
except ModuleNotFoundError:  # Imported by path from a repository-root test runner.
    from scripts.ci import release_version_control as release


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
RELEASE_VERSION_FILE = release.CANONICAL_VERSION_REL
RELEASE_VERSION_SURFACES = frozenset({
    release.BACKEND_PYPROJECT_REL, release.BACKEND_UV_LOCK_REL, release.POD_RELEASE_JSON_REL,
    release.ANDROID_BUILD_GRADLE_REL, release.IOS_PBXPROJ_REL, release.WEB_PACKAGE_LOCK_REL,
    release.WEB_PACKAGE_JSON_REL, release.MORPHY_PACKAGE_JSON_REL,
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
        ["git", "-C", str(repo), *args], check=True, capture_output=True
    ).stdout.decode("utf-8", errors="surrogateescape")


def _blob(repo: Path, commit: str, path: str) -> str:
    """Mode and object id of a path, or empty when the commit does not have it."""
    return _git(repo, "ls-tree", commit, "--", f":(top,literal){path}").split("\t", 1)[0]


def _release_values(repo: Path, commit: str) -> tuple[str, str]:
    config = json.loads(_git(repo, "show", f"{commit}:{RELEASE_VERSION_FILE}"))
    code = release.compute_android_version_code(config["version"], resubmit_slot=config.get("android_resubmit_slot", 0))
    return config["version"], str(code)


def _bumped_manifest(path: str, text: str, old: str, new: str, old_code: str, new_code: str) -> str:
    """Apply only sync_versions' shipping field edits, in memory, to the reviewed parent."""
    def change(source: str, selector: re.Pattern[str], expected: str = old, replacement: str = new) -> str:
        match = selector.search(source)
        if not match or match.group(2) != expected:
            return source
        return source[:match.start(2)] + replacement + source[match.end(2):]

    if path == release.BACKEND_PYPROJECT_REL:
        return change(text, release.PYPROJECT_VERSION_RE)
    if path == release.BACKEND_UV_LOCK_REL:
        return change(text, release.UV_LOCK_PKG_VERSION_RE)
    if path == release.ANDROID_BUILD_GRADLE_REL:
        text = change(text, release.GRADLE_VERSION_CODE_RE, old_code, new_code)
        return change(text, release.GRADLE_VERSION_NAME_RE)
    if path == release.IOS_PBXPROJ_REL:
        def bump_target(match: re.Match[str]) -> str:
            bundle = release.PBX_BUNDLE_ID_RE.search(match.group(2))
            if not bundle or bundle.group(1).strip('"') not in release.IOS_SHIPPING_BUNDLE_IDS:
                return match.group()
            return change(match.group(), release.PBX_MARKETING_RE)

        return release.PBX_BUILD_SETTINGS_RE.sub(bump_target, text)
    # JSON shipping manifests start with an optional name and the root version.
    # The lockfile also records it under packages[""], never under node_modules.
    root = r'\{\s*(?:"name"\s*:\s*"[^"]+"\s*,\s*)?"version"\s*:\s*"'
    text = change(text, re.compile(r'(\A\s*' + root + r')([^"]+)"'))
    if path == release.WEB_PACKAGE_LOCK_REL:
        text = change(text, re.compile(r'("packages"\s*:\s*\{\s*""\s*:\s*' + root + r')([^"]+)"'))
    return text


def _only_version_changed(repo: Path, parent: str, commit: str, path: str) -> bool:
    """A manifest also pins dependencies, so only the release number may move."""
    if path != RELEASE_VERSION_FILE and path not in RELEASE_VERSION_SURFACES:
        return False
    if not all(_blob(repo, ref, path).startswith("100644 blob ") for ref in (parent, commit)):
        return False
    if path == RELEASE_VERSION_FILE:
        before = json.loads(_git(repo, "show", f"{parent}:{path}"))
        after = json.loads(_git(repo, "show", f"{commit}:{path}"))
        if not isinstance(before, dict) or not isinstance(after, dict):
            return False
        # sync_versions changes these three fields. Release parity still owns
        # the version sequence and Android code calculations.
        version = after.pop("version", None)
        before.pop("version", None)
        if not isinstance(version, str) or not release.STRICT_YYMN_RE.fullmatch(version):
            return False
        for field in ("android_resubmit_slot", "previous_android_version_code"):
            before.pop(field, None)
            value = after.pop(field, 0)
            if type(value) is not int or value < 0:
                return False
        return before == after
    old_version, old_code = _release_values(repo, parent)
    new_version, new_code = _release_values(repo, commit)
    before = _git(repo, "show", f"{parent}:{path}")
    after = _git(repo, "show", f"{commit}:{path}")
    return after == _bumped_manifest(path, before, old_version, new_version, old_code, new_code)


def _changes(repo: Path, *revisions: str) -> Iterator[tuple[str, list[str], str]]:
    """Read complete commit deltas in one pass, preserving even unusual path bytes."""
    # A leading NUL before each header and -z after each field separate records
    # by two NULs. Neither a raw diff field nor a file name can contain a NUL.
    log = _git(
        repo, "log", "--format=%x00%H %P", "-z", "--raw", "--no-abbrev",
        "--no-renames", "--ignore-submodules=none", "--diff-merges=off", *revisions, "--",
    )
    if log:
        for record in log.strip("\0").split("\0\0"):
            header, _, delta = record.partition("\0")
            commit, *parents = header.split()
            yield commit, parents, delta


def promotion_violations(
    repo: Path, *, head: str, dev: str = "refs/remotes/origin/dev",
    reviewed: tuple[str, ...] = ("refs/remotes/origin/uat", "refs/remotes/origin/main"),
) -> list[str]:
    """Name every change on a promotion branch that Dev, UAT and Main never carried.

    A commit passes when it is reachable from one of those branches, when it is
    an exact copy of a Dev commit's file changes, or when it only moves the release
    number or rebuilds generated contracts. A merge passes when each path it
    resolved by hand matches one of its parents or Dev. Resolve anything else
    on Dev first. Raises when git cannot answer, so the caller refuses.
    """
    if _git(repo, "rev-parse", "--is-shallow-repository").strip() != "false":
        raise ValueError("full Git history is required for a UAT promotion")
    if _git(repo, "cat-file", "-t", head).strip() != "commit":
        raise ValueError("the promotion head must be a commit")
    # git cherry ignores whitespace, including inside strings and indentation.
    # Compare every path, old/new mode and full object ID as one atomic change.
    copies: set[str] | None = None
    violations: list[str] = []
    for commit, parents, delta in _changes(repo, head, "--not", dev, *reviewed):
        if len(parents) == 1:
            if copies is None:
                copies = {raw for _, _, raw in _changes(repo, "--no-merges", dev, "--not", head)}
            if delta in copies:
                continue
            # Without rename detection each raw record has metadata and one path.
            fields = delta.split("\0") if delta else []
            if len(fields) % 2:
                raise ValueError("unexpected Git raw diff")
            paths = fields[1::2]
            extra = [
                path for path in paths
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


def _first_parent_contains(repo: Path, *, head: str, ancestor: str) -> bool:
    """Return True iff `ancestor` appears on `head`'s first-parent lineage."""
    target = _git(repo, "rev-parse", "--verify", f"{ancestor}^{{commit}}").strip()
    lineage = _git(repo, "rev-list", "--first-parent", head).splitlines()
    return target in lineage


def verify_promotion_source(
    repo: Path,
    *,
    head_ref: str,
    head_sha: str,
    intake_branch: str,
    uat_branch: str = "uat",
    base_sha: str = "",
) -> tuple[bool, str]:
    if not re.fullmatch(r"[0-9a-f]{40}", head_sha):
        return False, f"UAT promotion head={head_ref} needs its exact head commit to prove it came from '{intake_branch}'."
    if base_sha and not re.fullmatch(r"[0-9a-f]{40}", base_sha):
        return False, f"UAT promotion head={head_ref} has an invalid target base commit."
    uat_target = base_sha or f"refs/remotes/origin/{uat_branch}"
    try:
        if _git(repo, "rev-parse", "--is-shallow-repository").strip() != "false":
            raise ValueError("full Git history is required for a UAT promotion")
        if _git(repo, "cat-file", "-t", head_sha).strip() != "commit":
            raise ValueError("the promotion head must be a commit")
        # Verify the intake branch ref exists before inspecting promotion ancestry.
        _git(repo, "rev-parse", "--verify", f"refs/remotes/origin/{intake_branch}^{{commit}}")
        uat_commit = _git(repo, "rev-parse", "--verify", f"{uat_target}^{{commit}}").strip()
        has_uat_first_parent = _first_parent_contains(repo, head=head_sha, ancestor=uat_commit)
    except (subprocess.CalledProcessError, OSError, ValueError, KeyError, TypeError):
        # Never echo command lines, local paths, raw stderr or manifest contents.
        detail = "verify full Git history, the head commit, remote branch refs and release manifests"
        return False, f"UAT promotion head={head_ref} could not be compared with '{intake_branch}': {detail}"
    if not has_uat_first_parent:
        return (
            False,
            f"UAT promotion head={head_ref} does not include current '{uat_branch}' ({uat_commit[:12]}) "
            f"in its first-parent history. Cut the promotion branch from current '{uat_branch}' "
            f"and merge '{intake_branch}' into it before opening this pull request.",
        )
    try:
        violations = promotion_violations(
            repo, head=head_sha, dev=f"refs/remotes/origin/{intake_branch}",
        )
    except (subprocess.CalledProcessError, OSError, ValueError, KeyError, TypeError):
        # Never echo command lines, local paths, raw stderr or manifest contents.
        detail = "verify full Git history, the head commit, remote branch refs and release manifests"
        return False, f"UAT promotion head={head_ref} could not be compared with '{intake_branch}': {detail}"
    if violations:
        return (
            False,
            f"UAT promotion head={head_ref} carries work that is not on '{intake_branch}':\n  "
            + "\n  ".join(violations[:20])
            + f"\nLand it on '{intake_branch}' first, then promote. An urgent UAT-only fix uses 'hotfix/uat-<slug>'.",
        )
    return True, f"UAT promotion source verified for head={head_ref} against '{intake_branch}' and permitted train changes."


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
    parser.add_argument("--base-sha", default="", help="Exact PR base commit; optional current-UAT anchor")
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
    uat_branch = str(branch_flow.get("uat_branch") or "uat")
    base_sha = args.base_sha or os.environ.get("PR_BASE_SHA", "")
    if ok and base_ref == uat_branch and head_ref.startswith(UAT_PROMOTION_PREFIXES):
        ok, message = verify_promotion_source(
            _repo_root(),
            head_ref=head_ref,
            head_sha=args.head_sha,
            intake_branch=str(branch_flow.get("intake_branch") or "dev"),
            uat_branch=uat_branch,
            base_sha=base_sha,
        )
        print(message)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
