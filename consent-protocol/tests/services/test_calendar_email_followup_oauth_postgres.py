"""Successful B/C Mail OAuth and opt-in on a disposable PostgreSQL server."""

from __future__ import annotations

import base64
import re
import secrets
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

import asyncpg
import pytest
from fastapi import Response
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError

from api.routes.one import calendar_email_followups as routes
from db.db_client import DatabaseClient
from db.migration_authority import build_manifest_entries
from hushh_mcp.services import calendar_email_followup_account as account
from hushh_mcp.services import calendar_email_followup_store_read as followup_read
from hushh_mcp.services import owner_placement_guard
from hushh_mcp.services.calendar_email_followup_crypto import FollowupCipher
from hushh_mcp.services.calendar_email_followup_store import (
    CalendarEmailFollowupStore,
    FollowupStateError,
)
from hushh_mcp.services.google_connection_service import GoogleConnectionService
from tests.feed_fixture_support import add_feed_presentation_relations, apply_fixture_migrations
from tests.google_oauth_postgres_support import OWNER, install_calendar_schema
from tests.google_oauth_test_support import configure_gmail_oauth
from tests.services.test_external_connector_lifecycle_postgres import (
    connector_postgres_url,  # noqa: F401
)

MIGRATIONS = Path(__file__).resolve().parents[2] / "db" / "migrations"
REDIRECT = "https://api.uat.hushh.ai/one/profile/google/oauth/return"
CALENDAR_SCOPES = (
    "https://www.googleapis.com/auth/calendar.events.readonly "
    "https://www.googleapis.com/auth/calendar.freebusy "
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly"
)
MAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly"


