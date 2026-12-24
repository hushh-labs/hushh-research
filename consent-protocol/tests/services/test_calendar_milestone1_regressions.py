"""Regression tests for Calendar Milestone 1 storm, caching, and gateway fixes."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services.agent_sandbox import edge_gateway_app as edge
from hushh_mcp.services.calendar_read_runtime import (
    invalidate_calendar_reads,
    read_cache_scope,
)
from hushh_mcp.services.google_calendar_service import GoogleCalendarService
from hushh_mcp.services.pod_hub_client import (
    PodHubClient,
    get_pod_hub_client,
    reset_pod_hub_client_cache,
)


def test_edge_gateway_calendar_connectors_are_not_background_capped() -> None:
    assert edge.background_route("GET", "api/one/pod/connectors/calendar") is None
    assert edge.background_route("GET", "api/one/pod/connectors/calendar/accounts") is None
    assert edge.background_route("GET", "api/one/pod/connectors/gmail") is not None
    assert edge.background_route("GET", "api/one/pod/connectors/drive/accounts") is not None


def test_get_pod_hub_client_reuses_singleton_and_caches_metadata_token() -> None:
    reset_pod_hub_client_cache()
    try:
        first = get_pod_hub_client(base_url="https://hub.example.test/")
        second = get_pod_hub_client(base_url="https://hub.example.test")
        assert first is second

        calls = 0

        class FakeSession:
            def get(self, url: str, **kwargs):
                nonlocal calls
                calls += 1
                return SimpleNamespace(status_code=200, text="id-token-1")

        client = PodHubClient(base_url="https://hub.example.test", session=FakeSession())
        assert client._identity_token() == "id-token-1"
        assert client._identity_token() == "id-token-1"
        assert calls == 1
    finally:
        reset_pod_hub_client_cache()


@pytest.mark.asyncio
async def test_google_calendar_read_cache_hit_skips_access_token_and_second_binding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    binding_calls = 0
    token_calls = 0
    exchange_calls = 0

    class FakeConnections:
        async def read_grant_binding(self, *, user_id: str, service: str) -> tuple[str, ...]:
            nonlocal binding_calls
            binding_calls += 1
            return (user_id, service, "gen-1")

        async def has_service_scope(self, *, user_id: str, service: str, scope: str) -> bool:
            return True

        async def access_token(self, *, user_id: str, service: str, access_level: str) -> str:
            nonlocal token_calls
            token_calls += 1
            return "oauth-access-token"

    service = GoogleCalendarService(connections=FakeConnections())

    async def fake_exchange(**kwargs):
        nonlocal exchange_calls
        exchange_calls += 1
        return {"items": [{"id": "evt-1"}]}

    monkeypatch.setattr(service, "_provider_exchange", fake_exchange)
    invalidate_calendar_reads("user-1")

    with read_cache_scope():
        first = await service._request_with_authority(
            user_id="user-1",
            method="GET",
            path="/calendars/primary/events",
            access="read",
            params={"singleEvents": "true"},
            payload=None,
            headers=None,
            required_scope=None,
        )
        assert first == {"items": [{"id": "evt-1"}]}
        assert token_calls == 1
        assert exchange_calls == 1
        assert binding_calls == 2  # pre-read + post-token check on cache miss

        second = await service._request_with_authority(
            user_id="user-1",
            method="GET",
            path="/calendars/primary/events",
            access="read",
            params={"singleEvents": "true"},
            payload=None,
            headers=None,
            required_scope=None,
        )
        assert second == {"items": [{"id": "evt-1"}]}
        # Cache hit must skip access_token() and second read_grant_binding().
        assert token_calls == 1
        assert exchange_calls == 1
        assert binding_calls == 3

        # Invalidation forces a live exchange and token check on the next read.
        invalidate_calendar_reads("user-1")
        third = await service._request_with_authority(
            user_id="user-1",
            method="GET",
            path="/calendars/primary/events",
            access="read",
            params={"singleEvents": "true"},
            payload=None,
            headers=None,
            required_scope=None,
        )
        assert third == {"items": [{"id": "evt-1"}]}
        assert token_calls == 2
        assert exchange_calls == 2


@pytest.mark.asyncio
async def test_read_activity_combined_shares_single_memory_read(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.services import calendar_insights_activity as mod

    memory_reads = 0

    class FakeMemory:
        private = True
        owner = "user-1"
        account = "default"
        subject = "subj-1"

        async def read(self):
            nonlocal memory_reads
            memory_reads += 1
            return []

    async def fake_insights_memory(*args, **kwargs):
        return FakeMemory()

    async def fake_cancellations(*args, **kwargs):
        return []

    async def fake_history(*args, pending_receipts=None, **kwargs):
        if pending_receipts is not None:
            await pending_receipts
        return {"meetings": [{"id": "hist-1"}], "complete": True, "next_offset": None}

    monkeypatch.setattr(mod, "insights_memory", fake_insights_memory)
    monkeypatch.setattr(mod, "_cancellation_receipts", fake_cancellations)
    monkeypatch.setattr(
        "hushh_mcp.services.calendar_meeting_history.calendar_history",
        fake_history,
    )

    fake_service = SimpleNamespace(
        account_id="default",
        schedule=SimpleNamespace(_read_binding=AsyncMock(return_value=("user-1", "calendar", "1"))),
        calendar=SimpleNamespace(_check_read_binding=AsyncMock(return_value=None)),
        events=AsyncMock(
            return_value=(
                [{"id": "act-1", "calendar_id": "primary", "title": "Standup"}],
                True,
            )
        ),
    )

    result = await mod.read_activity_combined(
        fake_service,
        owner="user-1",
        day="2026-10-14",
        zone="UTC",
        offset=0,
        present=lambda event: {"id": event["id"], "calendar_id": event["calendar_id"]},
    )

    assert memory_reads == 1
    assert result["account_id"] == "default"
    assert result["activity"]["events"] == [{"id": "act-1", "calendar_id": "primary"}]
    assert result["archive"]["events"] == [{"id": "hist-1"}]
