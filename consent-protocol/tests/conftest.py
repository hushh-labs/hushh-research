# tests/conftest.py
"""
BYOK-Compliant Test Fixtures
============================

This module provides shared fixtures for testing that comply with the
BYOK (Bring Your Own Key) security model.

CRITICAL PRINCIPLES:
1. NEVER use production encryption keys in tests
2. All test keys should be dynamically generated
3. Tests should not depend on environment variables for keys
4. Each test should have isolated key material

Usage:
    def test_encryption(test_vault_key):
        encrypted = encrypt_data(data, test_vault_key)
        assert decrypt_data(encrypted, test_vault_key) == data
"""

import os
import re
import sys

import pytest

from hushh_mcp.runtime_settings import clear_runtime_settings_caches

os.environ.setdefault("TESTING", "true")
os.environ.setdefault("APP_SIGNING_KEY", "test_secret_key_for_pytest_only_32chars_min")
os.environ.setdefault(
    "VAULT_DATA_KEY",
    "0000000000000000000000000000000000000000000000000000000000000000",
)

# scripts/run-test-ci.sh runs the manifest under pytest-xdist, and every worker
# process inherits the ONE OFFLINE_DB_PATH the script created. A shared SQLite
# file would let rows one worker writes leak into another worker's assertions,
# so each worker gets its own file beside it (same directory, so the script's
# cleanup still removes it). A test that sets its own path is unaffected.
_XDIST_WORKER = os.environ.get("PYTEST_XDIST_WORKER")
if _XDIST_WORKER and os.environ.get("OFFLINE_DB_PATH"):
    _offline_root, _offline_ext = os.path.splitext(os.environ["OFFLINE_DB_PATH"])
    if not _offline_root.endswith(f".{_XDIST_WORKER}"):
        os.environ["OFFLINE_DB_PATH"] = f"{_offline_root}.{_XDIST_WORKER}{_offline_ext}"

# When run-test-ci.sh parallelizes PostgreSQL contract suites with xdist, it
# provisions one isolated database per worker (`<prefix>gw0..gwN`) while keeping
# ONE_COMMAND_TEST_DATABASE_URL at `command_test` so strict disposable-target
# admission guards stay intact. Connections targeting the shared `command_test`
# database on that local server are transparently routed to this worker's own
# database, eliminating cross-worker schema/extension/DDL catalog races while
# leaving per-test dynamically created databases and coordinated template locks
# untouched.
_PG_WORKER_PASSTHROUGH_MODULES = frozenset(
    {
        "tests.helpers.isolated_postgres",
        "tests.calling_rehearsal",
    }
)
_PG_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost"})
_PSYCOPG2_PY_KWARGS = frozenset({"connection_factory", "cursor_factory", "async_", "async"})


def _parse_pg_port(value: object) -> int | None:
    if value in (None, ""):
        return None
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return -1


def _hosts_all_local(value: object) -> bool:
    if value in (None, ""):
        return True
    if isinstance(value, str):
        parts = [part.strip() for part in value.split(",") if part.strip()]
        return bool(parts) and all(part in _PG_LOCAL_HOSTS for part in parts)
    if isinstance(value, (list, tuple)):
        if not value:
            return True
        return all(isinstance(part, str) and part in _PG_LOCAL_HOSTS for part in value)
    return False


def _ports_all_match(value: object, base_port: int) -> bool:
    if value in (None, ""):
        return True
    if isinstance(value, (list, tuple)):
        if not value:
            return True
        items = list(value)
    elif isinstance(value, str) and "," in value:
        items = [part.strip() for part in value.split(",")]
    else:
        items = [value]
    for item in items:
        if item in (None, ""):
            continue
        parsed = _parse_pg_port(item)
        if parsed != base_port:
            return False
    return True


