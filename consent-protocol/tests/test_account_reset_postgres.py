"""Account reset against disposable PostgreSQL: gone like a deletion, sign-in kept."""

from __future__ import annotations

import json
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import account_personal_agent_erasure as agent_erasure
from hushh_mcp.services.account_personal_agent_erasure import (
    PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE,
)
from hushh_mcp.services.account_service import AccountService
from hushh_mcp.services.vault_keys_service import VaultKeysService
from tests.helpers.phone_conflict_browser import OWNERS, PHONE
from tests.helpers.phone_transfer_postgres import database_url as database_url
from tests.test_phone_linked_deletion_postgres import db as db

pytestmark = [pytest.mark.feature_auth_reliability, pytest.mark.trace_loop]

OWNER, OTHER = OWNERS["previous"], OWNERS["wrong"]
OLD_AGENT = "ha1_" + "a" * 32
POOLED = {
    "tenancy": "hussh-hosted",
    "hostedAceAdmission": {"version": 1, "ownerId": OWNER},
}


@pytest.fixture
async def account(db, monkeypatch):
    """An established owner with a pooled agent and rows only a cascade reaches."""
    async with db.pool.acquire() as conn:
        await conn.execute("""
          ALTER TABLE vault_keys ADD COLUMN IF NOT EXISTS environment_enrolled_at timestamptz,
            ADD COLUMN IF NOT EXISTS primary_method text;
          ALTER TABLE personal_agent_registry ADD COLUMN IF NOT EXISTS hushh_id text,
            ADD COLUMN IF NOT EXISTS status text, ADD COLUMN IF NOT EXISTS backend text,
            ADD COLUMN IF NOT EXISTS deployment_target text,
            ADD COLUMN IF NOT EXISTS user_cloud_project text;
          ALTER TABLE actor_profiles ADD COLUMN IF NOT EXISTS contact_discoverable boolean,
            ADD COLUMN IF NOT EXISTS connection_list_shared boolean,
            ADD COLUMN IF NOT EXISTS contact_sync_consent_enabled_at timestamptz,
            ADD COLUMN IF NOT EXISTS contact_sync_consent_rule_version int DEFAULT 1,
            ADD COLUMN IF NOT EXISTS contact_sync_consent_contract_version int;
          CREATE TABLE IF NOT EXISTS runtime_persona_state(
            user_id text, last_active_persona text, updated_at timestamptz);
          CREATE TABLE IF NOT EXISTS vault_key_wrappers(
            user_id text REFERENCES vault_keys(user_id) ON DELETE CASCADE, method text);
          CREATE TABLE IF NOT EXISTS a_capability_runs(id int PRIMARY KEY,
            user_id text REFERENCES actor_profiles(user_id) ON DELETE CASCADE);
          CREATE TABLE IF NOT EXISTS calendar_event_index(
            user_id text REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
            run_id int REFERENCES a_capability_runs(id) ON DELETE RESTRICT);
          CREATE TABLE IF NOT EXISTS shared_history(id int,
            actor_user_id text REFERENCES actor_profiles(user_id) ON DELETE SET NULL);
          TRUNCATE vault_key_wrappers, calendar_event_index, a_capability_runs, shared_history,
            personal_agent_registry;
        """)
        await conn.execute(
            "UPDATE actor_identity_cache SET display_name='Kept Name',custom_photo_url='data:old'"
        )
        for number, uid in enumerate((OWNER, OTHER)):
            await conn.execute("INSERT INTO vault_key_wrappers VALUES($1,'passphrase')", uid)
            await conn.execute("INSERT INTO a_capability_runs VALUES($1,$2)", number, uid)
            await conn.execute("INSERT INTO calendar_event_index VALUES($1,$2)", uid, number)
            await conn.execute("INSERT INTO shared_history VALUES($1,$2)", number, uid)
        await conn.execute(
            """INSERT INTO personal_agent_registry
               (user_id,hushh_id,status,backend,deployment_target,backend_metadata)
               VALUES($1,$2,'provisioned','ace','ace',$3::jsonb)""",
            OWNER,
            OLD_AGENT,
            json.dumps(POOLED),
        )
    purge = AsyncMock(return_value=1)
    monkeypatch.setattr(agent_erasure, "purge_pooled_ace_storage_prefixes_best_effort", purge)
    db.purge = purge
    return db


async def _owners(db, table, column="user_id"):
    async with db.pool.acquire() as conn:
        rows = await conn.fetch(f"SELECT {column} AS owner FROM {table}")  # noqa: S608
    return {row["owner"] for row in rows}


