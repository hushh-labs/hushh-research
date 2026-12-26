#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh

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
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]
POLICY_PATH = REPO_ROOT / "config" / "ci-governance.json"
DEFAULT_PROTECTED_PATHS = [
    ".github/workflows/",
    ".github/actions/",
    "scripts/ci/",
    "hushh-webapp/scripts/testing/affected-tests.mjs",
    "hushh-webapp/scripts/testing/affected-tests.test.mjs",
    "hushh-webapp/scripts/testing/playwright-shard.cjs",
    "deploy/",
    "config/ci-governance.json",
]


def _load_policy() -> dict:
    if os.environ.get("GITHUB_EVENT_NAME") in {"pull_request", "pull_request_target"}:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        base = str(event["pull_request"]["base"]["sha"])
        if not re.fullmatch(r"[0-9a-f]{40}", base):
            raise PolicyError("Unproven protected-policy base")
        # A proposed policy change must not authorize itself.
        raw = subprocess.check_output(
            ["git", "show", f"{base}:config/ci-governance.json"], cwd=REPO_ROOT, text=True
        )
        policy = json.loads(raw)
        branch = event["pull_request"]["base"].get("ref")
        if branch in {"dev", "uat"} and policy.get("authorization", {}).get("native_teams") is True:
            repository = "hushh-labs/hushh-research"
            pr = event["pull_request"]
            if (os.environ.get("GITHUB_REPOSITORY") != repository
                    or event.get("repository", {}).get("full_name") != repository
                    or pr["base"].get("repo", {}).get("full_name") != repository):
                raise GuardResolutionError("Main policy requires a canonical Dev/UAT destination")
            from queue_combined_result import authority_policy
            try:
                _, policy = authority_policy(repository, branch, base)
            except (ValueError, OSError, subprocess.SubprocessError):
                raise GuardResolutionError("Protected Main editing policy is unavailable") from None
        if policy.get("authorization", {}).get("native_teams") and os.environ.get("GITHUB_ACTIONS") != "true":
            from github_team_authority import local_policy
            policy = local_policy(policy)
        return policy
    policy = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    if policy.get("authorization", {}).get("native_teams") and os.environ.get("GITHUB_ACTIONS") != "true":
        from github_team_authority import local_policy
        policy = local_policy(policy)
    return policy


def _normalize_csv(value: str | None) -> list[str]:
    if not value:
        return []
    return [item.strip() for item in value.split(",") if item.strip()]


def _matches(path: str, protected_path: str) -> bool:
    if protected_path.endswith("/"):
        return path.startswith(protected_path)
    return path == protected_path


def _fetch_pr_files(repo: str, pr_number: int, token: str) -> list[str]:
    files: list[str] = []
    page = 1
    while True:
        url = (
            f"https://api.github.com/repos/{repo}/pulls/{pr_number}/files"
            f"?per_page=100&page={page}"
        )
        request = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        with urllib.request.urlopen(request, timeout=20) as response:
            raw = response.read(2 * 1024 * 1024 + 1)
            if len(raw) > 2 * 1024 * 1024:
                raise GuardResolutionError("Changed-file response exceeded its bound")
            payload = json.loads(raw.decode("utf-8"))
        if not isinstance(payload, list):
            raise GuardResolutionError("Malformed changed-file inventory")
        if not payload:
            break
        for item in payload:
            if not isinstance(item, dict):
                raise GuardResolutionError("Malformed changed-file inventory")
            files.extend(str(item[key]).strip() for key in ("filename", "previous_filename") if item.get(key))
        if page >= 30:
            raise GuardResolutionError("Changed-file inventory exceeded its bound")
        page += 1
    return files


class GuardResolutionError(RuntimeError):
    """Raised when a PR's changed-file list cannot be resolved.

    The guard must FAIL CLOSED on resolution failure: if we cannot determine
    which files a pull request touches, we cannot prove the change is safe, so
    we refuse rather than wave it through. Historically this path returned an
    empty list, which the caller treated as "nothing to enforce" and passed —
    a silent fail-open that disabled the guard entirely whenever GH_TOKEN was
    not wired into the job environment.
    """