@pytest.fixture
def followup_pg(connector_postgres_url, monkeypatch):  # noqa: F811 - imported pytest fixture
    # The parent fixture attests a disposable server. Give each test its own
    # database because the SQL grant fence resolves public schema objects.
    database = "calendar_followup_" + uuid4().hex
    admin = create_engine(connector_postgres_url, isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.exec_driver_sql(f'CREATE DATABASE "{database}"')
    engine = create_engine(
        connector_postgres_url.set(database=database), connect_args={"options": "-ctimezone=UTC"}
    )
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS pgcrypto")
        install_calendar_schema(connection, OWNER)
        connection.exec_driver_sql(
            "ALTER TABLE kai_gmail_connections ADD COLUMN google_sub TEXT, ADD COLUMN scope_csv TEXT"
        )
        connection.exec_driver_sql("""CREATE TABLE system_push_outbox (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        source_kind TEXT NOT NULL CHECK (source_kind IN
          ('share','location_request','circle_member','connection_request')),
        source_id UUID NOT NULL, source_revision TEXT NOT NULL DEFAULT '',
        recipient_user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
          ('pending','leased','sent','suppressed','failed')),
        attempts SMALLINT NOT NULL DEFAULT 0, due_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        expires_at TIMESTAMPTZ NOT NULL DEFAULT now()+interval '1 day',
        lease_id UUID, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE(source_kind,source_id,source_revision,recipient_user_id))""")
        connection.exec_driver_sql("""CREATE TABLE feed_events (
        id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL,
        source_domain TEXT NOT NULL CHECK (source_domain IN
          ('consent','location','kai','kyc','connected_systems','connections','pwm')),
        event_type TEXT NOT NULL, actor_label TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        source_row_id TEXT, read_at TIMESTAMPTZ, dismissed_at TIMESTAMPTZ,
        dismissal_token UUID, created_at TIMESTAMPTZ NOT NULL DEFAULT now())""")
        connection.exec_driver_sql("""CREATE TABLE conversations (
        id UUID PRIMARY KEY, participant_a_user_id TEXT, participant_b_user_id TEXT)""")
        connection.exec_driver_sql("""CREATE TABLE messages (
        id UUID PRIMARY KEY, conversation_id UUID, sender_user_id TEXT,
        deleted_for_recipient_at TIMESTAMPTZ, deleted_for_everyone_at TIMESTAMPTZ)""")
        connection.exec_driver_sql("""CREATE UNIQUE INDEX feed_events_source_idempotency
        ON feed_events(user_id,source_domain,event_type,source_row_id)
        WHERE source_row_id IS NOT NULL""")
        add_feed_presentation_relations(connection)
        for name in (
            "442_calendar_mail_read_grant.sql",
            "443_calendar_email_followups.sql",
            "444_calendar_email_followup_delivery.sql",
            "445_calendar_email_followup_relevance.sql",
            "454_calendar_email_followup_temporal.sql",
            "498_calendar_followup_same_subject_mail.sql",
        ):
            sql = (MIGRATIONS / name).read_text().replace("BEGIN;", "").replace("COMMIT;", "")
            sql = sql.replace("SELECT install_account_deletion_write_guards();", "")
            connection.exec_driver_sql(sql)
    # Which list a request belongs to depends on the date. Freeze the read clock
    # so fixtures with fixed deadlines never change meaning as real time passes;
    # a test that needs another day passes `now=` explicitly.
    monkeypatch.setattr(followup_read, "_utcnow", lambda: datetime(2026, 11, 1, 6, 0, tzinfo=UTC))
    monkeypatch.setenv("CALENDAR_EMAIL_FOLLOWUPS", "true")
    monkeypatch.setenv("CALENDAR_EMAIL_FOLLOWUP_DRAIN_ENABLED", "true")
    monkeypatch.setattr(owner_placement_guard, "admit_hub_content", AsyncMock())
    monkeypatch.setenv(
        "GOOGLE_OAUTH_TOKEN_KEY", base64.urlsafe_b64encode(secrets.token_bytes(32)).decode()
    )
    service = GoogleConnectionService(db=DatabaseClient(engine=engine))
    monkeypatch.setattr(service, "_signing_key", lambda: b"synthetic-signing-key" * 2)
    monkeypatch.setattr(service, "is_configured", lambda: True)
    monkeypatch.setattr(service, "_client_id", lambda: "synthetic-client")
    monkeypatch.setattr(service, "_client_secret", lambda: "synthetic-secret")
    monkeypatch.setattr(service, "_redirect_uri", lambda value: value or REDIRECT)
    monkeypatch.setattr(service, "_userinfo", AsyncMock())
    monkeypatch.setattr(service, "_post_form", AsyncMock())
    cipher = FollowupCipher(base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())
    store = CalendarEmailFollowupStore(db=SimpleNamespace(engine=engine), cipher=cipher)
    monkeypatch.setattr(routes, "get_google_connection_service", lambda: service)
    monkeypatch.setattr(routes, "CalendarEmailFollowupStore", lambda: store)
    monkeypatch.setattr(account, "get_google_connection_service", lambda: service)
    try:
        yield service, store, engine
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.exec_driver_sql(f'DROP DATABASE "{database}" WITH (FORCE)')
        admin.dispose()


async def _add_calendar(service: GoogleConnectionService, subject: str, email: str) -> str:
    service._userinfo.return_value = {"sub": subject, "email": email}
    service._post_form.return_value = {
        "access_token": "synthetic-calendar-access-" + subject,
        "refresh_token": "synthetic-calendar-refresh-" + subject,
        "scope": CALENDAR_SCOPES,
        "expires_in": 3600,
    }
    started = await service.start_native(
        user_id=OWNER, service="calendar", access_level="read", calendar_additional=True
    )
    finished = await service.complete_native(
        user_id=OWNER,
        service="calendar",
        access_level="read",
        server_auth_code="synthetic-calendar-code",
        state=started["state"],
    )
    return finished["completed_account_id"]


async def _connect_mail(service: GoogleConnectionService, account_id: str, subject: str):
    service._userinfo.return_value = {"sub": subject, "email": subject + "@example.test"}
    service._post_form.return_value = {
        "access_token": "synthetic-mail-access-" + subject,
        "refresh_token": "synthetic-mail-refresh-" + subject,
        "scope": CALENDAR_SCOPES + " " + MAIL_SCOPE,
        "expires_in": 3600,
    }
    started = await routes.start_selected_mail(
        routes.MailConnectStart(user_id=OWNER, account_id=account_id, redirect_uri=REDIRECT),
        firebase_uid=OWNER,
    )
    state = parse_qs(urlparse(started["authorize_url"]).query)["state"][0]
    return await routes.complete_selected_mail(
        routes.MailConnectComplete(
            user_id=OWNER,
            account_id=account_id,
            code="synthetic-mail-code",
            state=state,
            redirect_uri=REDIRECT,
        ),
        firebase_uid=OWNER,
    )


def test_followup_migrations_roll_back_without_live_state(followup_pg):
    _, _, engine = followup_pg
    with engine.begin() as connection:
        for name in (
            "498_calendar_followup_same_subject_mail.rollback.sql",
            "454_calendar_email_followup_temporal.rollback.sql",
            "445_calendar_email_followup_relevance.rollback.sql",
            "444_calendar_email_followup_delivery.rollback.sql",
            "443_calendar_email_followups.rollback.sql",
            "442_calendar_mail_read_grant.rollback.sql",
        ):
            sql = (MIGRATIONS / "rollback" / name).read_text()
            connection.exec_driver_sql(sql.replace("BEGIN;", "").replace("COMMIT;", ""))
        assert (
            connection.execute(
                text("SELECT to_regclass('calendar_email_followup_monitors')")
            ).scalar()
            is None
        )
        assert (
            connection.execute(
                text("""SELECT 1 FROM information_schema.columns
            WHERE table_name='google_calendar_additional_accounts'
              AND column_name='gmail_read_enabled'""")
            ).scalar()
            is None
        )


@pytest.mark.asyncio
async def test_account_b_c_connect_opt_in_switch_refresh_and_revoke(followup_pg):
    service, store, engine = followup_pg
    b = await _add_calendar(service, "synthetic-b", "b@example.test")
    c = await _add_calendar(service, "synthetic-c", "c@example.test")
    assert b != c and b != "default" and c != "default"
    with engine.begin() as connection:
        assert (
            connection.execute(
                text("SELECT count(*) FROM kai_gmail_connections WHERE user_id=:owner"),
                {"owner": OWNER},
            ).scalar_one()
            == 0
        )
    assert not await account.selected_mail_status(user_id=OWNER, account_id=b)
    assert not await account.selected_mail_status(user_id=OWNER, account_id=c)

    assert (await _connect_mail(service, b, "synthetic-b"))["completed_account_id"] == b
    assert await account.selected_mail_status(user_id=OWNER, account_id=b)
    assert not await account.selected_mail_status(user_id=OWNER, account_id=c)
    assert (await _connect_mail(service, c, "synthetic-c"))["completed_account_id"] == c
    assert await account.selected_mail_status(user_id=OWNER, account_id=c)
    assert (await account.open_selected_mail_grant(user_id=OWNER, account_id=b)).account_id == b

    historical = datetime(2026, 10, 1, tzinfo=UTC)
    for selected in (b, c):
        result = await routes.preferences(
            routes.PreferenceChange(
                user_id=OWNER,
                account_id=selected,
                enabled=True,
                historical_start_at=historical,
                time_zone="Asia/Kolkata",
            ),
            response=Response(),
            firebase_uid=OWNER,
        )
        assert result["monitoring_enabled"] is True
    b_monitor = await store.monitor(user_id=OWNER, account_id=b)
    c_monitor = await store.monitor(user_id=OWNER, account_id=c)
    assert b_monitor and c_monitor
    # A dropdown switch performs reads only; both separate opt-ins survive.
    assert (
        await routes.status(routes._Selection(user_id=OWNER, account_id=c), firebase_uid=OWNER)
    )["monitoring_enabled"]
    assert (
        await routes.status(routes._Selection(user_id=OWNER, account_id=b), firebase_uid=OWNER)
    )["monitoring_enabled"]

    before = await account.open_selected_mail_grant(user_id=OWNER, account_id=b)
    with engine.begin() as connection:
        connection.execute(
            text("""UPDATE google_calendar_additional_accounts SET
        access_token_expires_at=NOW()-interval '1 minute' WHERE user_id=:owner AND account_id=:account"""),
            {"owner": OWNER, "account": b},
        )
    service._post_form.return_value = {
        "access_token": "synthetic-refreshed-access",
        "expires_in": 3600,
        "scope": CALENDAR_SCOPES + " " + MAIL_SCOPE,
    }
    await service.access_token(user_id=OWNER, service="gmail", access_level="read", account_id=b)
    await before.require_current()
    assert (await store.monitor(user_id=OWNER, account_id=b)).generation == b_monitor.generation

    await service.disconnect_service(user_id=OWNER, service="gmail", account_id=b)
    assert not await account.selected_mail_status(user_id=OWNER, account_id=b)
    assert await store.monitor(user_id=OWNER, account_id=b) is None
    assert (await store.monitor(user_id=OWNER, account_id=c)).generation == c_monitor.generation
    with pytest.raises(account.SelectedMailAccessError, match="mail_grant_changed"):
        await before.require_current()
    # An opt-in request that captured B's former grant before disconnect
    # cannot recreate an enabled monitor after the revoke transaction commits.
    with pytest.raises(FollowupStateError, match="monitor_changed"):
        await store.configure(
            user_id=OWNER,
            account_id=b,
            enabled=True,
            grant_epoch_digest=before.epoch_digest,
            provider_subject_sha256=before.provider_subject_sha256,
            mail_generation=before.mail_generation,
            calendar_connected_at=before.calendar_connected_at,
            calendar_grant_revision=before.calendar_grant_revision,
            historical_start_at=historical,
            time_zone="Asia/Kolkata",
            notifications_enabled=False,
        )
    assert await store.monitor(user_id=OWNER, account_id=b) is None

    c_grant = await account.open_selected_mail_grant(user_id=OWNER, account_id=c)
    with engine.begin() as connection:
        connection.execute(
            text("""UPDATE google_calendar_additional_accounts SET
        provider_subject='synthetic-replacement' WHERE user_id=:owner AND account_id=:account"""),
            {"owner": OWNER, "account": c},
        )
    with pytest.raises(account.SelectedMailAccessError, match="mail_grant_changed"):
        await c_grant.require_current()
    assert not await account.selected_mail_status(user_id=OWNER, account_id=c)
    # Withdrawal is account scoped even after a changed provider identity.
    disabled = await routes.preferences(
        routes.PreferenceChange(user_id=OWNER, account_id=c, enabled=False),
        response=Response(),
        firebase_uid=OWNER,
    )
    assert disabled["monitoring_enabled"] is False
    assert await store.monitor(user_id=OWNER, account_id=c) is None


# --- One Google consent: Calendar, Meet files, Drive details and Gmail --------

_CALENDAR = (
    "https://www.googleapis.com/auth/calendar.events "
    "https://www.googleapis.com/auth/calendar.freebusy "
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly"
)
_MEET = (
    "https://www.googleapis.com/auth/meetings.space.readonly "
    "https://www.googleapis.com/auth/drive.meet.readonly "
    "https://www.googleapis.com/auth/drive.metadata.readonly"
)
_GMAIL_READ = "https://www.googleapis.com/auth/gmail.readonly"
_GMAIL_SEND = "https://www.googleapis.com/auth/gmail.send"
_FULL = f"openid email profile {_CALENDAR} {_MEET} {_GMAIL_READ} {_GMAIL_SEND}"
_NO_MAIL = f"openid email profile {_CALENDAR} {_MEET}"


@pytest.fixture
def one_consent_pg(followup_pg, monkeypatch):
    """The follow-up fixture with the true Mail connection table, not a stand-in."""
    service, _, engine = followup_pg
    legacy = (MIGRATIONS.parent / "legacy" / "init_legacy_schema.sql").read_text()
    table = re.search(
        r"CREATE TABLE IF NOT EXISTS kai_gmail_connections \(.*?\n\);", legacy, re.S
    ).group(0)
    table = re.sub(r"\s+REFERENCES vault_keys\(user_id\) ON DELETE CASCADE", "", table)
    with engine.begin() as connection:
        connection.exec_driver_sql("DROP TABLE kai_gmail_connections CASCADE")
        connection.exec_driver_sql(table)
        for name in (
            "172_gmail_combined_send_permission.sql",
            "283_gmail_send_grant_generation.sql",
            "442_calendar_mail_read_grant.sql",
        ):
            sql = (MIGRATIONS / name).read_text().replace("BEGIN;", "").replace("COMMIT;", "")
            connection.exec_driver_sql(
                sql.replace("SELECT install_account_deletion_write_guards();", "")
            )
    configure_gmail_oauth(monkeypatch)
    monkeypatch.setenv("GMAIL_OAUTH_CLIENT_ID", "synthetic-client")
    monkeypatch.setenv(
        "GMAIL_OAUTH_TOKEN_KEY", base64.urlsafe_b64encode(secrets.token_bytes(32)).decode()
    )
    from hushh_mcp.services.gmail_receipts_service import GmailReceiptsService

    gmail = GmailReceiptsService()
    gmail._db = DatabaseClient(engine=engine)
    monkeypatch.setattr(
        "hushh_mcp.services.gmail_receipts_service.get_gmail_receipts_service", lambda: gmail
    )
    monkeypatch.setattr(account, "get_gmail_receipts_service", lambda: gmail)
    return service, engine


async def _consent(service, *, subject, granted, additional, account_id=None):
    service._userinfo.return_value = {"sub": subject, "email": subject + "@example.test"}
    service._post_form.return_value = {
        "access_token": "synthetic-access-" + subject,
        "refresh_token": "synthetic-refresh-" + subject,
        "scope": granted,
        "expires_in": 3600,
    }
    started = await service.start(
        user_id=OWNER,
        service="calendar",
        access_level="manage",
        redirect_uri=REDIRECT,
        login_hint=None,
        calendar_additional=additional,
        calendar_account_id=account_id,
        include_meeting_files=True,
        include_mail_access=True,
    )
    query = parse_qs(urlparse(started["authorize_url"]).query)
    done = await service.complete(
        user_id=OWNER, code="synthetic-code", state=query["state"][0], redirect_uri=REDIRECT
    )
    return query, done


def _row(engine, sql, **params):
    with engine.begin() as connection:
        return connection.execute(text(sql), params).mappings().first()


@pytest.mark.asyncio
async def test_first_and_added_accounts_request_the_same_scopes_straight_to_google(one_consent_pg):
    service, _ = one_consent_pg
    first, _ = await _consent(service, subject="synthetic-a", granted=_FULL, additional=False)
    added, _ = await _consent(service, subject="synthetic-b", granted=_FULL, additional=True)
    assert set(first["scope"][0].split()) == set(added["scope"][0].split())
    assert {_GMAIL_READ, _GMAIL_SEND} <= set(first["scope"][0].split())
    # Google's own chooser and consent, PKCE and a signed single-use state; no Hussh step.
    for query in (first, added):
        assert query["prompt"] == ["consent select_account"]
        assert query["code_challenge_method"] == ["S256"] and query["state"][0]


@pytest.mark.asyncio
@pytest.mark.parametrize("granted, mail_on", [(_FULL, True), (_NO_MAIL, False)])
async def test_added_account_records_the_mail_google_actually_returned(
    one_consent_pg, granted, mail_on
):
    service, engine = one_consent_pg
    _, done = await _consent(service, subject="synthetic-b", granted=granted, additional=True)
    account_id = done["completed_account_id"]
    row = _row(
        engine,
        "SELECT status, gmail_read_enabled, gmail_read_generation, scope_csv "
        "FROM google_calendar_additional_accounts WHERE user_id=:o AND account_id=:a",
        o=OWNER,
        a=account_id,
    )
    # Declined Gmail still leaves a working Calendar account.
    assert row["status"] == "connected" and row["gmail_read_enabled"] is mail_on
    assert done["mail_access"] == ("granted" if mail_on else "declined")
    assert await account.selected_mail_status(user_id=OWNER, account_id=account_id) is mail_on
    assert (_GMAIL_READ in row["scope_csv"].split()) is mail_on
    # Permission is not monitoring: no monitor exists until the owner turns one on.
    assert _row(engine, "SELECT count(*) AS n FROM calendar_email_followup_monitors")["n"] == 0


@pytest.mark.asyncio
async def test_reconnecting_a_lapsed_added_account_still_records_mail_past_the_fence_trigger(
    one_consent_pg,
):
    service, engine = one_consent_pg
    _, first = await _consent(service, subject="synthetic-b", granted=_NO_MAIL, additional=True)
    account_id = first["completed_account_id"]
    with engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE google_calendar_additional_accounts SET status='needs_reauth' "
                "WHERE user_id=:o AND account_id=:a"
            ),
            {"o": OWNER, "a": account_id},
        )
    _, again = await _consent(
        service, subject="synthetic-b", granted=_FULL, additional=True, account_id=account_id
    )
    assert again["completed_account_id"] == account_id and again["mail_access"] == "granted"
    assert await account.selected_mail_status(user_id=OWNER, account_id=account_id)
    count = _row(
        engine,
        "SELECT count(*) AS n FROM google_calendar_additional_accounts WHERE user_id=:o",
        o=OWNER,
    )["n"]
    assert count == 1


