"""Contract tests for fail-closed ONE_LIFECYCLE_REMINDERS_PROD_ENABLED wiring (#10554)."""

from __future__ import annotations

import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from tests.helpers.deployment_cli import frontend_release as _frontend_release
from tests.helpers.deployment_cli import uat_build_module as _uat_build_module

REPO_ROOT = Path(__file__).resolve().parents[2]


def _read(rel_path: str) -> str:
    return (REPO_ROOT / rel_path).read_text(encoding="utf-8")


def test_deploy_production_binds_lifecycle_reminders_fail_closed_with_rollback_guard() -> None:
    workflow = _read(".github/workflows/deploy-production.yml")
    expected_guard = (
        "if grep -Fq '_ONE_LIFECYCLE_REMINDERS_ENABLED:' deploy/backend.cloudbuild.yaml; then"
    )
    expected_binding = (
        'DRIVE_SUBSTITUTIONS+=",_ONE_LIFECYCLE_REMINDERS_ENABLED='
        "${{ vars.ONE_LIFECYCLE_REMINDERS_PROD_ENABLED || 'false' }}\""
    )
    assert expected_guard in workflow
    assert expected_binding in workflow
    assert workflow.index(expected_guard) < workflow.index(expected_binding)


def test_backend_cloudbuild_packs_lifecycle_reminders_into_app_surface_settings() -> None:
    config = yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
    substitutions = config["substitutions"]
    assert substitutions["_ONE_LIFECYCLE_REMINDERS_ENABLED"] == ""

    deploy_step = next(step for step in config["steps"] if step.get("id") == "deploy-backend")
    app_surface_entry = next(
        entry for entry in deploy_step["env"] if entry.startswith("_APP_SURFACE_SETTINGS=")
    )
    assert "lifecycle_reminders=${_ONE_LIFECYCLE_REMINDERS_ENABLED}" in app_surface_entry


def test_backend_deploy_script_emits_optional_lifecycle_reminders_env() -> None:
    script = _read("scripts/deploy/backend-deploy.sh")
    assert (
        'append_optional_env "ONE_LIFECYCLE_REMINDERS_ENABLED" "${_ONE_LIFECYCLE_REMINDERS_ENABLED}"'
        in script
    )
    for secret_name in (
        "OMNIGATEWAY_CLIENT_ID",
        "OMNIGATEWAY_CLIENT_SECRET",
        "OMNIGATEWAY_EXT_CRM_CLIENT_ID",
        "OMNIGATEWAY_EXT_CRM_CLIENT_SECRET",
    ):
        assert f"append_optional_secret {secret_name} {secret_name}" in script


def test_combined_uat_build_stays_within_cloud_build_substitution_and_env_limits() -> None:
    module = _uat_build_module()
    backend_raw = yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
    backend = module.candidate_parallel_config(backend_raw)
    frontend = yaml.safe_load(_read("deploy/frontend.cloudbuild.yaml"))
    release = _frontend_release()
    backend_values = {key: release[key] for key in module.SHARED_SUBSTITUTIONS}
    combined = module.frontend_parallel_config(backend, frontend, backend_values, release)
    assert len(combined["substitutions"]) <= 200
    deploy_step = next(step for step in backend_raw["steps"] if step.get("id") == "deploy-backend")
    assert len(deploy_step["env"]) <= 100


def test_dev_and_uat_workflows_do_not_override_lifecycle_reminders_substitution() -> None:
    for rel_path in (
        ".github/workflows/deploy-dev-implementation.yml",
        ".github/workflows/deploy-uat-implementation.yml",
    ):
        assert "_ONE_LIFECYCLE_REMINDERS_ENABLED" not in _read(rel_path)


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"), reason="needs POSIX bash")
@pytest.mark.parametrize(
    "value,expected_ok",
    [
        ("", True),
        ("false", True),
        ("true", True),
        ("yes", False),
        ("1", False),
        ("invalid", False),
    ],
)
def test_app_surface_parser_unpacks_and_validates_lifecycle_reminders(
    value: str, expected_ok: bool
) -> None:
    config = yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
    deploy_step = next(step for step in config["steps"] if step.get("id") == "deploy-backend")
    raw_pack = next(
        entry for entry in deploy_step["env"] if entry.startswith("_APP_SURFACE_SETTINGS=")
    ).split("=", 1)[1]
    values = {**config["substitutions"], "_ONE_LIFECYCLE_REMINDERS_ENABLED": value}
    packed = re.sub(r"\$\{(_[A-Z0-9_]+)\}", lambda m: str(values[m[1]]), raw_pack)

    parser = _read("scripts/deploy/backend-phone-rollback.sh") + "\n"
    parser += _read("scripts/deploy/backend-app-surface-settings.sh")
    result = subprocess.run(  # noqa: S603 - repository shell parser only, no cloud calls
        [
            "bash",
            "-euc",
            parser + '\nprintf "%s" "${_ONE_LIFECYCLE_REMINDERS_ENABLED}"',
        ],
        env={"_APP_SURFACE_SETTINGS": packed},
        capture_output=True,
        text=True,
        check=False,
    )
    if expected_ok:
        assert result.returncode == 0, result.stderr
        assert result.stdout == value
    else:
        assert result.returncode != 0
        assert result.stdout == ""
