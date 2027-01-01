# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Tests for single-Allow zero-knowledge envelope escrow & hash-chained Secrets sharing."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from hushh_mcp.services.information_exchange.contracts import (
    EnvelopeAllowRequest,
    ExchangeError,
    SealedArtifactPayload,
    SecretShareCreateRequest,
)
from hushh_mcp.services.information_exchange.envelope_escrow import EnvelopeEscrowService
from hushh_mcp.services.information_exchange.secret_share_authority import SecretShareAuthority


class _FakeTx:
    async def __aenter__(self) -> _FakeTx:
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        return None


class _FakeConn:
    """In-memory transactional SQL emulator covering the exact SQL issued by Wave 1."""

    def __init__(self) -> None:
        self.envelopes: dict[str, dict[str, Any]] = {}
        self.shares: dict[str, dict[str, Any]] = {}
        self.audit: list[dict[str, Any]] = []
        # Accepted, unblocked connections as unordered pairs.
        self.connections: set[frozenset[str]] = {frozenset({"manish", "chris"})}

    def transaction(self) -> _FakeTx:
        return _FakeTx()

    async def execute(self, sql: str, *args: Any, timeout: float | None = None) -> str:
        norm = " ".join(sql.split())
        if "pg_advisory_xact_lock(" in norm:
            return "OK"
        if norm.startswith("INSERT INTO information_exchange_secret_share_audit"):
            self.audit.append(
                {
                    "share_id": args[0],
                    "seq": args[1],
                    "owner_user_id": args[2],
                    "secret_id": args[3],
                    "action": args[4],
                    "actor_user_id": args[5],
                    "reason": args[6],
                    "prev_hash": args[7],
                    "entry_hash": args[8],
                    "hmac_sig": args[9],
                    "created_at": args[10],
                }
            )
            return "INSERT 1"
        raise AssertionError(f"Unhandled execute SQL: {norm}")

    async def fetchval(self, sql: str, *_args: Any) -> Any:
        if "to_regclass" in sql:
            return True
        raise AssertionError(f"Unhandled fetchval SQL: {sql}")

    async def fetchrow(self, sql: str, *args: Any) -> dict[str, Any] | None:
        norm = " ".join(sql.split())
        if "FROM information_exchange_envelopes WHERE owner_user_id=$1 AND request_id=$2" in norm:
            for row in self.envelopes.values():
                if row["owner_user_id"] == args[0] and row["request_id"] == args[1]:
                    return dict(row)
            return None
        if norm.startswith("INSERT INTO information_exchange_envelopes"):
            row = {
                "envelope_id": args[0],
                "request_id": args[1],
                "owner_user_id": args[2],
                "recipient_user_id": args[3],
                "exchange_kind": args[4],
                "scope": args[5],
                "status": args[6],
                "amount_cents": args[7],
                "currency": args[8],
                "commitment_digest": args[9],
                "recipient_key_id": args[10],
                "recipient_key_fingerprint": args[11],
                "wrapping_alg": args[12],
                "wrapped_key_b64": args[13],
                "artifacts_json": args[14],
                "purchase_id": args[15],
                "funding_id": args[16],
                "payment_event_id": None,
                "view_only": args[17],
                "created_at": args[18],
                "expires_at": args[19],
                "released_at": args[20],
                "revoked_at": None,
            }
            self.envelopes[row["envelope_id"]] = row
            return dict(row)
        if "FROM information_exchange_envelopes WHERE envelope_id=$1" in norm:
            row = self.envelopes.get(args[0])
            return dict(row) if row else None
        if norm.startswith("UPDATE information_exchange_envelopes SET status = $2"):
            row = self.envelopes[args[0]]
            row["status"] = args[1]
            row["revoked_at"] = datetime.now(UTC)
            row["wrapped_key_b64"] = ""
            row["artifacts_json"] = "[]"
            return dict(row)
        if norm.startswith("SELECT id FROM connections WHERE status = 'active'"):
            return {"id": "conn_1"} if frozenset({args[0], args[1]}) in self.connections else None
        if norm.startswith("INSERT INTO information_exchange_secret_shares"):
            row = {
                "share_id": args[0],
                "owner_user_id": args[1],
                "secret_id": args[2],
                "scope": args[3],
                "share_mode": args[4],
                "status": "active",
                "recipient_user_id": args[5],
                "recipient_key_id": args[6],
                "recipient_key_fingerprint": args[7],
                "wrapped_key_b64": args[8],
                "ciphertext_b64": args[9],
                "iv_b64": args[10],
                "aad_b64": args[11],
                "ciphertext_sha256": args[12],
                "label_hint": args[13],
                "view_count": 0,
                "max_views": args[14],
                "created_at": args[15],
                "expires_at": args[16],
                "revoked_at": None,
                "wiped_at": None,
            }
            self.shares[row["share_id"]] = row
            return dict(row)
        if "FROM information_exchange_secret_shares WHERE share_id=$1" in norm:
            row = self.shares.get(args[0])
            return dict(row) if row else None
        if "SET view_count = view_count + 1" in norm:
            row = self.shares[args[0]]
            row["view_count"] += 1
            return dict(row)
        if "SET status = 'revoked'" in norm and "information_exchange_secret_shares" in norm:
            row = self.shares[args[0]]
            row["status"] = "revoked"
            row["revoked_at"] = datetime.now(UTC)
            row["ciphertext_b64"] = ""
            row["wrapped_key_b64"] = None
            return dict(row)
        if (
            "FROM information_exchange_secret_share_audit WHERE share_id = $1 ORDER BY seq DESC"
            in norm
        ):
            matches = [r for r in self.audit if r["share_id"] == args[0]]
            return dict(sorted(matches, key=lambda r: r["seq"])[-1]) if matches else None
        raise AssertionError(f"Unhandled fetchrow SQL: {norm}")

    async def fetch(self, sql: str, *args: Any) -> list[dict[str, Any]]:
        norm = " ".join(sql.split())
        if norm.startswith("UPDATE information_exchange_envelopes SET status = 'released'"):
            funding_id, purchase_id, event_id = args
            out = []
            now = datetime.now(UTC)
            for row in self.envelopes.values():
                if row["status"] == "escrowed" and row["expires_at"] > now:
                    if (funding_id and row["funding_id"] == funding_id) or (
                        purchase_id and row["purchase_id"] == purchase_id
                    ):
                        row["status"] = "released"
                        row["released_at"] = now
                        row["payment_event_id"] = event_id
                        out.append(dict(row))
            return out
        if norm.startswith("UPDATE information_exchange_secret_shares SET status = 'wiped'"):
            owner_id, secret_id = args
            out = []
            now = datetime.now(UTC)
            for row in self.shares.values():
                if row["owner_user_id"] == owner_id and row["status"] != "wiped":
                    if secret_id is None or row["secret_id"] == secret_id:
                        row["status"] = "wiped"
                        row["wiped_at"] = now
                        row["ciphertext_b64"] = ""
                        row["wrapped_key_b64"] = None
                        out.append({"share_id": row["share_id"], "secret_id": row["secret_id"]})
            return out
        if (
            "FROM information_exchange_secret_share_audit WHERE share_id = $1 ORDER BY seq ASC"
            in norm
        ):
            return [
                dict(r)
                for r in sorted(self.audit, key=lambda r: r["seq"])
                if r["share_id"] == args[0]
            ]
        raise AssertionError(f"Unhandled fetch SQL: {norm}")


