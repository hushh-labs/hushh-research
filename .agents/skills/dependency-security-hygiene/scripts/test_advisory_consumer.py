"""Verify the isolated pre-PR consumer with the real advisory report shape."""

import io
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
        self.assertEqual(run.call_args.kwargs["timeout"], producer.CHECK_BUDGET_SECONDS + 5)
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

    def test_timeout_is_visible_without_changing_focused_exit_status(self):
        context = dict(base_ref="dev", base=SHA, head="b" * 40, branch="topic",
                       lane_warning=None, number=None, url=None, files=[], lanes={"backend": False})
        timeout = subprocess.TimeoutExpired(
            ["python3"], readiness.ADVISORY_TIMEOUT_SECONDS,
            output=json.dumps(report(1)), stderr="private diagnostic",
        )
        for ok in (True, False):
            for mode in ("--text", "--json"):
                with (
                    self.subTest(ok=ok, mode=mode),
                    patch.object(sys, "argv", ["pre-pr", "--base-ref", "dev", mode]),
                    patch.object(sys, "stdout", new_callable=io.StringIO) as stdout,
                    patch.object(readiness.tempfile, "TemporaryDirectory") as temp,
                    patch.object(readiness, "_context", return_value=context),
                    patch.object(readiness, "_focused", return_value=({"unit": {"ok": ok}}, [])),
                    patch.object(readiness.subprocess, "run", side_effect=timeout) as run,
                ):
                    temp.return_value.__enter__.return_value = "/synthetic"
                    self.assertEqual(readiness.main(), 0 if ok else 1)
                    self.assertEqual(run.call_count, 1)
                    self.assertEqual(run.call_args.kwargs["timeout"], producer.CHECK_BUDGET_SECONDS + 5)
                    text = stdout.getvalue()
                    self.assertIn("timed out after 35s", text)
                    self.assertNotIn("private diagnostic", text)
                    self.assertNotIn("fixture-0", text)
                    if mode == "--json":
                        advisory = json.loads(text)["dependency_security"]
                        self.assertEqual(advisory["status"], "unavailable")
                        self.assertEqual(advisory["non_breaking_companion_pr"], [])
                        self.assertEqual(advisory["breaking_project_79_issue"], [])
                    else:
                        self.assertIn("advisories unavailable (nonblocking)", text)

    def test_detector_and_missing_report_reasons_are_visible_in_text(self):
        payload = dict(workflow_id="pre-pr", status="passing", branch="topic",
                       mirrors_workflows=[], commands=[])
        for raw, reason in [
            (json.dumps(dict(status="unavailable", base_ref="dev", reason="30s budget expired")),
             "30s budget expired"),
            ("", "No verified report was returned."),
        ]:
            advisory = self.consume(raw)
            self.assertIn(reason, readiness._render_text(dict(payload, dependency_security=advisory)))

    def test_other_capture_commands_keep_their_existing_timeout_behavior(self):
        result = subprocess.CompletedProcess([], 0, "ordinary output", "")
        with patch.object(readiness.subprocess, "run", return_value=result) as run:
            self.assertEqual(readiness._capture(["ordinary-check"]), "ordinary output")
        self.assertIsNone(run.call_args.kwargs.get("timeout"))

    def test_ordinary_log_tails_stay_bounded(self):
        result = subprocess.CompletedProcess([], 1, "out" * 3000, "err" * 3000)
        with patch.object(readiness.subprocess, "run", return_value=result):
            check = readiness._run(["ordinary-check"], stream_output=False)
        self.assertEqual(check["stdout_tail"], result.stdout[-4000:])
        self.assertEqual(check["stderr_tail"], result.stderr[-4000:])


if __name__ == "__main__":
    unittest.main()
