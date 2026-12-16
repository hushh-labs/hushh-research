# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for multi-instance browser pooling and conversation isolation."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from hushh_mcp.services.pod_browser.contracts import BrowserRefused
from hushh_mcp.services.pod_browser.inpod_launcher import PooledInPodBrowserLauncher
from hushh_mcp.services.pod_browser.task_contracts import BrowserTaskRequest
from tests.helpers.pod_browser import (
    Authority,
    Executor,
    binding,
    shared_readiness,
    task_runtime_fixture,
)


@pytest.mark.asyncio
async def test_pooled_launcher_scales_concurrent_slots_and_replaces_fenced_slot():
    ready = shared_readiness()
    authority = Authority(approved=True)
    created_slots: list[SimpleNamespace] = []

    def make_slot(**kwargs):
        slot = SimpleNamespace(
            readiness=kwargs["readiness"],
            _active=None,
            _closed=False,
            closed_calls=0,
        )

        async def launch(bound, **_kw):
            if slot._closed:
                raise BrowserRefused("BROWSER_LAUNCH_UNAVAILABLE")
            if slot._active is not None:
                raise BrowserRefused("BROWSER_BUSY")
            slot._active = bound.task_id
            return Executor()

        async def close():
            slot._closed = True
            slot.closed_calls += 1

        slot.launch = launch
        slot.close = close
        created_slots.append(slot)
        return slot

    pool = PooledInPodBrowserLauncher(
        readiness=ready,
        network_authority=lambda *_a: None,
        open_public_web=True,
        max_concurrent=3,
        slot_factory=make_slot,
    )
    assert len(created_slots) == 1

    # First two concurrent tasks allocate slot 1 and dynamically spawn slot 2.
    exec_a = await pool.launch(
        binding(task_id="browser_" + "a" * 32),
        allowed_origins=(),
        consent=None,
        authority=authority,
    )
    exec_b = await pool.launch(
        binding(task_id="browser_" + "b" * 32),
        allowed_origins=(),
        consent=None,
        authority=authority,
    )
    assert exec_a is not None and exec_b is not None
    assert len(created_slots) == 2

    # Simulate slot 1 getting fenced after a cancelled handshake; pool self-heals.
    created_slots[0]._closed = True
    exec_c = await pool.launch(
        binding(task_id="browser_" + "c" * 32),
        allowed_origins=(),
        consent=None,
        authority=authority,
    )
    assert exec_c is not None
    assert created_slots[0].closed_calls >= 1

    await pool.close()


@pytest.mark.asyncio
async def test_task_runtime_runs_parallel_multi_instance_and_isolates_conversations(monkeypatch):
    fixture = task_runtime_fixture(monkeypatch)
    fixture.runtime._open_public_web = True

    # Start an interactive paused browser in Conversation A.
    snap_a = await fixture.runtime.start(
        fixture.owner,
        BrowserTaskRequest(
            request_id="req_conv_a_initial",
            goal="Open interactive browser in chat A",
            start_paused=True,
            conversation_id="conv_alpha",
        ),
    )
    task_a = fixture.runtime._tasks[snap_a.binding.task_id]
    await task_a.worker
    assert snap_a.conversation_id == "conv_alpha"

    # Conversation B launching a browser spawns an isolated task_id instead of hijacking Conversation A.
    snap_b = await fixture.runtime.start(
        fixture.owner,
        BrowserTaskRequest(
            request_id="req_conv_b_initial",
            goal="Open interactive browser in chat B",
            start_paused=True,
            conversation_id="conv_beta",
        ),
    )
    task_b = fixture.runtime._tasks[snap_b.binding.task_id]
    await task_b.worker
    assert snap_b.binding.task_id != snap_a.binding.task_id
    assert snap_b.conversation_id == "conv_beta"

    # Parallel multi-site comparison (`spawn_new=True`) inside Conversation A allocates a separate concurrent task.
    snap_a_parallel = await fixture.runtime.start(
        fixture.owner,
        BrowserTaskRequest(
            request_id="req_conv_a_parallel",
            goal="Compare flagship phone prices on second store",
            start_paused=True,
            spawn_new=True,
            conversation_id="conv_alpha",
        ),
    )
    task_a_parallel = fixture.runtime._tasks[snap_a_parallel.binding.task_id]
    await task_a_parallel.worker
    assert snap_a_parallel.binding.task_id not in {
        snap_a.binding.task_id,
        snap_b.binding.task_id,
    }

    receipts = await fixture.runtime.list_tasks(fixture.owner)
    by_id = {item.binding.task_id: item.conversation_id for item in receipts}
    assert by_id[snap_a.binding.task_id] == "conv_alpha"
    assert by_id[snap_b.binding.task_id] == "conv_beta"
