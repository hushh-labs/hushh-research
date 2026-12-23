#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh

from __future__ import annotations

import argparse
import json
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PROD_CONTRACT_PATH = REPO_ROOT / "consent-protocol" / "db" / "contracts" / "prod_core_schema.json"
INTEGRATED_CONTRACT_PATH = (
    REPO_ROOT / "consent-protocol" / "db" / "contracts" / "uat_integrated_schema.json"
)
MANIFEST_PATH = REPO_ROOT / "consent-protocol" / "db" / "release_migration_manifest.json"
UAT_ONLY_TABLES = {
    "feed_attention_activations",
    "feed_attention_case_state",
    "feed_attention_decision_metrics",
    "feed_attention_digest_deliveries",
    "feed_attention_favourites",
    "feed_attention_preferences",
    "feed_attention_runtime",
    "feed_attention_settings",
    "hushh_tech_launch_authorizations",
    "hushh_tech_account_links",
    "hushh_tech_link_events",
    "hushh_tech_shadow_records",
    "hushh_tech_migration_runs",
    "hushh_tech_migration_events",
}


def _load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _display_path(path: Path) -> str:
    resolved = path.resolve()
    return str(resolved.relative_to(REPO_ROOT)) if resolved.is_relative_to(REPO_ROOT) else str(path)


def build_report(
    prod_contract_path: Path,
    integrated_contract_path: Path,
    *,
    manifest_path: Path = MANIFEST_PATH,
) -> dict:
    prod = _load_json(prod_contract_path)
    integrated = _load_json(integrated_contract_path)
    manifest = _load_json(manifest_path)

    prod_tables = prod.get("required_tables", {})
    integrated_tables = integrated.get("required_tables", {})
    prod_functions = set(prod.get("required_functions", []))
    integrated_functions = set(integrated.get("required_functions", []))

    missing_tables = sorted(name for name in integrated_tables if name not in prod_tables)
    tables_in_prod_not_in_integrated = sorted(
        name for name in prod_tables if name not in integrated_tables
    )
    shared_table_column_gaps = {}
    for table_name, integrated_columns in integrated_tables.items():
        if table_name not in prod_tables:
            continue
        prod_columns = set(prod_tables.get(table_name, []))
        missing_columns = [column for column in integrated_columns if column not in prod_columns]
        if missing_columns:
            shared_table_column_gaps[table_name] = missing_columns

    shared_table_prod_only_columns = {}
    for table_name, prod_columns in prod_tables.items():
        if table_name not in integrated_tables:
            continue
        integrated_column_set = set(integrated_tables.get(table_name, []))
        extra_columns = [column for column in prod_columns if column not in integrated_column_set]
        if extra_columns:
            shared_table_prod_only_columns[table_name] = extra_columns

    missing_functions = sorted(integrated_functions - prod_functions)
    functions_in_prod_not_in_integrated = sorted(prod_functions - integrated_functions)
    base = manifest.get("ordered_migrations") or []
    uat_overlay = (manifest.get("environment_overlays") or {}).get("uat") or []
    base_versions = [int(name.split("_", 1)[0]) for name in base]
    overlay_versions = [int(name.split("_", 1)[0]) for name in uat_overlay]
    base_head = max(base_versions) if base_versions else None
    merged_versions = base_versions + overlay_versions
    uat_head = max(merged_versions) if merged_versions else None
    expected_overlay_tables = sorted(UAT_ONLY_TABLES)
    overlay_is_exact = missing_tables == expected_overlay_tables
    versions_match_lanes = (
        prod.get("expected_migration_version") == base_head
        and integrated.get("expected_migration_version") == uat_head
    )
    at_parity = (
        overlay_is_exact
        and not tables_in_prod_not_in_integrated
        and versions_match_lanes
        and not shared_table_column_gaps
        and not shared_table_prod_only_columns
        and not missing_functions
        and not functions_in_prod_not_in_integrated
    )

    return {
        "status": "ok" if at_parity else "error",
        "policy": "production_base_with_exact_uat_overlay",
        "prod_contract": {
            "path": _display_path(prod_contract_path),
            "expected_migration_version": prod.get("expected_migration_version"),
            "migration_version_policy": prod.get("migration_version_policy"),
        },
        "integrated_reference": {
            "path": _display_path(integrated_contract_path),
            "expected_migration_version": integrated.get("expected_migration_version"),
            "migration_version_policy": integrated.get("migration_version_policy"),
        },
        "parity_gaps": {
            "tables_not_in_prod_contract": missing_tables,
            "tables_not_in_integrated_contract": tables_in_prod_not_in_integrated,
            "expected_uat_only_tables": expected_overlay_tables,
            "overlay_is_exact": overlay_is_exact,
            "versions_match_manifest_lanes": versions_match_lanes,
            "shared_table_missing_columns": shared_table_column_gaps,
            "shared_table_prod_only_columns": shared_table_prod_only_columns,
            "functions_not_in_prod_contract": missing_functions,
            "functions_not_in_integrated_contract": functions_in_prod_not_in_integrated,
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify the production base contract and exact declared UAT overlay."
    )
    parser.add_argument("--json", action="store_true", help="Emit JSON instead of text.")
    parser.add_argument(
        "--prod-contract",
        default=str(PROD_CONTRACT_PATH),
        help="Production contract file.",
    )
    parser.add_argument(
        "--integrated-contract",
        default=str(INTEGRATED_CONTRACT_PATH),
        help="Integrated reference contract file.",
    )
    args = parser.parse_args()

    report = build_report(Path(args.prod_contract), Path(args.integrated_contract))
    exit_code = 0 if report["status"] == "ok" else 1
    if args.json:
        print(json.dumps(report, indent=2))
        return exit_code

    print(
        "Production posture: "
        + ("base and UAT overlay aligned" if exit_code == 0 else "unexpected contract drift")
    )
    print(
        f"Prod contract: v{report['prod_contract']['expected_migration_version']} "
        f"({report['prod_contract']['migration_version_policy']})"
    )
    print(
        f"Integrated reference: v{report['integrated_reference']['expected_migration_version']} "
        f"({report['integrated_reference']['migration_version_policy']})"
    )
    print("")
    print("Tables isolated to the UAT overlay:")
    for table_name in report["parity_gaps"]["tables_not_in_prod_contract"] or ["(none)"]:
        print(f"- {table_name}")
    print("")
    print("Shared tables with integrated-only columns:")
    if report["parity_gaps"]["shared_table_missing_columns"]:
        for table_name, columns in report["parity_gaps"]["shared_table_missing_columns"].items():
            print(f"- {table_name}: {', '.join(columns)}")
    else:
        print("- (none)")
    print("")
    print("Functions absent from prod contract (expected none):")
    for function_name in report["parity_gaps"]["functions_not_in_prod_contract"] or ["(none)"]:
        print(f"- {function_name}")
    print("")
    print("Tables absent from integrated reference (expected none):")
    for table_name in report["parity_gaps"]["tables_not_in_integrated_contract"] or ["(none)"]:
        print(f"- {table_name}")
    print("")
    print("Shared tables with prod-only columns (expected none):")
    if report["parity_gaps"]["shared_table_prod_only_columns"]:
        for table_name, columns in report["parity_gaps"]["shared_table_prod_only_columns"].items():
            print(f"- {table_name}: {', '.join(columns)}")
    else:
        print("- (none)")
    print("")
    print("Functions absent from integrated reference (expected none):")
    for function_name in report["parity_gaps"]["functions_not_in_integrated_contract"] or [
        "(none)"
    ]:
        print(f"- {function_name}")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
