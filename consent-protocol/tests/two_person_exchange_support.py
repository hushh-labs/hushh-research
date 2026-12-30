"""Two connected people on real PostgreSQL, sharing through the real routes.

The request service, approval, stop, ledger, encrypted export and token checks
are the production code. Only sign-in and the owner's catalogue are supplied by
the test, because neither decides whether an approval is still valid.
"""

from __future__ import annotations

import contextvars
import json
import time
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import asyncpg
import httpx
import psycopg2
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from fastapi import FastAPI
from sqlalchemy import create_engine

from api.middleware import require_firebase_auth, require_vault_owner_token
from api.routes import consent
from api.routes.one import information_requests
from db.db_client import DatabaseClient
from hushh_mcp.consent import paid_admission
from hushh_mcp.consent.export_envelope import (
    ConsentExportAadV2,
    connector_key_fingerprint,
    scope_handle_for_machine_scope,
)
from hushh_mcp.consent.export_projection import decrypt_scoped_export_package
from hushh_mcp.services import information_request_service, scope_commerce_requests
from hushh_mcp.services.consent_db import ConsentDBService
from hushh_mcp.services.information_request_service import InformationRequestService
from tests.helpers.consent_export_crypto import encrypt_export_for_connector, generate_connector_key

ROOT = Path(__file__).resolve().parents[1]
MEMORIES: dict[str, dict[str, Any]] = json.loads(
    (ROOT / "tests/fixtures/two_person_exchange_memories.json").read_text()
)["memories"]
HOUR_MS = 3_600_000
FIRST, SECOND = "exchange-first", "exchange-second"
_acting: contextvars.ContextVar[str] = contextvars.ContextVar("exchange_acting", default=FIRST)

_BASE_DDL = """
CREATE TABLE vault_keys(user_id TEXT PRIMARY KEY);
CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY, public_person_ref UUID UNIQUE,
  public_profile_status TEXT DEFAULT 'active');
CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY, display_name TEXT,
  custom_photo_url TEXT, photo_url TEXT);
CREATE TABLE one_kyc_workflows(id BIGSERIAL PRIMARY KEY, status TEXT);
CREATE TABLE consent_audit(id BIGSERIAL PRIMARY KEY, token_id TEXT NOT NULL,
  user_id TEXT NOT NULL, agent_id TEXT NOT NULL, scope TEXT NOT NULL, action TEXT NOT NULL,
  issued_at BIGINT NOT NULL, expires_at BIGINT, metadata JSONB, request_id TEXT,
  scope_description TEXT, poll_timeout_at BIGINT);
CREATE TABLE account_deletion_tombstones(user_id_hash TEXT PRIMARY KEY, erasure_phase TEXT);
CREATE TABLE developer_apps(app_id TEXT PRIMARY KEY, owner_firebase_uid TEXT, agent_id TEXT,
  status TEXT);
CREATE TABLE feed_events(user_id TEXT, source_domain TEXT, event_type TEXT, metadata JSONB,
  source_row_id TEXT);
CREATE TABLE pkm_index(user_id TEXT, available_domains JSONB);
CREATE TABLE pkm_manifests(user_id TEXT, domain TEXT, manifest_version INTEGER,
  top_level_scope_paths JSONB, externalizable_paths JSONB, summary_projection JSONB);
CREATE TABLE pkm_blobs(user_id TEXT, domain TEXT, content_revision INTEGER,
  manifest_revision INTEGER);
CREATE TABLE pkm_manifest_paths(user_id TEXT, domain TEXT, json_path TEXT, path_type TEXT,
  segment_id TEXT, exposure_eligibility BOOLEAN, consent_label TEXT, scope_handle TEXT,
  sensitivity_label TEXT);
CREATE TABLE pkm_scope_registry(user_id TEXT, domain TEXT, scope_handle TEXT, scope_label TEXT,
  exposure_enabled BOOLEAN, visibility_posture TEXT, default_projection_ready BOOLEAN,
  default_projection_updated_at TIMESTAMPTZ, summary_projection JSONB, manifest_version INTEGER);
CREATE TABLE internal_access_events(LIKE consent_audit INCLUDING ALL);
CREATE FUNCTION update_updated_at_column() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at=now(); RETURN NEW; END $$;
"""
_MIGRATIONS = (
    "009_consent_exports.sql",
    "035_strict_zero_knowledge_consent_exports.sql",
    "088_consent_export_envelope_v2.sql",
    "183_one_information_request_bundles.sql",
    "401_consumer_scope_commerce.sql",
)


@dataclass
class Person:
    user_id: str
    person_ref: str
    memory: dict[str, Any]
    private_key: X25519PrivateKey
    public_key: str
    key_id: str = field(default_factory=lambda: f"key-{uuid.uuid4().hex[:8]}")


