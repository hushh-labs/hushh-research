"""Real PostgreSQL ordering for renewable private-agent consent authority."""

from __future__ import annotations

# ruff: noqa: S106, S107 -- synthetic ledger labels, never usable credentials.
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import AsyncMock

import psycopg2
import pytest

from tests.pkm_conformance import postgres_harness
from tests.pkm_conformance.postgres_harness import TempPostgres, find_pg_bin

pytestmark = pytest.mark.skipif(find_pg_bin() is None, reason="PostgreSQL binaries unavailable")
ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "db/migrations/parked/915_personal_agent_renewal_authority.sql"


@pytest.fixture
def pg(monkeypatch):
    monkeypatch.setattr(postgres_harness, "MIGRATIONS", [])
    server = TempPostgres()
    try:
        server.start()
        schema = (ROOT / "db/legacy/init_legacy_schema.sql").read_text()
        table = schema.split("CREATE TABLE IF NOT EXISTS consent_audit (", 1)[1].split(";", 1)[0]
        server.execute("CREATE TABLE IF NOT EXISTS consent_audit (" + table)
        server.execute("CREATE TABLE IF NOT EXISTS actor_profiles (user_id TEXT PRIMARY KEY)")
        server.apply_file(ROOT / "db/migrations/201_account_deletion_tombstones.sql")
        server.apply_file(MIGRATION)
        yield server
    finally:
        server.stop()


def event(
    action="CONSENT_GRANTED", *, automatic=True, owner="synthetic-owner", token="grant", **extra
):
    return {
        "user_id": owner,
        "agent_id": "personal_agent",
        "scope": "pkm.read",
        "action": action,
        "token_id": token,
        "issued_at": 100,
        "metadata": json.dumps({"automatic_renewal": automatic}),
        **extra,
    }


def insert(conn, item, *, renewal=False):
    with conn.cursor() as cursor:
        if renewal:
            cursor.execute(
                "SELECT id FROM insert_personal_agent_renewal(%s::jsonb)", (json.dumps(item),)
            )
        else:
            cursor.execute(
                """INSERT INTO consent_audit
                   (user_id,agent_id,scope,action,token_id,issued_at,expires_at,metadata)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s::jsonb) RETURNING id""",
                tuple(
                    item.get(k)
                    for k in (
                        "user_id",
                        "agent_id",
                        "scope",
                        "action",
                        "token_id",
                        "issued_at",
                        "expires_at",
                        "metadata",
                    )
                ),
            )
        return cursor.fetchone()[0]


def connect(pg, **kwargs):
    return psycopg2.connect(
        host=str(pg.dir), port=pg.port, user="hushh", dbname="postgres", **kwargs
    )


@pytest.mark.parametrize("denial", ["REVOKED", "CONSENT_DENIED"])
def test_revocation_blocks_renewal_until_explicit_reapproval(pg, denial):
    with connect(pg) as conn:
        insert(conn, event(), renewal=True)
        insert(conn, event(denial, token="denial"))
    with connect(pg) as conn, pytest.raises(psycopg2.errors.InsufficientPrivilege):
        insert(conn, event(token="replacement"), renewal=True)
    with connect(pg) as conn:
        insert(conn, event(automatic=False, token="owner-approved"))
        insert(conn, event(token="renewed"), renewal=True)
    assert pg.execute("SELECT token_id FROM consent_audit ORDER BY issued_at DESC LIMIT 1") == [
        ("renewed",)
    ]


def test_expiry_is_renewable_but_stale_expiry_cannot_override_revoke(pg):
    expiry = json.dumps({"reason": "expired", "source": "consent_revocation_worker"})
    with connect(pg) as conn:
        insert(conn, event(expires_at=1), renewal=True)
        insert(conn, event("REVOKED", expires_at=1, metadata=expiry))
        insert(conn, event(token="renewed", expires_at=1), renewal=True)
        insert(conn, event("REVOKED", token="owner-revoke"))
    with connect(pg) as conn, pytest.raises(psycopg2.errors.SerializationFailure):
        insert(conn, event("REVOKED", token="renewed", expires_at=1, metadata=expiry))
    with connect(pg) as conn, pytest.raises(psycopg2.errors.InsufficientPrivilege):
        insert(conn, event(token="resurrected"), renewal=True)


def test_missing_guard_refuses_instead_of_using_plain_insert(pg):
    pg.execute("ALTER TABLE consent_audit DISABLE TRIGGER zz_personal_agent_renewal_authority")
    with connect(pg) as conn, pytest.raises(psycopg2.errors.InsufficientPrivilege):
        insert(conn, event(), renewal=True)
    assert pg.execute("SELECT count(*) FROM consent_audit") == [(0,)]


@pytest.mark.parametrize("account_deletion", [False, True])
def test_inflight_revocation_serializes_renewal_without_affecting_another_owner(
    pg, account_deletion
):
    pg.execute("INSERT INTO actor_profiles(user_id) VALUES ('synthetic-owner')")
    with connect(pg) as conn:
        insert(conn, event(), renewal=True)
    revoker = connect(pg)
    started = Event()
    pool = ThreadPoolExecutor(max_workers=1)
    try:
        if account_deletion:
            with revoker.cursor() as cursor:
                cursor.execute("DELETE FROM actor_profiles WHERE user_id='synthetic-owner'")
        else:
            insert(revoker, event("REVOKED", token="owner-revoke"))

        def renew():
            with connect(pg, application_name="private-renewal-race") as conn:
                started.set()
                error = (
                    psycopg2.errors.CheckViolation
                    if account_deletion
                    else psycopg2.errors.InsufficientPrivilege
                )
                with pytest.raises(error):
                    insert(conn, event(token="racing-renewal"), renewal=True)

        result = pool.submit(renew)
        assert started.wait(5)
        deadline = time.monotonic() + 5
        while not pg.execute(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name='private-renewal-race' AND wait_event_type='Lock')"
        )[0][0]:
            assert time.monotonic() < deadline, "renewal never reached the lock"
            time.sleep(0.01)
        with connect(pg) as conn:
            insert(conn, event(owner="other-owner"), renewal=True)
        revoker.commit()
        result.result(timeout=5)
    finally:
        revoker.rollback()
        revoker.close()
        pool.shutdown(wait=True)
    assert pg.execute("SELECT count(*) FROM consent_audit WHERE token_id='racing-renewal'") == [
        (0,)
    ]


@pytest.mark.asyncio
async def test_existing_ledger_adapter_uses_guard_and_receipts_persisted_order(pg, monkeypatch):
    from sqlalchemy import create_engine, text

    from hushh_mcp.services import consent_audit_chain_service
    from hushh_mcp.services.consent_db import ConsentDBService

    engine = create_engine(f"postgresql+psycopg2://hushh@/postgres?host={pg.dir}&port={pg.port}")

    class Database:
        def execute_raw(self, sql, params):
            with engine.begin() as conn:
                return SimpleNamespace(
                    data=[dict(row) for row in conn.execute(text(sql), params).mappings()]
                )

        def table(self, _name):
            raise AssertionError("automatic issuance must not fall back to ordinary INSERT")

    receipt = AsyncMock()
    monkeypatch.setattr(consent_audit_chain_service, "append_consent_receipt_safe", receipt)
    ledger = ConsentDBService()
    monkeypatch.setattr(ledger, "_get_db", lambda: Database())
    args = dict(
        user_id="synthetic-owner",
        agent_id="personal_agent",
        scope="pkm.read",
        action="CONSENT_GRANTED",
        token_id="synthetic-token",
        metadata={"automatic_renewal": True},
    )
    try:
        await ledger.insert_event(**args)
        saved = pg.execute("SELECT issued_at FROM consent_audit WHERE token_id='synthetic-token'")[
            0
        ][0]
        assert receipt.call_args.kwargs["issued_at_ms"] == saved
        with connect(pg) as conn:
            insert(conn, event("REVOKED", token="owner-revoke"))
        receipt.reset_mock()
        with pytest.raises(PermissionError, match="renewal authority unavailable"):
            await ledger.insert_event(**args)
        receipt.assert_not_awaited()
        assert pg.execute(
            "SELECT count(*) FROM consent_audit WHERE token_id='synthetic-token'"
        ) == [(1,)]
    finally:
        engine.dispose()


@pytest.mark.asyncio
async def test_denial_cannot_reuse_an_older_unexpired_grant(pg, monkeypatch):
    from sqlalchemy import create_engine

    from db.db_client import DatabaseClient
    from hushh_mcp.services import personal_agent_grant_service as grants
    from hushh_mcp.services.consent_db import ConsentDBService

    expiry = int(time.time() * 1000) + 86400000
    with connect(pg) as conn:
        insert(conn, event(token="old", expires_at=expiry), renewal=True)
        insert(conn, event("CONSENT_DENIED", token="denial"))
    engine = create_engine(f"postgresql+psycopg2://hushh@/postgres?host={pg.dir}&port={pg.port}")
    ledger = ConsentDBService()
    monkeypatch.setattr(ledger, "_get_db", lambda: DatabaseClient(engine))
    monkeypatch.setattr(grants, "personal_agent_enabled", lambda: True)
    monkeypatch.setattr(
        grants, "issue_token", lambda **_: SimpleNamespace(token="candidate", expires_at=expiry)
    )
    validator = AsyncMock(return_value=(True, None, object()))
    try:
        assert (
            await ledger.get_active_tokens(
                "synthetic-owner", agent_id="personal_agent", scope="pkm.read"
            )
            == []
        )
        assert not await ledger.is_token_active(
            "synthetic-owner", "pkm.read", "personal_agent", token_id="old"
        )
        with pytest.raises(PermissionError, match="renewal authority unavailable"):
            await grants.PersonalAgentGrantService().issue_or_reuse_standing_pkm_read(
                "synthetic-owner",
                ledger=ledger,
                lookup=ledger.get_active_tokens,
                validator=validator,
            )
        validator.assert_not_awaited()
        assert pg.execute("SELECT count(*) FROM consent_audit WHERE token_id='candidate'") == [(0,)]
    finally:
        engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("later_insert_issued_at", [100, 200])
async def test_historical_event_order_uses_timestamp_then_id(
    pg, monkeypatch, later_insert_issued_at
):
    from sqlalchemy import create_engine

    from db.db_client import DatabaseClient
    from hushh_mcp.services.consent_db import ConsentDBService

    # Legacy/imported rows need not have timestamps increasing with insertion id.
    # Updating fixtures bypasses the new INSERT guard's monotonic timestamp rule.
    with connect(pg) as conn:
        insert(conn, event(token="grant", expires_at=int(time.time() * 1000) + 86400000))
        insert(conn, event("CONSENT_DENIED", token="denial"))
        with conn.cursor() as cursor:
            cursor.execute("UPDATE consent_audit SET issued_at=200 WHERE token_id='grant'")
            cursor.execute(
                "UPDATE consent_audit SET issued_at=%s WHERE token_id='denial'",
                (later_insert_issued_at,),
            )
    engine = create_engine(f"postgresql+psycopg2://hushh@/postgres?host={pg.dir}&port={pg.port}")
    ledger = ConsentDBService()
    monkeypatch.setattr(ledger, "_get_db", lambda: DatabaseClient(engine))
    try:
        active = await ledger.get_active_tokens(
            "synthetic-owner", agent_id="personal_agent", scope="pkm.read"
        )
        assert bool(active) is (later_insert_issued_at < 200)
        assert await ledger.is_token_active(
            "synthetic-owner", "pkm.read", "personal_agent", token_id="grant"
        ) is (later_insert_issued_at < 200)
    finally:
        engine.dispose()


