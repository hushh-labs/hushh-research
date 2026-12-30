"""Every Calendar route spends from a per-owner budget, and only a verified sign-in can spend it."""

from __future__ import annotations

import uuid

from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

from api.middlewares.rate_limit import limiter, person_budget
from api.routes.one import (
    calendar,
    calendar_email_followups,
    calendar_workspace,
    pod_calendar_invitations,
    pod_calendar_meetings,
    pod_calendar_schedule,
    pod_calendar_sync,
)
from tests.helpers.shared_counts import SharedCounts


def _budgets(route) -> list:
    return [
        dependency
        for dependency in route.dependant.dependencies
        if dependency.call.__qualname__.startswith("person_budget.")
    ]


def test_every_signed_in_calendar_route_has_a_budget_on_its_own_sign_in():
    checked = 0
    for module in (calendar, calendar_workspace, calendar_email_followups):
        for route in module.router.routes:
            if route.endpoint.__module__ != module.__name__:
                continue
            if module is calendar_workspace and "booking" in route.path:
                continue  # booking links and the public guest page keep their own limits
            name = f"{route.endpoint.__module__}.{route.endpoint.__name__}"
            budgets = _budgets(route)
            if not budgets:
                assert name in limiter._route_limits, f"{route.path} is not limited"
                continue
            assert len(budgets) == 1, route.path
            # The budget waits for the sign-in the route already requires; it adds no other one.
            own = {d.call for d in route.dependant.dependencies if d not in budgets}
            assert {d.call for d in budgets[0].dependencies} <= own, route.path
            checked += 1
    assert checked >= 55


def test_every_private_agent_calendar_door_is_limited():
    limited = set(limiter._route_limits)
    for module in (pod_calendar_invitations, pod_calendar_schedule, pod_calendar_sync):
        for route in module.router.routes:
            name = f"{route.endpoint.__module__}.{route.endpoint.__name__}"
            assert name in limited, f"{route.path} is not limited"


def test_every_private_agent_meeting_door_spends_before_it_reads(monkeypatch):
    """These doors count after the private agent has admitted the sign-in, path by path."""

    async def door(*_args):
        return {}

    async def admit(_door):
        return "owner"

    monkeypatch.setattr(pod_calendar_meetings, "_door", door)
    monkeypatch.setattr(pod_calendar_meetings, "_admit", admit)
    monkeypatch.setattr(
        pod_calendar_meetings, "consume_shared_rate_limit_budget", lambda **_: False
    )
    app = FastAPI()
    app.include_router(pod_calendar_meetings.router)
    for dependency in pod_calendar_meetings.router.dependencies:
        app.dependency_overrides[dependency.dependency] = lambda: None
    client = TestClient(app)

    paths = [route.path for route in pod_calendar_meetings.router.routes]
    assert paths
    for path in paths:
        refused = client.post(path, json={})
        assert refused.status_code == 429, path
        assert refused.json()["detail"]["reason_code"] == "calendar_rate_limited"


def test_a_budget_is_per_owner_and_a_refused_sign_in_spends_nothing(monkeypatch):
    monkeypatch.setattr(limiter, "enabled", True)
    counts = SharedCounts(monkeypatch)
    signed_in: dict[str, str | None] = {"owner": "first"}

    def identity() -> str:
        if signed_in["owner"] is None:
            raise HTTPException(status_code=401, detail="Sign in again.")
        return str(signed_in["owner"])

    app = FastAPI()
    budget = person_budget(f"test:{uuid.uuid4().hex}", "2/minute", identity)

    @app.get("/read", dependencies=[Depends(budget)])
    def read(owner: str = Depends(identity)) -> str:
        return owner

    client = TestClient(app)
    signed_in["owner"] = None
    assert [client.get("/read").status_code for _ in range(5)] == [401] * 5
    signed_in["owner"] = "first"
    assert [client.get("/read").status_code for _ in range(2)] == [200, 200]
    refused = client.get("/read")
    assert refused.status_code == 429
    assert refused.json()["detail"]["reason_code"] == "calendar_rate_limited"
    assert refused.headers["retry-after"] == "60"
    assert "no-store" in refused.headers["cache-control"]
    signed_in["owner"] = "second"
    assert client.get("/read").status_code == 200
    # Without the count nothing runs, and nobody is told they asked too often.
    counts.down = True
    refused = client.get("/read")
    assert (refused.status_code, refused.json()["detail"]["code"]) == (503, "CALENDAR_UNAVAILABLE")
