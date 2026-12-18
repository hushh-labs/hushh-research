"""Browser HTTP admission and private response boundaries."""

import asyncio

import pytest

from tests.helpers.pod_browser import task_runtime_fixture


async def test_owner_snapshot_preserves_v1_picker_wire_after_internal_account_selection(
    monkeypatch,
):
    from types import SimpleNamespace

    from hushh_mcp.services.pod_browser.credential_contracts import CredentialUseRequest
    from tests.helpers.pod_browser import approved_task

    fixture = task_runtime_fixture(monkeypatch)
    snapshot = await approved_task(fixture)
    task = fixture.runtime._tasks[snapshot.binding.task_id]
    selected = CredentialUseRequest.model_validate(
        {
            "operation_id": "credential_operation_1",
            "handle": "sec_" + "a" * 16,
            "origin": "https://example.com",
            "control_epoch": task.control.control_epoch,
            "targets": {
                "username": {"x": 1, "y": 1},
                "password": {"x": 2, "y": 2},
                "submit": {"x": 3, "y": 3},
            },
        }
    )
    lease_public_metadata = {
        "id": "lease_" + "a" * 32,
        "public_key": "A" * 43,
        "expires_at": 1900,
    }
    task.control.credentials = SimpleNamespace(
        selection=selected, lease_key=lease_public_metadata, owner_pending=True
    )
    try:
        wire = fixture.runtime._owner_snapshot(task).model_dump(mode="json")
        assert wire["credential_request"] == {
            "operation_id": selected.operation_id,
            "handle": "owner_selection",
            "origin": selected.origin,
            "lease_key": lease_public_metadata,
        }
        assert task.control.credentials.selection.handle == "sec_" + "a" * 16
    finally:
        task.control.credentials = None
        fixture.model.release.set()
        await fixture.runtime.drain()


@pytest.mark.parametrize("purpose", ["model_process", "credential_fill"])
async def test_browser_hub_approval_separates_owner_and_signed_machine_authority(
    monkeypatch, purpose
):
    import time
    from unittest.mock import AsyncMock

    from fastapi import FastAPI, Header, HTTPException
    from httpx import ASGITransport, AsyncClient

    from api.routes.one import pod_browser_approval as route
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    async def owner(authorization: str | None = Header(None)):
        if authorization != "Bearer synthetic-owner":
            raise HTTPException(401)
        return {"user_id": "owner"}

    async def machine(request, authorization, *, owner_bound):
        assert owner_bound
        return (
            VerifiedPod("pod", key_id="signed-key")
            if authorization == "Bearer synthetic-pod"
            else None
        )

    mutate = AsyncMock(return_value={"status": "confirmed"})
    monkeypatch.setattr(route, "verify_pod_request", machine)
    monkeypatch.setattr(route, "mutate_browser_review", mutate)
    monkeypatch.setattr(route, "personal_agent_enabled", lambda: True)
    app = FastAPI()
    app.include_router(route.router)
    app.dependency_overrides[route.require_vault_owner_token] = owner
    review = {
        "binding": {
            "owner_id": "owner",
            "pod_id": "pod",
            "incarnation": "epoch",
            "task_id": "task",
            "environment": "development",
            "expires_at": int(time.time()) + 600,
        },
        "purpose": purpose,
        "commitment": "a" * 64,
        "pod_key_id": "key",
        "environment": "dev",
        "epoch": 1,
        "service_uid": "uid",
    }
    body = {"review": review, "directive_id": "dir_" + "a" * 32, "confirmed": True}
    root = "/api/one/pod/browser-approval"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://hub") as client:
        for credential, suffix, payload, expected in (
            ("synthetic-pod", "/confirm", body, 401),
            ("synthetic-owner", "/issue", {"review": review}, 401),
            ("synthetic-owner", "/confirm", {**body, "confirmed": False}, 403),
            (
                "synthetic-owner",
                "/confirm",
                {
                    **body,
                    "review": {**review, "binding": {**review["binding"], "owner_id": "another"}},
                },
                403,
            ),
        ):
            response = await client.post(
                root + suffix, headers={"Authorization": "Bearer " + credential}, json=payload
            )
            assert response.status_code == expected
        invalid = await client.post(
            root + "/confirm",
            headers={"Authorization": "Bearer synthetic-owner"},
            json={**body, "private_secret": "synthetic-private-value"},
        )
        assert invalid.status_code == 422 and "synthetic-private-value" not in invalid.text
        large = await client.post(root + "/confirm", content=b"x" * 16385)
        assert large.status_code == 413
        mutate.assert_not_awaited()
        confirmed = await client.post(
            root + "/confirm", headers={"Authorization": "Bearer synthetic-owner"}, json=body
        )
        assert confirmed.status_code == 200
        assert confirmed.headers["Cache-Control"] == "no-store, private"
        assert mutate.await_args.args[0] == "confirm"
        assert mutate.await_args.kwargs["principal"] is None