def test_erasure_reservation_blocks_grants_and_registry_replacement(pg):
    pg.apply_file(ROOT / "db/migrations/parked/900_personal_agent_registry.sql")
    pg.apply_file(ROOT / "db/migrations/parked/912_personal_agent_status_migrating.sql")
    pg.apply_file(ROOT / "db/migrations/parked/916_personal_agent_erasure_admission.sql")
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status,external_agent_id,backend_metadata) VALUES ('synthetic-owner','ha1_erasure','provisioned','pod-service','{\"serviceUid\":\"incarnation\",\"upgradeLease\":\"synthetic|operation|synthetic/target\"}')"
    )
    receipt = pg.execute("SELECT reserve_personal_agent_erasure('synthetic-owner','attempt-one')")[
        0
    ][0]
    assert receipt["phase"] == "reserved"
    assert (
        receipt["registrySnapshot"]["backend_metadata"]["upgradeLease"]
        == "synthetic|operation|synthetic/target"
    )
    assert (
        pg.execute("SELECT reserve_personal_agent_erasure('synthetic-owner','attempt-two')")[0][0]
        == receipt
    )
    assert pg.execute(
        "SELECT status FROM personal_agent_registry WHERE user_id='synthetic-owner'"
    ) == [("suspended",)]
    for statement in (
        "UPDATE personal_agent_registry SET status='provisioned' WHERE user_id='synthetic-owner'",
        "UPDATE personal_agent_registry SET backend_metadata='{}' WHERE user_id='synthetic-owner'",
        "DELETE FROM personal_agent_registry WHERE user_id='synthetic-owner'",
    ):
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            pg.execute(statement)
    for automatic in (True, False):
        with connect(pg) as conn, pytest.raises(psycopg2.errors.InsufficientPrivilege):
            insert(conn, event(automatic=automatic), renewal=automatic)
    # Revocation and other owners remain admitted through existing authority.
    with connect(pg) as conn:
        insert(conn, event("REVOKED"))
        insert(conn, event(owner="another-owner"), renewal=True)

    ack = {
        "version": 1,
        "generation": 4,
        "serviceUid": "incarnation",
        "service": "pod-service",
        "attemptId": hashlib.sha256(b"synthetic|operation|synthetic/target").hexdigest(),
        "image": "synthetic/image",
        "targetImage": "synthetic/target",
    }
    retain_sql = "SELECT retain_erasure_upgrade_ack('synthetic-owner',%s,%s::jsonb)"
    assert pg.execute(retain_sql, ("foreign-token", json.dumps(ack))) == [(False,)]
    assert pg.execute(retain_sql, ("synthetic|operation|synthetic/target", json.dumps(ack))) == [
        (True,)
    ]
    assert pg.execute(retain_sql, ("synthetic|operation|synthetic/target", json.dumps(ack))) == [
        (True,)
    ]
    assert pg.execute(
        retain_sql, ("synthetic|operation|synthetic/target", json.dumps({**ack, "generation": 5}))
    ) == [(False,)]
    saved = pg.execute(
        "SELECT status,backend_metadata->'erasure' FROM personal_agent_registry WHERE user_id='synthetic-owner'"
    )[0]
    assert saved[0] == "suspended"
    assert saved[1] == {**receipt, "lateUpgradeAcknowledgement": ack}

    pg.execute(
        "ALTER TABLE personal_agent_registry DISABLE TRIGGER zz_personal_agent_erasure_registry"
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege, match="guards unavailable"):
        pg.execute("SELECT reserve_personal_agent_erasure('synthetic-owner','attempt-three')")


@pytest.mark.parametrize("writer", ["grant", "registry"])
def test_erasure_reservation_serializes_concurrent_owner_writers(pg, writer):
    pg.apply_file(ROOT / "db/migrations/parked/900_personal_agent_registry.sql")
    pg.apply_file(ROOT / "db/migrations/parked/912_personal_agent_status_migrating.sql")
    pg.apply_file(ROOT / "db/migrations/parked/916_personal_agent_erasure_admission.sql")
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status) VALUES ('synthetic-owner','ha1_erasure','provisioned')"
    )
    reserver = connect(pg)
    pool = ThreadPoolExecutor(max_workers=1)
    try:
        with reserver.cursor() as cursor:
            cursor.execute("SELECT reserve_personal_agent_erasure('synthetic-owner','attempt')")

        def write():
            with connect(pg, application_name="synthetic-erasure-race") as conn:
                if writer == "grant":
                    insert(conn, event(automatic=False))
                else:
                    with conn.cursor() as cursor:
                        cursor.execute(
                            "UPDATE personal_agent_registry SET status='provisioning' WHERE user_id='synthetic-owner'"
                        )

        future = pool.submit(write)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if pg.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE application_name='synthetic-erasure-race' AND wait_event_type='Lock'"
            )[0][0]:
                break
            time.sleep(0.02)
        else:
            pytest.fail("concurrent writer did not reach the reservation lock")
        reserver.commit()
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            future.result(timeout=5)
    finally:
        reserver.rollback()
        reserver.close()
        pool.shutdown(wait=True)


@pytest.fixture
def provision_pg(pg):
    for name in (
        "900_personal_agent_registry.sql",
        "905_personal_agent_liveness.sql",
        "906_personal_agent_user_cloud.sql",
        "907_pod_lifecycle_events.sql",
        "908_personal_agent_tombstone_metadata.sql",
        "911_pod_migration_jobs.sql",
        "912_personal_agent_status_migrating.sql",
        "914_personal_agent_billing_space_id.sql",
        "916_personal_agent_erasure_admission.sql",
        "917_personal_agent_provision_admission.sql",
    ):
        pg.apply_file(ROOT / "db/migrations/parked" / name)
    return pg


def test_late_files_upgrade_receipt_preserves_inventory_without_reopening_erasure(provision_pg):
    from copy import deepcopy

    from hushh_mcp.services.pod_files.capability_bootstrap import FilesCapabilityBootstrap
    from hushh_mcp.services.pod_files.capability_checkpoint import extend_inventory
    from hushh_mcp.services.pod_files.capability_update import plan_from_observation
    from hushh_mcp.services.pod_files.provisioning import queue_creation_observation
    from tests.test_pod_files_provisioning import legacy_files_fixture

    pg = provision_pg
    pg.apply_file(ROOT / "db/migrations/parked/909_byoc_setup_jobs.sql")
    for path in sorted((ROOT / "db/migrations/parked").glob("*.sql")):
        if 918 <= int(path.name.split("_", 1)[0]) <= 943:
            pg.apply_file(path)
    rollback = (
        ROOT / "db/migrations/rollback/943_personal_agent_files_upgrade_evidence.rollback.sql"
    )
    pg.apply_file(rollback)
    assert (
        pg.execute("SELECT to_regprocedure('public.files_upgrade_admission_ready()')")[0][0] is None
    )
    pg.apply_file(ROOT / "db/migrations/parked/943_personal_agent_files_upgrade_evidence.sql")
    assert pg.execute("SELECT files_upgrade_admission_ready()")[0][0] is True
    row, image, service = legacy_files_fixture()
    plan = plan_from_observation(row, image, service)
    calls = FilesCapabilityBootstrap(capability=plan).plan_calls(plan.substrate_plan())
    queue_index = next(i for i, call in enumerate(calls) if call["step"] == "files_queue")
    prefix = [{"step": call["step"], "status": 200, "ok": True} for call in calls[:queue_index]]
    intent = {
        "version": 1,
        "planDigest": plan.digest,
        "operationId": "op-one",
        "attemptId": hashlib.sha256(b"synthetic-lease").hexdigest(),
        "phase": "intent",
        "step": "files_queue",
        "completed": prefix,
    }
    queue = calls[queue_index]["body"]
    resource = {
        "type": "cloud_tasks_queue",
        "id": queue["name"].rsplit("/", 1)[-1],
        "disposition": "created",
        "identity": queue_creation_observation(queue, queue["name"]),
    }
    observation = {
        **intent,
        "phase": "observed",
        "completed": [
            *prefix,
            {"step": "files_queue", "status": 200, "ok": True, "resourceObservation": resource},
        ],
    }
    inventory = extend_inventory(row["backend_metadata"]["substrateReceipt"], plan, prefix)
    row["backend_metadata"].update(
        substrateReceipt=inventory,
        upgradeLease="synthetic-lease",
        filesUpgradeCheckpoint=intent,
        upgradeApproval={
            "capabilityPlan": plan.model_dump(),
            "capabilityPlanDigest": plan.digest,
            "operationId": "op-one",
            "targetImage": image,
        },
    )
    reservation = {
        "ownerId": row["user_id"],
        "hushhId": row["hushh_id"],
        "attemptId": "erase-one",
        "registrySnapshot": row,
        "phase": "reserved",
        "version": 1,
    }

    def valid(value):
        return pg.execute(
            "SELECT valid_erasure_files_upgrade_observation(%s::jsonb,%s::jsonb)",
            (json.dumps(reservation), json.dumps(value)),
        )[0][0]

    assert valid(observation) is True
    for altered in (
        {**observation, "attemptId": "0" * 64},
        {**observation, "completed": observation["completed"] * 2},
        {**observation, "extra": "not permitted"},
    ):
        assert valid(altered) is False
    foreign = deepcopy(observation)
    foreign["completed"][-1]["resourceObservation"]["identity"]["name"] += "-foreign"
    assert valid(foreign) is False
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status,backend_metadata) VALUES (%s,%s,'suspended',%s::jsonb)",
        (row["user_id"], row["hushh_id"], json.dumps({"erasure": reservation})),
    )

    def retain(value):
        return pg.execute(
            "SELECT retain_erasure_files_upgrade_observation(%s,%s,%s::jsonb)",
            (row["user_id"], "synthetic-lease", json.dumps(value)),
        )[0][0]

    assert retain(observation) is True
    assert retain(observation) is True
    assert retain(foreign) is False
    kept = pg.execute(
        "SELECT backend_metadata->'erasure' FROM personal_agent_registry WHERE user_id=%s",
        (row["user_id"],),
    )[0][0]
    assert kept["registrySnapshot"] == row
    effective = pg.execute(
        "SELECT effective_erasure_substrate_inventory(%s::jsonb)", (json.dumps(kept),)
    )[0][0]
    assert resource in effective["resourceObservations"]
    assert effective["applied"] is False
    assert effective["plannedResources"] == inventory["plannedResources"]
    assert not pg.execute(
        "SELECT valid_erasure_substrate_inventory(%s::jsonb,%s::jsonb)",
        (json.dumps(kept), json.dumps(effective)),
    )[0][0]
    with pytest.raises(psycopg2.Error):
        pg.apply_file(rollback)


def claim_provision(pg, *, attempt="a" * 32, observed=None, owner="synthetic-owner"):
    return pg.execute(
        "SELECT claim_personal_agent_provision(%s,%s,%s::jsonb,%s::jsonb)",
        (
            owner,
            attempt,
            json.dumps(observed),
            json.dumps(
                {
                    "user_id": owner,
                    "hushh_id": "ha1_provision",
                    "phone_e164_hash": "synthetic-hash",
                }
            ),
        ),
    )[0][0]


def test_setup_authorization_survives_retry_and_rejects_foreign_receipts(provision_pg):
    pg = provision_pg
    pg.apply_file(ROOT / "db/migrations/parked/909_byoc_setup_jobs.sql")
    for path in sorted((ROOT / "db/migrations/parked").glob("*.sql")):
        if 918 <= int(path.name.split("_", 1)[0]) <= 928:
            pg.apply_file(path)
    pg.apply_file(ROOT / "db/migrations/rollback/928_byoc_authorization_receipts.rollback.sql")
    pg.apply_file(ROOT / "db/migrations/parked/928_byoc_authorization_receipts.sql")
    pg.execute(
        "INSERT INTO byoc_setup_jobs(user_id,job_id,project_id) VALUES ('synthetic-owner','first','synthetic-project')"
    )
    intent = {
        "ownerId": "synthetic-owner",
        "jobId": "first",
        "project": "synthetic-project",
        "bootstrapEmail": "one-bootstrap@synthetic-project.iam.gserviceaccount.com",
        "callerEmail": "hub@synthetic-hub.iam.gserviceaccount.com",
    }

    def retain(receipt=None, owner="synthetic-owner"):
        return pg.execute(
            "SELECT retain_byoc_authorization(%s,'first',%s::jsonb,%s::jsonb)",
            (owner, json.dumps(intent), json.dumps(receipt) if receipt is not None else None),
        )[0][0]

    with connect(pg) as admission, ThreadPoolExecutor(max_workers=1) as pool:
        with admission.cursor() as cursor:
            cursor.execute(
                "SELECT retain_byoc_authorization('synthetic-owner','first',%s::jsonb)",
                (json.dumps(intent),),
            )
            assert cursor.fetchone()[0]

        def rollback_schema():
            with connect(pg, application_name="synthetic-authorization-rollback") as conn:
                with conn.cursor() as cursor:
                    cursor.execute("SET statement_timeout='5s'")
                    cursor.execute(
                        (
                            ROOT
                            / "db/migrations/rollback/928_byoc_authorization_receipts.rollback.sql"
                        ).read_text()
                    )

        rollback = pool.submit(rollback_schema)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if pg.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE application_name='synthetic-authorization-rollback' AND wait_event_type='Lock'"
            )[0][0]:
                break
            time.sleep(0.02)
        else:
            pytest.fail("rollback did not wait for authorization retention")
        admission.commit()
        with pytest.raises(psycopg2.errors.RaiseException, match="require preservation"):
            rollback.result(timeout=5)
    assert not retain()  # An admitted attempt cannot replay provider authorization.
    pg.execute(
        "UPDATE byoc_setup_jobs SET job_id='second',stages='[]',stage='starting' WHERE user_id='synthetic-owner'"
    )
    identity = {
        "name": "projects/synthetic-project/serviceAccounts/" + intent["bootstrapEmail"],
        "projectId": "synthetic-project",
        "email": intent["bootstrapEmail"],
        "uniqueId": "123456789012345678901",
    }
    receipt = {
        "bootstrapIdentity": identity,
        "bindingObservation": {
            "step": "authorize_bootstrap_impersonation",
            "policyResource": "https://iam.googleapis.com/v1/" + identity["name"] + ":getIamPolicy",
            "role": "roles/iam.serviceAccountTokenCreator",
            "member": "serviceAccount:" + intent["callerEmail"],
            "disposition": "added",
            "beforeEtag": "before",
            "afterEtag": "after",
        },
    }
    assert not retain(receipt, owner="foreign-owner")
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        retain({**receipt, "bootstrapIdentity": {**identity, "uniqueId": "invalid"}})
    assert retain(receipt)  # Late acknowledgement remains bound to its original attempt.
    assert retain(receipt)
    for mutation in ("authorization_attempts='{}'", "user_id='foreign-owner'"):
        with pytest.raises((psycopg2.errors.InsufficientPrivilege, psycopg2.errors.CheckViolation)):
            pg.execute(
                "UPDATE byoc_setup_jobs SET " + mutation + " WHERE user_id='synthetic-owner'"
            )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute("DELETE FROM byoc_setup_jobs WHERE user_id='synthetic-owner'")
    pg.execute(
        "UPDATE byoc_setup_jobs SET project_id='different-project',status='recorded' WHERE user_id='synthetic-owner'"
    )
    assert (
        pg.execute("SELECT project_grant_release_is_exclusive('other-owner','synthetic-project')")[
            0
        ][0]
        is False
    )
    assert (
        pg.execute("SELECT project_grant_release_is_exclusive('other-owner','unrelated-project')")[
            0
        ][0]
        is True
    )
    pg.execute("ALTER TABLE byoc_setup_jobs DISABLE TRIGGER zz_byoc_authorization_attempts")
    assert not retain(receipt)


