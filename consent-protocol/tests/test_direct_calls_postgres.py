"""Real call CAS, revocation and migration tests in an agent-owned database.

Uses the canonical CI PostgreSQL fixture; never points at an application DB.
"""

import base64
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError

from hushh_mcp.services.direct_call_policy import CallError
from hushh_mcp.services.direct_call_retention import purge_batch
from hushh_mcp.services.direct_calls_service import DirectCallsService, proof_bytes

pytestmark = pytest.mark.db
ROOT = Path(__file__).resolve().parents[1]
CONVERSATION = "00000000-0000-4000-8000-000000000001"


def prepare_call_schema(engine, *, alice="alice", bob="bob"):
    with engine.begin() as conn:
        conn.exec_driver_sql("""
          CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY,public_person_ref UUID);
          CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY,display_name TEXT);
          CREATE TABLE trusted_devices(device_id TEXT PRIMARY KEY,user_id TEXT,
            device_public_key TEXT,status TEXT DEFAULT 'active',platform TEXT DEFAULT 'ios',UNIQUE(user_id,device_id));
          CREATE TABLE connections(user_a_id TEXT,user_b_id TEXT,status TEXT,PRIMARY KEY(user_a_id,user_b_id));
          CREATE TABLE conversations(id UUID PRIMARY KEY,participant_a_user_id TEXT,participant_b_user_id TEXT,
            UNIQUE(participant_a_user_id,participant_b_user_id));
          CREATE TABLE direct_message_blocks(blocker_user_id TEXT,blocked_user_id TEXT);
        """)
        owners = {"alice": alice, "bob": bob}
        for statement in (
            "INSERT INTO actor_profiles VALUES(:alice,'00000000-0000-4000-8000-000000000010'),(:bob,'00000000-0000-4000-8000-000000000020')",
            "INSERT INTO actor_identity_cache VALUES(:alice,'Synthetic Alice'),(:bob,'Synthetic Bob')",
            "INSERT INTO connections VALUES(:alice,:bob,'active')",
            "INSERT INTO conversations VALUES('00000000-0000-4000-8000-000000000001',:alice,:bob)",
        ):
            conn.execute(text(statement), owners)
        source = (ROOT / "db/migrations/264_direct_messages.sql").read_text(encoding="utf-8")
        start = source.index(
            "CREATE OR REPLACE FUNCTION public.require_active_direct_message_connection("
        )
        conn.exec_driver_sql(source[start : source.index("$$;", start) + 3])
    migration = (ROOT / "db/migrations/452_direct_calls.sql").read_text(encoding="utf-8")
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.exec_driver_sql(migration, execution_options={"no_parameters": True})
        conn.exec_driver_sql(migration, execution_options={"no_parameters": True})


@pytest.fixture
def calls(monkeypatch):
    value = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not value:
        pytest.skip("requires canonical CI's disposable PostgreSQL")
    url = make_url(value)
    assert url.host in {"localhost", "127.0.0.1"} and url.database == "command_test"
    name = "calling_test_" + uuid4().hex
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.exec_driver_sql(f'CREATE DATABASE "{name}"')
    engine = create_engine(url.set(database=name), pool_size=3, max_overflow=0)
    try:
        prepare_call_schema(engine)
        keys = {}
        for owner, device in [
            ("alice", "tdv_alice"),
            ("bob", "tdv_bob_one"),
            ("bob", "tdv_bob_two"),
        ]:
            key = ec.generate_private_key(ec.SECP256R1())
            public = base64.b64encode(
                key.public_key().public_bytes(
                    serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
                )
            ).decode()
            keys[device] = (owner, key)
            with engine.begin() as conn:
                conn.execute(
                    text(
                        "INSERT INTO trusted_devices(device_id,user_id,device_public_key,status) VALUES(:device,:owner,:public,'active')"
                    ),
                    {"device": device, "owner": owner, "public": public},
                )
        for env in (
            "DIRECT_CALLS_ENABLED",
            "DIRECT_MESSAGES_E2EE_QUALIFIED",
            "DIRECT_CALLS_NATIVE_QUALIFIED",
        ):
            monkeypatch.setenv(env, "1")
        monkeypatch.setenv("DIRECT_CALLS_TURN_HOST", "turn.synthetic.example.test")
        monkeypatch.setenv("ENVIRONMENT", "uat")
        monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
        monkeypatch.setenv("DIRECT_CALLS_TASK_ORIGIN", "https://api.uat.hushh.ai")
        monkeypatch.setenv(
            "DIRECT_CALLS_TURN_SECRET", "synthetic-relay-secret-used-only-by-tests-32chars"
        )
        service = DirectCallsService(db=SimpleNamespace(engine=engine))

        def invoke(device, operation, payload, *, proof=None):
            owner, key = keys[device]
            if proof is None:
                proof = {
                    "deviceId": device,
                    "nonce": str(uuid4()),
                    "expiresAt": int(time.time()) + 90,
                }
                proof["signature"] = base64.b64encode(
                    key.sign(
                        proof_bytes(owner, operation, payload, proof), ec.ECDSA(hashes.SHA256())
                    )
                ).decode()
            method = operation.replace("-", "_")
            return getattr(service, method)(owner, payload, proof)

        for device, (_owner, key) in keys.items():
            public = base64.b64encode(
                key.public_key().public_bytes(
                    serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
                )
            ).decode()
            invoke(device, "register-key", {"keyId": str(uuid4()), "publicKey": public})
        yield service, engine, invoke
    finally:
        engine.dispose()
        with admin.connect() as conn:
            conn.exec_driver_sql(f'DROP DATABASE "{name}" WITH (FORCE)')
        admin.dispose()


