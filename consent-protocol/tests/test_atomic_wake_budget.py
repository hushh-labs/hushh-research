"""Competing writers share one sealed wake limit."""

import pytest

from hushh_mcp.services import pod_background_prep as prep
from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND, PodConfig
from hushh_mcp.services.pod_scheduled_journal import KIND
from tests.test_pod_scheduled_tasks import schedule_request
from tests.test_pod_scheduled_tasks import scheduled_tasks as scheduled_tasks


async def configure(world, *, lockdown=False, cap=1):
    config = PodConfig(background_daily_wake_cap=cap, session_only_lockdown=lockdown)
    await world.log.append(POD_CONFIG_RECORD_KIND, {"hushh_id": "pod", "config": config.as_dict()})


async def prepare(world):
    return await prep.run_pod_background_prep(
        log=world.log,
        is_private_pod=True,
        config=PodConfig(background_daily_wake_cap=1),
        clock=lambda: world.clock[0],
        candidates=[
            {"surface": "gmail", "summary_text": "Board deck review tomorrow morning at 9am"}
        ],
    )


async def scheduled(world):
    await world.runtime.create(schedule_request(), grant={"subject_id": "browser", "version": 1})
    world.clock[0] = 1101
    return world.delivery.offer.call_args.args[:3]


def interleave(monkeypatch, world, kind, interloper):
    """Commit the other writer at the last possible point before the head CAS."""
    append = world.log.append

    async def insert_once(record_kind, payload, **kwargs):
        if record_kind == kind:
            monkeypatch.setattr(world.log, "append", append)
            await interloper()
        return await append(record_kind, payload, **kwargs)

    monkeypatch.setattr(world.log, "append", insert_once)


async def count(world, day="1970-01-01"):
    return await prep.count_wakes_for_day(world.log, hushh_id="pod", day_key=day)


@pytest.mark.parametrize("contender", ["prep", "schedule"])
async def test_prep_wins_final_slot(scheduled_tasks, monkeypatch, contender):
    world = scheduled_tasks
    monkeypatch.setenv("HUSSH_ID", "pod")
    await configure(world)
    delivery = await scheduled(world)

    async def competitor():
        assert (await prepare(world))["status"] == "completed"

    if contender == "prep":
        interleave(monkeypatch, world, prep.WAKE_BUDGET_RECORD_KIND, competitor)
        assert (await prepare(world))["status"] == "budget_exhausted"
    else:
        interleave(monkeypatch, world, KIND, competitor)
        assert (await world.runtime.run(*delivery))["state"] == "paused"
    world.capability.run.assert_not_awaited()
    assert await count(world) == 1


async def test_schedule_wins_and_replays_once(scheduled_tasks, monkeypatch):
    world = scheduled_tasks
    monkeypatch.setenv("HUSSH_ID", "pod")
    await configure(world)
    delivery = await scheduled(world)

    async def competitor():
        assert (await world.build().run(*delivery))["state"] == "completed"

    interleave(monkeypatch, world, prep.WAKE_BUDGET_RECORD_KIND, competitor)
    assert (await prepare(world))["status"] == "budget_exhausted"
    assert (await world.build().run(*delivery))["state"] == "completed"
    assert await count(world) == 1
    world.capability.run.assert_awaited_once()


async def test_lockdown_wins_during_prep(scheduled_tasks, monkeypatch):
    world = scheduled_tasks
    monkeypatch.setenv("HUSSH_ID", "pod")
    interleave(
        monkeypatch, world, prep.WAKE_BUDGET_RECORD_KIND, lambda: configure(world, lockdown=True)
    )
    assert (await prepare(world))["status"] == "locked_down"
    assert await count(world) == 0


async def test_conflict_recomputes_day_from_clock(scheduled_tasks, monkeypatch):
    world = scheduled_tasks
    monkeypatch.setenv("HUSSH_ID", "pod")
    world.clock[0] = 86399

    async def midnight():
        assert (await prepare(world))["status"] == "completed"
        world.clock[0] += 1

    interleave(monkeypatch, world, prep.WAKE_BUDGET_RECORD_KIND, midnight)
    assert (await prepare(world))["status"] == "completed"
    assert await count(world) == 1
    assert await count(world, "1970-01-02") == 1


