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


def test_omnichannel_scheduler_script_uses_oidc_and_5m_drain_endpoint() -> None:
    script = _read("deploy/notifications/setup_omnichannel_lifecycle_scheduler.sh")
    assert 'CRON="${CRON:-*/5 * * * *}"' in script
    assert "/api/internal/notifications/lifecycle-drain?limit=${BATCH_LIMIT}" in script
    assert "--oidc-service-account-email=" in script
    assert "--oidc-token-audience=" in script
    assert "--http-method=POST" in script
    assert "Authorization:" not in script


def test_commit_pinned_proactive_push_gates_are_valid_and_prod_fail_closed() -> None:
    reader = _load_gate_reader()
    raw = _read("deploy/notifications/proactive-push-gates.json")

    dev_vals = reader.parse_proactive_push_gates(raw, "dev")
    uat_vals = reader.parse_proactive_push_gates(raw, "uat")
    prod_vals = reader.parse_proactive_push_gates(raw, "production")

    assert dev_vals == ("true", "6", "120", "true", "22-08", "true", "true")
    assert uat_vals == ("true", "6", "120", "true", "22-08", "true", "true")
    assert prod_vals == ("false", "6", "120", "true", "22-08", "true", "true")


@pytest.mark.parametrize(
    ("field", "bad_value"),
    [
        ("ONE_PROACTIVE_PUSH_ENABLED", "yes"),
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
    payload["uat"][field] = bad_value
    with pytest.raises(ValueError):
        reader.parse_proactive_push_gates(json.dumps(payload), "uat")


def test_backend_deploy_script_reads_gates_and_emits_all_omnichannel_push_env_vars() -> None:
    script = _read("scripts/deploy/backend-deploy.sh")
    assert "deploy/notifications/read_proactive_push_gates.py" in script
    assert "deploy/notifications/proactive-push-gates.json" in script
    for env_name, var_name in (
        ("ONE_PROACTIVE_PUSH_ENABLED", "one_proactive_push_enabled"),
        ("ONE_PROACTIVE_DAILY_SLOTS", "one_proactive_daily_slots"),
        ("ONE_PROACTIVE_MIN_SPACING_MINUTES", "one_proactive_min_spacing_minutes"),
        ("ONE_PROACTIVE_COLLAPSE_TRAY", "one_proactive_collapse_tray"),
        ("ONE_PROACTIVE_QUIET_HOURS", "one_proactive_quiet_hours"),
        ("ONE_FEED_ATTENTION_PUSH_ENABLED", "one_feed_attention_push_enabled"),
        ("HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED", "hushh_schedule_run_notifications_enabled"),
    ):
        assert f'append_optional_env "{env_name}" "${{{var_name}}}"' in script


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"), reason="needs POSIX bash")
def test_scheduler_script_dry_run_validates_and_prints_oidc_target() -> None:
    script = str(REPO_ROOT / "deploy/notifications/setup_omnichannel_lifecycle_scheduler.sh")
    result = subprocess.run(  # noqa: S603 - dry-run shell validation only
        ["bash", script],
        env={
            "PATH": "/usr/bin:/bin",
            "DRY_RUN": "1",
            "PROJECT_ID": "hushh-pda-uat",
            "JOB_NAME": "one-omnichannel-push-drain-uat",
            "BACKEND_URL": "https://api.uat.hushh.ai",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert (
        "uri=https://api.uat.hushh.ai/api/internal/notifications/lifecycle-drain?limit=200"
        in result.stdout
    )
    assert "auth=oidc" in result.stdout
