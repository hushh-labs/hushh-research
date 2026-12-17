# ruff: noqa: F811 -- imported PostgreSQL fixture is a pytest test parameter

import base64
import hashlib
import time
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import create_engine, text

from hushh_mcp.consent.export_envelope import (
    connector_key_fingerprint,
    scope_handle_for_machine_scope,
)
from hushh_mcp.services import information_request_service as information_request_module
from hushh_mcp.services.consent_center_service import ConsentCenterService
from hushh_mcp.services.consent_db import ConsentDBService
from hushh_mcp.services.information_request_service import (
    InformationRequestError,
    InformationRequestService,
)
from tests.services.test_external_connector_lifecycle_postgres import (
    connector_postgres_url,  # noqa: F401
)


@pytest.mark.asyncio
async def test_submission_receipt_requires_owner_bound_creation_key(monkeypatch):
    service = InformationRequestService()
    key = "synthetic-idempotency-key"
    owner = "owner-a"
    digest = hashlib.sha256(f"{owner}|{key}".encode()).hexdigest()
    bundle_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"hussh:information-request:{digest}"))
    read = AsyncMock(return_value={"bundleId": bundle_id})
    stored = AsyncMock(return_value=({"idempotency_hash": digest}, []))
    monkeypatch.setattr(service, "get", read)
    monkeypatch.setattr(service, "_bundle", stored)
    assert await service.verify_submission_receipt(
        requester_user_id=owner, bundle_id=bundle_id, idempotency_key=key
    ) == {"bundleId": bundle_id}
    read.assert_awaited_once_with(requester_user_id=owner, bundle_id=bundle_id)
    with pytest.raises(InformationRequestError):
        await service.verify_submission_receipt(
            requester_user_id="owner-b", bundle_id=bundle_id, idempotency_key=key
        )
    assert read.await_count == 1
    assert stored.await_count == 2


class _Profiles:
    registry_handle = None

    def resolve_scope_refs(self, **_kwargs):
        return {"user_id": "subject"}, [
            {
                "scopeRef": "psr_opaque",
                "scope": "attr.identity.legal_name",
                "label": "Legal name",
                "description": "Name used on official records",
                "sensitivity": "sensitive",
                "registry_handle": self.registry_handle,
            }
        ]


class _Consent:
    """``events`` is the current state per request id; ``ledger`` is every row.

    Mirrors the real ledger's contract that EXPORT_READ is an audit trail, not
    a state transition: it lands in the ledger but never replaces the state.
    """

    def __init__(self) -> None:
        self.events: dict[str, dict[str, Any]] = {}
        self.ledger: list[dict[str, Any]] = []
        self.exports: dict[str, dict[str, Any]] = {}
        self.notifications: list[dict[str, Any]] = []

    async def get_request_status(self, _user_id: str, request_id: str):
        return self.events.get(request_id)

    async def get_consent_export(self, token_id: str):
        return self.exports.get(token_id)

    async def list_internal_request_events(self, request_ids, *, actions=None, user_id=None):
        return [
            row
            for row in self.notifications
            if row["request_id"] in request_ids
            and (not actions or row["action"] in actions)
            and (user_id is None or row.get("user_id") == user_id)
        ]

    async def record_export_read_once(self, **event):
        now = int(time.time() * 1000)
        if any(
            row["action"] == "EXPORT_READ"
            and row["user_id"] == event["user_id"]
            and row["request_id"] == event["request_id"]
            and now - row["issued_at"] < 3_600_000
            for row in self.ledger
        ):
            return None
        return await self.insert_event(action="EXPORT_READ", **event)

    async def insert_event(self, **event):
        row = {**event, "issued_at": int(time.time() * 1000)}
        self.ledger.append(row)
        if event["action"] != "EXPORT_READ":
            self.events[event["request_id"]] = row
        return len(self.ledger)


class _Service(InformationRequestService):
    def __init__(self) -> None:
        self.consent = _Consent()
        self.connector_public_key = base64.b64encode(bytes(range(32))).decode("ascii")
        super().__init__(profiles=_Profiles(), consent_db=self.consent)
        self.bundle: dict[str, Any] | None = None
        self.items: list[dict[str, Any]] = []

    async def _create_unpriced(self, **selection):
        # This fixture supplies an in-memory persistence port. Real transaction
        # and competing-operation behavior is covered by the PostgreSQL suite.
        return await self._create(**selection)

    async def _viewer(self, _user_id: str):
        return {
            "public_person_ref": "22222222-2222-4222-8222-222222222222",
            "display_name": "Viewer",
            "photo_url": "https://example.test/viewer.png",
        }

    async def _connector(self, _user_id: str, connector_key_id: str):
        return {
            "connector_key_id": connector_key_id,
            "connector_public_key": self.connector_public_key,
            "connector_wrapping_alg": "x25519-aes-gcm",
            "public_key_fingerprint": "fingerprint",
        }

    async def _rows(self, sql: str, params: dict[str, Any]):
        if "AS creation_complete" in sql:
            return [
                {
                    "creation_complete": bool(
                        self.bundle
                        and (
                            self.bundle.get("cancelled_at") is not None
                            or (
                                len(self.items) == params["expected"]
                                and all(
                                    item["request_id"] in self.consent.events for item in self.items
                                )
                            )
                        )
                    )
                }
            ]
        if (
            "SELECT bundle_id, request_fingerprint, subject_user_id FROM one_information_request_bundles"
            in sql
        ):
            return (
                [
                    {
                        "bundle_id": self.bundle["bundle_id"],
                        "request_fingerprint": self.bundle["request_fingerprint"],
                        "subject_user_id": self.bundle["subject_user_id"],
                    }
                ]
                if self.bundle and self.bundle.get("idempotency_hash") == params["idem"]
                else []
            )
        if "SELECT bundle.bundle_id FROM one_information_request_bundles" in sql:
            if (
                not self.bundle
                or self.bundle.get("cancelled_at") is not None
                or self.bundle["request_fingerprint"] != params["fingerprint"]
            ):
                return []
            now = int(time.time() * 1000)
            pending = any(
                event.get("action") == "REQUESTED"
                and (event.get("poll_timeout_at") or event.get("expires_at") or now + 1) > now
                for event in self.consent.events.values()
            )
            return [{"bundle_id": self.bundle["bundle_id"]}] if pending else []
        if "INSERT INTO one_information_request_bundles" in sql:
            self.bundle = {
                "bundle_id": params["bundle"],
                "requester_user_id": params["requester"],
                "subject_user_id": params["subject"],
                "requester_principal": params["principal"],
                "request_fingerprint": params["fingerprint"],
                "idempotency_hash": params["idem"],
                "purpose": params["purpose"],
                "duration_seconds": params["duration"],
                "connector_key_id": params["key_id"],
                "public_person_ref": "11111111-1111-4111-8111-111111111111",
                "cancelled_at": None,
            }
            return [{"bundle_id": params["bundle"]}]
        if "INSERT INTO one_information_request_items" in sql:
            if not any(item["request_id"] == params["request"] for item in self.items):
                self.items.append(
                    {
                        "request_id": params["request"],
                        "scope_ref": params["scope_ref"],
                        "scope": params["scope"],
                        "label": params["label"],
                        "sensitivity": params["sensitivity"],
                    }
                )
            return [{"request_id": params["request"]}]
        if "FROM consent_audit" in sql and "request_id = ANY(:request_ids)" in sql:
            return [
                row
                for row in self.consent.ledger
                if row.get("request_id") in params["request_ids"]
                and row.get("user_id") == params["subject"]
                and row["action"] != "EXPORT_READ"
            ]
        return []

    async def _bundle(self, requester_user_id: str, _bundle_id: str):
        assert self.bundle and self.bundle["requester_user_id"] == requester_user_id
        return self.bundle, self.items


