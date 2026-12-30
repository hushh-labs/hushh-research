"""
FastAPI Server for Hussh Consent Protocol Agents

Modular architecture with routes organized in api/routes/ directory.
Run with: uvicorn server:app --reload --port 8000
"""

import asyncio
import logging
import os
import time
from collections.abc import Awaitable, Callable
from functools import partial, wraps

from fastapi import FastAPI, HTTPException, Request  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402
from fastapi.responses import JSONResponse, RedirectResponse  # noqa: E402

from api import database_listener_lifecycle as _listener_lifecycle
from api.email_router_lifecycle import warm_email_router_for_startup
from hushh_mcp.runtime_settings import get_app_runtime_settings, pod_mode  # noqa: E402
from mcp_modules.log_redaction import install_sensitive_log_filter  # noqa: E402

# Configure logging.
#
# Timestamps are not decoration here. Without them a log line cannot be placed
# against anything the person actually did, so "voice repeated itself just now"
# could not be tied to a session -- and the lines that would have answered it
# were indistinguishable from ones written an hour earlier. Cloud Logging stamps
# its own receipt time in production; this is what local and container stdout
# get.
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    datefmt="%H:%M:%S",
)
install_sensitive_log_filter()

logger = logging.getLogger(__name__)
_APP_RUNTIME_SETTINGS = get_app_runtime_settings()
_STARTUP_BACKGROUND_TASKS = _listener_lifecycle._STARTUP_BACKGROUND_TASKS
_track_startup_background_task = _listener_lifecycle._track_startup_background_task
_track_database_listener_task = _listener_lifecycle._track_database_listener_task
shutdown_database_listeners = _listener_lifecycle.shutdown_database_listeners


def _env_truthy(name: str, fallback: str = "false") -> bool:
    raw = str(os.getenv(name, fallback)).strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _environment() -> str:
    return (
        str(os.getenv("ENVIRONMENT") or _APP_RUNTIME_SETTINGS.environment or "development")
        .strip()
        .lower()
    )


def _is_production() -> bool:
    return _environment() == "production"


def _shared_worker(
    start: Callable[[], Awaitable[None]], *, primary_only: bool = False
) -> Callable[[], Awaitable[None]]:
    """Primary revisions can warm local caches and feed streams before going live."""

    @wraps(start)
    async def guarded() -> None:
        if _is_production():
            posture = os.getenv("HUSHH_TRAFFIC_POSTURE")
            fallback = os.getenv("HUSHH_DEPLOY_SOURCE") == "deploy-production-phone-rollback"
            if primary_only:
                allowed = not fallback and posture in {"live", "stage_dark"}
            else:
                allowed = posture == "live"
            if not allowed:
                logger.info(
                    "startup.worker_skipped worker=%s posture=%s phone_fallback=%s",
                    start.__name__.replace("_", "."),
                    posture if posture in {"live", "stage_dark"} else "unqualified",
                    fallback,
                )
                return
        await start()

    return guarded


_primary_worker = partial(_shared_worker, primary_only=True)


def _require_database_on_startup() -> bool:
    explicit = os.getenv("REQUIRE_DATABASE_ON_STARTUP")
    if explicit is not None:
        return _env_truthy("REQUIRE_DATABASE_ON_STARTUP")
    return _is_production()


# Tables the process refuses to start without. Every entry must still exist once
# all migrations have run; a stale entry here is not a failing check but a
# backend that cannot boot. test_server_startup_guards.py enforces that, because
# the predeploy schema gate only knows about tables named in the DB contract and
# so cannot catch a guard entry that no longer has a table behind it.
REQUIRED_RUNTIME_TABLES = (
    "account_deletion_tombstones",
    "vault_keys",
    "vault_key_wrappers",
    "consent_audit",
    "user_push_tokens",
    "internal_access_events",
    "runtime_persona_state",
    "one_location_circles",
    "one_location_circle_memberships",
    "one_location_circle_invite_codes",
    "connection_origins",
    "one_location_circle_member_invites",
    "connection_scope_proposals",
    "connection_scope_proposal_events",
    "one_information_request_bundles",
    "one_information_request_items",
    "one_adk_sessions",
)


def _is_app_review_mode_enabled() -> bool:
    return _env_truthy("APP_REVIEW_MODE")


def _parse_cors_allowed_origins() -> list[str]:
    explicit = str(os.getenv("CORS_ALLOWED_ORIGINS", "")).strip()
    # Defensively drop any wildcard: the middleware sends
    # Access-Control-Allow-Credentials: true, and a reflected "*" origin with
    # credentials would enable cross-origin credential theft. Origins must be
    # explicit. (FedRAMP CM-6 / AC-4.)
    origins = [item.strip() for item in explicit.split(",") if item.strip() and item.strip() != "*"]

    frontend_url = _APP_RUNTIME_SETTINGS.app_frontend_origin
    if frontend_url and frontend_url not in origins:
        origins.append(frontend_url)

    if _is_production() and any(
        prod_origin in origins
        for prod_origin in (
            "https://one.hussh.si",
            "https://one.hussh.ai",
            "https://one.hushh.ai",
        )
    ):
        for prod_companion_origin in (
            "https://stage.one.hussh.si",
            "https://stage.one.hussh.ai",
            "https://stage.one.hushh.si",
            "https://stage.one.hushh.ai",
            "app://localhost",
            "capacitor://localhost",
            "ionic://localhost",
            "https://localhost",
        ):
            if prod_companion_origin not in origins:
                origins.append(prod_companion_origin)

    if not _is_production():
        for dev_origin in (
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://localhost:3001",
            "http://127.0.0.1:3001",
            "http://10.0.0.177:3000",
        ):
            if dev_origin not in origins:
                origins.append(dev_origin)

    if origins:
        return origins

    if _is_production():
        return []

    return []


# Import route modules
# Import rate limiting
from slowapi.errors import RateLimitExceeded  # noqa: E402

from api.middlewares.agent_chat_drain import AgentChatDrainMiddleware  # noqa: E402
from api.middlewares.chat_key import ChatKeyMiddleware, chat_key_error_handler  # noqa: E402
from api.middlewares.observability import (  # noqa: E402
    configure_opentelemetry,
    get_request_id,
    observability_middleware,
)
from api.middlewares.rate_limit import limiter, rate_limit_exceeded_handler  # noqa: E402
from api.middlewares.server_timing import CalendarServerTimingMiddleware  # noqa: E402
from api.routes import (  # noqa: E402
    account,
    agents,
    connected_systems,
    consent,
    db_proxy,
    debug_firebase,
    developer,
    health,
    hushh_tech,
    notifications,
    pwm_notification_drain,
    referral_scoring_drain,
    session,
    sse,
    subscriptions,
    trust,
    website_pwm_research,
)
from api.routes.connector_routes import register_connector_routes  # noqa: E402
from db.connection import DatabaseUnavailableError  # noqa: E402
from db.db_client import DatabaseExecutionError  # noqa: E402
from hushh_mcp.consent.errors import PolicyViolationError, ZKPVerificationError  # noqa: E402
from hushh_mcp.services.chat_key import CHAT_KEY_ERRORS  # noqa: E402
from hushh_mcp.services.http_security_headers import (  # noqa: E402
    CORS_ALLOWED_HEADERS,
    api_docs_enabled,
    fastapi_doc_urls,
    handle_api_security_headers,
)

# Dynamic root_path for Swagger docs in non-production environments
root_path = os.environ.get("ROOT_PATH", "")

app = FastAPI(
    title="Hussh Consent Protocol API",
    description="Agent endpoints for the Hussh Personal Data Agent system",
    version="1.0.0",
    root_path=root_path,
    **fastapi_doc_urls(api_docs_enabled(_is_production())),
)

app.middleware("http")(observability_middleware)
# Calendar reads report their hops in Server-Timing and share identical in-flight Google reads.
app.add_middleware(CalendarServerTimingMiddleware)

# Rate limiting
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, rate_limit_exceeded_handler)  # type: ignore[arg-type]
# A route that reaches chat history without the owner's chat key refuses; it never
# answers from a platform key or with placeholder history.
for _chat_key_error in CHAT_KEY_ERRORS:
    app.add_exception_handler(_chat_key_error, chat_key_error_handler)


def _database_error_payload(
    *,
    status_code: int,
    code: str,
    hint: str | None = None,
) -> dict[str, str]:
    payload = {
        "error": "Database is temporarily unavailable."
        if status_code == 503
        else "Database request failed.",
        "code": code,
    }
    if hint:
        payload["hint"] = hint
    return payload


