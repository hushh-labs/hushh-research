"""Real PostgreSQL schema qualification for One Lifecycle Reminder sweeps.

Replays the real canonical migrations for ``actor_profiles`` (which deliberately
carries NO ``display_name`` column), ``actor_identity_cache``, Location tables,
Drive share/live-query tables, PKM answer requests, Advisor review requests,
Calendar holds, and migration ``479`` onto a disposable PostgreSQL database, then
executes every sweep, pre-send live check, and anti-spam guard against live
PostgreSQL so any column/schema mismatch fails CI immediately.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest
from sqlalchemy.engine import make_url

from db.migration_authority import MigrationMode, apply_manifest_entries, build_manifest_entries
from hushh_mcp.services import one_lifecycle_reminder_service as svc
from hushh_mcp.services.one_workflow_checkpoints_service import ALLOWED_LIFECYCLE_SUBAGENTS

pytestmark = pytest.mark.db

MIGRATIONS = Path(__file__).resolve().parents[2] / "db" / "migrations"

_REAL_MIGRATION_FILES = [
    "015_vault_multi_wrapper.sql",
    "020_ria_iam_foundation.sql",
    "037_actor_identity_cache.sql",
    "061_one_location_agent.sql",
    "126_one_location_nearby_presence.sql",
    "134_one_location_named_circles.sql",
    "136_one_location_circle_member_invites.sql",
    "190_one_location_place_ratings.sql",
    "219_location_presence_rating_visit.sql",
    "232_drive_document_sharing.sql",
    "242_drive_live_query_requests.sql",
    "300_pkm_answer_requests.sql",
    "365_one_product_activity_observations.sql",
    "366_one_product_activity_correlation.sql",
    "447_finance_advisor_handshake.sql",
    "450_one_attempt_email_outbox.sql",
    "473_calendar_holds.sql",
    "479_one_lifecycle_reminder_emails.sql",
    "484_strict_optin_email_preferences.sql",
]


async def _exercise_real_postgres_sweeps(
    admin_dsn: str,
    caplog: pytest.LogCaptureFixture,
) -> None:
    db_name = f"lifecycle_reminders_test_{uuid4().hex}"
    admin = await asyncpg.connect(admin_dsn)
    try:
        await admin.execute(f'CREATE DATABASE "{db_name}"')
    finally:
        await admin.close()

    parsed = make_url(admin_dsn).set(drivername="postgresql", database=db_name)
    test_dsn = parsed.render_as_string(hide_password=False)

    conn = await asyncpg.connect(test_dsn)
    try:
        await conn.execute(
            """
            DO $$ DECLARE role_name TEXT; BEGIN
              FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
                  EXECUTE format('CREATE ROLE %I NOLOGIN', role_name);
                END IF;
              END LOOP;
            END $$;
            CREATE TABLE IF NOT EXISTS public.connections (id UUID PRIMARY KEY, status TEXT);
            CREATE TABLE IF NOT EXISTS public.direct_message_blocks (id UUID PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS public.account_deletion_tombstones (
              user_id_hash TEXT,
              cleanup_intent_kind TEXT
            );
            CREATE OR REPLACE FUNCTION public.install_account_deletion_write_guards()
              RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN END $$;
            """
        )

        # Replay all 18 real production migrations verbatim
        await apply_manifest_entries(
            conn,
            build_manifest_entries(MIGRATIONS, _REAL_MIGRATION_FILES),
            mode=MigrationMode.REPLAY,
        )

        # Also create exact-column wallet_card_requests and connection_scope_proposals
        # projections (their full migrations require direct-message triggers/tables).
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS public.connection_scope_proposals (
              id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
              connection_request_id UUID NOT NULL,
              scope_handle TEXT NOT NULL,
              capability_key TEXT NOT NULL,
              direction TEXT NOT NULL CHECK (direction IN ('requested', 'offered')),
              owner_user_id TEXT NOT NULL,
              receiver_user_id TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'pending',
              created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
              expires_at TIMESTAMPTZ NOT NULL,
              resolved_at TIMESTAMPTZ
            );
            CREATE TABLE IF NOT EXISTS public.wallet_card_requests (
              id UUID PRIMARY KEY,
              requester_user_id TEXT NOT NULL REFERENCES public.actor_profiles(user_id) ON DELETE CASCADE,
              target_user_id TEXT NOT NULL REFERENCES public.actor_profiles(user_id) ON DELETE CASCADE,
              client_request_id UUID NOT NULL,
              status TEXT NOT NULL DEFAULT 'pending',
              created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
              expires_at TIMESTAMPTZ NOT NULL,
              resolved_at TIMESTAMPTZ
            );
            """
        )

        now = datetime.now(timezone.utc)
        old_ts = now - timedelta(minutes=25)
        future_exp = now + timedelta(days=3)
        now_ms = int(time.time() * 1000)

        owner_id = f"acct_{uuid4().hex}"
        requester_id = f"acct_{uuid4().hex}"

        for uid in (owner_id, requester_id):
            await conn.execute(
                """
                INSERT INTO public.vault_keys(
                  user_id, vault_key_hash, primary_method,
                  recovery_encrypted_vault_key, recovery_salt, recovery_iv,
                  created_at, updated_at
                ) VALUES ($1, $2, 'passkey', 'enc', 'salt', 'iv', $3, $3)
                """,
                uid,
                f"hash_{uid}",
                now_ms,
            )
            await conn.execute("INSERT INTO public.actor_profiles(user_id) VALUES ($1)", uid)

        # Confirm actor_profiles really has NO display_name column (regression guard!)
        has_ap_display_name = await conn.fetchval(
            """
            SELECT EXISTS(
              SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public'
                 AND table_name = 'actor_profiles'
                 AND column_name = 'display_name'
            )
            """
        )
        assert has_ap_display_name is False

        await conn.execute(
            """
            INSERT INTO public.actor_identity_cache(user_id, display_name, source)
            VALUES ($1, 'Neelesh Hushh', 'firebase')
            """,
            requester_id,
        )

        # 1. Location access request (LOC-3)
        await conn.execute(
            """
            INSERT INTO public.one_location_access_requests(
              id, owner_user_id, requester_user_id, status, requested_at
            ) VALUES ($1, $2, $3, 'pending', $4)
            """,
            uuid4(),
            owner_id,
            requester_id,
            old_ts,
        )

        # 1b. Repeat Nearby Check-In pointing to an older open visit (regression test for trigger 219)
        repeat_visit_id = uuid4()
        repeat_presence_expires_at = now - timedelta(minutes=5)
        await conn.execute(
            """
            INSERT INTO public.one_location_nearby_visits(
              id, owner_user_id, place_ciphertext, place_iv, place_tag,
              place_algorithm, place_key_id, place_token,
              checked_in_at, ended_at, expires_at
            ) VALUES (
              $1, $2, 'ct', 'iv', 'tag',
              'aes-256-gcm', 'k1', 'repeat-place-token',
              $3, NULL, $4
            )
            """,
            repeat_visit_id,
            owner_id,
            now - timedelta(days=3),
            now + timedelta(days=6),
        )
        await conn.execute(
            """
            INSERT INTO public.one_location_nearby_presences(
              id, owner_user_id, participant_alias, status, audience,
              allow_connection_requests, consent_version, radius_meters,
              anchor_ciphertext, anchor_iv, anchor_tag, anchor_algorithm,
              anchor_key_id, anchor_cell_epoch, anchor_cell_token,
              checked_in_at, expires_at, checked_out_at, rating_visit_id
            ) VALUES (
              $1, $2, $3, 'active', 'all_opted_in',
              TRUE, 'one-location-nearby-presence-v3', 500,
              'ct', 'iv', 'tag', 'aes-256-gcm',
              'k1', 1, 'cell-token',
              $4, $5, NULL, $6
            )
            """,
            uuid4(),
            owner_id,
            uuid4(),
            now - timedelta(minutes=35),
            repeat_presence_expires_at,
            repeat_visit_id,
        )

        # 2. Wallet card request
        await conn.execute(
            """
            INSERT INTO public.wallet_card_requests(
              id, requester_user_id, target_user_id, client_request_id,
              status, created_at, expires_at
            ) VALUES ($1, $2, $3, $4, 'pending', $5, $6)
            """,
            uuid4(),
            requester_id,
            owner_id,
            uuid4(),
            old_ts,
            old_ts + timedelta(days=7),
        )

        # 3. Drive live query request ("Ask about files")
        await conn.execute(
            """
            INSERT INTO public.drive_live_query_requests(
              request_id, user_id, requester_user_id, client_request_id,
              query_envelope, query_digest, status, created_at, expires_at
            ) VALUES ($1, $2, $3, $4, '{}'::jsonb, repeat('a', 64), 'pending', $5, $6)
            """,
            uuid4(),
            owner_id,
            requester_id,
            uuid4(),
            old_ts,
            future_exp,
        )

        # 4. Connection scope proposal (Consent)
        await conn.execute(
            """
            INSERT INTO public.connection_scope_proposals(
              id, connection_request_id, scope_handle, capability_key,
              direction, owner_user_id, receiver_user_id, status, created_at, expires_at
            ) VALUES ($1, $2, 'location', 'cap.location.live.view', 'requested', $3, $4, 'pending', $5, $6)
            """,
            uuid4(),
            uuid4(),
            owner_id,
            requester_id,
            old_ts,
            future_exp,
        )

        # 5. PKM answer request (Consent)
        await conn.execute(
            """
            INSERT INTO public.pkm_answer_requests(
              request_id, owner_user_id, requester_user_id, question,
              status, created_at, expires_at
            ) VALUES ($1, $2, $3, 'What is your favorite coffee spot?', 'awaiting_owner', $4, $5)
            """,
            uuid4(),
            owner_id,
            requester_id,
            old_ts,
            future_exp,
        )

        # 6. Tier-B workflow checkpoint
        await conn.execute(
            """
            INSERT INTO public.one_workflow_resume_checkpoints(
              id, owner_user_id, subagent_key, workflow_kind, entity_ref,
              resume_path, started_at, remind_after, expires_at
            ) VALUES ($1, $2, 'career', 'resume_review_pending', 'draft-1', '/one/career', $3, $4, $5)
            """,
            uuid4(),
            owner_id,
            old_ts,
            now - timedelta(minutes=5),
            future_exp,
        )

        caplog.clear()
        with caplog.at_level(logging.WARNING):
            loc_candidates = await svc._sweep_location_candidates(conn, now)
            cross_candidates = await svc._sweep_cross_subagent_candidates(
                conn, now, allowed_subagents=ALLOWED_LIFECYCLE_SUBAGENTS
            )
            cp_candidates = await svc._sweep_checkpoint_candidates(
                conn, now, allowed_subagents=ALLOWED_LIFECYCLE_SUBAGENTS
            )

        sweep_warnings = [
            rec.getMessage()
            for rec in caplog.records
            if "lifecycle_reminder.sweep_failed" in rec.getMessage()
            or "lifecycle_reminder.display_name_lookup_failed" in rec.getMessage()
        ]
        assert not sweep_warnings, f"SQL sweep warnings against real Postgres: {sweep_warnings}"

        all_candidates = loc_candidates + cross_candidates + cp_candidates
        by_trigger = {c.trigger_key: c for c in all_candidates}

        assert (
            by_trigger["location.access_request_pending"].payload_safe["requester_first_name"]
            == "Neelesh"
        )
        # Verify trigger 219 cleared p.rating_visit_id while auto-expiry still closed v.ended_at
        # and emitted location.checkin_expired for the reused repeat visit.
        assert "location.checkin_expired" in by_trigger
        assert by_trigger["location.checkin_expired"].entity_id == str(repeat_visit_id)
        expired_presence = await conn.fetchrow(
            "SELECT status, rating_visit_id FROM public.one_location_nearby_presences WHERE owner_user_id = $1",
            owner_id,
        )
        assert expired_presence["status"] == "expired"
        assert expired_presence["rating_visit_id"] is None
        closed_visit = await conn.fetchrow(
            "SELECT ended_at FROM public.one_location_nearby_visits WHERE id = $1",
            repeat_visit_id,
        )
        assert closed_visit["ended_at"] == repeat_presence_expires_at
        assert (
            by_trigger["wallet.card_request_pending"].payload_safe["requester_first_name"]
            == "Neelesh"
        )
        assert (
            by_trigger["files.query_request_pending"].payload_safe["requester_first_name"]
            == "Neelesh"
        )
        assert (
            by_trigger["consent.scope_proposal_pending"].payload_safe["counterpart_first_name"]
            == "Neelesh"
        )
        assert (
            by_trigger["consent.answer_request_pending"].payload_safe["requester_first_name"]
            == "Neelesh"
        )
        assert "checkpoint.career.resume_review_pending" in by_trigger

        inserted = await svc.enqueue_lifecycle_candidates(conn, all_candidates)
        assert inserted == len(all_candidates)

        outbox_rows = await conn.fetch(
            "SELECT * FROM public.one_lifecycle_email_outbox WHERE owner_user_id = $1",
            owner_id,
        )
        assert len(outbox_rows) == len(all_candidates)
        for row in outbox_rows:
            ok, reason = await svc._verify_still_actionable(conn, row, now)
            assert ok is True, f"Expected actionable row for {row['trigger_key']}, got {reason}"

        # Zero-trust default check: missing preference row never auto-enrolls
        pref_none, reason_none = await svc._get_opted_in_lifecycle_preference_row(
            conn, user_id=owner_id, email_hash="a" * 64
        )
        assert pref_none is None
        assert reason_none == "not_opted_in"

        # Insert explicit Tier 3 opt-in (Tier 4 stays FALSE) and verify DB trigger suppresses Tier 4
        await conn.execute(
            """
            INSERT INTO public.one_lifecycle_email_preferences (
              user_id, enabled, action_reminders_enabled, nudges_and_guides_enabled
            ) VALUES ($1, TRUE, TRUE, FALSE)
            """,
            owner_id,
        )
        pref_row = await conn.fetchrow(
            "SELECT * FROM public.one_lifecycle_email_preferences WHERE user_id = $1",
            owner_id,
        )
        decision, defer_until, reason = await svc._check_owner_anti_spam_guards(
            conn,
            owner_id=owner_id,
            subagent_key="wallet",
            priority="normal",
            pref_row=pref_row,
            now=now,
            trigger_key="wallet.card_request_pending",
        )
        assert decision == "send"
        assert defer_until is None
        assert reason is None

        # Tier 4 trigger is suppressed while nudges_and_guides_enabled is FALSE
        decision_t4, _, reason_t4 = await svc._check_owner_anti_spam_guards(
            conn,
            owner_id=owner_id,
            subagent_key="career",
            priority="normal",
            pref_row=pref_row,
            now=now,
            trigger_key="checkpoint.career.resume_review_pending",
        )
        assert decision_t4 == "suppress"
        assert reason_t4 == "tier4_opted_out"

        # Disabling Tier 3 immediately fires trigger and suppresses pending Tier 3 outbox rows
        await conn.execute(
            """
            UPDATE public.one_lifecycle_email_preferences
               SET action_reminders_enabled = FALSE, enabled = FALSE
             WHERE user_id = $1
            """,
            owner_id,
        )
        remaining_pending = await conn.fetchval(
            "SELECT COUNT(*) FROM public.one_lifecycle_email_outbox WHERE owner_user_id = $1 AND status = 'pending'",
            owner_id,
        )
        assert remaining_pending == 0

        # Regression test: toggling quiet_hours_enabled (non-renewal) must NOT advance chosen_at,
        # and opting out of Tier 3 must NOT advance chosen_at so an earlier Tier 4 unsubscribe link
        # still works cleanly (while re-enabling DOES advance chosen_at & rotate generation).
        monkeypatch_env_backup = {
            "ENVIRONMENT": os.environ.get("ENVIRONMENT"),
            "APP_RUNTIME_PROFILE": os.environ.get("APP_RUNTIME_PROFILE"),
            "GOOGLE_CLOUD_PROJECT": os.environ.get("GOOGLE_CLOUD_PROJECT"),
            "ONE_PLG_WELCOME_EMAIL_SECRET": os.environ.get("ONE_PLG_WELCOME_EMAIL_SECRET"),
        }
        os.environ["ENVIRONMENT"] = "uat"
        os.environ.pop("APP_RUNTIME_PROFILE", None)
        os.environ["GOOGLE_CLOUD_PROJECT"] = "hushh-pda-uat"
        os.environ["ONE_PLG_WELCOME_EMAIL_SECRET"] = (
            "lifecycle-pg-test-secret-0123456789abcdef0123456789"
        )
        try:
            initial_chosen_at = now - timedelta(hours=2)
            gen_1 = uuid4()
            await conn.execute(
                """
                UPDATE public.one_lifecycle_email_preferences
                   SET enabled = TRUE,
                       action_reminders_enabled = TRUE,
                       nudges_and_guides_enabled = TRUE,
                       quiet_hours_enabled = TRUE,
                       time_zone = 'Asia/Kolkata',
                       generation = $2,
                       chosen_at = $3
                 WHERE user_id = $1
                """,
                owner_id,
                gen_1,
                initial_chosen_at,
            )

            class _SingleConnPool:
                def acquire(self, **_kwargs):
                    class _Ctx:
                        async def __aenter__(self_inner):
                            return conn

                        async def __aexit__(self_inner, *_exc):
                            return False

                    return _Ctx()

            from hushh_mcp.services import marketing_preferences

            orig_get_pool = svc.get_pool
            orig_verified_recipient = marketing_preferences.verified_recipient

            async def _fake_get_pool():
                return _SingleConnPool()

            async def _fake_verified_recipient(_user_id: str):
                return {"email_hash": "a" * 64}

            svc.get_pool = _fake_get_pool  # type: ignore[assignment]
            marketing_preferences.verified_recipient = _fake_verified_recipient  # type: ignore[assignment]
            try:
                # 1. Mint Tier 3 & Tier 4 unsubscribe tokens issued 1h after initial opt-in
                issued_us = int((now - timedelta(hours=1)).timestamp() * 1_000_000)
                t3_token = svc.build_lifecycle_unsubscribe_token(
                    owner_id, generation=gen_1, scope="tier3", issued_at_us=issued_us
                )
                t4_token = svc.build_lifecycle_unsubscribe_token(
                    owner_id, generation=gen_1, scope="tier4", issued_at_us=issued_us
                )

                # 2. User turns OFF quiet hours (non-renewal): chosen_at must NOT advance!
                await svc.update_lifecycle_email_preference(owner_id, quiet_hours_enabled=False)
                row_after_qh = await conn.fetchrow(
                    "SELECT generation, chosen_at, quiet_hours_enabled FROM public.one_lifecycle_email_preferences WHERE user_id = $1",
                    owner_id,
                )
                assert row_after_qh["quiet_hours_enabled"] is False
                assert row_after_qh["generation"] == gen_1
                assert row_after_qh["chosen_at"] == initial_chosen_at

                # 3. Clicking the earlier Tier 3 unsubscribe token MUST revoke Tier 3 (not stale!)
                res_t3 = await svc.unsubscribe_lifecycle_reminders(t3_token)
                assert res_t3["revoked"] is True
                assert res_t3.get("staleTokenIgnored") is not True
                row_after_t3 = await conn.fetchrow(
                    "SELECT action_reminders_enabled, nudges_and_guides_enabled, chosen_at FROM public.one_lifecycle_email_preferences WHERE user_id = $1",
                    owner_id,
                )
                assert row_after_t3["action_reminders_enabled"] is False
                assert row_after_t3["nudges_and_guides_enabled"] is True
                assert row_after_t3["chosen_at"] == initial_chosen_at

                # 4. Clicking the earlier Tier 4 unsubscribe token immediately after MUST also revoke Tier 4!
                res_t4 = await svc.unsubscribe_lifecycle_reminders(t4_token)
                assert res_t4["revoked"] is True
                assert res_t4.get("staleTokenIgnored") is not True
                row_after_t4 = await conn.fetchrow(
                    "SELECT action_reminders_enabled, nudges_and_guides_enabled FROM public.one_lifecycle_email_preferences WHERE user_id = $1",
                    owner_id,
                )
                assert row_after_t4["action_reminders_enabled"] is False
                assert row_after_t4["nudges_and_guides_enabled"] is False

                # 5. Explicitly re-enabling Tier 3 DOES rotate generation & advance chosen_at,
                # so the old t3_token IS now ignored as stale!
                await svc.update_lifecycle_email_preference(owner_id, action_reminders_enabled=True)
                row_after_reenable = await conn.fetchrow(
                    "SELECT generation, chosen_at, action_reminders_enabled FROM public.one_lifecycle_email_preferences WHERE user_id = $1",
                    owner_id,
                )
                assert row_after_reenable["action_reminders_enabled"] is True
                assert row_after_reenable["generation"] != gen_1
                assert row_after_reenable["chosen_at"] > initial_chosen_at
                res_stale = await svc.unsubscribe_lifecycle_reminders(t3_token)
                assert res_stale["revoked"] is False
                assert res_stale.get("staleTokenIgnored") is True
            finally:
                svc.get_pool = orig_get_pool  # type: ignore[assignment]
                marketing_preferences.verified_recipient = orig_verified_recipient  # type: ignore[assignment]
        finally:
            for k, v in monkeypatch_env_backup.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
    finally:
        await conn.close()
        admin2 = await asyncpg.connect(admin_dsn)
        try:
            await admin2.execute(f'DROP DATABASE IF EXISTS "{db_name}" WITH (FORCE)')
        finally:
            await admin2.close()


def test_lifecycle_reminder_sweeps_execute_cleanly_on_disposable_postgres(
    caplog: pytest.LogCaptureFixture,
) -> None:
    configured = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not configured:
        pytest.skip("Canonical disposable PostgreSQL administrator URL is required")

    admin_dsn = (
        make_url(configured).set(drivername="postgresql").render_as_string(hide_password=False)
    )
    asyncio.run(_exercise_real_postgres_sweeps(admin_dsn, caplog))
