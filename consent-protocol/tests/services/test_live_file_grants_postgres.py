# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Isolated PostgreSQL verification for migration 478 and Live File Grants.

Covers:
1. Migration 478 idempotent replay.
2. Off-by-default write switch (`HUSSH_LIVE_FILE_GRANTS_ENABLED`) blocks `live`
   while always permitting immutable `snapshot` grants.
3. Immutable `snapshot` grants reject `publish_revision` (`grant_not_live`).
4. Monotonic CAS revisions (`Rev 1 -> Rev 2`), stale offline `expected_revision=1`
   rejected with `revision_conflict`, and superseded zero-ref object disposal.
5. Forward-secrecy DEK rotation: revoking peer 1 sets `needs_dek_rotation=TRUE`
   on peer 2's sibling `live` grant; publishing with old `dek_epoch=1` is rejected
   (`dek_rotation_required`); advancing `dek_epoch=2` succeeds and clears the flag.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text

from hushh_mcp.services.live_file_grant_service import (
    LiveFileGrantError,
    LiveFileGrantService,
)
from hushh_mcp.services.pkm_answer_request_service import (
    AnswerRequestError,
    PkmAnswerRequestService,
)
from hushh_mcp.services.shared_cipher_relay_service import SharedCipherRelayService
from tests.services.test_external_connector_lifecycle_postgres import (  # noqa: F401
    connector_postgres_url,
)
from tests.services.test_shared_cipher_relay_postgres import (
    FakeSoftDeleteDisabledStore,
    _fake_envelope,
    _seed_peer,
    _seed_request,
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
    ROOT / "db/migrations/478_live_file_grants.sql",
]


@pytest.fixture(scope="module")
def grants_engine(connector_postgres_url):  # noqa: F811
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
        # Replay 478 a second time to verify idempotency.
        cursor.execute(MIGRATIONS[-1].read_text(encoding="utf-8"))
        raw.commit()
    finally:
        raw.close()
    yield engine
    engine.dispose()


def _services(engine, store: FakeSoftDeleteDisabledStore):
    db = SimpleNamespace(engine=engine)
    relay = SharedCipherRelayService(db=db, store=store)
    answers = PkmAnswerRequestService(db=db)
    answers._shared_cipher_store = store
    grants = LiveFileGrantService(db=db, store=store)
    return relay, answers, grants


@pytest.mark.asyncio
async def test_snapshot_immutable_and_flag_off_blocks_live(grants_engine, monkeypatch):
    monkeypatch.setenv("HUSSH_LIVE_FILE_GRANTS_ENABLED", "false")
    store = FakeSoftDeleteDisabledStore()
    _relay, answers, grants = _services(grants_engine, store)
    owner = f"snap-owner-{uuid4().hex[:8]}"
    peer = f"snap-peer-{uuid4().hex[:8]}"
    with grants_engine.begin() as conn:
        _seed_peer(conn, owner=owner, peer=peer, key_id="k-snap")
        req_live = _seed_request(conn, owner=owner, requester=peer)
        req_snap = _seed_request(conn, owner=owner, requester=peer)

    sha = hashlib.sha256(b"v1-chase-statement").hexdigest()
    blob_ref = {"fileId": "f-chase", "fileName": "Chase.pdf", "sha256": sha, "bytes": 18}

    with pytest.raises(AnswerRequestError, match="live_file_grants_not_enabled"):
        await answers.stage_vault_blob_release(
            owner_user_id=owner,
            request_id=req_live,
            vault_blob_ref=blob_ref,
            release_price_cents=0,
            envelope=_fake_envelope("k-snap"),
            share_mode="live",
        )

    released = await answers.stage_vault_blob_release(
        owner_user_id=owner,
        request_id=req_snap,
        vault_blob_ref=blob_ref,
        release_price_cents=0,
        envelope=_fake_envelope("k-snap"),
        share_mode="snapshot",
    )
    grant = released["fileGrant"]
    assert grant["mode"] == "snapshot"
    assert grant["currentRevision"] == 1

    with pytest.raises(LiveFileGrantError, match="grant_not_live"):
        await grants.publish_revision(
            owner_user_id=owner,
            grant_id=grant["grantId"],
            expected_revision=1,
            dek_epoch=1,
            vault_blob_ref=blob_ref,
            envelope=_fake_envelope("k-snap", "v2"),
        )