_CREATE = dict(
    requester_user_id="viewer",
    person_ref="11111111-1111-4111-8111-111111111111",
    scope_refs=["psr_opaque"],
    purpose="Complete an employment verification workflow",
    duration_seconds=604800,
    connector_key_id="client-key",
    idempotency_key="stable-idempotency-key",
)


async def test_new_operation_cannot_duplicate_a_pending_information_request():
    service = _Service()
    original = await service.create(**_CREATE, prevent_pending_duplicate=True)
    with pytest.raises(InformationRequestError, match="already waiting") as duplicate:
        await service.create(
            **{**_CREATE, "idempotency_key": "different-new-operation-key"},
            prevent_pending_duplicate=True,
        )
    assert duplicate.value.status_code == 409
    assert duplicate.value.code == "INFORMATION_REQUEST_ALREADY_PENDING"
    assert (await service.create(**_CREATE, prevent_pending_duplicate=True))[
        "bundleId"
    ] == original["bundleId"]
    assert len([event for event in service.consent.ledger if event["action"] == "REQUESTED"]) == 1


async def test_accepted_operation_replays_before_changed_catalog_key_or_tariff(monkeypatch):
    service = _Service()
    original = await service.create(**_CREATE, prevent_pending_duplicate=True)
    unavailable = AsyncMock(side_effect=InformationRequestError("Current setup changed"))
    monkeypatch.setattr(service, "_connector", unavailable)
    monkeypatch.setattr(service, "_require_free_without_price_review", unavailable)
    assert (await service.create(**_CREATE, prevent_pending_duplicate=True))[
        "bundleId"
    ] == original["bundleId"]
    unavailable.assert_not_awaited()


async def test_existing_information_retry_with_duplicate_guard_also_mirrors(monkeypatch):
    from hushh_mcp.services import people_card_mirror

    service = _Service()
    original = await service.create(**_CREATE, prevent_pending_duplicate=True)
    connection = object()
    service._connection = connection
    mirror = AsyncMock()
    monkeypatch.setattr(people_card_mirror, "mirror_people_card_async", mirror)
    replay = await service.create(**_CREATE, prevent_pending_duplicate=True, mirror_to_people=True)
    assert replay["bundleId"] == original["bundleId"]
    mirror.assert_awaited_once_with(
        connection,
        sender=_CREATE["requester_user_id"],
        recipient=service.bundle["subject_user_id"],
        kind="info-request",
        resource_id=original["bundleId"],
    )
    assert len([event for event in service.consent.ledger if event["action"] == "REQUESTED"]) == 1


async def test_incomplete_messages_replay_still_requires_current_free_terms(monkeypatch):
    service = _Service()
    await service.create(**_CREATE)
    service.consent.events.clear()
    before = len(service.consent.ledger)
    price_check = AsyncMock(
        side_effect=InformationRequestError("Review the current price", status_code=409)
    )
    monkeypatch.setattr(service, "_require_free_without_price_review", price_check)
    with pytest.raises(InformationRequestError, match="current price"):
        await service.create(**_CREATE, prevent_pending_duplicate=True)
    price_check.assert_awaited_once()
    assert len(service.consent.ledger) == before


@pytest.mark.parametrize("enabled", [False, True])
async def test_messages_duplicate_option_is_strict_and_legacy_route_stays_default_off(
    monkeypatch, enabled
):
    from api.routes.one import information_requests as routes

    service = SimpleNamespace(create=AsyncMock(return_value={"bundleId": "synthetic"}))
    monkeypatch.setattr(routes, "_service", lambda: service)
    body = {k: v for k, v in _CREATE.items() if k != "requester_user_id"}
    if enabled:
        body["prevent_pending_duplicate"] = True
    await routes.create_information_request(
        routes.CreateInformationRequest(**body), {"user_id": "authenticated-actor"}
    )
    assert service.create.call_args.kwargs["requester_user_id"] == "authenticated-actor"
    assert service.create.call_args.kwargs.get("prevent_pending_duplicate", False) is enabled


@pytest.mark.parametrize("value", [None, 0, 1, "true", "false", {}])
def test_messages_duplicate_option_rejects_non_boolean_request_values(value):
    from pydantic import ValidationError

    from api.routes.one.information_requests import CreateInformationRequest

    with pytest.raises(ValidationError):
        CreateInformationRequest(
            **{k: v for k, v in _CREATE.items() if k != "requester_user_id"},
            prevent_pending_duplicate=value,
        )


_CURRENT_STRICT_EXPORT = {
    "is_strict_zero_knowledge": True,
    "refresh_status": "current",
    "envelope_version": 2,
    "encrypted_data": "ciphertext",
    "iv": "iv",
    "tag": "tag",
    "wrapped_key_bundle": {"alg": "x25519-aes-gcm", "connector_key_id": "client-key"},
    "scope": "attr.identity.legal_name",
    "export_revision": 3,
    "export_generated_at": "2026-09-14T00:00:00Z",
    "export_id": "exp_1",
    "envelope_aad": "aad",
    "envelope_aad_sha256": "aad-sha",
    "ciphertext_sha256": "ct-sha",
    "ciphertext_bytes": 10,
    "payload_algorithm": "AES-256-GCM",
}


# What create() stamps on the REQUESTED row for the viewer fixture, and what
# every follow-on row written by the requester's actions must carry.
_REQUESTER_IDENTITY = {
    "requester_actor_type": "person",
    "requester_label": "Viewer",
    "requester_entity_id": "22222222-2222-4222-8222-222222222222",
    "requester_image_url": "https://example.test/viewer.png",
    "developer_app_id": "agent_one",
}


