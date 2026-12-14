"""Bounded, relay-only Cloudflare TURN credential minting."""

from __future__ import annotations

import json
import re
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


def _unavailable() -> CallError:
    return CallError("CALL_RELAY_UNAVAILABLE", "Calling relay is unavailable.", 503)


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
        url = f"https://rtc.live.cloudflare.com/v1/turn/keys/{self.key_id}/credentials/generate-ice-servers"
        try:
            with (
                suppress_instrumentation(),
                httpx.Client(timeout=5, follow_redirects=False) as client,
            ):
                with client.stream(
                    "POST",
                    url,
                    headers={
                        "Authorization": f"Bearer {self.token}",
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
                    chunks = bytearray()
                    for chunk in response.iter_raw(chunk_size=1024):
                        chunks.extend(chunk)
                        if (
                            len(chunks) > _MAX_RESPONSE
                            or time.monotonic() - started > _REQUEST_BUDGET
                        ):
                            raise _unavailable()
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
        except (httpx.HTTPError, httpx.StreamError, ValueError, TypeError, KeyError):
            raise _unavailable() from None
