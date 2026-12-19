"""Prepare one compatible Dev companion per ecosystem, outside a developer's checkout."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from check_dependency_advisories import DEFAULT_REPO, REPO_ROOT, run_check
from security_lock_patch import apply_patch

PREFIX = "codex/security-dev-"
ORIGINS = {p + DEFAULT_REPO + suffix for p in ("https://github.com/", "git@github.com:", "ssh://git@github.com/")
           for suffix in ("", ".git")}
ALLOWED = {"npm": {"hushh-webapp/package-lock.json", "hushh-webapp/package.json"},
           "pip": {"consent-protocol/uv.lock", "consent-protocol/requirements.txt",
                   "consent-protocol/requirements-dev.txt", "consent-protocol/pyproject.toml"}}


def command(*args, root=REPO_ROOT, timeout=60):
    # A nested push still runs the DCO, UI and branch guards.
    env = dict(os.environ, HUSSH_SECURITY_COMPANION="1", GIT_TERMINAL_PROMPT="0", GH_PROMPT_DISABLED="1")
    for key in ("GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"):
        env.pop(key, None)
    if args[:2] == ("git", "push"):
        env.update(MAIN_SYNC_REMOTE="origin", MAIN_SYNC_BRANCH="dev",
                   GITHUB_BASE_REF="dev", GITHUB_HEAD_REF=args[-1].removeprefix("HEAD:refs/heads/"))
    result = subprocess.run(args, cwd=root, env=env, check=True, timeout=timeout,
                            stdin=subprocess.DEVNULL, text=True, capture_output=True)
    return result.stdout.strip()


class StaleDev(ValueError):
    reason = "Dev changed. Run git fetch origin dev and retry against the updated origin/dev."


def safe_reason(error):
    return {"reason": StaleDev.reason} if isinstance(error, StaleDev) else {}


def live_dev():
    for option in ((), ("--push",)):
        if command("git", "remote", "get-url", *option, "--all", "origin") not in ORIGINS:
            raise ValueError("unexpected origin")
    sha = command("gh", "api", f"repos/{DEFAULT_REPO}/git/ref/heads/dev", "--jq", ".object.sha")
    if not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("invalid Dev identity")
    if sha != command("git", "rev-parse", "origin/dev"):
        raise StaleDev
    return sha


def groups(report, sha):
    if report.get("base_ref") != "dev" or report.get("base_sha") != sha or report.get("status") not in ("clean", "action_recommended"):
        raise ValueError("no verified Dev advisory snapshot")
    for ecosystem in ALLOWED:
        rows = [r for r in report["non_breaking_companion_pr"] if r["ecosystem"] == ecosystem]
        if rows:
            yield ecosystem, rows


def pending_pr(url, packages):
    # A title match or failed merge request cannot establish protected queue admission.
    if type(url) is int:
        url = f"https://github.com/{DEFAULT_REPO}/pull/{url}"
    if not isinstance(url, str) or not re.fullmatch(rf"https://github\.com/{re.escape(DEFAULT_REPO)}/pull/[1-9][0-9]*", url):
        raise ValueError("invalid companion PR reference")
    return {"status": "review_required", "url": url, "packages": sorted(set(packages)),
            "reason": "Verify the companion PR, protected queue admission and landed Dev version."}


def publish(root, sha, ecosystem, rows):
    changed = sorted(apply_patch(root, rows))
    if (not changed or not set(changed) <= ALLOWED[ecosystem]
            or changed != sorted(command("git", "diff", "--name-only", sha, root=root).splitlines())):
        raise ValueError("unexpected dependency diff")
    names = sorted({r["package"] + " " + r["first_patched_version"] for r in rows})
    alerts = sorted({number for row in rows for number in row["alert_numbers"]})
    title = "fix(security): update " + ", ".join(names)
    branch = PREFIX + ecosystem + "-" + hashlib.sha256(title.encode()).hexdigest()[:16]
    # One remote claim per identical patch set, even on simultaneous pushes from different Macs.
    ref = "refs/heads/" + branch
    if command("git", "ls-remote", "origin", ref):
        return {"branch": branch, "status": "review_required", "reason": "remote branch exists"}
    for directory in ("hushh-webapp/node_modules", "consent-protocol/.venv"):
        source = REPO_ROOT / directory
        if source.is_dir():
            (root / directory).symlink_to(source.resolve(), target_is_directory=True)
    command("git", "add", "--", *changed, root=root)
    command("git", "diff", "--cached", "--check", root=root)
    command("git", "commit", "-s", "-m", title, root=root, timeout=180)
    head = command("git", "rev-parse", "HEAD", root=root)
    if (not re.fullmatch("[0-9a-f]{40}", head) or live_dev() != sha or command("git", "rev-parse", "HEAD^", root=root) != sha
            or sorted(command("git", "diff", "--name-only", sha, head, root=root).splitlines()) != changed):
        raise ValueError("base or commit changed")
    command("git", "push", "--force-with-lease=" + ref + ":", "origin", "HEAD:" + ref, root=root, timeout=180)
    body = ("# Description\n\n" + ", ".join(names) + "\n\n## Impact Map\n\n"
            + "Dev dependency patch only. No route, API, database or permission changes.\n\n"
            + "Changed files: " + ", ".join(changed) + "\n\n"
            + "\n".join(f"- https://github.com/{DEFAULT_REPO}/security/dependabot/{n}" for n in alerts)
            + "\n\n## Testing\n\nLock resolution, version and scoped diff checks passed. "
            + "Review compatibility and require protected CI before landing."
            + "\n\n## Review-Ready Contract\n\nSigned-off companion for " + ecosystem
            + " at Dev base `" + sha + "`. Verify the final queue result."
            + "\n\n## Tri-Flow Architecture Check\n\nOnly the dependency graph changes. No new native or web APIs."
            + "\n\n## Screenshots / Video\n\nNo interface changes."
            + "\n\n## Privacy & Consent\n\nNo new data access or consent scope."
            + "\n\n## Licensing\n\nReview third-party notices for the changed versions.")
    url = command("gh", "pr", "create", "--repo", DEFAULT_REPO, "--base", "dev", "--head", branch,
                  "--title", title, "--body", body, root=root)
    pr = json.loads(command("gh", "pr", "view", branch, "--repo", DEFAULT_REPO,
                            "--json", "number,headRefOid,baseRefName,baseRefOid,state"))
    if (not isinstance(pr, dict) or type(pr.get("number")) is not int or pr["number"] <= 0
            or url != f"https://github.com/{DEFAULT_REPO}/pull/{pr['number']}"
            or (pr.get("headRefOid"), pr.get("baseRefName"), pr.get("baseRefOid"), pr.get("state")) != (head, "dev", sha, "OPEN")):
        raise ValueError("review identity changed")
    try:
        command("gh", "pr", "merge", str(pr["number"]), "--repo", DEFAULT_REPO, "--auto", "--match-head-commit", head)
    except (OSError, subprocess.SubprocessError) as error:
        return {**pending_pr(url, (row["package"] for row in rows)), "head": head,
                "ecosystem": ecosystem, "error": type(error).__name__}
    return {"status": "auto_merge_requested", "url": url, "head": head}


def reconcile(sha, report, dispatch):
    batches = list(groups(report, sha))
    claims = {}
    for row in report["claimed_by_open_pr"]:
        claims.setdefault(row.get("claimed_by_pr"), []).append(row["package"])
    results = [pending_pr(url, packages) for url, packages in claims.items()]
    for ecosystem, rows in batches:
        try:
            results.append(dispatch(sha, ecosystem, rows))
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            # Never write subprocess output, environment or transport credentials to the receipt.
            results.append({"status": "review_required", "ecosystem": ecosystem,
                            "error": type(error).__name__, **safe_reason(error),
                            "packages": sorted({r["package"] for r in rows})})
    manual = sorted({r["package"] for r in report["breaking_project_79_issue"] + [
        r for r in report["non_breaking_companion_pr"] if r["ecosystem"] not in ALLOWED]})
    return {"target": sha, "at": int(time.time()), "manual_review": manual, "results": results}


def isolated(sha, ecosystem, rows):
    pool = Path.home() / ".codex" / "worktrees"
    pool.mkdir(parents=True, exist_ok=True)
    parent = Path(tempfile.mkdtemp(prefix="security-dev-", dir=pool))
    tree = parent / "hushh-research"
    command("git", "worktree", "add", "--detach", str(tree), sha)
    try:
        return publish(tree, sha, ecosystem, rows)
    finally:
        # Only the newly allocated, disposable checkout is eligible for cleanup.
        if command("git", "rev-parse", "--show-toplevel", root=tree) == str(tree.resolve()):
            command("git", "worktree", "remove", "--force", str(tree))
            parent.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--on-push", action="store_true")
    parser.add_argument("--trigger-shas", help="Push metadata only. The scan always targets Dev.")
    parser.add_argument("--invocation-id", help="Correlate one hook invocation with the shared receipt.")
    args = parser.parse_args()
    triggers = args.trigger_shas
    if args.invocation_id is not None or triggers is not None:
        if not args.on_push or not triggers or not re.fullmatch(r"[a-f0-9]{32}", args.invocation_id or ""):
            parser.error("invalid push invocation")
    if triggers is not None and (
        not re.fullmatch(r"[0-9a-f]{40}(?:,[0-9a-f]{40}){0,15}(?:,\.\.\.)?", triggers)
    ):
        parser.error("invalid push trigger list")
    if not args.on_push:
        try:
            report = run_check(repo=DEFAULT_REPO, base_ref="dev", base_sha=live_dev())
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            report = {"status": "unavailable", "base_ref": "dev", **safe_reason(error)}
        print(json.dumps(report))
        return int(report["status"] == "unavailable")
    directory = Path(command("git", "rev-parse", "--path-format=absolute", "--git-common-dir")) / "security"
    directory.mkdir(exist_ok=True, mode=0o700)
    receipt = directory / "latest.json"
    with (directory / "worker.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(json.dumps({"status": "already_running"}))
            return 0
        try:
            sha = live_dev()
            path = Path(__file__).resolve().parent.relative_to(REPO_ROOT)
            if command("git", "diff", "--name-only", sha, "--", str(path), ".githooks/pre-push"):
                raise ValueError("reviewed automation differs")
            report = run_check(repo=DEFAULT_REPO, base_ref="dev", base_sha=sha)
            outcome = reconcile(sha, report, isolated)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            outcome = {"status": "unavailable", "at": int(time.time()),
                       "error": type(error).__name__, **safe_reason(error)}
        # A push is only the trigger. Only reconcile returns a verified Dev target.
        outcome["invocation_id"] = args.invocation_id
        outcome["trigger_shas"] = triggers.removesuffix(",...").split(",") if triggers else []
        outcome["triggers_truncated"] = bool(triggers and triggers.endswith(",..."))
        outcome["scanned_dev_sha"] = outcome.get("target")
        tmp = receipt.with_suffix(".tmp")
        tmp.write_text(json.dumps(outcome) + "\n")
        tmp.replace(receipt)
        print(json.dumps(outcome))
        return int("error" in outcome)


if __name__ == "__main__":
    raise SystemExit(main())
