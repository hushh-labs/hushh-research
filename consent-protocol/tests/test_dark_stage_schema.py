# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Production dark projection must be narrower than the unchanged strict contract."""

import copy
import hashlib
import json
import subprocess

import pytest

from tests.test_dev_migration_lane import DB_DIR, _load_ops_module

ROOT = DB_DIR.parents[1]
DARK = _load_ops_module("schema_503", "scripts/ops/dark_stage_schema.py")
GUARD = _load_ops_module("guard_503", "scripts/ops/db_migration_release_guard.py")


def inputs():
    return (
        json.loads((DB_DIR / "release_migration_manifest.json").read_bytes()),
        json.loads((DB_DIR / "contracts/prod_core_schema.json").read_bytes()),
    )


def test_observe_only_projection_passes_the_production_guard(tmp_path):
    manifest, contract = inputs()
    original = copy.deepcopy((manifest, contract))
    projected, schema = DARK.dark_view(manifest, contract)
    assert (manifest, contract) == original
    assert DARK.STRICT in manifest["ordered_migrations"]
    assert projected["rollback_migrations"] == manifest["rollback_migrations"]
    assert schema["required_tables"] == contract["required_tables"]
    assert set(contract["required_functions"]) - set(schema["required_functions"]) == {
        "reset_gmail_request_monitor",
        "invalidate_gmail_request_monitor",
    }
    manifest_path, contract_path = tmp_path / "manifest.json", tmp_path / "schema.json"
    manifest_path.write_text(json.dumps(projected))
    contract_path.write_text(json.dumps(schema))
    files, errors = GUARD._parse_migration_files(DB_DIR / "migrations")
    assert not errors
    selected, _, errors = GUARD._load_release_lane(
        manifest_path, release_environment="production", migration_files=files
    )
    assert not errors
    assert selected == [f for f in manifest["ordered_migrations"] if f != DARK.STRICT]
    assert [f[:3] for f in selected[-8:]] == [
        "495",
        "496",
        "498",
        "500",
        "501",
        "502",
        "503",
        "504",
    ]
    assert not any(f.startswith(("491_", "499_")) for f in selected)
    assert GUARD._load_contract(contract_path) == (schema, [])
    assert (
        json.loads((ROOT / "deploy/production-dark-stage-hold.json").read_bytes())["active"] is True
    )


def test_dark_view_rejects_an_unexpected_base_or_incomplete_contract():
    m, c = inputs()
    for index in (0, -8, -2, -1):
        broken = copy.deepcopy(m)
        broken["ordered_migrations"].pop(index)
        with pytest.raises(ValueError):
            DARK.dark_view(broken, c)
    missing_history = copy.deepcopy(c)
    missing_history["required_tables"]["actor_profiles"].remove("consent_history_cleared_at")
    with pytest.raises(ValueError):
        DARK.dark_view(m, missing_history)
    c["required_tables"]["gmail_personal_information_requests"].remove("monitor_retired")
    with pytest.raises(ValueError):
        DARK.dark_view(m, c)


def test_strict_grant_sql_is_frozen():
    migrations = DB_DIR / "migrations"
    assert hashlib.sha256((migrations / DARK.STRICT).read_bytes()).hexdigest() == (
        "bdd225edbdeba1994684dbf6e5489243653aad2707d2549113e1a9fccc299fd5"
    )
    rollback = migrations / "rollback/497_gmail_request_monitor_grant.rollback.sql"
    assert hashlib.sha256(rollback.read_bytes()).hexdigest() == (
        "ea0a5d0399583eeaedba32a2964e2363a02f0b69b0a3e43415213d1b1f5c02b1"
    )


def test_posture_does_not_follow_the_rollback_reader():
    source = (ROOT / "scripts/deploy/backend-deploy.sh").read_text()
    start = source.index("  dark_vars=()")
    end = source.index("deploy_labels=", start)
    assert '"HUSHH_TRAFFIC_POSTURE=live"' in source[:start]
    script = (
        """
env_vars=(HUSHH_TRAFFIC_POSTURE=live KEEP=unchanged)
if true; then
"""
        + source[start:end]
        + """
printf '%s\\n' "$env_var_string" "$dark_candidate_env"
"""
    )
    lines = subprocess.check_output(["/bin/bash", "-euc", script], text=True).splitlines()  # noqa: S603
    assert lines == [
        "HUSHH_TRAFFIC_POSTURE=live|KEEP=unchanged",
        "HUSHH_TRAFFIC_POSTURE=stage_dark|KEEP=unchanged",
    ]


@pytest.mark.parametrize(
    ("posture", "phase", "promote", "allowed"),
    [
        ("stage_dark", "standard", "false", True),
        ("live", "standard", "true", False),
        ("live", "standard", "false", False),
        ("stage_dark", "cold", "false", False),
        ("stage_dark", "standard", "true", False),
    ],
)
def test_legacy_writer_prevents_live_replay(posture, phase, promote, allowed):
    workflow = (ROOT / ".github/workflows/deploy-production.yml").read_text()
    start = workflow.index("# 26.12.5 writers")
    script = workflow[start : workflow.index('echo "backend_sha=', start)]
    script = script.replace("${{ inputs.promote_dark_train }}", promote)
    result = subprocess.run(  # noqa: S603
        ["/bin/bash", "-euc", script],
        cwd=ROOT,
        check=False,
        env={
            "backend_sha": "8ad5c7d4e86d38f8876633a4213a88c0e4abba63",
            "TRAFFIC_POSTURE": posture,
            "PHONE_DEPLOY_PHASE": phase,
        },
    )
    assert (result.returncode == 0) is allowed
