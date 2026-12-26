#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Report free disk space and leftover Git worktrees. Never deletes anything.

Low disk is advice, not a stop. `--check` exits 2 only when the shared task
folder holds directories that are no longer Git checkouts.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

WARN_GB = 30
LOW_GB = 15
DEFAULT_POOL = Path.home() / ".local/share/hushh-task-worktrees"
GENERATED_NAMES = frozenset({
    "node_modules", ".next", "out", "dist", "build", ".turbo", ".cache", ".venv", "DerivedData", "Pods",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "next-env.d.ts", "tsconfig.tsbuildinfo",
})


def _git(path: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True, text=True).stdout


def _size_mb(path: Path) -> int:
    """Disk use without following links; unreadable files are left out."""
    result = subprocess.run(["du", "-sk", str(path)], capture_output=True, text=True)
    return int(result.stdout.split()[0]) // 1024 if result.stdout.strip() else 0


def disk_status(free_gb: float) -> str:
    return "low" if free_gb < LOW_GB else "warn" if free_gb < WARN_GB else "ok"


def linked_worktrees(repo: Path) -> list[Path]:
    """Every linked worktree; Git always lists the main checkout first."""
    entries = _git(repo, "worktree", "list", "--porcelain", "-z").split("\0")
    return [Path(entry.removeprefix("worktree ")) for entry in entries if entry.startswith("worktree ")][1:]


def inspect_worktree(path: Path) -> dict[str, Any]:
    row: dict[str, Any] = {"path": str(path), "state": "missing"}
    if not path.is_dir():
        return row
    ignored = _git(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z").split("\0")
    copied = [
        found for found in (path / "node_modules", path / "hushh-webapp/node_modules")
        if found.is_dir() and not found.is_symlink()
    ]
    row |= {
        "size_mb": _size_mb(path),
        "changed_files": len(_git(path, "status", "--porcelain").splitlines()),
        "unpushed_commits": int(_git(path, "rev-list", "--count", "HEAD", "--not", "--remotes")),
        # Git ignores these, so a clean status hides them and removal loses them.
        "ignored_files": [
            name for name in ignored if name and not GENERATED_NAMES.intersection(Path(name).parts)
        ],
        "copied_dependencies": [str(found.relative_to(path)) for found in copied],
    }
    if row["changed_files"] or row["unpushed_commits"]:
        row["state"] = "has unique work"
    elif row["ignored_files"]:
        row["state"] = "check ignored files"
    else:
        row["state"] = "clean and pushed"
    return row


def leftover_directories(pool: Path) -> list[str]:
    """Pool folders that neither are a checkout nor directly contain one."""
    if not pool.is_dir():
        return []
    return [
        str(child) for child in sorted(pool.iterdir())
        if child.is_dir() and not child.is_symlink()
        and not (child / ".git").exists() and not any(child.glob("*/.git"))
    ]


def build_report(repo: Path, pool: Path) -> dict[str, Any]:
    free_gb = round(shutil.disk_usage(repo).free / 1024**3, 1)
    return {
        "disk": {"free_gb": free_gb, "status": disk_status(free_gb)},
        "worktrees": [inspect_worktree(path) for path in linked_worktrees(repo)],
        "leftover_directories": leftover_directories(pool),
    }


def render(report: dict[str, Any]) -> str:
    disk, rows = report["disk"], report["worktrees"]
    lines = [f"Free disk: {disk['free_gb']} GB ({disk['status']}; advisory below {WARN_GB} GB, low below {LOW_GB} GB)"]
    if disk["status"] == "low":
        lines.append("Keep working. Avoid new dependency copies and offer a safe cleanup.")
    lines.append(f"Linked worktrees: {len(rows)}")
    for row in sorted(rows, key=lambda item: item.get("size_mb", 0), reverse=True):
        lines.append(f"  {row.get('size_mb', 0):>6} MB  {row['state']}  {row['path']}")
        if row.get("ignored_files"):
            lines.append(f"             ignored files: {', '.join(row['ignored_files'][:5])}")
        if row.get("copied_dependencies"):
            lines.append(f"             copied dependencies: {', '.join(row['copied_dependencies'])}")
    lines += [f"Leftover folder, not a Git checkout: {path}" for path in report["leftover_directories"]]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Report free disk space and leftover Git worktrees. Read-only.")
    parser.add_argument("--check", action="store_true", help="Exit 2 when leftover folders exist. Low disk never fails.")
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--worktree-pool", type=Path, default=DEFAULT_POOL)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    try:
        report = build_report(args.repo, args.worktree_pool)
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"Could not inspect worktrees: {(getattr(error, 'stderr', '') or str(error)).strip()}", file=sys.stderr)
        return 1
    print(json.dumps(report, indent=2) if args.json else render(report))
    return 2 if args.check and report["leftover_directories"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
