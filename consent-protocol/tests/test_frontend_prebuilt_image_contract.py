"""Contract for the parallel, digest-pinned frontend image build.

Every deploy lane starts ``deploy/frontend-image.cloudbuild.yaml`` next to the
backend image build, pins the pushed image to an immutable digest right before
the frontend deploy, and deploys that digest through
``deploy/frontend.cloudbuild.yaml`` with ``_SKIP_IMAGE_BUILD=true``. These tests
run the real step bodies with guarded ``gcloud``/``docker`` stand-ins, so a
regression shows up as a behaviour change rather than a missing string.
"""

from __future__ import annotations

import base64
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from tests.helpers.deployment_cli import frontend_deploy_script
from tests.helpers.deployment_cli import manifest_index as _manifest_index

ROOT = Path(__file__).resolve().parents[2]
FRONTEND_BUILD = ROOT / "deploy" / "frontend.cloudbuild.yaml"
FRONTEND_IMAGE_BUILD = ROOT / "deploy" / "frontend-image.cloudbuild.yaml"
AWAIT_SCRIPT = ROOT / "scripts" / "ci" / "await-prebuilt-image.sh"
LANES = {
    "uat": (".github/workflows/deploy-uat-implementation.yml", "hushh-pda-uat"),
    "production": (".github/workflows/deploy-production.yml", "hushh-pda"),
    "dev": (".github/workflows/deploy-dev-implementation.yml", "hushh-pda-dev"),
}
DIGEST = "sha256:" + "a" * 64
BUILD_ID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"


def _bash() -> str:
    bash = shutil.which("bash")
    assert bash is not None, "Bash is required to run the deploy step bodies"
    return bash


def _steps(path: Path) -> dict[str, dict]:
    config = yaml.safe_load(path.read_text(encoding="utf-8"))
    return {step["id"]: step for step in config["steps"]}


def _body(step: dict) -> str:
    assert step["entrypoint"] == "bash"
    assert step["args"][0] == "-c"
    return str(step["args"][1])


def _without_first_line(script: str) -> str:
    first, _, rest = script.partition("\n")
    assert first == "set -euo pipefail"
    return rest


def _substitute(script: str, values: dict[str, str]) -> str:
    """Apply Cloud Build's simple ${_NAME} substitution, nothing else."""

    def replace(match: re.Match[str]) -> str:
        return values[match.group(1)]

    return re.sub(r"\$\{(_[A-Z0-9_]+)\}", replace, script)


def _run(script: str, *, env: dict[str, str] | None = None, cwd: Path = ROOT):
    environment = os.environ.copy()
    environment.pop("BASH_ENV", None)
    environment.update(env or {})
    return subprocess.run(  # noqa: S603 - trusted repo scripts, fixed inputs, guarded commands
        [_bash(), "-c", script],
        cwd=cwd,
        env=environment,
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )


# --- Cloud Build configs -----------------------------------------------------


def test_image_build_steps_stay_identical_to_the_combined_build() -> None:
    assert (
        "!scripts/deploy/resolve-google-sign-in-client.sh"
        in (ROOT / ".gcloudignore").read_text().splitlines()
    )
    combined = _steps(FRONTEND_BUILD)
    image_only = _steps(FRONTEND_IMAGE_BUILD)
    assert list(image_only) == ["resolve-google-contacts-client-config", "build-frontend-image"]
    assert "deploy-frontend" in combined

    for step_id in image_only:
        shared = _without_first_line(_body(image_only[step_id]))
        # The combined config may only PREPEND checks (Cloud Run sizing, the
        # prebuilt guard); the build logic itself must be byte-identical.
        assert _body(combined[step_id]).endswith(shared), step_id
        for key in ("name", "secretEnv"):
            assert image_only[step_id].get(key) == combined[step_id].get(key), (step_id, key)

    image_config = yaml.safe_load(FRONTEND_IMAGE_BUILD.read_text(encoding="utf-8"))
    combined_config = yaml.safe_load(FRONTEND_BUILD.read_text(encoding="utf-8"))
    assert image_config["availableSecrets"] == combined_config["availableSecrets"]
    assert image_config["options"] == combined_config["options"]
    assert image_config["timeout"] == combined_config["timeout"]
    assert "images" not in image_config
    for name, default in image_config["substitutions"].items():
        if name != "_IMAGE_TAG":
            assert combined_config["substitutions"][name] == default, name


