#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Read-only 26.12.13 schema checks. Never use the projection for replay or cutover."""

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
PUSH = TAIL[-1]
EXPANSION = (
    "505_connection_request_budgets.sql",
    "506_one_owner_preference_budget.sql",
    "507_information_subscriptions.sql",
    "508_mixed_writer_erasure_hooks.sql",
)
DESKTOP = "509_desktop_push.sql"
TAIL.extend((*EXPANSION, DESKTOP))
# 26.12.9 prepared 495-503 while dark and never served public traffic. Keeping its
# record avoids re-stamping rows by hand. Checksums still pin the exact SQL.
PRIOR_DARK_SHA = "b137804cbe0e682d97392237aa84706e16042e1c"
# 26.12.10 prepared 504 the same way. 26.12.12 has the identical SQL and does not re-apply it.
PRIOR_PUSH_SHA = "41dc3d8a223ae3f1caf65098923f5c39922f91ff"
# 26.12.13 prepared 505-508 together while dark. A later release with identical SQL does not re-apply them.
PRIOR_EXPANSION_SHA = "e653a9cca60be7d814222fd38fcfea2d74ca1b17"
PUSH_TABLES = (
    "one_push_notification_preferences",
    "one_user_engagement_state",
    "one_proactive_push_outbox",
    "one_push_engagement_ledger",
)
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
        or c["expected_migration_version"] != 509
        or c["expected_schema_head"] != 509
        or base[-len(TAIL) :] != TAIL
        or any(iam.count(name) != 1 for name in EXPANSION[:2])
        or iam.count(EXPANSION[3]) != 1
        or c["required_functions"].count("erase_mixed_writer_owner_rows") != 1
        or m["groups"]["pkm"].count(EXPANSION[2]) != 1
        or not {"bucket", "user_id", "window_start", "used"}.issubset(
            c["required_tables"].get("connection_request_budgets", ())
        )
        or not {"one_write_minute", "one_write_count"}.issubset(
            c["required_tables"].get("vault_keys", ())
        )
        or not {
            "owner_user_id",
            "subscriber_id",
            "consent_token",
            "subscription_id",
            "status",
        }.issubset(c["required_tables"].get("information_subscriptions", ()))
        or not {"token", "slot", "message", "expires_at"}.issubset(
            c["required_tables"].get("desktop_push_inbox", ())
        )
        or "time_zone" not in c["required_tables"].get("user_push_installations", ())
        or any("user_id" not in c["required_tables"].get(t, ()) for t in PUSH_TABLES)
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
        raise ValueError("unexpected canonical 509 release contract")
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
    if len(rows) != len(expected) or {tuple(row) for row in rows} != expected:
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


async def verify_push_expansion(conn: asyncpg.Connection) -> None:
    """Check live effects that a matching 504 ledger entry cannot establish."""
    compatible = await conn.fetchval(
        """
        SELECT EXISTS (
            SELECT FROM pg_attribute
            WHERE attrelid = 'public.user_push_installations'::regclass
              AND attname = 'time_zone' AND atttypid = 'text'::regtype
              AND NOT attisdropped AND NOT attnotnull AND NOT atthasdef
              AND attgenerated = '' AND attidentity = ''
        ) AND EXISTS (
            SELECT FROM pg_trigger
            WHERE tgrelid = 'public.one_push_notification_preferences'::regclass
              AND tgname = 'one_push_notification_preference_fence'
              AND tgfoid = 'public.fence_one_push_notification_preference()'::regprocedure
              AND tgenabled = 'O' AND tgtype = 25 AND tgqual IS NULL
              AND tgattr = ''::int2vector AND NOT tgisinternal
        ) AND NOT EXISTS (
            SELECT FROM unnest($1::text[]) AS expected(name)
            WHERE NOT EXISTS (
                SELECT FROM pg_class c
                JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'user_id'
                JOIN pg_constraint fk ON fk.conrelid = c.oid AND fk.conkey = ARRAY[a.attnum]
                JOIN pg_attribute owner_col ON owner_col.attrelid = fk.confrelid
                  AND owner_col.attname = 'user_id' AND fk.confkey = ARRAY[owner_col.attnum]
                WHERE c.relnamespace = 'public'::regnamespace AND c.relname = expected.name
                  AND c.relkind = 'r' AND c.relrowsecurity AND a.attnotnull
                  AND NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = c.oid)
                  AND fk.contype = 'f' AND fk.convalidated AND fk.confdeltype = 'c'
                  AND fk.confrelid = 'public.actor_profiles'::regclass
            )
        )
    """,
        PUSH_TABLES,
    )
    if compatible is not True:
        raise ValueError("incompatible 504 push expansion")


