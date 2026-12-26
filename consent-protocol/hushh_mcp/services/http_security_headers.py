# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Shared OWASP HTTP security header, API-doc gating, and CORS header policy."""

from __future__ import annotations

import os
from typing import Any, TypedDict

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

API_DOC_PATHS = frozenset({"/docs", "/docs/oauth2-redirect", "/redoc", "/openapi.json"})

API_PERMISSIONS_POLICY = (
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), "
    "magnetometer=(), microphone=(), payment=(), usb=()"
)

API_CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'"

CORS_ALLOWED_HEADERS: tuple[str, ...] = (
    "Accept",
    "Accept-Language",
    "Authorization",
    "Baggage",
    "Cache-Control",
    "Content-Language",
    "Content-Type",
    "Idempotency-Key",
    "If-Match",
    "If-Modified-Since",
    "If-None-Match",
    "Last-Event-Id",
    "Mcp-Protocol-Version",
    "Mcp-Session-Id",
    "Origin",
    "Pragma",
    "Range",
    "Traceparent",
    "Tracestate",
    "X-Agent-Conversation-Id",
    "X-Agent-Model",
    "X-Api-Key",
    "X-Browser-Pod-Incarnation",
    "X-Browser-Task-Id",
    "X-Calendar-Hold",
    "X-Cipher-Mime-Type",
    "X-Cipher-Plaintext-Bytes",
    "X-Cipher-Sha256",
    "X-Cipher-Ttl-Seconds",
    "X-Client-Id",
    "X-Client-Version",
    "X-Cloud-Trace-Context",
    "X-Connection-Person-Ref",
    "X-Consent-Token",
    "X-Correlation-Id",
    "X-Export-Revision",
    "X-Feature-Flags",
    "X-Files-Library-Id",
    "X-Files-Mutation-Lease",
    "X-Hushh-Auth-Refresh-Retry",
    "X-Hushh-Client-Version",
    "X-Hushh-Consent",
    "X-Hushh-Developer-Token",
    "X-Hushh-Maintenance-Token",
    "X-Hushh-Pod-Id",
    "X-Hushh-Proxy-Authorization",
    "X-Hushh-Screen",
    "X-Hushh-Tech-Client-Ip",
    "X-Hussh-Calendar-Grant",
    "X-Hussh-Chat-Key",
    "X-Hussh-Client-Version",
    "X-Hussh-Email-Grant",
    "X-Hussh-Hub-Proof",
    "X-Hussh-Invoke-Grant",
    "X-Hussh-Local-Uid",
    "X-Hussh-Location-Grant",
    "X-Hussh-Marketplace-Grant",
    "X-Hussh-Nav-Grant",
    "X-Hussh-Pod-Key-Id",
    "X-Hussh-Pwm-Usage",
    "X-Hussh-Voice-Session",
    "X-Identity-Verification",
    "X-Mcp-Developer-Token",
    "X-Metrics-Signature",
    "X-Metrics-Timestamp",
    "X-One-Chat-Transport",
    "X-One-Gmail-Access-Token",
    "X-Pkm-Chunk-Index",
    "X-Pkm-Ingestion-Id",
    "X-Plg-Signature",
    "X-Plg-Timestamp",
    "X-Plg-Version",
    "X-Pod-Session",
    "X-Request-Id",
    "X-Request-Timestamp-Ms",
    "X-Requested-With",
    "X-Session-Token",
    "X-Trace-Id",
    "X-Voice-Turn-Id",
)

_EDGE_BASE_HEADERS: tuple[tuple[bytes, bytes], ...] = (
    (b"x-content-type-options", b"nosniff"),
    (b"x-frame-options", b"DENY"),
    (b"referrer-policy", b"strict-origin-when-cross-origin"),
    (b"permissions-policy", API_PERMISSIONS_POLICY.encode("ascii")),
)


def is_prod_deploy_env(deploy_env: str | None = None) -> bool:
    raw = str(deploy_env or os.getenv("ENVIRONMENT") or "").strip().lower()
    return raw in {"prod", "production"}