async def test_legacy_partial_retry_keeps_original_item_scope_order(monkeypatch):
    service = _Service()
    scopes = [
        dict(scopeRef=ref, scope=scope, label=ref, sensitivity="standard")
        for ref, scope in [
            ("z-field", "attr.identity.legal_name"),
            ("a-field", "attr.identity.age"),
        ]
    ]
    monkeypatch.setattr(
        service._profiles, "resolve_scope_refs", lambda **kwargs: ({"user_id": "subject"}, scopes)
    )
    selection = {**_CREATE, "scope_refs": ["z-field", "a-field"]}
    await service.create(**selection)
    missing = service.items[0]["request_id"]
    service.consent.events.pop(missing)
    await service.create(**selection)
    assert all(
        service.consent.events[item["request_id"]]["scope"] == item["scope"]
        for item in service.items
    )


@pytest.mark.asyncio
async def test_main_create_borrows_one_transaction_and_propagates_card_failure(monkeypatch):
    from contextlib import asynccontextmanager

    import db.connection

    original = InformationRequestService
    marker = object()
    state = {"active": False, "rolled_back": False}

    @asynccontextmanager
    async def transaction():
        state["active"] = True
        try:
            yield
        except RuntimeError:
            state["rolled_back"] = True
            raise
        finally:
            state["active"] = False

    connection = SimpleNamespace(transaction=transaction)

    @asynccontextmanager
    async def acquire():
        yield connection

    async def create_in_transaction(**kwargs):
        assert state["active"]
        assert kwargs["mirror_to_people"] is True
        raise RuntimeError("synthetic mirror failure")

    def scoped(**kwargs):
        assert kwargs["connection"] is connection
        assert kwargs["profiles"] is marker
        return SimpleNamespace(_create=create_in_transaction)

    monkeypatch.setattr(
        db.connection, "get_pool", AsyncMock(return_value=SimpleNamespace(acquire=acquire))
    )
    monkeypatch.setattr(information_request_module, "InformationRequestService", scoped)
    service = original(profiles=marker, consent_db=marker)
    with pytest.raises(RuntimeError, match="synthetic mirror failure"):
        await service.create(
            requester_user_id="requester",
            person_ref="person",
            scope_refs=["scope"],
            purpose="Synthetic request",
            duration_seconds=3600,
            connector_key_id="key",
            idempotency_key="synthetic-idempotency-key",
            mirror_to_people=True,
        )
    assert state == {"active": False, "rolled_back": True}


@pytest.mark.asyncio
async def test_paid_create_keeps_mirror_and_duplicate_guards_together(monkeypatch):
    from hushh_mcp.services import information_request_prices

    create = AsyncMock(return_value={"bundleId": "synthetic"})
    monkeypatch.setattr(information_request_prices, "create_reviewed_request", create)
    service = InformationRequestService(profiles=object(), consent_db=object())
    await service.create(
        requester_user_id="requester",
        person_ref="person",
        scope_refs=["scope"],
        purpose="Synthetic request",
        duration_seconds=3600,
        connector_key_id="key",
        idempotency_key="synthetic-idempotency-key",
        price_binding="price",
        mirror_to_people=True,
        prevent_pending_duplicate=True,
    )
    assert create.await_args.kwargs["mirror_to_people"] is True
    assert create.await_args.kwargs["prevent_pending_duplicate"] is True


async def _granted_service() -> tuple[_Service, str, str]:
    """A created bundle whose single item the owner has approved."""
    service = _Service()
    created = await service.create(**_CREATE)
    request_id = created["items"][0]["requestId"]
    service.consent.events[request_id] = {
        **service.consent.events[request_id],
        "action": "CONSENT_GRANTED",
        "token_id": "tok_granted",
        # Approval replaces the request deadline with the grant's access expiry.
        "expires_at": 1_900_000_000_000,
        "poll_timeout_at": None,
    }
    # The ledger holds every row, as the real one does: the requester's poll
    # reads each item's state from its latest transition there.
    service.consent.ledger.append(service.consent.events[request_id])
    metadata = service.consent.events[request_id]["metadata"]
    service.consent.exports["tok_granted"] = {
        **_CURRENT_STRICT_EXPORT,
        "consent_token": "tok_granted",
        "user_id": "subject",
        "grant_id": request_id,
        "app_id": "agent_one",
        "scope_handle": metadata["scope_handle"],
        "connector_key_id": "client-key",
        "recipient_key_fingerprint": metadata["recipient_key_fingerprint"],
        "envelope_aad": {
            "version": 2,
            "app_id": "agent_one",
            "grant_id": request_id,
            "export_id": "exp_1",
            "revision": 3,
            "machine_scope": service.items[0]["scope"],
            "scope_handle": metadata["scope_handle"],
            "recipient_key_fingerprint": metadata["recipient_key_fingerprint"],
            "expires_at_ms": 1_900_000_000_000,
            "payload_algorithm": "AES-256-GCM",
        },
    }
    return service, created["bundleId"], request_id


@pytest.mark.asyncio
@pytest.mark.parametrize("registry_handle", [None, "s_registry_owned_legal_name"])
async def test_create_uses_person_specific_principal_and_is_idempotent(registry_handle) -> None:
    service = _Service()
    service._profiles.registry_handle = registry_handle
    create = dict(
        requester_user_id="viewer",
        person_ref="11111111-1111-4111-8111-111111111111",
        scope_refs=["psr_opaque"],
        purpose="Complete an employment verification workflow",
        duration_seconds=604800,
        connector_key_id="client-key",
        idempotency_key="stable-idempotency-key",
    )
    first = await service.create(**create)
    second = await service.create(**create)
    assert first["bundleId"] == second["bundleId"]
    assert len(service.consent.events) == 1
    event = next(iter(service.consent.events.values()))
    assert event["agent_id"] == "one_person:22222222-2222-4222-8222-222222222222"
    assert event["scope"] == "attr.identity.legal_name"
    metadata = event["metadata"]
    assert metadata["requester_actor_type"] == "person"
    assert metadata["requester_image_url"] == "https://example.test/viewer.png"
    assert metadata["developer_app_id"] == "agent_one"
    assert metadata["scope_handle"] == (
        registry_handle or scope_handle_for_machine_scope("subject", "attr.identity.legal_name")
    )
    assert metadata["expiry_hours"] == 168
    assert metadata["scope_contract_version"] == 2
    assert metadata["recipient_key_fingerprint"] == connector_key_fingerprint(
        service.connector_public_key
    )
    assert metadata["connector_public_key_fingerprint"] == "fingerprint"
    assert metadata["request_url"].endswith(
        f"requestId={event['request_id']}&bundleId={first['bundleId']}"
    )


@pytest.mark.asyncio
async def test_retry_repairs_missing_consent_event_after_item_insert() -> None:
    service = _Service()
    create = dict(
        requester_user_id="viewer",
        person_ref="11111111-1111-4111-8111-111111111111",
        scope_refs=["psr_opaque"],
        purpose="Complete an employment verification workflow",
        duration_seconds=604800,
        connector_key_id="client-key",
        idempotency_key="stable-idempotency-key",
    )
    await service.create(**create)
    service.consent.events.clear()
    await service.create(**create)
    assert len(service.consent.events) == 1