def test_recorded_recovery_frontend_recipes_preserve_the_reviewed_build_contract():
    """Replay each reviewed change and reject any other recovery recipe drift."""
    source = "84b80bcab6b5b7a4de21a5a992d3c969dacba5b9"
    runtime = _steps(FRONTEND_IMAGE_BUILD)["resolve-google-contacts-client-config"]
    assert re.fullmatch(
        r"gcr.io/google.com/cloudsdktool/google-cloud-cli:[\w.-]+@sha256:[0-9a-f]{64}",
        runtime["name"],
    )
    assert any(
        value.startswith("PATH=") and "/platform/bundledpythonunix/bin" in value
        for value in runtime["env"]
    )
    changed = 0
    for path in (FRONTEND_IMAGE_BUILD, FRONTEND_BUILD):
        relative = path.relative_to(ROOT).as_posix()
        historical = yaml.safe_load(
            subprocess.check_output(  # noqa: S603 -- fixed Git source.
                ["git", "show", f"{source}:{relative}"], cwd=ROOT, text=True
            )
        )
        reviewed = yaml.safe_load(path.read_text())
        for step in historical["steps"]:
            if step["name"] == "gcr.io/google.com/cloudsdktool/cloud-sdk":
                assert "env" not in step
                step["name"], step["env"] = runtime["name"], runtime["env"]
                changed += 1
        historical["substitutions"]["_ONE_MAIN_CHAT_LOCATION_ENABLED"] = "false"
        historical["substitutions"]["_ONE_CONNECTOR_SWITCHES"] = "mail=true:calendar=true"
        historical["substitutions"]["_PUPPY_ONE_ENABLED"] = ""
        build_step = next(
            step for step in historical["steps"] if step["id"] == "build-frontend-image"
        )
        body = build_step["args"][1]
        cache_note = (
            "# Registry layer cache (buildx, mode=max): caches the npm ci + next build layers\n"
            "# so an unchanged package-lock turns dependency install into a cache hit. First\n"
            "# build after this lands is cold (seeds :buildcache); later builds are minutes.\n"
        )
        assert body.count(cache_note) == 1
        body = body.replace(cache_note, "")
        ga4_note = (
            "# The analytics measurement id must belong to the environment being\n"
            "# built. uat.hushh.ai currently ships G-2PCECPSKCR -- the production id\n"
            "# -- so every UAT session writes into the production GA4 property\n"
            "# (~1,052 events from 14 devices over a month), and the UAT property\n"
            "# receives none of the validation traffic it exists for.\n"
            "#\n"
            "# The pipeline itself is correct: the id is read from Secret Manager in\n"
            "# $PROJECT_ID, so each environment already resolves its own secret. The\n"
            "# wrong value is stored in the secret. This check refuses to bake a\n"
            "# swapped id into an image, in either direction, so the next occurrence\n"
            "# fails the build instead of silently polluting a property for months.\n"
            "#\n"
            "# Both ids are public -- they ship in the HTML of every page -- and are\n"
            "# the ones recorded in\n"
            "# .agents/skills/analytics-observability-governance/references/property-stream-dataset-matrix.md\n"
        )
        cache_to = ":buildcache,mode=max"
        assert body.count(cache_to) == 1
        body = body.replace(cache_to, cache_to + ",compression=zstd,compression-level=3")
        assert body.count(ga4_note) == 1
        body = body.replace(
            ga4_note, "# Refuse cross-environment GA4 measurement IDs (prod vs UAT).\n"
        )
        line_end = " " + chr(92) + "\n"
        environment_arg = "  --build-arg NEXT_PUBLIC_APP_ENV=${_APP_ENV}" + line_end
        puppy_arg = "  --build-arg NEXT_PUBLIC_PUPPY_ONE_ENABLED=${_PUPPY_ONE_ENABLED}" + line_end
        assert body.count(environment_arg) == 1
        body = body.replace(environment_arg, environment_arg + puppy_arg)
        connector_case = (
            'case "${_ONE_CONNECTOR_SWITCHES}" in\n'
            '  "") ONE_MAIL_ENABLED_VAL="true"; ONE_CALENDAR_ENABLED_VAL="true" ;;\n'
            '  mail=true:calendar=true) ONE_MAIL_ENABLED_VAL="true"; ONE_CALENDAR_ENABLED_VAL="true" ;;\n'
            '  mail=true:calendar=false) ONE_MAIL_ENABLED_VAL="true"; ONE_CALENDAR_ENABLED_VAL="false" ;;\n'
            '  mail=false:calendar=true) ONE_MAIL_ENABLED_VAL="false"; ONE_CALENDAR_ENABLED_VAL="true" ;;\n'
            '  mail=false:calendar=false) ONE_MAIL_ENABLED_VAL="false"; ONE_CALENDAR_ENABLED_VAL="false" ;;\n'
            '  *) echo "Invalid _ONE_CONNECTOR_SWITCHES (${_ONE_CONNECTOR_SWITCHES})." >&2; exit 1 ;;\n'
            "esac\n"
        )
        docker_auth = "gcloud auth configure-docker gcr.io --quiet || true\n"
        assert body.count(docker_auth) == 1
        body = body.replace(docker_auth, connector_case + docker_auth)
        check_in_arg = "  --build-arg NEXT_PUBLIC_ONE_LOCATION_NEARBY_CHECK_IN=${_ONE_LOCATION_NEARBY_CHECK_IN}"
        location_arg = "  --build-arg NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED=${_ONE_MAIN_CHAT_LOCATION_ENABLED}"
        mail_arg = "  --build-arg NEXT_PUBLIC_ONE_MAIL_ENABLED=$$ONE_MAIL_ENABLED_VAL"
        calendar_arg = "  --build-arg NEXT_PUBLIC_ONE_CALENDAR_ENABLED=$$ONE_CALENDAR_ENABLED_VAL"
        assert body.count(check_in_arg + line_end) == 1
        build_step["args"][1] = body.replace(
            check_in_arg + line_end,
            check_in_arg
            + line_end
            + location_arg
            + line_end
            + mail_arg
            + line_end
            + calendar_arg
            + line_end,
        )
        if path == FRONTEND_BUILD:
            resolve_step = next(
                step
                for step in historical["steps"]
                if step["id"] == "resolve-google-contacts-client-config"
            )
            old_resolve_min_block = (
                'require_non_negative_int "_CLOUD_RUN_MIN_INSTANCES" "${_CLOUD_RUN_MIN_INSTANCES}"\n'
                'require_positive_int "_CLOUD_RUN_MAX_INSTANCES" "${_CLOUD_RUN_MAX_INSTANCES}"\n'
                'require_positive_int "_CLOUD_RUN_CONCURRENCY" "${_CLOUD_RUN_CONCURRENCY}"\n'
                'require_positive_int "_CLOUD_RUN_TIMEOUT_SECONDS" "${_CLOUD_RUN_TIMEOUT_SECONDS}"\n'
                'if [[ "${_CLOUD_RUN_MAX_INSTANCES}" -lt "${_CLOUD_RUN_MIN_INSTANCES}" ]]; then\n'
                '  echo "_CLOUD_RUN_MAX_INSTANCES must be greater than or equal to _CLOUD_RUN_MIN_INSTANCES." >&2\n'
                "  exit 1\n"
                "fi"
            )
            new_resolve_min_block = (
                'min_instances_raw="${_CLOUD_RUN_MIN_INSTANCES}"\n'
                'min_instances_service="$${min_instances_raw%%:*}"\n'
                'if [[ "$${min_instances_raw}" == *:* ]]; then\n'
                '  min_instances_revision="$${min_instances_raw#*:}"\n'
                '  if [[ "$${min_instances_revision}" != "0" && "$${min_instances_revision}" != "1" ]]; then\n'
                "    echo \"_CLOUD_RUN_MIN_INSTANCES revision minScale must be 0 or 1, got '$${min_instances_revision}'.\" >&2\n"
                "    exit 1\n"
                "  fi\n"
                "fi\n"
                'require_non_negative_int "_CLOUD_RUN_MIN_INSTANCES" "$${min_instances_service}"\n'
                'require_positive_int "_CLOUD_RUN_MAX_INSTANCES" "${_CLOUD_RUN_MAX_INSTANCES}"\n'
                'require_positive_int "_CLOUD_RUN_CONCURRENCY" "${_CLOUD_RUN_CONCURRENCY}"\n'
                'require_positive_int "_CLOUD_RUN_TIMEOUT_SECONDS" "${_CLOUD_RUN_TIMEOUT_SECONDS}"\n'
                'if [[ "${_CLOUD_RUN_MAX_INSTANCES}" -lt "$${min_instances_service}" ]]; then\n'
                '  echo "_CLOUD_RUN_MAX_INSTANCES must be greater than or equal to _CLOUD_RUN_MIN_INSTANCES." >&2\n'
                "  exit 1\n"
                "fi"
            )
            assert resolve_step["args"][1].count(old_resolve_min_block) == 1
            resolve_step["args"][1] = resolve_step["args"][1].replace(
                old_resolve_min_block, new_resolve_min_block
            )
            deploy_step = next(
                step for step in historical["steps"] if step["id"] == "deploy-frontend"
            )
            vpc_block = (
                'if [[ -n "${_VPC_CONNECTOR}" ]]; then\n'
                '  cmd+=("--vpc-connector=${_VPC_CONNECTOR}" "--vpc-egress=private-ranges-only")\n'
                "fi"
            )
            vpc_block_with_clear = (
                'if [[ -n "${_VPC_CONNECTOR}" ]]; then\n'
                '  cmd+=("--vpc-connector=${_VPC_CONNECTOR}" "--vpc-egress=private-ranges-only")\n'
                "else\n"
                '  cmd+=("--clear-vpc-connector")\n'
                "fi"
            )
            assert deploy_step["args"][1].count(vpc_block) == 1
            deploy_step["args"][1] = deploy_step["args"][1].replace(vpc_block, vpc_block_with_clear)
            cmd_anchor = 'cmd=(\n  gcloud run deploy "${_FRONTEND_SERVICE}"'
            stage_env_prefix = (
                'stage_backend_env=""\n'
                'if [[ "${_TRAFFIC_POSTURE}" == stage_dark && "${_DEPLOY_ENV}" == "production" && -z "${_SECRET_PREFIX}" ]]; then\n'
                '  backend_run_url="$(gcloud run services describe "consent-protocol" \\\n'
                '    --project="$PROJECT_ID" --region="${_REGION}" \\\n'
                "    --format='value(status.url)' 2>/dev/null || true)\"\n"
                '  if [[ "${backend_run_url}" == https://*.a.run.app ]]; then\n'
                '    stage_backend_env=",STAGE_BACKEND_URL=https://stage---${backend_run_url#https://}"\n'
                "  fi\n"
                "fi\n\n"
            )
            assert deploy_step["args"][1].count(cmd_anchor) == 1
            deploy_step["args"][1] = deploy_step["args"][1].replace(
                cmd_anchor, stage_env_prefix + cmd_anchor
            )
            mail_env_tail = 'MAIL_API_ENDPOINT=${_MAIL_API_ENDPOINT}"'
            assert deploy_step["args"][1].count(mail_env_tail) == 1
            deploy_step["args"][1] = deploy_step["args"][1].replace(
                mail_env_tail, 'MAIL_API_ENDPOINT=${_MAIL_API_ENDPOINT}${stage_backend_env}"'
            )
            cmd_anchor = "cmd=(\n  gcloud run deploy"
            historical["substitutions"]["_TRAFFIC_POSTURE"] = "live"
            min_parse_prefix = (
                'if [[ "${_TRAFFIC_POSTURE}" == stage_dark ]]; then\n'
                '  [[ "${_DEPLOY_ENV}" == production && "${_CLOUD_RUN_NO_TRAFFIC}" == true && -n "$stage_backend_env" ]] || exit 1\n'
                '  frontend_min_flags=("--min-instances=1")\n'
                'elif [[ "${_CLOUD_RUN_MIN_INSTANCES}" == *:* ]]; then\n'
                '  frontend_raw_min="${_CLOUD_RUN_MIN_INSTANCES}"\n'
                "  frontend_min_flags=(\n"
                '    "--min=$${frontend_raw_min%%:*}"\n'
                '    "--min-instances=$${frontend_raw_min#*:}"\n'
                "  )\n"
                "else\n"
                "  frontend_min_flags=(\n"
                '    "--min=${_CLOUD_RUN_MIN_INSTANCES}"\n'
                '    "--min-instances=0"\n'
                "  )\n"
                "fi\n\n"
            )
            assert deploy_step["args"][1].count(cmd_anchor) == 1
            deploy_step["args"][1] = deploy_step["args"][1].replace(
                cmd_anchor, min_parse_prefix + cmd_anchor
            )
            old_min_block = (
                '  "--max=${_CLOUD_RUN_MAX_INSTANCES}"\n'
                '  "--min=${_CLOUD_RUN_MIN_INSTANCES}"\n'
                '  "--max-instances=${_CLOUD_RUN_MAX_INSTANCES}"\n'
                '  "--min-instances=0"\n'
            )
            new_min_block = (
                '  "$${frontend_min_flags[@]}"\n  "--max-instances=${_CLOUD_RUN_MAX_INSTANCES}"\n'
            )
            assert deploy_step["args"][1].count(old_min_block) == 1
            deploy_step["args"][1] = deploy_step["args"][1].replace(old_min_block, new_min_block)
            old_iam = 'if [[ -z "${_SECRET_PREFIX}" ]]; then\n  cmd+=("--allow-unauthenticated")'
            new_iam = (
                'if [[ "${_TRAFFIC_POSTURE}" != stage_dark ]]; then\n'
                '  cmd+=("--max=${_CLOUD_RUN_MAX_INSTANCES}")\n'
                "fi\n"
                'if [[ -z "${_SECRET_PREFIX}" && "${_TRAFFIC_POSTURE}" != stage_dark ]]; then\n'
                '  cmd+=("--allow-unauthenticated")'
            )
            assert deploy_step["args"][1].count(old_iam) == 1
            deploy_step["args"][1] = deploy_step["args"][1].replace(old_iam, new_iam)
        assert historical["options"]["machineType"] == "E2_HIGHCPU_8"
        historical["options"]["machineType"] = "E2_HIGHCPU_32"
        assert historical == reviewed
    assert changed == 3


@pytest.mark.parametrize(
    "environment,prefix", [("dev", "dev.one"), ("uat", "uat.one"), ("production", "one")]
)
@pytest.mark.parametrize("domain", ["hushh.ai", "hussh.ai", "hussh.si"])
def test_image_build_accepts_only_registered_environment_origins(environment, prefix, domain):
    step = _body(_steps(FRONTEND_IMAGE_BUILD)["resolve-google-contacts-client-config"])
    # Run the actual catalog guard without cloud calls or writes to /workspace.
    guard = step[step.index('python3 - "${_DEPLOY_ENV}"') : step.index("\nPY_RP") + len("\nPY_RP")]
    guard = guard.replace("${_DEPLOY_ENV}", environment).replace("$$", "$")
    hostname = f"{prefix}.{domain}"
    allowed = _run(
        "set -e\n" + guard + '\nprintf "%s" "$PASSKEY_RP_ID_VAL"',
        env={"PASSKEY_RP_ID_VAL": hostname},
    )
    assert allowed.returncode == 0, allowed.stderr
    assert allowed.stdout == hostname  # Validation must not change an existing RP.
    foreign_prefix = "one" if environment != "production" else "uat.one"
    for hostname in (f"{foreign_prefix}.{domain}", f"evil.{prefix}.{domain}"):
        refused = _run(guard, env={"PASSKEY_RP_ID_VAL": hostname})
        assert refused.returncode != 0
        assert "does not match the deployment environment" in refused.stderr


