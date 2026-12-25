"""Goals saves must share verified history across request-local logs."""

import asyncio
import logging
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from api.routes.one import pod_goals_plan as route
from hushh_mcp.services import pod_goals_projection as goals
from hushh_mcp.services import sandbox_timing
from hushh_mcp.services.pod_commit_log import (
    LocalObjectStore,
    PodCommitLog,
    PodLogConflict,
    PodLogFenced,
    PodLogTampered,
)
from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND

OWNER = {"hushh_id": "pod_a", "owner_user_id": "owner_a"}


def plan(revision):
    return {"goals": [{"id": "a", "title": "Train", "revision": revision}]}


@pytest.fixture
def fresh(tmp_path):
    store = LocalObjectStore(str(tmp_path))
    return lambda: PodCommitLog(store, b"G" * 32, owner_id="pod_a", open_lease_seconds=60)


async def test_route_folds_once_then_only_verifies_new_records(fresh, monkeypatch):
    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner_a"))
    monkeypatch.setattr(route, "_hushh_id", lambda: "pod_a")
    monkeypatch.setattr(route, "_log", fresh)
    log = fresh()
    await log.append(
        POD_CONFIG_RECORD_KIND, {"hushh_id": "pod_a", "config": {"session_only_lockdown": True}}
    )
    for _ in range(12):
        await log.append("other", {})
    store = log.object_store
    get = AsyncMock(wraps=store.get)
    monkeypatch.setattr(store, "get", get)
    first = await route.put_pod_goals_plan(plan(1))
    assert first["sessionOnlyLockdown"]
    assert get.await_count <= 15  # 13 historical records, predecessor, new tail
    get.reset_mock()
    second = await route.put_pod_goals_plan(plan(2))
    assert second["sessionOnlyLockdown"]
    read = await route.get_pod_goals_plan()
    assert read["goals"][0]["revision"] == 2
    assert get.await_count <= 3
    assert await goals.read_pod_goals_projection(fresh(), **OWNER, background=True) == (None, 0)
    assert get.await_count <= 3


@pytest.mark.parametrize("outcome", ["success", "cancel_fold", "fold_fenced", "final_fenced"])
async def test_snapshot_timing_only_reports_verified_phases(fresh, monkeypatch, caplog, outcome):
    await goals.write_pod_goals_projection(fresh(), **OWNER, payload=plan(1))
    log = fresh()
    caplog.set_level(logging.INFO, logger=sandbox_timing.__name__)
    await goals.read_goals_snapshot(fresh(), **OWNER)
    assert not [record for record in caplog.records if record.name == sandbox_timing.__name__]

    for _ in range(5):
        await log.append("other", {})
    if outcome == "cancel_fold":
        monkeypatch.setattr(log, "fold_since", AsyncMock(side_effect=asyncio.CancelledError()))
    elif outcome == "fold_fenced":
        monkeypatch.setattr(log, "fold_since", AsyncMock(side_effect=PodLogFenced()))
    elif outcome == "final_fenced":
        # Verify the tail first so the fold itself needs no remote erasure recheck.
        await goals.read_goals_snapshot(fresh(), **OWNER)
        monkeypatch.setattr(log, "require_open", AsyncMock(side_effect=[None, PodLogFenced()]))

    request_id = "edge_" + "a" * 32
    token = sandbox_timing.bind_pod_request(request_id)
    try:
        if outcome == "success":
            saved = await goals.read_goals_snapshot(log, **OWNER)
            assert saved.plan is not None and saved.plan.goals[0].title == "Train"
        else:
            error = asyncio.CancelledError if outcome == "cancel_fold" else PodLogFenced
            with pytest.raises(error):
                await goals.read_goals_snapshot(log, **OWNER)
    finally:
        sandbox_timing.reset_pod_request(token)

    events = [r for r in caplog.records if r.name == sandbox_timing.__name__]
    expected = ["goals_lock_wait"]
    if outcome in ("success", "final_fenced"):
        expected.append("goals_fold")
    if outcome == "success":
        expected.append("goals_access_complete")
    assert [r.args[1] for r in events] == expected
    for event in events:
        message = event.getMessage()
        assert request_id in message and "elapsed_ms=" in message and "records=-" in message
        assert all(value not in message for value in (*OWNER.values(), "Train"))


async def test_fresh_log_refuses_stale_writes_and_preserves_clear(fresh):
    await goals.write_pod_goals_projection(fresh(), **OWNER, payload=plan(2))
    with pytest.raises(PodLogConflict):
        await goals.write_pod_goals_projection(fresh(), **OWNER, payload=plan(1))
    await goals.clear_pod_goals_projection(fresh(), **OWNER, now_ms=123)
    await fresh().append("other", {})
    assert await goals.read_pod_goals_projection(fresh(), **OWNER) == (
        goals.PodGoalsPlanPayload(),
        123,
    )


async def test_warm_read_rejects_rollback_and_fence(fresh):
    await goals.write_pod_goals_projection(fresh(), **OWNER, payload=plan(1))
    log = fresh()
    store = log.object_store
    before = await store.get(log.HEAD)
    await log.append("other", {})
    await goals.read_pod_goals_projection(fresh(), **OWNER)
    after = await store.get(log.HEAD)
    assert await store.put_if_generation(
        log.HEAD, before, (await store.get_with_generation(log.HEAD))[1]
    )
    with pytest.raises(PodLogTampered):
        await goals.read_pod_goals_projection(fresh(), **OWNER)
    assert await store.put_if_generation(
        log.HEAD, after, (await store.get_with_generation(log.HEAD))[1]
    )
    await log.fence_for_erasure(owner_id="pod_a", attempt_id="erase_a")
    with pytest.raises(PodLogFenced):
        await goals.write_pod_goals_projection(fresh(), **OWNER, payload=plan(1))