def _sample_artifact() -> SealedArtifactPayload:
    return SealedArtifactPayload(
        artifact_id="art_2025_jan",
        name="schwab-2025-01.pdf",
        mime_type="application/pdf",
        ciphertext_b64="Y2lwaGVydGV4dF9wYXlsb2FkX3plcm9fa25vd2xlZGdl",
        iv_b64="MTIzNDU2Nzg5MDEy",
        aad_b64="YWFkX2JpbmRpbmc=",
        ciphertext_sha256="a" * 64,
        source_sha256="b" * 64,
        plaintext_bytes=2048,
    )


@pytest.mark.asyncio
async def test_allow_retry_preserves_original_expiry_and_every_sealed_term(monkeypatch):
    from datetime import timedelta

    from hushh_mcp.services.information_exchange import envelope_escrow

    conn = _FakeConn()
    service = EnvelopeEscrowService()
    now = datetime.now(UTC)
    monkeypatch.setattr(envelope_escrow, "_now", lambda: now)
    conn.connections.add(frozenset({"owner", "recipient"}))
    payload = EnvelopeAllowRequest(
        request_id="test_request",
        recipient_user_id="recipient",
        exchange_kind="document_copy",
        scope="attr.drive.statements",
        amount_cents=100,
        funding_id="fund_a",
        recipient_key_id="recipient_key",
        recipient_key_fingerprint="c" * 64,
        wrapped_key_b64="A" * 32,
        artifacts=[_sample_artifact()],
    )

    async def seal(**updates):
        return await service.allow_and_seal(
            owner_user_id="owner", conn=conn, payload=payload.model_copy(update=updates)
        )

    first = await seal()
    now += timedelta(seconds=30)
    assert await seal() == first
    for change in (
        {"funding_id": "fund_b"},
        {"purchase_id": "purchase_b"},
        {"wrapped_key_b64": "B" * 32},
        {"expires_in_hours": 1},
        {"amount_cents": 200},
        {"recipient_user_id": "someone_else"},
        {"artifacts": [_sample_artifact().model_copy(update={"iv_b64": "Z" * 16})]},
    ):
        with pytest.raises(ExchangeError) as conflict:
            await seal(**change)
        assert conflict.value.status == 409
    assert len(conn.envelopes) == 1
    assert await seal() == first
    now += timedelta(days=8)
    expired = await seal()
    assert expired["status"] == "expired"
    assert expired["expires_at"] == first["expires_at"]

    # Unconnected recipient is refused before inserting an envelope.
    with pytest.raises(ExchangeError) as unconnected:
        await service.allow_and_seal(
            owner_user_id="owner",
            conn=conn,
            payload=payload.model_copy(
                update={"request_id": "test_request_stranger", "recipient_user_id": "stranger"}
            ),
        )
    assert unconnected.value.code == "envelope_connection_required"
    assert unconnected.value.status == 403
    assert len(conn.envelopes) == 1


