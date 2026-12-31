"""Account reset against disposable PostgreSQL: gone like a deletion, sign-in kept."""

from __future__ import annotations

import asyncio
import json
import time
from functools import partial

import httpx
import pytest
from fastapi import FastAPI

from api.routes import account as account_routes
from api.routes.one.pod_prefix_storage_gateway import set_storage_gateway_overrides_for_tests
from hushh_mcp.consent.token import issue_token
from hushh_mcp.constants import ConsentScope
from hushh_mcp.integrations.plaid import PlaidHttpClient
from hushh_mcp.services import account_reset_cleanup as cleanup
from hushh_mcp.services import account_reset_files as reset_files
from hushh_mcp.services import account_reset_proof as proof
from hushh_mcp.services.account_personal_agent_erasure import (
    PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE,
)
from hushh_mcp.services.account_service import AccountService
from hushh_mcp.services.pod_commit_log import LocalObjectStore
from hushh_mcp.services.pod_files.contracts import FilesRefused
from hushh_mcp.services.shared_files import erasure, registry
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
async def account(db, monkeypatch, tmp_path):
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
          CREATE TABLE IF NOT EXISTS personal_agent_deletion_tombstones(id bigserial PRIMARY KEY,
            hushh_id text NOT NULL, external_agent_id text, status text NOT NULL,
            created_at timestamptz DEFAULT now(), metadata jsonb);
          CREATE TABLE IF NOT EXISTS consumer_mcp_connections(user_id text);
          ALTER TABLE internal_access_events ADD COLUMN IF NOT EXISTS expires_at bigint;
          TRUNCATE personal_agent_deletion_tombstones, consumer_mcp_connections;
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
            await conn.execute("INSERT INTO consumer_mcp_connections VALUES($1)", uid)
        await conn.execute(
            """INSERT INTO personal_agent_registry
               (user_id,hushh_id,status,backend,deployment_target,backend_metadata)
               VALUES($1,$2,'provisioned','ace','ace',$3::jsonb)""",
            OWNER,
            OLD_AGENT,
            json.dumps(POOLED),
        )
        # A real unlock stamped the first owner here; the second never opened a vault.
        await conn.execute(
            "UPDATE vault_keys SET environment_enrolled_at=now() WHERE user_id=$1", OWNER
        )

    async def pool():
        return db.pool

    monkeypatch.setattr(registry, "get_pool", pool)
    db.store = LocalObjectStore(tmp_path)
    await db.store.put(f"pods/{OLD_AGENT}/memory.enc", b"cipher")
    set_storage_gateway_overrides_for_tests(store_factory=lambda: db.store)
    db.banks_removed = []

    async def remove_item(_self, path, payload):
        db.banks_removed.append((path, payload["access_token"]))
        return {}

    monkeypatch.setattr(PlaidHttpClient, "post", remove_item)
    yield db
    set_storage_gateway_overrides_for_tests()


async def _reset(owner=OWNER, **extra):
    service = AccountService()
    prepared = await asyncio.to_thread(service.prepare_reset, owner)
    assert prepared["success"] is True, prepared
    return await service.reset_account(owner, prepared["operation_id"], **extra)


async def _sign_in(db, owner=OWNER):
    """A client holding a real owner token, admitted by the real authorization."""
    token = issue_token(owner, "self", ConsentScope.VAULT_OWNER)
    async with db.pool.acquire() as conn:
        await conn.execute(
            """INSERT INTO internal_access_events
               (token_id,user_id,agent_id,scope,action,issued_at,expires_at)
               VALUES($1,$2,'self','vault.owner','CONSENT_GRANTED',$3,$4)""",
            token.token,
            owner,
            token.issued_at,
            token.expires_at,
        )
    app = FastAPI()
    app.include_router(account_routes.router)
    app.dependency_overrides[account_routes.require_firebase_auth_read_only] = lambda: owner
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://test/api/account",
        headers={"Authorization": f"Bearer {token.token}"},
    )


async def _agent(db, owner=OWNER):
    async with db.pool.acquire() as conn:
        return await conn.fetchrow("SELECT * FROM personal_agent_registry WHERE user_id=$1", owner)


async def _assert_untouched(db):
    for table in ("pkm_data", "vault_key_wrappers", "consumer_mcp_connections"):
        assert OWNER in await _owners(db, table), table
    assert (await _agent(db))["hushh_id"] == OLD_AGENT
    assert await db.store.get(f"pods/{OLD_AGENT}/memory.enc") == b"cipher"
    assert db.banks_removed == []


