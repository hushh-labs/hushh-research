#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Decide whether a pull request to dev must prove every lane in its own run.

A pull request to `dev` may narrow frontend unit tests and defer the backend,
database, MCP and integration lanes, because the merge queue runs them before
anything reaches `dev`. A pull request that touches a protected pipeline path
does not take the merge queue: it lands through the owner route
(`./bin/hushh agents admin-merge`), which reuses this run's combined-inputs
receipt and never runs a second pass. Such a run must select every lane so its
receipt can be exact (`selection_exact: true`).

Protected means a path in config/ci-governance.json `main.protected_pipeline_paths`
or one of the semantic pipeline files the protected-edit guard reviews. Every
unknown or truncated input selects the owner route, which only runs more lanes.

Usage: owner_route_selection.py --event E --base-ref B --changed-files FILE
Prints `owner_route=true|false`, `owner_route_reason=...` and
`unit_selection=dev-pull-request|wide` lines for $GITHUB_OUTPUT.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import sys
from typing import Sequence

sys.path.insert(0, str(Path(__file__).resolve().parent))
from backend_test_selection import MANIFEST, added_manifest_tests, read_base_manifest  # noqa: E402
from database_lane_selection import parse_changed, protected_prefixes  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]
DEV_PULL_REQUEST = "dev-pull-request"
WIDE = "wide"

# Mirrors SEMANTIC_PIPELINE_PATHS in verify-protected-pipeline-edits.py.
# test_owner_route_selection.py fails if the two drift apart.
SEMANTIC_PIPELINE_PATHS = (
    "hushh-webapp/package.json",
    "packages/hushh-mcp/package.json",
    "consent-protocol/scripts/test-ci.manifest.txt",
)


def select(
    event: str,
    base_ref: str,
    changed: list[str] | None,
    root: Path = REPO_ROOT,
    base_manifest: str | None = None,
) -> tuple[bool, str]:
    """Return (owner route, reason). Only a pull request to dev is ever narrowed."""
    if event != "pull_request" or base_ref != "dev":
        return False, f"{event or 'unknown'} to {base_ref or 'an unknown base'} is never narrowed"
    if changed is None:
        return True, "changed-file inventory unavailable or truncated"
    try:
        protected = protected_prefixes(root)
    except (OSError, KeyError, ValueError) as error:
        return True, f"protected path policy unavailable ({type(error).__name__})"
    manifest_changed = False
    for path in changed:
        if path.startswith(protected) or path in protected:
            return True, f"protected pipeline path {path}"
        if path == MANIFEST:
            manifest_changed = True
            continue
        if path in SEMANTIC_PIPELINE_PATHS:
            return True, f"semantic pipeline file {path}"
    if manifest_changed:
        try:
            head = (root / MANIFEST).read_bytes().decode("utf-8")
            added = added_manifest_tests(base_manifest, head, changed=changed, root=root)
        except (OSError, UnicodeDecodeError):
            added = None
        if added is None:
            return True, f"semantic pipeline file {MANIFEST}"
        return False, f"manifest only adds {len(added)} PR test(s); merge queue runs full"
    return False, "no protected pipeline path changed; the merge queue validates deferred lanes"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--event", required=True)
    parser.add_argument("--base-ref", default="")
    parser.add_argument("--changed-files", required=True, help="file holding the changed-file JSON array")
    parser.add_argument("--base-manifest", help="the manifest on the base commit, when it is known")
    args = parser.parse_args(argv)
    try:
        raw = Path(args.changed_files).read_text(encoding="utf-8")
    except OSError:
        raw = ""
    base_manifest = read_base_manifest(args.base_manifest)
    owner, reason = select(
        args.event, args.base_ref, parse_changed(raw), base_manifest=base_manifest
    )
    narrowed = args.event == "pull_request" and args.base_ref == "dev" and not owner
    print(f"owner_route={'true' if owner else 'false'}")
    print(f"owner_route_reason={reason}")
    print(f"unit_selection={DEV_PULL_REQUEST if narrowed else WIDE}")
    print(f"Owner route: {'every lane runs in this pull request' if owner else 'not required'} ({reason})",
          file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