async def test_browser_routes_default_closed_and_input_validation_never_echoes_secrets(monkeypatch):
    from types import SimpleNamespace

    from fastapi import FastAPI, HTTPException
    from httpx import ASGITransport, AsyncClient

    from api.routes.one import pod_browser

    async def held():
        return None

    authority = SimpleNamespace(environment="development", require_held=held)
    scopes = {"browser.invoke", "browser.observe", "browser.control"}

    def verified(authorization, *, role, scope):
        if authorization != "Bearer owner-session" or scope not in scopes:
            raise HTTPException(403, detail={"code": "role_mismatch"})
        return authority, {"user_id": "owner", "hushh_id": "pod", "exp": 1900}

    monkeypatch.setattr(pod_browser, "verified_session", verified)
    monkeypatch.setattr(pod_browser, "pod_incarnation", lambda: "epoch")
    app = FastAPI()
    app.include_router(pod_browser.router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://pod") as client:
        path = "/api/one/pod/browser"
        headers = {"Authorization": "Bearer owner-session"}
        denied = await client.get(
            path + "/capability", headers={"Authorization": "Bearer device-session"}
        )
        assert denied.status_code == 403
        capability = await client.get(path + "/capability", headers=headers)
        assert capability.json() == {
            "available": False,
            "public_research_only": False,
            "code": "BROWSER_CLOUD_GATE_UNAVAILABLE",
            "remembered_sessions_available": False,
            "saved_logins_available": False,
            "owner_id": "owner",
            "pod_id": "pod",
            "incarnation": "epoch",
            "environment": "development",
        }
        refused = await client.post(
            path + "/tasks",
            headers=headers,
            json={
                "request_id": "request_1",
                "goal": "private goal",
                "allowed_origins": ["https://example.com"],
            },
        )
        assert refused.status_code == 503
        invalid = await client.post(
            path + "/tasks/task/input",
            headers={**headers, "X-Browser-Pod-Incarnation": "epoch"},
            json={
                "operation": "type",
                "sequence": 1,
                "control_epoch": 1,
                "x": "owner-password",
                "y": 1,
                "text": "owner-secret",
            },
        )
        assert invalid.status_code == 422
        assert "owner-password" not in invalid.text and "owner-secret" not in invalid.text
        for suffix in ("credentials/use", "credentials/transient"):
            invalid_private = await client.post(
                path + "/tasks/task/" + suffix,
                headers={**headers, "X-Browser-Pod-Incarnation": "epoch"},
                json={
                    "operation_id": "owner-password",
                    "handle": "owner-secret",
                    "control_epoch": "owner-secret",
                },
            )
            assert invalid_private.status_code == 422
            assert (
                "owner-password" not in invalid_private.text
                and "owner-secret" not in invalid_private.text
            )
        scopes.remove("browser.control")
        catalog_denied = await client.get(
            path + "/tasks/task/credentials?origin=https://example.com",
            headers={**headers, "X-Browser-Pod-Incarnation": "epoch"},
        )
        assert catalog_denied.status_code == 403
        scopes.add("browser.control")
        fixture = task_runtime_fixture(monkeypatch)
        app.state.browser_task_runtime = fixture.runtime
        accepted = await client.post(
            path + "/tasks",
            headers=headers,
            json={
                "request_id": "request_1",
                "goal": "Review a public page.",
                "allowed_origins": ["https://example.com"],
                "fields": [],
            },
        )
        assert accepted.status_code == 202
        task_id = accepted.json()["binding"]["task_id"]
        await fixture.runtime._tasks[task_id].worker
        discovered = await client.get(path + "/tasks", headers=headers)
        assert discovered.status_code == 200
        assert discovered.json()[0]["binding"]["task_id"] == task_id
        assert not {"goal", "review", "summary", "frame"} & set(discovered.json()[0])
        pinned = {**headers, "X-Browser-Pod-Incarnation": "epoch"}
        status = await client.get(path + "/tasks/" + task_id, headers=pinned)
        approved = await client.post(
            path + "/tasks/" + task_id + "/review",
            headers=pinned,
            json={
                "review_id": status.json()["review"]["review_id"],
                "receipt": "synthetic-owner-receipt-" + "x" * 32,
            },
        )
        assert approved.status_code == 200
        await asyncio.wait_for(fixture.model.entered.wait(), 2)
        preview = await client.get(path + "/tasks/" + task_id + "/frame", headers=pinned)
        assert preview.content.startswith(b"\x89PNG\r\n\x1a\n")
        assert preview.headers["x-browser-task-id"] == task_id
        assert preview.headers["x-browser-pod-incarnation"] == "epoch"
        assert preview.headers["cache-control"] == "no-store, private"
        switched = await client.get(
            path + "/tasks/" + task_id + "/frame",
            headers={**headers, "X-Browser-Pod-Incarnation": "other"},
        )
        assert switched.status_code == 409
        snapshot = await client.get(path + "/tasks/" + task_id, headers=pinned)
        taken = await client.post(
            path + "/tasks/" + task_id + "/control",
            headers=pinned,
            json={"operation": "takeover", "control_epoch": snapshot.json()["control_epoch"]},
        )
        manual = await client.post(
            path + "/tasks/" + task_id + "/input",
            headers=pinned,
            json={
                "operation": "keys",
                "sequence": taken.json()["next_sequence"],
                "control_epoch": taken.json()["control_epoch"],
                "keys": ["Tab"],
            },
        )
        assert manual.status_code == 202  # JSON arrays become the strict tuple execution contract
        await fixture.runtime.drain()


async def _lose_closed_write(monkeypatch, log, failure):
    from hushh_mcp.services.pod_browser.task_recovery import CLOSED_KIND

    lost_readback = failure == "lost_readback"
    append = log.append
    replay = log.replay
    lost = [False]
    readback_pending = [False]

    async def lose_closed_ack(kind, payload, **kwargs):
        if kind == CLOSED_KIND and not lost[0]:
            lost[0] = True
            if failure != "before_write":
                await append(kind, payload, **kwargs)
            readback_pending[0] = lost_readback
            if failure == "stale_read":
                readback_pending[0] = True
            raise RuntimeError("synthetic lost acknowledgement after durable append")
        return await append(kind, payload, **kwargs)

    async def lose_first_readback():
        if readback_pending[0]:
            readback_pending[0] = False
            if failure == "stale_read":
                return (await replay())[:-1]
            raise OSError("synthetic transient read failure")
        return await replay()

    monkeypatch.setattr(log, "append", lose_closed_ack)
    monkeypatch.setattr(log, "replay", lose_first_readback)
    return lost


@pytest.mark.parametrize("failure", ["lost_reply", "lost_readback", "before_write", "stale_read"])
async def test_closed_browser_result_recovers_privately_without_executing_again(
    monkeypatch, tmp_path, failure
):
    from dataclasses import replace

    from hushh_mcp.services.pod_browser.contracts import BrowserRefused
    from hushh_mcp.services.pod_browser.task_recovery import CLOSED_KIND
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog, PodLogFenced
    from tests.helpers.pod_browser import approved_task

    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"L" * 32, owner_id="owner")
    fixture = task_runtime_fixture(monkeypatch, log=log)
    original = await approved_task(fixture)
    assert (
        next(iter(fixture.reviews.previews.values())).terms["result_storage"]
        == "owner_encrypted_log"
    )
    lost_readback = failure == "lost_readback"
    lost = await _lose_closed_write(monkeypatch, log, failure)
    fixture.model.release.set()
    worker = fixture.runtime._tasks[original.binding.task_id].worker
    if lost_readback:
        with pytest.raises(BrowserRefused, match="CLOSE_UNCONFIRMED"):
            await worker
        assert fixture.admission._states["epoch"].active == 1
        task = fixture.runtime._tasks[original.binding.task_id]
        assert task.request is task.access is task.processing is task.control is None
        assert (await fixture.runtime.list_tasks(fixture.owner))[0].phase == "running"
    else:
        await worker
    terminal = await fixture.runtime.read(fixture.owner, original.binding.task_id)
    assert terminal.phase == "completed" and terminal.control_owner == "stopped"
    assert terminal.summary == "Finished the requested task."
    records = await log.replay()
    assert records[-1]["kind"] == CLOSED_KIND
    assert sum(record["kind"] == CLOSED_KIND for record in records) == 1 and lost[0]
    assert fixture.driver.calls.count("close") == 1
    assert fixture.admission._states["epoch"].active == 0
    assert all(
        terminal.summary.encode() not in path.read_bytes()
        for path in tmp_path.rglob("*")
        if path.is_file()
    )  # real storage receives ciphertext, never the owner result
    restarted = task_runtime_fixture(monkeypatch, log=log)
    restored = await restarted.runtime.read(restarted.owner, original.binding.task_id)
    assert (restored.phase, restored.code, restored.summary) == (
        terminal.phase,
        terminal.code,
        terminal.summary,
    )
    assert "summary" not in (await restarted.runtime.list_tasks(restarted.owner))[0].model_dump()
    with pytest.raises(BrowserRefused, match="RECOVERY_REQUIRES_OWNER"):
        await restarted.runtime.start(restarted.owner, restarted.request)
    with pytest.raises(BrowserRefused, match="OWNER_REFUSED"):
        await restarted.runtime.read(
            replace(restarted.owner, owner_id="other"), original.binding.task_id
        )
    restarted.runtime._incarnation = "replacement"
    restarted.runtime._hydrated = False
    replacement = replace(restarted.owner, incarnation="replacement")
    assert (await restarted.runtime.read(replacement, original.binding.task_id)).summary is None
    assert restarted.launcher.calls == 0
    await log.fence_for_erasure(owner_id="owner", attempt_id="erase-browser-result")
    with pytest.raises(PodLogFenced):
        await restarted.runtime.read(replacement, original.binding.task_id)


