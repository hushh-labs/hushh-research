# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Fixed-target UAT operator CLI for Feed attention_v1 activation and rollback.

Feed attention_v1 has no public write endpoint by design (see
docs/development/contracts/api-contracts.md "UAT Feed attention preview").
This script lets an authorized hushh-pda-uat operator inspect, enable, enroll
explicit UAT test accounts, deactivate individual accounts, or trigger an
instant one-switch rollback against the verified serving UAT Cloud SQL Postgres
instance (hushh-pda-uat:us-central1:hushh-uat-pg).

All mutating commands default to read-only dry-run previews and require
--apply to commit. No production target is accepted. Credentials stay
process-only via CLOUDSDK_AUTH_ACCESS_TOKEN (or the existing gcloud token
fallback) and are never printed or written to disk.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

OPS_DIR = Path(__file__).resolve().parent
if str(OPS_DIR) not in sys.path:
    sys.path.insert(0, str(OPS_DIR))

import configure_referral_uat as uat_ops  # noqa: E402

FEATURE = "attention_v1"
REQUIRED_TABLES = (
    "feed_attention_runtime",
    "feed_attention_activations",
    "feed_attention_case_state",
    "feed_attention_preferences",
    "feed_attention_settings",
    "feed_attention_favourites",
)
_UID_PATTERN = re.compile(r"^[A-Za-z0-9:_-]{4,128}$")


class FeedAttentionOperatorError(RuntimeError):
    """Safe operator-facing validation or precondition error (never contains credentials)."""


def validate_uid(uid: str) -> str:
    cleaned = (uid or "").strip()
    if not _UID_PATTERN.fullmatch(cleaned):
        raise ValueError("UID must be 4-128 characters matching [A-Za-z0-9:_-]")
    return cleaned


def normalize_uids(uids: list[str] | None) -> list[str]:
    if not uids:
        return []
    seen: set[str] = set()
    normalized: list[str] = []
    for raw in uids:
        uid = validate_uid(raw)
        if uid not in seen:
            seen.add(uid)
            normalized.append(uid)
    return normalized


def _existing_tables(cursor: Any) -> set[str]:
    placeholders = ", ".join(["%s"] * len(REQUIRED_TABLES))
    cursor.execute(
        f"SELECT table_name FROM information_schema.tables "
        f"WHERE table_schema = 'public' AND table_name IN ({placeholders})",
        REQUIRED_TABLES,
    )
    return {row[0] for row in (cursor.fetchall() or [])}


def _read_runtime_state(cursor: Any) -> dict[str, Any]:
    present = _existing_tables(cursor)
    missing = [table for table in REQUIRED_TABLES if table not in present]
    state: dict[str, Any] = {
        "environment": "uat",
        "feature": FEATURE,
        "schema_ready": not missing,
        "missing_tables": missing,
        "enabled": False,
        "revision": 0,
        "updated_at": None,
        "activated_count": 0,
    }
    if "feed_attention_runtime" in present:
        cursor.execute(
            "SELECT enabled, revision, updated_at "
            "FROM feed_attention_runtime WHERE feature = %s",
            (FEATURE,),
        )
        row = cursor.fetchone()
        if row:
            state["enabled"] = bool(row[0])
            state["revision"] = int(row[1])
            state["updated_at"] = (
                row[2].isoformat() if hasattr(row[2], "isoformat") else row[2]
            )
    if "feed_attention_activations" in present:
        cursor.execute("SELECT count(*) FROM feed_attention_activations")
        count_row = cursor.fetchone()
        state["activated_count"] = int(count_row[0]) if count_row else 0
    return state


def _lookup_existing_set(cursor: Any, table: str, uids: list[str]) -> set[str]:
    if not uids:
        return set()
    if table not in {"actor_profiles", "feed_attention_activations"}:
        raise FeedAttentionOperatorError("Unsupported lookup table")
    placeholders = ", ".join(["%s"] * len(uids))
    cursor.execute(
        f"SELECT user_id FROM {table} WHERE user_id IN ({placeholders})",
        tuple(uids),
    )
    return {row[0] for row in (cursor.fetchall() or [])}


