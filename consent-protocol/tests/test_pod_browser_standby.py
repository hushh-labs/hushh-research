"""Giving a finished browser back to One, and closing one nobody uses.

A finished task used to refuse the hand back, so the browser could only wait in the
owner's hands. One now holds it on standby: owner input is refused, no model runs, the
next command continues in the same page, and an idle browser is really shut down.
"""

from __future__ import annotations

import asyncio
import dataclasses
import gc
import weakref

import pytest

from hushh_mcp.services.pod_browser.contracts import BrowserAction, BrowserRefused
from hushh_mcp.services.pod_browser.control import BrowserControl
from hushh_mcp.services.pod_browser.task_contracts import BrowserTaskRequest
from hushh_mcp.services.pod_browser.task_findings import plain_reason
from tests.helpers.pod_browser import (
    Executor,
    approved_task,
    binding,
    control,
    task_runtime_fixture,
)

STANDBY = "BROWSER_AGENT_STANDBY"


class _Model:
    """Finishes each goal at once, after one look at the page."""

    def __init__(self, fixture):
        self.model_name, self.transport = fixture.model.model_name, fixture.model.transport
        self.goals: list[str] = []

    async def run(self, *, control, processing, goal):
        await processing.require()
        await control.require_model_observation()
        await control.execute(
            BrowserAction(
                operation="observe",
                sequence=control.next_sequence,
                control_epoch=control.control_epoch,
            )
        )
        self.goals.append(goal)
        return {"outcome": "completed", "summary": f"Done: {goal}"}


async def _finished(monkeypatch, conversation_id=None):
    """An open browser in the owner's hands with nothing left to do."""
    fixture = task_runtime_fixture(monkeypatch)
    fixture.runtime._open_public_web = True
    model = _Model(fixture)
    fixture.model.run = model.run
    started = await fixture.runtime.start(
        fixture.owner,
        BrowserTaskRequest(
            request_id="req_standby_open",
            goal="Open a browser",
            start_paused=True,
            conversation_id=conversation_id,
        ),
    )
    task = fixture.runtime._tasks[started.binding.task_id]
    await task.worker
    snapshot = await fixture.runtime.read(fixture.owner, task.binding.task_id)
    if snapshot.review is not None:
        await fixture.runtime.confirm_review(
            fixture.owner,
            task.binding.task_id,
            snapshot.review.review_id,
            "synthetic-owner-receipt-" + "x" * 32,
        )
        await task.worker
        snapshot = await fixture.runtime.read(fixture.owner, task.binding.task_id)
    assert (snapshot.control_owner, snapshot.goal_completed) == ("owner", True)
    return fixture, task, snapshot, model


async def _control(fixture, task, operation, epoch):
    return await fixture.runtime.control(fixture.owner, task.binding.task_id, operation, epoch)


async def _command(fixture, task, name, goal):
    """The next chat command; approve its new goal when the owner is asked."""
    await fixture.runtime.start(fixture.owner, BrowserTaskRequest(request_id=name, goal=goal))
    await task.worker
    snapshot = await fixture.runtime.read(fixture.owner, task.binding.task_id)
    if snapshot.review is not None:
        await fixture.runtime.confirm_review(
            fixture.owner,
            task.binding.task_id,
            snapshot.review.review_id,
            "synthetic-owner-receipt-" + "x" * 32,
        )
        await task.worker
        snapshot = await fixture.runtime.read(fixture.owner, task.binding.task_id)
    return snapshot


async def test_a_finished_browser_goes_to_one_and_locks_the_owner_pointer(monkeypatch):
    fixture, task, held, model = await _finished(monkeypatch)
    try:
        given = await _control(fixture, task, "resume", held.control_epoch)
        assert (given.phase, given.code) == ("needs_owner", STANDBY)
        assert given.control_owner == "agent" and given.control_epoch > held.control_epoch
        assert given.goal_completed and given.pause_reason is None
        assert plain_reason(given).startswith("Finished.")
        assert not task.closed and task.worker.done() and model.goals == [], "no model started"
        with pytest.raises(BrowserRefused, match="OWNER_CONTROL_REQUIRED"):
            await fixture.runtime.submit_input(
                fixture.owner,
                task.binding.task_id,
                BrowserAction(
                    operation="click",
                    sequence=given.next_sequence,
                    control_epoch=given.control_epoch,
                    x=1,
                    y=1,
                ),
            )
        # The old epoch cannot be replayed, and nothing may look at the page for a model.
        with pytest.raises(BrowserRefused, match="CONTROL_CHANGED"):
            await _control(fixture, task, "resume", held.control_epoch)
        with pytest.raises(BrowserRefused, match="OBSERVATION_PAUSED"):
            await task.control.require_model_observation()
        taken = await _control(fixture, task, "takeover", given.control_epoch)
        assert taken.control_owner == "owner" and not task.control.held_by_agent
    finally:
        await fixture.runtime.drain()


async def test_the_next_command_uses_the_held_browser_and_returns_to_standby(monkeypatch):
    fixture, task, held, model = await _finished(monkeypatch)
    try:
        await _control(fixture, task, "resume", held.control_epoch)
        for name, goal in (("req_standby_one", "Find hours"), ("req_standby_two", "Find prices")):
            after = await _command(fixture, task, name, goal)
            assert (after.phase, after.code, after.control_owner) == (
                "needs_owner",
                STANDBY,
                "agent",
            )
            assert after.summary == f"Done: {goal}"
        assert model.goals == ["Find hours", "Find prices"]
        assert fixture.launcher.calls == 1, "both commands used the open browser"
        # After a takeover the browser belongs to the owner again, also once work ends.
        await _control(fixture, task, "takeover", after.control_epoch)
        assert (await _command(fixture, task, "req_standby_three", "Find a map")).control_owner == (
            "owner"
        )
    finally:
        await fixture.runtime.drain()