@pytest.mark.asyncio
async def test_cancel_repairs_scope_when_consent_event_is_missing() -> None:
    service = _Service()
    create = dict(
        requester_user_id="viewer",
        person_ref="11111111-1111-4111-8111-111111111111",
        scope_refs=["psr_opaque"],
        purpose="Complete an employment verification workflow",
        duration_seconds=604800,
        connector_key_id="client-key",
        idempotency_key="stable-idempotency-key",
    )
    created = await service.create(**create)
    request_id = created["items"][0]["requestId"]
    service.consent.events.clear()
    await service.cancel(requester_user_id="viewer", bundle_id=created["bundleId"])
    assert service.consent.events[request_id]["scope"] == "attr.identity.legal_name"
    assert service.consent.events[request_id]["action"] == "CANCELLED"


@pytest.mark.asyncio
async def test_cancel_writes_cancelled_and_requester_reads_cancelled() -> None:
    service = _Service()
    created = await service.create(**_CREATE)
    request_id = created["items"][0]["requestId"]
    cancelled = await service.cancel(requester_user_id="viewer", bundle_id=created["bundleId"])
    event = service.consent.events[request_id]
    assert event["action"] == "CANCELLED"
    assert event["metadata"] == {
        **_REQUESTER_IDENTITY,
        "cancelled_by_requester": True,
        "bundle_id": created["bundleId"],
    }
    assert cancelled["items"][0]["status"] == "cancelled"
    refreshed = await service.get(requester_user_id="viewer", bundle_id=created["bundleId"])
    assert refreshed["items"][0]["status"] == "cancelled"
    assert refreshed["progress"]["cancelled_at"] is not None
    assert refreshed["progress"]["decided_at"] is None


@pytest.mark.asyncio
async def test_cancel_does_not_claim_success_after_approval_or_request_expiry() -> None:
    service, bundle_id, request_id = await _granted_service()
    before = list(service.consent.ledger)
    with pytest.raises(InformationRequestError) as approved:
        await service.cancel(requester_user_id="viewer", bundle_id=bundle_id)
    assert approved.value.status_code == 409
    assert service.consent.ledger == before
    assert service.consent.events[request_id]["action"] == "CONSENT_GRANTED"

    pending = _Service()
    created = await pending.create(**_CREATE)
    expired_id = created["items"][0]["requestId"]
    pending.consent.events[expired_id]["poll_timeout_at"] = int(time.time() * 1000) - 1
    with pytest.raises(InformationRequestError) as expired:
        await pending.cancel(requester_user_id="viewer", bundle_id=created["bundleId"])
    assert expired.value.status_code == 409
    assert pending.consent.events[expired_id]["action"] == "REQUESTED"


@pytest.mark.asyncio
async def test_outgoing_page_filters_latest_consent_state_before_limit(
    connector_postgres_url, monkeypatch
) -> None:
    """Older pending asks survive a page full of resolved requests."""
    schema = f"information_request_test_{uuid.uuid4().hex}"
    admin = create_engine(connector_postgres_url)
    with admin.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
    engine = create_engine(
        connector_postgres_url,
        connect_args={"options": f"-csearch_path={schema},public"},
    )
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql(
                "CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY, public_person_ref TEXT)"
            )
            connection.exec_driver_sql(
                "CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY, display_name TEXT)"
            )
            connection.exec_driver_sql(
                "CREATE TABLE one_information_request_bundles("
                "bundle_id UUID PRIMARY KEY, requester_user_id TEXT, subject_user_id TEXT, "
                "purpose TEXT, created_at TIMESTAMPTZ, cancelled_at TIMESTAMPTZ)"
            )
            connection.exec_driver_sql(
                "CREATE TABLE one_information_request_items(bundle_id UUID, request_id TEXT)"
            )
            connection.exec_driver_sql(
                "CREATE TABLE consent_audit("
                "id BIGSERIAL PRIMARY KEY, user_id TEXT, request_id TEXT, action TEXT, "
                "issued_at BIGINT, poll_timeout_at BIGINT, expires_at BIGINT)"
            )
            connection.execute(text("INSERT INTO actor_profiles VALUES ('manish','manish-ref')"))
            connection.execute(
                text("INSERT INTO actor_identity_cache VALUES ('manish','Manish Sainani')")
            )
            now_ms = int(time.time() * 1000)
            base = datetime(2026, 9, 1, tzinfo=UTC)

            def add_bundle(purpose, minute, fields, *, requester="chris"):
                bundle_id = uuid.uuid4()
                connection.execute(
                    text("""INSERT INTO one_information_request_bundles
                        (bundle_id,requester_user_id,subject_user_id,purpose,created_at)
                        VALUES (:bundle,:requester,'manish',:purpose,:created)"""),
                    {
                        "bundle": bundle_id,
                        "requester": requester,
                        "purpose": purpose,
                        "created": base + timedelta(minutes=minute),
                    },
                )
                for index, events in enumerate(fields):
                    request_id = f"{purpose}_{index}"
                    connection.execute(
                        text("INSERT INTO one_information_request_items VALUES (:bundle,:request)"),
                        {"bundle": bundle_id, "request": request_id},
                    )
                    for action, deadline in events:
                        connection.execute(
                            text("""INSERT INTO consent_audit
                                (user_id,request_id,action,issued_at,poll_timeout_at,expires_at)
                                VALUES ('manish',:request,:action,:issued,:deadline,:deadline)"""),
                            {
                                "request": request_id,
                                "action": action,
                                "issued": minute * 10,
                                "deadline": deadline,
                            },
                        )

            future = now_ms + 60_000
            add_bundle("pending", 0, [[("REQUESTED", future), ("EXPORT_READ", None)]])
            for index in range(12):
                # A same-millisecond decision must win by audit id.
                add_bundle(
                    f"resolved_{index}",
                    index + 1,
                    [[("REQUESTED", future), ("CONSENT_GRANTED", future)]],
                )
            add_bundle("expired", 20, [[("REQUESTED", now_ms)]])
            add_bundle("someone_else", 21, [[("REQUESTED", future)]], requester="grace")
            add_bundle(
                "mixed",
                22,
                [
                    [("REQUESTED", future), ("CONSENT_DENIED", None)],
                    [("REQUESTED", future)],
                ],
            )

        class _Db:
            def execute_raw(self, query, params):
                with engine.connect() as connection:
                    rows = connection.execute(text(query), params).mappings().all()
                return SimpleNamespace(data=[dict(row) for row in rows])

        monkeypatch.setattr(information_request_module, "get_db", lambda: _Db())
        service = InformationRequestService()
        page = await service.list_outgoing(requester_user_id="chris", limit=11)
        assert [row["purpose"] for row in page] == ["mixed", "pending"]
        assert [
            row["purpose"]
            for row in await service.list_outgoing(requester_user_id="chris", limit=1)
        ] == ["mixed"]
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA "{schema}" CASCADE')
        admin.dispose()