def run_status(*, check_uid: str | None = None, db_factory=None) -> dict[str, Any]:
    checked = validate_uid(check_uid) if check_uid else None
    connect = db_factory or uat_ops.uat_database
    try:
        with connect() as connection:
            cursor = connection.cursor()
            cursor.execute("SET TRANSACTION READ ONLY")
            result = _read_runtime_state(cursor)
            if checked is not None:
                profile_exists = bool(
                    _lookup_existing_set(cursor, "actor_profiles", [checked])
                )
                activated = (
                    bool(
                        _lookup_existing_set(
                            cursor, "feed_attention_activations", [checked]
                        )
                    )
                    if "feed_attention_activations" not in result["missing_tables"]
                    else False
                )
                result["checked_uid_profile_exists"] = profile_exists
                result["checked_uid_activated"] = activated
            return result
    except (ValueError, FeedAttentionOperatorError):
        raise
    except Exception as exc:  # noqa: BLE001 -- driver errors may contain credentials
        raise RuntimeError(
            f"UAT feed attention status failed: {type(exc).__name__}"
        ) from None


def run_enable(
    *, uids: list[str] | None = None, apply: bool = False, db_factory=None
) -> dict[str, Any]:
    target_uids = normalize_uids(uids)
    connect = db_factory or uat_ops.uat_database
    try:
        with connect() as connection:
            cursor = connection.cursor()
            if not apply:
                cursor.execute("SET TRANSACTION READ ONLY")
            else:
                cursor.execute("SET LOCAL lock_timeout='5s'")
                cursor.execute("SET LOCAL statement_timeout='30s'")

            before = _read_runtime_state(cursor)
            if not before["schema_ready"]:
                raise FeedAttentionOperatorError(
                    "Required Feed attention tables are missing on UAT: "
                    + ", ".join(before["missing_tables"])
                )

            existing_profiles = _lookup_existing_set(
                cursor, "actor_profiles", target_uids
            )
            missing_profiles = [u for u in target_uids if u not in existing_profiles]
            already_active = _lookup_existing_set(
                cursor, "feed_attention_activations", target_uids
            )
            to_activate = [
                u
                for u in target_uids
                if u in existing_profiles and u not in already_active
            ]

            if not apply:
                return {
                    **before,
                    "action": "enable",
                    "applied": False,
                    "global_switch_would_enable": not before["enabled"],
                    "requested_uids_count": len(target_uids),
                    "uids_to_activate_count": len(to_activate),
                    "uids_already_active_count": len(already_active),
                    "missing_profile_uids_count": len(missing_profiles),
                }

            if missing_profiles:
                raise FeedAttentionOperatorError(
                    f"{len(missing_profiles)} requested UID(s) do not exist in UAT actor_profiles; "
                    "verify the Firebase UID on UAT before applying"
                )

            cursor.execute(
                "INSERT INTO feed_attention_runtime(feature, enabled, revision, updated_at) "
                "VALUES(%s, TRUE, 1, now()) "
                "ON CONFLICT (feature) DO UPDATE "
                "SET enabled = TRUE, "
                "    revision = feed_attention_runtime.revision + 1, "
                "    updated_at = now()",
                (FEATURE,),
            )
            for uid in to_activate:
                cursor.execute(
                    "INSERT INTO feed_attention_activations(user_id) VALUES(%s) "
                    "ON CONFLICT (user_id) DO NOTHING",
                    (uid,),
                )
            connection.commit()

            after = _read_runtime_state(cursor)
            return {
                **after,
                "action": "enable",
                "applied": True,
                "requested_uids_count": len(target_uids),
                "added_uids_count": len(to_activate),
                "uids_already_active_count": len(already_active),
            }
    except (ValueError, FeedAttentionOperatorError):
        raise
    except Exception as exc:  # noqa: BLE001 -- driver errors may contain credentials
        raise RuntimeError(
            f"UAT feed attention enable failed: {type(exc).__name__}"
        ) from None


