#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contracts for deferring Protocol Database shards on pull requests to dev."""

from __future__ import annotations

import io
import json
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import re
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import database_lane_selection as selection  # noqa: E402

FRONTEND_ONLY = ["hushh-webapp/app/page.tsx", "docs/guide.md"]


def run_main(event: str, base: str, payload: str) -> str:
    with tempfile.TemporaryDirectory() as temp:
        changed = Path(temp, "changed.json")
        changed.write_text(payload, encoding="utf-8")
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            assert selection.main(["--event", event, "--base-ref", base, "--changed-files", str(changed)]) == 0
        return out.getvalue()


class SelectionTest(unittest.TestCase):
    def assertSelected(self, changed, event="pull_request", base="dev"):
        selected, reason = selection.select(event, base, changed)
        self.assertTrue(selected, (changed, reason))

    def test_negative_control_unrelated_pr_to_dev_defers(self):
        selected, reason = selection.select("pull_request", "dev", FRONTEND_ONLY)
        self.assertFalse(selected)
        self.assertIn("merge queue runs database contracts", reason)

    def test_every_other_event_and_destination_runs_database(self):
        for base in ("dev", "uat", "main", "uat-isolated", "integration/pr-train", ""):
            self.assertSelected(FRONTEND_ONLY, event="merge_group", base=base)
        for event in ("workflow_dispatch", "push", ""):
            self.assertSelected(FRONTEND_ONLY, event=event)
        for base in ("main", "uat", "uat-isolated", "integration/pr-train", "feature/x", ""):
            self.assertSelected(FRONTEND_ONLY, base=base)

    def test_unknown_or_truncated_inventory_runs_database(self):
        self.assertSelected(None)
        for raw in ("", "not json", "{}", "[]", "[null]", '["a\\nb"]', json.dumps(["x"] * 3000)):
            self.assertIsNone(selection.parse_changed(raw), raw)
        # paths-filter output arrives as a JSON string holding the JSON list.
        self.assertEqual(selection.parse_changed(json.dumps(json.dumps(FRONTEND_ONLY))), FRONTEND_ONLY)

    def test_database_inputs_select_the_lane(self):
        tests = selection.database_tests(ROOT)
        imports = sorted(selection.direct_imports(ROOT, tests))
        self.assertGreater(len(tests), 50)
        self.assertGreater(len(imports), 100)
        for path in (
            "consent-protocol/db/migrations/999_new.sql",
            "consent-protocol/db/db_client.py",
            "consent-protocol/scripts/run-test-ci.sh",
            "consent-protocol/scripts/test-ci.manifest.txt",
            "consent-protocol/tests/conftest.py",
            "consent-protocol/tests/helpers/isolated_postgres.py",
            "consent-protocol/uv.lock",
            "consent-protocol/hushh_mcp/services/new_store_postgres.py",
            "consent-protocol/contracts/new-schema.json",
            *(f"consent-protocol/{test}" for test in tests),
            imports[0],
            imports[-1],
        ):
            self.assertSelected(FRONTEND_ONLY + [path])

    def test_protected_pipeline_paths_select_the_lane(self):
        for path in (".github/workflows/ci.yml", ".github/actions/x/action.yml",
                     "scripts/ci/database_lane_selection.py", "config/ci-governance.json",
                     "AGENTS.md", "deploy/backend/Dockerfile"):
            self.assertSelected([path])
        for prefix in selection.protected_prefixes(ROOT):
            self.assertSelected([prefix + ("x" if prefix.endswith("/") else "")])

    def test_inventory_failure_runs_database(self):
        with tempfile.TemporaryDirectory() as temp:
            selected, reason = selection.select("pull_request", "dev", FRONTEND_ONLY, root=Path(temp))
        self.assertTrue(selected)
        self.assertIn("inventory unavailable", reason)

    def test_database_test_pattern_matches_the_runner_partition(self):
        runner = (ROOT / selection.RUNNER).read_text(encoding="utf-8")
        runner = re.sub(r"\\\n[ \t]*", "", runner)
        case = next(line.strip() for line in runner.splitlines() if "POSTGRES_TESTS+=" in line)
        patterns = case.split(")", 1)[0].split("|")
        manifest = [
            line.strip() for line in (ROOT / selection.MANIFEST).read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        import fnmatch
        by_runner = {test for test in manifest if any(fnmatch.fnmatchcase(test, p) for p in patterns)}
        self.assertEqual(set(selection.database_tests(ROOT)), by_runner)

    def test_main_writes_github_outputs(self):
        out = run_main("pull_request", "dev", json.dumps(json.dumps(FRONTEND_ONLY)))
        self.assertRegex(out, r"(?m)^database=false$")
        self.assertRegex(out, r"(?m)^database_reason=.+$")
        out = run_main("pull_request", "dev", json.dumps(json.dumps(["consent-protocol/db/x.py"])))
        self.assertRegex(out, r"(?m)^database=true$")
        out = run_main("pull_request", "dev", "")
        self.assertRegex(out, r"(?m)^database=true$")

    def test_workflow_feeds_the_selector_the_pull_request_inventory(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("python3 scripts/ci/database_lane_selection.py --event pull_request", workflow)
        self.assertIn("${{ toJSON(steps.filter.outputs.queue_selection_files) }}", workflow)
        self.assertEqual(len(re.findall(r"outputs\.database != 'false'", workflow)), 8)


if __name__ == "__main__":
    unittest.main()
