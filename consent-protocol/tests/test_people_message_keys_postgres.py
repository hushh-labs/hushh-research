"""Real key enrollment/rotation races and migration preservation in owned PostgreSQL."""

import base64
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from time import monotonic, sleep
from uuid import uuid4

import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from test_direct_message_feed_projection_postgres import (
    _seed_people,
)
from test_direct_message_feed_projection_postgres import (
    projection_db as projection_db,
)

from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash
from hushh_mcp.services.people_message_keys import PeopleKeyError, PeopleMessageKeys

pytestmark = pytest.mark.db
ROOT = Path(__file__).resolve().parents[1]
SQL = (ROOT / "db/migrations/480_direct_message_client_keys.sql").read_text(encoding="utf-8")


def candidate():
    key = ec.generate_private_key(ec.SECP256R1()).public_key().public_numbers()

    def encode(value):
        return base64.urlsafe_b64encode(value.to_bytes(32, "big")).decode().rstrip("=")

    return {
        "keyId": str(uuid4()),
        "publicKeyJwk": {"kty": "EC", "crv": "P-256", "x": encode(key.x), "y": encode(key.y)},
        "encryptedPrivateKey": {
            "algorithm": "aes-256-gcm",
            "encoding": "base64",
            "ciphertext": base64.b64encode(b"synthetic opaque private-key backup").decode(),
            "iv": base64.b64encode(b"i" * 12).decode(),
            "tag": base64.b64encode(b"t" * 16).decode(),
        },
    }


@pytest.fixture
def directory(projection_db, monkeypatch):
    monkeypatch.setenv("DIRECT_MESSAGES_CLIENT_E2EE_ENABLED", "1")
    monkeypatch.setenv("APP_SIGNING_KEY", "test_secret_key_for_ci_only_32chars_min")
    _seed_people(projection_db)
    with projection_db.engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.exec_driver_sql(SQL, execution_options={"no_parameters": True})
        conn.exec_driver_sql(SQL, execution_options={"no_parameters": True})
    return PeopleMessageKeys(projection_db), projection_db


def test_registration_is_owner_scoped_idempotent_and_legacy_cipher_independent(
    directory, monkeypatch
):
    service, db = directory
    monkeypatch.delenv("DIRECT_MESSAGE_ENCRYPTION_KEY_V1", raising=False)
    alice, bob = candidate(), candidate()
    assert service.state("alice")["key"] is None
    enrolled = service.register("alice", alice, None)
    assert enrolled["key"] == alice
    assert service.register("alice", alice, None) == enrolled
    assert service.state("bob")["key"] is None
    service.register("bob", bob, None)
    assert service.state("alice")["key"] == alice
    assert service.state("bob")["key"] == bob
    assert "ownerId" not in json.dumps(enrolled)
    with db.engine.connect() as conn:
        assert (
            conn.execute(text("SELECT count(*) FROM direct_message_recipient_keys")).scalar_one()
            == 2
        )


def test_two_installations_cannot_replace_each_others_first_key(directory):
    service, db = directory
    start = Barrier(2)
    records = [candidate(), candidate()]

    def enroll(record):
        start.wait(timeout=5)
        try:
            return service.register("alice", record, None)
        except PeopleKeyError as error:
            return error.code

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(enroll, records))
    assert sum(isinstance(result, dict) for result in results) == 1
    assert "PEOPLE_KEY_CHANGED" in results
    with db.engine.connect() as conn:
        assert (
            conn.execute(text("SELECT count(*) FROM direct_message_recipient_keys")).scalar_one()
            == 1
        )


def test_rotation_retains_exact_historical_backups_and_refuses_stale_or_retired_writers(directory):
    service, db = directory
    first, second = candidate(), candidate()
    service.register("alice", first, None)
    with pytest.raises(PeopleKeyError, match="changed"):
        service.register("alice", second, None)
    service.register("alice", second, first["keyId"])
    assert service.state("alice")["key"] == second
    with db.engine.connect() as conn:
        row = (
            conn.execute(
                text(
                    "SELECT status,encrypted_private_key FROM direct_message_recipient_keys WHERE key_id=CAST(:key AS UUID)"
                ),
                {"key": first["keyId"]},
            )
            .mappings()
            .one()
        )
        assert row["status"] == "rotated"
        assert row["encrypted_private_key"] == first["encryptedPrivateKey"]
    with pytest.raises(PeopleKeyError):
        service.register("alice", first, second["keyId"])
    changed = {
        **second,
        "encryptedPrivateKey": first["encryptedPrivateKey"]
        | {"ciphertext": base64.b64encode(b"changed ciphertext").decode()},
    }
    with pytest.raises(PeopleKeyError):
        service.register("alice", changed, second["keyId"])


def test_invalid_replacement_cannot_retire_the_current_key(directory):
    service, _ = directory
    first, invalid = candidate(), candidate()
    service.register("alice", first, None)
    invalid["publicKeyJwk"]["x"] = "A" * 43
    invalid["publicKeyJwk"]["y"] = "A" * 43
    with pytest.raises(PeopleKeyError):
        service.register("alice", invalid, first["keyId"])
    assert service.state("alice")["key"] == first


