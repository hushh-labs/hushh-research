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