@app.exception_handler(DatabaseUnavailableError)
async def database_unavailable_exception_handler(_request: Request, exc: DatabaseUnavailableError):
    return JSONResponse(
        status_code=exc.status_code,
        content=_database_error_payload(
            status_code=exc.status_code,
            code=exc.code,
            hint=exc.hint,
        ),
    )


@app.exception_handler(DatabaseExecutionError)
async def database_execution_exception_handler(_request: Request, exc: DatabaseExecutionError):
    status_code = getattr(exc, "status_code", 500)
    return JSONResponse(
        status_code=status_code,
        content=_database_error_payload(
            status_code=status_code,
            code=getattr(exc, "code", "DATABASE_EXECUTION_ERROR"),
            hint=getattr(exc, "hint", None),
        ),
    )


def _consent_error_payload(exc: Exception, request: Request) -> dict:
    """Build a privacy-safe 403 payload for consent-domain errors.

    trace_id comes from request.state (set by observability_middleware) so
    the caller can correlate the response with server-side logs.
    Integrated by Abdul Gaffar — canonical error-boundary mapping.
    """
    trace_id = getattr(request.state, "request_id", None) or get_request_id()
    return {
        "status": "error",
        "message": str(getattr(exc, "message", exc)),
        "trace_id": trace_id,
    }


@app.exception_handler(PolicyViolationError)
async def policy_violation_handler(request: Request, exc: PolicyViolationError):
    trace_id = getattr(request.state, "request_id", None) or get_request_id()
    logger.warning(
        "consent.policy_violation code=%s trace=%s",
        exc.code,
        trace_id,
    )
    return JSONResponse(status_code=403, content=_consent_error_payload(exc, request))


@app.exception_handler(ZKPVerificationError)
async def zkp_verification_handler(request: Request, exc: ZKPVerificationError):
    trace_id = getattr(request.state, "request_id", None) or get_request_id()
    logger.warning(
        "consent.zkp_verification_failed code=%s trace=%s",
        exc.code,
        trace_id,
    )
    return JSONResponse(status_code=403, content=_consent_error_payload(exc, request))


# CORS allowlist: explicit origins only (no wildcard regex).
cors_origins = _parse_cors_allowed_origins()
logger.info("cors.allowed_origins_count=%s", len(cors_origins))
if _is_production() and not cors_origins:
    logger.warning("cors.no_allowed_origins_configured_in_production")

app.add_middleware(
    CORSMiddleware,
    allow_origins=cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
    allow_headers=list(CORS_ALLOWED_HEADERS),
    max_age=86400,
)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    return await handle_api_security_headers(request, call_next, is_production=_is_production())


configure_opentelemetry(app)

from mcp_remote import remote_mcp_app, shutdown_remote_mcp, startup_remote_mcp  # noqa: E402


def _mcp_root_redirect_target(_request: Request) -> str:
    # Query credentials are unsupported and must not be copied into a redirect
    # target where they can enter browser, proxy, or access logs.
    return "/mcp/"


@app.middleware("http")
async def normalize_mcp_root(request: Request, call_next):
    # Keep the redirect relative so Cloud Run preserves the original https scheme.
    if request.url.path == "/mcp":
        return RedirectResponse(url=_mcp_root_redirect_target(request), status_code=307)
    return await call_next(request)


app.mount("/mcp", remote_mcp_app)

# Outside every BaseHTTPMiddleware so it writes to the server's own ``send``:
# an agent-chat stream cancelled by shutdown still ends with a terminal event.
app.add_middleware(AgentChatDrainMiddleware)

# Registered last so it is the outermost application middleware: it strips the
# chat key header before any other layer can read it and releases the key when the
# whole (streamed) exchange ends.
app.add_middleware(ChatKeyMiddleware)


# ============================================================================
# REGISTER ROUTERS
# ============================================================================

from api.routes import email_auth  # noqa: E402

app.include_router(email_auth.router)


@app.on_event("startup")
@_shared_worker
async def startup_independent_email_delivery():
    from hushh_mcp.services.email_auth.delivery import run_retention

    async def retention_store():
        from db.connection import get_pool
        from hushh_mcp.services.email_auth.store import PostgresEmailAuthStore

        return PostgresEmailAuthStore(await get_pool())

    _track_startup_background_task(
        asyncio.create_task(run_retention(retention_store), name="email-auth-retention")
    )

    async def supervise():
        while True:
            if os.getenv("EMAIL_AUTH_ENABLED", "").lower() != "true":
                await asyncio.sleep(2)
                continue
            try:
                from api.routes.email_auth import get_email_auth_service
                from hushh_mcp.services.email_auth.delivery import (
                    EmailAuthDeliveryWorker,
                    MailApiTransport,
                )

                service = await get_email_auth_service()
                worker = EmailAuthDeliveryWorker(
                    service,
                    MailApiTransport(service.config.mail_api_endpoint, service.config.mail_api_key),
                )
                await worker.run()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("email_auth.startup_unavailable")
                await asyncio.sleep(5)

    _track_startup_background_task(asyncio.create_task(supervise(), name="email-auth-delivery"))


# Health check routes (/, /health)
app.include_router(health.router)

# Agent chat routes (/api/agents/...)
app.include_router(agents.router)

# Profile Connected Systems routes (/api/connected-systems/...)
app.include_router(connected_systems.router)

# External MCP connector routes (/api/connectors/...)
register_connector_routes(app)

# A separately authenticated, default-off Cloud Scheduler route drains the
# durable referral-scoring queue (one_referral_scoring_jobs). It has no
# startup/background execution path.
app.include_router(referral_scoring_drain.router)
app.include_router(pwm_notification_drain.router)
app.include_router(website_pwm_research.router)

# Consent management routes (/api/consent/...)
app.include_router(consent.router)

# Information Subscription routes (/api/consent/subscriptions/...)
app.include_router(subscriptions.router)

# Session token routes (/api/consent/issue-token, /api/user/lookup, etc.)
app.include_router(session.router)

# TrustLink routes (/api/trust/create-link, /api/trust/verify-link)
app.include_router(trust.router)

# Developer API routes (/api/v1/*)
app.include_router(developer.router)

# UAT-only Hushh Tech product-client routes. The router is registered in every
# environment, while its service guard returns FEATURE_DISABLED outside UAT.
app.include_router(hushh_tech.router)

# Database proxy routes (/db/vault/...) - for iOS native app
app.include_router(db_proxy.router)

# SSE routes for real-time consent notifications (/api/consent/events/...)
app.include_router(sse.router)

# Push notification token registration (/api/notifications/register)
app.include_router(notifications.router)

# Dev-only debug routes (/api/_debug/...)
if not _is_production():
    app.include_router(debug_firebase.router)
else:
    logger.info("debug.routes_disabled environment=production")

# Finance investor analysis routes (/api/finance/...) with /api/kai/... compatibility alias
from api.routes.finance import finance_router  # noqa: E402
from api.routes.finance import router as kai_router  # noqa: E402
from api.routes.finance.market_insights import (  # noqa: E402
    start_market_insights_background_refresh,
    warm_market_insights_startup_once,
)
from api.routes.one import router as one_router  # noqa: E402
from hushh_mcp.services.email_delivery_queue_service import (  # noqa: E402
    shutdown_email_delivery_queue_service,
)
from hushh_mcp.services.gmail_receipts_service import (  # noqa: E402
    shutdown_gmail_receipts_background_sync,
    start_gmail_receipts_background_sync,
)

app.include_router(finance_router)
app.include_router(kai_router)
app.include_router(one_router)

# Phase 2: Investor Profiles (Public Discovery Layer)
from api.routes import investors  # noqa: E402

app.include_router(investors.router)

# Public tickers search
from api.routes import tickers  # noqa: E402

app.include_router(tickers.router)

# Public batch market quotes. Same public posture as the ticker search above: prices for symbols
# the caller names, nothing derived from a person. Serves Hushh Tech's marquee off the same warm
# L1/L2 cache this service already keeps, instead of a second Yahoo client in that repository.
from api.routes import market_quotes  # noqa: E402

app.include_router(market_quotes.router)

# Identity compatibility routes
from api.routes import identity  # noqa: E402

app.include_router(identity.router)

# Phase 7: Personal Knowledge Model (Dynamic Domain Management)
from api.routes import pkm, pkm_routes_shared  # noqa: E402

app.include_router(pkm.router)
app.include_router(pkm_routes_shared.router)

