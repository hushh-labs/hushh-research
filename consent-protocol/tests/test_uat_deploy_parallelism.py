"""Release-duration regressions must preserve readiness and browser gates."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from copy import deepcopy
from pathlib import Path

import pytest
import yaml

from tests.helpers import document_delivery_ci
from tests.helpers.deployment_cli import frontend_release as _frontend_release
from tests.helpers.deployment_cli import uat_build_module as _uat_build_module

REPO_ROOT = Path(__file__).resolve().parents[2]
UAT_BACKEND_IMAGE = "gcr.io/hushh-pda-uat/consent-protocol@sha256:" + "a" * 64


@pytest.mark.parametrize("environment", ["uat", "dev", "production"])
@pytest.mark.parametrize(
    "defect", [None, "missing-verb", "restricted-claim", "wrong-binding", "missing-subject"]
)
def test_uat_sandbox_allocator_policy_is_verified_read_only(tmp_path, environment, defect):
    namespace = {"namespace": "hussh-agents"}
    extensions = "extensions.agents.x-k8s.io"
    api_group = "rbac.authorization.k8s.io"
    subject = {"kind": "User", "apiGroup": api_group, "name": f"{environment}-edge@example.invalid"}
    claim = {
        "apiGroups": [extensions],
        "resources": ["sandboxclaims"],
        "verbs": ["get", "create", "patch", "delete"],
    }
    if defect == "missing-verb":
        claim["verbs"].remove("patch")
    if defect == "restricted-claim":
        claim["resourceNames"] = ["fixed-claim"]
    role = {
        "metadata": namespace,
        "rules": [
            claim,
            {
                "apiGroups": [extensions],
                "resources": ["sandboxwarmpools"],
                "verbs": ["get", "patch"],
            },
            {"apiGroups": [""], "resources": ["pods"], "verbs": ["get"]},
        ],
    }
    binding = {
        "metadata": namespace,
        "roleRef": {
            "kind": "Role",
            "apiGroup": api_group,
            "name": "sandbox-edge-allocator" if defect != "wrong-binding" else "another-role",
        },
        "subjects": [{**subject, "name": "another-operator@example.invalid"}],
    }
    if defect != "missing-subject":
        binding["subjects"].append(subject)
    (tmp_path / "live-role.json").write_text(json.dumps(role))
    (tmp_path / "live-rolebinding.json").write_text(json.dumps(binding))
    entrypoint = _read("scripts/deploy/reconcile-sandbox-cluster.sh")
    guard = entrypoint[
        entrypoint.index("verify_uat_sandbox_allocator() {") : entrypoint.index("\nHUB_BASE_URL=")
    ]
    stub = """
kctl() {
  case "$*" in
    "-n hussh-agents get role sandbox-edge-allocator -o json") cat "$WORK_DIR/live-role.json" ;;
    "-n hussh-agents get rolebinding sandbox-edge-allocator-binding -o json") cat "$WORK_DIR/live-rolebinding.json" ;;
    *) return 97 ;;
  esac
}
"""
    result = subprocess.run(  # noqa: S603 - authored guard and synthetic Kubernetes reads.
        ["/bin/bash", "-euc", stub + guard],
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "DEPLOY_ENV": environment,
            "EDGE_SA": subject["name"],
            "WORK_DIR": str(tmp_path),
        },
        timeout=10,
    )
    assert result.returncode == int(defect is not None), result.stderr
    if defect in {"wrong-binding", "missing-subject"}:
        assert "must reference its existing Role and Edge identity" in result.stderr
    elif defect:
        assert "missing required namespaced permissions" in result.stderr


@pytest.mark.parametrize("environment", ["uat", "dev", "production"])
def test_sandbox_workload_apply_preserves_uat_rbac_and_claims(tmp_path, environment):
    entrypoint = _read("scripts/deploy/reconcile-sandbox-cluster.sh")
    rollout = entrypoint[
        entrypoint.index("\nTEMPLATE_MANIFEST=") : entrypoint.index("\nCORS_ORIGINS=")
    ]
    stub = """
