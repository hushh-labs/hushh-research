# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""A candidate may warm beside its model gate, never past it."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

from tests.helpers.deployment_cli import uat_build_module

ROOT = Path(__file__).resolve().parents[2]
BASH = shutil.which("bash") or "bash"
BUILD_ID = "11111111-2222-3333-4444-555555555555"
LANES = {
    "dev": ("hushh-pda-dev", "deploy-dev", ""),
    "production": ("hushh-pda", "deploy-production", "account-deletion-42"),
}


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


def _template() -> dict:
    return yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))


def _steps(config: dict) -> dict:
    return {step["id"]: step for step in config["steps"]}


def _run(script: str, cwd: Path, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 - repository script with synthetic stubs.
        [BASH, "-c", script],
        cwd=cwd,
        env={"PATH": f"{cwd}/bin:{os.environ['PATH']}", "HOME": str(cwd), **env},
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )


def _stub(root: Path, name: str, body: str) -> None:
    path = root / "bin" / name
    path.parent.mkdir(exist_ok=True)
    path.write_text(f"#!{BASH}\n{body}\n", encoding="utf-8")
    path.chmod(0o755)


def _workflow_step(path: str, step_id: str) -> dict:
    found = [
        step
        for job in yaml.safe_load(_read(path))["jobs"].values()
        for step in job.get("steps", [])
        if step.get("id") == step_id
    ]
    assert len(found) == 1, (path, step_id, len(found))
    return found[0]


@pytest.mark.parametrize("lane", LANES)
def test_gated_schedule_changes_only_the_overlap(lane):
    source = _template()
    config = uat_build_module().gated_parallel_config(source, lane)
    before, after = _steps(source), _steps(config)
    assert before["deploy-backend"]["waitFor"][-1] == "verify-managed-vertex-runtime"
    assert "verify-managed-vertex-runtime" not in after["deploy-backend"]["waitFor"]
    assert "verify-runtime-iam" in after["deploy-backend"]["waitFor"]
    assert after["verify-managed-provider-readiness"]["waitFor"] == [
        "deploy-backend",
        "verify-azure-pwm-runtime",
        "verify-managed-vertex-runtime",
    ]
    assert list(before) == list(after)
    for key in source.keys() - {"steps"}:
        assert config[key] == source[key]
    edited = {
        "deploy-backend": {"waitFor", "args"},
        "verify-managed-vertex-runtime": {"args"},
        "verify-managed-provider-readiness": {"args"},
    }
    for step_id, step in before.items():
        ignored = edited.get(step_id, set())
        assert {k: v for k, v in after[step_id].items() if k not in ignored} == {
            k: v for k, v in step.items() if k not in ignored
        }
    aggregate = after["verify-managed-provider-readiness"]["args"][1]
    assert aggregate.endswith(before["verify-managed-provider-readiness"]["args"][1])


@pytest.mark.parametrize(
    "step_id,key,value",
    [
        ("verify-managed-vertex-runtime", "args", ["scripts/deploy/other.sh"]),
        ("verify-managed-vertex-runtime", "env", ["PATH=/bin"]),
        ("verify-managed-provider-readiness", "waitFor", ["deploy-backend"]),
        ("verify-managed-provider-readiness", "allowFailure", True),
        ("verify-managed-provider-readiness", "env", ["PATH=/bin"]),
    ],
)
def test_gated_schedule_refuses_an_unknown_gate(step_id, key, value):
    broken = _template()
    _steps(broken)[step_id][key] = value
    with pytest.raises(ValueError):
        uat_build_module().gated_parallel_config(broken, "production")