async def verify_desktop_push(conn: asyncpg.Connection) -> None:
    """Check that the 509 inbox is private and is emptied with its installation."""
    compatible = await conn.fetchval("""
        SELECT EXISTS (
            SELECT FROM pg_class c WHERE c.oid = to_regclass('public.desktop_push_inbox')
              AND c.relkind = 'r' AND c.relrowsecurity
              AND NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = c.oid)
        ) AND EXISTS (
            SELECT FROM pg_constraint
            WHERE conrelid = 'public.user_push_installations'::regclass
              AND conname = 'user_push_installations_platform_check'
              AND contype = 'c' AND convalidated
              AND pg_get_constraintdef(oid) LIKE '%''desktop''%'
        ) AND EXISTS (
            SELECT FROM pg_trigger
            WHERE tgrelid = 'public.user_push_installations'::regclass
              AND tgname = 'push_desktop_inbox_cleared'
              AND tgfoid = to_regprocedure('public.clear_desktop_push_inbox()')
              AND tgenabled = 'O' AND tgtype = 9 AND NOT tgisinternal
        )
    """)
    if compatible is not True:
        raise ValueError("incompatible 509 desktop push")


async def verify_preparation(
    conn: asyncpg.Connection, db: Path, target_sha: str
) -> None:
    """Require thirteen rows. Only the historical 495–503, 504 and 505–508 groups may carry forward."""
    if not re.fullmatch(r"[0-9a-f]{40}", target_sha):
        raise ValueError("missing preparation source")
    expected = {
        (
            name.split("_", 1)[0],
            name,
            hashlib.sha256((db / "migrations" / name).read_bytes()).hexdigest(),
            "applied",
            True,
        )
        for name in TAIL
        if name != STRICT
    }
    rows = await conn.fetch(
        """
        SELECT migration_id, filename, checksum_sha256, status, applied_at IS NOT NULL, deploy_sha
        FROM public.schema_migrations
        WHERE migration_id = ANY($1::text[]) OR filename ~ '^(491|49[5-9]|50[0-9])_'
    """,
        ["491", *(str(n) for n in range(495, 510))],
    )
    sources = {tuple(row)[1]: tuple(row)[5] for row in rows}
    push_source = sources.pop(PUSH, None)
    desktop_source = sources.pop(DESKTOP, None)
    expansion_sources = {sources.pop(name, None) for name in EXPANSION}
    if (
        len(rows) != len(expected)
        or {tuple(row)[:5] for row in rows} != expected
        or desktop_source != target_sha
        or expansion_sources not in ({target_sha}, {PRIOR_EXPANSION_SHA})
        or push_source not in (target_sha, PRIOR_PUSH_SHA)
        or set(sources.values()) not in ({target_sha}, {PRIOR_DARK_SHA})
    ):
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


async def verify_owner_expansion(conn: asyncpg.Connection) -> None:
    """Fail closed on missing mixed-writer cleanup, unsafe counters or unguarded grants."""
    await conn.execute("SET LOCAL row_security = off")
    compatible = await conn.fetchval("""
        SELECT (SELECT count(*) = 2 FROM pg_attribute
                WHERE attrelid = 'public.vault_keys'::regclass
                  AND (attname, atttypid) IN (('one_write_minute', 'int8'::regtype),
                                              ('one_write_count', 'int4'::regtype))
                  AND NOT attisdropped AND NOT attnotnull AND NOT atthasdef
                  AND attgenerated = '' AND attidentity = '')
          AND EXISTS (
              SELECT FROM pg_class c WHERE c.oid='public.information_subscriptions'::regclass
                AND c.relkind='r' AND c.relrowsecurity
                AND NOT EXISTS (SELECT FROM pg_policy WHERE polrelid=c.oid)
          )
          AND NOT EXISTS (SELECT FROM public.information_subscriptions)
          AND NOT EXISTS (
              SELECT FROM public.connection_request_budgets b
              JOIN public.account_deletion_tombstones t
                ON t.user_id_hash='sha256:'||encode(sha256(convert_to(b.user_id,'UTF8')),'hex')
              WHERE t.cleanup_intent_kind='full_account' AND t.erasure_phase='erased'
          )
          AND (SELECT count(*)=2 FROM pg_trigger
               WHERE tgrelid='public.information_subscriptions'::regclass
                 AND tgenabled='O' AND NOT tgisinternal AND tgqual IS NULL
                 AND tgfoid='public.reject_deleted_account_identity_write()'::regprocedure
                 AND tgargs=convert_to('subscriber_id','UTF8') || decode('00','hex')
                 AND ((tgname='trg_reject_deleted_subscriber_insert'
                       AND tgtype=7 AND tgattr=''::int2vector)
                   OR (tgname='trg_reject_deleted_subscriber_reference_update'
                       AND tgtype=19 AND tgattr::text=(
                          SELECT attnum::text FROM pg_attribute
                          WHERE attrelid=tgrelid AND attname='subscriber_id'
                            AND NOT attisdropped))))
    """)
    if compatible is not True:
        raise ValueError("incompatible 505-507 owner expansion")
    from db.mixed_writer_erasure_adoption import QUALIFIED_ERASURE

    if await conn.fetchval(QUALIFIED_ERASURE) is not True:
        raise ValueError("missing or incompatible mixed-writer erasure")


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
            await verify_push_expansion(conn)
            await verify_owner_expansion(conn)
            await verify_desktop_push(conn)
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