def _git_diff_pr_files(base_sha: str, head_sha: str) -> list[str]:
    """Fail-closed git fallback when GitHub's 3,000-file REST API ceiling is hit."""
    for label, sha in (("base", base_sha), ("head", head_sha)):
        if len(sha) != 40 or any(ch not in "0123456789abcdefABCDEF" for ch in sha):
            raise GuardResolutionError(f"Invalid PR {label} SHA for git changed-file fallback")
        verify = subprocess.run(
            ["git", "rev-parse", "--verify", f"{sha}^{{commit}}"],
            capture_output=True,
            text=True,
            check=False,
        )
        if verify.returncode != 0:
            raise GuardResolutionError(
                f"Cannot verify PR {label} commit '{sha}' locally for changed-file fallback"
            )
    diff = subprocess.run(
        ["git", "diff", "--name-only", "-z", "--no-renames", f"{base_sha}...{head_sha}"],
        capture_output=True,
        check=False,
    )
    if diff.returncode != 0:
        raise GuardResolutionError("Local git diff failed during changed-file fallback")
    files = [
        entry.decode("utf-8", errors="strict").strip()
        for entry in diff.stdout.split(b"\x00")
        if entry
    ]
    if not files:
        raise GuardResolutionError("Local git diff resolved zero changed files during fallback")
    return files