@pytest.mark.parametrize("mutation", [None, "missing_legacy", "cross_environment"])
def test_runtime_domain_guard_checks_the_catalog_not_removed_shell_branches(tmp_path, mutation):
    script = (ROOT / "scripts/ci/runtime-contract-check.sh").read_text()
    guard = script.split("<<'PY_LEGACY_RP'\n", 1)[1].split("\nPY_LEGACY_RP", 1)[0]
    aliases = json.loads((ROOT / "hushh-webapp/lib/vault/passkey-domain-aliases.json").read_text())
    if mutation == "missing_legacy":
        aliases["production"].remove("one.hushh.ai")
    elif mutation == "cross_environment":
        aliases["uat"].append("one.hushh.ai")
    catalog = tmp_path / "aliases.json"
    catalog.write_text(json.dumps(aliases))
    result = subprocess.run(  # noqa: S603 - actual repo guard, synthetic catalog
        [sys.executable, "-c", guard, str(catalog)],
        capture_output=True,
        text=True,
        check=False,
        timeout=5,
    )
    assert (result.returncode == 0) == (mutation is None), result.stderr


@pytest.mark.parametrize("environment", ["dev", "uat"])
def test_prebuilt_config_resolution_does_not_require_uploaded_source(tmp_path, environment):
    config = yaml.safe_load(FRONTEND_BUILD.read_text())
    values = {name: str(value) for name, value in config["substitutions"].items()}
    values["_SKIP_IMAGE_BUILD"] = "true"
    values["_DEPLOY_ENV"] = environment
    script = _substitute(
        _body(_steps(FRONTEND_BUILD)["resolve-google-contacts-client-config"]), values
    )
    script = script.replace("$$", "$").replace("/workspace/", str(tmp_path) + "/")
    guards = 'gcloud() { printf "%s" "synthetic.apps.googleusercontent.com"; };\n'
    result = _run(
        guards + script,
        env={
            "APP_FRONTEND_ORIGIN_VAL": f"https://{environment}.one.hussh.si",
            "PROJECT_ID": "synthetic-project",
        },
        cwd=tmp_path,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert (tmp_path / ".receipt-logo-url-template").read_text() == ""
    assert (tmp_path / ".google-sign-in-client-id").read_text() == ""


@pytest.mark.parametrize(
    "status,expected_code",
    [("present", 0), ("missing", 0), ("denied", 1), ("invalid", 1), ("empty", 1)],
)
def test_optional_google_sign_in_client_build_boundary(tmp_path, status, expected_code):
    client_id = "123456789-synthetic.apps.googleusercontent.com"
    config = yaml.safe_load(FRONTEND_IMAGE_BUILD.read_text())
    values = {name: str(value) for name, value in config["substitutions"].items()}
    values["_DEPLOY_ENV"] = "uat"
    script = (
        _substitute(
            _body(_steps(FRONTEND_IMAGE_BUILD)["resolve-google-contacts-client-config"]), values
        )
        .replace("$$", "$")
        .replace("/workspace/", str(tmp_path) + "/")
    )
    guards = """gcloud() {
      case "$*" in
        *--secret=NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID*|*--secret=NEXT_PUBLIC_GTM_ID*)
          printf '%s' 'synthetic' ;;
        *--secret=NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID*)
          printf '%s' 'synthetic.apps.googleusercontent.com' ;;
        *--secret=NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID*)
          case "$TEST_SIGN_IN_STATUS" in
            present) printf '%s\\r\\n' "$TEST_SIGN_IN_CLIENT" ;;
            missing) echo 'NOT_FOUND: synthetic absence' >&2; return 1 ;;
            denied) echo 'PERMISSION_DENIED: synthetic-private-payload' >&2; return 1 ;;
            invalid) printf '%s' 'synthetic-private-payload' ;;
            empty) return 0 ;;
          esac ;;
        *--secret=NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE*)
          echo 'NOT_FOUND: synthetic absence' >&2; return 1 ;;
        *) echo UNEXPECTED_CLOUD_COMMAND >&2; return 95 ;;
      esac
    };
    export -f gcloud;
"""
    guards += f"python3() {{ '{Path(sys.executable).as_posix()}' \"$@\"; }};\n"
    result = _run(
        guards + script,
        env={
            "APP_FRONTEND_ORIGIN_VAL": "https://uat.one.hussh.ai",
            "PROJECT_ID": "synthetic-project",
            "TEST_SIGN_IN_STATUS": status,
            "TEST_SIGN_IN_CLIENT": client_id,
        },
    )
    output = result.stdout + result.stderr
    assert result.returncode == expected_code, output
    assert client_id not in output
    assert "synthetic-private-payload" not in output
    assert "UNEXPECTED_" not in output
    expected = client_id if status == "present" else ""
    artifact = tmp_path / ".google-sign-in-client-id"
    assert artifact.read_text() == expected
    if expected_code:
        assert "Google sign-in OAuth client configuration" in output
        return

    build = _substitute(_body(_steps(FRONTEND_IMAGE_BUILD)["build-frontend-image"]), values)
    build = build.replace("$$", "$").replace("/workspace/", str(tmp_path) + "/")
    capture = tmp_path / "google-sign-in-docker-args.txt"
    build_guards = (
        "gcloud() { return 0; };\n"
        "docker() { "
        f'if [ "$1 $2" = "buildx build" ]; then printf "%s\\n" "$@" > "{capture}"; fi; '
        "return 0; };\n"
    )
    build_env = {
        name: "synthetic"
        for name in _steps(FRONTEND_IMAGE_BUILD)["build-frontend-image"]["secretEnv"]
    }
    build_env["PROJECT_ID"] = "synthetic-project"
    built = _run(build_guards + build, env=build_env)
    assert built.returncode == 0, built.stdout + built.stderr
    assert f"NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID={expected}" in capture.read_text().splitlines()
    assert client_id not in built.stdout + built.stderr
    assert not artifact.exists()
    dockerfile = (ROOT / "hushh-webapp" / "Dockerfile").read_text()
    assert "ARG NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID\n" in dockerfile
    assert (
        "ENV NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID=$NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID\n"
        in dockerfile
    )


@pytest.mark.parametrize(
    "environment,receipt_status,key_prefix,suffix,expected_code",
    [
        ("uat", "present", "pk_", "&fallback=404&redirect=404", 0),
        ("uat", "missing", "pk_", "&fallback=404&redirect=404", 0),
        ("uat", "denied", "pk_", "&fallback=404&redirect=404", 1),
        ("uat", "present", "sk_", "&fallback=404&redirect=404", 1),
        ("uat", "present", "pk_", "&fallback=monogram&redirect=404", 1),
        ("uat", "present", "pk_", "&fallback=404", 1),
        ("production", "denied", "pk_", "&fallback=404&redirect=404", 0),
        ("dev", "denied", "pk_", "&fallback=404&redirect=404", 0),
    ],
)
def test_receipt_logo_build_boundary(
    tmp_path, environment, receipt_status, key_prefix, suffix, expected_code
):
    # Synthetic credentials only. No provider or deployment is contacted.
    template = "https://img.logo.dev/{domain}?token=" + key_prefix + "x" * 32 + suffix
    config = yaml.safe_load(FRONTEND_IMAGE_BUILD.read_text())
    values = {name: str(value) for name, value in config["substitutions"].items()}
    values["_DEPLOY_ENV"] = environment
    script = (
        _substitute(
            _body(_steps(FRONTEND_IMAGE_BUILD)["resolve-google-contacts-client-config"]), values
        )
        .replace("$$", "$")
        .replace("/workspace/", str(tmp_path) + "/")
    )
    guards = """gcloud() {
      case "$*" in
        *--secret=NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID*|*--secret=NEXT_PUBLIC_GTM_ID*)
          printf '%s' 'synthetic' ;;
        *--secret=NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID*)
          printf '%s' 'synthetic.apps.googleusercontent.com' ;;
        *--secret=NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID*|\
        *--secret=NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID*|\
        *--secret=NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI*|\
        *--secret=NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED*|\
        *--secret=NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID*)
          echo 'NOT_FOUND: synthetic absence' >&2; return 1 ;;
        *--secret=NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE*)
          case "$TEST_RECEIPT_STATUS" in
            present) printf '%s' "$TEST_RECEIPT_TEMPLATE" ;;
            missing) echo 'NOT_FOUND: synthetic absence' >&2; return 1 ;;
            denied) echo "PERMISSION_DENIED: $TEST_RECEIPT_TEMPLATE" >&2; return 1 ;;
          esac ;;
        *) echo UNEXPECTED_CLOUD_COMMAND >&2; return 95 ;;
      esac
    };
    export -f gcloud;
"""
    guards += f"python3() {{ '{Path(sys.executable).as_posix()}' \"$@\"; }};\n"
    origin = "one.hussh.si" if environment == "production" else f"{environment}.one.hussh.si"
    result = _run(
        guards + script,
        env={
            "APP_FRONTEND_ORIGIN_VAL": "https://" + origin,
            "PROJECT_ID": "synthetic-project",
            "TEST_RECEIPT_STATUS": receipt_status,
            "TEST_RECEIPT_TEMPLATE": template,
        },
    )
    output = result.stdout + result.stderr
    assert result.returncode == expected_code, output
    assert template not in output
    assert key_prefix + "x" * 32 not in output
    assert "UNEXPECTED_" not in output
    if expected_code:
        assert "receipt-logo" in output
        return

    expected = template if environment == "uat" and receipt_status == "present" else ""
    artifact = tmp_path / ".receipt-logo-url-template"
    assert artifact.read_text() == expected
    assert artifact.stat().st_mode & 0o777 == 0o600

    _verify_receipt_logo_image_build(tmp_path, values, template, expected, artifact)
    _verify_receipt_logo_run(expected)


def _verify_receipt_logo_image_build(tmp_path, values, template, expected, artifact) -> None:
    # Execute the real Docker step, capture arguments without running Docker,
    # and prove query separators/braces survive as one build argument.
    build = _substitute(_body(_steps(FRONTEND_IMAGE_BUILD)["build-frontend-image"]), values)
    build = build.replace("$$", "$").replace("/workspace/", str(tmp_path) + "/")
    capture = tmp_path / "docker-args.txt"
    build_guards = (
        "gcloud() { return 0; };\n"
        "docker() { "
        f'if [ "$1 $2" = "buildx build" ]; then printf "%s\\n" "$@" > "{capture}"; fi; '
        "return 0; };\n"
    )
    build_env = {
        name: "synthetic"
        for name in _steps(FRONTEND_IMAGE_BUILD)["build-frontend-image"]["secretEnv"]
    }
    build_env["PROJECT_ID"] = "synthetic-project"
    built = _run(build_guards + build, env=build_env)
    assert built.returncode == 0, built.stdout + built.stderr
    assert f"NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE={expected}" in capture.read_text().splitlines()
    assert template not in built.stdout + built.stderr
    assert not artifact.exists()


def _verify_receipt_logo_run(expected: str) -> None:
    """Execute Docker's build shell while keeping a blank logo truly unset."""
    dockerfile = (ROOT / "hushh-webapp" / "Dockerfile").read_text()
    assert "ARG NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE\n" in dockerfile
    run = re.search(r"^RUN if .*?npm run build$", dockerfile, re.MULTILINE | re.DOTALL)
    assert run is not None
    npm_guards = (
        "npm() { "
        'if [ "$1 $2" != "run build" ]; then return 95; fi; '
        'if [ -n "$TEST_EXPECTED_TEMPLATE" ]; then '
        '[ "$NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE" = "$TEST_EXPECTED_TEMPLATE" ]; '
        'else [ "${NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE+x}" != x ]; fi; };\n'
    )
    next_build = _run(
        npm_guards + run.group(0).removeprefix("RUN "),
        env={"NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE": expected, "TEST_EXPECTED_TEMPLATE": expected},
    )
    assert next_build.returncode == 0, next_build.stdout + next_build.stderr


def test_image_build_config_never_deploys() -> None:
    config = yaml.safe_load(FRONTEND_IMAGE_BUILD.read_text(encoding="utf-8"))
    bodies = [_body(step) for step in config["steps"]]
    assert not any("gcloud run" in body for body in bodies)
    assert not any("${_SKIP_IMAGE_BUILD}" in body for body in bodies)
    assert "_SKIP_IMAGE_BUILD" not in config["substitutions"]
    assert "--push" in bodies[-1]


def _native_secret_guard(trace: Path, client: str, cases: list[str]) -> str:
    return (
        "gcloud() { local secret=''; for arg in \"$@\"; do "
        'case "$arg" in --secret=*) secret="${arg#--secret=}" ;; esac; done; '
        f'printf "%s\\n" "$secret" >> {shlex.quote(str(trace))}; '
        'case "$secret" in '
        f"NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID) printf '%s' {shlex.quote(client)} ;; "
        + "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID|NEXT_PUBLIC_GTM_ID) printf synthetic ;; "
        + "NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID|NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE) echo 'NOT_FOUND: synthetic absence' >&2; return 1 ;; "
        + " ".join(cases)
        + " *) echo UNEXPECTED_CLOUD_COMMAND >&2; return 95 ;; esac; };\nexport -f gcloud;\n"
    )


@pytest.mark.parametrize(
    ("lane", "native_result", "expected_code", "enabled"),
    [
        ("dev", "configured", 0, "true"),
        ("dev", "missing", 0, "false"),
        ("dev", "denied", 1, None),
        ("uat", "configured", 0, "false"),
        ("production", "configured", 0, "false"),
    ],
)
def test_native_public_clients_resolve_only_in_dev_and_fail_closed(
    tmp_path: Path, lane: str, native_result: str, expected_code: int, enabled: str | None
) -> None:
    """Run the real resolver/build bodies; absence must differ from denied access."""
    config = yaml.safe_load(FRONTEND_IMAGE_BUILD.read_text(encoding="utf-8"))
    values = {name: str(value) for name, value in config["substitutions"].items()}
    values.update({"_DEPLOY_ENV": lane, "_APP_ENV": lane})
    client = "123456789012-synthetic.apps.googleusercontent.com"
    trace = tmp_path / "secret-names"
    pins = {
        "NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID": client,
        "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID": client,
        "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI": "com.hussh.app:/oauth2redirect",
        "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED": "true",
    }
    cases = []
    for name, value in pins.items():
        if native_result == "configured":
            command = f"printf '%s' {shlex.quote(value)}"
        else:
            error = "NOT_FOUND" if native_result == "missing" else "PERMISSION_DENIED"
            command = f"echo '{error}: synthetic refusal' >&2; return 1"
        cases.append(f"{name}) {command} ;;")
    guard = _native_secret_guard(trace, client, cases)
    resolver = _substitute(
        _body(_steps(FRONTEND_IMAGE_BUILD)["resolve-google-contacts-client-config"]), values
    )
    resolver = resolver.replace("$$", "$").replace("/workspace", str(tmp_path))
    dev_workflow = yaml.safe_load((ROOT / LANES["dev"][0]).read_text(encoding="utf-8"))
    origin = {
        "dev": dev_workflow["env"]["APP_FRONTEND_ORIGIN"],
        "uat": "https://uat.one.hushh.ai",
        "production": "https://one.hushh.ai",
    }[lane]
    result = _run(
        guard + resolver,
        env={"APP_FRONTEND_ORIGIN_VAL": origin, "PROJECT_ID": "synthetic-project"},
    )
    assert result.returncode == expected_code, result.stderr
    assert client not in result.stdout + result.stderr
    assert "UNEXPECTED_CLOUD_COMMAND" not in result.stdout + result.stderr
    requested = [
        name
        for name in trace.read_text().splitlines()
        if name not in {"NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID", "NEXT_PUBLIC_GTM_ID"}
    ]
    if lane != "dev":
        expected_requests = [
            "NEXT_PUBLIC_GOOGLE_OAUTH_CLIENT_ID",
            "NEXT_PUBLIC_GOOGLE_SIGN_IN_CLIENT_ID",
        ]
        if lane == "uat":
            expected_requests.append("NEXT_PUBLIC_RECEIPT_LOGO_URL_TEMPLATE")
        assert requested == expected_requests
    if expected_code:
        assert "Unable to access native Google" in result.stderr
        return
    directory = tmp_path / ".google-native-connectors"
    assert (directory / "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED").read_text() == enabled
    if native_result == "missing" or lane != "dev":
        assert (directory / "NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID").read_text() == ""

    # The actual Docker command consumes these resolved pins, without echoing them.
    capture = tmp_path / "docker-args"
    build_guard = (
        "gcloud() { return 0; };\n"
        "docker() { if [ \"$1 $2\" = 'buildx build' ]; then "
        f"printf '%s\\n' \"$@\" > {shlex.quote(str(capture))}; fi; }};\n"
    )
    build = _substitute(_body(_steps(FRONTEND_IMAGE_BUILD)["build-frontend-image"]), values)
    build = build.replace("$$", "$").replace("/workspace", str(tmp_path))
    environment = {
        name: "synthetic"
        for name in _steps(FRONTEND_IMAGE_BUILD)["build-frontend-image"]["secretEnv"]
    }
    environment.update({"APP_FRONTEND_ORIGIN_VAL": origin, "PROJECT_ID": "synthetic-project"})
    built = _run(build_guard + build, env=environment)
    assert built.returncode == 0, built.stderr
    args = capture.read_text().splitlines()
    assert f"NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED={enabled}" in args
    expected_client = client if lane == "dev" and native_result == "configured" else ""
    for name in (
        "NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID",
        "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID",
    ):
        assert f"{name}={expected_client}" in args
    assert client not in built.stdout + built.stderr


def test_frontend_resolver_rejects_wrong_environment_origin_before_secret_reads(
    tmp_path: Path,
) -> None:
    config = yaml.safe_load(FRONTEND_IMAGE_BUILD.read_text(encoding="utf-8"))
    values = {name: str(value) for name, value in config["substitutions"].items()}
    values.update({"_DEPLOY_ENV": "dev", "_APP_ENV": "dev"})
    resolver = (
        _substitute(
            _body(_steps(FRONTEND_IMAGE_BUILD)["resolve-google-contacts-client-config"]), values
        )
        .replace("$$", "$")
        .replace("/workspace", str(tmp_path))
    )
    result = _run(
        "gcloud() { echo UNEXPECTED_CLOUD_COMMAND >&2; return 1; };\n" + resolver,
        env={
            "APP_FRONTEND_ORIGIN_VAL": "https://uat.one.hussh.si",
            "PROJECT_ID": "synthetic-project",
        },
    )
    assert result.returncode == 1
    assert "APP_FRONTEND_ORIGIN host does not match the deployment environment" in result.stderr
    assert "UNEXPECTED_CLOUD_COMMAND" not in result.stdout + result.stderr


def _native_runtime_profile_fixture(tmp_path: Path, pins: dict[str, str]) -> Path:
    """Copy the real shape verifier and templates; configure only synthetic pins."""
    verifier = tmp_path / "scripts" / "ops" / "verify-runtime-profile-env-shape.py"
    verifier.parent.mkdir(parents=True)
    shutil.copyfile(ROOT / "scripts" / "ops" / verifier.name, verifier)
    backend = tmp_path / "consent-protocol"
    backend.mkdir()
    for filename in (".env.example", ".env"):
        shutil.copyfile(ROOT / "consent-protocol" / ".env.example", backend / filename)
    frontend = tmp_path / "hushh-webapp"
    frontend.mkdir()
    for profile in ("local", "uat", "dev", "prod"):
        filename = f".env.{profile}.local"
        template = ROOT / "hushh-webapp" / f"{filename}.example"
        shutil.copyfile(template, frontend / template.name)
        lines = [
            line
            for line in template.read_text(encoding="utf-8").splitlines()
            if line.partition("=")[0] not in pins
        ]
        lines.extend(f"{name}={value}" for name, value in pins.items())
        (frontend / filename).write_text("\n".join(lines) + "\n", encoding="utf-8")
    return verifier


@pytest.mark.parametrize("unexpected_key", [False, True])
def test_native_configured_runtime_profiles_preserve_strict_env_shape(
    tmp_path: Path, unexpected_key: bool
) -> None:
    client = "123456789012-synthetic.apps.googleusercontent.com"
    pins = {
        "NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID": client,
        "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID": client,
        "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI": "com.hussh.app:/oauth2redirect",
        "NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED": "true",
    }
    verifier = _native_runtime_profile_fixture(tmp_path, pins)
    if unexpected_key:
        runtime = tmp_path / "hushh-webapp" / ".env.dev.local"
        runtime.write_text(
            runtime.read_text(encoding="utf-8")
            + "NEXT_PUBLIC_UNRECOGNIZED_CONNECTOR_PIN=synthetic\n",
            encoding="utf-8",
        )
    result = subprocess.run(  # noqa: S603 - real repo verifier, synthetic fixtures only
        [sys.executable, str(verifier), "--include-runtime"],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode == int(unexpected_key), result.stderr
    assert client not in result.stdout + result.stderr
    if unexpected_key:
        assert result.stderr.splitlines() == [
            "Runtime profile env shape check failed:",
            "- hushh-webapp/.env.dev.local: unexpected extra keys NEXT_PUBLIC_UNRECOGNIZED_CONNECTOR_PIN",
        ]
    else:
        assert result.stdout.strip() == "Runtime profile env shape check passed."


@pytest.mark.parametrize(
    ("skip_build", "image_reference", "expected_code", "expected_message"),
    [
        ("true", "gcr.io/hushh-pda-uat/hushh-webapp@" + DIGEST, 0, "Using prebuilt"),
        ("true", "", 1, "requires an immutable _IMAGE_REFERENCE digest"),
        ("true", "gcr.io/hushh-pda-uat/hushh-webapp:latest", 1, "requires an immutable"),
        ("maybe", "gcr.io/hushh-pda-uat/hushh-webapp@" + DIGEST, 1, "must be true or false"),
    ],
)
def test_prebuilt_mode_has_no_build(
    skip_build: str, image_reference: str, expected_code: int, expected_message: str
) -> None:
    script = _body(_steps(FRONTEND_BUILD)["build-frontend-image"])
    script = script.replace("${_SKIP_IMAGE_BUILD}", skip_build)
    script = script.replace("${_IMAGE_REFERENCE}", image_reference)
    guards = (
        "docker() { echo UNEXPECTED_BUILD_COMMAND >&2; return 95; }; "
        "gcloud() { echo UNEXPECTED_CLOUD_COMMAND >&2; return 96; };\n"
    )
    result = _run(guards + script)
    output = result.stdout + result.stderr
    assert result.returncode == expected_code, output
    assert expected_message in output
    assert "UNEXPECTED_" not in output


def _run_deploy_step(tmp_path: Path, overrides: dict[str, str]):
    config = yaml.safe_load(FRONTEND_BUILD.read_text(encoding="utf-8"))
    values = {name: str(value) for name, value in config["substitutions"].items()}
    values.update(overrides)
    script = _substitute(_body(_steps(FRONTEND_BUILD)["deploy-frontend"]), values)
    capture = tmp_path / "gcloud-run-deploy.txt"
    guards = (
        "gcloud() { "
        'if [ "$1 $2" = "secrets describe" ]; then return 1; fi; '
        f'if [ "$1 $2" = "run deploy" ]; then printf "%s\\n" "$@" > "{capture}"; return 0; fi; '
        "echo UNEXPECTED_CLOUD_COMMAND >&2; return 95; };\n"
    )
    result = _run(guards + script, env={"PROJECT_ID": "hushh-pda-uat"})
    args = capture.read_text().splitlines() if capture.exists() else []
    return result, args


def test_prebuilt_mode_deploys_exactly_the_pinned_digest(tmp_path: Path) -> None:
    reference = "gcr.io/hushh-pda-uat/hushh-webapp@" + DIGEST
    result, args = _run_deploy_step(
        tmp_path,
        {"_SKIP_IMAGE_BUILD": "true", "_IMAGE_REFERENCE": reference, "_IMAGE_TAG": "uat-x"},
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert f"--image={reference}" in args
    assert not any("hushh-webapp:" in arg for arg in args)
    assert "--no-traffic" not in args  # default substitution keeps traffic flag off


def test_prebuilt_mode_refuses_a_mutable_reference(tmp_path: Path) -> None:
    result, args = _run_deploy_step(
        tmp_path,
        {
            "_SKIP_IMAGE_BUILD": "true",
            "_IMAGE_REFERENCE": "gcr.io/hushh-pda-uat/hushh-webapp:uat-x",
        },
    )
    assert result.returncode == 1
    assert "requires an immutable sha256 image digest" in result.stderr
    assert args == []


def test_combined_mode_still_deploys_the_tag_it_built(tmp_path: Path) -> None:
    result, args = _run_deploy_step(tmp_path, {"_IMAGE_TAG": "uat-abc"})
    assert result.returncode == 0, result.stdout + result.stderr
    assert "--image=gcr.io/hushh-pda-uat/hushh-webapp:uat-abc" in args


# --- await-prebuilt-image.sh ---------------------------------------------------


def _await(
    tmp_path: Path,
    statuses: list[str],
    build_id: str = BUILD_ID,
    *,
    status_only: bool = False,
    wait_only: bool = False,
):
    manifest, index_digest, child = _manifest_index()
    repository = "gcr.io/hushh-pda-uat/hushh-webapp"
    status_file = tmp_path / "statuses"
    status_file.write_text("\n".join(statuses) + "\n")
    guards = (
        'gcloud() { case "$1 $2" in '
        "'builds log') echo streamed-log ;; "
        f"'builds describe') head -n 1 '{status_file}'; "
        f"if [ \"$(wc -l < '{status_file}')\" -gt 1 ]; then sed -i.bak 1d '{status_file}'; fi ;; "
        f"'container images') printf '%s' '{index_digest}' ;; "
        "'auth configure-docker') return 0 ;; "
        "*) echo UNEXPECTED_CLOUD_COMMAND >&2; return 95 ;; esac; };\n"
        "docker() { "
        f"if [[ \"$*\" != *'{repository}@{index_digest}'* ]]; then "
        "echo UNEXPECTED_MUTABLE_LOOKUP >&2; return 96; fi; "
        f"printf '%s' '{manifest}'; }};\n"
        f"python3() {{ '{Path(sys.executable).as_posix()}' \"$@\"; }};\n"
        "export -f gcloud docker python3;\n"
    )
    command = (
        f"bash '{AWAIT_SCRIPT}' --project hushh-pda-uat --build-id '{build_id}' "
        f"--image-repository {repository} --image-tag uat-{'f' * 40} --sha {'f' * 40} "
        f"--manifest-json '{tmp_path / 'manifest.json'}' "
        f"--json-output '{tmp_path / 'image.json'}' --poll-seconds 0"
    )
    if status_only:
        command += " --status-only"
    if wait_only:
        command += " --wait-only"
    return _run(guards + command), f"{repository}@{child}"


@pytest.mark.parametrize("wait_only", [False, True])
def test_await_pins_the_executable_digest_after_success(tmp_path: Path, wait_only: bool) -> None:
    result, expected = _await(tmp_path, ["WORKING", "WORKING", "SUCCESS"], wait_only=wait_only)
    if wait_only:
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == "SUCCESS"
        assert "streamed-log" not in result.stderr
        assert not (tmp_path / "image.json").exists()
        assert not (tmp_path / "manifest.json").exists()
        return
    assert "UNEXPECTED_" not in result.stdout + result.stderr
    assert result.returncode == 0, result.stderr
    # stdout is exactly the pinned reference; the build log went to stderr.
    assert result.stdout.strip() == expected
    assert "streamed-log" in result.stderr
    assert json.loads((tmp_path / "image.json").read_text())["image_reference"] == expected


@pytest.mark.parametrize("terminal", ["FAILURE", "CANCELLED", "TIMEOUT", "INTERNAL_ERROR", ""])
@pytest.mark.parametrize("wait_only", [False, True])
def test_await_fails_closed_on_any_non_success(
    tmp_path: Path, terminal: str, wait_only: bool
) -> None:
    result, _ = _await(tmp_path, ["QUEUED", terminal], wait_only=wait_only)
    assert result.returncode == 1
    assert result.stdout.strip() == ""
    assert "not SUCCESS" in result.stderr


@pytest.mark.parametrize(
    "status",
    [
        "SUCCESS",
        "QUEUED",
        "PENDING",
        "WORKING",
        "FAILURE",
        "CANCELLED",
        "TIMEOUT",
        "INTERNAL_ERROR",
        "",
    ],
)
def test_early_image_check_never_waits_or_resolves_an_image(tmp_path: Path, status: str) -> None:
    result, _ = _await(tmp_path, [status, "SUCCESS"], status_only=True)
    allowed = status in {"SUCCESS", "QUEUED", "PENDING", "WORKING"}
    assert result.returncode == (0 if allowed else 1), result.stderr
    assert result.stdout.strip() == (status if allowed else "")
    assert "streamed-log" not in result.stderr
    assert not (tmp_path / "image.json").exists()
    assert not (tmp_path / "manifest.json").exists()
    # A terminal failure must not be hidden by polling the next successful state.
    assert (tmp_path / "statuses").read_text() == "SUCCESS\n"


def test_await_rejects_a_value_that_is_not_a_build_id(tmp_path: Path) -> None:
    result, _ = _await(tmp_path, ["SUCCESS"], build_id="$(touch pwned)")
    assert result.returncode == 2
    assert result.stdout.strip() == ""
    assert not (ROOT / "pwned").exists()


# --- Deploy lanes --------------------------------------------------------------


def _workflow_steps(lane: str) -> list[dict]:
    path, _ = LANES[lane]
    workflow = yaml.safe_load((ROOT / path).read_text(encoding="utf-8"))
    return workflow["jobs"]["deploy"]["steps"]


def _lane_step(lane: str, name: str) -> dict:
    for step in _workflow_steps(lane):
        if step.get("name") == name:
            return step
    raise AssertionError(f"{lane}: missing step {name}")


@pytest.mark.parametrize("lane", sorted(LANES))
def test_lane_overlaps_the_web_build_and_keeps_the_deploy_position(lane: str) -> None:
    from tests.helpers.frontend_image_contract import assert_frontend_release_order

    steps = _workflow_steps(lane)
    assert_frontend_release_order(steps, lane)
    if lane == "production":
        broken = list(steps)
        joined = next(step for step in broken if step.get("id") == "build-frontend-image")
        broken.remove(joined)
        broken.append(joined)
        with pytest.raises(AssertionError):
            assert_frontend_release_order(broken, lane)

    start = _lane_step(lane, "Start frontend image build in parallel")
    assert start["id"] == "start-frontend-image-build"
    condition = "steps.scope.outputs.deploy_frontend == 'true'"
    if lane == "production":
        condition = f"env.PHONE_DEPLOY_PHASE != 'cold' && ({condition})"
    assert start["if"] == condition
    assert "--async" in start["run"]
    assert "--config=deploy/frontend-image.cloudbuild.yaml" in start["run"]

    wait = _lane_step(lane, "Wait for frontend image and pin its digest")
    assert wait["id"] == "build-frontend-image"
    assert "steps.start-frontend-image-build.outputs.prebuilt == 'true'" in wait["if"]
    assert "scripts/ci/await-prebuilt-image.sh" in wait["run"]
    assert "hushh-webapp@sha256:[0-9a-f]{64}$" in wait["run"]

    deploy = _lane_step(lane, "Deploy frontend using Cloud Build")
    assert deploy["id"] == "deploy-frontend"
    assert deploy["env"]["FRONTEND_IMAGE_REFERENCE"] == (
        "${{ steps.build-frontend-image.outputs.image_reference }}"
    )


@pytest.mark.parametrize("lane", sorted(LANES))
def test_backend_only_scope_builds_no_web_image(lane: str) -> None:
    for name in (
        "Start frontend image build in parallel",
        "Wait for frontend image and pin its digest",
        "Deploy frontend using Cloud Build",
    ):
        assert "steps.scope.outputs.deploy_frontend == 'true'" in _lane_step(lane, name)["if"]


def _deploy_script(lane: str, tmp_path: Path) -> tuple[str, Path]:
    return frontend_deploy_script(_workflow_steps(lane), LANES[lane][1], tmp_path)


BUILD_SUBS = "_APP_ENV=x,_DEPLOY_ENV=x,_IMAGE_TAG=t"


@pytest.mark.parametrize("lane", sorted(LANES))
@pytest.mark.parametrize(
    "reference",
    [
        "",
        "gcr.io/{project}/hushh-webapp:latest",
        "gcr.io/{project}/hushh-webapp@sha256:" + "a" * 63,
        "gcr.io/some-other-project/hushh-webapp@" + DIGEST,
        "gcr.io/{project}/hushh-webapp@" + DIGEST + ",_DEPLOY_SHA=forged",
    ],
)
def test_deploy_refuses_a_missing_or_malformed_digest(
    lane: str, reference: str, tmp_path: Path
) -> None:
    script, capture = _deploy_script(lane, tmp_path)
    result = _run(
        script,
        env={
            "FRONTEND_PREBUILT": "true",
            "FRONTEND_IMAGE_REFERENCE": reference.format(project=LANES[lane][1]),
            "FRONTEND_BUILD_SUBSTITUTIONS": BUILD_SUBS,
        },
    )
    assert result.returncode == 1
    assert "missing or malformed" in result.stderr
    assert not capture.exists(), "nothing may be submitted without a valid digest"


@pytest.mark.parametrize("target", ["shared-dev", "scope-commerce-sandbox"])
def test_dev_web_memory_is_scoped_to_shared_dev(target: str, tmp_path: Path) -> None:
    steps = _workflow_steps("dev")
    deploy = next(step for step in steps if step.get("id") == "deploy-frontend")
    deploy["run"] = deploy["run"].replace("${{ env.PROTOCOL_PYTHON }}", sys.executable)
    script, capture = frontend_deploy_script(steps, LANES["dev"][1], tmp_path)
    result = _run(
        script,
        cwd=ROOT,
        env={
            "DEV_TARGET": target,
            "FRONTEND_PREBUILT": "false",
            "FRONTEND_BUILD_SUBSTITUTIONS": BUILD_SUBS,
        },
    )
    assert result.returncode == 0, result.stderr
    args = capture.read_text().splitlines()
    substitutions = next(arg for arg in args if arg.startswith("--substitutions="))
    memory = [pair for pair in substitutions.split(",") if pair.startswith("_CLOUD_RUN_MEMORY=")]
    assert memory == (["_CLOUD_RUN_MEMORY=1Gi"] if target == "shared-dev" else [])


@pytest.mark.parametrize("lane", sorted(LANES))
def test_deploy_submits_the_pinned_digest_without_source(lane: str, tmp_path: Path) -> None:
    project = LANES[lane][1]
    reference = f"gcr.io/{project}/hushh-webapp@{DIGEST}"
    script, capture = _deploy_script(lane, tmp_path)
    result = _run(
        script,
        env={
            "FRONTEND_PREBUILT": "true",
            "FRONTEND_IMAGE_REFERENCE": reference,
            "FRONTEND_BUILD_SUBSTITUTIONS": BUILD_SUBS,
        },
    )
    assert "UNEXPECTED_" not in result.stdout + result.stderr
    assert result.returncode == 0, result.stderr
    args = capture.read_text().splitlines()
    assert args[2] == "--no-source"
    assert "--config=deploy/frontend.cloudbuild.yaml" in args
    substitutions = next(arg for arg in args if arg.startswith("--substitutions="))
    assert f",_SKIP_IMAGE_BUILD=true,_IMAGE_REFERENCE={reference}" in substitutions
    assert f",{BUILD_SUBS}," in substitutions
    if lane == "dev":
        assert substitutions.split(",").count("_CLOUD_RUN_MEMORY=1Gi") == 1
    if lane == "production":
        assert ",_CLOUD_RUN_TIMEOUT_SECONDS=300," in substitutions


@pytest.mark.parametrize("lane", sorted(LANES))
def test_deploy_keeps_the_combined_path_for_a_sha_before_the_split(
    lane: str, tmp_path: Path
) -> None:
    script, capture = _deploy_script(lane, tmp_path)
    result = _run(
        script,
        env={
            "FRONTEND_PREBUILT": "false",
            "FRONTEND_IMAGE_REFERENCE": "",
            "FRONTEND_BUILD_SUBSTITUTIONS": BUILD_SUBS,
        },
    )
    assert result.returncode == 0, result.stderr
    args = capture.read_text().splitlines()
    assert args[2] == "."
    substitutions = next(arg for arg in args if arg.startswith("--substitutions="))
    assert "_SKIP_IMAGE_BUILD" not in substitutions
    assert substitutions.endswith(BUILD_SUBS)


@pytest.mark.parametrize("lane", sorted(LANES))
@pytest.mark.parametrize("prebuilt", ["", "TRUE", "yes"])
def test_deploy_refuses_an_unresolved_mode(lane: str, prebuilt: str, tmp_path: Path) -> None:
    script, capture = _deploy_script(lane, tmp_path)
    result = _run(
        script,
        env={
            "FRONTEND_PREBUILT": prebuilt,
            "FRONTEND_IMAGE_REFERENCE": "",
            "FRONTEND_BUILD_SUBSTITUTIONS": BUILD_SUBS,
        },
    )
    assert result.returncode == 1
    assert not capture.exists()


@pytest.mark.parametrize("lane", sorted(LANES))
def test_web_build_values_are_defined_once_per_lane(lane: str) -> None:
    start = str(_lane_step(lane, "Start frontend image build in parallel")["run"])
    deploy = str(_lane_step(lane, "Deploy frontend using Cloud Build")["run"])
    for name in ("_APP_ENV=", "_DEPLOY_ENV=", "_IMAGE_TAG="):
        assert name in start
        assert name not in deploy, f"{lane}: {name} must come from the start step only"
    for name in (
        "_ONE_WALLET_CARD_ENABLED=",
        "_ONE_LOCATION_NEARBY_CHECK_IN=",
        "_LOCATION_MAP_DEMO=",
    ):
        assert name not in deploy, f"{lane}: {name} must come from the start step only"
    assert "_LOCATION_MAP_DEMO=true" not in start


def test_uat_and_production_verify_the_candidate_runs_the_pinned_digest() -> None:
    for lane in ("uat", "production"):
        names = [str(step.get("name") or "") for step in _workflow_steps(lane)]
        verify = "Verify frontend candidate runs the pinned image digest"
        assert names.index("Resolve deployed candidate revisions") < names.index(verify)
        promote = next(name for name in names if name.startswith("Promote deployed revisions"))
        assert names.index(verify) < names.index(promote)
        run = str(_lane_step(lane, verify)["run"])
        assert "spec.containers[0].image" in run
        assert '"${deployed_image}" != "${EXPECTED_IMAGE_REFERENCE}"' in run


@pytest.mark.parametrize(
    "configured,expected",
    [
        ({}, {"python": "https://api.example.com", "developer": "https://api.example.com"}),
        (
            {"BACKEND_URL": "https://shared.example.com"},
            {"python": "https://shared.example.com", "developer": "https://shared.example.com"},
        ),
        (
            {
                "BACKEND_URL": "https://shared.example.com",
                "PYTHON_API_URL": "https://python.example.com",
                "DEVELOPER_API_URL": "https://developer.example.com",
            },
            {"python": "https://python.example.com", "developer": "https://developer.example.com"},
        ),
    ],
)
def test_web_ci_build_binds_explicit_server_origins(configured, expected) -> None:
    # Exercise the real CI adapter without building or contacting a backend.
    # Public client configuration must never become server routing authority.
    script = """
source scripts/ci/web-common.sh
npm() {
  python3 -c 'import json,os; print(json.dumps({"python":os.environ.get("PYTHON_API_URL"),"developer":os.environ.get("DEVELOPER_API_URL")}))'
}
web_ci_build
"""
    result = _run(
        script,
        env={
            "PYTHON_API_URL": "",
            "DEVELOPER_API_URL": "",
            "BACKEND_URL": "",
            "NEXT_PUBLIC_BACKEND_URL": "https://client-only.example.com",
            "NEXT_PUBLIC_DEVELOPER_API_URL": "https://client-only.example.com",
            **configured,
        },
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == expected


@pytest.mark.parametrize(
    "environment,secrets,expected_measurement,expected_gtm",
    [
        (
            "uat",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-2PCECPSKCR",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "G-H1KGXGZTCF",
                "NEXT_PUBLIC_GTM_ID": "GTM-PROD",
                "NEXT_PUBLIC_GTM_ID_UAT": "GTM-UAT",
            },
            "G-H1KGXGZTCF",
            "GTM-UAT",
        ),
        (
            "production",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-H1KGXGZTCF",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_PRODUCTION": "G-2PCECPSKCR",
                "NEXT_PUBLIC_GTM_ID": "GTM-UAT",
                "NEXT_PUBLIC_GTM_ID_PRODUCTION": "GTM-PROD",
            },
            "G-2PCECPSKCR",
            "GTM-PROD",
        ),
        (
            "uat",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-FALLBACK",
                "NEXT_PUBLIC_GTM_ID": "GTM-FALLBACK",
            },
            "G-FALLBACK",
            "GTM-FALLBACK",
        ),
        (
            "uat",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_STAGING": "G-STAGING",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-FALLBACK",
                "NEXT_PUBLIC_GTM_ID_STAGING": "GTM-STAGING",
                "NEXT_PUBLIC_GTM_ID": "GTM-FALLBACK",
            },
            "G-STAGING",
            "GTM-STAGING",
        ),
        (
            "dev",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "G-UAT",
                "NEXT_PUBLIC_GTM_ID": "GTM-GENERIC",
                "NEXT_PUBLIC_GTM_ID_UAT": "GTM-UAT",
            },
            "G-UAT",
            "GTM-UAT",
        ),
        (
            "uat",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "G-UAT-ONLY",
                "NEXT_PUBLIC_GTM_ID": "GTM-FALLBACK-ONLY",
            },
            "G-UAT-ONLY",
            "GTM-FALLBACK-ONLY",
        ),
    ],
)
def test_sync_frontend_runtime_secrets_prefers_environment_specific_ids(
    monkeypatch: pytest.MonkeyPatch,
    environment: str,
    secrets: dict[str, str],
    expected_measurement: str,
    expected_gtm: str,
) -> None:
    sys.path.insert(0, str(ROOT / "scripts" / "ops"))
    try:
        import sync_frontend_runtime_secrets as sync_script
    finally:
        sys.path.pop(0)

    written: dict[str, str] = {}
    monkeypatch.setattr(sync_script, "_read_secret", lambda _p, name: secrets.get(name, ""))
    monkeypatch.setattr(
        sync_script, "_upsert_secret", lambda _p, name, value: written.__setitem__(name, value)
    )
    monkeypatch.setattr(
        sys,
        "argv",
        ["sync_frontend_runtime_secrets.py", "--project", "p", "--environment", environment],
    )
    assert sync_script.main() == 0
    assert written == {
        "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": expected_measurement,
        "NEXT_PUBLIC_GTM_ID": expected_gtm,
    }


