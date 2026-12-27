# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Exercise deploy policy with fake names only. No cloud commands."""

import subprocess
from pathlib import Path

import pytest

from hushh_mcp.services.actor_identity_service import ActorIdentityService

ROOT = Path(__file__).resolve().parents[2]
BACKEND = (ROOT / "scripts/deploy/backend-deploy.sh").read_text()
CLUSTER = (ROOT / "scripts/deploy/reconcile-sandbox-cluster.sh").read_text()


def _run(script, **env):
    return subprocess.run(  # noqa: S603 - fixed local shell fragments and fixture values
        ["bash", "-euc", script],
        env={"PATH": "/usr/bin:/bin", **env},
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.mark.parametrize(
    "lane,project,window",
    [
        ("dev", "hushh-pda-dev", "open"),
        ("uat", "hushh-pda-uat", "open"),
        ("production", "hushh-pda", "open"),
        ("production", "hushh-pda", "closed"),
        ("production", "hushh-pda", "invalid"),
        ("production", "hushh-pda-dev", "open"),
    ],
)
def test_deploy_secret_selection(lane, project, window, tmp_path):
    policy = tmp_path / "window"
    policy.write_text(window)
    plaid = BACKEND[
        BACKEND.index("# Bind by deploy identity") : BACKEND.index(
            'if [[ -n "${_PLAID_ACCESS_TOKEN_KEY_SECRET}"'
        )
    ]
    phone = BACKEND[
        BACKEND.index("# Both production postures") : BACKEND.index(
            'append_optional_secret "HUSHH_REVIEWER_ONBOARDING_ALLOWLIST_JSON"'
        )
    ]
    script = (
        """
secrets=""
append_optional_secret() { echo "$2"; }
commerce_secret_name() { echo "$1"; }
_PLAID_SECRET_SECRET=PLAID_SECRET
_HUSHH_PROD_PHONE_TEST_ENABLED=true
for ring in UAT PROD; do
  for item in NUMBERS CODE CHALLENGE_SECRET; do
    declare "_HUSHH_${ring}_PHONE_TEST_${item}_SECRET=stub"
  done
done
"""
        + plaid
        + phone.replace("deploy/production-phone-test-window.txt", '"$POLICY"')
        + """
echo "$secrets"
echo "enabled=$_HUSHH_PROD_PHONE_TEST_ENABLED"
"""
    )
    result = _run(script, PROJECT_ID=project, _DEPLOY_ENV=lane, POLICY=str(policy))
    assert result.returncode == 0, result.stderr
    prod = project == "hushh-pda"
    enabled = prod and window == "open"
    assert ("PLAID_PRODUCTION_SECRET" in result.stdout) == prod
    assert ("PLAID_SECRET=" in result.stdout) == prod
    if lane in {"dev", "uat"}:
        assert "PLAID_SANDBOX_SECRET=PLAID_SANDBOX_SECRET:latest" in result.stdout
    assert ("enabled=true" in result.stdout) == enabled
    for suffix in ("NUMBERS", "CODE", "CHALLENGE_SECRET"):
        assert (f"HUSHH_PROD_PHONE_TEST_{suffix}" in result.stdout) == enabled
        assert (f"HUSHH_UAT_PHONE_TEST_{suffix}" in result.stdout) == (lane == "uat")


@pytest.mark.parametrize("lane", ["dev", "uat", "production"])
def test_sentinel_plaid_reads(lane):
    selection = CLUSTER[
        CLUSTER.index("PLAID_CID_FILE=") : CLUSTER.index(
            "SECRET_ARGS=(", CLUSTER.index("PLAID_CID_FILE=")
        )
    ]
    result = _run(
        'read_secret_optional() { echo "$1"; }\n' + selection, DEPLOY_ENV=lane, WORK_DIR="."
    )
    assert result.returncode == 0, result.stderr
    keys = result.stdout.splitlines()
    assert "PLAID_SANDBOX_SECRET" in keys
    assert ("PLAID_SECRET" in keys) == (lane == "production")
    assert ("PLAID_PRODUCTION_SECRET" in keys) == (lane == "production")


def test_dev_deploy_never_names_another_lane_topic():
    for source in (
        ".github/workflows/deploy-dev-implementation.yml",
        "deploy/dev.autodeploy.backend.cloudbuild.yaml",
    ):
        assert "projects/hushh-pda/topics/" not in (ROOT / source).read_text()


@pytest.mark.parametrize("lane", ["dev", "uat", "production", "unknown", ""])
def test_alias_review_is_account_bound(lane, monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", lane)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", lane)
    monkeypatch.setenv("APP_RUNTIME_PROFILE", lane)
    monkeypatch.setenv("APP_REVIEW_MODE", "true")
    monkeypatch.setenv("REVIEWER_UID", "reviewer")
    allowed = ActorIdentityService._may_return_review_alias_code
    assert not allowed("regular")
    assert allowed("reviewer") == (lane in {"dev", "uat"})
    monkeypatch.setenv("APP_RUNTIME_PROFILE", "production")
    assert not allowed("reviewer")
    monkeypatch.setenv("APP_RUNTIME_PROFILE", lane)
    monkeypatch.setenv("APP_REVIEW_MODE", "false")
    assert not allowed("reviewer")


def test_checked_in_production_review_window_is_closed():
    assert (ROOT / "deploy/production-phone-test-window.txt").read_text().strip() == "closed"
    assert 'append_optional_env "APP_REVIEW_MODE"' not in BACKEND
    for source in (
        ".github/workflows/deploy-dev-implementation.yml",
        ".github/workflows/deploy-uat-implementation.yml",
        "deploy/dev.autodeploy.backend.cloudbuild.yaml",
        "scripts/ops/cloudbuild_release.sh",
    ):
        text = (ROOT / source).read_text()
        assert "_APP_REVIEW_MODE=true" not in text
        if "dev" in source:
            assert "_HUSHH_UAT_PHONE_TEST_" not in text
            assert "one-email-pubsub-push@hushh-pda.iam.gserviceaccount.com" not in text


@pytest.mark.parametrize("lane", ["dev", "uat", "production"])
def test_default_shared_deploy_skips_sso_and_crm_without_losing_rollback(lane):
    crm = BACKEND[
        BACKEND.index("append_optional_secret OMNIGATEWAY_CLIENT_ID") : BACKEND.index(
            'append_optional_secret "${_HUSHH_DEVELOPER_TOKEN_SECRET}"'
        )
    ]
    sso = BACKEND[BACKEND.index("# Default-off SSO") : BACKEND.index("# Slim pod image")]
    script = (
        """
append_optional_secret() { echo "$2"; }
append_optional_env() { echo "$1=$2"; }
"""
        + crm
        + sso
    )
    for recovery in ("true", "false"):
        result = _run(
            script,
            _DEPLOY_ENV=lane,
            _AUTH_PHONE_RECOVERY_ENABLED=recovery,
            _WORKOS_CONFIG="false||",
        )
        assert result.returncode == 0, result.stderr
        expected = ["OMNIGATEWAY_CLIENT_ID", "OMNIGATEWAY_CLIENT_SECRET"]
        if lane == "production":
            expected.append("WORKOS_SSO_ENABLED=false")
        assert result.stdout.splitlines() == expected


@pytest.mark.parametrize(
    "lane,project,expected",
    [
        ("dev", "hushh-pda-dev", ["PLAID_ENV=sandbox"]),
        ("uat", "hushh-pda-uat", ["PLAID_ENV=sandbox"]),
        ("production", "hushh-pda", ["PLAID_ENV=production"]),
        ("production", "hushh-pda-dev", ["PLAID_ENV=sandbox"]),
        ("production", "hushh-pda-uat", []),
    ],
)
def test_plaid_env_is_explicitly_pinned_per_ring(lane, project, expected):
    block = BACKEND[
        BACKEND.index(
            'if [[ "${_DEPLOY_ENV}" == dev || "${PROJECT_ID}" == hushh-pda-dev ]]; then'
        ) : BACKEND.index("# Ported from main (2026-09): the Gmail personal-information-request")
    ]
    script = 'append_optional_env() { echo "$1=$2"; }\n' + block
    result = _run(script, _DEPLOY_ENV=lane, PROJECT_ID=project)
    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines() == expected
