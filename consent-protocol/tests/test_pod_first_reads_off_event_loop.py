# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Slow first-time work never runs on the agent's event loop."""

from __future__ import annotations

import sys
import threading
from types import SimpleNamespace

import pytest

from hushh_mcp.operons.finance import fetchers
from hushh_mcp.services import pod_pkm_resolver, pod_storage

pytestmark = pytest.mark.asyncio


async def test_memory_setup_unwraps_the_log_key_off_the_event_loop(monkeypatch):
    loop_thread = threading.current_thread()
    seen: list[threading.Thread] = []

    def resolve_storage():
        seen.append(threading.current_thread())
        return SimpleNamespace(backend_id="null")

    monkeypatch.setattr(pod_storage, "resolve_pod_storage", resolve_storage)
    pod_pkm_resolver.reset_for_tests()

    assert await pod_pkm_resolver._initialize_pod_pkm_store("owner", log=None) is None

    assert seen and seen[0] is not loop_thread


async def test_the_first_yfinance_import_runs_off_the_event_loop(monkeypatch):
    loop_thread = threading.current_thread()
    seen: list[threading.Thread] = []
    module = SimpleNamespace(Ticker=object)

    def import_yfinance():
        seen.append(threading.current_thread())
        return module

    monkeypatch.delitem(sys.modules, "yfinance", raising=False)
    monkeypatch.setattr(fetchers, "_import_yfinance", import_yfinance)

    assert await fetchers._yfinance_module() is module
    assert seen and seen[0] is not loop_thread


async def test_a_loaded_yfinance_is_reused_without_a_thread(monkeypatch):
    module = SimpleNamespace(Ticker=object)
    monkeypatch.setitem(sys.modules, "yfinance", module)
    monkeypatch.setattr(fetchers, "_import_yfinance", lambda: pytest.fail("imported again"))

    assert await fetchers._yfinance_module() is module


async def test_a_missing_yfinance_keeps_its_named_failure(monkeypatch):
    def missing():
        raise ImportError("no yfinance")

    monkeypatch.delitem(sys.modules, "yfinance", raising=False)
    monkeypatch.setattr(fetchers, "_import_yfinance", missing)

    with pytest.raises(RuntimeError, match="yfinance_not_installed"):
        await fetchers._yfinance_module()
