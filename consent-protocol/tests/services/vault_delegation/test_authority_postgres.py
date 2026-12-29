"""SQL authority exercises with synthetic actors, independent connections and fixed time."""

import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from dataclasses import replace
from secrets import token_bytes
from threading import Barrier, Event
from types import SimpleNamespace
from uuid import uuid4

import psycopg2
import pytest
from psycopg2 import sql
from psycopg2.extensions import make_dsn, parse_dsn
from sqlalchemy.engine import make_url

from hushh_mcp.services.vault_delegation.authority import DurableDelegationEngine
from hushh_mcp.services.vault_delegation.contracts import (
    MAX_REFUSALS,
    Connection,
    DelegationError,
    Purpose,
    Scope,
    State,
)
from hushh_mcp.services.vault_delegation.repository import PostgresRepository, SQLiteRepository
from tests.helpers.isolated_postgres import is_isolated_command_url


@pytest.fixture
def case(tmp_path, monkeypatch):
    for name in ("DEPLOY_ENV", "_DEPLOY_ENV", "ENVIRONMENT", "APP_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    return SimpleNamespace(
        path=tmp_path / "authority.sqlite",
        now=1_700_000_000,
        signing_key=token_bytes(32),
        audit_key=token_bytes(32),
        scope=Scope(uuid4(), uuid4(), uuid4(), uuid4(), Purpose.SIGN_IN, "https://portal.example"),
    )


@contextmanager
def _open(case, **overrides):
    options = dict(
        signing_key=case.signing_key,
        audit_key=case.audit_key,
        clock=lambda: case.now,
        connection=lambda owner, requester: Connection(
            owner, requester, case.scope.connection_id, True, True
        ),
    )
    repo = case.connect() if hasattr(case, "connect") else SQLiteRepository(case.path)
    with closing(repo) as repository:
        yield DurableDelegationEngine(repository=repository, **{**options, **overrides})


def _request(engine, scope):
    engine.repository.save_credential_origin(scope.owner_id, scope.credential_id, scope.origin)
    return engine.request(request_id=uuid4(), requester_id=scope.requester_id, scope=scope)


def _approve(engine, review):
    return engine.approve(
        owner_id=review.scope.owner_id, reviewed=review, unlocked=True, confirmed=True
    )


def _use(engine, lease, operation_id):
    return engine.consume(
        lease_id=lease.lease_id,
        requester_id=lease.scope.requester_id,
        scope=lease.scope,
        custody_verified=True,
        operation_id=operation_id,
    )


def _get(engine, lease):
    return engine.get(owner_id=lease.scope.owner_id, request_id=lease.request_id)


@pytest.fixture(params=["sqlite", "postgres"])
def persisted(case, request):
    if request.param == "sqlite":
        yield case
        return
    configured = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not configured:
        pytest.skip("Use the isolated command-test PostgreSQL runner")
    target = make_url(configured)
    if not is_isolated_command_url(target):
        pytest.fail("PostgreSQL test target is not an admitted disposable service")
    url = target.set(drivername="postgresql").render_as_string(hide_password=False)
    name = "vault_test_" + uuid4().hex
    with closing(psycopg2.connect(url)) as admin:
        with admin, admin.cursor() as cur:
            cur.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(name)))
            cur.execute(sql.SQL("SET LOCAL search_path TO {}").format(sql.Identifier(name)))
            cur.execute(PostgresRepository.reference_schema())
        try:
            case.dsn = make_dsn(url, options=f"-c search_path={name}")
            case.connect = lambda: PostgresRepository(case.dsn)
            yield case
        finally:
            with admin, admin.cursor() as cur:
                cur.execute(sql.SQL("DROP SCHEMA {} CASCADE").format(sql.Identifier(name)))


