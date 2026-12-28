"""Bounded durable schedule lifecycle; simulated provider delivery only."""

import asyncio
import base64
import json
from datetime import datetime
from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk.file_schedule_proposal import propose_file_schedule


@pytest.mark.parametrize(
    ("code", "label"),
    [("SCHEDULE_CHECKPOINT_LEASE_EXPIRED", "lease_expired"), ("unknown private detail", "other")],
)
async def test_worker_refusal_is_identifiable_after_log_redaction(monkeypatch, caplog, code, label):
    from unittest.mock import AsyncMock

    from fastapi import HTTPException, Response

    from api.routes.one import pod_scheduled_tasks as route
    from hushh_mcp.services import scheduler_identity
    from hushh_mcp.services.pod_files import jobs
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
    from mcp_modules.log_redaction import SensitiveLogFilter

    monkeypatch.setattr(jobs, "worker_origin", lambda: "https://worker.example.test")
    monkeypatch.setattr(scheduler_identity, "verify_scheduler_request", lambda **_: None)
    runtime = SimpleNamespace(run=AsyncMock(side_effect=ScheduleRefused(code)))
    monkeypatch.setattr(route, "active_scheduled_tasks", lambda: runtime)
    wake = route.Wake(schedule_id="schedule_" + "a" * 32, revision=1, occurrence_id="b" * 32)
    with pytest.raises(HTTPException):
        await route.task_worker(wake, Response(), authorization="synthetic")

    [record] = [
        r for r in caplog.records if r.name == route.logger.name and "worker_refused" in r.msg
    ]
    SensitiveLogFilter().filter(record)
    assert record.getMessage() == f"pod.schedule_worker_refused reason={label}"


def test_resume_failure_keeps_wrapped_private_details_out_of_worker_logs(caplog):
    from api.routes.one import pod_scheduled_tasks as route
    from mcp_modules.log_redaction import SensitiveLogFilter

    try:
        try:
            raise TimeoutError("private note content")
        except TimeoutError as cause:
            raise RuntimeError("private approval receipt") from cause
    except RuntimeError as wrapped:
        route._log_execution_failure(wrapped)

    [record] = [r for r in caplog.records if r.name == route.logger.name]
    SensitiveLogFilter().filter(record)
    assert record.exc_info is None
    assert record.getMessage() == "pod.schedule_resume_failed kind=TimeoutError site=unknown line=0"


@pytest.mark.parametrize("environment", ["dev", "production"])
async def test_worker_failure_stays_failed_and_logs_a_safe_site_everywhere(
    monkeypatch, caplog, environment
):
    from unittest.mock import AsyncMock

    from fastapi import Response

    from api.routes.one import pod_scheduled_tasks as route
    from hushh_mcp.services import scheduler_identity
    from hushh_mcp.services.pod_files import jobs
    from mcp_modules.log_redaction import SensitiveLogFilter

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", environment)
    monkeypatch.setattr(jobs, "worker_origin", lambda: "https://worker.example.test")
    monkeypatch.setattr(scheduler_identity, "verify_scheduler_request", lambda **_: None)
    failed = AsyncMock(side_effect=TimeoutError("private result"))
    monkeypatch.setattr(route, "active_scheduled_tasks", lambda: SimpleNamespace(run=failed))
    wake = route.Wake(schedule_id="schedule_" + "a" * 32, revision=1, occurrence_id="b" * 32)
    with pytest.raises(TimeoutError):
        await route.task_worker(wake, Response(), authorization="synthetic")
    failed.assert_awaited_once()
    records = [r for r in caplog.records if r.name == route.logger.name]
    [record] = records
    SensitiveLogFilter().filter(record)
    assert record.exc_info is None
    message, line = record.getMessage().rsplit("=", 1)
    assert message == "pod.schedule_worker_failed kind=TimeoutError site=tasks_route line"
    assert int(line) > 0


@pytest.mark.parametrize(
    ("state", "logged"), [("completed", "completed"), ("owner words", "other")]
)
async def test_worker_logs_each_run_with_a_fixed_label_only(monkeypatch, caplog, state, logged):
    import logging
    from unittest.mock import AsyncMock

    from fastapi import Response

    from api.routes.one import pod_scheduled_tasks as route
    from hushh_mcp.services import scheduler_identity
    from hushh_mcp.services.pod_files import jobs

    monkeypatch.setattr(jobs, "worker_origin", lambda: "https://worker.example.test")
    monkeypatch.setattr(scheduler_identity, "verify_scheduler_request", lambda **_: None)
    run = AsyncMock(return_value={"state": state, "summary": "private result"})
    monkeypatch.setattr(route, "active_scheduled_tasks", lambda: SimpleNamespace(run=run))
    wake = route.Wake(schedule_id="schedule_" + "a" * 32, revision=1, occurrence_id="b" * 32)
    with caplog.at_level(logging.INFO, logger=route.logger.name):
        await route.task_worker(wake, Response(), authorization="synthetic")
    messages = [r.getMessage() for r in caplog.records if r.name == route.logger.name]
    assert messages == [f"pod.schedule_run state={logged} notice=False"]


@pytest.mark.parametrize("environment", ["dev", "uat", "production"])
async def test_new_and_resumed_schedules_respect_lockdown_in_every_environment(
    monkeypatch, environment
):
    from unittest.mock import AsyncMock

    from fastapi import Response

    from api.routes.one import pod_scheduled_tasks as route

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", environment)
    runtime = SimpleNamespace(create=AsyncMock(return_value={}), control=AsyncMock(return_value={}))
    claims = {"subject_id": "browser", "version": 1}
    monkeypatch.setattr(route, "owner", lambda *_, **__: (runtime, claims, AsyncMock()))
    await route.create_task(schedule_request(), Response(), authorization="synthetic")
    resume = route.Control(
        schedule_id="schedule_" + "a" * 32, revision=1, operation="resume", confirmed=True
    )
    await route.control_task(resume, Response(), authorization="synthetic")
    assert runtime.create.await_args.kwargs["require_background_access"] is True
    assert runtime.control.await_args.kwargs["require_background_access"] is True


def test_sandbox_delivery_names_only_the_signed_owners_occurrence(monkeypatch):
    from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
        SandboxScheduleOffer,
        sandbox_cloud_task,
    )
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused, occurrence_id

    edge = "https://sandbox-edge.example.test"
    worker = "sandbox-schedule@hushh-pda-dev.iam.gserviceaccount.com"
    queue = "projects/hushh-pda-dev/locations/us-central1/queues/sandbox-test"
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", edge)
    monkeypatch.setenv("HUSSH_SANDBOX_TASK_WORKER_EMAIL", worker)
    monkeypatch.setenv("HUSSH_SANDBOX_TASK_QUEUE", queue)
    placement = SimpleNamespace(hushh_id="owner-a", environment="dev", url=edge + "/u/owner-a")
    now = 2_000_000_000
    due = now + 60 * 86400
    schedule_id = "schedule_" + "a" * 32
    occurrence = occurrence_id(schedule_id, 3, due)
    offer = SandboxScheduleOffer(
        schedule_id=schedule_id, revision=3, occurrence_id=occurrence, due_at=due
    )
    assert sandbox_cloud_task(offer, placement=placement, now=now + 1) == (
        sandbox_cloud_task(offer, placement=placement, now=now)
    )
    name, task = sandbox_cloud_task(offer, placement=placement, now=now)
    assert name == queue
    assert now < datetime.fromisoformat(task["scheduleTime"]).timestamp() < due
    request = task["httpRequest"]
    assert request["url"] == placement.url + "/api/one/pod/tasks/worker"
    assert request["oidcToken"] == {"serviceAccountEmail": worker, "audience": placement.url}
    assert json.loads(base64.b64decode(request["body"])) == {
        "schedule_id": schedule_id,
        "revision": 3,
        "occurrence_id": occurrence,
    }
    repair = SandboxScheduleOffer(
        schedule_id=schedule_id,
        revision=4,
        occurrence_id=occurrence,
        due_at=now + 60,
        notice_only=True,
    )
    _, repair_task = sandbox_cloud_task(repair, placement=placement, now=now)
    assert repair_task["name"].endswith(f"{occurrence}-notice-4")
    assert json.loads(base64.b64decode(repair_task["httpRequest"]["body"])) == {
        "schedule_id": schedule_id,
        "revision": 4,
        "occurrence_id": occurrence,
        "notice_only": True,
    }
    placement.url = edge + "/u/owner-b"
    with pytest.raises(ScheduleRefused, match="SCHEDULE_DELIVERY_REFUSED"):
        sandbox_cloud_task(offer, placement=placement, now=now)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    with pytest.raises(ScheduleRefused, match="SCHEDULE_CLOUD_DELIVERY_UNQUALIFIED"):
        sandbox_cloud_task(offer, placement=placement, now=now)

    for lane_env, project, placement_env, default_enabled in (
        ("uat", "hushh-pda-uat", "uat", True),
        ("production", "hushh-pda", "production", False),
        ("prod", "hushh-pda", "prod", False),
    ):
        lane_worker = f"hussh-sandbox-task-worker@{project}.iam.gserviceaccount.com"
        lane_queue = f"projects/{project}/locations/us-central1/queues/hussh-sandbox-schedules"
        monkeypatch.delenv("HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED", raising=False)
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", lane_env)
        monkeypatch.setenv("HUSSH_SANDBOX_TASK_WORKER_EMAIL", lane_worker)
        monkeypatch.setenv("HUSSH_SANDBOX_TASK_QUEUE", lane_queue)
        lane_placement = SimpleNamespace(
            hushh_id="owner-a", environment=placement_env, url=edge + "/u/owner-a"
        )
        if not default_enabled:
            with pytest.raises(ScheduleRefused, match="SCHEDULE_CLOUD_DELIVERY_UNQUALIFIED"):
                sandbox_cloud_task(offer, placement=lane_placement, now=now)
            monkeypatch.setenv("HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED", "true")
        qualified_name, qualified_task = sandbox_cloud_task(
            offer, placement=lane_placement, now=now
        )
        assert qualified_name == lane_queue
        assert qualified_task["httpRequest"]["oidcToken"]["serviceAccountEmail"] == lane_worker
        mismatched = SimpleNamespace(hushh_id="owner-a", environment="dev", url=edge + "/u/owner-a")
        with pytest.raises(ScheduleRefused, match="SCHEDULE_DELIVERY_REFUSED"):
            sandbox_cloud_task(offer, placement=mismatched, now=now)
    monkeypatch.delenv("HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED", raising=False)


