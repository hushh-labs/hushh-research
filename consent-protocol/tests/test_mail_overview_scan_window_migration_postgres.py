"""Migration 485 on real PostgreSQL with the account-deletion custody trigger from migration 418.

A shared-hub owner's Mail look-back lives on their `kai_gmail_connections` row. Migration 485 backfills
21 days for mailboxes that were read before the choice existed. Migration 418 makes the connection row
of an owner whose account deletion is in progress read-only (any other change raises "provider cleanup
retains credential custody"), so a backfill that touched such a row stopped the first UAT release that
met one. These cases run the real trigger and the real migration file.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from unittest.mock import patch

import pytest

from tests.pkm_conformance import postgres_harness

ROOT = Path(__file__).resolve().parents[1]
CUSTODY = (
    "account_provider_cleanup_pending",
    "account_cleanup_refresh_columns",
    "retain_account_cleanup_custody",
)


def _function(source: str, name: str) -> str:
    found = re.search(rf"CREATE OR REPLACE FUNCTION public\.{name}\(.*?\n\$\$;", source, re.S)
    assert found, f"migration 418 no longer defines {name}"
    return found.group(0)


SETUP = """
CREATE TABLE public.account_deletion_tombstones (
  user_id_hash text PRIMARY KEY, account_owner_id text, cleanup_intent_kind text, erasure_phase text,
  provider_cleanup_receipt jsonb NOT NULL DEFAULT '{}'::jsonb,
  provider_cleanup_inventory jsonb NOT NULL DEFAULT '{}'::jsonb, provider_cleanup_id uuid);
CREATE TABLE public.kai_gmail_connections (user_id text PRIMARY KEY, google_sub text);
"""

TRIGGER = """
CREATE TRIGGER retain_account_cleanup_custody BEFORE UPDATE OR DELETE ON public.kai_gmail_connections
  FOR EACH ROW EXECUTE FUNCTION public.retain_account_cleanup_custody();
INSERT INTO public.kai_gmail_connections VALUES
  ('owner_normal', 'g_normal'), ('owner_deleting', 'g_deleting'), ('owner_no_account', NULL);
INSERT INTO public.account_deletion_tombstones
  (user_id_hash, account_owner_id, cleanup_intent_kind, erasure_phase)
  VALUES ('sha256:' || encode(sha256(convert_to('owner_deleting', 'UTF8')), 'hex'),
          'owner_deleting', 'full_account', 'provider_cleanup');
"""


@pytest.fixture(scope=postgres_harness.FIXTURE_SCOPE)
def database_url():
    if not postgres_harness.database_available():
        if os.getenv("REQUIRE_ACCOUNT_DELETION_POSTGRES") == "1":
            pytest.fail("Migration 485 needs a disposable PostgreSQL")
        pytest.skip("local PostgreSQL unavailable")
    server = postgres_harness.TempPostgres(shared=True)
    try:
        with patch.object(postgres_harness, "MIGRATIONS", []):
            server.start()
        yield server.database_url.render_as_string(hide_password=False)
    finally:
        server.stop()


async def _fresh(url: str):
    import asyncpg

    connection = await asyncpg.connect(url)
    await connection.execute(
        "DROP TABLE IF EXISTS public.kai_gmail_connections, public.account_deletion_tombstones CASCADE"
    )
    source = (ROOT / "db/migrations/418_account_provider_cleanup_staging.sql").read_text(
        encoding="utf-8"
    )
    await connection.execute(SETUP)
    for name in CUSTODY:
        await connection.execute(_function(source, name))
    await connection.execute(TRIGGER)
    return connection


async def _windows(connection) -> dict[str, tuple]:
    rows = await connection.fetch(
        "SELECT user_id, overview_scan_window_days, overview_scan_window_account, "
        "overview_scan_window_chosen_at FROM public.kai_gmail_connections ORDER BY user_id"
    )
    return {row["user_id"]: (row[1], row[2], row[3]) for row in rows}


async def test_the_custody_trigger_refuses_a_plain_backfill_of_an_owner_mid_deletion(database_url):
    connection = await _fresh(database_url)
    try:
        await connection.execute(
            "ALTER TABLE public.kai_gmail_connections ADD COLUMN overview_scan_window_days SMALLINT"
        )
        with pytest.raises(Exception, match="provider cleanup retains credential custody"):
            await connection.execute(
                "UPDATE public.kai_gmail_connections SET overview_scan_window_days = 21 "
                "WHERE user_id = 'owner_deleting'"
            )
    finally:
        await connection.close()


async def test_the_migration_backfills_21_days_and_leaves_an_owner_mid_deletion_alone(database_url):
    migration = (ROOT / "db/migrations/485_mail_overview_scan_window.sql").read_text(
        encoding="utf-8"
    )
    connection = await _fresh(database_url)
    try:
        await connection.execute(migration)
        first = await _windows(connection)
        assert first["owner_normal"] == (21, "g_normal", None)
        assert first["owner_deleting"] == (None, None, None)
        assert first["owner_no_account"] == (None, None, None)
        await connection.execute(migration)
        assert await _windows(connection) == first
    finally:
        await connection.close()


async def test_the_migration_still_backfills_where_migration_418_is_not_present(database_url):
    migration = (ROOT / "db/migrations/485_mail_overview_scan_window.sql").read_text(
        encoding="utf-8"
    )
    connection = await _fresh(database_url)
    try:
        await connection.execute(
            "DROP TRIGGER retain_account_cleanup_custody ON public.kai_gmail_connections"
        )
        await connection.execute("DROP FUNCTION public.retain_account_cleanup_custody()")
        await connection.execute("DROP FUNCTION public.account_provider_cleanup_pending(text)")
        await connection.execute(migration)
        windows = await _windows(connection)
        assert windows["owner_normal"] == (21, "g_normal", None)
        assert windows["owner_deleting"] == (21, "g_deleting", None)
    finally:
        await connection.close()
