"""Shared logins and exchange lists, read with the real queries on real PostgreSQL.

Nothing is injected: every service finds its own connection pool, as the routes do.
"""

from __future__ import annotations

import uuid
from pathlib import Path
from unittest.mock import patch

import asyncpg
import pytest
import pytest_asyncio

from hushh_mcp.services.information_exchange.contracts import (
    INFORMATION_EXCHANGE_FLAG,
    EnvelopeAllowRequest,
    ExchangeError,
    SecretShareCreateRequest,
)
from hushh_mcp.services.information_exchange.envelope_escrow import EnvelopeEscrowService
from hushh_mcp.services.information_exchange.read_queries import InformationExchangeReadQueries
from hushh_mcp.services.information_exchange.secret_share_authority import SecretShareAuthority
from tests.pkm_conformance import postgres_harness
from tests.pkm_conformance.postgres_harness import TempPostgres, find_pg_bin

pytestmark = pytest.mark.skipif(find_pg_bin() is None, reason="local PostgreSQL unavailable")

MIGRATIONS = Path(__file__).resolve().parents[1] / "db" / "migrations"
OWNER, RECIPIENT, STRANGER = "person_a", "person_b", "person_c"
LOGIN, OTHER_LOGIN = "sec_" + "a" * 16, "sec_" + "b" * 16
SEALED = "c2VhbGVkLXRlc3QtdmFsdWU="


@pytest.fixture(scope="module")
def server():
    running = TempPostgres()
    try:
        with patch.object(postgres_harness, "MIGRATIONS", []):
            running.start()
        yield running
    finally:
        running.stop()


@pytest_asyncio.fixture
async def pool(server, monkeypatch):
    name = f"exchange_reads_{uuid.uuid4().hex}"
    server.execute(f'CREATE DATABASE "{name}"')
    with server.database(name) as database:
        database.execute("CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY)")
        for migration in (
            "078_trusted_connections.sql",
            "086_connections.sql",
            "264_direct_messages.sql",
            "470_information_exchange_and_secret_shares.sql",
        ):
            database.execute((MIGRATIONS / migration).read_text())
        for person in (OWNER, RECIPIENT, STRANGER):
            database.execute("INSERT INTO actor_profiles VALUES(%s)", (person,))
        database.execute(
            "INSERT INTO connections(user_a_id, user_b_id) VALUES(%s, %s)", (OWNER, RECIPIENT)
        )
    opened = await asyncpg.create_pool(
        host=server.dir, port=server.port, user="hushh", database=name, min_size=1, max_size=2
    )

    async def get_pool():
        return opened

    monkeypatch.setattr("db.connection.get_pool", get_pool)
    monkeypatch.setenv("SECRETS_SHARE_AUDIT_HMAC_KEY", "test-only-audit-key")
    monkeypatch.delenv(INFORMATION_EXCHANGE_FLAG, raising=False)
    try:
        yield opened
    finally:
        await opened.close()


def _login_share(recipient: str = RECIPIENT, secret_id: str = LOGIN) -> SecretShareCreateRequest:
    return SecretShareCreateRequest(
        secret_id=secret_id,
        share_mode="named_connection",
        recipient_user_id=recipient,
        recipient_key_id="key_recipient",
        recipient_key_fingerprint="f" * 64,
        wrapped_key_b64=SEALED,
        ciphertext_b64=SEALED,
        iv_b64="MTIzNDU2Nzg5MDEy",
        aad_b64="c2VjX2FhZA==",
        ciphertext_sha256="d" * 64,
        expires_in_minutes=30,
        label_hint="Example login",
    )


async def test_a_login_sent_to_a_connection_reaches_only_that_person(pool):
    # Guards: both people can list a shared login, nobody else can, and no sealed value leaks.
    reads, shares = InformationExchangeReadQueries(), SecretShareAuthority()
    sent = await shares.create_share(owner_user_id=OWNER, payload=_login_share())
    await shares.create_share(
        owner_user_id=OWNER,
        payload=SecretShareCreateRequest(
            secret_id=OTHER_LOGIN,
            share_mode="fragment_link",
            ciphertext_b64=SEALED,
            iv_b64="MTIzNDU2Nzg5MDEy",
            aad_b64="c2VjX2FhZA==",
            ciphertext_sha256="d" * 64,
        ),
    )
    received = await reads.list_received_secret_shares(recipient_user_id=RECIPIENT)
    assert [row["share_id"] for row in received["shares"]] == [sent["share_id"]]
    assert received["shares"][0]["status"] == "active"
    assert SEALED not in str(received)
    owned = await reads.list_owner_secret_shares(owner_user_id=OWNER)
    assert owned["count"] == 2
    only = await reads.list_owner_secret_shares(owner_user_id=OWNER, secret_id=LOGIN)
    assert [row["share_id"] for row in only["shares"]] == [sent["share_id"]]
    for listed in (
        await reads.list_received_secret_shares(recipient_user_id=STRANGER),
        await reads.list_received_secret_shares(recipient_user_id=OWNER),
        await reads.list_owner_secret_shares(owner_user_id=RECIPIENT),
    ):
        assert listed == {"shares": [], "count": 0}

    opened = await shares.access_share(share_id=sent["share_id"], actor_user_id=RECIPIENT)
    assert opened["ciphertext_b64"] == SEALED
    await shares.revoke_share(share_id=sent["share_id"], owner_user_id=OWNER)
    ended = await reads.list_received_secret_shares(recipient_user_id=RECIPIENT)
    assert ended["shares"][0]["status"] != "active"
    with pytest.raises(ExchangeError):
        await shares.access_share(share_id=sent["share_id"], actor_user_id=RECIPIENT)