@pytest.mark.asyncio
async def test_schedule_journal_incremental_cursor_seals_history_and_tracks_head_sequence(
    scheduled_tasks,
    monkeypatch,
):
    world = scheduled_tasks
    grant = {"subject_id": "browser", "version": 1}
    created = await world.runtime.create(
        schedule_request(title="Private renewal task"), grant=grant
    )
    first_rows, first_seq = await world.runtime.journal.snapshot()
    assert created["id"] in first_rows
    assert first_seq == 2
    assert isinstance(world.runtime.journal._sealed_history, bytes)
    assert b"Private renewal task" not in world.runtime.journal._sealed_history

    from hushh_mcp.services.pod_commit_log import PodCommitLog

    store_reads: list[str] = []
    original_get = world.log._store.get
    original_get_bounded = world.log._store.get_bounded_with_generation

    async def tracked_get(key: str):
        store_reads.append(key)
        return await original_get(key)

    async def tracked_get_bounded(key: str, *, max_bytes: int):
        store_reads.append(key)
        return await original_get_bounded(key, max_bytes=max_bytes)

    world.log._store.get = tracked_get
    world.log._store.get_bounded_with_generation = tracked_get_bounded
    second_rows, second_seq = await world.runtime.journal.snapshot()
    assert second_rows == first_rows
    assert second_seq == 2
    assert not [key for key in store_reads if "records/" in key]

    peer_writer = PodCommitLog(world.log._store, b"s" * 32, owner_id="pod")
    await peer_writer.append("chat_turn_v1", {"text": "unrelated turn"})
    store_reads.clear()
    third_rows, third_seq = await world.runtime.journal.snapshot()
    assert third_rows == first_rows
    assert third_seq == 3
    record_reads = [key for key in store_reads if "records/" in key]
    assert len(record_reads) == 1 and "000000000003" in record_reads[0]

    # Restart with a valid but large unrelated record in the shared log.
    from hushh_mcp.services import pod_scheduled_journal as journal

    monkeypatch.setattr(journal, "MAX_LOG_BYTES", 8192)
    await peer_writer.append("chat_turn_v1", {"text": "a" * 16384})
    cold = journal.ScheduledTaskJournal(
        access=world.runtime.access,
        log=world.log,
        check_grant=world.runtime.check_grant,
        clock=world.runtime.clock,
    )
    rows, sequence = await cold.snapshot()
    assert (rows, sequence) == (first_rows, 4)
    assert len(cold._sealed_history) <= journal.MAX_LOG_BYTES

    # A journal-owned oversize row still fails closed and cannot advance the cursor.
    cursor, sealed = cold._cursor, cold._sealed_history
    await peer_writer.append(journal.WAKE_BUDGET_RECORD_KIND, {"text": "b" * 16384})
    with pytest.raises(journal.ScheduleRefused, match="SCHEDULE_HISTORY_LIMIT"):
        await cold.snapshot()
    assert (cold._cursor, cold._sealed_history) == (cursor, sealed)


def test_chat_file_schedule_review_only_returns_normalized_time():
    from hushh_mcp.one_adk.file_schedule_proposal import file_schedule_proposal_from_result

    assert propose_file_schedule("2030-02-01T09:30:00+05:30") == {
        "status": "proposal_ready",
        "type": "files.schedule_organization",
        "run_at": "2030-02-01T04:00:00+00:00",
    }
    for unresolved in ("2030-02-01T09:30:00", "2030-02-32T09:30:00+00:00", "tomorrow"):
        assert propose_file_schedule(unresolved)["run_at"] is None
    assert propose_file_schedule(repeat="weekdays") == {
        "status": "proposal_ready",
        "type": "files.schedule_organization",
        "run_at": None,
        "repeat": "weekdays",
    }
    month_end = propose_file_schedule(repeat="monthly", monthly_rule="last_day")
    assert file_schedule_proposal_from_result(month_end) == {
        "status": "proposal_ready",
        "type": "files.schedule_organization",
        "run_at": None,
        "repeat": "monthly",
        "monthly_rule": "last_day",
    }
    assert file_schedule_proposal_from_result({**month_end, "repeat": "daily"}) is None


def test_sandbox_queue_publication_requires_the_current_primary_signature(monkeypatch):
    from unittest.mock import AsyncMock, Mock

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.routes.one import pod_schedule_delivery as route
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    registry = SimpleNamespace(
        get_by_hushh_id=AsyncMock(
            return_value={
                "status": "provisioned",
                "pod_signing_key_id": "current-key",
            }
        )
    )
    verify = AsyncMock(return_value=VerifiedPod("owner-a", service_account="unbound"))
    placement = SimpleNamespace(hushh_id="owner-a")
    enqueue = Mock()
    monkeypatch.setattr(route, "sandbox_worker_email", lambda: "worker")
    monkeypatch.setattr(route, "PersonalAgentRegistryRepo", lambda: registry)
    monkeypatch.setattr(route, "verify_pod_request", verify)
    monkeypatch.setattr(route, "retained_hosted_ace_placement", lambda _row: placement)
    monkeypatch.setattr(route, "enqueue_sandbox_schedule", enqueue)
    app = FastAPI()
    app.include_router(route.router)
    body = {
        "schedule_id": "schedule_" + "a" * 32,
        "revision": 1,
        "occurrence_id": "b" * 32,
        "due_at": 2_000_000_000,
    }
    with TestClient(app) as client:
        assert client.post(route.OFFER_PATH, json=body).status_code == 403
        verify.return_value = VerifiedPod("owner-a", key_id="rotated-key")
        assert client.post(route.OFFER_PATH, json=body).status_code == 403
        verify.return_value = VerifiedPod("owner-a", key_id="current-key")
        invalid = client.post(route.OFFER_PATH, json={**body, "title": "synthetic private title"})
        assert invalid.status_code == 422
        assert "synthetic private title" not in invalid.text
        enqueue.assert_not_called()
        assert client.post(route.OFFER_PATH, json=body).status_code == 204
        assert verify.await_args.kwargs["owner_bound"] is True
        enqueue.assert_called_once()
        assert enqueue.call_args.kwargs["placement"] is placement


@pytest.mark.parametrize("scopes", [(), ("files.manage",), ("pod.act", "pod.act")])
async def test_unscoped_adapter_cannot_prepare_private_information(scheduled_tasks, scopes):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    world.capability.required_scopes = scopes
    with pytest.raises(ScheduleRefused, match="SCHEDULE_CAPABILITY_GRANT_INVALID"):
        await world.runtime.create(
            schedule_request(), grant={"subject_id": "browser", "version": 1}
        )
    world.capability.prepare.assert_not_awaited()
    assert await world.log.replay() == []


@pytest.fixture
def scheduled_tasks(tmp_path):
    from unittest.mock import AsyncMock

    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleAccess, ScheduledTasks

    clock = [1000]
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "schedule")), b"s" * 32, owner_id="pod")
    capability = SimpleNamespace(
        max_active_seconds=180,
        required_scopes=("pod.act", "files.manage"),
        prepare=AsyncMock(return_value={"file_revision": 1}),
        run=AsyncMock(return_value="completed"),
    )
    delivery = SimpleNamespace(require_ready=lambda: None, offer=AsyncMock())
    permit = SimpleNamespace(release=AsyncMock())
    admission = SimpleNamespace(acquire_turn=AsyncMock(return_value=permit))
    check, check_grant = AsyncMock(), AsyncMock(return_value=10_000_000)

    def build(incarnation="epoch"):
        return ScheduledTasks(
            access=ScheduleAccess("owner", "pod", incarnation, check),
            log=log,
            capabilities={"agent_files.organize_file.v1": capability},
            delivery=delivery,
            admission=admission,
            check_grant=check_grant,
            clock=lambda: clock[0],
        )

    return SimpleNamespace(
        runtime=build(),
        build=build,
        log=log,
        clock=clock,
        capability=capability,
        delivery=delivery,
        check_grant=check_grant,
        permit=permit,
    )


def schedule_request(**changes):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRequest

    return ScheduleRequest(
        **{
            "request_id": "synthetic-request",
            "title": "Organize synthetic file",
            "capability": "agent_files.organize_file.v1",
            "parameters": {"file_id": "a" * 32},
            "first_run_at": 1100,
            "timezone": "America/Los_Angeles",
            "authorization_expires_at": 2000,
            "confirmed": True,
            **changes,
        }
    )