# Legacy world-model compatibility routes mapped to PKM.
from api.routes import world_model  # noqa: E402

app.include_router(world_model.router)

# Personal World Model store (PCHP RFC-002 subscription fabric): the uid-keyed
# preference doc behind /api/pwm and cross-device "your private agent knows you".
from api.routes import pwm  # noqa: E402

app.include_router(pwm.router)

# Preference Subscription Fabric (PCHP RFC-002): grants + hash-chained receipts
# (/api/fabric/*) and the subscriber read API that turns a grant into value.
from api.routes import fabric  # noqa: E402

app.include_router(fabric.router)

# Account deletion and management
app.include_router(account.router)

from api.routes import account_phone_linked_deletion, iam, invites, marketplace, ria  # noqa: E402

app.include_router(account_phone_linked_deletion.router)
app.include_router(iam.router)
app.include_router(ria.router)
app.include_router(marketplace.router)
app.include_router(invites.router)
logger.info("ria.routes_enabled")

# Wallet Profile: owner management under /api/one/wallet-card plus the two
# unauthenticated public surfaces (card resolve + signed .pkpass). Gated by
# ONE_WALLET_CARD_ENABLED; when off every route in the router answers 404, so
# registering it unconditionally is safe.
from api.routes import one_wallet_card  # noqa: E402

app.include_router(one_wallet_card.router)
logger.info("one_wallet_card.routes_registered")

# WorkOS enterprise SSO: /api/auth/sso/* and /api/webhooks/workos. Gated by
# WORKOS_SSO_ENABLED; when off every route answers 404, so registering
# unconditionally is safe and Firebase sign-in is untouched.
from api.routes import workos as workos_sso  # noqa: E402

app.include_router(workos_sso.router)
app.include_router(workos_sso.webhook_router)
logger.info("workos_sso.routes_registered")

# Desktop app sign-in: /api/auth/desktop/*. Gated by DESKTOP_SIGN_IN_ENABLED;
# when off both routes answer 404, so registering unconditionally is safe.
from api.routes import desktop_sign_in  # noqa: E402

app.include_router(desktop_sign_in.router)

# White Pages public lookup: unauthenticated, rate-limited; returns only verified
# claims and the titles/prices of their for-sale packets.
from api.routes import white_pages_public  # noqa: E402

app.include_router(white_pages_public.router)

logger.info(
    "🚀 Hussh Consent Protocol server initialized with modular routes - KAI V2 + PHASE 2 + PKM ENABLED"
)


# ============================================================================
# STARTUP HOOKS
# Order matters: pool + IAM cache must run BEFORE required_schema_guard so
# that the guard reuses the already-warm pool instead of paying cold-start
# connection cost a second time.
# ============================================================================


@app.on_event("startup")
async def startup_dev_sandbox_custody_bootstrap() -> None:
    """Self-hydrate Dev Hub sandbox custody secrets on Cloud Run dev when unset."""
    if pod_mode():
        return
    try:
        from hushh_mcp.services.dev_sandbox_custody_bootstrap import (  # noqa: PLC0415
            bootstrap_dev_hub_sandbox_custody,
        )

        await asyncio.to_thread(bootstrap_dev_hub_sandbox_custody)
    except Exception as exc:  # noqa: BLE001 - fail-safe so non-sandbox routes still boot
        logger.warning(
            "startup.dev_sandbox_custody_bootstrap_failed reason=%s",
            type(exc).__name__,
        )


@app.on_event("startup")
async def startup_widen_default_executor() -> None:
    """Give the asyncio default thread-pool executor more room.

    Why this exists
    ----------------
    Every synchronous SQLAlchemy DB call in this process (and
    `asyncio.to_thread` calls like the one_location agent tools use) runs on
    the SAME default executor asyncio itself uses for things like DNS
    resolution and SDK connection setup. Python's default pool size --
    `min(32, cpu_count + 4)` -- is easily saturated by concurrent blocking DB
    work under load, at which point an unrelated, otherwise-instant operation
    like that DNS lookup queues behind it and can time out. Widening the pool
    doesn't fix the underlying DB cost, but it stops unrelated quick executor
    work from being starved behind it.
    """
    from concurrent.futures import ThreadPoolExecutor

    max_workers = int(os.getenv("ASYNCIO_DEFAULT_EXECUTOR_MAX_WORKERS", "64"))
    asyncio.get_running_loop().set_default_executor(
        ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="asyncio-default")
    )
    logger.info("startup.asyncio_default_executor_widened max_workers=%d", max_workers)


@app.on_event("startup")
async def startup_one_runtime_dependency_guard() -> None:
    """Reject a process launched with an interpreter outside the pinned ADK contract."""
    from hushh_mcp.runtime_readiness import (
        assert_account_generation_configuration,
        assert_pinned_google_adk,
        runtime_dependency_evidence,
    )

    if _is_production() and not pod_mode():
        posture = os.getenv("HUSHH_TRAFFIC_POSTURE")
        if posture not in {"live", "stage_dark"}:
            raise RuntimeError("Unqualified production HUSHH_TRAFFIC_POSTURE")
        if (
            posture == "live"
            and startup_account_deletion_cleanup_worker not in app.router.on_startup
        ):
            raise RuntimeError("Live account deletion cleanup worker is not registered")
    assert_account_generation_configuration()
    assert_pinned_google_adk()
    evidence = runtime_dependency_evidence()
    logger.info(
        "startup.one_runtime_dependency_ready google_adk_expected=%s google_adk_installed=%s",
        evidence["google_adk_expected"],
        evidence["google_adk_installed"],
    )


@app.on_event("startup")
async def startup_pool_and_iam_cache() -> None:
    """Eagerly create the asyncpg pool and pre-populate the IAM schema cache.

    Why this exists
    ---------------
    Without this hook the asyncpg pool is created lazily on the very first
    in-flight API request.  That means the first real user request after a
    worker restart pays:

      • ~2-3 s  pool creation + TLS handshake to Cloud SQL / Cloud SQL pooler
      • ~1 300 ms  _ensure_iam_schema_ready() cold path (13 table-existence
                   checks, each ~50-80 ms over the Cloud SQL proxy)

    By forcing pool creation and running _batch_tables_exist() here we move
    that cost to process startup, so the first user request hits both the
    warm pool fast path and the cached IAM schema fast path.

    Failure behaviour
    -----------------
    Non-fatal: if the DB is unreachable at startup (e.g. local dev without
    the Cloud SQL proxy running), we log a warning and continue.  The
    per-request fallback in _ensure_iam_schema_ready() still works — it will
    just pay the cold-start cost on the first request as before.
    startup_required_schema_guard (below) will enforce hard failure in
    production if the DB is truly missing.
    """
    import asyncio

    from db.connection import get_pool
    from hushh_mcp.services.ria_iam_service import (
        _IAM_REQUIRED_TABLES,
        RIAIAMService,
    )

    try:
        pool = await get_pool()
        # Pre-open the pool's minimum connections concurrently so the first
        # burst of real requests after a restart does not each pay the slow
        # remote TLS handshake serially. Without this, only one connection is
        # warm and a couple of concurrent first requests stall for 15-30s while
        # additional connections are established to the remote Cloud SQL proxy.
        min_warm = max(1, pool.get_min_size())

        async def _warm_one() -> None:
            async with pool.acquire() as warm_conn:
                await warm_conn.fetchval("SELECT 1")

        try:
            await asyncio.gather(*[_warm_one() for _ in range(min_warm)])
        except Exception as warm_exc:  # noqa: BLE001 - warm-up is best-effort
            logger.warning(
                "startup.pool_prewarm_failed reason=%s (cold-start cost may apply)",
                warm_exc,
            )

        async with pool.acquire() as conn:
            present = await RIAIAMService._batch_tables_exist(conn, _IAM_REQUIRED_TABLES)
            if present >= set(_IAM_REQUIRED_TABLES):
                # Also flip the process-level boolean so the very first
                # _ensure_iam_schema_ready() call takes the one-line fast path.
                import hushh_mcp.services.ria_iam_service as _iam_mod

                _iam_mod._IAM_SCHEMA_READY_CACHE = True
                logger.info(
                    "startup.pool_and_iam_cache_seeded tables_confirmed=%d pool_min=%d pool_max=%d",
                    len(present),
                    pool.get_min_size(),
                    pool.get_max_size(),
                )
            else:
                missing = set(_IAM_REQUIRED_TABLES) - present
                logger.warning(
                    "startup.iam_schema_incomplete missing_tables=%s  "
                    "(startup_required_schema_guard will enforce hard failure if needed)",
                    sorted(missing),
                )
    except Exception as exc:
        # Non-fatal at this stage — startup_required_schema_guard handles
        # production enforcement below.
        logger.warning(
            "startup.pool_and_iam_cache_seed_failed reason=%s  "
            "(first request will pay cold-start cost)",
            exc,
        )