async def _owners(db, table, column="user_id"):
    async with db.pool.acquire() as conn:
        rows = await conn.fetch(f"SELECT {column} AS owner FROM {table}")  # noqa: S608
    return {row["owner"] for row in rows}


async def test_reset_leaves_only_the_sign_in_and_a_new_vault_to_create(account):
    result = await _reset()
    assert result["success"] is True and result["account_reset"] is True

    # RESTRICT between two attached tables must not stop either from clearing.
    for table in (
        "vault_key_wrappers",
        "a_capability_runs",
        "calendar_event_index",
        "pkm_data",
        "consumer_mcp_connections",
    ):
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

    assert (await _reset())["success"] is True

    async with account.pool.acquire() as conn:
        relationships = await conn.fetch("SELECT id FROM one_referral_relationships")
        events = await conn.fetch("SELECT id FROM one_referral_score_events ORDER BY id")
        wallets = await conn.fetch("SELECT wallet_id FROM hashcoin_wallets")
    assert [row["id"] for row in relationships] == [2]
    assert [row["id"] for row in events] == [20, 30]
    assert [row["wallet_id"] for row in wallets] == [2]


async def test_reset_does_not_invent_a_phone_exemption(account):
    assert (await _reset(OTHER))["success"] is True
    async with account.pool.acquire() as conn:
        vault = await conn.fetchrow("SELECT * FROM vault_keys WHERE user_id=$1", OTHER)
    assert VaultKeysService._serialize_user_entry(dict(vault))["phoneMandateExempt"] is False


async def test_repeated_resets_never_return_to_an_earlier_private_agent(account):
    seen = {OLD_AGENT}
    for _ in range(3):  # The second and third run before any agent exists again.
        assert (await _reset())["success"] is True
        agent = await _agent(account)
        assert agent["status"] == "unprovisioned" and agent["backend"] is None
        assert agent["hushh_id"].startswith("ha1_") and agent["hushh_id"] not in seen
        seen.add(agent["hushh_id"])
    assert await account.store.get(f"pods/{OLD_AGENT}/memory.enc") is None


async def test_failed_purge_is_reported_and_finished_by_the_cleanup_worker(account, monkeypatch):
    async def unavailable(_key):
        raise OSError("synthetic storage outage")

    with monkeypatch.context() as outage:
        outage.setattr(account.store, "delete", unavailable)
        result = await _reset()
    assert result["success"] is True and result["cleanup"]["private_agent"] == "pending"
    assert await account.store.get(f"pods/{OLD_AGENT}/memory.enc") == b"cipher"

    monkeypatch.setattr(cleanup, "_RETRY_SECONDS", -1)
    await cleanup.drain_agent_storage_purges()
    assert await account.store.get(f"pods/{OLD_AGENT}/memory.enc") is None
    async with account.pool.acquire() as conn:
        rows = await conn.fetch("SELECT hushh_id,status FROM personal_agent_deletion_tombstones")
    assert [tuple(row) for row in rows] == [(OLD_AGENT, "storage_purged")]


async def test_an_older_app_cannot_erase_the_vault(account):
    async with await _sign_in(account) as client:
        for body in (None, {}, {"operation_id": "x"}, {"confirmation": proof.RESET_CONFIRMATION}):
            refused = await client.post("/reset", json=body)
            assert refused.status_code == 409
            assert refused.json()["detail"]["code"] == proof.RESET_CONFIRMATION_REQUIRED
    await _assert_untouched(account)