@pytest.mark.asyncio
async def test_primary_account_mail_is_recorded_without_any_background_work(one_consent_pg):
    service, engine = one_consent_pg
    _, done = await _consent(service, subject="synthetic-a", granted=_FULL, additional=False)
    assert done["mail_access"] == "granted"
    row = _row(engine, "SELECT * FROM kai_gmail_connections WHERE user_id=:o", o=OWNER)
    assert row["status"] == "connected" and row["revoked"] is False
    assert row["google_sub"] == "synthetic-a" and row["send_enabled"] is True
    assert {_GMAIL_READ, _GMAIL_SEND} <= set(row["scope_csv"].split())
    # A grant, not a scan: no receipt sync, bootstrap, mailbox watch or history cursor.
    assert row["auto_sync_enabled"] is False and row["bootstrap_state"] == "idle"
    assert row["watch_status"] == "not_configured" and row["history_id"] is None
    assert row["last_sync_status"] == "idle" and row["last_sync_at"] is None
    assert await account.selected_mail_status(user_id=OWNER, account_id="default")
    assert _row(engine, "SELECT count(*) AS n FROM calendar_email_followup_monitors")["n"] == 0


@pytest.mark.asyncio
async def test_additional_calendar_can_use_only_matching_primary_mail(one_consent_pg, monkeypatch):
    from hushh_mcp.services.gmail_receipts_service import _CLEAR_PRIMARY_FOLLOWUPS

    service, engine = one_consent_pg
    _, first = await _consent(service, subject="synthetic-b", granted=_NO_MAIL, additional=True)
    _, second = await _consent(service, subject="synthetic-c", granted=_FULL, additional=True)
    selected = first["completed_account_id"]
    dedicated = second["completed_account_id"]
    gmail = account.get_gmail_receipts_service()
    monkeypatch.setattr(gmail, "get_read_access_token", AsyncMock(return_value="synthetic-read"))
    with engine.begin() as conn:
        conn.execute(
            text("""INSERT INTO kai_gmail_connections
                (user_id, google_sub, scope_csv, status, auto_sync_enabled)
                VALUES (:owner, 'synthetic-b', :scope, 'connected', FALSE)"""),
            {"owner": OWNER, "scope": _GMAIL_READ},
        )

    for account_id in (selected, dedicated):
        result = await routes.preferences(
            routes.PreferenceChange(
                user_id=OWNER,
                account_id=account_id,
                enabled=True,
                historical_start_at=datetime(2026, 10, 1, tzinfo=UTC),
                time_zone="Asia/Kolkata",
            ),
            response=Response(),
            firebase_uid=OWNER,
        )
        assert result["monitoring_enabled"] is True

    with engine.begin() as conn:
        params = {"user_id": OWNER, "account_id": selected}
        current = text("""SELECT calendar_email_followup_grant_current(m)
            FROM calendar_email_followup_monitors m
            WHERE user_id=:user_id AND account_id=:account_id""")
        assert conn.execute(current, params).scalar_one()
        for change in (
            "UPDATE kai_gmail_connections SET revoked=TRUE",
            "UPDATE kai_gmail_connections SET followup_read_generation=gen_random_uuid()",
            "UPDATE kai_gmail_connections SET google_sub='someone-else'",
            "UPDATE kai_gmail_connections SET scope_csv='openid'",
            """UPDATE google_calendar_additional_accounts SET gmail_read_enabled=TRUE,
               gmail_read_generation=gen_random_uuid(), scope_csv=scope_csv || ' ' || :scope
               WHERE account_id=:account_id""",
        ):
            step = conn.begin_nested()
            conn.execute(text(change), {**params, "scope": _GMAIL_READ})
            assert not conn.execute(current, params).scalar_one()
            step.rollback()
        conn.execute(text("UPDATE kai_gmail_connections SET revoked=TRUE"))
        conn.execute(text(_CLEAR_PRIMARY_FOLLOWUPS), params)
        assert conn.execute(current, params).first() is None
        assert conn.execute(current, {**params, "account_id": dedicated}).scalar_one()


