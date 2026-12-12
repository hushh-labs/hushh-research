"""Dev-only parked migration lane.

Guards the contract that lets the 900-band migrations apply in dev WITHOUT
touching the UAT/production schema contracts:

* the parked files stay under ``db/migrations/parked/`` and out of
  ``release_migration_manifest.json`` without changing the release migration head;
* the lane activates on the dev GCP project id and nowhere else;
* the release lane is unchanged when the dev lane is off.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

# db/migrate.py resolves DB_* at import time and sys.exit(1)s when they are
# absent, so seed throwaway values before importing it. These never open a
# connection — every test below exercises pure manifest/path/gating logic.
os.environ.setdefault("DB_USER", "test-user")
os.environ.setdefault("DB_PASSWORD", "test-password")
os.environ.setdefault("DB_HOST", "127.0.0.1")

from db import migrate  # noqa: E402
from db.migration_authority import build_manifest_entries  # noqa: E402

DB_DIR = Path(migrate.__file__).resolve().parent
MIGRATIONS_DIR = DB_DIR / "migrations"
PARKED_DIR = MIGRATIONS_DIR / "parked"


def _parked_migrations() -> tuple[str, ...]:
    return migrate._load_dev_manifest(migrate.DEV_MANIFEST_PATH)


def _migration_version(filename: str) -> int:
    return int(filename.split("_", 1)[0])


# ---------------------------------------------------------------------------
# Manifest
# ---------------------------------------------------------------------------


def test_dev_manifest_lists_every_parked_file_and_nothing_else() -> None:
    """The manifest and the directory must agree in BOTH directions.

    Asserting a literal count here only ever restated the expected tuple, and it
    broke on every added migration without catching anything the tuple comparison
    missed. Comparing against the real directory is what has teeth: a file dropped
    into ``parked/`` but never manifested would silently never apply in dev, and a
    manifest entry with no file would fail the lane at deploy time instead of here.
    """
    ordered = migrate._load_dev_manifest(migrate.DEV_MANIFEST_PATH)

    on_disk = sorted(p.name for p in PARKED_DIR.glob("*.sql"))
    assert sorted(ordered) == on_disk, "db/migrations/parked/ and the dev manifest disagree"


def test_dev_manifest_is_in_numeric_order() -> None:
    """902 indexes a table 900 creates, so ordering is load-bearing."""
    versions = [_migration_version(name) for name in _parked_migrations()]

    assert versions == sorted(versions)
    assert len(set(versions)) == len(versions), "duplicate migration number in the parked band"
    # The band itself is the contract: staying in 900+ is what keeps these files
    # from colliding with main's fast-moving migration head on every branch sync.
    assert all(version >= 900 for version in versions)


def test_dev_manifest_declares_the_same_dev_project_as_the_gate() -> None:
    """Drift guard: the manifest's documented target must match the code gate."""
    payload = json.loads(migrate.DEV_MANIFEST_PATH.read_text(encoding="utf-8"))

    assert payload["target_gcp_project_id"] == migrate.DEV_GCP_PROJECT_ID
    assert payload["migrations_subdir"] == "parked"


def test_dev_manifest_rejects_overlap_with_the_release_manifest(tmp_path: Path) -> None:
    """Fail closed: the dev lane must never smuggle in a release migration."""
    smuggled = migrate.RELEASE_MIGRATION_FILES[0]
    bad = tmp_path / "dev_migration_manifest.json"
    bad.write_text(json.dumps({"ordered_migrations": [smuggled]}), encoding="utf-8")

    with pytest.raises(RuntimeError, match="must not repeat release migrations"):
        migrate._load_dev_manifest(bad)


def test_dev_manifest_rejects_an_empty_or_missing_manifest(tmp_path: Path) -> None:
    missing = tmp_path / "nope.json"
    with pytest.raises(FileNotFoundError):
        migrate._load_dev_manifest(missing)

    empty = tmp_path / "dev_migration_manifest.json"
    empty.write_text(json.dumps({"ordered_migrations": []}), encoding="utf-8")
    with pytest.raises(RuntimeError, match="must define ordered_migrations"):
        migrate._load_dev_manifest(empty)


# ---------------------------------------------------------------------------
# Parked path resolution
# ---------------------------------------------------------------------------


