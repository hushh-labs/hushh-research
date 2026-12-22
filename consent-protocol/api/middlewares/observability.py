"""Request observability middleware for structured logging and request correlation."""

from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from api.middlewares.auth_reliability_trace import (
    _HOSTED_RUNTIME_MARKERS as _HOSTED_RUNTIME_MARKERS,
)
from api.middlewares.auth_reliability_trace import (
    AUTH_RELIABILITY_FLAGS as AUTH_RELIABILITY_FLAGS,
)
from api.middlewares.auth_reliability_trace import (
    FEATURE_FLAGS_HEADER as FEATURE_FLAGS_HEADER,
)
from api.middlewares.auth_reliability_trace import (
    _opentelemetry_enabled,
    phone_request_trace_span,
    request_feature_scope,
    request_trace_context,
)
from api.middlewares.auth_reliability_trace import (
    capture_request_trace_events as capture_request_trace_events,
)
from api.middlewares.auth_reliability_trace import (
    get_request_trace_events as get_request_trace_events,
)
from api.middlewares.auth_reliability_trace import (
    request_feature_enabled as request_feature_enabled,
)
from api.middlewares.auth_reliability_trace import (
    request_feature_overrides as request_feature_overrides,
)
from api.middlewares.auth_reliability_trace import (
    request_trace_span as request_trace_span,
)
from hushh_mcp.services.chat_key import CHAT_KEY_HEADER
from hushh_mcp.services.pod_platform import pod_service_name

logger = logging.getLogger(__name__)

REQUEST_ID_HEADER = "x-request-id"
TRACE_ID_HEADER = "x-trace-id"
# These Google GET callbacks contain OAuth codes and/or selected Drive IDs in
# their query strings. App-level structured telemetry keeps only route
# templates, while OpenTelemetry must not create a second, URL-bearing export.
_PRIVATE_CALLBACK_TRACE_URLS = (
    r"/api/connectors/oauth/native/callback(?:[?]|$)|"
    r"/api/connectors/google_drive/picker/native/callback(?:[?]|$)"
)


@dataclass(frozen=True)
class RequestTraceMetadata:
    request_id: str
    trace_id: str
    method: str
    route_template: str
    # time.perf_counter() when this process received the request.
    received_at: float


_request_trace_ctx: ContextVar[RequestTraceMetadata | None] = ContextVar(
    "request_trace_metadata", default=None
)
_read_only_request_ctx: ContextVar[bool] = ContextVar("read_only_request", default=False)


def is_read_only_request() -> bool:
    """True only while handling an HTTP GET/HEAD request."""
    return bool(_read_only_request_ctx.get())


_SAFE_REQUEST_ID_REGEX = re.compile(r"^[a-zA-Z0-9_.:-]{8,128}$")

_EXPECTED_STATUS_BY_ROUTE: dict[tuple[str, str], set[int]] = {
    ("GET", "/api/finance/analyze/run/active"): {404},
    ("POST", "/api/finance/analyze/run/start"): {409},
    ("GET", "/api/finance/market/insights/{user_id}"): {401},
    ("GET", "/api/kai/analyze/run/active"): {404},
    ("POST", "/api/kai/analyze/run/start"): {409},
    ("GET", "/api/pkm/metadata/{user_id}"): {401, 404},
    ("GET", "/api/pkm/domain-data/{user_id}/{domain}"): {404},
    ("GET", "/api/kai/market/insights/{user_id}"): {401},
    ("POST", "/db/vault/get"): {404},
    ("POST", "/db/vault/bootstrap-state"): {404},
    ("GET", "/api/one/pod/browser/tasks/{task_id}/frame"): {409, 410},
}

_SQL_QUERY_BUDGET_BY_ROUTE: dict[tuple[str, str], int] = {
    ("GET", "/api/one/location/state"): 4,
    ("GET", "/api/consent/center/summary"): 8,
}


def _query_budget_payload(
    method: str, route_template: str, snapshot: dict[str, object]
) -> dict[str, object]:
    budget = _SQL_QUERY_BUDGET_BY_ROUTE.get((method, route_template))
    raw_count = snapshot.get("sql_count")
    count = raw_count if isinstance(raw_count, int) else 0
    return {
        **snapshot,
        "sql_budget": budget,
        "sql_budget_exceeded": budget is not None and count > budget,
    }


def _environment() -> str:
    return str(os.getenv("ENVIRONMENT", "development")).strip().lower()


def _service_name() -> str:
    return str(pod_service_name() or os.getenv("SERVICE_NAME") or "consent-protocol")


def _is_expected_status(method: str, route_template: str, status_code: int) -> bool:
    expected = _EXPECTED_STATUS_BY_ROUTE.get((method.upper(), route_template), set())
    return status_code in expected


