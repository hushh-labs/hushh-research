#!/usr/bin/env python3
"""Focused contracts for governance validation-level selection."""

from __future__ import annotations

import json
import importlib.util
import contextlib
import io
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from repo_governance_plan import (
    CHECKS,
    MAX_CHANGED_BYTES,
    Check,
    REGRESSION_GROUPS,
    RELEASE_CONTROLLER_TESTS,
    _checks_for_selection,
    _run_checks,
    build_selection,
)


ROOT = Path(__file__).resolve().parents[2]


def test_hosted_protocol_ownership_removes_only_whole_module_duplicates() -> None:
    from dataclasses import replace
    from unittest.mock import patch
    import repo_governance_plan as plan

    selection = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": ".github/workflows/ci.yml"})
    env = {"GITHUB_ACTIONS": "true", "GITHUB_EVENT_NAME": "pull_request", "CI_PROTOCOL_CONTROLLER_OWNER": "true"}
    original = next(check for check in CHECKS if check.check_id == "release-controller-contracts")
    manifest = ROOT / "consent-protocol/scripts/test-ci.manifest.txt"
    protocol = {f"consent-protocol/{line}" for line in manifest.read_text().splitlines()
                if line.strip() and not line.lstrip().startswith("#")}
    checks = _checks_for_selection(selection, env)
    reduced = next(check for check in checks if check.check_id == original.check_id)
    remaining = tuple(path for path in RELEASE_CONTROLLER_TESTS if path not in protocol)
    assert remaining == RELEASE_CONTROLLER_TESTS  # Governance is single owner; zero manifest duplicates
    assert reduced.argv == original.argv[:-len(RELEASE_CONTROLLER_TESTS)] + remaining
    assert reduced.groups == original.groups
    assert {check for check in checks if check.check_id != original.check_id} == {
        check for check in plan._checks_for_ids(selection.check_ids) if check.check_id != original.check_id
    }
    # Local/diagnostic, disabled backend, draft/auth-health suppression and historical
    # overlays retain the original owner, including missing/unknown selection metadata.
    for safe_selection, safe_env in (
        (selection, {**env, "GITHUB_ACTIONS": "false"}),
        (selection, {**env, "GITHUB_EVENT_NAME": "push"}),
        (selection, {**env, "CI_PROTOCOL_CONTROLLER_OWNER": "false"}),
        (selection, {**env, "CI_PROTOCOL_CONTROLLER_OWNER": ""}),
        (selection, {**env, "PRODUCTION_RECOVERY_SHA": "a" * 40}),
        (replace(selection, error="unknown input"), env),
        (replace(selection, level="diagnostic"), env),
    ):
        assert original in _checks_for_selection(safe_selection, safe_env)
    with tempfile.TemporaryDirectory() as raw, patch.object(plan, "ROOT", Path(raw)):
        target = Path(raw) / "consent-protocol/scripts/test-ci.manifest.txt"
        target.parent.mkdir(parents=True)
        test_path = Path(raw) / RELEASE_CONTROLLER_TESTS[0]
        test_path.parent.mkdir(parents=True)
        test_path.touch()
        path = RELEASE_CONTROLLER_TESTS[0].removeprefix("consent-protocol/")
        for contents in ("", f"{path}\n{path}\n", "tests/../wrong.py\n", "tests/missing.py\n", f"{path}::test_case\n"):
            target.write_text(contents)
            assert original in _checks_for_selection(selection, env)
        target.write_text(f"{path}\n")
        with patch.object(plan, "RELEASE_CONTROLLER_TESTS", (RELEASE_CONTROLLER_TESTS[0],)):
            assert all(check.check_id != original.check_id for check in _checks_for_selection(selection, env))


def test_unconfigured_local_run_preserves_diagnostic_plan() -> None:
    selection = build_selection({})
    ids = set(selection.check_ids)
    assert selection.level == "diagnostic"
    assert selection.error is None
    assert {"skill-lint", "architecture-fitness-baseline", "docs-verify", "agent-fleet-audit"} <= ids
    assert len(selection.check_ids) == len(CHECKS)


def test_focused_selection_runs_only_known_affected_regression_groups() -> None:
    selection = build_selection(
        {
            "CI_VALIDATION_LEVEL": "focused",
            "CI_CHANGED_FILES": "scripts/ci/test_cloudrun_retention.py\n.agents/routing/route.py\n",
        }
    )
    assert selection.error is None
    assert selection.groups == ("retention", "agent")
    assert "cloudrun-retention" in selection.check_ids
    assert "route-request-tests" in selection.check_ids
    assert "production-verification" not in selection.check_ids
    assert "skill-lint" not in selection.check_ids