@pytest.mark.parametrize(("limit", "same_operation"), [(1, False), (3, False), (3, True)])
def test_two_authorities_share_one_budget_and_replay_ledger(persisted, limit, same_operation):
    case = persisted
    scope = replace(case.scope, max_uses=limit)
    with _open(case) as setup:
        review = _request(setup, scope)
    with _open(case) as first, _open(case) as second:
        lease = _approve(first, review)
        assert _approve(second, review) == lease
        operations = [uuid4()] * 2 if same_operation else [uuid4(), uuid4()]
        start = Barrier(2, timeout=15)

        def consume(engine, operation):
            start.wait()
            try:
                return _use(engine, lease, operation).used_count
            except DelegationError:
                return 0

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = sorted(pool.map(consume, (first, second), operations))
        expected = 1 if limit == 1 or same_operation else 2
        assert results == ([0, 1] if expected == 1 else [1, 2])
        assert _get(first, lease).used_count == _get(second, lease).used_count == expected

    with _open(case) as restarted:
        # The counted case has spare capacity, so only the persisted operation
        # ledger can reject an earlier successful operation.
        for op in set(operations):
            with pytest.raises(DelegationError):
                _use(restarted, lease, op)
        for count in range(expected + 1, limit + 1):
            assert _use(restarted, lease, uuid4()).used_count == count
        with pytest.raises(DelegationError):
            _use(restarted, lease, uuid4())
        history = restarted.history(owner_id=scope.owner_id)
        assert [row.used_count for row in history if row.event == "consumed"] == list(
            range(1, limit + 1)
        )
        assert [row.event for row in history[:2]] == ["requested", "approved"]
    with _open(case) as final:
        assert final.history(owner_id=scope.owner_id) == history
        assert _get(final, lease).used_count == limit


def test_owner_epoch_fences_existing_workers_pending_reviews_and_reopened_leases(persisted):
    case = persisted
    owner = case.scope.owner_id
    other = replace(case.scope, owner_id=uuid4())
    with _open(case) as worker, _open(case) as revoker:
        pending = _request(worker, case.scope)
        leases = [_approve(worker, _request(worker, case.scope)) for _ in range(3)]
        unaffected = _approve(worker, _request(worker, other))
        assert revoker.revoke_all(owner_id=owner) == 1
        with pytest.raises(DelegationError):
            _use(worker, leases[0], uuid4())
    with _open(case) as restarted:
        with pytest.raises(DelegationError):
            _approve(restarted, pending)
        for lease in leases:
            with pytest.raises(DelegationError):
                _use(restarted, lease, uuid4())
            assert _get(restarted, lease).state is State.REVOKED
        assert _use(restarted, unaffected, uuid4()).used_count == 1
        history = restarted.history(owner_id=owner)
        assert all(row.owner_id == owner for row in history)
        assert [
            row.revocation_epoch for row in history if row.event == "emergency_revoked_all"
        ] == [1]
        fresh = _approve(restarted, _request(restarted, case.scope))
        assert fresh.revocation_epoch == 1
        assert _use(restarted, fresh, uuid4()).used_count == 1
        assert restarted.revoke_all(owner_id=owner) == 2


def test_single_revoke_and_hard_expiry_are_terminal_after_reopen(case):
    owner = case.scope.owner_id
    with _open(case) as engine:
        revoked = _approve(engine, _request(engine, case.scope))
        review = _request(engine, replace(case.scope, max_uses=2))
        active = _approve(engine, review)
        engine.revoke(owner_id=owner, lease_id=revoked.lease_id)
    case.now = active.expires_at - 1
    with _open(case) as engine:
        with pytest.raises(DelegationError):
            _use(engine, revoked, uuid4())
        assert _use(engine, active, uuid4()).used_at == case.now
    case.now += 1
    with _open(case) as engine:
        with pytest.raises(DelegationError):
            _use(engine, active, uuid4())
    with _open(case) as engine:
        assert _get(engine, active).state is State.EXPIRED
        assert _get(engine, revoked).state is State.REVOKED
        with pytest.raises(DelegationError):
            _approve(engine, review)
        events = [row.event for row in engine.history(owner_id=owner)]
        assert events.count("expired") == events.count("revoked") == 1


@pytest.mark.parametrize("key", ["signing_key", "audit_key"])
def test_incorrect_key_cannot_authorize_or_replace_the_history(case, key):
    with _open(case) as engine:
        lease = _approve(engine, _request(engine, case.scope))
        before = engine.history(owner_id=case.scope.owner_id)
    op = uuid4()
    with pytest.raises(DelegationError), _open(case, **{key: token_bytes(32)}) as invalid:
        _use(invalid, lease, op)
    with _open(case) as engine:
        assert engine.history(owner_id=case.scope.owner_id) == before
        assert _use(engine, lease, op).used_count == 1