@pytest.mark.asyncio
async def test_idempotency_key_cannot_be_replayed_for_different_request() -> None:
    service = _Service()
    create = dict(
        requester_user_id="viewer",
        person_ref="11111111-1111-4111-8111-111111111111",
        scope_refs=["psr_opaque"],
        purpose="Complete an employment verification workflow",
        duration_seconds=604800,
        connector_key_id="client-key",
        idempotency_key="stable-idempotency-key",
    )
    await service.create(**create)
    with pytest.raises(ValueError, match="already bound"):
        await service.create(**{**create, "purpose": "A different approved business purpose"})


@pytest.mark.asyncio
async def test_duration_must_match_hour_based_approval_contract() -> None:
    service = _Service()
    with pytest.raises(ValueError, match="whole number of hours"):
        await service.create(
            requester_user_id="viewer",
            person_ref="11111111-1111-4111-8111-111111111111",
            scope_refs=["psr_opaque"],
            purpose="Complete an employment verification workflow",
            duration_seconds=3_601,
            connector_key_id="client-key",
            idempotency_key="stable-idempotency-key",
        )


@pytest.mark.asyncio
async def test_timeout_is_reported_as_expired() -> None:
    service = _Service()
    created = await service.create(
        requester_user_id="viewer",
        person_ref="11111111-1111-4111-8111-111111111111",
        scope_refs=["psr_opaque"],
        purpose="Complete an employment verification workflow",
        duration_seconds=604800,
        connector_key_id="client-key",
        idempotency_key="stable-idempotency-key",
    )
    request_id = created["items"][0]["requestId"]
    service.consent.events[request_id]["action"] = "TIMEOUT"
    refreshed = await service.get(requester_user_id="viewer", bundle_id=created["bundleId"])
    assert refreshed["items"][0]["status"] == "expired"


@pytest.mark.asyncio
async def test_expired_grant_is_not_reported_as_current_access() -> None:
    service = _Service()
    created = await service.create(
        requester_user_id="viewer",
        person_ref="11111111-1111-4111-8111-111111111111",
        scope_refs=["psr_opaque"],
        purpose="Complete an employment verification workflow",
        duration_seconds=604800,
        connector_key_id="client-key",
        idempotency_key="stable-idempotency-key",
    )
    request_id = created["items"][0]["requestId"]
    service.consent.events[request_id].update({"action": "CONSENT_GRANTED", "expires_at": 1})
    refreshed = await service.get(requester_user_id="viewer", bundle_id=created["bundleId"])
    assert refreshed["items"][0]["status"] == "expired"


@pytest.mark.asyncio
async def test_progress_reports_each_stage_and_keeps_revoked_apart_from_expired() -> None:
    """CONTRACT C1: delivered and seen from the delivery records, never collapsed states."""
    service = _Service()
    created = await service.create(**_CREATE)
    bundle_id = created["bundleId"]
    request_id = created["items"][0]["requestId"]
    assert created["progress"]["outcome"] == "pending"
    assert created["progress"]["delivered_at"] is None
    assert created["progress"]["fields"] == [
        {
            "scope": "attr.identity.legal_name",
            "label": "Legal name",
            # C7: identity is a deny-by-default sensitive domain.
            "sensitivity": "sensitive",
            "status": "pending",
        }
    ]

    service.consent.notifications += [
        {
            "request_id": request_id,
            "user_id": "subject",
            "action": "NOTIFICATION_SENT",
            "issued_at": 1_000,
        },
        {
            "request_id": request_id,
            "user_id": "subject",
            "action": "NOTIFICATION_SENT",
            "issued_at": 5_000,
        },
        {
            "request_id": request_id,
            "user_id": "subject",
            "action": "NOTIFICATION_OPENED",
            "issued_at": 9_000,
        },
        # Another owner's record for the same id never counts.
        {
            "request_id": request_id,
            "user_id": "someone-else",
            "action": "NOTIFICATION_OPENED",
            "issued_at": 1,
        },
    ]
    far = int(time.time() * 1000) + 3_600_000
    await service.consent.insert_event(
        user_id="subject", request_id=request_id, action="CONSENT_GRANTED", expires_at=far
    )
    granted = (await service.get(requester_user_id="viewer", bundle_id=bundle_id))["progress"]
    assert granted["outcome"] == "granted"
    assert granted["delivered_at"] == "1970-01-01T00:00:01+00:00"
    assert granted["seen_at"] is None
    assert granted["decided_at"] is not None and granted["access_ends_at"] is not None
    assert granted["ended_at"] is None

    await service.consent.insert_event(user_id="subject", request_id=request_id, action="REVOKED")
    revoked = await service.get(requester_user_id="viewer", bundle_id=bundle_id)
    assert revoked["progress"]["outcome"] == "revoked"
    assert revoked["progress"]["fields"][0]["status"] == "revoked"
    assert revoked["progress"]["ended_at"] is not None
    assert revoked["progress"]["access_ends_at"] is None
    # Existing fields stay for older clients.
    assert revoked["items"][0]["status"] == "revoked"


@pytest.mark.asyncio
async def test_a_request_that_ran_out_before_a_decision_is_expired_with_no_ended_access() -> None:
    service = _Service()
    created = await service.create(**_CREATE)
    request_id = created["items"][0]["requestId"]
    await service.consent.insert_event(user_id="subject", request_id=request_id, action="TIMEOUT")
    progress = (await service.get(requester_user_id="viewer", bundle_id=created["bundleId"]))[
        "progress"
    ]
    assert (progress["outcome"], progress["ended_at"], progress["decided_at"]) == (
        "expired",
        None,
        None,
    )


@pytest.mark.asyncio
async def test_item_cancellation_without_whole_bundle_retirement_stays_cancelled() -> None:
    service = _Service()
    created = await service.create(**_CREATE)
    request_id = created["items"][0]["requestId"]
    await service.consent.insert_event(user_id="subject", request_id=request_id, action="CANCELLED")
    result = await service.get(requester_user_id="viewer", bundle_id=created["bundleId"])
    assert result["cancelled"] is False
    assert result["items"][0]["status"] == "cancelled"
    assert result["progress"]["fields"][0]["status"] == "cancelled"
    assert result["progress"]["outcome"] == "cancelled"


