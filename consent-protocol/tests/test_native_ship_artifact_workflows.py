"""Keep dry-run native artifacts tied to one gated main commit without store upload."""

import base64
import hashlib
import json
import os
import plistlib
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]


SECURITY_STEP = "Require current-attempt deployment security"
FROZEN_REQUEST_SHA = "${{ inputs.sha || needs.deployment-security.outputs.application_sha }}"


@pytest.mark.parametrize(
    "internal_only,privacy,expected",
    [("true", "true", 0), ("false", "true", 1), ("true", "false", 1)],
)
def test_internal_testflight_materialization_needs_no_external_review_configuration(
    tmp_path: Path,
    internal_only: str,
    privacy: str,
    expected: int,
) -> None:
    binary = tmp_path / "bin/gcloud"
    binary.parent.mkdir()
    key = base64.b64encode(b"-----BEGIN PRIVATE KEY-----\nsynthetic\n").decode()
    binary.write_text(
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CONFIG_CALLS"\n'
        'case "$*" in\n'
        "  *EXTERNAL_TESTFLIGHT*|*BETA_REVIEW*) exit 1;;\n"
        '  *"secrets describe"*) exit 0;;\n'
        f'  *API_KEY_P8_B64*) printf "%s" "{key}";;\n'
        "  *PRIVACY_DECLARATION*) printf one-voice-privacy-v2;;\n"
        '  *APPROVED*) printf "%s" "$CONFIG_PRIVACY";;\n'
        "  *) printf synthetic-id;;\nesac\n"
    )
    binary.chmod(0o700)
    env_file, calls = tmp_path / "environment", tmp_path / "calls"
    result = subprocess.run(  # noqa: S603 -- fixed repo script, synthetic provider only
        ["bash", str(ROOT / "scripts/ci/materialize-ios-testflight-release-config.sh")],
        env={
            **os.environ,
            "PATH": f"{binary.parent}:{os.environ['PATH']}",
            "RUNNER_TEMP": str(tmp_path),
            "GITHUB_ENV": str(env_file),
            "CONFIG_CALLS": str(calls),
            "CONFIG_PRIVACY": privacy,
            "TESTFLIGHT_INTERNAL_ONLY": internal_only,
        },
        text=True,
        capture_output=True,
        check=False,
    )
    assert result.returncode == expected, result.stderr
    if internal_only == "true":
        assert "EXTERNAL_TESTFLIGHT" not in calls.read_text()
        assert "BETA_REVIEW" not in calls.read_text()
    if expected == 0:
        assert "ASC_INTERNAL_GROUP_ID=synthetic-id" in env_file.read_text()
        assert "ASC_EXTERNAL_GROUP_ID" not in env_file.read_text()
        assert not (tmp_path / "asc-beta-review-contact.json").exists()


def _workflow(name: str) -> dict:
    return yaml.safe_load((ROOT / ".github/workflows" / name).read_text(encoding="utf-8"))


def _steps(workflow: dict, job: str) -> list[dict]:
    return workflow["jobs"][job]["steps"]


def _named(steps: list[dict], name: str) -> dict:
    return next(step for step in steps if step.get("name") == name)


@pytest.mark.parametrize(
    ("workflow_name", "environment_name"),
    [
        ("ship-ios-testflight.yml", "uat"),
        ("release-ios-appstore.yml", "production"),
        ("ship-android-playstore-v1.yml", "production"),
    ],
)
def test_native_jobs_read_environment_configuration_without_hosted_deployment_records(
    workflow_name: str, environment_name: str
) -> None:
    jobs = _workflow(workflow_name)["jobs"]
    environments = [job["environment"] for job in jobs.values() if "environment" in job]
    expected_count = {
        "ship-ios-testflight.yml": 4,
        "release-ios-appstore.yml": 3,
        "ship-android-playstore-v1.yml": 1,
    }[workflow_name]
    assert len(environments) == expected_count
    assert all(
        environment == {"name": environment_name, "deployment": False}
        for environment in environments
    )


