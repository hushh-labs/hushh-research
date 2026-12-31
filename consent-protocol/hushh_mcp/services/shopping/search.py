"""Look up public product terms at one selected retailer. No owner data or URLs accepted."""

import asyncio
import json
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from urllib.parse import urlencode

import httpx

from .quote_cache import quote_cache

MAX_RETAILER_BYTES = 1_000_000
MAX_PRODUCT_PAGES = 3
MAX_SUGGESTIONS = 12
MAX_VARIANTS = 256

STORES = {
    "audio": "apos.audio",
    "keyboards": "www.keychron.com",
    "monitors": "www.mobilepixels.us",
    "coffee": "www.hario-usa.com",
    "kitchen": "fellowproducts.com",
    "shoes": "www.allbirds.com",
}


async def _json(client: httpx.AsyncClient, url: str) -> dict:
    target = httpx.URL(url).copy_merge_params({"currency": "USD"})
    async with client.stream("GET", target, headers={"Accept-Encoding": "identity"}) as response:
        response.raise_for_status()
        if response.headers.get("Content-Encoding", "identity").strip().lower() != "identity":
            raise ValueError("Retailer response must use identity encoding")
        body = bytearray()
        async for chunk in response.aiter_raw():
            if len(body) + len(chunk) > MAX_RETAILER_BYTES:
                raise ValueError("Retailer document exceeds lookup budget")
            body.extend(chunk)
    result = json.loads(body)
    if not isinstance(result, dict):
        raise ValueError("Unexpected retailer document")
    return result


def catalog_options() -> list[dict[str, str]]:
    return [{"id": key, "label": host.removeprefix("www.")} for key, host in STORES.items()]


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


async def search_offers(
    product: str,
    catalog: str,
    budget_cents: int | None = None,
    *,
    owner_id: str,
    can_dispatch: Callable[[], Awaitable[bool]],
) -> dict:
    host = STORES.get(catalog)
    product = " ".join(product.split())
    if (
        not owner_id
        or not host
        or not 2 <= len(product) <= 100
        or not re.fullmatch(r"[\w '\-./+×]+", product)
        or (
            budget_cents is not None
            and (type(budget_cents) is not int or not 0 < budget_cents <= 100_000_000)
        )
    ):
        return {"status": "invalid_request"}
    result: dict = await quote_cache.read(
        owner_id,
        f"{catalog}/{product.casefold()}",
        lambda: _catalog_quotes(product, host, can_dispatch),
    )
    if result.get("status") == "found" and budget_cents is not None:
        result["offers"] = [row for row in result["offers"] if row["cents"] <= budget_cents]
        if not result["offers"]:
            result["status"] = "unavailable" if result["partial"] else "no_match"
    return result


async def _catalog_quotes(
    product: str, host: str, can_dispatch: Callable[[], Awaitable[bool]]
) -> dict:
    root = f"https://{host}"
    lookup = (
        root
        + "/search/suggest.json?"
        + urlencode(
            {
                "q": product,
                "resources[type]": "product",
                "resources[limit]": MAX_PRODUCT_PAGES,
            }
        )
    )
    async with httpx.AsyncClient(timeout=5, follow_redirects=False) as client:
        try:
            async with asyncio.timeout(12):
                if not await can_dispatch():
                    return {"status": "unavailable"}
                currency: dict | BaseException
                result: dict | BaseException
                currency, result = await asyncio.gather(
                    _json(client, root + "/cart.js"), _json(client, lookup), return_exceptions=True
                )
                if (
                    not isinstance(currency, dict)
                    or currency.get("currency") != "USD"
                    or not isinstance(result, dict)
                ):
                    return {"status": "unavailable"}
                hits = result["resources"]["results"]["products"]
                if not isinstance(hits, list):
                    return {"status": "unavailable"}
                handles = list(
                    dict.fromkeys(
                        h["handle"]
                        for h in hits[:MAX_SUGGESTIONS]
                        if isinstance(h, dict)
                        and isinstance(h.get("handle"), str)
                        and re.fullmatch(r"[a-z0-9-]{1,160}", h["handle"])
                        and _relevant_listing(
                            product, str(h.get("title") or ""), str(h.get("type") or "")
                        )
                    )
                )[:MAX_PRODUCT_PAGES]
                if handles and not await can_dispatch():
                    return {"status": "unavailable"}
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
            or len(page["variants"]) > MAX_VARIANTS
        ):
            failed += 1
            continue
        if not _relevant_listing(product, page["title"], str(page.get("type") or "")):
            continue
        # A variant has exactly one id and one price. Ambiguous or malformed documents
        # cannot become a quote, even if one of their duplicate rows looks cheaper.
        raw_variants = page["variants"]
        variant_ids = [v.get("id") for v in raw_variants if isinstance(v, dict)]
        if (
            len(variant_ids) != len(raw_variants)
            or any(type(key) is not int or key <= 0 for key in variant_ids)
            or len(set(variant_ids)) != len(variant_ids)
            or any(
                v.get("available") is True
                and (type(v.get("price")) is not int or not 0 < v["price"] <= 100_000_000)
                for v in raw_variants
            )
        ):
            failed += 1
            continue
        variants = [v for v in raw_variants if v.get("available") is True]
        if not variants:
            continue
        variant = min(variants, key=lambda v: v["price"])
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
    }
