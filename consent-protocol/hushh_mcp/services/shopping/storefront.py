"""Public retailer reads. No owner data, queries, credentials or arbitrary URLs go upstream."""

import asyncio
import json
from datetime import UTC, datetime

import httpx

from .card_offers import issuer_offers
from .comparison import LISTINGS, MODEL, UPC, Listing, read_listing


async def _json(client: httpx.AsyncClient, url: str) -> dict:
    async with client.stream("GET", httpx.URL(url).copy_merge_params({"currency": "USD"})) as response:
        response.raise_for_status()
        body = bytearray()
        async for chunk in response.aiter_bytes():
            body.extend(chunk)
            if len(body) > 2_000_000:
                raise ValueError("Storefront response too large")
    result = json.loads(body)
    if not isinstance(result, dict):
        raise ValueError("Unexpected storefront document")
    return result


async def _quote(client: httpx.AsyncClient, listing: Listing) -> dict:
    try:
        async with asyncio.timeout(10):
            currency = await _json(client, f"https://{listing.host}/cart.js")
            product = await _json(client, listing.page + ".js")
            return read_listing(listing, product, currency.get("currency", ""))
    except (httpx.HTTPError, TimeoutError, ValueError, UnicodeError):
        return {"retailer": listing.retailer, "url": listing.page, "status": "unavailable"}


async def read_comparison() -> dict:
    async with httpx.AsyncClient(timeout=5, follow_redirects=False) as client:
        rows = await asyncio.gather(*(_quote(client, row) for row in LISTINGS))
    checked = datetime.now(UTC)
    return {
        "cardOffers": issuer_offers(checked.date()),
        "model": MODEL,
        "upc": UPC,
        "currency": "USD",
        "checkedAt": checked.isoformat(),
        "listings": rows,
    }
