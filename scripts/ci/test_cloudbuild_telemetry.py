# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Offline coordinator and pricing regressions."""

import io
import json
import os
import sys
import tempfile
import unittest
from argparse import Namespace
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ci_compute_backend as cb  # noqa: E402
import cloudbuild_lane_runner as lane_runner  # noqa: E402
import cloudbuild_telemetry as telemetry  # noqa: E402

BUILD = {
    "id": "abc",
    "status": "SUCCESS",
    "createTime": "2026-01-01T00:00:00Z",
    "startTime": "2026-01-01T00:00:30.125Z",
    "finishTime": "2026-01-01T00:02:00.125Z",
    "steps": [
        {
            "id": "lane",
            "pullTiming": {"startTime": "2026-01-01T00:00:31Z", "endTime": "2026-01-01T00:00:35Z"},
        }
    ],
}
POLICY = replace(cb.load_policy(), poll_seconds=0, max_infra_retries=1)


class TelemetryTest(unittest.TestCase):
    def test_worker_pool_snapshot_and_bounded_metric_reads(self):
        opener = Mock(
            side_effect=[
                io.BytesIO(
                    b'{"privatePoolV1Config":{"workerConfig":{"machineType":"n2d-standard-8"}}}'
                ),
                PermissionError(),
                io.BytesIO(b"x" * (256 * 1024 + 1)),
            ]
        )
        api = cb.CloudBuildApi(POLICY.project, POLICY.region, lambda: "test", opener)
        self.assertEqual(api.pool_machine(POLICY.worker_pool), "n2d-standard-8")
        self.assertEqual(
            opener.call_args.args[0].full_url,
            f"https://cloudbuild.googleapis.com/v1/{POLICY.worker_pool}",
        )
        with redirect_stderr(io.StringIO()):
            self.assertIsNone(api.pool_machine(POLICY.worker_pool))
        self.assertIsNone(api.read_object(POLICY.logs_bucket, "results/abc.json"))

    def test_execution_only_and_same_duration_scenarios(self):
        for machine, cpu, usd in (
            ("e2-standard-4", 6, 0.018),
            ("n2d-standard-8", 12, 0.045372),
            ("e2-standard-16", 24, 0.072),
            ("e2-highcpu-16", 24, 0.048),
            ("e2-highcpu-32", 48, 0.096),
        ):
            row = telemetry.attempt(BUILD, "lane", "submit", machine, "us-central1")
            self.assertEqual(row["queue_provision_seconds"], 30.125)
            self.assertEqual(row["execution_seconds"], 90)
            self.assertEqual(row["build_steps"]["lane"]["pull_seconds"], 4)
            self.assertEqual(row["vcpu_minutes"], cpu)
            self.assertEqual(row["estimated_usd"], usd)
            self.assertEqual(
                row["same_duration_usd"],
                {
                    "e2-standard-4": 0.018,
                    "n2d-standard-8": 0.045372,
                    "n2d-standard-4": 0.022686,
                    "e2-standard-8": 0.036,
                    "e2-standard-16": 0.072,
                    "e2-highcpu-16": 0.048,
                    "e2-highcpu-32": 0.096,
                },
            )
        global_row = telemetry.attempt(BUILD, "protocol-check", "submit", "E2_HIGHCPU_8", "global")
        self.assertEqual(global_row["vcpu_minutes"], 12)
        self.assertEqual(global_row["estimated_usd"], 0.0234)

    def test_unobserved_fields_are_unknown(self):
        for build, model in (
            (BUILD, None),
            ({"id": "x"}, "e2-standard-4"),
            (dict(BUILD, finishTime=BUILD["createTime"]), "n2d-standard-8"),
        ):
            row = telemetry.attempt(build, "lane", "submit", model, POLICY.region)
            self.assertIsNone(row["vcpu_minutes"])
            self.assertIsNone(row["estimated_usd"])
        run = cb.LaneRun(
            cb.Lane("lane"),
            {"sha": "abc"},
            "key",
            1,
            attempts=[("submit", BUILD), ("adopt", dict(BUILD, id="old"))],
        )
        for result in (
            None,
            b"invalid",
            b'{"sha":"other"}',
            b'{"sha":"abc","lane":"lane","cache":{"enabled":true,"hits":true,"misses":-1}}',
        ):
            data = telemetry.report([run], POLICY, "e2-standard-4", Mock(return_value=result))
            self.assertEqual(data["submitted_totals"]["vcpu_minutes"], 6)
            self.assertIsNone(data["submitted_totals"]["cache_hits"])
            self.assertIsNone(data["submitted_totals"]["cache_misses"])
            self.assertIsNone(data["attempts"][1]["machine_type"])

    def test_developer_submission_tags_actual_pool_like_github(self):
        facts = cb.Facts("merge_group", "sha", "base", "dev", "", "", POLICY.repository, {})
        args = Namespace(project=None, lane=POLICY.lanes[0], wait=False)
        for machine, tag in (
            ("e2-standard-4", "machine-e2-standard-4"),
            (None, "machine-unresolved"),
        ):
            api = Mock()
            api.pool_machine.return_value = machine
            api.missing_permissions.return_value = []
            api.list_builds.return_value = []
            api.create.return_value = "first"
            workflow = {"jobs": {args.lane: {}}}
            with (
                patch.object(cb, "CloudBuildApi", return_value=api),
                patch.object(cb, "developer_facts", return_value=facts),
                patch.object(cb, "yaml_at", return_value=(b"", workflow)),
                patch.object(cb, "base_cloudbuild_config", return_value=(b"", {"steps": []})),
                patch.object(cb.cloudbuild_spend, "snapshot", return_value={"estimated_usd": 1}),
                redirect_stdout(io.StringIO()),
            ):
                self.assertEqual(cb.cmd_submit(args), 0)
            api.pool_machine.assert_called_once_with(POLICY.worker_pool)
            self.assertIn(tag, api.create.call_args.args[0]["tags"])

    def test_retry_json_summary_and_verdict(self):
        api = Mock()
        api.pool_machine.return_value = "n2d-standard-8"
        api.list_builds.return_value = []
        api.create.side_effect = ["first", "abc"]
        api.get.side_effect = [dict(BUILD, id="first", status="TIMEOUT"), BUILD]
        api.read_object.return_value = json.dumps(
            {
                "lane": "job@1/3",
                "sha": "sha",
                "conclusion": "failure",
                "cache": {"enabled": True, "hits": 1, "misses": 2, "seconds": 3.5},
                "steps": [{"name": "npm ci", "seconds": 9, "outputs": "excluded"}],
            }
        ).encode()
        facts = cb.Facts("merge_group", "sha", "base", "dev", "", "", POLICY.repository, {})
        with tempfile.TemporaryDirectory() as directory:
            summary = Path(directory) / "summary"
            summary.write_text("prior\n")
            artifact = Path(directory) / "report"
            env = {"CI_COMPUTE_TELEMETRY_FILE": str(artifact), "GITHUB_STEP_SUMMARY": str(summary)}
            with (
                patch.dict(os.environ, env, clear=True),
                patch.object(cb, "load_policy", return_value=POLICY),
                patch.object(cb, "tested_workflow", return_value={"jobs": {"job": {}}}),
                patch.object(cb, "facts_from_github", return_value=facts),
                patch.object(cb, "select_lanes", return_value=[cb.Lane("job", "1/3")]),
                patch.object(cb, "CloudBuildApi", return_value=api),
                redirect_stdout(io.StringIO()),
            ):
                self.assertEqual(cb.cmd_run(Namespace(mode="cloudbuild")), 0)
            for call in api.create.call_args_list:
                self.assertIn("machine-n2d-standard-8", call.args[0]["tags"])
            output = json.loads(artifact.read_text())
            self.assertEqual(output["mode"], "cloudbuild")
            self.assertEqual(output["event"], "merge_group")
            self.assertEqual(output["sha"], "sha")
            self.assertEqual(output["base_sha"], "base")
            self.assertIs(output["auth_health"], False)
            self.assertEqual(output["jobs"], {"job": "success"})
            self.assertEqual(output["lanes"], {"job@1/3": "success"})
            self.assertNotIn("excluded", artifact.read_text())
            data = output["telemetry"]
            self.assertEqual(data["shard_count"], 1)
            self.assertEqual(data["submitted_build_count"], 2)
            self.assertEqual(data["submitted_totals"]["cache_hits"], 2)
            self.assertEqual(data["submitted_totals"]["cache_misses"], 4)
            self.assertEqual(data["submitted_totals"]["vcpu_minutes"], 24)
            self.assertEqual(data["submitted_totals"]["estimated_usd"], 0.090744)
            self.assertTrue(summary.read_text().startswith("prior\n### Cloud Build lanes"))
            self.assertIn("2/4 | 0.09074", summary.read_text())

    def test_cmd_run_writes_authoritative_verdict_artifact_even_if_advisory_telemetry_fails(self):
        api = Mock()
        api.pool_machine.return_value = "e2-standard-4"
        api.list_builds.return_value = []
        api.create.return_value = "b-ok"
        api.get.return_value = {"id": "b-ok", "status": "SUCCESS"}
        facts = cb.Facts("pull_request", "s" * 40, "b" * 40, "main", "42", "h" * 40, POLICY.repository, {})
        with tempfile.TemporaryDirectory() as directory:
            artifact = Path(directory) / "report.json"
            env = {"CI_COMPUTE_TELEMETRY_FILE": str(artifact)}
            with (
                patch.dict(os.environ, env, clear=True),
                patch.object(cb, "load_policy", return_value=POLICY),
                patch.object(cb, "tested_workflow", return_value={"jobs": {"job": {}}}),
                patch.object(cb, "facts_from_github", return_value=facts),
                patch.object(cb, "select_lanes", return_value=[cb.Lane("job", "1/3")]),
                patch.object(cb, "CloudBuildApi", return_value=api),
                patch.object(cb.telemetry, "report", side_effect=RuntimeError("gcs transient")),
                redirect_stdout(io.StringIO()),
            ):
                self.assertEqual(cb.cmd_run(Namespace(mode="cloudbuild")), 0)
            output = json.loads(artifact.read_text())
            self.assertEqual(output["mode"], "cloudbuild")
            self.assertEqual(output["event"], "pull_request")
            self.assertEqual(output["base_sha"], "b" * 40)
            self.assertEqual(output["jobs"], {"job": "success"})
            self.assertEqual(output["lanes"], {"job@1/3": "success"})
            self.assertIsNone(output["telemetry"])

    def test_mixed_global_and_regional_attempts_price_each_attempt_independently(self):
        # Attempt 1 submitted on global E2_HIGHCPU_8 ($0.0156/min for 1.5 min = $0.0234, 12 vCPU-min)
        # Attempt 2 submitted on us-central1 e2-standard-16 ($0.048/min for 1.5 min = $0.072, 24 vCPU-min)
        # Total must be $0.0954 and 36 vCPU-min, NOT 2x final attempt ($0.144).
        run_g_to_r = cb.LaneRun(
            cb.Lane("repo-governance"),
            {"sha": "a" * 40},
            "ck-mixed-1",
            10,
            region="us-central1",
            poll_region="us-central1",
            machine="e2-standard-16",
            attempts=[
                ("submit", dict(BUILD, id="g-first", status="TIMEOUT")),
                ("submit", dict(BUILD, id="r-retry", status="SUCCESS")),
            ],
            attempt_targets=[
                ("global", "E2_HIGHCPU_8"),
                ("us-central1", "e2-standard-16"),
            ],
        )
        report_a = telemetry.report([run_g_to_r], POLICY, "e2-standard-16", Mock(return_value=None))
        self.assertEqual(len(report_a["attempts"]), 2)
        self.assertEqual(report_a["attempts"][0]["region"], "global")
        self.assertEqual(report_a["attempts"][0]["machine_type"], "E2_HIGHCPU_8")
        self.assertEqual(report_a["attempts"][0]["vcpu_minutes"], 12)
        self.assertAlmostEqual(report_a["attempts"][0]["estimated_usd"], 0.0234, places=6)
        self.assertEqual(report_a["attempts"][1]["region"], "us-central1")
        self.assertEqual(report_a["attempts"][1]["machine_type"], "e2-standard-16")
        self.assertEqual(report_a["attempts"][1]["vcpu_minutes"], 24)
        self.assertAlmostEqual(report_a["attempts"][1]["estimated_usd"], 0.072, places=6)
        self.assertEqual(report_a["submitted_totals"]["vcpu_minutes"], 36)
        self.assertAlmostEqual(report_a["submitted_totals"]["estimated_usd"], 0.0954, places=6)

        # Reverse direction: us-central1 e2-standard-8 ($0.024/min -> $0.036) then global E2_HIGHCPU_8 ($0.0234)
        run_r_to_g = cb.LaneRun(
            cb.Lane("repo-governance"),
            {"sha": "a" * 40},
            "ck-mixed-2",
            10,
            region="global",
            poll_region="global",
            machine="E2_HIGHCPU_8",
            attempts=[
                ("submit", dict(BUILD, id="r-first", status="TIMEOUT")),
                ("submit", dict(BUILD, id="g-retry", status="SUCCESS")),
            ],
            attempt_targets=[
                ("us-central1", "e2-standard-8"),
                ("global", "E2_HIGHCPU_8"),
            ],
        )
        report_b = telemetry.report([run_r_to_g], POLICY, "e2-standard-8", Mock(return_value=None))
        self.assertEqual(report_b["attempts"][0]["region"], "us-central1")
        self.assertEqual(report_b["attempts"][0]["machine_type"], "e2-standard-8")
        self.assertAlmostEqual(report_b["attempts"][0]["estimated_usd"], 0.036, places=6)
        self.assertEqual(report_b["attempts"][1]["region"], "global")
        self.assertEqual(report_b["attempts"][1]["machine_type"], "E2_HIGHCPU_8")
        self.assertAlmostEqual(report_b["attempts"][1]["estimated_usd"], 0.0234, places=6)
        self.assertEqual(report_b["submitted_totals"]["vcpu_minutes"], 24)
        self.assertAlmostEqual(report_b["submitted_totals"]["estimated_usd"], 0.0594, places=6)

        # End-to-end through start_lanes -> wait_all -> telemetry.report (global TIMEOUT -> regional SUCCESS).
        import time

        config = cb.gha.load_yaml(cb.CLOUDBUILD_CONFIG)
        workflow = cb.gha.load_yaml(cb.WORKFLOW_PATH)
        facts = cb.Facts("pull_request", "a" * 40, "b" * 40, "dev", "42", "c" * 40, POLICY.repository, {})
        runs = cb.prepare(
            [cb.Lane("repo-governance")], facts, workflow, POLICY, "cfg", origin="github", run_id="55", run_attempt="1"
        )
        g_api = Mock()
        g_api.region = "global"
        g_api.ongoing.side_effect = [0, 10]  # Free on attempt 1, full on retry -> regional.
        g_api.list_builds.return_value = []
        g_api.create.return_value = "g-e2e-1"
        g_api.get.return_value = dict(BUILD, id="g-e2e-1", status="TIMEOUT")
        g_api.for_region.side_effect = lambda r: g_api if r == "global" else None

        r_api = Mock()
        r_api.region = "us-central1"
        r_api.pool_machine.return_value = "e2-standard-16"
        r_api.list_builds.return_value = []
        r_api.create.return_value = "r-e2e-2"
        r_api.get.return_value = dict(BUILD, id="r-e2e-2", status="SUCCESS")
        r_api.for_region.side_effect = lambda r: g_api if r == "global" else r_api

        machine = cb.start_lanes(runs, r_api, POLICY, config)
        cb.wait_all(runs, r_api, POLICY, config, deadline=time.time() + 60, sleep=lambda _: None)
        self.assertEqual(
            runs[0].attempt_targets,
            [("global", "E2_HIGHCPU_8"), ("us-central1", "e2-standard-16")],
        )
        e2e_report = telemetry.report(runs, POLICY, machine, Mock(return_value=None))
        self.assertEqual(e2e_report["submitted_build_count"], 2)
        self.assertEqual(e2e_report["attempts"][0]["region"], "global")
        self.assertEqual(e2e_report["attempts"][0]["machine_type"], "E2_HIGHCPU_8")
        self.assertAlmostEqual(e2e_report["attempts"][0]["estimated_usd"], 0.0234, places=6)
        self.assertEqual(e2e_report["attempts"][1]["region"], "us-central1")
        self.assertEqual(e2e_report["attempts"][1]["machine_type"], "e2-standard-16")
        self.assertAlmostEqual(e2e_report["attempts"][1]["estimated_usd"], 0.072, places=6)
        self.assertEqual(e2e_report["submitted_totals"]["vcpu_minutes"], 36)
        self.assertAlmostEqual(e2e_report["submitted_totals"]["estimated_usd"], 0.0954, places=6)

    def test_cgroup_v1_and_v2_peak_and_rss_memory_telemetry_all_lanes(self):
        # Reason: guards cgroup v1/v2 peak and end-of-lane RSS telemetry across all lanes without mutating cgroup v1 limits.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # 1. Cgroup v2: memory.peak + memory.stat (anon) -> MiB rounded to 1 decimal.
            cg_v2 = root / "v2"
            cg_v2.mkdir()
            (cg_v2 / "memory.peak").write_text(str(int(1536.5 * 1024 * 1024)) + "\n")
            (cg_v2 / "memory.stat").write_text(
                f"file {700 * 1024 * 1024}\nanon {512 * 1024 * 1024}\nkernel 4096\n"
            )
            self.assertEqual(
                lane_runner.read_cgroup_memory_metrics(cg_v2),
                {
                    "peak_memory_mib": 1536.5,
                    "rss_memory_mib": 512.0,
                    "cgroup_version": "v2",
                },
            )

            # 2. Cgroup v1 fallback (COS host with no memory.peak): max_usage_in_bytes + total_rss.
            cg_v1 = root / "v1"
            (cg_v1 / "memory").mkdir(parents=True)
            (cg_v1 / "memory" / "memory.max_usage_in_bytes").write_text(
                str(2048 * 1024 * 1024) + "\n"
            )
            (cg_v1 / "memory" / "memory.stat").write_text(
                f"cache {900 * 1024 * 1024}\nrss {400 * 1024 * 1024}\n"
                f"total_rss {int(640.5 * 1024 * 1024)}\n"
            )
            self.assertEqual(
                lane_runner.read_cgroup_memory_metrics(cg_v1),
                {
                    "peak_memory_mib": 2048.0,
                    "rss_memory_mib": 640.5,
                    "cgroup_version": "v1",
                },
            )

            # 3. Missing, corrupt, negative, and kernel unlimited sentinel (>= 2**60) fail closed.
            cg_empty = root / "empty"
            cg_empty.mkdir()
            self.assertEqual(
                lane_runner.read_cgroup_memory_metrics(cg_empty),
                {"peak_memory_mib": None, "rss_memory_mib": None, "cgroup_version": None},
            )
            for idx, bad_raw in enumerate(
                ("not-a-number", "-123", "max", str(1 << 60), "9223372036854771712")
            ):
                cg_bad = root / f"bad-{idx}"
                (cg_bad / "memory").mkdir(parents=True)
                (cg_bad / "memory" / "memory.max_usage_in_bytes").write_text(bad_raw)
                (cg_bad / "memory" / "memory.stat").write_text(f"total_rss {bad_raw}\n")
                self.assertEqual(
                    lane_runner.read_cgroup_memory_metrics(cg_bad),
                    {"peak_memory_mib": None, "rss_memory_mib": None, "cgroup_version": None},
                )

            # 4. bound_protocol_memory on cgroup v1 observes only (ZERO docker update even if uncapped).
            cg_v1_uncapped = root / "v1-uncapped"
            (cg_v1_uncapped / "memory").mkdir(parents=True)
            (cg_v1_uncapped / "memory" / "memory.limit_in_bytes").write_text(
                "9223372036854771712\n"
            )
            (cg_v1_uncapped / "memory" / "memory.usage_in_bytes").write_text(
                str(512 * 1024 * 1024) + "\n"
            )
            buf = io.StringIO()
            with (
                patch.object(lane_runner, "CGROUP_ROOT", cg_v1_uncapped),
                patch.object(lane_runner, "docker") as docker_mock,
                redirect_stdout(buf),
            ):
                lane_runner.bound_protocol_memory()
            docker_mock.assert_not_called()
            self.assertNotIn("no cgroup v2 memory controller", buf.getvalue())
            self.assertIn("cgroup v1", buf.getvalue())
            self.assertIn("512.0 MiB", buf.getvalue())
            self.assertIn("leaving uncapped", buf.getvalue())

            # 5. cmd_run emits peak_memory_mib, rss_memory_mib, and cgroup_version for ANY lane.
            result_path = root / "lane-result.json"
            facts = {"job": "web-core-check", "shard": "", "sha": "a" * 40, "event": "pull_request"}
            fake_runner = Mock()
            fake_runner.run.return_value = "success"
            fake_runner.job_env = {}
            fake_runner.records = [{"name": "build", "seconds": 12.0}]
            fake_runner.cache = Mock(
                stats={"enabled": True, "hits": 1, "misses": 0, "seconds": 1.2}
            )
            with (
                patch.object(lane_runner, "facts_from", return_value=facts),
                patch.object(lane_runner, "load_job", return_value=({}, {})),
                patch.object(lane_runner, "_policy", return_value={}),
                patch.object(lane_runner, "JobRunner", return_value=fake_runner),
                patch.object(lane_runner, "CGROUP_ROOT", cg_v1),
                redirect_stdout(io.StringIO()),
            ):
                rc = lane_runner.cmd_run(Namespace(result=str(result_path)))
            self.assertEqual(rc, 0)
            written = json.loads(result_path.read_text(encoding="utf-8"))
            self.assertEqual(written["peak_memory_mib"], 2048.0)
            self.assertEqual(written["rss_memory_mib"], 640.5)
            self.assertEqual(written["cgroup_version"], "v1")

            # 6. Telemetry worker_metrics + report + summary propagate peak & RSS and label cache/services.
            raw_ok = json.dumps(
                {
                    "lane": "web-core-check",
                    "sha": "a" * 40,
                    "peak_memory_mib": 2048.0,
                    "rss_memory_mib": 640.5,
                    "cgroup_version": "v1",
                }
            ).encode()
            parsed = telemetry.worker_metrics(raw_ok, "web-core-check", "a" * 40)
            self.assertEqual(parsed["peak_memory_mib"], 2048.0)
            self.assertEqual(parsed["rss_memory_mib"], 640.5)
            self.assertEqual(parsed["cgroup_version"], "v1")
            for bad_mem in (True, -1, "2048", 10**9, None):
                raw_bad = json.dumps(
                    {
                        "lane": "web-core-check",
                        "sha": "a" * 40,
                        "peak_memory_mib": bad_mem,
                        "rss_memory_mib": bad_mem,
                        "cgroup_version": "v99",
                    }
                ).encode()
                cleaned = telemetry.worker_metrics(raw_bad, "web-core-check", "a" * 40)
                self.assertNotIn("peak_memory_mib", cleaned)
                self.assertNotIn("rss_memory_mib", cleaned)
                self.assertNotIn("cgroup_version", cleaned)
            self.assertIsNone(telemetry.megabytes(float("nan")))
            self.assertIsNone(telemetry.megabytes(float("inf")))

            run = cb.LaneRun(
                cb.Lane("web-core-check"),
                {"sha": "a" * 40},
                "k-mem",
                1,
                attempts=[("submit", BUILD)],
            )
            rep = telemetry.report([run], POLICY, "e2-standard-8", Mock(return_value=raw_ok))
            self.assertEqual(rep["attempts"][0]["peak_memory_mib"], 2048.0)
            self.assertEqual(rep["attempts"][0]["rss_memory_mib"], 640.5)
            self.assertEqual(rep["attempts"][0]["cgroup_version"], "v1")
            self.assertEqual(rep["submitted_totals"]["peak_memory_mib"], 2048.0)
            self.assertEqual(rep["submitted_totals"]["rss_memory_mib"], 640.5)
            md = telemetry.summary(rep)
            self.assertIn("| Peak MiB | RSS at end MiB |", md)
            self.assertIn("2048.0", md)
            self.assertIn("640.5", md)
            self.assertIn("Peak MiB includes file cache.", md)
            self.assertIn(
                "RSS at end MiB is sampled after lane commands exit and is not a peak.", md
            )
            self.assertIn("Sibling service containers", md)
            self.assertNotIn("size lanes with", md)


if __name__ == "__main__":
    unittest.main()