@pytest.mark.parametrize(
    "invalid,with_files,notification_custody,with_quota",
    [
        (None, False, False, False),
        (None, True, False, False),
        (None, False, True, False),
        (None, False, False, True),
        *[
            (value, False, False, False)
            for value in ("owner", "attempt", "engine", "extra", "guard", "provenance")
        ],
    ],
)
def test_erasure_memory_binding_is_append_only_and_attempt_bound(
    provision_pg, invalid, with_files, notification_custody, with_quota
):
    pg = provision_pg
    from tests.fixtures.gcp_runtime_grants import install_erasure_schema

    install_erasure_schema(pg, notification_custody=notification_custody)
    if with_quota:
        pg.apply_file(ROOT / "db/migrations/parked/964_personal_agent_runtime_quota_grant.sql")
        pg.apply_file(ROOT / "db/migrations/parked/964_personal_agent_runtime_quota_grant.sql")
    bucket_identity = {
        "name": "synthetic-bucket",
        "generation": "10",
        "projectNumber": "123",
        "timeCreated": "2026-09-01T00:00:00Z",
    }
    runtime_email = "runtime@synthetic-project.iam.gserviceaccount.com"
    runtime_identity = {
        "name": f"projects/synthetic-project/serviceAccounts/{runtime_email}",
        "email": runtime_email,
        "projectId": "synthetic-project",
        "uniqueId": "123456789",
    }
    bootstrap_email = "bootstrap@synthetic-project.iam.gserviceaccount.com"
    bootstrap_identity = {
        "name": f"projects/synthetic-project/serviceAccounts/{bootstrap_email}",
        "email": bootstrap_email,
        "projectId": "synthetic-project",
        "uniqueId": "9876543210",
    }
    inventory = {
        "version": "byoc.substrate.receipt.v1",
        "applied": True,
        "bindingObservations": [
            {
                "step": "iam_pod_sa_vertex",
                "policyResource": "https://cloudresourcemanager.googleapis.com/v1/projects/synthetic-project:getIamPolicy",
                "role": "roles/aiplatform.user",
                "member": f"serviceAccount:{runtime_email}",
                "disposition": "added",
                "beforeEtag": "before",
                "afterEtag": "after",
            }
        ],
        "plannedResources": [
            {"type": "service_account", "id": runtime_email},
            {"type": "gcs_bucket", "id": "synthetic-bucket"},
            {"type": "cloud_run_service", "id": "pod-service"},
        ],
        "resourceObservations": [
            {
                "type": "service_account",
                "id": runtime_email,
                "disposition": "created",
                "identity": runtime_identity,
            }
        ],
    }
    if with_quota:
        quota_binding = {
            **inventory["bindingObservations"][0],
            "step": "iam_pod_sa_quota",
            "role": "roles/serviceusage.serviceUsageConsumer",
        }
        inventory["bindingObservations"].append(quota_binding)
        inventory["plannedBindings"] = [
            {
                "member": runtime_email,
                "role": quota_binding["role"],
                "on": "project:synthetic-project",
            }
        ]
    repository_identity = {
        "name": "projects/synthetic-project/locations/us-central1/repositories/one-pod",
        "format": "DOCKER",
        "createTime": "2026-09-08T00:00:00Z",
    }
    repository_binding = {
        "step": "artifact_repo_grant_copy_writer",
        "policyResource": "https://artifactregistry.googleapis.com/v1/"
        + repository_identity["name"]
        + ":getIamPolicy",
        "role": "roles/artifactregistry.writer",
        "member": "serviceAccount:original-hub@hub-project.iam.gserviceaccount.com",
        "disposition": "added",
        "beforeEtag": "before",
        "afterEtag": "after",
    }
    inventory["plannedResources"].append({"type": "artifact_repository", "id": "one-pod"})
    inventory["resourceObservations"].append(
        {
            "type": "artifact_repository",
            "id": "one-pod",
            "disposition": "created",
            "identity": repository_identity,
        }
    )
    inventory["bindingObservations"].append(repository_binding)
    inventory["resourceObservations"].append(
        {
            "type": "gcs_bucket",
            "id": "synthetic-bucket",
            "disposition": "created",
            "identity": bucket_identity,
        }
    )
    kms_name = (
        "projects/synthetic-project/locations/us-central1/keyRings/hushh-one/cryptoKeys/key-one"
    )
    kms_observation = {
        "type": "kms_key",
        "id": "key-one",
        "disposition": "created",
        "identity": {
            "name": kms_name,
            "purpose": "ENCRYPT_DECRYPT",
            "createTime": "2026-09-08T00:00:00Z",
        },
    }
    inventory["plannedResources"].append({"type": "kms_key", "id": "key-one"})
    inventory["resourceObservations"].append(kms_observation)
    secret_observation = {
        "type": "secret",
        "id": "signing-key",
        "disposition": "created",
        "identity": {
            "name": "projects/synthetic-project/secrets/signing-key",
            "projectId": "synthetic-project",
            "createTime": "2026-09-08T00:00:00Z",
        },
    }
    inventory["plannedResources"].append({"type": "secret", "id": "signing-key"})
    inventory["resourceObservations"].append(secret_observation)
    mail_observations = []
    for kind, segment in (
        ("cloud_scheduler_job", "locations/us-central1/jobs"),
        ("pubsub_subscription", "subscriptions"),
        ("pubsub_topic", "topics"),
    ):
        identity = {"name": f"projects/synthetic-project/{segment}/mail-one"}
        if kind == "pubsub_subscription":
            identity["topic"] = "projects/synthetic-project/topics/mail-one"
        elif kind == "cloud_scheduler_job":
            identity.update(
                pubsubTarget={"topicName": "projects/synthetic-project/topics/mail-one"},
                schedule="0 4 * * *",
                timeZone="Etc/UTC",
            )
        observation = {
            "type": kind,
            "id": "mail-one",
            "disposition": "created",
            "identity": identity,
        }
        mail_observations.append(observation)
        inventory["plannedResources"].append({"type": kind, "id": "mail-one"})
        inventory["resourceObservations"].append(observation)
    files_observations = []
    if with_files:
        from hushh_mcp.services.pod_files.provisioning import (
            coordinates,
            queue_creation_observation,
        )

        names = coordinates("ha1_erasure", "synthetic-project", "us-central1")
        queue_identity = queue_creation_observation(
            {
                "name": names["queue"],
                "rateLimits": {"maxDispatchesPerSecond": 1, "maxConcurrentDispatches": 1},
                "retryConfig": {
                    "maxAttempts": 3,
                    "maxRetryDuration": "0s",
                    "minBackoff": "10s",
                    "maxBackoff": "60s",
                    "maxDoublings": 2,
                },
            },
            names["queue"],
        )
        for kind, rid, identity in (
            ("cloud_tasks_queue", names["queueId"], queue_identity),
            (
                "service_account",
                names["worker"],
                {
                    "name": "projects/synthetic-project/serviceAccounts/" + names["worker"],
                    "projectId": "synthetic-project",
                    "email": names["worker"],
                    "uniqueId": "987654321",
                },
            ),
        ):
            observation = {"type": kind, "id": rid, "disposition": "created", "identity": identity}
            inventory["plannedResources"].append({"type": kind, "id": rid})
            inventory["resourceObservations"].append(observation)
            files_observations.append(observation)
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status,external_agent_id,backend_metadata) "
        "VALUES ('synthetic-owner','ha1_erasure','provisioned','pod-service',%s::jsonb)",
        (
            json.dumps(
                {
                    "serviceUid": "incarnation",
                    "substrateReceipt": inventory,
                    "runtime_service_account": runtime_email,
                    **(
                        {
                            "detachedPlacements": [
                                {
                                    "user_id": "synthetic-owner",
                                    "hushh_id": "ha1_erasure",
                                    "external_agent_id": "pod-service",
                                    "deployment_target": "user_gcp",
                                    "user_cloud_project": "synthetic-project",
                                    "user_cloud_region": "us-central1",
                                    "backend_metadata": {
                                        "serviceUid": "incarnation",
                                        "notificationCheckpoint": {
                                            "phase": "observed",
                                            "plan": {
                                                "plannedResources": [
                                                    {"type": x["type"], "id": x["id"]}
                                                    for x in mail_observations
                                                ]
                                            },
                                        },
                                        "substrateReceipt": {
                                            "plannedResources": [
                                                {"type": x["type"], "id": x["id"]}
                                                for x in mail_observations
                                            ],
                                            "resourceObservations": mail_observations,
                                        },
                                    },
                                }
                            ]
                        }
                        if notification_custody
                        else {}
                    ),
                    "provisionAttempt": {
                        "version": 1,
                        "ownerId": "synthetic-owner",
                        "phase": "provisioned",
                        "evidence": {
                            "host_requested": {
                                "creationAcknowledgement": {
                                    "backend": "gcp",
                                    "project": "synthetic-project",
                                    "region": "us-central1",
                                    "service": "pod-service",
                                    "serviceUid": "incarnation",
                                    "initialGeneration": 1,
                                    "initialImage": "repo/pod@sha256:" + "a" * 64,
                                }
                            }
                        },
                    },
                }
            ),
        ),
    )
    pg.execute(
        "UPDATE personal_agent_registry SET backend='gcp', deployment_target='user_gcp', user_cloud_project='synthetic-project', user_cloud_region='us-central1', "
        "user_cloud_bootstrap_sa=%s WHERE user_id='synthetic-owner'",
        (bootstrap_email,),
    )
    # Admit and acknowledge genuine setup history before the project release fence.
    bootstrap_receipts = {}
    for job_id, caller, disposition in (
        ("job-a", "older@hub-project.iam.gserviceaccount.com", "added"),
        ("job-b", "older@hub-project.iam.gserviceaccount.com", "already_present"),
        ("job-c", "original-hub@hub-project.iam.gserviceaccount.com", "added"),
    ):
        pg.execute(
            "INSERT INTO byoc_setup_jobs(user_id,job_id,project_id) "
            "VALUES ('synthetic-owner',%s,'synthetic-project') "
            "ON CONFLICT(user_id) DO UPDATE SET job_id=excluded.job_id,status='running'",
            (job_id,),
        )
        intent = {
            "ownerId": "synthetic-owner",
            "jobId": job_id,
            "project": "synthetic-project",
            "bootstrapEmail": bootstrap_email,
            "callerEmail": caller,
        }
        authorization = {
            "bootstrapIdentity": bootstrap_identity,
            "bindingObservation": {
                "step": "authorize_bootstrap_impersonation",
                "policyResource": f"https://iam.googleapis.com/v1/{bootstrap_identity['name']}:getIamPolicy",
                "role": "roles/iam.serviceAccountTokenCreator",
                "member": f"serviceAccount:{caller}",
                "disposition": disposition,
                "beforeEtag": f"before-{job_id}",
                "afterEtag": f"after-{job_id}",
            },
        }
        for evidence in (None, authorization):
            assert pg.execute(
                "SELECT retain_byoc_authorization('synthetic-owner',%s,%s::jsonb,%s::jsonb)",
                (job_id, json.dumps(intent), json.dumps(evidence) if evidence else None),
            )[0][0]
        bootstrap_receipts[job_id] = authorization
    pg.execute("UPDATE byoc_setup_jobs SET status='recorded' WHERE user_id='synthetic-owner'")
    reservation = pg.execute(
        "SELECT reserve_personal_agent_erasure('synthetic-owner','attempt-one')"
    )[0][0]
    receipt = dict(
        hushhId="ha1_erasure",
        attemptId="attempt-one",
        service="pod-service",
        serviceUid="incarnation",
        revision="pod-service-00001",
        memoryBinding=dict(
            project="synthetic-project",
            location="us-central1",
            engineId="91",
            generationProtocol=2,
            engineIncarnation=dict(
                name="projects/123/locations/us-central1/reasoningEngines/91",
                createTime="2026-09-01T00:00:00Z",
            ),
        ),
    )
    receipt["memoryBinding"]["creationProvenance"] = {
        "version": 1,
        "reservationGeneration": 1,
        "engineIncarnation": dict(receipt["memoryBinding"]["engineIncarnation"]),
    }
    if invalid == "provenance":
        receipt["memoryBinding"]["creationProvenance"]["reservationGeneration"] = True
    elif invalid == "attempt":
        receipt["attemptId"] = "foreign"
    elif invalid == "engine":
        receipt["memoryBinding"]["engineId"] = "other"
    elif invalid == "extra":
        receipt["privateContent"] = "must never persist"
    elif invalid == "guard":
        pg.execute(
            "ALTER TABLE personal_agent_registry DISABLE TRIGGER zz_personal_agent_erasure_registry"
        )
    before = provision_row(pg)

    def retain(value):
        return pg.execute(
            "SELECT retain_erasure_memory_binding(%s,'attempt-one',%s::jsonb,%s::jsonb)",
            (
                "foreign" if invalid == "owner" else "synthetic-owner",
                json.dumps(reservation),
                json.dumps(value),
            ),
        )[0][0]

    assert retain(receipt) is (invalid is None)
    if invalid:
        assert provision_row(pg) == before
        return
    saved = provision_row(pg)
    assert saved["status"] == "suspended"
    assert saved["backend_metadata"]["erasure"] == {**reservation, "memoryBinding": receipt}
    assert retain(receipt)  # Lost caller response is idempotent.
    completed = {"status": "provider_deleted", **receipt}

    def retain_deletion(value):
        return pg.execute(
            "SELECT retain_erasure_memory_deletion('synthetic-owner','attempt-one',%s::jsonb,%s::jsonb)",
            (json.dumps(saved["backend_metadata"]["erasure"]), json.dumps(value)),
        )[0][0]

    assert not retain_deletion({**completed, "status": "pending"})
    assert not retain_deletion({**completed, "serviceUid": "foreign"})
    assert retain_deletion(completed)
    assert retain_deletion(completed)
    saved = provision_row(pg)
    assert saved["backend_metadata"]["erasure"]["memoryDeletion"] == completed

    def retain_inventory(owner="synthetic-owner", attempt="attempt-one", expected=None):
        return pg.execute(
            "SELECT retain_erasure_substrate_inventory(%s,%s,%s::jsonb)",
            (
                owner,
                attempt,
                json.dumps(expected or provision_row(pg)["backend_metadata"]["erasure"]),
            ),
        )[0][0]

    assert not retain_inventory()  # Compute deletion is not yet qualified.
    compute = {
        "serviceName": "projects/synthetic-project/locations/us-central1/services/pod-service",
        "serviceUid": "incarnation",
        "etag": "v1",
        "generation": 1,
        "image": "repo/pod@sha256:" + "a" * 64,
    }

    def retain_compute(stage, value, expected=None):
        return pg.execute(
            "SELECT retain_erasure_compute_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s::jsonb)",
            (
                json.dumps(expected or provision_row(pg)["backend_metadata"]["erasure"]),
                stage,
                json.dumps(value),
            ),
        )[0][0]

    for bad in (
        {**compute, "generation": 2},
        {**compute, "serviceUid": "foreign"},
        {**compute, "image": "mutable:tag"},
        {**compute, "extra": "private"},
    ):
        assert not retain_compute("computeAdmission", bad)
    expected = provision_row(pg)["backend_metadata"]["erasure"]
    assert retain_compute("computeAdmission", compute, expected)
    assert not retain_compute(
        "computeAdmission", compute, expected
    )  # Never authorize a second DELETE.
    ack = {
        **compute,
        "operationName": "projects/synthetic-project/locations/us-central1/operations/delete-1",
    }
    assert not retain_compute("computeAcknowledgement", {**ack, "etag": "other"})
    assert not retain_compute(
        "computeAcknowledgement",
        {**ack, "operationName": "projects/foreign/locations/us-central1/operations/delete-1"},
    )
    assert retain_compute("computeAcknowledgement", ack)
    assert retain_compute("computeAcknowledgement", ack)
    assert not retain_compute("computeDeletion", {**ack, "status": "pending"})
    assert retain_compute("computeDeletion", {**ack, "status": "compute_deleted"})
    assert not retain_inventory(owner="foreign")
    assert not retain_inventory(attempt="foreign")
    assert not retain_inventory(expected={"ownerId": "synthetic-owner"})
    before_inventory = provision_row(pg)["backend_metadata"]["erasure"]
    assert not pg.execute(
        "SELECT valid_erasure_substrate_inventory(%s::jsonb,%s::jsonb)",
        (json.dumps(before_inventory), json.dumps({**inventory, "plannedResources": []})),
    )[0][0]
    assert retain_inventory()
    assert retain_inventory()
    saved = provision_row(pg)
    assert saved["backend_metadata"]["erasure"]["substrateInventory"] == inventory
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,"
            "'{erasure,substrateInventory}', '{}'::jsonb) WHERE user_id='synthetic-owner'"
        )
    writer = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "runtimeIdentity": runtime_identity,
        "bootstrapIdentity": bootstrap_identity,
        "status": "admitted",
    }

    def retain_writer(stage, value, expected=None):
        return pg.execute(
            "SELECT retain_erasure_writer_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s::jsonb)",
            (
                json.dumps(
                    expected
                    if expected is not None
                    else provision_row(pg)["backend_metadata"]["erasure"]
                ),
                stage,
                json.dumps(value),
            ),
        )[0][0]

    disabled = {**writer, "status": "disabled"}

    def bucket_preflight():
        return pg.execute(
            "SELECT verify_erasure_bucket_preflight('synthetic-owner','attempt-one',%s::jsonb)",
            (json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),),
        )[0][0]

    assert not bucket_preflight()
    assert not retain_writer("writerDisabled", disabled)
    for bad in (
        {**writer, "ownerId": "foreign"},
        {**writer, "attemptId": "foreign"},
        {**writer, "bootstrapIdentity": runtime_identity},
        {**writer, "runtimeIdentity": {**runtime_identity, "uniqueId": "111111111"}},
        {**writer, "extra": "must-not-retain"},
    ):
        assert not retain_writer("writerAdmission", bad)
    assert not retain_writer("writerAdmission", writer, expected={})
    assert retain_writer("writerAdmission", writer)
    assert not retain_writer("writerAdmission", writer)
    assert retain_writer("writerDisabled", disabled)
    if with_files:

        def retain_files(kind, stage, value):
            return pg.execute(
                "SELECT retain_erasure_files_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s,%s::jsonb)",
                (
                    json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                    kind,
                    stage,
                    json.dumps(value),
                ),
            )[0][0]

        worker_receipt = {
            "ownerId": "synthetic-owner",
            "attemptId": "attempt-one",
            "resourceObservation": files_observations[1],
            "status": "admitted",
        }
        assert not retain_files("worker", "admission", worker_receipt)  # Queue must stop first.
        for kind, observation in zip(("queue", "worker"), files_observations, strict=True):
            receipt_base = {
                "ownerId": "synthetic-owner",
                "attemptId": "attempt-one",
                "resourceObservation": observation,
            }
            for stage, status in (
                ("admission", "admitted"),
                ("quiescence", "quiesced"),
                ("acknowledgement", "acknowledged"),
                ("deletion", "absent"),
            ):
                value = {**receipt_base, "status": status}
                assert not retain_files(kind, stage, {**value, "ownerId": "foreign"})
                assert not retain_files(kind, stage, {**value, "attemptId": "foreign"})
                assert retain_files(kind, stage, value)
                assert retain_files(kind, stage, value) is (stage != "admission")
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            pg.execute(
                "UPDATE personal_agent_registry SET backend_metadata=backend_metadata #- '{erasure,filesErasure}' WHERE user_id='synthetic-owner'"
            )
    assert retain_writer("writerDisabled", disabled)
    assert bucket_preflight()

    def retain_mail(observation, stage, status):
        return pg.execute(
            "SELECT retain_erasure_mail_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s,%s::jsonb)",
            (
                json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                observation["type"],
                stage,
                json.dumps(
                    {
                        "ownerId": "synthetic-owner",
                        "attemptId": "attempt-one",
                        "resourceObservation": observation,
                        "status": status,
                    }
                ),
            ),
        )[0][0]

    assert not retain_mail(mail_observations[-1], "admission", "admitted")
    for observation in mail_observations:
        assert not retain_mail(observation, "deletion", "absent")
        assert retain_mail(observation, "admission", "admitted")
        assert not retain_mail(observation, "admission", "admitted")
        assert not retain_mail(observation, "deletion", "absent")
        assert retain_mail(observation, "acknowledgement", "acknowledged")
        assert retain_mail(observation, "deletion", "absent")
        assert retain_mail(observation, "deletion", "absent")
    bucket = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "bucketIdentity": bucket_identity,
        "metageneration": "4",
        "status": "admitted",
    }

    def retain_bucket(stage, value):
        return pg.execute(
            "SELECT retain_erasure_bucket_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s::jsonb)",
            (
                json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                stage,
                json.dumps(value),
            ),
        )[0][0]

    assert not retain_bucket("bucketDeletion", {**bucket, "status": "deleted"})
    assert not retain_bucket("bucketAdmission", {**bucket, "ownerId": "foreign"})
    assert not retain_bucket(
        "bucketAdmission", {**bucket, "bucketIdentity": {**bucket_identity, "generation": "11"}}
    )
    assert retain_bucket("bucketAdmission", bucket)
    assert not retain_bucket("bucketAdmission", bucket)
    assert not retain_bucket("bucketDeletion", {**bucket, "status": "deleted"})
    assert retain_bucket("bucketAcknowledgement", {**bucket, "status": "acknowledged"})
    assert retain_bucket("bucketAcknowledgement", {**bucket, "status": "acknowledged"})
    version_name = kms_name + "/cryptoKeyVersions/1"
    kms_inventory = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "resourceObservation": kms_observation,
        "versionNames": [version_name],
    }

    def retain_kms(stage, receipt):
        return pg.execute(
            "SELECT retain_erasure_kms_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s::jsonb)",
            (
                json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                stage,
                json.dumps(receipt),
            ),
        )[0][0]

    assert not retain_kms("inventory", kms_inventory)  # Bucket acknowledgement is insufficient.
    assert retain_bucket("bucketDeletion", {**bucket, "status": "deleted"})
    assert not retain_kms("inventory", {**kms_inventory, "ownerId": "foreign"})
    assert not retain_kms("inventory", {**kms_inventory, "versionNames": ["foreign"]})
    assert not retain_kms(
        "inventory", {**kms_inventory, "versionNames": [version_name, version_name]}
    )
    assert retain_kms("inventory", kms_inventory)
    assert retain_kms("inventory", kms_inventory)
    kms_version = {key: value for key, value in kms_inventory.items() if key != "versionNames"}
    kms_version["versionName"] = version_name
    assert not retain_kms("completion", {**kms_inventory, "status": "destroyed"})
    assert not retain_kms("acknowledgement", {**kms_version, "status": "scheduled"})
    assert retain_kms("admission", {**kms_version, "status": "admitted"})
    assert not retain_kms("admission", {**kms_version, "status": "admitted"})
    assert retain_kms("acknowledgement", {**kms_version, "status": "scheduled"})
    assert not retain_kms("completion", {**kms_inventory, "status": "destroyed"})
    assert retain_kms("destruction", {**kms_version, "status": "destroyed"})
    secret_receipt = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "resourceObservation": secret_observation,
        "etag": "synthetic-etag",
        "status": "admitted",
    }

    def retain_secret(stage, receipt):
        return pg.execute(
            "SELECT retain_erasure_secret_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s::jsonb)",
            (
                json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                stage,
                json.dumps(receipt),
            ),
        )[0][0]

    assert not retain_secret("admission", secret_receipt)
    assert retain_kms("completion", {**kms_inventory, "status": "destroyed"})
    assert not retain_secret("admission", {**secret_receipt, "ownerId": "foreign"})
    assert not retain_secret("admission", {**secret_receipt, "etag": ""})
    assert not retain_secret("deletion", {**secret_receipt, "status": "absent"})
    assert retain_secret("admission", secret_receipt)
    assert not retain_secret("admission", secret_receipt)
    assert not retain_secret(
        "acknowledgement", {**secret_receipt, "etag": "changed", "status": "acknowledged"}
    )
    assert retain_secret("acknowledgement", {**secret_receipt, "status": "acknowledged"})
    account_receipt = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "resourceObservation": {
            "type": "service_account",
            "id": runtime_email,
            "disposition": "created",
            "identity": runtime_identity,
        },
        "status": "admitted",
    }

    def retain_account(stage, receipt):
        return pg.execute(
            "SELECT retain_erasure_account_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s::jsonb)",
            (
                json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                stage,
                json.dumps(receipt),
            ),
        )[0][0]

    assert not retain_account("admission", account_receipt)
    assert retain_secret("deletion", {**secret_receipt, "status": "absent"})
    assert not retain_account("admission", {**account_receipt, "ownerId": "foreign"})
    assert not retain_account(
        "admission",
        {
            **account_receipt,
            "resourceObservation": {
                **account_receipt["resourceObservation"],
                "identity": bootstrap_identity,
            },
        },
    )
    assert not retain_account("deletion", {**account_receipt, "status": "absent"})
    assert retain_account("admission", account_receipt)
    assert not retain_account("admission", account_receipt)
    assert retain_account("acknowledgement", {**account_receipt, "status": "acknowledged"})
    assert retain_account("deletion", {**account_receipt, "status": "absent"})

    def reserve_grants():
        return pg.execute(
            "SELECT reserve_erasure_grant_release('synthetic-owner','attempt-one',%s::jsonb)",
            (json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),),
        )[0][0]

    pg.execute(
        "INSERT INTO byoc_setup_jobs(user_id,job_id,project_id) VALUES ('other-owner','setup-one','synthetic-project')"
    )
    assert not reserve_grants()
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata, "
            "'{erasure,grantRelease}',%s::jsonb) WHERE user_id='synthetic-owner'",
            (
                json.dumps(
                    {
                        "ownerId": "synthetic-owner",
                        "attemptId": "attempt-one",
                        "project": "synthetic-project",
                        "status": "reserved",
                    }
                ),
            ),
        )
    pg.execute("DELETE FROM byoc_setup_jobs WHERE user_id='other-owner'")
    pg.execute("UPDATE byoc_setup_jobs SET status='failed' WHERE user_id='synthetic-owner'")
    assert not reserve_grants()  # A failed setup may retain an uncertain provider call.
    pg.execute("UPDATE byoc_setup_jobs SET status='recorded' WHERE user_id='synthetic-owner'")
    # Hold setup admission uncommitted. Release must wait for its project fence,
    # then see the newly committed dependency instead of revoking underneath it.
    with connect(pg) as setup_conn:
        with setup_conn.cursor() as cursor:
            cursor.execute(
                "INSERT INTO byoc_setup_jobs(user_id,job_id,project_id) VALUES ('other-owner','racing-setup','synthetic-project')"
            )
        started = Event()

        def racing_release():
            started.set()
            return reserve_grants()

        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(racing_release)
            assert started.wait(2)
            try:
                pending.result(timeout=0.2)
                pytest.fail("release bypassed setup project lock")
            except TimeoutError:
                pass
            setup_conn.commit()
            assert pending.result(timeout=5) is False
    pg.execute("DELETE FROM byoc_setup_jobs WHERE user_id='other-owner'")
    # A legacy upsert must not hold the project lock while waiting on the
    # release owner's row. Exercise the ordering with both transactions live.
    expected_release = provision_row(pg)["backend_metadata"]["erasure"]
    with connect(pg) as release_conn, ThreadPoolExecutor(max_workers=1) as pool:
        with release_conn.cursor() as cursor:
            cursor.execute("SET LOCAL statement_timeout='5s'")
            cursor.execute("SELECT pg_advisory_xact_lock(hashtextextended('synthetic-owner',171))")
            cursor.execute("SELECT pg_advisory_xact_lock(hashtextextended('synthetic-owner',198))")
            cursor.execute(
                "SELECT 1 FROM personal_agent_registry WHERE user_id='synthetic-owner' FOR UPDATE"
            )

            def legacy_upsert():
                with connect(pg, application_name="synthetic-grant-upsert") as conn:
                    with conn.cursor() as writer:
                        writer.execute("SET LOCAL statement_timeout='5s'")
                        writer.execute(
                            "INSERT INTO personal_agent_registry(user_id,hushh_id,status,user_cloud_project) "
                            "VALUES ('synthetic-owner','ha1_erasure','provisioning','synthetic-project') "
                            "ON CONFLICT(user_id) DO UPDATE SET status=EXCLUDED.status"
                        )

            upsert = pool.submit(legacy_upsert)
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if pg.execute(
                    "SELECT count(*) FROM pg_stat_activity WHERE application_name='synthetic-grant-upsert' AND wait_event_type='Lock'"
                )[0][0]:
                    break
                time.sleep(0.02)
            else:
                pytest.fail("legacy upsert did not reach the release lock")
            cursor.execute(
                "SELECT reserve_erasure_grant_release('synthetic-owner','attempt-one',%s::jsonb)",
                (json.dumps(expected_release),),
            )
            assert cursor.fetchone()[0] is True
        release_conn.commit()
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            upsert.result(timeout=5)
    assert reserve_grants()
    grant_receipt = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "runtimeIdentity": runtime_identity,
        "bindingObservation": inventory["bindingObservations"][0],
        "status": "admitted",
    }

    def retain_runtime_grant(stage, receipt):
        return pg.execute(
            "SELECT retain_erasure_runtime_grant_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s::jsonb)",
            (
                json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                stage,
                json.dumps(receipt),
            ),
        )[0][0]

    assert not retain_runtime_grant("deletion", {**grant_receipt, "status": "observed_absent"})
    assert not retain_runtime_grant("admission", {**grant_receipt, "ownerId": "foreign-owner"})
    assert not retain_runtime_grant(
        "admission",
        {
            **grant_receipt,
            "bindingObservation": {
                **grant_receipt["bindingObservation"],
                "disposition": "already_present",
            },
        },
    )
    repository_receipt = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "repositoryIdentity": repository_identity,
        "bindingObservation": repository_binding,
        "status": "admitted",
    }

    def retain_repository(stage, receipt):
        return pg.execute(
            "SELECT retain_erasure_repository_grant_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s::jsonb)",
            (
                json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                stage,
                json.dumps(receipt),
            ),
        )[0][0]

    assert not retain_repository("admission", repository_receipt)
    assert retain_runtime_grant("admission", grant_receipt)
    assert not retain_runtime_grant("admission", grant_receipt)
    assert retain_runtime_grant("deletion", {**grant_receipt, "status": "observed_absent"})
    assert retain_runtime_grant("deletion", {**grant_receipt, "status": "observed_absent"})
    assert (
        "acknowledgement"
        not in provision_row(pg)["backend_metadata"]["erasure"]["runtimeGrantErasure"]
    )
    if with_quota:
        # A valid Vertex deletion cannot hide a pending quota obligation.
        assert not retain_repository("admission", repository_receipt)
        quota_receipt = {**grant_receipt, "bindingObservation": quota_binding}
        assert not retain_runtime_grant("deletion", {**quota_receipt, "status": "observed_absent"})
        assert not retain_runtime_grant("admission", {**quota_receipt, "ownerId": "foreign-owner"})
        assert not retain_runtime_grant(
            "admission",
            {
                **quota_receipt,
                "runtimeIdentity": {**runtime_identity, "uniqueId": "999999999"},
            },
        )
        assert not retain_runtime_grant(
            "admission",
            {
                **quota_receipt,
                "bindingObservation": {**quota_binding, "role": "roles/editor"},
            },
        )
        assert retain_runtime_grant("admission", quota_receipt)
        assert not retain_runtime_grant("admission", quota_receipt)
        assert not retain_repository("admission", repository_receipt)
        assert retain_runtime_grant("deletion", {**quota_receipt, "status": "observed_absent"})
        assert retain_runtime_grant("deletion", {**quota_receipt, "status": "observed_absent"})
        saved_runtime = provision_row(pg)["backend_metadata"]["erasure"]["runtimeGrantErasure"]
        assert (
            saved_runtime["deletion"]["bindingObservation"] == grant_receipt["bindingObservation"]
        )
        assert saved_runtime["quota"]["deletion"]["bindingObservation"] == quota_binding
        # CAS/trigger disallows overwriting one slot while appending the other.
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            pg.execute(
                "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,'{erasure,runtimeGrantErasure,deletion,status}','\"changed\"') WHERE user_id='synthetic-owner'"
            )
    assert not retain_repository("admission", {**repository_receipt, "ownerId": "foreign-owner"})
    assert not retain_repository(
        "admission",
        {
            **repository_receipt,
            "repositoryIdentity": {**repository_identity, "createTime": "2026-09-09T00:00:00Z"},
        },
    )
    assert not retain_repository(
        "admission",
        {
            **repository_receipt,
            "bindingObservation": {
                **repository_binding,
                "member": "serviceAccount:foreign@hub-project.iam.gserviceaccount.com",
            },
        },
    )
    assert retain_repository("admission", repository_receipt)
    assert not retain_repository("admission", repository_receipt)
    repository_inventory = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "repositoryIdentity": repository_identity,
        "images": [
            {
                "name": repository_identity["name"]
                + "/dockerImages/consent-protocol-pod@sha256:"
                + "a" * 64,
                "uri": "us-central1-docker.pkg.dev/synthetic-project/one-pod/consent-protocol-pod@sha256:"
                + "a" * 64,
            }
        ],
        "paginationComplete": True,
        "classification": "unresolved",
    }

    def retain_image_inventory(receipt):
        return pg.execute(
            "SELECT retain_erasure_repository_inventory('synthetic-owner','attempt-one',%s::jsonb,%s::jsonb)",
            (json.dumps(provision_row(pg)["backend_metadata"]["erasure"]), json.dumps(receipt)),
        )[0][0]

    retention = {
        "ownerId": "synthetic-owner",
        "attemptId": "attempt-one",
        "repositoryIdentity": repository_identity,
        "disposition": "retained_shared",
        "reason": "application_distribution_storage",
    }

    def retain_shared(receipt):
        return pg.execute(
            "SELECT retain_erasure_repository_retention('synthetic-owner','attempt-one',%s::jsonb,%s::jsonb)",
            (json.dumps(provision_row(pg)["backend_metadata"]["erasure"]), json.dumps(receipt)),
        )[0][0]

    assert not retain_shared(retention)
    assert not retain_image_inventory(repository_inventory)
    assert retain_repository("deletion", {**repository_receipt, "status": "observed_absent"})
    assert retain_repository("deletion", {**repository_receipt, "status": "observed_absent"})
    for mutation in (
        {"ownerId": "foreign"},
        {"attemptId": "foreign"},
        {"classification": "complete"},
        {"paginationComplete": False},
        {"repositoryIdentity": {**repository_identity, "createTime": "2026-09-09T00:00:00Z"}},
        {"images": [{"name": "foreign", "uri": "foreign"}]},
        {
            "images": [
                {
                    **repository_inventory["images"][0],
                    "name": repository_inventory["images"][0]["name"].replace(
                        "consent-protocol-pod@", "other-package@"
                    ),
                }
            ]
        },
        {"images": repository_inventory["images"] * 2},
    ):
        assert not retain_image_inventory({**repository_inventory, **mutation})
    assert retain_image_inventory(repository_inventory)
    assert retain_image_inventory(repository_inventory)
    for change in (
        {"ownerId": "foreign"},
        {"attemptId": "foreign"},
        {"repositoryIdentity": {}},
        {"disposition": "deleted"},
        {"reason": "all_information_erased"},
        {"extra": True},
    ):
        assert not retain_shared({**retention, **change})
    assert retain_shared(retention)
    assert retain_shared(retention)
    recovery_member = bootstrap_receipts["job-c"]["bindingObservation"]["member"]

    def reserve_bootstrap():
        return pg.execute(
            "SELECT reserve_erasure_bootstrap_grants('synthetic-owner','attempt-one',%s::jsonb,%s)",
            (json.dumps(provision_row(pg)["backend_metadata"]["erasure"]), recovery_member),
        )[0][0]

    covered = provision_row(pg)["backend_metadata"]["erasure"]

    def coverage(value):
        return pg.execute(
            "SELECT erasure_planned_resources_covered(%s::jsonb), "
            "expected_erasure_bootstrap_release('synthetic-owner',%s::jsonb,%s)",
            (json.dumps(value), json.dumps(value), recovery_member),
        )[0]

    assert coverage(covered)[0] is True
    assert coverage(covered)[1] is not None
    for extra in (
        {"type": "artifact_repository", "id": "shared-repository"},
        {"type": "gcs_bucket", "id": "unreconciled-bucket"},
        {"type": "unknown_resource", "id": "unknown-one"},
        covered["substrateInventory"]["plannedResources"][0],
    ):
        candidate = json.loads(json.dumps(covered))
        candidate["substrateInventory"]["plannedResources"].append(extra)
        assert coverage(candidate) == (False, None)
    for field in ("computeDeletion", "bucketDeletion", "repositoryRetention"):
        candidate = json.loads(json.dumps(covered))
        del candidate[field]
        assert coverage(candidate) == (False, None)
    candidate = json.loads(json.dumps(covered))
    candidate["bucketDeletion"]["bucketIdentity"]["name"] = "different-bucket"
    assert coverage(candidate) == (False, None)
    candidate = json.loads(json.dumps(covered))
    candidate["kmsErasure"]["completion"]["status"] = "scheduled"
    assert coverage(candidate) == (False, None)
    assert reserve_bootstrap()
    assert reserve_bootstrap()
    release = provision_row(pg)["backend_metadata"]["erasure"]["bootstrapGrantRelease"]
    older_key = (
        bootstrap_identity["uniqueId"]
        + "|"
        + bootstrap_receipts["job-a"]["bindingObservation"]["member"]
    )
    recovery_key = bootstrap_identity["uniqueId"] + "|" + recovery_member
    assert release["recoveryGrantKey"] == recovery_key
    assert set(release["groups"]) == {older_key, recovery_key}
    assert release["groups"][older_key] == {
        **bootstrap_receipts["job-a"],
        "jobIds": ["job-a", "job-b"],
    }
    assert release["groups"][recovery_key] == {**bootstrap_receipts["job-c"], "jobIds": ["job-c"]}

    def retain_bootstrap(key, stage, status, *, owner="synthetic-owner"):
        evidence = release["groups"][key]
        receipt = {k: evidence[k] for k in ("bootstrapIdentity", "bindingObservation")}
        receipt.update(ownerId=owner, attemptId="attempt-one", status=status)
        return pg.execute(
            "SELECT retain_erasure_bootstrap_grant_receipt('synthetic-owner','attempt-one',%s::jsonb,%s,%s,%s::jsonb)",
            (
                json.dumps(provision_row(pg)["backend_metadata"]["erasure"]),
                key,
                stage,
                json.dumps(receipt),
            ),
        )[0][0]

    assert not retain_bootstrap(recovery_key, "admission", "admitted")
    assert not retain_bootstrap(older_key, "admission", "admitted", owner="foreign-owner")
    assert retain_bootstrap(older_key, "admission", "admitted")
    assert not retain_bootstrap(older_key, "admission", "admitted")
    assert not retain_bootstrap(recovery_key, "admission", "admitted")
    assert retain_bootstrap(older_key, "deletion", "observed_absent")
    assert retain_bootstrap(older_key, "deletion", "observed_absent")
    assert retain_bootstrap(recovery_key, "admission", "admitted")
    assert not retain_bootstrap(recovery_key, "admission", "admitted")
    assert retain_bootstrap(recovery_key, "acknowledgement", "acknowledged")
    assert retain_bootstrap(recovery_key, "deletion", "observed_absent")
    assert reserve_bootstrap()
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "UPDATE personal_agent_registry SET backend_metadata=backend_metadata #- '{erasure,bootstrapGrantRelease}' WHERE user_id='synthetic-owner'"
        )
    with pytest.raises(psycopg2.errors.RaiseException, match="retained"):
        with connect(pg) as conn, conn.cursor() as cursor:
            cursor.execute(
                (
                    ROOT
                    / "db/migrations/rollback/933_personal_agent_bootstrap_grant_erasure.rollback.sql"
                ).read_text()
            )
    with pytest.raises(psycopg2.errors.RaiseException):
        with connect(pg) as conn:
            with conn.cursor() as cursor:
                cursor.execute(
                    (
                        ROOT
                        / "db/migrations/rollback/932_personal_agent_repository_retention.rollback.sql"
                    ).read_text()
                )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "UPDATE personal_agent_registry SET backend_metadata=backend_metadata #- '{erasure,repositoryInventory}' WHERE user_id='synthetic-owner'"
        )
    with pytest.raises(psycopg2.errors.RaiseException, match="requires preservation"):
        with connect(pg) as rollback_conn, rollback_conn.cursor() as cursor:
            cursor.execute(
                (
                    ROOT
                    / "db/migrations/rollback/931_personal_agent_repository_inventory.rollback.sql"
                ).read_text()
            )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "INSERT INTO byoc_setup_jobs(user_id,job_id,project_id) VALUES ('other-owner','setup-two','synthetic-project')"
        )
    pg.execute(
        "INSERT INTO byoc_setup_jobs(user_id,job_id,project_id) VALUES ('other-owner','setup-two','unrelated-project')"
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "INSERT INTO personal_agent_registry(user_id,hushh_id,status,user_cloud_project) VALUES ('other-owner','ha1_other','provisioned','synthetic-project')"
        )
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status,user_cloud_project) VALUES ('other-owner','ha1_other','provisioned','unrelated-project')"
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "UPDATE personal_agent_registry SET user_cloud_project='synthetic-project' WHERE user_id='other-owner'"
        )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "UPDATE byoc_setup_jobs SET project_id='synthetic-project' WHERE user_id='other-owner'"
        )
    assert retain_account("deletion", {**account_receipt, "status": "absent"})
    assert retain_secret("deletion", {**secret_receipt, "status": "absent"})
    saved = provision_row(pg)
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "UPDATE personal_agent_registry SET backend_metadata=backend_metadata #- "
            "'{erasure,writerAdmission}' WHERE user_id='synthetic-owner'"
        )
    pg.execute(
        "ALTER TABLE personal_agent_registry DISABLE TRIGGER zz_personal_agent_erasure_registry"
    )
    assert not retain_writer("writerDisabled", disabled)
    assert not retain_runtime_grant("deletion", {**grant_receipt, "status": "observed_absent"})
    assert not retain_repository("deletion", {**repository_receipt, "status": "observed_absent"})
    assert not retain_image_inventory(repository_inventory)
    assert not retain_shared(retention)
    assert not bucket_preflight()
    assert not retain_inventory()  # Even identical retries need the active guard.
    assert not retain(receipt)  # Stored evidence cannot substitute for active fencing.
    assert not retain_deletion(completed)
    pg.execute(
        "ALTER TABLE personal_agent_registry ENABLE TRIGGER zz_personal_agent_erasure_registry"
    )
    receipt["revision"] = "pod-service-00002"
    assert not retain(receipt)
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "UPDATE personal_agent_registry SET backend_metadata=backend_metadata #- '{erasure,memoryBinding}' WHERE user_id='synthetic-owner'"
        )
    assert provision_row(pg) == saved

    # Final account authority: completed cloud receipts are necessary but never
    # substitute for the existing full-account identity cleanup intent.
    assert pg.execute("SELECT personal_agent_erasure_complete('foreign-owner')")[0][0] is False
    assert pg.execute("SELECT personal_agent_erasure_complete('synthetic-owner')")[0][0] is True
    assert pg.execute("SELECT finalize_personal_agent_erasure('synthetic-owner')")[0][0] is False
    for table in ("personal_agent_registry", "byoc_setup_jobs"):
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            pg.execute(f"DELETE FROM {table} WHERE user_id='synthetic-owner'")
    for statement in (
        "INSERT INTO pod_migration_jobs(user_id,job_id,hushh_id,target_project) VALUES ('synthetic-owner','pending','ha1_erasure','other-project')",
        "INSERT INTO pod_lifecycle_events(user_id,seq,hushh_id,event,stage,registry_status) VALUES ('synthetic-owner',1,'different-owner-pod','stage','starting','provisioned')",
        "INSERT INTO personal_agent_deletion_tombstones(hushh_id,status) VALUES ('ha1_erasure','deprovision_requested')",
        "UPDATE byoc_setup_jobs SET status='failed' WHERE user_id='synthetic-owner'",
    ):
        with connect(pg) as conn, conn.cursor() as cursor:
            cursor.execute(statement)
            cursor.execute("SELECT personal_agent_erasure_complete('synthetic-owner')")
            assert cursor.fetchone()[0] is False
            conn.rollback()
    # Simulate malformed imported evidence under an administrative rollback-only
    # transaction; re-enable the real guard before evaluating final authority.
    for path, value in (
        ("{erasure,memoryDeletion}", None),
        ("{erasure,kmsErasure,completion,status}", "scheduled"),
        ("{erasure,bootstrapGrantErasure," + recovery_key + ",deletion,ownerId}", "foreign-owner"),
    ):
        with connect(pg) as conn, conn.cursor() as cursor:
            cursor.execute(
                "ALTER TABLE personal_agent_registry DISABLE TRIGGER zz_personal_agent_erasure_registry"
            )
            cursor.execute(
                "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,%s::text[],%s::jsonb) WHERE user_id='synthetic-owner'",
                (path, json.dumps(value)),
            )
            if notification_custody:
                cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")
            cursor.execute(
                "ALTER TABLE personal_agent_registry ENABLE TRIGGER zz_personal_agent_erasure_registry"
            )
            cursor.execute("SELECT personal_agent_erasure_complete('synthetic-owner')")
            assert cursor.fetchone()[0] is False
            conn.rollback()
    pg.execute(
        "INSERT INTO account_deletion_tombstones(user_id_hash,firebase_uid,cleanup_status) "
        "VALUES ('sha256:'||encode(digest('synthetic-owner','sha256'),'hex'),'synthetic-owner','pending')"
    )
    # Archive insertion cannot be asserted independently of the exact live chain.
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "INSERT INTO personal_agent_deletion_tombstones(hushh_id,external_agent_id,status,metadata) "
            "VALUES ('ha1_erasure','pod-service','erasure_completed',%s::jsonb)",
            (json.dumps({"ownerId": "synthetic-owner", "status": "complete"}),),
        )
    # Force a failure after archive insertion and setup deletion. The whole
    # caller transaction must restore both authority rows and remove the archive.
    pg.execute(
        "CREATE FUNCTION synthetic_finalization_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic finalization failure'; END $$"
    )
    pg.execute(
        "CREATE TRIGGER zzzz_synthetic_finalization_failure BEFORE DELETE ON personal_agent_registry FOR EACH ROW EXECUTE FUNCTION synthetic_finalization_failure()"
    )
    with pytest.raises(psycopg2.errors.RaiseException, match="synthetic finalization failure"):
        pg.execute("SELECT finalize_personal_agent_erasure('synthetic-owner')")
    assert provision_row(pg) == saved
    assert (
        pg.execute("SELECT count(*) FROM byoc_setup_jobs WHERE user_id='synthetic-owner'")[0][0]
        == 1
    )
    assert (
        pg.execute(
            "SELECT count(*) FROM personal_agent_deletion_tombstones WHERE status='erasure_completed'"
        )[0][0]
        == 0
    )
    pg.execute("DROP TRIGGER zzzz_synthetic_finalization_failure ON personal_agent_registry")
    pg.execute("DROP FUNCTION synthetic_finalization_failure()")
    with connect(pg) as conn, conn.cursor() as cursor:
        cursor.execute("SELECT finalize_personal_agent_erasure('synthetic-owner')")
        assert cursor.fetchone()[0] is True
        conn.rollback()
    assert provision_row(pg) == saved
    assert (
        pg.execute(
            "SELECT count(*) FROM personal_agent_deletion_tombstones WHERE status='erasure_completed'"
        )[0][0]
        == 0
    )
    if notification_custody:
        custody = saved["backend_metadata"]["detachedPlacements"][0]
        complete_reservation = saved["backend_metadata"]["erasure"]
        assert (
            pg.execute(
                "SELECT notification_erasure_custody_archived('synthetic-owner',%s::jsonb,%s::jsonb)",
                (json.dumps(complete_reservation), json.dumps(custody)),
            )[0][0]
            is False
        )
    assert pg.execute("SELECT finalize_personal_agent_erasure('synthetic-owner')")[0][0] is True
    if notification_custody:
        assert (
            pg.execute(
                "SELECT notification_erasure_custody_archived('synthetic-owner',%s::jsonb,%s::jsonb)",
                (json.dumps(complete_reservation), json.dumps(custody)),
            )[0][0]
            is True
        )
        foreign = json.loads(json.dumps(custody))
        foreign["backend_metadata"]["substrateReceipt"]["resourceObservations"][0]["id"] = (
            "uncovered"
        )
        assert (
            pg.execute(
                "SELECT notification_erasure_custody_archived('synthetic-owner',%s::jsonb,%s::jsonb)",
                (json.dumps(complete_reservation), json.dumps(foreign)),
            )[0][0]
            is False
        )
    for table in (
        "personal_agent_registry",
        "byoc_setup_jobs",
        "pod_lifecycle_events",
        "pod_migration_jobs",
    ):
        assert (
            pg.execute(f"SELECT count(*) FROM {table} WHERE user_id='synthetic-owner'")[0][0] == 0
        )
    archive = pg.execute(
        "SELECT metadata FROM personal_agent_deletion_tombstones WHERE status='erasure_completed'"
    )[0][0]
    if with_quota:
        assert (
            archive["receipts"]["runtimeQuotaGrantDeletion"]["bindingObservation"] == quota_binding
        )
    else:
        assert "runtimeQuotaGrantDeletion" not in archive["receipts"]
    assert archive["ownerId"] == "synthetic-owner"
    assert archive["attemptId"] == "attempt-one"
    assert (
        archive["reservationSha256"]
        == pg.execute(
            "SELECT encode(sha256(convert_to(%s::jsonb::text,'UTF8')),'hex')",
            (json.dumps(saved["backend_metadata"]["erasure"]),),
        )[0][0]
    )
    assert "registrySnapshot" not in json.dumps(archive)
    assert "authorization_attempts" not in json.dumps(archive)
    for statement in (
        "UPDATE personal_agent_deletion_tombstones SET metadata='{}'::jsonb WHERE status='erasure_completed'",
        "DELETE FROM personal_agent_deletion_tombstones WHERE status='erasure_completed'",
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status) VALUES ('synthetic-owner','ha1_new','pending')",
        "INSERT INTO byoc_setup_jobs(user_id,job_id,project_id) VALUES ('synthetic-owner','late','synthetic-project')",
        "INSERT INTO pod_migration_jobs(user_id,job_id,hushh_id,target_project) VALUES ('synthetic-owner','late','ha1_erasure','other-project')",
        "INSERT INTO pod_lifecycle_events(user_id,seq,hushh_id,event,stage,registry_status) VALUES ('synthetic-owner',1,'ha1_erasure','stage','starting','provisioned')",
    ):
        with pytest.raises(psycopg2.Error):
            pg.execute(statement)
    with pytest.raises(psycopg2.errors.RaiseException, match="requires preservation"):
        with connect(pg) as conn, conn.cursor() as cursor:
            cursor.execute(
                (
                    ROOT
                    / "db/migrations/rollback/935_personal_agent_erasure_finalization.rollback.sql"
                ).read_text()
            )


