"""Real PostgreSQL (asyncpg) regressions for omnichannel push SQL queries.

Run with ONE_COMMAND_TEST_DATABASE_URL pointing to an isolated test PostgreSQL
service. Guarantees every asyncpg prepared statement in
omnichannel_notification_engine, one_daily_habit_push_service, and
one_inactivity_winback_service executes cleanly against real PostgreSQL
(including explicit ::timestamptz casts on INTERVAL arithmetic).
"""

from __future__ import annotations

import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import asyncpg
import pytest
import pytest_asyncio
from sqlalchemy.engine import make_url

from hushh_mcp.services import (
    omnichannel_notification_engine as engine_svc,
)
from hushh_mcp.services import (
    one_daily_habit_push_service as habit_svc,
)
from hushh_mcp.services import (
    one_inactivity_winback_service as winback_svc,
)

ROOT = Path(__file__).resolve().parents[2]
_MIGRATION_504 = ROOT / "db" / "migrations" / "504_omnichannel_push_preferences_and_telemetry.sql"
_UNCAST_INTERVAL_RE = re.compile(r"\$\d+\s*[+-]\s*INTERVAL\b", re.IGNORECASE)


def test_omnichannel_push_services_cast_all_interval_parameters():
    """Guard against PostgreSQL AmbiguousFunctionError on untyped asyncpg $N +/- INTERVAL."""
    for rel in (
        "hushh_mcp/services/omnichannel_notification_engine.py",
        "hushh_mcp/services/one_daily_habit_push_service.py",
        "hushh_mcp/services/one_inactivity_winback_service.py",
    ):
        text = (ROOT / rel).read_text(encoding="utf-8")
        matches = _UNCAST_INTERVAL_RE.findall(text)
        assert not matches, f"Uncast asyncpg INTERVAL parameter(s) in {rel}: {matches}"


@pytest_asyncio.fixture
async def push_pg_pool(monkeypatch):
    source = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not source:
        pytest.skip("An isolated PostgreSQL database is required for asyncpg proof.")

    parsed = make_url(source)
    admin_url = parsed.set(drivername="postgresql").render_as_string(hide_password=False)
    db_name = f"omnichannel_push_pg_{uuid.uuid4().hex}"
    admin = await asyncpg.connect(admin_url)
    await admin.execute(f'CREATE DATABASE "{db_name}"')
    test_url = parsed.set(drivername="postgresql", database=db_name).render_as_string(
        hide_password=False
    )
    pool = await asyncpg.create_pool(test_url, min_size=1, max_size=4)
    try:
        async with pool.acquire() as conn:
            await conn.execute(
                """
                CREATE EXTENSION IF NOT EXISTS pgcrypto;
                CREATE OR REPLACE FUNCTION public.install_account_deletion_write_guards()
                RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;

                CREATE TABLE actor_profiles (
                    user_id TEXT PRIMARY KEY
                );
                CREATE TABLE account_deletion_tombstones (
                    user_id_hash TEXT PRIMARY KEY
                );
                CREATE TABLE user_push_installations (
                    user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
                    platform TEXT NOT NULL,
                    token TEXT NOT NULL,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                CREATE TABLE user_push_tokens (
                    user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
                    platform TEXT NOT NULL,
                    token TEXT NOT NULL
                );
                CREATE TABLE one_lifecycle_email_preferences (
                    user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
                    time_zone TEXT NOT NULL DEFAULT 'UTC',
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                CREATE TABLE one_workflow_resume_checkpoints (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    owner_user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
                    subagent_key TEXT NOT NULL,
                    workflow_kind TEXT NOT NULL,
                    entity_ref TEXT NOT NULL,
                    resume_path TEXT NOT NULL,
                    started_at TIMESTAMPTZ NOT NULL,
                    expires_at TIMESTAMPTZ NOT NULL,
                    completed_at TIMESTAMPTZ,
                    dismissed_at TIMESTAMPTZ
                );
                CREATE TABLE calendar_event_index (
                    user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
                    event_id TEXT NOT NULL,
                    start_at TIMESTAMPTZ NOT NULL,
                    status TEXT NOT NULL DEFAULT 'confirmed'
                );
                """
            )
            await conn.execute(_MIGRATION_504.read_text(encoding="utf-8"))

        async def _fake_get_pool():
            return pool

        monkeypatch.setattr(engine_svc, "get_pool", _fake_get_pool)
        monkeypatch.setattr(habit_svc, "get_pool", _fake_get_pool)
        monkeypatch.setattr(winback_svc, "get_pool", _fake_get_pool)
        yield pool
    finally:
        await pool.close()
        await admin.execute(
            """
            SELECT pg_terminate_backend(pid)
              FROM pg_stat_activity
             WHERE datname = $1 AND pid <> pg_backend_pid()
            """,
            db_name,
        )
        await admin.execute(f'DROP DATABASE IF EXISTS "{db_name}"')
        await admin.close()