@app.on_event("startup")
@_primary_worker
async def startup_consent_listener():
    """Start background task that LISTENs to consent_audit_new (NOTIFY)."""
    if pod_mode():
        logger.info("startup.consent_listener_skipped reason=pod_mode")
        return
    from api.consent_listener import run_consent_listener

    _track_database_listener_task(asyncio.create_task(run_consent_listener()))

    # Keep the referral channel on the same worker-owned listener transport.
    from api.referral_listener import run_referral_listener

    _track_database_listener_task(asyncio.create_task(run_referral_listener()))


@app.on_event("startup")
@_primary_worker
async def startup_pod_lifecycle_listener():
    """LISTEN pod_lifecycle_new so open lifecycle streams get doorbells.

    Hub-only for the same reason as the consent listener: a pod has no registry
    database. If the pool (or the parked 907 table) is absent the task exits
    quietly and streams degrade to heartbeat-paced reads -- slower narrative,
    never lost narrative, because readers are cursored.
    """
    if pod_mode():
        logger.info("startup.pod_lifecycle_listener_skipped reason=pod_mode")
        return
    from api.pod_lifecycle_listener import run_pod_lifecycle_listener

    _track_database_listener_task(asyncio.create_task(run_pod_lifecycle_listener()))


app.on_event("shutdown")(shutdown_database_listeners)


@app.on_event("shutdown")
async def shutdown_calendar_http_clients():
    """Close the keep-alive Google Calendar read clients."""
    from hushh_mcp.services.calendar_read_runtime import close_calendar_http_clients

    await close_calendar_http_clients()


@app.on_event("startup")
@_primary_worker
async def startup_ticker_cache():
    """Preload SEC tickers into an in-memory cache after server startup.

    This avoids a DB roundtrip for each keystroke in the frontend ticker search.
    The cache is best-effort and route-level fallback exists, so the synchronous
    SQLAlchemy loader must not block the FastAPI event loop from serving health.
    """

    async def _load_cache() -> None:
        try:
            from hushh_mcp.services.ticker_cache import ticker_cache

            loaded = await asyncio.to_thread(ticker_cache.load_from_db)
            logger.info("[startup] Ticker cache preload completed rows=%d", loaded)
        except Exception as e:
            logger.warning(
                "[startup] Ticker cache preload failed (routes will fall back to DB): %s",
                e,
            )

    _track_startup_background_task(asyncio.create_task(_load_cache(), name="ticker-cache-preload"))


@app.on_event("startup")
async def startup_email_router_warmup() -> None:
    """Load the email router's baked encoder after startup so no first turn pays for it.

    One's app action search no longer loads a local model at all: its catalog
    vectors are a checked-in hosted-embedding artifact and a turn embeds only
    its query in the owner's cloud (2026-12-18), so there is nothing to warm.
    """
    await warm_email_router_for_startup(logger)


@app.on_event("startup")
@_primary_worker
async def startup_one_turn_warmup() -> None:
    """Run One's first-turn setup once per worker so no chat turn pays for it.

    Measured on production 2026-09-27: the first chat turn in each worker spent
    3.6-41 s before its first model call (94 ms once warm), because ADK imports
    provider SDKs while building the first request and blocks the event loop to
    do it. A stub-model turn in a worker thread pays that at startup instead; it
    sends nothing to a provider and touches no stored session. Never blocks
    readiness; a failure leaves the lazy path in place. Skipped under tests.
    """
    if os.getenv("TESTING", "").strip().lower() in {"1", "true", "yes"}:
        return
    from hushh_mcp.one_adk.turn_warmup import warm_one_turn_path_in_background

    _track_startup_background_task(
        asyncio.create_task(warm_one_turn_path_in_background(), name="one-turn-warmup")
    )


@app.on_event("startup")
async def startup_pkm_scope_validator_warmup() -> None:
    """Prewarm PKM scope validation helpers before the first consent request."""
    started_at = time.perf_counter()
    try:
        from hushh_mcp.consent.scope_generator import get_scope_generator

        await get_scope_generator().prewarm_validator()
    except Exception as exc:
        logger.warning(
            "startup.pkm_scope_validator_warmup_failed reason=%s",
            exc,
        )
        return

    logger.info(
        "startup.pkm_scope_validator_warmed duration_ms=%.2f",
        (time.perf_counter() - started_at) * 1000,
    )


@app.on_event("startup")
async def startup_consent_token_verifier_prewarm() -> None:
    """Prewarm consent-token verifier work before the first scoped request."""
    started_at = time.perf_counter()
    try:
        from hushh_mcp.consent.token import prewarm_consent_token_verifier

        prewarm_consent_token_verifier()
    except Exception as exc:
        logger.warning(
            "startup.consent_token_verifier_prewarm_failed reason=%s",
            exc,
        )
        return

    logger.info(
        "startup.consent_token_verifier_prewarmed duration_ms=%.2f",
        (time.perf_counter() - started_at) * 1000,
    )


@app.on_event("startup")
async def startup_regulated_runtime_guards():
    """Emit explicit startup security warnings for risky production flags."""
    from hushh_mcp.services.ria_verification import (
        validate_regulated_runtime_configuration,
    )

    validate_regulated_runtime_configuration()

    if not _is_production():
        return

    if _is_app_review_mode_enabled():
        logger.warning("security.review_mode_enabled_in_production")
        logger.info("metric.review_mode_enabled environment=production value=1")

    if _env_truthy("DEVELOPER_API_ENABLED", "false"):
        logger.warning("security.developer_api_enabled_in_production")


@app.on_event("startup")
async def startup_required_schema_guard():
    """Fail fast when the runtime database is missing core contract tables.

    Note: startup_pool_and_iam_cache (above) already acquired and released a
    pool connection, so get_pool() here returns the already-warm singleton —
    no second TLS handshake is paid.
    """
    from db.connection import get_pool

    try:
        pool = await get_pool()
        async with pool.acquire() as conn:
            rows = await conn.fetch(
                """
                SELECT table_name
                FROM information_schema.tables
                WHERE table_schema = 'public'
                  AND table_name = ANY($1::text[])
                """,
                list(REQUIRED_RUNTIME_TABLES),
            )
    except Exception as exc:
        if _require_database_on_startup():
            logger.critical(
                "startup.required_schema_guard_db_unavailable environment=%s reason=%s",
                _environment(),
                exc,
            )
            raise
        logger.warning(
            "startup.required_schema_guard_skipped environment=%s reason=%s",
            _environment(),
            exc,
        )
        return

    existing = {row["table_name"] for row in rows}
    missing = [table for table in REQUIRED_RUNTIME_TABLES if table not in existing]
    if missing:
        logger.critical("startup.required_schema_guard_failed missing=%s", missing)
        raise RuntimeError(
            "Required runtime tables are missing: "
            + ", ".join(missing)
            + ". Run `python db/migrate.py --consent`, `python db/migrate.py --iam`, "
            + "or `python db/migrate.py --init` against the active database before starting the server."
        )


@app.on_event("startup")
async def startup_hub_custody_kms_guard():
    """Fail closed when the custody backend names a Cloud KMS key that is missing or unusable.

    New owner keys must never be wrapped under a weaker backend than the one configured,
    so a revision with ``HUSSH_HUB_CUSTODY_KMS_BACKEND=gcp_kms`` and no reachable key
    refuses to start; Cloud Run then keeps serving the previous revision.
    """
    from hushh_mcp.services.pod_capability_broker import (
        probe_hub_gcp_kms_key,
        validate_hub_custody_kms_config,
    )

    backend = validate_hub_custody_kms_config()
    if backend != "gcp_kms":
        return
    last_error: Exception | None = None
    for attempt in range(3):
        try:
            await asyncio.to_thread(probe_hub_gcp_kms_key)
            logger.info("startup.hub_custody_kms_ready backend=gcp_kms")
            return
        except RuntimeError as exc:
            last_error = exc
            await asyncio.sleep(0.5 * (attempt + 1))
    logger.critical("startup.hub_custody_kms_unavailable backend=gcp_kms")
    raise RuntimeError(str(last_error))


