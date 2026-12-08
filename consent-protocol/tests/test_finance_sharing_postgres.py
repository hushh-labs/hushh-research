"""Actual PostgreSQL proof of encrypted Finance grant authority and recovery."""

import base64
import json
import uuid

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from test_direct_message_feed_projection_postgres import _seed_people, projection_db  # noqa: F401

from hushh_mcp.services.finance_sharing_contract import CreateFinanceShare, RefreshFinanceShare
from hushh_mcp.services.finance_sharing_service import (
    FinanceSharingError,
    FinanceSharingService,
    require_advisor,
)


def envelope(key):
    return {
        "algorithm": "ECDH-P256-AES256-GCM",
        "recipientKeyId": key,
        "ciphertext": "A" * 64,
        "iv": "A" * 16,
        "senderEphemeralPublicKeyJwk": {"kty": "EC", "crv": "P-256", "x": "A" * 43, "y": "A" * 43},
    }


@pytest.fixture
def finance_db(projection_db, monkeypatch):  # noqa: F811
    db = projection_db
    _seed_people(db)
    monkeypatch.setenv(
        "DIRECT_MESSAGE_ENCRYPTION_KEY_V1", base64.urlsafe_b64encode(b"m" * 32).decode()
    )
    with db.engine.begin() as conn:
        conn.execute(
            text("""CREATE TABLE one_location_recipient_keys(user_id text,key_id text,status text,
          public_key_jwk jsonb,created_at timestamptz DEFAULT now());
          INSERT INTO one_location_recipient_keys(user_id,key_id,status,public_key_jwk)
            SELECT user_id,user_id||'-key','active','{}'::jsonb FROM actor_profiles;""")
        )
    db.apply_migrations(["435_finance_connection_sharing.sql"])
    db.apply_migrations(["435_finance_connection_sharing.sql"])
    db.apply_migrations(["446_finance_advisor_share_options.sql"])
    db.apply_migrations(["446_finance_advisor_share_options.sql"])
    return db, FinanceSharingService(db=db)


@pytest.mark.parametrize(
    "policy,expires",
    [
        ({"version": 1, "mode": "snapshot"}, None),
        ({"version": 3, "mode": "snapshot"}, None),
        ({"version": 2, "mode": "snapshot"}, None),
        ({"version": 3, "purpose": "verified_ria_share", "mode": "invalid"}, "2030-01-01"),
    ],
)
def test_advisor_expiry_migration_retains_other_snapshot_and_mode_guards(
    finance_db, policy, expires
):
    db, _service = finance_db
    with pytest.raises(DBAPIError):
        with db.engine.begin() as conn:
            conn.execute(
                text("""INSERT INTO finance_share_requests
                  (owner_user_id,id,fingerprint,policy,expires_at)
                  VALUES ('alice',CAST(:id AS uuid),:fingerprint,CAST(:policy AS jsonb),
                    CAST(:expires AS timestamptz))"""),
                {
                    "id": str(uuid.uuid4()),
                    "fingerprint": "a" * 64,
                    "policy": json.dumps(policy),
                    "expires": expires,
                },
            )


def body(db, mode="ongoing"):
    with db.engine.connect() as conn:
        people = (
            conn.execute(
                text(
                    "SELECT user_id,public_person_ref FROM actor_profiles WHERE user_id IN('bob','carol') ORDER BY user_id"
                )
            )
            .mappings()
            .all()
        )
    return CreateFinanceShare.model_validate(
        {
            "requestId": str(uuid.uuid4()),
            "policy": {
                "mode": mode,
                "sections": ["allocation"],
                "selectionHash": "a" * 64,
                "durationSeconds": None if mode == "ongoing" else 3600,
            },
            "ownerConfig": envelope("alice-key"),
            "recipients": [
                {
                    "grantId": str(uuid.uuid4()),
                    "personRef": str(p["public_person_ref"]),
                    "envelope": envelope(p["user_id"] + "-key"),
                    "ownerEnvelope": envelope("alice-key"),
                    "contentHash": "b" * 64,
                }
                for p in people
            ],
        }
    )


