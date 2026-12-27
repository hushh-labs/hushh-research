"""HTTPX test doubles scoped to the module that makes the request."""

from functools import partial

import httpx


class ScopedHttpx:
    """Keep the global AsyncClient class intact for SDKs imported during a test."""

    def __init__(self, transport: httpx.MockTransport) -> None:
        self.AsyncClient = partial(httpx.AsyncClient, transport=transport)

    def __getattr__(self, name: str) -> object:
        return getattr(httpx, name)