def test_explicit_ci_control_scripts_are_controller_owned() -> None:
    deletion_tests = (
        "scripts/ci/test_stranded_recovery.py",
        "scripts/ci/test_dark_lifecycle_review.py",
        "scripts/ci/test_verify_dark_schema.py",
        "scripts/ci/test_verify_dark_inventory.py",
        "scripts/ci/test_qualify_dark_lifecycle.py",
    )
    deletion_inputs = (
        *deletion_tests,
        "scripts/ci/account-deletion-fence-decision.py",
        "scripts/ci/review_dark_lifecycle.py",
        "scripts/ci/verify_dark_schema.py",
        "scripts/ci/verify_dark_inventory.py",
        "scripts/ci/qualify_dark_lifecycle.py",
        "scripts/ci/verify_stranded_recovery.py",
        "scripts/ci/reconcile_stranded_recovery.py",
        "scripts/ops/dark_stage_schema.py",
    )
    for path in (
        *deletion_inputs,
        "consent-protocol/scripts/verify_azure_pwm_runtime.py",
        "consent-protocol/scripts/verify_managed_vertex_runtime.py",
        "consent-protocol/tests/helpers/production_runtime_profile.py",
        "consent-protocol/scripts/managed_vertex_readiness.py",
        "consent-protocol/tests/test_pwm_runtime_probe.py",
        "consent-protocol/tests/scripts/test_trust_failure_verdict.py",
        "consent-protocol/tests/scripts/test_probe_drive_activity_planner.py",
        "consent-protocol/tests/scripts/test_readiness_exam_runner.py",
        "consent-protocol/tests/test_vertex_capability_probe.py",
        "scripts/ci/capture_managed_provider_receipt.py",
        "consent-protocol/tests/scripts/test_managed_provider_receipt.py",
        "consent-protocol/scripts/generate_capability_graph.py",
        "consent-protocol/tests/helpers/capability_graph_fixture.py",
        "consent-protocol/tests/test_capability_graph_gate_compares_against_base.py",
        "consent-protocol/tests/test_capability_graph_dev_phone_history.py",
        "consent-protocol/tests/test_location_workflow_compatibility.py",
        "scripts/ci/assert-governed-actor.py",
        "scripts/ci/promotion_approval.py",
        "scripts/ci/github_team_authority.py",
        "scripts/ci/review_dismissal_authority.py",
        "scripts/ci/test_review_dismissal_authority.py",
        "scripts/ci/main-post-merge-smoke.sh",
        "scripts/ci/integration-check.sh",
        "scripts/ci/orchestrate.sh",
        "scripts/ci/account-deletion-check.sh",
        "scripts/ci/backend-check.sh",
        "scripts/ci/validation-results.sh",
        "scripts/ci/check-dco-signoff.sh",
        "scripts/ci/verify-pr-base-policy.py",
        "scripts/ci/test_verify_pr_base_policy.py",
        "scripts/ci/runtime-contract-check.sh",
        "scripts/ci/secret-scan.sh",
        "scripts/ci/test_secret_scan_ranges.py",
        "scripts/ci/watch_ci_window.py",
        "scripts/ci/test_watch_ci_window.py",
        "scripts/ci/tag-last-known-good.sh",
        "scripts/ci/verify-predecessor-acceptance.py",
        "scripts/ci/image_input_manifest.py",
        "scripts/ci/reuse-uat-pod-image.sh",
        "scripts/ops/audit_env_toggles.py",
        "scripts/ops/sync_backend_runtime_secrets.py",
        "scripts/ops/reconcile_oauth_and_mail_posture.py",
        "scripts/ops/hushh_az_cli.py",
    ):
        selection = build_selection(
            {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path}
        )
        assert selection.error is None
        assert selection.groups == ("controller",)
        assert "ci-path-ownership" in selection.check_ids
        if path in deletion_inputs:
            for test in deletion_tests:
                owners = [
                    row.check_id for row in CHECKS if row.check_id in selection.check_ids
                    for argument in row.argv if argument == test
                ]
                assert owners == ["account-deletion-release-workflow"]
        if path.endswith("watch_ci_window.py"):
            assert "local-ci-window" in selection.check_ids
        assert {
            "runtime-config-contract", "deploy-secret-coverage", "protected-pipeline-edits"
        } <= set(selection.check_ids)


def test_production_emergency_authority_test_selects_controller_owner() -> None:
    path = "consent-protocol/tests/test_production_emergency.py"
    selection = build_selection(
        {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path}
    )
    assert selection.error is None
    assert selection.groups == ("controller",)
    selected = {
        check.check_id: check
        for check in CHECKS
        if check.check_id in selection.check_ids
    }
    assert "production-emergency-authority" in selected
    assert "protocol-check" not in selected
    assert selected["production-emergency-authority"].argv == (
        "uv", "run", "--frozen", "--project", "consent-protocol",
        "python", "-m", "pytest", "-q", path,
    )


def test_document_delivery_ci_contract_paths_select_controller_owner() -> None:
    paths = (
        "consent-protocol/tests/helpers/document_delivery_ci.py",
        "consent-protocol/tests/test_uat_deploy_parallelism.py",
    )
    for path in paths:
        selection = build_selection(
            {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path}
        )
        assert selection.error is None
        assert selection.groups == ("controller",)
        selected = {
            check.check_id: check
            for check in CHECKS
            if check.check_id in selection.check_ids
        }
        assert "uat-deploy-parallelism" in selected
        assert "protocol-check" not in selected
        assert selected["uat-deploy-parallelism"].argv == (
            "uv", "run", "--frozen", "--project", "consent-protocol",
            "python", "-m", "pytest", "-q",
            "consent-protocol/tests/test_uat_deploy_parallelism.py",
        )


