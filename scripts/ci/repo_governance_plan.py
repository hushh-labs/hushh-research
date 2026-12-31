#!/usr/bin/env python3
"""Select and run repository governance checks without discovering a diff."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Mapping, Sequence


ROOT = Path(__file__).resolve().parents[2]
MAX_CHANGED_BYTES = 1024 * 1024
MAX_CHANGED_PATHS = 16384
MAX_PATH_BYTES = 2048
REGRESSION_GROUPS = ("controller", "retention", "agent")
VALID_LEVELS = ("focused", "release", "diagnostic")
ACCOUNT_DELETION_TESTS = (
    "scripts/ci/test_stranded_recovery.py",
    "scripts/ci/test_dark_lifecycle_review.py",
    "scripts/ci/test_verify_dark_schema.py",
    "scripts/ci/test_verify_dark_inventory.py",
    "scripts/ci/test_qualify_dark_lifecycle.py",
    "consent-protocol/tests/test_account_deletion_release_workflow.py",
)
RELEASE_CONTROLLER_TESTS = (
    "consent-protocol/tests/test_secret_metadata_inventory.py",
    "consent-protocol/tests/test_managed_provider_collection.py",
    "consent-protocol/tests/test_ci_status_gate_fails_closed.py",
    "consent-protocol/tests/test_testflight_backend_provenance_runs_before_macos.py",
    "consent-protocol/tests/test_pwm_runtime_probe.py",
    "consent-protocol/tests/scripts/test_trust_failure_verdict.py",
    "consent-protocol/tests/scripts/test_probe_drive_activity_planner.py",
    "consent-protocol/tests/scripts/test_readiness_exam_runner.py",
    "consent-protocol/tests/test_vertex_capability_probe.py",
    "consent-protocol/tests/scripts/test_managed_provider_receipt.py",
    "consent-protocol/tests/test_capability_graph_gate_compares_against_base.py",
    "consent-protocol/tests/test_capability_graph_dev_phone_history.py",
    "consent-protocol/tests/test_location_workflow_compatibility.py",
    "consent-protocol/tests/test_runtime_config_retention.py",
    "consent-protocol/tests/test_plg_deploy_bindings.py",
    "consent-protocol/tests/test_azure_runtime_config_wiring.py",
    "consent-protocol/tests/test_nws_nearby_runtime_config_wiring.py",
    "consent-protocol/tests/test_runtime_settings_maps.py",
    "consent-protocol/tests/test_uat_application_selection.py",
    "consent-protocol/tests/test_direct_uat_acceptance.py",
    "consent-protocol/tests/test_advisors_runtime_config_wiring.py",
    "consent-protocol/tests/test_cloudbuild_step_arg_limit.py",
    "consent-protocol/tests/test_dark_sandbox_route.py",
    "consent-protocol/tests/test_dev_release_classification.py",
    "consent-protocol/tests/test_frontend_prebuilt_image_contract.py",
    "consent-protocol/tests/test_hushh_tech_runtime_config.py",
    "consent-protocol/tests/test_insurance_agents_runtime_config_wiring.py",
    "consent-protocol/tests/test_one_location_read_only_runtime_config.py",
    "consent-protocol/tests/test_pkm_answer_config.py",
    "consent-protocol/tests/test_account_generation_admission_deploy.py",
    "consent-protocol/tests/test_azure_pod_release_publish_step.py",
    "consent-protocol/tests/test_calendar_followup_scheduler_contract.py",
    "consent-protocol/tests/test_cloud_run_image_resolution.py",
    "consent-protocol/tests/test_commerce_preview_bootstrap.py",
    "consent-protocol/tests/test_commerce_preview_target.py",
    "consent-protocol/tests/test_curated_connector_deploy_wiring.py",
    "consent-protocol/tests/test_deploy_sha_gate_payload_size.py",
    "consent-protocol/tests/test_dev_candidate_gate.py",
    "consent-protocol/tests/test_drive_scheduler_set_snapshot.py",
    "consent-protocol/tests/test_drive_v1_worker_lane.py",
    "consent-protocol/tests/test_drive_work_drain_scheduler_contract.py",
    "consent-protocol/tests/test_drive_worker_release_rollback.py",
    "consent-protocol/tests/test_prod_drive_deploy_contract.py",
    "consent-protocol/tests/test_protected_document_release_contract.py",
    "consent-protocol/tests/test_database_connection_ceiling.py",
    "consent-protocol/tests/test_feed_stream_capacity_contract.py",
    "consent-protocol/tests/test_gmail_information_request_release_contract.py",
    "consent-protocol/tests/test_hushh_tech_client_migration.py",
    "consent-protocol/tests/test_kai_analyze_durable_run_store_deploy_parity.py",
    "consent-protocol/tests/test_one_wallet_card_deploy_parity.py",
    "consent-protocol/tests/test_phone_schema_legacy_job.py",
    "consent-protocol/tests/test_pkm_v7_recovery_migration.py",
    "consent-protocol/tests/test_plg_qualification_producer.py",
    "consent-protocol/tests/test_plg_qualification_bootstrap.py",
    "consent-protocol/tests/test_plg_qualification_acceptance.py",
    "consent-protocol/tests/test_plg_qualification_candidate.py",
    "consent-protocol/tests/test_scheduled_mail_scheduler_contract.py",
    "consent-protocol/tests/test_uat_connector_rollout_contract.py",
    "consent-protocol/tests/test_uat_deploy_no_traffic_contract.py",
    "consent-protocol/tests/test_uat_frontend_image_handoff.py",
    "consent-protocol/tests/test_uat_kai_regression_smoke.py",
    "consent-protocol/tests/test_dco_history_sync.py",
    "consent-protocol/tests/test_managed_vertex_readiness_script.py",
    "consent-protocol/tests/test_one_chat_service_only_release.py",
    "consent-protocol/tests/test_deployment_security.py",
    "consent-protocol/tests/test_native_ship_artifact_workflows.py",
    "consent-protocol/tests/test_uat_backend_image_promotion.py",
    "consent-protocol/tests/test_predecessor_acceptance_contract.py",
    "consent-protocol/tests/scripts/test_readiness_exam_measurement.py",
    "consent-protocol/tests/scripts/test_readiness_exam_premerge.py",
)
RESTORATION_FIXTURE_INPUTS = frozenset(
    {
        ".github/workflows/deploy-production.yml",
        "consent-protocol/scripts/verify_managed_vertex_runtime.py",
        "consent-protocol/tests/helpers/production_runtime_profile.py",
        "consent-protocol/tests/helpers/production_release_tools.py",
        "consent-protocol/tests/test_production_restoration_operation.py",
    }
)
RESTORATION_FIXTURE_TESTS = (
    "consent-protocol/tests/test_production_restoration_operation.py",
    "consent-protocol/tests/test_phone_schema_origin.py",
    "consent-protocol/tests/test_phone_schema_history_compatibility.py",
    "consent-protocol/tests/test_phone_schema_job_history.py",
    "consent-protocol/tests/test_phone_schema_qualification.py",
)


@dataclass(frozen=True)
class Check:
    check_id: str
    argv: tuple[str, ...]
    groups: frozenset[str] = frozenset()
    diagnostic_only: bool = False


def _check(
    check_id: str, *argv: str, groups: Sequence[str] = (), diagnostic: bool = False
) -> Check:
    return Check(check_id, tuple(argv), frozenset(groups), diagnostic)


# Kept in the same order as the former governance entrypoint. Checks without a
# regression group remain in the focused baseline; non-blocking hygiene is
# diagnostic-only, and the named regression groups are selected by changed path.
CHECKS = (
    _check(
        "email-risk-artifact-integrity",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-c",
        """import json, sys
from pathlib import Path
sys.path.insert(0, 'consent-protocol')
from hushh_mcp.services.email_auth.domain_policy import RiskSnapshot
manifest = Path('consent-protocol/config/email-auth/risk-manifest.json')
value = json.loads(manifest.read_text())
if value['file'] != 'disposable-domains.txt' or value['license'] != 'LICENSE-disposable-domains.txt':
    raise ValueError('Email risk manifest refers to an unowned input')