def refresh(revision=1):
    return RefreshFinanceShare(
        expectedRevision=revision,
        envelope=envelope("bob-key"),
        ownerEnvelope=envelope("alice-key"),
        contentHash="c" * 64,
    )


def test_recipient_binding_transactional_delivery_and_exact_idempotent_retry(finance_db):
    db, service = finance_db
    approved = body(db)
    created = service.create("alice", approved)["items"]
    assert [g["id"] for g in service.create("alice", approved)["items"]] == [
        g["id"] for g in created
    ]
    bob = next(g for g in created if g["recipientUserId"] == "bob")
    assert service.view("alice", bob["id"])["envelope"]["recipientKeyId"] == "alice-key"
    assert service.view("bob", bob["id"])["envelope"]["recipientKeyId"] == "bob-key"
    assert service.view("alice", bob["id"])["recipientKeyId"] == "bob-key"
    with pytest.raises(FinanceSharingError, match="NOT_FOUND"):
        service.view("carol", bob["id"])
    different = approved.model_copy(
        update={"policy": approved.policy.model_copy(update={"showAmounts": True})}
    )
    with pytest.raises(FinanceSharingError, match="RETRY_CONFLICT"):
        service.create("alice", different)
    with db.engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM messages")).scalar_one() == 2
        assert conn.execute(text("SELECT count(*) FROM finance_access_grants")).scalar_one() == 2


@pytest.mark.parametrize("version", [2, 3])
def test_advisor_access_requires_current_verified_status_and_owner_can_revoke(finance_db, version):
    db, service = finance_db
    from hushh_mcp.services.ria_iam_service import _IAM_REQUIRED_TABLES

    with db.engine.begin() as conn:
        for table in _IAM_REQUIRED_TABLES:
            if table not in {"actor_profiles", "ria_profiles"}:
                conn.execute(text(f'CREATE TABLE IF NOT EXISTS "{table}" (id TEXT)'))
        conn.execute(
            text(
                "CREATE TABLE ria_profiles(user_id TEXT PRIMARY KEY, verification_status TEXT, advisory_status TEXT, finra_crd TEXT, display_name TEXT)"
            )
        )
        conn.execute(
            text(
                "INSERT INTO ria_profiles(user_id, verification_status, advisory_status, finra_crd, display_name) VALUES ('bob','verified',NULL,'123456','Bob'), ('carol','verified',NULL,'123457','Carol')"
            )
        )
    request = body(db, "snapshot").model_dump(mode="json")
    request["policy"] = {
        "version": 2,
        "purpose": "verified_ria_review",
        "mode": "snapshot",
        "sections": ["allocation", "performance", "holdings"],
        "selectionHash": "a" * 64,
        "showAmounts": True,
        "model_processing": {"version": 1, "allowed": False},
        "durationSeconds": 3600,
    }
    if version == 3:
        request["policy"].update(
            version=3,
            purpose="verified_ria_share",
            sections=["allocation"],
            showAmounts=False,
            model_processing={"version": 1, "allowed": True},
            durationSeconds=None,
        )
    approved = CreateFinanceShare.model_validate(request)
    with db.engine.begin() as conn:
        conn.execute(text("UPDATE ria_profiles SET advisory_status='draft' WHERE user_id='bob'"))
    with pytest.raises(FinanceSharingError, match="ADVISOR_NOT_VERIFIED"):
        service.create("alice", approved)
    with db.engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM finance_access_grants")).scalar_one() == 0
    with db.engine.begin() as conn:
        conn.execute(text("UPDATE ria_profiles SET advisory_status='verified' WHERE user_id='bob'"))
    grants = service.create("alice", approved)["items"]
    bob = next(g for g in grants if g["recipientUserId"] == "bob")
    assert service.view("bob", bob["id"])["envelope"]["recipientKeyId"] == "bob-key"
    # The eligibility read keeps the profile locked until the transaction ends.
    with db.engine.begin() as held:
        require_advisor(held, "bob")
        with pytest.raises(DBAPIError):
            with db.engine.begin() as writer:
                writer.execute(text("SET LOCAL lock_timeout = '250ms'"))
                writer.execute(
                    text("UPDATE ria_profiles SET advisory_status='draft' WHERE user_id='bob'")
                )
    with db.engine.begin() as conn:
        conn.execute(text("UPDATE ria_profiles SET advisory_status='draft' WHERE user_id='bob'"))
    with pytest.raises(FinanceSharingError, match="ADVISOR_NOT_VERIFIED"):
        service.view("bob", bob["id"])
    assert service.revoke("alice", bob["id"]) == {"stopped": True}
    assert service.view("alice", bob["id"])["status"] == "stopped"


