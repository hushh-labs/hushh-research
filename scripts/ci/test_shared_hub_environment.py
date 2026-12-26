"""Exercise deployment predicates without contacting Cloud Run or KMS."""

from pathlib import Path
import subprocess
import textwrap

import pytest

ROOT = Path(__file__).resolve().parents[2]
BACKEND = (ROOT / "scripts/deploy/backend-deploy.sh").read_text()
FRONTEND = (ROOT / "deploy/frontend.cloudbuild.yaml").read_text()


def run(script, **env):
    return subprocess.run(
        ["/bin/bash", "-euc", script], text=True, env=env, capture_output=True
    )


@pytest.mark.parametrize(
    "lane,project",
    [("dev", "hushh-pda-dev"), ("uat", "hushh-pda-uat"), ("production", "hushh-pda")],
)
def test_custody_pair_and_missing_key(lane, project):
    script = """
gcloud() { [[ "$*" == "kms keys describe projects/$PROJECT_ID/"* && "$found" == yes ]]; }
append_optional_env() { if [[ -n "$2" ]]; then echo "$1=$2"; fi; }
""" + BACKEND.split("# BEGIN HUB CUSTODY CLOUD KMS")[1].split(
        "# END HUB CUSTODY CLOUD KMS"
    )[0]
    inputs = dict(_DEPLOY_ENV=lane, PROJECT_ID=project)
    valid = run(script, **inputs, found="yes")
    assert valid.returncode == 0, valid.stderr
    assert valid.stdout.splitlines() == [
        "HUSSH_HUB_CUSTODY_KMS_BACKEND=gcp_kms",
        f"HUSSH_HUB_GCP_KMS_KEY=projects/{project}/locations/us-central1/keyRings/hussh-hub-custody/cryptoKeys/pod-dek-wrap",
    ]
    missing = run(script, **inputs, found="no")
    assert missing.returncode != 0 and not missing.stdout
    for override in (dict(commerce_preview_prefix="preview"), dict(PROJECT_ID="other")):
        skip = run(script, **(inputs | override), found="no")
        assert skip.returncode == 0 and not skip.stdout


@pytest.mark.parametrize("posture", ["stage_dark", "live"])
def test_web_stage_url_is_dark_only(posture):
    start = FRONTEND.index('        stage_backend_env=""')
    stop = FRONTEND.index(
        '        if [[ "${_TRAFFIC_POSTURE}" == stage_dark ]];', start
    )
    script = (
        """
gcloud() { echo https://api.example.a.run.app; }
"""
        + textwrap.dedent(FRONTEND[start:stop])
        + 'printf "%s" "$stage_backend_env"'
    )
    result = run(
        script,
        _TRAFFIC_POSTURE=posture,
        _DEPLOY_ENV="production",
        _SECRET_PREFIX="",
        PROJECT_ID="hushh-pda",
        _REGION="us-central1",
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == (
        ",STAGE_BACKEND_URL=https://stage---api.example.a.run.app"
        if posture == "stage_dark"
        else ""
    )


def test_only_dark_primary_has_stage_bindings():
    start = BACKEND.index('    hub_url="${live_hub_url}"')
    end = BACKEND.index(
        '    append_optional_env "POD_HUB_IDENTITY_AUTH_ENABLED"', start
    )
    setup = """
env_vars=(HUSHH_TRAFFIC_POSTURE=live)
append_optional_env() { env_vars+=("$1=$2"); }
live_hub_url=https://api.example.a.run.app
_CLOUD_RUN_TAG=account-deletion-123
_CLOUD_RUN_NO_TRAFFIC=true
"""
    script = (
        setup
        + BACKEND[start:end]
        + """
env_vars+=("HUSSH_HUB_STORAGE_PREFIX_BASE_URL=$hub_url/api/one/pod/storage-gateway")
if [[ -n "$_DARK_EDGE_ROUTE" ]]; then
"""
        + BACKEND[BACKEND.index("  dark_vars=()") : BACKEND.index("deploy_labels=")]
        + """
printf '%s\n' "$env_var_string" "${dark_candidate_env:-}"
"""
    )
    for route in ("", "dark-123-1:sandbox-edge-gateway-example"):
        result = run(script, _DARK_EDGE_ROUTE=route)
        assert result.returncode == 0, result.stderr
        live, dark = result.stdout.splitlines()
        assert "HUSSH_STAGE_" not in live and "stage---" not in live
        assert "HUSSH_HUB_BASE_URL=https://api.example.a.run.app" in live
        if route:
            assert (
                "HUSSH_STAGE_HUB_BASE_URL=https://stage---api.example.a.run.app" in dark
            )
            assert (
                "HUSSH_STAGE_HUB_STORAGE_PREFIX_BASE_URL=https://stage---api.example.a.run.app/api/one/pod/storage-gateway"
                in dark
            )
            assert "HUSSH_HUB_BASE_URL=https://stage---api.example.a.run.app" in dark
        else:
            assert not dark