def _rewrite_psycopg2_connect_args(
    args: tuple,
    kwargs: dict,
    *,
    base_port: int,
    base_db: str,
    worker_db: str,
) -> tuple[tuple, dict]:
    from psycopg2.extensions import make_dsn, parse_dsn

    raw_dsn: str | None = None
    extra_args = args
    if args:
        if args[0] is None:
            extra_args = args[1:]
        elif isinstance(args[0], str):
            raw_dsn = args[0]
            extra_args = args[1:]
        else:
            return args, kwargs
    elif "dsn" in kwargs:
        if kwargs["dsn"] is None:
            raw_dsn = None
        elif isinstance(kwargs["dsn"], str):
            raw_dsn = kwargs["dsn"]
        else:
            return args, kwargs

    py_kwargs = {k: v for k, v in kwargs.items() if k in _PSYCOPG2_PY_KWARGS}
    dsn_kwargs = {
        k: v
        for k, v in kwargs.items()
        if k not in _PSYCOPG2_PY_KWARGS and k != "dsn" and v is not None
    }
    try:
        effective_dsn = (
            make_dsn(raw_dsn, **dsn_kwargs) if raw_dsn is not None else make_dsn(**dsn_kwargs)
        )
        parsed = parse_dsn(effective_dsn)
    except Exception:  # noqa: BLE001 -- preserve malformed or non-libpq inputs untouched.
        return args, kwargs

    eff_host = parsed.get("host")
    eff_port = parsed.get("port")
    eff_db = parsed.get("dbname")
    if _hosts_all_local(eff_host) and _ports_all_match(eff_port, base_port) and eff_db == base_db:
        rewritten_dsn = make_dsn(effective_dsn, dbname=worker_db)
        return (rewritten_dsn, *extra_args), py_kwargs
    return args, kwargs


def _rewrite_asyncpg_connect_args(
    args: tuple,
    kwargs: dict,
    *,
    base_port: int,
    base_db: str,
    worker_db: str,
) -> tuple[tuple, dict]:
    from sqlalchemy.engine import make_url

    raw_dsn: str | None = None
    dsn_in_args = False
    if args:
        if args[0] is None:
            raw_dsn = None
        elif isinstance(args[0], str):
            raw_dsn = args[0]
            dsn_in_args = True
        else:
            return args, kwargs
    elif "dsn" in kwargs:
        if kwargs["dsn"] is None:
            raw_dsn = None
        elif isinstance(kwargs["dsn"], str):
            raw_dsn = kwargs["dsn"]
        else:
            return args, kwargs

    dsn_host: object = None
    dsn_port: object = None
    dsn_db: object = None
    simple_uri_db_matches = False
    if raw_dsn is not None:
        normalized_dsn = (
            raw_dsn.replace("postgresql+psycopg2://", "postgresql://", 1)
            if raw_dsn.startswith("postgresql+psycopg2://")
            else raw_dsn
        )
        parsed_dsn: dict[str, str] | None = None
        try:
            from psycopg2.extensions import parse_dsn

            parsed_dsn = parse_dsn(normalized_dsn)
        except Exception:  # noqa: BLE001 -- fall back to SQLAlchemy URI parser if needed.
            parsed_dsn = None

        if parsed_dsn is not None:
            dsn_host = parsed_dsn.get("host")
            dsn_port = parsed_dsn.get("port")
            dsn_db = parsed_dsn.get("dbname")
            if normalized_dsn.startswith(("postgresql://", "postgres://")):
                try:
                    parsed_url = make_url(normalized_dsn)
                    simple_uri_db_matches = (
                        parsed_url.database == base_db and "dbname" not in parsed_url.query
                    )
                except Exception:  # noqa: BLE001 -- multi-host or libpq URI handled via database kwarg.
                    simple_uri_db_matches = False
        elif normalized_dsn.startswith(("postgresql://", "postgres://")):
            try:
                parsed_url = make_url(normalized_dsn)
                dsn_host = parsed_url.host
                dsn_port = parsed_url.port
                dsn_db = parsed_url.database or parsed_url.query.get("dbname")
                simple_uri_db_matches = (
                    parsed_url.database == base_db and "dbname" not in parsed_url.query
                )
            except Exception:  # noqa: BLE001 -- fall back cleanly on unparseable DSN.
                return args, kwargs
        else:
            return args, kwargs

    eff_host = kwargs["host"] if kwargs.get("host") not in (None, "") else dsn_host
    eff_port = kwargs["port"] if kwargs.get("port") not in (None, "") else dsn_port
    eff_db = kwargs["database"] if kwargs.get("database") not in (None, "") else dsn_db
    if not (
        _hosts_all_local(eff_host) and _ports_all_match(eff_port, base_port) and eff_db == base_db
    ):
        return args, kwargs

    updated = dict(kwargs)
    if kwargs.get("database") not in (None, ""):
        updated["database"] = worker_db
        return args, updated
    if raw_dsn is not None and simple_uri_db_matches:
        rewritten = make_url(raw_dsn).set(database=worker_db).render_as_string(hide_password=False)
        if dsn_in_args:
            return (rewritten, *args[1:]), updated
        updated["dsn"] = rewritten
        return args, updated
    updated["database"] = worker_db
    return args, updated