@pytest.mark.parametrize("probe_exit", [0, 1, 3])
def test_failed_model_gate_still_fails_the_build(tmp_path, probe_exit):
    config = uat_build_module().gated_parallel_config(_template(), "production")
    steps = _steps(config)
    deploy = tmp_path / "scripts/deploy"
    deploy.mkdir(parents=True)
    (deploy / "verify-managed-vertex-runtime.sh").write_text(f"exit {probe_exit}\n")
    _stub(tmp_path, "python3", 'echo "evaluated $*"')
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    def shell(step_id: str) -> str:
        return (
            steps[step_id]["args"][1]
            .replace("$$", "$")
            .replace("${_DEPLOY_ENV}", "production")
            .replace("/workspace/", f"{workspace}/")
        )

    env = {"BUILD_ID": BUILD_ID, "READINESS_BUILD_ID": BUILD_ID}
    # Never cancel a candidate rollout halfway; the final gate owns the refusal.
    assert _run(shell("verify-managed-vertex-runtime"), tmp_path, env).returncode == 0
    final = _run(shell("verify-managed-provider-readiness"), tmp_path, env)
    assert (final.returncode == 0) is (probe_exit == 0), final.stderr
    assert ("evaluated" in final.stdout) is (probe_exit == 0)
    # Another build's verdict, or none at all, is never accepted.
    other = {**env, "READINESS_BUILD_ID": BUILD_ID.replace("1", "9")}
    assert _run(shell("verify-managed-provider-readiness"), tmp_path, other).returncode != 0
    (workspace / ".vertex-gate-verdict").unlink()
    assert _run(shell("verify-managed-provider-readiness"), tmp_path, env).returncode != 0


@pytest.mark.parametrize("lane", LANES)
@pytest.mark.parametrize(
    "override,allowed",
    [
        ({}, True),
        ({"_CLOUD_RUN_NO_TRAFFIC": "false"}, False),
        ({"_CLOUD_RUN_NO_TRAFFIC": ""}, False),
        ({"PROJECT_ID": "hushh-pda-uat"}, False),
        ({"_DEPLOY_ENV": "uat"}, False),
        ({"_DEPLOY_SOURCE": "manual"}, False),
        ({"_BACKEND_SERVICE": "another-service"}, False),
        ({"_CLOUD_RUN_TAG": "foreign-tag"}, False),
        ({"_SKIP_IMAGE_BUILD": "false"}, False),
        ({"_SECRET_PREFIX": "foreign"}, False),
        ({"_PHONE_DEPLOY_PHASE": "cold"}, False),
        ({"_IMAGE_REFERENCE": "gcr.io/hushh-pda/consent-protocol:latest"}, False),
    ],
)
def test_parallel_candidate_accepts_only_its_own_zero_traffic_lane(
    tmp_path, lane, override, allowed
):
    project, source_name, tag = LANES[lane]
    template = _template()
    step = _steps(uat_build_module().gated_parallel_config(template, lane))["deploy-backend"]
    deploy = tmp_path / "scripts/deploy"
    deploy.mkdir(parents=True)
    (deploy / "backend-deploy.sh").write_text('echo admitted > "$MARKER"\n')
    (deploy / "backend-capacity-settings.sh").write_text(
        _read("scripts/deploy/backend-capacity-settings.sh")
    )
    values = {
        **template["substitutions"],
        "PROJECT_ID": project,
        "_DEPLOY_ENV": lane,
        "_DEPLOY_SOURCE": source_name,
        "_GITHUB_RUN_ID": "42",
        "_SKIP_IMAGE_BUILD": "true",
        "_CLOUD_RUN_TAG": tag,
        "_IMAGE_REFERENCE": f"gcr.io/{project}/consent-protocol@sha256:{'a' * 64}",
        "_CLOUD_RUN_NO_TRAFFIC": "true",
        **override,
    }
    env = {
        key: re.sub(r"\$\{?(_[A-Z0-9_]+|PROJECT_ID)\}?", lambda m: values[m[1]], value)
        for key, value in (entry.split("=", 1) for entry in step["env"])
        if key != "PATH"
    }
    marker = tmp_path / "admitted"
    result = _run(step["args"][1].replace("$$", "$"), tmp_path, {**env, "MARKER": str(marker)})
    assert (result.returncode == 0) is allowed, result.stderr
    assert marker.exists() is allowed


@pytest.mark.parametrize(
    "path,step_id",
    [
        (".github/workflows/deploy-dev-implementation.yml", "deploy-backend"),
        (".github/workflows/deploy-production.yml", "deploy-backend"),
    ],
)
def test_workflow_falls_back_to_the_serial_template(path, step_id):
    script = _workflow_step(path, step_id)["run"]
    serial = script.index("backend_config=deploy/backend.cloudbuild.yaml")
    condition = script.index("_CLOUD_RUN_NO_TRAFFIC=true", serial)
    submit = script.index('--config="$backend_config"')
    assert serial < condition < submit
    assert "--config=deploy/backend.cloudbuild.yaml" not in script
    assert 'uat_backend_build_config.py "${RUNNER_TEMP}/release-tools/"' in _read(path)
