#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Decide whether a pull request runs the Protocol Database shards.

The database contracts are the most expensive backend lane. A pull
request to `dev` runs them only when it touches database inputs: the schema
and migration tree, the database test runner and manifest, the database
tests themselves, any first-party module those tests import directly, or a
protected pipeline path from config/ci-governance.json. Every other event,
every other destination, and every unknown input selects the shards. The
merge queue always runs them, so nothing reaches `dev` without them.

Usage: database_lane_selection.py --event E --base-ref B --changed-files FILE
Prints `database=true|false` and `database_reason=...` lines for
$GITHUB_OUTPUT. The changed-files input is the JSON array (or JSON string of
an array) that paths-filter writes with list-files: json.
"""

from __future__ import annotations

import argparse
import ast
from functools import lru_cache
import json
from pathlib import Path
import re
import sys
from typing import Iterable, Sequence

REPO_ROOT = Path(__file__).resolve().parents[2]
PROTOCOL = "consent-protocol"
MANIFEST = f"{PROTOCOL}/scripts/test-ci.manifest.txt"
RUNNER = f"{PROTOCOL}/scripts/run-test-ci.sh"
MAX_FILES = 3000

# Mirrors the POSTGRES_TESTS case in consent-protocol/scripts/run-test-ci.sh.
# test_database_lane_selection.py fails if the two drift apart.
DATABASE_TEST = re.compile(
    r"(_postgres\.py$"
    r"|^tests/services/test_gmail_cache_retention\.py$"
    r"|^tests/test_migrations_are_replay_safe\.py$"
    r"|^tests/test_personal_agent_renewal_authority\.py$"
    r"|^tests/test_hosted_cloud_choice\.py$"
    r"|^tests/test_pod_migration_job\.py$"
    r"|^tests/test_azure_vm_lifecycle\.py$"
    r"|^tests/test_pod_binding_transactions\.py$"
    r"|^tests/test_firebase_auth_migration_operator\.py$"
    r"|^tests/test_azure_registry_migration\.py$"
    r"|^tests/test_owner_access_erasure_migration\.py$"
    r"|^tests/test_dark_stage_schema\.py$"
    r"|^tests/test_production_restoration_compatibility\.py$"
    r"|^tests/test_azure_vm_power\.py$"
    r"|^tests/test_endpoint_version_across_homes\.py$"
    r"|^tests/test_personal_agent_notification_checkpoint\.py$"
    r"|^tests/test_personal_agent_notification_account_limit\.py$"
    r"|^tests/test_magic_intelligence_completion\.py$"
    r"|^tests/test_world_model_invitations\.py$"
    r"|^tests/test_floci_umbrella_cell_and_hosted_azure\.py$"
    r"|^tests/services/test_document_delivery[^/]*\.py$"
    r"|^tests/test_hashcoin_wallet\.py$"
    r"|^tests/services/test_drive_sharing_store\.py$"
    r"|^tests/services/test_drive_trusted_auto\.py$"
    r"|^tests/services/test_drive_owner_meeting_notes_scenario\.py$"
    r"|^tests/services/test_drive_feed_projection\.py$"
    r"|^tests/services/test_drive_request_payment_v1_lane\.py$)"
)

# Paths whose change always selects the database lane.
ALWAYS_PREFIXES = (
    f"{PROTOCOL}/db/",
    f"{PROTOCOL}/migrations/",
    f"{PROTOCOL}/tests/helpers/",
    f"{PROTOCOL}/tests/fixtures/",
)
ALWAYS_FILES = frozenset({
    MANIFEST,
    RUNNER,
    f"{PROTOCOL}/tests/conftest.py",
    f"{PROTOCOL}/tests/__init__.py",
    f"{PROTOCOL}/pyproject.toml",
    f"{PROTOCOL}/uv.lock",
    f"{PROTOCOL}/pytest.ini",
    f"{PROTOCOL}/conftest.py",
})
ALWAYS_PATTERN = re.compile(r"(postgres|migration|schema)", re.IGNORECASE)


def database_tests(root: Path) -> list[str]:
    lines = (root / MANIFEST).read_text(encoding="utf-8").splitlines()
    tests = [line.strip() for line in lines if line.strip() and not line.lstrip().startswith("#")]
    return [test for test in tests if DATABASE_TEST.search(test)]


def _module_files(root: Path, module: str) -> Iterable[str]:
    parts = module.split(".")
    for depth in range(len(parts), 0, -1):
        stem = Path(PROTOCOL, *parts[:depth])
        for candidate in (stem.with_suffix(".py"), stem / "__init__.py"):
            if (root / candidate).is_file():
                yield candidate.as_posix()
                return


def direct_imports(root: Path, tests: Sequence[str]) -> set[str]:
    """First-party files each database test imports directly (no transitive walk)."""
    files: set[str] = set()
    for test in tests:
        source = (root / PROTOCOL / test).read_text(encoding="utf-8")
        for node in ast.walk(ast.parse(source, filename=test)):
            if isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                names = [node.module] + [f"{node.module}.{alias.name}" for alias in node.names]
            elif isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            else:
                continue
            for name in names:
                files.update(_module_files(root, name))
    return files


def protected_prefixes(root: Path) -> tuple[str, ...]:
    policy = json.loads((root / "config/ci-governance.json").read_text(encoding="utf-8"))
    paths = policy["main"]["protected_pipeline_paths"]
    if not isinstance(paths, list) or not paths or not all(isinstance(p, str) and p for p in paths):
        raise ValueError("protected_pipeline_paths is malformed")
    return tuple(paths)


@lru_cache(maxsize=4)
def _inventory(root: Path) -> tuple[tuple[str, ...], frozenset[str], frozenset[str]]:
    tests = database_tests(root)
    return (protected_prefixes(root), frozenset(f"{PROTOCOL}/{test}" for test in tests),
            frozenset(direct_imports(root, tests)))


def parse_changed(raw: str) -> list[str] | None:
    """Accept the paths-filter JSON list, or that list serialized as a JSON string."""
    try:
        value = json.loads(raw)
        if isinstance(value, str):
            value = json.loads(value)
    except ValueError:
        return None
    if (not isinstance(value, list) or not value or len(value) >= MAX_FILES
            or not all(isinstance(path, str) and path and "\n" not in path for path in value)):
        return None
    return value


def select(event: str, base_ref: str, changed: list[str] | None, root: Path = REPO_ROOT) -> tuple[bool, str]:
    """Return (run database shards, reason). Anything unproven runs them."""
    if event != "pull_request":
        return True, f"{event or 'unknown'} event always runs database contracts"
    if base_ref != "dev":
        return True, f"pull requests to {base_ref or 'an unknown base'} always run database contracts"
    if changed is None:
        return True, "changed-file inventory unavailable or truncated"
    try:
        protected, test_paths, imports = _inventory(root)
    except (OSError, KeyError, ValueError, SyntaxError) as error:
        return True, f"database input inventory unavailable ({type(error).__name__})"
    for path in changed:
        if path.startswith(protected) or path in protected:
            return True, f"protected pipeline path {path}"
        if path in ALWAYS_FILES or path.startswith(ALWAYS_PREFIXES):
            return True, f"database runner or schema input {path}"
        if path.startswith(f"{PROTOCOL}/") and ALWAYS_PATTERN.search(path):
            return True, f"database-named backend path {path}"
        if path in test_paths:
            return True, f"database test {path}"
        if path in imports:
            return True, f"module imported by database tests {path}"
    return False, "no database input changed; the merge queue runs database contracts"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--event", required=True)
    parser.add_argument("--base-ref", default="")
    parser.add_argument("--changed-files", required=True, help="file holding the paths-filter JSON")
    args = parser.parse_args(argv)
    try:
        raw = Path(args.changed_files).read_text(encoding="utf-8")
    except OSError:
        raw = ""
    selected, reason = select(args.event, args.base_ref, parse_changed(raw))
    print(f"database={'true' if selected else 'false'}")
    print(f"database_reason={reason}")
    print(f"Database lane: {'selected' if selected else 'deferred to the merge queue'} ({reason})", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