def test_parked_dir_resolves_under_migrations_parked() -> None:
    assert migrate.PARKED_MIGRATIONS_DIR == MIGRATIONS_DIR / "parked"
    assert migrate.PARKED_MIGRATIONS_DIR.is_dir()
    assert migrate.PARKED_MIGRATIONS_DIR.name == "parked"


def test_parked_entries_build_from_the_parked_dir() -> None:
    """Bare filenames + the parked dir is the only resolution that works.

    ``build_manifest_entries`` derives the migration id from the start of the
    filename, so a ``parked/``-prefixed name would not parse.
    """
    ordered = migrate._load_dev_manifest(migrate.DEV_MANIFEST_PATH)
    entries = build_manifest_entries(migrate.PARKED_MIGRATIONS_DIR, ordered)

    expected_ids = [name.split("_", 1)[0] for name in _parked_migrations()]
    assert [entry.migration_id for entry in entries] == expected_ids
    assert [entry.filename for entry in entries] == list(_parked_migrations())
    assert all(entry.sql.strip() for entry in entries)
    assert all(len(entry.checksum_sha256) == 64 for entry in entries)


def test_parked_files_are_not_resolvable_from_the_release_migrations_dir() -> None:
    """Proves the files really are parked, not sitting in the active sequence."""
    for filename in _parked_migrations():
        assert not (MIGRATIONS_DIR / filename).exists()


def test_ledger_schema_path_exists() -> None:
    assert migrate.LEDGER_SCHEMA_PATH.is_file()
    assert "schema_migrations" in migrate.LEDGER_SCHEMA_PATH.read_text(encoding="utf-8")


# ---------------------------------------------------------------------------
# Environment gating
# ---------------------------------------------------------------------------


def test_dev_extra_activates_for_the_dev_project() -> None:
    assert migrate.dev_extra_active(project_id="hushh-pda-dev") is True


@pytest.mark.parametrize(
    "project_id",
    [
        "hushh-pda",  # production — also a PREFIX of hushh-pda-dev
        "hushh-pda-uat",  # uat
        "hushh-pda-dev-2",  # near miss
        "not-hushh-pda-dev",  # suffix match attempt
        "",
        "   ",
    ],
)
def test_dev_extra_does_not_activate_for_non_dev_projects(project_id: str) -> None:
    assert migrate.dev_extra_active(project_id=project_id) is False


def test_dev_extra_does_not_activate_when_project_is_unset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("GCP_PROJECT_ID", raising=False)
    assert migrate.dev_extra_active() is False