@pytest.mark.parametrize("later_runs", [0, 5])
async def test_lost_notice_ack_replays_the_notice_without_replaying_the_work(
    scheduled_tasks,
    monkeypatch,
    later_runs,
):
    from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND
    from hushh_mcp.services.pod_hub_client import PodHubClient
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
    from hushh_mcp.services.pod_scheduled_notices import ScheduledRunNotices
    from hushh_mcp.services.scheduled_run_notice import NOTICE_PATH

    world = scheduled_tasks
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED", "true")
    task = await world.runtime.create(
        schedule_request(repeat="daily", authorization_expires_at=100000),
        grant={"subject_id": "browser", "version": 1},
    )
    delivery = world.delivery.offer.await_args.args
    publisher = ScheduledRunNotices(world.runtime.journal, world.delivery)
    world.runtime.notices = publisher
    payloads = []

    def publish(self, path, **kwargs):
        assert path == NOTICE_PATH
        payloads.append(kwargs["json"])
        return SimpleNamespace(status_code=503 if len(payloads) == 1 else 204)

    monkeypatch.setattr(PodHubClient, "post", publish)
    world.clock[0] = 1101
    entered, release = asyncio.Event(), asyncio.Event()

    async def run_once(terms, occurrence, check):
        entered.set()
        await release.wait()
        return "completed"

    world.capability.run.side_effect = run_once
    claimed = asyncio.create_task(world.runtime.run(*delivery[:3]))
    await asyncio.wait_for(entered.wait(), 2)
    try:
        with pytest.raises(ScheduleRefused, match="SCHEDULE_NOTICE_AWAITING_SETTLEMENT"):
            await world.runtime.run(*delivery[:3])
        assert not payloads
    finally:
        release.set()
    with pytest.raises(ScheduleRefused, match="SCHEDULE_NOTICE_PUBLISH_UNAVAILABLE"):
        await claimed
    assert (await world.runtime.get(task["id"]))["last_run"]["state"] == "completed"
    world.runtime.notices = None
    for _ in range(later_runs):
        world.clock[0] += 120
        current = await world.runtime.get(task["id"])
        await world.runtime.control(task["id"], current["revision"], "run_now", confirmed=True)
        await world.runtime.run(*world.delivery.offer.await_args.args[:3])
    if later_runs:
        [current] = await world.runtime.list()
        assert all(run["id"] != delivery[2] for run in current["recent_runs"])
    world.runtime.notices = publisher
    await world.log.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": "pod", "config": {"session_only_lockdown": True}},
    )
    with pytest.raises(ScheduleRefused, match="SCHEDULE_LOCKDOWN_PAUSED"):
        await world.runtime.run(task["id"], task["revision"], delivery[2], notice_only=True)
    assert len(payloads) == 1
    await world.log.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": "pod", "config": {"session_only_lockdown": False}},
    )
    await world.runtime.run(task["id"], task["revision"], delivery[2], notice_only=True)
    assert world.capability.run.await_count == 1 + later_runs
    assert (
        payloads
        == [
            dict(
                schedule_id=task["id"],
                occurrence_id=delivery[2],
                transition_id=delivery[2],
                transition="finished",
                outcome="completed",
                settled_at=1101,
            )
        ]
        * 2
    )


