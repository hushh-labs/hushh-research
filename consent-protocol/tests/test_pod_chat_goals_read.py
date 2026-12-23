# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""A slow first goals read must finish once, not restart on every chat turn."""

import asyncio
import logging
from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk import pod_chat_memory
from hushh_mcp.services import pod_goals_projection as goals
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog, PodLogFenced

OWNER = {"hushh_id": "pod_a", "owner_user_id": "owner_a"}


def plan(title, revision=1):
    return {"goals": [{"id": "a", "title": title, "revision": revision}]}


@pytest.fixture
def log(tmp_path, monkeypatch):
    monkeypatch.setattr(pod_chat_memory, "_GOALS_GROUNDING_TIMEOUT_SECONDS", 0.05)
    goals._checkpoint.cache_clear()
    pod_chat_memory._GOALS_READS.clear()
    yield PodCommitLog(LocalObjectStore(str(tmp_path)), b"G" * 32, owner_id="pod_a")
    pod_chat_memory._GOALS_READS.clear()
    goals._checkpoint.cache_clear()


def turn(log):
    return pod_chat_memory._hydrate_pod_goals_grounding(
        SimpleNamespace(owner="owner_a", hushh_id="pod_a", log=log)
    )


def hold_folds(log, monkeypatch):
    """Block the history walk until released; count how many walks start."""
    release, starts, fold = asyncio.Event(), [], log.fold_since

    async def slow_fold(cursor, visit):
        starts.append(cursor)
        await release.wait()
        return await fold(cursor, visit)

    monkeypatch.setattr(log, "fold_since", slow_fold)
    return release, starts


async def seed(log, title="Run a race"):
    await goals.write_pod_goals_projection(log, **OWNER, payload=plan(title))
    goals._checkpoint.cache_clear()


async def test_slow_first_read_finishes_and_later_turns_use_it(log, monkeypatch):
    await seed(log)
    release, starts = hold_folds(log, monkeypatch)

    assert await turn(log) == ""
    assert await turn(log) == ""
    assert len(starts) == 1  # the second turn joined the first read

    (read,) = pod_chat_memory._GOALS_READS.values()
    release.set()
    await read
    await asyncio.sleep(0)
    assert not pod_chat_memory._GOALS_READS

    assert "Run a race" in await turn(log)
    assert len(starts) == 2 and starts[1] is not None  # starts from the saved place


async def test_stopping_a_turn_keeps_the_read(log, monkeypatch):
    await seed(log)
    monkeypatch.setattr(pod_chat_memory, "_GOALS_GROUNDING_TIMEOUT_SECONDS", 5)
    release, starts = hold_folds(log, monkeypatch)
    stopped = asyncio.create_task(turn(log))
    while not starts:
        await asyncio.sleep(0)
    stopped.cancel()
    with pytest.raises(asyncio.CancelledError):
        await stopped
    release.set()
    assert "Run a race" in await turn(log)
    assert len(starts) == 1


async def test_a_completed_save_is_never_missed(log, monkeypatch):
    await seed(log, "Old title")
    release, _ = hold_folds(log, monkeypatch)
    assert await turn(log) == ""
    save = asyncio.create_task(
        goals.write_pod_goals_projection(log, **OWNER, payload=plan("New title", 2))
    )
    await asyncio.sleep(0)
    release.set()
    await save
    monkeypatch.setattr(pod_chat_memory, "_GOALS_GROUNDING_TIMEOUT_SECONDS", 5)
    text = await turn(log)
    assert "New title" in text and "Old title" not in text


async def test_owners_do_not_share_a_read(log, monkeypatch):
    await seed(log)
    release, _ = hold_folds(log, monkeypatch)
    assert await turn(log) == ""
    other = SimpleNamespace(owner="owner_b", hushh_id="pod_a", log=log)
    assert await pod_chat_memory._hydrate_pod_goals_grounding(other) == ""
    reads = list(pod_chat_memory._GOALS_READS.values())
    assert len(reads) == 2
    release.set()
    await asyncio.gather(*reads)
    monkeypatch.setattr(pod_chat_memory, "_GOALS_GROUNDING_TIMEOUT_SECONDS", 5)
    assert await pod_chat_memory._hydrate_pod_goals_grounding(other) == ""


async def test_erasure_still_refuses_the_turn(log):
    await seed(log)
    await log.fence_for_erasure(owner_id="pod_a", attempt_id="erase_a")
    with pytest.raises(PodLogFenced):
        await turn(log)


async def test_late_failure_is_logged_by_type_only(log, monkeypatch, caplog):
    async def fails_late(*_args, **_kwargs):
        await asyncio.sleep(0.1)
        raise RuntimeError("private detail")

    monkeypatch.setattr(goals, "read_pod_goals_projection", fails_late)
    with caplog.at_level(logging.INFO, logger=pod_chat_memory.logger.name):
        assert await turn(log) == ""
        await asyncio.sleep(0.15)
    text = caplog.text
    assert "goals_read_finished_late" in text and "outcome=RuntimeError" in text
    assert "private detail" not in text and "owner_a" not in text
