"""Bounded, relay-only Cloudflare TURN credential minting."""

from __future__ import annotations

import asyncio
import json
import re
import threading
import time
from dataclasses import dataclass, field

import httpx
from opentelemetry.instrumentation.utils import suppress_instrumentation

from hushh_mcp.services.direct_call_policy import CallError
from mcp_modules.log_redaction import install_sensitive_log_filter

_URLS = frozenset(
    {
        "turn:turn.cloudflare.com:3478?transport=udp",
        "turn:turn.cloudflare.com:3478?transport=tcp",
        "turns:turn.cloudflare.com:443?transport=tcp",
        "turns:turn.cloudflare.com:5349?transport=tcp",
        "turn:turn.cloudflare.com:443?transport=udp",
        "turn:turn.cloudflare.com:80?transport=tcp",
    }
)
_REQUIRED = frozenset(
    {
        "turn:turn.cloudflare.com:3478?transport=udp",
        "turns:turn.cloudflare.com:443?transport=tcp",
    }
)
_REQUEST_BUDGET = 10
_MAX_RESPONSE = 16384
_loop = None
_loop_thread = None
_loop_lock = threading.Lock()


def _unavailable() -> CallError:
    return CallError("CALL_RELAY_UNAVAILABLE", "Calling relay is unavailable.", 503)


def _relay_loop():
    """Reuse a daemon loop so resolver shutdown cannot block the request thread."""
    global _loop, _loop_thread
    with _loop_lock:
        if _loop is None or _loop_thread is None or not _loop_thread.is_alive():
            _loop = asyncio.new_event_loop()
            _loop_thread = threading.Thread(target=_loop.run_forever, daemon=True)
            _loop_thread.start()
        return _loop


async def _mint(key_id: str, token: str, ttl: int) -> bytes:
    """Cancel the entire request, including slow headers and bodies, at the deadline."""
    url = f"https://rtc.live.cloudflare.com/v1/turn/keys/{key_id}/credentials/generate-ice-servers"
    chunks = bytearray()
    with suppress_instrumentation():
        async with asyncio.timeout(_REQUEST_BUDGET):
            async with httpx.AsyncClient(timeout=5, follow_redirects=False) as client:
                async with client.stream(
                    "POST",
                    url,
                    headers={
                        "Authorization": f"Bearer {token}",
                        "User-Agent": "hussh-consent-protocol/1.0",
                        "Accept-Encoding": "identity",
                    },
                    json={"ttl": ttl},
                ) as response:
                    if (
                        response.status_code != 201
                        or response.headers.get("content-encoding", "identity") != "identity"
                    ):
                        raise _unavailable()
                    async for chunk in response.aiter_raw():
                        chunks.extend(chunk)
                        if len(chunks) > _MAX_RESPONSE:
                            raise _unavailable()
    return bytes(chunks)


@dataclass(frozen=True)
class CloudflareRelay:
    key_id: str = field(repr=False)
    token: str = field(repr=False)

    def __post_init__(self):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", self.key_id) or not re.fullmatch(
            r"[A-Za-z0-9_.~-]{1,512}", self.token
        ):
            raise _unavailable()

    def credentials(self, *, call_id: str, device_id: str, now: int, expires_at: int) -> dict:
        # Reserve the entire provider request budget: the provider's TTL starts
        # at mint time, which is later than our local request start.
        ttl = min(3600, expires_at - now - _REQUEST_BUDGET - 1)
        if ttl <= 0:
            raise CallError("CALL_EXPIRED", "This call has expired.")
        started = time.monotonic()
        install_sensitive_log_filter()
        future = None
        try:
            future = asyncio.run_coroutine_threadsafe(
                _mint(self.key_id, self.token, ttl), _relay_loop()
            )
            chunks = future.result(timeout=_REQUEST_BUDGET)
            if time.monotonic() - started > _REQUEST_BUDGET:
                raise _unavailable()
            body = json.loads(chunks)
            servers = body["iceServers"]
            if not isinstance(servers, list) or len(servers) > 8:
                raise ValueError("invalid response")
            result = []
            found = set()
            for server in servers:
                urls = server["urls"]
                urls = [urls] if isinstance(urls, str) else urls
                if not isinstance(urls, list) or not urls or len(urls) > 8:
                    raise ValueError("invalid urls")
                # Cloudflare includes a separate STUN entry; it is never sent to clients.
                if all(
                    url in {"stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"}
                    for url in urls
                ):
                    continue
                if any(not isinstance(url, str) or url not in _URLS for url in urls):
                    raise ValueError("unexpected relay")
                username, credential = server["username"], server["credential"]
                if not all(
                    isinstance(v, str) and 0 < len(v) <= 1024 for v in (username, credential)
                ):
                    raise ValueError("invalid credential")
                found.update(urls)
                result.append({"urls": urls, "username": username, "credential": credential})
            if not _REQUIRED.issubset(found):
                raise ValueError("missing relay")
            return {"iceTransportPolicy": "relay", "expiresAt": now + ttl, "iceServers": result}
        except (TimeoutError, httpx.HTTPError, httpx.StreamError, ValueError, TypeError, KeyError):
            if future is not None:
                future.cancel()
            raise _unavailable() from None
