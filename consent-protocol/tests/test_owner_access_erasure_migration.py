"""Parked migration 949: the pod's checkpoint, then the receipt, each retained once.

Static shape always; behaviour against a disposable PostgreSQL when one is installed.
The receipt under test is the one ``azure_agent_erasure.receipt_for`` really builds,
so the Python shape and the SQL validator cannot drift apart unnoticed.
"""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from tests.pkm_conformance import postgres_harness
from tests.pkm_conformance.postgres_harness import TempPostgres, database_available

psycopg2 = pytest.importorskip("psycopg2")

ROOT = Path(__file__).resolve().parents[1]
PARKED = ROOT / "db/migrations/parked"
MIGRATION = PARKED / "949_personal_agent_owner_access_erasure.sql"
ROLLBACK = ROOT / "db/migrations/rollback/949_personal_agent_owner_access_erasure.rollback.sql"
PROVIDER_MIGRATION = PARKED / "960_owner_erasure_provider_outcomes.sql"
PROVIDER_ROLLBACK = ROOT / "db/migrations/rollback/960_owner_erasure_provider_outcomes.rollback.sql"
OWNER = "synthetic-owner"
HUSHH_ID = "ha1_abcdefghijklmnopqrstuvwxyz234567"
TENANT = "11111111-1111-1111-1111-111111111111"
SUB = "22222222-2222-2222-2222-222222222222"
_needs_pg = pytest.mark.skipif(not database_available(), reason="local PostgreSQL unavailable")


def test_949_is_manifested_after_948_with_a_rollback():
    ordered = json.loads((ROOT / "db/dev_migration_manifest.json").read_text())[
        "ordered_migrations"
    ]
    assert ordered.index(MIGRATION.name) == ordered.index("948_personal_agent_user_azure.sql") + 1
    assert ROLLBACK.is_file()
    assert ordered.index(PROVIDER_MIGRATION.name) > ordered.index(MIGRATION.name)
    assert PROVIDER_ROLLBACK.is_file()


def test_the_guard_is_943s_verbatim_plus_two_transitions():
    """Rewriting the guard by hand once dropped earlier transitions (see 940)."""

    def guard(path: Path) -> str:
        text = path.read_text()
        start = text.index(
            "CREATE OR REPLACE FUNCTION public.guard_personal_agent_erasure_registry()"
        )
        return text[start : text.index("$$;", start)]

    previous = guard(PARKED / "943_personal_agent_files_upgrade_evidence.sql")
    composed = guard(MIGRATION)
    assert guard(ROLLBACK) == previous
    assert composed.count("ownerAccessErasure") == 4
    assert composed.count("agentCryptoErase") == 3
    removed = [line for line in previous.splitlines() if line not in composed.splitlines()]
    assert removed == []


def _resource_group() -> str:
    from hushh_mcp.services.azure_setup_plan import resource_group_name

    return resource_group_name(HUSHH_ID)


def _pod_receipt(**pod: object) -> dict:
    return {
        "status": "erased", "erased": True, "hushhId": HUSHH_ID, "attemptId": "attempt-1",
        "service": "ca-hussh-one-pod", "serviceUid": "incarnation-1",
        "revision": "ca-hussh-one-pod--r1", "deleted": 6, "alreadyAbsent": 3, "records": 3,
        "providerRevoked": 2, "providerUnconfirmed": 0, "providerUnavailable": 0,
        "providerCoverage": "connector_history_v1",
        **pod,
    }  # fmt: skip


def _checkpoint(**pod: object) -> dict:
    return {"agentErased": _pod_receipt(**pod), "resume": {"setupNonce": "0123456789abcdef"}}


def _receipt(**pod: object) -> dict:
    from hushh_mcp.services.azure_agent_erasure import receipt_for
    from hushh_mcp.services.azure_setup_plan import PlanInputs

    inputs = PlanInputs(
        hushh_id=HUSHH_ID, tenant_id=TENANT, subscription_id=SUB, location="eastus2",
        resource_group=_resource_group(), nonce="0123456789abcdef",
    )  # fmt: skip
    group = f"/subscriptions/{SUB}/resourceGroups/{_resource_group()}"
    revoked = f"{group}/providers/Microsoft.Authorization/roleAssignments/abc"
    return receipt_for(
        inputs, pod_receipt=_pod_receipt(**pod), pod_revoked=[revoked], hussh_revoked=[revoked]
    )