def _rewrite_worker_pg_connect_args(
    args: tuple,
    kwargs: dict,
    *,
    base_port: int,
    base_db: str,
    worker_db: str,
) -> tuple[tuple, dict]:
    return _rewrite_psycopg2_connect_args(
        args,
        kwargs,
        base_port=base_port,
        base_db=base_db,
        worker_db=worker_db,
    )


def _caller_in_pg_passthrough() -> bool:
    try:
        frame = sys._getframe(2)
    except ValueError:
        return False
    return frame.f_globals.get("__name__", "") in _PG_WORKER_PASSTHROUGH_MODULES


def _install_worker_postgres_db_router(base_url_str: str, worker_db: str) -> bool:
    from sqlalchemy.engine import make_url

    try:
        base_url = make_url(base_url_str)
    except Exception:  # noqa: BLE001 -- fail safe if URL is malformed.
        return False
    if base_url.host not in _PG_LOCAL_HOSTS or base_url.database != "command_test":
        return False
    base_port = base_url.port or 5432
    base_db = base_url.database

    try:
        import psycopg2

        if not getattr(psycopg2.connect, "_hussh_worker_pg_routed", False):
            orig_pg_connect = psycopg2.connect

            def _routed_psycopg2_connect(*args, **kwargs):
                if not _caller_in_pg_passthrough():
                    args, kwargs = _rewrite_psycopg2_connect_args(
                        args,
                        kwargs,
                        base_port=base_port,
                        base_db=base_db,
                        worker_db=worker_db,
                    )
                return orig_pg_connect(*args, **kwargs)

            _routed_psycopg2_connect._hussh_worker_pg_routed = True  # type: ignore[attr-defined]
            psycopg2.connect = _routed_psycopg2_connect
    except ImportError:
        pass

    try:
        import asyncpg

        for attr_name in ("connect", "create_pool"):
            orig_fn = getattr(asyncpg, attr_name, None)
            if orig_fn is None or getattr(orig_fn, "_hussh_worker_pg_routed", False):
                continue

            def _make_routed(original):
                def _routed(*args, **kwargs):
                    if not _caller_in_pg_passthrough():
                        args, kwargs = _rewrite_asyncpg_connect_args(
                            args,
                            kwargs,
                            base_port=base_port,
                            base_db=base_db,
                            worker_db=worker_db,
                        )
                    return original(*args, **kwargs)

                _routed._hussh_worker_pg_routed = True  # type: ignore[attr-defined]
                return _routed

            setattr(asyncpg, attr_name, _make_routed(orig_fn))
    except ImportError:
        pass
    return True


_PG_WORKER_PREFIX = os.environ.get("HUSSH_POSTGRES_WORKER_DB_PREFIX", "")
if (
    _XDIST_WORKER
    and re.fullmatch(r"gw[0-9]+", _XDIST_WORKER)
    and re.fullmatch(r"command_test_w_[0-9a-f]{8}_", _PG_WORKER_PREFIX)
    and os.environ.get("ONE_COMMAND_TEST_DATABASE_URL")
):
    _install_worker_postgres_db_router(
        os.environ["ONE_COMMAND_TEST_DATABASE_URL"],
        f"{_PG_WORKER_PREFIX}{_XDIST_WORKER}",
    )