def test_dev_extra_reads_gcp_project_id_from_the_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The dev workflow exports GCP_PROJECT_ID as a workflow-level env."""
    monkeypatch.setenv("GCP_PROJECT_ID", "hushh-pda-dev")
    assert migrate.dev_extra_active() is True

    monkeypatch.setenv("GCP_PROJECT_ID", "hushh-pda")
    assert migrate.dev_extra_active() is False

    monkeypatch.setenv("GCP_PROJECT_ID", "hushh-pda-uat")
    assert migrate.dev_extra_active() is False


def test_explicit_flag_activates_regardless_of_project() -> None:
    """--dev-extra is the manual/local escape hatch."""
    assert migrate.dev_extra_active(explicit=True, project_id="hushh-pda") is True
    assert migrate.dev_extra_active(explicit=True, project_id="") is True


def test_dev_gcp_project_id_is_matched_exactly_not_by_prefix() -> None:
    """Regression guard for the prefix trap.

    Production's project id ("hushh-pda") is a prefix of the dev one, so any
    startswith/substring comparison would fire in production.
    """
    assert migrate.DEV_GCP_PROJECT_ID == "hushh-pda-dev"
    assert migrate.DEV_GCP_PROJECT_ID.startswith("hushh-pda")
    assert migrate.dev_extra_active(project_id="hushh-pda") is False


# ---------------------------------------------------------------------------
# The release lane is untouched
# ---------------------------------------------------------------------------


def test_release_manifest_excludes_every_parked_migration() -> None:
    release_set = set(migrate.RELEASE_MIGRATION_FILES)

    for filename in _parked_migrations():
        assert filename not in release_set

    for group in (migrate.IAM_MIGRATION_FILES, migrate.PKM_MIGRATION_FILES):
        assert not set(group) & set(_parked_migrations())


def test_release_manifest_still_matches_the_repo_migration_head() -> None:
    """Mirrors scripts/ops/verify_release_migration_contract.py.

    The gate scans db/migrations/ with is_file(), so the parked subdirectory is
    invisible to it. If the parked files were ever moved into the active
    sequence, the repo head would jump to 904 and this would fail.
    """
    repo_versions = sorted(
        _migration_version(path.name)
        for path in MIGRATIONS_DIR.iterdir()
        if path.is_file()
        and "_" in path.name
        and len(path.name.split("_", 1)[0]) >= 3
        and path.name.split("_", 1)[0].isdigit()
        and path.suffix == ".sql"
    )
    # The release lane is the production-safe base PLUS every environment overlay
    # (e.g. the isolated UAT-only hushh_tech foundation at 170, which is not in the
    # base and never reaches production). Every active .sql under db/migrations/
    # must be accounted for by one of them, so the head is the max across all.
    release_versions = [_migration_version(name) for name in migrate.BASE_RELEASE_MIGRATION_FILES]
    for overlay in migrate.RELEASE_ENVIRONMENT_OVERLAYS.values():
        release_versions.extend(_migration_version(name) for name in overlay)

    assert max(release_versions) == max(repo_versions)
    assert max(repo_versions) < 900, "parked migrations leaked into the active sequence"


def test_uat_and_prod_contracts_still_match_the_manifest_head() -> None:
    """The dev lane must not move either environment's expected version.

    Each environment pins ITS release head: production stays on the base lane,
    while UAT additionally carries the isolated overlay (e.g. hushh_tech's 170).
    """
    contract_environments = {
        "uat_integrated_schema.json": "uat",
        "prod_core_schema.json": "production",
    }
    for contract_name, environment in contract_environments.items():
        environment_head = max(
            _migration_version(name) for name in migrate.release_migration_files(environment)
        )
        contract = json.loads((DB_DIR / "contracts" / contract_name).read_text(encoding="utf-8"))
        assert contract["migration_version_policy"] == "exact"
        assert contract["expected_migration_version"] == environment_head


def test_release_migration_files_are_exactly_the_release_manifest() -> None:
    """The dev lane adds nothing to the release lane's ordered set."""
    payload = json.loads((DB_DIR / "release_migration_manifest.json").read_text(encoding="utf-8"))

    assert list(migrate.RELEASE_MIGRATION_FILES) == payload["ordered_migrations"]
    assert all(
        (MIGRATIONS_DIR / filename).is_file() for filename in migrate.RELEASE_MIGRATION_FILES
    )


def test_apply_migration_files_still_defaults_to_the_release_migrations_dir() -> None:
    """The release applier was not repointed at the parked directory."""
    assert migrate.MIGRATIONS_DIR == MIGRATIONS_DIR
    assert migrate.MIGRATIONS_DIR != migrate.PARKED_MIGRATIONS_DIR


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "target,project,database,extra,valid",
    [
        ("shared-dev", "hushh-pda-dev", "postgres", False, True),
        ("scope-commerce-sandbox", "hushh-pda-dev", "scope_commerce_sandbox", False, True),
        ("scope-commerce-sandbox", "hushh-pda-dev", "postgres", False, False),
        ("scope-commerce-sandbox", "hushh-pda", "scope_commerce_sandbox", False, False),
        ("scope-commerce-sandbox", "hushh-pda-dev", "scope_commerce_sandbox", True, False),
        ("arbitrary-preview", "hushh-pda-dev", "scope_commerce_sandbox", False, False),
    ],
)
async def test_real_release_handler_preserves_shared_tail_and_preview_release_only(
    monkeypatch, target, project, database, extra, valid
):
    for key, value in {
        "DEV_TARGET": target,
        "GCP_PROJECT_ID": project,
        "DB_NAME": database,
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(
        sys,
        "argv",
        ["migrate.py", "--release", "--migration-mode", "replay"]
        + (["--dev-extra"] if extra else []),
    )
    pool = AsyncMock()
    create_pool = AsyncMock(return_value=pool)
    release, parked, status = AsyncMock(), AsyncMock(), AsyncMock()
    monkeypatch.setattr(migrate.asyncpg, "create_pool", create_pool)
    monkeypatch.setattr(
        migrate, "get_database_url", lambda: "postgresql://synthetic@localhost/synthetic"
    )
    monkeypatch.setattr(migrate, "get_database_ssl", lambda: None)
    monkeypatch.setattr(migrate, "run_release_migration", release)
    monkeypatch.setattr(migrate, "run_dev_extra_migration", parked)
    monkeypatch.setattr(migrate, "show_status", status)
    if not valid:
        with pytest.raises(SystemExit):
            await migrate.main()
        create_pool.assert_not_called()
        release.assert_not_called()
        parked.assert_not_called()
        return
    await migrate.main()
    release.assert_awaited_once()
    assert release.await_args.kwargs["mode"] is migrate.MigrationMode.REPLAY
    assert parked.await_count == (1 if target == "shared-dev" else 0)
    status.assert_awaited_once_with(pool)
    pool.close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mutation,mode,deferred,refused",
    [
        (None, migrate.MigrationMode.REPLAY, True, False),
        ("missing_target", migrate.MigrationMode.REPLAY, False, False),
        ("production", migrate.MigrationMode.REPLAY, False, False),
        ("uat_project", migrate.MigrationMode.REPLAY, False, False),
        ("preview", migrate.MigrationMode.REPLAY, False, False),
        ("wrong_database", migrate.MigrationMode.REPLAY, False, False),
        (None, migrate.MigrationMode.OBSERVE, False, False),
        (None, migrate.MigrationMode.LEDGER, False, True),
        ("checksum", migrate.MigrationMode.REPLAY, False, True),
        ("duplicate", migrate.MigrationMode.REPLAY, False, True),
        ("unknown", migrate.MigrationMode.REPLAY, False, True),
        ("reason", migrate.MigrationMode.REPLAY, False, True),
        ("project_manifest", migrate.MigrationMode.REPLAY, False, True),
        ("missing_deferral", migrate.MigrationMode.REPLAY, False, True),
        ("empty_deferral", migrate.MigrationMode.REPLAY, False, False),
        ("invalid_deferral", migrate.MigrationMode.REPLAY, False, True),
    ],
)
async def test_shared_dev_replay_defers_only_pinned_history_cleanup(
    monkeypatch, tmp_path, mutation, mode, deferred, refused
):
    """An ordinary app release cannot re-run destructive cutover after main sync."""
    for key, value in {
        "GCP_PROJECT_ID": "hushh-pda-dev",
        "DEV_TARGET": "shared-dev",
        "DB_NAME": "postgres",
    }.items():
        monkeypatch.setenv(key, value)
    if mutation == "missing_target":
        monkeypatch.delenv("DEV_TARGET")
    elif mutation in {"production", "uat_project"}:
        monkeypatch.setenv(
            "GCP_PROJECT_ID", "hushh-pda" if mutation == "production" else "hushh-pda-uat"
        )
    elif mutation == "preview":
        monkeypatch.setenv("DEV_TARGET", "scope-commerce-sandbox")
        monkeypatch.setenv("DB_NAME", "scope_commerce_sandbox")
    elif mutation == "wrong_database":
        monkeypatch.setenv("DB_NAME", "unqualified")
    payload = json.loads(migrate.DEV_MANIFEST_PATH.read_text())
    entry = payload["deferred_release_migrations"][0]
    if mutation == "missing_deferral":
        del payload["deferred_release_migrations"]
    elif mutation == "empty_deferral":
        payload["deferred_release_migrations"] = []
    elif mutation == "invalid_deferral":
        payload["deferred_release_migrations"] = None
    elif mutation == "checksum":
        entry["checksum_sha256"] = "0" * 64
    elif mutation == "duplicate":
        payload["deferred_release_migrations"].append(dict(entry))
    elif mutation == "unknown":
        entry["filename"] = "../249_one_chat_history_legacy_cutover.sql"
    elif mutation == "reason":
        entry["reason"] = " "
    elif mutation == "project_manifest":
        payload["target_gcp_project_id"] = "hushh-pda"
    manifest = tmp_path / "dev_migration_manifest.json"
    manifest.write_text(json.dumps(payload))
    monkeypatch.setattr(migrate, "DEV_MANIFEST_PATH", manifest)
    apply = AsyncMock()
    monkeypatch.setattr(migrate, "apply_migration_files", apply)
    pool = AsyncMock()
    canonical = migrate.release_migration_files("production")
    cleanup = "249_one_chat_history_legacy_cutover.sql"
    assert cleanup in canonical
    if refused:
        with pytest.raises(RuntimeError, match="deferr|checksum|deferral"):
            await migrate.run_release_migration(pool, mode=mode)
        apply.assert_not_awaited()
    else:
        await migrate.run_release_migration(pool, mode=mode)
        apply.assert_awaited_once()
        selected = apply.await_args.args[1]
        assert selected == tuple(name for name in canonical if not (deferred and name == cleanup))
    # The baseline and production/UAT truth remain canonical, even in Dev.
    assert migrate.release_migration_files("production") == canonical
    assert cleanup in migrate.release_migration_files("uat")


