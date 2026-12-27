# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Faster releases must keep every gate, exact image and failure path."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
BASH = shutil.which("bash") or "bash"
BUILD_ID = "11111111-2222-3333-4444-555555555555"
WORKFLOWS = {
    "uat": ".github/workflows/deploy-uat-implementation.yml",
    "production": ".github/workflows/deploy-production.yml",
}


def _read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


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


# Pod image beside the other release images ----------------------------------


def _workflow_step(path: str, step_id: str) -> dict:
    found = [
        step
        for job in yaml.safe_load(_read(path))["jobs"].values()
        for step in job.get("steps", [])
        if step.get("id") == step_id
    ]
    assert len(found) == 1, (path, step_id, len(found))
    return found[0]


def _workflow_order(path: str) -> list[dict]:
    for job in yaml.safe_load(_read(path))["jobs"].values():
        if any(step.get("id") == "start-pod-image-build" for step in job.get("steps", [])):
            return job["steps"]
    raise AssertionError("pod image build is missing")


@pytest.mark.parametrize(
    "lane,join",
    [("uat", "build-uat-pod-image"), ("production", "reconcile-prod-sandbox-cluster")],
)
def test_pod_build_starts_early_and_is_joined_before_the_backend(lane, join):
    path = WORKFLOWS[lane]
    steps = _workflow_order(path)
    ids = [step.get("id") for step in steps]
    names = [step.get("name", "") for step in steps]
    refusal = names.index("Refuse an already failed pod image before lifecycle migration")
    migration = next(i for i, step in enumerate(steps) if "db/migrate.py" in step.get("run", ""))
    start = ids.index("start-pod-image-build")
    assert start < refusal < migration < ids.index(join) < ids.index("deploy-backend")
    assert "--status-only" in steps[refusal]["run"]
    # One build per release: the join never submits a second one.
    assert "pod-image.cloudbuild.yaml" in steps[start]["run"]
    assert "pod-image.cloudbuild.yaml" not in steps[ids.index(join)]["run"]
    assert "--wait-only" in steps[ids.index(join)]["run"]
    assert "|| true" not in steps[ids.index(join)]["run"]
    cancel = [
        step
        for step in steps
        if "gcloud builds cancel" in step.get("run", "")
        and "POD_IMAGE_BUILD_ID" in step.get("env", {})
    ]
    assert len(cancel) == 1
    assert "always()" in cancel[0]["if"] and cancel[0]["continue-on-error"] is True
    assert f"steps.{join}.outcome != 'success'" in cancel[0]["if"]


def _render(script: str) -> str:
    return re.sub(
        r"\$\{\{\s*(.*?)\s*\}\}",
        lambda match: {
            "env.GCP_PROJECT_ID": "hushh-pda",
            "github.run_id": "42",
            "github.run_attempt": "1",
        }.get(match[1], "b" * 40),
        script,
    )


@pytest.mark.parametrize(
    "build_id,runtime,posture,hold,promote,exit_code,submitted",
    [
        (BUILD_ID, True, "stage_dark", True, "false", 0, True),
        (BUILD_ID, True, "live", False, "false", 0, True),
        (BUILD_ID, True, "live", True, "true", 0, True),
        (BUILD_ID, True, "live", True, "false", 0, False),
        (BUILD_ID, False, "stage_dark", True, "false", 0, False),
        ("", True, "stage_dark", True, "false", 1, True),
        ("not-a-build", True, "stage_dark", True, "false", 1, True),
    ],
)
def test_production_pod_start_matches_the_reconcile_conditions(
    tmp_path, build_id, runtime, posture, hold, promote, exit_code, submitted
):
    sentinel = tmp_path / "consent-protocol/hushh_mcp/services/agent_sandbox"
    sentinel.mkdir(parents=True)
    if runtime:
        (sentinel / "sentinel_proxy_server.py").touch()
    (tmp_path / "deploy").mkdir()
    (tmp_path / "deploy/production-dark-stage-hold.json").write_text(
        '{"active": true}' if hold else '{"active": false}'
    )
    calls, output = tmp_path / "calls", tmp_path / "output"
    output.touch()
    _stub(tmp_path, "gcloud", f'echo "$*" >> {calls}\necho "{build_id}"')
    script = _render(_workflow_step(WORKFLOWS["production"], "start-pod-image-build")["run"])
    result = _run(
        script,
        tmp_path,
        {
            "TRAFFIC_POSTURE": posture,
            "PROMOTE_DARK_TRAIN": promote,
            "REUSE_UAT_POD_IMAGE": "false",
            "GITHUB_OUTPUT": str(output),
        },
    )
    assert result.returncode == exit_code, result.stderr
    assert calls.exists() is submitted
    assert (f"build_id={BUILD_ID}" in output.read_text()) is (submitted and exit_code == 0)
    if submitted:
        assert "--async" in calls.read_text()
        assert f"_TRAFFIC_POSTURE={posture}" in calls.read_text()