async def test_a_login_cannot_go_to_someone_who_is_not_a_connection_or_is_blocked(pool):
    # Guards: a login only ever goes to an accepted connection with no block either way.
    shares = SecretShareAuthority()
    with pytest.raises(ExchangeError) as refused:
        await shares.create_share(owner_user_id=OWNER, payload=_login_share(STRANGER))
    assert refused.value.status == 403
    await pool.execute(
        "INSERT INTO direct_message_blocks(blocker_user_id, blocked_user_id) VALUES($1, $2)",
        RECIPIENT,
        OWNER,
    )
    with pytest.raises(ExchangeError) as blocked:
        await shares.create_share(owner_user_id=OWNER, payload=_login_share())
    assert blocked.value.status == 403
    assert await pool.fetchval("SELECT count(*) FROM information_exchange_secret_shares") == 0


async def test_share_history_is_the_owners_and_shows_when_it_was_changed(pool):
    # Guards: the audit trail read back from the database verifies, and an edited row does not.
    reads, shares = InformationExchangeReadQueries(), SecretShareAuthority()
    sent = await shares.create_share(owner_user_id=OWNER, payload=_login_share())
    share_id = sent["share_id"]
    await shares.access_share(share_id=share_id, actor_user_id=RECIPIENT)
    history = await reads.get_secret_share_audit(share_id=share_id, owner_user_id=OWNER)
    assert history["valid"] is True
    assert [event["action"] for event in history["events"]] == ["created", "revealed"]
    with pytest.raises(ExchangeError) as refused:
        await reads.get_secret_share_audit(share_id=share_id, owner_user_id=RECIPIENT)
    assert refused.value.status == 403
    await pool.execute(
        "UPDATE information_exchange_secret_share_audit SET actor_user_id=$1 WHERE seq=2", STRANGER
    )
    changed = await reads.get_secret_share_audit(share_id=share_id, owner_user_id=OWNER)
    assert changed["valid"] is False
    assert changed["broken_at_seq"] == 2


async def test_exchange_list_shows_each_person_their_own_side(pool):
    # Guards: an exchange is listed for its two people, by role, and for nobody else.
    reads = InformationExchangeReadQueries()
    allowed = await EnvelopeEscrowService().allow_and_seal(
        owner_user_id=OWNER,
        payload=EnvelopeAllowRequest(
            request_id="request_1",
            recipient_user_id=RECIPIENT,
            exchange_kind="personal_details",
            scope="attr.identity.name",
            recipient_key_id="key_recipient",
            recipient_key_fingerprint="f" * 64,
            wrapped_key_b64=SEALED,
            artifacts=[
                {
                    "artifact_id": "artifact_1",
                    "name": "Details",
                    "mime_type": "application/json",
                    "ciphertext_b64": SEALED,
                    "iv_b64": "MTIzNDU2Nzg5MDEy",
                    "ciphertext_sha256": "d" * 64,
                    "source_sha256": "e" * 64,
                    "plaintext_bytes": 16,
                }
            ],
        ),
    )
    for person, role, expected in (
        (OWNER, "owner", 1),
        (OWNER, "recipient", 0),
        (RECIPIENT, "recipient", 1),
        (RECIPIENT, "owner", 0),
        (RECIPIENT, "all", 1),
        (STRANGER, "all", 0),
    ):
        listed = await reads.list_envelopes(actor_user_id=person, role=role)
        assert listed["count"] == expected, (person, role)
        assert SEALED not in str(listed)
        if expected:
            assert listed["envelopes"][0]["envelope_id"] == allowed["envelope_id"]


async def test_public_identity_columns_have_an_erasure_path(pool):
    from tests.services.test_account_erasure_coverage import (
        ForeignKey,
        Schema,
        Table,
        assert_identity_lifecycle_paths,
        erasure_delete_targets,
    )

    schema = Schema()
    rows = await pool.fetch("""
        SELECT t.relname, a.attname, fk.conname, p.relname AS parent, fk.confdeltype::text AS action
        FROM pg_class t JOIN pg_attribute a ON a.attrelid = t.oid
        LEFT JOIN pg_constraint fk ON fk.conrelid = t.oid AND fk.contype = 'f'
          AND fk.convalidated AND a.attnum = ANY(fk.conkey)
        LEFT JOIN pg_class p ON p.oid = fk.confrelid AND p.relnamespace = t.relnamespace
        WHERE t.relnamespace = 'public'::regnamespace AND t.relkind IN ('r','p')
          AND a.attnum > 0 AND NOT a.attisdropped
    """)
    actions = {"c": "CASCADE", "n": "SET NULL", "r": "RESTRICT", "a": "NO ACTION"}
    for row in rows:
        table = schema.tables.setdefault(row["relname"], Table())
        table.columns.add(row["attname"])
        if row["parent"] and row["action"] in actions:
            table.foreign_keys[f"{row['conname']}.{row['attname']}"] = ForeignKey(
                (row["attname"],), row["parent"], actions[row["action"]]
            )

    audit = schema.tables["information_exchange_secret_share_audit"]
    assert (
        ForeignKey(("share_id",), "information_exchange_secret_shares", "CASCADE")
        in audit.foreign_keys.values()
    )
    assert_identity_lifecycle_paths(schema, erasure_delete_targets())