def run_disable(*, apply: bool = False, db_factory=None) -> dict[str, Any]:
    """One-switch rollback: disables attention_v1 globally while preserving all state."""
    connect = db_factory or uat_ops.uat_database
    try:
        with connect() as connection:
            cursor = connection.cursor()
            if not apply:
                cursor.execute("SET TRANSACTION READ ONLY")
            else:
                cursor.execute("SET LOCAL lock_timeout='5s'")
                cursor.execute("SET LOCAL statement_timeout='30s'")

            before = _read_runtime_state(cursor)
            if "feed_attention_runtime" in before["missing_tables"]:
                raise FeedAttentionOperatorError(
                    "feed_attention_runtime table is missing on UAT"
                )

            if not apply:
                return {
                    **before,
                    "action": "disable",
                    "applied": False,
                    "global_switch_would_disable": before["enabled"],
                }

            cursor.execute(
                "UPDATE feed_attention_runtime "
                "SET enabled = FALSE, revision = revision + 1, updated_at = now() "
                "WHERE feature = %s",
                (FEATURE,),
            )
            connection.commit()

            after = _read_runtime_state(cursor)
            return {
                **after,
                "action": "disable",
                "applied": True,
            }
    except (ValueError, FeedAttentionOperatorError):
        raise
    except Exception as exc:  # noqa: BLE001 -- driver errors may contain credentials
        raise RuntimeError(
            f"UAT feed attention disable failed: {type(exc).__name__}"
        ) from None


def run_deactivate_user(
    *, uids: list[str], apply: bool = False, db_factory=None
) -> dict[str, Any]:
    """Return specific account(s) to legacy Feed without deleting preferences or cases."""
    target_uids = normalize_uids(uids)
    if not target_uids:
        raise ValueError("deactivate-user requires at least one --uid")
    connect = db_factory or uat_ops.uat_database
    try:
        with connect() as connection:
            cursor = connection.cursor()
            if not apply:
                cursor.execute("SET TRANSACTION READ ONLY")
            else:
                cursor.execute("SET LOCAL lock_timeout='5s'")
                cursor.execute("SET LOCAL statement_timeout='30s'")

            before = _read_runtime_state(cursor)
            if "feed_attention_activations" in before["missing_tables"]:
                raise FeedAttentionOperatorError(
                    "feed_attention_activations table is missing on UAT"
                )

            currently_active = _lookup_existing_set(
                cursor, "feed_attention_activations", target_uids
            )
            if not apply:
                return {
                    **before,
                    "action": "deactivate-user",
                    "applied": False,
                    "requested_uids_count": len(target_uids),
                    "uids_to_deactivate_count": len(currently_active),
                }

            removed = 0
            for uid in target_uids:
                if uid in currently_active:
                    cursor.execute(
                        "DELETE FROM feed_attention_activations WHERE user_id = %s",
                        (uid,),
                    )
                    removed += 1
            connection.commit()

            after = _read_runtime_state(cursor)
            return {
                **after,
                "action": "deactivate-user",
                "applied": True,
                "requested_uids_count": len(target_uids),
                "removed_uids_count": removed,
            }
    except (ValueError, FeedAttentionOperatorError):
        raise
    except Exception as exc:  # noqa: BLE001 -- driver errors may contain credentials
        raise RuntimeError(
            f"UAT feed attention deactivate-user failed: {type(exc).__name__}"
        ) from None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action",
        choices=("status", "enable", "disable", "deactivate-user"),
        help="Read-only status check, activation, global rollback, or per-user deactivation.",
    )
    parser.add_argument(
        "--uid",
        action="append",
        dest="uids",
        default=[],
        help="UAT Firebase UID to activate or deactivate (repeatable).",
    )
    parser.add_argument(
        "--check-uid",
        dest="check_uid",
        default=None,
        help="Optional Firebase UID to check during status (read-only).",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Commit changes to UAT Postgres (default is read-only dry-run).",
    )
    return parser


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.action == "status":
        if args.apply or args.uids:
            parser.error("status does not accept --apply or --uid")
        result = run_status(check_uid=args.check_uid)
    elif args.check_uid:
        parser.error("--check-uid is only valid with status")
    elif args.action == "enable":
        result = run_enable(uids=args.uids, apply=args.apply)
    elif args.action == "disable":
        if args.uids:
            parser.error("disable is a global kill switch and does not accept --uid")
        result = run_disable(apply=args.apply)
    else:
        if not args.uids:
            parser.error("deactivate-user requires at least one --uid")
        result = run_deactivate_user(uids=args.uids, apply=args.apply)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