if not (manifest.parent / value['license']).is_file():
    raise ValueError('Email risk snapshot licence is missing')
RiskSnapshot.load(str(manifest))
""",
        groups=("controller",),
    ),
    _check(
        "email-risk-policy-contracts",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "consent-protocol/tests/services/test_email_auth_postgres.py::test_domain_admission_requires_usable_safe_mail_route",
        "consent-protocol/tests/services/test_email_auth_postgres.py::test_required_risk_expiry_must_be_finite",
        groups=("controller",),
    ),
    _check(
        "capability-graph-integrity",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "consent-protocol/scripts/generate_capability_graph.py",
        "--check",
        groups=("controller",),
    ),
    _check(
        "route-index-integrity",
        "node",
        "--input-type=module",
        "-e",
        "process.chdir('hushh-webapp'); process.argv.push('--check'); await import('./hushh-webapp/scripts/voice/generate-route-orchestration-index.mjs');",
    ),
    _check(
        "route-index-reader",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "consent-protocol/tests/test_route_orchestration_index.py",
    ),
    _check(
        "release-controller-contracts",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        *RELEASE_CONTROLLER_TESTS,
        groups=("controller",),
    ),
    _check(
        "skill-lint",
        "python3",
        ".agents/skills/skill-authoring/scripts/skill_lint.py",
        diagnostic=True,
    ),
    # Vendor discovery and new package instructions can appear under any product path.
    _check("agent-map-integrity", "python3", "scripts/ci/test_agent_map_integrity.py"),
    _check(
        "agent-orchestration",
        "python3",
        ".agents/skills/agent-orchestration-governance/scripts/agent_orchestration_check.py",
        groups=("agent",),
    ),
    _check(
        "agent-orchestration-selftest",
        "python3",
        ".agents/skills/agent-orchestration-governance/scripts/agent_orchestration_check.py",
        "--self-test",
        groups=("agent",),
    ),
    _check(
        "memory-judge-contracts",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "consent-protocol/tests/test_memory_judge.py",
        groups=("agent",),
    ),
    _check(
        "architecture-fitness-selftest",
        "python3",
        ".agents/skills/repo-context/scripts/architecture_fitness.py",
        "--self-test",
        diagnostic=True,
    ),
    _check(
        "architecture-fitness-baseline",
        "python3",
        ".agents/skills/repo-context/scripts/architecture_fitness.py",
        "--baseline",
        "docs/development/quality/architecture-fitness-baseline.json",
        "--limit",
        "20",
        diagnostic=True,
    ),
    _check(
        "pr-governance-sections",
        "python3",
        "scripts/ci/verify-pr-governance-sections.py",
        groups=("operations",),
    ),
    _check(
        "worktree-hygiene",
        "python3",
        "scripts/ci/test_worktree_hygiene.py",
        groups=("operations",),
    ),
    _check(
        "pr-inbox", "python3", "scripts/ci/test_pr_inbox.py", groups=("operations",)
    ),
    _check(
        "ci-compute-mirror",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "unittest",
        "scripts.ci.test_ci_compute_backend",
        "scripts.ci.test_cloudbuild_cache",
        "scripts.ci.test_cloudbuild_telemetry",
        "scripts.ci.test_cloudbuild_spend",
        "scripts.ci.test_cloudbuild_reaper",
        groups=("operations",),
    ),
    _check(
        "governance-plan-selection",
        "python3",
        "scripts/ci/test_repo_governance_plan.py",
        groups=("operations",),
    ),
    _check(
        "protected-pipeline-edits",
        "python3",
        "scripts/ci/verify-protected-pipeline-edits.py",
        groups=("operations",),
    ),
    _check(
        "protected-pipeline-selftest",
        "python3",
        "scripts/ci/verify-protected-pipeline-edits.py",
        "--self-test",
        groups=("operations",),
    ),
    _check(
        "protected-behavior-tests",
        "python3",
        "scripts/ci/verify-protected-behavior-tests.py",
        groups=("operations",),
    ),
    _check(
        "protected-behavior-selftest",
        "python3",
        "scripts/ci/verify-protected-behavior-tests.py",
        "--self-test",
        groups=("operations",),
    ),
    _check(
        "live-memory-source",
        "python3",
        "scripts/ci/live-memory-source-gate.py",
        groups=("operations",),
    ),
    _check(
        "live-memory-source-selftest",
        "python3",
        "scripts/ci/live-memory-source-gate.py",
        "--self-test",
        groups=("operations",),
    ),
    _check(
        "live-memory-pr-context",
        "python3",
        "scripts/ci/test_live_memory_pr_context.py",
        groups=("operations",),
    ),
    _check(
        "github-security-authority",
        "python3",
        "scripts/ci/test_github_security_authority.py",
        groups=("operations",),
    ),
    _check(
        "github-security-receipt",
        "python3",
        "scripts/ci/test_github_security_receipt.py",
        groups=("operations",),
    ),
    _check(
        "comment-secret-guard",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "scripts/ci/test_comment_secret_guard.py",
        "scripts/ci/test_pr_review_routing_workflow.py",
        "scripts/ci/test_auto_deploy_rings.py",
        groups=("controller", "operations"),
    ),
    _check(
        "arc-spot-runner-config",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "scripts/ci/test_arc_spot_runner_config.py",
        groups=("controller", "operations"),
    ),
    _check(
        "agui-client-pins",
        "python3",
        "scripts/ops/test_verify_agui_agent_chat_contract.py",
        groups=("agent",),
    ),
    _check(
        "pr-base-policy",
        "python3",
        "scripts/ci/verify-pr-base-policy.py",
        "--self-test",
        groups=("operations",),
    ),
    _check(
        "pr-base-policy-tests",
        "python3",
        "scripts/ci/test_verify_pr_base_policy.py",
        groups=("controller", "operations"),
    ),
    _check(
        "queue-combined-authority",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "scripts/ci/test_queue_combined_result.py",
        "scripts/ci/test_emergency_merge.py",
        "scripts/ci/test_review_dismissal_authority.py",
        "scripts/ci/test_qualify_akshat_sandbox_deploy_source.py",
        groups=("controller",),
    ),
    _check(
        "queue-entry-reuse",
        "python3",
        "scripts/ci/verify-queue-entry-reuses-pr-validation.py",
        "--self-test",
        groups=("operations",),
    ),
    _check(
        "branch-governance-docs",
        "python3",
        "scripts/ci/verify-branch-governance-doc-consistency.py",
        diagnostic=True,
    ),
    _check(
        "branch-governance-docs-selftest",
        "python3",
        "scripts/ci/verify-branch-governance-doc-consistency.py",
        "--self-test",
        diagnostic=True,
    ),
    _check(
        "deployment-environment-governance",
        "python3",
        "scripts/ci/test_verify_deployment_environment_governance.py",
        groups=("controller", "release", "operations"),
    ),
    _check(
        "release-cadence",
        "python3",
        "scripts/ci/test_release_cadence.py",
        groups=("controller", "release"),
    ),
    _check(
        "release-version-control",
        "python3",
        "scripts/ci/test_release_version_control.py",
        groups=("controller", "release"),
    ),
    _check(
        "release-control-center-sync",
        "python3",
        "scripts/ci/test_release_control_center_sync.py",
        groups=("controller", "release"),
    ),
    _check(
        "release-version-parity",
        "python3",
        "scripts/ci/release_version_control.py",
        "verify-versions",
    ),
    _check(
        "android-build-number",
        "python3",
        "scripts/ci/test_resolve_android_build_number.py",
        groups=("controller", "release"),
    ),
    _check(
        "release-cadence-qualification",
        "python3",
        "scripts/ci/test_release_cadence_qualification.py",
        groups=("controller", "release"),
    ),
    _check(
        "production-recovery-ci",
        "python3",
        "scripts/ci/test_production_recovery_ci.py",
        groups=("controller", "release"),
    ),
    _check(
        "uat-exact-ci",
        "python3",
        "scripts/ci/test_uat_exact_ci.py",
        groups=("controller", "release"),
    ),
    _check(
        "uat-pr-scope",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "scripts/ci/test_uat_pr_scope.py",
        groups=("controller", "release"),
    ),
    _check(
        "release-cadence-maintenance",
        "python3",
        "scripts/ci/test_release_cadence_maintenance.py",
        groups=("controller",),
    ),
    _check(
        "local-ci-window",
        "python3",
        "scripts/ci/test_watch_ci_window.py",
        groups=("controller",),
    ),
    _check(
        "release-cadence-monitor",
        "python3",
        "scripts/ci/test_release_cadence_monitor.py",
        groups=("controller",),
    ),
    _check(
        "release-cadence-checkpoint",
        "python3",
        "scripts/ci/test_release_cadence_checkpoint.py",
        groups=("controller",),
    ),
    _check(
        "protocol-ci-parity",
        "bash",
        "scripts/ci/verify-protocol-ci-parity.sh",
        "--self-test",
        groups=("operations",),
    ),
    _check(
        "protocol-manifest-transport",
        "python3",
        "scripts/ci/test_protocol_manifest_transport.py",
        groups=("operations",),
    ),
    _check(
        "governance-teams",
        "python3",
        "scripts/ci/test_apply_governance_teams.py",
        groups=("controller",),
    ),
    _check(
        "resolve-deploy-scope",
        "python3",
        "scripts/ci/test_resolve_deploy_scope.py",
        groups=("controller", "release", "operations"),
    ),
    _check(
        "cloudrun-retention",
        "python3",
        "scripts/ci/test_cloudrun_retention.py",
        groups=("retention",),
    ),
    _check(
        "uat-per-revision-drain",
        "python3",
        "scripts/ci/test_uat_per_revision_drain.py",
        groups=("retention",),
    ),
    _check(
        "pending-uat-retention",
        "python3",
        "scripts/ci/test_pending_uat_retention_state.py",
        groups=("retention",),
    ),
    _check(
        "retention-preflight-checkpoint",
        "python3",
        "scripts/ci/test_retention_preflight_checkpoint.py",
        groups=("retention",),
    ),
    _check(
        "retention-error-diagnostics",
        "python3",
        "scripts/ci/test_retention_error_diagnostics.py",
        groups=("retention",),
    ),
    _check(
        "retention-preparing",
        "python3",
        "scripts/ci/test_retention_preparing.py",
        groups=("retention",),
    ),
    _check(
        "retention-preflight-evidence",
        "python3",
        "scripts/ci/test_retention_preflight_evidence.py",
        groups=("retention",),
    ),
    _check(
        "retention-production-evidence",
        "python3",
        "scripts/ci/test_retention_production_evidence.py",
        groups=("retention",),
    ),
    _check(
        "retention-production-clock",
        "python3",
        "scripts/ci/test_retention_production_clock_evidence.py",
        groups=("retention",),
    ),
    _check(
        "retention-uat-guard",
        "python3",
        "scripts/ci/test_retention_uat_guard_evidence.py",
        groups=("retention",),
    ),
    _check(
        "wait-uat-capacity",
        "python3",
        "scripts/ci/test_wait_uat_capacity.py",
        groups=("retention",),
    ),
    _check(
        "runtime-capacity-budget",
        "python3",
        "scripts/ci/test_runtime_capacity_budget.py",
        groups=("retention",),
    ),
    _check(
        "runtime-capacity-uat-health",
        "python3",
        "scripts/ci/test_runtime_capacity_uat_health_job.py",
        groups=("retention",),
    ),
    _check(
        "runtime-capacity-inventory",
        "python3",
        "scripts/ci/test_runtime_capacity_inventory.py",
        groups=("retention",),
    ),
    _check(
        "runtime-capacity-volume",
        "python3",
        "scripts/ci/test_runtime_capacity_volume.py",
        groups=("retention",),
    ),
    _check(
        "runtime-capacity-isolated",
        "python3",
        "scripts/ci/test_runtime_capacity_isolated.py",
        groups=("retention",),
    ),
    _check(
        "runtime-capacity-route-secrets",
        "python3",
        "scripts/ci/test_runtime_capacity_route_secrets.py",
        groups=("retention",),
    ),
    _check(
        "production-capacity-bridge",
        "python3",
        "scripts/ci/test_production_capacity_bridge.py",
        groups=("retention",),
    ),
    _check(
        "production-capacity-recovery",
        "python3",
        "scripts/ci/test_production_capacity_recovery.py",
        groups=("retention",),
    ),
    _check(
        "production-verification",
        "python3",
        "scripts/ci/test_production_verification.py",
        groups=("controller", "release"),
    ),
    _check(
        "production-verification-workflow",
        "python3",
        "scripts/ci/test_production_verification_workflow.py",
        groups=("controller", "release"),
    ),
    _check(
        "production-emergency-authority",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "consent-protocol/tests/test_production_emergency.py",
        groups=("controller",),
    ),
    _check(
        "production-restoration-fixture-owner",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        *RESTORATION_FIXTURE_TESTS,
        groups=("controller",),
    ),
    _check(
        "uat-deploy-parallelism",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "consent-protocol/tests/test_uat_deploy_parallelism.py",
        groups=("controller",),
    ),
    _check(
        "account-deletion-release-workflow",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        *ACCOUNT_DELETION_TESTS,
        groups=("controller",),
    ),
    _check(
        "passkey-domain-associations",
        "python3",
        "scripts/ci/test_verify_passkey_domain_associations.py",
        groups=("controller",),
    ),
    _check(
        "prod-places-readiness",
        "python3",
        "scripts/ci/test_verify_prod_places_readiness.py",
        groups=("controller",),
    ),
    _check(
        "uat-verification-plan",
        "python3",
        "scripts/ci/test_resolve_uat_verification_plan.py",
    ),
    _check(
        "change-aware-verification-wiring",
        "python3",
        "scripts/ci/test_change_aware_verification_wiring.py",
    ),
    _check("main-sync", "python3", "scripts/ci/test_check_main_sync.py"),
    _check(
        "sync-base-regenerate", "python3", "scripts/ci/test_sync_base_regenerate.py"
    ),
    _check(
        "database-lane-selection",
        "python3",
        "scripts/ci/test_database_lane_selection.py",
    ),
    _check(
        "owner-route-selection", "python3", "scripts/ci/test_owner_route_selection.py"
    ),
    _check(
        "backend-test-selection", "python3", "scripts/ci/test_backend_test_selection.py"
    ),
    _check("ui-contract-gate", "python3", "scripts/ci/test_ui_contract_gate.py"),
    _check("web-lane-partition", "python3", "scripts/ci/test_web_ci_lane_partition.py"),
    _check(
        "local-dependency-reuse",
        "node",
        "--test",
        "scripts/ci/test_reuse_local_node_modules.mjs",
        groups=("controller",),
    ),
    _check(
        "affected-tests-selector-contract",
        "node",
        "--test",
        "hushh-webapp/scripts/testing/affected-tests.test.mjs",
        groups=("controller", "operations"),
    ),
    _check(
        "local-runtime-contracts",
        "python3",
        "-m",
        "unittest",
        "scripts/runtime/test_run_backend_local_proxy_handoff.py",
        "scripts/runtime/test_run_local_fast.py",
        "scripts/env/test_local_bootstrap_and_proxy_parity.py",
        groups=("controller", "operations"),
    ),
    _check(
        "pkm-upgrade-gate-scope", "python3", "scripts/ci/test_pkm_upgrade_gate_scope.py"
    ),
    _check(
        "deploy-identity-provenance-record",
        "python3",
        "scripts/ci/verify-deploy-identity-provenance.py",
        "--record-only",
        groups=("operations",),
    ),
    _check(
        "deploy-identity-provenance",
        "python3",
        "scripts/ci/test_verify_deploy_identity_provenance.py",
        groups=("operations",),
    ),
    _check(
        "private-native-artifact",
        "python3",
        "scripts/ci/test_private_native_artifact.py",
    ),
    _check(
        "ios-appstore-dispatch",
        "node",
        "--test",
        "scripts/release/dispatch-ios-appstore.test.mjs",
    ),
    _check(
        "android-store-dispatch",
        "node",
        "--test",
        "scripts/release/dispatch-android-playstore.test.mjs",
    ),
    _check(
        "ios-build-number", "python3", "scripts/ci/test_resolve_ios_build_number.py"
    ),
    _check(
        "ci-path-ownership",
        "uv",
        "run",
        "--frozen",
        "--project",
        "consent-protocol",
        "python",
        "-m",
        "pytest",
        "-q",
        "consent-protocol/tests/test_ci_path_filters_cover_lane_scripts.py",
        "consent-protocol/tests/test_ios_lane_path_filter_covers_native_test_surfaces.py",
        groups=("controller",),
    ),
    _check("ci-cache-scopes", "python3", "scripts/ci/test_ci_cache_scopes.py"),
    _check("docs-verify", "./bin/hushh", "docs", "verify", diagnostic=True),
    _check(
        "data-model-audit", "./bin/hushh", "codex", "data-model-audit", diagnostic=True
    ),
    _check(
        "runtime-topology-index",
        "python3",
        "scripts/ops/generate_runtime_topology_index.py",
        "--check",
        diagnostic=True,
    ),
    _check(
        "apache-license-surface", "python3", "scripts/licenses/verify_apache_surface.py"
    ),
    _check(
        "runtime-config-contract",
        "python3",
        "scripts/ci/verify-runtime-config-contract.py",
        groups=("operations",),
    ),
    _check(
        "agent-fleet-audit",
        "python3",
        ".agents/skills/agent-orchestration-governance/scripts/agent_fleet_audit.py",
        "--text",
        diagnostic=True,
    ),
    _check(
        "agent-router-smoke",
        "python3",
        ".agents/skills/agent-orchestration-governance/scripts/agent_router_smoke.py",
        diagnostic=True,
    ),
    _check(
        "trigger-evals",
        "python3",
        ".agents/skills/skill-authoring/scripts/trigger_evals.py",
        diagnostic=True,
    ),
    _check(
        "trigger-eval-tests",
        "python3",
        ".agents/skills/skill-authoring/scripts/test_trigger_evals.py",
        diagnostic=True,
    ),
    _check(
        "compact-kernel-smoke",
        "python3",
        ".agents/skills/skill-authoring/scripts/compact_kernel_smoke.py",
        diagnostic=True,
    ),
    _check(
        "route-check",
        "python3",
        ".agents/routing/scripts/route.py",
        "--check",
        diagnostic=True,
    ),
    _check(
        "route-request-tests",
        "python3",
        ".agents/routing/scripts/test_route_requests.py",
        groups=("agent",),
    ),
    _check(
        "client-env-parity",
        "bash",
        ".agents/skills/client-env-parity/check.sh",
        groups=("operations",),
    ),
    _check(
        "db-release-contract",
        "./bin/hushh",
        "db",
        "verify-release-contract",
        groups=("operations",),
    ),
    _check(
        "db-production-posture",
        "./bin/hushh",
        "db",
        "report-prod-posture",
        groups=("operations",),
    ),
    _check(
        "deploy-secret-coverage",
        "python3",
        "scripts/ci/check-deploy-secret-coverage.py",
        groups=("operations",),
    ),
)


OPERATIONS_IDS = frozenset(
    check.check_id for check in CHECKS if "operations" in check.groups
)
RELEASE_IDS = frozenset(check.check_id for check in CHECKS if "release" in check.groups)
REGRESSION_IDS = {
    group: frozenset(check.check_id for check in CHECKS if group in check.groups)
    for group in REGRESSION_GROUPS
}
DIAGNOSTIC_IDS = frozenset(check.check_id for check in CHECKS if check.diagnostic_only)

KNOWN_ROOTS = frozenset(
    {
        ".agents",
        ".github",
        ".githooks",
        "LICENSES",
        "archive",
        "artifacts",
        "bin",
        "clawhub",
        "config",
        "consent-protocol",
        "contracts",
        "data",
        "deploy",
        "docs",
        "hushh-webapp",
        "ios",
        "android",
        "packages",
        "scripts",
        "tests",
        # Recognize removal of retired root skillsagentic/ bundles during branch syncs.
        "skillsagentic",
    }
)
KNOWN_ROOT_FILES = frozenset(
    {
        ".gcloudignore",
        ".gitattributes",
        ".gitignore",
        ".gitleaks.toml",
        ".gitleaksignore",
        "AGENTS.md",
        "LICENSE",
        "LICENSES",
        "Makefile",
        "NOTICE",
        "README.md",
        "llms.txt",
        # Recognize removal of retired, tracked documentation generators.
        "hussh-mega-map.gen.py",
        "hussh-mega-map-v2.gen.py",
        "hussh-mega-map.dark.svg",
        "hussh-mega-map.light.svg",
        "hussh-mega-map.dark.public.svg",
        "hussh-mega-map.light.public.svg",
        "REUSE.toml",
        "SECURITY.md",
        "TESTING.md",
        "THIRD_PARTY_NOTICES.md",
        "code_of_conduct.md",
        "contributing.md",
        "docker-compose.yml",
        "docker-compose.offline.yml",
        "getting_started.md",
        "skills-lock.json",
    }
)


@dataclass(frozen=True)
class Selection:
    level: str
    files: tuple[str, ...]
    groups: tuple[str, ...]
    check_ids: tuple[str, ...]
    error: str | None = None


EMPTY_IMPACT = (
    "The selected commits have identical trees. Coalesce this sync with the next "
    "reviewed change and rerun validation. No governance checks were started."
)


def _same_impact_tree(env: dict[str, str]) -> bool:
    # A truncated inventory must retain the conservative fallback. Compare only
    # pinned tree identities, leaving diff discovery to resolve-ci-changed-files.sh.
    if env.get("GITHUB_EVENT_NAME") not in {"pull_request", "merge_group"}:
        return False
    commits = [env.get(key, "") for key in ("CI_IMPACT_BASE_SHA", "CI_IMPACT_HEAD_SHA")]
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in commits):
        return False
    try:
        trees = subprocess.check_output(
            ["git", "rev-parse", *(sha + "^{commit}^{tree}" for sha in commits)],
            cwd=ROOT,
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=5,
        ).splitlines()
    except (OSError, subprocess.SubprocessError):
        return False
    return (
        len(trees) == 2
        and trees[0] == trees[1]
        and re.fullmatch(r"[0-9a-f]{40}", trees[0]) is not None
    )


def _changed_files_from_environment(
    env: dict[str, str], *, focused: bool
) -> tuple[tuple[str, ...], str | None]:
    inline = env.get("CI_CHANGED_FILES")
    filename = env.get("CI_CHANGED_FILES_FILE")
    if inline is not None and filename is not None:
        return (), "set only one of CI_CHANGED_FILES or CI_CHANGED_FILES_FILE"
    if filename is not None:
        source = Path(filename)
        try:
            if source.is_symlink() or not source.is_file():
                return (), "CI_CHANGED_FILES_FILE must be a regular non-symlink file"
            if source.stat().st_size > MAX_CHANGED_BYTES:
                return (), f"changed-file list exceeds {MAX_CHANGED_BYTES} bytes"
            raw = source.read_bytes().decode("utf-8")
        except (OSError, UnicodeError) as exc:
            return (), f"cannot read changed-file list: {type(exc).__name__}"
    elif inline is not None:
        raw = inline
        if len(raw.encode("utf-8")) > MAX_CHANGED_BYTES:
            return (), f"changed-file list exceeds {MAX_CHANGED_BYTES} bytes"
    else:
        return (), "changed-file list is required for focused/release validation"
    files = tuple(line for line in raw.splitlines() if line)
    if not files:
        if focused and filename is not None and raw == "" and _same_impact_tree(env):
            return (), None
        return (), "changed-file list is empty"
    if len(files) > MAX_CHANGED_PATHS:
        return (), f"changed-file list exceeds {MAX_CHANGED_PATHS} paths"
    for path in files:
        if len(path.encode("utf-8")) > MAX_PATH_BYTES:
            return (), "a changed path exceeds the allowed length"
        if path.startswith("/") or "\\" in path or "\x00" in path:
            return (), f"invalid repository-relative path: {path!r}"
        if any(part in ("", ".", "..") for part in path.split("/")):
            return (), f"non-canonical repository-relative path: {path!r}"
    return files, None


def _path_groups(path: str) -> tuple[frozenset[str], str | None]:
    parts = path.split("/")
    root = parts[0]
    if root not in KNOWN_ROOTS and path not in KNOWN_ROOT_FILES:
        return frozenset(), f"unrecognized changed path: {path}"
    if path in {
        # Decides what every image build receives, like image_input_manifest.py.
        ".gcloudignore",
        "scripts/ci/account-deletion-fence-decision.py",
        "scripts/ci/verify_stranded_recovery.py",
        "scripts/ci/reconcile_stranded_recovery.py",
        "scripts/ci/review_dark_lifecycle.py",
        "scripts/ci/verify_dark_schema.py",
        "scripts/ci/verify_dark_inventory.py",
        "scripts/ci/qualify_dark_lifecycle.py",
        "scripts/ops/dark_stage_schema.py",
        "consent-protocol/tests/helpers/drive_worker_gcloud.py",
        "consent-protocol/config/email-auth/disposable-domains.txt",
        "consent-protocol/config/email-auth/risk-manifest.json",
        "hushh-webapp/scripts/testing/affected-tests.mjs",
        "hushh-webapp/scripts/testing/affected-tests.test.mjs",
        "consent-protocol/tests/test_ci_path_filters_cover_lane_scripts.py",
        "consent-protocol/tests/test_ios_lane_path_filter_covers_native_test_surfaces.py",
        "consent-protocol/tests/test_production_emergency.py",
        "consent-protocol/tests/test_uat_deploy_parallelism.py",
        "consent-protocol/tests/helpers/document_delivery_ci.py",
        *ACCOUNT_DELETION_TESTS,
        *RESTORATION_FIXTURE_INPUTS,
        *RELEASE_CONTROLLER_TESTS,
        "scripts/ci/capture_managed_provider_receipt.py",
        "consent-protocol/scripts/verify_azure_pwm_runtime.py",
        "consent-protocol/scripts/verify_managed_vertex_runtime.py",
        "consent-protocol/tests/helpers/production_runtime_profile.py",
        "consent-protocol/scripts/managed_vertex_readiness.py",
        "consent-protocol/scripts/probe_managed_text.py",
        "consent-protocol/scripts/generate_capability_graph.py",
        "consent-protocol/tests/helpers/capability_graph_fixture.py",
        "consent-protocol/tests/helpers/plg_qualification.py",
        "consent-protocol/tests/helpers/calendar_followup_scheduler.py",
    }:
        return frozenset({"controller"}), None
    if path == "consent-protocol/tests/test_memory_judge.py":
        return frozenset({"agent"}), None
    if path == ".agents/skills/repo-operations/scripts/pr_review_routing.py":
        return frozenset({"agent", "controller"}), None
    if path == "scripts/ci/test_pr_review_routing_workflow.py":
        return frozenset({"controller"}), None
    if root == ".agents":
        return frozenset({"agent"}), None
    if root in {".github", "config", "deploy", "bin"}:
        return frozenset({"controller"}), None
    if root == "scripts":
        if len(parts) < 2:
            return frozenset(), f"unrecognized scripts path: {path}"
        # The Dev recovery CLI is tested by the backend owner, never executed here.
        if path == "scripts/ops/recover_dev_cloud_removal.py":
            return frozenset(), None
        # Authored CI filenames use both hyphens and underscores. Treat the
        # same owner token consistently instead of rejecting registered tools.
        lower = path.lower().replace("-", "_")
        if parts[1] in {"release", "env", "runtime"}:
            return frozenset({"controller"}), None
        if parts[1] == "ops" and "runtime_topology" in lower:
            return frozenset(), None
        if path in {
            "scripts/ci/resolve-ci-changed-files.sh",
            "scripts/ci/document-delivery-check.sh",
        }:
            return frozenset({"controller"}), None
        if path in {
            "scripts/ci/assert-governed-actor.py",
            "scripts/ci/emergency_merge.py",
            "scripts/ci/test_emergency_merge.py",
            "scripts/ci/promotion_approval.py",
            "scripts/ci/github_team_authority.py",
            "scripts/ci/review_dismissal_authority.py",
            "scripts/ci/test_review_dismissal_authority.py",
            "scripts/ci/verify-predecessor-acceptance.py",
            "scripts/ci/resolve-ui-contract-base.py",
            "scripts/ci/main-post-merge-smoke.sh",
            "scripts/ci/test_ui_contract_gate.py",
            "scripts/ci/integration-check.sh",
            "scripts/ci/orchestrate.sh",
            "scripts/ci/account-deletion-check.sh",
            "scripts/ci/backend-check.sh",
            "scripts/ci/hushh-mcp-package-check.sh",
            "scripts/ci/reuse-local-node-modules.mjs",
            "scripts/ci/test_reuse_local_node_modules.mjs",
            "scripts/ci/run-with-isolated-postgres.sh",
            "scripts/ci/web-common.sh",
            "scripts/ci/web-core-check.sh",
            "scripts/ci/validation-results.sh",
            "scripts/ci/check-dco-signoff.sh",
            "scripts/ci/verify-pr-base-policy.py",
            "scripts/ci/test_verify_pr_base_policy.py",
            "scripts/ci/resolve-android-build-number.py",
            "scripts/ci/test_resolve_android_build_number.py",
            "scripts/ci/submit-appstore-version.py",
            "scripts/ci/runtime-contract-check.sh",
            "scripts/ci/secret-scan.sh",
            "scripts/ci/docs-parity-check.sh",
            "scripts/ci/provision_wallet_pass_certificate.py",
            "scripts/ci/verify-runtime-config-contract.py",
            "scripts/ops/data_model_audit.py",
            "scripts/verify-doc-brand.cjs",
            "scripts/verify-doc-links.cjs",
            "scripts/verify-doc-runtime-parity.cjs",
            "scripts/shareable-source-classification.cjs",
            "scripts/verify-shareable-links.cjs",
            "scripts/ops/report_prod_contract_posture.py",
            "scripts/ci/test_secret_scan_ranges.py",
            "scripts/ci/tag-last-known-good.sh",
            "scripts/ci/verify-predecessor-acceptance.py",
            "scripts/ci/image_input_manifest.py",
            "scripts/ci/reuse-uat-pod-image.sh",
            "scripts/ops/audit_env_toggles.py",
            "scripts/ops/sync_backend_runtime_secrets.py",
            "scripts/ops/runtime_config_retention.py",
            "scripts/ops/reconcile_oauth_and_mail_posture.py",
            "scripts/ops/hushh_az_cli.py",
            "scripts/ci/test_pr_inbox.py",
            "scripts/ci/test_worktree_hygiene.py",
            "scripts/ci/watch_ci_window.py",
            "scripts/ci/test_watch_ci_window.py",
            "scripts/git/sync_base_regenerate.py",
            "scripts/ci/test_sync_base_regenerate.py",
            "scripts/ci/database_lane_selection.py",
            "scripts/ci/test_database_lane_selection.py",
            "scripts/ci/owner_route_selection.py",
            "scripts/ci/test_owner_route_selection.py",
            "scripts/ci/backend_test_selection.py",
            "scripts/ci/test_backend_test_selection.py",
            "scripts/ci/ci_compute_backend.py",
            "scripts/ci/cloudbuild_lane_runner.py",
            "scripts/ci/cloudbuild_cache.py",
            "scripts/ci/cloudbuild_reaper.py",
            "scripts/ci/cloudbuild_spend.py",
            "scripts/ci/test_cloudbuild_reaper.py",
            "scripts/ci/test_cloudbuild_spend.py",
            "scripts/ci/cloudbuild_telemetry.py",
            "scripts/ci/test_cloudbuild_cache.py",
            "scripts/ci/test_cloudbuild_telemetry.py",
            "scripts/ci/cloudbuild-lane-bootstrap.sh",
            "scripts/ci/gha_workflow.py",
            "scripts/ci/test_ci_compute_backend.py",
            "scripts/ci/test_arc_spot_runner_config.py",
            "scripts/ci/test_dark_live_push.py",
            "scripts/ci/test_dev_dm_key_binding.py",
            "scripts/ci/test_production_answer_rollout.py",
            "scripts/ci/test_ring_stripe_modes.py",
            "scripts/ci/test_shared_hub_environment.py",
            "scripts/ops/test_managed_ai_config.py",
        }:
            return frozenset({"controller"}), None
        if path.startswith("scripts/stress/"):
            return frozenset({"controller"}), None
        if path in {
            "scripts/ci/repo-governance-check.sh",
            "scripts/ci/repo_governance_plan.py",
            "scripts/ci/test_repo_governance_plan.py",
        }:
            return REGRESSION_GROUPS, None
        if any(
            token in lower for token in ("retention", "capacity", "wait_uat", "drain")
        ):
            return frozenset({"retention"}), None
        if any(
            token in lower
            for token in ("agent", "router", "route_request", "orchestration")
        ):
            return frozenset({"agent"}), None
        controller_tokens = (
            "deploy",
            "release",
            "uat",
            "production",
            "maintenance",
            "environment",
            "identity",
            "security",
            "governance",
            "scope",
            "artifact",
            "passkey",
            "places",
            "readiness",
            "protocol",
            "queue",
            "protected",
            "branch",
            "main_sync",
            "live_memory",
            "verification",
            "rollback",
            "secret",
        )
        if any(token in lower for token in controller_tokens):
            return frozenset({"controller"}), None
        known_nonregression_tokens = (
            "web",
            "ui",
            "cache",
            "ios",
            "android",
            "native",
            "pkm",
        )
        if any(token in lower for token in known_nonregression_tokens):
            return frozenset(), None
        return frozenset(), f"unrecognized scripts owner path: {path}"
    if root in KNOWN_ROOTS or path in KNOWN_ROOT_FILES:
        return frozenset(), None
    return frozenset(), f"unrecognized changed path: {path}"


def _select_groups(files: tuple[str, ...]) -> tuple[tuple[str, ...], str | None]:
    groups: set[str] = set()
    for path in files:
        owners, error = _path_groups(path)
        if error:
            return REGRESSION_GROUPS, error
        groups.update(owners)
    return tuple(group for group in REGRESSION_GROUPS if group in groups), None


# Inputs read by the lane-topology regression owner, not product behavior.
EMAIL_RISK_INPUTS = frozenset(
    {
        "consent-protocol/config/email-auth/disposable-domains.txt",
        "consent-protocol/config/email-auth/risk-manifest.json",
    }
)
GENERATED_MIRROR_INPUTS = frozenset(
    f"{prefix}contracts/kai/one-{name}.v1.json"
    for prefix in ("", "hushh-webapp/", "consent-protocol/")
    for name in ("capability-graph", "route-orchestration-index")
)
GENERATED_MIRROR_CHECKS = frozenset({"route-index-integrity", "route-index-reader"})


EMAIL_RISK_CHECKS = frozenset(
    {"email-risk-artifact-integrity", "email-risk-policy-contracts"}
)


WEB_LANE_INPUTS = frozenset(
    {
        "hushh-webapp/package.json",
        "hushh-webapp/playwright.config.ts",
        "hushh-webapp/scripts/testing/playwright-shard.cjs",
        "scripts/ci/test_web_ci_lane_partition.py",
        "scripts/ci/web_ci_lane_fixture.py",
        "scripts/ci/web_lane_topology_contract.py",
        "scripts/ci/web-targeted-check.sh",
        "scripts/ci/web-targeted-plan.sh",
        "scripts/ci/web-common.sh",
        "scripts/ci/web-full-suite-check.sh",
        "scripts/ci/web-browser-core.py",
    }
)

BACKEND_TEST_SELECTION_PREFIXES = (
    "consent-protocol/",
    ".agents/",
    "scripts/ci/",
)

# Operational, CI, release, schema, and native-build contract checks only need
# to run when those surfaces change, on release/diagnostic validation, on
# release-train merge groups, or on selection errors. Pure product PRs keep
# only true universal invariants and their direct domain owners.
OPS_AND_RELEASE_PATH_PREFIXES = (
    "scripts/",
    ".github/",
    "deploy/",
    "config/",
    "consent-protocol/db/",
    "consent-protocol/migrations/",
    "consent-protocol/scripts/",
    "consent-protocol/ops/",
    "bin/",
    "hushh-webapp/scripts/architecture/",
    "hushh-webapp/ios/",
    "hushh-webapp/android/",
    "hushh-webapp/next.config.ts",
    "hushh-webapp/.env",
    ".agents/skills/client-env-parity/",
)
OPS_PATH_GATED_CHECKS = frozenset(
    {
        "uat-verification-plan",
        "change-aware-verification-wiring",
        "main-sync",
        "sync-base-regenerate",
        "database-lane-selection",
        "owner-route-selection",
        "ui-contract-gate",
        "pkm-upgrade-gate-scope",
        "private-native-artifact",
        "ios-appstore-dispatch",
        "android-store-dispatch",
        "ios-build-number",
        "ci-cache-scopes",
    }
)
RELEASE_TRAIN_BASE_REFS = frozenset(
    {"main", "uat", "uat-isolated", "integration/pr-train"}
)
# Fast product-safety invariants that must always execute on product PRs even
# when operational/release governance checks are path-gated.
UNIVERSAL_INVARIANT_IDS = frozenset({"protected-behavior-tests", "live-memory-source"})
_UV_PROTOCOL_PYTHON_PREFIX = (
    "uv",
    "run",
    "--frozen",
    "--project",
    "consent-protocol",
    "python",
)

# Checks that temporarily create directories inside the repository tree run
# after the parallel wave so read-only walkers never observe transient files.
SERIAL_CHECK_IDS = frozenset({"web-lane-partition"})

# Start the longest governance checks first so parallel runs avoid tail stragglers.
HEAVY_CHECK_PRIORITY = {
    "release-controller-contracts": 100,
    "backend-test-selection": 90,
    "affected-tests-selector-contract": 80,
    "governance-teams": 70,
    "cloudrun-retention": 65,
    "ci-path-ownership": 60,
    "account-deletion-release-workflow": 55,
    "production-restoration-fixture-owner": 50,
    "uat-deploy-parallelism": 45,
    "capability-graph-integrity": 40,
    "deployment-environment-governance": 35,
}


def build_selection(env: dict[str, str]) -> Selection:
    raw_level = env.get("CI_VALIDATION_LEVEL")
    level = (
        raw_level.strip().lower() if raw_level and raw_level.strip() else "diagnostic"
    )
    level_error = None
    if level not in VALID_LEVELS:
        level_error = f"unsupported CI_VALIDATION_LEVEL: {raw_level!r}"
        level = "diagnostic"
    if level == "diagnostic":
        ids = tuple(check.check_id for check in CHECKS)
        return Selection(level, (), (), ids, level_error)

    files, file_error = _changed_files_from_environment(env, focused=level == "focused")
    if not files and file_error is None:
        return Selection(level, (), (), (), EMPTY_IMPACT)
    groups, group_error = (
        _select_groups(files) if file_error is None else (REGRESSION_GROUPS, None)
    )
    selection_error = level_error or file_error or group_error
    if selection_error:
        groups = REGRESSION_GROUPS
    requested_groups = set(groups)
    if level == "release":
        requested_groups.add("release")
        if env.get("PRODUCTION_RECOVERY_SHA"):
            # Main owns these controller checks; historical Protocol cannot cover them.
            requested_groups.add("controller")
    base_ref = (
        (env.get("CI_GOVERNANCE_BASE_REF") or env.get("GITHUB_BASE_REF") or "")
        .strip()
        .removeprefix("refs/heads/")
    )
    # On merge_group, widen fail-closed whenever the target base ref is anything
    # other than a confirmed `dev` queue (blank, release trains, or future branches).
    merge_group_requires_operations = (
        env.get("GITHUB_EVENT_NAME") == "merge_group" and base_ref != "dev"
    )
    include_operations = (
        level == "release"
        or bool(selection_error)
        or "controller" in requested_groups
        or merge_group_requires_operations
        or any(path.startswith(OPS_AND_RELEASE_PATH_PREFIXES) for path in files)
    )
    effective_groups = set(requested_groups)
    if include_operations:
        effective_groups.add("operations")
    gated_groups = {"controller", "retention", "agent", "release", "operations"}
    ids = tuple(
        check.check_id
        for check in CHECKS
        if not check.diagnostic_only
        and (
            check.check_id in UNIVERSAL_INVARIANT_IDS
            or not check.groups.intersection(gated_groups)
            or bool(check.groups.intersection(effective_groups))
            or (
                check.check_id == "capability-graph-integrity"
                and bool(GENERATED_MIRROR_INPUTS.intersection(files))
            )
        )
        and (check.check_id not in OPS_PATH_GATED_CHECKS or include_operations)
        and (
            check.check_id not in GENERATED_MIRROR_CHECKS
            or selection_error
            or bool(GENERATED_MIRROR_INPUTS.intersection(files))
        )
        and (
            check.check_id not in EMAIL_RISK_CHECKS
            or selection_error
            or bool(EMAIL_RISK_INPUTS.intersection(files))
        )
        and (
            check.check_id != "web-lane-partition"
            or level == "release"
            or selection_error
            or "controller" in requested_groups
            or bool(WEB_LANE_INPUTS.intersection(files))
        )
        and (
            check.check_id != "backend-test-selection"
            or level == "release"
            or selection_error
            or "controller" in requested_groups
            or any(path.startswith(BACKEND_TEST_SELECTION_PREFIXES) for path in files)
        )
    )
    return Selection(
        level,
        files,
        tuple(group for group in REGRESSION_GROUPS if group in requested_groups)
        + (("release",) if level == "release" else ()),
        ids,
        selection_error,
    )


def _checks_for_ids(check_ids: Sequence[str]) -> tuple[Check, ...]:
    selected = set(check_ids)
    return tuple(check for check in CHECKS if check.check_id in selected)


def _checks_for_selection(
    selection: Selection, env: dict[str, str]
) -> tuple[Check, ...]:
    checks = _checks_for_ids(selection.check_ids)
    # Protocol retains its full manifest, import collection and runtime envelope.
    # Transfer only whole-module duplicates when that required hosted owner runs.
    if (
        selection.error
        or selection.level == "diagnostic"
        or env.get("GITHUB_ACTIONS") != "true"
        or env.get("GITHUB_EVENT_NAME")
        not in {"pull_request", "merge_group", "workflow_dispatch"}
        or env.get("CI_PROTOCOL_CONTROLLER_OWNER") != "true"
        or env.get("PRODUCTION_RECOVERY_SHA")
    ):
        return checks
    manifest = ROOT / "consent-protocol/scripts/test-ci.manifest.txt"
    try:
        if manifest.is_symlink():
            return checks
        paths = [
            line
            for line in manifest.read_text().splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        if (
            not paths
            or len(paths) != len(set(paths))
            or any(
                not path.startswith("tests/")
                or not path.endswith(".py")
                or any(part in {"", ".", ".."} for part in path.split("/"))
                or not (ROOT / "consent-protocol" / path).is_file()
                for path in paths
            )
        ):
            return checks
    except (OSError, UnicodeError):
        return checks
    protocol_owned = {f"consent-protocol/{path}" for path in paths}
    result = []
    for check in checks:
        if check.check_id == "release-controller-contracts":
            remaining = tuple(
                path for path in RELEASE_CONTROLLER_TESTS if path not in protocol_owned
            )
            if not remaining:
                continue  # Never invoke pytest without paths and discover the repository.
            check = replace(
                check, argv=check.argv[: -len(RELEASE_CONTROLLER_TESTS)] + remaining
            )
        result.append(check)
    return tuple(result)


def _host_memory_gib() -> float | None:
    try:
        if hasattr(os, "sysconf"):
            pages = os.sysconf("SC_PHYS_PAGES")
            page_size = os.sysconf("SC_PAGE_SIZE")
            if pages > 0 and page_size > 0:
                return (pages * page_size) / float(1024**3)
    except (OSError, ValueError, AttributeError):
        pass
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemTotal:"):
                kb = int(line.split()[1])
                if kb > 0:
                    return kb / float(1024**2)
    except (OSError, ValueError, IndexError):
        pass
    return None


def _resolve_exec_argv(argv: tuple[str, ...]) -> tuple[str, ...]:
    """Use consent-protocol/.venv/bin/python directly when present to avoid repeated uv startup."""
    if argv[: len(_UV_PROTOCOL_PYTHON_PREFIX)] == _UV_PROTOCOL_PYTHON_PREFIX:
        venv_python = ROOT / "consent-protocol/.venv/bin/python"
        if venv_python.is_file() and os.access(venv_python, os.X_OK):
            return (str(venv_python), *argv[len(_UV_PROTOCOL_PYTHON_PREFIX) :])
    return argv


def _governance_workers(env: Mapping[str, str]) -> int:
    raw = env.get("CI_GOVERNANCE_WORKERS", "").strip()
    if raw:
        if not raw.isdigit() or int(raw) < 1:
            raise ValueError(
                f"Invalid CI_GOVERNANCE_WORKERS: {raw!r} (expected positive integer)"
            )
        return min(8, int(raw))
    cpus = max(1, os.cpu_count() or 1)
    ram_gib = _host_memory_gib()
    if ram_gib is not None and ram_gib <= 10.0:
        return min(3, cpus)
    if env.get("HUSSH_CI_COMPUTE") == "cloudbuild":
        if ram_gib is not None and ram_gib >= 20.0:
            return min(6, cpus)
        if ram_gib is None and cpus >= 8:
            return min(6, cpus)
        return min(4, cpus)
    if env.get("GITHUB_ACTIONS") == "true":
        if ram_gib is not None and ram_gib >= 20.0:
            return min(6, cpus)
        return min(4, cpus)
    return min(2, cpus)


def _check_env(
    check: Check, base_env: dict[str, str], *, parallel_pytest: bool
) -> dict[str, str]:
    if (
        parallel_pytest
        and check.check_id == "release-controller-contracts"
        and len(check.argv) > 15
    ):
        existing = base_env.get("PYTEST_ADDOPTS", "").strip()
        tokens = existing.split()
        if "-n" not in tokens and not any(tok.startswith("-n") for tok in tokens):
            env = dict(base_env)
            cpus = max(1, os.cpu_count() or 1)
            ram_gib = _host_memory_gib()
            if ram_gib is not None and ram_gib <= 10.0:
                workers = min(3, cpus)
            elif (ram_gib is not None and ram_gib >= 20.0) or (
                ram_gib is None
                and base_env.get("HUSSH_CI_COMPUTE") == "cloudbuild"
                and cpus >= 12
            ):
                workers = min(6, cpus)
            else:
                workers = min(3, cpus) if cpus >= 3 else max(1, cpus)
            env["PYTEST_ADDOPTS"] = f"{existing} -n {workers} --dist=loadfile".strip()
            return env
    return base_env


def _terminate_process_group(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    try:
        if os.name == "posix":
            os.killpg(proc.pid, signal.SIGTERM)
        else:
            proc.terminate()
    except OSError:
        pass


def _run_checks(
    checks: Sequence[Check],
    selection_error: str | None = None,
    *,
    max_workers: int = 1,
) -> int:
    # This selects Main's regression checks; it is not input to their child processes.
    child_env = dict(os.environ)
    child_env.pop("PRODUCTION_RECOVERY_SHA", None)

    preflight_checked = child_env.get(
        "CI_PROTECTED_PIPELINE_CHECKED_IN_PREFLIGHT"
    ) == "1" and child_env.get("GITHUB_EVENT_NAME") in {
        "pull_request",
        "pull_request_target",
    }
    runnable: list[Check] = []
    for check in checks:
        if preflight_checked and check.check_id == "protected-pipeline-edits":
            print(
                "\n[governance:protected-pipeline-edits] verified in PR Base Policy preflight gate",
                flush=True,
            )
            continue
        runnable.append(check)

    if max_workers <= 1 or len(runnable) <= 1:
        failures: list[tuple[str, str]] = []
        for check in runnable:
            exec_argv = _resolve_exec_argv(check.argv)
            print(f"\n[governance:{check.check_id}] {' '.join(exec_argv)}", flush=True)
            try:
                result = subprocess.run(exec_argv, cwd=ROOT, env=child_env, check=False)
                status = result.returncode
            except OSError as exc:
                status = 127
                print(
                    f"unable to start check: {type(exc).__name__}: {exc}",
                    file=sys.stderr,
                )
            if status < 0 or status >= 124:
                print(
                    f"Governance interrupted: {check.check_id} (exit {status}); no further checks started",
                    file=sys.stderr,
                )
                return 128 - status if status < 0 else status
            if status:
                groups = ",".join(sorted(check.groups)) or "baseline"
                failures.append((groups, f"{check.check_id} (exit {status})"))
        if selection_error:
            failures.append(("selection", selection_error))
        if failures:
            print("\nGovernance check failures:", file=sys.stderr)
            for group, message in failures:
                print(f"- [{group}] {message}", file=sys.stderr)
            return 1
        print(f"\nGovernance checks passed: {len(checks)}", flush=True)
        return 0

    indexed = list(enumerate(runnable))
    parallel_items = [
        (idx, c) for idx, c in indexed if c.check_id not in SERIAL_CHECK_IDS
    ]
    serial_items = [(idx, c) for idx, c in indexed if c.check_id in SERIAL_CHECK_IDS]
    parallel_items.sort(
        key=lambda item: (-HEAVY_CHECK_PRIORITY.get(item[1].check_id, 0), item[0])
    )

    ordered_failures: list[tuple[int, str, str]] = []
    state_lock = threading.Lock()
    print_lock = threading.Lock()
    abort_event = threading.Event()
    active_procs: set[subprocess.Popen[bytes]] = set()
    interrupted: list[tuple[str, int]] = []

    def run_one(index: int, check: Check) -> None:
        if abort_event.is_set():
            return
        env = _check_env(check, child_env, parallel_pytest=True)
        exec_argv = _resolve_exec_argv(check.argv)
        with tempfile.TemporaryFile() as capture:
            proc: subprocess.Popen[bytes] | None = None
            start_error: str | None = None
            with state_lock:
                if abort_event.is_set():
                    return
                try:
                    proc = subprocess.Popen(
                        exec_argv,
                        cwd=ROOT,
                        env=env,
                        stdout=capture,
                        stderr=subprocess.STDOUT,
                        start_new_session=(os.name == "posix"),
                    )
                    active_procs.add(proc)
                except OSError as exc:
                    status = 127
                    start_error = f"unable to start check: {type(exc).__name__}: {exc}"
            if proc is not None:
                try:
                    status = proc.wait()
                finally:
                    with state_lock:
                        active_procs.discard(proc)
            capture.seek(0)
            output = capture.read().decode("utf-8", errors="replace")

        with print_lock:
            print(f"\n[governance:{check.check_id}] {' '.join(exec_argv)}", flush=True)
            if output:
                sys.stdout.write(output)
                if not output.endswith("\n"):
                    sys.stdout.write("\n")
                sys.stdout.flush()
            if start_error:
                print(start_error, file=sys.stderr, flush=True)

        if status < 0 or status >= 124:
            to_terminate: list[subprocess.Popen[bytes]] = []
            with state_lock:
                if not interrupted:
                    interrupted.append((check.check_id, status))
                abort_event.set()
                to_terminate = list(active_procs)
            for running in to_terminate:
                _terminate_process_group(running)
            return

        if status:
            groups = ",".join(sorted(check.groups)) or "baseline"
            with state_lock:
                ordered_failures.append(
                    (index, groups, f"{check.check_id} (exit {status})")
                )

    if parallel_items:
        worker_count = min(max_workers, len(parallel_items))
        with ThreadPoolExecutor(max_workers=worker_count) as pool:
            futures = [
                pool.submit(run_one, idx, check) for idx, check in parallel_items
            ]
            for future in futures:
                future.result()

    if interrupted:
        check_id, status = interrupted[0]
        print(
            f"Governance interrupted: {check_id} (exit {status}); no further checks started",
            file=sys.stderr,
        )
        return 128 - status if status < 0 else status

    for idx, check in serial_items:
        exec_argv = _resolve_exec_argv(check.argv)
        print(f"\n[governance:{check.check_id}] {' '.join(exec_argv)}", flush=True)
        try:
            result = subprocess.run(exec_argv, cwd=ROOT, env=child_env, check=False)
            status = result.returncode
        except OSError as exc:
            status = 127
            print(
                f"unable to start check: {type(exc).__name__}: {exc}", file=sys.stderr
            )
        if status < 0 or status >= 124:
            print(
                f"Governance interrupted: {check.check_id} (exit {status}); no further checks started",
                file=sys.stderr,
            )
            return 128 - status if status < 0 else status
        if status:
            groups = ",".join(sorted(check.groups)) or "baseline"
            ordered_failures.append((idx, groups, f"{check.check_id} (exit {status})"))

    ordered_failures.sort(key=lambda item: item[0])
    failures = [(group, message) for _, group, message in ordered_failures]
    if selection_error:
        failures.append(("selection", selection_error))
    if failures:
        print("\nGovernance check failures:", file=sys.stderr)
        for group, message in failures:
            print(f"- [{group}] {message}", file=sys.stderr)
        return 1
    print(f"\nGovernance checks passed: {len(checks)}", flush=True)
    return 0


def _emit_plan(selection: Selection) -> None:
    checks = _checks_for_selection(selection, dict(os.environ))
    payload = {
        "level": selection.level,
        "changed_files": list(selection.files),
        "selected_groups": list(selection.groups),
        "selection_error": selection.error,
        "commands": [
            {
                "id": check.check_id,
                "groups": sorted(check.groups),
                "argv": list(check.argv),
            }
            for check in checks
        ],
    }
    print(json.dumps(payload, separators=(",", ":")))


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument(
        "--plan", action="store_true", help="print the selected checks as JSON"
    )
    action.add_argument(
        "--commands-group",
        choices=("operations", "release", *REGRESSION_GROUPS, "diagnostic"),
        help="print a reusable group command list as JSON",
    )
    action.add_argument(
        "--run-group",
        choices=("operations", "release", *REGRESSION_GROUPS, "diagnostic"),
        help="run one named check group",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    if args.commands_group:
        if args.commands_group == "diagnostic":
            selected = CHECKS
        elif args.commands_group == "operations":
            selected = tuple(
                check for check in CHECKS if check.check_id in OPERATIONS_IDS
            )
        else:
            tag = "release" if args.commands_group == "release" else args.commands_group
            selected = tuple(check for check in CHECKS if tag in check.groups)
        print(
            json.dumps(
                [
                    {"id": check.check_id, "argv": list(check.argv)}
                    for check in selected
                ],
                separators=(",", ":"),
            )
        )
        return 0
    if args.run_group:
        if args.run_group == "diagnostic":
            selected = CHECKS
        elif args.run_group == "operations":
            selected = tuple(
                check for check in CHECKS if check.check_id in OPERATIONS_IDS
            )
        else:
            tag = "release" if args.run_group == "release" else args.run_group
            selected = tuple(check for check in CHECKS if tag in check.groups)
        try:
            workers = _governance_workers(os.environ)
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 2
        return _run_checks(selected, max_workers=workers)

    selection = build_selection(dict(os.environ))
    if args.plan:
        _emit_plan(selection)
        return 2 if selection.error else 0
    try:
        workers = _governance_workers(os.environ)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    return _run_checks(
        _checks_for_selection(selection, dict(os.environ)),
        selection.error,
        max_workers=workers,
    )


if __name__ == "__main__":
    raise SystemExit(main())