def test_restoration_fixture_paths_select_controller_owner_and_history_consumers() -> None:
    changed = (
        ".github/workflows/deploy-production.yml",
        "consent-protocol/scripts/verify_managed_vertex_runtime.py",
        "consent-protocol/tests/helpers/production_runtime_profile.py",
        "consent-protocol/tests/helpers/production_release_tools.py",
        "consent-protocol/tests/test_production_restoration_operation.py",
    )
    selection = build_selection(
        {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": "\n".join(changed)}
    )
    assert selection.error is None
    assert selection.groups == ("controller",)
    selected = {
        check.check_id: check
        for check in CHECKS
        if check.check_id in selection.check_ids
    }
    owner = selected["production-restoration-fixture-owner"]
    assert owner.argv == (
        "uv", "run", "--frozen", "--project", "consent-protocol",
        "python", "-m", "pytest", "-q",
        "consent-protocol/tests/test_production_restoration_operation.py",
        "consent-protocol/tests/test_phone_schema_origin.py",
        "consent-protocol/tests/test_phone_schema_history_compatibility.py",
        "consent-protocol/tests/test_phone_schema_job_history.py",
        "consent-protocol/tests/test_phone_schema_qualification.py",
    )
    drive_suite = "consent-protocol/tests/test_prod_drive_deploy_contract.py"
    assert drive_suite in selected["release-controller-contracts"].argv
    drive_only = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": drive_suite})
    assert drive_only.groups == ("controller",)
    assert "release-controller-contracts" in drive_only.check_ids
    assert "cloudrun-retention" not in selection.check_ids


def test_known_product_path_does_not_expand_critical_groups() -> None:
    selection = build_selection(
        {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": "hushh-webapp/app/page.tsx"}
    )
    assert selection.error is None
    assert selection.groups == ()
    assert "cloudrun-retention" not in selection.check_ids
    assert "agent-orchestration" not in selection.check_ids
    for name in ("docs/.cursor/rules/a", "hushh-webapp/app/CLAUDE.md", "packages/new/AGENTS.md"):
        focused = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": name})
        assert "agent-map-integrity" in focused.check_ids
    assert "web-lane-partition" not in selection.check_ids
    assert "backend-test-selection" not in selection.check_ids
    assert "governance-teams" not in selection.check_ids
    # Pure product PRs run only true universal invariants (including
    # protected-behavior-tests and live-memory-source), never the remaining
    # operational or CI/release/native-dispatch checks.
    assert set(selection.check_ids) == {
        "agent-map-integrity",
        "protected-behavior-tests",
        "live-memory-source",
        "release-version-parity",
        "apache-license-surface",
    }
    backend_product = build_selection(
        {
            "CI_VALIDATION_LEVEL": "focused",
            "CI_CHANGED_FILES": "consent-protocol/hushh_mcp/consent/token.py",
        }
    )
    assert backend_product.error is None
    assert backend_product.groups == ()
    assert set(backend_product.check_ids) == {
        "agent-map-integrity",
        "protected-behavior-tests",
        "live-memory-source",
        "release-version-parity",
        "backend-test-selection",
        "apache-license-surface",
    }
    # Operations/DB/release-train surfaces retain full operations & CI contracts.
    for ops_path in (
        "consent-protocol/db/schema.sql",
        "scripts/ci/test_ci_cache_scopes.py",
        ".github/workflows/ci.yml",
        "deploy/backend.cloudbuild.yaml",
        "config/ci-governance.json",
        "bin/hushh",
    ):
        ops_sel = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": ops_path})
        assert ops_sel.error is None, ops_path
        assert {
            "pr-governance-sections",
            "ci-cache-scopes",
            "db-release-contract",
            "deploy-secret-coverage",
        } <= set(ops_sel.check_ids), ops_path
    # merge_group propagates CI_GOVERNANCE_BASE_REF: dev narrows pure product
    # changes, while release trains and blank/unknown base_ref widen fail-closed.
    dev_mg = build_selection(
        {
            "CI_VALIDATION_LEVEL": "focused",
            "CI_CHANGED_FILES": "hushh-webapp/app/page.tsx",
            "GITHUB_EVENT_NAME": "merge_group",
            "CI_GOVERNANCE_BASE_REF": "refs/heads/dev",
        }
    )
    assert "ci-cache-scopes" not in dev_mg.check_ids
    assert {"protected-behavior-tests", "live-memory-source"} <= set(dev_mg.check_ids)
    for mg_env in (
        {"GITHUB_EVENT_NAME": "merge_group", "CI_GOVERNANCE_BASE_REF": "refs/heads/uat"},
        {"GITHUB_EVENT_NAME": "merge_group", "CI_GOVERNANCE_BASE_REF": "refs/heads/release/27.1"},
        {"GITHUB_EVENT_NAME": "merge_group", "GITHUB_BASE_REF": ""},
    ):
        train_mg = build_selection(
            {
                "CI_VALIDATION_LEVEL": "focused",
                "CI_CHANGED_FILES": "hushh-webapp/app/page.tsx",
                **mg_env,
            }
        )
        assert {"pr-governance-sections", "ci-cache-scopes", "db-release-contract"} <= set(
            train_mg.check_ids
        ), mg_env
    # resolve-ci-changed-files.sh uses --no-renames so both sides of a rename are kept.
    resolver_src = (ROOT / "scripts/ci/resolve-ci-changed-files.sh").read_text(encoding="utf-8")
    assert 'git diff --no-renames --name-only "$base" "$head"' in resolver_src
    # Owning package/fixture changes retain the topology check without turning
    # ordinary package edits into the entire release-controller regression group.
    from repo_governance_plan import WEB_LANE_INPUTS
    for path in WEB_LANE_INPUTS:
        selected = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert selected.error is None
        assert "web-lane-partition" in selected.check_ids
        if path == "hushh-webapp/package.json":
            assert "release-controller-contracts" not in selected.check_ids

    for path in (".gitignore", "hussh-mega-map.gen.py", "hussh-mega-map-v2.gen.py"):
        selected = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert selected.error is None
    unknown = build_selection(
        {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": "unknown-root/runtime.py"}
    )
    assert unknown.error is not None

    for path in (
        "scripts/ci/docs-parity-check.sh", "scripts/ci/provision_wallet_pass_certificate.py",
        "scripts/ci/verify-runtime-config-contract.py", "scripts/ops/data_model_audit.py",
        "scripts/verify-doc-links.cjs", "scripts/verify-doc-runtime-parity.cjs",
    ):
        selected = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert selected.error is None
        assert "release-controller-contracts" in selected.check_ids
    for path in ("scripts/ci/apply-governance-teams.py", "scripts/ci/test_apply_governance_teams.py"):
        selected = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert "governance-teams" in selected.check_ids
    for level, path in (("release", "hushh-webapp/app/page.tsx"),
                        ("focused", "unknown-root/runtime.py"),
                        ("focused", ".github/workflows/ci.yml")):
        selected = build_selection({"CI_VALIDATION_LEVEL": level, "CI_CHANGED_FILES": path})
        assert "web-lane-partition" in selected.check_ids
        assert "backend-test-selection" in selected.check_ids
    for path in (
        "consent-protocol/hushh_mcp/consent/token.py",
        ".agents/skills/backend/SKILL.md",
        "scripts/ci/backend_test_selection.py",
    ):
        selected = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert selected.error is None
        assert "backend-test-selection" in selected.check_ids


def test_hyphenated_memory_gate_has_the_same_controller_owner_as_its_tests() -> None:
    for path in ("scripts/ci/live-memory-source-gate.py", "scripts/ci/test_live_memory_pr_context.py"):
        selected = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert selected.error is None
        assert selected.groups == ("controller",)
        assert "live-memory-source" in selected.check_ids


def test_local_verification_scripts_select_controller_checks() -> None:
    for name in (
        "hushh-mcp-package-check.sh",
        "reuse-local-node-modules.mjs",
        "test_reuse_local_node_modules.mjs",
        "run-with-isolated-postgres.sh",
        "web-common.sh",
        "web-core-check.sh",
    ):
        selected = build_selection(
            {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": f"scripts/ci/{name}"}
        )
        assert selected.error is None, name
        assert selected.groups == ("controller",), name
        assert "local-dependency-reuse" in selected.check_ids, name


def test_affected_unit_selector_test_is_a_controller_owner() -> None:
    path = "hushh-webapp/scripts/testing/affected-tests.test.mjs"
    selection = build_selection(
        {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": f"{path}\n"}
    )
    assert selection.error is None
    assert selection.groups == ("controller",)
    selected = next(
        check for check in CHECKS if check.check_id == "affected-tests-selector-contract"
    )
    assert selected.argv == (
        "node",
        "--test",
        "hushh-webapp/scripts/testing/affected-tests.test.mjs",
    )
    assert selected.check_id in selection.check_ids


def test_release_always_adds_core_authority_checks_and_only_affected_regressions() -> None:
    selection = build_selection(
        {
            "CI_VALIDATION_LEVEL": "release",
            "CI_CHANGED_FILES": ".github/workflows/deploy-uat.yml\n",
        }
    )
    ids = set(selection.check_ids)
    assert selection.error is None
    assert selection.groups == ("controller", "release")
    assert {"deployment-environment-governance", "release-cadence", "uat-exact-ci"} <= ids
    assert "cloudrun-retention" not in ids
    assert "agent-orchestration" not in ids
    assert "agent-map-integrity" in ids
    assert "production-verification" in ids


def test_recovery_selects_main_controllers_without_replacing_the_application_delta() -> None:
    app_path = "hushh-webapp/app/one/page.tsx"
    env = {"CI_VALIDATION_LEVEL": "release", "CI_CHANGED_FILES": app_path}
    assert "release-controller-contracts" not in build_selection(env).check_ids

    recovery_env = {**env, "PRODUCTION_RECOVERY_SHA": "a" * 40}
    selection = build_selection(recovery_env)
    assert selection.error is None
    assert selection.files == (app_path,)
    assert "release-controller-contracts" in selection.check_ids
    assert build_selection({
        "CI_VALIDATION_LEVEL": "release", "PRODUCTION_RECOVERY_SHA": "a" * 40,
    }).error


def test_bad_or_missing_change_list_fails_conservatively() -> None:
    for env in (
        {"CI_VALIDATION_LEVEL": "focused"},
        {"CI_VALIDATION_LEVEL": "release", "CI_CHANGED_FILES": "unknown-root/file.py"},
        {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": "scripts/ci/new-owner-contract.py"},
        {
            "CI_VALIDATION_LEVEL": "focused",
            "CI_CHANGED_FILES": "docs/readme.md",
            "CI_CHANGED_FILES_FILE": "/tmp/also-set",
        },
    ):
        selection = build_selection(env)
        assert selection.error
        assert all(group in selection.groups for group in REGRESSION_GROUPS)
        assert set(REGRESSION_GROUPS) <= {
            group for check in CHECKS for group in check.groups if check.check_id in selection.check_ids
        }


def test_verified_empty_sync_fails_before_launching_governance() -> None:
    from unittest.mock import patch
    import repo_governance_plan as plan

    with tempfile.TemporaryDirectory() as raw:
        path = Path(raw) / "inventory"
        path.touch()
        env = {
            "CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES_FILE": str(path),
            "CI_IMPACT_BASE_SHA": "a" * 40, "CI_IMPACT_HEAD_SHA": "b" * 40,
        }
        same = ("c" * 40 + "\n") * 2
        for event in ("pull_request", "merge_group"):
            env["GITHUB_EVENT_NAME"] = event
            errors = io.StringIO()
            with patch.dict(os.environ, env, clear=True), patch.object(
                subprocess, "check_output", return_value=same
            ), patch.object(subprocess, "run") as launch, contextlib.redirect_stderr(errors):
                assert plan.main([]) == 1
                assert "Coalesce this sync" in errors.getvalue()
                launch.assert_not_called()

        for response in ("invalid\ninvalid", "c" * 40 + "\n" + "d" * 40, subprocess.CalledProcessError(128, "git")):
            with patch.object(subprocess, "check_output", side_effect=[response]):
                fallback = build_selection(env)
                assert fallback.error and set(REGRESSION_GROUPS) <= set(fallback.groups)
        with patch.object(subprocess, "check_output") as lookup:
            for overrides in ({"CI_IMPACT_BASE_SHA": ""}, {"CI_IMPACT_HEAD_SHA": "HEAD"},
                              {"CI_VALIDATION_LEVEL": "release"}, {"GITHUB_EVENT_NAME": "workflow_dispatch"}):
                fallback = build_selection({**env, **overrides})
                assert fallback.error and set(REGRESSION_GROUPS) <= set(fallback.groups)
            path.write_text("\n")
            assert build_selection(env).check_ids == build_selection(
                {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": ""}
            ).check_ids
            lookup.assert_not_called()


def test_changed_file_input_is_bounded_and_rejects_traversal() -> None:
    with tempfile.TemporaryDirectory() as raw:
        path = Path(raw) / "files.txt"
        path.write_text("scripts/ci/../../outside.py\n", encoding="utf-8")
        selection = build_selection(
            {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES_FILE": str(path)}
        )
        assert selection.error and "non-canonical" in selection.error
        assert all(group in selection.groups for group in REGRESSION_GROUPS)
        path.write_bytes(b"x" * (MAX_CHANGED_BYTES + 1))
        oversized = build_selection(
            {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES_FILE": str(path)}
        )
    assert oversized.error and "exceeds" in oversized.error
    assert all(group in oversized.groups for group in REGRESSION_GROUPS)


def test_cli_commands_group_is_machine_readable_and_static() -> None:
    old = os.environ.copy()
    try:
        os.environ.pop("CI_CHANGED_FILES", None)
        os.environ.pop("CI_CHANGED_FILES_FILE", None)
        output: list[str] = []
        # Invoke the CLI in a subprocess to exercise its public JSON contract.
        result = subprocess.run(
            [sys.executable, str(ROOT / "scripts/ci/repo_governance_plan.py"), "--commands-group", "operations"],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        )
        output.extend(json.loads(result.stdout))
        assert output
        assert {"protected-pipeline-edits", "deploy-secret-coverage"} <= {
            item["id"] for item in output
        }
        assert all(isinstance(item["argv"], list) for item in output)
    finally:
        os.environ.clear()
        os.environ.update(old)


def test_runner_reports_every_failure_instead_of_stopping_early() -> None:
    checks = (
        Check("first-failure", (sys.executable, "-c", "raise SystemExit(7)")),
        Check("second-failure", (sys.executable, "-c", "raise SystemExit(9)")),
    )
    output_stream = io.StringIO()
    with contextlib.redirect_stderr(output_stream):
        status = _run_checks(checks)
    output = output_stream.getvalue()
    assert status == 1
    assert "first-failure (exit 7)" in output
    assert "second-failure (exit 9)" in output
    # Failed assertions collect; missing tools and process cancellation stop.
    from unittest.mock import patch
    for result in (-15, 124, 127, 130):
        with patch("repo_governance_plan.subprocess.run", return_value=subprocess.CompletedProcess([], result)) as run:
            with contextlib.redirect_stderr(io.StringIO()):
                assert _run_checks(checks) == (128 - result if result < 0 else result)
            assert run.call_count == 1


def test_runner_skips_protected_pipeline_edits_only_when_preflight_verified_pr() -> None:
    from unittest.mock import patch

    checks = (
        Check("protected-pipeline-edits", (sys.executable, "-c", "raise SystemExit(1)")),
        Check("protected-pipeline-selftest", (sys.executable, "-c", "raise SystemExit(0)")),
    )
    # Without the preflight flag, protected-pipeline-edits still runs and fails closed.
    with patch.dict(os.environ, {"GITHUB_EVENT_NAME": "pull_request"}, clear=False):
        os.environ.pop("CI_PROTECTED_PIPELINE_CHECKED_IN_PREFLIGHT", None)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            assert _run_checks(checks, max_workers=1) == 1
    # With the preflight flag on a non-PR event, it still executes normally (no silent skip).
    with patch.dict(
        os.environ,
        {
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "CI_PROTECTED_PIPELINE_CHECKED_IN_PREFLIGHT": "1",
        },
        clear=False,
    ):
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            assert _run_checks(checks, max_workers=1) == 1
    # With the preflight flag on a pull_request event, protected-pipeline-edits is skipped
    # while protected-pipeline-selftest still runs (both serial and parallel modes).
    with patch.dict(
        os.environ,
        {
            "GITHUB_EVENT_NAME": "pull_request",
            "CI_PROTECTED_PIPELINE_CHECKED_IN_PREFLIGHT": "1",
        },
        clear=False,
    ):
        for workers in (1, 2):
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(io.StringIO()):
                assert _run_checks(checks, max_workers=workers) == 0
            assert "verified in PR Base Policy preflight gate" in stdout.getvalue()
            assert "[governance:protected-pipeline-selftest]" in stdout.getvalue()


def test_local_preflight_preserves_ci_ownership_and_hosted_browser_boundary() -> None:
    from unittest.mock import patch
    source = ROOT / ".agents/skills/repo-operations/scripts/pre_pr_readiness.py"
    spec = importlib.util.spec_from_file_location("local_readiness", source)
    assert spec and spec.loader
    local = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(local)
    assert local._lanes([".github/workflows/ci.yml"], None) == (
        {"frontend": False, "backend": False}, None
    )
    assert local._lanes(["hushh-webapp/app/page.tsx"], None) == (
        {"frontend": True, "backend": False}, None
    )
    with patch.object(local, "_workflow_filters", side_effect=ValueError("unknown syntax")):
        lanes, warning = local._lanes(["new/runtime"], None)
        assert all(lanes.values()) and warning
    observed = []
    def run(argv, **kwargs):
        observed.append((argv, kwargs.get("env", {})))
        return {"ok": True}
    with tempfile.TemporaryDirectory() as raw, patch.object(local, "_run", side_effect=run), \
         patch.object(local, "_protected", return_value=(True, "approved")), \
         patch.dict(os.environ, {"CAPABILITY_GRAPH_BASE_REF": "origin/main"}):
        context = {"number": 1, "body": None, "author": "owner", "base_ref": "uat",
                   "base": "a" * 40, "head_ref": "fix/change", "head": "b" * 40,
                   "repository": "owner/repo", "files_path": Path(raw) / "files",
                   "files": ["hushh-webapp/app/page.tsx"], "lanes": {"frontend": True, "backend": True}}
        checks, _ = local._focused(None, context, Path(raw), stream=False)
        assert all(result["ok"] for result in checks.values())
    targeted = [env for argv, env in observed if argv[-1] == "web-targeted"]
    assert len(targeted) == 1 and targeted[0]["WEB_TARGETED_PART"] == "node"
    assert not any(argv[-1] == "integration" for argv, _ in observed)
    assert targeted[0]["CI_ACCOUNT_DELETION_CLIENT_OWNED"] == "0"
    for stage in ("governance", "web-core", "web-targeted", "web-full-suite", "protocol", "mcp-package"):
        command = "repo-governance-check.sh" if stage == "governance" else "orchestrate.sh"
        selected = [env for argv, env in observed
                    if (stage == "governance" and argv[-1].endswith(command)) or argv[-1] == stage]
        assert len(selected) == 1
        assert selected[0]["CAPABILITY_GRAPH_BASE_REF"] == context["base"]
    # The operator report must not instruct agents to run a retired required lane.
    context.update(branch="fix/change", url=None, lane_warning=None)
    output = io.StringIO()
    with patch.object(sys, "argv", ["pre-pr", "--base-ref", "main", "--json"]), \
         patch.object(local, "_context", return_value=context), \
         patch.object(local, "_focused", return_value=({"local": {"ok": True}}, [])), \
         contextlib.redirect_stdout(output):
        assert local.main() == 0
    report = json.loads(output.getvalue())
    assert "functional browser contracts" not in report["hosted_required"]
    assert report["browser_validation"] == "explicit diagnostic only; not executed locally"


def test_validation_results_collect_independent_failures_and_preserve_stops() -> None:
    helper = ROOT / "scripts/ci/validation-results.sh"
    sequence = """
set -euo pipefail
source "$1"
validation_check first bash -c 'echo first; exit 1'
validation_check second bash -c 'echo second; exit 2'
validation_check third bash -c 'echo third'
validation_finish
"""
    result = subprocess.run(["bash", "-c", sequence, "_", str(helper)], capture_output=True, text=True)
    assert result.returncode == 1
    assert "third" in result.stdout
    assert "first (exit 1)" in result.stderr and "second (exit 2)" in result.stderr
    for code in (124, 126, 127, 130, 143):
        script = f"""set -euo pipefail
source "$1"
validation_check interrupted bash -c 'exit {code}'
echo must-not-run
"""
        result = subprocess.run(["bash", "-c", script, "_", str(helper)], capture_output=True, text=True)
        assert result.returncode == code
        assert "must-not-run" not in result.stdout
    # An external script's prerequisite still stops its dependent command.
    script = """set -euo pipefail
source "$1"
validation_check fixture bash -e -c 'false; echo unsafe-dependent'
validation_check independent bash -c 'echo independent'
validation_finish
"""
    result = subprocess.run(["bash", "-c", script, "_", str(helper)], capture_output=True, text=True)
    assert result.returncode == 1
    assert "unsafe-dependent" not in result.stdout and "independent" in result.stdout

    # One stale offline fixture must not hide the next environment failure.
    spec = importlib.util.spec_from_file_location("environment_failure_collection",
        ROOT / "scripts/ci/test_verify_deployment_environment_governance.py")
    environment = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(environment)
    seen = []
    for name in vars(environment).copy():
        if name.startswith("test_"):
            setattr(environment, name, lambda name=name: seen.append(name))
    def failed():
        seen.append("first-failed")
        raise KeyError("intentional offline regression")
    environment.test_exact_branch_inventory_refuses_wildcards_and_incomplete_reads = failed
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        assert environment.main() == 1
    assert "first-failed" in seen
    assert "test_capacity_clock_refuses_to_queue_before_its_wait" in seen


def test_generated_mirrors_recompute_contracts_without_selecting_controller_regressions():
    import repo_governance_plan as plan
    for path in plan.GENERATED_MIRROR_INPUTS:
        selection = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path})
        assert selection.error is None
        assert selection.groups == ()
        assert {"capability-graph-integrity", "route-index-integrity", "route-index-reader"} <= set(selection.check_ids)
        assert "release-controller-contracts" not in selection.check_ids
    ordinary = build_selection({"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": "docs/README.md"})
    assert not plan.GENERATED_MIRROR_CHECKS.intersection(ordinary.check_ids)


def test_local_env_and_runtime_scripts_are_controller_owned() -> None:
    for path in (
        "scripts/env/bootstrap_profiles.sh",
        "scripts/env/runtime_profile_lib.sh",
        "scripts/env/local_runtime_parity.py",
        "scripts/runtime/run_proxy_local.sh",
        "scripts/runtime/run_backend_local.sh",
    ):
        selection = build_selection(
            {"CI_VALIDATION_LEVEL": "focused", "CI_CHANGED_FILES": path}
        )
        assert selection.error is None, path
        assert selection.groups == ("controller",), path
        assert "local-runtime-contracts" in selection.check_ids, path


def test_parallel_runner_preserves_order_serial_isolation_and_cancellation() -> None:
    import repo_governance_plan as plan

    with tempfile.TemporaryDirectory() as raw:
        marker_dir = Path(raw)
        # Prove two parallel checks genuinely overlap before either finishes,
        # while the SERIAL_CHECK_IDS check starts strictly after both finish.
        barrier_code = (
            "from pathlib import Path; import sys, time; "
            "d = Path(sys.argv[1]); me = sys.argv[2]; other = sys.argv[3]; "
            "(d / f'{me}.started').touch(); "
            "deadline = time.monotonic() + 5.0\n"
            "while not (d / f'{other}.started').exists() and time.monotonic() < deadline: time.sleep(0.02)\n"
            "assert (d / f'{other}.started').exists(), 'parallel checks did not overlap'; "
            "(d / f'{me}.done').touch(); raise SystemExit(int(sys.argv[4]))"
        )
        serial_code = (
            "from pathlib import Path; import sys; d = Path(sys.argv[1]); "
            "assert (d / 'a.done').exists() and (d / 'b.done').exists(), 'serial check overlapped parallel batch'; "
            "raise SystemExit(5)"
        )
        checks = (
            Check("web-lane-partition", (sys.executable, "-c", serial_code, raw)),
            Check("first-parallel", (sys.executable, "-c", barrier_code, raw, "a", "b", "7")),
            Check("second-parallel", (sys.executable, "-c", barrier_code, raw, "b", "a", "9")),
        )
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = _run_checks(checks, max_workers=2)
        assert status == 1
        err_text = err.getvalue()
        # Canonical order matches input order (web-lane-partition, first-parallel, second-parallel).
        i0 = err_text.index("web-lane-partition (exit 5)")
        i1 = err_text.index("first-parallel (exit 7)")
        i2 = err_text.index("second-parallel (exit 9)")
        assert i0 < i1 < i2, err_text

        # Interrupt code (>=124) stops queued work and skips serial tail.
        serial_ran = marker_dir / "serial.ran"
        cancel_checks = (
            Check("interrupt-now", (sys.executable, "-c", "raise SystemExit(130)")),
            Check("web-lane-partition", (sys.executable, "-c", f"from pathlib import Path; Path({str(serial_ran)!r}).touch()")),
        )
        err2 = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err2):
            assert _run_checks(cancel_checks, max_workers=2) == 130
        assert not serial_ran.exists()
        assert "Governance interrupted: interrupt-now (exit 130)" in err2.getvalue()

    # Execution-only PYTEST_ADDOPTS keeps --plan argv untouched while enabling
    # RAM-aware xdist scaling (3 workers <= 10 GiB, 6 workers >= 20 GiB).
    controller = next(c for c in CHECKS if c.check_id == "release-controller-contracts")
    assert "-n" not in controller.argv
    from unittest.mock import patch
    with patch.object(plan.os, "cpu_count", return_value=8), patch.object(
        plan, "_host_memory_gib", return_value=8.0
    ):
        low_ram_env = plan._check_env(
            controller, {"HUSSH_CI_COMPUTE": "cloudbuild"}, parallel_pytest=True
        )
        assert low_ram_env.get("PYTEST_ADDOPTS") == "-n 3 --dist=loadfile"
        assert plan._governance_workers({"HUSSH_CI_COMPUTE": "cloudbuild"}) == 3
        assert plan._governance_workers({"GITHUB_ACTIONS": "true"}) == 3
    with patch.object(plan.os, "cpu_count", return_value=4), patch.object(
        plan, "_host_memory_gib", return_value=16.0
    ):
        gh_env = plan._check_env(controller, {"GITHUB_ACTIONS": "true"}, parallel_pytest=True)
        assert gh_env.get("PYTEST_ADDOPTS") == "-n 3 --dist=loadfile"
        assert plan._governance_workers({"GITHUB_ACTIONS": "true"}) == 4
    with patch.object(plan.os, "cpu_count", return_value=16), patch.object(
        plan, "_host_memory_gib", return_value=64.0
    ):
        cb_env = plan._check_env(
            controller, {"HUSSH_CI_COMPUTE": "cloudbuild"}, parallel_pytest=True
        )
        assert cb_env.get("PYTEST_ADDOPTS") == "-n 6 --dist=loadfile"
        assert plan._governance_workers({"HUSSH_CI_COMPUTE": "cloudbuild"}) == 6
    preserved = plan._check_env(controller, {"PYTEST_ADDOPTS": "-n 4"}, parallel_pytest=True)
    assert preserved.get("PYTEST_ADDOPTS") == "-n 4"
    # ci-compute-mirror keeps its canonical uv argv in --plan, while execution
    # resolves directly to consent-protocol/.venv/bin/python when synced.
    mirror = next(c for c in CHECKS if c.check_id == "ci-compute-mirror")
    assert mirror.argv[:6] == ("uv", "run", "--frozen", "--project", "consent-protocol", "python")
    resolved_mirror = plan._resolve_exec_argv(mirror.argv)
    if (ROOT / "consent-protocol/.venv/bin/python").is_file():
        assert resolved_mirror[0] == str(ROOT / "consent-protocol/.venv/bin/python")
        assert resolved_mirror[1:] == mirror.argv[6:]
    assert plan._governance_workers({"CI_GOVERNANCE_WORKERS": "3"}) == 3
    try:
        plan._governance_workers({"CI_GOVERNANCE_WORKERS": "0"})
    except ValueError:
        pass
    else:
        raise AssertionError("CI_GOVERNANCE_WORKERS=0 must be rejected")


def main() -> int:
    tests = (
        test_generated_mirrors_recompute_contracts_without_selecting_controller_regressions,
        test_local_env_and_runtime_scripts_are_controller_owned,
        test_hosted_protocol_ownership_removes_only_whole_module_duplicates,
        test_local_preflight_preserves_ci_ownership_and_hosted_browser_boundary,
        test_unconfigured_local_run_preserves_diagnostic_plan,
        test_focused_selection_runs_only_known_affected_regression_groups,
        test_explicit_ci_control_scripts_are_controller_owned,
        test_production_emergency_authority_test_selects_controller_owner,
        test_restoration_fixture_paths_select_controller_owner_and_history_consumers,
        test_known_product_path_does_not_expand_critical_groups,
        test_hyphenated_memory_gate_has_the_same_controller_owner_as_its_tests,
        test_local_verification_scripts_select_controller_checks,
        test_affected_unit_selector_test_is_a_controller_owner,
        test_release_always_adds_core_authority_checks_and_only_affected_regressions,
        test_recovery_selects_main_controllers_without_replacing_the_application_delta,
        test_bad_or_missing_change_list_fails_conservatively,
        test_verified_empty_sync_fails_before_launching_governance,
        test_changed_file_input_is_bounded_and_rejects_traversal,
        test_cli_commands_group_is_machine_readable_and_static,
        test_runner_reports_every_failure_instead_of_stopping_early,
        test_parallel_runner_preserves_order_serial_isolation_and_cancellation,
        test_validation_results_collect_independent_failures_and_preserve_stops,
    )
    for test in tests:
        test()
        print(f"ok {test.__name__}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