@pytest.fixture(autouse=True)
def _pod_mode_ends_with_its_test():
    """Importing pod_server turns pod mode on for the whole process.

    Without this, the first test to import it changes what every later test on the
    same worker sees, so results depend on the order the tests run in.
    """
    before = os.environ.get("HUSSH_POD_MODE")
    yield
    if before is None:
        os.environ.pop("HUSSH_POD_MODE", None)
    else:
        os.environ["HUSSH_POD_MODE"] = before


@pytest.fixture
def shared_pending_store(monkeypatch: pytest.MonkeyPatch):
    """Pending connector reviews against an in-memory stand-in for their table."""
    from tests.helpers.pending_calls import install_fake_pending_store

    return install_fake_pending_store(monkeypatch)


@pytest.fixture
def active_account_lifecycle(monkeypatch: pytest.MonkeyPatch):
    """Explicit live-owner oracle; keep real admission and per-test retirements."""
    from hushh_mcp.services.account_deletion_lifecycle_service import (
        AccountDeletionLifecycleService,
    )

    retired_owners: set[str] = set()
    monkeypatch.setattr(
        AccountDeletionLifecycleService,
        "is_tombstoned",
        staticmethod(lambda owner: owner in retired_owners),
    )
    return retired_owners


@pytest.fixture
def shared_hub_owner(monkeypatch: pytest.MonkeyPatch, active_account_lifecycle):
    """Admitted Confidential Sandbox placement for non-chat hub route fixtures."""
    from unittest.mock import AsyncMock

    from hushh_mcp.services import owner_placement_guard

    resolver = AsyncMock(return_value="hussh_pods")
    resolver.retired_owners = active_account_lifecycle
    monkeypatch.setattr(owner_placement_guard, "get_owner_hosting_mode", resolver)
    monkeypatch.setattr(owner_placement_guard, "pod_mode", lambda: False)
    return resolver


@pytest.fixture
def legacy_shared_files_absent(monkeypatch: pytest.MonkeyPatch):
    """Pre-Shared-Files unit fixtures prove absent schema without a live DB.

    Keep the production placement guard. Real storage/race acceptance uses the
    dedicated disposable PostgreSQL fixture instead of this absent-schema port.
    """
    from contextlib import asynccontextmanager

    from hushh_mcp.services.shared_files import registry

    class Connection:
        @asynccontextmanager
        async def transaction(self):
            yield

        async def execute(self, sql, *args):
            assert sql.startswith("SELECT pg_advisory_xact_lock")

        async def fetchval(self, sql):
            assert sql == "SELECT to_regclass('public.shared_files_storage')"
            return None

    class Pool:
        @asynccontextmanager
        async def acquire(self):
            yield Connection()

    async def get_pool():
        return Pool()

    monkeypatch.delenv("HUSSH_SHARED_FILES_ENABLED", raising=False)
    monkeypatch.setattr(registry, "get_pool", get_pool)


@pytest.fixture
def legacy_account_without_shared_files(monkeypatch: pytest.MonkeyPatch):
    """Legacy account SQL inventories contain no provisioned Files resources.

    Real erasure/key fences remain in the dedicated isolated PostgreSQL suite.
    """
    from unittest.mock import AsyncMock

    from hushh_mcp.services.account_service import AccountService

    monkeypatch.setattr(
        AccountService, "_erase_shared_files_if_present", AsyncMock(return_value=None)
    )


def _clear_recent_portfolio_reads() -> None:
    # Only when already imported: the reset must not pull ADK into every test.
    module = sys.modules.get("hushh_mcp.one_adk.native_portfolio_context")
    if module is not None:
        module.clear_recent_device_reads()


