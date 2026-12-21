"""Agents read stock screening through the hub: only a verified agent, one ticker."""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import pod_market_screening as route
from hushh_mcp.services.pod_hub_client import PodHubClient


class _Screening:
    def __init__(self) -> None:
        self.seen: list[str] = []

    async def get_analysis_context(self, ticker: str) -> dict[str, Any]:
        self.seen.append(ticker)
        return {
            "is_investable": True,
            "is_avoid": False,
            "tier": "KING",
            "investment_thesis": "Durable free cash flow.",
            "sector_peers": ["MSFT"],
            "screening_criteria": "internal rubric text the agent does not need",
        }


def _client(monkeypatch, *, verified: bool) -> tuple[TestClient, _Screening]:
    screening = _Screening()

    async def _verify(request, authorization, **_kwargs):
        return object() if verified else None

    monkeypatch.setattr(route, "verify_pod_request", _verify)
    monkeypatch.setattr(route, "get_renaissance_service", lambda: screening)
    app = FastAPI()
    app.include_router(route.router)
    return TestClient(app), screening


def test_a_caller_that_is_not_a_verified_agent_is_refused(monkeypatch) -> None:
    client, screening = _client(monkeypatch, verified=False)

    response = client.get("/api/one/pod/market/screening", params={"symbol": "AAPL"})

    assert response.status_code == 401
    assert screening.seen == []


def test_a_verified_agent_gets_the_bounded_view_for_one_ticker(monkeypatch) -> None:
    client, screening = _client(monkeypatch, verified=True)

    response = client.get("/api/one/pod/market/screening", params={"symbol": "aapl"})

    assert response.status_code == 200
    body = response.json()
    assert screening.seen == ["AAPL"]
    assert body["ticker"] == "AAPL"
    assert body["screening"]["quality_verdict"] == "investable"
    assert body["screening"]["tier"] == "KING"
    assert "screening_criteria" not in body["screening"]


def test_a_value_that_is_not_a_ticker_is_refused(monkeypatch) -> None:
    client, screening = _client(monkeypatch, verified=True)

    response = client.get("/api/one/pod/market/screening", params={"symbol": "two words"})

    assert response.status_code == 422
    assert screening.seen == []


class _Response:
    def __init__(self, status_code: int, body: Any) -> None:
        self.status_code = status_code
        self._body = body

    def json(self) -> Any:
        return self._body


def test_the_agent_client_reads_the_view_and_fails_loud_on_refusal(monkeypatch) -> None:
    import pytest

    from hushh_mcp.services.pod_hub_client import PodHubUnavailable

    client = PodHubClient(base_url="https://hub.invalid", session=object())
    calls: list[tuple[str, dict]] = []

    def _get(path: str, *, params=None, headers=None):
        calls.append((path, params))
        return _Response(200, {"screening": {"tier": "ACE"}})

    monkeypatch.setattr(client, "get", _get)
    assert client.market_screening("NVDA") == {"tier": "ACE"}
    assert calls == [("/api/one/pod/market/screening", {"symbol": "NVDA"})]

    monkeypatch.setattr(client, "get", lambda *a, **k: _Response(200, {"screening": None}))
    assert client.market_screening("NVDA") is None

    monkeypatch.setattr(client, "get", lambda *a, **k: _Response(401, {}))
    with pytest.raises(PodHubUnavailable):
        client.market_screening("NVDA")
