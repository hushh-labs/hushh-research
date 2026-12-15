# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Offline checks for rolling GitHub run observations."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs

import watch_ci_window as watch


NOW = 1765000000


def run(identity, attempt=1, outcome=None, **fields):
    return dict(dict(id=identity, run_attempt=attempt, event="pull_request",
                     head_sha="a"*40, path=".github/workflows/ci.yml",
                     created_at=watch.utc(NOW-180), run_started_at=watch.utc(NOW-150),
                     updated_at=watch.utc(NOW-50), status="completed" if outcome else "in_progress",
                     conclusion=outcome), **fields)


def page(*runs):
    return {"total_count": len(runs), "workflow_runs": runs}


class WindowTest(unittest.TestCase):
    def test_paginate_and_split(self):
        def get(query):
            filters = parse_qs(query[1:])
            start, end = map(watch.epoch, filters["created"][0].split(".."))
            offset = (int(filters["page"][0])-1)*100
            items = range(start, end+1)
            return dict(total_count=len(items), workflow_runs=[{"id": n} for n in items[offset:offset+100]])

        self.assertEqual([r["id"] for r in watch.inventory(get, 1, 1301)], list(range(1, 1302)))
        with self.assertRaises(ValueError):
            list(watch.inventory(lambda _: {"total_count": 1001}, NOW, NOW))
        with self.assertRaises(ValueError):
            list(watch.inventory(lambda _: {"total_count": 2, "workflow_runs": [{"id": 1}]}, NOW, NOW))

    def test_superseded_runs_and_attempts(self):
        state, _ = watch.observe(lambda _: page(run(1), run(2)), {}, NOW)

        def get(path):
            if "/jobs?" in path:
                return {"jobs": [], "total_count": 0}
            if path.startswith("?"):
                return page(run(2, 3, "success"), run(3))
            return {"/1": run(1, 1, "cancelled"), "/2/attempts/1": run(2, 1, "failure"),
                    "/2/attempts/2": run(2, 2, "success")}[path]

        state, alerts = watch.observe(get, state, NOW+40)
        self.assertEqual(set(state["runs"]), {"1:1", "2:1", "2:2", "2:3", "3:1"})
        self.assertEqual(state["runs"]["1:1"]["conclusion"], "cancelled")
        self.assertEqual(alerts, ["failure pr 2:1"])

    def test_window_metrics_sleep_and_stall(self):
        runs = [run(1), run(2, 1, "success", event="merge_group"),
                run(3, 1, "success", event="push", path=".github/workflows/deploy-uat.yml")]
        state, _ = watch.observe(lambda _: page(*runs), {}, NOW)
        self.assertEqual(state["summary"]["queue"]["median_workflow_wait_s"], 30)
        self.assertEqual(state["summary"]["uat"]["median_elapsed_s"], 100)
        self.assertEqual(state["summary"]["pr"]["active"], 1)
        later = NOW+watch.SUMMARY

        def get(path):
            if "/jobs?" in path:
                return {"jobs": [], "total_count": 0}
            self.assertIn(watch.utc(later-watch.DAY), parse_qs(path[1:])["created"][0])
            return page(*runs)

        state, alerts = watch.observe(get, state, later)
        self.assertEqual(alerts, ["no workflow update in 15m pr 1:1"])
        state, alerts = watch.observe(lambda path: page() if path.startswith("?") else run(1),
                                      state, later+watch.DAY)
        self.assertEqual(alerts, [])
        self.assertEqual(set(state["runs"]), {"1:1"})

    def test_read_only_failure_keeps_checkpoint_and_redacts_transport(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "state.json"
            argv = ["watch", "--repo", "org/project", "--state", str(path), "--once"]
            with patch("sys.argv", argv), patch.object(watch.logging, "basicConfig"), \
                 patch.object(watch, "RotatingFileHandler"), patch.object(watch, "api") as api, \
                 self.assertLogs(level="INFO") as logs:
                api.return_value = page(run(1, 1, "failure"))
                self.assertEqual(watch.main(), 0)
                self.assertTrue(api.call_args.args[0].startswith("repos/org/project/actions/runs?"))
                self.assertEqual(api.call_args.kwargs, {})
                saved = path.read_bytes()
                api.side_effect = ValueError("secret transport details")
                self.assertEqual(watch.main(), 1)
                self.assertEqual(path.read_bytes(), saved)
            self.assertNotIn("secret transport details", str(logs.output))
            self.assertIn("failure pr 1:1", str(logs.output))

    def test_comment_scans_do_not_skew_pr_duration(self):
        scan = run(4, path=".github/workflows/comment-secret-guard.yml")
        qualification = run(5, event="workflow_dispatch", head_branch="uat")
        self.assertEqual(watch.compact(scan)["lane"], "other")
        self.assertEqual(watch.compact(qualification)["lane"], "uat")

    def test_long_test_progress_queue_and_terminal_cache(self):
        calls = []
        current = run(9, path=".github/workflows/release-ios-appstore.yml", event="workflow_dispatch",
                      created_at=watch.utc(NOW-1800), updated_at=watch.utc(NOW-1700),
                      run_started_at=watch.utc(NOW-1800))
        job = dict(id=11, runner_id=4, created_at=watch.utc(NOW-1600), started_at=watch.utc(NOW-400),
                   status="in_progress", steps=[{"status": "in_progress"}])
        queued = dict(id=12, status="queued", created_at=watch.utc(NOW-890), runner_id=None)

        def get(path):
            if path.startswith("?"):
                return page(current)
            calls.append(path)
            return {"total_count": 103, "jobs": [job, queued]}

        state, alerts = watch.observe(get, {}, NOW)
        self.assertFalse(alerts)
        active = state["summary"]["jobs"]["release"]["active"]
        self.assertTrue(active["partial"])
        self.assertEqual((active["jobs_seen"], active["jobs_reported"]), (2, 103))
        self.assertEqual((active["wait_n"], active["median_wait_s"]), (1, 1200))
        self.assertEqual(active["max_queue_age_s"], 890)
        self.assertTrue(state["runs"]["9:1"]["workflow_quiet"])
        state, alerts = watch.observe(get, state, NOW + watch.POLL)
        self.assertFalse(alerts)
        self.assertEqual(calls, ["/9/attempts/1/jobs?per_page=100"])
        job["steps"][0]["status"] = "completed"
        state, alerts = watch.observe(get, state, NOW + watch.JOB_REFRESH)
        self.assertEqual(alerts, ["job queued at least 15m release 9:1"])
        self.assertEqual(state["jobs"]["9:1"]["last_change"], NOW + watch.JOB_REFRESH)
        current.update(status="completed", conclusion="success", updated_at=watch.utc(NOW+150))
        job["status"] = queued["status"] = "completed"
        state, alerts = watch.observe(get, state, NOW+160)
        state, alerts = watch.observe(get, state, NOW+watch.SUMMARY*2)
        self.assertEqual(len(calls), 3)
        finished = state["summary"]["jobs"]["release"]["delayed_terminal"]
        self.assertEqual((finished["sampled_attempts"], finished["max_wait_s"]), (1, 1200))
        self.assertEqual(state["summary"]["release"]["median_workflow_wait_s"], 0)

    def test_bounded_selection_unavailable_sample_and_expiry(self):
        calls = []
        active = [run(i) for i in range(1, 7)]
        finished = [run(i, outcome="success", created_at=watch.utc(NOW-2000)) for i in range(10, 50)]

        def get(path):
            if path.startswith("?"):
                return page(*active, *finished, run(90, path=".github/workflows/comment-secret-guard.yml"))
            calls.append(path)
            if path.startswith("/1/"):
                raise ValueError("provider error")
            return {"total_count": 0, "jobs": []}

        state, _ = watch.observe(get, {}, NOW)
        self.assertEqual(len(calls), 3)
        stats = state["summary"]["jobs"]["pr"]
        self.assertEqual(stats["active"]["eligible_attempts"], 6)
        self.assertEqual(stats["active"]["sampled_attempts"], 1)
        self.assertEqual(stats["delayed_terminal"]["eligible_attempts"], 40)
        self.assertEqual(stats["delayed_terminal"]["sampled_attempts"], 1)
        for i in range(1, 20):
            state, _ = watch.observe(get, state, NOW+i*watch.POLL)
        self.assertEqual(len(state["jobs"]), 6 + watch.TERMINAL_PER_LANE)
        self.assertFalse(any(path.startswith("/90/") for path in calls))
        self.assertEqual(set(state["jobs"]) & {f"{i}:1" for i in range(1, 7)}, {f"{i}:1" for i in range(1, 7)})

    def test_reruns_do_not_inherit_previous_attempt_jobs(self):
        first = run(7, 1, "failure", created_at=watch.utc(NOW-2000))
        calls = []
        def get(path):
            if path.startswith("?"):
                return page(run(7, 2, created_at=first["created_at"]))
            if path == "/7/attempts/1":
                return first
            calls.append(path)
            return {"total_count": 1, "jobs": [
                dict(id=1, runner_id=1, status="completed", created_at=watch.utc(NOW-300),
                     started_at=watch.utc(NOW-100 if "/1/jobs" in path else NOW-290))
            ]}

        state, _ = watch.observe(get, {}, NOW)
        self.assertEqual(len(calls), 2)
        self.assertEqual(state["jobs"]["7:1"]["waits"], [200])
        self.assertEqual(state["jobs"]["7:2"]["waits"], [10])
        self.assertFalse(state["summary"]["jobs"]["pr"]["active"]["partial"])
        state, _ = watch.observe(get, state, NOW+watch.POLL)
        self.assertEqual(len(calls), 2)

    def test_early_failure_survives_missing_sample_and_is_scoped_to_attempt(self):
        current = run(7)
        jobs = [dict(id=40, status="in_progress"), dict(id=41, status="in_progress")]
        jobs.extend(dict(id=i, status="completed", conclusion=c)
                    for i, c in enumerate(("success", "skipped", "cancelled", "neutral"), 42))
        unavailable = False

        def get(path):
            if path.startswith("?"):
                return page(current)
            if path == "/7/attempts/1":
                return run(7, 1, "failure")
            if unavailable:
                raise OSError("temporary failure")
            return {"total_count": len(jobs), "jobs": jobs}

        state, alerts = watch.observe(get, {}, NOW)
        self.assertEqual(alerts, [])
        jobs[0].update(status="completed", conclusion="failure")
        state, alerts = watch.observe(get, state, NOW + watch.POLL)
        self.assertEqual(alerts, [])  # Existing sampling cadence.
        state, alerts = watch.observe(get, state, NOW + watch.JOB_REFRESH)
        self.assertEqual(alerts, ["job failure pr 7:1 job=40"])
        self.assertEqual(state["jobs"]["7:1"]["running"], [[41, 0]])
        self.assertEqual(state["runs"]["7:1"]["failed_jobs"], {"40": "failure"})
        unavailable = True
        state, alerts = watch.observe(get, json.loads(json.dumps(state)), NOW + 2 * watch.JOB_REFRESH)
        self.assertEqual(alerts, [])
        unavailable = False
        jobs.append(dict(id=46, status="completed", conclusion="timed_out"))
        state, alerts = watch.observe(get, state, NOW + 3 * watch.JOB_REFRESH)
        self.assertEqual(alerts, ["job timed_out pr 7:1 job=46"])
        current.update(run_attempt=2)
        jobs.pop()
        state, alerts = watch.observe(get, state, NOW + 4 * watch.JOB_REFRESH)
        self.assertEqual(alerts, ["failure pr 7:1", "job failure pr 7:2 job=40"])
        self.assertEqual(state["runs"]["7:1"]["failed_jobs"], {"40": "failure", "46": "timed_out"})
        self.assertEqual(state["runs"]["7:2"]["failed_jobs"], {"40": "failure"})

    def test_terminal_job_sample_does_not_duplicate_workflow_failure(self):
        def get(path):
            if path.startswith("?"):
                return page(run(8, outcome="failure", created_at=watch.utc(NOW - 1800)))
            return {"total_count": 1, "jobs": [dict(id=55, status="completed", conclusion="failure")]}

        state, alerts = watch.observe(get, {}, NOW)
        self.assertEqual(alerts, ["failure pr 8:1"])
        self.assertEqual(state["runs"]["8:1"]["failed_jobs"], {"55": "failure"})

    def test_checkpoint_is_atomic(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "state.json"
            watch.checkpoint(path, {"original": True})
            with patch.object(watch.os, "replace", side_effect=OSError), self.assertRaises(OSError):
                watch.checkpoint(path, {"original": False})
            self.assertEqual(json.loads(path.read_text()), {"original": True})
            self.assertEqual(list(path.parent.iterdir()), [path])


if __name__ == "__main__":
    unittest.main()
