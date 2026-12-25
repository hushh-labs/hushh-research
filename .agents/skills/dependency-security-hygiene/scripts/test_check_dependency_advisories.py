#!/usr/bin/env python3
"""Unit tests for check_dependency_advisories."""

from __future__ import annotations

import hashlib
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import check_dependency_advisories as advisories  # noqa: E402
import push_security as worker  # noqa: E402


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

    def scan_pr(self, *, title="dependency maintenance", version="3.5.1", nested=None,
                filename="web/package-lock.json", total_files=1, more_pages=False,
                final_head="2" * 40, final_open=True,
                wrong_blob=False, unavailable=False, target="3.5.0", fix="3.5.1", on_call=None):
        sha, head = "1" * 40, "2" * 40

        def lock(pin, extra=None):
            packages = {"node_modules/dompurify": {"version": pin}}
            if extra:
                packages["node_modules/x/node_modules/dompurify"] = {"version": extra}
            return json.dumps({"packages": packages})

        content = lock(version, nested)
        inventories = 0
        data = content.encode()
        blob = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        calls = []

        def capture(cmd, **kwargs):
            nonlocal inventories
            calls.append("inventory" if cmd[:3] == ["gh", "api", "graphql"] else cmd[-1])
            if on_call:
                on_call(kwargs["timeout"])
            if cmd[:2] == ["git", "rev-parse"]:
                return 0, sha, ""
            if cmd[:2] == ["git", "show"]:
                self.assertEqual(cmd[-1], sha + ":web/package-lock.json")
                return 0, lock(target), ""
            if "/contents/" in cmd[-1]:
                self.assertEqual(cmd[-1], "repos/o/r/contents/web/package-lock.json?ref=" + head)
                return (1, "", "") if unavailable else (0, content, "")
            self.assertIn("--paginate", cmd)
            self.assertIn("--slurp", cmd)
            if "/dependabot/alerts?" in cmd[-1]:
                alerts = [_sample_alert(i, ecosystem="npm", manifest="web/package.json",
                                        package="dompurify", patched=fix) for i in (1, 2)]
                return 0, json.dumps([[alerts[0]], [alerts[1]]]), ""
            if "/pulls/7/files?" in cmd[-1]:
                return 0, json.dumps([[], [{"filename": filename, "status": "modified",
                                           "sha": "0" * 40 if wrong_blob else blob}]]), ""
            self.assertEqual(cmd[-1], "base=dev")
            inventories += 1
            pr = {"number": 7, "title": title, "headRefOid": head if inventories == 1 else final_head,
                  "files": {"totalCount": total_files, "nodes": [{"path": filename}]}}
            nodes = [pr] if inventories == 1 or final_open else []
            return 0, json.dumps([
                {"data": {"repository": {"pullRequests": {
                    "pageInfo": {"hasNextPage": more, "endCursor": "x"}, "nodes": rows}}}}
                for rows, more in (([], True), (nodes, more_pages))
            ]), ""

        with patch.object(advisories, "_run_capture", side_effect=capture):
            report = advisories.run_check(repo="o/r", base_ref="origin/dev")
        return report, calls

    def test_open_companion_pr_deduplicates_followup_pushes(self):
        report, calls = self.scan_pr(version="3.5.2")
        claim, = report["claimed_by_open_pr"]
        self.assertEqual(report["non_breaking_companion_pr"], [])
        self.assertEqual(claim["alert_numbers"], [1, 2])
        self.assertEqual(claim["claimed_head"], "2" * 40)
        self.assertEqual(claim["claimed_by_pr"], 7)
        self.assertEqual(claim["proposed_versions"], ["3.5.2"])
        self.assertEqual(sum("/contents/" in c for c in calls), 1)

    def test_revert_wrong_manifest_and_remaining_nested_copy_cannot_claim(self):
        for case in ({"title": "Revert dompurify 3.5.1", "version": "3.5.0"},
                     {"title": "fix dompurify 3.5.1", "filename": "other/package-lock.json"},
                     {"title": "fix dompurify 3.5.1", "nested": "3.5.0"}):
            with self.subTest(case=case):
                report, _ = self.scan_pr(**case)
                self.assertEqual(report["status"], "action_recommended")
                self.assertEqual(report["claimed_by_open_pr"], [])
                self.assertEqual(len(report["non_breaking_companion_pr"]), 1)

    def test_unrelated_prs_need_no_file_listing(self):
        report, calls = self.scan_pr(filename="other/package-lock.json", final_head="3" * 40)
        self.assertEqual(report["status"], "action_recommended")
        self.assertEqual(calls.count("inventory"), 1)
        self.assertFalse(any("/pulls/7/files?" in c for c in calls))

    def test_large_pr_with_a_cut_short_path_list_is_read_in_full(self):
        report, calls = self.scan_pr(total_files=101)
        self.assertEqual(report["claimed_by_open_pr"][0]["claimed_by_pr"], 7)
        self.assertEqual(sum("/pulls/7/files?" in c for c in calls), 1)

    def test_moved_closed_unreadable_or_unknown_claim_blocks_dispatch(self):
        for case in ({"final_head": "3" * 40}, {"final_open": False}, {"more_pages": True},
                     {"wrong_blob": True}, {"unavailable": True}, {"version": "unknown"}):
            with self.subTest(case=case):
                report, _ = self.scan_pr(**case)
                self.assertEqual(report["status"], "unavailable")
                self.assertEqual(report["non_breaking_companion_pr"], [])
                self.assertFalse(report.get("claimed_by_open_pr"))

    def test_clean_and_major_only_skip_pr_queries(self):
        for fix, category in (("3.5.0", "already_patched_on_target"), ("4.0.0", "breaking_project_79_issue")):
            report, calls = self.scan_pr(fix=fix)
            self.assertEqual(len(report[category]), 1)
            self.assertFalse(any("/pulls" in c or c == "inventory" for c in calls))

    def test_worker_dispatches_only_verified_uncovered_patch(self):
        dispatch = Mock(return_value={"status": "mock"})
        report, _ = self.scan_pr()
        receipt = worker.reconcile("1" * 40, report, dispatch)
        self.assertEqual(receipt["results"][0]["status"], "review_required")
        self.assertTrue(receipt["results"][0]["url"].endswith("/pull/7"))
        stale, _ = self.scan_pr(final_head="3" * 40)
        with self.assertRaises(ValueError):
            worker.reconcile("1" * 40, stale, dispatch)
        dispatch.assert_not_called()
        revert, _ = self.scan_pr(title="Revert dompurify 3.5.1", version="3.5.0")
        worker.reconcile("1" * 40, revert, dispatch)
        dispatch.assert_called_once_with("1" * 40, "npm", revert["non_breaking_companion_pr"])

    def test_shared_budget_includes_final_inventory_and_discards_late_claims(self):
        # Git, alerts, lock, PR list, files, blob and final PR list share one deadline.
        for cost, limits, status in (
            (4, [8, 26, 5, 18, 14, 8, 6], "clean"),
            (5, [8, 25, 5, 15, 10, 5], "unavailable"),
            (4.5, [8, 25.5, 5, 16.5, 12, 7.5, 3], "unavailable"),
        ):
            with self.subTest(cost=cost), patch.object(advisories.time, "monotonic", return_value=100) as clock:
                timeouts = []

                def advance(timeout):
                    timeouts.append(timeout)
                    clock.return_value += cost

                report, calls = self.scan_pr(on_call=advance)
                self.assertEqual(timeouts, limits)
                self.assertEqual(report["status"], status)
                if status == "clean":
                    self.assertEqual(calls.count(calls[3]), 2)
                    self.assertEqual(report["claimed_by_open_pr"][0]["claimed_head"], "2" * 40)
                    continue
                self.assertIn("total time budget", report["reason"])
                self.assertFalse(report.get("claimed_by_open_pr"))
                self.assertEqual(report["non_breaking_companion_pr"], [])
                dispatch = Mock()
                with self.assertRaises(ValueError):
                    worker.reconcile("1" * 40, report, dispatch)
                dispatch.assert_not_called()

    def test_expired_budget_starts_no_command(self):
        with patch.object(advisories.time, "monotonic", side_effect=[0, 30]), \
                patch.object(advisories, "_run_capture") as run:
            result = advisories.run_check(repo="o/r", base_ref="dev")
        self.assertEqual(result["status"], "unavailable")
        run.assert_not_called()

    def test_no_alerts_need_only_the_alert_inventory(self):
        with patch.object(advisories, "_run_capture", side_effect=[(0, "1" * 40, ""), (0, "[[]]", "")]) as run:
            result = advisories.run_check(repo="o/r", base_ref="dev")
        self.assertEqual(result["status"], "clean")
        self.assertEqual(run.call_count, 2)
        self.assertIn("/dependabot/alerts?", run.call_args.args[0][-1])

    def test_incomplete_inputs_never_report_clean_or_offer_patches(self):
        sha = "c" * 40
        alert = _sample_alert(2, manifest="web/package-lock.json", package="pkg", ecosystem="npm")
        good = (0, json.dumps([[alert]]), "")
        lock = (0, json.dumps({"packages": {"node_modules/pkg": {"version": "0.51.0"}}}), "")
        for replies in (
            [(1, "", "unavailable")], [(0, "not json", "")], [(0, "{}", "")],
            [(0, "[[{}]]", "")], [good, (1, "", "unavailable")], [good, lock, (1, "", "")],
            [(0, json.dumps([[alert], [alert]]), "")],
            [good, lock, (0, "[[null]]", "")], [good, (0, "{", "")],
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