async def test_conflicting_clear_cannot_be_undone_by_a_late_put(fresh, monkeypatch):
    from fastapi import HTTPException

    log = fresh()
    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner_a"))
    monkeypatch.setattr(route, "_hushh_id", lambda: "pod_a")
    monkeypatch.setattr(route, "_log", lambda: log)
    initial = await route.put_pod_goals_plan(plan(1))
    append = log.append

    async def racing_append(*args, **kwargs):
        await goals.clear_pod_goals_projection(fresh(), **OWNER, now_ms=456)
        return await append(*args, **kwargs)

    monkeypatch.setattr(log, "append", racing_append)
    stale = {**plan(2), "expected_plan_revision": initial["planRevision"]}
    for _ in range(2):
        with pytest.raises(HTTPException) as refused:
            await route.put_pod_goals_plan(stale)
        assert refused.value.status_code == 409
    read = await route.get_pod_goals_plan()
    assert read["goals"] == [] and read["recordedAtMs"] == 456
    assert read["planRevision"] != initial["planRevision"]


async def test_retry_unrelated_conflict_rechecks_policy_and_key(fresh, monkeypatch):
    log = fresh()
    append = log.append
    attempts = 0

    async def racing_append(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            await fresh().append(
                POD_CONFIG_RECORD_KIND,
                {
                    "hushh_id": "pod_a",
                    "config": {"background_prep_enabled": False},
                },
            )
        return await append(*args, **kwargs)

    monkeypatch.setattr(log, "append", racing_append)
    saved, appended = await goals.save_goals_snapshot(log, **OWNER, payload=plan(1))
    assert appended and not saved.config.background_prep_enabled
    assert await goals.read_pod_goals_projection(fresh(), **OWNER, background=True) == (None, 0)
    wrong_key = PodCommitLog(log.object_store, b"B" * 32, owner_id="pod_a")
    with pytest.raises(PodLogTampered):
        await goals.read_pod_goals_projection(wrong_key, **OWNER)
    assert (await goals.read_pod_goals_projection(fresh(), **OWNER))[0] == saved.plan


@pytest.mark.parametrize("lost", ["goals", "tasks", "clear"])
async def test_legacy_put_requires_revision_for_destructive_replacement(fresh, monkeypatch, lost):
    from fastapi import HTTPException

    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner_a"))
    monkeypatch.setattr(route, "_hushh_id", lambda: "pod_a")
    monkeypatch.setattr(route, "_log", fresh)
    assert (await route.put_pod_goals_plan(plan(1)))["updated"]
    combined = {**plan(2), "tasks": [{"id": "a", "title": "Run"}]}
    assert (await route.put_pod_goals_plan(combined))["updated"]
    assert not (await route.put_pod_goals_plan(combined))["updated"]
    if lost == "clear":
        await route.delete_pod_goals_plan()
        legacy = combined
    else:
        legacy = {**combined, lost: []}
    before = await route.get_pod_goals_plan()
    with pytest.raises(HTTPException) as refused:
        await route.put_pod_goals_plan(legacy)
    assert refused.value.status_code == 409
    assert refused.value.detail["code"] == "GOALS_PLAN_REVISION_REQUIRED"
    assert "expected_plan_revision" in refused.value.detail["message"]
    assert await route.get_pod_goals_plan() == before
    result = await route.put_pod_goals_plan(
        {**legacy, "expected_plan_revision": before["planRevision"]}
    )
    assert result["updated"] and result["planRevision"] != before["planRevision"]


async def test_legacy_put_cannot_fall_back_to_an_unconditional_save(fresh, monkeypatch):
    from fastapi import HTTPException

    monkeypatch.setattr(route, "_admit_owner", AsyncMock(return_value="owner_a"))
    monkeypatch.setattr(route, "_hushh_id", lambda: "pod_a")
    monkeypatch.setattr(route, "_log", fresh)
    snapshot = await goals.read_goals_snapshot(fresh(), **OWNER)
    monkeypatch.setattr(
        goals, "read_goals_snapshot", AsyncMock(return_value=replace(snapshot, revision=""))
    )
    save = AsyncMock()
    monkeypatch.setattr(goals, "save_goals_snapshot", save)
    with pytest.raises(HTTPException) as refused:
        await route.put_pod_goals_plan(plan(1))
    assert refused.value.status_code == 503
    assert refused.value.detail["code"] == "GOALS_PROJECTION_UNVERIFIED"
    save.assert_not_awaited()


async def test_internal_projection_can_replace_after_explicit_clear(fresh):
    await goals.clear_pod_goals_projection(fresh(), **OWNER)
    saved, _, appended = await goals.write_pod_goals_projection(fresh(), **OWNER, payload=plan(1))
    assert appended and saved.goals[0].id == "a"


async def test_commit_log_omits_unset_v2_keys_for_v1_rollback_safety(fresh):
    log = fresh()
    await goals.save_goals_snapshot(log, **OWNER, payload=plan(1))
    records = await log.replay()
    matching = [r for r in records if r.get("kind") == goals.POD_GOALS_PROJECTION_KIND]
    assert len(matching) == 1
    found_goal = matching[0]["payload"]["plan"]["goals"][0]
    for v2_key in ("zone_id", "kind", "parent_goal_id", "mode", "stages_summary"):
        assert v2_key not in found_goal