@pytest.mark.asyncio
@pytest.mark.parametrize("binding", ["deferred", "missing_target", "wrong_database", "resolved"])
async def test_shared_dev_baseline_refuses_unresolved_history_before_io(
    monkeypatch, tmp_path, binding
):
    for key, value in {
        "GCP_PROJECT_ID": "hushh-pda-dev",
        "DEV_TARGET": "shared-dev",
        "DB_NAME": "postgres",
    }.items():
        monkeypatch.setenv(key, value)
    if binding == "missing_target":
        monkeypatch.delenv("DEV_TARGET")
    elif binding == "wrong_database":
        monkeypatch.setenv("DB_NAME", "unqualified")
    payload = json.loads(migrate.DEV_MANIFEST_PATH.read_text())
    if binding == "resolved":
        payload["deferred_release_migrations"] = []
    manifest = tmp_path / "dev_migration_manifest.json"
    manifest.write_text(json.dumps(payload))
    monkeypatch.setattr(migrate, "DEV_MANIFEST_PATH", manifest)
    evidence = MagicMock(return_value={"synthetic": True})
    baseline = AsyncMock(return_value="baseline:synthetic")
    monkeypatch.setattr(migrate, "load_preservation_evidence", evidence)
    monkeypatch.setattr(migrate, "establish_baseline", baseline)
    pool = MagicMock()
    if binding != "resolved":
        with pytest.raises(RuntimeError, match="Shared-dev baseline"):
            await migrate.establish_release_baseline(pool, tmp_path / "not-read.json")
        evidence.assert_not_called()
        pool.acquire.assert_not_called()
        baseline.assert_not_awaited()
        return
    connection = AsyncMock()
    pool.acquire.return_value.__aenter__ = AsyncMock(return_value=connection)
    pool.acquire.return_value.__aexit__ = AsyncMock(return_value=False)
    await migrate.establish_release_baseline(pool, tmp_path / "synthetic.json")
    baseline.assert_awaited_once()
    assert baseline.await_args.args[0] is connection
    assert tuple(
        entry.filename for entry in baseline.await_args.args[1]
    ) == migrate.release_migration_files("production")