@pytest.mark.asyncio
async def test_primary_consent_never_replaces_another_accounts_mailbox(one_consent_pg):
    service, engine = one_consent_pg
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO kai_gmail_connections(user_id, google_sub, scope_csv, status, "
                "auto_sync_enabled) VALUES (:o, 'synthetic-other', :s, 'connected', TRUE)"
            ),
            {"o": OWNER, "s": _GMAIL_READ},
        )
    _, done = await _consent(service, subject="synthetic-a", granted=_FULL, additional=False)
    # Calendar connected; the other mailbox and its sync setting are untouched.
    assert done["connected"] is True and done["mail_access"] == "unavailable"
    row = _row(engine, "SELECT * FROM kai_gmail_connections WHERE user_id=:o", o=OWNER)
    assert row["google_sub"] == "synthetic-other" and row["auto_sync_enabled"] is True
    assert row["scope_csv"] == _GMAIL_READ and row["refresh_token_ciphertext"] is None


@pytest.mark.asyncio
async def test_existing_same_account_mail_keeps_its_sync_settings_when_send_is_added(
    one_consent_pg,
):
    service, engine = one_consent_pg
    with engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO kai_gmail_connections(user_id, google_sub, scope_csv, status, "
                "auto_sync_enabled, bootstrap_state, history_id, receipt_total) "
                "VALUES (:o, 'synthetic-a', :s, 'connected', TRUE, 'completed', 'h-42', 7)"
            ),
            {"o": OWNER, "s": _GMAIL_READ},
        )
    _, done = await _consent(service, subject="synthetic-a", granted=_FULL, additional=False)
    assert done["mail_access"] == "granted"
    row = _row(engine, "SELECT * FROM kai_gmail_connections WHERE user_id=:o", o=OWNER)
    assert {_GMAIL_READ, _GMAIL_SEND} <= set(row["scope_csv"].split()) and row["send_enabled"]
    # The owner's existing Mail choices survive an added permission.
    assert row["auto_sync_enabled"] is True and row["bootstrap_state"] == "completed"
    assert row["history_id"] == "h-42" and row["receipt_total"] == 7


