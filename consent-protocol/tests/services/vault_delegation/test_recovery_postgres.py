"""Lost database connections, account erasure and the credential site hook."""

import re
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from threading import Event
from uuid import uuid4

import psycopg2
import pytest
from psycopg2.extensions import make_dsn, parse_dsn

from hushh_mcp.services.vault_delegation.contracts import DelegationError, State
from hushh_mcp.services.vault_delegation.origin_sync import VaultOriginSyncHook
from hushh_mcp.services.vault_delegation.repository import (
    InMemoryRepository,
    PostgresRepository,
    StorageUnavailable,
)
from tests.services.vault_delegation.test_authority_postgres import (
    _approve,
    _get,
    _open,
    _request,
    _use,
    case,  # noqa: F401 - shared fixture
    persisted,  # noqa: F401 - shared fixture
)


@pytest.fixture
def server(persisted):  # noqa: F811
    if not hasattr(persisted, "dsn"):
        pytest.skip("PostgreSQL connections")
    return persisted


def _pid(engine):
    return engine.db.connection.info.backend_pid


def _sever(server, engine):
    """End the server side only. The client learns about it on its next statement."""
    with closing(psycopg2.connect(server.dsn)) as admin, admin, admin.cursor() as cursor:
        cursor.execute("SELECT pg_terminate_backend(%s, 5000)", (_pid(engine),))
        assert cursor.fetchone() == (True,)


@pytest.mark.parametrize("everything", [True, False])
def test_emergency_stop_works_right_after_the_connection_is_lost(server, everything):
    owner = server.scope.owner_id
    with _open(server) as engine, _open(server) as other:
        lease = _approve(engine, _request(engine, server.scope))
        before = _pid(engine)
        _sever(server, engine)
        if everything:
            assert engine.revoke_all(owner_id=owner) == 1
        else:
            stopped = engine.revoke(owner_id=owner, lease_id=lease.lease_id)
            assert stopped.state is State.REVOKED
        assert _pid(engine) != before
        for worker in (engine, other):
            with pytest.raises(DelegationError):
                _use(worker, lease, uuid4())
            assert _get(worker, lease).state is State.REVOKED


def test_every_new_connection_gets_the_same_session_limits(server):
    # A stricter server default must not win, on the first connection or a later one.
    strict = parse_dsn(server.dsn)["options"] + " -c default_transaction_isolation=serializable"
    server.connect = lambda: PostgresRepository(make_dsn(server.dsn, options=strict))
    with _open(server) as engine:
        seen = []
        for _ in range(2):
            with engine.repository._transaction() as db:
                rows = [
                    db.execute(f"SHOW {name}").fetchone()[name]
                    for name in (
                        "transaction_isolation",
                        "idle_in_transaction_session_timeout",
                        "statement_timeout",
                    )
                ]
            seen.append((_pid(engine), rows))
            _sever(server, engine)
        assert seen[0][0] != seen[1][0]
        assert seen[0][1] == seen[1][1] == ["read committed", "5s", "10s"]


@pytest.mark.parametrize("everything", [True, False])
def test_stop_cut_off_halfway_is_finished_on_a_new_connection(server, monkeypatch, everything):
    owner = server.scope.owner_id
    with _open(server) as engine:
        lease = _approve(engine, _request(engine, server.scope))
        append, cuts = engine._audit._append, []

        def cut(record):
            append(record)
            if not cuts:
                cuts.append(record.event)
                _sever(server, engine)

        monkeypatch.setattr(engine._audit, "_append", cut)
        if everything:
            assert engine.revoke_all(owner_id=owner) == 1
        else:
            engine.revoke(owner_id=owner, lease_id=lease.lease_id)
        assert len(cuts) == 1
        with pytest.raises(DelegationError):
            _use(engine, lease, uuid4())
        events = [row.event for row in engine.history(owner_id=owner)]
        # The half-finished first attempt left nothing behind.
        assert events.count(cuts[0]) == 1


def test_use_cut_off_halfway_is_not_repeated_or_counted(server, monkeypatch):
    with _open(server) as engine:
        lease = _approve(engine, _request(engine, replace(server.scope, max_uses=2)))
        append, cuts = engine._audit._append, []

        def cut(record):
            append(record)
            cuts.append(record.event)
            _sever(server, engine)

        operation = uuid4()
        with monkeypatch.context() as patch:
            patch.setattr(engine._audit, "_append", cut)
            with pytest.raises(StorageUnavailable):
                _use(engine, lease, operation)
        assert cuts == ["consumed"]
        assert _get(engine, lease).used_count == 0
        assert _use(engine, lease, operation).used_count == 1


def test_unreachable_database_refuses_use_then_recovers_without_a_restart(server):
    with _open(server) as engine:
        lease = _approve(engine, _request(engine, server.scope))
        _sever(server, engine)
        working, engine.repository._dsn = engine.repository._dsn, "host=127.0.0.1 port=1"
        with pytest.raises(StorageUnavailable) as error:
            engine.revoke_all(owner_id=server.scope.owner_id)
        assert error.value.__cause__ is None and "127.0.0.1" not in repr(error.value)
        with pytest.raises(DelegationError):
            _use(engine, lease, uuid4())
        engine.repository._dsn = working
        assert engine.revoke_all(owner_id=server.scope.owner_id) == 1
        with pytest.raises(DelegationError):
            _use(engine, lease, uuid4())