def test_android_release_supports_dark_stage_uat_and_production_fail_closed() -> None:
    workflow = _workflow("ship-android-playstore-v1.yml")
    # PyYAML 1.1 treats the unquoted Actions `on` key as a boolean.
    assert set(workflow.get("on", workflow.get(True))) == {"workflow_dispatch"}
    inputs = workflow.get("on", workflow.get(True))["workflow_dispatch"]["inputs"]
    assert set(inputs) == {
        "backend_target",
        "track",
        "sha",
        "dry_run",
        "changes_not_sent_for_review",
        "release_status",
        "notes",
    }
    assert inputs["backend_target"]["type"] == "choice"
    assert inputs["backend_target"]["default"] == "stage_dark"
    assert set(inputs["backend_target"]["options"]) == {"stage_dark", "uat", "production"}
    assert inputs["track"]["type"] == "choice"
    assert inputs["track"]["default"] == "internal"
    assert set(inputs["track"]["options"]) == {"internal", "internalsharing", "production"}
    assert inputs["changes_not_sent_for_review"]["type"] == "boolean"
    assert inputs["changes_not_sent_for_review"]["default"] is False
    assert inputs["release_status"]["type"] == "choice"
    assert inputs["release_status"]["default"] == "completed"
    assert set(inputs["release_status"]["options"]) == {"completed", "draft"}
    assert workflow["permissions"]["checks"] == "read"
    assert workflow["env"]["PROD_GCP_PROJECT_ID"] == "hushh-pda"
    assert workflow["env"]["GCP_PROJECT_ID"] == "hushh-pda-uat"
    assert workflow["env"]["BACKEND_TARGET"] == "${{ inputs.backend_target || 'stage_dark' }}"
    assert workflow["env"]["TARGET_TRACK"] == "${{ inputs.track }}"
    assert workflow["env"]["RELEASE_STATUS"] == "${{ inputs.release_status || 'completed' }}"
    assert workflow["jobs"]["ship"]["environment"] == {"name": "production", "deployment": False}

    steps = _steps(workflow, "ship")
    assert all("${{" not in step.get("run", "") for step in steps)
    names = [step["name"] for step in steps]
    assert names[:2] == [SECURITY_STEP, "Validate target track and backend target"]
    assert names.index("Resolve release SHA") < names.index("Check out exact release SHA")
    assert names.index("Check out exact release SHA") < names.index("Assert source SHA")
    assert names.index("Assert source SHA") < names.index(
        "Authenticate to Google Cloud (production contract)"
    )
    assert names.index("Authenticate to Google Cloud (production contract)") < names.index(
        "Verify matching production backend revision"
    )
    assert names.index("Verify matching production backend revision") < names.index(
        "Read production routing contract"
    )
    assert names.index("Read production routing contract") < names.index(
        "Authenticate to Google Cloud (UAT)"
    )
    assert names.index("Authenticate to Google Cloud (UAT)") < names.index(
        "Verify matching UAT backend revision"
    )
    assert names.index("Verify matching UAT backend revision") < names.index(
        "Materialize Android frontend contract"
    )
    assert names.index("Materialize Android frontend contract") < names.index(
        "Build static export & sync Capacitor Android"
    )
    assert names.index("Build static export & sync Capacitor Android") < names.index(
        "Verify bundled Android runtime"
    )
    assert names.index("Verify bundled Android runtime") < names.index(
        "Compile Android App Bundle (.aab)"
    )
    assert names.index("Compile Android App Bundle (.aab)") < names.index(
        "Verify signed Android App Bundle"
    )
    assert names.index("Verify signed Android App Bundle") < names.index(
        "Preserve signed AAB in private UAT bucket"
    )

    resolve = _named(steps, "Resolve release SHA")
    assert resolve["env"]["REQUIRE_CI_SUCCESS"] == "1"
    assert resolve["env"]["REQUIRED_CHECK_NAME"] == "Main Post-Merge Smoke Gate"
    assert resolve["env"]["REQUESTED_SHA"] == FROZEN_REQUEST_SHA
    assert "^[0-9a-f]{40}$" in resolve["run"]
    assert 'require-deploy-sha-on-main.sh "$SHA"' in resolve["run"]

    actor = _named(steps, "Authorize production dispatch actor")
    assert "--surface production" in actor["run"]

    prod_auth = _named(steps, "Authenticate to Google Cloud (production contract)")
    assert "env.BACKEND_TARGET == 'production'" in prod_auth["if"]
    assert "env.BACKEND_TARGET == 'stage_dark'" in prod_auth["if"]
    assert prod_auth["with"]["project_id"] == "${{ env.PROD_GCP_PROJECT_ID }}"
    assert (
        prod_auth["with"]["workload_identity_provider"]
        == "${{ vars.GCP_WORKLOAD_IDENTITY_PROVIDER }}"
    )
    prod_backend = _named(steps, "Verify matching production backend revision")
    assert prod_backend["env"]["EXPECTED_SHA"] == "${{ steps.resolve.outputs.sha }}"
    assert 'select(.tag == "stage")' in prod_backend["run"]
    assert ".spec.containers[0].env[]" in prod_backend["run"]
    assert "https://stage.api.hussh.ai" in prod_backend["run"]
    assert "verify-cloudrun-revision-provenance.py" in prod_backend["run"]
    prod_routing = _named(steps, "Read production routing contract")
    assert 'PROD_BACKEND_URL="https://stage.api.hussh.ai"' in prod_routing["run"]
    assert 'PROD_APP_URL="https://stage.one.hussh.ai"' in prod_routing["run"]
    assert "ANDROID_GOOGLE_SERVICES_JSON_B64" in prod_routing["run"]
    assert "NEXT_PUBLIC_GOOGLE_MAPS_ANDROID_API_KEY" in prod_routing["run"]

    uat_auth = _named(steps, "Authenticate to Google Cloud (UAT)")
    assert uat_auth["with"]["credentials_json"] == "${{ secrets.GCP_SA_KEY_UAT }}"
    scope = _named(steps, "Assert UAT project scope")
    assert 'gcloud config set project "$GCP_PROJECT_ID"' in scope["run"]

    checkout = _named(steps, "Check out exact release SHA")
    assert checkout["with"]["ref"] == "${{ steps.resolve.outputs.sha }}"
    assert "git rev-parse HEAD" in _named(steps, "Assert source SHA")["run"]
    uat_backend = _named(steps, "Verify matching UAT backend revision")
    assert uat_backend["if"] == "env.BACKEND_TARGET == 'uat'"
    assert uat_backend["env"]["EXPECTED_SHA"] == "${{ steps.resolve.outputs.sha }}"
    assert "verify-cloudrun-revision-provenance.py" in uat_backend["run"]
    assert '--project "$GCP_PROJECT_ID"' in uat_backend["run"]
    assert "--expected-env uat" in uat_backend["run"]
    assert "--expected-source deploy-uat" in uat_backend["run"]
    assert '--expected-sha "$EXPECTED_SHA"' in uat_backend["run"]

    materialize = _named(steps, "Materialize Android frontend contract")
    assert 'put APP_RUNTIME_PROFILE "$RUNTIME_PROFILE"' in materialize["run"]
    assert 'put NEXT_PUBLIC_APP_ENV "$APP_ENV"' in materialize["run"]
    firebase = _named(steps, "Hydrate and verify Android Firebase config")
    assert "PROD_FIREBASE_JSON_PATH" in firebase["run"]
    assert "project_info" in firebase["run"]
    assert "ANDROID_PACKAGE_NAME" in firebase["run"]

    signing = _named(steps, "Hydrate Android Release Keystore")
    assert "RELEASE_KEYSTORE_PASSWORD" in signing["env"]
    assert "secrets." not in signing["run"]
    assert "exit 1" in signing["run"]
    play_key = _named(steps, "Hydrate Google Play Service Account Key")
    assert "if" not in play_key
    assert "exit 1" in play_key["run"]
    versioning = _named(steps, "Resolve next monotonic Android versionCode")
    assert "DRY_RUN" not in versioning.get("env", {})
    assert '--service-account-json "$PLAY_SERVICE_ACCOUNT_PATH"' in versioning["run"]

    build = _named(steps, "Build static export & sync Capacitor Android")
    assert "bootstrap_profiles.sh" not in build["run"]
    assert "use_profile.sh" not in build["run"]
    assert "--platform android" in build["run"]
    assert "APP_RUNTIME_PROFILE" in build["run"]
    assert "NEXT_PUBLIC_APP_ENV" in build["run"]
    runtime = _named(steps, "Verify bundled Android runtime")
    assert "capacitor.config.json" in runtime["run"]
    assert "hushh-native-runtime-contract.json" in runtime["run"]
    signature = _named(steps, "Verify signed Android App Bundle")["run"]
    assert "jarsigner -verify -strict" in signature
    assert '-keystore "$ANDROID_KEYSTORE_PATH"' in signature
    assert "-storepass:env ANDROID_KEYSTORE_PASSWORD" in signature
    assert '"$AAB" "$ANDROID_KEY_ALIAS"' in signature

    # The signed AAB goes to the private UAT bucket; Actions keeps only a
    # redacted receipt, never the AAB itself.
    private = _named(steps, "Preserve signed AAB in private UAT bucket")
    assert "if" not in private
    assert private["env"]["RELEASE_SHA"] == "${{ steps.resolve.outputs.sha }}"
    assert "upload-private-native-artifact.py" in private["run"]
    assert "outputs/bundle/release/app-release.aab" in private["run"]
    assert '--source-sha "$RELEASE_SHA"' in private["run"]
    assert "--platform android-playstore" in private["run"]
    receipt = _named(steps, "Upload redacted private AAB receipt")
    assert "${{ steps.resolve.outputs.sha }}" in receipt["with"]["name"]
    assert receipt["with"]["path"].endswith("private-native-artifact-receipt.json")
    assert receipt["with"]["if-no-files-found"] == "error"
    assert not any(
        str(step.get("with", {}).get("path", "")).endswith(".aab")
        for step in steps
        if str(step.get("uses", "")).startswith("actions/upload-artifact")
    )
    assert names.index("Preserve signed AAB in private UAT bucket") < names.index(
        "Upload .aab to Google Play Console"
    )
    upload = _named(steps, "Upload .aab to Google Play Console")
    assert "github.event_name == 'workflow_dispatch'" in upload["if"]
    assert "inputs.dry_run != true" in upload["if"]
    assert upload["with"]["tracks"] == "${{ env.TARGET_TRACK }}"
    assert upload["with"]["status"] == "${{ env.RELEASE_STATUS }}"
    assert upload["with"]["changesNotSentForReview"] == "${{ inputs.changes_not_sent_for_review }}"
    summary = _named(steps, "Publish job summary")
    assert "printf -- '- **Backend Target**: `%s`" in summary["run"]
    assert "printf -- '- **Target Track**: `%s`" in summary["run"]
    assert "NEXT_PUBLIC_BACKEND_URL" in summary["run"]
    assert "cat <<EOF" not in summary["run"]


