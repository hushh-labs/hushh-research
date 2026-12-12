"""Task-scoped HTTPS broker for normal owner-authorized Browser operation.

Every redirect and subresource is a new authorized request. Playwright routing
alone is not containment; this broker uses the existing numeric-IP-pinned socket
backend. One and Browser share the owner compromise boundary. These application
checks cannot contain a compromised process in that container.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from typing import Protocol
from urllib.parse import urlsplit

import httpcore

from hushh_mcp.services.mcp_public_http import PublicNetworkBackend

from .contracts import (
    BrowserBinding,
    BrowserExecutionScope,
    BrowserNetworkPermit,
    BrowserRefused,
    BrowserRequest,
    BrowserResponse,
)
from .downloads import (
    MAX_BROWSER_DOWNLOAD_BYTES,
    BrowserDownloads,
    is_download_response_headers,
)
from .origin import public_origin as public_origin

logger = logging.getLogger(__name__)

_MAX_OPEN_WEB_ORIGINS = 256
_KEEPALIVE_EXPIRY_SECONDS = 4.0


def _resolve_sentinel_proxy_url() -> str | None:
    explicit = (os.getenv("HUSSH_SENTINEL_PROXY_URL") or "").strip()
    if not explicit and (
        (os.getenv("ACE_SANDBOX_ID") or "").strip()
        or (os.getenv("GOOGLE_ACE_SANDBOX_ID") or "").strip()
        or (os.getenv("POD_HOST_KIND") or "").strip() == "gcp_ace"
    ):
        explicit = (
            os.getenv("HTTPS_PROXY")
            or os.getenv("https_proxy")
            or os.getenv("HTTP_PROXY")
            or os.getenv("http_proxy")
            or ""
        ).strip()
    if not explicit:
        return None
    parsed = urlsplit(explicit)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise BrowserRefused("BROWSER_NETWORK_UNAVAILABLE")
    return explicit


class BrowserNetworkAuthorityPort(Protocol):
    async def check_binding(self, binding: BrowserBinding) -> None: ...

    async def check_no_pending_dispatch(self, binding: BrowserBinding) -> None:
        """Read this task's network dispatch receipts in the existing ledger."""
        ...

    async def authorize_request(
        self, binding: BrowserBinding, request: BrowserRequest, commitment: str
    ) -> BrowserNetworkPermit: ...

    async def authorize_credential_request(
        self, binding: BrowserBinding, request: BrowserRequest, commitment: str, credential
    ) -> BrowserNetworkPermit: ...

    async def journal_dispatch(
        self, binding: BrowserBinding, request: BrowserRequest, commitment: str
    ) -> None:
        """Atomically refuse unresolved prior effects and record exact intent."""
        ...

    async def settle_dispatch(
        self, binding: BrowserBinding, request: BrowserRequest, commitment: str, *, uncertain: bool
    ) -> None: ...


