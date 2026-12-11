"""Real transaction races, revocation and exactly-once Mail scoring."""

# ruff: noqa: F811 -- existing isolated referral database fixture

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
from sqlalchemy.exc import DBAPIError

from hushh_mcp.operons.referral_scoring.mail_witness import (
    MailWitnessRefused,
    canonical,
    effect_key,
    public_receipt_key,
    receipt_signer,
)
from hushh_mcp.services import private_mail_witness_store as store
from hushh_mcp.services.pod_binding_contract import make_pod_binding
from tests.services.test_private_mail_witness import ROOT, SUBJECT, intent
from tests.test_one_referral_lifecycle_postgres import ROOT as PROTOCOL_ROOT
from tests.test_one_referral_lifecycle_postgres import _actor
from tests.test_one_referral_lifecycle_postgres import db as referral_database  # noqa: F401

pytestmark = pytest.mark.db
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


def test_concurrent_claims_and_receipt_replays_never_duplicate_send_or_completion(witness):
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
            message_id="message_123",
            effect_key=effect_key(SUBJECT, "message_123"),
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