def ring(invoke):
    created = invoke(
        "tdv_alice", "create", {"callId": str(uuid4()), "conversationId": CONVERSATION}
    )
    directory = invoke("tdv_alice", "directory", {"conversationId": CONVERSATION})
    offers = [
        {
            "deviceId": item["deviceId"],
            "keyId": item["keyId"],
            "algorithm": "HPKE-P256-SHA256-AES256GCM-v1",
            "enc": "A" * 88,
            "ciphertext": "A" * 24,
        }
        for item in directory["items"]
        if item["userId"] == "bob"
    ]
    return invoke("tdv_alice", "offer", {"callId": created["id"], "offers": offers})


def test_answer_race_revocation_cleanup_and_retention(calls):
    service, engine, invoke = calls
    call = ring(invoke)

    def accept(device):
        try:
            return invoke(
                device,
                "action",
                {"callId": call["id"], "action": "accept", "revision": call["revision"]},
            )
        except CallError as exc:
            return exc

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(accept, ["tdv_bob_one", "tdv_bob_two"]))
    winners = [result for result in results if isinstance(result, dict)]
    assert (
        len(winners) == 1
        and len([result for result in results if isinstance(result, CallError)]) == 1
    )
    winner = winners[0]
    current = invoke(
        "tdv_alice",
        "action",
        {"callId": call["id"], "action": "connected", "revision": winner["revision"]},
    )
    assert current["state"] == "connecting"
    current = invoke(
        winner["calleeDeviceId"],
        "action",
        {"callId": call["id"], "action": "connected", "revision": current["revision"]},
    )
    assert current["state"] == "active"
    assert (
        invoke("tdv_alice", "credentials", {"callId": call["id"]})["iceTransportPolicy"] == "relay"
    )
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE trusted_devices SET status='revoked' WHERE device_id=:device"),
            {"device": winner["calleeDeviceId"]},
        )
    with pytest.raises(CallError, match="no longer authorized"):
        invoke("tdv_alice", "credentials", {"callId": call["id"]})
    ended = invoke(
        "tdv_alice",
        "action",
        {"callId": call["id"], "action": "end", "revision": current["revision"]},
    )
    assert ended["state"] == "ended"
    with engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM direct_call_slots")).scalar_one() == 0
        assert conn.execute(text("SELECT offers FROM direct_calls")).scalar_one() == []
        conn.execute(
            text("UPDATE direct_calls SET created_at=clock_timestamp()-interval '25 hours'")
        )
    assert purge_batch(db=service.db)["compacted"] == 1


@pytest.mark.parametrize("change", ["end", "revoke", "key", "block", "expire", "provider"])
def test_managed_relay_rechecks_authority_after_provider_request(calls, monkeypatch, change):
    from hushh_mcp.services.direct_call_cloudflare import CloudflareRelay

    _service, engine, invoke = calls
    call = ring(invoke)
    monkeypatch.setenv("DIRECT_CALLS_TURN_PROVIDER", "cloudflare")
    monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_KEY_ID", "fakekey")
    monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_API_TOKEN", "fake-token")

    def mint(self, **kwargs):
        if change == "end":
            invoke(
                "tdv_alice",
                "action",
                {"callId": call["id"], "action": "end", "revision": call["revision"]},
            )
        elif change == "provider":
            monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_KEY_ID", "newkey")
        else:
            with engine.begin() as conn:
                if change == "revoke":
                    conn.execute(
                        text(
                            "UPDATE trusted_devices SET status='revoked' WHERE device_id='tdv_alice'"
                        )
                    )
                elif change == "key":
                    key = (
                        ec.generate_private_key(ec.SECP256R1())
                        .public_key()
                        .public_bytes(
                            serialization.Encoding.DER,
                            serialization.PublicFormat.SubjectPublicKeyInfo,
                        )
                    )
                    conn.execute(
                        text(
                            "UPDATE trusted_devices SET device_public_key=:key WHERE device_id='tdv_alice'"
                        ),
                        {"key": base64.b64encode(key).decode()},
                    )
                elif change == "block":
                    conn.execute(text("INSERT INTO direct_message_blocks VALUES('bob','alice')"))
                else:
                    conn.execute(
                        text(
                            "UPDATE direct_calls SET expires_at=clock_timestamp()-interval '1 second'"
                        )
                    )
        return {
            "expiresAt": int(time.time()) + 300,
            "iceTransportPolicy": "relay",
            "iceServers": [],
        }

    monkeypatch.setattr(CloudflareRelay, "credentials", mint)
    with pytest.raises(CallError):
        invoke("tdv_alice", "credentials", {"callId": call["id"]})


