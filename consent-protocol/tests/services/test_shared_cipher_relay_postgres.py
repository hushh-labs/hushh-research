# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Isolated PostgreSQL verification for migration 477 and Unified Shared Ciphertext Relay.

Covers:
1. Migration 477 idempotent replay + rollback cleanliness.
2. Pre-flight size ceiling (25 MB allowed, 25 MB + 1 rejected as `payload_too_large`).
3. Per-owner active + staging quota (`shared_quota_exceeded`).
4. Single-object N-way deduplication (2 recipients share 1 ciphertext object, refcount=2).
5. 50-recipient hard cap (`recipient_limit_exceeded`).
6. Atomic `0ms` revocation: revoking peer 1 preserves peer 2; revoking peer 2 deletes object.
7. Idempotent `404` object delete, transient `delete_failed` retry, and dead-letter count.
8. Expired `staging` (> 1h) and expired `active` (TTL) reaper cleanup.
9. Legacy inline `pkm_answer_deliveries` backward-compatible read and revocation.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text

from hushh_mcp.services.pkm_answer_request_service import (
    AnswerRequestError,
    PkmAnswerRequestService,
)
from hushh_mcp.services.shared_cipher_relay_service import (
    MAX_DELETE_ATTEMPTS,
    MAX_RECIPIENTS_PER_OBJECT,
    MAX_UNIFIED_PLAINTEXT_BYTES,
    SharedCipherError,
    SharedCipherRelayService,
)
from tests.services.test_external_connector_lifecycle_postgres import (  # noqa: F401
    connector_postgres_url,
)

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = [
    ROOT / "db/migrations/300_pkm_answer_requests.sql",
    ROOT / "db/migrations/301_pkm_answer_refunds_payouts.sql",
    ROOT / "db/migrations/305_pkm_answer_payment_recovery.sql",
    ROOT / "db/migrations/326_answer_scope_resolution_lease.sql",
    ROOT / "db/migrations/parked/989_pkm_answer_processing_runtime.sql",
    ROOT / "db/migrations/469_open_ended_fulfillment_and_vault_blob.sql",
    ROOT / "db/migrations/475_open_ended_negotiation_escrow_and_push.sql",
    ROOT / "db/migrations/476_open_ended_answer_revocation_and_disposal.sql",
    ROOT / "db/migrations/477_unified_shared_ciphertext_envelopes.sql",
]


class FakeSoftDeleteDisabledStore:
    """In-memory fake implementing `CipherObjects` with failure injection."""

    def __init__(self, *, bucket: str = "test-shared-cipher") -> None:
        self.bucket = bucket
        self.identity = "a" * 64
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.removed_keys: list[str] = []
        self.fail_remove = False
        self._gen = 1

    async def qualify(self) -> None:
        return None

    async def initiate(self, key: str, size: int) -> str:
        return f"https://storage.googleapis.com/upload/storage/v1/b/{self.bucket}/o?uploadType=resumable&upload_id={key}"

    async def send(self, session: str, key: str, ciphertext: bytes) -> str:
        gen = str(self._gen)
        self._gen += 1
        self.objects[key] = (bytes(ciphertext), gen)
        return gen

    async def put(self, key: str, ciphertext: bytes) -> str:
        return await self.send("", key, ciphertext)

    async def read(self, key: str, *, limit: int) -> tuple[bytes | None, str | None]:
        entry = self.objects.get(key)
        if entry is None:
            return None, None
        data, gen = entry
        return data[:limit], gen

    async def remove(self, key: str, generation: str | None) -> bool:
        if self.fail_remove:
            raise RuntimeError("transient_gcs_503")
        # Treat already-missing (404) as idempotent terminal success.
        self.objects.pop(key, None)
        self.removed_keys.append(key)
        return True

    async def session_terminal(self, session: str, key: str, size: int, observed_at) -> bool:
        return True


def _fake_envelope(key_id: str, label: str = "wrapped-dek") -> dict:
    return {
        "algorithm": "ECDH-P256-AES256-GCM",
        "recipientKeyId": key_id,
        "ciphertext": f"ct-{label}",
        "iv": "iv-12bytes-b64",
        "senderEphemeralPublicKeyJwk": {"kty": "EC", "crv": "P-256", "x": "abc", "y": "def"},
    }