@pytest.fixture(autouse=True)
def isolate_runtime_env(monkeypatch: pytest.MonkeyPatch):
    # Local import: hushh_mcp.config resolves APP_SIGNING_KEY at import time,
    # so importing this at module level (before the setdefault calls above
    # run) breaks collection in any environment without a real .env -- e.g. a
    # clean checkout with no dev secrets on disk.
    from hushh_mcp.runtime_settings import _BACKEND_RUNTIME_ENV_MAP
    from hushh_mcp.services.google_maps_service import clear_places_cache
    from hushh_mcp.services.pod_custody_port import clear_pod_log_key_cache

    hydrated_environment = {key: os.environ.get(key) for key in _BACKEND_RUNTIME_ENV_MAP.values()}
    clear_runtime_settings_caches()
    clear_places_cache()
    clear_pod_log_key_cache()
    _clear_recent_portfolio_reads()
    monkeypatch.setenv("TESTING", "true")
    monkeypatch.setenv("APP_SIGNING_KEY", "test_secret_key_for_pytest_only_32chars_min")
    monkeypatch.setenv(
        "VAULT_DATA_KEY",
        "0000000000000000000000000000000000000000000000000000000000000000",
    )
    for key in (
        "FIREBASE_ADMIN_CREDENTIALS_JSON",
        "APP_FRONTEND_ORIGIN",
        "GENAI_GOOGLE_CLOUD_PROJECT",
        "BACKEND_RUNTIME_CONFIG_JSON",
        # Connect Azure hub configuration. An operator's .env (loaded into
        # os.environ by runtime_settings) would otherwise make unit tests mint
        # real Google credentials from whatever ADC is on the machine; tests
        # that need these set them with monkeypatch.
        "HUSSH_AZURE_APP_CLIENT_ID",
        "HUSSH_AZURE_BROKER_SA",
        "HUSSH_AZURE_OAUTH_REDIRECT_URI",
        "HUSSH_POD_IMAGE_READER_SA",
    ):
        monkeypatch.delenv(key, raising=False)
    yield
    # Hydration uses setdefault outside MonkeyPatch. Restore its exported keys
    # after undoing test patches so one test cannot select another test's realm.
    monkeypatch.undo()
    for key, value in hydrated_environment.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value
    clear_runtime_settings_caches()
    clear_places_cache()
    clear_pod_log_key_cache()
    _clear_recent_portfolio_reads()


# ============================================================================
# BYOK Key Fixtures
# ============================================================================


@pytest.fixture
def test_vault_key() -> str:
    """
    Generate a random vault key for testing (BYOK-compliant).

    Returns a 64-character hex string (32 bytes = 256 bits).
    This key is generated fresh for each test and is NOT persisted.

    Usage:
        def test_encryption(test_vault_key):
            encrypted = encrypt_data(plaintext, test_vault_key)
    """
    return os.urandom(32).hex()


@pytest.fixture
def test_vault_key_bytes() -> bytes:
    """
    Generate a random vault key as bytes for testing.

    Returns 32 bytes (256 bits) for use with cryptography libraries.
    """
    return os.urandom(32)


@pytest.fixture
def test_passphrase() -> str:
    """
    Generate a random passphrase for key derivation tests.
    """
    return f"test_passphrase_{os.urandom(8).hex()}"


@pytest.fixture
def test_salt() -> bytes:
    """
    Generate a random salt for key derivation tests.
    """
    return os.urandom(16)


# ============================================================================
# Consent Token Fixtures
# ============================================================================


@pytest.fixture
def mock_consent_token(test_vault_key: str) -> str:
    """
    Generate a valid mock consent token for testing.

    Uses the test APP_SIGNING_KEY environment variable to issue a real token
    that will pass validation in the test environment.
    """
    from hushh_mcp.consent.token import issue_token
    from hushh_mcp.constants import ConsentScope

    return issue_token(
        user_id="test_user_123",
        agent_id="test_agent",
        scope=ConsentScope.VAULT_OWNER,
    ).token


@pytest.fixture
def mock_vault_owner_token() -> str:
    """
    Generate a VAULT_OWNER consent token for testing.
    """
    from hushh_mcp.consent.token import issue_token
    from hushh_mcp.constants import ConsentScope

    return issue_token(
        user_id="test_user_123",
        agent_id="test_agent",
        scope=ConsentScope.VAULT_OWNER,
    ).token


