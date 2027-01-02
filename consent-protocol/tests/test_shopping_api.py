"""Exercise the route with isolated credentials and fixed retailer HTTP fixtures."""

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_vault_owner_token
from api.routes.one.shopping_comparison import router
from hushh_mcp.services.shopping import storefront
from hushh_mcp.services.shopping.comparison import LISTINGS, UPC


@pytest.fixture
def app():
    web = FastAPI()
    web.include_router(router)
    return web


def test_anonymous_read(app):
    assert TestClient(app).get("/api/one/shopping/hd600").status_code == 401


def test_disabled_owner_read(app, monkeypatch):
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "test-owner"}
    monkeypatch.setenv("SHOPPING_COMPARISON_ENABLED", "0")
    assert TestClient(app).get("/api/one/shopping/hd600").status_code == 404


def test_partial_store_failure_preserves_other_prices(app, monkeypatch):
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "test-owner"}
    monkeypatch.setenv("SHOPPING_COMPARISON_ENABLED", "1")

    def merchant(request):
        listing = next(row for row in LISTINGS if row.host == request.url.host)
        if listing == LISTINGS[0]:
            return httpx.Response(503)
        if request.url.path == "/cart.js":
            return httpx.Response(200, json={"currency": "USD"})
        return httpx.Response(
            200,
            json={
                "variants": [
                    {
                        "id": listing.variant,
                        "barcode": UPC,
                        "price": 12345,
                        "available": True,
                    }
                ]
            },
        )

    client = httpx.AsyncClient
    monkeypatch.setattr(
        storefront.httpx,
        "AsyncClient",
        lambda **kw: client(
            **kw,
            transport=httpx.MockTransport(merchant),
            trust_env=False,
        ),
    )
    response = TestClient(app).get("/api/one/shopping/hd600")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    rows = response.json()["listings"]
    assert [(row["status"], row.get("cents")) for row in rows] == [
        ("unavailable", None),
        ("available", 12345),
        ("available", 12345),
    ]


def test_all_stores_fail_independently(app, monkeypatch):
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "test-owner"}
    monkeypatch.setenv("SHOPPING_COMPARISON_ENABLED", "1")

    def merchant(request):
        if request.url.host == LISTINGS[0].host:
            raise httpx.ReadTimeout("test deadline", request=request)
        if request.url.host == LISTINGS[1].host:
            return httpx.Response(200, content=b"invalid storefront JSON")
        return httpx.Response(429)

    client = httpx.AsyncClient
    monkeypatch.setattr(
        storefront.httpx,
        "AsyncClient",
        lambda **kw: client(
            **kw,
            transport=httpx.MockTransport(merchant),
            trust_env=False,
        ),
    )
    response = TestClient(app).get("/api/one/shopping/hd600")
    assert response.status_code == 200
    rows = response.json()["listings"]
    assert [row["retailer"] for row in rows] == [listing.retailer for listing in LISTINGS]
    assert all(row["status"] == "unavailable" and "cents" not in row for row in rows)