def test_many_callers_share_one_replacement_connection(server, monkeypatch):
    with _open(server) as engine:
        lease = _approve(engine, _request(engine, server.scope))
        _sever(server, engine)
        opened, connect = [], engine.repository._open
        monkeypatch.setattr(engine.repository, "_open", lambda: opened.append(1) or connect())
        with ThreadPoolExecutor(max_workers=8) as pool:
            states = list(pool.map(lambda _: _get(engine, lease).state, range(24)))
        assert states == [State.APPROVED] * 24 and opened == [1]


def test_closed_repository_never_reconnects(server):
    with _open(server) as engine:
        lease = _approve(engine, _request(engine, server.scope))
    for attempt in (
        lambda: engine.revoke_all(owner_id=server.scope.owner_id),
        lambda: _use(engine, lease, uuid4()),
    ):
        with pytest.raises(DelegationError):
            attempt()
    assert engine.db.connection.closed


def _tables():
    return re.findall(r"CREATE TABLE IF NOT EXISTS (\w+)", PostgresRepository.reference_schema())


def _rows(engine):
    with engine.repository._transaction() as db:
        return {
            table: [dict(row) for row in db.execute(f"SELECT * FROM {table}").fetchall()]  # noqa: S608
            for table in _tables()
        }


def _mentions(rows, *ids):
    return {
        table
        for table, found in rows.items()
        if any(form in str(found) for value in ids for form in (value.hex, str(value)))
    }


def _busy(engine, scope):
    """Leave rows in every table: a use, refusals before and after approval, and a stop."""
    review = _request(engine, scope)
    with pytest.raises(DelegationError):
        engine.approve(owner_id=scope.owner_id, reviewed=review, unlocked=False, confirmed=True)
    engine.repository.put(review, 15)
    lease = _approve(engine, review)
    _use(engine, lease, uuid4())
    with pytest.raises(DelegationError):
        _use(engine, replace(lease, scope=replace(scope, max_uses=9)), uuid4())
    engine.revoke_all(owner_id=scope.owner_id)
    return review, lease


def test_erasing_an_owner_leaves_no_row_in_any_table(persisted):  # noqa: F811
    scope = persisted.scope
    other = replace(scope, owner_id=uuid4(), requester_id=uuid4(), credential_id=uuid4())
    with _open(persisted) as engine:
        review, lease = _busy(engine, scope)
        ids = scope.owner_id, review.request_id, lease.lease_id
        # A table added later must be covered here before this passes again.
        assert _mentions(_rows(engine), *ids) == set(_tables()) - {"vault_delegation_clock"}
        _, kept = _busy(engine, other)
        live = _approve(engine, _request(engine, other))
        for _ in range(2):
            engine.repository.erase_principal(scope.owner_id)
            assert _mentions(_rows(engine), *ids) == set()
        assert _get(engine, kept).used_count == 1
        assert _use(engine, live, uuid4()).used_count == 1
        assert engine.history(owner_id=other.owner_id)
        with pytest.raises(DelegationError):
            _use(engine, lease, uuid4())
        with pytest.raises(DelegationError):
            _get(engine, lease)


def test_erasing_a_requester_ends_their_access_and_keeps_the_owners_history(persisted):  # noqa: F811
    scope = persisted.scope
    with _open(persisted) as engine:
        review = _request(engine, scope)
        engine.repository.put(review, 15)
        lease = _approve(engine, review)
        mine = _approve(engine, _request(engine, replace(scope, requester_id=uuid4())))
        history = engine.history(owner_id=scope.owner_id)
        engine.repository.erase_principal(scope.requester_id)
        assert _mentions(_rows(engine), scope.requester_id) == {"vault_delegation_audit"}
        with pytest.raises(DelegationError):
            _use(engine, lease, uuid4())
        assert engine.history(owner_id=scope.owner_id) == history
        assert _use(engine, mine, uuid4()).used_count == 1


def test_request_already_in_progress_cannot_outlive_erasure(persisted):  # noqa: F811
    scope = persisted.scope
    with _open(persisted) as setup:
        setup.repository.save_credential_origin(scope.owner_id, scope.credential_id, scope.origin)
    checked, erased = Event(), Event()
    with _open(persisted) as engine, _open(persisted) as eraser:
        lookup = engine._credential_origin

        def paused(*ids):
            found = lookup(*ids)
            if not checked.is_set():
                checked.set()
                assert erased.wait(10)
            return found

        engine._credential_origin = paused
        with ThreadPoolExecutor(max_workers=1) as pool:
            asked = pool.submit(
                engine.request, request_id=uuid4(), requester_id=scope.requester_id, scope=scope
            )
            assert checked.wait(5)
            eraser.repository.erase_principal(scope.owner_id)
            erased.set()
            with pytest.raises(DelegationError):
                asked.result(timeout=10)
        assert _mentions(_rows(eraser), scope.owner_id, scope.requester_id) == set()