def provision_row(pg):
    return pg.execute(
        "SELECT to_jsonb(r) FROM personal_agent_registry r WHERE user_id='synthetic-owner'"
    )[0][0]


def publish_provision(pg, before, after, evidence=None, *, attempt="a" * 32):
    return pg.execute(
        "SELECT publish_personal_agent_provision('synthetic-owner',%s,%s,%s,%s::jsonb)",
        (attempt, before, after, json.dumps(evidence or {})),
    )[0][0]


def test_provision_claim_survives_failure_and_rejects_retry(provision_pg):
    pg = provision_pg
    reservation = claim_provision(pg)
    assert reservation["phase"] == "reserved"
    assert publish_provision(pg, "reserved", "failed", {"failureClass": "TimeoutError"})
    row = provision_row(pg)
    assert row["status"] == "suspended"
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        claim_provision(pg, attempt="b" * 32, observed=row)
    assert provision_row(pg) == row
    assert not publish_provision(pg, "reserved", "substrate")
    assert not publish_provision(pg, "failed", "reserved")


def test_files_selection_is_admitted_only_after_its_exact_setup_job_finishes(provision_pg):
    pg = provision_pg
    pg.apply_file(ROOT / "db/migrations/parked/909_byoc_setup_jobs.sql")
    pg.apply_file(ROOT / "db/migrations/parked/946_personal_agent_files_provision_admission.sql")
    selection = {
        "version": 1,
        "enabled": True,
        "project": "synthetic-project",
        "bootstrapAccount": "one-bootstrap@synthetic-project.iam.gserviceaccount.com",
        "setupJobId": "synthetic-job",
    }
    pg.execute(
        """INSERT INTO personal_agent_registry
        (user_id,hushh_id,status,deployment_target,user_cloud_project,
         user_cloud_bootstrap_sa,user_cloud_authorized_at,backend_metadata)
        VALUES ('synthetic-owner','ha1_provision','pending','user_gcp',
                'synthetic-project','one-bootstrap@synthetic-project.iam.gserviceaccount.com',
                now(),%s::jsonb)""",
        (json.dumps({"filesSetup": selection}),),
    )
    pg.execute(
        """INSERT INTO byoc_setup_jobs(user_id,job_id,project_id,status,stage,stages)
        VALUES ('synthetic-owner','synthetic-job','synthetic-project','running','proving',
                '[{"stage":"files_selection","enabled":true,"version":1}]'::jsonb)"""
    )

    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        claim_provision(pg, observed=provision_row(pg))
    pg.execute("UPDATE byoc_setup_jobs SET status='recorded' WHERE user_id='synthetic-owner'")
    pg.execute(
        """UPDATE personal_agent_registry
        SET backend_metadata=jsonb_set(backend_metadata,'{filesSetup,project}',
            '"foreign-project"'::jsonb) WHERE user_id='synthetic-owner'"""
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        claim_provision(pg, observed=provision_row(pg))
    pg.execute(
        "UPDATE personal_agent_registry SET backend_metadata=%s::jsonb WHERE user_id='synthetic-owner'",
        (json.dumps({"filesSetup": selection, "unexpected": True}),),
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        claim_provision(pg, observed=provision_row(pg))
    pg.execute(
        "UPDATE personal_agent_registry SET backend_metadata='{\"filesSetup\":null}'::jsonb "
        "WHERE user_id='synthetic-owner'"
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        claim_provision(pg, observed=provision_row(pg))
    pg.execute(
        "UPDATE personal_agent_registry SET backend_metadata=%s::jsonb WHERE user_id='synthetic-owner'",
        (json.dumps({"filesSetup": selection}),),
    )
    changed_cloud = {
        "user_id": "synthetic-owner",
        "hushh_id": "ha1_provision",
        "phone_e164_hash": "synthetic-hash",
        "user_cloud_project": "foreign-project",
    }
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        pg.execute(
            "SELECT claim_personal_agent_provision(%s,%s,%s::jsonb,%s::jsonb)",
            (
                "synthetic-owner",
                "b" * 32,
                json.dumps(provision_row(pg)),
                json.dumps(changed_cloud),
            ),
        )
    with connect(pg) as publisher:
        with publisher.cursor() as cursor:
            cursor.execute(
                "SELECT 1 FROM byoc_setup_jobs WHERE user_id='synthetic-owner' FOR UPDATE"
            )
        with pytest.raises(psycopg2.errors.LockNotAvailable):
            claim_provision(pg, observed=provision_row(pg))
    reservation = claim_provision(pg, observed=provision_row(pg))
    assert reservation["phase"] == "reserved"
    assert provision_row(pg)["backend_metadata"]["filesSetup"] == selection


def test_provision_claim_refuses_changed_cloud_and_missing_guard(provision_pg):
    pg = provision_pg
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status) VALUES ('synthetic-owner','ha1_provision','pending')"
    )
    before = provision_row(pg)
    pg.execute(
        "UPDATE personal_agent_registry SET user_cloud_region='changed' WHERE user_id='synthetic-owner'"
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege, match="observation changed"):
        claim_provision(pg, observed=before)
    pg.execute(
        "ALTER TABLE personal_agent_registry DISABLE TRIGGER zy_personal_agent_provision_registry"
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege, match="guards unavailable"):
        claim_provision(pg, observed=provision_row(pg))


def test_provision_publication_preserves_heartbeat_and_refuses_foreign_attempt(provision_pg):
    pg = provision_pg
    claim_provision(pg)
    pg.execute(
        "UPDATE personal_agent_registry SET last_heartbeat_at=now(),health_state='healthy',backend_metadata=backend_metadata || '{\"observed\":{\"revision\":\"synthetic\"}}'::jsonb WHERE user_id='synthetic-owner'"
    )
    assert not publish_provision(pg, "reserved", "substrate", attempt="b" * 32)
    assert publish_provision(pg, "reserved", "substrate", {"resourceIds": ["synthetic-resource"]})
    row = provision_row(pg)
    assert row["backend_metadata"]["observed"] == {"revision": "synthetic"}
    assert row["last_heartbeat_at"] is not None
    assert row["backend_metadata"]["provisionAttempt"]["evidence"]["substrate"]["resourceIds"] == [
        "synthetic-resource"
    ]
    for statement in (
        "UPDATE personal_agent_registry SET status='provisioned'",
        "UPDATE personal_agent_registry SET backend_metadata='{}'",
        "UPDATE personal_agent_registry SET user_cloud_region='foreign-region'",
        "DELETE FROM personal_agent_registry",
    ):
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            pg.execute(statement)


def test_erasure_captures_provision_attempt_and_refuses_publication(provision_pg):
    pg = provision_pg
    claim_provision(pg)
    row = provision_row(pg)
    reservation = pg.execute(
        "SELECT reserve_personal_agent_erasure('synthetic-owner','erase-attempt')"
    )[0][0]
    assert reservation["registrySnapshot"] == row
    assert not publish_provision(pg, "reserved", "substrate")
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        claim_provision(pg, attempt="b" * 32, observed=provision_row(pg))
    assert provision_row(pg)["status"] == "suspended"


def test_provision_claim_refuses_deleted_owner(provision_pg):
    pg = provision_pg
    pg.execute(
        "INSERT INTO account_deletion_tombstones(user_id_hash) VALUES ('sha256:' || encode(digest('synthetic-owner','sha256'),'hex'))"
    )
    with pytest.raises(psycopg2.errors.InsufficientPrivilege, match="owner deleted"):
        claim_provision(pg)
    assert pg.execute("SELECT count(*) FROM personal_agent_registry") == [(0,)]


@pytest.mark.parametrize("erasure", [False, True])
def test_late_provision_ack_retains_evidence_without_reopening(provision_pg, erasure):
    pg = provision_pg
    claim_provision(pg)
    assert publish_provision(pg, "reserved", "substrate")
    assert publish_provision(pg, "substrate", "host_requested")
    if erasure:
        pg.execute("SELECT reserve_personal_agent_erasure('synthetic-owner','erase-attempt')")
    else:
        assert publish_provision(pg, "host_requested", "failed")
    before = provision_row(pg)
    ack = {
        "version": 1,
        "ownerId": "synthetic-owner",
        "attemptId": "a" * 32,
        "expectedPhase": "host_requested",
        "nextPhase": "host_requested",
        "evidence": {
            "creationAcknowledgement": {
                "service": "synthetic-service",
                "serviceUid": "synthetic-uid",
            }
        },
    }
    sql = "SELECT retain_personal_agent_provision_ack('synthetic-owner',%s::jsonb)"
    assert pg.execute(sql, (json.dumps({**ack, "attemptId": "b" * 32}),)) == [(False,)]
    assert pg.execute(sql, (json.dumps(ack),)) == [(True,)]
    assert pg.execute(sql, (json.dumps(ack),)) == [(True,)]
    assert pg.execute(sql, (json.dumps({**ack, "evidence": {"serviceUid": "replacement"}}),)) == [
        (False,)
    ]
    after = provision_row(pg)
    assert {k: v for k, v in after.items() if k != "backend_metadata"} == {
        k: v for k, v in before.items() if k != "backend_metadata"
    }
    assert not publish_provision(pg, "host_requested", "host_acknowledged")


def test_provision_null_arguments_never_publish_or_claim(provision_pg):
    pg = provision_pg
    assert pg.execute("SELECT publish_personal_agent_provision(NULL,NULL,NULL,NULL,'{}')") == [
        (False,)
    ]
    claim_provision(pg)
    assert pg.execute(
        "SELECT publish_personal_agent_provision('synthetic-owner',%s,'reserved',NULL,'{}')",
        ("a" * 32,),
    ) == [(False,)]
    assert provision_row(pg)["backend_metadata"]["provisionAttempt"]["phase"] == "reserved"


def test_provision_owner_claim_is_exclusive_in_postgres(provision_pg):
    pg = provision_pg
    desired = json.dumps(
        {
            "user_id": "synthetic-owner",
            "hushh_id": "ha1_provision",
            "phone_e164_hash": "synthetic-hash",
        }
    )
    with ThreadPoolExecutor(max_workers=2) as pool:

        def claim(token):
            try:
                return pg.execute(
                    "SELECT claim_personal_agent_provision('synthetic-owner',%s,NULL,%s::jsonb)",
                    (token * 32, desired),
                )[0][0]["attemptId"]
            except psycopg2.errors.InsufficientPrivilege:
                return None

        results = list(pool.map(claim, ["a", "b"]))
    assert sum(r is not None for r in results) == 1
    assert provision_row(pg)["backend_metadata"]["provisionAttempt"]["attemptId"] in results


@pytest.mark.parametrize(
    "barrier",
    [
        None,
        "account_tombstone",
        "pod_tombstone",
        "wrong_attempt",
        "job_running",
        "no_job",
        "changed_snapshot",
        "receipt",
        "stale_snapshot",
    ],
)
def test_stale_restore_marker_cannot_bypass_erasure_barriers(provision_pg, barrier):
    pg = provision_pg
    pg.apply_file(ROOT / "db/migrations/parked/909_byoc_setup_jobs.sql")
    for path in sorted((ROOT / "db/migrations/parked").glob("*.sql")):
        if 918 <= int(path.name.split("_", 1)[0]) <= 940:
            pg.apply_file(path)
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status,backend_metadata) VALUES ('synthetic-owner','ha1_restore','provisioned','{}')"
    )
    pg.execute(
        "INSERT INTO byoc_setup_jobs(user_id,job_id,project_id,status) VALUES ('synthetic-owner','setup','owner-project','recorded')"
    )
    attempt = "a" * 32
    reservation = pg.execute(
        "SELECT reserve_personal_agent_erasure('synthetic-owner',%s)", (attempt,)
    )[0][0]
    if barrier == "account_tombstone":
        pg.execute(
            "INSERT INTO account_deletion_tombstones(user_id_hash) VALUES ('sha256:'||encode(sha256(convert_to('synthetic-owner','UTF8')),'hex'))"
        )
    elif barrier == "pod_tombstone":
        pg.execute(
            "INSERT INTO personal_agent_deletion_tombstones(hushh_id) VALUES ('ha1_restore')"
        )
    elif barrier == "job_running":
        pg.execute("UPDATE byoc_setup_jobs SET status='running'")
    elif barrier == "no_job":
        pg.execute("DELETE FROM byoc_setup_jobs")
    elif barrier == "receipt":
        # Seed a later-stage snapshot as a fixture; the normal guard prohibits this write.
        pg.execute(
            "ALTER TABLE personal_agent_registry DISABLE TRIGGER zz_personal_agent_erasure_registry"
        )
        pg.execute(
            "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,'{erasure,memoryBinding}','{}')"
        )
        pg.execute(
            "ALTER TABLE personal_agent_registry ENABLE TRIGGER zz_personal_agent_erasure_registry"
        )
    if barrier == "stale_snapshot":
        with connect(pg) as old, old.cursor() as cursor:
            cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            cursor.execute("SELECT count(*) FROM account_deletion_tombstones")
            pg.execute(
                "INSERT INTO account_deletion_tombstones(user_id_hash) VALUES ('sha256:'||encode(sha256(convert_to('synthetic-owner','UTF8')),'hex'))"
            )
            cursor.execute("SELECT set_config('hussh.erasure_restore_attempt',%s,true)", (attempt,))
            with pytest.raises(psycopg2.errors.InsufficientPrivilege):
                cursor.execute(
                    "UPDATE personal_agent_registry SET status='provisioned',backend_metadata='{}' WHERE user_id='synthetic-owner'"
                )
        assert pg.execute("SELECT status FROM personal_agent_registry") == [("suspended",)]
        return
    snapshot_metadata = reservation["registrySnapshot"]["backend_metadata"]
    if barrier == "changed_snapshot":
        snapshot_metadata = {"unexpected": True}

    def restore():
        with connect(pg) as conn, conn.cursor() as cursor:
            cursor.execute(
                "SELECT set_config('hussh.erasure_restore_attempt',%s,true)",
                ("b" * 32 if barrier == "wrong_attempt" else attempt,),
            )
            cursor.execute(
                "UPDATE personal_agent_registry SET status='provisioned',backend_metadata=%s::jsonb WHERE user_id='synthetic-owner'",
                (json.dumps(snapshot_metadata),),
            )

    if barrier is None:
        restore()
        assert pg.execute(
            "SELECT status,backend_metadata ? 'erasure' FROM personal_agent_registry"
        ) == [("provisioned", False)]
    else:
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            restore()
        assert pg.execute(
            "SELECT status,backend_metadata ? 'erasure' FROM personal_agent_registry"
        ) == [("suspended", True)]