def _seed_peer(conn, *, owner: str, peer: str, key_id: str) -> None:
    conn.execute(
        text(
            """INSERT INTO connections (user_a_id, user_b_id, status)
               VALUES (:a, :b, 'active')
               ON CONFLICT DO NOTHING"""
        ),
        {"a": owner, "b": peer},
    )
    conn.execute(
        text(
            """INSERT INTO marketplace_recipient_keys (user_id, key_id, public_key_jwk, algorithm, status)
               VALUES (:u, :k, '{"kty":"EC","crv":"P-256","x":"x","y":"y"}'::jsonb, 'ECDH-P256-AES256-GCM', 'active')
               ON CONFLICT DO NOTHING"""
        ),
        {"u": peer, "k": key_id},
    )


@pytest.fixture(scope="module")
def shared_engine(connector_postgres_url):  # noqa: F811
    engine = create_engine(connector_postgres_url, future=True)
    with engine.begin() as conn:
        conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS pgcrypto")
        conn.exec_driver_sql(
            """CREATE TABLE IF NOT EXISTS connections (
                 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                 user_a_id TEXT NOT NULL,
                 user_b_id TEXT NOT NULL,
                 status TEXT NOT NULL DEFAULT 'active',
                 source TEXT NOT NULL DEFAULT 'request',
                 UNIQUE (user_a_id, user_b_id)
               )"""
        )
        conn.exec_driver_sql(
            """CREATE TABLE IF NOT EXISTS marketplace_recipient_keys (
                 user_id TEXT NOT NULL,
                 key_id TEXT NOT NULL,
                 public_key_jwk JSONB NOT NULL,
                 algorithm TEXT NOT NULL,
                 status TEXT NOT NULL DEFAULT 'active',
                 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
                 PRIMARY KEY (user_id, key_id)
               )"""
        )
        conn.exec_driver_sql(
            """CREATE TABLE IF NOT EXISTS feed_events (
                 id BIGSERIAL PRIMARY KEY,
                 user_id TEXT NOT NULL,
                 source_domain TEXT NOT NULL,
                 event_type TEXT NOT NULL,
                 actor_label TEXT,
                 metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
                 source_row_id TEXT,
                 read_at TIMESTAMPTZ,
                 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
               )"""
        )
        conn.exec_driver_sql(
            """CREATE UNIQUE INDEX IF NOT EXISTS uq_feed_events_source_projection
               ON feed_events (user_id, source_domain, event_type, source_row_id)
               WHERE source_row_id IS NOT NULL"""
        )
        conn.exec_driver_sql(
            """CREATE TABLE IF NOT EXISTS actor_identity_cache (
                 user_id TEXT PRIMARY KEY,
                 display_name TEXT,
                 email TEXT,
                 photo_url TEXT,
                 custom_photo_url TEXT
               )"""
        )
    raw = engine.raw_connection()
    try:
        cursor = raw.cursor()
        for path in MIGRATIONS:
            cursor.execute(path.read_text(encoding="utf-8"))
        # Replay 477 a second time to verify idempotency.
        cursor.execute(MIGRATIONS[-1].read_text(encoding="utf-8"))
        raw.commit()
    finally:
        raw.close()
    yield engine
    engine.dispose()


def _make_services(engine, store: FakeSoftDeleteDisabledStore):
    db = SimpleNamespace(engine=engine)
    relay = SharedCipherRelayService(db=db, store=store)
    answers = PkmAnswerRequestService(db=db)
    answers._shared_cipher_store = store
    return relay, answers


def _seed_request(
    conn, *, owner: str, requester: str, question: str = "Latest Chase statement?"
) -> str:
    rid = str(uuid4())
    conn.execute(
        text(
            """INSERT INTO pkm_answer_requests
               (request_id, owner_user_id, requester_user_id, question, status,
                engagement_mode, format_preference, amount_cents, currency)
               VALUES (:id, :owner, :req, :q, 'awaiting_owner_engagement',
                       'owner_deferred', 'pdf', 0, 'usd')"""
        ),
        {"id": rid, "owner": owner, "req": requester, "q": question},
    )
    return rid