class _Catalogue:
    """What each person can be asked for: exactly the facts in their test memory."""

    def __init__(self, people: dict[str, Person]) -> None:
        self._people = people

    def resolve_scope_refs(self, *, viewer_user_id: str, public_person_ref: str, scope_refs):
        owner = next(p for p in self._people.values() if p.person_ref == public_person_ref)
        facts = {fact["ref"]: fact for fact in owner.memory["facts"]}
        if owner.user_id == viewer_user_id or any(ref not in facts for ref in scope_refs):
            raise ValueError("One or more requested fields are unavailable.")
        return {"user_id": owner.user_id}, [
            {"scopeRef": ref, "scope": facts[ref]["scope"], "label": facts[ref]["label"]}
            for ref in scope_refs
        ]


@dataclass
class Exchange:
    """Two people and the steps each takes on their own device."""

    client: httpx.AsyncClient
    pool: asyncpg.Pool
    people: dict[str, Person]

    async def ask(self, asker: str, owner: str, refs: list[str], *, hours: int = 24, key: str = ""):
        _acting.set(asker)
        return await self.client.post(
            "/api/one/information-requests",
            json={
                "person_ref": self.people[owner].person_ref,
                "scope_refs": refs,
                "purpose": "TEST request between two people",
                "duration_seconds": hours * 3600,
                "connector_key_id": self.people[asker].key_id,
                "idempotency_key": key or f"exchange-{uuid.uuid4().hex}",
            },
        )

    async def approval(self, owner: str, request_id: str) -> dict[str, Any]:
        """The encrypted approval the owner's device prepares for one request."""
        _acting.set(owner)
        found = await self.client.get(
            "/api/consent/pending/lookup", params={"userId": owner, "request_id": request_id}
        )
        assert found.status_code == 200, found.text
        pending = found.json()["items"][0]
        metadata = pending["metadata"]
        fact = next(f for f in self.people[owner].memory["facts"] if f["scope"] == pending["scope"])
        hours = int(metadata["expiry_hours"])
        package = encrypt_export_for_connector(
            fact["value"],
            connector_public_key_b64=metadata["connector_public_key"],
            connector_key_id=metadata["connector_key_id"],
            aad=ConsentExportAadV2(
                app_id=metadata["developer_app_id"],
                grant_id=request_id,
                export_id=str(uuid.uuid4()),
                revision=1,
                machine_scope=pending["scope"],
                scope_handle=metadata["scope_handle"],
                recipient_key_fingerprint=connector_key_fingerprint(
                    metadata["connector_public_key"]
                ),
                expires_at_ms=int(time.time() * 1000) + hours * HOUR_MS,
            ),
        )
        return {
            "userId": owner,
            "requestId": request_id,
            "durationHours": hours,
            "sourceContentRevision": 1,
            "sourceManifestRevision": 1,
            **package,
        }

    async def send_approval(self, owner: str, body: dict[str, Any]) -> httpx.Response:
        _acting.set(owner)
        return await self.client.post("/api/consent/pending/approve", json=body)

    async def allow(self, owner: str, request_id: str) -> httpx.Response:
        return await self.send_approval(owner, await self.approval(owner, request_id))

    async def stop(self, owner: str, request_id: str) -> httpx.Response:
        scope = await self.pool.fetchval(
            "SELECT scope FROM one_information_request_items WHERE request_id=$1", request_id
        )
        _acting.set(owner)
        return await self.client.post(
            "/api/consent/revoke", json={"userId": owner, "requestId": request_id, "scope": scope}
        )

    async def decline(self, owner: str, request_id: str) -> httpx.Response:
        _acting.set(owner)
        return await self.client.post(
            "/api/consent/pending/deny", params={"userId": owner, "requestId": request_id}
        )

    async def withdraw(self, asker: str, bundle_id: str) -> httpx.Response:
        _acting.set(asker)
        return await self.client.post(f"/api/one/information-requests/{bundle_id}/cancel")

    async def status(self, asker: str, bundle_id: str) -> str:
        _acting.set(asker)
        found = await self.client.get(f"/api/one/information-requests/{bundle_id}")
        assert found.status_code == 200, found.text
        status = found.json()["items"][0]["status"]
        assert isinstance(status, str)
        return status

    async def open(self, asker: str, bundle_id: str) -> httpx.Response:
        _acting.set(asker)
        return await self.client.get(f"/api/one/information-requests/{bundle_id}/exports")

    async def read(self, asker: str, bundle_id: str) -> list[dict[str, Any]]:
        """Open and decrypt with the asker's own key."""
        opened = await self.open(asker, bundle_id)
        assert opened.status_code == 200, opened.text
        return [
            decrypt_scoped_export_package(
                wrapped_key_bundle=item["encryptedExport"]["wrapped_key_bundle"],
                iv_b64=item["encryptedExport"]["iv"],
                tag_b64=item["encryptedExport"]["tag"],
                ciphertext=item["encryptedExport"]["encrypted_data"],
                connector_private_key=self.people[asker].private_key,
                export_envelope=item["encryptedExport"]["export_envelope"],
            )
            for item in opened.json()["exports"]
        ]

    async def actions(self, request_id: str) -> list[str]:
        return [
            row["action"]
            for row in await self.pool.fetch(
                "SELECT action FROM consent_audit WHERE request_id=$1 ORDER BY id", request_id
            )
        ]