def test_bundle_outcome_names_partial_answers() -> None:
    outcome = information_request_module.bundle_outcome_from_statuses
    assert outcome(["granted", "denied"]) == "partially_granted"
    assert outcome(["granted", "revoked"]) == "partially_granted"
    assert outcome(["granted", "pending"]) == "pending"
    assert outcome(["denied", "expired"]) == "denied"
    assert outcome(["revoked", "expired"]) == "revoked"
    assert outcome(["granted"], cancelled=True) == "cancelled"
    assert outcome(["cancelled", "cancelled"]) == "cancelled"
    assert outcome(["cancelled", "pending"]) == "pending"
    assert outcome(["cancelled", "granted"]) == "partially_granted"
    assert outcome(["cancelled", "denied"]) == "denied"
    assert outcome(["cancelled", "expired"]) == "expired"


@pytest.mark.parametrize("source", ["bundle", "ledger", "missing"])
def test_progress_cancellation_time_uses_only_the_actual_cancellation(source: str) -> None:
    build = information_request_module.build_request_progress
    progress = build(
        bundle={"created_at": 1_000, "cancelled_at": 8_000 if source == "bundle" else None},
        items=[{"request_id": "r1", "scope": "attr.identity.legal_name", "label": "Legal name"}],
        ledger_rows=(
            [
                {"request_id": "r1", "action": "REQUESTED", "issued_at": 1_000},
                {
                    "request_id": "r1",
                    "action": "CONSENT_GRANTED",
                    "issued_at": 2_000,
                    "expires_at": 90_000,
                },
            ]
            if source != "missing"
            else []
        )
        + [
            {
                "request_id": "r1",
                "action": "CANCELLED",
                **({"issued_at": 8_000} if source != "missing" else {}),
            },
            {"request_id": "unrelated", "action": "CANCELLED", "issued_at": 9_000},
        ],
        notification_rows=[],
        now_ms=10_000,
    )
    assert progress["outcome"] == "cancelled"
    assert progress["cancelled_at"] == (
        "1970-01-01T00:00:08+00:00" if source != "missing" else None
    )
    if source != "missing":
        assert progress["cancelled_at"] != progress["decided_at"]


@pytest.mark.asyncio
async def test_credential_scopes_are_refused_at_creation_even_past_the_catalog() -> None:
    """P0 deny-list, second enforcement point: no catalog adapter can nominate a secret."""

    class _SecretResolvingProfiles:
        def resolve_scope_refs(self, **_kwargs):
            return {"user_id": "subject"}, [
                {
                    "scopeRef": "psr_secret",
                    "scope": "attr.runtime_secrets.*",
                    "label": "Runtime Secrets",
                }
            ]

    service = _Service()
    service._profiles = _SecretResolvingProfiles()
    with pytest.raises(InformationRequestError) as refused:
        await service.create(**{**_CREATE, "scope_refs": ["psr_secret"]})
    assert refused.value.status_code == 403
    assert service.consent.ledger == [] and service.items == []
    # Negative control: the same path with an ordinary field creates the request.
    service._profiles = _Profiles()
    assert (await service.create(**_CREATE))["items"]


@pytest.mark.asyncio
async def test_exports_records_export_read_once_per_hour_per_request(monkeypatch) -> None:
    service, bundle_id, request_id = await _granted_service()
    clock = {"now": 1_800_000_000.0}
    monkeypatch.setattr(information_request_module.time, "time", lambda: clock["now"])
    # PostgreSQL's UUID column returns a different spelling than the sealed AAD.
    export_id = uuid.UUID("95aa4cc2b97646b9a7336ae64177eb91")
    stored = service.consent.exports["tok_granted"]
    stored["export_id"] = export_id
    stored["wrapped_key_bundle"].update(
        wrapped_export_key="wrapped",
        wrapped_key_iv="iv",
        wrapped_key_tag="tag",
        sender_public_key="public",
    )
    stored["envelope_aad"]["export_id"] = export_id.hex
    service.consent.exports["tok_granted"] = ConsentDBService()._normalize_export_row(stored)

    first = await service.exports(requester_user_id="viewer", bundle_id=bundle_id)
    envelope = first["exports"][0]["encryptedExport"]
    assert envelope["encrypted_data"] == "ciphertext"
    assert envelope["export_envelope"]["export_id"] == export_id.hex
    assert envelope["export_envelope"]["aad"] == stored["envelope_aad"]
    clock["now"] += 30 * 60
    await service.exports(requester_user_id="viewer", bundle_id=bundle_id)

    reads = [row for row in service.consent.ledger if row["action"] == "EXPORT_READ"]
    assert len(reads) == 1
    assert reads[0]["user_id"] == "subject"
    assert reads[0]["agent_id"] == "one_person:22222222-2222-4222-8222-222222222222"
    assert reads[0]["scope"] == "attr.identity.legal_name"
    assert reads[0]["request_id"] == request_id
    # The person's name and picture travel with the row: the owner's history
    # must never headline a read with the raw principal id.
    assert reads[0]["metadata"] == {
        **_REQUESTER_IDENTITY,
        "bundle_id": bundle_id,
        "export_revision": 3,
    }

    clock["now"] += 31 * 60
    await service.exports(requester_user_id="viewer", bundle_id=bundle_id)
    reads = [row for row in service.consent.ledger if row["action"] == "EXPORT_READ"]
    assert len(reads) == 2

    # The audit row never demotes the grant the requester is reading.
    refreshed = await service.get(requester_user_id="viewer", bundle_id=bundle_id)
    assert refreshed["items"][0]["status"] == "granted"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("surface", "field", "invalid"),
    [
        ("status", "agent_id", "one_person:someone-else"),
        ("status", "scope", "attr.professional.other"),
        ("status", "expires_at", 1),
        ("metadata", "bundle_id", "another-bundle"),
        ("export", "user_id", "another-owner"),
        ("export", "scope", "attr.professional.other"),
        ("export", "grant_id", "another-request"),
        ("export", "app_id", "another-app"),
        ("export", "connector_key_id", "another-key"),
        ("export", "export_revision", 99),
        ("aad", "grant_id", "another-request"),
        ("aad", "export_id", "95aa4cc2b97646b9a7336ae64177eb92"),
        ("aad", "expires_at_ms", 1),
        ("aad", "recipient_key_fingerprint", "another-key"),
        ("aad", "revision", "invalid"),
    ],
)
async def test_exports_rejects_swapped_or_expired_bindings_without_read_receipt(
    surface: str, field: str, invalid: object
) -> None:
    service, bundle_id, request_id = await _granted_service()
    if surface == "status":
        service.consent.events[request_id][field] = invalid
    elif surface == "metadata":
        service.consent.events[request_id]["metadata"][field] = invalid
    elif surface == "aad":
        stored = service.consent.exports["tok_granted"]
        stored["envelope_aad"][field] = invalid
        if field == "export_id":
            stored["export_id"] = uuid.UUID("95aa4cc2b97646b9a7336ae64177eb91")
            stored["wrapped_key_bundle"].update(
                wrapped_export_key="wrapped",
                wrapped_key_iv="iv",
                wrapped_key_tag="tag",
                sender_public_key="public",
            )
            service.consent.exports["tok_granted"] = ConsentDBService()._normalize_export_row(
                stored
            )
    else:
        service.consent.exports["tok_granted"][field] = invalid

    result = await service.exports(requester_user_id="viewer", bundle_id=bundle_id)
    assert result["exports"] == []
    assert not any(row["action"] == "EXPORT_READ" for row in service.consent.ledger)


