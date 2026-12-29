#!/usr/bin/env python3
"""Say, in a few lines, which published security advisories match our lock files.

It informs and never blocks: every path exits 0. A lookup that failed is reported
as "not checked", never as clean. The advisory lookup is public and needs no alert
access, so it also runs on a pull request. Locally it adds the open GitHub alert
counts this login may read. It never prints an alert's secret value or location.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from check_dependency_advisories import DEFAULT_REPO, _affected, parse_semver

ROOT = Path(__file__).resolve().parents[4]
PIP_LOCKS = ("consent-protocol/requirements.txt",)
NPM_LOCKS = ("hushh-webapp/package-lock.json", "packages/hushh-mcp/package-lock.json", "deploy/mail-api/package-lock.json")
ORDER = ("critical", "high", "medium", "low", "unknown")
BATCH = 150  # Keeps each request address well under the server's length limit.
COMMAND = "./bin/hushh agents security"
CACHE_SECONDS = 1800

Pins = dict[tuple[str, str], bool]  # (name, version) -> ships in the product


def _gh(path: str, *fields: str) -> Any:
    argv = ["gh", "api", "-X", "GET", path]
    for field in fields:
        argv += ["-f", field]
    done = subprocess.run(argv, capture_output=True, text=True, timeout=12)
    if done.returncode:
        raise RuntimeError("GitHub did not answer")
    return json.loads(done.stdout)


def _pins() -> dict[str, Pins]:
    pip: Pins = {}
    for path in PIP_LOCKS:
        for name, version in re.findall(r"^([\w.\-]+)(?:\[[^\]]*\])?==([^\s;\\]+)", (ROOT / path).read_text(), re.M):
            pip[(re.sub(r"[-_.]+", "-", name).lower(), version)] = True
    npm: Pins = {}
    for path in NPM_LOCKS:
        for key, item in json.loads((ROOT / path).read_text())["packages"].items():
            if "node_modules/" in key and item.get("version"):
                pin = (key.rsplit("node_modules/", 1)[1], item["version"])
                npm[pin] = npm.get(pin, False) or not item.get("dev")
    return {"pip": pip, "npm": npm}


def _in_range(version: str, hit: dict[str, Any]) -> bool | None:
    """None means the version cannot be compared. The caller then reports it."""
    if (current := parse_semver(version)) is None:
        return None
    return _affected(current, parse_semver(hit["first_patched_version"]), hit["vulnerable_version_range"])


def _match(ecosystem: str, pins: Pins) -> list[dict[str, Any]]:
    ordered = sorted(pins)
    batches = [ordered[i : i + BATCH] for i in range(0, len(ordered), BATCH)]

    def ask(batch: list[tuple[str, str]]) -> list[dict[str, Any]]:
        page = _gh("advisories", f"ecosystem={ecosystem}", "type=reviewed", "per_page=100",
                   "affects=" + ",".join(f"{name}@{version}" for name, version in batch))
        if len(page) >= 100:
            raise RuntimeError("more advisories than one page")
        return page

    with ThreadPoolExecutor(max_workers=4) as pool:
        advisories = {item["ghsa_id"]: item for page in pool.map(ask, batches) for item in page}
    found: dict[tuple[str, str], dict[str, Any]] = {}
    for item in advisories.values():
        for hit in item["vulnerabilities"]:
            for name, version in ordered:
                if name != hit["package"]["name"].lower() or _in_range(version, hit) is False:
                    continue
                row = found.setdefault((name, version), {
                    "package": name, "version": version, "ecosystem": ecosystem,
                    "ships": pins[(name, version)], "severity": "unknown", "advisories": [], "fixes": [],
                })
                if item["ghsa_id"] not in row["advisories"]:
                    row["advisories"].append(item["ghsa_id"])
                    row["fixes"].append(hit["first_patched_version"])
                row["severity"] = min(row["severity"], item["severity"] or "unknown", key=ORDER.index)
    return list(found.values())


def _alert_counts() -> dict[str, int | None]:
    def count(kind: str) -> int | None:
        try:
            return len(_gh(f"repos/{DEFAULT_REPO}/{kind}/alerts", "state=open", "per_page=100"))
        except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired):
            return None

    kinds = {"dependency": "dependabot", "code": "code-scanning", "secret": "secret-scanning"}
    with ThreadPoolExecutor(max_workers=3) as pool:
        return dict(zip(kinds, pool.map(count, kinds.values())))


def collect(*, alerts: bool) -> dict[str, Any]:
    try:
        rows = [row for ecosystem, pins in _pins().items() for row in _match(ecosystem, pins)]
    except (RuntimeError, ValueError, KeyError, TypeError, OSError, subprocess.TimeoutExpired) as error:
        return {"status": "not_checked", "reason": type(error).__name__, "at": time.time()}
    rows.sort(key=lambda row: (not row["ships"], ORDER.index(row["severity"]), row["package"]))
    return {"status": "checked", "at": time.time(), "rows": rows, "alerts": _alert_counts() if alerts else {}}


def headline(report: dict[str, Any]) -> str:
    if report["status"] != "checked":
        return f"Security: not checked ({report['reason']}). Run {COMMAND}."
    ships = [row for row in report["rows"] if row["ships"]]
    if not ships:
        return "Security: no published advisory matches a package we ship."
    levels = [f"{n} {level}" for level in ORDER if (n := sum(row["severity"] == level for row in ships))]
    ready = sum(all(row["fixes"]) for row in ships)
    return (f"Security: {len(ships)} shipped package(s) have an open advisory ({', '.join(levels)}). "
            f"{ready} have a fixed version. Details: {COMMAND}")


def details(report: dict[str, Any]) -> str:
    lines = [headline(report)]
    for row in report.get("rows", []):
        if row["ships"]:
            fix = f"fixed in {', '.join(sorted(set(row['fixes'])))}" if all(row["fixes"]) else "no complete fix published"
            lines.append(f"- {row['severity']}: {row['package']} {row['version']}, {fix} ({', '.join(row['advisories'])})")
    tools = sorted({row["package"] for row in report.get("rows", []) if not row["ships"]})
    if tools:
        lines.append(f"- development tools only, not in the product: {', '.join(tools)}")
    for kind, number in report.get("alerts", {}).items():
        lines.append(f"- open GitHub {kind} alerts: {'not readable with this login' if number is None else number}")
    if any(row["ships"] for row in report.get("rows", [])):
        lines.append("Next: find the tracking issue or open one, name an owner, then follow the "
                     "dependency-security-hygiene skill. Never add the fix to an unrelated branch.")
    return "\n".join(lines)


def _cache() -> Path:
    common = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
                            cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()
    return Path(common) / "security" / "open-advisories.json"


def recent_or_collect() -> dict[str, Any]:
    """Reuse a good result for 30 minutes, so a command agents run often stays quick."""
    cache = _cache()
    try:
        report = json.loads(cache.read_text())
        if report["status"] == "checked" and 0 <= time.time() - report["at"] < CACHE_SECONDS:
            return report
    except (OSError, ValueError, KeyError, TypeError):
        pass
    report = collect(alerts=True)
    if report["status"] == "checked":
        cache.parent.mkdir(mode=0o700, exist_ok=True)
        temporary = cache.with_suffix(f".{os.getpid()}.tmp")
        temporary.write_text(json.dumps(report))
        temporary.replace(cache)
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--github", action="store_true", help="Write a pull request notice and step summary.")
    parser.add_argument("--brief", action="store_true", help="One line, from a result up to 30 minutes old.")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--text", action="store_true")
    args = parser.parse_args()
    if args.brief:
        print(headline(recent_or_collect()))
        return 0
    report = collect(alerts=not args.github)
    if args.github:
        level = "notice" if report["status"] == "checked" and not any(r["ships"] for r in report["rows"]) else "warning"
        print(f"::{level} title=Open security advisories::{headline(report)}")
        if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(summary, "a", encoding="utf-8") as out:
                out.write(f"### Open security advisories (information only)\n{details(report)}\n")
        return 0
    print(json.dumps(report) if args.json else details(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