@pytest.mark.asyncio
async def test_single_allow_free_releases_immediately_and_paid_auto_releases_on_webhook():
    conn = _FakeConn()
    svc = EnvelopeEscrowService()
    import base64

    wrapped_free = base64.b64encode(b"fixture-free-envelope-wrap").decode()
    wrapped_paid = base64.b64encode(b"fixture-paid-envelope-wrap").decode()

    # 1. Free ($0) Allow releases immediately.
    free_req = EnvelopeAllowRequest(
        request_id="req_free_1",
        recipient_user_id="chris",
        exchange_kind="document_copy",
        scope="attr.drive.statements.2025",
        amount_cents=0,
        recipient_key_id="key_chris_1",
        recipient_key_fingerprint="c" * 64,
        wrapped_key_b64=wrapped_free,
        artifacts=[_sample_artifact()],
    )
    free_env = await svc.allow_and_seal(owner_user_id="manish", payload=free_req, conn=conn)
    assert free_env["status"] == "released"
    assert "wrapped_key_b64" not in free_env  # status summary omits key material

    opened = await svc.open_released_envelope(
        envelope_id=free_env["envelope_id"], recipient_user_id="chris", conn=conn
    )
    assert opened["wrapped_key_b64"] == wrapped_free
    assert len(opened["artifacts"]) == 1

    # 2. Paid ($25.00) Allow seals once into escrow, blocks open until Stripe webhook settles.
    paid_req = EnvelopeAllowRequest(
        request_id="req_paid_1",
        recipient_user_id="chris",
        exchange_kind="document_copy",
        scope="attr.drive.statements.2025",
        amount_cents=2500,
        recipient_key_id="key_chris_1",
        recipient_key_fingerprint="c" * 64,
        wrapped_key_b64=wrapped_paid,
        artifacts=[_sample_artifact()],
        funding_id="fund_123",
    )
    paid_env = await svc.allow_and_seal(owner_user_id="manish", payload=paid_req, conn=conn)
    assert paid_env["status"] == "escrowed"

    with pytest.raises(ExchangeError) as exc:
        await svc.open_released_envelope(
            envelope_id=paid_env["envelope_id"], recipient_user_id="chris", conn=conn
        )
    assert exc.value.code == "payment_settlement_required"
    assert exc.value.status == 402

    # Stripe webhook settles funding_id -> zero second click from Manish!
    released = await svc.release_on_payment_settled(
        funding_id="fund_123", provider_event_id="evt_stripe_999", conn=conn
    )
    assert len(released) == 1
    assert released[0]["status"] == "released"
    assert released[0]["payment_event_id"] == "evt_stripe_999"

    opened_paid = await svc.open_released_envelope(
        envelope_id=paid_env["envelope_id"], recipient_user_id="chris", conn=conn
    )
    assert opened_paid["wrapped_key_b64"] == wrapped_paid

    # Owner revokes post-release -> ciphertext erased, future opens return 410.
    revoked = await svc.cancel_or_revoke(
        envelope_id=paid_env["envelope_id"], actor_user_id="manish", conn=conn
    )
    assert revoked["status"] == "revoked"
    with pytest.raises(ExchangeError) as rev_exc:
        await svc.open_released_envelope(
            envelope_id=paid_env["envelope_id"], recipient_user_id="chris", conn=conn
        )
    assert rev_exc.value.status == 410


