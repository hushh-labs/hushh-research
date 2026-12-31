# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract for the Information Subscription object (migration 507).

The service runs against an in-memory store whose transactions commit or
discard as a unit, and against the real consent token primitive, so token
revocation and validation are the production code paths.
"""

from __future__ import annotations

import json
import re
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from hushh_mcp.consent.subscriptions import (
    MAX_PRICE_AMOUNT_CENTS,
    Cadence,
    InformationSubscription,
    SubscriptionError,
    SubscriptionStatus,
)
from hushh_mcp.consent.token import validate_token
from hushh_mcp.services.information_subscription_service import (
    SUBSCRIPTION_CREATED,
    SUBSCRIPTION_EXPIRED,
    SUBSCRIPTION_FLOW,
    SUBSCRIPTION_RENEWED,
    SUBSCRIPTION_REVOKED,
    InformationSubscriptionService,
    LedgerEntry,
)

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "db" / "migrations" / "507_information_subscriptions.sql"
ROLLBACK = ROOT / "db" / "migrations" / "rollback" / "507_information_subscriptions.rollback.sql"
MANIFEST = ROOT / "db" / "release_migration_manifest.json"

OWNER = "owner_alice"
SUBSCRIBER = "agent_bookshop"
SCOPE = "attr.financial.*"
GRANT_REQUEST = "req_grant_1"
T0 = datetime(2026, 12, 14, 12, 0, tzinfo=timezone.utc)

GRANT = {
    "piece_ref": "pkm:financial/holdings",
    "scope": SCOPE,
    "cadence": "monthly",
    "price_amount_cents": 499,
    "price_currency": "USD",
}


# ---- in-memory collaborators ------------------------------------------------


@dataclass
class _Tx:
    rows: dict[str, InformationSubscription]
    events: list[dict[str, Any]] = field(default_factory=list)


class FakeStore:
    """Rows and ledger rows change together on commit, or not at all."""

    def __init__(self) -> None:
        self.rows: dict[str, InformationSubscription] = {}
        self.ledger: list[dict[str, Any]] = []
        self.grant_events: list[dict[str, Any]] = []

    @asynccontextmanager
    async def transaction(self):
        tx = _Tx(rows=dict(self.rows))
        yield tx
        self.rows = tx.rows
        self.ledger.extend(tx.events)

    async def insert(self, conn: _Tx, subscription: InformationSubscription) -> None:
        # Mirrors UNIQUE (consent_token) in migration 507.
        if any(row.consent_token == subscription.consent_token for row in conn.rows.values()):
            raise SubscriptionError("SUBSCRIPTION_CONFLICT", "duplicate token", status_code=409)
        conn.rows[subscription.subscription_id] = subscription

    async def compare_and_set(self, conn: _Tx, current, updated) -> bool:
        stored = conn.rows.get(current.subscription_id)
        if stored is None or (stored.status, stored.updated_at) != (
            current.status,
            current.updated_at,
        ):
            return False
        conn.rows[current.subscription_id] = updated
        return True

    async def get(self, subscription_id: str):
        return self.rows.get(subscription_id)

    async def lock_for_flow(self, conn: _Tx, subscription_id: str):
        # The committed row as the flow's transaction sees it.
        return conn.rows.get(subscription_id)

    async def list_for_owner(self, owner_user_id: str):
        return [row for row in self.rows.values() if row.owner_user_id == owner_user_id]

    async def has_shopping_subscription(self, owner, subscription_id):
        sub = self.rows.get(str(subscription_id))
        return bool(
            sub
            and sub.owner_user_id == owner
            and sub.grant.scope.startswith("attr.shopping.preferences.")
        )

    async def shopping_page(self, owner, cursor, limit):
        rows = sorted(
            (
                sub
                for sub in self.rows.values()
                if sub.owner_user_id == owner
                and (
                    cursor is None
                    or (sub.created_at, sub.subscription_id) < (cursor[0], str(cursor[1]))
                )
            ),
            key=lambda sub: (sub.created_at, sub.subscription_id),
            reverse=True,
        )
        page = rows[:limit]
        token = (
            f"{page[-1].created_at.isoformat()}|{page[-1].subscription_id}"
            if len(rows) > limit
            else None
        )
        return [s for s in page if s.grant.scope.startswith("attr.shopping.preferences.")], token

    async def flow_page(self, owner, ids, cursor, per_subscription):
        result = []
        for sub_id in ids:
            events = [
                {**event, **event["metadata"]}
                for event in reversed(self.ledger)
                if event["user_id"] == owner
                and event["action"] == SUBSCRIPTION_FLOW
                and event["metadata"]["subscription_id"] == sub_id
                and (cursor is None or event["id"] < cursor)
            ]
            result.extend(events[:per_subscription])
        return result, None

    async def list_due_for_expiry(self, now: datetime, limit: int):
        due = [
            row
            for row in self.rows.values()
            if row.status is SubscriptionStatus.ACTIVE and row.term_ends_at <= now
        ]
        return due[:limit]

    async def latest_grant_event(self, owner_user_id: str, consent_request_id: str):
        matches = [
            event
            for event in self.grant_events
            if event["user_id"] == owner_user_id and event["request_id"] == consent_request_id
        ]
        return matches[-1] if matches else None

    async def flow_events(self, owner_user_id: str):
        return [
            event
            for event in self.ledger
            if event["user_id"] == owner_user_id and event["action"] == SUBSCRIPTION_FLOW
        ]

    def actions(self) -> list[str]:
        return [event["action"] for event in self.ledger]


class FakeLedger:
    def __init__(self, clock: "Clock") -> None:
        self._clock = clock
        self._next_id = 1
        self.mirrored: list[int] = []

    async def append(self, event: dict[str, Any], connection: _Tx) -> LedgerEntry:
        entry = LedgerEntry(event_id=self._next_id, issued_at=int(self._clock().timestamp() * 1000))
        self._next_id += 1
        connection.events.append({**event, "id": entry.event_id, "issued_at": entry.issued_at})
        return entry

    async def mirror(self, event: dict[str, Any], entry: LedgerEntry) -> None:
        self.mirrored.append(entry.event_id)


class Clock:
    def __init__(self, now: datetime) -> None:
        self.now = now

    def __call__(self) -> datetime:
        return self.now


@pytest.fixture
def clock(monkeypatch) -> Clock:
    # The real token primitive reads the wall clock for issuance and expiry.
    # Bind it to the test clock so terms are judged by one time, not two.
    import hushh_mcp.consent.token as token_module

    test_clock = Clock(T0)
    monkeypatch.setattr(
        token_module, "time", SimpleNamespace(time=lambda: test_clock.now.timestamp())
    )
    return test_clock


@pytest.fixture
def store() -> FakeStore:
    store = FakeStore()
    store.grant_events.append(_grant_event())
    return store


@pytest.fixture
def service(store: FakeStore, clock: Clock) -> InformationSubscriptionService:
    # Real token primitive: issue_token / validate_token / revoke_token defaults.
    return InformationSubscriptionService(store, FakeLedger(clock), clock=clock)


def _grant_event(**overrides: Any) -> dict[str, Any]:
    event = {
        "user_id": OWNER,
        "request_id": GRANT_REQUEST,
        "action": "CONSENT_GRANTED",
        "agent_id": SUBSCRIBER,
        "scope": SCOPE,
        "expires_at": None,
    }
    event.update(overrides)
    return event


async def _create(service: InformationSubscriptionService, **overrides: Any):
    kwargs: dict[str, Any] = {
        **GRANT,
        "subscriber_id": SUBSCRIBER,
        "consent_request_id": GRANT_REQUEST,
        "term_ends_at": T0 + timedelta(days=30),
    }
    kwargs.update(overrides)
    return await service.create(OWNER, **kwargs)


async def _refused(coro, code: str) -> SubscriptionError:
    with pytest.raises(SubscriptionError) as caught:
        await coro
    assert caught.value.code == code
    return caught.value


# ---- the four-part grant ------------------------------------------------------


@pytest.mark.parametrize(
    "missing",
    ["piece_ref", "scope", "cadence", "term_ends_at", "price_amount_cents", "price_currency"],
)
async def test_create_refuses_a_grant_missing_any_part(service, store, missing):
    await _refused(_create(service, **{missing: None}), "SUBSCRIPTION_GRANT_INCOMPLETE")
    assert store.rows == {} and store.ledger == []


@pytest.mark.parametrize(
    "changed",
    [
        {"piece_ref": "pkm:financial/transactions"},
        {"scope": "attr.health.*"},
        {"cadence": "weekly"},
        {"price_amount_cents": 999},
        {"price_currency": "EUR"},
    ],
)
async def test_renewal_under_a_changed_grant_is_refused(service, store, changed):
    created = await _create(service)
    await _refused(
        service.renew(OWNER, created.subscription_id, **{**GRANT, **changed}),
        "SUBSCRIPTION_GRANT_CHANGED",
    )
    assert store.rows[created.subscription_id] == created
    assert SUBSCRIPTION_RENEWED not in store.actions()


async def test_owner_cannot_subscribe_to_their_own_information(service, store):
    await _refused(_create(service, subscriber_id=OWNER), "SUBSCRIPTION_SELF_SUBSCRIBE")
    assert store.rows == {}


# ---- issued only under a live consent grant ------------------------------------


@pytest.mark.parametrize(
    "grant_events",
    [
        [],
        [_grant_event(), _grant_event(action="REVOKED")],
        [_grant_event(agent_id="agent_other")],
        [_grant_event(scope="attr.health.*")],
        [_grant_event(expires_at=int(T0.timestamp() * 1000))],
    ],
    ids=["no-grant", "revoked-later", "other-subscriber", "scope-not-covered", "grant-expired"],
)
async def test_create_refuses_without_a_live_consent_grant(service, store, grant_events):
    store.grant_events = grant_events
    await _refused(_create(service), "SUBSCRIPTION_GRANT_NOT_LIVE")
    assert store.rows == {} and store.ledger == []


async def test_create_issues_a_backing_token_and_writes_the_ledger(service, store):
    created = await _create(service)

    valid, _, token = validate_token(created.consent_token, SCOPE)
    assert valid
    assert (token.user_id, token.agent_id) == (OWNER, SUBSCRIBER)
    assert token.expires_at == int(created.term_ends_at.timestamp() * 1000)
    assert store.actions() == [SUBSCRIPTION_CREATED]
    event = store.ledger[0]
    assert event["metadata"]["subscription_id"] == created.subscription_id
    assert event["metadata"]["consent_request_id"] == GRANT_REQUEST
    # The grant's request_id column stays clean so existing grant readers are undisturbed.
    assert event["request_id"] is None
    assert created.consent_token not in json.dumps(event)


# ---- no flow without a live subscription ---------------------------------------


async def test_flow_is_authorized_and_logged_under_a_live_subscription(service, store):
    created = await _create(service)
    entry = await service.authorize_flow(created.subscription_id, created.consent_token)
    assert store.ledger[-1]["id"] == entry.event_id
    assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_FLOW]


async def test_flow_is_refused_without_a_live_subscription(service, store, clock):
    created = await _create(service)
    await _refused(
        service.authorize_flow("unknown", created.consent_token), "SUBSCRIPTION_NOT_FOUND"
    )
    await _refused(
        service.authorize_flow(created.subscription_id, "HCT:forged"), "SUBSCRIPTION_TOKEN_INVALID"
    )

    later = await _create(
        service, term_starts_at=T0 + timedelta(days=1), term_ends_at=T0 + timedelta(days=9)
    )
    await _refused(
        service.authorize_flow(later.subscription_id, later.consent_token),
        "SUBSCRIPTION_NOT_STARTED",
    )
    # One subscription's token never opens another's flow.
    clock.now = T0 + timedelta(days=2)
    await _refused(
        service.authorize_flow(created.subscription_id, later.consent_token),
        "SUBSCRIPTION_TOKEN_INVALID",
    )
    # The owner revoking the consent grant underneath stops the flow too.
    store.grant_events.append(_grant_event(action="REVOKED"))
    await _refused(
        service.authorize_flow(created.subscription_id, created.consent_token),
        "SUBSCRIPTION_GRANT_NOT_LIVE",
    )
    assert SUBSCRIPTION_FLOW not in store.actions()


async def test_a_colliding_token_is_refused_without_revoking_the_live_one(service, store):
    # Tokens carry no nonce: same subscriber, scope, term end and millisecond
    # (the fixed test clock) yield the same string. The second grant must fail
    # without harming the first.
    first = await _create(service)

    await _refused(_create(service, piece_ref="pkm:other"), "SUBSCRIPTION_CONFLICT")

    assert validate_token(first.consent_token, SCOPE)[0] is True
    await service.authorize_flow(first.subscription_id, first.consent_token)
    assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_FLOW]


# ---- revocation ----------------------------------------------------------------


async def test_revocation_stops_the_flow_revokes_the_token_and_is_final(service, store):
    created = await _create(service)
    await service.authorize_flow(created.subscription_id, created.consent_token)

    revoked = await service.revoke(OWNER, created.subscription_id)

    assert revoked.status is SubscriptionStatus.REVOKED and revoked.revoked_at is not None
    assert validate_token(created.consent_token, SCOPE)[:2] == (False, "Token has been revoked")
    await _refused(
        service.authorize_flow(created.subscription_id, created.consent_token),
        "SUBSCRIPTION_REVOKED",
    )
    await _refused(service.renew(OWNER, created.subscription_id, **GRANT), "SUBSCRIPTION_REVOKED")
    await _refused(service.revoke(OWNER, created.subscription_id), "SUBSCRIPTION_REVOKED")
    assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_FLOW, SUBSCRIPTION_REVOKED]


async def test_only_the_owner_can_change_a_subscription(service, store):
    created = await _create(service)
    for attempt in (
        service.revoke("mallory", created.subscription_id),
        service.renew("mallory", created.subscription_id, **GRANT),
        service.revoke(SUBSCRIBER, created.subscription_id),
    ):
        error = await _refused(attempt, "SUBSCRIPTION_NOT_FOUND")
        assert error.status_code == 404
    assert store.rows[created.subscription_id] == created
    assert store.actions() == [SUBSCRIPTION_CREATED]
    assert await service.list_for_owner("mallory") == []


# ---- expiry ----------------------------------------------------------------------


async def test_expiry_sweep_ends_the_flow(service, store, clock):
    created = await _create(service, term_ends_at=T0 + timedelta(hours=1))
    clock.now = T0 + timedelta(hours=1)

    assert await service.expire_due() == 1
    assert await service.expire_due() == 0

    assert store.rows[created.subscription_id].status is SubscriptionStatus.EXPIRED
    await _refused(
        service.authorize_flow(created.subscription_id, created.consent_token),
        "SUBSCRIPTION_EXPIRED",
    )
    assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_EXPIRED]


async def test_flow_after_the_term_ran_out_expires_it_on_the_ledger_first(service, store, clock):
    created = await _create(service, term_ends_at=T0 + timedelta(hours=1))
    clock.now = T0 + timedelta(hours=2)

    await _refused(
        service.authorize_flow(created.subscription_id, created.consent_token),
        "SUBSCRIPTION_EXPIRED",
    )
    assert store.rows[created.subscription_id].status is SubscriptionStatus.EXPIRED
    assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_EXPIRED]


# ---- renewal ---------------------------------------------------------------------


async def test_renewal_extends_by_one_cadence_and_replaces_the_token(service, store, clock):
    created = await _create(service, term_ends_at=datetime(2027, 1, 31, tzinfo=timezone.utc))

    renewed = await service.renew(OWNER, created.subscription_id, **GRANT)

    # Calendar month, clamped to the month's last day.
    assert renewed.term_ends_at == datetime(2027, 2, 28, tzinfo=timezone.utc)
    assert renewed.term_starts_at == created.term_starts_at
    assert validate_token(created.consent_token, SCOPE)[0] is False
    await _refused(
        service.authorize_flow(created.subscription_id, created.consent_token),
        "SUBSCRIPTION_TOKEN_INVALID",
    )
    await service.authorize_flow(created.subscription_id, renewed.consent_token)


async def test_renewal_from_expired_regrants_the_same_grant_from_now(service, store, clock):
    created = await _create(service, cadence="daily", term_ends_at=T0 + timedelta(days=1))
    clock.now = T0 + timedelta(days=5)

    renewed = await service.renew(OWNER, created.subscription_id, **{**GRANT, "cadence": "daily"})

    assert renewed.status is SubscriptionStatus.ACTIVE and renewed.expired_at is None
    assert (renewed.term_starts_at, renewed.term_ends_at) == (
        clock.now,
        clock.now + timedelta(days=1),
    )
    # The silent run-out is recorded before the renewal.
    assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_EXPIRED, SUBSCRIPTION_RENEWED]


async def test_a_once_subscription_does_not_renew(service, store):
    created = await _create(service, cadence="once")
    await _refused(
        service.renew(OWNER, created.subscription_id, **{**GRANT, "cadence": "once"}),
        "SUBSCRIPTION_NOT_RENEWABLE",
    )
    assert Cadence.ONCE.advance(T0) is None


# ---- audit and transparency ----------------------------------------------------


async def test_every_transition_and_flow_is_on_the_ledger(service, store, clock):
    first = await _create(service, term_ends_at=T0 + timedelta(hours=1))
    second = await _create(service)
    await service.authorize_flow(first.subscription_id, first.consent_token)
    renewed = await service.renew(OWNER, second.subscription_id, **GRANT)
    await service.revoke(OWNER, second.subscription_id)
    clock.now = T0 + timedelta(hours=1)
    await service.expire_due()

    assert store.actions() == [
        SUBSCRIPTION_CREATED,
        SUBSCRIPTION_CREATED,
        SUBSCRIPTION_FLOW,
        SUBSCRIPTION_RENEWED,
        SUBSCRIPTION_REVOKED,
        SUBSCRIPTION_EXPIRED,
    ]
    assert all(event["user_id"] == OWNER for event in store.ledger)
    assert len({event["token_id"] for event in store.ledger}) == len(store.ledger)
    ledger_text = json.dumps(store.ledger)
    for token in (first.consent_token, second.consent_token, renewed.consent_token):
        assert token not in ledger_text


async def test_transparency_report_shows_what_flowed_to_whom_when_under_what_grant(
    service, store, clock
):
    created = await _create(service)
    clock.now = T0 + timedelta(minutes=5)
    await service.authorize_flow(created.subscription_id, created.consent_token)

    report = await service.transparency_report(OWNER)

    assert len(report) == 1
    assert "consent_token" not in report[0]["subscription"]
    assert report[0]["flows"] == [
        {
            "event_id": store.ledger[-1]["id"],
            "what": {"scope": SCOPE, "piece_ref": GRANT["piece_ref"]},
            "to_whom": SUBSCRIBER,
            "when": clock.now.isoformat(),
            "under_grant": GRANT_REQUEST,
        }
    ]
    assert await service.transparency_report("someone_else") == []


# ---- routes ------------------------------------------------------------------------


def _route_client(store, clock):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.middleware import require_vault_owner_token
    from api.routes import subscriptions as routes

    app = FastAPI()
    app.include_router(routes.router)
    service = InformationSubscriptionService(store, FakeLedger(clock), clock=clock)
    app.dependency_overrides[routes._service] = lambda: service
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": OWNER}
    return TestClient(app), service


@pytest.mark.parametrize("environment", ["uat", "production", ""])
async def test_issuing_is_closed_outside_dev_while_owner_controls_stay_open(
    store, clock, monkeypatch, environment
):
    monkeypatch.setenv("ENVIRONMENT", environment)
    client, service = _route_client(store, clock)
    existing = await _create(service)

    body = {**GRANT, "subscriber_id": SUBSCRIBER, "consent_request_id": GRANT_REQUEST}
    assert client.post("/api/consent/subscriptions", json=body).status_code == 404
    renew = client.post(f"/api/consent/subscriptions/{existing.subscription_id}/renew", json=GRANT)
    assert renew.status_code == 404
    assert len(store.rows) == 1

    assert client.get("/api/consent/subscriptions").status_code == 200
    assert client.get("/api/consent/subscriptions/transparency").status_code == 200
    revoke = client.post(f"/api/consent/subscriptions/{existing.subscription_id}/revoke")
    assert revoke.status_code == 200, revoke.text


def test_routes_require_the_vault_owner_and_take_the_owner_from_the_token(
    store, clock, monkeypatch
):
    monkeypatch.setenv("ENVIRONMENT", "dev")
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.middleware import require_vault_owner_token
    from api.routes import subscriptions as routes

    app = FastAPI()
    app.include_router(routes.router)
    service = InformationSubscriptionService(store, FakeLedger(clock), clock=clock)
    app.dependency_overrides[routes._service] = lambda: service

    unauthenticated = TestClient(app)
    assert unauthenticated.get("/api/consent/subscriptions").status_code == 401

    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": OWNER}
    client = TestClient(app)
    body = {
        **GRANT,
        "subscriber_id": SUBSCRIBER,
        "consent_request_id": GRANT_REQUEST,
        "term_ends_at": (T0 + timedelta(days=30)).isoformat(),
    }
    created = client.post("/api/consent/subscriptions", json=body)
    assert created.status_code == 200, created.text
    assert store.rows[created.json()["subscription"]["subscription_id"]].owner_user_id == OWNER

    smuggled = client.post("/api/consent/subscriptions", json={**body, "owner_user_id": "x"})
    assert smuggled.status_code == 422

    missing_price = client.post(
        "/api/consent/subscriptions", json={**body, "price_amount_cents": None}
    )
    assert missing_price.status_code == 400
    assert missing_price.json()["detail"]["code"] == "SUBSCRIPTION_GRANT_INCOMPLETE"

    listed = client.get("/api/consent/subscriptions").json()["subscriptions"]
    assert len(listed) == 1 and "consent_token" not in listed[0]

    revoked = client.post(f"/api/consent/subscriptions/{listed[0]['subscription_id']}/revoke")
    assert revoked.status_code == 200, revoked.text
    assert revoked.json()["backing_grant"]["consent_request_id"] == GRANT_REQUEST
    assert revoked.json()["backing_grant"]["active"] is True


# ---- limits --------------------------------------------------------------------


async def test_price_has_an_upper_limit(service, store):
    await _refused(
        _create(service, price_amount_cents=MAX_PRICE_AMOUNT_CENTS + 1),
        "SUBSCRIPTION_PRICE_INVALID",
    )
    assert store.rows == {}
    created = await _create(service, price_amount_cents=MAX_PRICE_AMOUNT_CENTS)
    assert created.grant.price_amount_cents == MAX_PRICE_AMOUNT_CENTS


@pytest.mark.parametrize("cadence", [c.value for c in Cadence])
async def test_term_has_an_upper_limit_per_cadence(service, store, cadence):
    limit = Cadence(cadence).max_term
    await _refused(
        _create(service, cadence=cadence, term_ends_at=T0 + limit + timedelta(seconds=1)),
        "SUBSCRIPTION_TERM_TOO_LONG",
    )
    assert store.rows == {}
    created = await _create(service, cadence=cadence, term_ends_at=T0 + limit)
    assert created.term_ends_at == T0 + limit


async def test_a_daily_subscription_cannot_run_for_ten_years(service, store):
    await _refused(
        _create(service, cadence="daily", term_ends_at=T0 + timedelta(days=3650)),
        "SUBSCRIPTION_TERM_TOO_LONG",
    )


async def test_early_renewals_cannot_stack_a_term_past_the_limit(service, store):
    grant = {**GRANT, "cadence": "daily"}
    created = await _create(service, **grant, term_ends_at=T0 + Cadence.DAILY.max_term)
    await _refused(
        service.renew(OWNER, created.subscription_id, **grant), "SUBSCRIPTION_TERM_TOO_LONG"
    )
    assert store.rows[created.subscription_id] == created
    assert SUBSCRIPTION_RENEWED not in store.actions()


# ---- revoke against a flow in progress -----------------------------------------


async def test_a_revoke_landing_during_a_flow_check_stops_that_flow(service, store, monkeypatch):
    created = await _create(service)
    checked = service._require_live_grant

    async def revoke_mid_check(*args, **kwargs):
        # The owner's revoke commits after the flow's first checks passed.
        await checked(*args, **kwargs)
        await service.revoke(OWNER, created.subscription_id)

    monkeypatch.setattr(service, "_require_live_grant", revoke_mid_check)
    await _refused(
        service.authorize_flow(created.subscription_id, created.consent_token),
        "SUBSCRIPTION_REVOKED",
    )
    assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_REVOKED]


async def test_a_renewal_landing_during_a_flow_check_refuses_the_old_token(
    service, store, clock, monkeypatch
):
    created = await _create(service)
    checked = service._require_live_grant

    async def renew_mid_check(*args, **kwargs):
        await checked(*args, **kwargs)
        monkeypatch.setattr(service, "_require_live_grant", checked)
        clock.now += timedelta(seconds=1)
        await service.renew(OWNER, created.subscription_id, **GRANT)

    monkeypatch.setattr(service, "_require_live_grant", renew_mid_check)
    await _refused(
        service.authorize_flow(created.subscription_id, created.consent_token),
        "SUBSCRIPTION_TOKEN_INVALID",
    )
    assert SUBSCRIPTION_FLOW not in store.actions()


# ---- the grant behind a revoked subscription -----------------------------------


async def test_revoke_tells_the_owner_the_backing_grant_is_still_active(service, store):
    created = await _create(service)
    revoked = await service.revoke(OWNER, created.subscription_id)

    backing = await service.backing_grant(revoked)
    assert backing["consent_request_id"] == GRANT_REQUEST
    assert backing["active"] is True and "still active" in backing["message"]
    assert store.ledger[-1]["metadata"]["backing_grant_active"] is True


async def test_revoke_reports_a_backing_grant_that_already_ended(service, store):
    created = await _create(service)
    store.grant_events.append(_grant_event(action="REVOKED"))
    revoked = await service.revoke(OWNER, created.subscription_id)

    backing = await service.backing_grant(revoked)
    assert backing["active"] is False and "no longer active" in backing["message"]
    assert store.ledger[-1]["metadata"]["backing_grant_active"] is False


# ---- migration and release manifest --------------------------------------------


def _ddl(sql: str) -> str:
    return re.sub(r"--.*?$", "", sql, flags=re.MULTILINE)


def test_migration_is_registered_with_a_rollback():
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    name = MIGRATION.name
    assert name in manifest["ordered_migrations"]
    assert name in manifest["groups"]["pkm"]
    assert manifest["rollback_migrations"][name] == f"rollback/{ROLLBACK.name}"
    assert "DROP TABLE IF EXISTS public.information_subscriptions" in ROLLBACK.read_text()


def test_migration_creates_only_the_subscription_table_and_never_touches_connections():
    ddl = _ddl(MIGRATION.read_text(encoding="utf-8"))
    assert re.findall(r"CREATE TABLE IF NOT EXISTS ([\w.]+)", ddl) == [
        "public.information_subscriptions"
    ]
    assert re.findall(r"ALTER TABLE ([\w.]+)", ddl) == ["public.information_subscriptions"]
    for connection_table in ("connections", "connection_requests", "trusted_connections"):
        assert not re.search(rf"\b{connection_table}\b", ddl)
    assert "ENABLE ROW LEVEL SECURITY" in ddl
    for column in ("piece_ref", "scope", "cadence", "price_amount_cents", "consent_request_id"):
        assert re.search(rf"\b{column}\b[^,\n]*NOT NULL", ddl), column


async def test_an_ended_subscription_never_reads_as_active_to_its_owner(service, store, clock):
    created = await _create(service)
    clock.now = created.term_ends_at

    listed = await service.list_for_owner(OWNER)
    report = await service.transparency_report(OWNER)

    assert [item.owner_view()["status"] for item in listed] == ["expired"]
    assert report[0]["subscription"]["status"] == "expired"
    # Reading changes nothing: the row and the ledger wait for the recorded expiry.
    assert store.rows[created.subscription_id].status is SubscriptionStatus.ACTIVE
    assert store.actions() == [SUBSCRIPTION_CREATED]


@pytest.mark.parametrize("revoke", [False, True])
async def test_late_recording_preserves_the_expiry_seen_by_the_owner(service, store, clock, revoke):
    created = await _create(service)
    clock.now = created.term_ends_at + timedelta(hours=2)
    (before,) = await service.list_for_owner(OWNER)
    assert before.expired_at == created.term_ends_at
    if revoke:
        await service.revoke(OWNER, created.subscription_id)
        assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_EXPIRED, SUBSCRIPTION_REVOKED]
    else:
        assert await service.expire_due() == 1
        assert store.actions() == [SUBSCRIPTION_CREATED, SUBSCRIPTION_EXPIRED]
    saved = store.rows[created.subscription_id]
    assert saved.expired_at == before.expired_at
    assert saved.updated_at == clock.now


async def test_shopping_subscription_workflow(store, clock, monkeypatch):
    """A shopping choice, a consent grant, and a paid settlement are independent."""
    from api.middleware import require_vault_owner_token
    from api.routes.one import shopping_comparison as shopping

    client, service = _route_client(store, clock)
    client.app.include_router(shopping.router)
    client.app.dependency_overrides[shopping.subscription_service] = lambda: service
    monkeypatch.setattr(shopping, "shopping_comparison_enabled", lambda: True)
    scope = "attr.shopping.preferences.product"
    store.grant_events.append(_grant_event(scope=scope, request_id="product-grant"))
    shopping_sub = await _create(
        service, scope=scope, consent_request_id="product-grant", piece_ref="preference:product"
    )
    unrelated = await _create(service)
    for _ in range(5):
        await service.authorize_flow(shopping_sub.subscription_id, shopping_sub.consent_token)

    url = "/api/one/shopping/subscriptions"
    response = client.get(url)
    assert response.status_code == 200 and "no-store" in response.headers["cache-control"]
    (row,) = response.json()["report"]
    assert row["subscription"]["subscription_id"] == shopping_sub.subscription_id
    assert row["flows"][0]["to_whom"] == SUBSCRIBER
    assert len(row["flows"]) == 3 and row["next_flow_cursor"] == row["flows"][2]["event_id"]
    flow_path = f"{url}/{shopping_sub.subscription_id}/flows"
    next_flows = client.get(flow_path, params={"cursor": row["next_flow_cursor"]}).json()
    assert len(next_flows["flows"]) == 2 and next_flows["next_cursor"] is None
    assert next_flows["flows"][0]["event_id"] < row["next_flow_cursor"]
    for invalid_cursor in ("bad", "9999-12-31T23:59:59-04:00|" + str(shopping_sub.subscription_id)):
        assert client.get(url, params={"cursor": invalid_cursor}).status_code == 422
    assert client.get(url, params={"limit": 41}).status_code == 422
    assert client.get(f"{url}/{unrelated.subscription_id}/flows").status_code == 404
    assert "consent_token" not in response.text and "earnings" not in row
    assert client.post(f"{url}/{unrelated.subscription_id}/stop").status_code == 404
    stop = f"{url}/{shopping_sub.subscription_id}/stop"
    client.app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "other-owner"}
    assert client.get(url).json() == {"report": [], "next_cursor": None}
    assert client.get(flow_path).status_code == 404
    assert client.post(stop).status_code == 404
    client.app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": OWNER}
    assert client.post(stop).json()["subscription"]["status"] == "revoked"
    assert client.post(stop).json()["backing_grant"]["active"] is True
    assert sum(e["action"] == SUBSCRIPTION_REVOKED for e in store.ledger) == 1
    await _refused(
        service.authorize_flow(shopping_sub.subscription_id, shopping_sub.consent_token),
        "SUBSCRIPTION_REVOKED",
    )
    del client.app.dependency_overrides[require_vault_owner_token]
    assert client.get(url).status_code == 401 and client.post(stop).status_code == 401