@pytest.mark.asyncio
async def test_exports_writes_nothing_when_no_item_is_granted() -> None:
    service = _Service()
    created = await service.create(**_CREATE)
    result = await service.exports(requester_user_id="viewer", bundle_id=created["bundleId"])
    assert result["exports"] == []
    assert [row["action"] for row in service.consent.ledger] == ["REQUESTED"]


def test_owner_status_map_renders_export_read_as_opened() -> None:
    assert ConsentCenterService._map_action_to_status("EXPORT_READ") == "opened"
    assert ConsentCenterService._map_next_action("opened", "history") == "none"


def _history_row(action: str, issued_at: int, metadata: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": issued_at,
        "request_id": "req_1",
        "action": action,
        "scope": "attr.identity.legal_name",
        "agent_id": "one_person:22222222-2222-4222-8222-222222222222",
        "issued_at": issued_at,
        "expires_at": None,
        "metadata": metadata,
    }


def test_trailing_export_read_does_not_headline_the_owner_history_group() -> None:
    """A read of a live grant is an event in the trail, never the trail's state.

    The owner's history takes the newest row as the group's face. If a read
    could be that row, the grant would render as "opened" instead of approved,
    lose its stop control, and (with thinner metadata) fall back to the raw
    principal id for the person's name.
    """
    identity = {"requester_actor_type": "person", "requester_label": "Priya"}
    rows = [
        # Newest first, as get_audit_log returns them. The read carries only
        # what the ledger write stamps, which here deliberately omits the
        # label, to prove the group does not depend on it.
        _history_row("EXPORT_READ", 300, {"bundle_id": "b1", "export_revision": 3}),
        _history_row("CONSENT_GRANTED", 200, {**identity, "bundle_id": "b1"}),
        _history_row("REQUESTED", 100, {**identity, "bundle_id": "b1"}),
    ]
    service = ConsentCenterService.__new__(ConsentCenterService)
    entries = [service._normalize_history(row) for row in rows]
    grouped = ConsentCenterService._group_history_identifier_trails(entries)

    assert len(grouped) == 1
    group = grouped[0]
    assert group["status"] == "approved"
    assert group["action"] == "CONSENT_GRANTED"
    assert group["counterpart_label"] == "Priya"
    assert group["identifier_label"] == "Priya"
    # The grant's own control survives; "opened" would have collapsed it.
    assert group["allowed_next_action"] == "open_workspace"
    assert len(group["consent_trails"]) == 1
    trail = group["consent_trails"][0]
    assert trail["status"] == "approved"
    assert trail["action"] == "CONSENT_GRANTED"
    assert [event["action"] for event in trail["events"]] == [
        "EXPORT_READ",
        "CONSENT_GRANTED",
        "REQUESTED",
    ]
    assert [event["status"] for event in trail["events"]] == [
        "opened",
        "approved",
        "request_pending",
    ]


def test_trailing_export_read_does_not_headline_the_requestor_group() -> None:
    """The per-person group takes the newest state row, not the newest read."""
    identity = {"requester_actor_type": "person", "requester_label": "Priya"}
    rows = [
        _history_row("EXPORT_READ", 300, {**identity, "bundle_id": "b1"}),
        _history_row("CONSENT_GRANTED", 200, {**identity, "bundle_id": "b1"}),
        _history_row("REQUESTED", 100, {**identity, "bundle_id": "b1"}),
    ]
    service = ConsentCenterService.__new__(ConsentCenterService)
    entries = [service._normalize_history(row) for row in rows]

    # Order of arrival must not matter: the read is newest either way.
    for ordered in (entries, list(reversed(entries))):
        grouped = service._group_by_requestor(ordered)
        assert len(grouped) == 1
        group = grouped[0]
        assert group["status"] == "approved"
        assert group["latest_request_at"] == 300
        assert group["request_count"] == 3


def test_history_group_with_only_a_read_still_renders() -> None:
    """Nothing else in the trail: the read is all there is, so it is the face."""
    service = ConsentCenterService.__new__(ConsentCenterService)
    entries = [
        service._normalize_history(
            _history_row("EXPORT_READ", 300, {"requester_label": "Priya", "bundle_id": "b1"})
        )
    ]
    grouped = ConsentCenterService._group_history_identifier_trails(entries)
    assert len(grouped) == 1
    assert grouped[0]["status"] == "opened"


class _AuditQuery:
    """In-memory consent_audit query honoring the filters the ledger reads apply."""

    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self._rows = rows
        self._filters: list[tuple[str, str, Any]] = []

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, key, value):
        self._filters.append(("eq", key, value))
        return self

    def neq(self, key, value):
        self._filters.append(("neq", key, value))
        return self

    def in_(self, key, values):
        self._filters.append(("in", key, list(values)))
        return self

    def gt(self, key, value):
        self._filters.append(("gt", key, value))
        return self

    def order(self, key, desc=False):
        self._rows = sorted(self._rows, key=lambda row: row[key], reverse=desc)
        return self

    def limit(self, count):
        self._limit = count
        return self

    def execute(self):
        rows = list(self._rows)
        for kind, key, value in self._filters:
            if kind == "eq":
                rows = [row for row in rows if row.get(key) == value]
            elif kind == "neq":
                rows = [row for row in rows if row.get(key) != value]
            elif kind == "in":
                rows = [row for row in rows if row.get(key) in value]
            elif kind == "gt":
                rows = [row for row in rows if (row.get(key) or 0) > value]
        rows = rows[: getattr(self, "_limit", None)]

        class _Result:
            data = rows
            count = None

        return _Result()


class _AuditDb:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self._rows = rows

    def table(self, name):
        assert name == "consent_audit"
        return _AuditQuery(self._rows)


@pytest.mark.asyncio
async def test_ledger_keeps_granted_current_under_a_later_export_read(monkeypatch) -> None:
    rows = [
        {
            "id": 1,
            "token_id": "tok_granted",
            "request_id": "req_1",
            "action": "CONSENT_GRANTED",
            "scope": "attr.identity.legal_name",
            "agent_id": "one_person:22222222-2222-4222-8222-222222222222",
            "user_id": "subject",
            "issued_at": 100,
            "metadata": '{"bundle_id": "bundle_1"}',
        },
        {
            "id": 2,
            "token_id": "evt_200",
            "request_id": "req_1",
            "action": "EXPORT_READ",
            "scope": "attr.identity.legal_name",
            "agent_id": "one_person:22222222-2222-4222-8222-222222222222",
            "user_id": "subject",
            "issued_at": 200,
            "metadata": '{"bundle_id": "bundle_1", "export_revision": 3}',
        },
    ]
    monkeypatch.setattr(ConsentDBService, "_get_db", lambda self: _AuditDb(rows))
    status = await ConsentDBService().get_request_status("subject", "req_1")
    assert status is not None
    assert status["action"] == "CONSENT_GRANTED"
    assert status["token_id"] == "tok_granted"