@pytest.mark.asyncio
async def test_secret_share_authority_fragment_link_hash_chain_and_cascade_wipe():
    import base64

    conn = _FakeConn()
    authority = SecretShareAuthority(hmac_key=b"test-secret-audit-hmac-key-2026")
    item_identifier = "sec_" + "0123456789abcdef"
    disallowed_wrap = base64.b64encode(b"fixture-disallowed-wrap").decode()

    # Fragment link rejects any uploaded wrapped key (symmetric key stays strictly in #k=).
    with pytest.raises(ValueError):
        SecretShareCreateRequest(
            secret_id=item_identifier,
            share_mode="fragment_link",
            wrapped_key_b64=disallowed_wrap,
            ciphertext_b64="ZW5jcnlwdGVkX3NlY3JldF9wYXlsb2Fk",
            iv_b64="MTIzNDU2Nzg5MDEy",
            aad_b64="c2VjX2FhZA==",
            ciphertext_sha256="d" * 64,
        )

    link_req = SecretShareCreateRequest(
        secret_id=item_identifier,
        share_mode="fragment_link",
        ciphertext_b64="ZW5jcnlwdGVkX3NlY3JldF9wYXlsb2Fk",
        iv_b64="MTIzNDU2Nzg5MDEy",
        aad_b64="c2VjX2FhZA==",
        ciphertext_sha256="d" * 64,
        max_views=2,
        label_hint="Schwab API key",
    )
    with pytest.raises(ExchangeError, match="fragment_link_recipient_refused"):
        await authority.create_share(
            owner_user_id="manish",
            payload=link_req.model_copy(update={"recipient_user_id": "viewer"}),
            conn=conn,
        )
    created = await authority.create_share(owner_user_id="manish", payload=link_req, conn=conn)
    share_id = created["share_id"]
    assert created["scope"] == f"attr.secrets.items.{item_identifier}"

    # Reveal & copy append tamper-evident hash-chained audit rows.
    rev1 = await authority.access_share(
        share_id=share_id, actor_user_id="chris", action="revealed", conn=conn
    )
    assert rev1["view_count"] == 1
    assert rev1["ciphertext_b64"] == "ZW5jcnlwdGVkX3NlY3JldF9wYXlsb2Fk"
    copied = await authority.access_share(
        share_id=share_id, actor_user_id="chris", action="copied", conn=conn
    )
    assert "ciphertext_b64" not in copied
    assert rev1["audit_entry"]["actor_user_id"] == "fragment_link_recipient"
    assert copied["audit_entry"]["actor_user_id"] == "fragment_link_recipient"

    verify_ok = await authority.verify_audit_chain(
        share_id=share_id, owner_user_id="manish", conn=conn
    )
    assert verify_ok["valid"] is True
    assert verify_ok["count"] == 3  # created, revealed, copied

    # Atomic cascade wipe on secrets_vault_remove purges ciphertext and records chained wipe.
    wiped = await authority.cascade_wipe(
        owner_user_id="manish",
        secret_id=item_identifier,
        reason="secrets_vault_remove",
        conn=conn,
    )
    assert wiped["wiped_count"] == 1
    assert conn.shares[share_id]["ciphertext_b64"] == ""
    assert conn.shares[share_id]["status"] == "wiped"

    verify_after_wipe = await authority.verify_audit_chain(
        share_id=share_id, owner_user_id="manish", conn=conn
    )
    assert verify_after_wipe["valid"] is True
    assert verify_after_wipe["count"] == 4

    # Tampering with an audit row must immediately break hash-chain verification!
    conn.audit[1]["action"] = "tampered"
    verify_broken = await authority.verify_audit_chain(
        share_id=share_id, owner_user_id="manish", conn=conn
    )
    assert verify_broken["valid"] is False
    assert verify_broken["broken_at_seq"] == 2