@pytest.mark.asyncio
async def test_mail_consent_is_per_account_across_a_b_and_c(one_consent_pg):
    from hushh_mcp.services.google_calendar_account_status import MAX_CALENDAR_ACCOUNTS
    from hushh_mcp.services.google_connection_contract import GoogleConnectionError

    service, engine = one_consent_pg
    await _consent(service, subject="synthetic-a", granted=_FULL, additional=False)
    _, b = await _consent(service, subject="synthetic-b", granted=_NO_MAIL, additional=True)
    _, c = await _consent(service, subject="synthetic-c", granted=_FULL, additional=True)
    # One account's Gmail choice never decides another's.
    assert await account.selected_mail_status(user_id=OWNER, account_id="default")
    assert not await account.selected_mail_status(
        user_id=OWNER, account_id=b["completed_account_id"]
    )
    assert await account.selected_mail_status(user_id=OWNER, account_id=c["completed_account_id"])
    assert _row(engine, "SELECT count(*) AS n FROM calendar_email_followup_monitors")["n"] == 0

    with pytest.raises(GoogleConnectionError) as refused:
        await _consent(service, subject="synthetic-d", granted=_FULL, additional=True)
    assert refused.value.status_code == 409
    assert refused.value.reason_code == "account_cap_exceeded"
    additional_count = _row(
        engine,
        "SELECT count(*) AS n FROM google_calendar_additional_accounts WHERE user_id=:o",
        o=OWNER,
    )["n"]
    assert 1 + additional_count == MAX_CALENDAR_ACCOUNTS == 3


