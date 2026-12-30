# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Core tests guarding the fail-closed stress safety fence across Python and shell."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from scripts.stress.run_stress_suite import main as runner_main
from scripts.stress.safety_fence import (
    DeadlineGuard,
    SafetyFenceViolation,
    validate_project_id,
    validate_safety_fence,
    validate_target_url,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
BOOTSTRAP_SCRIPT = REPO_ROOT / "scripts" / "stress" / "bootstrap_stress_project.sh"
TEARDOWN_SCRIPT = REPO_ROOT / "scripts" / "stress" / "teardown_stress_env.sh"


@pytest.mark.parametrize(
    "bad_project",
    [
        "",
        "hushh-pda",
        "hushh-pda-uat",
        "hushh-pda-dev",
        "HUSHH-PDA",
        "hushh-ai-prod",
        "hushh-tech-prod",
        "hussh-wiki-prod",
        "hussh-stress-hushh-pda",
        "my-random-gcp-project",
        "stress-261230",
        "hussh-stress-",
    ],
)
def test_project_fence_hard_refuses_non_disposable_projects(bad_project: str) -> None:
    """Guards that Prod, UAT, Dev, and arbitrary projects can never pass project validation."""
    with pytest.raises(SafetyFenceViolation):
        validate_project_id(bad_project)


@pytest.mark.parametrize(
    "bad_url",
    [
        "https://one.hussh.si",
        "https://one.hushh.ai",
        "https://api.hussh.si",
        "https://api.hushh.ai",
        "https://api.uat.hushh.ai",
        "https://uat.one.hussh.si",
        "https://dev.one.hussh.si",
        "https://stage.one.hussh.si",
        "https://wiki.hussh.si",
        "https://mcp.hussh.si",
        "https://id.hussh.ai",
        "https://hushh-pda.uc.r.appspot.com",
        "https://hushh-webapp-f2gsa4kfsq-uc.a.run.app",
        "https://consent-protocol-abc123-uc.a.run.app",
        "https://example.com",
        "https://34.120.10.5",
        "http://sandbox-edge-hussh-stress-261230-uc.a.run.app",  # plaintext remote refused
        "https://user:pass@sandbox-edge-hussh-stress-261230-uc.a.run.app",
    ],
)
def test_target_url_fence_hard_refuses_protected_and_unverified_origins(bad_url: str) -> None:
    """Guards that Prod/UAT/Dev hosts, hushh-pda origins, and unapproved IPs fail closed."""
    with pytest.raises(SafetyFenceViolation):
        validate_target_url(bad_url)


def test_safety_fence_admits_disposable_project_and_loopback_or_stress_origins() -> None:
    """Guards valid acceptance of hussh-stress-261230 with loopback, stress Cloud Run, and explicit stress IP."""
    loopback_policy = validate_safety_fence(
        project="hussh-stress-261230",
        target_url="http://127.0.0.1:18080/",
    )
    assert loopback_policy.project == "hussh-stress-261230"
    assert loopback_policy.target_url == "http://127.0.0.1:18080"
    assert loopback_policy.is_loopback is True
    assert loopback_policy.real_canary_ratio == 0.0
    assert loopback_policy.external_side_effects_disabled is True

    cloud_policy = validate_safety_fence(
        project="hussh-stress-261230",
        target_url="https://sandbox-edge-hussh-stress-261230-uc.a.run.app",
        max_duration_seconds=3600,
        budget_cap_usd=500.0,
    )
    assert cloud_policy.is_loopback is False
    assert cloud_policy.budget_cap_usd == 500.0

    ip_policy = validate_safety_fence(
        project="hussh-stress-261230",
        target_url="https://34.117.10.25",
        allow_stress_ip="34.117.10.25",
    )
    assert ip_policy.allow_stress_ip == "34.117.10.25"
    assert ip_policy.is_loopback is False


def test_budget_duration_and_canary_caps_fail_closed() -> None:
    """Guards hard duration, $500 spend cap, and explicit canary opt-in limits."""
    with pytest.raises(SafetyFenceViolation):
        validate_safety_fence(
            project="hussh-stress-261230",
            target_url="http://127.0.0.1:18080",
            max_duration_seconds=20000,
        )
    with pytest.raises(SafetyFenceViolation):
        validate_safety_fence(
            project="hussh-stress-261230",
            target_url="http://127.0.0.1:18080",
            budget_cap_usd=501.0,
        )
    with pytest.raises(SafetyFenceViolation):
        validate_safety_fence(
            project="hussh-stress-261230",
            target_url="http://127.0.0.1:18080",
            real_canary_ratio=0.01,
            enable_real_canary=False,
        )
    with pytest.raises(SafetyFenceViolation):
        validate_safety_fence(
            project="hussh-stress-261230",
            target_url="http://127.0.0.1:18080",
            real_canary_ratio=0.10,
            enable_real_canary=True,
        )

    canary_ok = validate_safety_fence(
        project="hussh-stress-261230",
        target_url="http://127.0.0.1:18080",
        real_canary_ratio=0.02,
        enable_real_canary=True,
    )
    assert canary_ok.real_canary_ratio == 0.02


def test_deadline_guard_enforces_duration_and_budget() -> None:
    """Guards monotonic deadline expiration and budget breach aborts."""
    now = [100.0]
    guard = DeadlineGuard(
        max_duration_seconds=60,
        budget_cap_usd=500.0,
        clock=lambda: now[0],
    )
    guard.check(estimated_spent_usd=120.0)
    with pytest.raises(SafetyFenceViolation, match="budget cap"):
        guard.check(estimated_spent_usd=500.01)
    now[0] = 161.0
    with pytest.raises(SafetyFenceViolation, match="Hard max duration"):
        guard.check(estimated_spent_usd=10.0)


def test_cli_runner_exits_2_on_protected_target() -> None:
    """Guards CLI refusal before opening any socket against protected Prod/UAT/Dev origins."""
    code = runner_main(
        [
            "--project",
            "hushh-pda",
            "--target-url",
            "https://one.hussh.si",
        ]
    )
    assert code == 2

    code_host = runner_main(
        [
            "--project",
            "hussh-stress-261230",
            "--target-url",
            "https://api.uat.hushh.ai",
        ]
    )
    assert code_host == 2


@pytest.mark.parametrize("script_path", [BOOTSTRAP_SCRIPT, TEARDOWN_SCRIPT])
@pytest.mark.parametrize("protected_project", ["hushh-pda", "hushh-pda-uat", "hushh-pda-dev", "other-proj"])
def test_shell_scripts_hard_refuse_protected_projects(
    script_path: Path, protected_project: str
) -> None:
    """Guards bootstrap and teardown shell safety fences against Prod, UAT, and Dev projects."""
    proc = subprocess.run(
        ["bash", str(script_path), "--project", protected_project, "--dry-run"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 2
    assert "SAFETY FENCE REFUSAL" in proc.stderr


@pytest.mark.parametrize("script_path", [BOOTSTRAP_SCRIPT, TEARDOWN_SCRIPT])
def test_shell_scripts_dry_run_succeeds_for_disposable_project(script_path: Path) -> None:
    """Guards safe dry-run plan output for hussh-stress-261230 without invoking GCP mutations."""
    proc = subprocess.run(
        ["bash", str(script_path), "--project", "hussh-stress-261230", "--dry-run"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0
    assert "hussh-stress-261230" in proc.stdout
    assert "[dry-run] gcloud" in proc.stdout