@pytest.mark.parametrize("fault", ["legacy", "nonterminal", "owner_control", "summary", "orphan"])
async def test_browser_recovery_never_promotes_unclosed_or_malformed_completion(monkeypatch, fault):
    from hushh_mcp.services.pod_browser.contracts import BrowserRefused
    from hushh_mcp.services.pod_browser.task_recovery import (
        CLOSED_KIND,
        KIND,
        recover_browser_tasks,
    )

    fixture = task_runtime_fixture(monkeypatch)
    initial = await fixture.runtime.start(fixture.owner, fixture.request)
    await fixture.runtime._tasks[initial.binding.task_id].worker
    await fixture.runtime.drain()
    fixture.log.records = [
        record for record in fixture.log.records if record["kind"] != CLOSED_KIND
    ]
    # Historical checkpoints never carried a private pending review.
    source = initial.model_copy(
        update={"revision": initial.revision + 10, "phase": "completed", "review": None}
    )
    record = {
        "kind": KIND,
        "payload": {"request_id": "request_1", "snapshot": source.model_dump(mode="json")},
    }
    if fault == "legacy":
        fixture.log.records.append(record)
        restored, _ = await recover_browser_tasks(fixture.log, "owner", "pod", incarnation="epoch")
        assert restored[initial.binding.task_id].phase == "outcome_uncertain"
        assert restored[initial.binding.task_id].summary is None
        return
    record["kind"] = CLOSED_KIND
    record["payload"]["snapshot"].update(control_owner="stopped", summary="Private result")
    if fault == "nonterminal":
        record["payload"]["snapshot"]["phase"] = "running"
    elif fault == "owner_control":
        record["payload"]["snapshot"]["control_owner"] = "owner"
    elif fault == "summary":
        record["kind"] = KIND
    else:
        fixture.log.records.clear()
    fixture.log.records.append(record)
    with pytest.raises(BrowserRefused, match="TASK_LOG_INVALID"):
        await recover_browser_tasks(fixture.log, "owner", "pod", incarnation="epoch")


