#!/usr/bin/env python3
"""Lightweight GitHub Dependabot advisory check against a target branch."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_REPO = "hushh-labs/hushh-research"
UAT_SIGNING_LOCKFILES = frozenset(
    {
        "hushh-webapp/package-lock.json",
        "hushh-webapp/ios/App/CapApp-SPM/Package.swift",
    }
)


def _run_capture(argv: list[str], *, timeout: int = 8) -> tuple[int, str, str]:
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
    if not raw:
        return None
    cleaned = raw.strip().lstrip("vV")
    match = re.match(r"^(\d+)\.(\d+)(?:\.(\d+))?", cleaned)
    if not match:
        return None
    return int(match.group(1)), int(match.group(2)), int(match.group(3) or 0)


def classify_version_update(current_raw: str | None, patched_raw: str | None) -> str:
    patched = parse_semver(patched_raw)
    if patched is None:
        return "breaking_project_79_issue"
    current = parse_semver(current_raw)
    if current is None:
        return "non_breaking_companion_pr"
    if current >= patched:
        return "already_patched_on_target"
    if patched[0] > current[0]:
        return "breaking_project_79_issue"
    return "non_breaking_companion_pr"


def extract_manifest_version(manifest_path: str, content: str, package_name: str) -> str | None:
    escaped = re.escape(package_name)
    if manifest_path.endswith("go.mod"):
        match = re.search(rf"(?m)^\s*(?:require\s+)?{escaped}\s+v?([0-9]+\.[0-9]+\.[0-9]+[^\s]*)", content)
        return match.group(1) if match else None
    if manifest_path.endswith("package.json"):
        try:
            data = json.loads(content)
        except json.JSONDecodeError:
            return None
        for section in ("dependencies", "devDependencies", "optionalDependencies"):
             bucket = data.get(section)
             if isinstance(bucket, dict) and package_name in bucket:
                 val = str(bucket[package_name]).lstrip("^~>=< ")
                 return val or None
        return None
    if manifest_path.endswith("uv.lock"):
        pattern = rf'name\s*=\s*"{escaped}"\s+version\s*=\s*"([^"]+)"'
        match = re.search(pattern, content)
        return match.group(1) if match else None
    if manifest_path.endswith(("requirements.txt", "pyproject.toml")):
        match = re.search(rf"(?i){escaped}\s*(?:==|>=|~=)\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)", content)
        return match.group(1) if match else None
    return None


def resolve_branch_package_version(base_sha: str, manifest_path: str, package_name: str) -> str | None:
    candidates = [manifest_path]
    if manifest_path.endswith("pyproject.toml"):
        parent = str(Path(manifest_path).parent)
        lock = "uv.lock" if parent == "." else f"{parent}/uv.lock"
        candidates.insert(0, lock)
    for path in candidates:
        code, stdout, _ = _run_capture(["git", "show", f"{base_sha}:{path}"], timeout=5)
        if code == 0 and stdout:
            found = extract_manifest_version(path, stdout, package_name)
            if found:
                return found
    return None


def evaluate_alerts(
    raw_alerts: list[dict[str, Any]],
    *,
    base_ref: str,
    version_lookup: Any,
    open_security_prs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    grouped: dict[tuple[str, str, str], dict[str, Any]] = {}
    for alert in raw_alerts:
        dep = alert.get("dependency") or {}
        pkg = (dep.get("package") or {}).get("name") or ""
        ecosystem = (dep.get("package") or {}).get("ecosystem") or "unknown"
        manifest = dep.get("manifest_path") or ""
        if not pkg or not manifest:
            continue
        vuln = alert.get("security_vulnerability") or {}
        patched = ((vuln.get("first_patched_version") or {}).get("identifier") or "").strip() or None
        severity = ((alert.get("security_advisory") or {}).get("severity") or "unknown").lower()
        key = (ecosystem, manifest, pkg)
        entry = grouped.setdefault(
            key,
            {
                "ecosystem": ecosystem,
                "manifest_path": manifest,
                "package": pkg,
                "alert_numbers": [],
                "severities": set(),
                "first_patched_version": patched,
            },
        )
        if isinstance(alert.get("number"), int):
            entry["alert_numbers"].append(alert["number"])
        entry["severities"].add(severity)
        prev = entry["first_patched_version"]
        if patched and (not prev or (parse_semver(patched) or (0, 0, 0)) > (parse_semver(prev) or (0, 0, 0))):
            entry["first_patched_version"] = patched

    prs = open_security_prs or []
    non_breaking: list[dict[str, Any]] = []
    breaking: list[dict[str, Any]] = []
    already_patched: list[dict[str, Any]] = []
    claimed: list[dict[str, Any]] = []

    for (_, manifest, pkg), item in sorted(grouped.items()):
        current_version = version_lookup(manifest, pkg)
        decision = classify_version_update(current_version, item["first_patched_version"])
        record = {
            "ecosystem": item["ecosystem"],
            "manifest_path": manifest,
            "package": pkg,
            "current_version_on_target": current_version,
            "first_patched_version": item["first_patched_version"],
            "alert_numbers": sorted(item["alert_numbers"]),
            "severities": sorted(item["severities"]),
            "uat_signing_input_caution": base_ref == "uat" and (
                manifest in UAT_SIGNING_LOCKFILES or manifest.endswith("Package.resolved")
            ),
        }
        if decision == "already_patched_on_target":
            already_patched.append(record)
            continue
        matching_pr = next(
            (
                pr
                for pr in prs
                if pkg.lower() in str(pr.get("title", "")).lower()
                or "security" in str(pr.get("headRefName", "")).lower()
            ),
            None,
        )
        if matching_pr and decision == "non_breaking_companion_pr":
            record["claimed_by_pr"] = matching_pr.get("url") or matching_pr.get("number")
            claimed.append(record)
        elif decision == "non_breaking_companion_pr":
            non_breaking.append(record)
        else:
            breaking.append(record)

    return {
        "status": "action_recommended" if (non_breaking or breaking) else "clean",
        "base_ref": base_ref,
        "open_default_branch_alerts": len(raw_alerts),
        "non_breaking_companion_pr": non_breaking,
        "breaking_project_79_issue": breaking,
        "claimed_by_open_pr": claimed,
        "already_patched_on_target": already_patched,
    }


def run_check(*, repo: str, base_ref: str, base_sha: str | None = None) -> dict[str, Any]:
    clean_ref = base_ref.removeprefix("refs/heads/").removeprefix("origin/")
    resolved_sha = base_sha
    if not resolved_sha:
        code, out, _ = _run_capture(["git", "rev-parse", "--verify", f"origin/{clean_ref}^{{commit}}"])
        if code != 0:
            code, out, _ = _run_capture(["git", "rev-parse", "--verify", f"{clean_ref}^{{commit}}"])
        resolved_sha = out.strip() if code == 0 else "HEAD"

    code, stdout, stderr = _run_capture(
        ["gh", "api", f"repos/{repo}/dependabot/alerts?state=open&per_page=100"], timeout=8
    )
    if code != 0:
        return {
            "status": "unavailable",
            "base_ref": clean_ref,
            "reason": (stderr or "dependabot alert query unavailable").strip()[:240],
            "non_breaking_companion_pr": [],
            "breaking_project_79_issue": [],
        }
    try:
        alerts = json.loads(stdout)
    except json.JSONDecodeError:
        alerts = []
    if not isinstance(alerts, list) or not alerts:
        return {
            "status": "clean",
            "base_ref": clean_ref,
            "open_default_branch_alerts": 0,
            "non_breaking_companion_pr": [],
            "breaking_project_79_issue": [],
            "claimed_by_open_pr": [],
            "already_patched_on_target": [],
        }

    prs: list[dict[str, Any]] = []
    pr_code, pr_out, _ = _run_capture(
        [
            "gh",
            "pr",
            "list",
            "--repo",
            repo,
            "--state",
            "open",
            "--base",
            clean_ref,
            "--json",
            "number,title,url,headRefName",
        ],
        timeout=8,
    )
    if pr_code == 0 and pr_out:
        try:
            parsed_prs = json.loads(pr_out)
            if isinstance(parsed_prs, list):
                prs = parsed_prs
        except json.JSONDecodeError:
            prs = []

    return evaluate_alerts(
        alerts,
        base_ref=clean_ref,
        version_lookup=lambda manifest, pkg: resolve_branch_package_version(resolved_sha, manifest, pkg),
        open_security_prs=prs,
    )


def _format_text(report: dict[str, Any]) -> str:
    lines = [
        f"Dependency security hygiene ({report.get('base_ref', 'unknown')}): {report.get('status')}",
    ]
    if report.get("status") == "unavailable":
        lines.append(f"- Advisory check skipped (offline or unauthenticated): {report.get('reason')}")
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
            f"- BREAKING UPGRADE (track on Project 79, do not auto-apply): {item['package']} "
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
        print(json.dumps(report, indent=2))
    else:
        print(_format_text(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