def _requested_row(request_id: str, issued_at: int, poll_timeout_at: int) -> dict[str, Any]:
    return {
        "id": issued_at,
        "token_id": f"evt_{issued_at}",
        "request_id": request_id,
        "action": "REQUESTED",
        "scope": "attr.identity.legal_name",
        "agent_id": "one_person:22222222-2222-4222-8222-222222222222",
        "user_id": "subject",
        "issued_at": issued_at,
        "poll_timeout_at": poll_timeout_at,
        "expires_at": None,
        "metadata": '{"bundle_id": "bundle_1", "requester_actor_type": "person"}',
    }


@pytest.mark.asyncio
async def test_requester_cancel_stops_owner_reminders(monkeypatch) -> None:
    """A withdrawn request must not keep paging the owner until it times out."""
    far_future_ms = int(time.time() * 1000) + 60 * 60 * 1000
    rows = [
        _requested_row("req_open", 100, far_future_ms),
        _requested_row("req_withdrawn", 100, far_future_ms),
        {
            **_requested_row("req_withdrawn", 200, far_future_ms),
            "action": "CANCELLED",
            "metadata": '{"bundle_id": "bundle_1", "cancelled_by_requester": true}',
        },
    ]
    monkeypatch.setattr(ConsentDBService, "_get_db", lambda self: _AuditDb(rows))
    candidates = await ConsentDBService().get_pending_notification_candidates()
    assert [row["request_id"] for row in candidates] == ["req_open"]


@pytest.mark.asyncio
async def test_stream_backfill_replays_the_grant_not_the_read(monkeypatch) -> None:
    """The stream consumer dedupes by request id, so a later read must not shadow the grant."""
    rows = [
        {
            **_requested_row("req_1", 100, 0),
            "token_id": "tok_granted",
            "action": "CONSENT_GRANTED",
        },
        {
            **_requested_row("req_1", 200, 0),
            "action": "EXPORT_READ",
            "metadata": '{"bundle_id": "bundle_1", "export_revision": 3}',
        },
    ]
    monkeypatch.setattr(ConsentDBService, "_get_db", lambda self: _AuditDb(rows))
    events = await ConsentDBService().get_recent_consent_events("subject", after_timestamp_ms=0)
    assert [event["action"] for event in events] == ["CONSENT_GRANTED"]


@pytest.mark.asyncio
async def test_export_read_notify_is_not_pushed_to_the_owner(monkeypatch) -> None:
    """The ledger row is the owner's record; a push would read as a resolution."""
    import json
    from unittest.mock import AsyncMock

    from api import consent_listener

    enrich = AsyncMock(side_effect=lambda data: data)
    developer_queue = AsyncMock()
    dispatch = AsyncMock()
    monkeypatch.setattr(consent_listener, "_enrich_notify_payload", enrich)
    monkeypatch.setattr(consent_listener, "_push_to_developer_consent_queues", developer_queue)
    monkeypatch.setattr(consent_listener, "_push_to_consent_queue", dispatch)
    monkeypatch.setattr(consent_listener, "_send_fcm_for_user", AsyncMock())
    monkeypatch.setattr(consent_listener, "_information_requester_doorbell", AsyncMock())
    monkeypatch.setattr(consent_listener, "claim_delivery", AsyncMock(return_value=True))

    base = {"user_id": "subject", "request_id": "req_1", "scope": "attr.identity.legal_name"}
    await consent_listener._handle_notify(json.dumps({**base, "action": "EXPORT_READ"}))
    assert dispatch.await_count == 0
    assert developer_queue.await_count == 0

    await consent_listener._handle_notify(json.dumps({**base, "action": "CONSENT_GRANTED"}))
    assert dispatch.await_count == 1
    assert developer_queue.await_count == 1


@pytest.mark.asyncio
async def test_model_permission_comes_only_from_current_grant_and_ends_on_revocation():
    from hushh_mcp.consent.model_processing import owner_model_processing

    service, bundle_id, request_id = await _granted_service()
    status = await service.get(requester_user_id="viewer", bundle_id=bundle_id)
    assert status["items"][0]["modelProcessingAllowed"] is False
    grant = service.consent.events[request_id]
    grant["metadata"]["model_processing"] = owner_model_processing(True)
    status = await service.get(requester_user_id="viewer", bundle_id=bundle_id)
    assert status["items"][0]["modelProcessingAllowed"] is True
    await service.consent.insert_event(
        **{**grant, "action": "REVOKED", "issued_at": int(time.time() * 1000) + 1}
    )
    status = await service.get(requester_user_id="viewer", bundle_id=bundle_id)
    assert status["items"][0]["modelProcessingAllowed"] is False


@pytest.mark.asyncio
async def test_notification_opened_never_exposes_seen_at():
    from hushh_mcp.services.information_request_service import build_request_progress

    service = _Service()
    created = await service.create(**_CREATE)
    bundle_id = created["bundleId"]
    request_id = created["items"][0]["requestId"]
    if hasattr(service.consent, "audit_events"):
        service.consent.audit_events.append(
            {
                "request_id": request_id,
                "user_id": "subject",
                "action": "NOTIFICATION_OPENED",
                "issued_at": 9_000,
            }
        )
    status = await service.get(requester_user_id="viewer", bundle_id=bundle_id)
    assert status["progress"]["seen_at"] is None
    now_ms = int(time.time() * 1000)
    direct_progress = build_request_progress(
        bundle={
            "bundle_id": bundle_id,
            "subject_user_id": "subject",
            "created_at": 1_000,
        },
        items=[
            {
                "request_id": request_id,
                "scope": "attr.identity.legal_name",
                "label": "Legal name",
            }
        ],
        ledger_rows=[
            {
                "request_id": request_id,
                "user_id": "subject",
                "scope": "attr.identity.legal_name",
                "action": "PENDING",
                "issued_at": 1_000,
                "expires_at": now_ms + 3_600_000,
            }
        ],
        notification_rows=[
            {
                "request_id": request_id,
                "user_id": "subject",
                "action": "NOTIFICATION_SENT",
                "issued_at": 5_000,
            },
            {
                "request_id": request_id,
                "user_id": "subject",
                "action": "NOTIFICATION_OPENED",
                "issued_at": 9_000,
            },
        ],
        now_ms=now_ms,
    )
    assert direct_progress["delivered_at"] == "1970-01-01T00:00:05+00:00"
    assert direct_progress["seen_at"] is None
