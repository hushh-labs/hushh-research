"""Deterministic asyncio timers for synthetic, in-memory ADK tests."""

import asyncio
from contextlib import asynccontextmanager
from unittest.mock import patch


@asynccontextmanager
async def adk_test_clock():
    """Advance only to the next scheduled timer once runnable work drains.

    These tests use the standard Linux/macOS asyncio selector loop, no external
    I/O or executors. Keep real scheduling, cancellation and timeout handling.
    A preempted CI process must not burn simulated model or storage budgets.
    """
    loop = asyncio.get_running_loop()
    now = loop.time()
    selector = loop._selector
    select = selector.select

    def poll(timeout=None):
        nonlocal now
        ready = select(0 if timeout is not None else None)
        if not ready and timeout:
            now += timeout
        return ready

    # Restore both before pytest-asyncio drains the real executor at teardown.
    with patch.object(loop, "time", lambda: now), patch.object(selector, "select", poll):
        yield