def _prepare_pwm_replay(engine):
    # Complete the historical migration's unrelated neighbours in this private DB.
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE pwm_claim_invitations (id UUID PRIMARY KEY)")
        connection.exec_driver_sql("""CREATE FUNCTION install_account_deletion_write_guards()
          RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$""")


def test_pwm_replay_preserves_populated_calendar_feed_and_projection(followup_pg):
    _, _, engine = followup_pg
    _prepare_pwm_replay(engine)
    entry = build_manifest_entries(MIGRATIONS, ("341_pwm_research_lifecycle.sql",))[0]
    with engine.begin() as connection:
        connection.execute(
            text("""INSERT INTO feed_events
              (user_id,source_domain,event_type,metadata,source_row_id,read_at,
               dismissed_at,dismissal_token)
              SELECT :owner,domain,'synthetic_compatibility',jsonb_build_object('fixture',true),
                'compat-'||domain,'2026-11-01T00:00:00Z'::timestamptz,
                '2026-11-02T00:00:00Z'::timestamptz,gen_random_uuid()
              FROM unnest(ARRAY['consent','location','kai','kyc','connected_systems',
                'connections','pwm','calendar_email_followup']) AS domain"""),
            {"owner": OWNER},
        )
        before = connection.exec_driver_sql(
            "SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM feed_events f"
        ).scalar_one()
    assert len(before) == 8
    # The published migration reproduces the actual UAT release failure.
    with pytest.raises(IntegrityError, match="feed_events_source_domain_check"):
        with engine.begin() as connection:
            connection.exec_driver_sql(entry.sql)

    for _ in range(2):
        apply_fixture_migrations(engine, (entry.filename,))
        apply_fixture_migrations(engine, ("444_calendar_email_followup_delivery.sql",))
        assert (
            _row(engine, "SELECT jsonb_agg(to_jsonb(f) ORDER BY id) AS rows FROM feed_events f")[
                "rows"
            ]
            == before
        )
    with pytest.raises(IntegrityError, match="feed_events_source_domain_check"):
        with engine.begin() as connection:
            connection.execute(
                text("""INSERT INTO feed_events(user_id,source_domain,event_type)
                  VALUES (:owner,'unreviewed_domain','synthetic')"""),
                {"owner": OWNER},
            )
    # The adapter retains the remainder of 341, including its actual PWM trigger.
    with engine.begin() as connection:
        connection.execute(
            text("""INSERT INTO pwm_research_preferences(user_id,generation)
              VALUES (:owner,'00000000-0000-4000-8000-000000000001');
              INSERT INTO pwm_completion_events(user_id,draft_id,generation,outcome)
              VALUES (:owner,'00000000-0000-4000-8000-000000000002',
                '00000000-0000-4000-8000-000000000001','ready')"""),
            {"owner": OWNER},
        )
    assert (
        _row(engine, "SELECT count(*) AS n FROM feed_events WHERE event_type='pwm_research'")["n"]
        == 1
    )