def _status_bucket(method: str, route_template: str, status_code: int) -> str:
    if 200 <= status_code < 300:
        return "2xx"
    if 300 <= status_code < 400:
        return "3xx"
    if 400 <= status_code < 500:
        return (
            "4xx_expected"
            if _is_expected_status(method, route_template, status_code)
            else "4xx_unexpected"
        )
    return "5xx"


def _outcome_class(method: str, route_template: str, status_code: int) -> str:
    if 200 <= status_code < 400:
        return "success"
    if _is_expected_status(method, route_template, status_code):
        return "expected_error"
    if 400 <= status_code < 500:
        return "client_error"
    return "server_error"


def _route_template(request: Request) -> str:
    route = request.scope.get("route")
    if route is not None:
        path = getattr(route, "path", None)
        if isinstance(path, str) and path:
            return path
    from starlette.routing import Match

    router = getattr(request.scope.get("app"), "router", None)
    for candidate in getattr(router, "routes", ()):
        match, _ = candidate.matches(request.scope)
        path = getattr(candidate, "path", None)
        if match in {Match.FULL, Match.PARTIAL} and isinstance(path, str) and path:
            return path
    # Before routing (and for 404s), a raw URL can contain opaque protected
    # locators or credentials. It is never a telemetry route template.
    return "<unmatched>"


def _sanitize_request_id(raw: str | None) -> str | None:
    if not raw:
        return None
    value = raw.strip()
    if not value:
        return None
    if not _SAFE_REQUEST_ID_REGEX.match(value):
        return None
    return value


def _resolve_request_id(request: Request) -> str:
    incoming = _sanitize_request_id(request.headers.get(REQUEST_ID_HEADER))
    return incoming or str(uuid.uuid4())


def _resolve_trace_id(request: Request, request_id: str) -> str:
    incoming = _sanitize_request_id(request.headers.get(TRACE_ID_HEADER))
    if incoming:
        return incoming
    traceparent = str(request.headers.get("traceparent") or "").strip()
    match = re.fullmatch(r"00-([0-9a-fA-F]{32})-([0-9a-fA-F]{16})-[0-9a-fA-F]{2}", traceparent)
    if match and int(match[1], 16) and int(match[2], 16):
        return match[1].lower()
    return request_id


def get_request_trace_metadata() -> RequestTraceMetadata | None:
    return _request_trace_ctx.get(None)


def get_request_id() -> str:
    metadata = get_request_trace_metadata()
    return metadata.request_id if metadata else ""


def _extract_bearer_user_id(request: Request) -> str | None:
    """
    Decode the Bearer token once per request and return the user_id string.

    Result is cached on ``request.state.rate_limit_user_id`` so the rate-limit
    key function can read it without performing a second JWT decode.
    Returns ``None`` when no valid authenticated token is present.
    """
    authorization = request.headers.get("Authorization") or request.headers.get("authorization")
    if not (authorization and authorization.startswith("Bearer ")):
        return None
    consent_token = authorization.removeprefix("Bearer ").strip()
    if not consent_token:
        return None
    # Import here to avoid a circular import between middlewares and consent layer.
    from hushh_mcp.consent.token import validate_token

    valid, _reason, payload = validate_token(consent_token)
    if valid and payload and payload.user_id:
        return str(payload.user_id)
    firebase_uid = _unverified_jwt_subject(consent_token)
    if firebase_uid:
        return f"firebase:{firebase_uid}"
    return None


def _unverified_jwt_subject(token: str) -> str | None:
    """Best-effort ``sub`` claim from a JWT, WITHOUT signature verification.

    Used ONLY to pick a rate-limit bucket, never for authorization — the route
    itself still verifies the token properly. Without this, every Firebase-
    authenticated request through the Next.js proxy keys to the proxy's IP,
    collapsing all users into one shared bucket: one noisy client then
    rate-limits everyone (observed on /api/one/adk/relay-session).
    """
    import base64
    import json

    parts = token.split(".")
    if len(parts) != 3:
        return None
    try:
        payload_raw = parts[1] + "=" * (-len(parts[1]) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload_raw))
    except Exception:  # noqa: BLE001 - malformed tokens just fall to the IP bucket
        return None
    subject = claims.get("sub") or claims.get("user_id")
    if isinstance(subject, str) and 0 < len(subject) <= 128:
        return subject
    return None


async def observability_middleware(request: Request, call_next):
    with request_feature_scope(request):
        return await _observability_middleware(request, call_next)


