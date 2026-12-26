#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Merge the base branch and regenerate committed contract artifacts.

Usage: ./bin/hushh sync base [--base dev] [--no-fetch] [--continue]

Several committed JSON artifacts are generated from source and copied into
each deployable package (the capability graph also records the revision of
the graph it was compared against). Two unrelated PRs therefore conflict on
the same generated lines. Hand-merging those lines is never correct: the
right content is a fresh generation from the merged sources.

This command merges `origin/<base>` into the current branch. Conflicts in
the verified generated set are resolved to the base side, because the files
are regenerated immediately afterwards. Any other conflict stops the command
with the merge left in progress: resolve and `git add` those files, then run
it again with `--continue`. Generation runs after the merge commit exists, so
the capability graph compares against the same merge-base that CI uses.

This is a local tool. GitHub's merge queue performs its own textual merge and
does not run it; a queued PR that conflicts on these files must be synced and
re-queued.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import os
from pathlib import Path
import subprocess
import sys
from typing import Callable, Sequence

REPO_ROOT = Path(__file__).resolve().parents[2]

# Every path here was verified to be rewritten by REGENERATE_COMMAND from
# source alone. Hand-authored neighbours (for example the voice utterance
# evals and the voice live tool projection, which needs runtime settings) are
# deliberately absent: taking the base side would drop the branch's edits.
REGENERATED_PATHS = frozenset({
    "contracts/kai/kai-action-gateway.vnext.json",
    "contracts/kai/one-capability-graph.v1.json",
    "contracts/kai/one-route-orchestration-index.v1.json",
    "consent-protocol/contracts/kai/kai-action-gateway.vnext.json",
    "consent-protocol/contracts/kai/one-capability-graph.v1.json",
    "consent-protocol/contracts/kai/one-route-orchestration-index.v1.json",
    "hushh-webapp/contracts/kai/kai-action-gateway.vnext.json",
    "hushh-webapp/contracts/kai/one-capability-graph.v1.json",
    "hushh-webapp/contracts/kai/one-route-orchestration-index.v1.json",
    "contracts/architecture/runtime-topology-index.v1.json",
    "hushh-webapp/frontend-native-surface-map.generated.json",
})

REGENERATE_COMMAND = ("npm", "--prefix", "hushh-webapp", "run", "-s", "build:search-contracts")

EXIT_OK = 0
EXIT_REFUSED = 1
EXIT_NEEDS_RESOLUTION = 2


class Refused(RuntimeError):
    pass


@dataclass(frozen=True)
class Partition:
    regenerated: tuple[str, ...]
    manual: tuple[str, ...]


def partition_conflicts(paths: Sequence[str]) -> Partition:
    """Split unmerged paths into regenerated artifacts and files a person owns."""
    unique = sorted(set(paths))
    return Partition(
        regenerated=tuple(path for path in unique if path in REGENERATED_PATHS),
        manual=tuple(path for path in unique if path not in REGENERATED_PATHS),
    )


def _git(root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args], cwd=root, check=check, capture_output=True, text=True,
    )


def _lines(output: str) -> list[str]:
    return [line for line in output.split("\0") if line]


def unmerged_paths(root: Path) -> list[str]:
    return _lines(_git(root, "diff", "--name-only", "-z", "--diff-filter=U").stdout)


def merge_in_progress(root: Path) -> bool:
    return _git(root, "rev-parse", "-q", "--verify", "MERGE_HEAD", check=False).returncode == 0


def tracked_changes(root: Path) -> list[str]:
    return _lines(_git(root, "status", "--porcelain=v1", "-z", "--untracked-files=no").stdout)


def run_regeneration(root: Path, base_ref: str) -> None:
    env = {**os.environ, "CAPABILITY_GRAPH_BASE_REF": base_ref}
    result = subprocess.run(REGENERATE_COMMAND, cwd=root, env=env, check=False)
    if result.returncode != 0:
        raise Refused(
            "Regeneration failed after the merge commit. Fix the generator error, then run "
            "`npm --prefix hushh-webapp run build:search-contracts` and commit the result."
        )