@pytest.mark.parametrize("drift", ["unvalidated", "weaker", "other_relation", "missing"])
def test_pwm_replay_refuses_unqualified_calendar_domain_successors(followup_pg, drift):
    _, _, engine = followup_pg
    _prepare_pwm_replay(engine)
    domains = "('consent','location','kai','kyc','connected_systems','connections','pwm','calendar_email_followup')"
    with engine.begin() as connection:
        connection.execute(
            text("""INSERT INTO feed_events(user_id,source_domain,event_type)
              VALUES (:owner,'calendar_email_followup','synthetic_compatibility')"""),
            {"owner": OWNER},
        )
        connection.exec_driver_sql(
            "ALTER TABLE feed_events DROP CONSTRAINT feed_events_source_domain_check"
        )
        if drift == "other_relation":
            connection.exec_driver_sql(
                "CREATE TABLE feed_domain_decoy(source_domain TEXT CONSTRAINT "
                f"feed_events_source_domain_check CHECK (source_domain IN {domains}))"
            )
        elif drift != "missing":
            predicate = f"source_domain IN {domains}"
            if drift == "weaker":
                predicate += " OR source_domain='unreviewed_domain'"
            suffix = " NOT VALID" if drift == "unvalidated" else ""
            connection.exec_driver_sql(
                "ALTER TABLE feed_events ADD CONSTRAINT feed_events_source_domain_check "
                f"CHECK ({predicate}){suffix}"
            )
    with pytest.raises(asyncpg.CheckViolationError, match="Calendar Feed domain successor changed"):
        apply_fixture_migrations(engine, ("341_pwm_research_lifecycle.sql",))
    assert _row(engine, "SELECT count(*) AS n FROM feed_events")["n"] == 1


