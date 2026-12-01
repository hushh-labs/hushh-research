# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Reject unreviewed changes in consumers shared with a retained phone reader."""

from __future__ import annotations

import ast
import hashlib
import json
import re
import tomllib

from qualify_image import run

BASELINE = "c2a56386064f101799669a8d27a8d6af8198edec"
REVIEWED = "25759339d32e2b5b1f8f84c0d922db8abbf9f956"
DARK_HOLD_SCHEMA_PATH = "db/contracts/prod_core_schema.json"
DARK_HOLD_RUNTIME_SETTINGS_PATH = "hushh_mcp/runtime_settings.py"
DARK_HOLD_PYPROJECT_PATH = "pyproject.toml"
DARK_HOLD_UV_LOCK_PATH = "uv.lock"
DARK_HOLD_REMOVABLE_LEAF_PACKAGES = frozenset({"pytesseract"})
_REQ_NAME_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9._-]*)")
_SHA_RE = re.compile(r"[0-9a-f]{40}")
_SETTING_KEY_RE = re.compile(r"[a-z][a-z0-9_]{1,95}")
_SETTING_ENV_RE = re.compile(r"[A-Z][A-Z0-9_]{1,95}")
DARK_HOLD_FORBIDDEN_SETTING_TERMS = (
    "auth",
    "firebase",
    "workos",
    "sso",
    "phone",
    "deletion",
    "erasure",
    "db_",
    "database",
    "signing",
    "vault",
    "kms",
    "passkey",
    "secret",
    "token",
    "password",
    "credential",
)
UNCHANGED = (
    "api/routes/account.py",
    "api/routes/account_phone_recovery.py",
    "api/routes/account_device_revocation.py",
    "api/middlewares/auth_reliability_trace.py",
    "api/utils/firebase_auth.py",
    "api/utils/phone_claim_proof.py",
    "hushh_mcp/services/phone_recovery_state.py",
    "hushh_mcp/services/phone_recovery_continuation.py",
    "hushh_mcp/services/device_action_service.py",
    "hushh_mcp/services/device_action_proof.py",
    "hushh_mcp/services/phone_test_transport.py",
    "db/migrations/431_phone_recovery_actions.sql",
    "db/contracts/prod_core_schema.json",
    "hushh_mcp/services/phone_transfer_service.py",
    "hushh_mcp/services/account_cleanup_runtime.py",
    "hushh_mcp/services/support_email_service.py",
    "hushh_mcp/services/account_deletion_lifecycle_service.py",
    "hushh_mcp/services/account_generation_service.py",
    "hushh_mcp/services/actor_phone_claim.py",
    "api/utils/firebase_admin.py",
    "db/db_client.py",
    "db/connection.py",
    "hushh_mcp/runtime_settings.py",
    "hushh_mcp/config.py",
    "pyproject.toml",
    "uv.lock",
)
REVIEWED_EXCEPTIONS = (
    "hushh_mcp/services/account_firebase_mutations.py",
    "hushh_mcp/services/phone_transfer_authority.py",
)
ERASURE_REPORTING_BASELINE = "0c32dc1cba0e5a0a4d7a3f9c257baf32e2e4b14b"
ERASURE_REPORTING_REVIEWED = "d5f5175957cecbfa1ba0394d5dcf7621cb6385b2"
ERASURE_REPORTING_EXCEPTIONS = (
    "api/routes/account.py",
    "hushh_mcp/services/account_deletion_lifecycle_service.py",
)
CLEANUP_UPGRADE_BASELINE = "84b80bcab6b5b7a4de21a5a992d3c969dacba5b9"
CLEANUP_UPGRADE_REVIEWED = "49dafdc2f1b6e1dcd87e7badd7cf850a6e1494fc"
CLEANUP_UPGRADE_PATHS = (
    "api/routes/account.py",
    "db/contracts/prod_core_schema.json",
    "hushh_mcp/services/account_cleanup_runtime.py",
    "hushh_mcp/services/support_email_service.py",
    "hushh_mcp/services/account_deletion_lifecycle_service.py",
    "uv.lock",
)
SETTLEMENT_MIGRATION = "db/migrations/437_account_legacy_generation_settlement.sql"


def _source(sha: str, path: str) -> bytes:
    return run(["git", "show", f"{sha}:consent-protocol/{path}"])