async def test_a_proof_works_once_for_one_owner_and_one_vault(account, monkeypatch):
    async with await _sign_in(account) as client, await _sign_in(account, OTHER) as other:
        prepared = (await client.post("/reset/prepare")).json()
        body = {
            "operation_id": prepared["operation_id"],
            "confirmation": proof.RESET_CONFIRMATION,
            "bank_access_tokens": ["access-sandbox-1"],
            "banks_listed": True,
        }
        stolen = await other.post("/reset", json=body)
        assert stolen.json()["detail"]["code"] == proof.RESET_CONFIRMATION_REQUIRED

        with monkeypatch.context() as later:
            later.setattr(proof, "_now_ms", lambda: prepared["expires_at"])
            expired = await client.post("/reset", json=body)
        assert expired.json()["detail"]["code"] == proof.RESET_CONFIRMATION_EXPIRED

        async with account.pool.acquire() as conn:
            await conn.execute(
                "UPDATE vault_keys SET vault_key_hash='another-vault' WHERE user_id=$1", OWNER
            )
        changed = await client.post("/reset", json=body)
        assert changed.json()["detail"]["code"] == proof.RESET_VAULT_CHANGED
        await _assert_untouched(account)

        body["operation_id"] = (await client.post("/reset/prepare")).json()["operation_id"]
        first = await client.post("/reset", json=body)
        assert first.status_code == 200 and first.json()["cleanup"]["banks"] == "complete"
        assert account.banks_removed == [("/item/remove", "access-sandbox-1")]

        # The erased vault's token is over, on this device and every other one.
        assert (await client.post("/reset/prepare")).status_code == 401
        receipt = await client.get(f"/reset/{body['operation_id']}")
        assert receipt.json()["completed_at"] == first.json()["completed_at"]
        assert receipt.json()["vault_replaced"] is False
    assert OTHER in await _owners(account, "vault_key_wrappers")

    # A late retry after a new vault exists returns the first outcome and erases nothing.
    async with account.pool.acquire() as conn:
        await conn.execute(
            "UPDATE vault_keys SET vault_status='active',vault_key_hash='new' WHERE user_id=$1",
            OWNER,
        )
        await conn.execute("INSERT INTO vault_key_wrappers VALUES($1,'passphrase')", OWNER)
    async with await _sign_in(account) as client:
        replay = await client.post("/reset", json=body)
    assert replay.json()["completed_at"] == first.json()["completed_at"]
    assert replay.json()["vault_replaced"] is True
    assert OWNER in await _owners(account, "vault_key_wrappers")
    assert len(account.banks_removed) == 1


async def test_two_devices_confirming_together_reset_once(account):
    service = AccountService()
    operation = (await asyncio.to_thread(service.prepare_reset, OWNER))["operation_id"]
    results = await asyncio.gather(*(service.reset_account(OWNER, operation) for _ in range(2)))
    assert [result["success"] for result in results] == [True, True]
    assert len({result["completed_at"] for result in results}) == 1
    assert sum(1 for result in results if result.get("replayed")) == 1


@pytest.mark.parametrize("sends_revision", [True, False])
@pytest.mark.parametrize(
    "vault,already_complete",
    # Without a vault or finished setup, the reset changes nothing here but the revision.
    [("old", True), ("old", False), (None, False)],
)
async def test_a_reset_between_the_check_and_the_write_still_wins(
    account, monkeypatch, sends_revision, vault, already_complete
):
    async with account.pool.acquire() as conn:
        await conn.execute(
            "UPDATE vault_keys SET vault_key_hash=$3,setup_state_updated_at=5,"
            "setup_completed=$2 WHERE user_id=$1",
            OWNER,
            already_complete,
            vault,
        )
    loop = asyncio.get_running_loop()
    service = VaultKeysService()
    ensure = service._ensure_user_row_sync
    reads = []

    def read_then_lose_the_race(user_id):
        row = ensure(user_id)
        if not reads:
            assert asyncio.run_coroutine_threadsafe(_reset(), loop).result(60)["success"] is True
        reads.append(row["vault_key_hash"])
        return row

    monkeypatch.setattr(service, "_ensure_user_row_sync", read_then_lose_the_race)
    if sends_revision:  # The first check sees this reset; without it, only the write can.
        monkeypatch.setattr(proof, "was_reset_after", _blind_once(proof.was_reset_after))
    with pytest.raises(ValueError, match="account reset since read"):
        await service.update_pre_vault_state(
            user_id=OWNER,
            setup_completed=True,
            expected_setup_state_updated_at=5 if sends_revision else None,
        )
    async with account.pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM vault_keys WHERE user_id=$1", OWNER)
    assert row["setup_completed"] is False and reads == [vault]


