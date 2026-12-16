"""Verify the isolated pre-PR consumer with the real advisory report shape."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parents[1] / "repo-operations/scripts")]
import check_dependency_advisories as producer  # noqa: E402
import pre_pr_readiness as readiness  # noqa: E402

SHA = "a" * 40


def report(count):
    alerts = [
        {
            "number": i + 1,
            "dependency": {
                "package": {"ecosystem": "npm", "name": f"fixture-{i}"},
                "manifest_path": "hushh-webapp/package-lock.json",
            },
            "security_vulnerability": {"first_patched_version": {"identifier": "1.2.4"}},
            "security_advisory": {"severity": "high"},
        }
        for i in range(count)
    ]
    return {**producer.evaluate_alerts(alerts, base_ref="dev", version_lookup=lambda *_: "1.2.3"),
            "base_sha": SHA}


class AdvisoryConsumerTests(unittest.TestCase):
    def consume(self, text, code=0):
        result = subprocess.CompletedProcess([], code, text, "stderr" * 2000)
        with patch.object(readiness.subprocess, "run", return_value=result) as run:
            value = readiness._dependency_security_advisories("dev", SHA)
        self.assertEqual(run.call_args.args[0], [
            "python3", str(HERE / "check_dependency_advisories.py"),
            "--base-ref", "dev", "--base-sha", SHA, "--json",
        ])
        return value

    def test_complete_large_report_and_clean_report(self):
        large = report(24)
        payload = json.dumps(large)
        self.assertGreater(len(payload), 4000)
        self.assertEqual(self.consume(payload), large)
        clean = report(0)
        self.assertEqual(self.consume(json.dumps(clean)), clean)

    def test_manual_review_without_a_fix_and_checker_outage_remain_distinct(self):
        manual = report(1)
        row = manual["non_breaking_companion_pr"].pop()
        manual["breaking_project_79_issue"].append(dict(row, first_patched_version=None))
        self.assertEqual(self.consume(json.dumps(manual)), manual)
        outage = {"status": "unavailable", "base_ref": "dev", "reason": "fixture outage",
                  "non_breaking_companion_pr": [], "breaking_project_79_issue": []}
        self.assertEqual(self.consume(json.dumps(outage)), outage)

    def test_malformed_failed_and_stale_reports_cannot_request_actions(self):
        valid = report(1)
        for payload, code in [
            ("", 0), ("[]", 0), (json.dumps(valid)[:-1], 0), (json.dumps(valid), 1),
            (json.dumps(dict(valid, base_sha="b" * 40)), 0),
            (json.dumps(dict(valid, status="clean")), 0),
            (json.dumps(dict(valid, non_breaking_companion_pr=[{}])), 0),
        ]:
            with self.subTest(payload=payload, code=code):
                result = self.consume(payload, code)
                self.assertEqual(result["status"], "unavailable")
                self.assertEqual(result["non_breaking_companion_pr"], [])
                self.assertEqual(result["breaking_project_79_issue"], [])

    def test_ordinary_log_tails_stay_bounded(self):
        result = subprocess.CompletedProcess([], 1, "out" * 3000, "err" * 3000)
        with patch.object(readiness.subprocess, "run", return_value=result):
            check = readiness._run(["ordinary-check"], stream_output=False)
        self.assertEqual(check["stdout_tail"], result.stdout[-4000:])
        self.assertEqual(check["stderr_tail"], result.stderr[-4000:])


if __name__ == "__main__":
    unittest.main()
