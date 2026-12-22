"""Event-loop-scoped pooled HTTP clients for market data providers.

Maintains keep-alive connection pools per running asyncio event loop so
repeated provider calls reuse TCP/TLS connections instead of paying a fresh
handshake on every ticker or headline request.

Design invariants:
- Clients are tracked per event loop via ``WeakKeyDictionary``, so short-lived
  test loops never collide or raise ``Event loop is closed``.
- If a test monkeypatches ``httpx.AsyncClient`` (or its ``get`` / ``request``
  methods), pooling falls back transparently so patched doubles receive the
  exact constructor and request kwargs they expect.
- Timeout and default headers are configured on the pooled client instance
  itself (keyed by profile signature) rather than injected into per-call
  ``.get(...)`` kwargs, preserving exact call signatures.
"""

from __future__ import annotations

import asyncio
import logging
import weakref
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Callable

import httpx

logger = logging.getLogger(__name__)

_REAL_ASYNC_CLIENT: type[httpx.AsyncClient] = httpx.AsyncClient
_REAL_ASYNC_CLIENT_GET = httpx.AsyncClient.get
_REAL_ASYNC_CLIENT_REQUEST = httpx.AsyncClient.request

_DEFAULT_LIMITS = httpx.Limits(
    max_connections=64,
    max_keepalive_connections=32,
    keepalive_expiry=45.0,
)

try:
    import h2 as _h2_pkg  # type: ignore[import-not-found]  # noqa: F401

    _HTTP2_AVAILABLE = True
except Exception:  # noqa: BLE001
    _HTTP2_AVAILABLE = False

# Map each active event loop -> {profile_key: httpx.AsyncClient}
_LOOP_POOLS: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, dict[tuple[Any, ...], httpx.AsyncClient]
] = weakref.WeakKeyDictionary()


def _hook_signature(hook: Callable[[httpx.Request], Any] | None) -> str:
    if hook is None:
        return ""
    mod = getattr(hook, "__module__", "")
    qual = getattr(hook, "__qualname__", getattr(hook, "__name__", ""))
    return f"{mod}:{qual}" if (mod or qual) else str(id(hook))


def _timeout_signature(timeout: float | httpx.Timeout) -> tuple[Any, ...]:
    if isinstance(timeout, httpx.Timeout):
        return (timeout.connect, timeout.read, timeout.write, timeout.pool)
    return (float(timeout),)


def _headers_signature(headers: dict[str, str] | None) -> tuple[tuple[str, str], ...]:
    if not headers:
        return ()
    return tuple(sorted((str(k), str(v)) for k, v in headers.items()))


async def _get_or_create_pooled_client(
    *,
    profile: str,
    timeout: float | httpx.Timeout,
    headers: dict[str, str] | None,
    follow_redirects: bool,
    price_request_hook: Callable[[httpx.Request], Any] | None,
) -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    pool = _LOOP_POOLS.get(loop)
    if pool is None:
        pool = {}
        _LOOP_POOLS[loop] = pool

    key = (
        profile,
        _timeout_signature(timeout),
        _headers_signature(headers),
        bool(follow_redirects),
        _hook_signature(price_request_hook),
    )
    client = pool.get(key)
    if client is not None and not client.is_closed:
        return client

    kwargs: dict[str, Any] = {
        "timeout": timeout,
        "limits": _DEFAULT_LIMITS,
        "follow_redirects": follow_redirects,
    }
    if _HTTP2_AVAILABLE:
        kwargs["http2"] = True
    if headers is not None:
        kwargs["headers"] = dict(headers)
    if price_request_hook is not None:
        kwargs["event_hooks"] = {"request": [price_request_hook]}

    client = _REAL_ASYNC_CLIENT(**kwargs)
    pool[key] = client
    return client


@asynccontextmanager
async def market_http_client(
    *,
    profile: str = "default",
    timeout: float | httpx.Timeout = 10.0,
    headers: dict[str, str] | None = None,
    follow_redirects: bool = False,
    event_hooks: dict[str, list[Any]] | None = None,
    price_request_hook: Callable[[httpx.Request], Any] | None = None,
    client_cls: Any = None,
) -> AsyncIterator[httpx.AsyncClient]:
    """Yield a pooled ``httpx.AsyncClient`` (or patched double in tests)."""
    resolved_cls = client_cls if client_cls is not None else httpx.AsyncClient
    methods_patched = (
        getattr(resolved_cls, "get", None) is not _REAL_ASYNC_CLIENT_GET
        or getattr(resolved_cls, "request", None) is not _REAL_ASYNC_CLIENT_REQUEST
    )
    if resolved_cls is not _REAL_ASYNC_CLIENT or methods_patched or event_hooks is not None:
        kwargs: dict[str, Any] = {"timeout": timeout}
        if headers is not None:
            kwargs["headers"] = headers
        if follow_redirects:
            kwargs["follow_redirects"] = True
        if event_hooks is not None:
            kwargs["event_hooks"] = event_hooks
        elif price_request_hook is not None:
            kwargs["event_hooks"] = {"request": [price_request_hook]}
        async with resolved_cls(**kwargs) as temp_client:
            yield temp_client
        return

    client = await _get_or_create_pooled_client(
        profile=profile,
        timeout=timeout,
        headers=headers,
        follow_redirects=follow_redirects,
        price_request_hook=price_request_hook,
    )
    yield client


async def close_pooled_http_clients() -> None:
    """Close all pooled clients registered for the current event loop."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    pool = _LOOP_POOLS.pop(loop, None)
    if not pool:
        return
    for client in list(pool.values()):
        if not client.is_closed:
            try:
                await client.aclose()
            except Exception as exc:
                logger.debug("Failed closing pooled market HTTP client: %s", exc)
