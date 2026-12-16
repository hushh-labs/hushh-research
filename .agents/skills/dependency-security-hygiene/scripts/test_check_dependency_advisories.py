#!/usr/bin/env python3
"""Unit tests for check_dependency_advisories."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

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

    def test_resolved_copies_and_advisory_ranges(self):
        lock = json.dumps({"packages": {
            "": {"dependencies": {"minimatch": "^3.0.0"}},
            "node_modules/minimatch": {"version": "3.1.5"},
            "node_modules/a/node_modules/minimatch": {"version": "11.0.10"},
            "node_modules/b/node_modules/minimatch": {"version": "11.0.10"},
            "node_modules/a/node_modules/@org/widget": {"version": "2.4.0"},
        }})
        alert = _sample_alert(1, ecosystem="npm", manifest="package-lock.json",
                              package="minimatch", patched="11.0.10")
        alert["security_vulnerability"]["vulnerable_version_range"] = ">= 11.0.6, <= 11.0.9"
        with patch.object(advisories, "_run_capture", return_value=(0, lock, "")) as git:
            lookup = advisories._version_lookup("a" * 40)
            result = advisories.evaluate_alerts([alert], base_ref="dev", version_lookup=lookup)
            self.assertEqual(result["status"], "clean")
            self.assertEqual(result["already_patched_on_target"][0]["current_version_on_target"], "11.0.10")
            self.assertEqual(set(result["already_patched_on_target"][0]["resolved_versions"]), {"3.1.5", "11.0.10"})
            self.assertEqual(lookup("package.json", "@org/widget"), ("2.4.0",))
            git.assert_called_once_with(["git", "show", "a" * 40 + ":package-lock.json"], timeout=5)
        with patch.object(advisories, "_run_capture", return_value=(0, lock.replace("11.0.10", "11.0.8"), "")):
            result = advisories.evaluate_alerts([alert], base_ref="dev", version_lookup=advisories._version_lookup("b" * 40))
            self.assertEqual(result["non_breaking_companion_pr"][0]["current_version_on_target"], "11.0.8")

    def test_uv_uses_package_records_and_exact_python_pins(self):
        uv = '[[package]]\nname="File_Lock"\nversion="4.3.0"\ndependencies=[{name="other",version="9.1.0"}]'
        pins = "file.lock==4.3.0 # generated\nother>=1.0\npre-file-lock==2.1.0\n"
        files = {"pkg/uv.lock": uv, "pkg/requirements.txt": pins}
        with patch.object(advisories, "_run_capture", side_effect=lambda args, **kw: (0, files[args[-1].split(":")[1]], "")) as git:
            lookup = advisories._version_lookup("a" * 40)
            for source in ("pkg/pyproject.toml", "pkg/uv.lock", "pkg/requirements.txt"):
                self.assertEqual(lookup(source, "file-lock"), ("4.3.0",))
                self.assertEqual(lookup(source, "other"), ())
            self.assertEqual(git.call_count, 2)

    def test_multiple_fixes_no_fix_and_ambiguous_versions(self):
        def report(current, *patches):
            return advisories.evaluate_alerts(
                [_sample_alert(n, patched=p) for n, p in enumerate(patches, 1)],
                base_ref="dev", version_lookup=lambda *_: current,
            )

        both = report("4.2.0", "4.2.12", "4.3.0")["non_breaking_companion_pr"][0]
        self.assertEqual(both["first_patched_version"], "4.3.0")
        self.assertEqual(both["alert_numbers"], [1, 2])
        for installed, fixes in (
            (None, ["4.3.0"]), ("^4.1.0", ["4.3.0"]), ("4.3.0-rc.1", ["4.3.0"]),
            ("4.2.0", ["4.3.0", None]), ("4.2.0", ["4.3.0", "5.0.0"]),
            (("3.2.1", "4.2.1"), ["4.3.0"]), ("4.2.0", ["4.3.*"]),
        ):
            with self.subTest(current=installed, fixes=fixes):
                result = report(installed, *fixes)
                self.assertEqual(result["non_breaking_companion_pr"], [])
                manual = result["breaking_project_79_issue"][0]
                self.assertEqual(set(manual["first_patched_versions"]), set(fixes))
                self.assertTrue(manual["reason"])

    def test_ambiguous_or_inconsistent_advisory_range_requires_review(self):
        for constraint in ("< 0.51 || > 0.55", "<= 0.52.0"):
            alert = _sample_alert(3)
            alert["security_vulnerability"]["vulnerable_version_range"] = constraint
            result = advisories.evaluate_alerts([alert], base_ref="dev", version_lookup=lambda *_: "0.48.0")
            self.assertEqual(result["non_breaking_companion_pr"], [])
            self.assertTrue(result["breaking_project_79_issue"][0]["reason"])

    def test_unrelated_security_pr_cannot_claim_a_package(self):
        for title in ("fix(security): tar-stream 8.0.2", "fix(security): tar 8.0.1 and ws 8.0.2", "security updates"):
            result = advisories.evaluate_alerts(
                [_sample_alert(1, package="tar", patched="8.0.2")], base_ref="dev",
                version_lookup=lambda *_: "8.0.0",
                open_security_prs=[{"number": 20, "title": title, "headRefName": "fix/security-all"}],
            )
            self.assertEqual(result["claimed_by_open_pr"], [])
            self.assertEqual(result["status"], "action_recommended")

    def test_all_pages_are_checked_at_one_commit(self):
        sha = "1" * 40
        calls = []
        def capture(cmd, **kwargs):
            calls.append(cmd)
            if cmd[:2] == ["git", "rev-parse"]:
                return 0, sha, ""
            if cmd[:2] == ["git", "show"]:
                self.assertTrue(cmd[-1].startswith(sha + ":"))
                return 0, "require golang.org/x/crypto v0.48.0", ""
            self.assertIn("--paginate", cmd)
            self.assertIn("--slurp", cmd)
            if "/dependabot/alerts?" in cmd[-1]:
                return 0, json.dumps([[_sample_alert(1)], [_sample_alert(2)]]), ""
            self.assertIn("/pulls?state=open&base=dev", cmd[-1])
            return 0, json.dumps([[], [{"number": 7, "title": "bump golang.org/x/crypto to 0.52.0",
                                         "html_url": "https://example.org/pull/7"}]]), ""

        with patch.object(advisories, "_run_capture", side_effect=capture):
            report = advisories.run_check(repo="o/r", base_ref="origin/dev")
        self.assertEqual(report["base_sha"], sha)
        self.assertEqual(report["claimed_by_open_pr"][0]["alert_numbers"], [1, 2])
        self.assertEqual(len(calls), 4)

    def test_incomplete_inputs_never_report_clean_or_offer_patches(self):
        sha = "c" * 40
        alert = _sample_alert(2, manifest="web/package-lock.json", package="pkg", ecosystem="npm")
        good = (0, json.dumps([[alert]]), "")
        for replies in (
            [(1, "", "unavailable")], [(0, "not json", "")], [(0, "{}", "")],
            [(0, "[[{}]]", ""), (0, "[[]]", "")], [good, (1, "", "unavailable")],
            [(0, json.dumps([[alert], [alert]]), ""), (0, "[[]]", "")],
            [good, (0, "[[null]]", "")], [good, (0, "[[]]", ""), (0, "{", "")],
        ):
            with patch.object(advisories, "_run_capture", side_effect=[(0, sha, ""), *replies]):
                result = advisories.run_check(repo="o/r", base_ref="dev", base_sha=sha)
                self.assertEqual(result["status"], "unavailable")
                self.assertEqual(result["non_breaking_companion_pr"], [])
        with patch.object(advisories, "_run_capture", return_value=(1, "", "missing")) as capture:
            self.assertEqual(advisories.run_check(repo="o/r", base_ref="dev")["status"], "unavailable")
            self.assertEqual(capture.call_count, 1)
            self.assertEqual(advisories.run_check(repo="o/r", base_ref="dev", base_sha="HEAD")["status"], "unavailable")
            self.assertEqual(capture.call_count, 1)


if __name__ == "__main__":
    unittest.main()
