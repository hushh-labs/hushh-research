"""The connected-apps check starts with the turn, not after the owner's message is saved.

Live Dev 2026-12-21 (#10997): the check took 0.23 to 0.78 s and ran only once
the agent started, after the owner's message was saved, so the first model call
waited for both in sequence. Started at turn setup it overlaps that save. It
still asks once per turn (no cache), so a revoked connection stops next turn.
"""

import asyncio
import time
from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk import agui_turn_timing, workspace_toolsets
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_CONNECTED_WORKSPACE_PROVIDERS,
    prefetch_pod_workspace_providers,
    settle_pod_workspace_providers,
)

pytestmark = pytest.mark.asyncio

_CHECK_SECONDS = 0.2


class _Checks:
    """Fake per-app connection check: slow, counted, Gmail and Calendar connected."""

    def __init__(self, *, fail: bool = False) -> None:
        self.calls = 0
        self.fail = fail
        self.cancelled = False

    async def connected(self, domain: str, _state) -> bool:
        self.calls += 1
        try:
            await asyncio.sleep(_CHECK_SECONDS)
        except asyncio.CancelledError:
            self.cancelled = True
            raise
        if self.fail:
            raise RuntimeError("hub unreachable")
        return domain in {"gmail", "calendar"}


@pytest.fixture
def checks(monkeypatch) -> _Checks:
    fake = _Checks()
    monkeypatch.setattr(workspace_toolsets, "pod_mode", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "one_calendar_enabled", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "one_mail_enabled", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "_pod_provider_connected", fake.connected)
    return fake


def _context() -> SimpleNamespace:
    return SimpleNamespace(state={})


async def _settle_after_save(*, prefetch: bool) -> tuple[float, SimpleNamespace]:
    """Turn setup, a save as long as the check, then the agent's settle callback."""
    context = _context()
    if prefetch:
        with prefetch_pod_workspace_providers({}):
            await asyncio.sleep(_CHECK_SECONDS)  # the owner's message is being saved
            started = time.perf_counter()
            await settle_pod_workspace_providers(context)
    else:
        await asyncio.sleep(_CHECK_SECONDS)
        started = time.perf_counter()
        await settle_pod_workspace_providers(context)
    return time.perf_counter() - started, context


async def test_the_agent_no_longer_waits_for_the_check_after_the_save(checks) -> None:
    waited, context = await _settle_after_save(prefetch=True)

    assert waited < _CHECK_SECONDS / 2
    assert sorted(context.state[STATE_CONNECTED_WORKSPACE_PROVIDERS]) == ["calendar", "gmail"]


async def test_without_the_turn_start_check_the_agent_waits_for_it(checks) -> None:
    """Negative control: the sequential wait the prefetch removes."""
    waited, context = await _settle_after_save(prefetch=False)

    assert waited >= _CHECK_SECONDS * 0.9
    assert sorted(context.state[STATE_CONNECTED_WORKSPACE_PROVIDERS]) == ["calendar", "gmail"]


async def test_the_turn_asks_once_and_every_turn_asks_again(checks) -> None:
    """No cache: revocation still takes effect on the next turn."""
    for turn in range(2):
        with prefetch_pod_workspace_providers({}):
            await settle_pod_workspace_providers(_context())
        assert checks.calls == 4 * (turn + 1)  # four apps, asked once per turn


async def test_a_list_the_caller_already_set_wins_and_nothing_is_asked(checks) -> None:
    context = SimpleNamespace(state={STATE_CONNECTED_WORKSPACE_PROVIDERS: ["drive"]})
    with prefetch_pod_workspace_providers({STATE_CONNECTED_WORKSPACE_PROVIDERS: ["drive"]}):
        await settle_pod_workspace_providers(context)

    assert checks.calls == 0
    assert context.state[STATE_CONNECTED_WORKSPACE_PROVIDERS] == ["drive"]


async def test_a_failed_turn_start_check_is_asked_again_inline(checks) -> None:
    checks.fail = True
    context = _context()
    with prefetch_pod_workspace_providers({}):
        await asyncio.sleep(_CHECK_SECONDS * 1.5)  # the turn-start check has failed
        checks.fail = False
        await settle_pod_workspace_providers(context)

    assert checks.calls == 8
    assert sorted(context.state[STATE_CONNECTED_WORKSPACE_PROVIDERS]) == ["calendar", "gmail"]


async def test_a_turn_that_ends_early_stops_its_check(checks) -> None:
    with prefetch_pod_workspace_providers({}):
        await asyncio.sleep(_CHECK_SECONDS / 4)  # the check is in flight
    await asyncio.sleep(_CHECK_SECONDS / 4)

    assert checks.cancelled is True


async def test_outside_a_pod_nothing_starts(checks, monkeypatch) -> None:
    monkeypatch.setattr(workspace_toolsets, "pod_mode", lambda: False)
    with prefetch_pod_workspace_providers({}):
        await asyncio.sleep(0)

    assert checks.calls == 0


async def test_the_turn_timing_still_records_the_wait(checks, monkeypatch) -> None:
    recorded: list[float] = []
    monkeypatch.setattr(agui_turn_timing, "record_workspace_settle", recorded.append)
    with prefetch_pod_workspace_providers({}):
        await asyncio.sleep(_CHECK_SECONDS)
        await settle_pod_workspace_providers(_context())

    assert len(recorded) == 1 and recorded[0] < _CHECK_SECONDS * 1000 / 2