@pytest.mark.asyncio
async def test_presence_heartbeat_and_click_attribution_run_cleanly_on_real_postgres(
    push_pg_pool,
):
    uid = "owner-pg-heartbeat"
    now = datetime(2026, 12, 25, 7, 30, tzinfo=timezone.utc)
    async with push_pg_pool.acquire() as conn:
        await conn.execute("INSERT INTO actor_profiles(user_id) VALUES ($1)", uid)
        await conn.execute(
            """
            INSERT INTO one_push_engagement_ledger (
                user_id, notification_type, subagent_key, tier, platform, dispatched_at
            ) VALUES ($1, 'habit.morning_brief', 'one', 'P2', 'web', $2)
            """,
            uid,
            now - timedelta(hours=2),
        )

    hb = await engine_svc.record_user_presence_heartbeat(
        uid,
        time_zone="Asia/Kolkata",
        touched_subagent="calendar",
        platform="web",
        now=now,
    )
    assert hb["ok"] is True
    assert hb["timeZone"] == "Asia/Kolkata"
    assert hb["currentStreakDays"] == 1
    assert hb["winbackStage"] == "active"

    async with push_pg_pool.acquire() as conn:
        pref = await conn.fetchrow(
            "SELECT time_zone, time_zone_source FROM one_push_notification_preferences WHERE user_id = $1",
            uid,
        )
        assert pref["time_zone"] == "Asia/Kolkata"
        assert pref["time_zone_source"] == "auto_detected"
        returned = await conn.fetchval(
            "SELECT returned_within_24h FROM one_push_engagement_ledger WHERE user_id = $1",
            uid,
        )
        assert returned is True

    click = await engine_svc.record_push_notification_clicked(
        uid,
        notification_type="habit.morning_brief",
        subagent_key="one",
        platform="web",
        now=now + timedelta(minutes=5),
    )
    assert click["ok"] is True

    async with push_pg_pool.acquire() as conn:
        clicked_at = await conn.fetchval(
            "SELECT clicked_at FROM one_push_engagement_ledger WHERE user_id = $1",
            uid,
        )
        assert clicked_at is not None


@pytest.mark.asyncio
async def test_checkpoint_calendar_and_winback_queries_run_cleanly_on_real_postgres(
    push_pg_pool,
    monkeypatch,
):
    uid = "owner-pg-sweeps"
    # 06:00 UTC == 11:30 IST (outside 22-08 quiet hours)
    now = datetime(2026, 12, 25, 6, 0, tzinfo=timezone.utc)
    monkeypatch.setenv("ONE_PROACTIVE_PUSH_ENABLED", "true")
    monkeypatch.delenv("ONE_BACKGROUND_PUSH_DISABLED", raising=False)
    monkeypatch.delenv("HUSHH_DARK_STAGE_REVISION", raising=False)
    monkeypatch.setenv("HUSHH_TRAFFIC_POSTURE", "live")

    async with push_pg_pool.acquire() as conn:
        await conn.execute("INSERT INTO actor_profiles(user_id) VALUES ($1)", uid)
        await conn.execute(
            """
            INSERT INTO user_push_installations(user_id, platform, token, time_zone, updated_at)
            VALUES ($1, 'ios', 'fcm-token-pg-1', 'Asia/Kolkata', $2)
            """,
            uid,
            now - timedelta(days=2),
        )
        await conn.execute(
            """
            INSERT INTO one_push_notification_preferences (
                user_id, messages_and_requests_enabled, agent_activity_enabled,
                daily_brief_enabled, nudges_and_unfinished_work_enabled,
                proactive_opt_in_at, quiet_hours_enabled, quiet_hours_start, quiet_hours_end,
                time_zone, time_zone_source
            ) VALUES (
                $1, TRUE, TRUE, TRUE, TRUE, $2, TRUE, 22, 8, 'Asia/Kolkata', 'user_override'
            )
            """,
            uid,
            now - timedelta(days=2),
        )
        await conn.execute(
            """
            INSERT INTO one_user_engagement_state (
                user_id, first_seen_at, last_active_at, current_streak_days, winback_stage
            ) VALUES ($1, $2, $3, 3, 'active')
            """,
            uid,
            now - timedelta(days=5),
            now - timedelta(hours=26),
        )
        await conn.execute(
            """
            INSERT INTO one_workflow_resume_checkpoints (
                owner_user_id, subagent_key, workflow_kind, entity_ref, resume_path,
                started_at, expires_at
            ) VALUES ($1, 'mail', 'draft_reply', 'thread-1', '/one/mail', $2, $3)
            """,
            uid,
            now - timedelta(minutes=45),
            now + timedelta(hours=12),
        )
        await conn.execute(
            """
            INSERT INTO calendar_event_index(user_id, event_id, start_at, status)
            VALUES ($1, 'evt-15m', $2, 'confirmed')
            """,
            uid,
            now + timedelta(minutes=15),
        )

    async with push_pg_pool.acquire() as conn:
        checkpoint_jobs = await habit_svc._claim_due_workflow_checkpoints(conn, now=now, limit=10)
        calendar_jobs = await habit_svc._claim_upcoming_calendar_meetings(conn, now=now, limit=10)
    assert len(checkpoint_jobs) == 1
    assert checkpoint_jobs[0].subagent_key == "mail"
    assert len(calendar_jobs) == 1
    assert calendar_jobs[0].trigger_key == "calendar.meeting_prep_15m"

    sent_payloads: list[tuple[str, dict[str, Any]]] = []

    def _fake_send_detailed(user_id: str, **kwargs):
        sent_payloads.append((user_id, kwargs))
        return 1, "sent"

    monkeypatch.setattr(habit_svc, "send_user_data_push_detailed", _fake_send_detailed)
    winback_res = await winback_svc.drain_inactivity_winback_pushes(limit=10, now=now)
    assert winback_res.get("winback_sent") == 1
    assert len(sent_payloads) == 1
    assert sent_payloads[0][0] == uid
