"""Every Calendar route spends from a per-owner budget, and only a verified sign-in can spend it."""

from __future__ import annotations

import uuid

from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

from api.middlewares.rate_limit import limiter, owner_rate_limit
from api.routes.one import (
    calendar_workspace,
    pod_calendar_invitations,
    pod_calendar_meetings,
    pod_calendar_schedule,
    pod_calendar_sync,
)


def _budgets(route) -> list:
    return [
        dependency
        for dependency in route.dependant.dependencies
        if dependency.call.__qualname__.startswith("owner_rate_limit.")
    ]


def test_every_signed_in_calendar_route_has_a_budget_on_its_own_sign_in():
    checked = 0
    for route in calendar_workspace.router.routes:
        if "booking" in route.path or route.endpoint.__module__ != calendar_workspace.__name__:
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
    assert checked >= 30


def test_every_private_agent_calendar_door_is_limited():
    limited = set(limiter._route_limits)
    for module in (
        pod_calendar_invitations,
        pod_calendar_meetings,
        pod_calendar_schedule,
        pod_calendar_sync,
    ):
        for route in module.router.routes:
            name = f"{route.endpoint.__module__}.{route.endpoint.__name__}"
            assert name in limited, f"{route.path} is not limited"


def test_a_budget_is_per_owner_and_a_refused_sign_in_spends_nothing(monkeypatch):
    monkeypatch.setattr(limiter, "enabled", True)
    signed_in: dict[str, str | None] = {"owner": "first"}

    def identity() -> str:
        if signed_in["owner"] is None:
            raise HTTPException(status_code=401, detail="Sign in again.")
        return str(signed_in["owner"])

    app = FastAPI()
    budget = owner_rate_limit(f"test:{uuid.uuid4().hex}", "2/minute", identity)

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
    assert refused.json()["detail"]["reason_code"] == "RATE_LIMITED"
    assert refused.headers["retry-after"] == "60"
    assert "no-store" in refused.headers["cache-control"]
    signed_in["owner"] = "second"
    assert client.get("/read").status_code == 200