UAT_BACKEND = "https://consent-protocol-f2gsa4kfsq-uc.a.run.app"
DARK_STAGE_BACKEND = "https://stage.api.hussh.ai"
PRODUCTION_BACKEND = "https://api.hussh.ai"


def _run_step(step: dict, *, cwd: Path, env: dict[str, str]) -> subprocess.CompletedProcess:
    # The command is checked-in workflow code; all dynamic paths are test-owned.
    return subprocess.run(  # noqa: S603
        ["bash", "-e", "-c", step["run"]],
        cwd=cwd,
        env={**os.environ, **env},
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.mark.parametrize(
    "backend,status,hold_review,expected",
    [
        ("production", "draft", "true", 0),
        ("production", "draft", "false", 1),
        ("production", "draft", "", 1),
        ("stage_dark", "draft", "true", 1),
        ("uat", "draft", "true", 1),
        ("production", "completed", "false", 0),
        ("production", "completed", "true", 0),
    ],
)
def test_android_production_track_release_policy(
    tmp_path: Path, backend: str, status: str, hold_review: str, expected: int
) -> None:
    steps = _steps(_workflow("ship-android-playstore-v1.yml"), "ship")
    step = _named(steps, "Validate target track and backend target")
    result = _run_step(
        step,
        cwd=tmp_path,
        env={
            "BACKEND_TARGET": backend,
            "TARGET_TRACK": "production",
            "DRY_RUN": "false",
            "RELEASE_STATUS": status,
            "CHANGES_NOT_SENT": hold_review,
        },
    )
    assert result.returncode == expected, result.stderr


def test_android_release_refuses_unsupported_tracks_and_non_prod_public_uploads(
    tmp_path: Path,
) -> None:
    step = _named(
        _steps(_workflow("ship-android-playstore-v1.yml"), "ship"),
        "Validate target track and backend target",
    )
    assert step["env"]["CHANGES_NOT_SENT"] == "${{ inputs.changes_not_sent_for_review }}"
    assert step["env"]["DRY_RUN"] == "${{ inputs.dry_run }}"
    for backend, track, dry_run in (
        ("stage_dark", "internal", "false"),
        ("stage_dark", "internal", "true"),
        ("stage_dark", "production", "true"),
        ("uat", "internal", "false"),
        ("uat", "production", "true"),
        ("production", "internal", "false"),
        ("production", "production", "false"),
    ):
        result = _run_step(
            step,
            cwd=tmp_path,
            env={"BACKEND_TARGET": backend, "TARGET_TRACK": track, "DRY_RUN": dry_run},
        )
        assert result.returncode == 0, result.stderr
    draft_internal = _run_step(
        step,
        cwd=tmp_path,
        env={
            "BACKEND_TARGET": "uat",
            "TARGET_TRACK": "internal",
            "DRY_RUN": "false",
            "RELEASE_STATUS": "draft",
        },
    )
    assert draft_internal.returncode == 0, draft_internal.stderr
    for backend in ("stage_dark", "uat"):
        for dry_run in ("false", "", "TRUE"):
            result = _run_step(
                step,
                cwd=tmp_path,
                env={"BACKEND_TARGET": backend, "TARGET_TRACK": "production", "DRY_RUN": dry_run},
            )
            assert result.returncode != 0
            assert (
                "Public Android upload is blocked unless backend_target=production" in result.stderr
            )
    for track in ("", "alpha", "beta", "production,internal", "internal; echo unsafe"):
        result = _run_step(
            step, cwd=tmp_path, env={"BACKEND_TARGET": "stage_dark", "TARGET_TRACK": track}
        )
        assert result.returncode != 0
        assert "Refusing unsupported Google Play track" in result.stderr
    for backend in ("", "dev", "staging", "stage_dark; echo unsafe"):
        result = _run_step(
            step, cwd=tmp_path, env={"BACKEND_TARGET": backend, "TARGET_TRACK": "internal"}
        )
        assert result.returncode != 0
        assert "Refusing unsupported backend_target" in result.stderr


def test_android_frontend_contract_isolates_uat_dark_stage_and_production(tmp_path: Path) -> None:
    step = _named(
        _steps(_workflow("ship-android-playstore-v1.yml"), "ship"),
        "Materialize Android frontend contract",
    )
    # Disable different production capabilities without leaking those choices into UAT.
    switches = {
        "ONE_MAIL_PROD_ENABLED": "false",
        "ONE_CALENDAR_PROD_ENABLED": "true",
        "ONE_MAIN_CHAT_LOCATION_PROD_ENABLED": "false",
    }
    secrets = tmp_path / "secrets"
    secrets.mkdir()
    for name in (
        "NEXT_PUBLIC_FIREBASE_API_KEY",
        "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN",
        "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
        "NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET",
        "NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID",
        "NEXT_PUBLIC_FIREBASE_APP_ID",
        "NEXT_PUBLIC_FIREBASE_VAPID_KEY",
        "NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_API_KEY",
        "NEXT_PUBLIC_GOOGLE_MAPS_ANDROID_API_KEY",
    ):
        (secrets / name).write_text("test-value", encoding="utf-8")
    gcloud = tmp_path / "bin/gcloud"
    gcloud.parent.mkdir()
    gcloud.write_text(
        '#!/bin/sh\nfor a in "$@"; do case "$a" in --secret=*) n="${a#--secret=}";; esac; done\n'
        'cat "$FAKE_SECRETS/$n" 2>/dev/null || { echo NOT_FOUND >&2; exit 1; }\n',
        encoding="utf-8",
    )
    gcloud.chmod(0o700)

    def run_uat(backend_url: str, app_origin: str = "https://uat.one.hushh.ai"):
        (secrets / "BACKEND_URL").write_text(backend_url, encoding="utf-8")
        (secrets / "APP_FRONTEND_ORIGIN").write_text(app_origin, encoding="utf-8")
        github_env = tmp_path / "github_env"
        github_env.write_text("", encoding="utf-8")
        result = _run_step(
            step,
            cwd=tmp_path,
            env={
                **switches,
                "PATH": f"{gcloud.parent}:{os.environ['PATH']}",
                "FAKE_SECRETS": str(secrets),
                "BACKEND_TARGET": "uat",
                "PUPPY_ONE_UAT_ENABLED": "1",
                "GCP_PROJECT_ID": "hushh-pda-uat",
                "GITHUB_ENV": str(github_env),
            },
        )
        return result, github_env.read_text(encoding="utf-8")

    accepted, exported = run_uat(UAT_BACKEND)
    assert accepted.returncode == 0, accepted.stderr
    assert "APP_RUNTIME_PROFILE=uat\n" in exported
    assert "NEXT_PUBLIC_APP_ENV=uat\n" in exported
    assert "NEXT_PUBLIC_PUPPY_ONE_ENABLED=1\n" in exported
    assert "NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED=1\n" in exported
    assert f"NEXT_PUBLIC_BACKEND_URL={UAT_BACKEND}\n" in exported
    assert "NEXT_PUBLIC_PASSKEY_RP_ID=uat.one.hushh.ai\n" in exported
    assert "NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_API_KEY=test-value\n" in exported
    assert "NEXT_PUBLIC_GOOGLE_MAPS_ANDROID_API_KEY=test-value\n" in exported
    assert "NEXT_PUBLIC_ONE_WALLET_CARD_ENABLED=true\n" in exported
    assert "NEXT_PUBLIC_ONE_MAIL_ENABLED=true\n" in exported
    assert "NEXT_PUBLIC_ONE_CALENDAR_ENABLED=true\n" in exported
    assert "NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED=true\n" in exported

    for refused in (
        PRODUCTION_BACKEND,
        DARK_STAGE_BACKEND,
        "https://api.hushh.ai",
        UAT_BACKEND.replace("https:", "http:"),
        "https://localhost:8000",
        "https://10.0.2.2:8000",
    ):
        result, exported = run_uat(refused)
        assert result.returncode != 0, refused
        assert "NEXT_PUBLIC_BACKEND_URL" not in exported, refused
    result, _ = run_uat(UAT_BACKEND, app_origin="http://uat.one.hushh.ai")
    assert result.returncode != 0

    def run_prod_lane(backend_target: str, backend_url: str, app_url: str):
        github_env = tmp_path / "github_env_prod"
        github_env.write_text("", encoding="utf-8")
        result = _run_step(
            step,
            cwd=tmp_path,
            env={
                **switches,
                "BACKEND_TARGET": backend_target,
                "PUPPY_ONE_UAT_ENABLED": "1",
                "GCP_PROJECT_ID": "hushh-pda-uat",
                "GITHUB_ENV": str(github_env),
                "PROD_BACKEND_URL": backend_url,
                "PROD_APP_URL": app_url,
                "PROD_FB_API_KEY": "prod-key",
                "PROD_FB_AUTH_DOMAIN": "id.hussh.ai",
                "PROD_FB_PROJECT_ID": "hushh-pda",
                "PROD_FB_STORAGE": "hushh-pda.firebasestorage.app",
                "PROD_FB_SENDER": "1006304528804",
                "PROD_FB_APP_ID": "1:1006304528804:web:test",
                "PROD_FB_VAPID": "vapid-test",
                "PROD_MAPS_BROWSER_KEY": "maps-browser",
                "PROD_MAPS_ANDROID_KEY": "maps-android",
            },
        )
        return result, github_env.read_text(encoding="utf-8")

    stage_ok, stage_env = run_prod_lane(
        "stage_dark", DARK_STAGE_BACKEND, "https://stage.one.hussh.ai"
    )
    assert stage_ok.returncode == 0, stage_ok.stderr
    assert "APP_RUNTIME_PROFILE=prod\n" in stage_env
    assert "NEXT_PUBLIC_APP_ENV=production\n" in stage_env
    assert "NEXT_PUBLIC_PUPPY_ONE_ENABLED=0\n" in stage_env
    assert "NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED=1\n" in stage_env
    assert f"NEXT_PUBLIC_BACKEND_URL={DARK_STAGE_BACKEND}\n" in stage_env
    assert "NEXT_PUBLIC_APP_URL=https://stage.one.hussh.ai\n" in stage_env
    assert "NEXT_PUBLIC_PASSKEY_RP_ID=one.hushh.ai\n" in stage_env
    assert "NEXT_PUBLIC_FIREBASE_PROJECT_ID=hushh-pda\n" in stage_env
    assert "NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_API_KEY=maps-browser\n" in stage_env
    assert "NEXT_PUBLIC_GOOGLE_MAPS_ANDROID_API_KEY=maps-android\n" in stage_env
    assert "NEXT_PUBLIC_ONE_WALLET_CARD_ENABLED=true\n" in stage_env
    assert "NEXT_PUBLIC_ONE_MAIL_ENABLED=false\n" in stage_env
    assert "NEXT_PUBLIC_ONE_CALENDAR_ENABLED=true\n" in stage_env
    assert "NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED=false\n" in stage_env

    # Negative controls: stage_dark refuses live prod or UAT; production refuses stage or UAT.
    assert (
        run_prod_lane("stage_dark", PRODUCTION_BACKEND, "https://stage.one.hussh.ai")[0].returncode
        != 0
    )
    assert run_prod_lane("stage_dark", UAT_BACKEND, "https://stage.one.hussh.ai")[0].returncode != 0
    assert (
        run_prod_lane("production", DARK_STAGE_BACKEND, "https://one.hussh.ai")[0].returncode != 0
    )
    assert run_prod_lane("production", UAT_BACKEND, "https://one.hussh.ai")[0].returncode != 0
    switches.update(ONE_MAIL_PROD_ENABLED="true", ONE_CALENDAR_PROD_ENABLED="false")
    live, live_env = run_prod_lane("production", PRODUCTION_BACKEND, "https://one.hussh.ai")
    assert live.returncode == 0, live.stderr
    assert "NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED=0\n" in live_env
    assert "NEXT_PUBLIC_ONE_MAIL_ENABLED=true\n" in live_env
    assert "NEXT_PUBLIC_ONE_CALENDAR_ENABLED=false\n" in live_env
    assert "NEXT_PUBLIC_ONE_MAIN_CHAT_LOCATION_ENABLED=false\n" in live_env


def test_android_bundle_verifier_enforces_exact_selected_backend_target(tmp_path: Path) -> None:
    step = _named(
        _steps(_workflow("ship-android-playstore-v1.yml"), "ship"),
        "Verify bundled Android runtime",
    )

    def bundle(*, origin: str, app_env: str, plugin_url: str) -> None:
        assets = tmp_path / "hushh-webapp/android/app/src/main/assets"
        (assets / "public").mkdir(parents=True, exist_ok=True)
        (assets / "capacitor.config.json").write_text(
            json.dumps({"plugins": {"Hushh": {"backendUrl": plugin_url}}}), encoding="utf-8"
        )
        contract = {
            "schema_version": 1,
            "backend_origin": origin,
            "app_env": app_env,
            "plaid_sandbox_proof": False,
            "dist_dir": ".next-native-android",
        }
        contract["bundle_attestation"] = hashlib.sha256(
            json.dumps(contract, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        (assets / "public/hushh-native-runtime-contract.json").write_text(
            json.dumps(contract), encoding="utf-8"
        )

    def verify(target: str, expected_url: str) -> subprocess.CompletedProcess:
        return _run_step(
            step,
            cwd=tmp_path,
            env={"BACKEND_TARGET": target, "NEXT_PUBLIC_BACKEND_URL": expected_url},
        )

    bundle(origin=UAT_BACKEND, app_env="uat", plugin_url=UAT_BACKEND)
    assert verify("uat", UAT_BACKEND).returncode == 0
    assert verify("stage_dark", UAT_BACKEND).returncode != 0

    bundle(origin=DARK_STAGE_BACKEND, app_env="production", plugin_url=DARK_STAGE_BACKEND)
    assert verify("stage_dark", DARK_STAGE_BACKEND).returncode == 0
    assert verify("uat", DARK_STAGE_BACKEND).returncode != 0
    assert verify("production", DARK_STAGE_BACKEND).returncode != 0

    bundle(origin=PRODUCTION_BACKEND, app_env="production", plugin_url=PRODUCTION_BACKEND)
    assert verify("production", PRODUCTION_BACKEND).returncode == 0
    assert verify("stage_dark", PRODUCTION_BACKEND).returncode != 0
    assert verify("uat", PRODUCTION_BACKEND).returncode != 0

    # Cross-mismatched plugin/contract/app_env bundles must always fail closed.
    bundle(origin=DARK_STAGE_BACKEND, app_env="uat", plugin_url=DARK_STAGE_BACKEND)
    assert verify("stage_dark", DARK_STAGE_BACKEND).returncode != 0
    bundle(origin=DARK_STAGE_BACKEND, app_env="production", plugin_url=UAT_BACKEND)
    assert verify("stage_dark", DARK_STAGE_BACKEND).returncode != 0
    bundle(origin=UAT_BACKEND, app_env="production", plugin_url=UAT_BACKEND)
    assert verify("uat", UAT_BACKEND).returncode != 0


def test_android_dry_run_still_queries_play_for_the_version_floor(tmp_path: Path) -> None:
    steps = _steps(_workflow("ship-android-playstore-v1.yml"), "ship")
    versioning = _named(steps, "Resolve next monotonic Android versionCode")

    fake_python = tmp_path / "play-venv/bin/python"
    fake_python.parent.mkdir(parents=True)
    fake_python.write_text(
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$TRACE_PATH\"\nprintf '42\\n'\n",
        encoding="utf-8",
    )
    fake_python.chmod(0o700)
    service_account = tmp_path / "play-account.json"
    service_account.write_text("{}", encoding="utf-8")
    trace = tmp_path / "args.txt"

    # The command is checked-in workflow code; all dynamic paths are test-owned.
    subprocess.run(  # noqa: S603
        ["bash", "-e", "-c", versioning["run"]],
        cwd=ROOT,
        env={
            **os.environ,
            "GITHUB_OUTPUT": str(tmp_path / "output.txt"),
            "PLAY_SERVICE_ACCOUNT_PATH": str(service_account),
            "RUNNER_TEMP": str(tmp_path),
            "TRACE_PATH": str(trace),
        },
        capture_output=True,
        check=True,
        text=True,
    )
    arguments = trace.read_text(encoding="utf-8").splitlines()
    assert "--service-account-json" in arguments
    assert str(service_account) in arguments
    assert "--update-gradle" in arguments


def test_android_dispatcher_binds_selected_track_without_confirmation_bypass() -> None:
    dispatcher = (ROOT / "scripts/release/dispatch-android-playstore.mjs").read_text(
        encoding="utf-8"
    )
    assert "--backend" in dispatcher
    assert 'backendTarget: "stage_dark"' in dispatcher
    assert '["stage_dark", "uat", "production"]' in dispatcher
    assert "backend_target: options.backendTarget" in dispatcher
    assert "--track" in dispatcher
    assert 'track: "internal"' in dispatcher
    assert '["internal", "internalsharing", "production"]' in dispatcher
    assert "track: options.track" in dispatcher
    assert "--changes-not-sent-for-review" in dispatcher
    assert "changes_not_sent_for_review: String(options.changesNotSentForReview)" in dispatcher
    assert "--yes" not in dispatcher
    assert "`release ${options.track}`" in dispatcher
    assert '"dry run"' in dispatcher
    assert "workflow_run_id" in dispatcher


def test_ios_dry_run_retains_ipa_without_requiring_upload_receipts() -> None:
    workflow = _workflow("ship-ios-testflight.yml")
    preflight = _steps(workflow, "preflight")
    resolve = _named(preflight, "Resolve exact green release SHA")
    assert resolve["env"]["REQUIRED_CHECK_NAME"] == "Main Post-Merge Smoke Gate"
    assert 'require-deploy-sha-on-main.sh "$SHA"' in resolve["run"]

    steps = _steps(workflow, "ship")
    checkout = _named(steps, "Check out exact release SHA")
    assert checkout["with"]["ref"] == "${{ needs.preflight.outputs.release_sha }}"
    assert "git rev-parse HEAD" in _named(steps, "Assert source SHA")["run"]

    export = _named(steps, "Export and upload TestFlight build")
    # The shared exporter owns verified export -> optional Xcode upload.
    # Its behavioral dry-run/failure gates live in test_ios_uat_passkey_config.py.
    assert "python3 scripts/ci/export-ios-distribution.py" in export["run"]
    assert '--dry-run "${{ inputs.dry_run }}"' in export["run"]
    assert '--archive "$RUNNER_TEMP/App.xcarchive"' in export["run"]
    assert '--export-path "$RUNNER_TEMP/export"' in export["run"]
    preserve = _named(steps, "Preserve trusted serving revision verifier")
    assert steps.index(preserve) < steps.index(checkout)
    assert (
        "export-ios-distribution,verify-ios-push-entitlements,verify-uat-bundle" in preserve["run"]
    )
    assert 'cd "$RUNNER_TEMP/testflight-authority"' in export["run"]
    assert 'set -- --uat-build "${{ steps.build_number.outputs.next_build }}"' in export["run"]
    assert (
        '--options "$GITHUB_WORKSPACE/hushh-webapp/ios/ExportOptions/AppStoreConnect.plist"'
        in export["run"]
    )
    assert '--p8-path "$RUNNER_TEMP/asc.p8"' in export["run"]
    signing = _named(steps, "Create signing keychain")
    assert "APPSTORE_DISTRIBUTION_CERT_P12_B64" in signing["run"]
    assert "security import" in signing["run"]
    export_options = plistlib.loads(
        (ROOT / "hushh-webapp/ios/ExportOptions/AppStoreConnect.plist").read_bytes()
    )
    assert export_options["destination"] == "upload"
    assert export_options["method"] == "app-store-connect"
    assert export_options["signingStyle"] == "automatic"
    ipa = _named(steps, "Preserve dry-run UAT IPA in private bucket")
    assert "inputs.dry_run == true" in ipa["if"]
    assert ipa["env"]["RELEASE_SHA"] == "${{ needs.preflight.outputs.release_sha }}"
    assert 'test "${#ipa_files[@]}" -eq 1' in ipa["run"]
    assert "scripts/ci/upload-private-native-artifact.py" in ipa["run"]
    assert '--file "${ipa_files[0]}"' in ipa["run"]
    assert '--source-sha "$RELEASE_SHA"' in ipa["run"]
    assert '--run-id "$GITHUB_RUN_ID"' in ipa["run"]
    receipt = _named(steps, "Upload redacted private IPA receipt")
    assert "inputs.dry_run == true" in receipt["if"]
    assert "steps.private_artifact.outcome == 'success'" in receipt["if"]
    assert receipt["with"]["path"] == "${{ runner.temp }}/private-native-artifact-receipt.json"
    assert receipt["with"]["if-no-files-found"] == "error"
    assert "${{ needs.preflight.outputs.release_sha }}" in receipt["with"]["name"]
    for step in steps:
        if str(step.get("uses", "")).startswith("actions/upload-artifact"):
            assert ".ipa" not in str(step.get("with", {}).get("path", ""))

    for name in (
        "Preserve uploaded build identity for recovery",
        "Upload recovery receipt before Apple processing",
    ):
        assert "inputs.dry_run != true" in _named(steps, name)["if"]
    distribution = workflow["jobs"]["distribute"]
    assert distribution["runs-on"] == "ubuntu-latest"
    assert distribution["needs"] == ["preflight", "ship", "deployment-security"]
    assert "needs.ship.result == 'success'" in distribution["if"]
    assert "inputs.dry_run != true" in distribution["if"]
    for name in (
        "Wait for valid TestFlight processing",
        "Attach the valid build to internal TestFlight testers",
        "Upload redacted release evidence",
    ):
        assert "inputs.dry_run != true" in _named(distribution["steps"], name)["if"]


@pytest.mark.parametrize("requested,expected", [("", "1.4.0"), ("1.4.1", "1.4.1")])
def test_appstore_packaging_version_resolves_from_exact_source_or_override(
    tmp_path: Path, requested: str, expected: str
) -> None:
    project = tmp_path / "project.pbxproj"
    project.write_text("MARKETING_VERSION = 1.4.0;", encoding="utf-8")
    output = tmp_path / "env"
    step = _named(
        _steps(_workflow("release-ios-appstore.yml"), "release"),
        "Resolve App Store marketing version",
    )
    result = _run_step(
        step,
        cwd=tmp_path,
        env={
            "PBXPROJ": str(project),
            "GITHUB_ENV": str(output),
            "REQUESTED_MARKETING_VERSION": requested,
        },
    )
    assert result.returncode == 0, result.stderr
    assert output.read_text() == f"IOS_MARKETING_VERSION={expected}\n"
    assert project.read_text() == "MARKETING_VERSION = 1.4.0;"


@pytest.mark.parametrize(
    "requested", ["1.4", "01.4.1", "1.4.1-beta", "1.4.1\nINJECTED=true", "$(touch injected)"]
)
def test_appstore_packaging_version_rejects_invalid_input_before_build(
    tmp_path: Path, requested: str
) -> None:
    project = tmp_path / "project.pbxproj"
    project.write_text("MARKETING_VERSION = 1.4.0;", encoding="utf-8")
    output = tmp_path / "env"
    step = _named(
        _steps(_workflow("release-ios-appstore.yml"), "release"),
        "Resolve App Store marketing version",
    )
    result = _run_step(
        step,
        cwd=tmp_path,
        env={
            "PBXPROJ": str(project),
            "GITHUB_ENV": str(output),
            "REQUESTED_MARKETING_VERSION": requested,
        },
    )
    assert result.returncode != 0
    assert not output.exists()
    assert not (tmp_path / "injected").exists()


@pytest.mark.parametrize(
    "wrong_target,wrong_key",
    [
        (None, None),
        ("app", "CFBundleShortVersionString"),
        ("app", "CFBundleVersion"),
        ("extension", "CFBundleShortVersionString"),
        ("extension", "CFBundleVersion"),
    ],
)
def test_appstore_archive_checks_actual_app_and_extension_versions(
    tmp_path: Path, wrong_target: str | None, wrong_key: str | None
) -> None:
    app = tmp_path / "App.xcarchive/Products/Applications/App.app"
    paths = {"app": app / "Info.plist", "extension": app / "PlugIns/Chat.appex/Info.plist"}
    for target, path in paths.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        info = {"CFBundleShortVersionString": "1.4.1", "CFBundleVersion": "144"}
        if target == wrong_target:
            info[wrong_key] = "1.4.0" if wrong_key == "CFBundleShortVersionString" else "143"
        path.write_bytes(plistlib.dumps(info))
    step = _named(
        _steps(_workflow("release-ios-appstore.yml"), "release"),
        "Verify archived app and extension versions",
    )
    result = _run_step(
        step,
        cwd=tmp_path,
        env={
            "RUNNER_TEMP": str(tmp_path),
            "IOS_MARKETING_VERSION": "1.4.1",
            "EXPECTED_BUILD_NUMBER": "144",
        },
    )
    assert (result.returncode == 0) == (wrong_target is None), result.stderr


def test_appstore_upload_receipt_keeps_source_with_effective_packaging_version(
    tmp_path: Path,
) -> None:
    steps = _steps(_workflow("release-ios-appstore.yml"), "release")
    step = _named(steps, "Preserve uploaded build identity for TestFlight distribution")
    result = _run_step(
        step,
        cwd=ROOT,
        env={
            "RUNNER_TEMP": str(tmp_path),
            "IOS_MARKETING_VERSION": "1.4.1",
            "BUILD_NUMBER": "144",
            "IOS_BUNDLE_ID": "com.hushh.app",
            "BACKEND_TARGET": "production",
        },
    )
    assert result.returncode == 0, result.stderr
    receipt = json.loads((tmp_path / "testflight-upload-receipt.json").read_text())
    source = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()  # noqa: S603
    assert receipt == {
        "source_sha": source,
        "build_number": "144",
        "marketing_version": "1.4.1",
        "bundle_id": "com.hushh.app",
        "backend_target": "production",
    }
    assert (
        'MARKETING_VERSION="${IOS_MARKETING_VERSION}"'
        in _named(steps, "Archive with target-owned automatic signing")["run"]
    )
    assert (
        '--marketing-version "${IOS_MARKETING_VERSION}"'
        in _named(
            _steps(_workflow("release-ios-appstore.yml"), "prepare"),
            "Prepare App Store version (set What's New, attach build; one-click submit)",
        )["run"]
    )


def test_production_archive_overlaps_deploy_but_upload_joins_exact_healthy_release() -> None:
    workflow = _workflow("release-ios-appstore.yml")
    assert workflow["jobs"]["preflight"]["runs-on"] == "ubuntu-latest"
    assert workflow["jobs"]["release"]["needs"] == ["preflight", "deployment-security"]
    assert workflow["jobs"]["release"]["if"] == "needs.preflight.outputs.ready == 'true'"
    assert workflow["jobs"]["preflight"]["outputs"]["ready"] == "${{ 'true' }}"
    assert all(
        "Admit automatic App Store" not in step.get("name", "")
        for step in _steps(workflow, "preflight")
    )
    steps = _steps(workflow, "release")
    names = [step.get("name") for step in steps]
    archive = names.index("Archive with target-owned automatic signing")
    join = names.index("Join the exact parallel production deployment")
    provenance = names.index("Verify matching production backend revision")
    upload = names.index("Export & upload to App Store Connect")
    assert archive < join < provenance < upload
    assert workflow["permissions"]["actions"] == "read"
    join_step = _named(steps, "Join the exact parallel production deployment")
    assert join_step["env"]["PRODUCTION_DEPLOY_RUN_ID"] == "${{ inputs.production_deploy_run_id }}"
    assert (
        'wait-production --run-id "$PRODUCTION_DEPLOY_RUN_ID" --sha "$RELEASE_SHA"'
        in join_step["run"]
    )
    prepare = workflow["jobs"]["prepare"]
    assert prepare["runs-on"] == "ubuntu-latest"
    assert prepare["needs"] == ["release", "deployment-security"]
    assert "needs.release.result == 'success'" in prepare["if"]
    assert "inputs.dry_run != true" in prepare["if"]
    submission = _named(
        prepare["steps"],
        "Prepare App Store version (set What's New, attach build; one-click submit)",
    )
    assert "github.event.inputs.submit_for_review" in submission["run"]
    assert "SUBMIT_ARGS+=(--submit)" in submission["run"]
    assert "Public App Store submission" in submission["run"]
    assert "cadence_origin" not in (ROOT / ".github/workflows/release-ios-appstore.yml").read_text()
    testflight = _workflow("ship-ios-testflight.yml")
    assert workflow["jobs"]["release"]["concurrency"] == testflight["jobs"]["ship"]["concurrency"]
    assert workflow["jobs"]["release"]["concurrency"]["group"] == "ios-build-and-upload"
    uat = _workflow("deploy-uat-implementation.yml")
    assert "release" not in uat["jobs"] and "cadence" not in uat["jobs"]
    assert uat["jobs"]["deploy"]["concurrency"]["group"] == "deploy-uat"


def test_ios_dark_stage_target_uses_prod_authority_and_never_attaches_public_appstore() -> None:
    workflow = _workflow("release-ios-appstore.yml")
    triggers = workflow.get("on") or workflow.get(True)
    options = triggers["workflow_dispatch"]["inputs"]["backend_target"]["options"]
    assert "stage_dark" in options
    prepare = workflow["jobs"]["prepare"]
    assert "inputs.backend_target != 'stage_dark'" in prepare["if"]
    steps = _steps(workflow, "release")
    routing = _named(steps, "Read production routing contract")
    assert "env.BACKEND_TARGET == 'stage_dark'" in routing["if"]
    assert 'PROD_BACKEND_URL="https://stage.api.hussh.ai"' in routing["run"]
    assert 'PROD_APP_URL="https://stage.one.hussh.ai"' in routing["run"]
    assert "GOOGLE_IOS_CONNECTOR_CLIENT_ID" in routing["run"]
    materialize = _named(steps, "Materialize frontend contract + native Firebase config")
    assert "NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID" in materialize["run"]
    provenance = _named(steps, "Verify matching production backend revision")
    assert "env.BACKEND_TARGET == 'stage_dark'" in provenance["if"]
    assert 'select(.tag == "stage")' in provenance["run"]
    assert ".spec.containers[0].env[]" in provenance["run"]
    assert ".spec.template.spec.containers[0]" not in provenance["run"]
    assert "https://stage.api.hussh.ai" in provenance["run"]
    symbols = _named(steps, "Assert the archive ships our own debug symbols")
    assert "WebRTC" in symbols["run"]
    prepare_prod = (ROOT / "hushh-webapp/scripts/native/prepare-ios-prod-archive.mjs").read_text()
    assert "NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID" in prepare_prod
