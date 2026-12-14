"""Foreground saves must not be blocked by registry or idle push work."""

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from hushh_mcp.services import circle_chat_notifications as circle
from hushh_mcp.services import direct_message_notifications as direct
from hushh_mcp.services.direct_messages_service import _stored_message_content
from hushh_mcp.services.domain_registry_service import DomainRegistryService


@pytest.mark.asyncio
@pytest.mark.parametrize("lazy", [False, True])
async def test_registry_handles_eager_and_lazy_rpc_off_loop_without_duplicate_upsert(lazy):
    owner_thread = threading.get_ident()
    threads = []

    def result():
        threads.append(threading.get_ident())
        return SimpleNamespace(data=[{"auto_register_domain": {"domain_key": "example_business"}}])

    def rpc(*_args):
        threads.append(threading.get_ident())
        return SimpleNamespace(execute=result) if lazy else result()

    service = DomainRegistryService()
    service._db = SimpleNamespace(
        rpc=rpc, table=Mock(side_effect=AssertionError("duplicate upsert"))
    )
    domain = await service.register_domain("example_business", description=None)
    assert domain.domain_key == "example_business"
    assert threads and all(thread != owner_thread for thread in threads)
    service._db.table.assert_not_called()


@pytest.mark.asyncio
async def test_registry_read_executes_off_loop():
    owner_thread = threading.get_ident()
    threads = []
    query = Mock()
    query.select.return_value = query
    query.eq.return_value = query

    def execute():
        threads.append(threading.get_ident())
        return SimpleNamespace(data=[{"domain_key": "professional"}])

    query.execute.side_effect = execute
    service = DomainRegistryService()
    service._db = SimpleNamespace(table=lambda _: query)
    assert (await service.get_domain("professional")).domain_key == "professional"
    assert threads and threads[0] != owner_thread


def test_circle_batch_counts_work_and_keeps_the_drain_bound(monkeypatch):
    dispatch = Mock(side_effect=[True, True, False])
    monkeypatch.setattr(circle, "_dispatch_one", dispatch)
    assert circle.dispatch_circle_chat_pushes() == 2
    assert dispatch.call_count == 3
    dispatch.side_effect = None
    dispatch.return_value = True
    dispatch.reset_mock()
    assert circle.dispatch_circle_chat_pushes() == 20
    assert dispatch.call_count == 20


@pytest.mark.asyncio
@pytest.mark.parametrize("module", [circle, direct])
async def test_idle_push_sweeps_back_off_reset_and_propagate_cancellation(monkeypatch, module):
    owner_thread = threading.get_ident()
    threads = []
    sleeps = []
    results = iter([0, 0, 0, 0, 2, 0, RuntimeError("unavailable"), 0])

    def dispatch():
        threads.append(threading.get_ident())
        result = next(results)
        if isinstance(result, Exception):
            raise result
        return result

    async def sleep(delay):
        sleeps.append(delay)
        if len(sleeps) == 8:
            raise asyncio.CancelledError

    name = "dispatch_circle_chat_pushes" if module is circle else "dispatch_direct_message_pushes"
    monkeypatch.setattr(module, name, dispatch)

    async def wait_for(waiter, timeout):
        waiter.close()
        await sleep(timeout)
        raise TimeoutError

    monkeypatch.setattr(module.asyncio, "wait_for", wait_for)
    if module is circle:
        monkeypatch.setattr(circle, "_wakeup", None)
        monkeypatch.setattr(
            circle,
            "get_db",
            lambda: SimpleNamespace(engine=SimpleNamespace(pool=SimpleNamespace(size=lambda: 2))),
        )
    worker = (
        module.run_circle_chat_push_worker
        if module is circle
        else module.run_direct_message_push_worker
    )
    with pytest.raises(asyncio.CancelledError):
        await worker()
    assert sleeps == [1, 2, 4, 5, 1, 1, 2, 4]
    assert len(threads) == len(sleeps)
    assert all(thread != owner_thread for thread in threads)