def test_sync_frontend_runtime_secrets_writes_nothing_when_all_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sys.path.insert(0, str(ROOT / "scripts" / "ops"))
    try:
        import sync_frontend_runtime_secrets as sync_script
    finally:
        sys.path.pop(0)

    written: dict[str, str] = {}
    # Unavailable/failing read returns "" cleanly and skips writing an empty fallback.
    monkeypatch.setattr(sync_script, "_read_secret", lambda _p, _name: "")
    monkeypatch.setattr(
        sync_script, "_upsert_secret", lambda _p, name, value: written.__setitem__(name, value)
    )
    monkeypatch.setattr(
        sys, "argv", ["sync_frontend_runtime_secrets.py", "--project", "p", "--environment", "uat"]
    )
    assert sync_script.main() == 0
    assert written == {}


def test_sync_frontend_runtime_secrets_read_secret_strips_and_fails_on_non_not_found(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sys.path.insert(0, str(ROOT / "scripts" / "ops"))
    try:
        import sync_frontend_runtime_secrets as sync_script
    finally:
        sys.path.pop(0)

    monkeypatch.setattr(
        sync_script,
        "_run",
        lambda *_args, **_kwargs: subprocess.CompletedProcess(
            args=[], returncode=0, stdout="  G-TRIMMED\n", stderr=""
        ),
    )
    assert sync_script._read_secret("p", "S") == "G-TRIMMED"

    monkeypatch.setattr(
        sync_script,
        "_run",
        lambda *_args, **_kwargs: subprocess.CompletedProcess(
            args=[], returncode=1, stdout="", stderr="ERROR: (gcloud) NOT_FOUND: missing"
        ),
    )
    assert sync_script._read_secret("p", "S") == ""

    monkeypatch.setattr(
        sync_script,
        "_run",
        lambda *_args, **_kwargs: subprocess.CompletedProcess(
            args=[], returncode=1, stdout="", stderr="ERROR: PERMISSION_DENIED"
        ),
    )
    with pytest.raises(SystemExit):
        sync_script._read_secret("p", "S")


def test_upsert_gcp_secret_skips_version_add_when_payload_unchanged(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sys.path.insert(0, str(ROOT / "scripts" / "ops"))
    try:
        import upsert_gcp_secret as upsert_script
    finally:
        sys.path.pop(0)

    calls: list[list[str]] = []
    monkeypatch.setattr(upsert_script, "_secret_exists", lambda _p, _s: True)
    monkeypatch.setattr(upsert_script, "_get_latest_payload", lambda _p, _s: "G-H1KGXGZTCF")
    monkeypatch.setattr(upsert_script, "_run", lambda cmd, **_kw: calls.append(cmd))
    monkeypatch.setattr(
        upsert_script.sys,
        "stdin",
        type("_Stdin", (), {"read": staticmethod(lambda: "G-H1KGXGZTCF")})(),
    )
    monkeypatch.setattr(
        sys, "argv", ["upsert_gcp_secret.py", "--project", "p", "--secret", "S", "--stdin"]
    )
    assert upsert_script.main() == 0
    assert calls == []


@pytest.mark.parametrize("source", ["gcloud", "adc"])
@pytest.mark.parametrize("denied", [False, True])
def test_bootstrap_profiles_opaque_secret_read(source: str, denied: bool) -> None:
    bootstrap = ROOT / "scripts" / "env" / "bootstrap_profiles.sh"
    value = "  synthetic value\t "
    script = f"""
set -euo pipefail
GCLOUD_AVAILABLE="{str(source == "gcloud").lower()}"
ADC_AVAILABLE="{str(source == "adc").lower()}"
GCLOUD_TIMEOUT_SECONDS=5
run_with_timeout() {{ printf '%s' "$FIXTURE"; return "$CODE"; }}
adc_rest_get() {{ printf '%s' "$FIXTURE"; return "$CODE"; }}
decode_secret_manager_payload() {{ cat; }}
eval "$(awk '/^get_secret_value\\(\\)/,/^\\}}/' "{bootstrap}")"
get_secret_value p DB_PASSWORD
"""
    res = _run(script, env={"FIXTURE": value, "CODE": "1" if denied else "0"})
    assert res.returncode == (1 if denied else 0), res.stderr
    assert res.stdout == ("" if denied else value)


@pytest.mark.parametrize(
    "profile,secrets,expected",
    [
        (
            "uat",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "  \t ",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_STAGING": "  G-STAGING\t",
                "NEXT_PUBLIC_GTM_ID_UAT": "  GTM-UAT  ",
                "NEXT_PUBLIC_GTM_ID": "GTM-GENERIC",
            },
            {"NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-STAGING", "NEXT_PUBLIC_GTM_ID": "GTM-UAT"},
        ),
        (
            "prod",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_PRODUCTION": "  __MISSING__  ",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": " G-GENERIC ",
                "NEXT_PUBLIC_GTM_ID_PRODUCTION": "\t ",
                "NEXT_PUBLIC_GTM_ID_UAT": "GTM-UAT",
            },
            {"NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC"},
        ),
        (
            "prod",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_PRODUCTION": "G-PROD",
                "NEXT_PUBLIC_GTM_ID": "GTM-GENERIC",
                "NEXT_PUBLIC_GTM_ID_PRODUCTION": "GTM-PROD",
            },
            {"NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-PROD", "NEXT_PUBLIC_GTM_ID": "GTM-PROD"},
        ),
        (
            "uat",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "G-UAT",
                "NEXT_PUBLIC_GTM_ID": "GTM-GENERIC",
                "NEXT_PUBLIC_GTM_ID_UAT": "GTM-UAT",
            },
            {"NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-UAT", "NEXT_PUBLIC_GTM_ID": "GTM-UAT"},
        ),
        (
            "dev",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "G-UAT",
                "NEXT_PUBLIC_GTM_ID": "GTM-GENERIC",
                "NEXT_PUBLIC_GTM_ID_UAT": "GTM-UAT",
            },
            {"NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-UAT", "NEXT_PUBLIC_GTM_ID": "GTM-UAT"},
        ),
        (
            "local",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_STAGING": "G-STAGING",
                "NEXT_PUBLIC_GTM_ID": "GTM-GENERIC",
                "NEXT_PUBLIC_GTM_ID_STAGING": "GTM-STAGING",
            },
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-STAGING",
                "NEXT_PUBLIC_GTM_ID": "GTM-STAGING",
            },
        ),
        (
            "uat",
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "G-UAT-ONLY",
                "NEXT_PUBLIC_GTM_ID": "GTM-GENERIC-ONLY",
            },
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-UAT-ONLY",
                "NEXT_PUBLIC_GTM_ID": "GTM-GENERIC-ONLY",
            },
        ),
        (
            "uat",
            {
                "FAIL_READ": "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-FALLBACK",
            },
            {"NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-FALLBACK"},
        ),
        (
            "uat",
            {},
            {},
        ),
    ],
)
def test_bootstrap_profiles_hydrate_frontend_cloud_precedence(
    tmp_path: Path,
    profile: str,
    secrets: dict[str, str],
    expected: dict[str, str],
) -> None:
    bootstrap = ROOT / "scripts" / "env" / "bootstrap_profiles.sh"
    captured = tmp_path / "captured.env"
    lookup_cases = "\n".join(
        f'    "{key}") printf "%s\\n" "{val}" ;;'
        for key, val in secrets.items()
        if key != "FAIL_READ" and val
    )
    script = f"""
set -euo pipefail
FRONTEND_SERVICE="frontend"
WARNINGS=()
eval "$(awk '/^is_placeholder_value\\(\\)/,/^\\}}/' "{bootstrap}")"
eval "$(awk '/^resolve_analytics_id\\(\\)/,/^\\}}/' "{bootstrap}")"
eval "$(awk '/^hydrate_frontend_cloud\\(\\)/,/^\\}}/' "{bootstrap}")"
set_if_non_empty() {{
  if [ -n "$3" ]; then printf '%s=%s\\n' "$2" "$3" >> "$1"; fi
}}
upsert_env_value() {{ return 0; }}
set_secret_key_or_cached() {{ return 0; }}
set_mapped_secret_key_or_cached() {{ return 0; }}
run_service_url() {{ echo "https://synthetic.example.test"; }}
append_missing_required() {{ return 0; }}
remove_env_keys() {{ return 0; }}
resolve_cloud_or_cached_secret_value() {{
  case "$2" in
{lookup_cases}
    *) return 1 ;;
  esac
}}
hydrate_frontend_cloud "{captured}" "{profile}" "synthetic-project" ""
"""
    res = _run(script)
    assert res.returncode == 0, res.stderr
    parsed: dict[str, str] = {}
    if captured.exists():
        for line in captured.read_text(encoding="utf-8").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                parsed[k] = v
    for key in ("NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID", "NEXT_PUBLIC_GTM_ID"):
        assert parsed.get(key) == expected.get(key)


