"""Synthetic senders only. No push service, transport credentials or phone required."""

import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Event
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks

from hushh_mcp.services.vault_delegation.contracts import Lease, Purpose, Scope, State
from hushh_mcp.services.vault_delegation.push_notifications import RequestNotifications
from hushh_mcp.services.vault_delegation.repository import InMemoryRepository


@pytest.fixture
def pending(monkeypatch):
    for name in ("DEPLOY_ENV", "_DEPLOY_ENV", "ENVIRONMENT", "APP_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("VAULT_DELEGATION_ENABLED", "true")
    scope = Scope(uuid4(), uuid4(), uuid4(), uuid4(), Purpose.SIGN_IN, "https://portal.example")
    lease = Lease(uuid4(), scope, requested_at=1700000000, revocation_epoch=0)
    repository = InMemoryRepository()
    repository.put(lease, 15)
    return repository, lease


@pytest.mark.asyncio
async def test_background_delivery_uses_stored_owner_and_only_an_opaque_request_id(pending):
    repository, request = pending
    send = Mock(return_value=None)
    notifications = RequestNotifications(repository, send)
    tasks = BackgroundTasks()
    tasks.add_task(notifications.deliver, request.request_id)
    send.assert_not_called()
    await tasks()
    send.assert_called_once_with(request.scope.owner_id, {"request_id": str(request.request_id)})
    assert not repository.pending(request.request_id)
    RequestNotifications(repository, send).deliver(request.request_id)
    send.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("setting", ["VAULT_DELEGATION_ENABLED", "HUSHH_DEPLOY_ENV"])
async def test_switch_is_rechecked_when_queued_task_runs(pending, monkeypatch, setting):
    repository, request = pending
    send = Mock()
    tasks = BackgroundTasks()
    tasks.add_task(RequestNotifications(repository, send).deliver, request.request_id)
    monkeypatch.delenv(setting)
    await tasks()
    send.assert_not_called()
    assert repository.pending(request.request_id)


def test_bad_input_and_transport_failures_do_not_escape_or_consume_retry(pending, caplog, capsys):
    repository, request = pending
    canary = "synthetic-password-" + uuid4().hex
    send = Mock(side_effect=[RuntimeError(canary), None])
    notifications = RequestNotifications(repository, send)
    notifications.deliver({"request_id": request.request_id, "password": canary})
    notifications.deliver(canary)
    notifications.deliver(uuid4())
    send.assert_not_called()
    assert notifications.deliver(request.request_id) is None
    assert repository.pending(request.request_id)
    notifications.deliver(request.request_id)
    assert not repository.pending(request.request_id)
    assert send.call_count == 2
    for call in send.call_args_list:
        assert call.args == (request.scope.owner_id, {"request_id": str(request.request_id)})
        assert canary not in json.dumps(call.args[1])
    out, err = capsys.readouterr()
    assert canary not in caplog.text + out + err


def test_untrusted_or_unavailable_repository_never_supplies_a_push_target(pending, caplog):
    _, request = pending
    canary = "synthetic-credential-" + uuid4().hex
    repository = Mock()
    repository.get.side_effect = [
        RuntimeError(canary),
        (replace(request, request_id=uuid4()), 15),
        (replace(request, state=State.DECLINED), 15),
        (request, 15),
    ]
    repository.pending.return_value = canary
    send = Mock()
    notifications = RequestNotifications(repository, send)
    for _ in range(4):
        notifications.deliver(request.request_id)
    send.assert_not_called()
    repository.delivered.assert_not_called()
    assert canary not in caplog.text


def test_concurrent_duplicate_during_send_returns_without_another_dispatch(pending):
    repository, request = pending
    started, release = Event(), Event()

    def send(owner, payload):
        started.set()
        if not release.wait(10):
            raise TimeoutError

    sender = Mock(side_effect=send)
    notifications = RequestNotifications(repository, sender)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(notifications.deliver, request.request_id)
        try:
            assert started.wait(5)
            pool.submit(notifications.deliver, request.request_id).result(timeout=5)
            sender.assert_called_once()
            assert repository.pending(request.request_id)
        finally:
            release.set()
        first.result(timeout=5)
    assert not repository.pending(request.request_id)
