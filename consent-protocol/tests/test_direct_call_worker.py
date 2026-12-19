import base64
import json
import time
from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import direct_call_worker as worker
from hushh_mcp.services import direct_call_tasks
from hushh_mcp.services.direct_call_policy import CallError


@pytest.fixture
def config(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    monkeypatch.setenv("DIRECT_CALLS_TASKS_ENABLED", "1")
    monkeypatch.setenv("DIRECT_CALLS_TASK_ORIGIN", "https://api.uat.hushh.ai")
    return direct_call_tasks.TaskConfig.load()


@pytest.fixture
def client(config, monkeypatch):
    def verify(_token, audience):
        return {
            "aud": audience,
            "email": config.worker,
            "email_verified": True,
            "iss": "https://accounts.google.com",
        }

    monkeypatch.setattr(worker, "_verify", verify)
    app = FastAPI()
    app.include_router(worker.router)
    with TestClient(app) as client:
        yield client


def test_named_task_contains_only_call_and_expiry(config, monkeypatch):
    sent = []

    class Session:
        def __init__(self, _credentials):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def post(self, url, **kwargs):
            sent.append((url, kwargs))
            return SimpleNamespace(status_code=201)

    monkeypatch.setattr(direct_call_tasks.google.auth, "default", lambda **_: (object(), None))
    monkeypatch.setattr(direct_call_tasks, "AuthorizedSession", Session)
    call_id, delivery_id = str(uuid4()), str(uuid4())
    now = int(time.time())
    expires = now + 30
    direct_call_tasks.enqueue(call_id, expires, delivery_id)
    url, kwargs = sent[0]
    task = kwargs["json"]["task"]
    assert url.endswith(config.queue + "/tasks")
    assert task["name"].endswith(delivery_id + "-initial")
    assert len(sent) == 2
    assert sent[1][1]["json"]["task"]["name"].endswith(delivery_id + "-recovery")
    recovery = sent[1][1]["json"]["task"]
    scheduled = datetime.fromisoformat(recovery["scheduleTime"].replace("Z", "+00:00"))
    assert now + 14 <= scheduled.timestamp() <= datetime.now(timezone.utc).timestamp() + 16
    assert scheduled.timestamp() < expires
    assert json.loads(base64.b64decode(task["httpRequest"]["body"])) == {
        "callId": call_id,
        "expiresAt": expires,
    }
    assert task["httpRequest"]["oidcToken"] == {
        "serviceAccountEmail": config.worker,
        "audience": config.origin,
    }


@pytest.mark.parametrize("statuses", [(409,), (201, 409), (201, 503)])
def test_task_conflict_is_not_assumed_to_be_a_live_delivery(config, monkeypatch, statuses):
    responses = iter(statuses)

    class Session:
        def __init__(self, _credentials):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def post(self, *_args, **_kwargs):
            return SimpleNamespace(status_code=next(responses))

    monkeypatch.setattr(direct_call_tasks.google.auth, "default", lambda **_: (object(), None))
    monkeypatch.setattr(direct_call_tasks, "AuthorizedSession", Session)
    with pytest.raises(CallError, match="unavailable"):
        direct_call_tasks.enqueue(str(uuid4()), int(time.time()) + 30, str(uuid4()))


def test_task_config_refuses_cross_environment_origin(config, monkeypatch):
    monkeypatch.setenv("DIRECT_CALLS_TASK_ORIGIN", "https://evil.example")
    with pytest.raises(CallError):
        direct_call_tasks.TaskConfig.load()


def test_task_config_refuses_other_project(config, monkeypatch):
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-dev")
    with pytest.raises(CallError):
        direct_call_tasks.TaskConfig.load()


def test_worker_requires_exact_identity(client, config, monkeypatch):
    payload = {"callId": str(uuid4()), "expiresAt": int(time.time()) + 30}
    assert client.post("/api/internal/direct-calls/dispatch", json=payload).status_code == 401
    monkeypatch.setattr(
        worker,
        "_verify",
        lambda *_: {
            "aud": config.origin,
            "email": config.scheduler,
            "email_verified": True,
            "iss": "https://accounts.google.com",
        },
    )
    assert (
        client.post(
            "/api/internal/direct-calls/dispatch",
            json=payload,
            headers={"Authorization": "Bearer synthetic"},
        ).status_code
        == 401
    )


def test_verifier_rejects_non_mapping_claims(monkeypatch):
    monkeypatch.setattr(worker.id_token, "verify_oauth2_token", lambda *_: None)
    with pytest.raises(ValueError, match="Invalid token claims"):
        worker._verify("synthetic", "https://api.uat.hushh.ai")


def test_worker_retries_uncommitted_or_pending_offer(client, monkeypatch):
    monkeypatch.setattr(worker.direct_call_voip, "drain", lambda **_: {})
    monkeypatch.setattr(worker.direct_call_voip, "pending", lambda _: True)
    payload = {"callId": str(uuid4()), "expiresAt": int(time.time()) + 30}
    headers = {"Authorization": "Bearer synthetic"}
    response = client.post("/api/internal/direct-calls/dispatch", json=payload, headers=headers)
    assert response.status_code == 503
    monkeypatch.setattr(worker.direct_call_voip, "pending", lambda _: False)
    response = client.post("/api/internal/direct-calls/dispatch", json=payload, headers=headers)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    payload["expiresAt"] = int(time.time()) - 1
    assert (
        client.post(
            "/api/internal/direct-calls/dispatch", json=payload, headers=headers
        ).status_code
        == 200
    )
    payload["expiresAt"] = int(time.time()) + 90
    assert (
        client.post(
            "/api/internal/direct-calls/dispatch", json=payload, headers=headers
        ).status_code
        == 400
    )


def test_retention_requires_its_own_scheduler_identity(client, config, monkeypatch):
    headers = {"Authorization": "Bearer synthetic"}
    assert client.post("/api/internal/direct-calls/retention", headers=headers).status_code == 401
    monkeypatch.setattr(
        worker,
        "_verify",
        lambda *_: {
            "aud": config.origin,
            "email": config.scheduler,
            "email_verified": True,
            "iss": "accounts.google.com",
        },
    )
    monkeypatch.setattr(worker.direct_call_retention, "purge_batch", lambda: {"expired": 1})
    assert client.post("/api/internal/direct-calls/retention", headers=headers).json() == {
        "expired": 1
    }
