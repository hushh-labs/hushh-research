"""Short-lived merchandise quotes, isolated to the requesting owner and this Pod process."""

import asyncio
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from copy import deepcopy
from hashlib import sha256
from time import monotonic

QUOTE_TTL_SECONDS = 60
MAX_ENTRIES = 64
MAX_IN_FLIGHT = 8


class QuoteCache:
    def __init__(self) -> None:
        self._quotes: OrderedDict[bytes, tuple[float, dict]] = OrderedDict()
        self._in_flight: dict[bytes, asyncio.Task[dict]] = {}

    async def read(self, owner_id: str, lookup: str, fetch: Callable[[], Awaitable[dict]]) -> dict:
        # Never keep an owner identifier, raw search text, budget or contact data as a cache key.
        key = sha256((owner_id + "\0" + lookup).encode()).digest()
        cached = self._quotes.get(key)
        if cached and cached[0] > monotonic():
            self._quotes.move_to_end(key)
            return deepcopy(cached[1])

        task = self._in_flight.get(key)
        if task is None:
            if len(self._in_flight) >= MAX_IN_FLIGHT:
                return {"status": "unavailable"}
            task = asyncio.create_task(self._fetch(key, fetch))
            self._in_flight[key] = task
        # Cancellation of one HTTP request must not cancel a shared lookup.
        return deepcopy(await asyncio.shield(task))

    async def _fetch(self, key: bytes, fetch: Callable[[], Awaitable[dict]]) -> dict:
        try:
            result = await fetch()
            if result.get("status") != "unavailable":
                ttl = 5 if result.get("partial") else QUOTE_TTL_SECONDS
                self._quotes[key] = (monotonic() + ttl, result)
                self._quotes.move_to_end(key)
                if len(self._quotes) > MAX_ENTRIES:
                    self._quotes.popitem(last=False)
            return result
        finally:
            self._in_flight.pop(key, None)


quote_cache = QuoteCache()
