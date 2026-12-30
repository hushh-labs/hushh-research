"""Calendar display reads carry a per-person ceiling, counted after sign-in.

A page or meeting a person opens stays far below it. A client stuck in a loop is
answered 429 with a Retry-After, before any Google call is made for it.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator

import pytest
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth
from api.middlewares.rate_limit import (
    RateLimits,
    limiter,
    person_budget,
)
from api.routes.one import calendar_email_followups, calendar_workspace, pod_calendar_meetings
from hushh_mcp.services.owner_placement_guard import (
    hub_content_firebase,
    hub_content_firebase_read_only,
)
from hushh_mcp.services.request_budget import within_budget
from tests.helpers.shared_counts import SharedCounts


@pytest.fixture(autouse=True)
def counted(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """The suite runs with limiting off; these cases turn it on with empty buckets."""
    monkeypatch.setattr(limiter, "enabled", True)
    SharedCounts(monkeypatch)
    limiter.reset()
    yield
    limiter.reset()


def _spend_all(limit: str, scope: str, owner: str) -> None:
    async def spend() -> None:
        for _ in range(int(limit.split("/")[0])):
            assert await within_budget(owner, scope, limit=limit)

    asyncio.run(spend())


def _signed_in(x_person: str = Header()) -> str:
    return x_person


def test_budget_is_per_person_and_answers_429_in_the_calendar_shape() -> None:
    app = FastAPI()
    calls: list[str] = []

    @app.post("/read", dependencies=[Depends(person_budget("t-read", "2/minute", _signed_in))])
    def read(person: str = Depends(_signed_in)) -> dict[str, str]:
        calls.append(person)
        return {"person": person}

    client = TestClient(app)
    assert [client.post("/read", headers={"x-person": "a"}).status_code for _ in range(3)] == [
        200,
        200,
        429,
    ]
    refused = client.post("/read", headers={"x-person": "a"})
    assert refused.headers["retry-after"] == "60"
    assert refused.json()["detail"]["reason_code"] == "calendar_rate_limited"
    assert client.post("/read", headers={"x-person": "b"}).status_code == 200
    assert calls == ["a", "a", "b"], "a refused read never reaches its handler"


@pytest.mark.parametrize(
    ("router", "signed_in", "path", "scope", "limit"),
    [
        (
            calendar_workspace.router,
            hub_content_firebase_read_only,
            "/meetings",
            "calendar-meetings",
            RateLimits.CALENDAR_READ,
        ),
        (
            calendar_workspace.router,
            hub_content_firebase_read_only,
            "/meetings/detail",
            "calendar-meeting-detail",
            RateLimits.CALENDAR_DETAIL_READ,
        ),
        (
            calendar_workspace.router,
            hub_content_firebase_read_only,
            "/insights",
            "calendar-insights",
            RateLimits.CALENDAR_READ,
        ),
        (
            calendar_workspace.router,
            hub_content_firebase_read_only,
            "/meetings/workspace",
            "calendar-meeting-workspace",
            RateLimits.CALENDAR_READ,
        ),
        (
            calendar_workspace.router,
            hub_content_firebase_read_only,
            "/schedule/brief",
            "calendar-brief",
            RateLimits.CALENDAR_BRIEF,
        ),
        (
            calendar_workspace.router,
            require_firebase_auth,
            "/meetings/approved-detail",
            "calendar-approved-detail",
            RateLimits.CALENDAR_DETAIL_READ,
        ),
        (
            calendar_workspace.router,
            hub_content_firebase_read_only,
            "/meetings/download",
            "calendar-meeting-download",
            RateLimits.CALENDAR_DETAIL_READ,
        ),
        (
            calendar_workspace.router,
            hub_content_firebase_read_only,
            "/meetings/open",
            "calendar-meeting-open",
            RateLimits.CALENDAR_DETAIL_READ,
        ),
        (
            calendar_workspace.router,
            require_firebase_auth,
            "/meetings/approved-open",
            "calendar-approved-open",
            RateLimits.CALENDAR_DETAIL_READ,
        ),
        (
            calendar_workspace.router,
            require_firebase_auth,
            "/meetings/approved-download",
            "calendar-approved-download",
            RateLimits.CALENDAR_DETAIL_READ,
        ),
        (
            calendar_workspace.router,
            hub_content_firebase_read_only,
            "/people/lookup",
            "calendar-people-lookup",
            RateLimits.CALENDAR_READ,
        ),
        (
            calendar_workspace.router,
            require_firebase_auth,
            "/people/connections",
            "calendar-people-connections",
            RateLimits.CALENDAR_READ,
        ),
        (
            calendar_email_followups.router,
            hub_content_firebase,
            "/status",
            "calendar-followups-status",
            RateLimits.CALENDAR_READ,
        ),
        (
            calendar_email_followups.router,
            hub_content_firebase,
            "/list",
            "calendar-followups-list",
            RateLimits.CALENDAR_READ,
        ),
        (
            calendar_email_followups.router,
            hub_content_firebase,
            "/detail",
            "calendar-followups-detail",
            RateLimits.CALENDAR_DETAIL_READ,
        ),
    ],
)
def test_shared_calendar_reads_are_budgeted(router, signed_in, path, scope, limit) -> None:
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[signed_in] = lambda: "owner"
    for dependency in router.dependencies:
        app.dependency_overrides[dependency.dependency] = lambda: None
    _spend_all(limit, scope, "owner")

    route = next(
        item for item in router.routes if item.path.endswith(path) and "POST" in item.methods
    )
    refused = TestClient(app).post(route.path, json={})

    assert refused.status_code == 429, refused.text
    assert refused.json()["detail"]["code"] == "CALENDAR_RATE_LIMITED"


@pytest.mark.parametrize(
    ("path", "limit"),
    [
        ("/calendar/insights", RateLimits.CALENDAR_READ),
        ("/calendar/meetings/files", RateLimits.CALENDAR_DETAIL_READ),
        ("/calendar/schedule/brief", RateLimits.CALENDAR_BRIEF),
    ],
)
def test_private_agent_calendar_reads_are_budgeted(path: str, limit: str) -> None:
    for _ in range(int(limit.split("/")[0])):
        pod_calendar_meetings._spend(path, "owner")

    with pytest.raises(HTTPException) as refused:
        pod_calendar_meetings._spend(path, "owner")

    assert refused.value.status_code == 429
    assert refused.value.detail["reason_code"] == "calendar_rate_limited"
    assert refused.value.headers["Retry-After"] == "60"


@pytest.mark.parametrize(
    ("path", "limit"),
    [
        ("/calendar/schedule/brief", RateLimits.CALENDAR_BRIEF),
        ("/calendar/insights", RateLimits.CALENDAR_READ),
        ("/calendar/meetings/library", RateLimits.CALENDAR_READ),
        ("/calendar/meetings/workspace", RateLimits.CALENDAR_READ),
        ("/calendar/meetings/files", RateLimits.CALENDAR_DETAIL_READ),
        ("/calendar/meetings/file-link", RateLimits.CALENDAR_DETAIL_READ),
    ],
)
def test_private_agent_calendar_routes_refuse_over_the_limit(
    monkeypatch: pytest.MonkeyPatch, path: str, limit: str
) -> None:
    async def door(*_args: object) -> dict[str, str]:
        return {}

    async def admit(_door: object) -> str:
        return "owner"

    monkeypatch.setattr(pod_calendar_meetings, "_door", door)
    monkeypatch.setattr(pod_calendar_meetings, "_admit", admit)
    app = FastAPI()
    app.include_router(pod_calendar_meetings.router)
    for dependency in pod_calendar_meetings.router.dependencies:
        app.dependency_overrides[dependency.dependency] = lambda: None
    for _ in range(int(limit.split("/")[0])):
        pod_calendar_meetings._spend(path, "owner")

    refused = TestClient(app).post(f"/api/one/pod{path}", json={})

    assert refused.status_code == 429, refused.text
    assert refused.json()["detail"]["code"] == "CALENDAR_RATE_LIMITED"
    assert refused.headers["retry-after"] == "60"