@pytest.mark.asyncio
async def test_schedule_recovers_outbox_and_claims_once_before_effect(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    world.delivery.offer.side_effect = ScheduleRefused("SCHEDULE_DELIVERY_UNCONFIRMED")
    with pytest.raises(ScheduleRefused):
        await world.runtime.create(
            schedule_request(), grant={"subject_id": "browser", "version": 1}
        )
    records = await world.log.replay()
    assert records[-1]["payload"]["state"] == "pending_delivery"
    world.delivery.offer.side_effect = None
    restarted = world.build()
    created = await restarted.create(
        schedule_request(), grant={"subject_id": "browser", "version": 1}
    )
    assert created["state"] == "scheduled"
    delivery = world.delivery.offer.call_args.args
    world.clock[0] = 1101
    from unittest.mock import AsyncMock

    entered, release = asyncio.Event(), asyncio.Event()

    async def effect(terms, occurrence, check):
        await check()
        assert (await world.log.replay())[-1]["payload"]["last_run"]["state"] == "running"
        entered.set()
        await release.wait()
        return "completed"

    world.capability.run = AsyncMock(side_effect=effect)
    first = asyncio.create_task(restarted.run(*delivery[:3]))
    await asyncio.wait_for(entered.wait(), 2)
    duplicate = await world.build().run(*delivery[:3])
    assert duplicate["state"] == "running"
    release.set()
    assert (await first)["state"] == "completed"
    assert (await world.build().run(*delivery[:3]))["state"] == "completed"
    assert world.capability.run.await_count == 1
    # An exact request retry after its due time returns the same operation.
    assert (
        await restarted.create(schedule_request(), grant={"subject_id": "browser", "version": 1})
    )["id"] == created["id"]


async def test_one_time_cancelled_outcome_is_terminal_on_redelivery(scheduled_tasks):
    world = scheduled_tasks
    grant = {"subject_id": "browser", "version": 1}
    await world.runtime.create(schedule_request(), grant=grant)
    delivery = world.delivery.offer.call_args.args[:3]
    other = await world.runtime.create(schedule_request(request_id="another-request"), grant=grant)
    world.clock[0] = 1101
    world.capability.run.return_value = "cancelled"
    for runtime in (world.runtime, world.build()):
        result = await runtime.run(*delivery)
        assert result["state"] == result["last_run"]["state"] == "cancelled"
    world.capability.run.assert_awaited_once()
    assert (await world.runtime.get(other["id"]))["state"] == "scheduled"


@pytest.mark.asyncio
async def test_recurring_schedule_repairs_lost_next_delivery_without_replaying_effect(
    scheduled_tasks,
):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    await world.runtime.create(
        schedule_request(repeat="daily", authorization_expires_at=200000),
        grant={"subject_id": "browser", "version": 1},
    )
    original = world.delivery.offer.call_args.args
    world.clock[0] = 1101
    world.delivery.offer.side_effect = ScheduleRefused("SCHEDULE_DELIVERY_UNCONFIRMED")
    with pytest.raises(ScheduleRefused, match="DELIVERY_UNCONFIRMED"):
        await world.runtime.run(*original[:3])
    world.capability.run.assert_awaited_once()
    pending = (await world.log.replay())[-1]["payload"]
    assert pending["state"] == "pending_delivery" and pending["next_run_at"] > world.clock[0]
    world.delivery.offer.side_effect = None
    settled = await world.build().run(*original[:3])
    assert settled["state"] == "scheduled"
    assert world.delivery.offer.call_args.args[:3] != original[:3]
    world.capability.run.assert_awaited_once()


async def test_schedule_revocation_pause_and_incarnation_refuse_old_delivery(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    task = await world.runtime.create(
        schedule_request(), grant={"subject_id": "browser", "version": 1}
    )
    delivery = world.delivery.offer.call_args.args
    paused = await world.runtime.control(task["id"], task["revision"], "pause")
    world.clock[0] = 1101
    assert (await world.runtime.run(*delivery[:3]))["state"] == "paused"
    world.capability.run.assert_not_awaited()
    with pytest.raises(ScheduleRefused, match="SCHEDULE_APPROVAL_REQUIRED"):
        await world.runtime.control(task["id"], paused["revision"], "resume")
    resumed = await world.runtime.control(task["id"], paused["revision"], "resume", confirmed=True)
    newer = world.delivery.offer.call_args.args
    assert newer[:3] != delivery[:3]
    world.clock[0] = 1162
    world.check_grant.side_effect = ScheduleRefused("SCHEDULE_GRANT_REVOKED")
    assert (await world.runtime.run(*newer[:3]))["state"] == "needs_review"
    world.capability.run.assert_not_awaited()
    world.check_grant.side_effect = None
    assert (await world.build("replacement").run(*newer[:3]))["state"] == "needs_review"
    world.capability.run.assert_not_awaited()
    assert (await world.runtime.control(task["id"], resumed["revision"], "cancel"))[
        "state"
    ] == "cancelled"


@pytest.mark.asyncio
async def test_schedule_checkpoint_and_interrupted_claim_never_replay(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_tasks import KIND, ScheduleRefused

    world = scheduled_tasks
    task = await world.runtime.create(
        schedule_request(), grant={"subject_id": "browser", "version": 1}
    )
    delivery = world.delivery.offer.call_args.args
    assert (await world.runtime.run(*delivery[:3]))["state"] == "scheduled"
    world.capability.run.assert_not_awaited()  # A metadata checkpoint is not a turn.
    records = await world.log.replay()
    claimed = records[-1]["payload"]
    claimed.update(
        state="running",
        revision=claimed["revision"] + 1,
        last_run={"id": delivery[2], "state": "running", "started_at": 1100, "lease_until": 1280},
    )
    await world.log.append(KIND, claimed, expected_seq=records[-1]["seq"])
    world.clock[0] = 1281
    assert (await world.build().run(*delivery[:3]))["state"] == "needs_review"
    with pytest.raises(ScheduleRefused, match="SCHEDULE_OUTCOME_UNCERTAIN"):
        await world.build().control(task["id"], claimed["revision"], "resume", confirmed=True)
    world.capability.run.assert_not_awaited()


async def test_recovered_schedule_rejects_malformed_effect_selection(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_tasks import KIND, ScheduleRefused

    world = scheduled_tasks
    await world.runtime.create(schedule_request(), grant={"subject_id": "browser", "version": 1})
    records = await world.log.replay()
    malformed = records[-1]["payload"]
    malformed.update(revision=malformed["revision"] + 1, capability="arbitrary.provider.call")
    await world.log.append(KIND, malformed, expected_seq=records[-1]["seq"])
    with pytest.raises(ScheduleRefused, match="SCHEDULE_RECOVERY_INVALID"):
        await world.build().list()
    world.capability.run.assert_not_awaited()


def test_schedule_calendar_coalesces_dst_and_missed_runs():
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from hushh_mcp.services.pod_scheduled_tasks import next_run_after

    zone = ZoneInfo("America/Los_Angeles")
    before = int(datetime(2026, 3, 7, 2, 30, tzinfo=zone).timestamp())
    after = next_run_after(before, "daily", "America/Los_Angeles", before)
    assert datetime.fromtimestamp(after, zone).hour == 3  # Nonexistent 02:30 advances.
    following = next_run_after(after, "daily", "America/Los_Angeles", after, anchor_at=before)
    assert datetime.fromtimestamp(following, zone).hour == 2
    assert (
        next_run_after(before, "daily", "America/Los_Angeles", after + 3 * 86400)
        > after + 3 * 86400
    )


@pytest.mark.parametrize(
    ("repeat", "first", "weekdays", "following", "timezone", "monthly_rule"),
    [
        ("weekly", "1970-01-02T09:00:00+00:00", [0, 4], "1970-01-05T09:00:00+00:00", "UTC", None),
        ("monthly", "1970-01-31T09:00:00+00:00", None, "1970-03-31T09:00:00+00:00", "UTC", None),
        (
            "monthly",
            "2027-01-31T09:00:00+00:00",
            None,
            "2027-02-28T09:00:00+00:00",
            "UTC",
            "last_day",
        ),
        (
            "monthly",
            "2028-01-31T23:15:00-08:00",
            None,
            "2028-02-29T23:15:00-08:00",
            "America/Los_Angeles",
            "last_day",
        ),
    ],
)
async def test_recurring_schedule_retains_its_calendar_after_recovery(
    scheduled_tasks, repeat, first, weekdays, following, timezone, monthly_rule
):
    from datetime import datetime

    first_at = int(datetime.fromisoformat(first).timestamp())
    following_at = int(datetime.fromisoformat(following).timestamp())
    world = scheduled_tasks
    world.clock[0] = first_at - 3600
    world.check_grant.return_value = following_at + 3600
    request = schedule_request(
        repeat=repeat,
        weekdays=weekdays,
        monthly_rule=monthly_rule,
        timezone=timezone,
        first_run_at=first_at,
        authorization_expires_at=following_at + 3600,
    )
    task = await world.runtime.create(request, grant={"subject_id": "browser", "version": 1})
    assert task.get("monthly_rule") == monthly_rule
    delivery = world.delivery.offer.await_args.args
    world.clock[0] = first_at
    result = await world.build().run(*delivery[:3])
    assert result["last_run"]["state"] == "completed"
    assert result["state"] == "scheduled"
    assert result["next_run_at"] == following_at
    assert result.get("weekdays") == weekdays
    assert result.get("monthly_rule") == monthly_rule
    assert world.delivery.offer.await_args.args[-1] == following_at
    world.capability.run.assert_awaited_once()
    assert task["id"] == result["id"]
    following_delivery = world.delivery.offer.await_args.args
    world.clock[0] = following_at
    await world.build().run(*following_delivery[:3])
    [recovered] = await world.build().list()
    assert recovered["state"] == "completed"
    assert recovered["recent_runs"] == [
        {
            "id": following_delivery[2],
            "state": "completed",
            "started_at": following_at,
            "finished_at": following_at,
        },
        {"id": delivery[2], "state": "completed", "started_at": first_at, "finished_at": first_at},
    ]


def test_selected_weekdays_reject_an_unapproved_first_run():
    from pydantic import ValidationError

    with pytest.raises(ValidationError, match="Invalid schedule terms"):
        schedule_request(repeat="weekly", weekdays=[0], timezone="UTC")


def test_month_end_rejects_a_first_run_before_the_last_local_day():
    from pydantic import ValidationError

    first_run = int(datetime.fromisoformat("2028-02-29T02:00:00+00:00").timestamp())
    with pytest.raises(ValidationError, match="Invalid schedule terms"):
        schedule_request(
            repeat="monthly",
            monthly_rule="last_day",
            timezone="America/Los_Angeles",
            first_run_at=first_run,
            authorization_expires_at=first_run + 3600,
        )


async def test_month_end_creation_requires_a_qualified_dev_sandbox(monkeypatch):
    from unittest.mock import AsyncMock

    from fastapi import HTTPException, Response

    from api.routes.one import pod_scheduled_tasks as route

    runtime = SimpleNamespace(delivery=object(), create=AsyncMock())
    monkeypatch.setattr(route, "owner", lambda *_args, **_kwargs: (runtime, {}, None))
    monkeypatch.setattr(
        route,
        "verified_session",
        lambda *_args, **_kwargs: (SimpleNamespace(environment="dev"), {}),
    )
    first_run = int(datetime.fromisoformat("2028-02-29T09:00:00+00:00").timestamp())
    request = schedule_request(
        repeat="monthly",
        monthly_rule="last_day",
        timezone="UTC",
        first_run_at=first_run,
        authorization_expires_at=first_run + 3600,
    )
    with pytest.raises(HTTPException) as rejected:
        await route.create_task(request, Response(), authorization="synthetic")
    assert rejected.value.detail["code"] == "SCHEDULE_OCCURRENCE_UNAVAILABLE"
    runtime.create.assert_not_awaited()


@pytest.mark.parametrize(
    ("policy", "repeat", "late_by", "next_offset", "allow_effect"),
    [
        ("skip", "daily", 2 * 86400 + 600, 3 * 86400, False),
        ("run_latest_once", "daily", 2 * 86400 + 600, 2 * 86400, True),
        ("run_latest_once", "weekly", 2 * 86400, 7 * 86400, False),
    ],
)
async def test_missed_delivery_recovers_only_the_approved_slot(
    scheduled_tasks, policy, repeat, late_by, next_offset, allow_effect
):
    world = scheduled_tasks
    first = 1100
    task = await world.runtime.create(
        schedule_request(
            repeat=repeat,
            timezone="UTC",
            authorization_expires_at=900000,
            missed_run_policy=policy,
        ),
        grant={"subject_id": "browser", "version": 1},
    )
    original_delivery = world.delivery.offer.await_args.args

    assert task["missed_run_policy"] == policy
    world.clock[0] = first + late_by
    recovered = world.build()
    result = await recovered.run(*original_delivery[:3])
    assert result["next_run_at"] == first + next_offset
    replacement_delivery = world.delivery.offer.await_args.args
    assert replacement_delivery[2] != original_delivery[2]
    world.capability.run.assert_not_awaited()
    await recovered.run(*original_delivery[:3])
    world.capability.run.assert_not_awaited()
    if allow_effect:
        done = await recovered.run(*replacement_delivery[:3])
        assert done["last_run"]["id"] == replacement_delivery[2]
        assert done["state"] == "scheduled"
        assert done["next_run_at"] == first + 3 * 86400
        await recovered.run(*replacement_delivery[:3])
        world.capability.run.assert_awaited_once()


async def test_recovered_future_exceptions_preserve_preceding_and_following_runs(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = scheduled_tasks
    day = 86400
    first = 1100
    shifted = first + 2 * day + 900
    task = await world.runtime.create(
        schedule_request(repeat="daily", timezone="UTC", authorization_expires_at=400000),
        grant={"subject_id": "browser", "version": 1},
    )
    initial_delivery = world.delivery.offer.await_args.args

    skipped = await world.runtime.control(
        task["id"],
        task["revision"],
        "skip_occurrence",
        confirmed=True,
        original_run_at=first + day,
    )
    with pytest.raises(ScheduleRefused, match="SCHEDULE_REVISION_CONFLICT"):
        await world.runtime.control(
            task["id"],
            task["revision"],
            "reschedule_occurrence",
            confirmed=True,
            original_run_at=first + 2 * day,
            run_at=shifted,
        )
    with pytest.raises(ScheduleRefused, match="SCHEDULE_RESCHEDULE_OUTSIDE_OCCURRENCE"):
        await world.runtime.control(
            task["id"],
            skipped["revision"],
            "reschedule_occurrence",
            confirmed=True,
            original_run_at=first + 2 * day,
            run_at=first + 3 * day,
        )
    edited = await world.runtime.control(
        task["id"],
        skipped["revision"],
        "reschedule_occurrence",
        confirmed=True,
        original_run_at=first + 2 * day,
        run_at=shifted,
    )
    assert edited["next_run_at"] == first
    world.delivery.offer.assert_awaited_once()
    options = await world.build().occurrence_options(task["id"])
    assert options["revision"] == edited["revision"]
    assert options["slots"][:3] == [
        {"original_at": first, "effective_at": first},
        {"original_at": first + 2 * day, "effective_at": shifted},
        {"original_at": first + 3 * day, "effective_at": first + 3 * day},
    ]
    world.clock[0] = first
    result = await world.build().run(*initial_delivery[:3])
    assert result["next_run_at"] == shifted
    assert result["last_run"]["id"] == initial_delivery[2]
    edited_delivery = world.delivery.offer.await_args.args
    world.clock[0] = shifted
    result = await world.build().run(*edited_delivery[:3])
    assert result["next_run_at"] == first + 3 * day
    assert result["last_run"]["id"] == edited_delivery[2]
    assert world.capability.run.await_count == 2


async def test_occurrence_options_include_every_authorized_day_across_dst(scheduled_tasks):
    world = scheduled_tasks
    first = int(datetime.fromisoformat("2025-03-08T09:00:00-08:00").timestamp())
    world.clock[0] = first - 120
    end = world.clock[0] + 366 * 86400
    world.check_grant.return_value = end
    task = await world.runtime.create(
        schedule_request(repeat="daily", first_run_at=first, authorization_expires_at=end),
        grant={"subject_id": "browser", "version": 1},
    )
    options = await world.build().occurrence_options(task["id"])
    assert len(options["slots"]) == 367
    assert options["slots"][-1]["effective_at"] == int(
        datetime.fromisoformat("2026-03-09T09:00:00-07:00").timestamp()
    )


async def test_skip_next_fences_previous_delivery_and_preserves_the_series(scheduled_tasks):
    world = scheduled_tasks
    grant = {"subject_id": "browser", "version": 1}
    task = await world.runtime.create(
        schedule_request(repeat="daily", authorization_expires_at=200000), grant=grant
    )
    skipped = world.delivery.offer.await_args.args
    result = await world.runtime.control(
        task["id"], task["revision"], "skip_next", confirmed=True, caller_grant=grant
    )
    next_delivery = world.delivery.offer.await_args.args
    assert next_delivery[-1] == skipped[-1] + 86400
    assert result["id"] == task["id"] and result["state"] == "scheduled"
    world.clock[0] = skipped[-1]
    await world.build().run(*skipped[:3])
    world.capability.run.assert_not_awaited()
    world.clock[0] = next_delivery[-1]
    await world.build().run(*next_delivery[:3])
    world.capability.run.assert_awaited_once()


@pytest.mark.parametrize("has_successor", [False, True])
async def test_rescheduled_occurrence_fences_old_delivery_and_preserves_series(
    scheduled_tasks, has_successor
):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = scheduled_tasks
    grant = {"subject_id": "browser", "version": 1}
    task = await world.runtime.create(
        schedule_request(
            repeat="daily", authorization_expires_at=200000 if has_successor else 10000
        ),
        grant=grant,
    )
    original = world.delivery.offer.await_args.args
    moved_at = original[-1] + 600
    with pytest.raises(ScheduleRefused, match="SCHEDULE_APPROVAL_REQUIRED"):
        await world.runtime.control(
            task["id"], task["revision"], "reschedule_next", run_at=moved_at
        )
    if has_successor:
        with pytest.raises(ScheduleRefused, match="SCHEDULE_RESCHEDULE_OUTSIDE_OCCURRENCE"):
            await world.runtime.control(
                task["id"],
                task["revision"],
                "reschedule_next",
                confirmed=True,
                run_at=original[-1] + 86400,
            )
    result = await world.runtime.control(
        task["id"],
        task["revision"],
        "reschedule_next",
        confirmed=True,
        run_at=moved_at,
        caller_grant=grant,
    )
    moved = world.delivery.offer.await_args.args
    assert result["next_run_at"] == moved_at
    assert moved != original and moved[-1] == moved_at

    world.clock[0] = original[-1]
    await world.build().run(*original[:3])
    world.capability.run.assert_not_awaited()
    world.clock[0] = moved_at
    await world.build().run(*moved[:3])
    await world.build().run(*moved[:3])
    world.capability.run.assert_awaited_once()
    [recovered] = await world.build().list()
    if has_successor:
        assert recovered["state"] == "scheduled"
        assert recovered["next_run_at"] == original[-1] + 86400
    else:
        assert recovered["state"] == "completed"


async def test_run_now_claims_a_distinct_occurrence_and_keeps_regular_due_time(scheduled_tasks):
    world = scheduled_tasks
    task = await world.runtime.create(
        schedule_request(repeat="daily", authorization_expires_at=200000),
        grant={"subject_id": "browser", "version": 1},
    )
    regular = world.delivery.offer.await_args.args
    requested = await world.runtime.control(task["id"], task["revision"], "run_now", confirmed=True)
    manual = world.delivery.offer.await_args.args
    assert requested["run_now_pending"] and manual[-1] == world.clock[0]
    assert manual[2] != regular[2]

    await world.build().run(*regular[:3])
    world.capability.run.assert_not_awaited()
    restored = await world.build().run(*manual[:3])
    assert restored["state"] == "scheduled" and not restored["run_now_pending"]
    assert restored["next_run_at"] == regular[-1]
    next_delivery = world.delivery.offer.await_args.args
    assert next_delivery[2] != regular[2] and next_delivery[-1] == regular[-1]

    await world.build().run(*manual[:3])
    world.capability.run.assert_awaited_once()
    world.clock[0] = regular[-1]
    await world.build().run(*next_delivery[:3])
    assert world.capability.run.await_count == 2


async def test_session_only_lockdown_pauses_due_work_after_runtime_recovery(scheduled_tasks):
    from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    task = await world.runtime.create(
        schedule_request(), grant={"subject_id": "browser", "version": 1}
    )
    due = world.delivery.offer.await_args.args
    await world.log.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": "pod", "config": {"session_only_lockdown": True}},
    )
    world.clock[0] = due[-1]
    paused = await world.build().run(*due[:3])
    assert paused["state"] == "paused" and paused["last_run"] is None
    world.capability.run.assert_not_awaited()
    offers = world.delivery.offer.await_count
    with pytest.raises(ScheduleRefused, match="SCHEDULE_LOCKDOWN_PAUSED"):
        await world.runtime.create(
            schedule_request(request_id="second-request", first_run_at=world.clock[0] + 120),
            grant={"subject_id": "browser", "version": 1},
            require_background_access=True,
        )
    with pytest.raises(ScheduleRefused, match="SCHEDULE_LOCKDOWN_PAUSED"):
        await world.runtime.control(
            task["id"],
            paused["revision"],
            "resume",
            confirmed=True,
            require_background_access=True,
        )
    assert world.delivery.offer.await_count == offers
    assert (await world.runtime.get(task["id"]))["state"] == "paused"

    await world.log.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": "pod", "config": {"session_only_lockdown": False}},
    )
    await world.build().run(*due[:3])
    world.capability.run.assert_not_awaited()
    await world.runtime.control(task["id"], paused["revision"], "resume", confirmed=True)
    resumed = world.delivery.offer.await_args.args
    world.clock[0] = resumed[-1]
    assert (await world.build().run(*resumed[:3]))["state"] == "completed"
    world.capability.run.assert_awaited_once()


async def test_session_only_lockdown_fences_an_active_offline_claim(scheduled_tasks, monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    read_record = AsyncMock(wraps=world.log._store.get)
    monkeypatch.setattr(world.log._store, "get", read_record)
    await world.runtime.create(schedule_request(), grant={"subject_id": "browser", "version": 1})
    due = world.delivery.offer.await_args.args
    world.clock[0] = due[-1]

    async def lock_during_run(_terms, _occurrence, check):
        await check()
        read_record.reset_mock()
        await check()
        # Unchanged, verified history does not need another per-record read.
        # The next check must nevertheless see a fresh lockdown record.
        read_record.assert_not_awaited()
        await world.log.append(
            POD_CONFIG_RECORD_KIND,
            {"hushh_id": "pod", "config": {"session_only_lockdown": True}},
        )
        await check()
        pytest.fail("The claimed execution continued after lockdown")

    world.capability.run.side_effect = lock_during_run
    with pytest.raises(ScheduleRefused, match="SCHEDULE_LOCKDOWN_PAUSED"):
        await world.runtime.run(*due[:3])
    [task] = await world.build().list()
    assert task["state"] == "needs_review"
    assert task["last_run"]["state"] == "outcome_uncertain"


@pytest.mark.asyncio
async def test_schedule_rejects_horizon_outside_signed_grant_before_persisting(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    world.check_grant.return_value = 1999
    with pytest.raises(ScheduleRefused, match="SCHEDULE_AUTHORIZATION_HORIZON_REFUSED"):
        await world.runtime.create(
            schedule_request(), grant={"subject_id": "browser", "version": 1}
        )
    assert await world.log.replay() == []
    world.capability.prepare.assert_not_awaited()
    world.delivery.offer.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("moved_recurring_run", [False, True])
async def test_schedule_cancel_stays_pending_until_active_work_has_settled(
    scheduled_tasks, moved_recurring_run
):
    from unittest.mock import AsyncMock

    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    request = (
        schedule_request(repeat="daily", authorization_expires_at=200000)
        if moved_recurring_run
        else schedule_request()
    )
    created = await world.runtime.create(request, grant={"subject_id": "browser", "version": 1})
    if moved_recurring_run:
        original = created["next_run_at"]

        def move_regular_run(rows):
            row = rows[created["id"]]
            row.update(
                occurrence_anchor_at=original,
                occurrence_overrides=[{"original_run_at": original, "run_at": original + 600}],
                next_run_at=original + 600,
                revision=row["revision"] + 1,
            )
            return row

        moved = await world.runtime.journal.change(move_regular_run)
        await world.runtime.control(
            created["id"],
            moved["revision"],
            "run_now",
            confirmed=True,
        )
    delivery = world.delivery.offer.call_args.args
    world.clock[0] = 1101
    entered, finish = asyncio.Event(), asyncio.Event()

    async def effect(terms, occurrence, check):
        entered.set()
        await finish.wait()
        with pytest.raises(ScheduleRefused, match="SCHEDULE_AUTHORITY_CHANGED"):
            await check()
        return "cancelled"

    world.capability.run = AsyncMock(side_effect=effect)
    running = asyncio.create_task(world.runtime.run(*delivery[:3]))
    await asyncio.wait_for(entered.wait(), 2)
    row = await world.runtime.get(delivery[0])
    cancelled = await world.runtime.control(row["id"], row["revision"], "cancel")
    assert cancelled["state"] == "cancelling"
    world.permit.release.assert_not_awaited()
    finish.set()
    assert (await running)["state"] == "cancelled"
    world.permit.release.assert_awaited_once()


async def test_schedule_slow_cleanup_keeps_cancellation_pending_then_releases_admission(
    scheduled_tasks, monkeypatch
):
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_scheduled_lease
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    monkeypatch.setattr(pod_scheduled_lease, "RENEW_SECONDS", 0.001)
    monkeypatch.setattr(pod_scheduled_lease, "CLEANUP_SECONDS", 0.01)
    world = scheduled_tasks
    await world.runtime.create(schedule_request(), grant={"subject_id": "browser", "version": 1})
    delivery = world.delivery.offer.call_args.args
    world.clock[0] = 1101
    entered, stopping, cleanup = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def effect(terms, occurrence, check):
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            stopping.set()
            await cleanup.wait()
            raise

    world.capability.run = AsyncMock(side_effect=effect)
    running = asyncio.create_task(world.runtime.run(*delivery[:3]))
    await asyncio.wait_for(entered.wait(), 2)
    row = await world.runtime.get(delivery[0])
    await world.runtime.control(row["id"], row["revision"], "cancel")
    try:
        await asyncio.wait_for(stopping.wait(), 2)
        with pytest.raises(ScheduleRefused, match="SCHEDULE_CLEANUP_UNCONFIRMED"):
            await running
        assert (await world.runtime.get(row["id"]))["state"] == "cancelling"
        world.permit.release.assert_not_awaited()
    finally:
        cleanup.set()

    async def settled():
        while world.runtime.runner._cleanup:
            await asyncio.sleep(0.001)

    await asyncio.wait_for(settled(), 2)
    assert (await world.runtime.get(row["id"]))["state"] == "cancelled"
    world.permit.release.assert_awaited_once()
    assert (await world.build().run(*delivery[:3]))["state"] == "cancelled"
    world.capability.run.assert_awaited_once()
    world.capability.run.assert_awaited_once()


def test_schedule_delivery_is_model_independent_but_refuses_a_foreign_queue(monkeypatch):
    from hushh_mcp.services.pod_files import model_binding
    from hushh_mcp.services.pod_files.provisioning import coordinates
    from hushh_mcp.services.pod_scheduled_delivery import GcpScheduledDelivery
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    names = coordinates("synthetic-owner", "owner-project", "us-central1")
    settings = {
        "K_SERVICE": "synthetic-pod",
        "HUSSH_ID": "synthetic-owner",
        "HUSSH_POD_USER_ADC_ENABLED": "true",
        "HUSSH_POD_KMS_KEY": "projects/owner-project/locations/us-central1/keyRings/owner/cryptoKeys/pod",
        "POD_FILES_TASK_QUEUE": names["queue"],
        "POD_FILES_WORKER_SERVICE_ACCOUNT": names["worker"],
        "POD_FILES_ENABLED": "false",
    }
    for name, value in settings.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)

    def no_model_for_clock_delivery():
        pytest.fail("Publishing a metadata-only wake must not resolve a Files model")

    monkeypatch.setattr(model_binding, "organization_model_binding", no_model_for_clock_delivery)
    delivery = GcpScheduledDelivery(None)
    delivery.require_ready()
    monkeypatch.setenv(
        "POD_FILES_TASK_QUEUE", names["queue"].replace("owner-project", "foreign-project")
    )
    with pytest.raises(ScheduleRefused, match="SCHEDULE_DELIVERY_NOT_CONFIGURED"):
        delivery.require_ready()


@pytest.mark.asyncio
@pytest.mark.parametrize("restart", [False, True])
async def test_resident_schedule_delivery_executes_due_occurrence_and_rehydrates_from_sealed_log(
    scheduled_tasks, monkeypatch, restart
):
    from hushh_mcp.services.pod_scheduled_delivery import ResidentScheduledDelivery
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleAccess, ScheduledTasks

    monkeypatch.setenv("ACE_SANDBOX_ID", "sandbox-test-01")
    monkeypatch.setenv("ACE_SANDBOX_REVISION", "rev-1")
    monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)
    monkeypatch.delenv("K_SERVICE", raising=False)

    world = scheduled_tasks
    world.clock[0] = 1000
    delivery = ResidentScheduledDelivery(clock=lambda: world.clock[0])
    runtime = ScheduledTasks(
        access=ScheduleAccess("owner", "pod", "epoch", world.runtime.access.check),
        log=world.log,
        capabilities={"agent_files.organize_file.v1": world.capability},
        delivery=delivery,
        admission=world.runtime.admission,
        check_grant=world.check_grant,
        clock=lambda: world.clock[0],
    )
    delivery.bind_runner(runtime.run)

    # A fresh resident process has the same sealed journal and no surviving timers.
    creator = world.runtime if restart else runtime
    created = await creator.create(
        schedule_request(first_run_at=1001),
        grant={"subject_id": "browser", "version": 1},
    )
    assert created["state"] == "scheduled"
    world.clock[0] = 1001
    if restart:
        delivery.ensure_rehydrated(runtime)
    for _ in range(200):
        if (await runtime.get(created["id"]))["state"] == "completed":
            break
        await asyncio.sleep(0.01)
    assert world.capability.run.await_count == 1
    assert (await runtime.get(created["id"]))["state"] == "completed"


async def test_active_schedule_renews_its_claim_without_extending_the_approved_deadline(
    scheduled_tasks, monkeypatch
):
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_scheduled_lease

    # Every renewal is a durable append. Leave the reader time to finish on a slow disk.
    monkeypatch.setattr(pod_scheduled_lease, "RENEW_SECONDS", 0.05)
    world = scheduled_tasks
    world.capability.max_active_seconds = 300
    await world.runtime.create(schedule_request(), grant={"subject_id": "browser", "version": 1})
    delivery = world.delivery.offer.call_args.args
    world.clock[0] = 1101

    async def renewed(previous):
        while (await world.log.replay())[-1]["payload"]["last_run"]["lease_until"] <= previous:
            await asyncio.sleep(0.001)

    async def effect(terms, occurrence, check):
        # Model/provider work can exceed the old fixed 180-second window.
        for _ in range(5):
            previous = (await world.log.replay())[-1]["payload"]["last_run"]["lease_until"]
            world.clock[0] += 45
            await check()
            await asyncio.wait_for(renewed(previous), 3)
        return "completed"

    world.capability.run = AsyncMock(side_effect=effect)
    result = await world.runtime.run(*delivery[:3])
    assert result["state"] == "completed"
    assert result["last_run"]["deadline_at"] == 1401
    assert result["last_run"]["lease_until"] <= 1401
    assert result["authorization_expires_at"] == 2000
    assert (await world.build().run(*delivery[:3]))["state"] == "completed"
    world.capability.run.assert_awaited_once()
    world.permit.release.assert_awaited_once()


@pytest.mark.parametrize("recover_uncertain", [False, True])
async def test_schedule_settlement_failure_cannot_acknowledge_update_idle(
    scheduled_tasks, recover_uncertain
):
    from unittest.mock import AsyncMock

    from hushh_mcp.services.pod_scheduled_tasks import KIND, ScheduleRefused

    world = scheduled_tasks
    await world.runtime.create(schedule_request(), grant={"subject_id": "browser", "version": 1})
    delivery = world.delivery.offer.call_args.args
    original_append = world.log.append

    async def append(kind, payload, **kwargs):
        terminal = {"completed"} if recover_uncertain else {"completed", "outcome_uncertain"}
        if kind == KIND and payload.get("last_run", {}).get("state") in terminal:
            raise ScheduleRefused("SCHEDULE_SETTLEMENT_UNCONFIRMED")
        return await original_append(kind, payload, **kwargs)

    world.log.append = AsyncMock(side_effect=append)
    world.clock[0] = 1101
    with pytest.raises(ScheduleRefused, match="SCHEDULE_SETTLEMENT_UNCONFIRMED"):
        await world.runtime.run(*delivery[:3])
    expected = "outcome_uncertain" if recover_uncertain else "running"
    assert (await world.log.replay())[-1]["payload"]["last_run"]["state"] == expected
    assert world.permit.release.await_count == int(recover_uncertain)
    assert not world.runtime.runner._cleanup
    assert bool(world.runtime.runner.cleanup_failures) is not recover_uncertain
    assert (await world.build().run(*delivery[:3]))["state"] == (
        "needs_review" if recover_uncertain else "running"
    )
    world.capability.run.assert_awaited_once()


@pytest.mark.parametrize("authority_loss", ["revoked", "expired"])
async def test_schedule_authority_loss_cancels_work_before_releasing_update_admission(
    scheduled_tasks, monkeypatch, authority_loss
):
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_scheduled_lease
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    monkeypatch.setattr(pod_scheduled_lease, "RENEW_SECONDS", 0.001)
    world = scheduled_tasks
    await world.runtime.create(schedule_request(), grant={"subject_id": "browser", "version": 1})
    delivery = world.delivery.offer.call_args.args
    world.clock[0] = 1101
    entered, stopping, cleanup = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def effect(terms, occurrence, check):
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            stopping.set()
            await cleanup.wait()
            raise

    world.capability.run = AsyncMock(side_effect=effect)
    running = asyncio.create_task(world.runtime.run(*delivery[:3]))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        if authority_loss == "revoked":
            world.check_grant.side_effect = ScheduleRefused("SCHEDULE_GRANT_REVOKED")
        else:
            world.clock[0] = 2001
        await asyncio.wait_for(stopping.wait(), 2)
        world.permit.release.assert_not_awaited()
    finally:
        cleanup.set()
        if not stopping.is_set():
            running.cancel()
    with pytest.raises(ScheduleRefused):
        await running
    records = await world.log.replay()
    assert records[-1]["payload"]["last_run"]["state"] == "outcome_uncertain"
    assert (await world.build().run(*delivery[:3]))["state"] == "needs_review"
    world.capability.run.assert_awaited_once()
    world.permit.release.assert_awaited_once()


async def test_control_cannot_advance_an_exact_time_capability(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_mail import ScheduledMailFollowup
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    world.capability.allow_run_now = ScheduledMailFollowup.allow_run_now
    row = await world.runtime.create(
        schedule_request(), grant={"subject_id": "browser", "version": 1}
    )
    with pytest.raises(ScheduleRefused, match="SCHEDULE_RUN_NOW_REFUSED"):
        await world.runtime.control(row["id"], row["revision"], "run_now", confirmed=True)
    assert (await world.runtime.get(row["id"]))["next_run_at"] == 1100
    world.capability.run.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_different_request_for_the_same_approval_names_the_existing_schedule(
    scheduled_tasks,
):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    grant = {"subject_id": "browser", "version": 1}
    first = await world.runtime.create(schedule_request(), grant=grant)
    with pytest.raises(ScheduleRefused) as refused:
        await world.runtime.create(schedule_request(first_run_at=1200), grant=grant)
    assert refused.value.code == "SCHEDULE_REQUEST_CONFLICT"
    assert refused.value.schedule_id == first["id"]


def test_the_route_returns_the_schedule_only_where_a_refusal_names_one():
    from api.routes.one.pod_scheduled_tasks import refused
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    named = refused(
        ScheduleRefused("SCHEDULE_REQUEST_CONFLICT", schedule_id="schedule_" + "a" * 32)
    )
    assert (named.status_code, named.detail) == (
        409,
        {"code": "SCHEDULE_REQUEST_CONFLICT", "schedule_id": "schedule_" + "a" * 32},
    )
    assert refused(ScheduleRefused("SCHEDULE_TERMINAL")).detail == {"code": "SCHEDULE_TERMINAL"}


@pytest.mark.asyncio
async def test_a_stopped_schedule_is_replaced_by_a_new_approval_and_history_stays_valid(
    scheduled_tasks,
):
    world = scheduled_tasks
    grant = {"subject_id": "browser", "version": 1}
    first = await world.runtime.create(schedule_request(), grant=grant)
    old_delivery = world.delivery.offer.call_args.args[:3]
    stopped = await world.runtime.control(first["id"], first["revision"], "cancel")
    assert stopped["state"] == "cancelled"

    replaced = await world.runtime.create(schedule_request(first_run_at=1200), grant=grant)
    assert replaced["id"] == first["id"]
    assert replaced["state"] == "scheduled"
    assert replaced["next_run_at"] == 1200
    assert replaced["revision"] > stopped["revision"]
    assert replaced["last_run"] is None

    # The sealed history replays with the replacement, and the stopped delivery never runs the effect.
    restarted = world.build()
    assert [row["state"] for row in await restarted.list()] == ["scheduled"]
    world.clock[0] = 1201
    await restarted.run(*old_delivery)
    world.capability.run.assert_not_awaited()
    world.capability.run.return_value = "completed"
    new_delivery = world.delivery.offer.call_args.args[:3]
    assert (await restarted.run(*new_delivery))["state"] == "completed"
    world.capability.run.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_schedule_that_completed_is_never_replaced(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    grant = {"subject_id": "browser", "version": 1}
    created = await world.runtime.create(schedule_request(), grant=grant)
    delivery = world.delivery.offer.call_args.args[:3]
    world.clock[0] = 1101
    assert (await world.runtime.run(*delivery))["state"] == "completed"
    with pytest.raises(ScheduleRefused) as refused:
        await world.runtime.create(schedule_request(first_run_at=1500), grant=grant)
    assert refused.value.code == "SCHEDULE_REQUEST_CONFLICT"
    assert refused.value.schedule_id == created["id"]
    world.capability.run.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_schedule_that_could_not_confirm_its_send_is_not_replaced_until_stopped(
    scheduled_tasks,
):
    from hushh_mcp.services.pod_scheduled_tasks import ScheduleRefused

    world = scheduled_tasks
    grant = {"subject_id": "browser", "version": 1}
    created = await world.runtime.create(schedule_request(), grant=grant)
    delivery = world.delivery.offer.call_args.args[:3]
    world.clock[0] = 1101
    world.capability.run.side_effect = RuntimeError("synthetic provider failure")
    with pytest.raises(RuntimeError):
        await world.runtime.run(*delivery)
    uncertain = await world.runtime.get(created["id"])
    assert (uncertain["state"], uncertain["last_run"]["state"]) == (
        "needs_review",
        "outcome_uncertain",
    )

    with pytest.raises(ScheduleRefused) as refused:
        await world.runtime.create(schedule_request(first_run_at=1500), grant=grant)
    assert refused.value.code == "SCHEDULE_REQUEST_CONFLICT"

    stopped = await world.runtime.control(created["id"], uncertain["revision"], "cancel")
    assert stopped["state"] == "cancelled"
    again = await world.runtime.create(schedule_request(first_run_at=1500), grant=grant)
    assert (again["state"], again["next_run_at"]) == ("scheduled", 1500)


@pytest.mark.asyncio
async def test_approved_work_does_not_belong_to_the_device_that_woke_it(monkeypatch):
    """A phone's chat arms timers for schedules a browser approved. Removing the phone must
    not refuse their tools: each runs under its own approval."""
    from hushh_mcp.services.pod_files import jobs
    from hushh_mcp.services.pod_scheduled_delivery import ResidentScheduledDelivery
    from hushh_mcp.services.pod_subject_work import CURRENT_SUBJECT, run_until_revoked

    ran_for = {}

    async def scheduled(*_ids):
        ran_for["schedule"] = CURRENT_SUBJECT.get()

    async def organize(*_ids):
        ran_for["files"] = CURRENT_SUBJECT.get()

    monkeypatch.setattr(jobs, "run_job", organize)
    delivery = ResidentScheduledDelivery(clock=lambda: 1000, runner=scheduled)

    async def phone_chat():
        delivery._arm("schedule_" + "a" * 32, 1, "b" * 32, 1000)
        jobs._schedule_resident_job("job", "delivery")

    await run_until_revoked("phone", phone_chat())
    while len(ran_for) < 2:
        await asyncio.sleep(0)
    assert ran_for == {"schedule": "", "files": ""}


OWNER_GRANT = {"subject_id": "browser", "version": 1}


async def _updated_agent(world, **changes):
    """A recurring schedule approved on one agent version, seen by the next version."""
    from unittest.mock import AsyncMock

    world.capability.renew = AsyncMock(return_value={"file_revision": 1, "agent_version": "next"})
    request = {"repeat": "daily", "authorization_expires_at": 500_000, **changes}
    created = await world.runtime.create(schedule_request(**request), grant=OWNER_GRANT)
    wake = world.delivery.offer.await_args.args[:3]
    world.delivery.offer.reset_mock()
    return created, wake, world.build("next-version")


async def test_an_agent_update_asks_for_approval_and_one_tap_restores_the_same_schedule(
    scheduled_tasks,
):
    world = scheduled_tasks
    created, wake, updated = await _updated_agent(world)
    world.clock[0] = 1101
    # The update itself never runs the work.
    assert (await updated.run(*wake))["state"] == "needs_review"
    world.capability.run.assert_not_awaited()
    [shown] = await updated.list()
    assert shown["approval_needed"] is True
    before = (await world.log.replay())[-1]["payload"]

    phone = {"subject_id": "phone", "version": 4}
    approved = await updated.control(
        created["id"], shown["revision"], "approve_again", confirmed=True, caller_grant=phone
    )
    assert approved["state"] == "scheduled"
    assert "approval_needed" not in approved
    after = (await world.log.replay())[-1]["payload"]
    for kept in (
        "title",
        "capability",
        "repeat",
        "timezone",
        "first_run_at",
        "authorization_expires_at",
        "request_fingerprint",
    ):
        assert after[kept] == before[kept]
    assert after["incarnation"] == "next-version"
    assert after["terms"] == {"file_revision": 1, "agent_version": "next"}
    # The person who tapped is the approver, with the access the work already had.
    assert after["grant"] == {**phone, "scopes": before["grant"]["scopes"]}
    # The missed time is not made up; the next regular time is.
    assert after["next_run_at"] == 1100 + 86400
    world.capability.run.assert_not_awaited()

    # The wake from before the approval is spent. The new one runs once.
    await updated.run(*wake)
    world.capability.run.assert_not_awaited()
    world.clock[0] = 1101 + 86400
    await updated.run(*world.delivery.offer.await_args.args[:3])
    world.capability.run.assert_awaited_once()


@pytest.mark.parametrize(
    ("changed", "code"),
    [
        ({"confirmed": False}, "SCHEDULE_APPROVAL_REQUIRED"),
        ({"caller_grant": None}, "SCHEDULE_GRANT_REFUSED"),
        ({"revision": 99}, "SCHEDULE_REVISION_CONFLICT"),
    ],
)
async def test_approving_again_needs_the_owners_own_current_tap(scheduled_tasks, changed, code):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = scheduled_tasks
    created, _, updated = await _updated_agent(world)
    call = {
        "revision": created["revision"],
        "confirmed": True,
        "caller_grant": OWNER_GRANT,
        **changed,
    }
    count = len(await world.log.replay())
    with pytest.raises(ScheduleRefused, match=code):
        await updated.control(created["id"], operation="approve_again", **call)
    assert len(await world.log.replay()) == count
    world.delivery.offer.assert_not_awaited()


async def test_approving_again_never_extends_widens_or_repeats_an_approval(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = scheduled_tasks
    created, _, updated = await _updated_agent(world)

    async def approve(runtime):
        return await runtime.control(
            created["id"],
            created["revision"],
            "approve_again",
            confirmed=True,
            caller_grant=OWNER_GRANT,
        )

    # Nothing to approve while the agent is unchanged.
    assert "approval_needed" not in await world.runtime.get(created["id"])
    with pytest.raises(ScheduleRefused, match="SCHEDULE_APPROVAL_CURRENT"):
        await approve(world.runtime)
    # Work that now needs more access than was approved is a new schedule.
    world.capability.required_scopes = ("pod.act", "files.manage", "pkm.read")
    with pytest.raises(ScheduleRefused, match="SCHEDULE_NEW_APPROVAL_REQUIRED"):
        await approve(updated)
    world.capability.required_scopes = ("pod.act", "files.manage")
    # An approver whose own access ends first cannot cover the rest of the schedule.
    world.check_grant.return_value = 400_000
    with pytest.raises(ScheduleRefused, match="SCHEDULE_AUTHORIZATION_HORIZON_REFUSED"):
        await approve(updated)
    world.check_grant.return_value = 10_000_000
    # Past its end date the approval is over.
    world.clock[0] = 500_000
    assert "approval_needed" not in await updated.get(created["id"])
    with pytest.raises(ScheduleRefused, match="SCHEDULE_APPROVAL_CURRENT"):
        await approve(updated)
    world.delivery.offer.assert_not_awaited()


async def test_a_run_with_an_unknown_outcome_is_never_approved_past(scheduled_tasks):
    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

    world = scheduled_tasks
    created, wake, updated = await _updated_agent(world)
    world.clock[0] = 1101
    world.capability.run.return_value = "outcome_uncertain"
    await world.runtime.run(*wake)
    shown = await updated.get(created["id"])
    assert shown["state"] == "needs_review"
    assert "approval_needed" not in shown
    with pytest.raises(ScheduleRefused, match="SCHEDULE_APPROVAL_CURRENT"):
        await updated.control(
            created["id"],
            shown["revision"],
            "approve_again",
            confirmed=True,
            caller_grant=OWNER_GRANT,
        )


async def test_a_paused_schedule_stays_paused_when_approved_again(scheduled_tasks):
    world = scheduled_tasks
    created, _, _ = await _updated_agent(world)
    paused = await world.runtime.control(created["id"], created["revision"], "pause")
    updated = world.build("next-version")
    approved = await updated.control(
        created["id"],
        paused["revision"],
        "approve_again",
        confirmed=True,
        caller_grant=OWNER_GRANT,
    )
    assert approved["state"] == "paused"
    world.delivery.offer.assert_not_awaited()
    resumed = await updated.control(created["id"], approved["revision"], "resume", confirmed=True)
    assert resumed["state"] == "scheduled"


async def test_the_owner_is_told_once_that_an_update_ended_an_approval(
    scheduled_tasks, monkeypatch
):
    from hushh_mcp.services.pod_hub_client import PodHubClient
    from hushh_mcp.services.pod_scheduled_notices import ScheduledRunNotices
    from hushh_mcp.services.scheduled_run_notice import ScheduledRunNotice

    world = scheduled_tasks
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED", "true")
    sent = []

    def publish(self, path, **kwargs):
        sent.append(kwargs["json"])
        return SimpleNamespace(status_code=204)

    monkeypatch.setattr(PodHubClient, "post", publish)
    created, wake, updated = await _updated_agent(world)
    updated.notices = ScheduledRunNotices(updated.journal, world.delivery)
    world.clock[0] = 1101
    await updated.run(*wake)
    world.clock[0] = 1200
    await updated.run(*wake)
    first, retry = sent
    validated = ScheduledRunNotice.model_validate(first)
    assert validated.transition == "review"
    assert validated.outcome is None
    assert (first["schedule_id"], first["occurrence_id"]) == (created["id"], wake[2])
    # The hub keeps one alert per run and reason, so a retried wake is not a second alert.
    assert first["transition_id"] == retry["transition_id"]
    assert set(first) == {
        "schedule_id",
        "occurrence_id",
        "transition_id",
        "transition",
        "settled_at",
    }
    # End-to-end check on the exact user-facing words rendered for a routine waiting for approval.
    from hushh_mcp.services import system_push_delivery as sys_push

    approval_push = sys_push._notification(
        None,
        {"source_kind": "scheduled_run", "recipient_user_id": "owner-1"},
        {
            "schedule_id": validated.schedule_id,
            "occurrence_id": validated.occurrence_id,
            "transition": validated.transition,
        },
    )
    assert approval_push["title"] == "Routine needs approval"
    assert approval_push["body"] == "Your routine is waiting for your OK. Tap to review."
    await updated.control(
        created["id"],
        created["revision"],
        "approve_again",
        confirmed=True,
        caller_grant=OWNER_GRANT,
    )
    await updated.run(*wake)
    assert len(sent) == 2


@pytest.mark.asyncio
async def test_failed_routine_emits_failed_outcome_and_honest_push_copy(
    scheduled_tasks, monkeypatch
):
    """A failed scheduled run emits outcome='failed' and never tells the user it finished."""
    from hushh_mcp.services import system_push_delivery as sys_push
    from hushh_mcp.services.pod_hub_client import PodHubClient
    from hushh_mcp.services.pod_scheduled_notices import ScheduledRunNotices
    from hushh_mcp.services.scheduled_run_notice import NOTICE_PATH, ScheduledRunNotice

    world = scheduled_tasks
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED", "true")
    payloads: list[dict] = []

    def publish(self, path, **kwargs):
        assert path == NOTICE_PATH
        payloads.append(kwargs["json"])
        return SimpleNamespace(status_code=204)

    monkeypatch.setattr(PodHubClient, "post", publish)

    failed_task = await world.runtime.create(
        schedule_request(repeat="daily", authorization_expires_at=100000),
        grant={"subject_id": "browser", "version": 1},
    )
    failed_delivery = world.delivery.offer.await_args.args
    world.runtime.notices = ScheduledRunNotices(world.runtime.journal, world.delivery)
    world.clock[0] = 1101
    world.capability.run.return_value = "failed"
    await world.runtime.run(*failed_delivery[:3])

    assert len(payloads) == 1
    failed_notice = ScheduledRunNotice.model_validate(payloads[0])
    assert failed_notice.schedule_id == failed_task["id"]
    assert failed_notice.transition == "finished"
    assert failed_notice.outcome == "failed"

    failed_push = sys_push._notification(
        None,
        {"source_kind": "scheduled_run", "recipient_user_id": "owner-1"},
        {
            "schedule_id": failed_notice.schedule_id,
            "occurrence_id": failed_notice.occurrence_id,
            "transition": failed_notice.transition,
            "outcome": failed_notice.outcome,
        },
    )
    assert failed_push["title"] == "Routine didn't finish"
    assert failed_push["body"] == "A routine hit an issue. Tap to check what happened."


def test_a_waiting_email_is_announced_but_never_approved_in_one_tap():
    from hushh_mcp.services.pod_scheduled_recurrence import (
        needs_approval_again,
        update_ended_approval,
    )

    row = {
        "incarnation": "before",
        "authorization_expires_at": 2000,
        "capability": "agent_email.send_followup.v1",
        "state": "scheduled",
        "last_run": None,
    }
    assert update_ended_approval(row, "after", 1000)
    assert not needs_approval_again(row, "after", 1000)
    assert not update_ended_approval(row, "before", 1000)
    parked = {**row, "checkpoint": {"phase": "needs_review"}}
    assert not update_ended_approval(parked, "after", 1000)