def _install_erasure_predicate_comparison(pg):
    # Isolate stage-shape equivalence; the complete erasure journey above proves
    # the real KMS/Files prerequisites. Both old and new predicates use these
    # same bounded prerequisite results, including the false case.
    for name, args in (
        ("valid_erasure_kms_receipt", "r jsonb, stage text, receipt jsonb"),
        ("valid_erasure_files_receipt", "r jsonb, kind text, stage text, receipt jsonb"),
    ):
        pg.execute(
            f"CREATE FUNCTION public.{name}({args}) RETURNS boolean LANGUAGE sql "
            "IMMUTABLE AS $$ SELECT (r->>'prerequisiteValid')::boolean $$"
        )
    for filename, family in (
        ("925_personal_agent_secret_erasure.sql", "secret"),
        ("941_personal_agent_files_erasure.sql", "account"),
    ):
        source = (ROOT / "db/migrations/parked" / filename).read_text()
        start = source.index(f"CREATE OR REPLACE FUNCTION public.valid_erasure_{family}_receipt(")
        definition = source[start : source.index("\n$$;", start) + 4]
        for renamed in ("secret", "account"):
            definition = definition.replace(
                f"valid_erasure_{renamed}_receipt", f"before942_erasure_{renamed}_receipt"
            )
        pg.execute(definition)
    pg.apply_file(ROOT / "db/migrations/parked/942_personal_agent_erasure_validation_cost.sql")


