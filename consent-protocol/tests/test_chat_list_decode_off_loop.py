"""Opening the chat list must not freeze the Private Pod.

Live Dev, 2026-12-21: ``GET /conversations`` held the pod event loop for 1.48 s and
1.09 s (2 of 2 opens). ``list_sessions`` decrypted and fully parsed every saved
conversation on the loop. Decoding now runs in a worker thread, with the same
results, the same unreadable-row handling and the same errors.
"""

import asyncio
import threading
import time

import pytest
from google.adk.events import Event
from google.genai import types

from hushh_mcp.one_adk import encrypted_session_service
from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from tests.helpers.chat_keys import static_chat_cipher
from tests.test_encrypted_adk_session_service import _Rows

pytestmark = pytest.mark.asyncio

_SLOW_DECODE_SECONDS = 0.2


async def _service_with_chats(monkeypatch: pytest.MonkeyPatch, count: int):
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    rows = _Rows()
    monkeypatch.setattr(service, "_execute", rows.execute)
    for index in range(count):
        session = await service.create_session(
            app_name="one", user_id="owner", session_id=f"chat-{index}"
        )
        await service.append_event(
            session,
            Event(
                author="user",
                timestamp=float(index + 1),
                content=types.Content(role="user", parts=[types.Part(text=f"hello {index}")]),
            ),
        )
    return service


def _record_decode_threads(service, monkeypatch: pytest.MonkeyPatch, delay: float = 0.0):
    threads: list[int] = []
    original = service._decode

    def decode(row, **kwargs):
        threads.append(threading.get_ident())
        if delay:
            time.sleep(delay)  # stands in for decrypt plus a full Session parse
        return original(row, **kwargs)

    monkeypatch.setattr(service, "_decode", decode)
    return threads


async def test_listing_decodes_in_a_worker_thread_with_the_same_results(monkeypatch) -> None:
    service = await _service_with_chats(monkeypatch, 3)
    threads = _record_decode_threads(service, monkeypatch)

    listed = await service.list_sessions(app_name="one", user_id="owner")

    assert sorted(item.id for item in listed.sessions) == ["chat-0", "chat-1", "chat-2"]
    assert all(item.events and item.events[0].content.parts[0].text for item in listed.sessions)
    assert all(getattr(item, "_hushh_revision", 0) >= 1 for item in listed.sessions)
    assert listed.total_count == 3
    assert len(threads) == 3
    assert threading.get_ident() not in threads


async def test_the_pod_keeps_serving_while_the_chat_list_opens(monkeypatch) -> None:
    """The live failure: every other request waited for the whole list to decode."""
    service = await _service_with_chats(monkeypatch, 3)
    _record_decode_threads(service, monkeypatch, delay=_SLOW_DECODE_SECONDS)
    gaps: list[float] = []
    stop = asyncio.Event()

    async def heartbeat() -> None:
        last = time.perf_counter()
        while not stop.is_set():
            await asyncio.sleep(0.01)
            now = time.perf_counter()
            gaps.append(now - last)
            last = now

    beat = asyncio.create_task(heartbeat())
    await asyncio.sleep(0.02)
    await service.list_sessions(app_name="one", user_id="owner")
    stop.set()
    await beat

    # Three slow decodes take about 0.6 s; the loop never waits for even one.
    assert max(gaps) < _SLOW_DECODE_SECONDS, max(gaps)


async def test_an_unreadable_chat_is_still_skipped_and_counted(monkeypatch, caplog) -> None:
    service = await _service_with_chats(monkeypatch, 2)
    original = service._decode

    def decode(row, *, session_id, **kwargs):
        if session_id == "chat-1":
            raise encrypted_session_service.ChatKeyMismatchError("did not open")
        return original(row, session_id=session_id, **kwargs)

    monkeypatch.setattr(service, "_decode", decode)
    caplog.set_level("WARNING", logger=encrypted_session_service.__name__)

    listed = await service.list_sessions(app_name="one", user_id="owner")

    assert [item.id for item in listed.sessions] == ["chat-0"]
    assert listed.total_count == 1
    assert any("unreadable_records count=1" in r.getMessage() for r in caplog.records)


async def test_a_history_that_will_not_open_still_raises(monkeypatch) -> None:
    service = await _service_with_chats(monkeypatch, 2)

    def decode(row, **kwargs):
        raise encrypted_session_service.ChatKeyMismatchError("did not open")

    monkeypatch.setattr(service, "_decode", decode)

    with pytest.raises(encrypted_session_service.ChatKeyMismatchError):
        await service.list_sessions(app_name="one", user_id="owner")


async def test_an_empty_history_needs_no_worker_thread(monkeypatch) -> None:
    monkeypatch.setenv("APP_SIGNING_KEY", "a" * 32)
    service = EncryptedAdkSessionService(static_chat_cipher())
    monkeypatch.setattr(service, "_execute", _Rows().execute)
    calls: list[object] = []
    monkeypatch.setattr(
        encrypted_session_service.asyncio, "to_thread", lambda *a, **k: calls.append(a)
    )

    listed = await service.list_sessions(app_name="one", user_id="owner")

    assert listed.sessions == [] and calls == []
