"""Four-ring deploy policy, compatibility and isolation checks. No cloud access."""

import json
import os
import subprocess
from pathlib import Path

import pytest

from hushh_mcp import runtime_settings
from hushh_mcp.services import metrics_uat_authority, plg_read_secrets

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / ".github/workflows"


@pytest.mark.parametrize(
    "drive,documents,restore,expected",
    [
        ("false", "false", "", "false"),
        ("true", "false", "", "true"),
        ("false", "true", "", "true"),
        ("true", "true", "1234", "false"),
    ],
)
def test_production_drive_policy(drive, documents, restore, expected):
    workflow = (WORKFLOWS / "deploy-production.yml").read_text()
    start = workflow.index("drive_work_enabled=false")
    end = workflow.index('DRIVE_SUBSTITUTIONS+=",_ONE_EMAIL_ADDRESS=', start)
    script = (
        workflow[start:end]
        .replace("${{ steps.drive-mode.outputs.active }}", drive)
        .replace("${{ steps.document-mode.outputs.configured }}", documents)
        .replace("${{ inputs.restoration_validation_run }}", restore)
        .replace("${{ steps.prod-curated-secrets.outputs.enabled }}", "false")
    )
    result = subprocess.run(  # noqa: S603 - checked-in substitutions with fixed fixtures
        ["bash", "-eu", "-c", 'DRIVE_SUBSTITUTIONS=""\n' + script + 'echo "$DRIVE_SUBSTITUTIONS"'],
        cwd=ROOT,
        text=True,
        capture_output=True,
        check=True,
    )
    assert [
        s for s in result.stdout.strip().split(",") if s.startswith("_DRIVE_WORK_DRAIN_ENABLED=")
    ] == ["_DRIVE_WORK_DRAIN_ENABLED=" + expected]


def test_deploy_policies_are_explicit():
    for lane in ("dev", "uat", "production"):
        suffix = "" if lane == "production" else "-implementation"
        workflow = (WORKFLOWS / f"deploy-{lane}{suffix}.yml").read_text()
        answer = "PROD" if lane == "production" else lane.upper()
        assert (
            "_ANSWER_WORK_DRAIN_ENABLED=${{ vars.ANSWER_WORK_DRAIN_"
            + answer
            + "_ENABLED || 'false' }}"
            in workflow
        )
        if lane == "production":
            assert "_ACCOUNT_GENERATION_ADMISSION_ENABLED=false" in workflow
            assert (
                "_AUTH_PHONE_RECOVERY_ENABLED=${{ steps.phone-rollback-plan.outputs.recovery_enabled }}"
                in workflow
            )
        else:
            assert "_AUTH_PHONE_RECOVERY_ENABLED=true" in workflow
            assert (
                "_ACCOUNT_GENERATION_ADMISSION_ENABLED=${{ steps.generation-admission.outputs.enabled"
                in workflow
            )
            assert (
                "_DRIVE_WORK_DRAIN_ENABLED=false"
                if lane == "dev"
                else "_DRIVE_WORK_DRAIN_ENABLED=${{ steps.drive-wake.outputs.enabled"
            ) in workflow


@pytest.mark.parametrize("lane", ["dev", "uat"])
def test_activity_export_hydrates_only_selected_lane(monkeypatch, lane):
    env = "ONE_PLG_ACTIVITY_EXPORT_ENABLED"
    monkeypatch.delenv(env, raising=False)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-" + lane)
    monkeypatch.setenv(
        "BACKEND_RUNTIME_CONFIG_JSON",
        json.dumps({f"one_plg_{name}_export_enabled": name == lane for name in ("dev", "uat")}),
    )
    runtime_settings.hydrate_runtime_environment()
    assert os.environ[env] == "true"
    monkeypatch.setenv(env, "false")
    runtime_settings.hydrate_runtime_environment()
    assert os.environ[env] == "false"


def test_mixed_adoption_cannot_borrow_legacy_key(monkeypatch):
    monkeypatch.setenv("ONE_METRICS_UAT_ADOPTION_SECRET", "fixture")
    monkeypatch.setenv("ONE_METRICS_ADOPTION_ENABLED", "false")
    monkeypatch.delenv("ONE_METRICS_ADOPTION_SECRET", raising=False)
    assert metrics_uat_authority.setting("ADOPTION_SECRET") == ""


def test_canonical_activity_key_is_project_scoped(monkeypatch):
    owner, audience = "x" * 40, "y" * 40
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.setenv(
        "ONE_PLG_ACTIVITY_EXPORT_SECRET",
        json.dumps(
            dict(
                version=1,
                environment="uat",
                project="hushh-pda-uat",
                ownerReadKey=owner,
                audienceReadKey=audience,
                audienceEnabled=True,
            )
        ),
    )
    assert plg_read_secrets.read_secret("ONE_PLG_DEV_EXPORT_SECRET") == ""
    assert plg_read_secrets.read_secret(plg_read_secrets.UAT_OWNER) == owner
    assert plg_read_secrets.uat_directory_enabled()
    assert plg_read_secrets.secret_in_use(audience, [plg_read_secrets.UAT_DIRECTORY])
    monkeypatch.setenv("ONE_PLG_ACTIVITY_AUDIENCE_ENABLED", "true")
    assert not plg_read_secrets.uat_directory_enabled()
    assert not plg_read_secrets.read_secret(plg_read_secrets.UAT_OWNER)