def _files_from_event(args: argparse.Namespace) -> list[str]:
    if args.files:
        return _normalize_csv(args.files)
    event_name = args.event_name or os.environ.get("GITHUB_EVENT_NAME", "")
    if event_name not in {"pull_request", "pull_request_target"}:
        return []
    event_path = os.environ.get("GITHUB_EVENT_PATH", "")
    if not event_path:
        raise GuardResolutionError(
            "GITHUB_EVENT_PATH is unset on a pull_request event; cannot resolve "
            "changed files to enforce protected-surface policy."
        )
    try:
        payload = json.loads(Path(event_path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise GuardResolutionError(
            f"Could not read GitHub event payload at '{event_path}': {exc}"
        ) from exc
    pull_request = payload.get("pull_request") or {}
    pr_number = args.pr_number or pull_request.get("number")
    repo = args.repo or os.environ.get("GITHUB_REPOSITORY", "").strip()
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    missing = [
        name
        for name, value in (
            ("pr_number", pr_number),
            ("repo", repo),
            ("GH_TOKEN/GITHUB_TOKEN", token),
        )
        if not value
    ]
    if missing:
        raise GuardResolutionError(
            "Cannot resolve PR changed files for protected-surface enforcement; "
            f"missing required input(s): {', '.join(missing)}. Wire GH_TOKEN into "
            "the governance job and ensure the repo/PR context is present."
        )
    assert pr_number is not None  # narrowed by the `missing` guard above
    try:
        return _fetch_pr_files(repo=str(repo), pr_number=int(pr_number), token=str(token))
    except GuardResolutionError as exc:
        if "exceeded its bound" not in str(exc):
            raise
        base_sha = str((pull_request.get("base") or {}).get("sha") or "").strip()
        head_sha = str((pull_request.get("head") or {}).get("sha") or "").strip()
        return _git_diff_pr_files(base_sha, head_sha)


class PolicyError(RuntimeError):
    """The policy cannot be read as a cohort. Never resolved by guessing a wider one."""


def resolve_allowed_users(main_policy: dict) -> list[str]:
    """Who may edit protected pipeline surfaces. Fails CLOSED, and loudly.

    This used to read ``protected_pipeline_edit_users or review_bypass_users or []``,
    and that fallback WIDENED. Measured 2026-09-04: the narrow key held 8 logins and
    ``review_bypass_users`` held 14, so DELETING the narrow key would have read in the
    diff as a narrowing while silently granting six more people the right to edit
    workflows, deploy config, and this policy itself -- the exact surfaces this guard
    exists to protect. A fail-safe that widens is not a fail-safe.

    An absent or empty key is therefore a configuration error that stops the run. That
    is the one outcome nobody can mistake for a grant: a missing cohort is answered by
    restating the cohort, never by inheriting somebody else's.
    """
    if "protected_pipeline_edit_users" not in main_policy:
        raise PolicyError(
            "config/ci-governance.json is missing main.protected_pipeline_edit_users. "
            "Refusing to fall back to a wider list; restore the key rather than letting "
            "its absence promote anyone."
        )
    raw = main_policy.get("protected_pipeline_edit_users") or []
    if not isinstance(raw, list) or not all(
        isinstance(login, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}", login) for login in raw
    ):
        raise PolicyError("#11902: Malformed pipeline-editors authority")
    users = sorted(set(raw))
    if not users:
        raise PolicyError(
            "main.protected_pipeline_edit_users is empty. Refusing to widen to another "
            "list; state the cohort explicitly, even if that cohort is one person."
        )
    return users


SEMANTIC_PIPELINE_PATHS = ("hushh-webapp/package.json", "packages/hushh-mcp/package.json", "consent-protocol/scripts/test-ci.manifest.txt")


def authored_change_base(target: str, head: str, *, repository_root: Path) -> str:
    """Attribute a PR's edits without treating newer destination work as removal."""
    from process_group import BoundedReadError, bounded_stdout

    if not all(isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (target, head)):
        raise GuardResolutionError("Authored comparison requires pinned target and head commits")
    try:
        bases = bounded_stdout(
            ["git", "-C", str(repository_root), "merge-base", "--all", target, head],
            max_bytes=256, timeout=30,
        ).decode("ascii").splitlines()
    except (BoundedReadError, OSError, UnicodeDecodeError) as error:
        raise GuardResolutionError("Authored merge base is unavailable; reconcile the destination history") from error
    if len(bases) != 1 or not re.fullmatch(r"[0-9a-f]{40}", bases[0]):
        raise GuardResolutionError("Authored merge base is ambiguous or invalid")
    return bases[0]


def backend_test_identities(raw: str) -> set[str]:
    """Parse test identities, never pytest options or executable shell input."""
    if not isinstance(raw, str) or not 0 < len(raw.encode("utf-8")) <= 1024 * 1024:
        raise ValueError("unbounded test manifest")
    identities = [line for line in raw.splitlines() if line.strip() and not line.lstrip().startswith("#")]
    if not identities or len(identities) != len(set(identities)) or any(
        not re.fullmatch(r"tests/[A-Za-z0-9_./-]+\.py", item) or ".." in item.split("/") for item in identities
    ):
        raise ValueError("malformed test identities")
    return set(identities)


def _ci_npm_roots(revision: str, *, repository_root=None) -> set[str]:
    """Read literal npm entrypoints from the pinned, already-protected pipeline callers."""
    repository_root = Path(repository_root) if repository_root is not None else REPO_ROOT
    present = subprocess.run(["git", "cat-file", "-e", f"{revision}^{{commit}}"], cwd=repository_root,
                             capture_output=True, check=False, timeout=30)
    if present.returncode:
        subprocess.run(["git", "fetch", "--no-tags", "origin", revision], cwd=repository_root,
                       check=True, capture_output=True, timeout=90)
    files = subprocess.check_output(
        ["git", "ls-tree", "-r", "--name-only", revision, "--", ".github/workflows", "scripts/ci"],
        cwd=repository_root, text=True, timeout=30,
    ).splitlines()
    callers = [path for path in files if path.startswith(".github/workflows/") and path.endswith((".yml", ".yaml"))
               or path.startswith("scripts/ci/") and path.endswith(".sh") and not Path(path).name.startswith("test_")]
    if not callers or len(callers) > 200:
        raise GuardResolutionError("Pinned CI callers are unavailable or incomplete")
    roots = {"preinstall", "install", "postinstall", "prepublish", "prepare",
             "prepack", "postpack", "prepublishOnly", "publish", "postpublish"}
    for path in callers:
        raw = subprocess.check_output(["git", "show", f"{revision}:{path}"], cwd=repository_root, text=True, timeout=30)
        code = "\n".join(line for line in raw.splitlines() if not line.lstrip().startswith(("#", "//")))
        if re.search(r"\bnpm\s+(?:run|run-script)\s+[\"'$]", code):
            raise GuardResolutionError("Dynamic CI npm invocation requires explicit owner reconciliation")
        roots.update(re.findall(r"\bnpm(?:\s+--prefix\s+[^\s;&|]+)?\s+(?:run|run-script)\s+(?:(?:--prefix\s+[^\s;&|]+|--if-present)\s+)*([A-Za-z0-9_:.-]+)", code))
        roots.update(re.findall(r"\bnpm\s+(test|start|restart)\b", code))
    return roots


def _reachable_npm_scripts(scripts: dict, roots: set[str]) -> set[str]:
    pending, seen, reachable = [(key, True) for key in roots], set(), set()
    while pending:
        key, hooks = pending.pop()
        if (key, hooks) in seen:
            continue
        seen.add((key, hooks))
        reachable.add(key)
        body = scripts.get(key, "")
        # Hook events do not recursively invent prepre/postpost hooks.
        if hooks:
            pending.extend((("pre" + key, False), ("post" + key, False)))
        if re.search(r"\bnpm\s+(?:run|run-script)\s+[\"'$]", body):
            raise GuardResolutionError("Dynamic CI script dependency requires explicit owner reconciliation")
        references = re.findall(r"\bnpm(?:\s+--prefix\s+[^\s;&|]+)?\s+(?:run|run-script)\s+(?:(?:--prefix\s+[^\s;&|]+|--if-present)\s+)*([A-Za-z0-9_:.-]+)", body)
        references.extend(re.findall(r"\bnpm\s+(test|start|restart)\b", body))
        pending.extend((reference, True) for reference in references)
    return reachable


def semantic_pipeline_changes(changed_files, *, base, head, authority=None, read_blob=None, script_roots=None, repository_root=None) -> list[str]:
    """Protect script changes/test removals without gating dependency edits/test additions."""
    selected = [path for path in SEMANTIC_PIPELINE_PATHS if path in changed_files]
    if not selected:
        return []
    if not all(isinstance(revision, str) and re.fullmatch(r"[0-9a-f]{40}", revision) for revision in (base, head)):
        raise GuardResolutionError("Manifest review requires pinned base and head commits")

    def git_blob(revision, path):
        object_name = f"{revision}:{path}"
        size = subprocess.check_output(["git", "cat-file", "-s", object_name], cwd=repository_root, text=True, timeout=30)
        if not size.strip().isdigit() or not 0 < int(size.strip()) <= 1024 * 1024:
            raise GuardResolutionError("Manifest exceeds the protected-review bound")
        return subprocess.check_output(["git", "show", object_name], cwd=repository_root, text=True, timeout=30)

    repository_root = Path(repository_root) if repository_root is not None else REPO_ROOT
    reader = read_blob or git_blob
    protected = []
    for path in selected:
        values = []
        for revision in (base, head):
            try:
                raw = reader(revision, path)
                if not isinstance(raw, str) or len(raw.encode("utf-8")) > 1024 * 1024:
                    raise ValueError("unbounded manifest")
                if path.endswith("package.json"):
                    parsed = json.loads(raw)
                    value = parsed.get("scripts") if isinstance(parsed, dict) else None
                    if not isinstance(value, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in value.items()):
                        raise ValueError("missing or malformed scripts")
                else:
                    value = backend_test_identities(raw)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                raise GuardResolutionError("Pinned manifest is missing or malformed; CI authority is unproven") from error
            values.append(value)
        if path.endswith("package.json"):
            revision = authority or base
            if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-f]{40}", revision):
                raise GuardResolutionError("CI script authority revision is unproven")
            roots = _ci_npm_roots(revision, repository_root=repository_root) if script_roots is None else set(script_roots)
            reachable = _reachable_npm_scripts(values[0], roots) | _reachable_npm_scripts(values[1], roots)
            changed = any(values[0].get(key) != values[1].get(key) for key in reachable)
        else:
            changed = bool(values[0] - values[1])
        if changed:
            protected.append(path)
    return protected


def evaluate(
    *,
    changed_files: list[str],
    actor: str,
    allowed_users: list[str],
    protected_paths: list[str],
    owner_approvals: list[str] | None = None,
) -> tuple[int, str]:
    """Pure decision core for protected-surface enforcement.

    Returns (exit_code, message). 0 = allowed/not-applicable, 1 = blocked.
    Kept side-effect-free so it can be unit-tested via --self-test.
    """
    protected_changes = sorted(
        path
        for path in changed_files
        if any(_matches(path, protected_path) for protected_path in protected_paths)
    )
    if not protected_changes:
        return 0, "Protected pipeline edit guard: no protected pipeline surfaces changed."

    actor = actor.strip()
    approved_by = sorted(set(owner_approvals or []) & set(allowed_users))
    if actor in allowed_users or approved_by:
        return 0, (
            "Protected pipeline edit guard: allowed "
            f"(author={actor}, approved_by={approved_by}, files={protected_changes})."
        )

    return 1, (
        "ERROR: protected pipeline surfaces changed by non-sanctioned actor "
        f"'{actor or '<unknown>'}'.\n"
        f"ERROR: protected files={protected_changes}\n"
        f"ERROR: allowed users={allowed_users}"
    )


def owner_queue_approval(*, author: str, requester: str, review: str | None, main_policy: dict) -> list[str]:
    """An owner's explicit queue request approves their own captured PR head.

    The queue owner supplies authenticated membership and exact head evidence.
    This grants review authority only, never CI, queue or deployment bypass.
    """
    owners = set(resolve_allowed_users(main_policy))
    exceptions = set(main_policy.get("review_bypass_users", []))
    if not exceptions <= owners or main_policy.get("review_bypass_team_slug"):
        raise PolicyError("Owner approval must not inherit a broader review bypass")
    if review in {"APPROVED", "REVIEW_REQUIRED", None} and author == requester and requester in exceptions:
        return [requester]
    return []


def _review_pages(read, path: str, label: str):
    for page in range(1, 21):
        rows = read(f"{path}?per_page=100&page={page}")
        if not isinstance(rows, list) or len(rows) > 100:
            raise GuardResolutionError(f"Malformed {label} inventory")
        yield from rows
        if len(rows) < 100:
            return
    raise GuardResolutionError(f"{label} inventory exceeded its bound")


def _latest_reviews(repo: str, number: int, token: str = "", *, read=None,
                    dismissal_context=None) -> dict[str, dict]:
    """Keep the full history until all dismissals are reconciled, then project decisions."""
    from github_security_authority import GitHub

    read_page = read if read is not None else GitHub(repo, token).read
    reviews = list(_review_pages(read_page, f"repos/{repo}/pulls/{number}/reviews", "protected-review"))
    latest: dict[str, dict] = {}
    for row in reviews:
        if not isinstance(row, dict) or not isinstance(row.get("user"), dict):
            raise GuardResolutionError("Malformed protected review")
        login = row["user"].get("login")
        if (not isinstance(login, str) or not login or type(row.get("id")) is not int
                or row["id"] <= 0 or row.get("state") not in
                {"APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED", "PENDING"}):
            raise GuardResolutionError("Unverified protected review")
        if row["state"] not in {"COMMENTED", "PENDING"}:
            if not isinstance(row.get("commit_id"), str) or not re.fullmatch(r"[a-f0-9]{40}", row["commit_id"]):
                raise GuardResolutionError("Protected review has no verified commit")
            if row["id"] > latest.get(login, {}).get("id", 0):
                latest[login] = row
    if dismissal_context is not None and any(row["state"] == "DISMISSED" for row in reviews):
        from review_dismissal_authority import check_review_dismissals

        author, head, owners = dismissal_context
        if not owners:
            raise PolicyError("#11902: Missing pipeline-editors authority")
        editors = {login.lower() for login in owners}
        try:
            events = list(_review_pages(read_page, f"repos/{repo}/issues/{number}/events", "#11902 dismissal"))
        except (ValueError, RuntimeError, OSError) as exc:
            raise GuardResolutionError("#11902: Could not verify complete dismissal history") from exc
        try:
            resolved = check_review_dismissals(
                author=author, head=head, events=events, reviews=reviews, is_authority=editors.__contains__,
            )
        except ValueError as exc:
            raise PolicyError(str(exc)) from None
        # Removing a resolved withdrawal must never revive an older approval.
        latest = {login: row for login, row in latest.items() if row["id"] not in resolved}
    return latest


def approved_owners(latest: dict[str, dict], head: str, allowed: list[str]) -> list[str]:
    return sorted(login for login, row in latest.items()
                  if login in allowed and row["state"] == "APPROVED" and row["commit_id"] == head)


def _owner_approvals(repo: str, number: int, head: str, allowed: list[str], token: str = "", *, read=None) -> list[str]:
    """Only a current-head, non-dismissed approval from a protected owner counts."""
    return approved_owners(_latest_reviews(repo, number, token, read=read), head, allowed)


def uncontested_reviews(repo: str, number: int, head: str, *, author: str, owners: list[str], read):
    latest = _latest_reviews(repo, number, read=read, dismissal_context=(author, head, owners))
    for row in latest.values():
        if row["state"] == "CHANGES_REQUESTED" or (
                row["state"] == "DISMISSED" and row["commit_id"] == head):
            raise PolicyError("Resolve the outstanding or withdrawn review before merge")
    return latest


def _self_test() -> int:
    allowed = ["kushaltrivedi5", "ankitkumarsingh1702"]
    paths = list(DEFAULT_PROTECTED_PATHS)
    cases: list[tuple[str, list[str], str, int]] = [
        # name, changed_files, actor, expected_exit
        ("community edits governance config", ["config/ci-governance.json"], "random-contributor", 1),
        ("community edits a workflow", [".github/workflows/ci.yml"], "random-contributor", 1),
        ("maintainer edits governance config", ["config/ci-governance.json"], "kushaltrivedi5", 0),
        ("community edits only app code", ["hushh-webapp/app/page.tsx"], "random-contributor", 0),
        ("community edits scripts/ci", ["scripts/ci/orchestrate.sh"], "random-contributor", 1),
        ("community edits unit selector", ["hushh-webapp/scripts/testing/affected-tests.mjs"], "random-contributor", 1),
    ]
    # The cohort resolver: a missing or empty key must STOP the run, never inherit a
    # wider list. Pinned because the widening fallback read as a narrowing in a diff.
    wide = ["kushaltrivedi5", "someone-else", "a-third-person"]
    resolver_cases: list[tuple[str, dict, object]] = [
        ("cohort stated", {"protected_pipeline_edit_users": ["b", "a"], "review_bypass_users": wide}, ["a", "b"]),
        ("malformed roster", {"protected_pipeline_edit_users": "owner"}, PolicyError),
        ("unverified identity", {"protected_pipeline_edit_users": [None]}, PolicyError),
        ("cohort missing", {"review_bypass_users": wide}, PolicyError),
        ("cohort empty", {"protected_pipeline_edit_users": [], "review_bypass_users": wide}, PolicyError),
        ("cohort blank entries", {"protected_pipeline_edit_users": ["  "], "review_bypass_users": wide}, PolicyError),
    ]
    for actor, approvals, expected in (
        ("RGlodAkshat", [], 1), ("contributor", ["msainani"], 1),
        ("contributor", ["ankitkumarsingh1702"], 0),
    ):
        code, _ = evaluate(changed_files=[".agents/instructions.md"], actor=actor,
                           allowed_users=allowed, protected_paths=[".agents/"],
                           owner_approvals=approvals)
        assert code == expected
    failures: list[str] = []
    for name, main_policy, expectation in resolver_cases:
        try:
            got: object = resolve_allowed_users(main_policy)
        except PolicyError:
            got = PolicyError
        ok = got is expectation if expectation is PolicyError else got == expectation
        print(f"[{'ok' if ok else 'FAIL'}] resolver: {name}: {got!r}")
        if not ok:
            failures.append(f"resolver {name}: got {got!r}, expected {expectation!r}")
    for name, files, actor, expected in cases:
        code, message = evaluate(
            changed_files=files, actor=actor, allowed_users=allowed, protected_paths=paths
        )
        status = "ok" if code == expected else "FAIL"
        print(f"[{status}] {name}: exit={code} (expected {expected})")
        if code != expected:
            failures.append(f"{name}: got {code}, expected {expected}")
    if failures:
        for failure in failures:
            print(f"ERROR: self-test case failed: {failure}", file=sys.stderr)
        return 1
    print("Protected pipeline edit guard self-test passed.")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Fail PR governance when non-maintainers edit protected CI/pipeline surfaces."
    )
    parser.add_argument("--event-name", help="Override GitHub event name.")
    parser.add_argument("--actor", help="Override GitHub actor.")
    parser.add_argument("--repo", help="Override GitHub repo owner/name.")
    parser.add_argument("--pr-number", type=int, help="Override pull request number.")
    parser.add_argument("--base-sha", help="Pinned base for local manifest-script verification.")
    parser.add_argument("--head-sha", help="Pinned head for local manifest-script verification.")
    parser.add_argument(
        "--files",
        help="Comma-separated changed files for local verification.",
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="Run the built-in decision-core self-test and exit.",
    )
    args = parser.parse_args()

    if args.self_test:
        return _self_test()

    policy = _load_policy()
    main_policy = policy["main"]
    try:
        hosted_team_review = policy.get("authorization", {}).get("native_teams") and os.environ.get("GITHUB_ACTIONS") == "true"
        allowed_users = [] if hosted_team_review else resolve_allowed_users(main_policy)
    except PolicyError as exc:
        print(f"ERROR: {exc}")
        return 1
    protected_paths = main_policy.get("protected_pipeline_paths") or DEFAULT_PROTECTED_PATHS
    event_name = args.event_name or os.environ.get("GITHUB_EVENT_NAME", "")

    if event_name not in {"pull_request", "pull_request_target"} and not args.files:
        print(
            f"Protected pipeline edit guard: skip for event '{event_name or 'local'}'; "
            "PR enforcement only."
        )
        return 0

    changed_files = _files_from_event(args)
    if not changed_files:
        print("Protected pipeline edit guard: no changed files resolved; nothing to enforce.")
        return 0

    actor = args.actor or os.environ.get("GITHUB_ACTOR", "")
    semantic = []
    if any(path in changed_files for path in SEMANTIC_PIPELINE_PATHS):
        base, head = args.base_sha, args.head_sha
        authority = None
        if event_name in {"pull_request", "pull_request_target"} and not args.files:
            event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
            base, head = event["pull_request"]["base"]["sha"], event["pull_request"]["head"]["sha"]
            authority = base
            base = authored_change_base(base, head, repository_root=Path.cwd())
        semantic = semantic_pipeline_changes(changed_files, base=base, head=head, authority=authority,
                                             repository_root=Path.cwd())
        protected_paths = [*protected_paths, *semantic]
    if hosted_team_review:
        # Classification and malformed-manifest checks above still run. Native
        # protected review and Main's queue authorization own current membership;
        # PR-controlled jobs never receive the membership App credential.
        print("Protected changes classified; current team approval is required by native review and trusted merge admission.")
        return 0
    approvals: list[str] = []
    if event_name in {"pull_request", "pull_request_target"} and not args.files:
        event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
        pr = event["pull_request"]
        actor = str(pr["user"]["login"])
        if actor not in allowed_users and any(_matches(path, owned) for path in changed_files for owned in protected_paths):
            approvals = _owner_approvals(
                args.repo or os.environ["GITHUB_REPOSITORY"], args.pr_number or pr["number"],
                pr["head"]["sha"], allowed_users,
                os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN", ""),
            )
    code, message = evaluate(
        changed_files=changed_files, actor=actor,
        allowed_users=allowed_users, protected_paths=protected_paths,
        owner_approvals=approvals,
    )
    print(message)
    return code


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except GuardResolutionError as exc:
        # Fail CLOSED: an unresolvable PR file list must block, never wave through.
        print(f"ERROR: protected pipeline edit guard could not enforce policy: {exc}", file=sys.stderr)
        raise SystemExit(1)
    except urllib.error.HTTPError as exc:
        print(f"ERROR: failed to resolve PR files from GitHub API: {exc}", file=sys.stderr)
        raise SystemExit(1)