def _reviewed_change(path: str, previous: bytes, current: bytes) -> bool:
    if path in REVIEWED_EXCEPTIONS:
        before, after = BASELINE, REVIEWED
    elif path in ERASURE_REPORTING_EXCEPTIONS:
        before, after = ERASURE_REPORTING_BASELINE, ERASURE_REPORTING_REVIEWED
    else:
        return False
    return previous == _source(before, path) and current == _source(after, path)


def _reviewed_cleanup_upgrade(fallback: str, primary: str) -> bool:
    """Require the complete reviewed upgrade; partial combinations stay unqualified."""
    for path in CLEANUP_UPGRADE_PATHS:
        previous, current = _source(fallback, path), _source(primary, path)
        if (
            previous == current
            or previous != _source(CLEANUP_UPGRADE_BASELINE, path)
            or current != _source(CLEANUP_UPGRADE_REVIEWED, path)
        ):
            return False
    return True


def _dark_hold_context(
    dark_hold_emergency: dict | None, fallback: str, primary: str
) -> dict | None:
    if dark_hold_emergency is None:
        return None
    if (
        not isinstance(dark_hold_emergency, dict)
        or set(dark_hold_emergency) != {"train", "live_baseline_sha", "emergency_sha"}
        or not isinstance(dark_hold_emergency["train"], str)
        or not dark_hold_emergency["train"].strip()
        or not _SHA_RE.fullmatch(str(dark_hold_emergency["live_baseline_sha"]))
        or not _SHA_RE.fullmatch(str(dark_hold_emergency["emergency_sha"]))
        or dark_hold_emergency["live_baseline_sha"] != fallback
        or dark_hold_emergency["emergency_sha"] != primary
    ):
        raise ValueError("phone_rollback_consumer_change_unqualified")
    return {
        "train": dark_hold_emergency["train"].strip(),
        "live_baseline_sha": fallback,
    }


