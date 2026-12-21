"""POST /api/one/mail/overview/{brief,completed}: the HTTP boundary.

The services are replaced at their module seam. What is proven here: the vault
owner's identity and consent token are the only authority, request shapes are
strict, answers are never cached, and a failure is a typed code that never
carries mail text.
"""

from __future__ import annotations

import logging
from typing import Any
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import mail_overview_brief
from hushh_mcp.services.mail_overview import MailOverviewError

USER = "firebase-uid-owner"
LEAK = "quarterly payroll for secret-sender@example.com"


class Service:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.error: MailOverviewError | None = None

    def answer(self, name: str):
        async def call(**kwargs: Any) -> dict[str, Any]:
            self.calls.append((name, {k: v for k, v in kwargs.items() if k != "gmail"}))
            if self.error is not None:
                raise self.error
            return {"account": "acct", "ok": name}

        return call


@pytest.fixture
def app(monkeypatch, active_account_lifecycle):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.middleware import require_vault_owner_token
    from api.routes.one import mail_overview as routes
    from hushh_mcp.services import owner_placement_guard as guard

    monkeypatch.setattr(guard, "pod_mode", lambda: False)
    monkeypatch.setattr(guard, "get_owner_hosting_mode", AsyncMock(return_value="hussh_pods"))
    service = Service()
    monkeypatch.setattr(mail_overview_brief, "build_brief", service.answer("brief"))
    monkeypatch.setattr(mail_overview_brief, "completed_items", service.answer("completed"))
    monkeypatch.setattr(routes, "get_gmail_receipts_service", lambda: object())
    application = FastAPI()
    application.include_router(routes.router)
    application.dependency_overrides[require_vault_owner_token] = lambda: {
        "user_id": USER,
        "token": "vault-fixture",
    }
    return TestClient(application), service


def test_brief_uses_the_owners_identity_and_consent_token_and_is_never_cached(app):
    client, service = app

    response = client.post("/api/one/mail/overview/brief", json={"expected_account": "acct"})

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert service.calls == [
        (
            "brief",
            {
                "user_id": USER,
                "consent_token": "vault-fixture",
                "expected_account": "acct",
                "scan_window_days": None,
                "history_days": None,
            },
        )
    ]


@pytest.mark.parametrize("path", ["brief", "brief/stream"])
@pytest.mark.parametrize("days", [1, 7, 30, 90, None])
def test_an_old_tab_can_complete_a_brief_on_the_new_hub(app, path, days):
    client, service = app
    response = client.post(
        f"/api/one/mail/overview/{path}",
        json={"expected_account": "acct", "scan_window_days": days},
    )

    assert response.status_code == 200
    assert service.calls[0][1]["scan_window_days"] == days


@pytest.mark.parametrize("days", ["7", True, 21, 0])
def test_brief_rejects_invalid_legacy_window_values(app, days):
    client, service = app
    response = client.post("/api/one/mail/overview/brief", json={"scan_window_days": days})
    assert response.status_code == 422
    assert service.calls == []


def test_completed_needs_no_model_authority_and_is_never_cached(app):
    client, service = app

    response = client.post("/api/one/mail/overview/completed", json={})

    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    # No consent token is handed to the part that has no model.
    assert service.calls == [("completed", {"user_id": USER, "expected_account": None})]


@pytest.mark.parametrize("path", ["brief", "completed"])
def test_requests_refuse_loose_shapes_and_never_take_a_user_or_message_from_the_browser(app, path):
    client, service = app

    for body in (
        {"user_id": "someone-else"},
        {"expected_account": ""},
        {"expected_account": "x" * 257},
        {"message_id": "18c-secret"},
        {"query": "payroll"},
        {"limit": 3},
    ):
        response = client.post(f"/api/one/mail/overview/{path}", json=body)
        assert response.status_code == 422, (path, body)
    assert service.calls == []


@pytest.mark.parametrize(
    "code,status",
    [
        ("CONNECT_REQUIRED", 409),
        ("RECONNECT_REQUIRED", 409),
        ("ACCOUNT_CHANGED", 409),
        ("MAIL_READS_UNAVAILABLE", 403),
        ("BRIEF_UNAVAILABLE", 503),
        ("BRIEF_TIMEOUT", 504),
        ("BRIEF_INVALID", 502),
        ("BRIEF_BUSY", 429),
    ],
)
@pytest.mark.parametrize("path", ["brief", "completed"])
def test_failures_are_typed_and_never_carry_mail_text(app, caplog, path, code, status):
    client, service = app
    service.error = MailOverviewError(code, "Authored message.", status)

    with caplog.at_level(logging.WARNING):
        response = client.post(f"/api/one/mail/overview/{path}", json={"expected_account": "acct"})

    assert response.status_code == status
    assert response.json()["detail"] == {"code": code, "message": "Authored message."}
    assert LEAK not in caplog.text and "secret-sender" not in caplog.text
    assert f"code={code}" in caplog.text