@app.on_event("startup")
async def startup_remote_mcp_transport():
    """Start the hosted remote MCP session manager."""
    await startup_remote_mcp()


@app.on_event("shutdown")
async def shutdown_remote_mcp_transport():
    """Stop the hosted remote MCP session manager."""
    await shutdown_remote_mcp()


@app.on_event("startup")
async def startup_market_cache_store_table():
    """Ensure the L2 market cache table exists before any request hits it."""
    from hushh_mcp.services.market_cache_store import get_market_cache_store_service

    try:
        await get_market_cache_store_service().ensure_table()
    except Exception as exc:
        if _require_database_on_startup():
            logger.critical(
                "startup.market_cache_store_table_failed environment=%s reason=%s",
                _environment(),
                exc,
            )
            raise
        logger.warning(
            "startup.market_cache_store_table_skipped environment=%s reason=%s",
            _environment(),
            exc,
        )


@app.on_event("startup")
async def startup_pwm_documents_table():
    """Ensure the Personal World Model table exists before any /api/pwm request."""
    from hushh_mcp.services.pwm_service import get_pwm_service

    try:
        await get_pwm_service().ensure_table()
    except Exception as exc:
        if _require_database_on_startup():
            logger.critical(
                "startup.pwm_documents_table_failed environment=%s reason=%s",
                _environment(),
                exc,
            )
            raise
        logger.warning(
            "startup.pwm_documents_table_skipped environment=%s reason=%s",
            _environment(),
            exc,
        )


@app.on_event("startup")
async def startup_fabric_tables():
    """Ensure the subscription-fabric tables exist before any /api/fabric request."""
    from hushh_mcp.services.fabric_grant_service import get_fabric_grant_service
    from hushh_mcp.services.fabric_request_service import get_fabric_request_service

    try:
        await get_fabric_grant_service().ensure_table()
        await get_fabric_request_service().ensure_table()
    except Exception as exc:
        if _require_database_on_startup():
            logger.critical(
                "startup.fabric_tables_failed environment=%s reason=%s",
                _environment(),
                exc,
            )
            raise
        logger.warning(
            "startup.fabric_tables_skipped environment=%s reason=%s",
            _environment(),
            exc,
        )


@app.on_event("startup")
@_shared_worker
async def startup_market_insights_refresh():
    """Schedule market warming without holding the HTTP listener hostage."""

    async def _warm_then_refresh() -> None:
        await warm_market_insights_startup_once()
        start_market_insights_background_refresh()

    _track_startup_background_task(
        asyncio.create_task(_warm_then_refresh(), name="market-insights-startup-warm")
    )


@app.on_event("startup")
@_shared_worker
async def startup_gmail_receipts_sync():
    """Start Gmail catch-up/watch renewal loop for configured runtimes."""
    if pod_mode():
        logger.info("startup.gmail_receipts_sync_skipped reason=pod_mode")
        return
    start_gmail_receipts_background_sync()


@app.on_event("shutdown")
async def shutdown_gmail_receipts_sync():
    """Stop Gmail catch-up/watch renewal loop."""
    await shutdown_gmail_receipts_background_sync()


@app.on_event("shutdown")
async def shutdown_email_delivery_queue():
    """Stop queued outbound email worker tasks."""
    await shutdown_email_delivery_queue_service()


@app.on_event("shutdown")
async def shutdown_kai_retention():
    """Release the shared analyze manager's expiry worker and pooled market HTTP clients."""
    from api.routes.finance.stream import shutdown_analyze_run_retention
    from hushh_mcp.market_data.http_pool import close_pooled_http_clients

    await shutdown_analyze_run_retention()
    await close_pooled_http_clients()


@app.on_event("shutdown")
async def shutdown_magic_discovery():
    from hushh_mcp.services.profile_research_jobs import profile_research_jobs

    await profile_research_jobs.shutdown()
    from hushh_mcp.services.world_model_service import world_model_jobs

    await world_model_jobs.shutdown()
    from hushh_mcp.services.world_model_notifications import world_model_notification_worker

    await world_model_notification_worker.stop()


@app.on_event("startup")
@_shared_worker
async def startup_magic_discovery_retention():
    from hushh_mcp.services.profile_research_jobs import profile_research_jobs

    profile_research_jobs.start_retention()
    from hushh_mcp.services.world_model_service import world_model_jobs

    world_model_jobs.start_retention()
    from hushh_mcp.services.world_model_notifications import world_model_notification_worker

    world_model_notification_worker.start()


# ============================================================================
# RUN
# ============================================================================


def _require_debug_access() -> None:
    if _is_production():
        raise HTTPException(status_code=404, detail="Not found")


@app.get("/debug/diagnostics", tags=["Debug"])
async def diagnostics():
    """List all registered routes to debug 404s."""
    _require_debug_access()
    routes = []
    for route in app.routes:
        if hasattr(route, "path"):
            routes.append(
                {
                    "path": route.path,
                    "name": route.name,
                    "methods": list(route.methods) if route.methods else [],
                }
            )

    return {
        "status": "ok",
        "timestamp": time.time(),
        "routes_count": len(routes),
        "routes": sorted(routes, key=lambda x: x["path"]),
    }


@app.get("/debug/consent-listener", tags=["Debug"])
async def debug_consent_listener():
    """Consent NOTIFY listener status: listener_active, queue_count, notify_received_count.
    Use to confirm the listener is running and that NOTIFY is being received."""
    _require_debug_access()
    from api.consent_listener import get_consent_listener_status

    return get_consent_listener_status()


@app.on_event("startup")
@_shared_worker
async def startup_consent_revocation_worker() -> None:
    """Start the background consent-expiry revocation sweep.

    Registers ConsentRevocationWorker via start_revocation_loop so that
    expired consent records are marked REVOKED in the database automatically.
    The worker is decoupled from the DB through injected async callables so
    the server starts cleanly even when the DB is temporarily unreachable.

    Canonical attach point: hushh_mcp/services/revocation_worker.py
    Integrated by Abdul Gaffar — canonical temporal-consent boundary.
    """
    if pod_mode():
        # The revocation sweep is a shared control-plane singleton; per-user pods
        # must not run it (per-request validate_token() still enforces expiry).
        logger.info("startup.consent_revocation_worker_skipped reason=pod_mode")
        return
    try:
        from hushh_mcp.services.connections_service import ConnectionsService
        from hushh_mcp.services.consent_db import ConsentDBService
        from hushh_mcp.services.revocation_worker import start_revocation_loop

        _db = ConsentDBService()

        async def expire_connection_capabilities() -> int:
            # ConnectionsService is a synchronous SQLAlchemy adapter; preserve
            # FastAPI's event loop while its atomic temporal projection runs.
            return await asyncio.to_thread(ConnectionsService().expire_due_capabilities)

        _track_startup_background_task(
            start_revocation_loop(
                fetch_expired=_db.fetch_expired_consents,
                revoke=_db.mark_consent_revoked,
                expire_capabilities=expire_connection_capabilities,
                interval_seconds=300,
            )
        )
        logger.info("startup.temporal_revocation_worker_registered interval_s=300")
    except Exception as exc:
        # Non-fatal: log and continue — per-request token validation still
        # enforces expiry via validate_token(); the worker is a DB consistency aid.
        logger.warning(
            "startup.consent_revocation_worker_failed reason=%s",
            exc,
        )


from hushh_mcp.services import fleet_sweep_lock  # noqa: E402

# At import, FIRST at shutdown: both sweeps' turns go back within the graceful window.
app.router.on_shutdown.insert(0, fleet_sweep_lock.release_held_turns)