@pytest.mark.parametrize("found", [True, False])
def test_named_pod_image_never_falls_back_to_another(tmp_path, found):
    source = _read("scripts/deploy/reconcile-sandbox-cluster.sh")
    start = source.index('IMAGE_REF="${HUSSH_SANDBOX_EDGE_IMAGE:-}"')
    end = source.index('  IMAGE_REF="${POD_REPO}@${LATEST_DIGEST}"\nfi\n', start)
    end += len('  IMAGE_REF="${POD_REPO}@${LATEST_DIGEST}"\nfi\n')
    exact, other = "sha256:" + "a" * 64, "sha256:" + "b" * 64
    calls = tmp_path / "calls"
    _stub(
        tmp_path,
        "gcloud",
        f'echo "$*" >> {calls}\ncase "$*" in *:release-42*) echo "{exact if found else ""}";;'
        f' *) echo "{other}";; esac',
    )
    result = _run(
        "set -euo pipefail\nDARK_EDGE_TAG=\nDEPLOY_ENV=uat\n"
        + source[start:end]
        + 'echo "$IMAGE_REF"\n',
        tmp_path,
        {
            "POD_REPO": "registry/pod",
            "PROJECT_ID": "hushh-pda-uat",
            "HUSSH_EXPECTED_POD_TAG": "release-42",
            "HUSSH_POD_DIGEST_RETRY_SECONDS": "0",
        },
    )
    assert (result.returncode == 0) is found, result.stderr
    assert other not in result.stdout
    assert ":latest" not in calls.read_text()
    if found:
        assert result.stdout.strip() == f"registry/pod@{exact}"


# Image layers ---------------------------------------------------------------


def _instructions(path: str) -> list[str]:
    text = re.sub(r"(?m)^\s*#.*\n", "", _read(path))
    return [line.strip() for line in text.replace("\\\n", " ").splitlines() if line.strip()]


@pytest.mark.parametrize("name", ["Dockerfile", "Dockerfile.pod"])
def test_release_version_does_not_invalidate_python_dependencies(tmp_path, name):
    lines = _instructions(f"consent-protocol/{name}")
    direct = [line for line in lines if line == "COPY pyproject.toml uv.lock ./"]
    assert len(direct) == 1
    normalize = next(line for line in lines if line.startswith("RUN sed -i"))
    install = next(i for i, line in enumerate(lines) if "uv sync --frozen" in line)
    assert lines.index(direct[0]) < lines.index(normalize) < install
    assert any(
        line.startswith("COPY --from=dependency-inputs") and line.endswith("uv.lock ./")
        for line in lines[lines.index(normalize) : install]
    )
    command = normalize.removeprefix("RUN ").replace("sed -i", "sed -i.bak")
    results = []
    for version in ("26.12.14", "27.1.1"):
        root = tmp_path / version
        root.mkdir()
        for file in ("pyproject.toml", "uv.lock"):
            text = _read(f"consent-protocol/{file}")
            changed = re.sub(
                r'(name = "hushh-consent-protocol"\nversion = )"[^"]*"', rf'\1"{version}"', text
            )
            assert changed.count(f'version = "{version}"') >= 1
            (root / file).write_text(changed)
        result = _run(command, root, {})
        assert result.returncode == 0, result.stderr
        results.append([(root / file).read_text() for file in ("pyproject.toml", "uv.lock")])
    assert results[0] == results[1]
    # Only this project's own version is neutral; a dependency change still counts.
    original = _read("consent-protocol/uv.lock").splitlines()
    changed_lines = [
        (a, b) for a, b in zip(original, results[0][1].splitlines(), strict=True) if a != b
    ]
    assert [b for _, b in changed_lines] == ['version = "0.0.0"']


def test_browser_layers_precede_application_and_build_identity():
    lines = _instructions("consent-protocol/Dockerfile.pod")
    index = {
        key: next(i for i, line in enumerate(lines) if text in line)
        for key, text in {
            "stage": "AS browser-dependencies",
            "lock": "COPY browser_runtime/requirements.lock",
            "venv": "COPY --from=browser-dependencies /opt/browser/venv /opt/browser/venv",
            "chromium": "playwright install --with-deps --only-shell chromium",
            "packages": "COPY --from=builder /opt/venv /opt/venv",
            "source": "COPY . .",
            "tag": "ARG POD_IMAGE_TAG",
        }.items()
    }
    assert list(index.values()) == sorted(index.values())
    # An ARG joins the cache key of every later RUN, and this one is always new.
    assert not [line for line in lines[index["tag"] :] if line.startswith("RUN")]
    assert "ENV HUSSH_POD_IMAGE_TAG=${POD_IMAGE_TAG}" in lines[index["tag"] :]


def test_only_the_build_cache_uses_zstd():
    seen = 0
    for path in sorted((ROOT / "deploy").glob("*.cloudbuild.yaml")):
        for line in path.read_text(encoding="utf-8").splitlines():
            if "zstd" in line:
                assert "--cache-to" in line and ":buildcache,mode=max" in line, (path, line)
            if "--cache-to" in line and "type=registry" in line and "#" not in line:
                assert "compression=zstd,compression-level=3" in line, (path, line)
                # Forcing would recompress layers the runtime image shares.
                assert "force-compression" not in line
                seen += 1
    assert seen == 7