@pytest.mark.asyncio
async def test_secret_share_authority_supports_search_console_cs_id_and_unauth_fragment_open():
    import base64

    conn = _FakeConn()
    authority = SecretShareAuthority(hmac_key=b"test-secret-audit-hmac-key-2026")
    item_id = "sec_" + "b" * 16
    custom_share_id = "cs_" + "a" * 22

    req = SecretShareCreateRequest(
        share_id=custom_share_id,
        secret_id=item_id,
        share_mode="fragment_link",
        ciphertext_b64="ZW5jcnlwdGVkX3NlY3JldF9wYXlsb2Fk",
        iv_b64="MTIzNDU2Nzg5MDEy",
        aad_b64="aHVzc2g6Y3JlZC1zaGFyZTp2MQ==",
        ciphertext_sha256="e" * 64,
        max_views=10000,
        expires_in_hours=8760,
        label_hint='{"ciphertext":"abc","iv":"def","tag":"ghi"}',
    )
    created = await authority.create_share(owner_user_id="manish", payload=req, conn=conn)
    assert created["share_id"] == custom_share_id

    # Duplicate client-supplied share_id is rejected with 409.
    with pytest.raises(ExchangeError) as dup_exc:
        await authority.create_share(owner_user_id="manish", payload=req, conn=conn)
    assert dup_exc.value.status == 409
    assert dup_exc.value.code == "secret_share_already_exists"

    # Unauthenticated #k= fragment-link open succeeds and logs fragment_link_recipient + reason.
    opened = await authority.access_share(
        share_id=custom_share_id,
        actor_user_id=None,
        action="revealed",
        reason="link_accessed",
        conn=conn,
    )
    assert opened["view_count"] == 1
    assert opened["audit_entry"]["actor_user_id"] == "fragment_link_recipient"
    assert opened["audit_entry"]["reason"] == "link_accessed"

    # Named-connection shares strictly refuse unauthenticated callers (401) and wrong actors (403).
    named_req = SecretShareCreateRequest(
        secret_id=item_id,
        share_mode="named_connection",
        recipient_user_id="chris",
        recipient_key_id="rk_chris_1",
        recipient_key_fingerprint="f" * 64,
        wrapped_key_b64=base64.b64encode(b"fixture-wrapped-secret-key").decode(),
        ciphertext_b64="ZW5jcnlwdGVkX3NlY3JldF9wYXlsb2Fk",
        iv_b64="MTIzNDU2Nzg5MDEy",
        aad_b64="c2VjX2FhZA==",
        ciphertext_sha256="e" * 64,
    )
    named = await authority.create_share(owner_user_id="manish", payload=named_req, conn=conn)
    assert named["share_id"].startswith("secsh_")

    with pytest.raises(ExchangeError) as unauth_exc:
        await authority.access_share(
            share_id=named["share_id"], actor_user_id=None, action="revealed", conn=conn
        )
    assert unauth_exc.value.status == 401
    assert unauth_exc.value.code == "secret_share_auth_required"

    with pytest.raises(ExchangeError) as wrong_exc:
        await authority.access_share(
            share_id=named["share_id"], actor_user_id="mallory", action="revealed", conn=conn
        )
    assert wrong_exc.value.status == 403
    assert wrong_exc.value.code == "secret_share_recipient_refused"