@pytest.mark.asyncio
@pytest.mark.parametrize("module", [circle, direct])
async def test_chat_wakeup_drains_full_batches_before_waiting_again(monkeypatch, module):
    wait_for = asyncio.wait_for
    waiting = asyncio.Queue()
    waits = []
    dispatch = Mock(side_effect=[0, 20, 20, 0])

    async def wait_for_wakeup(waiter, timeout):
        waits.append((dispatch.call_count, timeout))
        waiting.put_nowait(dispatch.call_count)
        return await wait_for(waiter, timeout=60)

    monkeypatch.setattr(module.asyncio, "wait_for", wait_for_wakeup)
    monkeypatch.setattr(module, "_wakeup", None)
    name = "dispatch_circle_chat_pushes" if module is circle else "dispatch_direct_message_pushes"
    monkeypatch.setattr(module, name, dispatch)
    monkeypatch.setattr(
        circle,
        "get_db",
        lambda: SimpleNamespace(engine=SimpleNamespace(pool=SimpleNamespace(size=lambda: 2))),
    )
    worker = (
        module.run_circle_chat_push_worker
        if module is circle
        else module.run_direct_message_push_worker
    )
    task = asyncio.create_task(worker())
    try:
        assert await wait_for(waiting.get(), timeout=2) == 1
        wake = (
            module.wake_circle_chat_push_worker
            if module is circle
            else module.wake_direct_message_push_worker
        )
        wake()
        assert await wait_for(waiting.get(), timeout=2) == 4
        assert waits == [(1, 1), (4, 2)]
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


@pytest.mark.asyncio
async def test_direct_push_commit_coalesces_one_grace_wakeup(monkeypatch):
    monkeypatch.setattr(direct, "_wakeup", asyncio.Event())
    monkeypatch.setattr(direct, "_grace_wakeup", None)
    callbacks = []
    handle = Mock()
    loop = asyncio.get_running_loop()
    monkeypatch.setattr(
        loop, "call_later", lambda delay, callback: callbacks.append((delay, callback)) or handle
    )
    for _ in range(100):
        direct.wake_direct_message_push_worker()
    assert direct._wakeup.is_set()
    assert len(callbacks) == 1 and callbacks[0][0] == 2
    direct._wakeup.clear()
    callbacks[0][1]()
    assert direct._wakeup.is_set() and direct._grace_wakeup is None


def test_direct_push_preview_decodes_envelopes():
    voice = _stored_message_content(
        "",
        {
            "name": "Voice message.wav",
            "mimeType": "audio/wav",
            "kind": "audio",
            "size": 32044,
            "durationMs": 1000,
        },
    )
    voice_preview = direct._notification_preview_text(voice)
    assert voice_preview == "Voice message"
    assert "\x1eattachment-v1:" not in voice_preview

    captioned_photo = _stored_message_content(
        "x" * 200,
        {"name": "photo.png", "mimeType": "image/png", "kind": "photo", "size": 128},
    )
    assert direct._notification_preview_text(captioned_photo) == "x" * 160

    photo = _stored_message_content(
        "", {"name": "photo.png", "mimeType": "image/png", "kind": "photo", "size": 128}
    )
    video = _stored_message_content(
        "", {"name": "clip.mp4", "mimeType": "video/mp4", "kind": "video", "size": 256}
    )
    document = _stored_message_content(
        "",
        {"name": "Receipt.pdf", "mimeType": "application/pdf", "kind": "document", "size": 512},
    )
    assert direct._notification_preview_text(photo) == "Photo"
    assert direct._notification_preview_text(video) == "Video"
    assert direct._notification_preview_text(document) == "Receipt.pdf"

    escaped = _stored_message_content("\x1eattachment-v1:not-json", None)
    assert direct._notification_preview_text(escaped) == "\x1eattachment-v1:not-json"
    assert direct._notification_preview_text("Plain text " + "y" * 200) == (
        "Plain text " + "y" * 149
    )


def test_wallet_request_preview_is_safe_and_ordinary_message_preview_is_unchanged(monkeypatch):
    class Cipher:
        def open(self, source):
            return source["content"]

    monkeypatch.setattr(direct, "DirectMessageCipher", Cipher)
    source = {"content": "[wallet-request:secret-id]"}
    assert direct._push_preview_text(source, True) == "A connection requested access to a card"
    assert direct._push_preview_text({"content": "Hello"}, False) == "Hello"
