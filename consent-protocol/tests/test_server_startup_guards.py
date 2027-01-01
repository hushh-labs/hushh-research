from __future__ import annotations

import asyncio
import logging
import pathlib
import re
from unittest.mock import AsyncMock, Mock

import pytest

import server
from api import database_listener_lifecycle as listener_lifecycle


@pytest.mark.parametrize(
    "integration",
    [
        "WORKOS_SSO_ENABLED",
        "WORKOS_WEBHOOK_SECRET",
        "HUSSH_TECH_CLIENT_ENABLED",
    ],
)
def test_generation_activation_cannot_withdraw_existing_identity_integrations(
    monkeypatch, integration
):
    for name in ("WORKOS_SSO_ENABLED", "WORKOS_WEBHOOK_SECRET", "HUSSH_TECH_CLIENT_ENABLED"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv(integration, "true")
    monkeypatch.setenv("ACCOUNT_GENERATION_ADMISSION_ENABLED", "false")
    asyncio.run(server.startup_one_runtime_dependency_guard())
    monkeypatch.setenv("ACCOUNT_GENERATION_ADMISSION_ENABLED", "true")
    if integration == "HUSSH_TECH_CLIENT_ENABLED":
        with pytest.raises(
            RuntimeError, match="account_generation_identity_integration_not_qualified"
        ):
            asyncio.run(server.startup_one_runtime_dependency_guard())
    else:
        asyncio.run(server.startup_one_runtime_dependency_guard())
    monkeypatch.delenv(integration)
    asyncio.run(server.startup_one_runtime_dependency_guard())


class _FakeConn:
    def __init__(self, rows: list[dict[str, str]]) -> None:
        self._rows = rows

    async def fetch(self, *_args, **_kwargs):
        return self._rows


class _AcquireContext:
    def __init__(self, conn: _FakeConn) -> None:
        self._conn = conn

    async def __aenter__(self) -> _FakeConn:
        return self._conn

    async def __aexit__(self, exc_type, exc, tb) -> bool:
        return False


class _FakePool:
    def __init__(self, rows: list[dict[str, str]]) -> None:
        self._rows = rows

    def acquire(self) -> _AcquireContext:
        return _AcquireContext(_FakeConn(self._rows))


def test_schema_guard_warns_and_continues_when_db_is_offline_in_development(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    async def _failing_get_pool():
        raise ConnectionRefusedError("db offline")

    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.delenv("REQUIRE_DATABASE_ON_STARTUP", raising=False)
    monkeypatch.setattr("db.connection.get_pool", _failing_get_pool)

    with caplog.at_level(logging.WARNING):
        asyncio.run(server.startup_required_schema_guard())

    assert "startup.required_schema_guard_skipped" in caplog.text


def test_schema_guard_still_fails_when_db_is_offline_in_production(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    async def _failing_get_pool():
        raise ConnectionRefusedError("db offline")

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.delenv("REQUIRE_DATABASE_ON_STARTUP", raising=False)
    monkeypatch.setattr("db.connection.get_pool", _failing_get_pool)

    with caplog.at_level(logging.CRITICAL):
        with pytest.raises(ConnectionRefusedError, match="db offline"):
            asyncio.run(server.startup_required_schema_guard())

    assert "startup.required_schema_guard_db_unavailable" in caplog.text


def test_schema_guard_override_can_force_strict_startup_in_development(
    monkeypatch: pytest.MonkeyPatch,
):
    async def _failing_get_pool():
        raise ConnectionRefusedError("db offline")

    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("REQUIRE_DATABASE_ON_STARTUP", "true")
    monkeypatch.setattr("db.connection.get_pool", _failing_get_pool)

    with pytest.raises(ConnectionRefusedError, match="db offline"):
        asyncio.run(server.startup_required_schema_guard())


def test_schema_guard_still_fails_when_required_tables_are_missing(
    monkeypatch: pytest.MonkeyPatch,
):
    available_tables = [
        {"table_name": table_name}
        for table_name in server.REQUIRED_RUNTIME_TABLES
        if table_name != "runtime_persona_state"
    ]

    async def _fake_get_pool():
        return _FakePool(available_tables)

    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("REQUIRE_DATABASE_ON_STARTUP", "false")
    monkeypatch.setattr("db.connection.get_pool", _fake_get_pool)

    with pytest.raises(
        RuntimeError, match="Required runtime tables are missing: runtime_persona_state"
    ):
        asyncio.run(server.startup_required_schema_guard())


def test_market_warmup_does_not_block_http_startup(monkeypatch: pytest.MonkeyPatch):
    """External market calls must not delay the app becoming reachable."""

    scheduled: list[object] = []
    tracked: list[object] = []

    def _capture_task(coro, *, name: str):
        assert name == "market-insights-startup-warm"
        scheduled.append(coro)
        return object()

    monkeypatch.setattr(server.asyncio, "create_task", _capture_task)
    monkeypatch.setattr(server, "_track_startup_background_task", tracked.append)

    asyncio.run(server.startup_market_insights_refresh())

    assert len(scheduled) == 1
    assert len(tracked) == 1
    scheduled[0].close()


@pytest.mark.asyncio
@pytest.mark.feature_auth_reliability
@pytest.mark.trace_loop
async def test_hub_startup_retains_ownership_of_every_database_listener(monkeypatch):
    from api import consent_listener, pod_lifecycle_listener, referral_listener

    async def dormant():
        await asyncio.Event().wait()

    monkeypatch.setattr(server, "pod_mode", lambda: False)
    monkeypatch.setattr(listener_lifecycle, "_STARTUP_BACKGROUND_TASKS", set())
    monkeypatch.setattr(listener_lifecycle, "_DATABASE_LISTENER_TASKS", set())
    monkeypatch.setattr(consent_listener, "run_consent_listener", dormant)
    monkeypatch.setattr(referral_listener, "run_referral_listener", dormant)
    monkeypatch.setattr(pod_lifecycle_listener, "run_pod_lifecycle_listener", dormant)
    tasks = []
    try:
        unrelated = asyncio.create_task(dormant())
        server._track_startup_background_task(unrelated)
        await server.startup_consent_listener()
        await server.startup_pod_lifecycle_listener()
        tasks = list(listener_lifecycle._STARTUP_BACKGROUND_TASKS)
        assert len(tasks) == 4
        assert len(listener_lifecycle._DATABASE_LISTENER_TASKS) == 3
        await server.shutdown_database_listeners()
        assert not unrelated.done()
        assert listener_lifecycle._STARTUP_BACKGROUND_TASKS == {unrelated}
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    assert not listener_lifecycle._STARTUP_BACKGROUND_TASKS
    assert not listener_lifecycle._DATABASE_LISTENER_TASKS


@pytest.mark.asyncio
@pytest.mark.feature_auth_reliability
@pytest.mark.trace_loop
async def test_listener_shutdown_reports_a_cleanup_that_did_not_settle(monkeypatch, caplog):
    monkeypatch.setattr(listener_lifecycle, "_STARTUP_BACKGROUND_TASKS", set())
    monkeypatch.setattr(listener_lifecycle, "_DATABASE_LISTENER_TASKS", set())
    monkeypatch.setattr(listener_lifecycle, "_DATABASE_LISTENER_SHUTDOWN_TIMEOUT_SECONDS", 0.01)
    started = asyncio.Event()
    settle = asyncio.Event()

    async def delayed_cleanup():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            await settle.wait()

    task = asyncio.create_task(delayed_cleanup())
    server._track_database_listener_task(task)
    await started.wait()
    try:
        with pytest.raises(RuntimeError, match="cleanup did not complete"):
            await server.shutdown_database_listeners()
        assert "shutdown.database_listeners_incomplete pending=1 failed=0" in caplog.text
        assert task in listener_lifecycle._DATABASE_LISTENER_TASKS
    finally:
        settle.set()
        await asyncio.gather(task, return_exceptions=True)


def test_named_circle_tables_are_required_runtime_dependencies():
    assert {
        "one_location_circles",
        "one_location_circle_memberships",
        "one_location_circle_invite_codes",
        "connection_origins",
        "one_location_circle_member_invites",
    } <= set(server.REQUIRED_RUNTIME_TABLES)


def test_agent_one_profile_and_session_tables_are_runtime_dependencies():
    assert {
        "one_information_request_bundles",
        "one_information_request_items",
        "one_adk_sessions",
    } <= set(server.REQUIRED_RUNTIME_TABLES)


def test_required_runtime_tables_are_live_in_migrations():
    """Every guarded table must still exist after the last migration runs.

    Regression: a long-lived branch merge resurrected `ria_pick_uploads` and
    `ria_pick_upload_rows` here after migration 129 had dropped them. Nothing
    caught it -- both tables are absent from the DB contract, so the predeploy
    schema gate had no opinion -- and the guard raises on startup, so the
    deployed revision never became ready. UAT answered 503 on /health, every
    downstream check failed, and the release rolled itself back.

    A guarded table that no migration creates, or that a later migration drops,
    is not a failing check: it is a backend that cannot boot at all.
    """

    db_dir = pathlib.Path(server.__file__).resolve().parent / "db"
    # Base schema files seed tables that predate the numbered series, so they
    # count as version 0 -- `consent_audit` is created there, not by a migration.
    sources = [
        (0, path.read_text(encoding="utf-8", errors="ignore"))
        for path in (db_dir / "offline_schema.sql", db_dir / "legacy" / "init_legacy_schema.sql")
        if path.exists()
    ]
    migrations = sorted(
        (
            (
                int(path.name.split("_", 1)[0]),
                path.read_text(encoding="utf-8", errors="ignore"),
            )
            for path in (db_dir / "migrations").glob("*.sql")
            if re.match(r"^[0-9]{3,}_", path.name)
        ),
        key=lambda item: item[0],
    )
    assert migrations, "no migrations found; this test cannot verify the guard"

    problems: list[str] = []
    for table in server.REQUIRED_RUNTIME_TABLES:
        created = [
            version
            for version, sql in sources + migrations
            if re.search(
                rf"CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:public\.)?{table}\b",
                sql,
                re.IGNORECASE,
            )
        ]
        # Only numbered migrations can retire a table; a drop in a base schema
        # file is part of that file rebuilding itself, not a retirement.
        dropped = [
            version
            for version, sql in migrations
            if re.search(
                rf"DROP\s+TABLE(?:\s+IF\s+EXISTS)?\s+(?:public\.)?{table}\b",
                sql,
                re.IGNORECASE,
            )
        ]
        if not created:
            problems.append(f"{table}: nothing under db/ creates it")
        elif dropped and max(dropped) > max(created):
            problems.append(
                f"{table}: dropped by migration {max(dropped):03d} after being "
                f"created by migration {max(created):03d}"
            )

    assert not problems, (
        "REQUIRED_RUNTIME_TABLES names tables the schema no longer has, so the "
        "server will refuse to start:\n  " + "\n  ".join(problems)
    )


def test_market_cache_table_startup_warns_and_continues_in_development(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    class _FailingMarketCacheStore:
        async def ensure_table(self):
            raise ConnectionRefusedError("db offline")

    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.delenv("REQUIRE_DATABASE_ON_STARTUP", raising=False)
    monkeypatch.setattr(
        "hushh_mcp.services.market_cache_store.get_market_cache_store_service",
        lambda: _FailingMarketCacheStore(),
    )

    with caplog.at_level(logging.WARNING):
        asyncio.run(server.startup_market_cache_store_table())

    assert "startup.market_cache_store_table_skipped" in caplog.text


def test_market_cache_table_startup_fails_when_database_required(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    class _FailingMarketCacheStore:
        async def ensure_table(self):
            raise ConnectionRefusedError("db offline")

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.delenv("REQUIRE_DATABASE_ON_STARTUP", raising=False)
    monkeypatch.setattr(
        "hushh_mcp.services.market_cache_store.get_market_cache_store_service",
        lambda: _FailingMarketCacheStore(),
    )

    with caplog.at_level(logging.CRITICAL):
        with pytest.raises(ConnectionRefusedError, match="db offline"):
            asyncio.run(server.startup_market_cache_store_table())

    assert "startup.market_cache_store_table_failed" in caplog.text


def test_pkm_scope_validator_warmup_runs_during_startup(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    calls: list[str] = []

    class _FakeScopeGenerator:
        async def prewarm_validator(self):
            calls.append("prewarmed")

    monkeypatch.setattr(
        "hushh_mcp.consent.scope_generator.get_scope_generator",
        lambda: _FakeScopeGenerator(),
    )

    with caplog.at_level(logging.INFO):
        asyncio.run(server.startup_pkm_scope_validator_warmup())

    assert calls == ["prewarmed"]
    assert "startup.pkm_scope_validator_warmed" in caplog.text


def test_pkm_scope_validator_warmup_warns_and_continues(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    class _FailingScopeGenerator:
        async def prewarm_validator(self):
            raise RuntimeError("scope bootstrap failed")

    monkeypatch.setattr(
        "hushh_mcp.consent.scope_generator.get_scope_generator",
        lambda: _FailingScopeGenerator(),
    )

    with caplog.at_level(logging.WARNING):
        asyncio.run(server.startup_pkm_scope_validator_warmup())

    assert "startup.pkm_scope_validator_warmup_failed" in caplog.text


def test_consent_token_verifier_prewarm_runs_during_startup(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    calls: list[str] = []

    monkeypatch.setattr(
        "hushh_mcp.consent.token.prewarm_consent_token_verifier",
        lambda: calls.append("prewarmed"),
    )

    with caplog.at_level(logging.INFO):
        asyncio.run(server.startup_consent_token_verifier_prewarm())

    assert calls == ["prewarmed"]
    assert "startup.consent_token_verifier_prewarmed" in caplog.text


def test_consent_token_verifier_prewarm_warns_and_continues(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    def _failing_prewarm():
        raise RuntimeError("token verifier bootstrap failed")

    monkeypatch.setattr(
        "hushh_mcp.consent.token.prewarm_consent_token_verifier",
        _failing_prewarm,
    )

    with caplog.at_level(logging.WARNING):
        asyncio.run(server.startup_consent_token_verifier_prewarm())

    assert "startup.consent_token_verifier_prewarm_failed" in caplog.text


def test_production_hides_api_docs_and_attaches_owasp_security_headers(
    monkeypatch: pytest.MonkeyPatch,
):
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.testclient import TestClient

    assert "DIAGNOSTICS" not in server.app.title

    cors_mw = next(m for m in server.app.user_middleware if m.cls is CORSMiddleware)
    allowed_headers = {h.lower() for h in cors_mw.kwargs.get("allow_headers", ())}
    assert "*" not in allowed_headers
    assert {
        "authorization",
        "content-type",
        "x-consent-token",
        "x-hussh-chat-key",
        "mcp-session-id",
    } <= allowed_headers

    client = TestClient(server.app, raise_server_exceptions=False)

    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.delenv("ENABLE_PROD_API_DOCS", raising=False)
    for doc_path in ("/docs", "/redoc", "/openapi.json"):
        resp = client.get(doc_path, headers={"x-forwarded-proto": "https"})
        assert resp.status_code == 404, doc_path
        assert resp.headers.get("x-content-type-options") == "nosniff"
        assert resp.headers.get("x-frame-options") == "DENY"
        assert resp.headers.get("referrer-policy") == "strict-origin-when-cross-origin"
        assert resp.headers.get("cache-control") == "no-store"
        assert "camera=()" in (resp.headers.get("permissions-policy") or "")
        assert (
            resp.headers.get("content-security-policy")
            == "default-src 'none'; frame-ancestors 'none'"
        )
        assert (
            resp.headers.get("strict-transport-security") == "max-age=31536000; includeSubDomains"
        )

    # Negative control: non-production still serves interactive docs without default-src 'none'.
    monkeypatch.setenv("ENVIRONMENT", "development")
    dev_docs = client.get("/docs")
    assert dev_docs.status_code == 200
    assert dev_docs.headers.get("content-security-policy") is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("environment", "posture", "starts"),
    [
        ("production", "stage_dark", False),
        ("production", "live", True),
        ("uat", "live", True),
        ("development", "", True),
    ],
)
async def test_shared_cleanup_startup_follows_the_revision(
    monkeypatch, environment, posture, starts
):
    from hushh_mcp.services import account_deletion_lifecycle_service as cleanup

    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("HUSHH_TRAFFIC_POSTURE", posture)
    monkeypatch.setattr(server, "pod_mode", lambda: False)
    task = asyncio.get_running_loop().create_future()
    start = Mock(return_value=task)
    monkeypatch.setattr(cleanup, "start_account_deletion_cleanup_loop", start)
    monkeypatch.setattr(listener_lifecycle, "_STARTUP_BACKGROUND_TASKS", set())
    assert server.startup_account_deletion_cleanup_worker in server.app.router.on_startup
    await server.startup_account_deletion_cleanup_worker()
    assert start.call_count == int(starts)
    assert listener_lifecycle._STARTUP_BACKGROUND_TASKS == ({task} if starts else set())
    task.cancel()
    if environment == "production" and starts:
        start.side_effect = RuntimeError("offline")
        with pytest.raises(RuntimeError, match="offline"):
            await server.startup_account_deletion_cleanup_worker()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("source", "posture"),
    [
        ("deploy-production", "stage_dark"),
        ("deploy-production-phone-rollback", "stage_dark"),
        ("deploy-production-phone-rollback", "phone_fallback_isolated"),
        ("deploy-production", None),
        ("deploy-production", "LIVE"),
    ],
)
async def test_isolated_startup_runs_guards_without_launching_shared_workers(
    monkeypatch, caplog, source, posture
):
    caplog.set_level(logging.INFO, logger=server.__name__)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("TESTING", "false")
    monkeypatch.setenv("HUSHH_DEPLOY_SOURCE", source)
    if posture is None:
        monkeypatch.delenv("HUSHH_TRAFFIC_POSTURE", raising=False)
    else:
        monkeypatch.setenv("HUSHH_TRAFFIC_POSTURE", posture)
    monkeypatch.setenv("ONE_BACKGROUND_PUSH_DISABLED", "false")
    monkeypatch.setattr(server, "pod_mode", lambda: False)
    transport = AsyncMock()
    monkeypatch.setattr(server, "startup_remote_mcp", transport)
    monkeypatch.setattr(
        "hushh_mcp.services.ria_verification.validate_regulated_runtime_configuration", Mock()
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_capability_broker.validate_hub_custody_kms_config",
        lambda: "local",
    )
    for module in (
        "market_cache_store",
        "pwm_service",
        "fabric_grant_service",
        "fabric_request_service",
    ):
        factory = (
            "get_market_cache_store_service" if module == "market_cache_store" else f"get_{module}"
        )
        monkeypatch.setattr(
            f"hushh_mcp.services.{module}.{factory}", Mock(return_value=AsyncMock())
        )
    pool = _FakePool([{"table_name": name} for name in server.REQUIRED_RUNTIME_TABLES])
    monkeypatch.setattr(pool, "get_min_size", lambda: 1, raising=False)
    monkeypatch.setattr(_FakeConn, "fetchval", AsyncMock(return_value=1), raising=False)
    monkeypatch.setattr(
        "hushh_mcp.services.ria_iam_service.RIAIAMService._batch_tables_exist",
        AsyncMock(return_value=set()),
    )
    get_pool = AsyncMock(return_value=pool)
    monkeypatch.setattr("db.connection.get_pool", get_pool)

    tasks = []

    def capture_task(coro, **kwargs):
        tasks.append(coro.__name__)
        coro.close()
        return tasks[-1]

    monkeypatch.setattr(asyncio, "create_task", capture_task)
    tracked = []
    monkeypatch.setattr(server, "_track_startup_background_task", tracked.append)
    monkeypatch.setattr(server, "_track_database_listener_task", tracked.append)
    registered = Mock()
    monkeypatch.setattr(server, "start_gmail_receipts_background_sync", registered)
    monkeypatch.setattr(server, "start_market_insights_background_refresh", registered)
    before = asyncio.all_tasks()
    for handler in server.app.router.on_startup:
        if handler is server.startup_one_runtime_dependency_guard and posture != "stage_dark":
            with pytest.raises(RuntimeError, match="HUSHH_TRAFFIC_POSTURE"):
                await handler()
            continue
        await handler()
    expected = []
    if source == "deploy-production" and posture == "stage_dark":
        expected = [
            "run_consent_listener",
            "run_referral_listener",
            "run_pod_lifecycle_listener",
            "_load_cache",
            "warm_one_turn_path_in_background",
        ]
    assert tasks == tracked == expected
    assert (
        caplog.text.count("startup.worker_skipped worker=startup.account.deletion.cleanup.worker ")
        == 1
    )
    registered.assert_not_called()
    assert not asyncio.all_tasks() - before
    get_pool.assert_awaited()
    transport.assert_awaited_once()

    async def offline():
        raise ConnectionRefusedError("db offline")

    monkeypatch.setattr("db.connection.get_pool", offline)
    monkeypatch.setenv("REQUIRE_DATABASE_ON_STARTUP", "true")
    with pytest.raises(ConnectionRefusedError, match="db offline"):
        await server.startup_required_schema_guard()