def test_provider_failure_cannot_reach_storage_or_public_errors(case, caplog):
    canary = "synthetic-private-" + uuid4().hex

    def unavailable(*_):
        raise RuntimeError(canary)

    with _open(case) as engine:
        lease = _approve(engine, _request(engine, case.scope))
    with _open(case, connection=unavailable) as engine:
        with pytest.raises(DelegationError) as failure:
            _use(engine, lease, uuid4())
        assert canary not in str(failure.value)
        assert canary not in repr(engine.history(owner_id=case.scope.owner_id))
    assert canary not in caplog.text
    storage = case.path.read_bytes()
    assert canary.encode() not in storage
    assert case.signing_key not in storage and case.audit_key not in storage


def test_aborted_audit_insert_rolls_back_use_and_replay_marker(case):
    owner = case.scope.owner_id
    operation = uuid4()
    with _open(case) as engine:
        lease = _approve(engine, _request(engine, case.scope))
        before = engine.history(owner_id=owner)
    with closing(sqlite3.connect(case.path)) as db, db:
        db.execute("""CREATE TRIGGER abort_audit AFTER INSERT ON vault_delegation_audit
                      BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END""")
    with _open(case) as engine:
        with pytest.raises(DelegationError):
            _use(engine, lease, operation)
    with closing(sqlite3.connect(case.path)) as db, db:
        db.execute("DROP TRIGGER abort_audit")
    with _open(case) as restarted:
        assert restarted.history(owner_id=owner) == before
        assert _get(restarted, lease).used_count == 0
        assert _use(restarted, lease, operation).used_count == 1
        committed = restarted.history(owner_id=owner)
        assert [row.event for row in committed] == ["requested", "approved", "consumed"]


def test_reopened_history_refuses_modified_audit_records(case):
    owner = case.scope.owner_id
    with _open(case) as engine:
        _approve(engine, _request(engine, case.scope))
        assert len(engine.history(owner_id=owner)) == 2
    with closing(sqlite3.connect(case.path)) as db, db:
        changed = db.execute("UPDATE vault_delegation_audit SET tag=zeroblob(length(tag))")
        assert changed.rowcount == 2
    with pytest.raises(DelegationError), _open(case) as restarted:
        restarted.history(owner_id=owner)


def test_metadata_and_authority_commit_or_rollback_together(persisted):
    case = persisted
    owner = case.scope.owner_id
    with _open(case) as engine:
        with engine._atomic():
            request = _request(engine, case.scope)
            assert engine.repository.put(request, 15)
        with pytest.raises(RuntimeError, match="synthetic"):
            with engine._atomic():
                grant = _approve(engine, request)
                engine.repository.decide(request.request_id, grant, None)
                raise RuntimeError("synthetic")
    with _open(case) as restarted:
        assert restarted.repository.get(request.request_id) == (request, 15)
        assert restarted.repository.pending(request.request_id)
        assert [e.event for e in restarted.history(owner_id=owner)] == ["requested"]
        with restarted._atomic():
            granted = _approve(restarted, request)
            restarted.repository.decide(request.request_id, granted, None)
        assert not restarted.repository.pending(request.request_id)
    with _open(case) as final:
        assert _use(final, granted, uuid4()).used_count == 1
        assert [e.event for e in final.history(owner_id=owner)] == [
            "requested",
            "approved",
            "consumed",
        ]


def test_saved_site_is_required_and_withdrawing_it_ends_use(persisted):
    case = persisted
    scope = replace(case.scope, max_uses=5)
    ids = scope.owner_id, scope.credential_id
    with _open(case) as engine, _open(case) as other:
        ask = dict(request_id=uuid4(), requester_id=scope.requester_id, scope=scope)
        with pytest.raises(DelegationError):
            engine.request(**ask)
        for invalid in ("http://portal.example", "https://*.example", "https://portal.example/a"):
            with pytest.raises(DelegationError):
                engine.repository.save_credential_origin(*ids, invalid)
        engine.repository.save_credential_origin(uuid4(), scope.credential_id, scope.origin)
        with pytest.raises(DelegationError):
            engine.request(**ask)
        lease = _approve(engine, _request(engine, scope))
        assert _use(engine, lease, uuid4()).used_count == 1
        for site in ("https://moved.example", None):
            other.repository.save_credential_origin(*ids, site)
            with pytest.raises(DelegationError):
                _use(engine, lease, uuid4())
        other.repository.save_credential_origin(*ids, scope.origin)
        assert _use(engine, lease, uuid4()).used_count == 2


