"""UAT verified-source activation is fenced, atomic, and preserves history."""

# ruff: noqa: F811 -- shared isolated PostgreSQL fixture

import base64
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timezone

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, IntegrityError

from hushh_mcp.operons.referral_scoring.mail_witness import (
    MailWitnessRefused,
    canonical,
    effect_key,
    public_receipt_key,
    receipt_signer,
)
from hushh_mcp.services import one_referral_activity_service as activity
from hushh_mcp.services import one_referral_leaderboard_service as leaderboard
from hushh_mcp.services import one_referral_period_service as periods
from hushh_mcp.services import one_referral_rewards_service as rewards
from hushh_mcp.services import one_referral_scoring_service as scoring
from hushh_mcp.services import private_mail_witness_store as store
from hushh_mcp.services.pod_binding_contract import make_pod_binding
from tests.services.test_one_referral_completion_coverage import ROOT, SUBJECT, intent
from tests.test_one_referral_lifecycle_postgres import ROOT as PROTOCOL_ROOT
from tests.test_one_referral_lifecycle_postgres import _actor, _invite
from tests.test_one_referral_lifecycle_postgres import (
    db as referral_database,  # noqa: F401  # noqa: F401
)

pytestmark = pytest.mark.db
SHA = "a" * 40


@pytest.fixture
def matrix_ready(monkeypatch):
    # The actual installed SQL reader is verified in the Matrix suite. Every
    # source-coverage decision remains the real closed catalog in these tests.
    monkeypatch.setattr(periods, "matrix_projection_is_period_aware", lambda _: True)


def _activate(connection, **changes):
    return periods.activate_period(
        connection,
        **{
            "period_id": "uat-verified-pilot",
            "environment": "uat",
            "deployment_sha": SHA,
            "coverage_scope": "verified_sources",
        }
        | changes,
    )


def _counts(db):
    with db.begin() as connection:
        return tuple(
            connection.execute(text(f"SELECT COUNT(*) FROM {table}")).scalar_one()
            for table in (
                "one_referral_scoring_periods",
                "one_referral_leaderboard_snapshots",
                "one_referral_activity_receipts",
            )
        )


def _historical_owner(db):
    _actor(db, "owner")
    _invite(db, "owner", "historic-member")
    with db.begin() as connection:
        activity.record_score(
            connection,
            user_id="owner",
            event_type="agent_usage",
            points=700,
            coins=0,
            version=5,
            key="history-before-pilot",
        )
        connection.execute(
            text("""INSERT INTO one_referral_milestone_entitlements
              (user_id,milestone_key,threshold,reward,settings_version)
              VALUES('owner','historical-entitlement',10,'Existing reward',5)""")
        )
    return scoring.publish_leaderboard_snapshot()


@pytest.mark.parametrize("kind", ["location_operation", "crm_intent", "drive_permission"])
def test_initial_pilot_cannot_mint_receipts_for_unapproved_source_kinds(
    referral_database, matrix_ready, kind
):
    _actor(referral_database, "pilot-owner")
    with referral_database.begin() as connection:
        _activate(connection)
    with pytest.raises(DBAPIError, match="one_referral_completions_source_kind_check"):
        with referral_database.begin() as connection:
            connection.execute(
                text("""INSERT INTO one_referral_completions
                  (user_id,source_kind,source_key,completed_at)
                  VALUES('pilot-owner',:kind,'outside-pilot',clock_timestamp())"""),
                {"kind": kind},
            )
    with referral_database.connect() as connection:
        assert (
            connection.execute(text("SELECT COUNT(*) FROM one_referral_completions")).scalar() == 0
        )


def test_uat_verified_pilot_atomically_publishes_zero_and_retains_history_and_replay(
    referral_database, matrix_ready
):
    db = referral_database
    assert periods.activation_blockers("verified_sources") == []
    previous_snapshot = _historical_owner(db)
    with db.begin() as connection:
        historical_scores = connection.execute(
            text("SELECT id,points,idempotency_key FROM one_referral_score_events ORDER BY id")
        ).fetchall()
        period = _activate(connection)
        snapshot = connection.execute(
            text("""SELECT snapshot_id,entry_count,source_event_id,period_id
              FROM one_referral_leaderboard_snapshots WHERE period_id=:period"""),
            {"period": period.period_id},
        ).fetchone()
        assert snapshot.entry_count == 0 and snapshot.source_event_id == period.score_floor
        assert snapshot.period_id == period.period_id
        assert str(snapshot.snapshot_id) != previous_snapshot.snapshot_id
        assert (
            connection.execute(
                text(
                    "SELECT COUNT(*) FROM one_referral_leaderboard_snapshot_entries WHERE snapshot_id=:id"
                ),
                {"id": snapshot.snapshot_id},
            ).scalar_one()
            == 0
        )
    assert activity.get_balances("owner")["points"] == 0
    assert leaderboard.get_individual_leaderboard()["entries"] == []
    assert rewards.claim_milestone("owner", "historical-entitlement")["status"] == "claimed"
    before_replay = _counts(db)
    with db.begin() as connection:
        replay = _activate(connection)
        assert (replay.starts_at, replay.completion_floor, replay.score_floor) == (
            period.starts_at,
            period.completion_floor,
            period.score_floor,
        )
        assert replay.coverage_scope == "verified_sources"
        assert (
            connection.execute(
                text("SELECT id,points,idempotency_key FROM one_referral_score_events ORDER BY id")
            ).fetchall()
            == historical_scores
        )
        assert (
            connection.execute(
                text(
                    "SELECT COUNT(*) FROM one_referral_relationships WHERE referred_user_id='historic-member'"
                )
            ).scalar_one()
            == 1
        )
    assert _counts(db) == before_replay == (1, 2, 0)