def _stage_receipt_fixture():
    identity = {"email": "runtime@synthetic-project.iam.gserviceaccount.com"}
    secret = {
        "type": "secret",
        "id": "signing",
        "disposition": "created",
        "identity": {
            "name": "projects/synthetic-project/secrets/signing",
            "projectId": "synthetic-project",
            "createTime": "2026-09-01",
        },
    }
    account = {
        "type": "service_account",
        "id": identity["email"],
        "disposition": "created",
        "identity": identity,
    }
    reservation = {
        "ownerId": "synthetic-owner",
        "attemptId": "synthetic-attempt",
        "prerequisiteValid": True,
        "registrySnapshot": {"user_cloud_project": "synthetic-project"},
        "writerDisabled": {"runtimeIdentity": identity},
        "substrateInventory": {
            "plannedResources": [{"type": x["type"], "id": x["id"]} for x in (secret, account)],
            "resourceObservations": [secret, account],
        },
    }
    for family, observation in (("secret", secret), ("account", account)):
        payload = {
            "ownerId": reservation["ownerId"],
            "attemptId": reservation["attemptId"],
            "resourceObservation": observation,
            **({"etag": "synthetic-etag"} if family == "secret" else {}),
        }
        reservation[family + "Erasure"] = {
            stage: {**payload, "status": status}
            for stage, status in (
                ("admission", "admitted"),
                ("acknowledgement", "acknowledged"),
                ("deletion", "absent"),
            )
        }
    return reservation


