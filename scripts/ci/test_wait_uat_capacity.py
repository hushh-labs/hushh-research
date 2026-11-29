#!/usr/bin/env python3
"""Focused tests for bounded, fail-closed UAT capacity admission."""

from __future__ import annotations

import importlib.util
import contextlib
import io
import json
import itertools
import pathlib
import subprocess
import sys
import types
import unittest
from unittest.mock import patch


ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/ci/wait-uat-capacity.py"
SPEC = importlib.util.spec_from_file_location("wait_uat_capacity", SCRIPT)
assert SPEC is not None and SPEC.loader is not None
wait = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = wait
SPEC.loader.exec_module(wait)


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


class ApplicationAuthorityTests(unittest.TestCase):
    def test_isolated_capacity_requires_pinned_main_qualification_and_approval(self):
        candidate, base, authority, head = ("a" * 40, "b" * 40, "c" * 40, "d" * 40)
        approval = f"{base}:{base}:8821={head}"
        environment = {
            "GITHUB_REF_NAME": "main",
            "UAT_SOURCE_BRANCH": "uat-isolated",
            "RELEASE_TOOLING_SHA": authority,
            "CI_RUN_ID": "42",
            "CI_ATTEMPT": "2",
            "CI_BASE_SHA": base,
            "APPROVED_SCOPE": approval,
            "RELEASE_APPLICATION_SHA": candidate,
        }
        for code in (0, 1):
            with (
                self.subTest(code=code),
                patch.dict(wait.os.environ, environment),
                patch("deployment_security.verify_forwarded_authorization"),
                patch.object(wait, "command", side_effect=[
                    subprocess.CompletedProcess([], code, "", "qualification refused" if code else ""),
                ]) as run,
            ):
                if code:
                    with self.assertRaisesRegex(wait.AdmissionError, "qualification refused"):
                        wait.verify_request(candidate)
                else:
                    wait.verify_request(candidate)
                self.assertEqual(run.call_args.args[0], [
                    sys.executable, str(ROOT / "scripts/ci/uat_release_prerequisites.py"),
                    "validate-deployment", "--source-branch", "uat-isolated", "--sha", candidate,
                    "--authority-sha", authority, "--ci-run-id", "42", "--ci-attempt", "2",
                    "--base-sha", base, "--approved-scope", approval,
                ])

    def test_application_authority_requires_protected_uat_history(self):
        for history in ("main", "uat", "unplaced"):
            with self.subTest(history=history):
                target = "a" * 40
                calls = []

                def run(arguments, *, env=None):
                    calls.append((arguments, env))
                    output = ""
                    if arguments[:2] == ["git", "merge-base"]:
                        output = target if arguments[-1] == f"origin/{history}" else "b" * 40
                    return subprocess.CompletedProcess(arguments, 0, output, "")

                with patch.dict(wait.os.environ, {"GITHUB_REF_NAME": "main", "GITHUB_ACTOR": "operator", "RELEASE_APPLICATION_SHA": target}), patch("deployment_security.verify_forwarded_authorization") as authorize, patch.object(wait, "command", side_effect=run):
                    if history == "uat":
                        wait.verify_request(target)
                        authority = calls[-1][1]
                        self.assertEqual(authority["REQUIRED_BRANCH"], "uat")
                        self.assertEqual(authority["REQUIRE_CI_SUCCESS"], "1")
                        self.assertEqual(authority["REQUIRED_CHECK_NAME"],
                            "CI Status Gate,Queue Validation,Branch Validation Gate")
                    else:
                        with self.assertRaisesRegex(wait.AdmissionError, "source history"):
                            wait.verify_request(target)
                        self.assertFalse(any(item[1] for item in calls))
                    authorize.assert_called_once()
                    self.assertFalse(any("assert-governed-actor.py" in " ".join(item[0]) for item in calls))

    def test_read_only_admission_refuses_missing_or_invalid_forwarded_authority(self):
        target = "a" * 40
        for raw, application in (("", target), ("not json", target), ("{}", target), ("{}", "b" * 40)):
            with (
                self.subTest(raw=raw, application=application),
                patch.dict(wait.os.environ, {
                    "GITHUB_REF_NAME": "main", "GITHUB_ACTIONS": "true",
                    "GITHUB_REPOSITORY": "hushh-labs/hushh-research",
                    "RELEASE_AUTHORIZATION": raw, "RELEASE_APPLICATION_SHA": application,
                }),
                patch.object(wait, "command") as command,
            ):
                with self.assertRaisesRegex(wait.AdmissionError, "current-attempt release authorization"):
                    wait.verify_request(target)
                command.assert_not_called()