async def test_reset_leaves_only_the_sign_in_and_a_new_vault_to_create(account):
    result = await AccountService().reset_account(OWNER)
    assert result["success"] is True and result["account_reset"] is True

    # RESTRICT between two attached tables must not stop either from clearing.
    for table in ("vault_key_wrappers", "a_capability_runs", "calendar_event_index", "pkm_data"):
        owners = await _owners(account, table)
        assert OWNER not in owners and OTHER in owners, table
    # Shared history another person still reads is not this owner's to erase.
    assert await _owners(account, "shared_history", "actor_user_id") == {OWNER, OTHER}

    async with account.pool.acquire() as conn:
        vault = await conn.fetchrow("SELECT * FROM vault_keys WHERE user_id=$1", OWNER)
        sign_in = await conn.fetchrow(
            """SELECT display_name,phone_number,phone_verified,custom_photo_url
               FROM actor_identity_cache WHERE user_id=$1""",
            OWNER,
        )
        tombstones = await conn.fetchval("SELECT count(*) FROM account_deletion_tombstones")
    assert vault["vault_status"] == "placeholder" and vault["vault_key_hash"] is None
    assert vault["setup_completed"] is False
    # Name and phone are the sign-in and stay; a photo added in the app is not.
    assert tuple(sign_in) == ("Kept Name", PHONE, True, None) and tombstones == 0
    # The next vault must not wait behind a phone check the person already passed.
    state = VaultKeysService._serialize_user_entry(dict(vault))
    assert state["phoneMandateExempt"] is True and state["vaultStatus"] == "placeholder"


async def test_reset_erases_what_the_owner_earned_but_never_a_friends_credit_or_money(account):
    async with account.pool.acquire() as conn:
        await conn.execute("""
          DROP TABLE IF EXISTS one_referral_activity_receipts, one_referral_score_events,
            one_referral_relationships, hashcoin_ledger_entries, hashcoin_wallets;
          CREATE TABLE one_referral_relationships(id int PRIMARY KEY,
            referrer_user_id text REFERENCES actor_profiles(user_id) ON DELETE CASCADE,
            referred_user_id text REFERENCES actor_profiles(user_id) ON DELETE CASCADE);
          CREATE TABLE one_referral_score_events(id int PRIMARY KEY, reverses_event_id int,
            relationship_id int REFERENCES one_referral_relationships(id) ON DELETE CASCADE,
            user_id text REFERENCES actor_profiles(user_id) ON DELETE CASCADE);
          CREATE TABLE one_referral_activity_receipts(
            score_event_id int REFERENCES one_referral_score_events(id) ON DELETE CASCADE,
            user_id text REFERENCES actor_profiles(user_id) ON DELETE CASCADE);
          CREATE TABLE hashcoin_wallets(wallet_id int PRIMARY KEY, user_id text);
          CREATE TABLE hashcoin_ledger_entries(
            wallet_id int REFERENCES hashcoin_wallets(wallet_id));
        """)
        # 1: the owner invited the friend. 2: the friend invited the owner.
        await conn.execute(
            "INSERT INTO one_referral_relationships VALUES(1,$1,$2),(2,$2,$1)", OWNER, OTHER
        )
        # 30 backs immutable completion history, so the database keeps it.
        await conn.execute(
            """INSERT INTO one_referral_score_events VALUES
               (10,NULL,1,$1),(11,NULL,NULL,$1),(20,NULL,2,$2),(30,NULL,NULL,$1)""",
            OWNER,
            OTHER,
        )
        await conn.execute("INSERT INTO one_referral_activity_receipts VALUES(30,$1)", OWNER)
        await conn.execute("INSERT INTO hashcoin_wallets VALUES(1,$1),(2,$1)", OWNER)
        await conn.execute("INSERT INTO hashcoin_ledger_entries VALUES(2)")

    assert (await AccountService().reset_account(OWNER))["success"] is True

    async with account.pool.acquire() as conn:
        relationships = await conn.fetch("SELECT id FROM one_referral_relationships")
        events = await conn.fetch("SELECT id FROM one_referral_score_events ORDER BY id")
        wallets = await conn.fetch("SELECT wallet_id FROM hashcoin_wallets")
    assert [row["id"] for row in relationships] == [2]
    assert [row["id"] for row in events] == [20, 30]
    assert [row["wallet_id"] for row in wallets] == [2]


async def test_reset_never_returns_to_the_old_private_agent(account):
    assert (await AccountService().reset_account(OWNER))["success"] is True
    async with account.pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM personal_agent_registry WHERE user_id=$1", OWNER)
    assert row["hushh_id"].startswith("ha1_") and row["hushh_id"] != OLD_AGENT
    assert row["status"] == "unprovisioned" and row["backend"] is None
    account.purge.assert_awaited_once_with([OLD_AGENT])


async def test_reset_refuses_and_keeps_everything_while_the_owners_cloud_runs(account):
    async with account.pool.acquire() as conn:
        await conn.execute(
            """UPDATE personal_agent_registry SET backend='gcp', deployment_target='user_gcp',
               user_cloud_project='owner-project', backend_metadata='{}' WHERE user_id=$1""",
            OWNER,
        )
    result = await AccountService().reset_account(OWNER)
    assert result["success"] is False
    assert result["error_code"] == PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE
    assert OWNER in await _owners(account, "pkm_data")
    assert OWNER in await _owners(account, "vault_key_wrappers")
    account.purge.assert_not_awaited()