def _resolve_regenerated(root: Path, paths: Sequence[str]) -> None:
    for path in paths:
        # The base side is a valid placeholder only because it is regenerated next.
        _git(root, "checkout", "--theirs", "--", path)
        _git(root, "add", "--", path)


def _commit_merge(root: Path) -> None:
    _git(root, "commit", "--no-edit", "--signoff")


def _commit_regenerated(root: Path, base_ref: str) -> list[str]:
    changed = _lines(_git(root, "diff", "--name-only", "-z").stdout)
    owned = sorted(path for path in changed if path in REGENERATED_PATHS)
    others = sorted(path for path in changed if path not in REGENERATED_PATHS)
    if owned:
        _git(root, "add", "--", *owned)
        _git(
            root, "commit", "--signoff", "-m",
            f"chore(contracts): regenerate artifacts after syncing {base_ref}",
        )
    if others:
        print("Generation also changed files outside the verified set; review and commit them:")
        for path in others:
            print(f"  {path}")
    return owned


def sync(
    root: Path,
    base: str,
    *,
    fetch: bool = True,
    resume: bool = False,
    regenerate: Callable[[Path, str], None] = run_regeneration,
) -> int:
    base_ref = f"origin/{base}"
    if resume:
        if not merge_in_progress(root):
            raise Refused("No merge is in progress; run without --continue.")
    else:
        if merge_in_progress(root):
            raise Refused("A merge is already in progress; resolve it and use --continue.")
        if tracked_changes(root):
            raise Refused("Commit or stash tracked changes before syncing.")
        if fetch:
            _git(root, "fetch", "--quiet", "origin", base)
        merged = _git(root, "merge", "--no-edit", "--signoff", base_ref, check=False)
        if merged.returncode == 0:
            regenerate(root, base_ref)
            owned = _commit_regenerated(root, base_ref)
            print(f"Merged {base_ref}; regenerated {len(owned)} artifact(s).")
            return EXIT_OK
        if not merge_in_progress(root):
            raise Refused(merged.stderr.strip() or "git merge failed before starting.")

    split = partition_conflicts(unmerged_paths(root))
    _resolve_regenerated(root, split.regenerated)
    if split.manual:
        print("These conflicts need a person; resolve them, `git add` them, then run "
              "`./bin/hushh sync base --continue`:")
        for path in split.manual:
            print(f"  {path}")
        if split.regenerated:
            print(f"({len(split.regenerated)} generated artifact conflict(s) are already handled.)")
        return EXIT_NEEDS_RESOLUTION
    _commit_merge(root)
    regenerate(root, base_ref)
    owned = _commit_regenerated(root, base_ref)
    print(f"Merged {base_ref}; resolved {len(split.regenerated)} generated conflict(s) "
          f"and regenerated {len(owned)} artifact(s).")
    return EXIT_OK


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="./bin/hushh sync base", description=__doc__.split("\n\n")[0])
    parser.add_argument("--base", default="dev", choices=("dev", "uat", "main"))
    parser.add_argument("--no-fetch", action="store_true", help="merge the local origin/<base> as is")
    parser.add_argument("--continue", dest="resume", action="store_true",
                        help="finish a merge after resolving the listed conflicts")
    args = parser.parse_args(argv)
    try:
        return sync(REPO_ROOT, args.base, fetch=not args.no_fetch, resume=args.resume)
    except Refused as error:
        print(f"sync base: {error}", file=sys.stderr)
        return EXIT_REFUSED
    except subprocess.CalledProcessError as error:
        detail = (error.stderr or "").strip()
        print(f"sync base: git {' '.join(error.cmd[1:3])} failed. {detail}", file=sys.stderr)
        return EXIT_REFUSED


if __name__ == "__main__":
    raise SystemExit(main())
