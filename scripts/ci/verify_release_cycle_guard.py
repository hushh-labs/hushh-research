#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Fail-closed YY.M.N release-cycle deployment guard.

Ensures every deployment dispatch targets the exact active release cycle
declared in ``config/release-version.json`` (UTC clock) so teams cannot
accidentally deploy an off-cycle branch or stale version tag.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

SEMVER_CYCLE_RE = re.compile(r"^[0-9]{2}\.(?:[1-9]|1[0-2])\.[1-9][0-9]*$")
REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MANIFEST = REPO_ROOT / "config" / "release-version.json"


def load_active_cycle(manifest_path: Path = DEFAULT_MANIFEST) -> tuple[str, str]:
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    version = str(payload.get("version") or "").strip()
    tz = str(payload.get("timezone") or "").strip()
    if not SEMVER_CYCLE_RE.fullmatch(version):
        raise ValueError(f"Invalid YY.M.N release cycle version in {manifest_path}: {version!r}")
    if tz != "UTC":
        raise ValueError(f"Release cycle timezone must be UTC, got {tz!r}")
    return version, tz


def verify_cycle_match(
    *,
    active_version: str,
    requested_cycle: str | None = None,
    candidate_version: str | None = None,
    branch_name: str | None = None,
    environment: str = "dev",
) -> None:
    if not SEMVER_CYCLE_RE.fullmatch(active_version):
        raise ValueError(f"Active cycle {active_version!r} is not valid YY.M.N")
    if requested_cycle:
        clean = requested_cycle.strip().lstrip("v")
        if not SEMVER_CYCLE_RE.fullmatch(clean):
            raise ValueError(f"Requested cycle {requested_cycle!r} is not valid YY.M.N")
        if clean != active_version:
            raise ValueError(
                f"Off-cycle {environment} deploy blocked: requested {clean}, active cycle is {active_version}."
            )
    if candidate_version:
        clean_cand = candidate_version.strip().lstrip("v")
        if clean_cand != active_version:
            raise ValueError(
                f"Candidate version drift blocked on {environment}: candidate carries {clean_cand}, "
                f"active cycle is {active_version}."
            )
    if branch_name and branch_name.startswith("train/"):
        match = re.match(r"^train/([0-9]{2}\.(?:[1-9]|1[0-2])\.[1-9][0-9]*)(?:-|$)", branch_name)
        if not match:
            raise ValueError(
                f"Release train branch {branch_name!r} must embed a valid YY.M.N cycle (e.g. train/{active_version})."
            )
        if match.group(1) != active_version:
            raise ValueError(
                f"Off-cycle train branch blocked: {branch_name!r} targets {match.group(1)}, "
                f"active cycle is {active_version}."
            )


def _self_test() -> int:
    verify_cycle_match(active_version="26.12.2", requested_cycle="26.12.2", candidate_version="26.12.2", branch_name="train/26.12.2-craft", environment="uat")
    verify_cycle_match(active_version="26.12.2", requested_cycle="v26.12.2", environment="production")
    for bad in (
        dict(active_version="26.12.2", requested_cycle="26.12.1", environment="uat"),
        dict(active_version="26.12.2", candidate_version="26.12.1", environment="dev"),
        dict(active_version="26.12.2", branch_name="train/26.12.1-old", environment="uat"),
        dict(active_version="26.12.2", requested_cycle="2026.12.2", environment="uat"),
    ):
        try:
            verify_cycle_match(**bad)
        except ValueError:
            continue
        raise AssertionError(f"Expected ValueError for {bad}")
    print("OK: verify_release_cycle_guard self-test passed.")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--requested-cycle", default="")
    parser.add_argument("--candidate-version", default="")
    parser.add_argument("--branch", default="")
    parser.add_argument("--environment", default="dev")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        return _self_test()
    active, tz = load_active_cycle(args.manifest)
    verify_cycle_match(
        active_version=active,
        requested_cycle=args.requested_cycle or None,
        candidate_version=args.candidate_version or None,
        branch_name=args.branch or None,
        environment=args.environment,
    )
    print(f"OK: {args.environment} release cycle aligned at {active} ({tz}).")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except ValueError as exc:
        print(f"BLOCKED: {exc}", file=sys.stderr)
        sys.exit(2)
