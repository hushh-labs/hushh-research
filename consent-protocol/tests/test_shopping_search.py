import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_vault_owner_token
from api.routes.one.shopping_comparison import router
from hushh_mcp.one_adk import shopping_tool
from hushh_mcp.services.shopping import search


@pytest.fixture
def requests(monkeypatch):
    calls = []

    def handler(req):
        calls.append(req)
        assert req.url.host == "fellowproducts.com"
        if req.url.path == "/cart.js":
            return httpx.Response(200, json={"currency": "USD"})
        if req.url.path == "/search/suggest.json":
            assert req.url.params["q"] == "kettle"
            assert "budget" not in str(req.url)
            return httpx.Response(
                200,
                json={
                    "resources": {
                        "results": {
                            "products": [
                                {"handle": "kettle"},
                                {"handle": "bad"},
                                {"handle": "../private"},
                            ]
                        }
                    }
                },
            )
        if req.url.path == "/products/bad.js":
            return httpx.Response(503)
        return httpx.Response(
            200,
            json={
                "handle": "kettle",
                "title": "Electric kettle",
                "variants": [
                    {"available": False, "price": 100, "id": 1},
                    {"available": True, "price": 1599, "id": 2, "title": "Steel"},
                ],
            },
        )

    cls = httpx.AsyncClient
    monkeypatch.setattr(
        search.httpx, "AsyncClient", lambda **kw: cls(transport=httpx.MockTransport(handler), **kw)
    )
    return calls


@pytest.mark.parametrize(("budget", "expected"), [(1599, "found"), (1598, "unavailable")])
def test_live_catalog_contract(requests, budget, expected):
    result = asyncio.run(search.search_offers("kettle", "kitchen", budget))
    assert result["status"] == expected and result["partial"]
    assert len(requests) == 4
    if result["offers"]:
        offer = result["offers"][0]
        assert offer["url"].endswith("/products/kettle?variant=2")
        assert offer["variant"] == "Steel" and offer["cents"] == 1599


@pytest.mark.parametrize(
    ("term", "catalog", "budget"),
    [
        ("x", "audio", 1),
        ("a@bank.com", "audio", None),
        ("desk", "unknown", None),
        ("desk", "kitchen", -2),
    ],
)
def test_invalid_inputs_do_not_read_merchants(requests, term, catalog, budget):
    assert asyncio.run(search.search_offers(term, catalog, budget)) == {"status": "invalid_request"}
    assert not requests


def test_search_http_owner_boundary(requests, monkeypatch):
    from hushh_mcp.services import owner_placement_guard as guard

    monkeypatch.setattr(guard, "admit_hub_content", AsyncMock(return_value="shared"))
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    body = {"product": "kettle", "catalog": "kitchen", "budget_cents": 1600}
    assert client.post("/api/one/shopping/search", json=body).status_code == 401
    assert not requests
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "test-owner"}
    res = client.post("/api/one/shopping/search", json=body)
    assert res.json()["status"] == "found" and "no-store" in res.headers["cache-control"]


def test_native_tool_checks_owner_before_catalog(requests, monkeypatch):
    ctx = SimpleNamespace(
        user_id="owner",
        state={"hussh:user_id": "owner", "temp:one_execution_surface": "typed_chat"},
    )
    monkeypatch.setattr(shopping_tool, "resolve_request_secret", lambda _: "fixture")
    validate = AsyncMock(side_effect=[False, True])
    monkeypatch.setattr(shopping_tool, "validate_first_party_owner_token", validate)
    denied = asyncio.run(shopping_tool.search_product_offers("kettle", "kitchen", ctx))
    assert denied == {"status": "unlock_required"} and not requests
    allowed = asyncio.run(shopping_tool.search_product_offers("kettle", "kitchen", ctx))
    assert allowed["offers"][0]["product"] == "Electric kettle"


def test_spare_parts_do_not_displace_the_product_and_can_be_requested_explicitly():
    assert not search._relevant_listing("kettle", "Stagg Kettle Feet", "Internal")
    assert not search._relevant_listing("kettle", "Kettle lid", "Accessories")
    assert search._relevant_listing("replacement kettle feet", "Stagg Kettle Feet", "Internal")
    assert not search._relevant_listing("kettle", "Clyde Electric Kettle Base", "Replacement Part")
    assert search._relevant_listing("kettle", "Stagg Pour-Over Kettle", "Kettles")