@pytest.fixture
def pg(monkeypatch):
    monkeypatch.setattr(postgres_harness, "MIGRATIONS", [])
    server = TempPostgres(shared=True)
    try:
        server.start()
        schema = (ROOT / "db/legacy/init_legacy_schema.sql").read_text()
        table = schema.split("CREATE TABLE IF NOT EXISTS consent_audit (", 1)[1].split(";", 1)[0]
        server.execute("CREATE TABLE IF NOT EXISTS consent_audit (" + table)
        server.execute("CREATE TABLE IF NOT EXISTS actor_profiles (user_id TEXT PRIMARY KEY)")
        server.apply_file(ROOT / "db/migrations/201_account_deletion_tombstones.sql")
        server.apply_file(PARKED / "915_personal_agent_renewal_authority.sql")
        for name in (
            "900_personal_agent_registry.sql", "905_personal_agent_liveness.sql",
            "906_personal_agent_user_cloud.sql", "907_pod_lifecycle_events.sql",
            "908_personal_agent_tombstone_metadata.sql", "911_pod_migration_jobs.sql",
            "912_personal_agent_status_migrating.sql", "914_personal_agent_billing_space_id.sql",
            "916_personal_agent_erasure_admission.sql", "917_personal_agent_provision_admission.sql",
            "909_byoc_setup_jobs.sql",
        ):  # fmt: skip
            server.apply_file(PARKED / name)
        for path in sorted(PARKED.glob("*.sql")):
            if 918 <= int(path.name.split("_", 1)[0]) <= 943:
                server.apply_file(path)
        server.apply_file(PARKED / "948_personal_agent_user_azure.sql")
        server.apply_file(MIGRATION)
        server.apply_file(PROVIDER_MIGRATION)
        yield server
    finally:
        server.stop()


def _reserve(pg, *, target: str = "user_azure") -> dict:
    metadata = {"serviceUid": "incarnation-1", "url": "https://agent.example.test"}
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status,backend,deployment_target,"
        "user_cloud_tenant_id,user_cloud_subscription_id,user_cloud_resource_group,"
        "user_cloud_region,user_cloud_project,backend_metadata) "
        "VALUES (%s,%s,'provisioned',%s,%s,%s,%s,%s,'eastus2',%s,%s::jsonb)",
        (
            OWNER, HUSHH_ID, target, target, TENANT, SUB, _resource_group(),
            "synthetic-project" if target == "user_gcp" else None, json.dumps(metadata),
        ),
    )  # fmt: skip
    return pg.execute("SELECT reserve_personal_agent_erasure(%s,'attempt-1')", (OWNER,))[0][0]


def _retain(pg, reservation: dict, receipt: dict) -> bool:
    return pg.execute(
        "SELECT retain_erasure_owner_access(%s,%s,%s::jsonb,%s::jsonb)",
        (OWNER, reservation["attemptId"], json.dumps(reservation), json.dumps(receipt)),
    )[0][0]


def _retain_checkpoint(pg, reservation: dict, checkpoint: dict) -> bool:
    return pg.execute(
        "SELECT retain_erasure_owner_access_checkpoint(%s,%s,%s::jsonb,%s::jsonb)",
        (OWNER, reservation["attemptId"], json.dumps(reservation), json.dumps(checkpoint)),
    )[0][0]


def _checkpointed(pg) -> dict:
    """A reservation whose pod confirmation is retained: what revocation starts from."""
    reservation = _reserve(pg)
    assert _retain_checkpoint(pg, reservation, _checkpoint()) is True
    return {**reservation, "agentCryptoErase": _checkpoint()}


def _preflight(pg, reservation: dict) -> bool:
    return pg.execute(
        "SELECT verify_erasure_owner_access_preflight(%s,%s,%s::jsonb)",
        (OWNER, reservation["attemptId"], json.dumps(reservation)),
    )[0][0]