@pytest.fixture
def vault_owner_token_for_user():
    """
    Factory fixture for issuing deterministic VAULT_OWNER bearer tokens in tests.
    """
    from hushh_mcp.consent.token import issue_token
    from hushh_mcp.constants import ConsentScope

    def _issue(user_id: str = "test_user_123", agent_id: str = "test_agent") -> str:
        return issue_token(
            user_id=user_id,
            agent_id=agent_id,
            scope=ConsentScope.VAULT_OWNER,
        ).token

    return _issue


@pytest.fixture
def vault_owner_auth_headers(vault_owner_token_for_user):
    """
    Factory fixture for Authorization headers using VAULT_OWNER tokens.
    """

    def _headers(user_id: str = "test_user_123", agent_id: str = "test_agent") -> dict[str, str]:
        token = vault_owner_token_for_user(user_id=user_id, agent_id=agent_id)
        return {"Authorization": f"Bearer {token}"}

    return _headers


@pytest.fixture
def mock_read_food_token() -> str:
    """
    Generate an attr.food.* consent token for testing.
    """
    from hushh_mcp.consent.scope_helpers import resolve_scope_to_enum
    from hushh_mcp.consent.token import issue_token

    return issue_token(
        user_id="test_user_123", agent_id="food_agent", scope=resolve_scope_to_enum("attr.food.*")
    )


# ============================================================================
# Test User Fixtures
# ============================================================================


@pytest.fixture
def test_user_id() -> str:
    """
    Generate a unique test user ID.
    """
    return f"test_user_{os.urandom(4).hex()}"


@pytest.fixture
def test_agent_id() -> str:
    """
    Generate a unique test agent ID.
    """
    return f"test_agent_{os.urandom(4).hex()}"


# ============================================================================
# Environment Isolation Fixtures
# ============================================================================


@pytest.fixture(autouse=True)
def isolate_test_environment(monkeypatch):
    """
    Ensure tests don't accidentally use production secrets.

    This fixture runs automatically for ALL tests in this directory.
    It sets test-specific environment variables and clears production ones.
    """
    # Keep the canonical runtime keys available for tests that resolve the
    # typed settings layer directly.
    monkeypatch.setenv("APP_SIGNING_KEY", "test_secret_key_for_pytest_only_32chars_min")
    monkeypatch.setenv(
        "VAULT_DATA_KEY",
        "0000000000000000000000000000000000000000000000000000000000000000",
    )
    monkeypatch.setenv("TESTING", "true")


@pytest.fixture
def mock_db_pool():
    """
    Mock database pool for testing without real database connections.
    """
    from unittest.mock import AsyncMock, MagicMock

    mock_pool = MagicMock()
    mock_pool.fetch = AsyncMock(return_value=[])
    mock_pool.fetchrow = AsyncMock(return_value=None)
    mock_pool.execute = AsyncMock(return_value="INSERT 1")
    mock_pool.fetchval = AsyncMock(return_value=None)

    return mock_pool


# ============================================================================
# Encrypted Data Fixtures
# ============================================================================


@pytest.fixture
def sample_encrypted_payload(test_vault_key: str) -> dict:
    """
    Generate a sample encrypted payload for testing.
    """
    from hushh_mcp.vault.encrypt import encrypt_data

    test_data = '{"dietary_restrictions": "vegetarian", "allergies": ["nuts"]}'
    return encrypt_data(test_data, test_vault_key)


@pytest.fixture
def sample_plaintext_data() -> dict:
    """
    Sample plaintext data for encryption tests.
    """
    return {"email": "test@hushh.ai", "preferences": {"category": "food", "frequency": "weekly"}}


# ============================================================================
# TrustLink Fixtures
# ============================================================================


@pytest.fixture
def mock_trust_link(test_user_id: str) -> dict:
    """
    Generate a mock TrustLink for A2A testing.
    """
    from hushh_mcp.trust.link import create_trust_link

    return create_trust_link(
        from_agent="orchestrator",
        to_agent="food_agent",
        scope="attr.food.*",
        signed_by_user=test_user_id,
    )


# ============================================================================
# Async Test Support
# ============================================================================


@pytest.fixture
def event_loop():
    """
    Create an event loop for async tests.
    """
    import asyncio

    loop = asyncio.new_event_loop()
    yield loop
    loop.close()


