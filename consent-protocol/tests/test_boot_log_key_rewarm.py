"""Restoring the pod's private key at startup must not orphan the cached log key.

Live Dev 2026-12-21: a freshly claimed pod froze its event loop for 1.28 s while
upgrade admission unwrapped the log key through the hub. Startup had already
cached that key off the loop (``resolve_boot_custody``), but
``restore_durable_private_key`` then set ``HUSSH_POD_PRIVATE_KEY``, which is part
of the cache identity, so the next caller missed and unwrapped on the loop.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import pod_custody_port, pod_identity_store
from hushh_mcp.services.byoc_key_custody import resolve_pod_log_key
from hushh_mcp.services.pod_custody_port import CUSTODY_HUB_BROKER

LOG = logging.getLogger(__name__)


class _HubPort:
    """A hub-broker custodian that records which thread paid each unwrap."""

    custody_mode = CUSTODY_HUB_BROKER

    def __init__(self) -> None:
        self.threads: list[int] = []
        self.fail = False

    def resolve_log_key(self) -> bytes:
        self.threads.append(threading.get_ident())
        if self.fail:
            raise RuntimeError("hub custody broker refused DEK unwrap")
        return b"k" * 32


@pytest.fixture
def hub(monkeypatch: pytest.MonkeyPatch) -> _HubPort:
    port = _HubPort()
    monkeypatch.setenv("HUSSH_POD_CUSTODY_MODE", CUSTODY_HUB_BROKER)
    monkeypatch.setenv("HUSSH_ID", "ha1_owner")
    monkeypatch.setenv("HUSSH_POD_PRIVATE_KEY", "")
    monkeypatch.setattr(pod_custody_port, "resolve_key_custody_port", lambda **_: port)
    monkeypatch.setattr(
        pod_identity_store,
        "resolve_durable_private_key_b64",
        AsyncMock(return_value="synthetic-restored-key"),
    )
    return port


async def _boot(dek: bytes | None) -> None:
    """The startup order: boot custody off the loop, then the identity restore."""
    await asyncio.to_thread(resolve_pod_log_key)
    await pod_identity_store.restore_durable_private_key(storage=None, dek=dek, log=LOG)


@pytest.mark.asyncio
async def test_after_startup_the_loop_never_unwraps_the_log_key(hub: _HubPort) -> None:
    await _boot(dek=b"d" * 32)
    unwraps_during_boot = len(hub.threads)

    key = resolve_pod_log_key()  # upgrade admission, on the event loop

    assert key == b"k" * 32
    assert len(hub.threads) == unwraps_during_boot
    assert threading.get_ident() not in hub.threads


@pytest.mark.asyncio
async def test_without_the_rewarm_the_loop_pays_the_unwrap(hub, monkeypatch) -> None:
    """Negative control: the restored key changes the cache identity."""

    async def no_rewarm(_log: logging.Logger) -> None:
        return None

    monkeypatch.setattr(pod_identity_store, "_rewarm_log_key_cache", no_rewarm)
    await _boot(dek=b"d" * 32)

    resolve_pod_log_key()

    assert hub.threads[-1] == threading.get_ident()


@pytest.mark.asyncio
async def test_a_mounted_key_needs_no_second_unwrap(hub, monkeypatch) -> None:
    monkeypatch.setenv("HUSSH_POD_PRIVATE_KEY", "synthetic-mounted-key")

    await _boot(dek=b"d" * 32)
    resolve_pod_log_key()

    assert len(hub.threads) == 1


@pytest.mark.asyncio
async def test_without_boot_custody_nothing_is_unwrapped_early(hub) -> None:
    await pod_identity_store.restore_durable_private_key(storage=None, dek=None, log=LOG)

    assert hub.threads == []


@pytest.mark.asyncio
async def test_a_failed_rewarm_never_changes_the_boot(hub, caplog) -> None:
    await asyncio.to_thread(resolve_pod_log_key)
    hub.fail = True

    with caplog.at_level(logging.WARNING):
        await pod_identity_store.restore_durable_private_key(storage=None, dek=b"d" * 32, log=LOG)

    import os

    assert os.environ["HUSSH_POD_PRIVATE_KEY"] == "synthetic-restored-key"
    assert "pod.log_key_rewarm_failed reason=RuntimeError" in caplog.text
    assert "durable_identity_unavailable" not in caplog.text