def test_an_option_cannot_replace_the_saved_site(case):
    with pytest.raises(TypeError), _open(case, credential_origin=lambda *_: case.scope.origin):
        pass


@pytest.mark.parametrize("fault", ["off", "broken", "behind"])
def test_stop_from_another_process_is_ordered_and_survives_faults(persisted, monkeypatch, fault):
    case = persisted
    owner = case.scope.owner_id
    with _open(case) as worker:
        pending, first, second = (_request(worker, case.scope) for _ in range(3))
        first, second = _approve(worker, first), _approve(worker, second)
        clock = {"broken": lambda: 1 / 0, "behind": lambda: case.now - 500}.get(
            fault, lambda: case.now
        )
        with _open(case, clock=clock) as stopper:
            if fault == "off":
                monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "false")
            stopped = stopper.revoke(owner_id=owner, lease_id=first.lease_id)
            assert stopped.state is State.REVOKED
            assert stopper.revoke_all(owner_id=owner) == 1
            monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
        for lease in (first, second):
            with pytest.raises(DelegationError):
                _use(worker, lease, uuid4())
        with pytest.raises(DelegationError):
            _approve(worker, pending)
        assert _get(worker, second).state is State.REVOKED


def test_slow_lookup_in_one_process_never_blocks_a_stop_in_another(persisted):
    case = persisted
    entered, release = Event(), Event()

    def slow(owner, requester):
        entered.set()
        release.wait(15)
        return Connection(owner, requester, case.scope.connection_id, True, True)

    with _open(case) as setup:
        lease = _approve(setup, _request(setup, case.scope))
    with _open(case, connection=slow) as worker, _open(case) as stopper:
        with ThreadPoolExecutor(max_workers=2) as pool:
            attempt = pool.submit(_use, worker, lease, uuid4())
            try:
                assert entered.wait(5)
                stop = pool.submit(stopper.revoke_all, owner_id=case.scope.owner_id)
                assert stop.result(timeout=3) == 1
            finally:
                release.set()
            with pytest.raises(DelegationError):
                attempt.result(timeout=10)


def test_refusal_limit_survives_a_restart(persisted):
    case = persisted
    with _open(case) as engine:
        lease = _approve(engine, _request(engine, case.scope))
    wrong = replace(lease, scope=replace(lease.scope, max_uses=9))
    for _ in range(3):
        with _open(case) as engine:
            for _ in range(MAX_REFUSALS):
                with pytest.raises(DelegationError):
                    _use(engine, wrong, uuid4())
    with _open(case) as engine:
        with pytest.raises(DelegationError):
            _use(engine, lease, uuid4())
        events = [row.event for row in engine.history(owner_id=case.scope.owner_id)]
        assert events == ["requested", "approved", *["refused"] * MAX_REFUSALS]


def test_stricter_server_isolation_cannot_fail_an_emergency_stop(persisted):
    case = persisted
    if not hasattr(case, "connect"):
        pytest.skip("PostgreSQL isolation levels")
    with _open(case) as engine:
        lease = _approve(engine, _request(engine, case.scope))
    strict = make_dsn(
        case.dsn,
        options=parse_dsn(case.dsn)["options"] + " -c default_transaction_isolation=serializable",
    )
    with _open(case) as writer:
        case.connect = lambda: PostgresRepository(strict)
        with _open(case) as stopper, ThreadPoolExecutor(max_workers=1) as pool:
            with writer._atomic():
                writer._now()
                stop = pool.submit(stopper.revoke_all, owner_id=case.scope.owner_id)
                with pytest.raises(TimeoutError):
                    stop.result(timeout=0.5)
            assert stop.result(timeout=5) == 1
        with pytest.raises(DelegationError):
            _use(writer, lease, uuid4())