def test_database_rejects_private_or_null_public_material_and_immutable_backup_changes(directory):
    service, db = directory
    record = candidate()
    service.register("alice", record, None)
    for material in [
        {**record["publicKeyJwk"], "d": "private"},
        {**record["publicKeyJwk"], "x": None},
    ]:
        with pytest.raises(DBAPIError), db.engine.begin() as conn:
            conn.execute(
                text("""INSERT INTO direct_message_recipient_keys(user_id,key_id,public_key_jwk,encrypted_private_key)
                VALUES('bob',CAST(:key AS UUID),CAST(:public AS JSONB),CAST(:backup AS JSONB))"""),
                {
                    "key": str(uuid4()),
                    "public": json.dumps(material),
                    "backup": json.dumps(record["encryptedPrivateKey"]),
                },
            )
    with pytest.raises(DBAPIError), db.engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE direct_message_recipient_keys SET encrypted_private_key='{}'::JSONB WHERE user_id='alice'"
            )
        )
    assert service.state("alice")["key"] == record


def test_replay_preserves_keys_rollback_refuses_live_recovery_and_account_erasure_cascades(
    directory,
):
    service, db = directory
    record = candidate()
    service.register("alice", record, None)
    with db.engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.exec_driver_sql(SQL, execution_options={"no_parameters": True})
    assert service.state("alice")["key"] == record
    rollback = (
        ROOT / "db/migrations/rollback/480_direct_message_client_keys.rollback.sql"
    ).read_text(encoding="utf-8")
    with pytest.raises(DBAPIError), db.engine.begin() as conn:
        conn.exec_driver_sql(rollback, execution_options={"no_parameters": True})
    with db.engine.begin() as conn:
        conn.execute(text("DELETE FROM actor_identity_cache WHERE user_id='alice'"))
        conn.execute(text("DELETE FROM actor_profiles WHERE user_id='alice'"))
        assert (
            conn.execute(
                text("SELECT count(*) FROM direct_message_recipient_keys WHERE user_id='alice'")
            ).scalar_one()
            == 0
        )


def test_tombstone_blocks_stale_owner_key_enrollment(directory):
    service, db = directory
    with db.engine.begin() as conn:
        conn.execute(
            text("INSERT INTO account_deletion_tombstones(user_id_hash) VALUES(:digest)"),
            {"digest": account_deletion_user_hash("alice")},
        )
    with pytest.raises(PeopleKeyError, match="not available"):
        service.register("alice", candidate(), None)
    record = candidate()
    with pytest.raises(DBAPIError), db.engine.begin() as conn:
        conn.execute(
            text("""INSERT INTO direct_message_recipient_keys(user_id,key_id,public_key_jwk,encrypted_private_key)
            VALUES('alice',CAST(:key AS UUID),CAST(:public AS JSONB),CAST(:backup AS JSONB))"""),
            {
                "key": record["keyId"],
                "public": json.dumps(record["publicKeyJwk"]),
                "backup": json.dumps(record["encryptedPrivateKey"]),
            },
        )


def test_rollback_waits_for_pending_enrollment_before_deciding_recovery_is_empty(directory):
    service, db = directory
    record = candidate()
    rollback = (
        ROOT / "db/migrations/rollback/480_direct_message_client_keys.rollback.sql"
    ).read_text(encoding="utf-8")

    def rollback_candidate():
        with db.engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
            try:
                conn.exec_driver_sql("SET lock_timeout='5s'")
                conn.exec_driver_sql(rollback, execution_options={"no_parameters": True})
            except DBAPIError as error:
                return str(error.orig)
            finally:
                # The rollback file owns an explicit SQL transaction. DBAPI's
                # autocommit reset alone cannot retire an aborted BEGIN block.
                conn.exec_driver_sql("ROLLBACK")
        return "dropped"

    with db.engine.connect() as writer, ThreadPoolExecutor(max_workers=1) as pool:
        transaction = writer.begin()
        writer.execute(
            text("""INSERT INTO direct_message_recipient_keys(user_id,key_id,public_key_jwk,encrypted_private_key)
            VALUES('alice',CAST(:key AS UUID),CAST(:public AS JSONB),CAST(:backup AS JSONB))"""),
            {
                "key": record["keyId"],
                "public": json.dumps(record["publicKeyJwk"]),
                "backup": json.dumps(record["encryptedPrivateKey"]),
            },
        )
        future = pool.submit(rollback_candidate)
        try:
            deadline = monotonic() + 3
            while monotonic() < deadline:
                waiting = writer.execute(
                    text(
                        "SELECT count(*) FROM pg_locks WHERE relation='direct_message_recipient_keys'::regclass AND mode='AccessExclusiveLock' AND NOT granted"
                    )
                ).scalar_one()
                if waiting:
                    break
                sleep(0.01)
            assert waiting == 1
            transaction.commit()
        finally:
            if transaction.is_active:
                transaction.rollback()
        assert "PEOPLE_KEYS_IN_USE" in future.result(timeout=6)
    assert service.state("alice")["key"] == record


def test_disabled_directory_has_no_database_dependency(monkeypatch):
    monkeypatch.delenv("DIRECT_MESSAGES_CLIENT_E2EE_ENABLED", raising=False)

    def unavailable():
        raise AssertionError("Disabled key bootstrap must not initialize a database")

    monkeypatch.setattr("hushh_mcp.services.people_message_keys.get_db", unavailable)
    service = PeopleMessageKeys()
    assert service.state("alice") == {"enabled": False}
    with pytest.raises(PeopleKeyError) as raised:
        service.register("alice", {}, None)
    assert raised.value.status == 404