async def test_an_unfinished_task_still_continues_when_given_back(monkeypatch):
    fixture = task_runtime_fixture(monkeypatch)
    running = await approved_task(fixture)
    task = fixture.runtime._tasks[running.binding.task_id]
    try:
        taken = await _control(fixture, task, "takeover", running.control_epoch)
        fixture.model.entered.clear()
        resumed = await _control(fixture, task, "resume", taken.control_epoch)
        assert (resumed.phase, resumed.control_owner) == ("running", "agent")
        assert not task.control.standby
        await asyncio.wait_for(fixture.model.entered.wait(), 2)
    finally:
        await fixture.runtime.drain()


async def test_standby_spends_no_working_time():
    tick = [1000.0]
    held = control(driver=Executor(), bound=binding(expires_at=9000), clock=lambda: tick[0])
    await held.initialize()
    await held.take_control()
    await held.resume_agent(standby=True)
    before = held._active_seconds
    tick[0] += 500
    await held.leave_standby()
    held.require_action_budget("agent")
    tick[0] += 30
    await held.enter_standby()
    tick[0] += 500
    await held.take_control()
    assert held._active_seconds == before + 30


@pytest.mark.parametrize("holder", ["owner", "one"])
async def test_an_idle_browser_is_closed_and_released(monkeypatch, holder):
    fixture, task, held, _ = await _finished(monkeypatch)
    if holder == "one":
        await _control(fixture, task, "resume", held.control_epoch)
    released = weakref.ref(task.control)
    assert isinstance(released(), BrowserControl)
    task.control._last_activity -= 601
    await asyncio.wait_for(task.finished.wait(), 5)
    assert (task.phase, task.code) == ("unavailable", "BROWSER_IDLE_CLOSED")
    assert fixture.driver.calls[-1] == "close"
    assert fixture.admission._states["epoch"].active == 0
    assert task.control is task.worker is task.monitor is None
    for _ in range(3):
        await asyncio.sleep(0)
    gc.collect()
    assert released() is None, "the closed browser and its last screen are freed"


async def test_a_failed_shutdown_is_retried_until_the_browser_is_gone(monkeypatch):
    fixture, task, _, _ = await _finished(monkeypatch)
    failures = [2]
    real_close = fixture.driver.close

    async def flaky_close():
        if failures[0]:
            failures[0] -= 1
            raise BrowserRefused("BROWSER_SHUTDOWN_UNCONFIRMED")
        await real_close()

    fixture.driver.close = flaky_close
    task.control._last_activity -= 601
    await asyncio.wait_for(task.finished.wait(), 8)
    assert task.closed and failures == [0] and fixture.driver.calls[-1] == "close"
    assert fixture.admission._states["epoch"].active == 0


async def test_a_pending_download_is_saved_before_the_browser_is_given_back(monkeypatch):
    from types import SimpleNamespace

    from hushh_mcp.services.pod_browser.downloads import BrowserDownloadOffer

    offer = BrowserDownloadOffer(download_id="a" * 32, name="file", size=1, sha256="b" * 64)
    fixture, task, held, _ = await _finished(monkeypatch)
    try:
        monkeypatch.setattr(
            BrowserControl, "downloads", property(lambda _self: SimpleNamespace(offers=(offer,)))
        )
        with pytest.raises(BrowserRefused, match="DOWNLOAD_PENDING"):
            await fixture.runtime.control(
                fixture.owner, task.binding.task_id, "resume", held.control_epoch
            )
        assert task.control.control_owner == "owner"
    finally:
        monkeypatch.undo()
        await fixture.runtime.drain()


async def test_a_result_in_a_browser_that_stays_open_still_reaches_the_chat(monkeypatch):
    fixture, task, held, _ = await _finished(monkeypatch, "conv_open")
    owner = dataclasses.replace(fixture.owner, conversation_id="conv_open")
    fixture.owner = owner

    async def pending():
        [row] = await fixture.runtime.list_tasks(owner)
        return row.findings_pending

    async def ask(name, goal):
        request = BrowserTaskRequest(request_id=name, goal=goal, conversation_id="conv_open")
        await fixture.runtime.start(owner, request)
        await task.worker
        snapshot = await fixture.runtime.read(owner, task.binding.task_id)
        if snapshot.review is not None:
            await fixture.runtime.confirm_review(
                owner,
                task.binding.task_id,
                snapshot.review.review_id,
                "synthetic-owner-receipt-" + "x" * 32,
            )
            await task.worker

    try:
        await _control(fixture, task, "resume", held.control_epoch)
        assert not await pending(), "an opened browser with no goal has nothing to report"
        for name, goal in (("req_first", "Find the price"), ("req_second", "Find the stock")):
            await ask(name, goal)
            assert task.phase == "needs_owner" and not task.closed
            assert await pending()
            [item] = await fixture.runtime.await_findings(owner, budget_seconds=0)
            assert item.findings == f"Done: {goal}"
            assert not await pending(), "told once"
            assert await fixture.runtime.await_findings(owner, budget_seconds=0) == []
    finally:
        await fixture.runtime.drain()