@app.on_event("startup")
@_shared_worker
async def startup_personal_agent_reconcile_worker() -> None:
    """Retry personal-agent provisions that stalled. Nothing did this before.

    WHY A ROW STRANDS IN THE FIRST PLACE
    ------------------------------------
    Provisioning is ``loop.create_task`` around a ``wait_ready`` poll that can run
    150s after the HTTP response was returned. On a CPU-throttled Cloud Run instance
    that task barely progresses and may be evicted outright, leaving the row at
    ``provisioning`` with no host, no error surfaced, and no retry -- because
    ``start_personal_agent_reconcile_loop`` had ZERO callers anywhere in the repo.
    Two customer-facing strings already promised that recovery. This is what makes
    them true.

    THE REAP HALF IS DELIBERATELY INERT
    -----------------------------------
    The worker also reaps idle pods, and that half must not run. Per its own module
    docstring, ``personal_agent_registry`` has no last-activity column and
    ``updated_at`` is never written -- so any idle query would reap on row AGE, and
    tear down a perfectly healthy pod belonging to someone using it daily. So
    ``fetch_idle`` returns nothing and ``reap`` raises if it is ever somehow reached.
    Deleting someone's private agent on a signal we know to be wrong is not a
    trade-off worth making for a sweep whose only benefit is cost.

    Off by default behind ``PERSONAL_AGENT_RECONCILE_ENABLED``, which the worker
    re-reads every pass, so it can be stopped without a redeploy.
    """
    if pod_mode():
        # Pods never sweep (they would race over shared rows); hubs share one fleet turn.
        logger.info("startup.personal_agent_reconcile_skipped reason=pod_mode")
        return
    try:
        from datetime import datetime, timezone

        from hushh_mcp.services import personal_agent_reconcile_worker as reconcile_worker
        from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
        from hushh_mcp.services.pod_standby_sync import sweep_due_standbys

        registry = PersonalAgentRegistryRepo()
        # Long enough that a healthy provision (wait_ready caps at 150s) is never
        # mistaken for a dead one and retried underneath itself.
        _stalled_after_seconds = 600
        # How long a row may sit in 'connecting' before the handshake is declared
        # dead rather than slow: 12x wait_ready's 150s cap, 3x the status route's
        # 600s overdue warning, and >=4 failed key-collection passes at the 300s
        # cadence. Nested deliberately: warn at 600s, fail at 1800s, stop retrying
        # failed rows at 48h.
        _connecting_failed_after_seconds = 1800

        async def fetch_stalled() -> list:
            cutoff = datetime.now(timezone.utc).timestamp() - _stalled_after_seconds
            before = datetime.fromtimestamp(cutoff, tz=timezone.utc).isoformat()
            # `connecting` joins the sweep FOR KEY COLLECTION ONLY -- `retry`
            # below branches on the row's live status and never re-provisions a
            # `connecting` row, which has a LIVE host mid-handshake. This closes
            # the gap the status GET left when it became a pure reader: a row
            # whose pod never heartbeated used to be advanced by the browser's
            # poll, and is now watched here on the 300s cadence instead.
            rows = await registry.fetch_stalled_agents(
                stalled_before=before,
                statuses=("provisioning", "provisioning_failed", "connecting"),
            )
            # A `provisioning_failed` row older than this is a PERMANENT
            # failure wearing a transient costume: the sweep used to retry it
            # forever, re-emitting "setup started again" each pass while (for
            # example) the target project no longer existed (audit finding,
            # 2026-08-21). Past the cap the row keeps its honest failed status,
            # the owner's surfaces say setup did not finish, and a fresh
            # attempt through the app resets the clock by rewriting the row.
            permanent_cutoff = datetime.now(timezone.utc).timestamp() - 48 * 3600
            kept = []
            for row in rows:
                if not str(row.get("user_id") or "").strip():
                    continue
                if str(row.get("status") or "") == "provisioning_failed":
                    raw_created = str(row.get("created_at") or "")
                    try:
                        created_ts = datetime.fromisoformat(
                            raw_created.replace("Z", "+00:00")
                        ).timestamp()
                    except ValueError:
                        created_ts = permanent_cutoff  # unparseable: keep retrying
                    if created_ts < permanent_cutoff:
                        logger.info(
                            "personal_agent.retry_capped hushh_id=%s age_h>48",
                            str(row.get("hushh_id") or "<none>"),
                        )
                        continue
                kept.append(row)
            return [
                reconcile_worker.StalledAgent(
                    user_id=str(row.get("user_id") or ""),
                    hushh_id=str(row.get("hushh_id") or ""),
                    status=str(row.get("status") or ""),
                )
                for row in kept
            ]

        async def retry(user_id: str) -> None:
            # A `connecting` row has a LIVE host waiting on its key push.
            # Re-provisioning it would replace a running service, which is exactly
            # why _STALLED_POD_STATUSES excludes it -- so that case is handled
            # here, as key collection, and returns before the provision path.
            #
            # The probe is best-effort: if the registry read itself fails, fall
            # through to the provision path, whose own phone gate and idempotent
            # upsert are the long-standing safety net. A dead DB must not turn
            # every retry into a no-op -- and provision() re-reads the row anyway.
            try:
                row = await registry.get(user_id)
            except Exception:  # noqa: BLE001 - skip the pass; never provision blind
                # The sweep now also returns `connecting` rows, so an unreadable
                # row might be one whose host is LIVE mid-handshake. Falling
                # through to provision on a failed read would risk replacing a
                # running service to save one 300s pass -- the wrong trade in
                # both directions. Do nothing; the next pass re-reads.
                logger.warning("personal_agent_reconcile.row_read_failed -- skipping this pass")
                return
            if str((row or {}).get("status") or "") == "connecting":
                from hushh_mcp.services.pod_key_collector import refresh_pod_key

                advanced = None
                try:
                    # The sweep MUST use the rotation-aware entry: a rebuilt pod
                    # holds a NEW keypair, and the raw collector's default refuses
                    # to rebind ("a different pod public key is already registered")
                    # -- observed live 2026-08-25: a re-provisioned row could never
                    # leave `connecting`. refresh_pod_key exists precisely so this
                    # call site never has to remember the flag.
                    advanced = await refresh_pod_key(row)
                    logger.info(
                        "personal_agent_reconcile.key_collection user_id_prefix=%s advanced=%s",
                        user_id[:8],
                        advanced or "no",
                    )
                except Exception as exc:  # noqa: BLE001 - next pass retries
                    # Same pinned format as the heartbeat site: the pod and the
                    # reason, never just the class. test_journey_is_traceable
                    # asserts these fields at every site that collects.
                    detail = " ".join(str(exc).split())[:300] or "<no detail>"
                    logger.warning(
                        "personal_agent.key_collection_failed hushh_id=%s service=%s "
                        "err=%s detail=%s",
                        (row or {}).get("hushh_id") or "<none>",
                        (row or {}).get("external_agent_id") or "<none>",
                        type(exc).__name__,
                        detail,
                    )
                if advanced in (None, "connecting"):
                    # The row did not LEAVE connecting this pass. `upsert` stamps
                    # updated_at on every transition and heartbeats never touch it,
                    # so it IS time-in-state -- past the deadline the handshake is
                    # declared dead rather than slow, and the row becomes the
                    # 'failed' state the owner's rebuild affordance already renders.
                    raw = str((row or {}).get("updated_at") or "").strip()
                    try:
                        entered = datetime.fromisoformat(raw.replace("Z", "+00:00"))
                    except ValueError:
                        # Unparseable: keep waiting -- the same conservative
                        # direction as the 48h cap.
                        return
                    if entered.tzinfo is None:
                        entered = entered.replace(tzinfo=timezone.utc)
                    waited = (datetime.now(timezone.utc) - entered).total_seconds()
                    if waited >= _connecting_failed_after_seconds:
                        from hushh_mcp.services.personal_agent_registry_repo import (
                            REASON_HANDSHAKE_TIMEOUT,
                        )

                        marked = await registry.mark_provisioning_failed(
                            user_id=user_id,
                            reason=REASON_HANDSHAKE_TIMEOUT,
                            detail=f"no pod key after {int(waited)}s in connecting",
                        )
                        if marked:
                            from hushh_mcp.services.personal_agent_provisioning_service import (
                                FEED_EVENT_FAILED,
                                FEED_REASON_POD_UNRESPONSIVE,
                                record_provisioning_feed_event_safe,
                            )

                            await record_provisioning_feed_event_safe(
                                user_id=user_id,
                                event_type=FEED_EVENT_FAILED,
                                reason=FEED_REASON_POD_UNRESPONSIVE,
                            )
                            logger.error(
                                "personal_agent.handshake_failed hushh_id=%s service=%s "
                                "waited_s=%d -- host Ready but the pod never published "
                                "its key; marked provisioning_failed. Recovery is the "
                                "owner's rebuild affordance.",
                                (row or {}).get("hushh_id") or "<none>",
                                (row or {}).get("external_agent_id") or "<none>",
                                int(waited),
                            )
                return

            if str((row or {}).get("status") or "") == "provisioning_failed":
                failure = ((row or {}).get("backend_metadata") or {}).get("failure") or {}
                if str(failure.get("code") or "") == "handshake_timeout":
                    # Terminal, not retryable: a re-provision heals to the SAME
                    # digest the dead pod already runs, so auto-retry converges on
                    # the same dead boot and would flap the owner's surface
                    # connecting<->failed every ~35 min until the 48h cap. A row
                    # whose NEXT failure happens before a handle exists keeps this
                    # marker too -- acceptable, the owner is already in the
                    # explicit-recovery flow.
                    logger.info(
                        "personal_agent_reconcile.skip reason=handshake_timeout hushh_id=%s",
                        (row or {}).get("hushh_id") or "<none>",
                    )
                    return

            from hushh_mcp.services.actor_identity_service import ActorIdentityService

            identity = ActorIdentityService()
            record = (await identity.get_many([user_id])).get(user_id) or {}
            # Same server-side read the AI-connection gate performs. A retry must
            # never mint an agent against a number nobody proved they hold, and an
            # unverified row is not a retryable state -- it is a different problem.
            if record.get("phone_verified") is not True:
                logger.info("personal_agent_reconcile.skip reason=phone_unverified")
                return
            phone = str(record.get("phone_number") or "").strip()
            if not phone:
                return
            # Construct and call the SAME way every other caller does. This line
            # raised TypeError twice over -- `registry` is a required keyword-only
            # constructor argument, and `provision` is keyword-only -- so the only
            # path that recovers a provision evicted mid-flight failed before
            # doing anything. The worker caught it and counted `retry_failed`,
            # which is why nothing ever surfaced: a retry that always fails and a
            # retry that is never needed produce the same clean logs.
            from hushh_mcp.services.compute_backend import resolve_compute_backend
            from hushh_mcp.services.personal_agent_provisioning_service import (
                PersonalAgentProvisioningService,
            )
            from hushh_mcp.services.personal_agent_registry_repo import (
                PersonalAgentRegistryRepo,
            )

            service = PersonalAgentProvisioningService(
                registry=PersonalAgentRegistryRepo(),
                backend=resolve_compute_backend(),
            )
            await service.provision(user_id=user_id, phone_e164=phone)

        async def fetch_idle(_idle_since) -> list:
            # See the docstring: no truthful idleness source exists in the schema.
            return []

        async def reap(external_agent_id: str) -> None:
            raise AssertionError(
                "idle reap is not wired: personal_agent_registry has no activity "
                f"column, so any candidate is age-based ({external_agent_id[:8]}…)"
            )

        # The image-upgrade sweep. The hub's HUSSH_ONE_POD_IMAGE is set by the deploy
        # that built it, so "hub at sha X, pods at sha X" is the invariant this keeps:
        # until it existed a hub deploy left every running pod on whatever image it
        # was born with (the founder's first BYOC pod, 2026-09-02, five commits behind).
        def _upgrade_service():
            from hushh_mcp.services.compute_backend import resolve_compute_backend
            from hushh_mcp.services.personal_agent_provisioning_service import (
                PersonalAgentProvisioningService,
            )
            from hushh_mcp.services.personal_agent_registry_repo import (
                PersonalAgentRegistryRepo,
            )

            return PersonalAgentProvisioningService(
                registry=PersonalAgentRegistryRepo(),
                backend=resolve_compute_backend(),
            )

        def _current_pod_image() -> str:
            return str(os.environ.get("HUSSH_ONE_POD_IMAGE") or "").strip()

        async def fetch_stale() -> list:
            from hushh_mcp.services.personal_agent_provisioning_service import running_image
            from hushh_mcp.services.personal_agent_reconcile_worker import StalePod

            current = _current_pod_image()
            if not current:
                return []
            rows = await _upgrade_service().list_upgrade_candidates(current_image=current)
            return [
                StalePod(
                    user_id=str(r.get("user_id") or ""),
                    hushh_id=str(r.get("hushh_id") or ""),
                    image=running_image(r) or "",
                )
                for r in rows
                if r.get("user_id")
            ]

        async def upgrade(user_id: str) -> None:
            await _upgrade_service().upgrade_pod(
                user_id=user_id, current_image=_current_pod_image()
            )

        # The owner-existence sweep. Account deletion through the app erases the
        # database first and the Firebase identity last, so it never leaves this
        # shape behind; an identity deleted out of band (console, a hand-swept test
        # account) does, and the pod it leaves keeps billing with nobody able to
        # sign in and release it. The worker owns the caution (two-pass
        # confirmation, the mass-absence breaker); these three callables own the
        # facts: which owners exist, and the account route's own erasure.
        async def fetch_orphan_candidates() -> list:
            from hushh_mcp.services.personal_agent_reconcile_worker import OrphanCandidate
            from hushh_mcp.services.personal_agent_registry_repo import (
                PersonalAgentRegistryRepo,
            )

            rows = await PersonalAgentRegistryRepo().fetch_owner_rows()
            return [
                OrphanCandidate(
                    user_id=str(r.get("user_id") or ""),
                    hushh_id=str(r.get("hushh_id") or ""),
                    status=str(r.get("status") or ""),
                )
                for r in rows
                if r.get("user_id")
            ]

        async def owner_exists(user_id: str):
            # True / False / None. Only Firebase's own "no such user" (or an
            # explicitly retired/unbacked replacement generation) is a False; a
            # timeout, an outage, a DB/schema problem or a credential problem is
            # None, and the worker never acts on None. Re-enrolled accounts carry
            # an application owner_id (`acct_<32-hex>`) mapped via
            # AccountGenerationService.firebase_identity_for_owner; querying
            # Firebase directly with `acct_...` falsely treated live owners as
            # deleted orphans.
            from firebase_admin import auth as firebase_auth

            from api.utils.firebase_admin import get_firebase_auth_app
            from hushh_mcp.services.account_generation_service import (
                AccountGenerationRefused,
                AccountGenerationService,
            )

            try:
                firebase_uid = await asyncio.wait_for(
                    asyncio.to_thread(
                        AccountGenerationService.firebase_identity_for_owner,
                        user_id,
                    ),
                    timeout=5.0,
                )
            except AccountGenerationRefused as refused:
                if str(refused) in {"account_retired", "generation_binding_missing"}:
                    return False
                logger.warning(
                    "personal_agent_reconcile.owner_generation_unavailable reason=%s",
                    str(refused),
                )
                return None
            except Exception as exc:  # noqa: BLE001 - unknown is a first-class answer here
                logger.warning(
                    "personal_agent_reconcile.owner_generation_lookup_failed error=%s",
                    type(exc).__name__,
                )
                return None

            try:
                firebase_app = get_firebase_auth_app()
                await asyncio.wait_for(
                    asyncio.to_thread(firebase_auth.get_user, firebase_uid, app=firebase_app),
                    timeout=3.0,
                )
                return True
            except firebase_auth.UserNotFoundError:
                return False
            except Exception as exc:  # noqa: BLE001 - unknown is a first-class answer here
                logger.warning(
                    "personal_agent_reconcile.owner_lookup_unavailable error=%s",
                    type(exc).__name__,
                )
                return None

        async def erase_orphan(user_id: str) -> None:
            # The account route's own cascade: user-keyed tables, the pod, the
            # substrate teardown where the lane allows it, the HusshID tombstone.
            # An orphan must leave behind exactly what a person's own deletion
            # leaves behind, so this is that code path and not a parallel one.
            from hushh_mcp.services.account_service import AccountService

            result = await AccountService().delete_account(user_id)
            if not (result or {}).get("success"):
                code = (result or {}).get("error_code") or (result or {}).get("error")
                raise RuntimeError(f"account erasure incomplete: {code or 'unknown'}")

        task = reconcile_worker.start_personal_agent_reconcile_loop(
            fetch_stalled=fetch_stalled,
            retry=retry,
            fetch_idle=fetch_idle,
            reap=reap,
            interval_seconds=300,
            fetch_stale=fetch_stale,
            upgrade=upgrade,
            fetch_orphan_candidates=fetch_orphan_candidates,
            owner_exists=owner_exists,
            erase_orphan=erase_orphan,
            sync_standbys=sweep_due_standbys,
            sweep_lock=fleet_sweep_lock.PERSONAL_AGENT_RECONCILE,
        )
        if task is None:
            logger.info("startup.personal_agent_reconcile_off flag=disabled")
            return
        _track_startup_background_task(task)
        logger.info("startup.personal_agent_reconcile_registered interval_s=300 fleet_lock=on")
    except Exception as exc:  # noqa: BLE001 - a missing sweep must not stop the server
        logger.warning("startup.personal_agent_reconcile_failed reason=%s", type(exc).__name__)