class BrowserNetworkBroker:
    def __init__(
        self,
        *,
        binding: BrowserBinding,
        allowed_origins: frozenset[str],
        authority: BrowserNetworkAuthorityPort,
        open_public_web: bool = False,
        proxy_url: str | None = None,
    ) -> None:
        self._open_public_web = bool(open_public_web)
        if self._open_public_web:
            if len(allowed_origins) > _MAX_OPEN_WEB_ORIGINS:
                raise BrowserRefused("BROWSER_DESTINATION_REFUSED")
        elif not allowed_origins or len(allowed_origins) > 20:
            raise BrowserRefused("BROWSER_DESTINATION_REFUSED")
        if any(public_origin(origin) != origin for origin in allowed_origins):
            raise BrowserRefused("BROWSER_DESTINATION_REFUSED")
        self._binding = binding
        self._origins = set(allowed_origins)
        self._authority = authority
        resolved_proxy = _resolve_sentinel_proxy_url() if proxy_url is None else proxy_url.strip()
        if resolved_proxy:
            proxy_headers: list[tuple[str, str]] = []
            lease_id = (os.getenv("HUSSH_LEASE_ID") or "").strip()
            owner_id = (os.getenv("HUSSH_OWNER_ID") or binding.owner_id or "").strip()
            if lease_id:
                proxy_headers.append(("X-Hussh-Lease-Id", lease_id))
            if owner_id:
                proxy_headers.append(("X-Hussh-Owner-Id", owner_id))
            self._pool: httpcore.AsyncConnectionPool | httpcore.AsyncHTTPProxy = (
                httpcore.AsyncHTTPProxy(
                    proxy_url=resolved_proxy,
                    proxy_headers=proxy_headers or None,
                    ssl_context=httpcore.default_ssl_context(),
                    max_connections=24,
                    max_keepalive_connections=12,
                    keepalive_expiry=_KEEPALIVE_EXPIRY_SECONDS,
                    retries=2,
                )
            )
        else:
            self._pool = httpcore.AsyncConnectionPool(
                ssl_context=httpcore.default_ssl_context(),
                network_backend=PublicNetworkBackend(),
                max_connections=24,
                max_keepalive_connections=12,
                keepalive_expiry=_KEEPALIVE_EXPIRY_SECONDS,
                retries=0,
            )
        self._closed = False
        self._uncertain = False
        self._pending_effects = 0
        self._pending_reviews = 0
        self._inflight: set[asyncio.Task] = set()
        self._scope_check: Callable[[BrowserExecutionScope], None] | None = None
        self.downloads = BrowserDownloads()
        self._credential_check: Callable[[], Awaitable[None]] | None = None
        self._credential_authority = None

    def bind_credential_authority(self, value) -> None:
        previous = self._credential_authority
        self._credential_authority = value
        if value is not None:
            self._credential_check = value.check
        elif previous is not None:
            self._credential_check = None

    def bind_credential_check(self, check: Callable[[], Awaitable[None]] | None) -> None:
        self._credential_check = check

    def bind_scope_validator(self, check: Callable[[BrowserExecutionScope], None]) -> None:
        if self._scope_check is not None:
            raise BrowserRefused("BROWSER_ACTION_SCOPE_REFUSED")
        self._scope_check = check

    async def check_observation(self) -> None:
        """Trusted host check; a worker screenshot is not a dispatch receipt."""
        if self._closed:
            raise BrowserRefused("BROWSER_STOPPED")
        if self._uncertain or self._pending_effects:
            raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN")
        if self._pending_reviews:
            raise BrowserRefused("BROWSER_OWNER_APPROVAL_REQUIRED")
        await self._authority.check_binding(self._binding)
        await self._authority.check_no_pending_dispatch(self._binding)
        if self._closed or self._uncertain or self._pending_effects:
            raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN")

    def _validate(self, request: BrowserRequest) -> None:
        if self._closed:
            raise BrowserRefused("BROWSER_STOPPED")
        if self._uncertain:
            raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN")
        if request.scope is not None:
            if self._scope_check is None:
                raise BrowserRefused("BROWSER_ACTION_SCOPE_REFUSED")
            self._scope_check(request.scope)
        origin = public_origin(request.url)
        if origin not in self._origins:
            if not self._open_public_web or len(self._origins) >= _MAX_OPEN_WEB_ORIGINS:
                raise BrowserRefused("BROWSER_DESTINATION_REFUSED")
            self._origins.add(origin)
        if request.method not in {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"}:
            raise BrowserRefused("BROWSER_METHOD_REFUSED")
        if len(request.body) > 65536 or len(request.headers) > 64:
            raise BrowserRefused("BROWSER_REQUEST_TOO_LARGE")
        size = 0
        seen = set()
        for name, value in request.headers:
            if (
                not name
                or any(
                    c not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-"
                    for c in name
                )
                or any(ord(c) < 32 or ord(c) == 127 for c in value)
                or name.lower()
                in {
                    "host",
                    "connection",
                    "upgrade",
                    "proxy-authorization",
                    "proxy-connection",
                    "transfer-encoding",
                    "content-length",
                    "accept-encoding",
                }
                or name.lower() in seen
            ):
                raise BrowserRefused("BROWSER_HEADERS_REFUSED")
            seen.add(name.lower())
            size += len(name) + len(value)
        if size > 16384:
            raise BrowserRefused("BROWSER_REQUEST_TOO_LARGE")

    @staticmethod
    async def _read_response(response: httpcore.Response) -> BrowserResponse:
        # Bounded streaming decompression (4 MiB hard ceiling on BOTH compressed
        # and decompressed bytes) so modern gzip/deflate/brotli sites work while
        # decompression bombs always fail closed with BROWSER_RESPONSE_TOO_LARGE.
        import zlib

        headers = tuple(
            (name.decode("ascii"), value.decode("latin1")) for name, value in response.headers
        )
        max_bytes = (
            MAX_BROWSER_DOWNLOAD_BYTES if is_download_response_headers(headers) else 4 * 1024 * 1024
        )
        encodings = [
            tok.strip().lower()
            for name, value in headers
            if name.lower() == "content-encoding"
            for tok in value.split(",")
            if tok.strip() and tok.strip().lower() != "identity"
        ]
        if len(encodings) > 1 or any(enc not in {"gzip", "deflate", "br"} for enc in encodings):
            raise BrowserRefused("BROWSER_RESPONSE_ENCODING_REFUSED")

        encoding = encodings[0] if encodings else None
        parts: list[bytes] = []
        raw_size = 0
        decoded_size = 0
        zlib_obj = None
        br_obj = None
        if encoding == "gzip":
            zlib_obj = zlib.decompressobj(16 + zlib.MAX_WBITS)
        elif encoding == "deflate":
            zlib_obj = zlib.decompressobj(zlib.MAX_WBITS)
        elif encoding == "br":
            try:
                import brotli  # type: ignore[import-not-found]

                br_obj = brotli.Decompressor()
            except Exception:
                raise BrowserRefused("BROWSER_RESPONSE_ENCODING_REFUSED") from None

        async for chunk in response.aiter_stream():
            raw_size += len(chunk)
            if raw_size > max_bytes:
                raise BrowserRefused("BROWSER_RESPONSE_TOO_LARGE")
            if zlib_obj is not None:
                try:
                    out = zlib_obj.decompress(chunk, max_bytes - decoded_size + 1)
                except zlib.error:
                    raise BrowserRefused("BROWSER_RESPONSE_ENCODING_REFUSED") from None
                decoded_size += len(out)
                if decoded_size > max_bytes or zlib_obj.unconsumed_tail:
                    raise BrowserRefused("BROWSER_RESPONSE_TOO_LARGE")
                parts.append(out)
            elif br_obj is not None:
                try:
                    out = br_obj.process(chunk, max_bytes - decoded_size + 1)
                except Exception:
                    raise BrowserRefused("BROWSER_RESPONSE_ENCODING_REFUSED") from None
                decoded_size += len(out)
                if decoded_size > max_bytes:
                    raise BrowserRefused("BROWSER_RESPONSE_TOO_LARGE")
                parts.append(out)
            else:
                decoded_size = raw_size
                parts.append(chunk)

        if zlib_obj is not None:
            try:
                tail = zlib_obj.flush(max_bytes - decoded_size + 1)
            except zlib.error:
                raise BrowserRefused("BROWSER_RESPONSE_ENCODING_REFUSED") from None
            if decoded_size + len(tail) > max_bytes:
                raise BrowserRefused("BROWSER_RESPONSE_TOO_LARGE")
            if tail:
                parts.append(tail)

        body = b"".join(parts)
        if encoding is not None:
            headers = tuple(
                (name, value)
                for name, value in headers
                if name.lower() not in {"content-encoding", "content-length"}
            )
        return BrowserResponse(status=response.status, headers=headers, body=body)

    async def fetch(self, request: BrowserRequest, *, credential_proof=None) -> BrowserResponse:
        self._validate(request)
        current = asyncio.current_task()
        if current is None:
            raise BrowserRefused("BROWSER_EXECUTION_CONTEXT_REQUIRED")
        self._inflight.add(current)
        commitment = request.commitment()
        try:
            budget = request.scope.remaining() if request.scope else 15
            async with asyncio.timeout(budget):
                await self._authority.check_binding(self._binding)
                await self._authority.check_no_pending_dispatch(self._binding)
                self._pending_reviews += 1
                try:
                    credential = self._credential_authority
                    if credential_proof is not None:
                        if credential is None or not await credential.authorize(
                            request, credential_proof
                        ):
                            raise BrowserRefused("BROWSER_CREDENTIAL_REQUEST_REFUSED")
                        permit = await self._authority.authorize_credential_request(
                            self._binding, request, commitment, credential
                        )
                    else:
                        permit = await self._authority.authorize_request(
                            self._binding, request, commitment
                        )
                finally:
                    self._pending_reviews -= 1
                if not isinstance(permit, BrowserNetworkPermit):
                    raise BrowserRefused("BROWSER_APPROVAL_REQUIRED")
                # Human review uses the original action budget. HTTP allows up to
                # 60s so up-to-50 MB document downloads complete without premature cutoff.
                async with asyncio.timeout(60):
                    response = await self._dispatch(request, commitment, permit)
                    if credential_proof is not None and credential is not None:
                        credential.response(request, credential_proof, response)
                    return response
        except BaseException as exc:
            if isinstance(exc, (BrowserRefused, asyncio.CancelledError)):
                raise
            raise BrowserRefused("BROWSER_NETWORK_UNAVAILABLE") from None
        finally:
            self._inflight.discard(current)

    async def _dispatch(self, request, commitment, permit) -> BrowserResponse:
        dispatched = False
        try:
            self._validate(request)
            await self._authority.check_binding(self._binding)
            await self._authority.check_no_pending_dispatch(self._binding)
            if permit.effect_receipt_required:
                await self._authority.journal_dispatch(self._binding, request, commitment)
                dispatched = True
                self._pending_effects += 1
            await self._authority.check_binding(self._binding)
            post_auth_static_subresource = (
                not dispatched
                and request.method in {"GET", "HEAD"}
                and self._credential_authority is not None
                and bool(getattr(self._credential_authority, "completed", False))
            )
            if self._credential_check is not None and not post_auth_static_subresource:
                await self._credential_check()
            # Takeover/Stop can win any awaited review or ledger operation.
            # Check live authority after the last await, immediately before IO.
            self._validate(request)

            def _build_raw_request() -> httpcore.Request:
                return httpcore.Request(
                    method=request.method,
                    url=request.url,
                    # Raw httpcore requests do not add HTTP/1.1 framing.
                    # Derive it here; worker-supplied routing/framing headers
                    # remain forbidden by _validate.
                    headers=[
                        *request.headers,
                        ("Host", httpcore.URL(request.url).host),
                        ("Content-Length", str(len(request.body))),
                        ("Accept-Encoding", "identity"),
                    ],
                    content=request.body,
                    extensions={"timeout": {"connect": 5, "read": 45, "write": 5, "pool": 5}},
                )

            try:
                response = await self._pool.handle_async_request(_build_raw_request())
            except (httpcore.RemoteProtocolError, httpcore.ReadError, httpcore.WriteError):
                # An idle server-closed keep-alive socket may fail before any response
                # bytes arrive. Retry once only for unjournaled idempotent reads; never
                # replay a journaled effect-bearing request.
                if dispatched or request.method not in {"GET", "HEAD", "OPTIONS"}:
                    raise
                self._validate(request)
                await self._authority.check_binding(self._binding)
                response = await self._pool.handle_async_request(_build_raw_request())
            try:
                result = await self._read_response(response)
                # Revocation/expiry is checked again before returning private
                # contents to a browser that might have been cancelled.
                await self._authority.check_binding(self._binding)
                if dispatched:
                    await self._authority.settle_dispatch(
                        self._binding,
                        request,
                        commitment,
                        uncertain=False,
                    )
                return self.downloads.capture(result, source_url=request.url)
            finally:
                await response.aclose()
        except BaseException as exc:
            if dispatched:
                self._uncertain = True
                logger.warning(
                    "pod_browser.network.dispatch_uncertain reason=%s code=%s method=%s",
                    type(exc).__name__,
                    exc.code if isinstance(exc, BrowserRefused) else "",
                    request.method,
                )
                try:
                    async with asyncio.timeout(5):
                        await self._authority.settle_dispatch(
                            self._binding,
                            request,
                            commitment,
                            uncertain=True,
                        )
                except Exception:
                    # Retain the pending ledger intent and local fence when
                    # acknowledgement storage is unavailable.
                    pass
                if not isinstance(exc, asyncio.CancelledError):
                    raise BrowserRefused("BROWSER_OUTCOME_UNCERTAIN") from None
            if isinstance(exc, (BrowserRefused, asyncio.CancelledError)):
                raise
            raise BrowserRefused("BROWSER_NETWORK_UNAVAILABLE") from None
        finally:
            if dispatched:
                self._pending_effects -= 1

    async def close(self) -> None:
        self._closed = True
        self.downloads.clear()
        current = asyncio.current_task()
        pending = [task for task in self._inflight if task is not current]
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        await self._pool.aclose()
