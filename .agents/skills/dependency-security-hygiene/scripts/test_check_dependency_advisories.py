#!/usr/bin/env python3
"""Unit tests for check_dependency_advisories."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_dependency_advisories as advisories  # noqa: E402


def _sample_alert(
    number: int,
    *,
    ecosystem: str = "go",
    manifest: str = "hushh-webapp/e2e/fixtures/direct-calls-relay/go.mod",
    package: str = "golang.org/x/crypto",
    patched: str | None = "0.52.0",
    severity: str = "critical",
) -> dict:
    return {
        "number": number,
        "dependency": {
            "package": {"ecosystem": ecosystem, "name": package},
            "manifest_path": manifest,
        },
        "security_advisory": {"severity": severity},
        "security_vulnerability": {
            "first_patched_version": {"identifier": patched} if patched else None
        },
    }


class DependencyAdvisoryHygieneTests(unittest.TestCase):
    def test_zero_major_minor_bump_is_classified_as_non_breaking_companion_pr(self) -> None:
        report = advisories.evaluate_alerts(
            [_sample_alert(575), _sample_alert(576, severity="medium")],
            base_ref="dev",
            version_lookup=lambda _m, _p: "0.48.0",
        )
        self.assertEqual(report["status"], "action_recommended")
        self.assertEqual(len(report["non_breaking_companion_pr"]), 1)
        entry = report["non_breaking_companion_pr"][0]
        self.assertEqual(entry["package"], "golang.org/x/crypto")
        self.assertEqual(entry["first_patched_version"], "0.52.0")
        self.assertEqual(entry["alert_numbers"], [575, 576])
        self.assertEqual(report["breaking_project_79_issue"], [])

    def test_major_version_jump_routes_to_project_79_without_auto_apply(self) -> None:
        report = advisories.evaluate_alerts(
            [
                _sample_alert(
                    601,
                    ecosystem="npm",
                    manifest="hushh-webapp/package.json",
                    package="next",
                    patched="17.0.0",
                )
            ],
            base_ref="dev",
            version_lookup=lambda _m, _p: "16.4.6",
        )
        self.assertEqual(report["non_breaking_companion_pr"], [])
        self.assertEqual(len(report["breaking_project_79_issue"]), 1)
        self.assertEqual(report["breaking_project_79_issue"][0]["package"], "next")

    def test_target_branch_already_patched_is_clean_even_before_main_sync(self) -> None:
        report = advisories.evaluate_alerts(
            [_sample_alert(575)],
            base_ref="dev",
            version_lookup=lambda _m, _p: "0.52.0",
        )
        self.assertEqual(report["status"], "clean")
        self.assertEqual(report["non_breaking_companion_pr"], [])
        self.assertEqual(len(report["already_patched_on_target"]), 1)

    def test_open_companion_pr_deduplicates_followup_pushes(self) -> None:
        report = advisories.evaluate_alerts(
            [_sample_alert(575)],
            base_ref="dev",
            version_lookup=lambda _m, _p: "0.48.0",
            open_security_prs=[
                {
                    "number": 10200,
                    "title": "fix(security): bump golang.org/x/crypto to 0.52.0",
                    "url": "https://github.com/hushh-labs/hushh-research/pull/10200",
                    "headRefName": "sec/patch-go-crypto-dev",
                }
            ],
        )
        self.assertEqual(report["status"], "clean")
        self.assertEqual(len(report["claimed_by_open_pr"]), 1)

    def test_uat_signing_input_lockfile_sets_caution_flag(self) -> None:
        report = advisories.evaluate_alerts(
            [
                _sample_alert(
                    610,
                    ecosystem="npm",
                    manifest="hushh-webapp/package-lock.json",
                    package="ws",
                    patched="8.18.1",
                )
            ],
            base_ref="uat",
            version_lookup=lambda _m, _p: "8.18.0",
        )
        self.assertTrue(report["non_breaking_companion_pr"][0]["uat_signing_input_caution"])


if __name__ == "__main__":
    unittest.main()
