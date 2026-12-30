"""Maintenance failures expose fixed diagnostics, never provider or subprocess text."""

import os
import importlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

MAINTENANCE = importlib.import_module("uat-retention-maintenance")
DIAGNOSTICS = importlib.import_module("retention_pass_diagnostics")


class RetentionErrorDiagnosticTest(unittest.TestCase):
    def test_mutation_guard_only_discloses_exact_literal_refusals(self):
        source = """
raise retention.UnsafeState("New checkpoint refusal")
raise retention.UnsafeState(f"Provider {detail}")
raise retention.UnsafeState(message)
raise ValueError("Other failure")
"""
        with mock.patch.object(Path, "read_text", return_value=source):
            DIAGNOSTICS.mutation_refusals.cache_clear()
            self.addCleanup(DIAGNOSTICS.mutation_refusals.cache_clear)
            for text in ("New checkpoint refusal", "New checkpoint refusal extra",
                         "Provider detail", "Other failure"):
                result = DIAGNOSTICS.safe_failure_diagnostic(
                    "pending_mutation_reconcile", MAINTENANCE.retention.UnsafeState(text),
                    MAINTENANCE.retention,
                )
                expected = "Hosted maintenance stopped: stage=pending_mutation_reconcile kind=safety_refusal"
                if text == "New checkpoint refusal":
                    expected += " reason=New checkpoint refusal"
                self.assertEqual(result, expected)

    def test_worker_preflight_refusal_uses_fixed_codes_without_provider_text(self):
        for message, reason in (("Drive worker is not ready", "worker_not_ready"),
                                ("Drive worker serving state is ambiguous", "worker_serving_ambiguous")):
            with self.subTest(message=message):
                for suffix in ("", ": private provider payload"):
                    result = DIAGNOSTICS.safe_failure_diagnostic(
                        "release_preflight", MAINTENANCE.retention.UnsafeState(message + suffix),
                        MAINTENANCE.retention)
                    self.assertEqual("reason=" in result, not suffix)
                    if not suffix:
                        self.assertTrue(result.endswith(f"reason={reason}"))
                    self.assertNotIn("private", result)

    def test_known_refusal_exposes_only_an_authored_reason(self):
        message = "GitHub authority lookup exceeded its bounded budget"
        diagnostic = DIAGNOSTICS.safe_failure_diagnostic(
            "release_preflight",
            MAINTENANCE.retention.UnsafeState(message),
            MAINTENANCE.retention,
        )
        self.assertEqual(
            diagnostic,
            "Hosted maintenance stopped: stage=release_preflight kind=safety_refusal "
            "reason=authority_lookup_budget_exceeded",
        )
        for error in (
            ValueError(message),
            MAINTENANCE.retention.UnsafeState(message + ": private payload"),
        ):
            self.assertNotIn(
                "reason=",
                DIAGNOSTICS.safe_failure_diagnostic(
                    "release_preflight",
                    error,
                    MAINTENANCE.retention,
                ),
            )

    def test_checkpoint_refusal_summary_is_fixed_and_preserves_the_failure(self):
        with tempfile.TemporaryDirectory() as temporary:
            summary = Path(temporary) / "summary"
            args = SimpleNamespace(environment="production")
            error = MAINTENANCE.retention.UnsafeState(
                "Maintenance exited without publishing its checkpoint; operator reconciliation required"
            )
            with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(summary)}):
                with self.assertRaises(MAINTENANCE.retention.UnsafeState) as caught:
                    DIAGNOSTICS.checkpoint_guard(
                        mock.Mock(side_effect=error), "org/repo", args
                    )
                self.assertIs(caught.exception, error)
                self.assertEqual(
                    summary.read_text(),
                    "\nMaintenance stopped before mutation: `checkpoint_unpublished`.\n",
                )
                previous = summary.read_text()
                with self.assertRaises(ValueError):
                    DIAGNOSTICS.checkpoint_guard(
                        mock.Mock(side_effect=ValueError("private provider payload")),
                        "org/repo",
                        args,
                    )
                self.assertEqual(summary.read_text(), previous)

    def test_release_context_stage_and_due_skip_output_are_preserved(self):
        args = SimpleNamespace(
            verify_source_only=True,
            apply=False,
            force_inspection=False,
            state_dir=Path("/private/state"),
            environment="production",
            release_run_id="123",
        )
        context = SimpleNamespace(
            load_operational=mock.Mock(return_value="operational"),
            worker=mock.Mock(return_value="worker"),
        )
        DIAGNOSTICS.load_release_context(context, args, "org/repo", MAINTENANCE)
        self.assertEqual(args.operational_anchor, "operational")
        self.assertEqual(args.worker_anchor, "worker")
        self.assertEqual(DIAGNOSTICS.CURRENT_STAGE.get(), "release_context")

        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "github-output"
            due = mock.Mock(return_value=False)
            self.assertFalse(
                DIAGNOSTICS.should_run_preflight(args, "org/repo", due, str(output))
            )
            due.assert_called_once_with(
                "org/repo",
                args.state_dir,
                environment="production",
                release_run_id=123,
                restore=True,
            )
            self.assertEqual(output.read_text(), "cleanup_ready=false\n")
            self.assertEqual(DIAGNOSTICS.CURRENT_STAGE.get(), "due_check")

        args.force_inspection = True
        due.reset_mock()
        self.assertTrue(DIAGNOSTICS.should_run_preflight(args, "org/repo", due, None))
        due.assert_not_called()

    def test_publication_guard_failure_carries_its_fixed_pre_mutation_stage(self):
        error = ValueError("private provider response")
        with tempfile.TemporaryDirectory() as temporary:
            with (
                mock.patch.dict(os.environ, {"GITHUB_REPOSITORY": "org/repo"}),
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "uat-retention-maintenance.py",
                        "--apply",
                        "--release-run-id",
                        "1",
                        "--state-dir",
                        temporary,
                    ],
                ),
                mock.patch.object(
                    MAINTENANCE,
                    "assert_checkpoint_publication",
                    side_effect=error,
                ) as publication,
            ):
                with self.assertRaises(ValueError):
                    MAINTENANCE.maintenance_pass()
        publication.assert_called_once_with("org/repo", "uat")
        self.assertEqual(
            DIAGNOSTICS.safe_failure_diagnostic(
                DIAGNOSTICS.CURRENT_STAGE.get(), error, MAINTENANCE.retention
            ),
            "Hosted maintenance stopped: stage=publication_guard kind=invalid_data",
        )

    def test_manual_production_apply_bounds_release_lookup_after_checkpoint_restore(self):
        for event, ref, force, environment, pass_deadline, expected in (
            ("workflow_dispatch", "main", True, "production", 295, 280),
            ("workflow_dispatch", "main", True, "production", 180, 180),
            ("workflow_dispatch", "main", False, "production", 295, 90),
            ("workflow_dispatch", "uat", True, "production", 295, 90),
            ("repository_dispatch", "main", True, "production", 295, 90),
            ("workflow_dispatch", "main", True, "uat", 295, 90),
        ):
            with self.subTest(event=event, ref=ref, force=force, environment=environment):
                with tempfile.TemporaryDirectory() as temporary:
                    args = SimpleNamespace(
                        environment=environment, apply=True, force_inspection=force,
                        release_run_id="123", state_dir=Path(temporary),
                        check_mutations=False,
                    )
                    lookup = MAINTENANCE._LOOKUP_DEADLINE
                    retention = MAINTENANCE.retention
                    original = lookup.set(90)
                    outer = retention.PASS_DEADLINE.set(pass_deadline)

                    def guard(*_):
                        self.assertEqual(lookup.get(), 90)

                    def release(*_):
                        self.assertEqual(lookup.get(), expected)
                        self.assertEqual(retention.PASS_DEADLINE.get(), pass_deadline)

                    try:
                        with (
                            mock.patch.dict(os.environ, {
                                "GITHUB_REPOSITORY": "org/repo",
                                "GITHUB_EVENT_NAME": event, "GITHUB_REF_NAME": ref,
                            }),
                            mock.patch.object(MAINTENANCE.time, "monotonic", return_value=130),
                            mock.patch.object(MAINTENANCE, "maintenance_cli", return_value=args),
                            mock.patch.object(DIAGNOSTICS, "checkpoint_guard", side_effect=guard),
                            mock.patch.object(DIAGNOSTICS, "restore_checkpoint", side_effect=guard),
                            mock.patch.object(DIAGNOSTICS, "load_release_context", side_effect=release),
                            mock.patch.object(DIAGNOSTICS, "should_run_preflight", return_value=True),
                            mock.patch.object(DIAGNOSTICS, "find_release", side_effect=release),
                        ):
                            self.assertEqual(MAINTENANCE.maintenance_pass(), 0)
                    finally:
                        lookup.reset(original)
                        retention.PASS_DEADLINE.reset(outer)

    def test_child_failure_reports_only_stage_kind_and_bounded_exit_code(self):
        error = subprocess.CalledProcessError(
            7,
            ["gcloud", "run", "services", "list", "--project=private-project"],
            output="private stdout payload",
            stderr="private stderr payload",
        )

        diagnostic = DIAGNOSTICS.safe_failure_diagnostic(
            "revision_cleanup", error, MAINTENANCE.retention
        )

        self.assertEqual(
            diagnostic,
            "Hosted maintenance stopped: stage=revision_cleanup "
            "kind=child_process_failure exit_code=7",
        )
        for private in (
            "gcloud",
            "private-project",
            "private stdout",
            "private stderr",
        ):
            self.assertNotIn(private, diagnostic)

    def test_refusals_and_other_errors_never_echo_messages_or_paths(self):
        cases = (
            (
                MAINTENANCE.retention.UnsafeState("private refusal detail"),
                "safety_refusal",
            ),
            (
                MAINTENANCE.retention.BudgetExpired("private timeout detail"),
                "budget_expired",
            ),
            (
                subprocess.TimeoutExpired(
                    ["gh", "api", "private/path"], 10, stderr="private response"
                ),
                "child_process_timeout",
            ),
            (OSError(13, "private file detail", "/private/path"), "os_error"),
            (ValueError("private JSON body"), "invalid_data"),
            (KeyError("private account field"), "missing_state_key"),
        )
        for error, kind in cases:
            with self.subTest(kind=kind):
                diagnostic = DIAGNOSTICS.safe_failure_diagnostic(
                    "publication_guard", error, MAINTENANCE.retention
                )
                self.assertEqual(
                    diagnostic,
                    f"Hosted maintenance stopped: stage=publication_guard kind={kind}"
                    + (" os_code=13" if isinstance(error, OSError) else ""),
                )
                for private in (
                    "private",
                    "account",
                    "response",
                    "detail",
                    "body",
                    "path",
                ):
                    self.assertNotIn(private, diagnostic)

    def test_http_status_and_stage_are_validated_before_output(self):
        error = ValueError("private response")
        error.response = SimpleNamespace(status_code=503)
        self.assertEqual(
            DIAGNOSTICS.safe_failure_diagnostic(
                "startup", error, MAINTENANCE.retention
            ),
            "Hosted maintenance stopped: stage=startup kind=invalid_data http_status=503",
        )
        self.assertEqual(
            DIAGNOSTICS.safe_failure_diagnostic(
                "due_check", error, MAINTENANCE.retention
            ),
            "Hosted maintenance stopped: stage=due_check kind=invalid_data http_status=503",
        )
        error.response.status_code = 700
        self.assertEqual(
            DIAGNOSTICS.safe_failure_diagnostic(
                "private-input", error, MAINTENANCE.retention
            ),
            "Hosted maintenance stopped: stage=unknown kind=invalid_data",
        )
        error.response.status_code = "503"
        self.assertEqual(
            DIAGNOSTICS.safe_failure_diagnostic(
                "unknown", error, MAINTENANCE.retention
            ),
            "Hosted maintenance stopped: stage=unknown kind=invalid_data",
        )


if __name__ == "__main__":
    unittest.main()
