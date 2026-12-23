"""Verify the integrated overlay and shared schema heads together."""

import json

from tests.test_hushh_tech_client_migration import (
    CONTRACTS,
    EXPECTED_TABLES,
    MANIFEST,
    MIGRATION,
    _migration_version,
)

FEED_ATTENTION_TABLES = {
    "feed_attention_activations",
    "feed_attention_case_state",
    "feed_attention_decision_metrics",
    "feed_attention_digest_deliveries",
    "feed_attention_favourites",
    "feed_attention_preferences",
    "feed_attention_runtime",
    "feed_attention_settings",
}


def test_contract_heads_follow_the_base_and_numeric_uat_merge() -> None:
    dev = json.loads((CONTRACTS / "dev_minimum_schema.json").read_text(encoding="utf-8"))
    prod = json.loads((CONTRACTS / "prod_core_schema.json").read_text(encoding="utf-8"))
    uat = json.loads((CONTRACTS / "uat_integrated_schema.json").read_text(encoding="utf-8"))

    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    base_versions = [_migration_version(name) for name in manifest["ordered_migrations"]]
    overlay_versions = [
        _migration_version(name) for name in manifest["environment_overlays"]["uat"]
    ]
    base_head = max(base_versions)
    uat_head = max(base_versions + overlay_versions)

    assert dev["expected_migration_version"] == base_head
    assert prod["expected_migration_version"] == base_head
    assert uat["expected_migration_version"] == uat_head
    for contract in (dev, prod):
        assert not set(EXPECTED_TABLES).intersection(contract["required_tables"])
        assert not FEED_ATTENTION_TABLES.intersection(contract["required_tables"])
    for table, expected_columns in EXPECTED_TABLES.items():
        assert set(uat["required_tables"][table]) == expected_columns

    assert prod["migration_version_policy"] == "exact"
    assert uat["migration_version_policy"] == "exact"
    assert dev["migration_version_policy"] == "minimum"
    assert set(uat["required_tables"]) - set(prod["required_tables"]) == (
        set(EXPECTED_TABLES) | FEED_ATTENTION_TABLES
    )


def test_feed_migration_has_unique_directory_version_and_rollback():
    versions = [_migration_version(path.name) for path in MIGRATION.parent.glob("*.sql")]
    assert len(versions) == len(set(versions))
    assert versions.count(491) == 1
    assert (MIGRATION.parent / "rollback/491_feed_attention.rollback.sql").is_file()