def test_managed_relay_never_mints_for_unselected_device(calls, monkeypatch):
    from hushh_mcp.services.direct_call_cloudflare import CloudflareRelay

    _service, _engine, invoke = calls
    call = ring(invoke)
    monkeypatch.setenv("DIRECT_CALLS_TURN_PROVIDER", "cloudflare")
    monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_KEY_ID", "fakekey")
    monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_API_TOKEN", "fake-token")
    minted = []
    monkeypatch.setattr(CloudflareRelay, "credentials", lambda *args, **kwargs: minted.append(True))
    with pytest.raises(CallError):
        invoke("tdv_bob_one", "credentials", {"callId": call["id"]})
    assert not minted


@pytest.mark.parametrize("provider_fails", [False, True])
def test_managed_relay_consumes_proof_even_when_provider_fails(calls, monkeypatch, provider_fails):
    from hushh_mcp.services.direct_call_cloudflare import CloudflareRelay

    _service, _engine, invoke = calls
    call = ring(invoke)
    monkeypatch.setenv("DIRECT_CALLS_TURN_PROVIDER", "cloudflare")
    monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_KEY_ID", "fakekey")
    monkeypatch.setenv("DIRECT_CALLS_CLOUDFLARE_TURN_API_TOKEN", "fake-token")
    nonce = uuid4()
    monkeypatch.setattr(sys.modules[__name__], "uuid4", lambda: nonce)
    minted = []

    def mint(self, **kwargs):
        minted.append(True)
        if provider_fails:
            raise CallError("CALL_RELAY_UNAVAILABLE", "Calling relay is unavailable.", 503)
        return {"expiresAt": int(time.time()) + 30, "iceTransportPolicy": "relay", "iceServers": []}

    monkeypatch.setattr(CloudflareRelay, "credentials", mint)
    if provider_fails:
        with pytest.raises(CallError, match="unavailable"):
            invoke("tdv_alice", "credentials", {"callId": call["id"]})
    else:
        assert (
            invoke("tdv_alice", "credentials", {"callId": call["id"]})["iceTransportPolicy"]
            == "relay"
        )
    with pytest.raises(CallError) as replay:
        invoke("tdv_alice", "credentials", {"callId": call["id"]})
    assert replay.value.code == "CALL_PROOF_REPLAYED"
    assert len(minted) == 1


def test_busy_and_block_boundaries_preserve_existing_history(calls):
    _service, engine, invoke = calls
    call = ring(invoke)
    with pytest.raises(CallError, match="already in a call"):
        invoke("tdv_alice", "create", {"callId": str(uuid4()), "conversationId": CONVERSATION})
    with engine.begin() as conn:
        conn.execute(text("INSERT INTO direct_message_blocks VALUES('bob','alice')"))
    with pytest.raises(CallError):
        invoke(
            "tdv_bob_one",
            "action",
            {"callId": call["id"], "action": "accept", "revision": call["revision"]},
        )
    # Cleanup remains available after blocks/disconnection and uses graph-first locks.
    assert (
        invoke(
            "tdv_alice",
            "action",
            {"callId": call["id"], "action": "end", "revision": call["revision"]},
        )["state"]
        == "ended"
    )
    with engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM conversations")).scalar_one() == 1


def test_first_call_materializes_pair_without_manufacturing_a_message(calls):
    _service, engine, invoke = calls
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM conversations"))
    call = invoke(
        "tdv_alice",
        "create",
        {"callId": str(uuid4()), "recipientPersonRef": "00000000-0000-4000-8000-000000000020"},
    )
    assert call["conversationId"] and call["state"] == "preparing"
    with engine.begin() as conn:
        assert conn.execute(text("SELECT count(*) FROM conversations")).scalar_one() == 1
        assert conn.execute(text("SELECT to_regclass('public.messages')")).scalar_one() is None


def native_tokens(monkeypatch, invoke):
    key = ec.generate_private_key(ec.SECP256R1())
    pem = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()
    for name, value in {
        "TEAM_ID": "SYNTHETIC1",
        "KEY_ID": "SYNTHETIC2",
        "PRIVATE_KEY": pem,
        "BUNDLE_ID": "test.synthetic.calling",
        "ENVIRONMENT": "sandbox",
    }.items():
        monkeypatch.setenv("DIRECT_CALLS_APNS_" + name, value)
    for device, token in [("tdv_bob_one", "ab" * 32), ("tdv_bob_two", "cd" * 32)]:
        invoke(device, "register-voip", {"token": token, "environment": "sandbox"})


