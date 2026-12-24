#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Read-only 26.12.9 schema checks. Never use the projection for replay or cutover."""

from __future__ import annotations

import argparse
import asyncio
import copy
import hashlib
import json
import os
import re
from pathlib import Path
from typing import Any

import asyncpg

STRICT = "497_gmail_request_monitor_grant.sql"
TAIL = [
    "495_gmail_mailbox_portrait.sql",
    "496_calendar_booking_short_links.sql",
    STRICT,
    "498_calendar_followup_same_subject_mail.sql",
    "500_one_signup_campaign_attributions.sql",
    "501_one_signup_campaign_attributions_erasure_safe.sql",
    "502_consent_history_cleared_at.sql",
    "503_gmail_request_monitor_expand.sql",
    "504_omnichannel_push_preferences_and_telemetry.sql",
]
FUNCTIONS = ("reset_gmail_request_monitor", "invalidate_gmail_request_monitor")


def dark_view(
    manifest: dict[str, Any], prod: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Project the pinned canonical inputs, preserving the full inventory and rollbacks."""
    m, c = copy.deepcopy(manifest), copy.deepcopy(prod)
    base = m["ordered_migrations"]
    overlay = m["environment_overlays"]["uat"]
    iam = m["groups"]["iam"]
    if (
        c["contract_name"] != "prod_core_schema"
        or c["migration_version_policy"] != "exact"
        or c["expected_migration_version"] != 504
        or c["expected_schema_head"] != 504
        or base[-len(TAIL) :] != TAIL
        or hashlib.sha256("\n".join(base[: -len(TAIL)]).encode()).hexdigest()
        != "0ce8ce22cad5a7e0766340f992a780cabf160ae16426a6629530b996809915a6"
        or "consent_history_cleared_at" not in c["required_tables"]["actor_profiles"]
        or not {"monitor_mail_generation", "monitor_subject_sha256"}.issubset(
            c["required_tables"]["gmail_personal_information_request_preferences"]
        )
        or "monitor_retired"
        not in c["required_tables"]["gmail_personal_information_requests"]
        or overlay[-2:] != ["491_feed_attention.sql", "499_feed_attention_settings.sql"]
        or len(set(base + overlay)) != len(base + overlay)
        or iam.count(STRICT) != 1
        or any(c["required_functions"].count(name) != 1 for name in FUNCTIONS)
        or any(
            m["rollback_migrations"].get(name) != f"rollback/{name[:-4]}.rollback.sql"
            for name in TAIL
        )
    ):
        raise ValueError("unexpected canonical 504 release contract")
    base.remove(STRICT)
    iam.remove(STRICT)
    overlay.insert(-1, STRICT)
    for name in FUNCTIONS:
        c["required_functions"].remove(name)
    return m, c


async def preflight_496(
    conn: asyncpg.Connection, *, require_installed: bool = False
) -> None:
    """Check every link, including expired ones. Never return identifiers or resolve collisions."""
    await conn.execute("SET LOCAL row_security = off")
    counts = await conn.fetchrow("""
        WITH dup AS (
            SELECT count(*) AS n, count(DISTINCT user_id) AS owners
            FROM public.calendar_booking_records
            WHERE kind = 'link'
            GROUP BY record_id HAVING count(*) > 1
        )
        SELECT count(*) AS duplicate_codes,
               count(*) FILTER (WHERE owners > 1) AS cross_owner_codes,
               coalesce(sum(n - 1), 0) AS excess_rows FROM dup
    """)
    if counts is None or counts["duplicate_codes"] != 0:
        raise ValueError(
            f"496 duplicate booking codes: {dict(counts) if counts else 'no result'}"
        )
    # IF NOT EXISTS accepts unrelated namesakes, partial builds and wrong predicates.
    index = await conn.fetchrow("""
        SELECT i.indisvalid AND i.indisready AND i.indislive AND i.indisunique
               AND i.indrelid = 'public.calendar_booking_records'::regclass
               AND i.indnkeyatts = 1 AND i.indnatts = 1 AND i.indexprs IS NULL
               AND am.amname = 'btree' AND op.opcdefault
               AND i.indcollation[0] = a.attcollation
               AND pg_get_expr(i.indpred, i.indrelid) = '(kind = ''link''::text)' AS valid
        FROM pg_class c LEFT JOIN pg_index i ON i.indexrelid = c.oid
        LEFT JOIN pg_am am ON am.oid = c.relam
        LEFT JOIN pg_opclass op ON op.oid = i.indclass[0]
        LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                                 AND a.attname = 'record_id'
        WHERE c.oid = to_regclass('public.calendar_booking_link_code')
    """)
    if (index is None and require_installed) or (
        index is not None and index["valid"] is not True
    ):
        raise ValueError("496 booking index missing or incompatible")


async def verify_expansion(conn: asyncpg.Connection) -> None:
    """Reject partial, strict or incompatible schemas even when the migration head matches."""
    rows = await conn.fetch("""
        SELECT c.relname, a.attname, a.atttypid::regtype::text, a.attnotnull,
               pg_get_expr(d.adbin, d.adrelid)
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
        LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        WHERE c.relnamespace = 'public'::regnamespace AND NOT a.attisdropped
          AND a.attgenerated = '' AND a.attidentity = ''
          AND c.relname IN ('gmail_personal_information_request_preferences',
                            'gmail_personal_information_requests')
          AND a.attname IN ('monitor_mail_generation','monitor_subject_sha256','monitor_retired')
    """)
    prefs = "gmail_personal_information_request_preferences"
    expected = {
        (prefs, "monitor_mail_generation", "uuid", False, None),
        (prefs, "monitor_subject_sha256", "text", False, None),
        (
            "gmail_personal_information_requests",
            "monitor_retired",
            "boolean",
            True,
            "false",
        ),
    }
    if {tuple(row) for row in rows} != expected:
        raise ValueError("incompatible 503 Gmail column definitions")
    clean = await conn.fetchval("""
        SELECT NOT EXISTS (SELECT FROM pg_constraint
            WHERE conrelid = 'public.gmail_personal_information_request_preferences'::regclass
              AND conname = 'gmail_request_monitor_grant_required')
          AND NOT EXISTS (SELECT FROM pg_trigger
            WHERE tgrelid = 'public.kai_gmail_connections'::regclass
              AND tgname = 'gmail_request_monitor_grant')
          AND to_regprocedure('public.reset_gmail_request_monitor(text)') IS NULL
          AND to_regprocedure('public.invalidate_gmail_request_monitor()') IS NULL
    """)
    if clean is not True:
        raise ValueError("strict 497 authority present on mixed-writer schema")


async def verify_preparation(
    conn: asyncpg.Connection, db: Path, target_sha: str
) -> None:
    """Require the separate preparer's seven applied entries, including 501 erasure repair and 502 history clear."""
    if not re.fullmatch(r"[0-9a-f]{40}", target_sha):
        raise ValueError("missing preparation source")
    expected = {
        (
            name.split("_", 1)[0],
            name,
            hashlib.sha256((db / "migrations" / name).read_bytes()).hexdigest(),
            "applied",
            True,
            target_sha,
        )
        for name in TAIL
        if name != STRICT
    }
    rows = await conn.fetch(
        """
        SELECT migration_id, filename, checksum_sha256, status, applied_at IS NOT NULL, deploy_sha
        FROM public.schema_migrations
        WHERE migration_id = ANY($1::text[]) OR filename ~ '^(491|49[5-9]|50[0-4])_'
    """,
        ["491", *(str(n) for n in range(495, 505))],
    )
    if {tuple(row) for row in rows} != expected:
        raise ValueError("missing or incompatible dark preparation ledger")
    # The table's columns are unchanged between unsafe 500 and repaired 501.
    check = await conn.fetchval("""
        SELECT pg_get_expr(conbin, conrelid) FROM pg_constraint
        WHERE conrelid = 'public.one_signup_campaign_attributions'::regclass
          AND conname = 'one_signup_campaign_attributions_has_signal'
          AND contype = 'c' AND convalidated
    """)
    signals = (
        "utm_source",
        "utm_medium",
        "utm_campaign",
        "utm_content",
        "utm_term",
        "referrer_host",
    )
    if check != "(" + " OR ".join(f"({field} IS NOT NULL)" for field in signals) + ")":
        raise ValueError("501 erasure protection absent")


async def observe(output: Path, target_sha: str) -> None:
    if os.environ.get("TRAFFIC_POSTURE") != "stage_dark":
        raise ValueError("dark observation only")
    db = Path("consent-protocol/db")
    manifest = "release_migration_manifest.json"
    contract = "prod_core_schema.json"
    view, schema = dark_view(
        json.loads((db / manifest).read_bytes()),
        json.loads((db / "contracts" / contract).read_bytes()),
    )
    conn = await asyncpg.connect(
        host=os.environ["PGHOST"],
        port=int(os.environ["PGPORT"]),
        database=os.environ["PGDATABASE"],
        user=os.environ["PGUSER"],
        password=os.environ["PGPASSWORD"],
        timeout=10,
    )
    try:
        async with conn.transaction(isolation="repeatable_read", readonly=True):
            await conn.execute(
                "SET LOCAL lock_timeout = '1s'; SET LOCAL statement_timeout = '30s'"
            )
            await verify_preparation(conn, db, target_sha)
            await preflight_496(conn, require_installed=True)
            await verify_expansion(conn)
    finally:
        await conn.close()
    output.mkdir(mode=0o700)
    for name, payload in ((manifest, view), (contract, schema)):
        (output / name).write_text(
            json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--target-sha", required=True)
    args = parser.parse_args()
    asyncio.run(observe(args.output_dir, args.target_sha))