def test_erasure_stage_predicates_preserve_rejection_and_null_semantics(pg):
    from copy import deepcopy

    _install_erasure_predicate_comparison(pg)
    base = _stage_receipt_fixture()
    for family in ("secret", "account"):
        candidates = [deepcopy(base), {**deepcopy(base), "prerequisiteValid": False}]
        for predecessor in ("admission", "acknowledgement"):
            original = base[family + "Erasure"][predecessor]
            for replacement in (
                None,
                "invalid",
                [],
                {},
                {**original, "status": None},
                {**original, "status": "wrong"},
                {**original, "extra": True},
                {**original, "ownerId": "foreign"},
            ):
                changed = deepcopy(base)
                changed[family + "Erasure"][predecessor] = replacement
                candidates.append(changed)
            missing = deepcopy(base)
            del missing[family + "Erasure"][predecessor]
            candidates.append(missing)
        for reservation in candidates:
            for stage in ("admission", "acknowledgement", "deletion"):
                receipt = base[family + "Erasure"][stage]
                for current in (receipt, {k: v for k, v in receipt.items() if k != "status"}):
                    values = (json.dumps(reservation), stage, json.dumps(current))
                    old, new = pg.execute(
                        f"SELECT before942_erasure_{family}_receipt(%s::jsonb,%s,%s::jsonb), "
                        f"valid_erasure_{family}_receipt(%s::jsonb,%s,%s::jsonb)",
                        values + values,
                    )[0]
                    assert new is old, (family, stage, old, new)