@app.on_event("startup")
@_shared_worker
async def startup_pod_liveness_worker() -> None:
    """Observe whether pods are alive. Nothing did this before either.

    WHY THIS MATTERS MORE THAN IT LOOKS
    -----------------------------------
    ``start_liveness_loop`` had ZERO callers anywhere in the repo -- its only
    occurrence was its own definition -- so the whole observe -> confirm -> heal
    ladder was unreachable. That is why ``personal_agent_registry.health_state``
    has exactly one writer in practice: the pod's own heartbeat, which can only
    ever say ``healthy``. Every other verdict -- ``sleeping``, ``degraded``,
    ``unreachable`` -- had no producer at all, so a UI showing four states would
    have been showing three that cannot occur.

    Confirmed against Cloud Logging: zero ``pod_liveness`` entries in
    ``hushh-pda-dev`` since 2026-07-01.

    HEALING STAYS OFF
    -----------------
    This attaches the OBSERVER only. ``HUSSH_POD_AUTOHEAL_ENABLED`` still
    defaults False, so a confirmed-dead pod is recorded and left alone rather
    than replaced. Observation is safe and immediately useful -- it makes the
    health column mean something for the first time -- while healing deletes and
    recreates a person's agent, and that should not switch itself on in the same
    change that first makes the sweep run. Ship the eyes before the hands.

    Both flags are re-read every pass, so either half can be stopped without a
    redeploy.
    """
    if pod_mode():
        # Pods never sweep; hubs share one fleet turn: one probe per interval, fleet-wide.
        logger.info("startup.pod_liveness_skipped reason=pod_mode")
        return
    try:
        from hushh_mcp.services import pod_liveness_adapters  # noqa: PLC0415
        from hushh_mcp.services.pod_liveness_worker import start_liveness_loop  # noqa: PLC0415

        seams = pod_liveness_adapters.build_liveness_seams()
        loop = start_liveness_loop(**seams, sweep_lock=fleet_sweep_lock.POD_LIVENESS)
        task = asyncio.create_task(loop)
        _track_startup_background_task(task)
        logger.info("startup.pod_liveness_registered interval_s=120 heal=flag_gated fleet_lock=on")
    except Exception as exc:  # noqa: BLE001 - a missing sweep must not stop the server
        logger.warning("startup.pod_liveness_failed reason=%s", type(exc).__name__)