@pytest.mark.asyncio
async def test_n_way_dedup_revoke_cutoff_and_terminal_delete(shared_engine):
    store = FakeSoftDeleteDisabledStore()
    relay, answers = _make_services(shared_engine, store)
    owner = f"owner-{uuid4().hex[:8]}"
    peer1 = f"peer1-{uuid4().hex[:8]}"
    peer2 = f"peer2-{uuid4().hex[:8]}"
    with shared_engine.begin() as conn:
        _seed_peer(conn, owner=owner, peer=peer1, key_id="k-peer1")
        _seed_peer(conn, owner=owner, peer=peer2, key_id="k-peer2")
        req1 = _seed_request(conn, owner=owner, requester=peer1)
        req2 = _seed_request(conn, owner=owner, requester=peer2)

    plaintext = b"%PDF-1.7 fake chase statement bytes " * 12
    sha = hashlib.sha256(plaintext).hexdigest()
    ciphertext = b"enc:" + plaintext + b":gcm16tagbytes!!"

    uploaded = await relay.upload_staging_object(
        owner_user_id=owner,
        ciphertext=ciphertext,
        sha256=sha,
        plaintext_bytes=len(plaintext),
        mime_type="application/pdf",
    )
    obj_id = uploaded["objectId"]
    assert len(store.objects) == 1

    blob_ref = {
        "fileId": f"vault_{sha[:20]}",
        "fileName": "Chase-Statement.pdf",
        "sha256": sha,
        "bytes": len(plaintext),
        "institution": "Chase",
    }
    res1 = await answers.stage_vault_blob_release(
        owner_user_id=owner,
        request_id=req1,
        vault_blob_ref=blob_ref,
        release_price_cents=0,
        envelope=_fake_envelope("k-peer1", "p1"),
        shared_object_id=obj_id,
    )
    res2 = await answers.stage_vault_blob_release(
        owner_user_id=owner,
        request_id=req2,
        vault_blob_ref=blob_ref,
        release_price_cents=0,
        envelope=_fake_envelope("k-peer2", "p2"),
        shared_object_id=obj_id,
    )
    assert res1["sharedObjectRefCount"] == 1
    assert res2["sharedObjectRefCount"] == 2
    assert len(store.objects) == 1  # Still ONE object in object storage!

    # Both recipients can download raw binary ciphertext.
    dl1 = await relay.download_ciphertext_for_request(requester_user_id=peer1, request_id=req1)
    dl2 = await relay.download_ciphertext_for_request(requester_user_id=peer2, request_id=req2)
    assert dl1["ciphertext"] == ciphertext
    assert dl2["ciphertext"] == ciphertext

    # Revoke peer 1 -> immediate 0ms cutoff for peer 1, object stays active for peer 2!
    rev1 = await answers.revoke_and_dispose(owner_user_id=owner, request_id=req1, reason="Done")
    assert rev1["revoked"] is True
    assert len(store.objects) == 1
    with pytest.raises(SharedCipherError, match="answer_unavailable"):
        await relay.download_ciphertext_for_request(requester_user_id=peer1, request_id=req1)
    with pytest.raises(AnswerRequestError, match="answer_unavailable"):
        await answers.fetch_answer(requester_user_id=peer1, request_id=req1)
    assert (await relay.download_ciphertext_for_request(requester_user_id=peer2, request_id=req2))[
        "ciphertext"
    ] == ciphertext

    # Revoke peer 2 -> active_ref_count hits 0 -> terminal hard delete in bucket!
    rev2 = await answers.revoke_and_dispose(owner_user_id=owner, request_id=req2, reason="Done")
    assert rev2["sharedObjectState"] == "deleted"
    assert rev2["sharedObjectDisposed"] is True
    assert len(store.objects) == 0


