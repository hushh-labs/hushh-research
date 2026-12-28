"""Attacks on the lease authority: wrong site, blocked stop, stale or flooded review."""

from contextlib import closing
from dataclasses import replace
from secrets import token_bytes
from threading import Event, Thread
from types import SimpleNamespace
from uuid import uuid4

import pytest

from hushh_mcp.services.vault_delegation.audit import AuditHead, AuditRecord
from hushh_mcp.services.vault_delegation.authority import DurableDelegationEngine
from hushh_mcp.services.vault_delegation.contracts import (
    MAX_PENDING,
    MAX_REFUSALS,
    MAX_SECONDS,
    Connection,
    DelegationError,
    Purpose,
    Scope,
    State,
)
from hushh_mcp.services.vault_delegation.engine import DelegationEngine
from hushh_mcp.services.vault_delegation.repository import SQLiteRepository

SITE = "https://bank.example"


@pytest.fixture(params=["memory", "sqlite"])
def case(request, tmp_path, monkeypatch):
    for name in ("DEPLOY_ENV", "_DEPLOY_ENV", "ENVIRONMENT", "APP_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    scope = Scope(uuid4(), uuid4(), uuid4(), uuid4(), Purpose.SIGN_IN, SITE, 2)
    state = SimpleNamespace(
        now=1700000000,
        scope=scope,
        owner=scope.owner_id,
        peer=Connection(scope.owner_id, scope.requester_id, scope.connection_id, True, True),
        saved={(scope.owner_id, scope.credential_id): SITE},
    )

    def saved(owner, credential):
        return state.saved.get((owner, credential))

    options = dict(
        signing_key=token_bytes(32),
        audit_key=token_bytes(32),
        connection=lambda *_: state.peer,
        clock=lambda: state.now,
    )
    if request.param == "memory":
        state.engine = DelegationEngine(credential_origin=saved, **options)
        yield state
        return
    with closing(SQLiteRepository(tmp_path / "attack.sqlite")) as repository:
        state.engine = DurableDelegationEngine(repository, **options)
        state.engine._credential_origin = saved
        yield state


def ask(case, **scope):
    return case.engine.request(
        requester_id=case.scope.requester_id,
        request_id=uuid4(),
        scope=replace(case.scope, **scope),
    )


def grant(case, reviewed=None):
    return case.engine.approve(
        owner_id=case.owner, reviewed=reviewed or ask(case), unlocked=True, confirmed=True
    )


def use(case, lease):
    return case.engine.consume(
        requester_id=lease.scope.requester_id,
        lease_id=lease.lease_id,
        scope=lease.scope,
        custody_verified=True,
        operation_id=uuid4(),
    )


@pytest.mark.parametrize(
    "scope",
    [
        {"origin": "https://bank.example.attacker.example"},
        {"origin": "https://login.bank.example"},
        {"origin": "https://attacker.example"},
        {"credential_id": uuid4()},
    ],
)
def test_requester_cannot_choose_where_a_credential_is_used(case, scope):
    # The refusal is identical for a wrong site and an unknown credential.
    with pytest.raises(DelegationError, match="^LEASE_UNVERIFIED$"):
        ask(case, **scope)


@pytest.mark.parametrize("saved", [None, "https://moved.example", "HTTPS://BANK.EXAMPLE", 1])
def test_credential_site_is_rechecked_at_approval_and_every_use(case, saved):
    pending, lease = ask(case), grant(case)
    key = (case.owner, case.scope.credential_id)
    case.saved[key] = saved
    with pytest.raises(DelegationError, match="^LEASE_UNVERIFIED$"):
        grant(case, pending)
    with pytest.raises(DelegationError, match="^LEASE_UNVERIFIED$"):
        use(case, lease)
    case.saved[key] = SITE
    assert use(case, lease).used_count == 1


def test_credential_lookup_failure_is_closed_and_opaque(case, caplog):
    lease = grant(case)

    def fail(*_):
        raise RuntimeError("private-vault-canary")

    case.engine._credential_origin = fail
    with pytest.raises(DelegationError, match="^LEASE_UNVERIFIED$") as error:
        use(case, lease)
    assert "canary" not in caplog.text + repr(error.value)
    assert error.value.__cause__ is None


@pytest.mark.parametrize("everything", [True, False])
@pytest.mark.parametrize("fault", ["clock_back", "clock_error", "clock_type", "switched_off"])
def test_owner_can_always_stop_access(case, monkeypatch, everything, fault):
    lease = grant(case)
    start = case.now
    if fault == "clock_back":
        case.now -= 30
    elif fault == "clock_error":
        monkeypatch.setattr(case.engine, "_clock", lambda: 1 / 0)
    elif fault == "clock_type":
        monkeypatch.setattr(case.engine, "_clock", lambda: None)
    else:
        monkeypatch.delenv("VAULT_DELEGATION_ENABLED")
    if everything:
        assert case.engine.revoke_all(owner_id=case.owner) == 1
    else:
        revoked = case.engine.revoke(owner_id=case.owner, lease_id=lease.lease_id)
        assert revoked.state is State.REVOKED
    # Recovering from the fault inside the original window restores nothing.
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    monkeypatch.setattr(case.engine, "_clock", lambda: start + 1)
    with pytest.raises(DelegationError):
        use(case, lease)
    current = case.engine.get(owner_id=case.owner, request_id=lease.request_id)
    assert current.state is State.REVOKED and current.used_count == 0


@pytest.mark.parametrize("provider", ["_connection", "_credential_origin"])
def test_slow_lookup_cannot_delay_or_outlive_an_emergency_stop(case, provider):
    lease = grant(case)
    entered, release, results = Event(), Event(), []
    original = getattr(case.engine, provider)

    def slow(*args):
        entered.set()
        release.wait(10)
        return original(*args)

    setattr(case.engine, provider, slow)

    def attempt():
        try:
            results.append(use(case, lease))
        except DelegationError as error:
            results.append(error.code)

    user = Thread(target=attempt, daemon=True)
    user.start()
    assert entered.wait(5)
    stop = Thread(target=lambda: case.engine.revoke_all(owner_id=case.owner), daemon=True)
    stop.start()
    stop.join(2)
    stopped_in_time = not stop.is_alive()
    release.set()
    user.join(5)
    stop.join(5)
    assert stopped_in_time
    assert results == ["LEASE_UNVERIFIED"]


def test_forgotten_request_cannot_be_approved_later(case):
    old = ask(case)
    case.now += MAX_SECONDS
    with pytest.raises(DelegationError, match="^LEASE_UNVERIFIED$"):
        grant(case, old)
    assert grant(case).state is State.APPROVED


def test_one_person_cannot_flood_an_owner_with_requests(case):
    waiting = [ask(case) for _ in range(MAX_PENDING)]
    with pytest.raises(DelegationError, match="^INVALID_REQUEST$"):
        ask(case)
    # A retry of a waiting request still succeeds, and a decision frees one place.
    again = case.engine.request(
        requester_id=case.scope.requester_id, request_id=waiting[0].request_id, scope=case.scope
    )
    assert again == waiting[0]
    case.engine.decline(owner_id=case.owner, reviewed=waiting[0])
    ask(case)
    case.now += MAX_SECONDS
    ask(case)


def test_repeated_refusals_cannot_bury_the_history(case, monkeypatch):
    lease, other = grant(case), grant(case)
    looked = []
    original = case.engine._connection
    monkeypatch.setattr(
        case.engine, "_connection", lambda *ids: looked.append(ids) or original(*ids)
    )

    def attempt(target, **changes):
        with pytest.raises(DelegationError):
            case.engine.consume(
                requester_id=target.scope.requester_id,
                lease_id=target.lease_id,
                scope=replace(target.scope, **changes),
                custody_verified=True,
                operation_id=uuid4(),
            )

    for _ in range(MAX_REFUSALS * 3):
        attempt(lease, purpose=Purpose.FILL_FORM)
    # The approval stops answering before any lookup, even for a correct attempt.
    attempt(lease)
    assert not looked
    events = [row.event for row in case.engine.history(owner_id=case.owner)]
    assert events.count("refused") == MAX_REFUSALS
    # Another approval is unaffected, and the owner can still stop the noisy one.
    assert use(case, other).used_count == 1
    revoked = case.engine.revoke(owner_id=case.owner, lease_id=lease.lease_id)
    assert revoked.state is State.REVOKED


def test_failed_approvals_do_not_use_up_the_requesters_attempts(case):
    pending = ask(case)
    for _ in range(MAX_REFUSALS + 5):
        with pytest.raises(DelegationError):
            case.engine.approve(
                owner_id=case.owner, reviewed=pending, unlocked=False, confirmed=True
            )
    events = [row.event for row in case.engine.history(owner_id=case.owner)]
    assert events.count("refused") == MAX_REFUSALS
    lease = grant(case, pending)
    assert use(case, lease).used_count == 1


def test_one_requesters_flood_does_not_block_another(case):
    for _ in range(MAX_PENDING):
        ask(case)
    other = replace(case.scope, requester_id=uuid4(), connection_id=uuid4())
    case.peer = Connection(other.owner_id, other.requester_id, other.connection_id, True, True)
    lease = case.engine.request(requester_id=other.requester_id, request_id=uuid4(), scope=other)
    assert lease.state is State.REQUESTED


def test_stopping_finished_access_is_quiet(case):
    lease = grant(case)
    case.now = lease.expires_at
    for _ in range(3):
        ended = case.engine.revoke(owner_id=case.owner, lease_id=lease.lease_id)
        assert ended.state is State.EXPIRED
    events = [row.event for row in case.engine.history(owner_id=case.owner)]
    assert events == ["requested", "approved", "expired"]


def test_metadata_failure_grants_nothing(case):
    def fail(_):
        raise RuntimeError("synthetic")

    pending = ask(case)
    with pytest.raises(RuntimeError):
        case.engine.approve(
            owner_id=case.owner, reviewed=pending, unlocked=True, confirmed=True, record=fail
        )
    with pytest.raises(RuntimeError):
        case.engine.decline(owner_id=case.owner, reviewed=pending, record=fail)
    current = case.engine.get(owner_id=case.owner, request_id=pending.request_id)
    assert current == pending
    assert [row.event for row in case.engine.history(owner_id=case.owner)] == ["requested"]


def test_audit_rows_do_not_print_identifiers_or_tags(case):
    grant(case)
    row = case.engine.history(owner_id=case.owner)[-1]
    head = case.engine._audit.head(case.owner)
    assert type(row) is AuditRecord and type(head) is AuditHead
    printed = repr((row, head))
    for private in (case.owner, case.scope.requester_id, case.scope.credential_id):
        assert str(private) not in printed
    assert repr(row.tag) not in printed and repr(head.tag) not in printed