def _named_login_share(**overrides: Any) -> SecretShareCreateRequest:
    import base64

    fields: dict[str, Any] = {
        "share_id": "secsh_" + "c" * 24,
        "secret_id": "sec_" + "d" * 16,
        "share_mode": "named_connection",
        "recipient_user_id": "chris",
        "recipient_key_id": "rk_chris_1",
        "recipient_key_fingerprint": "f" * 64,
        "wrapped_key_b64": base64.b64encode(b"fixture-wrapped-secret-key").decode(),
        "ciphertext_b64": "ZW5jcnlwdGVkX3NlY3JldF9wYXlsb2Fk",
        "iv_b64": "MTIzNDU2Nzg5MDEy",
        "aad_b64": "c2VjX2FhZA==",
        "ciphertext_sha256": "e" * 64,
        "max_views": 1,
        "expires_in_minutes": 10,
        "label_hint": "netflix.com",
    }
    fields.update(overrides)
    return SecretShareCreateRequest(**fields)


@pytest.mark.asyncio
async def test_login_share_to_a_connection_lasts_minutes_and_opens_once():
    conn = _FakeConn()
    authority = SecretShareAuthority(hmac_key=b"test-secret-audit-hmac-key-2026")
    before = datetime.now(UTC)
    created = await authority.create_share(
        owner_user_id="manish", payload=_named_login_share(), conn=conn
    )
    expires_at = datetime.fromisoformat(created["expires_at"])
    assert timedelta(minutes=9) < expires_at - before <= timedelta(minutes=10, seconds=5)
    assert created["max_views"] == 1

    opened = await authority.access_share(
        share_id=created["share_id"], actor_user_id="chris", action="revealed", conn=conn
    )
    assert opened["wrapped_key_b64"] and opened["ciphertext_b64"]
    with pytest.raises(ExchangeError) as again:
        await authority.access_share(
            share_id=created["share_id"], actor_user_id="chris", action="revealed", conn=conn
        )
    assert again.value.code == "secret_share_view_limit_reached"

    conn.shares[created["share_id"]]["view_count"] = 0
    conn.shares[created["share_id"]]["expires_at"] = datetime.now(UTC) - timedelta(seconds=1)
    with pytest.raises(ExchangeError) as late:
        await authority.access_share(
            share_id=created["share_id"], actor_user_id="chris", action="revealed", conn=conn
        )
    assert late.value.code == "secret_share_expired"


@pytest.mark.asyncio
async def test_login_share_goes_only_to_an_active_connection():
    conn = _FakeConn()
    authority = SecretShareAuthority(hmac_key=b"test-secret-audit-hmac-key-2026")
    with pytest.raises(ExchangeError) as refused:
        await authority.create_share(
            owner_user_id="manish",
            payload=_named_login_share(recipient_user_id="stranger"),
            conn=conn,
        )
    assert refused.value.status == 403
    assert refused.value.code == "secret_share_connection_required"
    assert conn.shares == {}


def test_login_share_timer_bounds():
    from pydantic import ValidationError

    assert _named_login_share(expires_in_minutes=5).expires_in_minutes == 5
    for bad in (0, 4, 525_601):
        with pytest.raises(ValidationError):
            _named_login_share(expires_in_minutes=bad)
    # Older clients that send hours only keep working.
    assert _named_login_share(expires_in_minutes=None).expires_in_hours == 24


@pytest.mark.asyncio
async def test_received_list_shows_only_named_shares_sent_to_me():
    from hushh_mcp.services.information_exchange.read_queries import (
        InformationExchangeReadQueries,
    )

    now = datetime.now(UTC)
    rows: list[dict[str, Any]] = [
        {
            "share_id": "secsh_" + "1" * 24,
            "secret_id": "sec_" + "d" * 16,
            "owner_user_id": "manish",
            "share_mode": "named_connection",
            "recipient_user_id": "chris",
            "status": "active",
            "ciphertext_sha256": "e" * 64,
            "ciphertext_b64": "should-never-leave",
            "wrapped_key_b64": "should-never-leave",
            "label_hint": "netflix.com",
            "view_count": 0,
            "max_views": 1,
            "created_at": now,
            "expires_at": now + timedelta(minutes=10),
        }
    ]
    seen: dict[str, Any] = {}

    class _ReadConn:
        async def fetchval(self, sql: str, *args: Any) -> bool:
            return True

        async def fetch(self, sql: str, *args: Any) -> list[dict[str, Any]]:
            seen["sql"] = " ".join(sql.split())
            seen["args"] = args
            return rows

    reads = InformationExchangeReadQueries()
    result = await reads.list_received_secret_shares(recipient_user_id="chris", conn=_ReadConn())
    assert "WHERE recipient_user_id = $1 AND share_mode = 'named_connection'" in seen["sql"]
    assert seen["args"][0] == "chris"
    [share] = result["shares"]
    assert share["views_left"] == 1 and share["status"] == "active"
    assert "ciphertext_b64" not in share and "wrapped_key_b64" not in share