class CapacityAdmissionTests(unittest.TestCase):
    def test_default_wait_defers_in_five_minutes_without_dispatching_cleanup(self):
        clock = FakeClock()
        blocked = {
            "admitted": False,
            "projected_connections": 844,
            "admission_limit": 800,
        }
        with (
            patch.object(wait, "verify_request"),
            patch.object(wait, "capacity_report", return_value=blocked),
            patch.object(wait.time, "monotonic", side_effect=clock.monotonic),
            patch.object(wait.time, "sleep", side_effect=clock.sleep),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            with self.assertRaises(wait.CapacityDeferred):
                wait.wait_for_capacity("a" * 40, "auto", "one-chat")
        self.assertEqual(wait.MAX_WAIT_SECONDS, 300)
        self.assertEqual(clock.now, 300)
        self.assertTrue(all(delay <= 60 for delay in clock.sleeps))

    def test_candidates_follow_full_scope_and_one_chat_inheritance(self) -> None:
        backend = types.SimpleNamespace(scope="backend", deploy_backend=True, deploy_frontend=False)
        frontend = types.SimpleNamespace(scope="frontend", deploy_backend=False, deploy_frontend=True)
        self.assertEqual(
            wait.capacity_args("full", backend)[-4:],
            ["--candidate-service", "consent-protocol",
             "--candidate-service", "consent-protocol-drive-worker"],
        )
        self.assertEqual(wait.capacity_args("full", frontend)[-1], "--frontend-only")
        target = "a" * 40
        bound = wait.capacity_args("full", backend, target)
        self.assertEqual(bound[bound.index("--target-sha") + 1], target)
        self.assertNotIn("--target-sha", wait.capacity_args("full", frontend, target))
        self.assertEqual(
            wait.capacity_args("one-chat", None)[-2:],
            ["--inherit-candidate-service", "consent-protocol"],
        )

    def test_configured_v1_and_preserved_lanes_share_the_release_capacity_roster(self):
        backend = types.SimpleNamespace(deploy_backend=True, deploy_frontend=False)
        frontend = types.SimpleNamespace(deploy_backend=False, deploy_frontend=True)
        cases = [("", "false", "false", False, True),
                 ("true", "false", "false", True, True),
                 ("false", "false", "false", True, True),
                 ("", "true", "false", True, True),
                 ("false", "false", "true", True, False)]
        for drain, groups, preserve, v1, private in cases:
            with self.subTest(drain=drain, groups=groups, preserve=preserve), patch.dict(
                wait.os.environ, {"DRIVE_V1_WORK_DRAIN_UAT_ENABLED": drain,
                                  "DRIVE_FOUR_GROUP_INDEX_UAT_ENABLED": groups,
                                  "PRESERVE_PAUSED_DRIVE_WORKER": preserve},
            ):
                args = wait.capacity_args("full", backend)
                self.assertEqual("consent-protocol-drive-v1-worker" in args, v1)
                self.assertEqual("consent-protocol-drive-worker" in args, private)
                self.assertEqual(wait.capacity_args("full", frontend)[-1], "--frontend-only")
        with patch.dict(wait.os.environ, {"DRIVE_WORKERS_RETIRED": "true",
                                          "DRIVE_V1_WORK_DRAIN_UAT_ENABLED": "true",
                                          "DRIVE_FOUR_GROUP_INDEX_UAT_ENABLED": "true",
                                          "PRESERVE_PAUSED_DRIVE_WORKER": "false"}):
            retired_args = wait.capacity_args("full", backend)
            self.assertIn("consent-protocol", retired_args)
            self.assertNotIn("consent-protocol-drive-worker", retired_args)
            self.assertNotIn("consent-protocol-drive-v1-worker", retired_args)
        with patch.dict(wait.os.environ, {"DRIVE_V1_WORK_DRAIN_UAT_ENABLED": "invalid"}):
            with self.assertRaisesRegex(wait.AdmissionError, "V1 processing mode"):
                wait.capacity_args("full", backend)

    def test_over_budget_report_is_distinct_from_query_failure(self) -> None:
        blocked = {"environment": "uat", "project": "hushh-pda-uat",
                   "phase": "pre-deploy", "admitted": False,
                   "projected_connections": 844, "admission_limit": 800}
        with patch.object(wait, "command", return_value=subprocess.CompletedProcess(
            [], 0, json.dumps(blocked), ""
        )):
            self.assertFalse(wait.capacity_report("one-chat", None)["admitted"])
        with patch.object(wait, "command", return_value=subprocess.CompletedProcess(
            [], 2, "", "job inventory drift: unprofiled overlay job"
        )):
            with self.assertRaisesRegex(wait.AdmissionError, "inventory/authentication"):
                wait.capacity_report("one-chat", None)
        with patch.object(wait, "command", return_value=subprocess.CompletedProcess(
            [], 0, "ADMIT", ""
        )):
            with self.assertRaisesRegex(wait.AdmissionError, "not JSON"):
                wait.capacity_report("one-chat", None)

    def test_capacity_report_rejects_inconsistent_admission(self) -> None:
        inconsistent = {"environment": "uat", "project": "hushh-pda-uat",
                        "phase": "pre-deploy", "admitted": True,
                        "projected_connections": 844, "admission_limit": 800}
        with patch.object(wait, "command", return_value=subprocess.CompletedProcess(
            [], 0, json.dumps(inconsistent), ""
        )):
            with self.assertRaisesRegex(wait.AdmissionError, "invalid admission shape"):
                wait.capacity_report("one-chat", None)

    def test_frontend_only_report_requires_incremental_sql_proof(self) -> None:
        frontend = types.SimpleNamespace(scope="frontend", deploy_backend=False, deploy_frontend=True)
        report = {
            "environment": "uat", "project": "hushh-pda-uat", "phase": "pre-deploy",
            "admitted": True, "projected_connections": 0, "admission_limit": 800,
            "admission_mode": "frontend-only-incremental", "incremental_connections": 0,
            "verified_frontend_revisions": ["hushh-webapp-00001-abc"],
        }
        with patch.object(wait, "command", return_value=subprocess.CompletedProcess(
            [], 0, json.dumps(report), ""
        )):
            self.assertTrue(wait.capacity_report("full", frontend)["admitted"])
            with self.assertRaisesRegex(wait.AdmissionError, "frontend-only"):
                wait.capacity_report("one-chat", None)
        for defect in (
            {"admission_mode": None},
            {"incremental_connections": False},
            {"incremental_connections": 1},
            {"verified_frontend_revisions": []},
        ):
            with self.subTest(defect=defect), patch.object(
                wait, "command", return_value=subprocess.CompletedProcess(
                    [], 0, json.dumps({**report, **defect}), ""
                )
            ):
                with self.assertRaisesRegex(wait.AdmissionError, "incremental admission"):
                    wait.capacity_report("full", frontend)

    def test_only_extra_jobs_with_no_missing_profiles_are_retryable(self) -> None:
        diagnostics = {
            "temporary extra": (
                "capacity budget blocked: job inventory drift: "
                "unprofiled=['one-chat-ready-123-1'], missing=[]",
                wait.TransientJobInventoryDrift,
            ),
            "missing profile": (
                "capacity budget blocked: job inventory drift: "
                "unprofiled=['temporary'], missing=['scheduled-job']",
                wait.AdmissionError,
            ),
            "no extra": (
                "capacity budget blocked: job inventory drift: unprofiled=[], missing=[]",
                wait.AdmissionError,
            ),
            "malformed extra": (
                "capacity budget blocked: job inventory drift: "
                "unprofiled=[object()], missing=[]",
                wait.AdmissionError,
            ),
            "authentication": (
                "capacity budget blocked: Cloud Run jobs list permission denied",
                wait.AdmissionError,
            ),
        }
        for label, (diagnostic, expected) in diagnostics.items():
            with self.subTest(label=label), patch.object(
                wait, "command", return_value=subprocess.CompletedProcess([], 2, "", diagnostic)
            ):
                with self.assertRaises(expected) as raised:
                    wait.capacity_report("one-chat", None)
                if expected is wait.AdmissionError:
                    self.assertNotIsInstance(raised.exception, wait.TransientJobInventoryDrift)

    def test_waits_for_capacity_and_revalidates_before_handoff(self) -> None:
        clock = FakeClock()
        backend = types.SimpleNamespace(scope="backend", deploy_backend=True, deploy_frontend=False)
        reports = [
            {"admitted": False, "projected_connections": 844, "admission_limit": 800},
            {"admitted": False, "projected_connections": 844, "admission_limit": 800},
            {"admitted": True, "projected_connections": 774, "admission_limit": 800},
            {"admitted": True, "projected_connections": 774, "admission_limit": 800},
        ]
        with (
            patch.object(wait, "verify_request") as authority,
            patch.object(wait, "resolved_scope", return_value=backend) as scope,
            patch.object(wait, "capacity_report", side_effect=reports) as capacity,
            patch.object(wait.time, "monotonic", side_effect=clock.monotonic),
            patch.object(wait.time, "sleep", side_effect=clock.sleep),
        ):
            result = wait.wait_for_capacity("a" * 40, "auto", "full",
                                            max_wait_seconds=300, poll_seconds=120)
        self.assertEqual(result, "backend")
        self.assertEqual(clock.sleeps, [120, 120])
        self.assertEqual(authority.call_count, 2)
        self.assertEqual(scope.call_count, 4)
        self.assertEqual(capacity.call_count, 4)

    def test_scope_churn_cannot_spin_past_deadline(self) -> None:
        backend = types.SimpleNamespace(scope="backend", deploy_backend=True, deploy_frontend=False)
        frontend = types.SimpleNamespace(scope="frontend", deploy_backend=False, deploy_frontend=True)
        clock = itertools.count()
        admitted = {"admitted": True, "projected_connections": 774,
                    "admission_limit": 800}
        with (
            patch.object(wait, "verify_request"),
            patch.object(wait, "resolved_scope", side_effect=itertools.cycle([backend, frontend])),
            patch.object(wait, "capacity_report", return_value=admitted),
            patch.object(wait.time, "monotonic", side_effect=lambda: next(clock)),
            patch.object(wait.time, "sleep") as sleep,
        ):
            with self.assertRaisesRegex(wait.AdmissionError, "not admitted"):
                wait.wait_for_capacity("a" * 40, "auto", "full",
                                       max_wait_seconds=5, poll_seconds=1)
        sleep.assert_not_called()

    def test_admitted_query_cannot_handoff_after_deadline(self) -> None:
        clock = FakeClock()

        def slow_report(*_args):
            clock.now = wait.MAX_WAIT_SECONDS + 1
            return {
                "admitted": True,
                "projected_connections": 700,
                "admission_limit": 800,
            }

        with (
            patch.object(wait, "verify_request"),
            patch.object(wait, "capacity_report", side_effect=slow_report),
            patch.object(wait.time, "monotonic", side_effect=clock.monotonic),
        ):
            with self.assertRaisesRegex(wait.AdmissionError, "deadline"):
                wait.wait_for_capacity("a" * 40, "auto", "one-chat")

    def test_query_timeout_uses_remaining_budget_and_terminates_descendants(
        self,
    ) -> None:
        token = wait.QUERY_DEADLINE.set(10)
        process = unittest.mock.Mock(pid=123, returncode=-15)
        process.communicate.side_effect = [
            subprocess.TimeoutExpired(["query"], 4),
            ("", ""),
        ]
        group = unittest.mock.MagicMock()
        stop = unittest.mock.Mock()
        group.__enter__.return_value = (process, stop)
        try:
            with (
                patch.object(wait.time, "monotonic", return_value=5),
                patch.object(wait, "command_group", return_value=group),
            ):
                with self.assertRaisesRegex(wait.AdmissionError, "timed out"):
                    wait.command(["query"])
                self.assertEqual(
                    process.communicate.call_args_list[0].kwargs["timeout"], 4
                )
                stop.assert_called_once_with()
        finally:
            wait.QUERY_DEADLINE.reset(token)

    def test_inventory_error_stops_without_sleep(self) -> None:
        with (
            patch.object(wait, "verify_request"),
            patch.object(wait, "capacity_report", side_effect=wait.AdmissionError("inventory drift")),
            patch.object(wait.time, "sleep") as sleep,
        ):
            with self.assertRaisesRegex(wait.AdmissionError, "inventory drift"):
                wait.wait_for_capacity("a" * 40, "auto", "one-chat")
        sleep.assert_not_called()

    def test_temporary_job_drift_waits_then_admits_after_recheck(self) -> None:
        clock = FakeClock()
        admitted = {"admitted": True, "projected_connections": 774,
                    "admission_limit": 800}
        with (
            patch.object(wait, "verify_request") as authority,
            patch.object(wait, "capacity_report", side_effect=[
                wait.TransientJobInventoryDrift("temporary unprofiled jobs: overlay-1"),
                admitted,
                wait.TransientJobInventoryDrift("temporary unprofiled jobs: overlay-2"),
                admitted,
                admitted,
            ]) as capacity,
            patch.object(wait.time, "monotonic", side_effect=clock.monotonic),
            patch.object(wait.time, "sleep", side_effect=clock.sleep),
        ):
            scope = wait.wait_for_capacity("a" * 40, "auto", "one-chat",
                                           max_wait_seconds=300, poll_seconds=60)
        self.assertEqual(scope, "backend")
        self.assertEqual(clock.sleeps, [60, 60])
        self.assertEqual(capacity.call_count, 5)
        self.assertEqual(authority.call_count, 3)

    def test_temporary_job_drift_times_out_with_job_name(self) -> None:
        clock = FakeClock()
        with (
            patch.object(wait, "verify_request"),
            patch.object(wait, "capacity_report", side_effect=wait.TransientJobInventoryDrift(
                "temporary unprofiled jobs: overlay-1"
            )),
            patch.object(wait.time, "monotonic", side_effect=clock.monotonic),
            patch.object(wait.time, "sleep", side_effect=clock.sleep),
        ):
            with self.assertRaisesRegex(wait.AdmissionError, "overlay-1.*within 250s"):
                wait.wait_for_capacity("a" * 40, "auto", "one-chat",
                                       max_wait_seconds=250, poll_seconds=120)
        self.assertEqual(clock.sleeps, [120, 120, 10])

    def test_wait_is_bounded_and_never_exceeds_deadline(self) -> None:
        clock = FakeClock()
        blocked = {"admitted": False, "projected_connections": 844,
                   "admission_limit": 800}
        with (
            patch.object(wait, "verify_request"),
            patch.object(wait, "capacity_report", return_value=blocked),
            patch.object(wait.time, "monotonic", side_effect=clock.monotonic),
            patch.object(wait.time, "sleep", side_effect=clock.sleep),
        ):
            with self.assertRaisesRegex(wait.AdmissionError, "not admitted"):
                wait.wait_for_capacity("a" * 40, "auto", "one-chat",
                                       max_wait_seconds=250, poll_seconds=120)
        self.assertEqual(clock.sleeps, [120, 120, 10])


class WorkflowWiringTests(unittest.TestCase):
    def test_uat_requests_wait_outside_shared_mutation_lock(self) -> None:
        for filename in ("deploy-uat-implementation.yml",):
            with self.subTest(workflow=filename):
                source = (ROOT / ".github/workflows" / filename).read_text()
                self.assertIn("group: uat-release-requests-", source)
                self.assertIn("queue: max", source)
                self.assertIn("  wait-capacity:\n", source)
                self.assertIn("  deploy:\n", source)
                wait_job = source.split("  wait-capacity:\n", 1)[1].split(
                    "  deploy:\n", 1
                )[0]
                deploy_job = source.split("  deploy:\n", 1)[1]
                self.assertNotIn("group: deploy-uat", wait_job)
                self.assertIn("group: deploy-uat", deploy_job)
                self.assertIn("scripts/ci/wait-uat-capacity.py", wait_job)
                # Read-only admission uses only the same attempt's Main output.
                self.assertIn("actions: read", wait_job)
                self.assertNotIn("actions: write", wait_job)
                self.assertIn("RELEASE_AUTHORIZATION: ${{ needs.deployment-security.outputs.authorization }}", wait_job)
                self.assertIn("RELEASE_APPLICATION_SHA: ${{ needs.deployment-security.outputs.application_sha }}", wait_job)
                self.assertIn("GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}", wait_job)
                self.assertIn("DRIVE_WORKERS_RETIRED: ${{ steps.detect-drive-workers.outputs.retired }}", wait_job)
                self.assertIn("timeout-minutes: 7", wait_job)
                self.assertIn("--environment uat", deploy_job)
        full = (ROOT / ".github/workflows/deploy-uat-implementation.yml").read_text()
        self.assertIn("inputs.scope == 'frontend' && 'frontend' || 'backend'", full)
        self.assertIn("needs: [select-target, wait-capacity, deployment-security]", full)
        self.assertLess(
            full.index(
                "- name: Enforce UAT database connection budget before deployment"
            ),
            full.index("- name: Apply UAT DB migrations behind account deletion fence"),
        )
        budget_gate = full.split(
            "- name: Enforce UAT database connection budget before deployment", 1
        )[1].split("\n      - name:", 1)[0]
        self.assertIn("--candidate-service consent-protocol", budget_gate)
        self.assertIn("--frontend-only", budget_gate)
        self.assertNotIn("--no-candidates", budget_gate)
        candidate_sql_check = full.split(
            "- name: Verify frontend-only candidate has no SQL binding before smoke", 1
        )[1].split("\n      - name:", 1)[0]
        self.assertIn(
            "steps.scope.outputs.deploy_frontend == 'true' && steps.scope.outputs.deploy_backend != 'true'",
            candidate_sql_check,
        )
        self.assertIn(
            '--frontend-only --frontend-revision "$FRONTEND_REVISION"',
            candidate_sql_check,
        )
        self.assertLess(
            full.index("- name: Resolve deployed candidate revisions"),
            full.index(
                "- name: Verify frontend-only candidate has no SQL binding before smoke"
            ),
        )
        self.assertLess(
            full.index(
                "- name: Verify frontend-only candidate has no SQL binding before smoke"
            ),
            full.index("- name: Resolve zero-traffic frontend analytics candidate"),
        )
        promotion = full.split("- name: Promote deployed revisions to UAT traffic", 1)[
            1
        ].split("\n      - name:", 1)[0]
        self.assertIn("--frontend-only", promotion)
        self.assertIn(
            '--frontend-revision "${{ steps.candidate-state.outputs.frontend_revision }}"',
            promotion,
        )
        self.assertLess(
            promotion.index("--frontend-only"),
            promotion.index(
                'gcloud run services update-traffic "${{ env.FRONTEND_SERVICE }}"'
            ),
        )

    def test_hourly_cleanup_has_no_waiting_followup(self):
        source = (ROOT / ".github/workflows/capacity-maintenance.yml").read_text()
        clock = (ROOT / ".github/workflows/capacity-maintenance-clock.yml").read_text()
        # The hourly cadence lives in the clock (GitHub dropped most runs of the
        # cron this workflow had); it holds no runner while it waits.
        self.assertIn('cron: "41 * * * *"', clock)
        self.assertIn("      name: capacity-maintenance-clock\n      deployment: false\n", clock)
        self.assertNotIn("schedule:", source.split("\npermissions:", 1)[0])
        self.assertNotIn("workflow_run:", source)
        self.assertNotIn("uat-drain-wait:", source)
        self.assertNotIn("uat-drain-recheck:", source)
        for group in ("deploy-uat", "deploy-production"):
            self.assertIn("group: " + group, source)
        self.assertIn("steps.retention.outputs.checkpoint_ready == 'true'", source)

    def test_manual_inspection_runs_at_each_boundary_without_forcing_the_clock(self):
        source = (ROOT / ".github/workflows/capacity-maintenance.yml").read_text()
        guards = [line.strip() for line in source.splitlines() if "--force-inspection" in line]
        self.assertEqual(len(guards), 6)  # Select, under-lock recheck, execution; both environments.
        for guard in guards:
            for event in ["workflow_dispatch", "schedule", "repository_dispatch"]:
                with self.subTest(guard=guard, event=event):
                    result = subprocess.run(
                        ["/bin/bash", "-eu", "-c", 'flags=(); ' + guard + '; printf "%s" "${flags[*]-}"'],
                        env={"GITHUB_EVENT_NAME": event}, capture_output=True, text=True, timeout=5,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout, "--force-inspection" if event == "workflow_dispatch" else "")


class InspectionPublicationTests(unittest.TestCase):
    def test_failed_inspection_is_not_mistaken_for_a_failed_mutation(self):
        import retention_publication as publication
        class UnsafeState(RuntimeError):
            pass
        workflow = (ROOT / ".github/workflows/capacity-maintenance.yml").read_text()
        for environment, label in (("uat", "UAT"), ("production", "Production")):
            self.assertIn(f"name: {label} revision maintenance", workflow)
            self.assertIn("name: 'Maintenance mode: inspection'", workflow)
            self.assertIn("name: 'Maintenance mode: cleanup'", workflow)
            job = {"name": f"{label} revision inspection", "status": "completed", "conclusion": "failure", "steps": [
                {"name": f"Prepare or finish eligible {environment} revision cleanup", "conclusion": "failure"},
                {"name": f"Save {environment} cleanup checkpoint", "conclusion": "skipped"}]}
            owner = types.SimpleNamespace(retention=types.SimpleNamespace(UnsafeState=UnsafeState),
                api=lambda *args: {"jobs": [job], "total_count": 1}, guard_only_preflight_proof=lambda *args: None)
            self.assertFalse(publication._attempt(owner, "hushh-labs/hushh-research", {"id": 42}, 1, environment))
            job["name"] = f"{label} bounded revision cleanup"
            with self.assertRaisesRegex(UnsafeState, "without publishing"):
                publication._attempt(owner, "hushh-labs/hushh-research", {"id": 42}, 1, environment)
            job["name"] = f"{label} revision maintenance"
            original = job["steps"].copy()
            for modes, expected in ((["inspection"], False), (["cleanup"], "without publishing"),
                                    ([], "mode"), (["inspection", "cleanup"], "mode")):
                with self.subTest(environment=environment, modes=modes):
                    job["steps"] = original + [{"name": f"Maintenance mode: {mode}",
                                                "conclusion": "success" if mode in modes else "skipped"}
                                                for mode in ("inspection", "cleanup")]
                    if expected is False:
                        self.assertFalse(publication._attempt(owner, "hushh-labs/hushh-research", {"id": 42}, 1, environment))
                    else:
                        with self.assertRaisesRegex(UnsafeState, expected):
                            publication._attempt(owner, "hushh-labs/hushh-research", {"id": 42}, 1, environment)



if __name__ == "__main__":
    unittest.main()