kctl() {
  printf '%s\n' "$1" >> "$WORK_DIR/calls"
  case "$1 $2" in
    "apply -f") cp "$3" "$WORK_DIR/applied.yaml" ;;
    "-n hussh-agents") printf '{"items":[]}\n' ;;
    *) return 97 ;;
  esac
}
"""
    subprocess.run(  # noqa: S603 - authored workload render and a synthetic apply.
        ["/bin/bash", "-euc", stub + rollout],
        check=True,
        capture_output=True,
        env={
            **os.environ,
            "DEPLOY_ENV": environment,
            "EDGE_SA": "edge@example.invalid",
            "IMAGE_REF": UAT_BACKEND_IMAGE,
            "SANDBOX_OAUTH_ENV": "",
            "SENTINEL_CLUSTER_IP": "192.0.2.1",
            "UAT_MAIL_SIDECAR": "",
            "WARM_REPLICAS": "1",
            "WORK_DIR": str(tmp_path),
        },
        timeout=10,
    )
    applied = list(yaml.safe_load_all((tmp_path / "applied.yaml").read_text()))
    kinds = [item["kind"] for item in applied]
    assert kinds == ["SandboxTemplate", "SandboxWarmPool"]
    assert applied[-1]["spec"].get("updateStrategy") == {"type": "Recreate"}
    calls = (tmp_path / "calls").read_text().splitlines()
    assert calls == ["apply"]


@pytest.mark.parametrize(
    "legacy,reviewer,expected",
    [("false", "false", False), ("true", "false", True), ("false", "true", True)],
)
def test_early_profile_hydration_is_only_for_its_browser_consumer(
    tmp_path, legacy, reviewer, expected
):
    steps = yaml.safe_load(_read(".github/workflows/deploy-uat-implementation.yml"))["jobs"][
        "deploy"
    ]["steps"]
    early = next(
        step["run"]
        for step in steps
        if "# Only the pre-verification browser" in step.get("run", "")
    )
    script = (
        early[early.index("          # Only") :]
        if "          # Only" in early
        else early[early.index("# Only") :]
    )
    script = script.replace("${{ inputs.repeat_reviewer_byok }}", reviewer)
    calls = tmp_path / "calls"
    stub = tmp_path / "bash"
    stub.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n')
    stub.chmod(0o755)
    subprocess.run(  # noqa: S603 - authored hydration block with synthetic profile commands.
        ["/bin/bash", "-euc", script],
        check=True,
        env={
            **os.environ,
            "LEGACY_UAT_ANALYTICS_REQUIRED": legacy,
            "CALLS": str(calls),
            "PATH": str(tmp_path) + ":" + os.environ["PATH"],
        },
    )
    assert calls.exists() is expected
    if expected:
        assert calls.read_text().splitlines() == [
            "scripts/env/bootstrap_profiles.sh --strict",
            "scripts/env/use_profile.sh uat",
        ]
    # Actual core verification still reads fresh credentials at its own boundary.
    later = next(
        step
        for step in steps
        if step.get("name") == "Bootstrap isolated UAT files before candidate verification"
    )
    assert "bootstrap_profiles.sh --strict" in later["run"]


def test_ready_frontend_overlaps_providers_without_replacing_any_gate_or_backend_setting():
    module = _uat_build_module()
    backend = module.candidate_parallel_config(
        yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
    )
    frontend = yaml.safe_load(_read("deploy/frontend.cloudbuild.yaml"))
    release = _frontend_release()
    backend_values = {key: release[key] for key in module.SHARED_SUBSTITUTIONS}
    config = module.frontend_parallel_config(backend, frontend, backend_values, release)
    assert config["steps"][: len(backend["steps"])] == backend["steps"]
    for key in backend.keys() - {"steps", "substitutions"}:
        assert config[key] == backend[key]
    assert all(
        config["substitutions"][key] == value for key, value in backend["substitutions"].items()
    )
    assert config["substitutions"]["_WEB_CLOUD_RUN_MIN_INSTANCES"] == "2"
    assert config["substitutions"]["_WEB_IMAGE_REFERENCE"] == release["_IMAGE_REFERENCE"]
    assert config["substitutions"][module.LOCATION_CHAT_FLAG] == "false"
    assert "_WEB_" + module.LOCATION_CHAT_FLAG[1:] not in config["substitutions"]
    assert len(config["substitutions"]) <= 200
    with pytest.raises(ValueError, match="matching frontend and backend flags"):
        module.frontend_parallel_config(
            backend, frontend, backend_values | {module.LOCATION_CHAT_FLAG: "true"}, release
        )
    # The original three steps, including secret/configuration checks, are
    # preserved. Only custom substitution names and explicit ordering change.
    remap = {
        key: key
        if key in module.SHARED_SUBSTITUTIONS | {module.LOCATION_CHAT_FLAG, "_SECRET_PREFIX"}
        else "_WEB_" + key[1:]
        for key in frontend["substitutions"]
    }

    def restore(value):
        if isinstance(value, str):
            for key, renamed in remap.items():
                value = value.replace("${" + renamed + "}", "${" + key + "}")
            return value
        if isinstance(value, dict):
            return {key: restore(item) for key, item in value.items()}
        if isinstance(value, list):
            return [restore(item) for item in value]
        return value

    for index, original in enumerate(frontend["steps"]):
        step = deepcopy(config["steps"][len(backend["steps"]) + index])
        assert step.pop("waitFor") == (
            ["build-backend-image", "verify-runtime-iam"]
            if index == 0
            else [module.FRONTEND_STEPS[index - 1]]
        )
        assert restore(step) == original
        assert not step.get("allowFailure") and not step.get("allowExitCodes")
    assert restore(config["availableSecrets"]) == frontend["availableSecrets"]
    # Catch the real Cloud Build argument/env-limit outage on this generated
    # config too, after substitution, with the existing 500-character margin.
    for step in config["steps"]:
        assert len(step.get("env", [])) <= 100
        for value in step.get("args", []) + step.get("env", []):
            rendered = module.CUSTOM_SUBSTITUTION.sub(
                lambda match: config["substitutions"][match[1]], value
            )
            assert len(rendered) <= 9500


@pytest.mark.parametrize(
    "key,value",
    [
        ("_DEPLOY_SHA", "c" * 40),
        ("_DEPLOY_ENV", "production"),
        ("_SKIP_IMAGE_BUILD", "false"),
        ("_CLOUD_RUN_NO_TRAFFIC", "false"),
        ("_FRONTEND_RUNTIME_SERVICE_ACCOUNT", "another@hushh-pda-uat.iam.gserviceaccount.com"),
        ("_IMAGE_REFERENCE", "gcr.io/hushh-pda-uat/hushh-webapp:latest"),
        ("_GITHUB_RUN_ATTEMPT", ""),
        ("_GITHUB_RUN_ATTEMPT", "2"),
        ("_SECRET_PREFIX", "FOREIGN_"),
        ("_MAIL_API_ENDPOINT", "${_OTHER}"),
    ],
)
def test_combined_frontend_refuses_unpinned_traffic_or_different_release(key, value):
    module = _uat_build_module()
    release = _frontend_release()
    backend_values = {name: release[name] for name in module.SHARED_SUBSTITUTIONS}
    release[key] = value
    with pytest.raises(ValueError, match="Parallel frontend"):
        module.frontend_parallel_config(
            module.candidate_parallel_config(
                yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
            ),
            yaml.safe_load(_read("deploy/frontend.cloudbuild.yaml")),
            backend_values,
            release,
        )


@pytest.mark.parametrize("mutation", ["missing_check", "optional_check", "dynamic", "ordering"])
def test_combined_frontend_refuses_missing_or_weakened_template_checks(mutation):
    module = _uat_build_module()
    frontend = yaml.safe_load(_read("deploy/frontend.cloudbuild.yaml"))
    if mutation == "missing_check":
        frontend["steps"].pop(0)
    elif mutation == "optional_check":
        frontend["steps"][0]["allowFailure"] = True
    elif mutation == "dynamic":
        frontend["substitutions"]["_MAIL_API_ENDPOINT"] = "${_OTHER}"
    else:
        frontend["steps"][0]["waitFor"] = ["-"]
    release = _frontend_release()
    with pytest.raises(ValueError, match="complete compatible"):
        module.frontend_parallel_config(
            module.candidate_parallel_config(
                yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
            ),
            frontend,
            {key: release[key] for key in module.SHARED_SUBSTITUTIONS},
            release,
        )


def _read(path: str) -> str:
    return (REPO_ROOT / path).read_text(encoding="utf-8")


@pytest.mark.parametrize(
    "backend,status,pin_status,parallel",
    [
        (True, "SUCCESS", 0, True),
        (True, "WORKING", 0, True),
        (True, "QUEUED", 0, True),
        (False, "SUCCESS", 0, False),
        (True, "SUCCESS", 7, False),
    ],
)
def test_frontend_overlap_pins_ready_images_and_joins_an_exact_inflight_build(
    tmp_path, backend, status, pin_status, parallel
):
    steps = yaml.safe_load(_read(".github/workflows/deploy-uat-implementation.yml"))["jobs"][
        "deploy"
    ]["steps"]
    script = next(step["run"] for step in steps if step.get("id") == "prepare-frontend-rollout")
    release = _frontend_release()
    expressions = {
        "env.GCP_PROJECT_ID": "hushh-pda-uat",
        "env.GCP_REGION": "us-central1",
        "env.FRONTEND_SERVICE": "hushh-webapp",
        "env.FRONTEND_RUNTIME_SERVICE_ACCOUNT": release["_FRONTEND_RUNTIME_SERVICE_ACCOUNT"],
        "steps.resolve-sha.outputs.sha": release["_DEPLOY_SHA"],
        "github.run_id": "42",
        "github.run_attempt": "1",
        "steps.scope.outputs.deploy_backend": str(backend).lower(),
        "steps.start-frontend-image-build.outputs.prebuilt": "true",
    }
    script = re.sub(
        r"\$\{\{\s*(.*?)\s*\}\}", lambda match: expressions.get(match[1], "fixture"), script
    )
    helper = tmp_path / "scripts/ci/await-prebuilt-image.sh"
    helper.parent.mkdir(parents=True)
    helper.write_text(
        'echo pin >> "$CALLS"\n[ "$PIN_STATUS" = 0 ] || exit "$PIN_STATUS"\n'
        'printf "%s\\n" "$PINNED_IMAGE"\n'
    )
    output, calls = tmp_path / "output", tmp_path / "calls"
    result = subprocess.run(  # noqa: S603 - authored admission step, synthetic cloud/image commands.
        [
            shutil.which("bash") or "bash",
            "-c",
            'gcloud() { echo describe >> "$CALLS"; printf "%s\\n" "$BUILD_STATUS"; };\n' + script,
        ],
        cwd=tmp_path,
        env={
            **os.environ,
            "GITHUB_OUTPUT": str(output),
            "CALLS": str(calls),
            "PIN_STATUS": str(pin_status),
            "PINNED_IMAGE": release["_IMAGE_REFERENCE"],
            "BUILD_STATUS": status,
            "FRONTEND_BUILD_SUBSTITUTIONS": "_APP_ENV=uat,_DEPLOY_ENV=uat,_IMAGE_TAG=uat-fixture",
            "FRONTEND_IMAGE_BUILD_ID": "11111111-1111-4111-8111-111111111111",
            "FRONTEND_IMAGE_TAG": "uat-fixture",
        },
        text=True,
        capture_output=True,
        timeout=5,
    )
    assert result.returncode == pin_status, result.stderr
    outputs = dict(line.split("=", 1) for line in output.read_text().splitlines())
    assert (outputs["parallel"] == "true") is parallel
    observed = calls.read_text().splitlines() if calls.exists() else []
    assert observed == (
        ["describe", "pin"] if backend and status == "SUCCESS" else ["describe"] if backend else []
    )
    if parallel:
        pending = outputs.get("pending_image_build_id")
        if pending:
            assert "image_reference" not in outputs
        else:
            assert outputs["image_reference"] == release["_IMAGE_REFERENCE"]
        module = _uat_build_module()
        # Validate both callers' actual release stamps; a fixture-only backend
        # can hide a missing attempt binding and refuse every real combined build.
        backend_script = next(step["run"] for step in steps if step.get("id") == "deploy-backend")
        backend_assignment = next(
            line for line in backend_script.splitlines() if line.startswith('SUBSTITUTIONS="')
        )
        backend_raw = backend_assignment.removeprefix('SUBSTITUTIONS="').removesuffix('"')
        backend_values = module.substitutions(
            re.sub(
                r"\$\{\{\s*(.*?)\s*\}\}",
                lambda match: expressions.get(match[1], "fixture"),
                backend_raw,
            ),
            "##",
        )
        module.frontend_parallel_config(
            module.candidate_parallel_config(
                yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
            ),
            yaml.safe_load(_read("deploy/frontend.cloudbuild.yaml")),
            backend_values,
            module.substitutions(
                outputs["substitutions"]
                + ",_SKIP_IMAGE_BUILD=true,_IMAGE_REFERENCE="
                + outputs.get("image_reference", ""),
                ",",
            ),
            frontend_image_build_id=pending,
        )


def test_uat_candidate_warms_in_parallel_and_aggregate_still_joins_every_gate():
    source = yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
    config = _uat_build_module().candidate_parallel_config(source)
    original = {step["id"]: step for step in source["steps"]}
    steps = {step["id"]: step for step in config["steps"]}
    assert original["deploy-backend"]["waitFor"][-1] == "verify-managed-vertex-runtime"
    assert steps["deploy-backend"]["waitFor"] == [
        "resolve-pod-image-digest",
        "publish-azure-pod-release",
        "verify-runtime-iam",
    ]
    # No provider, deployment setting, aggregate policy or evidence field changes.
    for key in source.keys() - {"steps"}:
        assert config[key] == source[key]
    for step_id, original_step in original.items():
        if step_id == "deploy-backend":
            assert {
                key: value
                for key, value in steps[step_id].items()
                if key not in {"waitFor", "args"}
            } == {
                key: value for key, value in original_step.items() if key not in {"waitFor", "args"}
            }
        else:
            assert steps[step_id] == original_step
    # Missing probes or a weakened aggregate must refuse the scheduling overlay.
    for step_id, key, value in [
        ("verify-managed-provider-readiness", "waitFor", ["deploy-backend"]),
        ("verify-managed-provider-readiness", "allowFailure", True),
        ("verify-managed-provider-readiness", "allowExitCodes", [1]),
        ("verify-managed-vertex-runtime", "waitFor", ["build-backend-image"]),
    ]:
        broken = yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
        next(step for step in broken["steps"] if step["id"] == step_id)[key] = value
        with pytest.raises(ValueError, match="complete known readiness DAG"):
            _uat_build_module().candidate_parallel_config(broken)


@pytest.mark.parametrize(
    "override,allowed",
    [
        ({}, True),
        ({"_IMAGE_SETTINGS": f"true|{UAT_BACKEND_IMAGE}|account-deletion-42|false|"}, True),
        ({"PROJECT_ID": "hushh-pda"}, False),
        ({"_DEPLOY_ENV": "production"}, False),
        ({"_DEPLOY_SOURCE": "manual"}, False),
        ({"_BACKEND_SERVICE": "another-service"}, False),
        ({"_CLOUD_RUN_CAPACITY": "no_traffic=false"}, False),
        ({"_CLOUD_RUN_CAPACITY": "not_no_traffic=true"}, False),
        (
            {
                "_CLOUD_RUN_CAPACITY": "max=5,min=2,cpu=2,concurrency=20,no_traffic=true,no_traffic=false"
            },
            False,
        ),
        ({"_IMAGE_REFERENCE": "gcr.io/hushh-pda-uat/consent-protocol:latest"}, False),
        ({"_CLOUD_RUN_TAG": "foreign-tag"}, False),
        ({"_SKIP_IMAGE_BUILD": "false"}, False),
        ({"_BUILD_POD_IMAGE": "true"}, False),
        ({"_SECRET_PREFIX": "foreign"}, False),
        ({"_PHONE_ROLLBACK_SHA": "b" * 40}, False),
        ({"_PHONE_ROLLBACK_IMAGE_REFERENCE": "nonempty"}, False),
        *(
            ({"_PHONE_DEPLOY_PHASE": phase}, False)
            for phase in ("cold", "worker", "activate", "unknown", "standard|overflow")
        ),
    ],
)
def test_parallel_candidate_refuses_other_environments_or_traffic(tmp_path, override, allowed):
    deploy = tmp_path / "scripts/deploy/backend-deploy.sh"
    deploy.parent.mkdir(parents=True)
    deploy.write_text('echo admitted > "$MARKER"\n')
    (deploy.parent / "backend-capacity-settings.sh").write_text(
        _read("scripts/deploy/backend-capacity-settings.sh")
    )
    marker = tmp_path / "admitted"
    module = _uat_build_module()
    source = yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
    config = module.candidate_parallel_config(source)
    step = next(step for step in config["steps"] if step["id"] == "deploy-backend")
    values = {
        **source["substitutions"],
        "_DEPLOY_ENV": "uat",
        "_DEPLOY_SOURCE": "deploy-uat",
        "_GITHUB_RUN_ID": "42",
        "_SKIP_IMAGE_BUILD": "true",
        "_CLOUD_RUN_TAG": "account-deletion-42",
        "_IMAGE_REFERENCE": UAT_BACKEND_IMAGE,
        "_CLOUD_RUN_NO_TRAFFIC": "true",
        **override,
    }
    environment = {
        **os.environ,
        **{
            key: re.sub(r"\$\{(_[A-Z0-9_]+)\}", lambda match: values[match[1]], value)
            for key, value in (entry.split("=", 1) for entry in step["env"])
        },
        "PROJECT_ID": "hushh-pda-uat",
        "MARKER": str(marker),
        **override,
    }
    command = step["args"][1]
    assert command == module.UAT_CANDIDATE_COMMAND.replace("$", "$$")
    result = subprocess.run(  # noqa: S603 - generated guard with synthetic deploy stub.
        [shutil.which("bash") or "bash", "-c", command.replace("$$", "$")],
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=5,
    )
    assert (result.returncode == 0) is allowed, result.stderr
    assert marker.exists() is allowed


def test_parallel_build_keeps_release_and_readiness_before_deployment():
    """Independent work can overlap; no deploy can outrun its authority gates."""
    config = yaml.safe_load(_read("deploy/backend.cloudbuild.yaml"))
    dependencies = {}
    preceding = []
    for step in config["steps"]:
        required = step.get("waitFor", preceding)  # Cloud Build's implicit ordering.
        assert all(parent == "-" or parent in preceding for parent in required)
        dependencies[step["id"]] = set(required) - {"-"}
        preceding.append(step["id"])

    def ancestors(step_id):
        direct = dependencies[step_id]
        return direct | {ancestor for parent in direct for ancestor in ancestors(parent)}

    assert {"resolve-pod-image-digest", "verify-managed-vertex-runtime"} <= ancestors(
        "deploy-backend"
    )
    assert {"build-backend-image", "verify-runtime-iam"} <= ancestors(
        "verify-managed-vertex-runtime"
    )
    assert "build-pod-image" in ancestors("resolve-pod-image-digest")
    assert "build-backend-image" in ancestors("build-pod-image")
    assert "build-pod-image" not in ancestors("verify-managed-vertex-runtime")
    providers = {"verify-azure-pwm-runtime", "verify-managed-vertex-runtime"}
    for provider in providers:
        required = ancestors(provider)
        assert {"build-backend-image", "verify-runtime-iam"} <= required
        assert not (providers - {provider}) & required, "Provider probes must overlap"
        assert "deploy-backend" not in required, "Image probes must not wait for rollout"
    assert providers | {"deploy-backend"} <= ancestors("verify-managed-provider-readiness")


@pytest.mark.parametrize(
    "frontend,protected,pwm,reviewer,isolated",
    [
        (True, False, False, False, False),
        (False, True, False, False, False),
        (False, False, True, False, False),
        (True, True, True, True, False),
        (False, False, False, False, False),
        (False, False, False, True, False),
        (True, False, False, False, True),
    ],
)
def test_uat_runtime_dependencies_are_shared_and_browsers_are_explicit(
    frontend, protected, pwm, reviewer, isolated
):
    steps = yaml.safe_load(_read(".github/workflows/deploy-uat-implementation.yml"))["jobs"][
        "deploy"
    ]["steps"]
    installs = [step for step in steps if "npm ci" in step.get("run", "")]
    assert len(installs) == 1, "Analytics and protected verification must reuse one install"
    install = installs[0]
    assert "PREPROMOTION_UAT_GATES" not in install["if"]
    condition = install["if"].replace(
        "steps.scope.outputs.deploy_frontend == 'true'", str(frontend)
    )
    condition = condition.replace(
        "steps.verification-plan.outputs.requires_web_dependencies == 'true'", str(protected)
    )
    condition = condition.replace("inputs.run_pwm_acceptance", str(pwm)).replace(
        "inputs.repeat_reviewer_byok", str(reviewer)
    )
    condition = condition.replace("env.LEGACY_UAT_ANALYTICS_REQUIRED == 'true'", str(isolated))
    assert all(term.strip() in {"True", "False"} for term in condition.split("||"))
    assert any(term.strip() == "True" for term in condition.split("||")) == (
        pwm or reviewer or isolated
    )
    for step in steps:
        if step.get("uses", "").startswith("actions/setup-node@"):
            assert step["if"] == install["if"]
    for consumer in (
        "verify-pkm-preservation",
        "verify-analytics-uat",
        "verify-reviewer-byok",
        "verify-pwm-acceptance",
    ):
        assert steps.index(install) < next(
            i for i, step in enumerate(steps) if step.get("id") == consumer
        )
    assert install["timeout-minutes"] == 8
    # Published acceptance must describe the requested diagnostic, not the old
    # changed-path recommendation after its automatic execution was removed.
    workflow = _read(".github/workflows/deploy-uat-implementation.yml")
    assert '"reviewer_byok_required": "${{ inputs.repeat_reviewer_byok }}"' in workflow
    assert (
        "\"reviewer_byok_passes_requested\": \"${{ inputs.repeat_reviewer_byok && '2' || '0' }}\""
        in workflow
    )
    cache = next(step for step in steps if step.get("uses", "").startswith("actions/cache@"))
    assert "uat-chromium" in cache["with"]["key"]
    assert (
        cache["if"]
        == "inputs.repeat_reviewer_byok || inputs.run_pwm_acceptance || env.LEGACY_UAT_ANALYTICS_REQUIRED == 'true'"
    )
    assert (
        install["env"]["RUN_CHROMIUM_VERIFICATION"]
        == "${{ inputs.repeat_reviewer_byok || inputs.run_pwm_acceptance || env.LEGACY_UAT_ANALYTICS_REQUIRED == 'true' }}"
    )


@pytest.mark.parametrize(
    "npm_status,failures,expected,diagnostic,frontend",
    [
        (0, 0, 0, True, False),
        (0, 1, 0, True, False),
        (0, 2, 1, True, False),
        (9, 0, 9, True, False),
        (0, 0, 0, False, False),
        (0, 0, 0, False, True),
    ],
)
def test_uat_browser_install_retries_and_blocks_on_failure(
    tmp_path, npm_status, failures, expected, diagnostic, frontend
):
    steps = yaml.safe_load(_read(".github/workflows/deploy-uat-implementation.yml"))["jobs"][
        "deploy"
    ]["steps"]
    install = next(step for step in steps if step.get("id") == "install-browser-dependencies")
    (tmp_path / "hushh-webapp").mkdir()
    mirrors = tmp_path / "apt-mirrors.txt"
    mirrors.write_text(
        "http://azure.archive.ubuntu.com/ubuntu/ 10\nhttp://archive.ubuntu.com/ubuntu/ 20\nhttp://security.ubuntu.com/ubuntu/ 30\n"
    )
    script = install["run"].replace("/etc/apt/apt-mirrors.txt", str(mirrors))
    # Execute the authored installer with no package downloads or privilege changes.
    stubs = (
        'npm() { echo npm >> "$CALLS"; return "$NPM_STATUS"; }; '
        'sudo() { [ "$1 $2" = "sed -i" ] || return 1; '
        'sed "$3" "$4" > "$4.filtered" && mv "$4.filtered" "$4"; }; '
        "sleep() { :; }; "
        'npx() { local n=0; [ ! -f "$ATTEMPTS" ] || read -r n < "$ATTEMPTS"; '
        'n=$((n+1)); echo "$n" > "$ATTEMPTS"; echo "$*" >> "$CALLS"; [ "$n" -gt "$FAILURES" ]; };\n'
    )
    calls, attempts = tmp_path / "calls", tmp_path / "attempts"
    # Resolve the actual diagnostic dependency condition. Ordinary frontend
    # deployment alone must not provision a browser.
    browser_required = install["env"]["RUN_CHROMIUM_VERIFICATION"]
    browser_required = browser_required.replace("${{", "").replace("}}", "")
    browser_required = browser_required.replace(
        "steps.scope.outputs.deploy_frontend == 'true'", str(frontend)
    )
    browser_required = (
        browser_required.replace("inputs.repeat_reviewer_byok", str(diagnostic))
        .replace("inputs.run_pwm_acceptance", "False")
        .replace("env.LEGACY_UAT_ANALYTICS_REQUIRED == 'true'", "False")
    )
    assert all(term.strip() in {"True", "False"} for term in browser_required.split("||"))
    browser_required = any(term.strip() == "True" for term in browser_required.split("||"))
    result = subprocess.run(  # noqa: S603 - actual installer with synthetic package commands only.
        [shutil.which("bash") or "bash", "-c", stubs + script],
        cwd=tmp_path,
        env={
            **os.environ,
            "CALLS": str(calls),
            "ATTEMPTS": str(attempts),
            "NPM_STATUS": str(npm_status),
            "FAILURES": str(failures),
            "RUN_CHROMIUM_VERIFICATION": str(browser_required).lower(),
        },
        capture_output=True,
        text=True,
    )
    assert result.returncode == expected, result.stderr
    assert calls.read_text().splitlines().count("npm") == 1
    if npm_status or not diagnostic:
        assert not attempts.exists()
    else:
        assert int(attempts.read_text()) == min(failures + 1, 2)
        assert "azure.archive" not in mirrors.read_text()
        assert (
            "archive.ubuntu.com" in mirrors.read_text()
            and "security.ubuntu.com" in mirrors.read_text()
        )


@pytest.mark.parametrize(
    "ci,mode,runner,expected",
    document_delivery_ci.DOCUMENT_PLATFORM_CASES,
)
def test_document_gate_preserves_official_mirrors_and_partitions_browser_engines(
    tmp_path, ci, mode, runner, expected
):
    document_delivery_ci.assert_document_platform(tmp_path, ci, mode, runner, expected)


@pytest.mark.parametrize(
    "mode,runner,expected",
    [
        ((), "Linux", 0),
        (("--ci-linux-document",), "Linux", 0),
        (("--ci-linux-document",), "macOS", 64),
        (("--ci-macos-webkit",), "macOS", 64),
        (("unknown",), "Linux", 64),
        (("all", "extra"), "Linux", 64),
    ],
)
def test_integration_document_mode_is_explicit_and_validated(tmp_path, mode, runner, expected):
    document_delivery_ci.assert_integration_mode(tmp_path, mode, runner, expected)


@pytest.mark.parametrize("selection,expected", [("false", 0), ("unknown", 64)])
def test_integration_document_selection_keeps_default_and_refuses_malformed(
    tmp_path, selection, expected
):
    document_delivery_ci.assert_integration_mode(
        tmp_path, ("--ci-linux-document",), "Linux", expected, selection
    )


@pytest.mark.parametrize("build_status", [0, 1])
def test_backend_build_failure_keeps_exact_id_and_elapsed_time(tmp_path, build_status):
    """A failed remote build must remain diagnosable without resubmission."""
    workflow = yaml.safe_load(_read(".github/workflows/deploy-uat-implementation.yml"))
    step = next(s for s in workflow["jobs"]["deploy"]["steps"] if s.get("id") == "deploy-backend")
    source = step["run"]
    timer = source[source.index('started_at="') : source.index("source deploy/drive/")]
    submit = source[source.index('build_id="$(gcloud builds submit') :]
    submit = re.sub(r"\$\{\{.*?\}\}", "synthetic-project", submit)
    binary = tmp_path / "bin"
    binary.mkdir()
    gcloud = binary / "gcloud"
    build_id = "12345678-1234-1234-1234-123456789abc"
    gcloud.write_text(f"#!/bin/sh\nprintf '%s\\n' '{build_id}'\n")
    gcloud.chmod(0o700)
    waiter = tmp_path / "scripts/ci/await-prebuilt-image.sh"
    waiter.parent.mkdir(parents=True)
    waiter.write_text(f"#!/bin/sh\nexit {build_status}\n")
    output = tmp_path / "outputs"
    result = subprocess.run(  # noqa: S603 - authored release step, synthetic CLI and paths only.
        ["bash", "-euc", timer + "SUBSTITUTIONS=synthetic\n" + submit],
        cwd=tmp_path,
        env={
            **os.environ,
            "PATH": str(binary) + os.pathsep + os.defpath,
            "GITHUB_OUTPUT": str(output),
        },
        capture_output=True,
        text=True,
        check=False,
        timeout=5,
    )
    assert result.returncode == build_status, result.stderr
    values = dict(line.split("=", 1) for line in output.read_text().splitlines())
    assert values["build_id"] == build_id
    assert int(values["finished_at_epoch"]) >= int(values["started_at_epoch"])
    assert int(values["duration_seconds"]) >= 0


@pytest.mark.parametrize(
    "source,accepted_dev,status,allowed",
    [
        ("auto", False, "SUCCESS", True),
        ("auto", True, "SUCCESS", True),
        ("build-from-source", True, "FAILURE", False),
        ("promote-from-dev", False, "SUCCESS", False),
    ],
)
def test_backend_preparation_overlaps_but_join_refuses_failed_build(
    tmp_path, source, accepted_dev, status, allowed
):
    import json

    from tests.helpers.deployment_cli import manifest_index

    steps = yaml.safe_load(_read(".github/workflows/deploy-uat-implementation.yml"))["jobs"][
        "deploy"
    ]["steps"]
    start = next(step for step in steps if step.get("id") == "start-backend-image-build")
    join = next(step for step in steps if step.get("id") == "build-backend-image")
    fence = next(step for step in steps if step.get("id") == "install-account-deletion-fence")
    prepare = next(step for step in steps if step.get("id") == "document-mode")
    assert steps.index(start) < steps.index(prepare) < steps.index(join) < steps.index(fence)
    tools = tmp_path / "runner/release-tools"
    tools.mkdir(parents=True)
    shutil.copyfile(
        REPO_ROOT / "scripts/ci/await-prebuilt-image.sh", tools / "await-prebuilt-image.sh"
    )
    helpers = tmp_path / "scripts/ci"
    helpers.mkdir(parents=True)
    shutil.copyfile(
        REPO_ROOT / "scripts/ci/resolve-cloud-run-image.py", helpers / "resolve-cloud-run-image.py"
    )
    manifest, parent, child = manifest_index()
    dev = "gcr.io/hushh-pda-dev/consent-protocol@" + child
    pin = tmp_path / "pin.json"
    pin.write_text(json.dumps({"image_reference": dev} if accepted_dev else {}))
    calls, output = tmp_path / "calls", tmp_path / "output"
    values = {
        "env.GCP_PROJECT_ID": "hushh-pda-uat",
        "steps.resolve-sha.outputs.sha": "c" * 40,
        "github.run_id": "42",
        "github.run_attempt": "2",
    }

    original_pin = "/tmp/uat-dev-backend-image.json"  # noqa: S108 - rewrite authored constant into isolated fixture.
    original_image = "/tmp/uat-backend-image"  # noqa: S108 - no file is created here.

    def render(body):
        return (
            re.sub(r"\$\{\{\s*(.*?)\s*\}\}", lambda m: values[m[1]], body)
            .replace(original_pin, str(pin))
            .replace(original_image, str(tmp_path / "backend-image"))
        )

    guard = r"""
    gcloud() {
      printf '%s\n' "$*" >> "$CALLS"
      case "$1 $2 ${3:-}" in
        "builds submit --async") echo 11111111-1111-4111-8111-111111111111 ;;
        "builds describe "*) echo "$BUILD_STATUS" ;;
        "container images describe") echo "$PARENT_DIGEST" ;;
        "container images add-tag"|"auth configure-docker gcr.io") ;;
        *) echo "Unexpected cloud command" >&2; return 71 ;;
      esac
    }
    docker() { printf '%s\n' "$MANIFEST"; }
    export -f gcloud docker
    """
    env = {
        **os.environ,
        "CALLS": str(calls),
        "GITHUB_OUTPUT": str(output),
        "RUNNER_TEMP": str(tools.parent),
        "BACKEND_IMAGE_SOURCE": source,
        "BUILD_STATUS": status,
        "MANIFEST": manifest,
        "PARENT_DIGEST": parent,
    }
    started = subprocess.run(  # noqa: S603 - authored release step; synthetic cloud commands only.
        [shutil.which("bash") or "bash", "-eo", "pipefail", "-c", guard + render(start["run"])],
        cwd=tmp_path,
        env=env,
        text=True,
        capture_output=True,
        timeout=5,
    )
    if source == "promote-from-dev" and not accepted_dev:
        assert started.returncode != 0 and not calls.exists()
        return
    assert started.returncode == 0, started.stderr
    pins = dict(line.split("=", 1) for line in output.read_text().splitlines())
    assert pins["image_tag"] == "uat-" + "c" * 40 + "-42-2"
    env.update(
        IMAGE_SOURCE=pins["image_source"],
        IMAGE_TAG=pins["image_tag"],
        IMAGE_REPOSITORY=pins["image_repository"],
        DEV_IMAGE=pins.get("dev_image", ""),
        BACKEND_IMAGE_BUILD_ID=pins.get("build_id", ""),
    )
    joined = subprocess.run(  # noqa: S603 - authored join; real bounded waiter with synthetic providers.
        [shutil.which("bash") or "bash", "-eo", "pipefail", "-c", guard + render(join["run"])],
        cwd=tmp_path,
        env=env,
        text=True,
        capture_output=True,
        timeout=5,
    )
    assert (joined.returncode == 0) is allowed, joined.stdout + joined.stderr
    observed = calls.read_text().splitlines()
    assert sum(line.startswith("builds submit") for line in observed) == (
        pins["image_source"] == "build-from-source"
    )
    if allowed:
        assert (
            "image_reference=gcr.io/hushh-pda-uat/consent-protocol@" + child in output.read_text()
        )
    else:
        assert not any(line.startswith("container images describe") for line in observed)


@pytest.mark.parametrize("first_cancel_fails", [False, True])
def test_cleanup_stops_both_owned_builds_even_before_mutation(tmp_path, first_cancel_fails):
    steps = yaml.safe_load(_read(".github/workflows/deploy-uat-implementation.yml"))["jobs"][
        "deploy"
    ]["steps"]
    cleanup = next(
        step for step in steps if step.get("name") == "Cancel unused parallel image builds"
    )
    assert "begin-uat-mutation" not in cleanup["if"]
    body = cleanup["run"].replace("${{ env.GCP_PROJECT_ID }}", "hushh-pda-uat")
    first, second = (f"{d * 8}-{d * 4}-4{d * 3}-8{d * 3}-{d * 12}" for d in "12")
    calls = tmp_path / "calls"
    guard = r"""
    gcloud() {
      printf '%s\n' "$*" >> "$CALLS"
      if [ "$2" = describe ]; then echo WORKING; return 0; fi
      if [ "$2" = cancel ]; then
        [ "$3" != "$BACKEND_IMAGE_BUILD_ID" ] || [ "$FIRST_CANCEL_FAILS" != true ]
      else return 72; fi
    }
    """
    result = subprocess.run(  # noqa: S603 - authored cleanup against fixed synthetic build identities.
        [shutil.which("bash") or "bash", "-eo", "pipefail", "-c", guard + body],
        env={
            **os.environ,
            "CALLS": str(calls),
            "BACKEND_IMAGE_BUILD_ID": first,
            "FRONTEND_IMAGE_BUILD_ID": second,
            "FIRST_CANCEL_FAILS": str(first_cancel_fails).lower(),
        },
        text=True,
        capture_output=True,
        timeout=5,
    )
    assert (result.returncode != 0) is first_cancel_fails
    cancelled = [
        line for line in calls.read_text().splitlines() if line.startswith("builds cancel")
    ]
    assert len(cancelled) == 2 and first in cancelled[0] and second in cancelled[1]


@pytest.mark.parametrize("wrong_revision", [None, "backend", "frontend"])
def test_uat_core_preverification_retains_serving_proof_without_analytics(tmp_path, wrong_revision):
    import json
    import sys

    steps = yaml.safe_load(_read(".github/workflows/deploy-uat-implementation.yml"))["jobs"][
        "deploy"
    ]["steps"]
    step = next(row for row in steps if row.get("id") == "current-state")
    program = step["run"].split("python3 - <<'PY'\n", 1)[1].rsplit("PY", 1)[0]
    values = {
        "steps.scope.outputs.deploy_backend": "true",
        "steps.scope.outputs.deploy_frontend": "true",
        "steps.candidate-state.outputs.backend_revision": "backend-current",
        "steps.candidate-state.outputs.frontend_revision": "frontend-current",
        "env.LEGACY_UAT_ANALYTICS_REQUIRED": "false",
        "steps.verify-analytics-uat.outcome": "skipped",
    }
    program = re.sub(r"\$\{\{\s*(.*?)\s*\}\}", lambda m: values[m[1]], program)
    for lane in ("backend", "frontend"):
        path = tmp_path / f"{lane}.json"
        path.write_text(
            json.dumps(
                {
                    "status": {
                        "url": f"https://{lane}.example",
                        "traffic": [
                            {
                                "percent": 100,
                                "revisionName": f"{lane}-wrong"
                                if wrong_revision == lane
                                else f"{lane}-current",
                            }
                        ],
                    }
                }
            )
        )
        program = program.replace(
            json.dumps(f"/tmp/uat-{lane}-promoted-service.json"),  # noqa: S108 - source literal only
            json.dumps(str(path)),
        )
    result = subprocess.run(  # noqa: S603 - authored readback program and synthetic service snapshots
        [sys.executable, "-c", program],
        capture_output=True,
        text=True,
        env={**os.environ, "GITHUB_OUTPUT": str(tmp_path / "output")},
        timeout=10,
    )
    assert result.returncode == (1 if wrong_revision else 0), result.stderr
    if wrong_revision:
        assert "Promoted revision mismatch" in result.stderr
    else:
        assert "backend_revision=backend-current" in (tmp_path / "output").read_text()


@pytest.mark.parametrize(
    (
        "traffic_posture",
        "promote_dark_train",
        "hold_active",
        "sentinel_present",
        "expect_reconcile",
    ),
    [
        ("live", "false", True, True, False),
        ("live", "false", True, False, False),
        ("live", "false", False, False, False),
        ("stage_dark", "false", True, True, True),
        ("live", "true", True, True, True),
        ("live", "false", False, True, True),
    ],
)
def test_production_sandbox_reconcile_preserves_dark_hold_and_skips_pre_sandbox_hotfix(
    tmp_path,
    traffic_posture,
    promote_dark_train,
    hold_active,
    sentinel_present,
    expect_reconcile,
):
    workflow = yaml.safe_load(_read(".github/workflows/deploy-production.yml"))
    steps = workflow["jobs"]["deploy"]["steps"]
    step = next(row for row in steps if row.get("id") == "reconcile-prod-sandbox-cluster")
    script = step["run"]
    substitutions = {
        "github.event.inputs.sha": "d976e956f47c37bac026af78310c67a0010ddd6d",
        "github.run_id": "46309239544",
        "github.run_attempt": "1",
        "env.GCP_PROJECT_ID": "hushh-pda",
    }
    script = re.sub(r"\$\{\{\s*(.*?)\s*\}\}", lambda m: substitutions[m[1]], script)

    if hold_active is not None:
        hold_file = tmp_path / "deploy" / "production-dark-stage-hold.json"
        hold_file.parent.mkdir(parents=True, exist_ok=True)
        hold_file.write_text(json.dumps({"active": hold_active}), encoding="utf-8")
    if sentinel_present:
        sentinel_file = (
            tmp_path
            / "consent-protocol"
            / "hushh_mcp"
            / "services"
            / "agent_sandbox"
            / "sentinel_proxy_server.py"
        )
        sentinel_file.parent.mkdir(parents=True, exist_ok=True)
        sentinel_file.write_text("# sentinel\n", encoding="utf-8")

    reconcile_script = tmp_path / "scripts" / "deploy" / "reconcile-sandbox-cluster.sh"
    reconcile_script.parent.mkdir(parents=True, exist_ok=True)
    reconcile_script.write_text(
        'printf "reconcile %s\n" "$HUSSH_EXPECTED_POD_TAG" >> "$CALLS_LOG"\n',
        encoding="utf-8",
    )

    calls_log = tmp_path / "calls.log"
    stub = """
gcloud() {
  printf 'gcloud %s\n' "$*" >> "$CALLS_LOG"
}
"""
    result = subprocess.run(  # noqa: S603 - authored workflow step contract test
        ["/bin/bash", "-euc", stub + script],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env={
            **os.environ,
            "CALLS_LOG": str(calls_log),
            "TRAFFIC_POSTURE": traffic_posture,
            "PROMOTE_DARK_TRAIN": promote_dark_train,
            "TARGET_SHA": "d976e956f47c37bac026af78310c67a0010ddd6d",
        },
        timeout=10,
    )
    assert result.returncode == 0, result.stderr
    calls = calls_log.read_text(encoding="utf-8").splitlines() if calls_log.exists() else []
    if expect_reconcile:
        assert any(line.startswith("gcloud builds submit") for line in calls), calls
        assert any(line.startswith("reconcile prod-") for line in calls), calls
    else:
        assert calls == [], f"Expected sandbox reconcile to be skipped, got: {calls}"