@pytest.mark.parametrize(
    "measurement_secrets,expected_measurement",
    [
        (
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "G-UAT-WIN",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC-LOSE",
            },
            "G-UAT-WIN",
        ),
        (
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_STAGING": "G-STAGING-WIN",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC-LOSE",
            },
            "G-STAGING-WIN",
        ),
        (
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "   \t  ",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_STAGING": " G-STAGING-WIN ",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC-LOSE",
            },
            "G-STAGING-WIN",
        ),
        (
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC-FALLBACK",
            },
            "G-GENERIC-FALLBACK",
        ),
        (
            {},
            None,
        ),
        (
            {
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT": "DENIED",
                "NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID": "G-GENERIC-LOSE",
            },
            "DENIED",
        ),
    ],
)
def test_materialize_ios_uat_build_contract_measurement_precedence(
    tmp_path: Path,
    measurement_secrets: dict[str, str],
    expected_measurement: str | None,
) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    github_env = tmp_path / "github_env.txt"
    plist_b64 = base64.b64encode(b"<plist></plist>").decode("ascii")
    secrets = {
        "BACKEND_URL": "https://uat-api.example.test",
        "APP_FRONTEND_ORIGIN": "https://uat.one.example.test",
        "NEXT_PUBLIC_FIREBASE_API_KEY": "synthetic-fb-key",
        "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN": "uat.firebaseapp.com",
        "NEXT_PUBLIC_FIREBASE_PROJECT_ID": "hushh-uat",
        "NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET": "hushh-uat.appspot.com",
        "NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID": "123456",
        "NEXT_PUBLIC_FIREBASE_APP_ID": "1:123456:ios:abc",
        "NEXT_PUBLIC_FIREBASE_VAPID_KEY": "synthetic-vapid",
        "NEXT_PUBLIC_GOOGLE_MAPS_IOS_API_KEY": "synthetic-ios-maps",
        "NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_API_KEY": "synthetic-web-maps",
        "IOS_GOOGLESERVICE_INFO_PLIST_B64": plist_b64,
        **measurement_secrets,
    }
    secrets_json = json.dumps(secrets)
    fake_gcloud = bin_dir / "gcloud"
    fake_gcloud.write_text(
        f"""#!/usr/bin/env python3
import json, sys
secrets = json.loads({secrets_json!r})
args = sys.argv[1:]
if args[:3] == ["secrets", "versions", "access"]:
    name = next((a.split("=", 1)[1] for a in args if a.startswith("--secret=")), "")
    val = secrets.get(name, "")
    if val in ("", "DENIED"):
        sys.exit("ERROR: PERMISSION_DENIED" if val else "ERROR: NOT_FOUND")
    sys.stdout.write(val)
    sys.exit(0)
if args[:2] == ["secrets", "describe"]:
    name = args[2]
    sys.exit(0 if name in secrets else 1)
sys.exit(1)
""",
        encoding="utf-8",
    )
    fake_gcloud.chmod(0o755)
    fake_plutil = bin_dir / "plutil"
    fake_plutil.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    fake_plutil.chmod(0o755)

    ios_script = ROOT / "scripts" / "ci" / "materialize-ios-uat-build-contract.sh"
    res = _run(
        f'bash "{ios_script}"',
        cwd=tmp_path,
        env={
            "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
            "GITHUB_ENV": str(github_env),
            "GCP_PROJECT_ID": "hushh-pda-uat",
        },
    )
    if expected_measurement == "DENIED":
        assert res.returncode != 0
        assert "Could not read GCP secret: NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID_UAT" in res.stderr
        return
    assert res.returncode == 0, res.stderr
    emitted = dict(
        line.split("=", 1)
        for line in github_env.read_text(encoding="utf-8").splitlines()
        if "=" in line
    )
    assert emitted.get("NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID") == expected_measurement


