"""The Information Subscription object: migration, domain, service, ledger.

Covers the guarantees the object exists to make:

  - the four-part grant (piece, scope, term, price) is enforced, and changing
    any part is a new grant, never an edit;
  - no flow happens without a live subscription;
  - revocation stops access, and expiry ends the flow;
  - every lifecycle transition lands in the consent_audit ledger;
  - a subscription is issued only under an existing, live consent grant;
  - the owner's transparency report reads back what flowed, to whom, when,
    and under what grant.

The service tests run against an in-memory store and audit writer injected
through the service constructor, the same injection pattern
ConsentLifecycleService uses, so no database is needed here.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Optional

import pytest

from hushh_mcp.consent.subscriptions import (
    Cadence,
    GrantChangedError,
    GrantIncompleteError,
    InformationSubscription,
    InvalidTransitionError,
    SubscriptionGrant,
    SubscriptionNotLiveError,
    SubscriptionStatus,
)
from hushh_mcp.services.information_subscription_service import (
    ACTION_CREATED,
    ACTION_EXPIRED,
    ACTION_FLOW,
    ACTION_RENEWED,
    ACTION_REVOKED,
    GrantNotLiveError,
    InformationSubscriptionService,
)

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = "488_information_subscriptions.sql"
NOW = datetime(2026, 12, 13, 12, 0, tzinfo=timezone.utc)
OWNER = "user_owner"
SUBSCRIBER = "agent_advisor"
REQUEST_ID = "req_grant_1"


def _grant(**overrides: Any) -> SubscriptionGrant:
    values: dict[str, Any] = {
        "piece_ref": "attr.financial.portfolio",
        "scope": "attr.financial.*",
        "cadence": Cadence.MONTHLY,
        "price_amount_cents": 500,
        "price_currency": "USD",
    }
    values.update(overrides)
    return SubscriptionGrant(**values)


def _subscription(**overrides: Any) -> InformationSubscription:
    values: dict[str, Any] = {
        "subscription_id": "sub_1",
        "owner_user_id": OWNER,
        "subscriber_id": SUBSCRIBER,
        "grant": _grant(),
        "consent_request_id": REQUEST_ID,
        "term_starts_at": NOW,
        "term_ends_at": NOW + timedelta(days=30),
        "created_at": NOW,
        "updated_at": NOW,
    }
    values.update(overrides)
    return InformationSubscription(**values)


# ----------------------------------------------------------------------
# Migration
# ----------------------------------------------------------------------


def test_migration_file_exists_and_defines_the_subscription_table() -> None:
    sql = (ROOT / "db" / "migrations" / MIGRATION).read_text(encoding="utf-8")

    assert "CREATE TABLE IF NOT EXISTS public.information_subscriptions" in sql
    # The four-part grant is in the schema: piece, scope, term, price.
    for column in (
        "piece_ref",
        "scope",
        "cadence",
        "term_starts_at",
        "term_ends_at",
        "price_amount_cents",
        "price_currency",
    ):
        assert column in sql
    assert "'once', 'per_second', 'hourly', 'daily', 'weekly', 'monthly'" in sql
    assert "status IN ('active', 'revoked', 'expired')" in sql
    # Issued under an existing grant, backed by the existing token primitive.
    assert "consent_request_id" in sql
    assert "consent_token" in sql


def test_migration_never_touches_the_connection_layer() -> None:
    sql = (ROOT / "db" / "migrations" / MIGRATION).read_text(encoding="utf-8")

    # A connection carries no scopes. The subscription object must not add
    # scope or grant columns to any connection table: the only table it
    # alters is its own (row level security).
    alter_targets = [
        line.strip() for line in sql.splitlines() if line.strip().startswith("ALTER TABLE")
    ]
    assert alter_targets
    assert all("information_subscriptions" in line for line in alter_targets)
    assert "trusted_connections" not in sql


def test_migration_registered_in_release_manifest_with_rollback() -> None:
    manifest = json.loads((ROOT / "db" / "release_migration_manifest.json").read_text())

    assert MIGRATION in manifest["ordered_migrations"]
    assert manifest["rollback_migrations"][MIGRATION] == f"rollback/{MIGRATION.replace('.sql', '.rollback.sql')}"
    rollback = ROOT / "db" / "migrations" / "rollback" / MIGRATION.replace(".sql", ".rollback.sql")
    assert "DROP TABLE IF EXISTS public.information_subscriptions" in rollback.read_text(encoding="utf-8")


# ----------------------------------------------------------------------
# Domain: the four-part grant
# ----------------------------------------------------------------------


@pytest.mark.parametrize(
    "overrides",
    [
        {"piece_ref": ""},
        {"scope": " "},
        {"price_amount_cents": None},
        {"price_amount_cents": -1},
        {"price_currency": "US"},
    ],
)
def test_grant_with_a_missing_or_invalid_part_is_refused(overrides: dict[str, Any]) -> None:
    with pytest.raises(GrantIncompleteError):
        _grant(**overrides).validate()


def test_subscription_without_a_consent_grant_is_refused() -> None:
    with pytest.raises(GrantIncompleteError):
        _subscription(consent_request_id="").validate()


def test_owner_cannot_subscribe_to_their_own_information() -> None:
    with pytest.raises(GrantIncompleteError):
        _subscription(subscriber_id=OWNER).validate()


def test_term_must_end_after_it_starts() -> None:
    with pytest.raises(GrantIncompleteError):
        _subscription(term_ends_at=NOW).validate()


@pytest.mark.parametrize(
    "overrides",
    [
        {"piece_ref": "attr.health.summary"},
        {"scope": "attr.health.*"},
        {"cadence": Cadence.DAILY},
        {"price_amount_cents": 900},
        {"price_currency": "EUR"},
    ],
)
def test_changing_any_grant_part_is_a_new_grant(overrides: dict[str, Any]) -> None:
    subscription = _subscription()
    with pytest.raises(GrantChangedError):
        subscription.ensure_same_grant(_grant(**overrides))


def test_renewal_with_the_same_grant_is_allowed() -> None:
    subscription = _subscription()
    subscription.ensure_same_grant(_grant())
    subscription.renew(NOW + timedelta(days=10))
    assert subscription.status is SubscriptionStatus.ACTIVE
    assert subscription.term_ends_at == NOW + timedelta(days=60)


# ----------------------------------------------------------------------
# Domain: lifecycle and the flow gate
# ----------------------------------------------------------------------


def test_flow_allowed_only_inside_a_live_term() -> None:
    subscription = _subscription()
    subscription.ensure_flow_allowed(NOW + timedelta(days=1))
    with pytest.raises(SubscriptionNotLiveError):
        subscription.ensure_flow_allowed(NOW - timedelta(seconds=1))
    with pytest.raises(SubscriptionNotLiveError):
        subscription.ensure_flow_allowed(NOW + timedelta(days=30))


def test_revocation_stops_the_flow_and_is_final() -> None:
    subscription = _subscription()
    subscription.revoke(NOW + timedelta(days=1))
    with pytest.raises(SubscriptionNotLiveError):
        subscription.ensure_flow_allowed(NOW + timedelta(days=1))
    with pytest.raises(InvalidTransitionError):
        subscription.renew(NOW + timedelta(days=1))


def test_expiry_ends_the_flow() -> None:
    subscription = _subscription()
    subscription.expire(NOW + timedelta(days=30))
    assert subscription.status is SubscriptionStatus.EXPIRED
    with pytest.raises(SubscriptionNotLiveError):
        subscription.ensure_flow_allowed(NOW + timedelta(days=30))


def test_expiry_before_term_end_is_refused() -> None:
    with pytest.raises(InvalidTransitionError):
        _subscription().expire(NOW + timedelta(days=1))


def test_once_subscription_cannot_be_renewed() -> None:
    subscription = _subscription(grant=_grant(cadence=Cadence.ONCE))
    with pytest.raises(InvalidTransitionError):
        subscription.renew(NOW + timedelta(hours=1))


def test_expired_subscription_can_be_granted_again_by_renewal() -> None:
    subscription = _subscription()
    subscription.expire(NOW + timedelta(days=30))
    subscription.renew(NOW + timedelta(days=31))
    assert subscription.status is SubscriptionStatus.ACTIVE
    assert subscription.term_starts_at == NOW + timedelta(days=31)


# ----------------------------------------------------------------------
# Service: lifecycle over a fake store, with the ledger checked every time
# ----------------------------------------------------------------------


class FakeStore:
    def __init__(self, *, live_grant: bool = True) -> None:
        self.rows: dict[str, InformationSubscription] = {}
        self.live_grant = live_grant
        self.audit_events: list[dict[str, Any]] = []

    async def has_live_grant(self, *, owner_user_id: str, scope: str, consent_request_id: str) -> bool:
        return self.live_grant

    async def insert(self, subscription: InformationSubscription) -> None:
        self.rows[subscription.subscription_id] = subscription

    async def get(self, subscription_id: str) -> Optional[InformationSubscription]:
        return self.rows.get(subscription_id)

    async def update(self, subscription: InformationSubscription) -> None:
        self.rows[subscription.subscription_id] = subscription

    async def list_for_owner(self, owner_user_id: str) -> list[InformationSubscription]:
        return [s for s in self.rows.values() if s.owner_user_id == owner_user_id]

    async def list_due_for_expiry(self, now: datetime) -> list[InformationSubscription]:
        return [
            s
            for s in self.rows.values()
            if s.status is SubscriptionStatus.ACTIVE and s.term_ends_at <= now
        ]

    async def list_audit_events(self, owner_user_id: str) -> list[dict[str, Any]]:
        return [e for e in self.audit_events if e["user_id"] == owner_user_id]


class FakeAuditWriter:
    def __init__(self, store: FakeStore) -> None:
        self.store = store

    async def write(self, **kwargs: Any) -> int:
        self.store.audit_events.append(
            {
                "user_id": kwargs["user_id"],
                "agent_id": kwargs["agent_id"],
                "scope": kwargs["scope"],
                "action": kwargs["action"],
                "request_id": kwargs.get("request_id"),
                "issued_at": (kwargs.get("metadata") or {}).get("at_ms"),
                "metadata": kwargs.get("metadata") or {},
            }
        )
        return len(self.store.audit_events)


def _service(store: FakeStore) -> InformationSubscriptionService:
    issued: dict[str, Any] = {}

    def issuer(*, owner: str, subscriber: str, scope: str, expires_at_ms: int, commercial: bool) -> str:
        token = f"token-for-{subscriber}-{expires_at_ms}"
        issued[token] = SimpleNamespace(user_id=owner, agent_id=subscriber, scope_str=scope)
        return token

    async def validator(token_str: str, scope: str) -> tuple[bool, Optional[str], Any]:
        token_obj = issued.get(token_str)
        if token_obj is None:
            return False, "unknown token", None
        return True, None, token_obj

    revoked: list[str] = []
    service = InformationSubscriptionService(
        store=store,
        audit=FakeAuditWriter(store),
        token_issuer=issuer,
        token_validator=validator,
        token_revoker=revoked.append,
    )
    service.revoked_tokens = revoked  # type: ignore[attr-defined]
    return service


async def _create(service: InformationSubscriptionService, **overrides: Any) -> InformationSubscription:
    kwargs: dict[str, Any] = {
        "owner_user_id": OWNER,
        "subscriber_id": SUBSCRIBER,
        "grant": _grant(),
        "consent_request_id": REQUEST_ID,
        "now": NOW,
    }
    kwargs.update(overrides)
    return await service.create_subscription(**kwargs)


def _actions(store: FakeStore) -> list[str]:
    return [event["action"] for event in store.audit_events]


async def test_create_requires_a_live_consent_grant() -> None:
    store = FakeStore(live_grant=False)
    with pytest.raises(GrantNotLiveError):
        await _create(_service(store))
    assert store.rows == {}
    assert store.audit_events == []


async def test_create_writes_the_subscription_and_its_audit_entry() -> None:
    store = FakeStore()
    subscription = await _create(_service(store))
    assert subscription.status is SubscriptionStatus.ACTIVE
    assert subscription.consent_token
    assert _actions(store) == [ACTION_CREATED]


async def test_no_flow_without_a_live_subscription() -> None:
    store = FakeStore()
    service = _service(store)
    with pytest.raises(SubscriptionNotLiveError):
        await service.authorize_flow(
            subscription_id="sub_missing", consent_token="anything", now=NOW
        )
    assert ACTION_FLOW not in _actions(store)


async def test_flow_under_a_live_subscription_is_audited() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    await service.authorize_flow(
        subscription_id=subscription.subscription_id,
        consent_token=subscription.consent_token or "",
        now=NOW + timedelta(days=1),
    )
    assert _actions(store) == [ACTION_CREATED, ACTION_FLOW]


async def test_flow_with_a_foreign_token_is_refused() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    with pytest.raises(SubscriptionNotLiveError):
        await service.authorize_flow(
            subscription_id=subscription.subscription_id,
            consent_token="token-for-someone-else-1",
            now=NOW + timedelta(days=1),
        )


async def test_revocation_stops_access_and_revokes_the_token() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    token = subscription.consent_token or ""
    await service.revoke_subscription(
        owner_user_id=OWNER, subscription_id=subscription.subscription_id, now=NOW + timedelta(days=2)
    )
    assert token in service.revoked_tokens  # type: ignore[attr-defined]
    with pytest.raises(SubscriptionNotLiveError):
        await service.authorize_flow(
            subscription_id=subscription.subscription_id,
            consent_token=token,
            now=NOW + timedelta(days=2),
        )
    assert _actions(store) == [ACTION_CREATED, ACTION_REVOKED]


async def test_renewal_extends_the_term_and_is_audited() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    renewed = await service.renew_subscription(
        owner_user_id=OWNER,
        subscription_id=subscription.subscription_id,
        now=NOW + timedelta(days=10),
    )
    assert renewed.term_ends_at == NOW + timedelta(days=60)
    assert _actions(store) == [ACTION_CREATED, ACTION_RENEWED]


async def test_renewal_that_changes_the_price_is_refused() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    with pytest.raises(GrantChangedError):
        await service.renew_subscription(
            owner_user_id=OWNER,
            subscription_id=subscription.subscription_id,
            grant=_grant(price_amount_cents=900),
            now=NOW + timedelta(days=10),
        )
    assert _actions(store) == [ACTION_CREATED]


async def test_expiry_ends_the_flow_and_is_audited() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    expired = await service.expire_due_subscriptions(now=NOW + timedelta(days=31))
    assert expired == 1
    with pytest.raises(SubscriptionNotLiveError):
        await service.authorize_flow(
            subscription_id=subscription.subscription_id,
            consent_token=subscription.consent_token or "",
            now=NOW + timedelta(days=31),
        )
    assert _actions(store) == [ACTION_CREATED, ACTION_EXPIRED]


async def test_flow_attempt_after_term_end_expires_on_the_ledger_first() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    with pytest.raises(SubscriptionNotLiveError):
        await service.authorize_flow(
            subscription_id=subscription.subscription_id,
            consent_token=subscription.consent_token or "",
            now=NOW + timedelta(days=45),
        )
    assert _actions(store) == [ACTION_CREATED, ACTION_EXPIRED]


async def test_every_transition_lands_in_the_audit_ledger() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    await service.authorize_flow(
        subscription_id=subscription.subscription_id,
        consent_token=subscription.consent_token or "",
        now=NOW + timedelta(days=1),
    )
    await service.renew_subscription(
        owner_user_id=OWNER, subscription_id=subscription.subscription_id, now=NOW + timedelta(days=2)
    )
    await service.revoke_subscription(
        owner_user_id=OWNER, subscription_id=subscription.subscription_id, now=NOW + timedelta(days=3)
    )
    assert _actions(store) == [ACTION_CREATED, ACTION_FLOW, ACTION_RENEWED, ACTION_REVOKED]
    for event in store.audit_events:
        assert event["metadata"]["subscription_id"] == subscription.subscription_id
        assert event["request_id"] == REQUEST_ID


async def test_only_the_owner_can_change_a_subscription() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    with pytest.raises(Exception):
        await service.revoke_subscription(
            owner_user_id="user_someone_else",
            subscription_id=subscription.subscription_id,
            now=NOW + timedelta(days=1),
        )


async def test_transparency_report_shows_what_flowed_to_whom_when_under_what_grant() -> None:
    store = FakeStore()
    service = _service(store)
    subscription = await _create(service)
    await service.authorize_flow(
        subscription_id=subscription.subscription_id,
        consent_token=subscription.consent_token or "",
        now=NOW + timedelta(days=1),
    )
    report = await service.owner_transparency(OWNER)
    assert len(report) == 1
    entry = report[0]
    assert entry["piece_ref"] == "attr.financial.portfolio"
    assert entry["subscriber_id"] == SUBSCRIBER
    assert entry["consent_request_id"] == REQUEST_ID
    assert len(entry["flows"]) == 1
    assert entry["flows"][0]["to"] == SUBSCRIBER
    assert entry["flows"][0]["under_request"] == REQUEST_ID
    assert entry["flows"][0]["scope"] == "attr.financial.*"