def api_docs_enabled(is_production: bool) -> bool:
    if not is_production:
        return True
    return str(os.getenv("ENABLE_PROD_API_DOCS", "")).strip().lower() in {"1", "true", "yes", "on"}


class FastApiDocUrls(TypedDict):
    docs_url: str | None
    redoc_url: str | None
    openapi_url: str | None


def fastapi_doc_urls(docs_enabled: bool) -> FastApiDocUrls:
    return {
        "docs_url": "/docs" if docs_enabled else None,
        "redoc_url": "/redoc" if docs_enabled else None,
        "openapi_url": "/openapi.json" if docs_enabled else None,
    }


async def handle_api_security_headers(
    request: Request,
    call_next: Any,
    *,
    is_production: bool,
) -> Any:
    docs_enabled = api_docs_enabled(is_production)
    if request.url.path in API_DOC_PATHS and not docs_enabled:
        response: Any = JSONResponse(status_code=404, content={"detail": "Not found"})
    else:
        response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", API_PERMISSIONS_POLICY)
    response.headers.setdefault("Cache-Control", "no-store")
    if request.url.path not in API_DOC_PATHS or not docs_enabled:
        response.headers.setdefault("Content-Security-Policy", API_CONTENT_SECURITY_POLICY)
    forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    if is_production or request.url.scheme == "https" or forwarded_proto == "https":
        response.headers.setdefault(
            "Strict-Transport-Security", "max-age=31536000; includeSubDomains"
        )
    return response


class EdgeSecurityHeadersMiddleware:
    """Pure ASGI header middleware so streamed pod responses are never buffered."""

    def __init__(self, asgi_app: Any, *, is_production: bool, docs_enabled: bool) -> None:
        self.asgi_app = asgi_app
        self.is_production = is_production
        self.docs_enabled = docs_enabled

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.asgi_app(scope, receive, send)
            return

        path = str(scope.get("path") or "")
        scheme = str(scope.get("scheme") or "").lower()
        forwarded_proto = ""
        for key, value in scope.get("headers") or ():
            if key.lower() == b"x-forwarded-proto":
                forwarded_proto = value.decode("latin-1").split(",")[0].strip().lower()
                break
        attach_hsts = self.is_production or scheme == "https" or forwarded_proto == "https"
        attach_csp = path not in API_DOC_PATHS or not self.docs_enabled

        async def send_with_headers(message: dict[str, Any]) -> None:
            if message.get("type") == "http.response.start":
                existing_headers = list(message.get("headers") or ())
                existing_names = {k.lower() for k, _ in existing_headers}
                for name, val in _EDGE_BASE_HEADERS:
                    if name not in existing_names:
                        existing_headers.append((name, val))
                        existing_names.add(name)
                if attach_csp and b"content-security-policy" not in existing_names:
                    existing_headers.append(
                        (b"content-security-policy", API_CONTENT_SECURITY_POLICY.encode("ascii"))
                    )
                if attach_hsts and b"strict-transport-security" not in existing_names:
                    existing_headers.append(
                        (b"strict-transport-security", b"max-age=31536000; includeSubDomains")
                    )
                message = {**message, "headers": existing_headers}
            await send(message)

        await self.asgi_app(scope, receive, send_with_headers)


def create_hardened_edge_gateway(
    *,
    title: str,
    lifespan: Any,
    deploy_env: str | None = None,
) -> FastAPI:
    """Create a FastAPI edge gateway with prod API-doc gating and ASGI security headers."""
    is_prod = is_prod_deploy_env(deploy_env)
    docs_enabled = api_docs_enabled(is_prod)
    gateway = FastAPI(title=title, lifespan=lifespan, **fastapi_doc_urls(docs_enabled))
    gateway.add_middleware(
        EdgeSecurityHeadersMiddleware,
        is_production=is_prod,
        docs_enabled=docs_enabled,
    )
    return gateway
