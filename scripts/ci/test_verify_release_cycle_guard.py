# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for the fail-closed YY.M.N release-cycle deployment guard."""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_guard():
    path = REPO_ROOT / "scripts/ci/verify_release_cycle_guard.py"
    spec = importlib.util.spec_from_file_location("verify_release_cycle_guard", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GUARD = _load_guard()


class ReleaseCycleGuardTests(unittest.TestCase):
    def test_valid_cycles_and_train_branches_pass(self) -> None:
        GUARD.verify_cycle_match(
            active_version="26.12.2",
            requested_cycle="26.12.2",
            candidate_version="26.12.2",
            branch_name="train/26.12.2-mobile-craft",
            environment="uat",
        )
        GUARD.verify_cycle_match(
            active_version="26.12.2",
            requested_cycle="v26.12.2",
            environment="production",
        )

    def test_off_cycle_and_malformed_versions_fail_closed(self) -> None:
        bad_cases = (
            dict(active_version="26.12.2", requested_cycle="26.12.1", environment="uat"),
            dict(active_version="26.12.2", candidate_version="26.12.1", environment="dev"),
            dict(active_version="26.12.2", branch_name="train/26.12.1-old", environment="uat"),
            dict(active_version="26.12.2", branch_name="train/unversioned", environment="uat"),
            dict(active_version="26.12.2", requested_cycle="2026.12.2", environment="production"),
            dict(active_version="26.13.1", environment="dev"),
        )
        for kwargs in bad_cases:
            with self.assertRaises(ValueError):
                GUARD.verify_cycle_match(**kwargs)

    def test_load_active_cycle_rejects_non_utc_timezone(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            manifest = Path(tmp) / "release-version.json"
            manifest.write_text(
                json.dumps({"version": "26.12.2", "timezone": "America/Los_Angeles"}),
                encoding="utf-8",
            )
            with self.assertRaises(ValueError):
                GUARD.load_active_cycle(manifest)
            manifest.write_text(
                json.dumps({"version": "26.12.2", "timezone": "UTC"}),
                encoding="utf-8",
            )
            self.assertEqual(GUARD.load_active_cycle(manifest), ("26.12.2", "UTC"))

    def test_deploy_workflows_wire_cycle_guard_and_unconditional_uat_drive_worker_detection(
        self,
    ) -> None:
        for wf, env_name in (
            ("deploy-dev-implementation.yml", "dev"),
            ("deploy-uat-implementation.yml", "uat"),
            ("deploy-production.yml", "production"),
        ):
            text = (REPO_ROOT / ".github/workflows" / wf).read_text(encoding="utf-8")
            self.assertIn("cp scripts/ci/verify_release_cycle_guard.py", text, wf)
            self.assertIn(f"--environment {env_name}", text, wf)

        uat_text = (
            REPO_ROOT / ".github/workflows/deploy-uat-implementation.yml"
        ).read_text(encoding="utf-8")
        marker = (
            "      - name: Detect retired standalone Drive workers in UAT\n"
            "        id: detect-drive-workers\n"
        )
        self.assertGreaterEqual(uat_text.count(marker), 2)
        self.assertNotIn(
            marker + "        if: steps.scope.outputs.deploy_backend == 'true'\n",
            uat_text,
        )


if __name__ == "__main__":
    unittest.main()