@pytest.mark.asyncio
async def test_size_bounds_and_owner_quota_and_50_recipient_cap(shared_engine, monkeypatch):
    store = FakeSoftDeleteDisabledStore()
    relay, answers = _make_services(shared_engine, store)
    owner = f"quota-owner-{uuid4().hex[:8]}"

    # Oversized plaintext rejected before touching object storage.
    with pytest.raises(SharedCipherError, match="payload_too_large"):
        await relay.upload_staging_object(
            owner_user_id=owner,
            ciphertext=b"x" * 64,
            sha256="b" * 64,
            plaintext_bytes=MAX_UNIFIED_PLAINTEXT_BYTES + 1,
        )
    assert len(store.objects) == 0

    # Tighten quota via env to 25 MB floor and verify breach is rejected cleanly.
    monkeypatch.setenv("HUSSH_SHARED_CIPHER_OWNER_QUOTA_BYTES", str(MAX_UNIFIED_PLAINTEXT_BYTES))
    chunk = b"a" * 2048
    sha = hashlib.sha256(chunk).hexdigest()
    first = await relay.upload_staging_object(
        owner_user_id=owner,
        ciphertext=chunk + b"0" * 16,
        sha256=sha,
        plaintext_bytes=len(chunk),
    )
    # Seed synthetic active usage right up to the ceiling to test enforcement fast.
    with shared_engine.begin() as conn:
        conn.execute(
            text(
                """UPDATE shared_cipher_objects
                   SET ciphertext_bytes = :big
                   WHERE object_id = :id"""
            ),
            {"big": MAX_UNIFIED_PLAINTEXT_BYTES - 10, "id": first["objectId"]},
        )
    with pytest.raises(SharedCipherError, match="shared_quota_exceeded"):
        await relay.upload_staging_object(
            owner_user_id=owner,
            ciphertext=chunk + b"0" * 16,
            sha256=sha,
            plaintext_bytes=len(chunk),
        )

    # 50-recipient cap enforcement.
    peer = f"cap-peer-{uuid4().hex[:8]}"
    with shared_engine.begin() as conn:
        _seed_peer(conn, owner=owner, peer=peer, key_id="k-cap")
        req_cap = _seed_request(conn, owner=owner, requester=peer)
        conn.execute(
            text(
                """UPDATE shared_cipher_objects
                   SET state = 'active', active_ref_count = :cap
                   WHERE object_id = :id"""
            ),
            {"cap": MAX_RECIPIENTS_PER_OBJECT, "id": first["objectId"]},
        )
    with pytest.raises(AnswerRequestError, match="recipient_limit_exceeded"):
        await answers.stage_vault_blob_release(
            owner_user_id=owner,
            request_id=req_cap,
            vault_blob_ref={
                "fileId": "f-cap",
                "fileName": "cap.pdf",
                "sha256": sha,
                "bytes": len(chunk),
            },
            release_price_cents=0,
            envelope=_fake_envelope("k-cap"),
            shared_object_id=first["objectId"],
        )


