"""The pictures of an email, fetched for the owner by their own private agent.

A sender who hosts a picture sees who asks for it. Here that is the agent, not the owner's device: no
address, cookie, referrer or device detail of the owner goes with it. The sender can still learn that
a picture was fetched, because its address can be unique to one email.

The addresses come from an untrusted email, so only the public internet can be reached, each redirect
is checked again, and only real pictures come back. No picture or full address is kept or logged. A
hosted agent goes out through its egress proxy, whose audit records the site's name.
"""

from __future__ import annotations

import asyncio
import base64

import httpx
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from typing_extensions import Annotated

from hushh_mcp.services.mcp_public_http import PublicMcpTransport

_MAX_IMAGE_BYTES = 3 * 1024 * 1024
# All pictures of one request together, so the answer stays small enough for a phone.
_MAX_TOTAL_BYTES = 8 * 1024 * 1024
_MAX_REDIRECTS = 3
# How long one picture may take, and how many are fetched at once.
_SECONDS = 12.0
_TOGETHER = 4
_HEADERS = {"Accept": "image/png,image/jpeg,image/gif,image/webp", "User-Agent": "Mozilla/5.0"}


class EmailImages(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    urls: list[Annotated[str, StringConstraints(pattern=r"^https://", max_length=4000)]] = Field(
        min_length=1, max_length=8
    )


def _kind(body: bytes) -> str | None:
    """What the bytes are, whatever the server says. An SVG can hold more than a picture."""
    if body.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if body.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if body.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if body[:4] == b"RIFF" and body[8:12] == b"WEBP":
        return "webp"
    return None


async def _fetch(transport: httpx.AsyncBaseTransport, address: str) -> bytes:
    url = httpx.URL(address)
    for _ in range(_MAX_REDIRECTS + 1):
        # The transport itself, not a client: a client keeps cookies and logs each address.
        response = await transport.handle_async_request(
            httpx.Request(
                "GET",
                url.copy_with(fragment=None),
                headers=_HEADERS,
                extensions={"timeout": httpx.Timeout(_SECONDS).as_dict()},
            )
        )
        try:
            if response.status_code == 200:
                return b"".join([chunk async for chunk in response.aiter_raw()])
            if response.status_code not in {301, 302, 303, 307, 308}:
                break
            url = url.join(response.headers["location"])
            if url.scheme == "http":
                url = url.copy_with(scheme="https", port=None)
        finally:
            await response.aclose()
    raise ValueError("No picture")


async def email_images(
    urls: list[str], transport: httpx.AsyncBaseTransport | None = None
) -> dict[str, str]:
    """Each picture that could be fetched, by its address, as a data address the app can show."""
    transport = transport or PublicMcpTransport(
        max_response_bytes=_MAX_IMAGE_BYTES, allow_query=True
    )

    async def one(url: str) -> str | None:
        nonlocal left
        try:
            # Waiting for its turn does not count against a picture.
            async with turn, asyncio.timeout(_SECONDS):
                body = await _fetch(transport, url)
        except Exception:
            return None  # One picture that is gone or refused never hides the others.
        kind = _kind(body)
        if kind is None or len(body) > left:
            return None
        left -= len(body)
        return f"data:image/{kind};base64,{base64.b64encode(body).decode()}"

    left = _MAX_TOTAL_BYTES
    turn = asyncio.Semaphore(_TOGETHER)
    wanted = list(dict.fromkeys(urls))
    try:
        found = await asyncio.gather(*(one(url) for url in wanted))
    finally:
        await transport.aclose()
    return {url: image for url, image in zip(wanted, found, strict=True) if image}
