# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Contract tests for omnichannel push scheduler and commit-pinned deploy gates (#11810)."""

from __future__ import annotations

import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]


def _read(rel_path: str) -> str:
    return (REPO_ROOT / rel_path).read_text(encoding="utf-8")


def _load_gate_reader():
    spec = importlib.util.spec_from_file_location(
        "read_proactive_push_gates",
        REPO_ROOT / "deploy/notifications/read_proactive_push_gates.py",
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_omnichannel_scheduler_script_uses_oidc_dev_defaults_and_200_limit_cap() -> None:
    script = _read("deploy/notifications/setup_omnichannel_lifecycle_scheduler.sh")
    assert 'PROJECT_ID="${PROJECT_ID:-hushh-pda-dev}"' in script
    assert 'JOB_NAME="${JOB_NAME:-one-omnichannel-push-drain-dev}"' in script
    assert (
        'SCHEDULER_SERVICE_ACCOUNT_NAME="${SCHEDULER_SERVICE_ACCOUNT_NAME:-one-push-lifecycle-sched}"'
        in script
    )
    assert 'CRON="${CRON:-*/5 * * * *}"' in script
    assert "(( BATCH_LIMIT > 200 ))" in script
    assert "/api/internal/notifications/lifecycle-drain?limit=${BATCH_LIMIT}" in script
    assert "--oidc-service-account-email=" in script
    assert "--oidc-token-audience=" in script
    assert "--http-method=POST" in script
    assert "Authorization:" not in script


def test_commit_pinned_proactive_push_gates_are_strictly_dev_only() -> None:
    reader = _load_gate_reader()
    raw = _read("deploy/notifications/proactive-push-gates.json")

    dev_vals = reader.parse_proactive_push_gates(raw, "dev")
    uat_vals = reader.parse_proactive_push_gates(raw, "uat")
    prod_vals = reader.parse_proactive_push_gates(raw, "production")

    assert dev_vals == ("true", "6", "120", "true", "22-08", "true", "true")
    assert uat_vals == ("false", "6", "120", "true", "22-08", "false", "false")
    assert prod_vals == ("false", "6", "120", "true", "22-08", "false", "false")

    # Confirm lower bound 0 is accepted (aligned with omnichannel_notification_engine.py:225).
    zero_slots = json.loads(raw)
    zero_slots["dev"]["ONE_PROACTIVE_DAILY_SLOTS"] = "0"
    assert reader.parse_proactive_push_gates(json.dumps(zero_slots), "dev")[1] == "0"


@pytest.mark.parametrize(
    ("field", "bad_value"),
    [
        ("ONE_PROACTIVE_PUSH_ENABLED", "yes"),
        ("ONE_PROACTIVE_DAILY_SLOTS", "-1"),
        ("ONE_PROACTIVE_DAILY_SLOTS", "7"),
        ("ONE_PROACTIVE_DAILY_SLOTS", "9"),
        ("ONE_PROACTIVE_MIN_SPACING_MINUTES", "15"),
        ("ONE_PROACTIVE_MIN_SPACING_MINUTES", "400"),
        ("ONE_PROACTIVE_COLLAPSE_TRAY", "1"),
        ("ONE_PROACTIVE_QUIET_HOURS", "25-08"),
        ("ONE_FEED_ATTENTION_PUSH_ENABLED", "on"),
        ("HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED", "off"),
    ],
)
def test_proactive_push_gate_reader_rejects_malformed_values(field: str, bad_value: str) -> None:
    reader = _load_gate_reader()
    payload = json.loads(_read("deploy/notifications/proactive-push-gates.json"))
    payload["dev"][field] = bad_value
    with pytest.raises(ValueError):
        reader.parse_proactive_push_gates(json.dumps(payload), "dev")


def test_backend_deploy_script_reads_gates_blocks_dark_stage_and_binds_push_oidc() -> None:
    script = _read("scripts/deploy/backend-deploy.sh")
    assert 'if [[ "${_DEPLOY_ENV}" =~ ^(dev|uat|production)$' in script
    assert "deploy/notifications/read_proactive_push_gates.py" in script
    assert "deploy/notifications/proactive-push-gates.json" in script
    assert 'one_background_push_disabled="true"' in script
    assert (
        'one_push_scheduler_sa="one-push-lifecycle-sched@${PROJECT_ID}.iam.gserviceaccount.com"'
        in script
    )
    for env_name, var_name in (
        ("ONE_PROACTIVE_PUSH_ENABLED", "one_proactive_push_enabled"),
        ("ONE_PROACTIVE_DAILY_SLOTS", "one_proactive_daily_slots"),
        ("ONE_PROACTIVE_MIN_SPACING_MINUTES", "one_proactive_min_spacing_minutes"),
        ("ONE_PROACTIVE_COLLAPSE_TRAY", "one_proactive_collapse_tray"),
        ("ONE_PROACTIVE_QUIET_HOURS", "one_proactive_quiet_hours"),
        ("ONE_FEED_ATTENTION_PUSH_ENABLED", "one_feed_attention_push_enabled"),
        ("HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED", "hushh_schedule_run_notifications_enabled"),
        ("ONE_BACKGROUND_PUSH_DISABLED", "one_background_push_disabled"),
        ("ONE_PUSH_LIFECYCLE_SCHEDULER_SERVICE_ACCOUNT_EMAIL", "one_push_scheduler_sa"),
        ("ONE_PUSH_LIFECYCLE_SCHEDULER_AUDIENCE", "one_push_scheduler_audience"),
    ):
        assert f'append_optional_env "{env_name}" "${{{var_name}}}"' in script


def _extract_dev_push_scheduler_block() -> str:
    script = _read("scripts/deploy/backend-deploy.sh")
    return script.split("# BEGIN DEV OMNICHANNEL PUSH SCHEDULER AUDIENCE\n", 1)[1].split(
        "# END DEV OMNICHANNEL PUSH SCHEDULER AUDIENCE", 1
    )[0]


def _run_dev_push_scheduler_block(
    tmp_path: Path,
    *,
    deploy_env: str = "dev",
    public_origin: str = "",
    describe_url: str = "https://consent-protocol-621416509462.us-central1.run.app",
    describe_exit: int = 0,
    commerce_prefix: str = "",
    background_disabled: str = "",
) -> tuple[subprocess.CompletedProcess[str], list[str]]:
    block = _extract_dev_push_scheduler_block()
    tmp_path.mkdir(parents=True, exist_ok=True)
    calls_file = tmp_path / "gcloud-calls.txt"
    calls_posix = calls_file.as_posix()
    harness = f"""
set -euo pipefail
_DEPLOY_ENV="{deploy_env}"
_BACKEND_SERVICE="consent-protocol"
_REGION="us-central1"
PROJECT_ID="hushh-pda-dev"
_CONSENT_API_PUBLIC_ORIGIN="{public_origin}"
commerce_preview_prefix="{commerce_prefix}"
one_background_push_disabled="{background_disabled}"
one_push_scheduler_sa=""
one_push_scheduler_audience=""
GCLOUD_CALLS="{calls_posix}"
gcloud() {{
  printf '%s\\n' "$*" >> "$GCLOUD_CALLS"
  if [[ "{describe_exit}" -ne 0 ]]; then
    return {describe_exit}
  fi
  printf '%s' "{describe_url}"
}}
{block}
printf 'sa=%s|audience=%s\\n' "${{one_push_scheduler_sa}}" "${{one_push_scheduler_audience}}"
"""
    result = subprocess.run(  # noqa: S603 - runs authored deploy snippet with synthetic gcloud stub
        ["bash", "-c", harness],
        capture_output=True,
        text=True,
        check=False,
    )
    calls = calls_file.read_text(encoding="utf-8").splitlines() if calls_file.exists() else []
    return result, calls


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"), reason="needs POSIX bash")
def test_dev_push_scheduler_audience_falls_back_to_cloud_run_url_when_public_origin_empty(
    tmp_path: Path,
) -> None:
    resolved, calls = _run_dev_push_scheduler_block(
        tmp_path / "fallback",
        deploy_env="dev",
        public_origin="",
        describe_url="https://consent-protocol-621416509462.us-central1.run.app/",
    )
    assert resolved.returncode == 0, resolved.stderr
    assert resolved.stdout.strip() == (
        "sa=one-push-lifecycle-sched@hushh-pda-dev.iam.gserviceaccount.com"
        "|audience=https://consent-protocol-621416509462.us-central1.run.app"
    )
    assert calls == [
        "run services describe consent-protocol --region=us-central1"
        " --project=hushh-pda-dev --format=value(status.url)"
    ]

    explicit, explicit_calls = _run_dev_push_scheduler_block(
        tmp_path / "explicit",
        deploy_env="dev",
        public_origin="https://dev-api.hushh.ai/",
    )
    assert explicit.returncode == 0, explicit.stderr
    assert explicit.stdout.strip() == (
        "sa=one-push-lifecycle-sched@hushh-pda-dev.iam.gserviceaccount.com"
        "|audience=https://dev-api.hushh.ai"
    )
    assert explicit_calls == []


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"), reason="needs POSIX bash")
@pytest.mark.parametrize(
    ("public_origin", "describe_url", "describe_exit"),
    [
        ("", "", 0),
        ("", "", 1),
        ("", "http://consent-protocol-621416509462.us-central1.run.app", 0),
        ("http://insecure.example.com", "", 0),
    ],
)
def test_dev_push_scheduler_audience_fails_closed_when_unresolvable_or_non_https(
    tmp_path: Path, public_origin: str, describe_url: str, describe_exit: int
) -> None:
    failed, _ = _run_dev_push_scheduler_block(
        tmp_path,
        deploy_env="dev",
        public_origin=public_origin,
        describe_url=describe_url,
        describe_exit=describe_exit,
    )
    assert failed.returncode != 0
    assert "ONE_PUSH_LIFECYCLE_SCHEDULER_AUDIENCE" in failed.stderr


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"), reason="needs POSIX bash")
@pytest.mark.parametrize(
    ("deploy_env", "commerce_prefix", "background_disabled"),
    [
        ("uat", "", ""),
        ("production", "", ""),
        ("manual", "", ""),
        ("dev", "SCOPE_COMMERCE_SANDBOX_", ""),
        ("dev", "", "true"),
    ],
)
def test_non_shared_dev_lanes_skip_push_scheduler_oidc_binding(
    tmp_path: Path, deploy_env: str, commerce_prefix: str, background_disabled: str
) -> None:
    skipped, calls = _run_dev_push_scheduler_block(
        tmp_path,
        deploy_env=deploy_env,
        public_origin="",
        describe_url="",
        describe_exit=1,
        commerce_prefix=commerce_prefix,
        background_disabled=background_disabled,
    )
    assert skipped.returncode == 0, skipped.stderr
    assert skipped.stdout.strip() == "sa=|audience="
    assert calls == []


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"), reason="needs POSIX bash")
def test_scheduler_script_dry_run_validates_and_rejects_over_200_limit() -> None:
    script = str(REPO_ROOT / "deploy/notifications/setup_omnichannel_lifecycle_scheduler.sh")
    ok = subprocess.run(  # noqa: S603 - dry-run shell validation only
        ["bash", script],
        env={
            "PATH": "/usr/bin:/bin",
            "DRY_RUN": "1",
            "BACKEND_URL": "https://consent-protocol-621416509462.us-central1.run.app",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert ok.returncode == 0, ok.stderr
    assert "project=hushh-pda-dev" in ok.stdout
    assert "job=one-omnichannel-push-drain-dev" in ok.stdout
    assert (
        "uri=https://consent-protocol-621416509462.us-central1.run.app/api/internal/notifications/lifecycle-drain?limit=200"
        in ok.stdout
    )
    assert "sa=one-push-lifecycle-sched@hushh-pda-dev.iam.gserviceaccount.com" in ok.stdout
    assert "auth=oidc" in ok.stdout

    too_big = subprocess.run(  # noqa: S603 - dry-run bounds check only
        ["bash", script],
        env={
            "PATH": "/usr/bin:/bin",
            "DRY_RUN": "1",
            "BATCH_LIMIT": "201",
            "BACKEND_URL": "https://consent-protocol-621416509462.us-central1.run.app",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert too_big.returncode != 0

    with_path = subprocess.run(  # noqa: S603 - dry-run origin-only URL validation
        ["bash", script],
        env={
            "PATH": "/usr/bin:/bin",
            "DRY_RUN": "1",
            "BACKEND_URL": "https://consent-protocol-621416509462.us-central1.run.app/extra/path",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert with_path.returncode != 0
    assert "origin without a path" in with_path.stderr

    trailing_slash = subprocess.run(  # noqa: S603 - dry-run trailing-slash normalization check
        ["bash", script],
        env={
            "PATH": "/usr/bin:/bin",
            "DRY_RUN": "1",
            "BACKEND_URL": "https://consent-protocol-621416509462.us-central1.run.app/",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert trailing_slash.returncode == 0, trailing_slash.stderr
    assert (
        "audience=https://consent-protocol-621416509462.us-central1.run.app"
        in trailing_slash.stdout
    )