def test_pwm_replay_keeps_the_original_pre_calendar_upgrade(followup_pg):
    _, _, engine = followup_pg
    _prepare_pwm_replay(engine)
    with engine.begin() as connection:
        connection.exec_driver_sql("""DROP FUNCTION calendar_email_followup_grant_current(
          calendar_email_followup_monitors);
          ALTER TABLE feed_events DROP CONSTRAINT feed_events_source_domain_check;
          ALTER TABLE feed_events ADD CONSTRAINT feed_events_source_domain_check CHECK (
            source_domain IN ('consent','location','kai','kyc','connected_systems','connections'))""")
    for _ in range(2):
        apply_fixture_migrations(engine, ("341_pwm_research_lifecycle.sql",))
    with engine.begin() as connection:
        connection.execute(
            text("""INSERT INTO feed_events(user_id,source_domain,event_type)
              VALUES (:owner,'pwm','synthetic_compatibility')"""),
            {"owner": OWNER},
        )
    with pytest.raises(IntegrityError, match="feed_events_source_domain_check"):
        with engine.begin() as connection:
            connection.execute(
                text("""INSERT INTO feed_events(user_id,source_domain,event_type)
                  VALUES (:owner,'calendar_email_followup','synthetic')"""),
                {"owner": OWNER},
            )