def test_erasure_waits_for_a_write_that_already_started(persisted):  # noqa: F811
    scope = persisted.scope
    writing, release = Event(), Event()
    with _open(persisted) as engine, _open(persisted) as eraser:
        eraser.repository.save_credential_origin(scope.owner_id, scope.credential_id, scope.origin)
        append = engine._audit._append

        def paused(record):
            append(record)
            writing.set()
            assert release.wait(4)

        engine._audit._append = paused
        with ThreadPoolExecutor(max_workers=2) as pool:
            asked = pool.submit(
                engine.request, request_id=uuid4(), requester_id=scope.requester_id, scope=scope
            )
            try:
                assert writing.wait(5)
                erasing = pool.submit(eraser.repository.erase_principal, scope.owner_id)
                with pytest.raises(TimeoutError):
                    erasing.result(timeout=0.5)
            finally:
                release.set()
            assert asked.result(timeout=10).state is State.REQUESTED
            erasing.result(timeout=10)
        assert _mentions(_rows(eraser), scope.owner_id, scope.requester_id) == set()


def test_erasure_failure_is_reported_and_removes_nothing(persisted, monkeypatch):  # noqa: F811
    from hushh_mcp.services.vault_delegation import repository

    with _open(persisted) as engine:
        _busy(engine, persisted.scope)
        before = _rows(engine)
        monkeypatch.setattr(
            repository,
            "_ERASE_PRINCIPAL",
            (*repository._ERASE_PRINCIPAL, "DELETE FROM missing_table WHERE owner_id=?"),
        )
        with pytest.raises(DelegationError):
            engine.repository.erase_principal(persisted.scope.owner_id)
        assert _rows(engine) == before
        for invalid in (None, str(persisted.scope.owner_id)):
            with pytest.raises(DelegationError):
                engine.repository.erase_principal(invalid)


@pytest.fixture(params=["memory", "durable"])
def store(request, persisted):  # noqa: F811
    if request.param == "memory":
        yield InMemoryRepository()
        return
    with _open(persisted) as engine:
        yield engine.repository


def test_site_hook_publishes_only_a_shared_unlocked_exact_site(store, persisted):  # noqa: F811
    ids = persisted.scope.owner_id, persisted.scope.credential_id
    hook, site = VaultOriginSyncHook(store), persisted.scope.origin
    good = dict(origin=site, shared=True, unlocked=True)
    for change in (
        {"shared": False},
        {"shared": 1},
        {"unlocked": False},
        {"unlocked": "yes"},
        {"origin": None},
        {"origin": "http://portal.example"},
        {"origin": site + "/login?user=name"},
        {"origin": "https://PORTAL.example"},
    ):
        with hook.saving(*ids, **good) as published:
            assert published is True
        assert store.credential_origin(*ids) == site
        # Any change that cannot be published also withdraws the earlier site.
        with hook.saving(*ids, **{**good, **change}) as published:
            assert published is False
        assert store.credential_origin(*ids) is None


def test_site_hook_never_leaves_a_new_password_on_an_old_site(store, persisted):  # noqa: F811
    ids = persisted.scope.owner_id, persisted.scope.credential_id
    hook = VaultOriginSyncHook(store)
    store.save_credential_origin(*ids, "https://old.example")
    with hook.saving(*ids, origin="https://new.example", shared=True, unlocked=True):
        assert store.credential_origin(*ids) is None
    assert store.credential_origin(*ids) == "https://new.example"
    with pytest.raises(RuntimeError, match="vault write failed"):
        with hook.saving(*ids, origin="https://next.example", shared=True, unlocked=True):
            raise RuntimeError("vault write failed")
    assert store.credential_origin(*ids) is None


def test_site_hook_can_only_withdraw_while_the_feature_is_off(store, persisted, monkeypatch):  # noqa: F811
    ids = persisted.scope.owner_id, persisted.scope.credential_id
    hook, site = VaultOriginSyncHook(store), persisted.scope.origin

    def save():
        with hook.saving(*ids, origin=site, shared=True, unlocked=True) as published:
            assert published is False

    for withdraw in (lambda: hook.deleted(*ids), save):
        store.save_credential_origin(*ids, site)
        with monkeypatch.context() as env:
            env.setenv("VAULT_DELEGATION_ENABLED", "false")
            withdraw()
        assert store.credential_origin(*ids) is None


def test_saved_site_from_the_hook_allows_a_request_and_unsharing_ends_use(persisted):  # noqa: F811
    scope = persisted.scope
    ids = scope.owner_id, scope.credential_id
    with _open(persisted) as engine:
        hook = VaultOriginSyncHook(engine.repository)
        with hook.saving(*ids, origin=scope.origin, shared=True, unlocked=True):
            pass
        lease = _approve(
            engine,
            engine.request(request_id=uuid4(), requester_id=scope.requester_id, scope=scope),
        )
        with hook.saving(*ids, origin=scope.origin, shared=False, unlocked=True):
            pass
        with pytest.raises(DelegationError):
            _use(engine, lease, uuid4())