# ---------------------------------------------------------------------------
# Four-digit migration rollover & symmetric schema contract posture
# ---------------------------------------------------------------------------


def _load_ops_module(module_name: str, relative_path: str):
    import importlib.util

    repo_root = DB_DIR.parents[1]
    spec = importlib.util.spec_from_file_location(module_name, repo_root / relative_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


def test_four_digit_migration_versions_parse_and_order_numerically(tmp_path: Path) -> None:
    """999 -> 1000 rollover must sort numerically across migrate, guard, and manifest tools."""
    assert migrate._migration_version("999_pre_rollover.sql") == 999
    assert migrate._migration_version("1000_four_digit_rollover.sql") == 1000
    assert migrate._merge_release_migration_files(
        ("1000_four_digit_rollover.sql",),
        ("999_pre_rollover.sql",),
    ) == ("999_pre_rollover.sql", "1000_four_digit_rollover.sql")

    for invalid in ("01_short_prefix.sql", "1000.sql", "1000_not_sql.txt", "abc_bad.sql"):
        with pytest.raises(RuntimeError, match="Invalid release migration filename"):
            migrate._migration_version(invalid)

    migrations_dir = tmp_path / "migrations"
    migrations_dir.mkdir()
    (migrations_dir / "999_pre_rollover.sql").write_text("SELECT 1;\n", encoding="utf-8")
    (migrations_dir / "1000_four_digit_rollover.sql").write_text("SELECT 2;\n", encoding="utf-8")

    guard = _load_ops_module(
        "test_ops_db_migration_release_guard", "scripts/ops/db_migration_release_guard.py"
    )
    parsed, violations = guard._parse_migration_files(migrations_dir)
    assert violations == []
    assert [item.version for item in parsed] == [999, 1000]

    manifest_gen = _load_ops_module(
        "test_ops_generate_migration_release_manifest",
        "scripts/ops/generate_migration_release_manifest.py",
    )
    records, _digest = manifest_gen._collect_migrations(migrations_dir)
    assert [record["version"] for record in records] == [999, 1000]
    assert [record["filename"] for record in records] == [
        "999_pre_rollover.sql",
        "1000_four_digit_rollover.sql",
    ]


def test_prod_contract_posture_detects_reverse_prod_only_drift(tmp_path: Path) -> None:
    """Prod must not silently require tables, columns, or functions absent from integrated."""
    posture = _load_ops_module(
        "test_ops_report_prod_contract_posture",
        "scripts/ops/report_prod_contract_posture.py",
    )
    manifest_path = tmp_path / "release_migration_manifest.json"
    manifest_path.write_text(
        json.dumps(
            {
                "ordered_migrations": ["458_base.sql"],
                "environment_overlays": {"uat": ["170_uat_overlay.sql"]},
            }
        ),
        encoding="utf-8",
    )
    uat_only = {table: ["id"] for table in sorted(posture.UAT_ONLY_TABLES)}

    def write_contracts(
        *,
        prod_tables: dict,
        integrated_tables: dict,
        prod_fns: list[str],
        integrated_fns: list[str],
    ):
        prod_path = tmp_path / "prod.json"
        integrated_path = tmp_path / "integrated.json"
        prod_path.write_text(
            json.dumps(
                {
                    "expected_migration_version": 458,
                    "migration_version_policy": "exact",
                    "required_tables": prod_tables,
                    "required_functions": prod_fns,
                }
            ),
            encoding="utf-8",
        )
        integrated_path.write_text(
            json.dumps(
                {
                    "expected_migration_version": 458,
                    "migration_version_policy": "exact",
                    "required_tables": integrated_tables,
                    "required_functions": integrated_fns,
                }
            ),
            encoding="utf-8",
        )
        return posture.build_report(prod_path, integrated_path, manifest_path=manifest_path)

    clean = write_contracts(
        prod_tables={"vault_keys": ["user_id"]},
        integrated_tables={"vault_keys": ["user_id"], **uat_only},
        prod_fns=["fn_shared"],
        integrated_fns=["fn_shared"],
    )
    assert clean["status"] == "ok"

    # New Feed presentation tables are UAT-only. Declaring those exact tables
    # must not make the overlay accept an unrelated table or a missing one.
    unrelated = write_contracts(
        prod_tables={"vault_keys": ["user_id"]},
        integrated_tables={"vault_keys": ["user_id"], **uat_only, "unapproved_uat_table": ["id"]},
        prod_fns=["fn_shared"],
        integrated_fns=["fn_shared"],
    )
    assert unrelated["status"] == "error"
    assert unrelated["parity_gaps"]["overlay_is_exact"] is False
    missing_feed_table = write_contracts(
        prod_tables={"vault_keys": ["user_id"]},
        integrated_tables={
            name: columns
            for name, columns in {"vault_keys": ["user_id"], **uat_only}.items()
            if name != "feed_attention_runtime"
        },
        prod_fns=["fn_shared"],
        integrated_fns=["fn_shared"],
    )
    assert missing_feed_table["status"] == "error"

    extra_table = write_contracts(
        prod_tables={"vault_keys": ["user_id"], "prod_ghost_table": ["id"]},
        integrated_tables={"vault_keys": ["user_id"], **uat_only},
        prod_fns=["fn_shared"],
        integrated_fns=["fn_shared"],
    )
    assert extra_table["status"] == "error"
    assert extra_table["parity_gaps"]["tables_not_in_integrated_contract"] == ["prod_ghost_table"]

    extra_col = write_contracts(
        prod_tables={"vault_keys": ["user_id", "prod_only_col"]},
        integrated_tables={"vault_keys": ["user_id"], **uat_only},
        prod_fns=["fn_shared"],
        integrated_fns=["fn_shared"],
    )
    assert extra_col["status"] == "error"
    assert extra_col["parity_gaps"]["shared_table_prod_only_columns"] == {
        "vault_keys": ["prod_only_col"]
    }

    extra_fn = write_contracts(
        prod_tables={"vault_keys": ["user_id"]},
        integrated_tables={"vault_keys": ["user_id"], **uat_only},
        prod_fns=["fn_shared", "fn_prod_only"],
        integrated_fns=["fn_shared"],
    )
    assert extra_fn["status"] == "error"
    assert extra_fn["parity_gaps"]["functions_not_in_integrated_contract"] == ["fn_prod_only"]
