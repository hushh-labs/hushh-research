"""The pod unwraps its log key once per custody identity, never once per request.

Measured live on 2026-12-21: a hub-broker unwrap held a pod's event loop for 1.1 to
1.6 s, and the calendar booking review paid it on every request because nothing kept
the unwrapped key. These tests pin the cache rules: one unwrap per identity, a new
identity (warm-spare claim, other key object) unwraps again, failures are never kept,
concurrent first callers share one unwrap, erasure and an in-flight clear win, and
local env custody or injected dependencies always resolve fresh.
"""

from __future__ import annotations

import hashlib
import inspect
import threading
import time
from dataclasses import dataclass, field

import pytest

from hushh_mcp.services import pod_custody_port
from hushh_mcp.services.byoc_key_custody import (
    derive_memory_key,
    resolve_pod_log_key,
    resolve_pod_memory_key,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_crypto_erase import crypto_erase
from hushh_mcp.services.pod_custody_port import (
    CUSTODY_FLEET_HKDF,
    CUSTODY_HUB_BROKER,
    clear_pod_log_key_cache,
)
from hushh_mcp.services.pod_object_version import ABSENT

OWNER = "ha1_owner"


@dataclass
class _CountingPort:
    """A remote custodian whose every unwrap is counted, like a hub broker round trip."""

    custody_mode: str = CUSTODY_HUB_BROKER
    calls: int = 0
    fail_next: int = 0
    delay: float = 0.0
    during: list = field(default_factory=list)

    def resolve_log_key(self) -> bytes:
        self.calls += 1
        if self.delay:
            time.sleep(self.delay)
        for hook in self.during:
            hook()
        if self.fail_next:
            self.fail_next -= 1
            raise RuntimeError("hub custody broker refused DEK unwrap")
        import os

        owner = (os.getenv("HUSSH_ID") or "").encode()
        obj = (os.getenv("HUSSH_POD_WRAPPED_LOG_KEY_OBJECT") or "").encode()
        return hashlib.sha256(owner + b"|" + obj).digest()

    def resolve_memory_key(self) -> bytes:  # pragma: no cover - the cache derives it
        return derive_memory_key(self.resolve_log_key())


@pytest.fixture
def port(monkeypatch: pytest.MonkeyPatch) -> _CountingPort:
    counting = _CountingPort()
    monkeypatch.setenv("HUSSH_POD_CUSTODY_MODE", CUSTODY_HUB_BROKER)
    monkeypatch.setenv("HUSSH_ID", OWNER)
    monkeypatch.delenv("HUSSH_POD_WRAPPED_LOG_KEY_OBJECT", raising=False)
    monkeypatch.setattr(pod_custody_port, "resolve_key_custody_port", lambda **_: counting)
    return counting


def test_the_second_request_does_not_unwrap_again(port: _CountingPort) -> None:
    first = resolve_pod_log_key()
    assert resolve_pod_log_key() == first
    assert resolve_pod_log_key() == first
    assert port.calls == 1


def test_a_new_owner_or_key_object_is_a_new_identity(
    port: _CountingPort, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = resolve_pod_log_key()
    monkeypatch.setenv("HUSSH_ID", "ha1_someone_else")  # what a warm-spare claim sets
    claimed = resolve_pod_log_key()
    assert claimed != before and port.calls == 2
    monkeypatch.setenv("HUSSH_POD_WRAPPED_LOG_KEY_OBJECT", "keys/other.wrapped")
    resolve_pod_log_key()
    assert port.calls == 3
    monkeypatch.setenv("HUSSH_ID", "ha1_someone_else")
    monkeypatch.delenv("HUSSH_POD_WRAPPED_LOG_KEY_OBJECT")
    assert resolve_pod_log_key() == claimed and port.calls == 3


def test_a_failed_unwrap_is_never_kept(port: _CountingPort) -> None:
    port.fail_next = 1
    with pytest.raises(RuntimeError):
        resolve_pod_log_key()
    key = resolve_pod_log_key()
    assert port.calls == 2
    assert resolve_pod_log_key() == key and port.calls == 2


def test_concurrent_first_callers_share_one_unwrap(port: _CountingPort) -> None:
    port.delay = 0.05
    results: list[bytes] = []
    threads = [
        threading.Thread(target=lambda: results.append(resolve_pod_log_key())) for _ in range(8)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert port.calls == 1
    assert len(results) == 8 and len(set(results)) == 1


def test_a_clear_during_an_unwrap_wins(port: _CountingPort) -> None:
    port.during.append(clear_pod_log_key_cache)  # erasure lands mid-unwrap
    resolve_pod_log_key()
    port.during.clear()
    resolve_pod_log_key()
    assert port.calls == 2  # the in-flight result was not kept


def test_injected_dependencies_always_resolve_fresh(port: _CountingPort) -> None:
    store = object()
    resolve_pod_log_key(store=store)
    resolve_pod_log_key(store=store)
    assert port.calls == 2


def test_local_env_custody_is_not_cached(port: _CountingPort) -> None:
    port.custody_mode = CUSTODY_FLEET_HKDF
    resolve_pod_log_key()
    resolve_pod_log_key()
    assert port.calls == 2


def test_the_memory_key_derives_from_the_cached_log_key(port: _CountingPort) -> None:
    log_key = resolve_pod_log_key()
    assert resolve_pod_memory_key() == derive_memory_key(log_key)
    assert resolve_pod_memory_key() == derive_memory_key(log_key)
    assert port.calls == 1


class _FailingDeletes:
    def __init__(self, inner) -> None:
        self._inner = inner

    def __getattr__(self, name):
        return getattr(self._inner, name)

    async def delete(self, key: str) -> bool:
        raise RuntimeError("pod storage delete unconfirmed")


@pytest.mark.parametrize("deletes_fail", [False, True])
async def test_crypto_erasure_forgets_the_key(
    port: _CountingPort, tmp_path, deletes_fail: bool
) -> None:
    store = LocalObjectStore(str(tmp_path))
    log = PodCommitLog(store, b"S" * 32, owner_id=OWNER)
    await store.put_if_generation("keys/log-key.wrapped", b"wrapped-dek", ABSENT)
    await log.append("memory", {"n": 1})

    async def open_fenced_log() -> PodCommitLog:
        await log.fence_for_erasure(owner_id=OWNER, attempt_id="erase-1")
        return log

    resolve_pod_log_key()
    assert port.calls == 1
    target = _FailingDeletes(store) if deletes_fail else store
    if deletes_fail:
        with pytest.raises(RuntimeError):
            await crypto_erase(
                store=target, owner_id=OWNER, attempt_id="erase-1",
                wrapped_key_object="keys/log-key.wrapped", open_fenced_log=open_fenced_log,
            )  # fmt: skip
    else:
        await crypto_erase(
            store=target, owner_id=OWNER, attempt_id="erase-1",
            wrapped_key_object="keys/log-key.wrapped", open_fenced_log=open_fenced_log,
        )  # fmt: skip
    resolve_pod_log_key()
    assert port.calls == 2  # the destroyed key was not served from memory


def test_a_warm_spare_claim_clears_the_cache_explicitly() -> None:
    from hushh_mcp.services.agent_sandbox import virgin_standby

    launcher = inspect.getsource(virgin_standby._default_asgi_launcher)
    activation = inspect.getsource(virgin_standby.VirginStandbyRuntime)
    assert "clear_pod_log_key_cache()" in launcher
    assert "clear_pod_log_key_cache()" in activation


async def test_the_boot_unwrap_runs_off_the_loop_and_fills_the_cache(
    port: _CountingPort, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Live 2026-12-21: every startup stall was a later step unwrapping again on the loop."""
    import asyncio

    from hushh_mcp.services import pod_storage

    loop_thread = threading.get_ident()
    threads: list[int] = []
    port.during.append(lambda: threads.append(threading.get_ident()))
    monkeypatch.setenv("POD_STORAGE_BACKEND", "commit_log")
    monkeypatch.setattr(pod_storage, "resolve_pod_storage", lambda log_key=None: object())

    _storage, boot_key = await pod_storage.resolve_boot_custody()
    assert threads and threads[0] != loop_thread  # the round trip never ran on the loop
    await asyncio.sleep(0)
    assert resolve_pod_log_key() == boot_key  # Gmail resume, Memory Bank, admission
    assert resolve_pod_memory_key() == derive_memory_key(boot_key)
    assert port.calls == 1