class SyntheticAPNS:
    def __init__(self, status=200, reason=None):
        self.requests = []
        self.status = status
        self.reason = reason
        self.invalid_json = False

    def post(self, url, *, headers, json):
        self.requests.append((url, headers, json))
        if self.invalid_json:
            return httpx.Response(self.status, content=b"{")
        return httpx.Response(self.status, json={"reason": self.reason})


@pytest.mark.parametrize("fail", [False, True])
def test_task_publication_stages_offer_and_cleans_failure(calls, monkeypatch, fail):
    from hushh_mcp.services import direct_call_tasks

    _service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    monkeypatch.setenv("DIRECT_CALLS_TASKS_ENABLED", "1")
    attempts = []

    def enqueue(call_id, expires_at, delivery_id):
        # The committed offer and outbox are staged while the call prepares.
        with engine.connect() as conn:
            state = conn.execute(
                text("SELECT state FROM direct_calls WHERE id=CAST(:id AS UUID)"), {"id": call_id}
            ).scalar_one()
        attempts.append((state, expires_at, delivery_id))
        if fail:
            raise CallError("CALL_VOIP_UNAVAILABLE", "Calling delivery is unavailable.", 503)

    monkeypatch.setattr(direct_call_tasks, "enqueue", enqueue)
    if fail:
        with pytest.raises(CallError):
            ring(invoke)
    else:
        assert ring(invoke)["state"] == "ringing"
    assert len(attempts) == 1 and attempts[0][0] == "preparing"
    with engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM direct_call_voip_outbox")).scalar_one() == (
            0 if fail else 2
        )
        assert conn.execute(text("SELECT state FROM direct_calls")).scalar_one() == (
            "cancelled" if fail else "ringing"
        )


def test_task_publication_releases_call_and_device_locks(calls, monkeypatch):
    from hushh_mcp.services import direct_call_tasks

    _service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    monkeypatch.setenv("DIRECT_CALLS_TASKS_ENABLED", "1")
    started, release = threading.Event(), threading.Event()
    staged = {}

    def enqueue(call_id, expires_at, delivery_id):
        staged.update(call_id=call_id, delivery_id=delivery_id)
        started.set()
        assert release.wait(10)

    monkeypatch.setattr(direct_call_tasks, "enqueue", enqueue)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(ring, invoke)
        try:
            assert started.wait(10)
            with engine.begin() as conn:
                conn.execute(text("SET LOCAL lock_timeout='1s'"))
                call = (
                    conn.execute(
                        text(
                            "SELECT state,offers FROM direct_calls WHERE id=CAST(:id AS UUID) FOR UPDATE"
                        ),
                        {"id": staged["call_id"]},
                    )
                    .mappings()
                    .one()
                )
                devices = (
                    conn.execute(
                        text(
                            "SELECT device_id FROM trusted_devices WHERE user_id='bob' ORDER BY device_id FOR UPDATE"
                        )
                    )
                    .scalars()
                    .all()
                )
                assert call["state"] == "preparing" and len(devices) == 2
                staged_offers = call["offers"]
            assert invoke("tdv_bob_one", "inbox", {})["items"] == []
            with pytest.raises(CallError):
                invoke("tdv_alice", "offer", {"callId": staged["call_id"], "offers": staged_offers})
        finally:
            release.set()
        assert future.result(timeout=10)["state"] == "ringing"


def test_each_failed_call_uses_a_fresh_delivery_id(calls, monkeypatch):
    from hushh_mcp.services import direct_call_tasks

    _service, _engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    monkeypatch.setenv("DIRECT_CALLS_TASKS_ENABLED", "1")
    ids = []

    def enqueue(_call_id, _expires_at, delivery_id):
        ids.append(delivery_id)
        raise CallError("CALL_VOIP_UNAVAILABLE", "Calling delivery is unavailable.", 503)

    monkeypatch.setattr(direct_call_tasks, "enqueue", enqueue)
    for _ in range(2):
        with pytest.raises(CallError):
            ring(invoke)
    assert len(ids) == 2 and ids[0] != ids[1]