@pytest.mark.asyncio
async def test_live_cas_revisions_superseded_gc_and_forward_secrecy_rotation(
    grants_engine, monkeypatch
):
    monkeypatch.setenv("HUSSH_LIVE_FILE_GRANTS_ENABLED", "true")
    store = FakeSoftDeleteDisabledStore()
    relay, answers, grants = _services(grants_engine, store)
    owner = f"live-owner-{uuid4().hex[:8]}"
    peer1 = f"live-p1-{uuid4().hex[:8]}"
    peer2 = f"live-p2-{uuid4().hex[:8]}"
    src_file_id = f"pf-{uuid4().hex[:10]}"
    with grants_engine.begin() as conn:
        _seed_peer(conn, owner=owner, peer=peer1, key_id="k-p1")
        _seed_peer(conn, owner=owner, peer=peer2, key_id="k-p2")
        req1 = _seed_request(conn, owner=owner, requester=peer1, question="Q4 Product Brief")
        req2 = _seed_request(conn, owner=owner, requester=peer2, question="Q4 Product Brief")

    v1 = b"# Q4 Brief Rev 1"
    v1_sha = hashlib.sha256(v1).hexdigest()
    obj1 = await relay.upload_staging_object(
        owner_user_id=owner,
        ciphertext=v1 + b"0" * 16,
        sha256=v1_sha,
        plaintext_bytes=len(v1),
        mime_type="text/markdown",
    )
    ref1 = {"fileId": src_file_id, "fileName": "Q4-Brief.md", "sha256": v1_sha, "bytes": len(v1)}
    r1 = await answers.stage_vault_blob_release(
        owner_user_id=owner,
        request_id=req1,
        vault_blob_ref=ref1,
        release_price_cents=0,
        envelope=_fake_envelope("k-p1", "v1-p1"),
        shared_object_id=obj1["objectId"],
        share_mode="live",
        source_file_id=src_file_id,
    )
    r2 = await answers.stage_vault_blob_release(
        owner_user_id=owner,
        request_id=req2,
        vault_blob_ref=ref1,
        release_price_cents=0,
        envelope=_fake_envelope("k-p2", "v1-p2"),
        shared_object_id=obj1["objectId"],
        share_mode="live",
        source_file_id=src_file_id,
    )
    g1 = r1["fileGrant"]
    g2 = r2["fileGrant"]
    assert len(store.objects) == 1

    # Owner updates Private File -> publish Rev 2 to peer 1 and peer 2 sharing obj2.
    v2 = b"# Q4 Brief Rev 2 with updated milestones"
    v2_sha = hashlib.sha256(v2).hexdigest()
    obj2 = await relay.upload_staging_object(
        owner_user_id=owner,
        ciphertext=v2 + b"1" * 16,
        sha256=v2_sha,
        plaintext_bytes=len(v2),
        mime_type="text/markdown",
    )
    ref2 = {"fileId": src_file_id, "fileName": "Q4-Brief.md", "sha256": v2_sha, "bytes": len(v2)}
    pub1 = await grants.publish_revision(
        owner_user_id=owner,
        grant_id=g1["grantId"],
        expected_revision=1,
        dek_epoch=1,
        vault_blob_ref=ref2,
        envelope=_fake_envelope("k-p1", "v2-p1"),
        shared_object_id=obj2["objectId"],
    )
    assert pub1["currentRevision"] == 2
    assert len(store.objects) == 2  # obj1 still held by peer 2

    pub2 = await grants.publish_revision(
        owner_user_id=owner,
        grant_id=g2["grantId"],
        expected_revision=1,
        dek_epoch=1,
        vault_blob_ref=ref2,
        envelope=_fake_envelope("k-p2", "v2-p2"),
        shared_object_id=obj2["objectId"],
    )
    assert pub2["currentRevision"] == 2
    assert pub2["supersededObjectDisposed"] is True
    assert len(store.objects) == 1  # obj1 automatically purged once zero-ref!

    # Stale offline device attempting Rev 1 -> 409 revision_conflict.
    with pytest.raises(LiveFileGrantError, match="revision_conflict"):
        await grants.publish_revision(
            owner_user_id=owner,
            grant_id=g2["grantId"],
            expected_revision=1,
            dek_epoch=1,
            vault_blob_ref=ref2,
            envelope=_fake_envelope("k-p2", "stale"),
            shared_object_id=obj2["objectId"],
        )

    # Revoke peer 1 -> peer 2's sibling live grant MUST require DEK rotation!
    rev = await answers.revoke_and_dispose(owner_user_id=owner, request_id=req1)
    assert rev["siblingsFlaggedForRotation"] == 1
    active = await grants.list_owner_live_grants(owner_user_id=owner, source_file_id=src_file_id)
    assert len(active) == 1
    assert active[0]["grantId"] == g2["grantId"]
    assert active[0]["needsDekRotation"] is True
    assert active[0]["recipientKey"]["keyId"] == "k-p2"

    # Attempt Rev 3 reusing old dek_epoch=1 -> REJECTED for forward secrecy!
    v3 = b"# Q4 Brief Rev 3 post-revocation secret numbers"
    v3_sha = hashlib.sha256(v3).hexdigest()
    obj3 = await relay.upload_staging_object(
        owner_user_id=owner,
        ciphertext=v3 + b"2" * 16,
        sha256=v3_sha,
        plaintext_bytes=len(v3),
        mime_type="text/markdown",
    )
    ref3 = {"fileId": src_file_id, "fileName": "Q4-Brief.md", "sha256": v3_sha, "bytes": len(v3)}
    with pytest.raises(LiveFileGrantError, match="dek_rotation_required"):
        await grants.publish_revision(
            owner_user_id=owner,
            grant_id=g2["grantId"],
            expected_revision=2,
            dek_epoch=1,
            vault_blob_ref=ref3,
            envelope=_fake_envelope("k-p2", "v3-old-epoch"),
            shared_object_id=obj3["objectId"],
        )

    # Rotate to dek_epoch=2 -> SUCCEEDS, clears needsDekRotation, purges obj2!
    pub3 = await grants.publish_revision(
        owner_user_id=owner,
        grant_id=g2["grantId"],
        expected_revision=2,
        dek_epoch=2,
        vault_blob_ref=ref3,
        envelope=_fake_envelope("k-p2", "v3-new-epoch"),
        shared_object_id=obj3["objectId"],
    )
    assert pub3["currentRevision"] == 3
    assert pub3["dekEpoch"] == 2
    assert pub3["needsDekRotation"] is False
    assert pub3["supersededObjectDisposed"] is True
    assert len(store.objects) == 1

    # Verify participant_state surfaces fileGrant summary for recipient badge!
    pstate = await answers.participant_state(user_id=peer2, request_id=req2)
    assert pstate["fileGrant"]["mode"] == "live"
    assert pstate["fileGrant"]["currentRevision"] == 3
    assert pstate["fileGrant"]["dekEpoch"] == 2
    with grants_engine.connect() as conn:
        assert (
            conn.execute(
                text("SELECT status FROM shared_file_grants WHERE grant_id = :g"),
                {"g": g1["grantId"]},
            ).scalar_one()
            == "revoked"
        )