def test_refresh_cas_and_per_recipient_stop_cannot_resurrect(finance_db):
    db, service = finance_db
    created = service.create("alice", body(db))["items"]
    bob = next(g for g in created if g["recipientUserId"] == "bob")
    carol = next(g for g in created if g["recipientUserId"] == "carol")
    assert service.refresh("alice", bob["id"], refresh())["revision"] == 2
    with pytest.raises(FinanceSharingError, match="REVISION_CHANGED"):
        service.refresh("alice", bob["id"], refresh())
    service.revoke("alice", bob["id"])
    assert service.view("bob", bob["id"])["status"] == "stopped"
    assert "envelope" not in service.view("bob", bob["id"])
    with pytest.raises(FinanceSharingError, match="ENDED"):
        service.refresh("alice", bob["id"], refresh(2))
    assert service.view("carol", carol["id"])["status"] == "active"


def test_snapshot_is_immutable_in_service_and_database(finance_db):
    db, service = finance_db
    created = service.create("alice", body(db, "snapshot"))["items"]
    bob = next(g for g in created if g["recipientUserId"] == "bob")
    with pytest.raises(FinanceSharingError, match="ENDED"):
        service.refresh("alice", bob["id"], refresh())
    with pytest.raises(DBAPIError), db.engine.begin() as conn:
        conn.execute(
            text(
                "UPDATE finance_access_grants SET revision=revision+1,content_hash=:hash WHERE id=CAST(:id AS uuid)"
            ),
            {"id": bob["id"], "hash": "d" * 64},
        )


@pytest.mark.parametrize("mechanism", ["disconnect", "block"])
def test_reconnect_and_unblock_never_restore_a_previous_grant(finance_db, mechanism):
    db, service = finance_db
    created = service.create("alice", body(db))["items"]
    bob = next(g for g in created if g["recipientUserId"] == "bob")
    with db.engine.begin() as conn:
        if mechanism == "disconnect":
            conn.execute(
                text(
                    "UPDATE connections SET status='removed' WHERE user_a_id='alice' AND user_b_id='bob'"
                )
            )
            conn.execute(
                text(
                    "UPDATE connections SET status='active' WHERE user_a_id='alice' AND user_b_id='bob'"
                )
            )
        else:
            conn.execute(
                text(
                    "INSERT INTO direct_message_blocks(blocker_user_id,blocked_user_id) VALUES('alice','bob')"
                )
            )
            conn.execute(
                text(
                    "DELETE FROM direct_message_blocks WHERE blocker_user_id='alice' AND blocked_user_id='bob'"
                )
            )
    assert service.view("bob", bob["id"])["status"] == "stopped"
    with pytest.raises(FinanceSharingError, match="ENDED"):
        service.refresh("alice", bob["id"], refresh())


