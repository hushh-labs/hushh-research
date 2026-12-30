"""Deterministic asyncio timers for synthetic, in-memory ADK tests."""

import asyncio
from contextlib import asynccontextmanager
from unittest.mock import patch


@asynccontextmanager
async def adk_test_clock():
    """Advance only to the next scheduled timer once runnable work drains.

    These tests use the standard Linux/macOS asyncio selector loop and no external
    I/O. Keep real scheduling, cancellation and timeout handling. Time stands still
    while a worker thread runs, for up to two real seconds, so a slow machine does
    not turn background work into a missed deadline.
    A preempted CI process must not burn simulated model or storage budgets.
    """
    loop = asyncio.get_running_loop()
    now = loop.time()
    selector = loop._selector
    select = selector.select
    run_in_executor = loop.run_in_executor
    working = set()

    def track(*args):
        future = run_in_executor(*args)
        working.add(future)
        future.add_done_callback(working.discard)
        return future

    def poll(timeout=None):
        nonlocal now
        ready = select(0 if timeout is not None else None)
        if not ready and timeout and working:
            ready = select(2)
        if not ready and timeout:
            now += timeout
        return ready

    # Restore both before pytest-asyncio drains the real executor at teardown.
    with (
        patch.object(loop, "time", lambda: now),
        patch.object(selector, "select", poll),
        patch.object(loop, "run_in_executor", track),
    ):
        yield
