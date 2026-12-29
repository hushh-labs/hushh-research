"""Look up public product terms at one selected retailer. No owner data or URLs accepted."""

import asyncio
import re
from datetime import UTC, datetime
from urllib.parse import urlencode

import httpx

from .card_offers import issuer_offers
from .storefront import _json

STORES = {
    "audio": "apos.audio",
    "keyboards": "www.keychron.com",
    "monitors": "www.mobilepixels.us",
    "coffee": "www.hario-usa.com",
    "kitchen": "fellowproducts.com",
    "shoes": "www.allbirds.com",
}


_PART_NAMES = re.compile(
    r"\b(feet|bases?|bodies|body|lids?|replacement|spares?|spouts?|gaskets?|risers?|clips?|keychains?|testers?|sleeves?|covers?)\b",
    re.IGNORECASE,
)


def _relevant_listing(product: str, title: str, kind: str) -> bool:
    if _PART_NAMES.search(product):
        return True
    return not (
        _PART_NAMES.search(title)
        or kind.lower()
        in {"internal", "spare part", "spare parts", "replacement part", "replacement parts"}
    )


async def search_offers(product: str, catalog: str, budget_cents: int | None = None) -> dict:
    host = STORES.get(catalog)
    product = " ".join(product.split())
    if (
        not host
        or not 2 <= len(product) <= 100
        or not re.fullmatch(r"[\w '\-./+×]+", product)
        or (budget_cents is not None and (type(budget_cents) is not int or budget_cents <= 0))
    ):
        return {"status": "invalid_request"}
    root = f"https://{host}"
    lookup = (
        root
        + "/search/suggest.json?"
        + urlencode(
            {
                "q": product,
                "resources[type]": "product",
                "resources[limit]": 5,
            }
        )
    )
    async with httpx.AsyncClient(timeout=5, follow_redirects=False) as client:
        try:
            async with asyncio.timeout(12):
                currency, result = await asyncio.gather(
                    _json(client, root + "/cart.js"), _json(client, lookup)
                )
                if currency.get("currency") != "USD":
                    return {"status": "unavailable"}
                hits = result["resources"]["results"]["products"]
                if not isinstance(hits, list):
                    return {"status": "unavailable"}
                handles = list(
                    dict.fromkeys(
                        h["handle"]
                        for h in hits
                        if isinstance(h, dict)
                        and isinstance(h.get("handle"), str)
                        and re.fullmatch(r"[a-z0-9-]{1,160}", h["handle"])
                    )
                )[:5]
                pages = await asyncio.gather(
                    *(_json(client, root + "/products/" + h + ".js") for h in handles),
                    return_exceptions=True,
                )
        except (TimeoutError, httpx.HTTPError, TypeError, KeyError, ValueError):
            return {"status": "unavailable"}
    offers = []
    failed = 0
    for handle, page in zip(handles, pages, strict=True):
        if (
            not isinstance(page, dict)
            or not isinstance(page.get("title"), str)
            or not page["title"].strip()
            or page.get("handle") != handle
            or not isinstance(page.get("variants"), list)
        ):
            failed += 1
            continue
        if not _relevant_listing(product, page["title"], str(page.get("type") or "")):
            continue
        variants = [
            v
            for v in page["variants"]
            if isinstance(v, dict)
            and v.get("available") is True
            and type(v.get("id")) is int
            and type(v.get("price")) is int
            and 0 < v["price"] <= 100_000_000
        ]
        if not variants:
            continue
        variant = min(variants, key=lambda v: v["price"])
        if budget_cents is not None and variant["price"] > budget_cents:
            continue
        offers.append(
            {
                "product": str(page.get("title", ""))[:200],
                "variant": str(variant.get("title", ""))[:160],
                "cents": variant["price"],
                "retailer": host,
                "url": f"{root}/products/{handle}?variant={variant['id']}",
            }
        )
    checked = datetime.now(UTC)
    return {
        "status": "found" if offers else "unavailable" if failed else "no_match",
        "source": host,
        "currency": "USD",
        "checkedAt": checked.isoformat(),
        "offers": sorted(offers, key=lambda row: row["cents"]),
        "partial": bool(failed),
        "cardOffers": issuer_offers(checked.date()),
    }