async def open_exchange(
    server: Any, monkeypatch, memories: tuple[str, str]
) -> AsyncIterator[Exchange]:
    """A fresh database holding two people with the named test memories."""
    name = f"exchange_{uuid.uuid4().hex}"
    server.execute(f'CREATE DATABASE "{name}"')
    with server.database(name) as database:
        database.execute(_BASE_DDL)
        for migration in _MIGRATIONS:
            database.execute((ROOT / "db/migrations" / migration).read_text())
        registry = (ROOT / "db/migrations/050_one_kyc_client_connector_registry.sql").read_text()
        database.execute(registry.split("ALTER TABLE one_kyc_workflows")[0] + "COMMIT;")
        people = {}
        for user_id, memory in zip((FIRST, SECOND), memories, strict=True):
            private, public = generate_connector_key()
            person = Person(user_id, str(uuid.uuid4()), MEMORIES[memory], private, public)
            people[user_id] = person
            database.execute("INSERT INTO vault_keys VALUES(%s)", (user_id,))
            database.execute(
                "INSERT INTO actor_profiles VALUES(%s,%s)", (user_id, person.person_ref)
            )
            database.execute(
                "INSERT INTO actor_identity_cache(user_id,display_name) VALUES(%s,'Test person')",
                (user_id,),
            )
            database.execute(
                """INSERT INTO one_kyc_client_connectors
                   (user_id,connector_key_id,connector_public_key,public_key_fingerprint)
                   VALUES(%s,%s,%s,%s)""",
                (user_id, person.key_id, public, connector_key_fingerprint(public)),
            )
    engine = create_engine(
        "postgresql+psycopg2://",
        creator=lambda: psycopg2.connect(
            host=server.dir, port=server.port, user="hushh", dbname=name
        ),
    )
    pool = await asyncpg.create_pool(
        host=server.dir, port=server.port, user="hushh", database=name, min_size=1, max_size=6
    )
    client = DatabaseClient(engine)

    async def get_pool():
        return pool

    async def handle(owner: str, scope: str, *, connection: Any = None) -> str:
        if all(fact["scope"] != scope for fact in people[owner].memory["facts"]):
            raise scope_commerce_requests.CommerceRequestError("scope_unavailable")
        return scope_handle_for_machine_scope(owner, scope)

    async def identifiers(user_id: str) -> list[str]:
        return [user_id]

    async def quiet(*_args: Any, **_kwargs: Any) -> None:
        return None

    monkeypatch.setattr("db.connection.get_pool", get_pool)
    monkeypatch.setattr(
        "hushh_mcp.services.account_deletion_lifecycle_service.get_db_connection", engine.begin
    )
    monkeypatch.setattr(paid_admission, "get_pool", get_pool)
    monkeypatch.setattr(scope_commerce_requests, "get_pool", get_pool)
    monkeypatch.setattr(scope_commerce_requests, "authoritative_scope_handle", handle)
    monkeypatch.setattr(ConsentDBService, "_get_db", lambda _self: client)
    monkeypatch.setattr(information_request_service, "get_db", lambda: client)
    monkeypatch.setattr(consent, "_owned_consent_identifiers", identifiers)
    monkeypatch.setattr(
        "hushh_mcp.services.consent_lifecycle_service.owned_consent_identifiers", identifiers
    )
    monkeypatch.setattr("hushh_mcp.services.product_value_receipts.capture_value_epoch", quiet)
    monkeypatch.setattr("hushh_mcp.services.product_value_receipts.record_owner_decision", quiet)
    monkeypatch.setattr(
        "hushh_mcp.services.consent_audit_chain_service.append_consent_receipt_safe", quiet
    )
    monkeypatch.setattr(consent, "_notify_consent_approval_requester", quiet)
    monkeypatch.setattr(consent, "_consent_exports", {})
    monkeypatch.setattr(
        information_requests,
        "_service",
        lambda: InformationRequestService(profiles=_Catalogue(people)),
    )
    app = FastAPI()
    app.include_router(information_requests.router)
    app.include_router(consent.router)

    async def vault_owner() -> dict[str, str]:
        return {"user_id": _acting.get()}

    async def signed_in() -> str:
        return _acting.get()

    app.dependency_overrides[require_vault_owner_token] = vault_owner
    app.dependency_overrides[require_firebase_auth] = signed_in
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://exchange.local"
        ) as http:
            yield Exchange(http, pool, people)
    finally:
        await pool.close()
        engine.dispose()
        server.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