async def test_checkpoint_browser_task_enforces_monotonic_revision_and_stopped_close(monkeypatch):
    from types import SimpleNamespace

    from hushh_mcp.services.pod_browser.task_recovery import (
        CLOSED_KIND,
        checkpoint_browser_task,
        recover_browser_tasks,
    )

    fixture = task_runtime_fixture(monkeypatch)
    initial = await fixture.runtime.start(fixture.owner, fixture.request)
    task = fixture.runtime._tasks[initial.binding.task_id]
    await task.worker
    await fixture.runtime.drain()

    # Simulate an open task whose control revision advanced before control reset,
    # then closed while control still reported owner control.
    fixture.log.records.clear()
    task.close_payload = None
    task.terminal = None
    task.closed = False
    task.phase = "running"
    task.revision = 2
    task.last_checkpoint_revision = 0
    await checkpoint_browser_task(
        fixture.log,
        task,
        lambda _t: initial.model_copy(
            update={"revision": 12, "phase": "running", "control_owner": "owner", "review": None}
        ),
    )
    task.closed = True
    task.phase = "cancelled"
    task.control = SimpleNamespace(control_owner="owner", revision=0)
    await checkpoint_browser_task(
        fixture.log,
        task,
        lambda _t: initial.model_copy(
            update={"revision": 3, "phase": "cancelled", "control_owner": "owner", "review": None}
        ),
    )
    assert fixture.log.records[-1]["kind"] == CLOSED_KIND
    closed_snap = fixture.log.records[-1]["payload"]["snapshot"]
    assert closed_snap["revision"] == 13
    assert closed_snap["control_owner"] == "stopped"
    restored, _ = await recover_browser_tasks(fixture.log, "owner", "pod", incarnation="epoch")
    assert restored[initial.binding.task_id].phase == "cancelled"
    assert restored[initial.binding.task_id].control_owner == "stopped"