def test_production_verified_scope_is_refused_by_helper_and_database(referral_database):
    db = referral_database
    with pytest.raises(ValueError, match="UAT only"), db.begin() as connection:
        _activate(connection, environment="production")
    with pytest.raises(DBAPIError), db.begin() as connection:
        connection.execute(
            text("""INSERT INTO one_referral_scoring_periods
              (period_id,starts_at,completion_floor,score_floor,deployment_sha,environment,coverage_scope)
              VALUES('forbidden',clock_timestamp(),0,0,:sha,'production','verified_sources')"""),
            {"sha": SHA},
        )
    assert _counts(db) == (0, 0, 0)


def test_missing_matrix_reader_refuses_before_database_mutations(referral_database, monkeypatch):
    db = referral_database
    monkeypatch.setattr(periods, "matrix_projection_is_period_aware", lambda _: False)
    with pytest.raises(RuntimeError, match="Matrix projection"), db.begin() as connection:
        _activate(connection)
    assert _counts(db) == (0, 0, 0)


@pytest.mark.parametrize("autocommit", [False, True])
def test_activation_refuses_a_connection_without_an_explicit_database_transaction(
    referral_database, matrix_ready, autocommit
):
    db = referral_database
    with db.connect() as connection:
        if autocommit:
            connection = connection.execution_options(isolation_level="AUTOCOMMIT")
            with (
                connection.begin(),
                pytest.raises(ValueError, match="explicit database transaction"),
            ):
                _activate(connection)
        else:
            assert not connection.in_transaction()
            with pytest.raises(ValueError, match="explicit database transaction"):
                _activate(connection)
    assert _counts(db) == (0, 0, 0)


def test_period_identity_cannot_be_rebound_to_another_sha_or_scope(referral_database, matrix_ready):
    db = referral_database
    with db.begin() as connection:
        original = _activate(connection)
    with pytest.raises(ValueError, match="already bound"), db.begin() as connection:
        _activate(connection, deployment_sha="b" * 40)
    # The incomplete all-feature catalog refuses even before identity lookup.
    with (
        pytest.raises(RuntimeError, match="scoring activation unavailable"),
        db.begin() as connection,
    ):
        _activate(connection, coverage_scope="all_features")
    with db.begin() as connection:
        current = periods.active_period(connection)
        assert current.starts_at == original.starts_at and current.deployment_sha == SHA
        assert current.coverage_scope == "verified_sources"
    assert _counts(db) == (1, 1, 0)


def test_publication_failure_rolls_back_period_and_preserves_prior_scores_and_snapshot(
    referral_database, matrix_ready
):
    db = referral_database
    old = _historical_owner(db)
    points_before = activity.get_balances("owner")["points"]
    with db.begin() as connection:
        connection.exec_driver_sql("""CREATE FUNCTION reject_zero_publication() RETURNS TRIGGER AS $$
          BEGIN RAISE EXCEPTION 'isolated publication failure'; END $$ LANGUAGE plpgsql;
          CREATE TRIGGER reject_zero_publication BEFORE INSERT ON one_referral_leaderboard_snapshots
            FOR EACH ROW EXECUTE FUNCTION reject_zero_publication();""")
    with pytest.raises(DBAPIError, match="isolated publication failure"), db.begin() as connection:
        _activate(connection)
    assert _counts(db) == (0, 1, 0)
    assert activity.get_balances("owner")["points"] == points_before
    with db.begin() as connection:
        assert (
            str(
                connection.execute(
                    text("SELECT snapshot_id FROM one_referral_leaderboard_snapshots")
                ).scalar_one()
            )
            == old.snapshot_id
        )