async def test_a_reset_during_a_retry_still_ends_the_write(account, monkeypatch):
    async with account.pool.acquire() as conn:
        await conn.execute(
            "UPDATE vault_keys SET vault_key_hash=NULL,setup_state_updated_at=5,"
            "setup_completed=false WHERE user_id=$1",
            OWNER,
        )
    loop = asyncio.get_running_loop()
    service = VaultKeysService()
    ensure = service._ensure_user_row_sync
    reads = []

    def on_loop(work):
        return asyncio.run_coroutine_threadsafe(work, loop).result(60)

    def read_between_other_writes(user_id):
        if len(reads) == 1:  # The reset lands after the lost write and before the next read.
            assert on_loop(_reset())["success"] is True
        row = ensure(user_id)
        reads.append(row["setup_state_updated_at"])
        if len(reads) == 1:  # An unrelated preference makes the first write lose.
            on_loop(
                VaultKeysService().update_pre_vault_state(user_id=OWNER, nav_setup_completed_at=7)
            )
        return row

    monkeypatch.setattr(service, "_ensure_user_row_sync", read_between_other_writes)
    with pytest.raises(ValueError, match="account reset since read"):
        await service.update_pre_vault_state(user_id=OWNER, setup_completed=True)
    async with account.pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM vault_keys WHERE user_id=$1", OWNER)
    assert row["setup_completed"] is False and len(reads) == 2


async def test_setup_writes_sent_together_are_all_kept(account):
    service = VaultKeysService()
    await asyncio.gather(
        service.update_pre_vault_state(user_id=OWNER, setup_completed=True),
        service.update_pre_vault_state(user_id=OWNER, nav_setup_completed_at=7),
        service.update_pre_vault_state(user_id=OWNER, setup_capability_ids=["calendar"]),
        service.update_pre_vault_state(user_id=OWNER, setup_capability_declined_ids=["finance"]),
    )
    async with account.pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM vault_keys WHERE user_id=$1", OWNER)
    assert row["setup_completed"] is True and row["nav_setup_completed_at"] == 7
    assert "calendar" in row["setup_capability_ids"]
    assert "finance" in row["setup_capability_declined_ids"]


def _blind_once(check):
    answers = [False]
    return lambda *args: answers.pop() if answers else check(*args)


async def test_a_late_setup_request_cannot_bring_the_erased_vault_back(account):
    vault = {
        "user_id": OWNER,
        "primary_method": "passphrase",
        "recovery_encrypted_vault_key": "cmVjb3Zlcnk=",
        "recovery_salt": "c2FsdA==",
        "recovery_iv": "aXY=",
        "wrappers": [
            {"method": "passphrase", "encrypted_vault_key": "a2V5", "salt": "c2E=", "iv": "aXY="}
        ],
    }
    async with account.pool.acquire() as conn:
        await conn.execute("UPDATE vault_keys SET vault_key_hash='b2xk' WHERE user_id=$1", OWNER)
    assert (await _reset())["success"] is True
    with pytest.raises(ValueError, match="account reset since read"):
        await VaultKeysService().setup_vault_state(vault_key_hash="b2xk", **vault)
    assert OWNER not in await _owners(account, "vault_key_wrappers")


@pytest.mark.parametrize(
    "sent,status",
    [
        ({"bank_access_tokens": [], "banks_listed": True}, "complete"),
        ({"bank_access_tokens": [], "banks_listed": False}, "unconfirmed"),
        ({"bank_access_tokens": []}, "unconfirmed"),
        (
            {"bank_access_tokens": ["access-sandbox-1", "bad token"], "banks_listed": True},
            "unconfirmed",
        ),
    ],
)
async def test_banks_are_only_done_when_the_whole_list_was_read(account, sent, status):
    async with await _sign_in(account) as client:
        operation_id = (await client.post("/reset/prepare")).json()["operation_id"]
        body = {"operation_id": operation_id, "confirmation": proof.RESET_CONFIRMATION, **sent}
        assert (await client.post("/reset", json=body)).json()["cleanup"]["banks"] == status


async def test_a_device_cannot_write_back_setup_it_read_before_the_reset(account):
    read_at = int(time.time() * 1000) - 1
    assert (await _reset())["success"] is True
    service = VaultKeysService()
    with pytest.raises(ValueError, match="account reset since read"):
        await service.update_pre_vault_state(
            user_id=OWNER, setup_completed=True, expected_setup_state_updated_at=read_at
        )
    async with account.pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM vault_keys WHERE user_id=$1", OWNER)
    assert row["setup_completed"] is False