@pytest.mark.parametrize("workflow", ["release-ios-appstore.yml", "ship-android-playstore-v1.yml"])
@pytest.mark.parametrize(
    "specific,expected",
    [
        ("printf ' G-SPECIFIC\\n'", "G-SPECIFIC"),
        ("printf ' \\t\\n'", "G-GENERIC"),
        ("echo 'ERROR: NOT_FOUND' >&2; return 1", "G-GENERIC"),
        ("echo 'ERROR: PERMISSION_DENIED' >&2; return 1", None),
    ],
)
def test_store_workflows_resolve_environment_secret_first_or_fail(
    workflow: str, specific: str, expected: str | None
) -> None:
    source = (ROOT / ".github" / "workflows" / workflow).read_text(encoding="utf-8")
    helpers = re.findall(r"^ {10}first_secret\(\) \{\n.*?^ {10}\}\n", source, re.S | re.M)
    assert len(helpers) == 2
    for helper in helpers:
        res = _run(
            "set -euo pipefail\n"
            f'gcloud() {{ case "$*" in *_ENV*) {specific} ;; *) echo G-GENERIC ;; esac; }}\n'
            f'{helper}value="$(first_secret ID_ENV ID)"\nprintf %s "$value"',
            env={"GCP_PROJECT_ID": "p", "PROD_GCP_PROJECT_ID": "p"},
        )
        assert (res.returncode == 0) is (expected is not None), res.stderr
        assert res.stdout == (expected or "")