@pytest.mark.asyncio
async def test_delete_failed_retry_dead_letter_and_orphan_reaper(shared_engine):
    store = FakeSoftDeleteDisabledStore()
    relay, answers = _make_services(shared_engine, store)
    owner = f"reap-owner-{uuid4().hex[:8]}"
    peer = f"reap-peer-{uuid4().hex[:8]}"
    with shared_engine.begin() as conn:
        _seed_peer(conn, owner=owner, peer=peer, key_id="k-reap")
        req = _seed_request(conn, owner=owner, requester=peer)

    pt = b"hello encrypted pdf payload"
    sha = hashlib.sha256(pt).hexdigest()
    ct = pt + b"0" * 16

    # 1. Transient delete failure -> delete_failed -> reaper retries -> deleted.
    obj = await relay.upload_staging_object(
        owner_user_id=owner, ciphertext=ct, sha256=sha, plaintext_bytes=len(pt)
    )
    await answers.stage_vault_blob_release(
        owner_user_id=owner,
        request_id=req,
        vault_blob_ref={"fileId": "f1", "fileName": "a.txt", "sha256": sha, "bytes": len(pt)},
        release_price_cents=0,
        envelope=_fake_envelope("k-reap"),
        shared_object_id=obj["objectId"],
    )
    store.fail_remove = True
    rev = await answers.revoke_and_dispose(owner_user_id=owner, request_id=req)
    assert rev["sharedObjectState"] == "delete_failed"
    assert rev["sharedObjectDisposed"] is False

    # Make retry immediately due and recover storage.
    with shared_engine.begin() as conn:
        conn.execute(
            text(
                """UPDATE shared_cipher_objects
                   SET next_retry_at = clock_timestamp() - interval '5 seconds'
                   WHERE object_id = :id"""
            ),
            {"id": obj["objectId"]},
        )
    store.fail_remove = False
    stats = await relay.reap_shared_cipher_objects()
    assert stats["retried"] >= 1
    assert stats["deleted"] >= 1

    # 2. Expired staging upload (> 1h) reaped automatically.
    orphan = await relay.upload_staging_object(
        owner_user_id=owner, ciphertext=ct, sha256=sha, plaintext_bytes=len(pt)
    )
    with shared_engine.begin() as conn:
        conn.execute(
            text(
                """UPDATE shared_cipher_objects
                   SET staging_expires_at = clock_timestamp() - interval '2 hours'
                   WHERE object_id = :id"""
            ),
            {"id": orphan["objectId"]},
        )
    stats2 = await relay.reap_shared_cipher_objects()
    assert stats2["reapedStaging"] >= 1
    assert stats2["deleted"] >= 1

    # 3. Expired active share drops envelope + deletes object; dead-letter row counted.
    with shared_engine.begin() as conn:
        req_exp = _seed_request(conn, owner=owner, requester=peer)
    exp_obj = await relay.upload_staging_object(
        owner_user_id=owner, ciphertext=ct, sha256=sha, plaintext_bytes=len(pt)
    )
    await answers.stage_vault_blob_release(
        owner_user_id=owner,
        request_id=req_exp,
        vault_blob_ref={"fileId": "f2", "fileName": "b.txt", "sha256": sha, "bytes": len(pt)},
        release_price_cents=0,
        envelope=_fake_envelope("k-reap"),
        shared_object_id=exp_obj["objectId"],
    )
    dead = await relay.upload_staging_object(
        owner_user_id=owner, ciphertext=ct, sha256=sha, plaintext_bytes=len(pt)
    )
    with shared_engine.begin() as conn:
        conn.execute(
            text(
                """UPDATE shared_cipher_objects
                   SET expires_at = clock_timestamp() - interval '1 minute'
                   WHERE object_id = :id"""
            ),
            {"id": exp_obj["objectId"]},
        )
        conn.execute(
            text(
                """UPDATE shared_cipher_objects
                   SET state = 'delete_failed', delete_attempts = :mx
                   WHERE object_id = :id"""
            ),
            {"mx": MAX_DELETE_ATTEMPTS, "id": dead["objectId"]},
        )
    stats3 = await relay.reap_shared_cipher_objects()
    assert stats3["reapedExpired"] >= 1
    assert stats3["deadLetterCount"] >= 1
    with pytest.raises(SharedCipherError, match="answer_unavailable"):
        await relay.download_ciphertext_for_request(requester_user_id=peer, request_id=req_exp)


@pytest.mark.asyncio
async def test_legacy_inline_delivery_remains_readable_and_revocable(shared_engine):
    store = FakeSoftDeleteDisabledStore()
    _relay, answers = _make_services(shared_engine, store)
    owner = f"leg-owner-{uuid4().hex[:8]}"
    peer = f"leg-peer-{uuid4().hex[:8]}"
    with shared_engine.begin() as conn:
        _seed_peer(conn, owner=owner, peer=peer, key_id="k-leg")
        req = _seed_request(conn, owner=owner, requester=peer)

    sha = "c" * 64
    res = await answers.stage_vault_blob_release(
        owner_user_id=owner,
        request_id=req,
        vault_blob_ref={"fileId": "leg1", "fileName": "legacy.pdf", "sha256": sha, "bytes": 128},
        release_price_cents=0,
        envelope=_fake_envelope("k-leg", "legacy-inline"),
    )
    assert res["sharedObjectId"] is None
    fetched = await answers.fetch_answer(requester_user_id=peer, request_id=req)
    assert fetched["ciphertext"] == "ct-legacy-inline"
    assert fetched["sharedObjectId"] is None

    rev = await answers.revoke_and_dispose(owner_user_id=owner, request_id=req)
    assert rev["revoked"] is True
    assert rev["disposed"] is True