def _frames(body: str) -> list[tuple[str, dict[str, Any]]]:
    """The SSE frames of a finished stream, as (event, payload)."""
    import json as _json

    frames = []
    for block in body.replace("\r\n", "\n").split("\n\n"):
        lines = [line for line in block.split("\n") if line and not line.startswith(":")]
        if not lines:
            continue
        event = next(line[6:].strip() for line in lines if line.startswith("event:"))
        data = next(line[5:].strip() for line in lines if line.startswith("data:"))
        frames.append((event, _json.loads(data)))
    return frames


def _staged(monkeypatch, steps, *, result=None, error=None):
    """Replace the brief with one that reports `steps` and then answers or fails."""
    calls: list[dict[str, Any]] = []

    async def build_brief(**kwargs: Any) -> dict[str, Any]:
        calls.append({k: v for k, v in kwargs.items() if k not in ("gmail", "on_stage")})
        for name, detail in steps:
            await kwargs["on_stage"](name, detail)
        if error is not None:
            raise error
        return result if result is not None else {"account": "acct", "attention": [], "updates": []}

    monkeypatch.setattr(mail_overview_brief, "build_brief", build_brief)
    return calls


def test_the_brief_stream_says_connecting_at_once_then_each_step_then_the_brief(app, monkeypatch):
    client, _ = app
    calls = _staged(monkeypatch, [("reading", {}), ("assessing", {"messages": 42})])

    response = client.post("/api/one/mail/overview/brief/stream", json={"expected_account": "acct"})

    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/event-stream")
    cache = response.headers["cache-control"]
    assert "no-store" in cache and "no-transform" in cache
    frames = _frames(response.text)
    assert [event for event, _ in frames] == ["stage", "stage", "stage", "result"]
    assert [body.get("stage") for _, body in frames[:3]] == ["connecting", "reading", "assessing"]
    assert frames[2][1]["messages"] == 42
    assert frames[3][1]["brief"] == {"account": "acct", "attention": [], "updates": []}
    # The same authority as the plain route: the vault owner's identity and consent token, nothing else.
    assert calls == [
        {
            "user_id": USER,
            "consent_token": "vault-fixture",
            "expected_account": "acct",
            "scan_window_days": None,
            "history_days": None,
        }
    ]


def test_the_brief_stream_refuses_loose_shapes_like_the_plain_route(app, monkeypatch):
    client, _ = app
    _staged(monkeypatch, [])

    for body in (
        {"expected_account": "acct", "user_id": "someone-else"},
        {"scan_window_days": "7"},
    ):
        assert client.post("/api/one/mail/overview/brief/stream", json=body).status_code == 422


@pytest.mark.parametrize(
    ("code", "status"),
    [
        ("CONNECT_REQUIRED", 409),
        ("ACCOUNT_CHANGED", 409),
        ("BRIEF_UNAVAILABLE", 503),
        ("BRIEF_BUSY", 429),
    ],
)
def test_a_brief_stream_failure_is_the_same_typed_answer_and_never_carries_mail_text(
    app, monkeypatch, caplog, code, status
):
    client, _ = app
    _staged(
        monkeypatch, [("reading", {})], error=MailOverviewError(code, "Authored message.", status)
    )

    with caplog.at_level(logging.WARNING):
        response = client.post(
            "/api/one/mail/overview/brief/stream", json={"expected_account": "acct"}
        )

    frames = _frames(response.text)
    assert [event for event, _ in frames] == ["stage", "stage", "error"]
    assert frames[-1][1] == {
        "event": "error",
        "status": status,
        "code": code,
        "message": "Authored message.",
    }
    assert LEAK not in response.text and LEAK not in caplog.text
    assert f"code={code}" in caplog.text


def test_an_unexpected_failure_after_the_stream_starts_sends_only_public_copy(
    app, monkeypatch, caplog
):
    client, _ = app
    _staged(monkeypatch, [], error=RuntimeError(LEAK))

    with caplog.at_level(logging.WARNING):
        response = client.post(
            "/api/one/mail/overview/brief/stream", json={"expected_account": "acct"}
        )

    frames = _frames(response.text)
    assert frames[-1][0] == "error" and frames[-1][1]["code"] == "BRIEF_UNAVAILABLE"
    assert LEAK not in response.text and LEAK not in caplog.text
    assert "error=RuntimeError" in caplog.text


@pytest.mark.parametrize("path", ["brief", "brief/stream"])
def test_explicit_shared_history_choice_requires_one_matching_account_and_valid_days(app, path):
    client, service = app
    endpoint = "/api/one/mail/overview/" + path
    for fields in [
        {"history_days": 7},
        {"expected_account": "acct", "history_days": 180},
        {"expected_account": "acct", "history_days": "30"},
        {"expected_account": "acct", "history_days": 30, "scan_window_days": 7},
    ]:
        assert client.post(endpoint, json=fields).status_code == 422
    assert service.calls == []
    assert (
        client.post(endpoint, json={"expected_account": "acct", "history_days": 30}).status_code
        == 200
    )
    assert service.calls[0][1]["history_days"] == 30