def test_provider_funding_settlement_wires_information_exchange_escrow_release():
    from pathlib import Path

    source = (
        Path(__file__).resolve().parents[2]
        / "hushh_mcp"
        / "services"
        / "scope_commerce"
        / "provider_funding.py"
    ).read_text(encoding="utf-8")
    assert "EnvelopeEscrowService().release_on_payment_settled" in source


def test_server_readable_background_copy_intake_retired_by_default(monkeypatch):
    from hushh_mcp.services.document_delivery.background_consent import ACTIVITY, request_terms
    from hushh_mcp.services.drive_sharing_contract import DriveSharingError

    monkeypatch.delenv("ALLOW_LEGACY_SERVER_READABLE_COPIES", raising=False)
    assert request_terms(False, False, None) == {}
    with pytest.raises(DriveSharingError) as exc:
        request_terms(True, True, ACTIVITY)
    assert str(exc.value) == "server_readable_copy_retired"
    assert exc.value.diagnostic_reason == "zero_knowledge_information_exchange_required"


def test_tesseract_ocr_and_pytesseract_removed_from_runtime_container():
    from pathlib import Path

    root = Path(__file__).resolve().parents[2]
    dockerfile = (root / "Dockerfile").read_text(encoding="utf-8")
    pyproject = (root / "pyproject.toml").read_text(encoding="utf-8")
    requirements = (root / "requirements.txt").read_text(encoding="utf-8")
    assert "tesseract-ocr" not in dockerfile
    assert "pytesseract" not in pyproject
    assert "pytesseract" not in requirements


def test_read_queries_serialize_migration_470_rows_without_ciphertext():
    from datetime import timedelta

    from hushh_mcp.services.information_exchange.read_queries import (
        _serialize_envelope_summary,
        _serialize_share_summary,
    )

    now = datetime.now(UTC)
    env_summary = _serialize_envelope_summary(
        {
            "envelope_id": "env_0123456789abcdef01234567",
            "request_id": "req_1",
            "owner_user_id": "manish",
            "recipient_user_id": "chris",
            "exchange_kind": "document_copy",
            "scope": "attr.drive.statements.2025",
            "status": "escrowed",
            "amount_cents": 2500,
            "currency": "usd",
            "commitment_digest": "a" * 64,
            "recipient_key_id": "k1",
            "recipient_key_fingerprint": "b" * 64,
            "wrapping_alg": "X25519-AES256-GCM",
            "wrapped_key_b64": "SECRET_WRAP",
            "artifacts_json": [{"ciphertext_b64": "SECRET_BYTES"}],
            "view_only": True,
            "created_at": now,
            "expires_at": now + timedelta(hours=24),
        },
        actor_user_id="chris",
    )
    assert env_summary["actor_role"] == "recipient"
    assert env_summary["amount_cents"] == 2500
    assert "wrapped_key_b64" not in env_summary
    assert "artifacts_json" not in env_summary

    share_summary = _serialize_share_summary(
        {
            "share_id": "shs_" + "a" * 24,
            "secret_id": "sec_" + "a" * 16,
            "owner_user_id": "manish",
            "scope": "attr.secrets.items.sec_" + "a" * 16,
            "share_mode": "fragment_link",
            "status": "active",
            "ciphertext_b64": "SECRET_CIPHERTEXT",
            "ciphertext_sha256": "c" * 64,
            "label_hint": "Schwab login",
            "view_count": 1,
            "max_views": 3,
            "created_at": now,
            "expires_at": now + timedelta(hours=24),
        }
    )
    assert share_summary["status"] == "active"
    assert "ciphertext_b64" not in share_summary
