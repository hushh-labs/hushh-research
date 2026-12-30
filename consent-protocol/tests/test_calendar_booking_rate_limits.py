"""Public Calendar booking must throttle before resolving a guest link or calling Google."""

from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from limits.storage import MemoryStorage
from slowapi.errors import RateLimitExceeded

from api.middlewares.rate_limit import limiter, rate_limit_exceeded_handler
from api.routes.one import calendar_booking_links as booking

PUBLIC = "/api/one/calendar/booking/public"
HOLD = b'{"action":"hold","start_at":"2030-01-02T10:00:00Z"}'


@pytest.fixture
def guest_api(monkeypatch):
    # Keep the real decorators, strategy and key functions. Never reset shared counters.
    monkeypatch.setattr(limiter.limiter, "storage", MemoryStorage())
    monkeypatch.setattr(limiter, "enabled", True)
    links = AsyncMock(spec=booking.BookingLinks)
    links.capability_for.return_value = "resolved"
    links.page.return_value = {}
    links.act.return_value = {}
    monkeypatch.setattr(booking, "BookingLinks", lambda: links)

    app = FastAPI()
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, rate_limit_exceeded_handler)
    app.include_router(booking.router, prefix="/api/one/calendar")
    return app, links


def _client(app: FastAPI, visitor: int) -> AsyncClient:
    transport = ASGITransport(app=app, client=(f"192.0.2.{visitor}", 1234))
    return AsyncClient(transport=transport, base_url="https://calendar.test")


@pytest.mark.parametrize(
    ("method", "per_ip", "per_link"), [("GET", 30, 90), ("POST", 20, 60), ("DELETE", 20, 60)]
)
@pytest.mark.parametrize("bucket", ["ip", "link"])
async def test_guest_limit_precedes_service(guest_api, method, per_ip, per_link, bucket):
    app, links = guest_api
    limit = per_ip if bucket == "ip" else per_link

    async def request(visitor, code):
        headers = {"Authorization": f"Booking {code}"}
        async with _client(app, visitor) as client:
            if method == "GET":
                return await client.get(PUBLIC, headers=headers, params={"time_zone": "UTC"})
            if method == "POST":
                return await client.post(PUBLIC, headers=headers, content=HOLD)
            return await client.delete(PUBLIC, headers={**headers, "X-Calendar-Hold": "hold_1"})

    # Vary only the other key so it cannot account for the refusal.
    for i in range(limit + 1):
        visitor = 1 if bucket == "ip" else 1 + i % 4
        code = f"guest{i:05d}" if bucket == "ip" else "guest00000"
        response = await request(visitor, code)
        assert response.status_code == (200 if i < limit else 429)

    assert response.headers["retry-after"] == "60"
    assert "no-store" in response.headers["cache-control"]
    assert response.json()["detail"]["code"] == "RATE_LIMITED"
    assert links.capability_for.await_count == limit
    assert (links.page if method == "GET" else links.act).await_count == limit
    # The exhausted bucket must not block an unrelated visitor or link.
    assert (await request(2, "guest00001")).status_code == 200


async def test_invalid_guest_requests_never_resolve_the_link(guest_api):
    app, links = guest_api
    async with _client(app, 1) as client:
        client.headers["Authorization"] = "Booking guest00000"
        assert (await client.post(PUBLIC, content=b"{")).status_code == 422
        assert (await client.post(PUBLIC, json={"action": "hold"})).status_code == 422
        assert (await client.delete(PUBLIC)).status_code == 422  # Missing hold.
        # Valid JSON padded with whitespace distinguishes the byte cap from a parse error.
        assert (await client.post(PUBLIC, content=HOLD.ljust(24_001))).status_code == 413
        client.headers["Authorization"] = "Booking short"
        assert (await client.get(PUBLIC, params={"time_zone": "UTC"})).status_code == 404
    links.capability_for.assert_not_awaited()
    links.page.assert_not_awaited()
    links.act.assert_not_awaited()