# ============================================================================
# Test Data Cleanup
# ============================================================================


@pytest.fixture(autouse=True)
def cleanup_revoked_tokens():
    """
    Clear revoked tokens between tests to ensure isolation.
    """
    yield
    # Cleanup after test
    try:
        from hushh_mcp.consent.token import _revoked_tokens

        _revoked_tokens.clear()
    except ImportError:
        pass  # Module not available in all test contexts


@pytest.fixture(autouse=True)
def enabled_chat_history_for_domain_tests(monkeypatch):
    """Exercise write-enabled domain behavior; rollout tests explicitly assert the hold."""
    monkeypatch.setattr("hushh_mcp.services.chat_history_rollout.CHAT_HISTORY_WRITES_ENABLED", True)


# --- Registration-only connector fixture ------------------------------------
# A registration-only contract (config/curated_connector_registrations/<id>.json)
# is the pre-discovery stage of a curated provider: it can register a public
# client but has no tool policy, so it is never a runtime provider. Attio used to
# be the one shipped example, and tests of that mechanism borrowed it. Attio now
# has a reviewed runtime manifest, so those tests use this synthetic provider
# instead. It keeps Attio's real endpoints (a cross-origin authorization server,
# which several registration tests exist to cover) under a different id.
REGISTRATION_ONLY_SPEC = {
    "version": "curated-connector-registration.v1",
    "connectorId": "pendingco",
    "displayName": "Pending Co",
    "description": "Connect Pending Co after setup is complete.",
    "mcpEndpoint": "https://mcp.attio.com/mcp",
    "oauth": {
        "authorizeUrl": "https://app.attio.com/oidc/authorize",
        "tokenUrl": "https://app.attio.com/oidc/token",
        "registrationUrl": "https://app.attio.com/oauth/register",
        "scopes": ["mcp", "offline_access", "openid"],
        "tokenEndpointAuth": "none",
        "clientIdEnv": "PENDINGCO_OAUTH_CLIENT_ID",
    },
    "environments": {
        "uat": {
            "registeredRedirectUris": [
                "https://uat.one.hushh.ai/one/profile/connectors/oauth/return"
            ]
        }
    },
}


@pytest.fixture
def registration_only_provider(tmp_path, monkeypatch):
    """A valid registration-only spec ("pendingco"), isolated to this test.

    Points the registration-spec directory at a temporary one holding only this
    spec, clears the loader caches on the way in and out, and yields the parsed
    spec. The shipped runtime manifests are untouched.
    """
    import json

    from hushh_mcp.services import curated_connector_manifest as manifest_module

    registration_dir = tmp_path / "curated_connector_registrations"
    registration_dir.mkdir()
    (registration_dir / "pendingco.json").write_text(
        json.dumps(REGISTRATION_ONLY_SPEC, indent=2), encoding="utf-8"
    )
    # A context-scoped patch: undoing only this one attribute, never every patch
    # the test body or other fixtures have made through the shared monkeypatch.
    with monkeypatch.context() as scoped:
        scoped.setattr(manifest_module, "REGISTRATION_SPEC_DIR", registration_dir)
        manifest_module.clear_registration_spec_cache()
        spec = manifest_module.get_registration_spec("pendingco")
        assert spec is not None, manifest_module.registration_spec_errors()
        try:
            yield spec
        finally:
            manifest_module.clear_registration_spec_cache()
    manifest_module.clear_registration_spec_cache()


@pytest.fixture
def calendar_participants(monkeypatch):
    """Replace the model calls that read the owner's words with synthetic readers."""
    from hushh_mcp.agents.calendar import participant_intake
    from hushh_mcp.one_adk import choice_answer
    from tests.agents.calendar_participants import Reader, agrees
    from tests.helpers.choice_reader import ChoiceReader

    reader = Reader()
    monkeypatch.setattr(participant_intake, "_ask", reader)
    # The stand-in only sets aside words that are no guest, so a right second look agrees.
    monkeypatch.setattr(participant_intake, "_look_again", agrees)
    monkeypatch.setattr(choice_answer, "_ask", ChoiceReader())
    return reader
