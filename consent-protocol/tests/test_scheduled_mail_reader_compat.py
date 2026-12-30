"""A rollback reader preserves the sealed projection without authorizing any new work."""

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
from hushh_mcp.services.pod_scheduled_journal import KIND
from tests.test_pod_scheduled_tasks import schedule_request
from tests.test_pod_scheduled_tasks import scheduled_tasks as scheduled_tasks

INBOX_KEY = "agent_email.check_inbox.v1"


async def test_unregistered_reader_preserves_mail_without_creating_or_running(
    scheduled_tasks, monkeypatch
):
    from api.routes.one import pod_scheduled_tasks as route

    world = scheduled_tasks
    runtime = world.runtime
    grant = {"subject_id": "browser", "version": 1}
    other = await runtime.create(schedule_request(), grant=grant)
    source = (await runtime.journal.snapshot())[0][other["id"]]
    mail = deepcopy(source)
    result = {"claim_id": "b" * 32, "progress": {"history": "45"}, "summary": "Private fixture"}
    mail.update(
        id="schedule_" + "c" * 32,
        revision=1,
        delivery_revision=1,
        capability=INBOX_KEY,
        terms={"account": "account", "connection": "connection"},
        mail_result=result,
    )
    await world.log.append(KIND, mail)
    fresh = world.build()
    assert (await fresh.get(other["id"]))["state"] == "scheduled"
    assert len(await fresh.list()) == 2
    monkeypatch.setattr(route, "owner", lambda _: (fresh, grant, AsyncMock()))
    monkeypatch.setattr(route, "recurrence_controls_available", lambda *_: False)
    status = await route.list_tasks(SimpleNamespace(headers={}), authorization="owner")
    assert [row["id"] for row in status["tasks"]] == [other["id"]]
    assert INBOX_KEY not in status["templates"]
    assert "Private fixture" not in repr(await fresh.list())
    with pytest.raises(ScheduleRefused, match="CAPABILITY_UNAVAILABLE"):
        await fresh.create(
            schedule_request(capability=INBOX_KEY, request_id="another-request"), grant=grant
        )
    with pytest.raises(ScheduleRefused):
        await fresh.control(mail["id"], 1, "run_now", confirmed=True)
    paused = await fresh.control(mail["id"], 1, "pause")
    assert paused["state"] == "paused"
    rows, _ = await world.build().journal.snapshot()
    assert rows[mail["id"]]["mail_result"] == result
    assert "mail_result" not in rows[other["id"]]
    world.capability.run.assert_not_awaited()


async def test_reader_rejects_mail_field_on_other_capabilities(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_contracts import _ScheduleRecord

    w = scheduled_tasks
    other = await w.runtime.create(
        schedule_request(), grant={"subject_id": "browser", "version": 1}
    )
    row = (await w.runtime.journal.snapshot())[0][other["id"]]
    row["mail_result"] = {"claim_id": "b" * 32, "progress": {}, "summary": "private"}
    with pytest.raises(ValueError):
        _ScheduleRecord.model_validate(row)