@pytest.mark.asyncio
async def test_reapprove_standing_pkm_read_reopens_lineage_through_real_postgres_guard(
    pg, monkeypatch
):
    from sqlalchemy import create_engine

    from db.db_client import DatabaseClient
    from hushh_mcp.services import consent_audit_chain_service
    from hushh_mcp.services import personal_agent_grant_service as grants
    from hushh_mcp.services.consent_db import ConsentDBService

    expiry = int(time.time() * 1000) + 86_400_000
    engine = create_engine(f"postgresql+psycopg2://hushh@/postgres?host={pg.dir}&port={pg.port}")
    ledger = ConsentDBService()
    monkeypatch.setattr(ledger, "_get_db", lambda: DatabaseClient(engine))
    monkeypatch.setattr(consent_audit_chain_service, "append_consent_receipt_safe", AsyncMock())
    monkeypatch.setattr(grants, "personal_agent_enabled", lambda: True)
    issued_counter = {"n": 0}

    def _issue(**_kwargs):
        issued_counter["n"] += 1
        return SimpleNamespace(
            token=f"HCT:synthetic-{issued_counter['n']}",
            expires_at=expiry,
        )

    monkeypatch.setattr(grants, "issue_token", _issue)
    validator = AsyncMock(return_value=(True, None, object()))
    service = grants.PersonalAgentGrantService()
    try:
        # 1. Initial standing grant succeeds.
        initial = await service.issue_standing_pkm_read("synthetic-owner", ledger=ledger)
        assert initial["token"] == "HCT:synthetic-1"

        # 2. Pod deprovision / owner revocation closes automatic renewal.
        await service.revoke_standing_pkm_read("synthetic-owner", ledger=ledger)
        with pytest.raises(PermissionError, match="renewal authority unavailable"):
            await service.issue_or_reuse_standing_pkm_read(
                "synthetic-owner",
                ledger=ledger,
                lookup=ledger.get_active_tokens,
                validator=validator,
            )

        # 3. Explicit owner re-approval succeeds through the real Postgres guard.
        reapproved = await service.reapprove_standing_pkm_read("synthetic-owner", ledger=ledger)
        assert reapproved["token"] == "HCT:synthetic-3"

        # 4. Subsequent standing-read reuse succeeds cleanly on the fresh owner-approved grant.
        reused = await service.issue_or_reuse_standing_pkm_read(
            "synthetic-owner",
            ledger=ledger,
            lookup=ledger.get_active_tokens,
            validator=validator,
        )
        assert reused["reused"] is True
        assert reused["token"] == reapproved["token"]
    finally:
        engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("lookup_unavailable", [False, True])
async def test_status_and_bootstrap_cannot_reapprove_a_revoked_read(
    pg, monkeypatch, lookup_unavailable
):
    from sqlalchemy import create_engine

    from api.routes import db_proxy
    from api.routes.one import personal_agent
    from db.db_client import DatabaseClient
    from hushh_mcp.services import consent_audit_chain_service, personal_agent_grant_service
    from hushh_mcp.services.byoc_setup_job_service import ByocSetupJobRepo
    from hushh_mcp.services.consent_db import ConsentDBService
    from tests.test_pooled_sandbox_cutover import _enable_cutover, _FakeRegistry

    _enable_cutover(monkeypatch)
    owner = "synthetic-owner"
    with connect(pg) as conn:
        insert(conn, event("REVOKED", token="denial"))
    engine = create_engine(f"postgresql+psycopg2://hushh@/postgres?host={pg.dir}&port={pg.port}")
    monkeypatch.setattr(ConsentDBService, "_get_db", lambda self: DatabaseClient(engine))
    monkeypatch.setattr(consent_audit_chain_service, "append_consent_receipt_safe", AsyncMock())
    monkeypatch.setattr(personal_agent_grant_service, "personal_agent_enabled", lambda: True)
    monkeypatch.setattr(
        personal_agent_grant_service,
        "issue_token",
        lambda **_: SimpleNamespace(
            token="synthetic-only", expires_at=int(time.time() * 1000) + 86400000
        ),
    )
    lookup = AsyncMock(side_effect=OSError()) if lookup_unavailable else AsyncMock(return_value=[])
    monkeypatch.setattr(ConsentDBService, "get_active_tokens", lookup)
    monkeypatch.setattr(ByocSetupJobRepo, "_current", AsyncMock(return_value=None))
    monkeypatch.setattr(
        personal_agent.ActorIdentityService,
        "get_many",
        AsyncMock(return_value={owner: {"phone_verified": True}}),
    )
    registry = _FakeRegistry()
    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_registry_repo.PersonalAgentRegistryRepo",
        lambda: registry,
    )
    monkeypatch.setattr(
        db_proxy.VaultKeysService,
        "get_pre_vault_state",
        AsyncMock(return_value={"vaultStatus": "active"}),
    )
    try:
        for _ in range(2):
            await personal_agent.resolve_personal_agent_status(user_id=owner, registry=registry)
        lookup.assert_not_awaited()
        for _ in range(2):
            result = await db_proxy.vault_bootstrap_state(
                db_proxy.VaultBootstrapStateRequest(userId=owner), firebase_uid=owner
            )
            assert "cloud" not in result.setupCapabilityIds
        assert pg.execute("SELECT action FROM consent_audit") == [("REVOKED",)]
        assert registry.upserts == []
        assert lookup.await_count == 2
    finally:
        engine.dispose()
