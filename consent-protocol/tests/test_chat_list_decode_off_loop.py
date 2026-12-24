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


async def test_pod_bounded_limit_decodes_only_window_and_preserves_older_main_off_loop(
    tmp_path, monkeypatch
) -> None:
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from api.routes.one import pod_agent_chat
    from hushh_mcp.one_adk.pod_adk_session_repository import (
        PodAdkSessionProjection,
        PodAdkSessionRepository,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"p" * 32, owner_id="HA1perf")
    projection = PodAdkSessionProjection(owner_id="owner", hushh_id="HA1perf", log=log)

    def make_service() -> EncryptedAdkSessionService:
        return EncryptedAdkSessionService(
            static_chat_cipher(),
            repository=PodAdkSessionRepository(projection=projection, require_access=AsyncMock()),
        )

    seed_service = make_service()
    scope = {"app_name": "hussh_one", "user_id": "owner"}
    # Seed Main as the OLDEST session followed by 25 newer secondary sessions.
    seed_service.request_main_chat(user_id="owner", session_id="main-oldest")
    await seed_service.create_session(**scope, session_id="main-oldest")
    for idx in range(25):
        await seed_service.create_session(**scope, session_id=f"chat-{idx:02}")

    # 1. Cold bounded list(limit=5) finds older Main off the event loop and warms chat_role_cache.
    cold = make_service()
    cold_threads = _record_decode_threads(cold, monkeypatch, delay=0.01)
    gaps: list[float] = []
    stop = asyncio.Event()

    async def heartbeat() -> None:
        last = time.perf_counter()
        while not stop.is_set():
            await asyncio.sleep(0.005)
            now = time.perf_counter()
            gaps.append(now - last)
            last = now

    beat = asyncio.create_task(heartbeat())
    await asyncio.sleep(0.01)
    owner = SimpleNamespace(owner="owner", sessions=cold, prepare_first_reply=lambda: None)
    cold_result = await pod_agent_chat.conversations("owner", limit=5, owner=owner)
    stop.set()
    await beat

    assert threading.get_ident() not in cold_threads
    assert max(gaps) < 0.12, max(gaps)
    assert cold_result["total_count"] == 26
    assert cold_result["focused_count"] == 25
    assert len(cold_result["conversations"]) == 5
    assert any(
        row["id"] == "main-oldest" and row["is_main_chat"] is True
        for row in cold_result["conversations"]
    )

    # 2. Warm bounded list(limit=5) decodes ONLY the top 5 rows + 1 older Main (6 total, not 26!).
    warm = make_service()
    warm_threads = _record_decode_threads(warm, monkeypatch)
    warm_owner = SimpleNamespace(owner="owner", sessions=warm, prepare_first_reply=lambda: None)
    warm_result = await pod_agent_chat.conversations("owner", limit=5, owner=warm_owner)
    assert threading.get_ident() not in warm_threads
    assert len(warm_threads) == 6
    assert any(
        row["id"] == "main-oldest" and row["is_main_chat"] is True
        for row in warm_result["conversations"]
    )

    # 3. When Main is updated and inside the newest window, even a cold-cache pod decodes ONLY limit rows.
    main_doc = await seed_service.get_session(**scope, session_id="main-oldest")
    assert main_doc is not None
    await seed_service.append_event(
        main_doc,
        Event(
            author="user",
            timestamp=time.time(),
            content=types.Content(role="user", parts=[types.Part(text="Fresh main turn")]),
        ),
    )
    projection.chat_role_cache = None  # simulate fresh pod boot
    recent_main_reader = make_service()
    recent_threads = _record_decode_threads(recent_main_reader, monkeypatch)
    recent_owner = SimpleNamespace(
        owner="owner", sessions=recent_main_reader, prepare_first_reply=lambda: None
    )
    recent_result = await pod_agent_chat.conversations("owner", limit=5, owner=recent_owner)
    assert threading.get_ident() not in recent_threads
    assert len(recent_threads) == 5
    assert any(
        row["id"] == "main-oldest" and row["is_main_chat"] is True
        for row in recent_result["conversations"]
    )
