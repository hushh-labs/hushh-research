"""Saving, changing and removing a reminder does what was asked, once."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.one_adk import tasks_feed_tools as tasks
from hushh_mcp.one_adk import tool_scoping
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.native_chat_output import client_directives
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID

LATER, LATEST = "2099-12-20T09:00:00", "2099-12-21T17:30:00-08:00"
MOVED = f"{STATE_PENDING_DIRECTIVE}:tasks_reschedule"


def _context(owner="owner-1", **state):
    return SimpleNamespace(
        user_id=owner,
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            STATE_USER_ID: owner,
            "hussh:timezone": "Asia/Kolkata",
            **state,
        },
    )


@pytest.fixture
def store():
    port = tasks.InMemoryPodTasksStore()
    port.reschedule_task = AsyncMock(side_effect=port.reschedule_task)
    with tasks.pod_tasks_feed_scope(tasks_port=port):
        yield port


async def _reminder(title="Call the bank", **fields):
    made = await tasks.create_task(title, _context(), due_at=LATER, **fields)
    return made["task"]


@pytest.mark.parametrize("by", ["task_id", "title"])
async def test_a_move_changes_the_time_and_keeps_the_rest(store, by):
    task = await _reminder(notes="Ask about the fee", priority="high")
    context = _context()
    moved = await tasks.reschedule_task(
        task[by].upper() if by == "title" else task[by], LATEST, context
    )
    assert moved["status"] == "ok" and moved["changed"] is True
    assert moved["previous_due_at"] == LATER
    kept = {k: v for k, v in task.items() if k not in {"due_at", "updated_at_ms"}}
    after = await store.get_task("owner-1", task["task_id"])
    assert after["due_at"] == LATEST and {k: after[k] for k in kept} == kept
    # The app gets the same reminder and both times, so it can move it and offer Undo.
    payload = context.state[MOVED]["payload"]
    assert payload["actionId"] == "tasks.reschedule" and payload["taskId"] == task["task_id"]
    assert (payload["previousDueAt"], payload["dueAt"]) == (LATER, LATEST)


async def test_asking_twice_writes_once(store):
    task = await _reminder()
    await tasks.reschedule_task(task["task_id"], LATEST, _context())
    again = await tasks.reschedule_task(task["task_id"], LATEST, _context())
    assert again["status"] == "ok" and again["changed"] is False
    assert store.reschedule_task.await_count == 1
    assert len(await store.list_tasks("owner-1")) == 1


@pytest.mark.parametrize(
    ("due_at", "code"),
    [
        ("", "TASK_DUE_AT_INVALID"),
        ("next week", "TASK_DUE_AT_INVALID"),
        ("2020-01-01", "TASK_DUE_AT_PAST"),
        ("2020-01-01T09:00:00Z", "TASK_DUE_AT_PAST"),
    ],
)
async def test_an_unusable_time_changes_nothing(store, due_at, code):
    task = await _reminder()
    context = _context()
    assert (await tasks.reschedule_task(task["task_id"], due_at, context))["code"] == code
    assert MOVED not in context.state
    store.reschedule_task.assert_not_awaited()


# 20:00 UTC on the 20th is 01:30 on the 21st in Kolkata and 12:00 on the 20th in Los Angeles.
@pytest.mark.parametrize(
    ("due_at", "zone", "passed"),
    [
        ("2026-12-20", "Asia/Kolkata", True),
        ("2026-12-20", "America/Los_Angeles", False),
        ("2026-12-21T01:00:00", "Asia/Kolkata", True),
        ("2026-12-21T02:00:00", "Asia/Kolkata", False),
        ("2026-12-20T19:59:00Z", "Asia/Kolkata", True),
        ("2026-12-20T20:01:00Z", "America/Los_Angeles", False),
        # Without a zone, only a time that has passed everywhere is refused.
        ("2026-12-20", None, False),
        ("2026-12-19", "Not/AZone", True),
    ],
)
def test_past_is_judged_in_the_owners_time_zone(due_at, zone, passed):
    now = datetime(2026, 12, 20, 20, tzinfo=timezone.utc)
    assert tasks._due_has_passed(due_at, zone, now=now) is passed


async def test_only_the_owners_own_open_reminder_moves(store):
    task = await _reminder()
    other = await tasks.reschedule_task(task["task_id"], LATEST, _context("owner-2"))
    assert other["code"] == "TASK_NOT_FOUND"
    voice = await tasks.reschedule_task(
        task["task_id"], LATEST, _context(**{STATE_EXECUTION_SURFACE: "voice"})
    )
    assert voice["code"] == "TASKS_FEED_TYPED_ONLY"
    # The same title twice says which one to nobody.
    await tasks.create_task("Call the bank", _context(), due_at=LATEST)
    assert (await tasks.reschedule_task("call the bank", LATEST, _context()))[
        "code"
    ] == "TASK_NOT_FOUND"
    await tasks.complete_task(task["task_id"], _context())
    done = await tasks.reschedule_task(task["task_id"], LATEST, _context())
    assert done["code"] == "TASK_ALREADY_COMPLETE"
    store.reschedule_task.assert_not_awaited()


async def test_a_move_survives_a_restart_of_the_private_agent(tmp_path):
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    def opened():
        log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"Z" * 32, owner_id="pod-1")
        return tasks.PodCommitLogTasksStore(log, AsyncMock())

    first = opened()
    task = await first.create_task("owner-1", title="Call the bank", due_at=LATER, notes="Fee")
    assert await first.reschedule_task("owner-2", task["task_id"], due_at=LATEST) is None
    await first.reschedule_task("owner-1", task["task_id"], due_at=LATEST)
    [after] = await opened().list_tasks("owner-1")
    assert after["due_at"] == LATEST
    assert (after["title"], after["notes"], after["completed"]) == ("Call the bank", "Fee", False)


def _opened(path):
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    log = PodCommitLog(LocalObjectStore(str(path)), b"Z" * 32, owner_id="pod-1")
    return tasks.PodCommitLogTasksStore(log, AsyncMock())


@pytest.mark.parametrize("private", [False, True])
async def test_a_repeated_request_saves_one_reminder(tmp_path, private):
    port = _opened(tmp_path) if private else tasks.InMemoryPodTasksStore()
    with tasks.pod_tasks_feed_scope(tasks_port=port):
        first, second = await asyncio.gather(
            tasks.create_task("Call the bank", _context(), due_at=LATER),
            tasks.create_task("call  the BANK", _context(), due_at=LATER),
        )
        assert first["task"]["task_id"] == second["task"]["task_id"]
        assert [first["already_saved"], second["already_saved"]] == [False, True]
        # Another time, another note or a finished one is a new reminder.
        await tasks.create_task("Call the bank", _context(), due_at=LATEST)
        noted = await tasks.create_task(
            "Call the bank", _context(), due_at=LATER, notes="Ask the fee"
        )
        assert noted["already_saved"] is False
        for done in (first, noted):
            await tasks.complete_task(done["task"]["task_id"], _context())
        fresh = await tasks.create_task("Call the bank", _context(), due_at=LATER)
        assert fresh["already_saved"] is False
        assert len(await port.list_tasks("owner-1")) == 4


async def test_a_reminder_can_be_renamed_without_touching_its_time(tmp_path):
    with tasks.pod_tasks_feed_scope(tasks_port=_opened(tmp_path)):
        task = await _reminder("Launch", notes="Old note")
        context = _context()
        changed = await tasks.reschedule_task(
            task["task_id"], "", context, title="Launch review", notes="Bring the deck"
        )
        assert changed["status"] == "ok" and changed["changed"] is True
        payload = context.state[MOVED]["payload"]
        assert (payload["title"], payload["previousTitle"]) == ("Launch review", "Launch")
        assert (payload["notes"], payload["dueAt"]) == ("Bring the deck", None)
    [after] = await _opened(tmp_path).list_tasks("owner-1")
    assert (after["title"], after["notes"], after["due_at"]) == (
        "Launch review",
        "Bring the deck",
        LATER,
    )


async def test_a_reminder_the_owner_removed_leaves_ones_own_list(store):
    task = await _reminder()
    read = _context()
    read.invocation_id = None  # Not provably the owner's own words, so a card asks first.
    asked = await tasks.propose_remove_task(task["task_id"], read)
    assert asked["status"] == "confirmation_required"
    assert await store.get_task("owner-1", task["task_id"])
    own = _context()
    own.invocation_id = "turn-1"
    assert (await tasks.propose_remove_task(task["task_id"], own))["status"] == (
        "running_after_reply"
    )
    assert await store.list_tasks("owner-1") == []


async def test_the_app_receives_the_move_and_one_can_reach_the_tool(store):
    from google.adk.events import Event, EventActions

    task = await _reminder()
    context = _context()
    await tasks.reschedule_task(task["task_id"], LATEST, context)
    event = Event(author="one", actions=EventActions(state_delta={MOVED: context.state[MOVED]}))
    [shown] = client_directives(event)
    assert shown["payload"]["actionId"] == "tasks.reschedule"
    assert "reschedule_task" in {tool.name for tool in tasks.TasksAndFeedToolset().declared_tools}
    assert "reschedule_task" in tool_scoping.TOOL_FAMILIES["tasks"][1]