@_needs_pg
def test_actual_repository_preflight_fences_old_schema_before_key_destruction(pg):
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    class Database:
        def execute_raw(self, query, parameters):
            bound = re.sub(r":([a-z_]+)", r"%(\1)s", query)
            rows = pg.execute(bound, parameters)
            return SimpleNamespace(data=[{"verified": rows[0][0]}])

    pg.apply_file(PROVIDER_ROLLBACK)
    reservation = _reserve(pg)
    repository = PersonalAgentRegistryRepo(client=Database())

    def permitted():
        return asyncio.run(
            repository.verify_erasure_owner_access_preflight(user_id=OWNER, reservation=reservation)
        )

    assert permitted() is False
    pg.apply_file(PROVIDER_MIGRATION)
    # A counters-only schema is not safe for the actual v4 producer response.
    pg.execute(
        "ALTER FUNCTION public.valid_erasure_owner_access_checkpoint(jsonb,jsonb) "
        "RENAME TO original_checkpoint_validator"
    )
    pg.execute(
        "CREATE FUNCTION public.valid_erasure_owner_access_checkpoint(jsonb,jsonb) "
        "RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ "
        "SELECT NOT ($2->'agentErased' ? 'providerCoverage') "
        "AND public.original_checkpoint_validator($1,$2) $$"
    )
    assert permitted() is False
    pg.execute("DROP FUNCTION public.valid_erasure_owner_access_checkpoint(jsonb,jsonb)")
    pg.execute(
        "ALTER FUNCTION public.original_checkpoint_validator(jsonb,jsonb) "
        "RENAME TO valid_erasure_owner_access_checkpoint"
    )
    assert permitted() is True
    # A preflight may have returned but the irreversible pod request not finished.
    # Removing support in this window must already be refused, before a checkpoint.
    with pytest.raises(psycopg2.errors.RaiseException, match="forward recovery"):
        pg.apply_file(PROVIDER_ROLLBACK)
    pg.execute("ROLLBACK")
    assert (
        _retain_checkpoint(pg, reservation, _checkpoint(providerRevoked=0, providerUnavailable=1))
        is True
    )
    with pytest.raises(psycopg2.errors.RaiseException, match="forward recovery"):
        pg.apply_file(PROVIDER_ROLLBACK)


@pytest.mark.parametrize("with_zero_counters", [False, True])
@_needs_pg
def test_legacy_checkpoint_remains_readable_without_claiming_provider_revocation(
    pg, with_zero_counters
):
    reservation = _reserve(pg)
    checkpoint = _checkpoint()
    checkpoint["agentErased"] = {
        key: value
        for key, value in checkpoint["agentErased"].items()
        if not key.startswith("provider")
    }
    if with_zero_counters:
        checkpoint["agentErased"].update(
            providerRevoked=0, providerUnconfirmed=0, providerUnavailable=0
        )
    assert _retain_checkpoint(pg, reservation, checkpoint) is True
    retained = pg.execute(
        "SELECT backend_metadata#>'{erasure,agentCryptoErase}' "
        "FROM personal_agent_registry WHERE user_id=%s",
        (OWNER,),
    )[0][0]
    assert retained == checkpoint
    assert (
        pg.execute(
            "SELECT erasure_provider_revocation_complete(%s::jsonb)",
            (json.dumps({**reservation, "agentCryptoErase": retained}),),
        )[0][0]
        is False
    )


@_needs_pg
def test_the_checkpoint_precedes_the_receipt_and_each_is_retained_once(pg):
    reservation, checkpoint, receipt = _reserve(pg), _checkpoint(), _receipt()
    assert _preflight(pg, reservation) is True
    assert _preflight(pg, {**reservation, "attemptId": "attempt-2"}) is False
    # No receipt before the pod's confirmation is checkpointed.
    assert _retain(pg, reservation, receipt) is False
    assert _retain_checkpoint(pg, {**reservation, "attemptId": "attempt-2"}, checkpoint) is False
    assert _retain_checkpoint(pg, reservation, checkpoint) is True
    assert _preflight(pg, reservation) is False  # never a second irreversible erase
    assert _retain_checkpoint(pg, reservation, checkpoint) is True  # an identical retry
    assert _retain_checkpoint(pg, reservation, _checkpoint(deleted=0, alreadyAbsent=9)) is False
    assert _retain(pg, reservation, receipt) is False  # expected must carry the checkpoint
    checkpointed = {**reservation, "agentCryptoErase": checkpoint}
    assert (
        pg.execute(
            "SELECT erasure_provider_revocation_complete(%s::jsonb)",
            (json.dumps(checkpointed),),
        )[0][0]
        is True
    )
    assert _preflight(pg, checkpointed) is False
    assert _retain(pg, checkpointed, receipt) is True
    assert _retain(pg, checkpointed, receipt) is True  # an identical retry is acknowledged
    assert (
        _retain(pg, checkpointed, {**receipt, "nextStep": f"Delete {_resource_group()} now"})
        is False
    )
    status, erasure = pg.execute(
        "SELECT status, backend_metadata->'erasure' FROM personal_agent_registry WHERE user_id=%s",
        (OWNER,),
    )[0]
    assert status == "suspended" and erasure == {**checkpointed, "ownerAccessErasure": receipt}