def test_all_feature_activation_remains_blocked_by_real_private_coverage(referral_database):
    blockers = periods.activation_blockers("all_features")
    assert any("hosted_ace" in item or "owner_cloud" in item for item in blockers)
    with (
        pytest.raises(RuntimeError, match="completion_coverage"),
        referral_database.begin() as connection,
    ):
        _activate(connection, coverage_scope="all_features")
    assert _counts(referral_database) == (0, 0, 0)


@pytest.mark.parametrize(
    "busy_table",
    ["one_referral_completions", "one_referral_score_events", "one_referral_attributions"],
)
def test_busy_source_refuses_nowait_and_releases_partial_activation_locks(
    referral_database, matrix_ready, busy_table
):
    db = referral_database
    with db.connect() as writer, writer.begin():
        writer.execute(text(f"LOCK TABLE {busy_table} IN ROW EXCLUSIVE MODE"))
        with pytest.raises(DBAPIError) as caught, db.begin() as connection:
            _activate(connection)
        assert caught.value.orig.pgcode == "55P03"
        # If the second/third source refused, the first acquired source lock
        # must have rolled back too, while the independent writer stays active.
        if busy_table != "one_referral_completions":
            with db.begin() as probe:
                probe.execute(
                    text("LOCK TABLE one_referral_completions IN ROW EXCLUSIVE MODE NOWAIT")
                )
    assert _counts(db) == (0, 0, 0)


WITNESS = "hussh-sentinel-vertex@hushh-pda-uat.iam.gserviceaccount.com"


@pytest.fixture
def witness(referral_database, monkeypatch):
    db = referral_database
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    _actor(db, "owner")
    key = ec.generate_private_key(ec.SECP256R1())
    public = base64.b64encode(
        key.public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
        )
    ).decode()
    row = {
        "user_id": "owner",
        "hushh_id": "ha1_owner",
        "pod_key_id": "pod-key",
        "pod_pubkey": "pod-public",
        "status": "provisioned",
        "deployment_target": "ace",
        "backend": "ace",
        "placement_epoch": 2,
        "backend_metadata": {
            "serviceUid": "ace-pool-ha1_owner",
            "url": "https://sandbox-edge.uat.one.hussh.ai/u/ha1_owner",
        },
    }
    device = {"device_public_key": public, "platform": "web", "status": "active"}
    row["backend_metadata"].update(
        {
            "tenancy": "hussh-hosted",
            "hostedAceAdmission": {
                "version": 1,
                "environment": "uat",
                "ownerId": "owner",
                "ownerHash": "sha256:" + hashlib.sha256(b"owner").hexdigest(),
                "hushhId": "ha1_owner",
                "url": row["backend_metadata"]["url"],
            },
        }
    )
    binding = make_pod_binding(
        row=row,
        user_id="owner",
        device_id="device",
        device=device,
        role="app",
        scopes=("pod.act",),
        version=1,
        environment="uat",
        now_ms=int(time.time() * 1000),
        ttl_ms=300_000,
    ).to_dict()
    row["backend_metadata"]["bindings"] = {
        "device": {
            "version": 1,
            "serviceUid": "ace-pool-ha1_owner",
            "envelope": {"binding": binding},
        }
    }
    witness_key = public_receipt_key(receipt_signer(ROOT))
    with db.begin() as c:
        c.connection.cursor().execute(
            (PROTOCOL_ROOT / "db/migrations/488_private_mail_completion_witness.sql").read_text()
        )
        c.exec_driver_sql("""CREATE TABLE personal_agent_registry(user_id TEXT PRIMARY KEY,hushh_id TEXT,pod_key_id TEXT,pod_pubkey TEXT,status TEXT,deployment_target TEXT,backend TEXT,placement_epoch BIGINT,backend_metadata JSONB);
        CREATE TABLE trusted_devices(user_id TEXT,device_id TEXT,device_public_key TEXT,platform TEXT,status TEXT,PRIMARY KEY(user_id,device_id));""")
        c.execute(
            text(
                "INSERT INTO personal_agent_registry VALUES(:user_id,:hushh_id,:pod_key_id,:pod_pubkey,:status,:deployment_target,:backend,:placement_epoch,CAST(:metadata AS JSONB))"
            ),
            {**row, "metadata": json.dumps(row["backend_metadata"])},
        )
        c.execute(
            text("INSERT INTO trusted_devices VALUES('owner','device',:public,'web','active')"),
            {"public": public},
        )
        c.execute(
            text("""INSERT INTO one_referral_mail_witness_optins(user_id,witness_email,witness_public_key,witness_key_id,lease_id,placement_epoch,enabled,expires_at)
            VALUES('owner',:email,:public,:kid,'lease_current',2,true,clock_timestamp()+INTERVAL '10 minutes')"""),
            {"email": WITNESS, "public": witness_key["public_key"], "kid": witness_key["key_id"]},
        )

    @contextmanager
    def connection():
        with db.begin() as c:
            yield c

    monkeypatch.setattr(store, "get_db_connection", connection)
    value = intent()
    value["expires_at"] = int(time.time()) + 90
    value = store.prepare(value)
    signature = base64.b64encode(
        key.sign(canonical(value).encode(), ec.ECDSA(hashes.SHA256()))
    ).decode()
    return db, value, signature