@pytest.mark.parametrize("cause", ["cloud", "upload"])
async def test_a_refused_reset_keeps_files_banks_and_data(account, monkeypatch, cause):
    async with account.pool.acquire() as conn:
        await conn.execute(
            """INSERT INTO shared_files_storage(user_id,bucket,prefix,writes)
               VALUES($1,'synthetic-bucket',$2,$3::jsonb)""",
            OWNER,
            registry.owner_prefix(OWNER),
            json.dumps({"op": {"state": "inflight"}} if cause == "upload" else {}),
        )

    async def settled(_row):
        return None

    async def never(*_args):
        raise AssertionError("a refused reset must not erase stored files")

    monkeypatch.setattr("hushh_mcp.services.shared_files.reconciliation.reconcile", settled)
    monkeypatch.setattr(erasure, "erase_objects", never)
    async with await _sign_in(account) as client:
        prepared = (await client.post("/reset/prepare")).json()
        if cause == "cloud":  # Set up after confirming, so only the reset can see it.
            async with account.pool.acquire() as conn:
                await conn.execute(
                    """UPDATE personal_agent_registry SET backend='gcp',
                       deployment_target='user_gcp', user_cloud_project='owner-project',
                       backend_metadata='{}' WHERE user_id=$1""",
                    OWNER,
                )
        refused = await client.post(
            "/reset",
            json={
                "operation_id": prepared["operation_id"],
                "confirmation": proof.RESET_CONFIRMATION,
                "bank_access_tokens": ["access-sandbox-1"],
            },
        )
        assert refused.status_code == 409
        assert refused.json()["detail"]["code"] == (
            PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE if cause == "cloud" else proof.RESET_FILES_BUSY
        )
        if cause == "cloud":  # And the next attempt is refused before confirming.
            again = await client.post("/reset/prepare")
            assert again.json()["detail"]["code"] == PERSONAL_AGENT_DEPROVISION_REQUIRED_CODE
    await _assert_untouched(account)
    assert (await registry.resource(OWNER))["state"] == "active"


async def test_unfinished_file_erasure_stays_recorded_until_the_worker_finishes(
    account, monkeypatch
):
    async with account.pool.acquire() as conn:
        library = await conn.fetchval(
            """INSERT INTO shared_files_storage(user_id,bucket,prefix,bucket_admission)
               VALUES($1,'synthetic-bucket',$2,'{}'::jsonb) RETURNING library_id""",
            OWNER,
            registry.owner_prefix(OWNER),
        )

    async def held(*_args):
        # The account is already reset; only stored files are left.
        assert OWNER not in await _owners(account, "pkm_data")
        raise FilesRefused("FILES_ERASURE_RETENTION_PENDING", 409)

    async def finished(*_args):
        return {}

    monkeypatch.setattr(erasure, "GcsObjectStore", lambda _bucket: object())
    monkeypatch.setattr(erasure, "erase_objects", held)
    first = await _reset()
    assert first["success"] is True and first["cleanup"]["files"] == "pending"
    assert not {"files_library", "erased_vault"} & set(first)
    left = await registry.resource(OWNER)
    assert left["state"] == "erasing" and left["library_id"] == library

    read = partial(
        asyncio.to_thread, AccountService().read_reset_receipt, OWNER, first["operation_id"]
    )
    assert (await read())["cleanup_now"]["files"] == "pending"

    monkeypatch.setattr(erasure, "erase_objects", finished)
    monkeypatch.setattr(reset_files, "_RETRY_SECONDS", -1)
    await reset_files.drain_library_purges()
    assert await registry.resource(OWNER) is None
    settled = await read()
    assert settled["cleanup"]["files"] == "pending"  # The receipt is what was true then.
    assert settled["cleanup_now"]["files"] == "complete"


async def test_a_late_purge_never_touches_a_newer_library(account, monkeypatch):
    async def never(*_args):
        raise AssertionError("another library must not be erased")

    monkeypatch.setattr(erasure, "erase_objects", never)
    async with account.pool.acquire() as conn:
        await conn.execute(
            "INSERT INTO shared_files_storage(user_id,bucket,prefix) VALUES($1,'bucket',$2)",
            OWNER,
            registry.owner_prefix(OWNER),
        )
    await reset_files.purge_library(OWNER, "00000000-0000-4000-8000-000000000000")
    assert (await registry.resource(OWNER))["state"] == "active"


