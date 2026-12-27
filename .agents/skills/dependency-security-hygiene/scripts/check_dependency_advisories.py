#!/usr/bin/env python3
"""Lightweight GitHub Dependabot advisory check against a target branch."""

from __future__ import annotations

import argparse
import hashlib
import json
import operator
import os
import re
import subprocess
import time
import tomllib
from functools import cache
from pathlib import Path
from typing import Any
from urllib.parse import quote

CHECK_BUDGET_SECONDS = 30
REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_REPO = "hushh-labs/hushh-research"
UAT_SIGNING_LOCKFILES = frozenset(
    {
        "hushh-webapp/package.json",
        "hushh-webapp/package-lock.json",
        "hushh-webapp/ios/App/CapApp-SPM/Package.swift",
    }
)


def _run_capture(argv: list[str], *, timeout: float = 8) -> tuple[int, str, str]:
    env = os.environ.copy()
    for key in ("GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_ENTERPRISE_TOKEN"):
        env.pop(key, None)
    try:
        proc = subprocess.run(
            argv,
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
            env=env,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, "", str(exc)
    return proc.returncode, proc.stdout, proc.stderr


def parse_semver(raw: str | None) -> tuple[int, int, int] | None:
    match = re.fullmatch(r"[vV]?([0-9]+)\.([0-9]+)(?:\.([0-9]+))?", raw or "")
    if not match:
        return None
    return int(match[1]), int(match[2]), int(match[3] or 0)


def _python_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def _manifest_index(path: str, content: str) -> dict[str, set[str]]:
    """Index installed copies once. Never turn a dependency range into a pin."""
    versions: dict[str, set[str]] = {}

    def add(name, version):
        if not isinstance(name, str) or not name or not isinstance(version, str) or not version:
            raise ValueError("invalid dependency record")
        versions.setdefault(name, set()).add(version)

    filename = Path(path).name
    if filename == "package-lock.json":
        data = json.loads(content)
        if "packages" in data:
            for location, entry in data["packages"].items():
                if not location.startswith("node_modules/") and "/node_modules/" not in location:
                    continue
                if entry.get("link"):
                    continue
                name = location.rsplit("node_modules/", 1)[1]
                add(entry.get("name", name), entry["version"])
        elif data["lockfileVersion"] == 1:
            pending = [data["dependencies"]]
            while pending:
                for name, entry in pending.pop().items():
                    add(name, entry["version"])
                    if "dependencies" in entry:
                        pending.append(entry["dependencies"])
        else:
            raise ValueError("invalid npm lock")
    elif filename == "uv.lock":
        packages = tomllib.loads(content)["package"]
        if not isinstance(packages, list):
            raise ValueError("invalid uv lock")
        for item in packages:
            add(_python_name(item["name"]), item["version"])
    elif filename.startswith("requirements") and filename.endswith((".txt", ".lock")):
        for line in content.splitlines():
            pin = re.fullmatch(r"\s*([A-Za-z0-9_.-]+)(?:\[[^]]+\])?\s*==\s*([^\s;#]+)\s*(?:[;#].*)?", line)
            if pin:
                add(_python_name(pin[1]), pin[2])
    elif filename == "go.mod":
        for name, version in re.findall(r"(?m)^[ \t]*(?:require[ \t]+)?(\S+)[ \t]+v(\d+\.\d+\.\d+\S*)", content):
            add(name, version)
    return versions


def _resolved_pin(manifest: str, package: str):
    path = Path(manifest)
    if path.name == "package.json":
        path = path.with_name("package-lock.json")
    elif path.name == "pyproject.toml":
        path = path.with_name("uv.lock")
    if path.name == "uv.lock" or path.name.startswith("requirements"):
        package = _python_name(package)
    return path, package


def _version_lookup(base_sha: str, capture=None):
    if capture is None:
        capture = _run_capture

    @cache
    def read(path: str):
        code, stdout, _ = capture(["git", "show", f"{base_sha}:{path}"], timeout=5)
        if code or not stdout:
            raise ValueError("manifest unavailable at selected commit")
        return _manifest_index(path, stdout)

    def lookup(manifest: str, package: str):
        path, package = _resolved_pin(manifest, package)
        if path.name not in {"package-lock.json", "uv.lock", "go.mod"} and not path.name.startswith("requirements"):
            return ()
        return tuple(sorted(read(str(path)).get(package, ())))

    return lookup


def _affected(version, patched, vulnerable_range):
    """GitHub numeric comparisons are conjunctive. Unknown syntax needs review."""
    if not vulnerable_range:
        return version < patched if version[0] <= patched[0] else None
    comparisons = {"<": operator.lt, "<=": operator.le, ">": operator.gt,
                   ">=": operator.ge, "=": operator.eq, "==": operator.eq}
    matches = []
    for clause in vulnerable_range.split(","):
        match = re.fullmatch(r"\s*(<=|>=|==|=|<|>)\s*(\S+)\s*", clause)
        if not match or (bound := parse_semver(match[2])) is None:
            return None
        matches.append(comparisons[match[1]](version, bound))
    return all(matches)


def _triage(versions, fixes):
    # A missing fix cannot be hidden by another advisory with a published fix.
    if None in fixes:
        return None, None, "no published fix"
    parsed = {v: parse_semver(v) for v in versions}
    targets = {v: parse_semver(v) for v in fixes}
    if None in targets.values():
        return None, None, "unsupported patch version"
    target = max(targets, key=targets.get)
    if not parsed or None in parsed.values():
        return None, target, "unresolved target version"
    if len({v[0] for v in targets.values()}) > 1:
        return None, None, "multiple patch majors"
    return parsed, target, None


def _classify(versions, advisories):
    parsed, target, reason = _triage(versions, {fix for fix, _ in advisories})
    current = versions[0] if len(versions) == 1 else None
    if reason:
        return "breaking_project_79_issue", current, target, reason
    target_version = parse_semver(target)
    affected = set()
    for fix, constraint in advisories:
        patched = parse_semver(fix)
        for raw, version in parsed.items():
            vulnerable = _affected(version, patched, constraint)
            if vulnerable is None:
                return "breaking_project_79_issue", current, target, "ambiguous affected range"
            if vulnerable:
                affected.add(raw)
        if _affected(target_version, patched, constraint) is not False:
            return "breaking_project_79_issue", current, target, "no verified common fix"
    if not affected:
        # Keep the scalar useful when an unrelated major is installed alongside the fix.
        same_major = [raw for raw, v in parsed.items() if v[0] == target_version[0]]
        if len(same_major) == 1:
            current = same_major[0]
        return "already_patched_on_target", current, target, None
    if len(affected) != 1:
        return "breaking_project_79_issue", None, target, "multiple affected versions"
    current = affected.pop()
    if parsed[current][0] != target_version[0] or parsed[current] >= target_version:
        return "breaking_project_79_issue", current, target, "major or non-forward change"
    return "non_breaking_companion_pr", current, target, None


def _required_text(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("missing field")
    return value.strip()


PR_INVENTORY_QUERY = """query($owner:String!,$name:String!,$base:String!,$endCursor:String){
repository(owner:$owner,name:$name){pullRequests(first:50,after:$endCursor,states:OPEN,baseRefName:$base){
pageInfo{hasNextPage endCursor} nodes{number headRefOid files(first:100){totalCount nodes{path}}}}}}"""


def _pr_inventory(repo, base_ref, capture):
    """Map each open PR to its head and changed paths, or None when the path list is cut short.

    One query keeps the scan inside its budget: listing files per PR took longer
    than 30 seconds at 65 open PRs. The base SHA GitHub records on a PR is not
    compared, because it stays at an older Dev tip until that PR is updated.
    """
    owner, name = repo.split("/")
    code, stdout, _ = capture(
        ["gh", "api", "graphql", "--paginate", "--slurp", "-f", f"query={PR_INVENTORY_QUERY}",
         "-f", f"owner={owner}", "-f", f"name={name}", "-f", f"base={base_ref}"], timeout=30
    )
    if code:
        raise ValueError("GitHub query failed")
    pages = [page["data"]["repository"]["pullRequests"] for page in json.loads(stdout)]
    if not pages or pages[-1]["pageInfo"]["hasNextPage"] is not False:
        raise ValueError("incomplete PR inventory")
    inventory = {}
    for pr in (node for page in pages for node in page["nodes"]):
        number, head, files = pr["number"], pr["headRefOid"], pr["files"]
        if (type(number) is not int or number <= 0 or number in inventory
                or not re.fullmatch("[a-f0-9]{40}", head) or type(files["totalCount"]) is not int):
            raise ValueError("invalid PR inventory")
        paths = frozenset(_required_text(row["path"]) for row in files["nodes"])
        inventory[number] = head, paths if len(paths) == files["totalCount"] else None
    return inventory


def _claim_lookup(repo, base_ref, capture):
    # Only a compatible outstanding fix needs a PR inventory. Titles are not evidence.
    claimed = {}

    @cache
    def inventory():
        return _pr_inventory(repo, base_ref, capture)

    @cache
    def files(number):
        rows = _pages(repo, capture, f"pulls/{number}/files")
        paths = {_required_text(row["filename"]): row for row in rows}
        if len(paths) != len(rows) or len(rows) >= 3000:  # GitHub caps the files endpoint.
            raise ValueError("incomplete PR file inventory")
        return paths

    @cache
    def read(head, path, blob):
        if not re.fullmatch("[a-f0-9]{40}", blob):
            raise ValueError("invalid PR blob")
        endpoint = f"repos/{repo}/contents/{quote(path)}?ref={head}"
        code, out, _ = capture(["gh", "api", "-H", "Accept: application/vnd.github.raw+json", endpoint])
        data = out.encode()
        if code or not data or hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest() != blob:
            raise ValueError("PR file does not match pinned head")
        return _manifest_index(path, out)

    def find(manifest, package, fixes):
        path, name = _resolved_pin(manifest, package)
        for number, (head, paths) in inventory().items():
            if paths is not None and str(path) not in paths:
                continue
            row = files(number).get(str(path))
            if row is None:
                continue
            if row["status"] not in {"added", "modified", "renamed", "copied"}:
                raise ValueError("unresolved PR manifest")
            versions = sorted(read(head, str(path), row["sha"]).get(name, ()))
            parsed, target, reason = _triage(versions, {fix for fix, _ in fixes})
            if reason:
                raise ValueError("ambiguous proposed dependency")
            affected = {_affected(v, parse_semver(fix), constraint)
                        for v in parsed.values() for fix, constraint in fixes}
            if None in affected:
                raise ValueError("ambiguous proposed range")
            if affected == {False} and max(parsed.values()) >= parse_semver(target):
                claimed[number] = head
                return number, head, versions
        return None

    def verify():
        # Only the PRs used as evidence must still be open at the same head.
        if not claimed:
            return
        latest = _pr_inventory(repo, base_ref, capture)
        if any(latest.get(number, (None,))[0] != head for number, head in claimed.items()):
            raise ValueError("claiming PR changed during verification")

    return find, verify


def evaluate_alerts(
    raw_alerts: list[dict[str, Any]],
    *,
    base_ref: str,
    version_lookup: Any,
    claim_lookup=None,
) -> dict[str, Any]:
    grouped = {}
    seen_numbers = set()
    for alert in raw_alerts:
        dep = alert["dependency"]
        pkg = _required_text(dep["package"]["name"])
        ecosystem = _required_text(dep["package"]["ecosystem"])
        manifest = _required_text(dep["manifest_path"])
        if Path(manifest).is_absolute() or ".." in Path(manifest).parts:
            raise ValueError("invalid manifest")
        vuln = alert["security_vulnerability"]
        patch = vuln["first_patched_version"]
        patched = _required_text(patch["identifier"]) if patch is not None else None
        constraint = vuln.get("vulnerable_version_range")
        if constraint is not None:
            constraint = _required_text(constraint)
        severity = _required_text(alert["security_advisory"]["severity"]).lower()
        if type(alert["number"]) is not int or alert["number"] <= 0:
            raise ValueError("invalid alert number")
        if alert["number"] in seen_numbers:
            raise ValueError("inconsistent alert pagination")
        seen_numbers.add(alert["number"])
        item = grouped.setdefault((ecosystem, manifest, pkg), {})
        item[alert["number"]] = (patched, constraint, severity)

    report = {
        "status": "clean",
        "base_ref": base_ref,
        "open_default_branch_alerts": len(raw_alerts),
        "non_breaking_companion_pr": [],
        "breaking_project_79_issue": [],
        "claimed_by_open_pr": [],
        "already_patched_on_target": [],
    }
    for (ecosystem, manifest, pkg), alerts in sorted(grouped.items()):
        resolved = version_lookup(manifest, pkg)
        versions = [resolved] if isinstance(resolved, str) else sorted(set(resolved or ()))
        fixes = [(patch, constraint) for patch, constraint, _ in alerts.values()]
        decision, current, patch, reason = _classify(versions, fixes)
        record = {
            "ecosystem": ecosystem,
            "manifest_path": manifest,
            "package": pkg,
            "current_version_on_target": current,
            "resolved_versions": versions,
            "first_patched_version": patch,
            "first_patched_versions": sorted({v for v, _ in fixes}, key=lambda v: v or ""),
            "alert_numbers": sorted(alerts),
            "severities": sorted({severity for _, _, severity in alerts.values()}),
            "uat_signing_input_caution": base_ref == "uat" and (
                manifest in UAT_SIGNING_LOCKFILES or manifest.endswith("Package.resolved")
            ),
        }
        if reason:
            record["reason"] = reason
        if decision == "non_breaking_companion_pr" and claim_lookup is not None:
            match = claim_lookup(manifest, pkg, fixes)
            if match:
                decision = "claimed_by_open_pr"
                number, head, proposed = match
                record.update(claimed_by_pr=number, claimed_head=head, proposed_versions=proposed)
        report[decision].append(record)
    if report["non_breaking_companion_pr"] or report["breaking_project_79_issue"]:
        report["status"] = "action_recommended"
    return report


def _pages(repo: str, capture, endpoint: str):
    separator = "&" if "?" in endpoint else "?"
    code, stdout, _ = capture(
        ["gh", "api", "--paginate", "--slurp", f"repos/{repo}/{endpoint}{separator}per_page=100"], timeout=30
    )
    if code:
        raise ValueError("GitHub query failed")
    pages = json.loads(stdout)
    if not isinstance(pages, list) or not pages or not all(isinstance(page, list) for page in pages):
        raise ValueError("invalid GitHub pages")
    return [row for page in pages for row in page]


def run_check(*, repo: str, base_ref: str, base_sha: str | None = None) -> dict[str, Any]:
    clean_ref = base_ref.removeprefix("refs/heads/").removeprefix("origin/")
    # Bound the whole snapshot, including all PRs and the final freshness check.
    deadline = time.monotonic() + CHECK_BUDGET_SECONDS

    def remaining():
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError
        return seconds

    def capture(argv, *, timeout=8):
        result = _run_capture(argv, timeout=min(timeout, remaining()))
        remaining()  # Discard a late response even if the command succeeded.
        return result

    try:
        if base_sha and not re.fullmatch("[a-f0-9]{40}", base_sha):
            raise ValueError("expected full SHA")
        ref = base_sha or f"origin/{clean_ref}"
        code, out, _ = capture(["git", "rev-parse", "--verify", "--end-of-options", f"{ref}^{{commit}}"])
        sha = out.strip()
        if code or not re.fullmatch("[a-f0-9]{40}", sha) or (base_sha and sha != base_sha):
            raise ValueError("unresolved target")
        alerts = _pages(repo, capture, "dependabot/alerts?state=open")
        find, verify = _claim_lookup(repo, clean_ref, capture)
        report = evaluate_alerts(alerts, base_ref=clean_ref, version_lookup=_version_lookup(sha, capture), claim_lookup=find)
        verify()
        remaining()
        return {**report, "base_sha": sha}
    except TimeoutError:
        reason = f"Advisory check exceeded its {CHECK_BUDGET_SECONDS}s total time budget."
    except (ValueError, TypeError, KeyError, AttributeError):
        reason = "Target commit, advisory pages, PR inventory or dependency manifest unavailable or malformed."
    return {
        "status": "unavailable",
        "base_ref": clean_ref,
        "reason": reason,
        "non_breaking_companion_pr": [],
        "breaking_project_79_issue": [],
    }


def _format_text(report: dict[str, Any]) -> str:
    lines = [
        f"Dependency security hygiene ({report.get('base_ref', 'unknown')}): {report.get('status')}",
    ]
    if report.get("status") == "unavailable":
        lines.append(f"- Advisory check unavailable: {report.get('reason')}")
        return "\n".join(lines)
    for item in report.get("non_breaking_companion_pr", []):
        caution = " [UAT signing-input caution: land Main first]" if item.get("uat_signing_input_caution") else ""
        lines.append(
            f"- NON-BREAKING PATCH AVAILABLE: {item['package']} ({item['manifest_path']}) "
            f"{item.get('current_version_on_target') or 'unpinned'} -> {item['first_patched_version']} "
            f"alerts={item['alert_numbers']}{caution}"
        )
    for item in report.get("breaking_project_79_issue", []):
        lines.append(
            f"- MANUAL REVIEW (Project 79, do not auto-apply): {item['package']} "
            f"({item['manifest_path']}) {item.get('current_version_on_target') or 'unpinned'} -> "
            f"{item.get('first_patched_version') or 'no-patch'}"
        )
    for item in report.get("claimed_by_open_pr", []):
        lines.append(f"- CLAIMED BY OPEN PR: {item['package']} ({item['claimed_by_pr']})")
    if report.get("status") == "clean":
        lines.append("- Zero unclaimed open vulnerabilities on target branch.")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", default=DEFAULT_REPO)
    parser.add_argument("--base-ref", default="dev")
    parser.add_argument("--base-sha", default="")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--text", action="store_true")
    args = parser.parse_args()

    report = run_check(repo=args.repo, base_ref=args.base_ref, base_sha=args.base_sha or None)
    if args.json:
        print(json.dumps(report, separators=(",", ":")))
    else:
        print(_format_text(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