@pytest.mark.parametrize("message_id", ["message_123", "m" * 256])
def test_concurrent_claims_and_receipt_replays_never_duplicate_send_or_completion(
    witness, message_id
):
    db, value, signature = witness

    def claim():
        try:
            return store.claim(value, WITNESS, signature)["status"]
        except MailWitnessRefused:
            return "refused"

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(lambda _: claim(), range(2))) == ["claimed", "refused"]
    completed = datetime.now(timezone.utc)

    def complete():
        return store.complete(
            value,
            WITNESS,
            state="accepted",
            message_id=message_id,
            effect_key=effect_key(SUBJECT, message_id),
            completed_at=completed,
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: complete(), range(2)))
    assert sorted(item["replayed"] for item in results) == [False, True]
    with db.begin() as c:
        assert (
            c.execute(
                text("SELECT count(*) FROM one_referral_completions WHERE source_kind='gmail_send'")
            ).scalar_one()
            == 1
        )
        assert c.execute(
            text(
                "SELECT relrowsecurity FROM pg_class WHERE oid='one_referral_mail_witness_optins'::regclass"
            )
        ).scalar_one()
    with pytest.raises(DBAPIError):
        with db.begin() as c:
            c.execute(
                text(
                    "UPDATE one_referral_mail_witness_operations SET completed_at=completed_at+INTERVAL '1 second'"
                )
            )
    # Immutable receipts remain erasable through their real actor FK, rather
    # than merely being listed in the account-deletion inventory.
    with db.begin() as c:
        c.execute(text("DELETE FROM actor_profiles WHERE user_id='owner'"))
        assert (
            c.execute(
                text("SELECT count(*) FROM one_referral_mail_witness_operations")
            ).scalar_one()
            == 0
        )
        assert (
            c.execute(text("SELECT count(*) FROM one_referral_mail_witness_optins")).scalar_one()
            == 0
        )


@pytest.mark.parametrize(
    "message_id",
    ["", "m" * 257, "message/invalid", "message\ninvalid", "message\n", "m\u00e9ssage"],
)
def test_database_refuses_invalid_provider_message_ids(witness, message_id):
    db, value, signature = witness
    store.claim(value, WITNESS, signature)
    with pytest.raises(IntegrityError):
        with db.begin() as c:
            c.execute(
                text("UPDATE one_referral_mail_witness_operations SET message_id=:message_id"),
                {"message_id": message_id},
            )


@pytest.mark.parametrize("revocation", ["device", "binding", "placement", "optin", "expired"])
def test_current_authority_is_rechecked_inside_claim_transaction(witness, revocation):
    db, value, signature = witness
    with db.begin() as c:
        if revocation == "device":
            c.exec_driver_sql("UPDATE trusted_devices SET status='revoked'")
        if revocation == "binding":
            c.exec_driver_sql(
                "UPDATE personal_agent_registry SET backend_metadata=backend_metadata-'bindings'"
            )
        if revocation == "placement":
            c.exec_driver_sql("UPDATE personal_agent_registry SET placement_epoch=3")
        if revocation == "optin":
            c.exec_driver_sql("UPDATE one_referral_mail_witness_optins SET enabled=false")
        if revocation == "expired":
            c.exec_driver_sql(
                "UPDATE one_referral_mail_witness_optins SET granted_at=clock_timestamp()-INTERVAL '20 minutes',expires_at=clock_timestamp()-INTERVAL '1 minute'"
            )
    with pytest.raises(MailWitnessRefused):
        store.claim(value, WITNESS, signature)


def test_wrong_owner_signature_and_cancelled_authority_never_award(witness):
    db, value, signature = witness
    wrong = ec.generate_private_key(ec.SECP256R1())
    forged = base64.b64encode(
        wrong.sign(canonical(value).encode(), ec.ECDSA(hashes.SHA256()))
    ).decode()
    with pytest.raises(MailWitnessRefused, match="CONFIRMATION_INVALID"):
        store.claim(value, WITNESS, forged)
    store.claim(value, WITNESS, signature)
    assert store.cancel_pending("owner") == 1  # dispatch is unresolved, not cancelled
    store.complete(
        value,
        WITNESS,
        state="accepted",
        message_id="message_123",
        effect_key=effect_key(SUBJECT, "message_123"),
        completed_at=datetime.now(timezone.utc),
    )
    assert store.cancel_pending("owner") == 0
    with db.begin() as c:
        assert c.execute(text("SELECT count(*) FROM one_referral_completions")).scalar_one() == 0
