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
DARK = _load_ops_module("schema_508", "scripts/ops/dark_stage_schema.py")
GUARD = _load_ops_module("guard_508", "scripts/ops/db_migration_release_guard.py")


def current_inputs():
    return (
        json.loads((DB_DIR / "release_migration_manifest.json").read_bytes()),
        json.loads((DB_DIR / "contracts/prod_core_schema.json").read_bytes()),
    )


def historical_inputs():
    """Rebuild only the reviewed 504 fixture. The production pin must still reject drift."""
    manifest, contract = current_inputs()
    for group, name in (
        ("iam", "505_connection_request_budgets.sql"),
        ("iam", "506_one_owner_preference_budget.sql"),
        ("pkm", "507_information_subscriptions.sql"),
        ("iam", "508_mixed_writer_erasure_hooks.sql"),
    ):
        manifest["ordered_migrations"].remove(name)
        manifest["groups"][group].remove(name)
        del manifest["rollback_migrations"][name]
    contract["required_functions"].remove("erase_mixed_writer_owner_rows")
    del contract["required_tables"]["connection_request_budgets"]
    del contract["required_tables"]["information_subscriptions"]
    for column in ("one_write_minute", "one_write_count"):
        contract["required_tables"]["vault_keys"].remove(column)
    contract["expected_migration_version"] = 504
    contract["expected_schema_head"] = 504
    return manifest, contract


def test_dark_view_rejects_migrations_outside_the_reviewed_pin():
    manifest, contract = current_inputs()
    old_manifest, old_contract = historical_inputs()
    for pair in ((old_manifest, old_contract), (manifest, old_contract), (old_manifest, contract)):
        with pytest.raises(ValueError, match="unexpected canonical 508"):
            DARK.dark_view(*pair)


def test_observe_only_projection_passes_the_production_guard(tmp_path):
    manifest, contract = current_inputs()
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
    assert [f[:3] for f in selected[-12:]] == [
        "495",
        "496",
        "498",
        "500",
        "501",
        "502",
        "503",
        "504",
        "505",
        "506",
        "507",
        "508",
    ]
    assert not any(f.startswith(("491_", "499_")) for f in selected)
    assert GUARD._load_contract(contract_path) == (schema, [])


def test_production_hold_for_26_12_19():
    hold = json.loads((ROOT / "deploy/production-dark-stage-hold.json").read_bytes())
    assert hold["train"] == "26.12.19"
    assert hold["active"] is False
    assert hold["live_baseline_sha"] == "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52"
    assert hold["recovery_revisions"] == {
        "consent-protocol": "consent-protocol-00515-vax",
        "hushh-webapp": "hushh-webapp-00218-2g8",
    }
    assert hold["dark_stage_tag"] == "stage"
    assert {
        "https://stage.one.hussh.ai",
        "https://stage.one.hussh.si",
        "https://stage.api.hussh.ai",
    } <= set(hold["dark_stage_urls"])
    assert "promote_dark_train=true" in hold["guidance"]


def test_dark_view_rejects_an_unexpected_base_or_incomplete_contract():
    m, c = current_inputs()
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


@pytest.mark.parametrize("table", ("user_push_installations", *DARK.PUSH_TABLES))
def test_projection_requires_push_columns(table):
    manifest, contract = current_inputs()
    column = "time_zone" if table == "user_push_installations" else "user_id"
    contract["required_tables"][table].remove(column)
    with pytest.raises(ValueError):
        DARK.dark_view(manifest, contract)


