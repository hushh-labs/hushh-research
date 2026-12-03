"""Disposable PostgreSQL concurrency and consent cases for Subagent Discovery & Welcome Email."""

from __future__ import annotations

import asyncio
import base64
import re
from email import message_from_bytes
from email.policy import default as email_default_policy
from types import SimpleNamespace
from uuid import UUID, uuid4

from firebase_admin import auth as firebase_auth

from hushh_mcp.services import attempt_email as emails
from hushh_mcp.services import marketing_preferences as marketing
from hushh_mcp.services import product_activity as activity
from hushh_mcp.services import signup_welcome_email_service as welcome_service
from hushh_mcp.services import subagent_discovery_email_service as subagent_service
from hushh_mcp.services.plg_catalog import activity_catalog
from hushh_mcp.services.signup_welcome_email_service import (
    WELCOME_SECRET_ENV,
    SignupWelcomeEmailService,
    deliver_first_account_welcome,
    unsubscribe_welcome_followups,
)


async def assert_subagent_discovery_postgres_cases(pool, monkeypatch) -> None:
    """Exercise Findings 1, 2, 4, and 5 against a real disposable PostgreSQL database."""
    test_owners = [
        "subagent-optout-owner",
        "subagent-welcome-owner",
        "subagent-race-owner",
        "subagent-reset-owner",
        "subagent-retry-owner",
    ]

    async def get_pool():
        return pool

    with monkeypatch.context() as mp:
        mp.setattr("db.connection.get_pool", get_pool)
        mp.setattr(emails, "get_pool", get_pool)
        mp.setattr(marketing, "get_pool", get_pool)
        mp.setattr("api.utils.firebase_auth.current_auth_lane", lambda: "uat")
        mp.setenv("ENVIRONMENT", "uat")
        mp.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
        mp.setenv(WELCOME_SECRET_ENV, "w" * 48)
        mp.setenv("ONE_PLG_ATTEMPT_EMAIL_SECRET", "a" * 48)
        mp.setenv("SUPPORT_EMAIL_MODE", "live")
        mp.delenv("SUPPORT_EMAIL_TEST_TO", raising=False)
        mp.setattr(emails, "allowed_accounts", lambda: set(test_owners))
        mp.setattr(
            emails,
            "worker_authority",
            lambda: ("uat", "a" * 48),
        )
        mp.setattr(activity, "enabled_for", lambda uid: uid in set(test_owners))
        mp.setattr(subagent_service, "_schedule_in_process_wakeup", lambda *_a, **_kw: None)

        identities = {
            uid: {
                "email": f"{uid}@example.invalid",
                "email_hash": marketing._email_hash(f"{uid}@example.invalid"),
                "name": uid,
                "created_at": None,
            }
            for uid in test_owners
        }

        async def verified_recipient(uid: str):
            return identities[uid]

        mp.setattr(marketing, "verified_recipient", verified_recipient)

        lookup_failure_owners: set[str] = set()
        now_ms = 1_764_777_000_000
        welcome_claims: dict[str, object] = {}

        def fake_get_user(uid: str, **_kwargs):
            if uid in lookup_failure_owners:
                raise RuntimeError("Transient Firebase 503 outage")
            return SimpleNamespace(
                uid=uid,
                disabled=False,
                user_metadata=SimpleNamespace(
                    creation_timestamp=now_ms - 3_000,
                    last_sign_in_timestamp=None,
                ),
                custom_claims=welcome_claims if uid == "subagent-welcome-owner" else {},
                email_verified=True,
                email=identities[uid]["email"],
                display_name=uid,
                provider_data=[],
            )

        mp.setattr(firebase_auth, "get_user", fake_get_user)

        submitted_messages: list[tuple[str, bytes]] = []

        class FakeSender(SignupWelcomeEmailService):
            def __init__(self) -> None:
                super().__init__(token_provider=SimpleNamespace(_get=lambda: "pg-test-token"))

            def send_prepared_raw(self, *, encoded_raw: str, access_token: str) -> str:
                assert access_token == "pg-test-token"
                raw_bytes = base64.urlsafe_b64decode(encoded_raw + "===")
                parsed = message_from_bytes(raw_bytes, policy=email_default_policy)
                submitted_messages.append((str(parsed["To"]), raw_bytes))
                return f"pg-provider-{len(submitted_messages)}"

        fake_sender = FakeSender()
        mp.setattr(subagent_service, "get_signup_welcome_email_service", lambda: fake_sender)
        mp.setattr(welcome_service, "get_signup_welcome_email_service", lambda: fake_sender)
        fake_app = SimpleNamespace(project_id="hushh-pda-uat")

        try:
            async with pool.acquire() as conn:
                for uid in test_owners:
                    await conn.execute("INSERT INTO actor_profiles VALUES($1)", uid)
                    await conn.execute("INSERT INTO vault_keys VALUES($1)", uid)

            # --- Case 1 (Finding 1): Existing marketing opt-out blocks default enrollment
            #     AND marketing frequency edit preserves independent attempt opt-out ---
            optout_owner = "subagent-optout-owner"
            await marketing.choose_preference(
                optout_owner,
                enabled=False,
                frequency="weekly",
                expected_revision=0,
                disclosure_version=marketing.DISCLOSURE_VERSION,
                surface="account",
            )
            touch_while_off = await subagent_service.record_subagent_touch(
                optout_owner, "finance", app=fake_app, schedule_timer=False
            )
            assert touch_while_off == {"queued": False, "reason": "opted_out_or_blocked"}
            async with pool.acquire() as conn:
                assert (
                    await conn.fetchval(
                        "SELECT COUNT(*) FROM one_attempt_email_preferences WHERE user_id=$1 AND enabled",
                        optout_owner,
                    )
                    == 0
                )
                assert (
                    await conn.fetchval(
                        "SELECT COUNT(*) FROM one_attempt_email_outbox WHERE user_id=$1",
                        optout_owner,
                    )
                    == 0
                )

            # Explicit marketing opt-in enables both; independent attempt opt-out stays off on frequency change
            mkt_on = await marketing.choose_preference(
                optout_owner,
                enabled=True,
                frequency="weekly",
                expected_revision=1,
                disclosure_version=marketing.DISCLOSURE_VERSION,
                surface="account",
            )
            assert mkt_on["enabled"] is True
            att_pref = await emails.preference(optout_owner)
            assert att_pref["enabled"] is True
            await emails.choose(
                optout_owner,
                enabled=False,
                expected_revision=att_pref["revision"],
                disclosure=emails.DISCLOSURE,
            )
            assert (await emails.preference(optout_owner))["enabled"] is False
            mkt_freq = await marketing.choose_preference(
                optout_owner,
                enabled=True,
                frequency="daily",
                expected_revision=mkt_on["revision"],
                disclosure_version=marketing.DISCLOSURE_VERSION,
                surface="account",
            )
            assert mkt_freq["enabled"] is True and mkt_freq["frequency"] == "daily"
            assert (await emails.preference(optout_owner))["enabled"] is False

            # --- Case 2 (Finding 2): Welcome enrollment + immediate unsubscribe + re-opt-in protection ---
            welcome_owner = "subagent-welcome-owner"

            async def welcome_runner(target_owner: str, *, operation, **_kw):
                assert target_owner == welcome_owner
                return welcome_service._afm_module.FirebaseMutationResult(
                    operation(welcome_owner), settled=True
                )

            welcome_out = await deliver_first_account_welcome(
                welcome_owner,
                app=fake_app,
                mutation_runner=welcome_runner,
                set_welcome_claims_fn=lambda _a, _u, val: welcome_claims.update(val),
                now_ms_fn=lambda: now_ms,
            )
            assert welcome_out["status"] == "sent"
            assert (await marketing.preference(welcome_owner))["enabled"] is True
            assert (await emails.preference(welcome_owner))["enabled"] is True

            _, welcome_raw = next(
                item for item in submitted_messages if item[0] == identities[welcome_owner]["email"]
            )
            welcome_mime = message_from_bytes(welcome_raw, policy=email_default_policy)
            tok_match = re.search(
                r"/email/unsubscribe/(welcome\.[^>]+)", str(welcome_mime["List-Unsubscribe"])
            )
            assert tok_match is not None
            welcome_token = tok_match.group(1)

            revoked = await unsubscribe_welcome_followups(welcome_token)
            assert revoked == {"version": 1, "unsubscribed": True, "revoked": True}
            assert (await marketing.preference(welcome_owner))["enabled"] is False
            assert (await emails.preference(welcome_owner))["enabled"] is False

            # Explicit re-opt-in rotates generations; stale welcome token cannot revoke it
            current_mkt = await marketing.preference(welcome_owner)
            await marketing.choose_preference(
                welcome_owner,
                enabled=True,
                frequency="weekly",
                expected_revision=current_mkt["revision"],
                disclosure_version=marketing.DISCLOSURE_VERSION,
                surface="account",
            )
            assert (await marketing.preference(welcome_owner))["enabled"] is True
            assert (await emails.preference(welcome_owner))["enabled"] is True

            stale = await unsubscribe_welcome_followups(welcome_token)
            assert stale == {"version": 1, "unsubscribed": True, "revoked": False}
            assert (await marketing.preference(welcome_owner))["enabled"] is True
            assert (await emails.preference(welcome_owner))["enabled"] is True

            # --- Case 3 (Finding 4): Concurrent legacy conversion vs attempt_email.claim ---
            race_owner = "subagent-race-owner"
            catalog_action = next(
                row
                for row in activity_catalog("uat")["actions"]
                if row["proof"] == "client_reported"
                and row["kind"] == "action"
                and not row["id"].startswith("observation:")
                and subagent_service.resolve_subagent_template_key(row["id"]) is not None
            )
            await asyncio.to_thread(activity.admission, race_owner)
            await marketing.choose_preference(
                race_owner,
                enabled=True,
                frequency="weekly",
                expected_revision=0,
                disclosure_version=marketing.DISCLOSURE_VERSION,
                surface="account",
            )
            for trial in range(6):
                async with pool.acquire() as conn:
                    await conn.execute(
                        "DELETE FROM one_attempt_email_outbox WHERE user_id=$1", race_owner
                    )
                    pref = await conn.fetchrow(
                        "SELECT * FROM one_attempt_email_preferences WHERE user_id=$1",
                        race_owner,
                    )
                    legacy_id = await conn.fetchval(
                        """INSERT INTO one_attempt_email_outbox
                           (user_id, activity_generation, attempt_key, permission_generation,
                            permission_revision, recipient_hash, agent_id, action_id,
                            phase, observed_at, created_at)
                           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'returned',
                                   NOW() - INTERVAL '2 minutes', NOW() - INTERVAL '2 minutes')
                           RETURNING id""",
                        race_owner,
                        pref["activity_generation"],
                        f"{trial:064x}",
                        pref["generation"],
                        pref["revision"],
                        pref["email_hash"],
                        catalog_action["agentId"],
                        catalog_action["id"],
                    )
                before_sends = len(submitted_messages)
                claim_res, drain_res = await asyncio.gather(
                    emails.claim(race_owner, legacy_id, uuid4()),
                    subagent_service.drain_due_subagent_emails(
                        owner_id=race_owner, min_age_seconds=60, app=fake_app
                    ),
                )
                after_sends = len(submitted_messages) - before_sends
                legacy_claimed = 1 if claim_res is not None else 0
                assert legacy_claimed + drain_res["sent"] == 1
                assert after_sends == drain_res["sent"]
                async with pool.acquire() as conn:
                    active_rows = await conn.fetchval(
                        """SELECT COUNT(*) FROM one_attempt_email_outbox
                           WHERE user_id=$1 AND status IN ('pending', 'sending', 'accepted', 'uncertain')""",
                        race_owner,
                    )
                    assert active_rows == 1

            # --- Case 4 (Finding 4 reset/re-enrollment): Stale legacy row never rebinds ---
            reset_owner = "subagent-reset-owner"
            await asyncio.to_thread(activity.admission, reset_owner)
            await marketing.choose_preference(
                reset_owner,
                enabled=True,
                frequency="weekly",
                expected_revision=0,
                disclosure_version=marketing.DISCLOSURE_VERSION,
                surface="account",
            )
            async with pool.acquire() as conn:
                old_pref = await conn.fetchrow(
                    "SELECT * FROM one_attempt_email_preferences WHERE user_id=$1", reset_owner
                )
                # Simulate opt-out + re-opt-in rotating permission_generation, leaving a stale-gen row
                new_perm_gen = uuid4()
                await conn.execute(
                    """UPDATE one_attempt_email_preferences
                       SET generation=$2, revision=revision+1, chosen_at=NOW()
                       WHERE user_id=$1""",
                    reset_owner,
                    new_perm_gen,
                )
                await conn.execute(
                    """INSERT INTO one_attempt_email_outbox
                       (user_id, activity_generation, attempt_key, permission_generation,
                        permission_revision, recipient_hash, agent_id, action_id,
                        phase, observed_at, created_at)
                       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'returned',
                               NOW() - INTERVAL '2 minutes', NOW() - INTERVAL '2 minutes')""",
                    reset_owner,
                    old_pref["activity_generation"],
                    "e" * 64,
                    old_pref["generation"],
                    old_pref["revision"],
                    old_pref["email_hash"],
                    catalog_action["agentId"],
                    catalog_action["id"],
                )
            stale_drain = await subagent_service.drain_due_subagent_emails(
                owner_id=reset_owner, min_age_seconds=60, app=fake_app
            )
            assert stale_drain["sent"] == 0
            async with pool.acquire() as conn:
                assert (
                    await conn.fetchval(
                        """SELECT COUNT(*) FROM one_attempt_email_outbox
                           WHERE user_id=$1 AND action_id LIKE 'subagent.first_touch:%'""",
                        reset_owner,
                    )
                    == 0
                )

            # --- Case 5 (Finding 5): Temporary identity failure recovers on real PG with 1 send ---
            retry_owner = "subagent-retry-owner"
            queued = await subagent_service.record_subagent_touch(
                retry_owner, "location", app=fake_app, schedule_timer=False
            )
            assert queued["queued"] is True
            async with pool.acquire() as conn:
                await conn.execute(
                    """UPDATE one_attempt_email_outbox
                       SET created_at = NOW() - INTERVAL '65 seconds',
                           observed_at = NOW() - INTERVAL '65 seconds'
                       WHERE id=$1""",
                    UUID(queued["deliveryId"]),
                )

            lookup_failure_owners.add(retry_owner)
            before_retry_sends = len(submitted_messages)
            failed_drain = await subagent_service.drain_due_subagent_emails(
                owner_id=retry_owner, min_age_seconds=60, app=fake_app
            )
            assert failed_drain == {"sent": 0, "suppressed": 0, "uncertain": 0, "skipped": 1}
            assert len(submitted_messages) == before_retry_sends
            async with pool.acquire() as conn:
                row_after_outage = await conn.fetchrow(
                    "SELECT status, submission_attempts FROM one_attempt_email_outbox WHERE id=$1",
                    UUID(queued["deliveryId"]),
                )
                assert row_after_outage["status"] == "pending"
                assert row_after_outage["submission_attempts"] == 0

            lookup_failure_owners.discard(retry_owner)
            recovered_drain = await subagent_service.drain_due_subagent_emails(
                owner_id=retry_owner, min_age_seconds=60, app=fake_app
            )
            assert recovered_drain == {"sent": 1, "suppressed": 0, "uncertain": 0, "skipped": 0}
            assert len(submitted_messages) - before_retry_sends == 1
            async with pool.acquire() as conn:
                row_after_recovery = await conn.fetchrow(
                    "SELECT status, submission_attempts, provider_id FROM one_attempt_email_outbox WHERE id=$1",
                    UUID(queued["deliveryId"]),
                )
                assert row_after_recovery["status"] == "accepted"
                assert row_after_recovery["submission_attempts"] == 1
                assert row_after_recovery["provider_id"] is not None
        finally:
            async with pool.acquire() as conn:
                await conn.execute(
                    "DELETE FROM one_attempt_email_outbox WHERE user_id = ANY($1::text[])",
                    test_owners,
                )
                await conn.execute(
                    "DELETE FROM one_attempt_email_preferences WHERE user_id = ANY($1::text[])",
                    test_owners,
                )
                await conn.execute(
                    "DELETE FROM one_marketing_preferences WHERE user_id = ANY($1::text[])",
                    test_owners,
                )
                await conn.execute("DELETE FROM one_marketing_changes")
                await conn.execute(
                    "DELETE FROM one_product_activity_observations WHERE user_id = ANY($1::text[])",
                    test_owners,
                )
                await conn.execute(
                    "DELETE FROM one_product_activity_epochs WHERE user_id = ANY($1::text[])",
                    test_owners,
                )
                await conn.execute(
                    "DELETE FROM vault_keys WHERE user_id = ANY($1::text[])",
                    test_owners,
                )
                await conn.execute(
                    "DELETE FROM actor_profiles WHERE user_id = ANY($1::text[])",
                    test_owners,
                )