async def test_schedule_rechecks_config_at_claim(scheduled_tasks, monkeypatch):
    world = scheduled_tasks
    delivery = await scheduled(world)
    interleave(monkeypatch, world, KIND, lambda: configure(world, lockdown=True))
    assert (await world.runtime.run(*delivery))["state"] == "paused"
    world.capability.run.assert_not_awaited()
    assert await count(world) == 0


@pytest.mark.parametrize("schedule_at", [25, 31])
async def test_owner_cap_above_default(scheduled_tasks, monkeypatch, schedule_at):
    world = scheduled_tasks
    monkeypatch.setenv("HUSSH_ID", "pod")
    await configure(world, cap=30)
    delivery = await scheduled(world)
    for n in range(1, 32):
        if n == schedule_at:
            view = await world.runtime.run(*delivery)
            assert view["state"] == ("completed" if n <= 30 else "paused")
            continue
        result = await prep.run_pod_background_prep(
            log=world.log,
            is_private_pod=True,
            config=PodConfig(background_daily_wake_cap=48),
            clock=lambda: world.clock[0],
            wake_payload={"signals": ["gmail"]},
        )
        assert result["dailyCap"] == 30
        assert result["usedToday"] == min(n, 30)
        assert result["status"] == ("idle" if n <= 30 else "budget_exhausted")
    assert await count(world) == 30
    assert world.capability.run.await_count == int(schedule_at == 25)


async def test_passed_lower_limit_and_other_handle_current_tail(scheduled_tasks, monkeypatch):
    import time

    from hushh_mcp.services.pod_commit_log import PodCommitLog

    world = scheduled_tasks
    monkeypatch.setenv("HUSSH_ID", "pod")
    world.clock[0] = int(time.time())
    await configure(world, cap=30)
    log = PodCommitLog(world.log._store, b"s" * 32, owner_id="pod")

    async def competitor():
        await log.append("unrelated", {})
        await prep.record_wake_budget_spend(
            log,
            hushh_id="pod",
            day_key=prep._utc_day_key(world.clock[0]),
            surfaces=("gmail",),
            now_s=world.clock[0],
        )

    interleave(monkeypatch, world, prep.WAKE_BUDGET_RECORD_KIND, competitor)
    result = await prepare(world)
    assert result["dailyCap"] == 1 and result["status"] == "budget_exhausted"
    assert await count(world, prep._utc_day_key(world.clock[0])) == 1


async def test_four_consecutive_head_conflicts_leave_delivery_retryable(
    scheduled_tasks, monkeypatch
):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = scheduled_tasks
    delivery = await scheduled(world)
    append = world.log.append
    races = []

    async def interfere(kind, payload, **kwargs):
        if kind == KIND:
            races.append(1)
            await append("unrelated", {})
        return await append(kind, payload, **kwargs)

    with monkeypatch.context() as mp:
        mp.setattr(world.log, "append", interfere)
        with pytest.raises(ScheduleRefused, match="SCHEDULE_REVISION_CONFLICT"):
            await world.runtime.run(*delivery)
    assert len(races) == 4
    stale = await world.build().get(delivery[0])
    assert stale["state"] == "scheduled" and stale["last_run"] is None
    assert await count(world) == 0
    world.capability.run.assert_not_awaited()
    assert (await world.build().run(*delivery))["state"] == "completed"
    assert await count(world) == 1
    world.capability.run.assert_awaited_once()


async def test_missing_custody_refuses_spend(scheduled_tasks, monkeypatch):
    monkeypatch.setenv("HUSSH_ID", "someone-else")
    with pytest.raises(PermissionError, match="CUSTODY_UNAVAILABLE"):
        await prepare(scheduled_tasks)
    assert await count(scheduled_tasks) == 0