@app.on_event("startup")
@_shared_worker
async def startup_umbrella_cell_replenisher_worker() -> None:
    """Maintain Dev Umbrella Cell warm standby headroom under strict zero-idle cost bounds."""
    if pod_mode():
        logger.info("startup.umbrella_cell_replenisher_skipped reason=pod_mode")
        return
    try:
        from hushh_mcp.services.umbrella_cell_replenisher import (  # noqa: PLC0415
            start_umbrella_cell_replenisher_loop,
        )

        task = start_umbrella_cell_replenisher_loop(
            interval_seconds=180.0,
            initial_delay_seconds=15.0,
            sweep_lock=fleet_sweep_lock.UMBRELLA_CELL_REPLENISH,
        )
        if task is None:
            logger.info("startup.umbrella_cell_replenisher_off reason=lane_or_flag")
            return
        _track_startup_background_task(task)
        logger.info("startup.umbrella_cell_replenisher_registered interval_s=180 fleet_lock=on")
    except Exception as exc:  # noqa: BLE001 - a missing sweep must not stop the server
        logger.warning("startup.umbrella_cell_replenisher_failed reason=%s", type(exc).__name__)


@app.on_event("startup")
@_shared_worker
async def startup_source_pod_retirement_worker() -> None:
    """Enforce Dev 3-day two-key source-pod retirement (grace expiry + owner confirmation)."""
    if pod_mode():
        logger.info("startup.source_pod_retirement_skipped reason=pod_mode")
        return
    try:
        from hushh_mcp.services.source_pod_retirement import (  # noqa: PLC0415
            start_source_pod_retirement_loop,
        )

        task = start_source_pod_retirement_loop(
            interval_seconds=600.0,
            initial_delay_seconds=30.0,
            sweep_lock=fleet_sweep_lock.SOURCE_POD_RETIREMENT,
        )
        if task is None:
            logger.info("startup.source_pod_retirement_off reason=lane_or_flag")
            return
        _track_startup_background_task(task)
        logger.info("startup.source_pod_retirement_registered interval_s=600 fleet_lock=on")
    except Exception as exc:  # noqa: BLE001 - a missing sweep must not stop the server
        logger.warning("startup.source_pod_retirement_failed reason=%s", type(exc).__name__)


@app.on_event("startup")
@_shared_worker
async def startup_account_deletion_cleanup_worker() -> None:
    """Retry durable Firebase identity cleanup intents after account erasure."""
    if pod_mode():
        logger.info("startup.account_deletion_cleanup_skipped reason=pod_mode")
        return
    try:
        from hushh_mcp.services.account_deletion_lifecycle_service import (
            start_account_deletion_cleanup_loop,
        )

        _track_startup_background_task(start_account_deletion_cleanup_loop())
        logger.info("startup.account_deletion_cleanup_worker_registered interval_s=60")
    except Exception as exc:
        logger.warning(
            "startup.account_deletion_cleanup_worker_failed reason=%s",
            type(exc).__name__,
        )
        if _is_production():
            raise


@app.on_event("startup")
@_shared_worker
async def startup_push_workers() -> None:
    from hushh_mcp.services.push_serving import requires_traffic, supervise

    async def start() -> None:
        await startup_feed_attention_push_worker()
        await startup_circle_chat_push_worker()
        await startup_direct_message_push_worker()
        await startup_system_push_worker()

    if not requires_traffic():
        await start()
    elif os.getenv("ONE_BACKGROUND_PUSH_DISABLED") == "false":
        _track_startup_background_task(
            asyncio.create_task(supervise(start), name="push-serving-observer")
        )


async def startup_feed_attention_push_worker() -> None:
    """Generic, capped pushes for notable feed rows. Off unless explicitly enabled."""
    try:
        from hushh_mcp.services.feed_attention_push import (
            ENABLE_ENV,
            SWEEP_INTERVAL_SECONDS,
            feed_attention_enabled,
            start_feed_attention_loop,
        )

        if not feed_attention_enabled():
            logger.info("startup.feed_attention_push_worker_disabled env=%s", ENABLE_ENV)
            return
        _track_startup_background_task(start_feed_attention_loop())
        logger.info(
            "startup.feed_attention_push_worker_registered interval_s=%s",
            int(SWEEP_INTERVAL_SECONDS),
        )
    except Exception as exc:
        # A wake-up aid only: the Feed itself stays authoritative without it.
        logger.warning(
            "startup.feed_attention_push_worker_failed reason=%s",
            type(exc).__name__,
        )


async def startup_circle_chat_push_worker() -> None:
    from hushh_mcp.services.omnichannel_notification_engine import background_push_disabled

    if background_push_disabled():
        logger.info("startup.circle_chat_push_worker_disabled dark_stage_or_disabled=true")
        return
    from hushh_mcp.services.circle_chat_notifications import run_circle_chat_push_worker

    _track_startup_background_task(
        asyncio.create_task(run_circle_chat_push_worker(), name="circle-chat-push")
    )


async def startup_direct_message_push_worker() -> None:
    from hushh_mcp.services.omnichannel_notification_engine import background_push_disabled

    if background_push_disabled():
        logger.info("startup.direct_message_push_worker_disabled dark_stage_or_disabled=true")
        return
    from hushh_mcp.services.direct_message_notifications import run_direct_message_push_worker

    _track_startup_background_task(
        asyncio.create_task(run_direct_message_push_worker(), name="direct-message-push")
    )


async def startup_system_push_worker() -> None:
    from hushh_mcp.services.omnichannel_notification_engine import background_push_disabled

    if background_push_disabled():
        logger.info("startup.system_push_worker_disabled dark_stage_or_disabled=true")
        return
    from hushh_mcp.services.system_push_delivery import run_system_push_worker

    _track_startup_background_task(
        asyncio.create_task(run_system_push_worker(), name="system-push")
    )


@app.on_event("startup")
@_shared_worker
async def startup_scheduled_mail_drain_worker() -> None:
    from hushh_mcp.services.gmail_scheduled_drain import start_scheduled_mail_drain_loop

    try:
        task = await start_scheduled_mail_drain_loop()
        if task is not None:
            _track_startup_background_task(task)
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "startup.scheduled_mail_drain_worker_failed reason=%s",
            type(exc).__name__,
        )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8000, access_log=False)  # noqa: S104  # nosec B104 # dev-only __main__ run; prod serves via gunicorn in a Cloud Run container
