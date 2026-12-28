#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contracts for the owner route: protected dev pull requests prove every lane themselves."""

from __future__ import annotations

import io
import json
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import runpy
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
import owner_route_selection as selection  # noqa: E402

WORKFLOW = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
FRONTEND_ONLY = ["hushh-webapp/app/page.tsx", "docs/guide.md"]


def run_main(event: str, base: str, payload: str) -> dict[str, str]:
    with tempfile.TemporaryDirectory() as temp:
        changed = Path(temp, "changed.json")
        changed.write_text(payload, encoding="utf-8")
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            assert selection.main(["--event", event, "--base-ref", base, "--changed-files", str(changed)]) == 0
    return dict(line.split("=", 1) for line in out.getvalue().splitlines())


class OwnerRouteSelectionTests(unittest.TestCase):
    def test_ordinary_dev_pull_request_stays_narrowed(self) -> None:
        values = run_main("pull_request", "dev", json.dumps(FRONTEND_ONLY))
        self.assertEqual(values["owner_route"], "false")
        self.assertEqual(values["unit_selection"], "dev-pull-request")

    def test_protected_pipeline_path_runs_every_lane(self) -> None:
        for path in (".github/workflows/ci.yml", "scripts/ci/queue_combined_result.py",
                     "config/release-version.json", "hushh-webapp/scripts/testing/affected-tests.mjs"):
            with self.subTest(path=path):
                values = run_main("pull_request", "dev", json.dumps([*FRONTEND_ONLY, path]))
                self.assertEqual(values["owner_route"], "true")
                self.assertEqual(values["unit_selection"], "wide")
                self.assertIn(path, values["owner_route_reason"])

    def test_semantic_pipeline_file_runs_every_lane(self) -> None:
        for path in selection.SEMANTIC_PIPELINE_PATHS:
            with self.subTest(path=path):
                self.assertEqual(run_main("pull_request", "dev", json.dumps([path]))["owner_route"], "true")

    def test_unknown_or_truncated_inventory_fails_wide(self) -> None:
        for payload in ("", "not json", "[]", json.dumps(["x"] * 3000)):
            with self.subTest(payload=payload[:20]):
                values = run_main("pull_request", "dev", payload)
                self.assertEqual(values["owner_route"], "true")
                self.assertEqual(values["unit_selection"], "wide")

    def test_other_events_and_destinations_are_never_narrowed(self) -> None:
        for event, base in (("merge_group", "dev"), ("pull_request", "main"), ("pull_request", "uat"), ("push", "")):
            with self.subTest(event=event, base=base):
                values = run_main(event, base, json.dumps(FRONTEND_ONLY))
                self.assertEqual(values["owner_route"], "false")
                self.assertEqual(values["unit_selection"], "wide")

    def test_semantic_paths_mirror_the_protected_edit_guard(self) -> None:
        guard = runpy.run_path(str(ROOT / "scripts/ci/verify-protected-pipeline-edits.py"))
        self.assertEqual(tuple(guard["SEMANTIC_PIPELINE_PATHS"]), selection.SEMANTIC_PIPELINE_PATHS)


class OwnerRouteWiringTests(unittest.TestCase):
    """The workflow must widen every narrowed lane when the owner route is selected."""

    def test_path_filters_select_and_publish_the_owner_route(self) -> None:
        self.assertIn("id: owner-route", WORKFLOW)
        self.assertIn("python3 scripts/ci/owner_route_selection.py --event pull_request", WORKFLOW)
        self.assertIn("owner_route: ${{ steps.owner-route.outputs.owner_route || 'false' }}", WORKFLOW)
        self.assertIn("unit_selection: ${{ needs['preflight-checks'].outputs.unit_selection }}", WORKFLOW)

    def test_backend_database_mcp_and_integration_are_not_deferred_on_the_owner_route(self) -> None:
        self.assertIn("steps.owner-route.outputs.owner_route == 'false' &&\n"
                      "          steps.resolve.outputs.backend == 'true'", WORKFLOW)
        self.assertIn("github.event_name == 'pull_request' && steps.owner-route.outputs.owner_route == 'false' && "
                      "(steps.backend-tests.outputs.database", WORKFLOW)
        self.assertIn('[ "$EVENT_NAME:$TARGET_REF" = pull_request:dev ] && [ "$OWNER_ROUTE" = false ]', WORKFLOW)

    def test_frontend_units_run_the_wide_selection_on_the_owner_route(self) -> None:
        self.assertIn("CI_UNIT_SELECTION: ${{ steps.unit-owner-route.outputs.unit_selection || 'wide' }}", WORKFLOW)
        self.assertIn("CI_UNIT_SELECTION: ${{ needs['preflight-gate'].outputs.unit_selection || 'wide' }}", WORKFLOW)

    def test_receipt_counts_the_wide_frontend_selection_as_complete(self) -> None:
        start = WORKFLOW.index("QUEUE_LANES_DEFERRED: >-")
        expression = WORKFLOW[start:WORKFLOW.index("'false' || 'true' }}", start)]
        self.assertIn("needs['preflight-gate'].outputs.unit_selection == 'wide'", expression)


if __name__ == "__main__":
    unittest.main()