@pytest.mark.parametrize(
    ("env", "expected_status", "expected_wire_env"),
    [
        ("uat", 200, "uat"),
        ("production", 503, None),
    ],
)
async def test_browser_routes_admit_uat_and_refuse_production(
    monkeypatch, env, expected_status, expected_wire_env
):
    from types import SimpleNamespace

    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from api.routes.one import pod_browser

    async def held():
        return None

    authority = SimpleNamespace(environment=env, require_held=held)
    monkeypatch.setattr(
        pod_browser,
        "verified_session",
        lambda authorization, *, role, scope: (
            authority,
            {"user_id": "owner", "hushh_id": "pod", "exp": 1900},
        ),
    )
    monkeypatch.setattr(pod_browser, "pod_incarnation", lambda: "epoch")
    app = FastAPI()
    app.include_router(pod_browser.router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://pod") as client:
        resp = await client.get(
            "/api/one/pod/browser/capability",
            headers={"Authorization": "Bearer owner-session"},
        )
        assert resp.status_code == expected_status
        if expected_status == 200:
            assert resp.json()["environment"] == expected_wire_env
        else:
            assert resp.json()["detail"]["code"] == "BROWSER_ENVIRONMENT_UNAVAILABLE"


@pytest.mark.parametrize(
    "fault",
    [
        None,
        "disabled",
        "unsigned",
        "standby",
        "foreign_pod",
        "foreign_owner",
        "source_changed",
        "registry_changed",
    ],
)
async def test_credential_source_fences_feature_signed_owner_revision_and_registry_reread(
    monkeypatch, fault
):
    from unittest.mock import AsyncMock

    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from api.routes.one import pod_browser_approval as route
    from api.routes.one import pod_owner_feed
    from hushh_mcp.services.pod_browser import information_export
    from hushh_mcp.services.pod_request_signing import VerifiedPod

    principal = VerifiedPod(
        "another" if fault == "foreign_pod" else "pod",
        key_id=None if fault == "unsigned" else "signed-test",
        standby=fault == "standby",
    )
    machine = AsyncMock(return_value=principal)
    current = ("owner", b"public-metadata", "recipient-id", "service-id")
    resolved = AsyncMock(
        side_effect=[("another", *current[1:])]
        if fault == "foreign_owner"
        else [
            current,
            ("owner", b"rotated-public-metadata", *current[2:])
            if fault == "registry_changed"
            else current,
        ]
    )
    verify = AsyncMock(
        side_effect=ValueError("synthetic-private-canary") if fault == "source_changed" else None
    )
    monkeypatch.setattr(route, "personal_agent_enabled", lambda: fault != "disabled")
    monkeypatch.setattr(route, "verify_pod_request", machine)
    monkeypatch.setattr(pod_owner_feed, "_resolve_owner", resolved)
    monkeypatch.setattr(information_export, "verify_export_source_revisions", verify)
    app = FastAPI()
    app.include_router(route.router)
    body = {
        "owner_id": "owner",
        "pod_id": "pod",
        "secret_id": "sec_" + "a" * 16,
        "content_revision": 2,
        "manifest_revision": 3,
    }
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://hub") as client:
        response = await client.post(
            "/api/one/pod/browser-approval/credential-source",
            json=body,
            headers={"Authorization": "Bearer synthetic-signer"},
        )
    expected = (
        200
        if fault is None
        else 404
        if fault == "disabled"
        else 401
        if fault in {"unsigned", "standby", "foreign_pod"}
        else 409
    )
    assert response.status_code == expected
    if fault is None:
        assert response.headers["Cache-Control"] == "no-store, private"
    assert (
        "synthetic-private-canary" not in response.text and body["secret_id"] not in response.text
    )
    if fault == "disabled":
        machine.assert_not_awaited()
    else:
        machine.assert_awaited_once()
        assert machine.await_args.kwargs == {"owner_bound": True}
    if fault in {None, "source_changed", "registry_changed"}:
        verify.assert_awaited_once_with(
            "owner",
            "attr.secrets.items." + body["secret_id"],
            content_revision=2,
            manifest_revision=3,
        )
    else:
        verify.assert_not_awaited()
    if fault is None:
        assert response.json() == {"current": True} and resolved.await_count == 2
    elif fault == "registry_changed":
        assert resolved.await_count == 2


async def test_halt_in_place_stop_compact_receipt_and_sse_events_stream(monkeypatch):
    import asyncio
    import json
    from types import SimpleNamespace

    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from api.routes.one import pod_browser
    from tests.helpers.pod_browser import approved_task, task_runtime_fixture

    entered = asyncio.Event()
    never_finishes = asyncio.Event()

    async def long_running_model(*, control, processing, goal):
        await processing.require()
        entered.set()
        await never_finishes.wait()
        return {"outcome": "completed", "summary": "Done"}

    fixture = task_runtime_fixture(monkeypatch)
    fixture.model.run = long_running_model

    async def held():
        return None

    authority = SimpleNamespace(environment="dev", epoch=1, require_held=held)
    monkeypatch.setattr(
        pod_browser,
        "verified_session",
        lambda authorization, *, role, scope: (
            authority,
            {"user_id": fixture.owner.owner_id, "hushh_id": fixture.owner.pod_id, "exp": 1900},
        ),
    )
    monkeypatch.setattr(pod_browser, "pod_incarnation", lambda: fixture.owner.incarnation)
    app = FastAPI()
    app.state.browser_task_runtime = fixture.runtime
    app.include_router(pod_browser.router)

    started = await approved_task(fixture, started=entered)
    task_id = started.binding.task_id
    headers = {
        "Authorization": "Bearer owner-session",
        "X-Browser-Pod-Incarnation": started.binding.incarnation,
    }

    received_events: list[dict] = []

    async def consume_live_events():
        async for snap in fixture.runtime.watch_events(fixture.owner, task_id):
            if snap is not None:
                received_events.append(snap.model_dump(mode="json"))

    sse_task = asyncio.create_task(consume_live_events())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://pod") as client:
        try:
            for _ in range(40):
                if received_events:
                    break
                await asyncio.sleep(0.02)
            assert received_events and received_events[0]["phase"] == "running"

            # Halt stops the agent worker in-place while keeping live Chromium open in needs_owner.
            halt_resp = await client.post(
                f"/api/one/pod/browser/tasks/{task_id}/control",
                headers=headers,
                json={"operation": "halt", "control_epoch": received_events[0]["control_epoch"]},
            )
            assert halt_resp.status_code == 200
            halted = halt_resp.json()
            assert halted["phase"] == "needs_owner"
            assert halted["control_owner"] == "owner"
            assert halted["code"] == "BROWSER_AGENT_HALTED"
            assert not fixture.runtime._tasks[task_id].closed

            # Close ("cancel") tears down compute and emits compact one-line browser_task receipt.
            close_resp = await client.post(
                f"/api/one/pod/browser/tasks/{task_id}/control",
                headers=headers,
                json={"operation": "cancel", "control_epoch": halted["control_epoch"]},
            )
            assert close_resp.status_code == 200
            closed = close_resp.json()
            assert closed["phase"] == "cancelled"
            assert closed["control_owner"] == "stopped"
            assert closed["activity_receipt"]["kind"] == "browser_task"
            assert closed["activity_receipt"]["state"] == "cancelled"

            await asyncio.wait_for(sse_task, timeout=2.0)
            phases = [item["phase"] for item in received_events]
            assert "needs_owner" in phases and phases[-1] == "cancelled"

            # Verify HTTP /events SSE route framing and headers.
            events_resp = await client.get(
                f"/api/one/pod/browser/tasks/{task_id}/events", headers=headers
            )
            assert events_resp.status_code == 200
            assert events_resp.headers["content-type"].startswith("text/event-stream")
            assert events_resp.headers["x-accel-buffering"] == "no"
            assert "no-store" in events_resp.headers["cache-control"]
            assert "event: snapshot\ndata: " in events_resp.text
            sse_payload = json.loads(
                next(
                    line[6:] for line in events_resp.text.splitlines() if line.startswith("data: ")
                )
            )
            assert sse_payload["phase"] == "cancelled"
            assert sse_payload["activity_receipt"]["kind"] == "browser_task"
        finally:
            if not sse_task.done():
                sse_task.cancel()
                await asyncio.gather(sse_task, return_exceptions=True)
            await fixture.runtime.drain()


async def test_start_paused_and_post_takeover_login_capture_one_time_claim(monkeypatch):
    import json
    from types import SimpleNamespace

    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from api.routes.one import pod_browser
    from hushh_mcp.services.pod_browser.login_capture import TransientCapturedLogin

    fixture = task_runtime_fixture(monkeypatch)

    async def held():
        return None

    authority = SimpleNamespace(environment="dev", epoch=1, require_held=held)
    monkeypatch.setattr(
        pod_browser,
        "verified_session",
        lambda authorization, *, role, scope: (
            authority,
            {"user_id": fixture.owner.owner_id, "hushh_id": fixture.owner.pod_id, "exp": 1900},
        ),
    )
    monkeypatch.setattr(pod_browser, "pod_incarnation", lambda: fixture.owner.incarnation)
    app = FastAPI()
    app.state.browser_task_runtime = fixture.runtime
    app.include_router(pod_browser.router)
    headers = {"Authorization": "Bearer owner-session"}
    pinned = {**headers, "X-Browser-Pod-Incarnation": fixture.owner.incarnation}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://pod") as client:
        try:
            created = await client.post(
                "/api/one/pod/browser/tasks",
                headers=headers,
                json={
                    "request_id": "ui_interactive_launch_1",
                    "goal": "Interactive owner browser session",
                    "allowed_origins": ["https://example.com"],
                    "fields": [],
                    "start_paused": True,
                },
            )
            assert created.status_code == 202
            task_id = created.json()["binding"]["task_id"]
            await fixture.runtime._tasks[task_id].worker
            initial = await client.get(f"/api/one/pod/browser/tasks/{task_id}", headers=pinned)
            approved = await client.post(
                f"/api/one/pod/browser/tasks/{task_id}/review",
                headers=pinned,
                json={
                    "review_id": initial.json()["review"]["review_id"],
                    "receipt": "synthetic-owner-receipt-" + "x" * 32,
                },
            )
            assert approved.status_code == 200
            await fixture.runtime._tasks[task_id].worker

            paused = await client.get(f"/api/one/pod/browser/tasks/{task_id}", headers=pinned)
            assert paused.status_code == 200
            assert paused.json()["phase"] == "needs_owner"
            assert paused.json()["control_owner"] == "owner"
            assert paused.json()["code"] == "BROWSER_AGENT_HALTED"
            assert not fixture.model.entered.is_set()

            # Stage a post-takeover login capture in memory and verify non-secret offer + one-time claim.
            captured = TransientCapturedLogin.create(
                origin="https://the-internet.herokuapp.com",
                username="tomsmith@example.com",
                password="SYNTHETIC_CAPTURED_PASSWORD_99",  # noqa: S106
            )
            fixture.runtime._tasks[task_id].set_captured_login(captured)
            await fixture.runtime._checkpoint(fixture.runtime._tasks[task_id])

            # Commit log checkpoints must never persist login_capture or secret fields.
            raw_log = json.dumps(await fixture.log.replay())
            assert "SYNTHETIC_CAPTURED_PASSWORD_99" not in raw_log
            assert "tomsmith@example.com" not in raw_log
            assert '"login_capture": null' in raw_log

            offered = await client.get(f"/api/one/pod/browser/tasks/{task_id}", headers=pinned)
            offer = offered.json()["login_capture"]
            assert offer["can_save_login"] is True
            assert offer["origin"] == "https://the-internet.herokuapp.com"
            assert offer["username_hint"] == "to***@example.com"
            assert "SYNTHETIC_CAPTURED_PASSWORD_99" not in json.dumps(offered.json())

            claimed = await client.post(
                f"/api/one/pod/browser/tasks/{task_id}/captured-login/claim",
                headers=pinned,
            )
            assert claimed.status_code == 200
            assert claimed.headers["cache-control"] == "no-store, private"
            assert claimed.json() == {
                "origin": "https://the-internet.herokuapp.com",
                "username": "tomsmith@example.com",
                "password": "SYNTHETIC_CAPTURED_PASSWORD_99",
            }
            assert all(byte == 0 for byte in captured.password)
            assert all(byte == 0 for byte in captured.username)

            # Second claim is refused because the capture is one-time read-and-wipe.
            second = await client.post(
                f"/api/one/pod/browser/tasks/{task_id}/captured-login/claim",
                headers=pinned,
            )
            assert second.status_code == 409
            assert second.json()["detail"]["code"] == "BROWSER_LOGIN_CAPTURE_UNAVAILABLE"

            # Verify dismiss also wipes an un-claimed capture cleanly.
            second_capture = TransientCapturedLogin.create(
                origin="https://example.com",
                username="alice",
                password="SYNTHETIC_SECOND_PASSWORD",  # noqa: S106
            )
            fixture.runtime._tasks[task_id].set_captured_login(second_capture)
            dismissed = await client.post(
                f"/api/one/pod/browser/tasks/{task_id}/captured-login/dismiss",
                headers=pinned,
            )
            assert dismissed.status_code == 200
            assert dismissed.json()["login_capture"] is None
            assert all(byte == 0 for byte in second_capture.password)
        finally:
            await fixture.runtime.drain()


async def test_connected_browser_executor_harvests_and_wipes_worker_captured_login():
    import socket

    from hushh_mcp.services.pod_browser.connected_executor import (
        ConnectedBrowserExecutor,
        ConnectedBrowserWorker,
    )
    from hushh_mcp.services.pod_browser.contracts import BrowserNetworkPermit
    from hushh_mcp.services.pod_browser.login_capture import TransientCapturedLogin
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
    from tests.helpers.pod_browser import Executor, binding

    class _AllowAuthority:
        async def check_binding(self, _b):
            return None

        async def check_no_pending_dispatch(self, _b):
            return None

        async def authorize_request(self, _b, _req, _commit):
            return BrowserNetworkPermit(effect_receipt_required=False)

        async def authorize_credential_request(self, _b, _req, _commit, _cred):
            return BrowserNetworkPermit(effect_receipt_required=True)

        async def journal_dispatch(self, _b, _req, _commit):
            return None

        async def settle_dispatch(self, _b, _req, _commit, *, uncertain):
            return None

    class _CaptureDriver(Executor):
        def __init__(self) -> None:
            super().__init__()
            self.pending = TransientCapturedLogin.create(
                origin="https://practicetestautomation.com",
                username="student",
                password="SYNTHETIC_IPC_PASSWORD",  # noqa: S106
            )

        def take_ready_owner_login(self, *, promote_pending: bool = False):
            if not promote_pending or self.pending is None:
                return None
            ready = self.pending
            self.pending = None
            return ready

    bound = binding()
    broker = BrowserNetworkBroker(
        binding=bound,
        allowed_origins=frozenset({"https://practicetestautomation.com"}),
        authority=_AllowAuthority(),
        open_public_web=True,
    )
    parent_sock, child_sock = socket.socketpair()
    driver = _CaptureDriver()
    worker_capture = driver.pending
    worker = ConnectedBrowserWorker(bound)
    worker_task = asyncio.create_task(worker.serve(child_sock, driver))
    executor = await ConnectedBrowserExecutor.connect(
        parent_sock, binding=bound, broker=broker, terminate=lambda: asyncio.sleep(0)
    )
    try:
        assert await executor.harvest_owner_login(promote_pending=False) is None
        harvested = await executor.harvest_owner_login(promote_pending=True)
        assert harvested is not None
        assert harvested.origin == "https://practicetestautomation.com"
        assert worker_capture is not None
        assert all(byte == 0 for byte in worker_capture.password)
        claimed = harvested.claim_once()
        assert claimed == {
            "origin": "https://practicetestautomation.com",
            "username": "student",
            "password": "SYNTHETIC_IPC_PASSWORD",
        }
        assert all(byte == 0 for byte in harvested.password)
        assert await executor.harvest_owner_login(promote_pending=True) is None
    finally:
        await executor.close()
        worker_task.cancel()
        await asyncio.gather(worker_task, return_exceptions=True)


@pytest.mark.parametrize("regression", [0, 1])
async def test_legacy_revision_damage_blocks_only_that_task_without_replay(monkeypatch, regression):
    from hushh_mcp.services.pod_browser.contracts import BrowserRefused
    from hushh_mcp.services.pod_browser.task_recovery import CLOSED_KIND, KIND

    f = task_runtime_fixture(monkeypatch)
    first = await f.runtime.start(f.owner, f.request)
    await f.runtime._tasks[first.binding.task_id].worker
    await f.runtime.drain()
    f.log.records.clear()
    value = first.model_dump(mode="json")
    value.update(phase="running", revision=9, review=None, summary=None, approved_origins=[])
    await f.log.append(KIND, {"request_id": "request_1", "snapshot": value})
    value.update(revision=9 - regression, control_owner="owner")
    await f.log.append(KIND, {"request_id": "request_2", "snapshot": value})
    value.update(
        revision=15,
        phase="completed",
        control_owner="stopped",
        summary="untrusted",
        goal_completed=True,
    )
    await f.log.append(CLOSED_KIND, {"request_id": "request_2", "snapshot": value})
    fresh = task_runtime_fixture(monkeypatch, log=f.log)
    for rid in ("request_1", "request_2"):
        with pytest.raises(BrowserRefused, match="RECOVERY_REQUIRES_OWNER"):
            await fresh.runtime.start(
                fresh.owner, fresh.request.model_copy(update={"request_id": rid})
            )
    old = fresh.runtime._recovered[first.binding.task_id]
    assert (old.phase, old.control_owner, old.summary) == ("outcome_uncertain", "stopped", None)
    assert not (old.goal_completed or old.tabs or old.activity_receipt or old.login_capture)
    assert len(f.log.records) == 3
    new = await fresh.runtime.start(
        fresh.owner, fresh.request.model_copy(update={"request_id": "request_3"})
    )
    assert new.binding.task_id != first.binding.task_id
    await fresh.runtime.drain()


@pytest.mark.parametrize("written", [False, True])
async def test_browser_first_checkpoint_reconciles_unknown_ack_before_retry(monkeypatch, written):
    from hushh_mcp.services.pod_browser.contracts import BrowserRefused

    f = task_runtime_fixture(monkeypatch)
    append = f.log.append

    async def lose_ack(*args, **kwargs):
        if written:
            await append(*args, **kwargs)
        raise TimeoutError

    with monkeypatch.context() as patch:
        patch.setattr(f.log, "append", lose_ack)
        with pytest.raises(TimeoutError):
            await f.runtime.start(f.owner, f.request)
    if written:
        with pytest.raises(BrowserRefused, match="RECOVERY_REQUIRES_OWNER"):
            await f.runtime.start(f.owner, f.request)
        assert len(f.log.records) == 1
    else:
        await f.runtime.start(f.owner, f.request)
        assert f.log.records
    await f.runtime.drain()


@pytest.mark.parametrize("fault", ["owner", "pod", "binding", "rebound"])
async def test_browser_recovery_still_rejects_untrusted_history(monkeypatch, fault):
    from hushh_mcp.services.pod_browser.contracts import BrowserRefused
    from hushh_mcp.services.pod_browser.task_recovery import (
        KIND,
        recover_browser_tasks,
    )

    f = task_runtime_fixture(monkeypatch)
    first = await f.runtime.start(f.owner, f.request)
    await f.runtime.drain()
    f.log.records.clear()
    raw = first.model_dump(mode="json")
    raw.update(phase="running", review=None, summary=None, approved_origins=[])
    payload = {"request_id": "request_1", "snapshot": raw}
    await f.log.append(KIND, payload)
    if fault == "owner":
        raw["binding"]["owner_id"] = "another"
    elif fault == "pod":
        raw["binding"]["pod_id"] = "another"
    elif fault == "binding":
        raw["binding"]["incarnation"] = "another"
    else:
        raw["binding"]["task_id"] = "another"
    await f.log.append(KIND, payload)
    with pytest.raises(BrowserRefused, match="TASK_LOG_INVALID"):
        await recover_browser_tasks(f.log, "owner", "pod", incarnation="epoch")


async def test_record_after_close_isolates_only_that_task(monkeypatch):
    """A checkpoint written after a close (pre checkpoint_lock writers) must not
    block every browser task of the person; only that task becomes uncertain."""
    from hushh_mcp.services.pod_browser.task_recovery import (
        CLOSED_KIND,
        KIND,
        recover_browser_tasks,
    )

    f = task_runtime_fixture(monkeypatch)
    first = await f.runtime.start(f.owner, f.request)
    await f.runtime.drain()
    f.log.records.clear()
    raw = first.model_dump(mode="json")
    raw.update(phase="running", review=None, summary=None, approved_origins=[], revision=3)
    await f.log.append(KIND, {"request_id": "request_1", "snapshot": dict(raw)})
    raw.update(phase="completed", control_owner="stopped", summary="seen", revision=4)
    await f.log.append(CLOSED_KIND, {"request_id": "request_1", "snapshot": dict(raw)})
    raw.update(phase="running", control_owner="agent", summary=None, revision=5)
    await f.log.append(KIND, {"request_id": "request_1", "snapshot": dict(raw)})

    recovered, requests = await recover_browser_tasks(f.log, "owner", "pod", incarnation="epoch")
    damaged = recovered[first.binding.task_id]
    assert (damaged.phase, damaged.control_owner, damaged.summary) == (
        "outcome_uncertain",
        "stopped",
        None,
    )
    assert damaged.code == "BROWSER_TASK_RECOVERED_NO_REPLAY"
    assert requests == {"request_1": first.binding.task_id}

    fresh = task_runtime_fixture(monkeypatch, log=f.log)
    listed = await fresh.runtime.list_tasks(fresh.owner)
    assert first.binding.task_id in {item.binding.task_id for item in listed}
    new = await fresh.runtime.start(
        fresh.owner, fresh.request.model_copy(update={"request_id": "request_9"})
    )
    assert new.binding.task_id != first.binding.task_id
    await fresh.runtime.drain()


async def test_browser_checkpoint_publication_keeps_revision_order(monkeypatch):
    f = task_runtime_fixture(monkeypatch)
    first = await f.runtime.start(f.owner, f.request)
    task = f.runtime._tasks[first.binding.task_id]
    await task.worker
    entered, release = asyncio.Event(), asyncio.Event()
    append = f.log.append

    async def slow_first(*args, **kwargs):
        if not entered.is_set():
            entered.set()
            await release.wait()
        return await append(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(f.log, "append", slow_first)
        a = asyncio.create_task(f.runtime._checkpoint(task))
        await asyncio.wait_for(entered.wait(), 2)
        b = asyncio.create_task(f.runtime._checkpoint(task))
        await asyncio.sleep(0)
        release.set()
        await asyncio.gather(a, b)
    revisions = [row["payload"]["snapshot"]["revision"] for row in f.log.records[-2:]]
    assert revisions[0] < revisions[1]
    await f.runtime.drain()