async def test_reset_serializes_named_sharing_and_preserves_peer_audit(account, monkeypatch):
    from threading import Event

    from hushh_mcp.services.information_exchange.secret_audit_ledger import (
        append_secret_audit_row,
        verify_secret_audit_rows,
    )
    from hushh_mcp.services.information_exchange.secret_share_authority import SecretShareAuthority
    from tests.test_information_exchange_read_queries_pg import (
        LOGIN,
        MIGRATIONS,
        ExchangeError,
        _login_share,
    )

    key = b"fixture-only"
    monkeypatch.setattr(
        "hushh_mcp.services.account_connection_sharing_erasure.resolve_audit_hmac_key", lambda: key
    )

    async def get_pool():
        return account.pool

    shares = SecretShareAuthority(pool_getter=get_pool, hmac_key=key)
    async with account.pool.acquire() as conn:
        await conn.execute(
            (MIGRATIONS / "470_information_exchange_and_secret_shares.sql").read_text()
        )
        await conn.execute("""
            CREATE TABLE connections (id int, user_a_id text, user_b_id text, status text);
            CREATE TABLE direct_message_blocks (blocker_user_id text, blocked_user_id text)
        """)
        await conn.execute(
            "INSERT INTO connections VALUES(1,$1,$2,'active')", *sorted((OWNER, OTHER))
        )
        await shares.create_share(owner_user_id=OTHER, payload=_login_share(OWNER))
        link = await shares.create_share(
            owner_user_id=OTHER,
            payload=_login_share().model_copy(
                update={
                    "share_mode": "fragment_link",
                    "recipient_user_id": None,
                    "wrapped_key_b64": None,
                    "recipient_key_id": None,
                    "recipient_key_fingerprint": None,
                }
            ),
        )
        for actor in (OWNER, "another_viewer", OTHER):
            await append_secret_audit_row(
                conn,
                share_id=link["share_id"],
                owner_user_id=OTHER,
                secret_id=LOGIN,
                actor_user_id=actor,
                action="revealed",
                hmac_key=key,
            )

    entered, proceed = Event(), Event()
    clear = AccountService._clear_user_data_tables

    def pause(service, *args, **kwargs):
        entered.set()
        assert proceed.wait(5)
        return clear(service, *args, **kwargs)

    monkeypatch.setattr(AccountService, "_clear_user_data_tables", pause)
    resetting = asyncio.create_task(_reset())
    try:
        assert await asyncio.to_thread(entered.wait, 5)
        async with account.pool.acquire() as writer, writer.transaction():
            pending = asyncio.create_task(
                shares.create_share(owner_user_id=OTHER, payload=_login_share(OWNER), conn=writer)
            )
            try:
                async with asyncio.timeout(3):
                    while not pending.done() and not await account.pool.fetchval(
                        "SELECT cardinality(pg_blocking_pids($1))", writer.get_server_pid()
                    ):
                        await asyncio.sleep(0.01)
            finally:
                proceed.set()
            with pytest.raises(ExchangeError, match="secret_share_connection_required"):
                await pending
    finally:
        proceed.set()
        result = await resetting
    assert result["success"], result
    assert (
        await account.pool.fetchval("SELECT count(*) FROM information_exchange_secret_shares") == 1
    )
    rows = await account.pool.fetch(
        "SELECT * FROM information_exchange_secret_share_audit ORDER BY seq"
    )
    assert [row["actor_user_id"] for row in rows] == [
        OTHER,
        "fragment_link_recipient",
        "another_viewer",
        OTHER,
    ]
    assert verify_secret_audit_rows(rows, hmac_key=key)["valid"]