def test_partial_task_publication_cannot_ring_and_cleans_call(calls, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.one import direct_call_worker as worker
    from hushh_mcp.services import direct_call_tasks, direct_call_voip

    service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    for key, value in {
        "DIRECT_CALLS_TASKS_ENABLED": "1",
        "DIRECT_CALLS_TASK_ORIGIN": "https://api.uat.hushh.ai",
        "ENVIRONMENT": "uat",
        "GOOGLE_CLOUD_PROJECT": "hushh-pda-uat",
    }.items():
        monkeypatch.setenv(key, value)
    config = direct_call_tasks.TaskConfig.load()
    monkeypatch.setattr(
        worker,
        "_verify",
        lambda *_: {
            "email": config.worker,
            "email_verified": True,
            "aud": config.origin,
            "iss": "https://accounts.google.com",
        },
    )
    apns = SyntheticAPNS()
    original_drain, original_pending = direct_call_voip.drain, direct_call_voip.pending
    monkeypatch.setattr(
        worker.direct_call_voip, "drain", lambda **kw: original_drain(service.db, client=apns, **kw)
    )
    monkeypatch.setattr(
        worker.direct_call_voip, "pending", lambda call_id: original_pending(call_id, db=service.db)
    )
    monkeypatch.setattr(direct_call_tasks.google.auth, "default", lambda **_: (object(), None))
    app = FastAPI()
    app.include_router(worker.router)
    headers = {"Authorization": "Bearer synthetic"}
    task_bodies = []
    with TestClient(app) as client:

        class Session:
            def __init__(self, _credentials):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                pass

            def post(self, _url, **kwargs):
                import json

                body = json.loads(base64.b64decode(kwargs["json"]["task"]["httpRequest"]["body"]))
                task_bodies.append(body)
                if len(task_bodies) == 1:
                    return SimpleNamespace(status_code=201)
                assert invoke("tdv_bob_one", "inbox", {})["items"] == []
                with pytest.raises(CallError):
                    invoke(
                        "tdv_bob_one",
                        "action",
                        {"callId": body["callId"], "action": "accept", "revision": 0},
                    )
                assert (
                    client.post(
                        "/api/internal/direct-calls/dispatch", json=body, headers=headers
                    ).status_code
                    == 503
                )
                assert apns.requests == []
                return SimpleNamespace(status_code=503)

        monkeypatch.setattr(direct_call_tasks, "AuthorizedSession", Session)
        with pytest.raises(CallError, match="unavailable"):
            ring(invoke)
        with engine.connect() as conn:
            assert conn.execute(text("SELECT state FROM direct_calls")).scalar_one() == "cancelled"
            assert (
                conn.execute(text("SELECT count(*) FROM direct_call_voip_outbox")).scalar_one() == 0
            )
            assert conn.execute(text("SELECT count(*) FROM direct_call_slots")).scalar_one() == 0
        assert (
            client.post(
                "/api/internal/direct-calls/dispatch", json=task_bodies[0], headers=headers
            ).status_code
            == 200
        )
        assert apns.requests == []


@pytest.mark.parametrize(
    "change",
    [
        "cancel",
        "revoke",
        "block",
        "expire",
        "roster",
        "key",
        "token",
        "disabled",
        "origin",
        "deleted",
    ],
)
def test_staged_offer_never_resurrects_after_authority_changes(calls, monkeypatch, change):
    from hushh_mcp.services import direct_call_tasks

    _service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    monkeypatch.setenv("DIRECT_CALLS_TASKS_ENABLED", "1")

    def enqueue(call_id, _expires_at, _delivery_id):
        if change == "cancel":
            assert (
                invoke(
                    "tdv_alice", "action", {"callId": call_id, "action": "cancel", "revision": 0}
                )["state"]
                == "cancelled"
            )
        elif change == "disabled":
            monkeypatch.setenv("DIRECT_CALLS_TASKS_ENABLED", "0")
        elif change == "origin":
            monkeypatch.setenv("DIRECT_CALLS_TASK_ORIGIN", "https://invalid.example")
        else:
            with engine.begin() as conn:
                if change == "revoke":
                    conn.execute(
                        text(
                            "UPDATE trusted_devices SET status='revoked' WHERE device_id='tdv_alice'"
                        )
                    )
                elif change == "block":
                    conn.execute(text("INSERT INTO direct_message_blocks VALUES('alice','bob')"))
                elif change == "expire":
                    conn.execute(
                        text(
                            "UPDATE direct_calls SET expires_at=clock_timestamp()-interval '1 second' WHERE id=CAST(:id AS UUID)"
                        ),
                        {"id": call_id},
                    )
                elif change == "roster":
                    conn.execute(
                        text(
                            "UPDATE trusted_devices SET status='revoked' WHERE device_id='tdv_bob_one'"
                        )
                    )
                elif change == "key":
                    conn.execute(
                        text(
                            "UPDATE trusted_devices SET device_public_key=(SELECT device_public_key FROM trusted_devices WHERE device_id='tdv_bob_one') WHERE device_id='tdv_alice'"
                        )
                    )
                elif change == "token":
                    conn.execute(
                        text("DELETE FROM direct_call_voip_tokens WHERE device_id='tdv_bob_one'")
                    )
                else:
                    conn.execute(
                        text("DELETE FROM direct_calls WHERE id=CAST(:id AS UUID)"), {"id": call_id}
                    )

    monkeypatch.setattr(direct_call_tasks, "enqueue", enqueue)
    with pytest.raises(CallError):
        ring(invoke)
    with engine.connect() as conn:
        assert conn.execute(text("SELECT state FROM direct_calls")).scalar_one_or_none() == (
            None if change == "deleted" else "cancelled"
        )
        assert conn.execute(text("SELECT count(*) FROM direct_call_voip_outbox")).scalar_one() == 0
        assert conn.execute(text("SELECT count(*) FROM direct_call_slots")).scalar_one() == 0


@pytest.mark.parametrize("transient", [False, True])
def test_task_dispatch_revalidates_outbox_and_does_not_repeat_accepted_pushes(
    calls, monkeypatch, transient
):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.one import direct_call_worker as worker
    from hushh_mcp.services import direct_call_tasks, direct_call_voip

    service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    monkeypatch.setenv("DIRECT_CALLS_TASKS_ENABLED", "1")
    monkeypatch.setenv("DIRECT_CALLS_TASK_ORIGIN", "https://api.uat.hushh.ai")
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    queued = []
    monkeypatch.setattr(direct_call_tasks, "enqueue", lambda *args: queued.append(args))
    call = ring(invoke)
    assert len(queued) == 1 and queued[0][0] == call["id"]

    config = direct_call_tasks.TaskConfig.load()
    monkeypatch.setattr(
        worker,
        "_verify",
        lambda *_: {
            "email": config.worker,
            "email_verified": True,
            "aud": config.origin,
            "iss": "https://accounts.google.com",
        },
    )
    original_pending = direct_call_voip.pending
    monkeypatch.setattr(
        worker.direct_call_voip, "pending", lambda call_id: original_pending(call_id, db=service.db)
    )
    apns = SyntheticAPNS(status=503 if transient else 200)
    original_drain = direct_call_voip.drain
    monkeypatch.setattr(
        worker.direct_call_voip,
        "drain",
        lambda **kwargs: original_drain(service.db, client=apns, **kwargs),
    )
    app = FastAPI()
    app.include_router(worker.router)
    body = {"callId": call["id"], "expiresAt": call["expiresAt"]}
    headers = {"Authorization": "Bearer synthetic"}
    with TestClient(app) as client:
        first = client.post("/api/internal/direct-calls/dispatch", json=body, headers=headers)
        assert first.status_code == (503 if transient else 200)
        if transient:
            with engine.begin() as conn:
                conn.execute(
                    text("UPDATE direct_call_voip_outbox SET next_attempt_at=clock_timestamp()")
                )
            apns.status = 200
            assert (
                client.post(
                    "/api/internal/direct-calls/dispatch", json=body, headers=headers
                ).status_code
                == 200
            )
        accepted_count = len(apns.requests)
        assert accepted_count == (4 if transient else 2)
        assert (
            client.post(
                "/api/internal/direct-calls/dispatch", json=body, headers=headers
            ).status_code
            == 200
        )
        assert len(apns.requests) == accepted_count


def test_native_outbox_is_atomic_opaque_once_and_fenced_to_registration(calls, monkeypatch):
    from hushh_mcp.services.direct_call_voip import drain

    service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    call = ring(invoke)
    client = SyntheticAPNS()
    assert drain(service.db, client=client)["accepted"] == 2
    assert len(client.requests) == 2
    for _url, headers, payload in client.requests:
        assert set(payload) == {"aps", "callId", "deviceId", "keyId", "expiresAt"}
        assert payload["callId"] == call["id"]
        assert headers["apns-push-type"] == "voip" and headers["apns-expiration"] == "0"
    assert client.requests[0][1]["authorization"] == client.requests[1][1]["authorization"]
    assert drain(service.db, client=client)["accepted"] == 0
    assert len(client.requests) == 2
    # Token ownership transfers even if old-owner logout was offline.
    invoke("tdv_alice", "register-voip", {"token": "ab" * 32, "environment": "sandbox"})
    with engine.connect() as conn:
        rows = conn.execute(
            text("SELECT user_id FROM direct_call_voip_tokens WHERE token=:token"),
            {"token": "ab" * 32},
        ).all()
        assert rows == [("alice",)]


@pytest.mark.parametrize("boundary", ["block", "revoke", "rotate", "expired"])
def test_native_pending_delivery_rechecks_authority_and_token_generation(
    calls, monkeypatch, boundary
):
    from hushh_mcp.services.direct_call_voip import drain

    service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    ring(invoke)
    if boundary == "rotate":
        for device, token in [("tdv_bob_one", "ef" * 32), ("tdv_bob_two", "01" * 32)]:
            invoke(device, "register-voip", {"token": token, "environment": "sandbox"})
    else:
        with engine.begin() as conn:
            sql = {
                "block": "INSERT INTO direct_message_blocks VALUES('bob','alice')",
                "revoke": "UPDATE trusted_devices SET status='revoked' WHERE user_id='bob'",
                "expired": "UPDATE direct_calls SET expires_at=clock_timestamp()-interval '1 second'",
            }[boundary]
            conn.execute(text(sql))
    client = SyntheticAPNS()
    drain(service.db, client=client)
    assert client.requests == []
    if boundary == "expired":
        purge_batch(db=service.db)
    with engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM direct_call_voip_outbox")).scalar_one() == 0


@pytest.mark.parametrize(
    "status,reason,invalid_json,retained",
    [
        (410, "Unregistered", False, 0),
        (400, "BadDeviceToken", False, 0),
        (400, "DeviceTokenNotForTopic", False, 0),
        (400, "BadTopic", False, 2),
        (403, "InvalidProviderToken", False, 2),
        (400, None, True, 2),
    ],
)
def test_native_retry_and_invalid_token_cleanup(
    calls, monkeypatch, status, reason, invalid_json, retained
):
    from hushh_mcp.services.direct_call_voip import drain

    service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    ring(invoke)
    client = SyntheticAPNS(status=503)
    assert drain(service.db, client=client)["retry"] == 2
    assert drain(service.db, client=client)["retry"] == 0  # scheduled backoff
    with engine.begin() as conn:
        conn.execute(text("UPDATE direct_call_voip_outbox SET next_attempt_at=clock_timestamp()"))
    client.status, client.reason = status, reason
    client.invalid_json = invalid_json
    assert drain(service.db, client=client)["rejected"] == 2
    with engine.connect() as conn:
        assert (
            conn.execute(text("SELECT count(*) FROM direct_call_voip_tokens")).scalar_one()
            == retained
        )
        assert conn.execute(text("SELECT count(*) FROM direct_call_voip_outbox")).scalar_one() == 0


def test_native_registration_rejects_other_platform_and_wrong_environment(calls, monkeypatch):
    _service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    with pytest.raises(CallError, match="environment"):
        invoke("tdv_alice", "register-voip", {"token": "23" * 32, "environment": "production"})
    with engine.begin() as conn:
        conn.execute(text("UPDATE trusted_devices SET platform='web' WHERE device_id='tdv_alice'"))
    with pytest.raises(CallError, match="iOS"):
        invoke("tdv_alice", "register-voip", {"token": "23" * 32, "environment": "sandbox"})


@pytest.mark.parametrize(
    "disabled",
    [
        "DIRECT_CALLS_ENABLED",
        "DIRECT_CALLS_NATIVE_QUALIFIED",
        "DIRECT_CALLS_TURN_SECRET",
    ],
)
def test_pausing_admission_preserves_signed_end_and_device_scoped_unregister(
    calls, monkeypatch, disabled
):
    _service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    call = ring(invoke)
    invoke(
        "tdv_bob_one",
        "action",
        {"callId": call["id"], "action": "accept", "revision": call["revision"]},
    )
    monkeypatch.delenv(disabled)
    monkeypatch.delenv("DIRECT_CALLS_APNS_PRIVATE_KEY")
    with pytest.raises(CallError):
        invoke("tdv_alice", "create", {"callId": str(uuid4()), "conversationId": CONVERSATION})
    with pytest.raises(CallError):
        invoke("tdv_alice", "credentials", {"callId": call["id"]})
    assert invoke("tdv_bob_one", "register-voip", {"token": None, "environment": "sandbox"})
    with engine.connect() as conn:
        assert conn.execute(
            text("SELECT device_id FROM direct_call_voip_tokens")
        ).scalars().all() == ["tdv_bob_two"]
        assert conn.execute(
            text("SELECT device_id FROM direct_call_voip_outbox")
        ).scalars().all() == ["tdv_bob_two"]
    # A losing/unselected device cannot use the cleanup exception to end another call.
    with pytest.raises(CallError):
        invoke("tdv_bob_two", "action", {"callId": call["id"], "action": "end", "revision": 999})
    assert (
        invoke("tdv_alice", "action", {"callId": call["id"], "action": "end", "revision": 999})[
            "state"
        ]
        == "ended"
    )
    with engine.connect() as conn:
        assert conn.execute(text("SELECT count(*) FROM direct_call_slots")).scalar_one() == 0
        assert conn.execute(text("SELECT count(*) FROM direct_call_voip_outbox")).scalar_one() == 0


def test_call_admission_and_relay_do_not_require_message_e2ee(calls, monkeypatch):
    _service, _engine, invoke = calls
    monkeypatch.delenv("DIRECT_MESSAGES_E2EE_QUALIFIED", raising=False)
    call = ring(invoke)
    invoke(
        "tdv_bob_one",
        "action",
        {"callId": call["id"], "action": "accept", "revision": call["revision"]},
    )
    assert (
        invoke("tdv_alice", "credentials", {"callId": call["id"]})["iceTransportPolicy"] == "relay"
    )


@pytest.mark.parametrize("reconcile", ["heartbeat", "read", "create", "retention"])
def test_stale_peer_lease_commits_full_cleanup_and_cannot_be_revived(calls, monkeypatch, reconcile):
    service, engine, invoke = calls
    native_tokens(monkeypatch, invoke)
    call = ring(invoke)
    accepted = invoke(
        "tdv_bob_one",
        "action",
        {"callId": call["id"], "action": "accept", "revision": call["revision"]},
    )
    with engine.begin() as conn:
        conn.execute(
            text("""UPDATE direct_calls SET caller_seen_at=clock_timestamp(),
            callee_seen_at=clock_timestamp()-interval '61 seconds' WHERE id=CAST(:id AS UUID)"""),
            {"id": call["id"]},
        )
        conn.execute(
            text("""INSERT INTO direct_call_signals(call_id,sender_device_id,sender_sequence,envelope,proof)
            VALUES(CAST(:id AS UUID),'tdv_alice',1,'{}','{}')"""),
            {"id": call["id"]},
        )
    assert invoke("tdv_alice", "inbox", {})["items"] == []
    with pytest.raises(CallError):
        invoke("tdv_alice", "credentials", {"callId": call["id"]})
    if reconcile == "retention":
        assert purge_batch(db=service.db)["expired"] == 1
    elif reconcile == "create":
        new = invoke(
            "tdv_alice", "create", {"callId": str(uuid4()), "conversationId": CONVERSATION}
        )
        assert new["state"] == "preparing"
    else:
        assert invoke("tdv_alice", reconcile, {"callId": call["id"]})["state"] == "expired"
    with engine.connect() as conn:
        row = conn.execute(
            text(
                "SELECT state,offers,caller_proof,caller_seen_at,callee_seen_at FROM direct_calls WHERE id=CAST(:id AS UUID)"
            ),
            {"id": call["id"]},
        ).one()
        assert tuple(row) == ("expired", [], {}, None, None)
        for table in ("direct_call_slots", "direct_call_signals", "direct_call_voip_outbox"):
            assert (
                conn.execute(
                    text(f"SELECT count(*) FROM {table} WHERE call_id=CAST(:id AS UUID)"),
                    {"id": call["id"]},
                ).scalar_one()
                == 0
            )
    assert invoke("tdv_bob_one", "heartbeat", {"callId": call["id"]})["state"] == "expired"
    with pytest.raises(CallError):
        invoke(
            "tdv_alice",
            "action",
            {"callId": call["id"], "action": "connected", "revision": accepted["revision"]},
        )


def test_heartbeat_is_selected_endpoint_only_revision_neutral_and_replay_fenced(calls, monkeypatch):
    _service, engine, invoke = calls
    call = ring(invoke)
    accepted = invoke(
        "tdv_bob_one",
        "action",
        {"callId": call["id"], "action": "accept", "revision": call["revision"]},
    )
    with engine.begin() as conn:
        conn.execute(
            text("UPDATE direct_calls SET caller_seen_at=clock_timestamp()-interval '5 seconds'")
        )
        before = conn.execute(text("SELECT caller_seen_at,callee_seen_at FROM direct_calls")).one()
    with pytest.raises(CallError, match="another device"):
        invoke("tdv_bob_two", "heartbeat", {"callId": call["id"]})
    nonce = uuid4()
    monkeypatch.setattr(sys.modules[__name__], "uuid4", lambda: nonce)
    assert (
        invoke("tdv_alice", "heartbeat", {"callId": call["id"]})["revision"] == accepted["revision"]
    )
    with engine.connect() as conn:
        after = conn.execute(text("SELECT caller_seen_at,callee_seen_at FROM direct_calls")).one()
        assert after[0] > before[0] and after[1] == before[1]
    with pytest.raises(CallError, match="Refresh your device authorization"):
        invoke("tdv_alice", "heartbeat", {"callId": call["id"]})
    with engine.connect() as conn:
        assert (
            conn.execute(text("SELECT caller_seen_at,callee_seen_at FROM direct_calls")).one()
            == after
        )


def test_migration_rollback_refuses_live_calls_and_replays_without_touching_history(calls):
    _service, engine, invoke = calls
    call = ring(invoke)
    rollback = (ROOT / "db/migrations/rollback/452_direct_calls.rollback.sql").read_text()
    with pytest.raises(DBAPIError, match="DIRECT_CALLS_MUST_END_BEFORE_ROLLBACK"):
        with engine.begin() as conn:
            conn.exec_driver_sql(rollback, execution_options={"no_parameters": True})
    # Rejection also rolls back dropping the lease predicate.
    assert invoke("tdv_alice", "heartbeat", {"callId": call["id"]})["state"] == "ringing"
    invoke("tdv_alice", "action", {"callId": call["id"], "action": "end", "revision": 999})
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.exec_driver_sql(rollback, execution_options={"no_parameters": True})
        assert conn.execute(text("SELECT to_regclass('public.direct_calls')")).scalar_one() is None
        assert conn.execute(text("SELECT count(*) FROM conversations")).scalar_one() == 1
        assert conn.execute(text("SELECT count(*) FROM actor_profiles")).scalar_one() == 2
        migration = (ROOT / "db/migrations/452_direct_calls.sql").read_text()
        conn.exec_driver_sql(migration, execution_options={"no_parameters": True})
        conn.exec_driver_sql(migration, execution_options={"no_parameters": True})
        assert (
            conn.execute(
                text(
                    "SELECT public.direct_call_expired('connecting',clock_timestamp()+interval '1 hour',NULL,NULL,clock_timestamp(),60)"
                )
            ).scalar_one()
            is True
        )
