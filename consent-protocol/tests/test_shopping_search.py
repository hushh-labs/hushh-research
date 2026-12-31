import asyncio
import json

import httpx
import pytest

from hushh_mcp.services.shopping import search
from hushh_mcp.services.shopping.quote_cache import QuoteCache


async def allowed():
    return True


def retailer_json(data):
    return httpx.Response(200, stream=httpx.ByteStream(json.dumps(data).encode()))


@pytest.fixture
def requests(monkeypatch):
    monkeypatch.setattr(search, "quote_cache", QuoteCache())
    calls = []

    def handler(req):
        calls.append(req)
        assert req.headers["accept-encoding"] == "identity"
        assert req.url.host == "fellowproducts.com"
        if req.url.path == "/cart.js":
            return retailer_json({"currency": "USD"})
        if req.url.path == "/search/suggest.json":
            assert req.url.params["q"] == "kettle"
            assert "budget" not in str(req.url)
            return retailer_json(
                {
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
        return retailer_json(
            {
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
    result = asyncio.run(
        search.search_offers("kettle", "kitchen", budget, owner_id="one", can_dispatch=allowed)
    )
    assert result["status"] == expected and result["partial"]
    assert "cardOffers" not in result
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
    assert asyncio.run(
        search.search_offers(term, catalog, budget, owner_id="one", can_dispatch=allowed)
    ) == {"status": "invalid_request"}
    assert not requests


@pytest.mark.asyncio
async def test_coalesces_lookups_and_keeps_owner_budget_out_of_cache(requests):
    result, tight = await asyncio.gather(
        search.search_offers("kettle", "kitchen", 1600, owner_id="one", can_dispatch=allowed),
        search.search_offers("kettle", "kitchen", 1000, owner_id="one", can_dispatch=allowed),
    )
    assert len(requests) == 4
    assert result["offers"][0]["cents"] == 1599 and not tight["offers"]
    result["offers"].clear()
    again = await search.search_offers("kettle", "kitchen", owner_id="one", can_dispatch=allowed)
    assert len(requests) == 4 and again["offers"]
    assert again["checkedAt"] == result["checkedAt"]
    await search.search_offers("kettle", "kitchen", owner_id="two", can_dispatch=allowed)
    assert len(requests) == 8


def test_spare_parts_do_not_displace_the_product_and_can_be_requested_explicitly():
    assert not search._relevant_listing("kettle", "Stagg Kettle Feet", "Internal")
    assert not search._relevant_listing("kettle", "Kettle lid", "Accessories")
    assert search._relevant_listing("replacement kettle feet", "Stagg Kettle Feet", "Internal")
    assert not search._relevant_listing("kettle", "Clyde Electric Kettle Base", "Replacement Part")
    assert search._relevant_listing("kettle", "Stagg Pour-Over Kettle", "Kettles")


@pytest.mark.asyncio
@pytest.mark.parametrize("currency", ["CAD", "USD"])
async def test_caps_requests_and_refuses_ambiguous_and_sold_out_quotes(monkeypatch, currency):
    monkeypatch.setattr(search, "quote_cache", QuoteCache())
    calls = []

    async def document(_client, url):
        path = httpx.URL(url).path
        calls.append(path)
        if path == "/cart.js":
            return {"currency": currency}
        if path == "/search/suggest.json":
            return {
                "resources": {"results": {"products": [{"handle": f"pen-{i}"} for i in range(100)]}}
            }
        handle = path.removeprefix("/products/").removesuffix(".js")
        row = {"id": 1, "available": True, "title": "Ink", "price": 125}
        variants = {
            "pen-0": [row, {**row, "price": 10}],
            "pen-1": [{**row, "available": False}],
            "pen-2": [row],
        }
        return {"handle": handle, "title": "Pen", "variants": variants[handle]}

    monkeypatch.setattr(search, "_json", document)
    result = await search.search_offers(
        "pen", "kitchen", owner_id="local-owner", can_dispatch=allowed
    )
    if currency == "USD":
        assert len(calls) == 5 and result["partial"]
        assert [row["url"].split("?")[0].split("/")[-1] for row in result["offers"]] == ["pen-2"]
    else:
        assert len(calls) == 2 and result == {"status": "unavailable"}


@pytest.mark.asyncio
async def test_quote_expiry_does_not_extend_on_hit(monkeypatch):
    import importlib

    cache_module = importlib.import_module("hushh_mcp.services.shopping.quote_cache")
    clock = [1.0]
    monkeypatch.setattr(cache_module, "monotonic", lambda: clock[0])
    cache = QuoteCache()
    reads = []

    async def fetch():
        reads.append(clock[0])
        return {"status": "found", "partial": len(reads) > 1}

    for tick in (1, 59, 61, 65, 66):
        clock[0] = tick
        await cache.read("owner", "merchandise", fetch)
    assert reads == [1, 61, 66]


@pytest.mark.asyncio
async def test_encoded_retailer_document_is_rejected_before_read():
    class UnreadBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            pytest.fail("Encoded response body was read")
            yield b""

    response = httpx.Response(200, headers={"Content-Encoding": "gzip"}, stream=UnreadBody())
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: response)) as client:
        with pytest.raises(ValueError, match="identity encoding"):
            await search._json(client, "https://fellowproducts.com/cart.js")


@pytest.mark.asyncio
@pytest.mark.parametrize("extra", [b"", b" "])
async def test_raw_retailer_document_budget_across_chunks(monkeypatch, extra):
    monkeypatch.setattr(search, "MAX_RETAILER_BYTES", 9)

    class Chunks(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'{"a":'
            yield b"123}" + extra

    response = httpx.Response(200, stream=Chunks())
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: response)) as client:
        if extra:
            with pytest.raises(ValueError, match="exceeds lookup budget"):
                await search._json(client, "https://fellowproducts.com/cart.js")
        else:
            assert await search._json(client, "https://fellowproducts.com/cart.js") == {"a": 123}


@pytest.mark.parametrize("allowed_batches", [0, 1])
async def test_shared_cache_fetch_rechecks_access_before_each_retailer_batch(
    requests, allowed_batches
):
    checks = 0

    async def can_dispatch():
        nonlocal checks
        checks += 1
        return checks <= allowed_batches

    result = await search.search_offers(
        "kettle", "kitchen", owner_id="one", can_dispatch=can_dispatch
    )
    assert result == {"status": "unavailable"}
    assert [req.url.path for req in requests] == (
        ["/cart.js", "/search/suggest.json"] if allowed_batches else []
    )
    assert not search.quote_cache._in_flight
    assert not search.quote_cache._quotes