def _log_request_summary(
    metadata: RequestTraceMetadata, start: float, response, *, failed: bool
) -> None:
    from db.query_telemetry import query_telemetry_snapshot
    from hushh_mcp.services.pod_resource_snapshot import current_memory_mb

    method, route_template = metadata.method, metadata.route_template
    status_code = int(response.status_code)
    payload: dict[str, Any] = {
        "message": "request.summary",
        "request_id": metadata.request_id,
        "trace_id": metadata.trace_id,
        "method": method,
        "route_template": route_template,
        "status_code": status_code,
        "status_bucket": _status_bucket(method, route_template, status_code),
        "duration_ms": round((time.perf_counter() - start) * 1000, 2),
        "outcome_class": _outcome_class(method, route_template, status_code),
        "service": _service_name(),
        "env": _environment(),
        "stream": "text/event-stream" in str(response.headers.get("content-type") or ""),
        # Whole-container charged memory (cgroup v2 memory.current, which includes
        # page cache, not process RSS) after the request, in MiB; None off Linux.
        "container_mem_mb": current_memory_mb(),
        **_query_budget_payload(method, route_template, query_telemetry_snapshot()),
    }
    # Exception messages/tracebacks may contain provider credentials or OTPs.
    (logger.error if failed else logger.info)(json.dumps(payload, separators=(",", ":")))


async def _observability_middleware(request: Request, call_next):
    from db.query_telemetry import begin_query_telemetry, reset_query_telemetry
    from hushh_mcp.consent.audit_logger import bind_trace_id, reset_trace_id
    from hushh_mcp.consent.pii_sanitizer import sanitize_log_value
    from hushh_mcp.services.sandbox_timing import bind_pod_request, pod_phase, reset_pod_request

    request_id = _resolve_request_id(request)
    trace_id = _resolve_trace_id(request, request_id)
    request.state.request_id = request_id
    request.state.trace_id = trace_id
    # Rate limiting reuses this best-effort identity; routes still authorize independently.
    request.state.rate_limit_user_id = _extract_bearer_user_id(request)
    start = time.perf_counter()
    metadata = RequestTraceMetadata(
        request_id=request_id,
        trace_id=trace_id,
        method=request.method.upper(),
        route_template=sanitize_log_value(_route_template(request)),
        received_at=start,
    )
    request.state.trace_metadata = metadata
    token = _request_trace_ctx.set(metadata)
    read_only_token = _read_only_request_ctx.set(metadata.method in {"GET", "HEAD"})
    query_token = begin_query_telemetry()
    # Audit and request metadata share the resolved trace correlation; the
    # request ID keeps its existing response-header compatibility.
    audit_token = bind_trace_id(trace_id)
    pod_token = bind_pod_request(request_id)
    try:
        with request_trace_context(request_id, trace_id):
            failed = False
            try:
                pod_phase("received", time.monotonic())
                with phone_request_trace_span(request, "receive"):
                    response = await call_next(request)
            except Exception:
                failed = True
                response = JSONResponse(
                    status_code=500, content={"detail": "Internal server error"}
                )
            with phone_request_trace_span(request, "response"):
                response.headers[REQUEST_ID_HEADER] = request_id
                response.headers[TRACE_ID_HEADER] = trace_id
            _log_request_summary(metadata, start, response, failed=failed)
            return response
    finally:
        reset_pod_request(pod_token)
        reset_trace_id(audit_token)
        _read_only_request_ctx.reset(read_only_token)
        _request_trace_ctx.reset(token)
        reset_query_telemetry(query_token)


def configure_opentelemetry(app: FastAPI) -> None:
    from api.utils.private_trace_exporter import protect_incoming_trace_context

    protect_incoming_trace_context()
    if not _opentelemetry_enabled():
        logger.info("observability.otel_disabled")
        return

    try:
        from opentelemetry import trace
        from opentelemetry.exporter.cloud_trace import CloudTraceSpanExporter
        from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
        from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor

        from api.utils.private_trace_exporter import PrivateTraceExporter
    except Exception:
        logger.exception("observability.otel_import_failed")
        return

    try:
        resource = Resource.create(
            {
                "service.name": _service_name(),
                "deployment.environment": _environment(),
            }
        )
        provider = TracerProvider(resource=resource)
        provider.add_span_processor(
            BatchSpanProcessor(PrivateTraceExporter(CloudTraceSpanExporter()))
        )

        trace.set_tracer_provider(provider)
        FastAPIInstrumentor.instrument_app(
            app,
            excluded_urls=_PRIVATE_CALLBACK_TRACE_URLS,
            # Header capture is off; if it is ever enabled, the chat key must
            # never become a span attribute.
            http_capture_headers_sanitize_fields=[CHAT_KEY_HEADER],
        )
        HTTPXClientInstrumentor().instrument()
        logger.info("observability.otel_enabled")
    except Exception:
        logger.exception("observability.otel_init_failed")