def _dark_hold_additive_schema(
    previous: bytes, current: bytes, reviewed_main: bytes
) -> bool:
    """Permit strictly additive schema parity with reviewed Main during a dark hold."""
    try:
        prev_doc = json.loads(previous.decode("utf-8"))
        curr_doc = json.loads(current.decode("utf-8"))
        main_doc = json.loads(reviewed_main.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return False
    if not all(isinstance(doc, dict) for doc in (prev_doc, curr_doc, main_doc)):
        return False
    if set(curr_doc) != set(prev_doc):
        return False
    if any(
        doc.get("migration_version_policy") != "exact"
        for doc in (prev_doc, curr_doc, main_doc)
    ):
        return False
    versions = [
        doc.get("expected_migration_version") for doc in (prev_doc, curr_doc, main_doc)
    ]
    if any(type(v) is not int for v in versions) or not (
        versions[0] <= versions[1] <= versions[2]
    ):
        return False
    if "expected_schema_head" in prev_doc:
        heads = [
            doc.get("expected_schema_head") for doc in (prev_doc, curr_doc, main_doc)
        ]
        if (
            any(type(h) is not int for h in heads)
            or not (heads[0] <= heads[1] <= heads[2])
            or heads[1] != versions[1]
        ):
            return False
    prev_tables = prev_doc.get("required_tables")
    curr_tables = curr_doc.get("required_tables")
    main_tables = main_doc.get("required_tables")
    if not all(isinstance(t, dict) for t in (prev_tables, curr_tables, main_tables)):
        return False
    for table, prev_cols in prev_tables.items():
        if (
            table not in curr_tables
            or not isinstance(prev_cols, list)
            or not isinstance(curr_tables[table], list)
        ):
            return False
        if not set(prev_cols).issubset(set(curr_tables[table])):
            return False
    for table, curr_cols in curr_tables.items():
        if (
            table not in main_tables
            or not isinstance(curr_cols, list)
            or not isinstance(main_tables[table], list)
        ):
            return False
        if not set(curr_cols).issubset(set(main_tables[table])):
            return False
    prev_funcs = prev_doc.get("required_functions", [])
    curr_funcs = curr_doc.get("required_functions", [])
    main_funcs = main_doc.get("required_functions", [])
    if not all(isinstance(f, list) for f in (prev_funcs, curr_funcs, main_funcs)):
        return False
    if not set(prev_funcs).issubset(set(curr_funcs)) or not set(curr_funcs).issubset(
        set(main_funcs)
    ):
        return False
    for key in set(prev_doc) - {
        "expected_migration_version",
        "expected_schema_head",
        "migration_version_policy",
        "required_tables",
        "required_functions",
    }:
        if curr_doc.get(key) != prev_doc.get(key):
            return False
    return True


def _extract_runtime_env_map(
    tree: ast.Module, *, allow_non_literal: bool = False
) -> tuple[int, dict[str, str], tuple[tuple[str | None, str], ...], str] | None:
    found: (
        tuple[int, dict[str, str], tuple[tuple[str | None, str], ...], str] | None
    ) = None
    for idx, node in enumerate(tree.body):
        is_target = False
        header = ""
        value_node = None
        if (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "_BACKEND_RUNTIME_ENV_MAP"
        ):
            is_target = True
            header = f"AnnAssign:{ast.dump(node.target)}:{ast.dump(node.annotation)}"
            value_node = node.value
        elif (
            isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
            and node.targets[0].id == "_BACKEND_RUNTIME_ENV_MAP"
        ):
            is_target = True
            header = f"Assign:{ast.dump(node.targets[0])}"
            value_node = node.value
        if not is_target:
            continue
        if found is not None or not isinstance(value_node, ast.Dict):
            return None
        mapping: dict[str, str] = {}
        non_literals: list[tuple[str | None, str]] = []
        for key_node, val_node in zip(value_node.keys, value_node.values, strict=True):
            if key_node is None:
                non_literals.append((None, ast.dump(val_node)))
                continue
            if (
                isinstance(key_node, ast.Constant)
                and isinstance(key_node.value, str)
                and isinstance(val_node, ast.Constant)
                and isinstance(val_node.value, str)
            ):
                if key_node.value in mapping:
                    return None
                mapping[key_node.value] = val_node.value
                continue
            if allow_non_literal:
                non_literals.append((ast.dump(key_node), ast.dump(val_node)))
                continue
            return None
        found = (idx, mapping, tuple(non_literals), header)
    return found


def _dark_hold_additive_runtime_settings(
    previous: bytes, current: bytes, reviewed_main: bytes
) -> list[str] | None:
    """Permit strictly additive, non-auth, Main-reviewed _BACKEND_RUNTIME_ENV_MAP keys."""
    try:
        prev_tree = ast.parse(previous.decode("utf-8"))
        curr_tree = ast.parse(current.decode("utf-8"))
        main_tree = ast.parse(reviewed_main.decode("utf-8"))
    except (UnicodeDecodeError, SyntaxError):
        return None
    prev_extracted = _extract_runtime_env_map(prev_tree, allow_non_literal=True)
    curr_extracted = _extract_runtime_env_map(curr_tree, allow_non_literal=True)
    main_extracted = _extract_runtime_env_map(main_tree, allow_non_literal=True)
    if prev_extracted is None or curr_extracted is None or main_extracted is None:
        return None
    prev_idx, prev_map, prev_non_literals, prev_header = prev_extracted
    curr_idx, curr_map, curr_non_literals, curr_header = curr_extracted
    _, main_map, _, _ = main_extracted
    if (
        prev_idx != curr_idx
        or prev_header != curr_header
        or prev_non_literals != curr_non_literals
        or len(prev_tree.body) != len(curr_tree.body)
    ):
        return None
    for idx, (prev_stmt, curr_stmt) in enumerate(
        zip(prev_tree.body, curr_tree.body, strict=True)
    ):
        if idx == prev_idx:
            continue
        if ast.dump(prev_stmt) != ast.dump(curr_stmt):
            return None
    for key, env_name in prev_map.items():
        if curr_map.get(key) != env_name:
            return None
    added_keys = sorted(set(curr_map) - set(prev_map))
    if not added_keys:
        return None
    for key in added_keys:
        env_name = curr_map[key]
        if not _SETTING_KEY_RE.fullmatch(key) or not _SETTING_ENV_RE.fullmatch(
            env_name
        ):
            return None
        lowered = f"{key.lower()} {env_name.lower()}"
        if any(term in lowered for term in DARK_HOLD_FORBIDDEN_SETTING_TERMS):
            return None
        if main_map.get(key) != env_name:
            return None
    return added_keys


def _normalize_pkg_name(raw: str) -> str:
    match = _REQ_NAME_RE.match(raw.strip())
    if not match:
        return ""
    return re.sub(r"[-_.]+", "-", match.group(1)).lower()


def _dark_hold_subtractive_pyproject(
    previous: bytes, current: bytes, reviewed_main: bytes
) -> list[str] | None:
    """Permit strictly subtractive removal of allowlisted retired leaf packages."""
    try:
        prev_doc = tomllib.loads(previous.decode("utf-8"))
        curr_doc = tomllib.loads(current.decode("utf-8"))
        main_doc = tomllib.loads(reviewed_main.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError):
        return None
    prev_proj = dict(prev_doc.get("project") or {})
    curr_proj = dict(curr_doc.get("project") or {})
    main_proj = dict(main_doc.get("project") or {})
    prev_deps = prev_proj.pop("dependencies", None)
    curr_deps = curr_proj.pop("dependencies", None)
    main_deps = main_proj.pop("dependencies", None)
    if (
        not isinstance(prev_deps, list)
        or not isinstance(curr_deps, list)
        or not isinstance(main_deps, list)
    ):
        return None
    prev_rest = {**prev_doc, "project": prev_proj}
    curr_rest = {**curr_doc, "project": curr_proj}
    if prev_rest != curr_rest:
        return None
    if len(set(prev_deps)) != len(prev_deps) or len(set(curr_deps)) != len(curr_deps):
        return None
    if not set(curr_deps).issubset(set(prev_deps)):
        return None
    removed_specs = sorted(set(prev_deps) - set(curr_deps))
    if not removed_specs:
        return None
    main_names = {
        _normalize_pkg_name(item) for item in main_deps if isinstance(item, str)
    }
    removed_names: list[str] = []
    for spec in removed_specs:
        if not isinstance(spec, str):
            return None
        pkg = _normalize_pkg_name(spec)
        if pkg not in DARK_HOLD_REMOVABLE_LEAF_PACKAGES or pkg in main_names:
            return None
        removed_names.append(pkg)
    return sorted(set(removed_names))


def _strip_removable_refs(
    items: list[dict], removable: frozenset[str]
) -> tuple[list[dict], set[str]] | None:
    kept: list[dict] = []
    removed: set[str] = set()
    for entry in items:
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
            return None
        pkg = _normalize_pkg_name(entry["name"])
        if pkg in removable:
            removed.add(pkg)
        else:
            kept.append(entry)
    return kept, removed


def _dark_hold_subtractive_uv_lock(
    previous: bytes, current: bytes, reviewed_main: bytes
) -> list[str] | None:
    """Permit uv.lock removal of allowlisted retired leaf packages when all kept packages match."""
    try:
        prev_doc = tomllib.loads(previous.decode("utf-8"))
        curr_doc = tomllib.loads(current.decode("utf-8"))
        main_doc = tomllib.loads(reviewed_main.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError):
        return None
    prev_pkgs = prev_doc.get("package")
    curr_pkgs = curr_doc.get("package")
    main_pkgs = main_doc.get("package")
    if (
        not isinstance(prev_pkgs, list)
        or not isinstance(curr_pkgs, list)
        or not isinstance(main_pkgs, list)
    ):
        return None
    if {k: v for k, v in prev_doc.items() if k != "package"} != {
        k: v for k, v in curr_doc.items() if k != "package"
    }:
        return None
    prev_by_key = {
        (p.get("name"), p.get("version")): p for p in prev_pkgs if isinstance(p, dict)
    }
    curr_by_key = {
        (p.get("name"), p.get("version")): p for p in curr_pkgs if isinstance(p, dict)
    }
    main_names = {
        _normalize_pkg_name(str(p.get("name") or ""))
        for p in main_pkgs
        if isinstance(p, dict)
    }
    if len(prev_by_key) != len(prev_pkgs) or len(curr_by_key) != len(curr_pkgs):
        return None
    if not set(curr_by_key).issubset(set(prev_by_key)):
        return None
    removed_keys = set(prev_by_key) - set(curr_by_key)
    if not removed_keys:
        return None
    removed_names: set[str] = set()
    for name, _ver in removed_keys:
        pkg = _normalize_pkg_name(str(name or ""))
        if pkg not in DARK_HOLD_REMOVABLE_LEAF_PACKAGES or pkg in main_names:
            return None
        removed_names.add(pkg)
    for key, curr_pkg in curr_by_key.items():
        prev_pkg = prev_by_key[key]
        if curr_pkg == prev_pkg:
            continue
        if curr_pkg.get("name") not in {
            "consent-protocol",
            "hushh-consent-protocol",
        }:
            return None
        prev_copy = dict(prev_pkg)
        curr_copy = dict(curr_pkg)
        prev_deps = prev_copy.pop("dependencies", [])
        curr_deps = curr_copy.pop("dependencies", [])
        prev_meta = dict(prev_copy.pop("metadata", {}) or {})
        curr_meta = dict(curr_copy.pop("metadata", {}) or {})
        prev_req = prev_meta.pop("requires-dist", [])
        curr_req = curr_meta.pop("requires-dist", [])
        if prev_copy != curr_copy or prev_meta != curr_meta:
            return None
        stripped_deps = _strip_removable_refs(prev_deps, frozenset(removed_names))
        stripped_req = _strip_removable_refs(prev_req, frozenset(removed_names))
        if stripped_deps is None or stripped_req is None:
            return None
        if stripped_deps[0] != curr_deps or stripped_req[0] != curr_req:
            return None
    return sorted(removed_names)


def qualify_consumers(
    fallback: str, primary: str, *, dark_hold_emergency: dict | None = None
) -> dict:
    """Require identical consumers or an ordered, reviewed whole-file change.

    The reporting pair preserves deletion/phone authority and the integer drain
    facade. It does not qualify old migration replay or a frontend rollback.
    No authority-bearing module is excluded from the hash inventory.
    WorkOS non-activation remains an independent, live release requirement.

    The coupled cleanup upgrade preserves phone admission while moving the same
    guarded drain, adding wake/notice support and the dormant 437 capability.
    Its migration must match the reviewed source too; the release manifest seals
    the installed migration independently. This qualifies neither replay of the old
    migration adapter nor automatic production legacy settlement.

    When an active dark-stage hold has already advanced the shared Production
    schema, an isolated manual-emergency hotfix off ``live_baseline_sha`` may
    still keep the proven serving revision as its instant rollback target by
    preserving every auth, deletion, phone-recovery, and DB-client module
    byte-for-byte while matching the already-reviewed additive schema contract
    and/or strictly additive non-auth ``_BACKEND_RUNTIME_ENV_MAP`` keys present
    on ``origin/main``.
    """
    dark_hold = _dark_hold_context(dark_hold_emergency, fallback, primary)
    cleanup_upgrade = _reviewed_cleanup_upgrade(fallback, primary)
    checked = {}
    dark_hold_used = False
    added_runtime_keys: list[str] = []
    for path in (*UNCHANGED, *REVIEWED_EXCEPTIONS):
        previous, current = _source(fallback, path), _source(primary, path)
        if previous != current:
            admitted = (
                cleanup_upgrade and path in CLEANUP_UPGRADE_PATHS
            ) or _reviewed_change(path, previous, current)
            if not admitted and dark_hold is not None:
                if path == DARK_HOLD_SCHEMA_PATH and _dark_hold_additive_schema(
                    previous, current, _source("origin/main", path)
                ):
                    admitted = True
                    dark_hold_used = True
                elif path == DARK_HOLD_RUNTIME_SETTINGS_PATH:
                    added = _dark_hold_additive_runtime_settings(
                        previous, current, _source("origin/main", path)
                    )
                    if added is not None:
                        admitted = True
                        dark_hold_used = True
                        added_runtime_keys = added
                elif path == DARK_HOLD_PYPROJECT_PATH:
                    if (
                        _dark_hold_subtractive_pyproject(
                            previous, current, _source("origin/main", path)
                        )
                        is not None
                    ):
                        admitted = True
                        dark_hold_used = True
                elif path == DARK_HOLD_UV_LOCK_PATH:
                    if (
                        _dark_hold_subtractive_uv_lock(
                            previous, current, _source("origin/main", path)
                        )
                        is not None
                    ):
                        admitted = True
                        dark_hold_used = True
            if not admitted:
                raise ValueError("phone_rollback_consumer_change_unqualified")
        checked[path] = hashlib.sha256(current).hexdigest()
    if cleanup_upgrade:
        migration = _source(primary, SETTLEMENT_MIGRATION)
        if migration != _source(CLEANUP_UPGRADE_REVIEWED, SETTLEMENT_MIGRATION):
            raise ValueError("phone_rollback_consumer_change_unqualified")
    result = {"fallback": fallback, "primary": primary, "source_sha256": checked}
    if dark_hold is not None and dark_hold_used:
        result["dark_hold_continuity"] = {
            **dark_hold,
            "added_runtime_keys": added_runtime_keys,
        }
    return result