@pytest.mark.parametrize(
    "mutation",
    [
        lambda c: {**c, "resume": {"setupNonce": "not-a-nonce"}},
        lambda c: {**c, "resume": {"setupNonce": "0123456789abcdef", "extra": "x"}},
        lambda c: {**c, "extra": "field"},
        lambda c: {k: v for k, v in c.items() if k != "resume"},
        lambda c: {**c, "agentErased": {**c["agentErased"], "erased": False}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "attemptId": "attempt-2"}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "serviceUid": "replaced"}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "content": "private"}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "deleted": -1}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "records": "3"}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "providerRevoked": True}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "providerUnconfirmed": 127}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "providerUnavailable": 1}},
        lambda c: {**c, "agentErased": {**c["agentErased"], "providerCoverage": "legacy"}},
        lambda c: {
            **c,
            "agentErased": {
                k: v
                for k, v in c["agentErased"].items()
                if k not in {"providerRevoked", "providerUnconfirmed", "providerUnavailable"}
            },
        },
        lambda c: {
            **c,
            "agentErased": {k: v for k, v in c["agentErased"].items() if k != "providerRevoked"},
        },
    ],
)
@_needs_pg
def test_a_checkpoint_that_does_not_describe_this_agent_is_refused(pg, mutation):
    reservation = _reserve(pg)
    assert _retain_checkpoint(pg, reservation, mutation(_checkpoint())) is False
    assert _preflight(pg, reservation) is True  # nothing was retained


@pytest.mark.parametrize(
    "mutation",
    [
        lambda r: {**r, "subscriptionId": "33333333-3333-3333-3333-333333333333"},
        lambda r: {
            **r,
            "remainingResources": [*r["remainingResources"], "/subscriptions/x/resourceGroups/y"],
        },
        lambda r: {**r, "agentErased": {**r["agentErased"], "erased": False}},
        lambda r: {**r, "agentErased": {**r["agentErased"], "attemptId": "attempt-2"}},
        lambda r: {**r, "agentErased": {**r["agentErased"], "serviceUid": "replaced"}},
        lambda r: {**r, "keyVault": {**r["keyVault"], "purgeProtection": False}},
        lambda r: {**r, "extra": "field"},
        lambda r: {k: v for k, v in r.items() if k != "nextStep"},
    ],
)
@_needs_pg
def test_a_receipt_that_does_not_describe_this_agent_is_refused(pg, mutation):
    assert _retain(pg, _checkpointed(pg), mutation(_receipt())) is False


@_needs_pg
def test_only_an_owner_azure_reservation_takes_the_receipt(pg):
    reservation = _reserve(pg, target="user_gcp")
    assert _preflight(pg, reservation) is False
    assert _retain_checkpoint(pg, reservation, _checkpoint()) is False
    assert _retain(pg, reservation, _receipt()) is False


def _direct_write(pg, field: str, value: dict) -> None:
    pg.execute(
        "UPDATE personal_agent_registry SET backend_metadata=jsonb_set(backend_metadata,"
        "ARRAY['erasure',%s],%s::jsonb,true) WHERE user_id=%s",
        (field, json.dumps(value), OWNER),
    )


@_needs_pg
def test_the_guard_refuses_a_direct_write_of_an_invalid_receipt(pg):
    _reserve(pg)
    for field, value in (
        ("ownerAccessErasure", {"version": 1}),
        ("ownerAccessErasure", _receipt()),  # valid, but nothing was checkpointed
        ("agentCryptoErase", {**_checkpoint(), "resume": {}}),
    ):
        with pytest.raises(psycopg2.errors.InsufficientPrivilege):
            _direct_write(pg, field, value)


@_needs_pg
def test_the_checkpoint_is_written_once_and_never_after_the_receipt(pg):
    checkpointed = _checkpointed(pg)
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        _direct_write(pg, "agentCryptoErase", _checkpoint(deleted=0, alreadyAbsent=9))
    assert _retain(pg, checkpointed, _receipt()) is True
    with pytest.raises(psycopg2.errors.InsufficientPrivilege):
        _direct_write(pg, "agentCryptoErase", _checkpoint(deleted=0, alreadyAbsent=9))


@_needs_pg
def test_the_rollback_round_trips_and_refuses_to_drop_a_retained_receipt(pg):
    pg.apply_file(ROLLBACK)
    assert (
        pg.execute("SELECT to_regprocedure('public.valid_erasure_owner_access(jsonb,jsonb)')")[0][0]
        is None
    )
    pg.apply_file(MIGRATION)
    pg.apply_file(PROVIDER_MIGRATION)
    checkpointed = _checkpointed(pg)  # a retained checkpoint alone already refuses
    with pytest.raises(psycopg2.errors.RaiseException, match="reconciled before rollback"):
        pg.apply_file(ROLLBACK)
    pg.execute("ROLLBACK")  # the refused rollback file left its transaction aborted
    assert _retain(pg, checkpointed, _receipt()) is True
    with pytest.raises(psycopg2.errors.RaiseException, match="reconciled before rollback"):
        pg.apply_file(ROLLBACK)