def test_key_rotation_denies_ciphertext(finance_db):
    db, service = finance_db
    created = service.create("alice", body(db))["items"]
    bob = next(g for g in created if g["recipientUserId"] == "bob")
    with db.engine.begin() as conn:
        conn.execute(
            text("UPDATE one_location_recipient_keys SET key_id='changed' WHERE user_id='bob'")
        )
    with pytest.raises(FinanceSharingError, match="KEY_CHANGED"):
        service.view("bob", bob["id"])
    with pytest.raises(FinanceSharingError, match="KEY_CHANGED"):
        service.refresh("alice", bob["id"], refresh())


def test_expiry_during_key_validation_is_rechecked_before_ciphertext_release(
    finance_db, monkeypatch
):
    from datetime import timedelta

    from hushh_mcp.services import finance_sharing_service as module

    db, service = finance_db
    created = service.create("alice", body(db, "snapshot"))["items"]
    bob = next(g for g in created if g["recipientUserId"] == "bob")
    original = module.one

    def delayed(conn, sql, params=None):
        row = original(conn, sql, params)
        if sql == "SELECT clock_timestamp() AS now":
            row["now"] += timedelta(hours=2)
        return row

    monkeypatch.setattr(module, "one", delayed)
    result = service.view("bob", bob["id"])
    assert result["status"] == "expired"
    assert "envelope" not in result


@pytest.mark.parametrize("erased", ["alice", "bob"])
def test_explicit_account_cleanup_erases_both_participants(finance_db, erased):
    from hushh_mcp.services.account_service import AccountService

    db, service = finance_db
    created = service.create("alice", body(db))["items"]
    account = AccountService()
    with db.engine.begin() as conn:
        for table in ("finance_access_grants", "finance_share_requests"):
            account._delete_user_rows_if_table_exists(
                conn, table_name=table, params={"user_id": erased}
            )
        assert (
            conn.execute(
                text(
                    "SELECT count(*) FROM finance_access_grants WHERE owner_user_id=:uid OR recipient_user_id=:uid"
                ),
                {"uid": erased},
            ).scalar_one()
            == 0
        )
    if erased == "alice":
        assert service.history("alice")["items"] == []
    else:
        carol = next(g for g in created if g["recipientUserId"] == "carol")
        assert service.view("carol", carol["id"])["status"] == "active"


def test_resharing_replaces_only_the_selected_person_and_stale_retry_cannot_revive(finance_db):
    db, service = finance_db
    original = body(db)
    first = service.create("alice", original)["items"]
    assert len(service.active_recipients("alice")["personRefs"]) == 2
    assert service.active_recipients("bob")["personRefs"] == []
    bob = next(g for g in first if g["recipientUserId"] == "bob")
    carol = next(g for g in first if g["recipientUserId"] == "carol")
    replacement = body(db, "snapshot").model_dump(mode="json")
    replacement["recipients"] = [
        r for r in replacement["recipients"] if r["personRef"] == bob["recipientPersonRef"]
    ]
    replacement["policy"]["sections"] = ["performance"]
    replacement["policy"]["durationSeconds"] = 10800
    latest = service.create("alice", CreateFinanceShare.model_validate(replacement))["items"][0]
    assert latest["policy"]["sections"] == ["performance"]
    assert latest["policy"]["durationSeconds"] == 10800
    assert service.view("bob", bob["id"])["status"] == "stopped"
    assert "envelope" not in service.view("bob", bob["id"])
    assert service.view("carol", carol["id"])["status"] == "active"
    assert service.create("alice", original)["items"][0]["requestId"] == str(original.requestId)
    assert service.view("bob", latest["id"])["status"] == "active"
    with pytest.raises(FinanceSharingError, match="ENDED"):
        service.refresh(
            "alice",
            bob["id"],
            RefreshFinanceShare(
                expectedRevision=1,
                envelope=envelope("bob-key"),
                ownerEnvelope=envelope("alice-key"),
                contentHash="c" * 64,
            ),
        )