@pytest.mark.parametrize(
    "table,column",
    [
        ("connection_request_budgets", "user_id"),
        ("vault_keys", "one_write_minute"),
        ("vault_keys", "one_write_count"),
        ("information_subscriptions", "subscriber_id"),
        ("information_subscriptions", "owner_user_id"),
    ],
)
def test_projection_requires_new_owner_columns(table, column):
    manifest, contract = current_inputs()
    contract["required_tables"][table].remove(column)
    with pytest.raises(ValueError, match="508"):
        DARK.dark_view(manifest, contract)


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
env_vars=(HUSHH_TRAFFIC_POSTURE=live KEEP=unchanged DRIVE_WORK_DRAIN_ENABLED=true
          ANSWER_WORK_DRAIN_ENABLED=true CALENDAR_EMAIL_FOLLOWUP_DRAIN_ENABLED=true
          PKM_ANSWER_PAYMENTS_ENABLED=true PKM_ANSWER_COMPOSER_ENABLED=true)
if true; then
"""
        + source[start:end]
        + """
printf '%s\\n' "$env_var_string" "$dark_candidate_env"
"""
    )
    lines = subprocess.check_output(["/bin/bash", "-euc", script], text=True).splitlines()  # noqa: S603
    assert lines == [
        "HUSHH_TRAFFIC_POSTURE=live|KEEP=unchanged|DRIVE_WORK_DRAIN_ENABLED=true|"
        "ANSWER_WORK_DRAIN_ENABLED=true|CALENDAR_EMAIL_FOLLOWUP_DRAIN_ENABLED=true|"
        "PKM_ANSWER_PAYMENTS_ENABLED=true|PKM_ANSWER_COMPOSER_ENABLED=true",
        "REFERRAL_SCORING_DRAIN_ENABLED=false|MAIL_SCHEDULED_DRAIN_ENABLED=false|"
        "HUSHH_TRAFFIC_POSTURE=stage_dark|KEEP=unchanged|DRIVE_WORK_DRAIN_ENABLED=false|"
        "ANSWER_WORK_DRAIN_ENABLED=false|CALENDAR_EMAIL_FOLLOWUP_DRAIN_ENABLED=false|"
        "PKM_ANSWER_PAYMENTS_ENABLED=false|PKM_ANSWER_COMPOSER_ENABLED=true",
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
    script = script.replace("${{ inputs.scope }}", "all")
    sources = {
        "backend_sha": "8ad5c7d4e86d38f8876633a4213a88c0e4abba63",
        "frontend_sha": "35ce1508753ecd6464f134ce9fbc4a88e4f4289d",
    }
    if allowed:
        for key in sources:
            drift = subprocess.run(  # noqa: S603
                ["/bin/bash", "-euc", script],
                cwd=ROOT,
                check=False,
                env={
                    **sources,
                    key: "0" * 40,
                    "TRAFFIC_POSTURE": posture,
                    "PHONE_DEPLOY_PHASE": phase,
                },
            )
            assert drift.returncode != 0
    result = subprocess.run(  # noqa: S603
        ["/bin/bash", "-euc", script],
        cwd=ROOT,
        check=False,
        env={
            **sources,
            "TRAFFIC_POSTURE": posture,
            "PHONE_DEPLOY_PHASE": phase,
        },
    )
    assert (result.returncode == 0) is allowed


@pytest.mark.parametrize(
    ("backend_sha", "frontend_sha", "scope", "allowed"),
    [
        # Both serving sides past the 508 cutover (26.12.19) with scope=all: allowed.
        (
            "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52",
            "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52",
            "all",
            True,
        ),
        # Scope must stay all even after 508.
        (
            "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52",
            "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52",
            "backend",
            False,
        ),
        # Mixed pre-508 and post-508 serving baselines must refuse.
        (
            "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52",
            "35ce1508753ecd6464f134ce9fbc4a88e4f4289d",
            "all",
            False,
        ),
        (
            "8ad5c7d4e86d38f8876633a4213a88c0e4abba63",
            "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52",
            "all",
            False,
        ),
        # Empty, unreadable, or unknown SHAs must fail closed.
        ("", "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52", "all", False),
        ("a654071b0ca0bc48a19446cc2ccde48ae0ddbf52", "", "all", False),
        ("0" * 40, "0" * 40, "all", False),
        ("not-a-sha", "a654071b0ca0bc48a19446cc2ccde48ae0ddbf52", "all", False),
    ],
)
def test_post_508_serving_baseline_stage_dark_guard(backend_sha, frontend_sha, scope, allowed):
    workflow = (ROOT / ".github/workflows/deploy-production.yml").read_text()
    start = workflow.index("# 26.12.5 writers")
    script = workflow[start : workflow.index('echo "backend_sha=', start)]
    script = script.replace("${{ inputs.promote_dark_train }}", "false")
    script = script.replace("${{ inputs.scope }}", scope)
    result = subprocess.run(  # noqa: S603
        ["/bin/bash", "-euc", script],
        cwd=ROOT,
        check=False,
        env={
            "backend_sha": backend_sha,
            "frontend_sha": frontend_sha,
            "TRAFFIC_POSTURE": "stage_dark",
            "PHONE_DEPLOY_PHASE": "standard",
        },
    )
    assert (result.returncode == 0) is allowed


async def test_push_expansion_rejects_live_catalog_drift():
    """Replay real DDL only on a fresh local cluster, never on a configured database."""
    import asyncpg

    from tests.pkm_conformance import postgres_harness

    if postgres_harness.find_pg_bin() is None:
        pytest.skip("requires disposable PostgreSQL")
    server = postgres_harness.TempPostgres()
    try:
        server.start_with_recipe("dark-504-empty")
        conn = await asyncpg.connect(
            host=server.dir, port=server.port, user="hushh", database="postgres"
        )
        try:
            await conn.execute("""
                CREATE TABLE actor_profiles(user_id text PRIMARY KEY);
                CREATE TABLE vault_keys(user_id text PRIMARY KEY);
                CREATE TABLE user_push_installations(user_id text);
                INSERT INTO user_push_installations VALUES ('legacy');
            """)
            for name in ("201_account_deletion_tombstones.sql", DARK.PUSH):
                await conn.execute((DB_DIR / "migrations" / name).read_text())
            await DARK.verify_push_expansion(conn)
            assert await conn.fetchval("SELECT time_zone IS NULL FROM user_push_installations")
            for drift in (
                "ALTER TABLE user_push_installations ALTER time_zone SET DEFAULT 'UTC'",
                "ALTER TABLE one_user_engagement_state DISABLE ROW LEVEL SECURITY",
                "CREATE POLICY exposed ON one_push_engagement_ledger USING (true)",
                "ALTER TABLE one_proactive_push_outbox DROP CONSTRAINT one_proactive_push_outbox_user_id_fkey",
                "ALTER TABLE one_push_notification_preferences DISABLE TRIGGER one_push_notification_preference_fence",
            ):
                tx = conn.transaction()
                await tx.start()
                try:
                    await conn.execute(drift)
                    with pytest.raises(ValueError, match="504"):
                        await DARK.verify_push_expansion(conn)
                finally:
                    await tx.rollback()
            # This minimal catalog fixture predates the 418 cleanup journal.
            await conn.execute(
                "ALTER TABLE account_deletion_tombstones ADD COLUMN erasure_phase text"
            )
            for name in DARK.EXPANSION[:3]:
                await conn.execute((DB_DIR / "migrations" / name).read_text())
            # v201 creates identity guards but does not purge existing rows on old writers.
            async with conn.transaction():
                with pytest.raises(ValueError, match="mixed-writer erasure"):
                    await DARK.verify_owner_expansion(conn)
            for ddl in (
                "ALTER TABLE vault_keys ALTER one_write_count SET DEFAULT 0",
                "ALTER TABLE information_subscriptions DISABLE ROW LEVEL SECURITY",
                "ALTER TABLE information_subscriptions DISABLE TRIGGER trg_reject_deleted_subscriber_insert",
            ):
                tx = conn.transaction()
                await tx.start()
                try:
                    await conn.execute(ddl)
                    with pytest.raises(ValueError, match="owner expansion"):
                        await DARK.verify_owner_expansion(conn)
                finally:
                    await tx.rollback()
        finally:
            await conn.close()
    finally:
        server.stop()
