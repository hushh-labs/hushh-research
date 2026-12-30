"""The rollback reader may inspect or stop existing work, never request this cadence."""

from copy import deepcopy
from datetime import datetime
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

import pytest
from fastapi import FastAPI, Response
from fastapi.testclient import TestClient

from hushh_mcp.one_adk.file_schedule_proposal import (
    file_schedule_proposal_from_result,
    propose_file_schedule,
)
from hushh_mcp.one_adk.pod_schedule_proposal import (
    pod_schedule_proposal_from_result,
    propose_pod_schedule,
)
from hushh_mcp.services.pod_scheduled_contracts import INBOX, ScheduleRefused, next_run_after
from hushh_mcp.services.pod_scheduled_journal import KIND
from hushh_mcp.services.pod_scheduled_recurrence import following_slot, scheduled_slot
from tests.test_pod_scheduled_tasks import schedule_request
from tests.test_pod_scheduled_tasks import scheduled_tasks as scheduled_tasks

CADENCE = "every_4_hours"
GRANT = {"subject_id": "browser", "version": 1}


async def _seed_mixed_log(world):
    regular = []
    for mode in ("once", "daily", "weekly", "monthly"):
        task = await world.runtime.create(
            schedule_request(
                request_id=f"existing-{mode}", repeat=mode, authorization_expires_at=9_000_000
            ),
            grant=GRANT,
        )
        regular.append(task["id"])
    rows, _ = await world.runtime.journal.snapshot()
    inbox = deepcopy(rows[regular[0]])
    inbox.update(
        id="schedule_" + "c" * 32,
        revision=1,
        delivery_revision=1,
        capability=INBOX,
        repeat=CADENCE,
        terms={"account": "account", "connection": "connection"},
        mail_result={
            "claim_id": "b" * 32,
            "progress": {"history": "45"},
            "summary": "Private fixture",
        },
    )
    await world.log.append(KIND, inbox)
    return regular, inbox


async def test_cold_read_preserves_old_clients_and_can_stop_every_schedule(
    scheduled_tasks, monkeypatch
):
    from api.routes.one import pod_scheduled_tasks as route

    world = scheduled_tasks
    regular, inbox = await _seed_mixed_log(world)
    world.delivery.offer.reset_mock()
    fresh = world.build()
    views = {row["id"]: row for row in await fresh.list()}
    assert set(views) == {*regular, inbox["id"]}
    assert views[inbox["id"]]["repeat"] == CADENCE
    assert "Private fixture" not in repr(views)
    monkeypatch.setattr(route, "owner", lambda _: (fresh, GRANT, AsyncMock()))
    monkeypatch.setattr(route, "recurrence_controls_available", lambda *_: False)
    result = await route.list_tasks(Response(), authorization="owner")
    assert {row["id"] for row in result["tasks"]} == set(regular)
    assert result["repeat_modes"] == ["once", "daily", "weekly", "monthly"]
    assert INBOX not in result["templates"]
    with pytest.raises(ScheduleRefused, match="SCHEDULE_CAPABILITY_UNAVAILABLE"):
        await fresh.control(inbox["id"], 1, "run_now", confirmed=True)
    for key in views:
        current = await world.build().get(key)
        assert current["state"] == "scheduled"
        paused = await world.build().control(key, current["revision"], "pause")
        assert paused["state"] == "paused"
        await world.build().control(key, paused["revision"], "cancel")
        assert (await world.build().get(key))["state"] == "cancelled"
    saved, _ = await world.build().journal.snapshot()
    assert saved[inbox["id"]]["mail_result"] == inbox["mail_result"]
    world.delivery.offer.assert_not_awaited()
    world.capability.run.assert_not_awaited()


@pytest.mark.parametrize(
    "capability",
    [
        "agent_files.organize_file.v1",
        "agent_one.execute_task.v1",
        "agent_email.send_followup.v1",
        INBOX,
    ],
)
async def test_cadence_has_no_creation_authority(scheduled_tasks, capability):
    from api.routes.one import pod_scheduled_tasks as route

    app = FastAPI()
    app.include_router(route.router)
    request = schedule_request(capability=capability, authorization_expires_at=100000)
    with TestClient(app) as client:
        response = client.post(
            "/api/one/pod/tasks", json={**request.model_dump(), "repeat": CADENCE}
        )
        assert response.status_code == 422
        assert response.json()["detail"] == {"code": "SCHEDULE_REQUEST_INVALID"}

    # A trusted caller can bypass Pydantic validation with model_copy.
    world = scheduled_tasks
    world.runtime.capabilities[capability] = world.capability
    with pytest.raises(ScheduleRefused, match="SCHEDULE_REQUEST_INVALID"):
        await world.runtime.create(request.model_copy(update={"repeat": CADENCE}), grant=GRANT)
    world.capability.prepare.assert_not_awaited()
    world.delivery.offer.assert_not_awaited()
    assert await world.log.replay() == []


def test_chat_refuses_unsupported_cadence_instead_of_proposing_a_single_run():
    assert propose_file_schedule(repeat=CADENCE)["status"] == "invalid_argument"
    assert (
        propose_pod_schedule("Title", "Instruction", repeat=CADENCE)["status"] == "invalid_argument"
    )
    assert (
        file_schedule_proposal_from_result({**propose_file_schedule(), "repeat": CADENCE}) is None
    )
    ordinary = propose_pod_schedule("Title", "Instruction")
    assert pod_schedule_proposal_from_result({**ordinary, "repeat": CADENCE}) is None


@pytest.mark.parametrize("day", ["2026-03-08", "2026-11-01"])
def test_four_hour_slots_follow_elapsed_time_across_both_clock_changes(day):
    zone = ZoneInfo("America/Los_Angeles")
    first = int(datetime.fromisoformat(day).replace(tzinfo=zone).timestamp())
    row = {"first_run_at": first, "next_run_at": first, "timezone": zone.key, "repeat": CADENCE}
    slot = scheduled_slot(row)
    for n in range(1, 7):
        slot = following_slot(row, slot, slot.effective_at)
        assert slot.original_at == slot.effective_at == first + n * 14400
    assert next_run_after(first, CADENCE, zone.key, first - 1) == first + 14400
    assert next_run_after(first, CADENCE, zone.key, first + 14399) == first + 14400
    assert next_run_after(first, CADENCE, zone.key, first + 14400) == first + 28800
    assert (
        next_run_after(first, CADENCE, zone.key, first + 365 * 86400) == first + 365 * 86400 + 14400
    )


@pytest.mark.parametrize(
    "change",
    [
        {"capability": "agent_files.organize_file.v1", "mail_result": None},
        {"repeat": "hourly"},
        {"missed_run_policy": "run_latest_once"},
        {"weekdays": [2]},
        {"monthly_rule": "last_day"},
    ],
)
async def test_reader_rejects_unrelated_or_ambiguous_cadences(scheduled_tasks, change):
    world = scheduled_tasks
    _, inbox = await _seed_mixed_log(world)
    await world.log.append(KIND, {**inbox, "revision": 2, **change})
    with pytest.raises(ScheduleRefused, match="SCHEDULE_RECOVERY_INVALID"):
        await world.build().list()
    world.capability.run.assert_not_awaited()