async def test_reset_drops_unverifiable_audit_chain_after_key_rotation(account, monkeypatch):
    """A rotated audit HMAC key must never block a viewer's account reset or deletion."""
    from hushh_mcp.services.information_exchange.secret_audit_ledger import (
        append_secret_audit_row,
    )
    from hushh_mcp.services.information_exchange.secret_share_authority import SecretShareAuthority
    from tests.test_information_exchange_read_queries_pg import LOGIN, MIGRATIONS, _login_share

    old_key = b"old-audit-key"
    new_key = b"rotated-audit-key"

    async def get_pool():
        return account.pool

    shares = SecretShareAuthority(pool_getter=get_pool, hmac_key=old_key)
    async with account.pool.acquire() as conn:
        await conn.execute(
            (MIGRATIONS / "470_information_exchange_and_secret_shares.sql").read_text()
        )
        await conn.execute(
            "TRUNCATE information_exchange_secret_shares, information_exchange_envelopes CASCADE"
        )
        link = await shares.create_share(
            owner_user_id=OTHER,
            payload=_login_share().model_copy(
                update={
                    "share_mode": "fragment_link",
                    "recipient_user_id": None,
                    "wrapped_key_b64": None,
                    "recipient_key_id": None,
                    "recipient_key_fingerprint": None,
                }
            ),
        )
        await append_secret_audit_row(
            conn,
            share_id=link["share_id"],
            owner_user_id=OTHER,
            secret_id=LOGIN,
            actor_user_id=OWNER,
            action="revealed",
            hmac_key=old_key,
        )

    monkeypatch.setattr(
        "hushh_mcp.services.account_connection_sharing_erasure.resolve_audit_hmac_key",
        lambda: new_key,
    )
    result = await _reset()
    assert result["success"], result
    assert (
        await account.pool.fetchval(
            "SELECT count(*) FROM information_exchange_secret_shares WHERE share_id = $1",
            link["share_id"],
        )
        == 1
    )
    assert (
        await account.pool.fetchval(
            "SELECT count(*) FROM information_exchange_secret_share_audit WHERE share_id = $1",
            link["share_id"],
        )
        == 0
    )


async def test_reset_deletes_orphaned_fragment_share_of_tombstoned_owner(account, monkeypatch):
    """If a fragment link's owner is already tombstoned, viewer erasure removes the share cleanly."""
    from hushh_mcp.services.account_deletion_lifecycle_service import (
        account_deletion_phone_digest,
        account_deletion_user_hash,
    )
    from hushh_mcp.services.information_exchange.secret_audit_ledger import (
        append_secret_audit_row,
    )
    from hushh_mcp.services.information_exchange.secret_share_authority import SecretShareAuthority
    from tests.test_information_exchange_read_queries_pg import LOGIN, MIGRATIONS, _login_share

    key = b"fixture-only"
    monkeypatch.setattr(
        "hushh_mcp.services.account_connection_sharing_erasure.resolve_audit_hmac_key", lambda: key
    )

    async def get_pool():
        return account.pool

    shares = SecretShareAuthority(pool_getter=get_pool, hmac_key=key)
    async with account.pool.acquire() as conn:
        await conn.execute(
            (MIGRATIONS / "470_information_exchange_and_secret_shares.sql").read_text()
        )
        await conn.execute(
            "TRUNCATE information_exchange_secret_shares, information_exchange_envelopes CASCADE"
        )
        link = await shares.create_share(
            owner_user_id=OTHER,
            payload=_login_share().model_copy(
                update={
                    "share_mode": "fragment_link",
                    "recipient_user_id": None,
                    "wrapped_key_b64": None,
                    "recipient_key_id": None,
                    "recipient_key_fingerprint": None,
                }
            ),
        )
        await append_secret_audit_row(
            conn,
            share_id=link["share_id"],
            owner_user_id=OTHER,
            secret_id=LOGIN,
            actor_user_id=OWNER,
            action="revealed",
            hmac_key=key,
        )
        await conn.execute(
            """INSERT INTO account_deletion_tombstones(user_id_hash, cleanup_intent_kind,
               expected_phone_digest, firebase_uid) VALUES ($1, 'phone_orphan', $2, $3)
               ON CONFLICT (user_id_hash) DO NOTHING""",
            account_deletion_user_hash(OTHER),
            account_deletion_phone_digest(PHONE),
            OTHER,
        )

    try:
        result = await _reset()
        assert result["success"], result
        assert (
            await account.pool.fetchval(
                "SELECT count(*) FROM information_exchange_secret_shares WHERE share_id = $1",
                link["share_id"],
            )
            == 0
        )
        assert (
            await account.pool.fetchval(
                "SELECT count(*) FROM information_exchange_secret_share_audit WHERE share_id = $1",
                link["share_id"],
            )
            == 0
        )
    finally:
        async with account.pool.acquire() as conn:
            await conn.execute(
                "DELETE FROM account_deletion_tombstones WHERE user_id_hash = $1",
                account_deletion_user_hash(OTHER),
            )


async def test_concurrent_resets_with_mutual_fragment_links_and_envelope_race(account, monkeypatch):
    """Concurrent resets with mutual fragment links never deadlock, and envelope sealing serializes."""
    from hushh_mcp.services.information_exchange.contracts import (
        EnvelopeAllowRequest,
        ExchangeError,
    )
    from hushh_mcp.services.information_exchange.envelope_escrow import EnvelopeEscrowService
    from hushh_mcp.services.information_exchange.secret_audit_ledger import (
        append_secret_audit_row,
    )
    from hushh_mcp.services.information_exchange.secret_share_authority import SecretShareAuthority
    from tests.test_information_exchange_read_queries_pg import (
        LOGIN,
        MIGRATIONS,
        SEALED,
        _login_share,
    )

    key = b"fixture-only"
    monkeypatch.setattr(
        "hushh_mcp.services.account_connection_sharing_erasure.resolve_audit_hmac_key", lambda: key
    )

    async def get_pool():
        return account.pool

    shares = SecretShareAuthority(pool_getter=get_pool, hmac_key=key)
    escrow = EnvelopeEscrowService(pool_getter=get_pool)
    async with account.pool.acquire() as conn:
        await conn.execute(
            (MIGRATIONS / "470_information_exchange_and_secret_shares.sql").read_text()
        )
        await conn.execute(
            "TRUNCATE information_exchange_secret_shares, information_exchange_envelopes CASCADE"
        )
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS connections (id int, user_a_id text, user_b_id text, status text);
            CREATE TABLE IF NOT EXISTS direct_message_blocks (blocker_user_id text, blocked_user_id text);
            TRUNCATE connections, direct_message_blocks
        """)
        await conn.execute(
            "INSERT INTO connections VALUES(1,$1,$2,'active')", *sorted((OWNER, OTHER))
        )
        link_from_owner = await shares.create_share(
            owner_user_id=OWNER,
            payload=_login_share().model_copy(
                update={
                    "share_mode": "fragment_link",
                    "recipient_user_id": None,
                    "wrapped_key_b64": None,
                    "recipient_key_id": None,
                    "recipient_key_fingerprint": None,
                }
            ),
        )
        link_from_other = await shares.create_share(
            owner_user_id=OTHER,
            payload=_login_share().model_copy(
                update={
                    "share_mode": "fragment_link",
                    "recipient_user_id": None,
                    "wrapped_key_b64": None,
                    "recipient_key_id": None,
                    "recipient_key_fingerprint": None,
                }
            ),
        )
        await append_secret_audit_row(
            conn,
            share_id=link_from_owner["share_id"],
            owner_user_id=OWNER,
            secret_id=LOGIN,
            actor_user_id=OTHER,
            action="revealed",
            hmac_key=key,
        )
        await append_secret_audit_row(
            conn,
            share_id=link_from_other["share_id"],
            owner_user_id=OTHER,
            secret_id=LOGIN,
            actor_user_id=OWNER,
            action="revealed",
            hmac_key=key,
        )

    other_op = AccountService().prepare_reset(OTHER)["operation_id"]
    owner_res, other_res = await asyncio.gather(
        _reset(),
        AccountService().reset_account(OTHER, other_op, banks_listed=True),
    )
    assert owner_res["success"], owner_res
    assert other_res["success"], other_res
    assert (
        await account.pool.fetchval("SELECT count(*) FROM information_exchange_secret_shares") == 0
    )
    assert (
        await account.pool.fetchval("SELECT count(*) FROM information_exchange_secret_share_audit")
        == 0
    )
    # After reset removes connections, sealing an envelope for the disconnected peer is refused.
    with pytest.raises(ExchangeError, match="envelope_connection_required"):
        await escrow.allow_and_seal(
            owner_user_id=OTHER,
            payload=EnvelopeAllowRequest(
                request_id="post_reset_envelope",
                recipient_user_id=OWNER,
                exchange_kind="personal_details",
                scope="attr.identity.name",
                recipient_key_id="key_owner",
                recipient_key_fingerprint="f" * 64,
                wrapped_key_b64=SEALED,
                artifacts=[
                    {
                        "artifact_id": "artifact_1",
                        "name": "Details",
                        "mime_type": "application/json",
                        "ciphertext_b64": SEALED,
                        "iv_b64": "MTIzNDU2Nzg5MDEy",
                        "ciphertext_sha256": "d" * 64,
                        "source_sha256": "e" * 64,
                        "plaintext_bytes": 16,
                    }
                ],
            ),
        )
