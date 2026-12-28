"""Admission for the explicitly disposable PostgreSQL CI test service."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import sys
from collections.abc import Callable
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4

import asyncpg
import psycopg2
from psycopg2 import sql
from sqlalchemy.engine import URL, make_url

_PG_TARGET_ENV = (
    "PGHOST",
    "PGHOSTADDR",
    "PGPORT",
    "PGSERVICE",
    "PGSERVICEFILE",
    "PGOPTIONS",
    "PGDATABASE",
    "PGUSER",
    "PGPASSWORD",
)
_OTHER_TEST_DATABASES = (
    "ACCOUNT_DELETION_POSTGRES_URL",
    "AUDIT_TEST_DSN",
    "CHAT_CUTOVER_TEST_DATABASE_URL",
    "CONTACT_SYNC_POSTGRES_TEST_URL",
    "EMAIL_AUTH_POLICY_DATABASE_URL",
    "FEED_IDENTITY_POSTGRES_TEST_URL",
    "GOOGLE_OAUTH_TEST_DATABASE_URL",
    "PROFILE_BRIDGE_TEST_DSN",
    "PROFILE_PROJECTION_TEST_DSN",
    "REFERRAL_TEST_DATABASE_URL",
    "SCOPE_COMMERCE_TEST_DSN",
)
_SERVER_IDENTITY = (
    "SELECT current_setting('data_directory'), current_setting('port')::int, "
    "(SELECT system_identifier::text FROM pg_catalog.pg_control_system()), current_user"
)


def _owned_cluster_matches(url: URL) -> bool:
    """Attest a nonstandard local test port against its private server socket.

    This prevents an accidental connection to another local listener. It does
    not defend against a malicious process running as the same operating-system
    user, who can already modify the test checkout and its temporary files.
    """
    manifest_name = os.getenv("ONE_COMMAND_TEST_PG_MANIFEST", "")
    if (
        not manifest_name
        or url.host != "127.0.0.1"
        or not url.port
        or any(os.getenv(name) for name in _PG_TARGET_ENV)
    ):
        return False
    try:
        manifest = Path(manifest_name)
        root = manifest.parent.resolve(strict=True)
        if (
            manifest.is_symlink()
            or manifest.name != "identity.json"
            or not root.name.startswith("hussh-ci-test-pg.")
            or root.parent != Path("/tmp").resolve()  # noqa: S108 -- validate an owned directory; no file is created here.
            or root.stat().st_uid != os.getuid()
            or root.stat().st_mode & 0o077
            or manifest.stat().st_uid != os.getuid()
            or manifest.stat().st_mode & 0o077
            or manifest.stat().st_size > 4096
        ):
            return False
        identity = json.loads(manifest.read_text(encoding="utf-8"))
        data_path, socket_path = root / "data", root / "socket"
        if data_path.is_symlink() or socket_path.is_symlink():
            return False
        data = data_path.resolve(strict=True)
        socket = socket_path.resolve(strict=True)
        pid_lines = (data / "postmaster.pid").read_text(encoding="utf-8").splitlines()
        pid = int(pid_lines[0])
        if (
            identity.get("data_directory") != str(data)
            or identity.get("socket_directory") != str(socket)
            or identity.get("port") != url.port
            or identity.get("pid") != pid
            or pid_lines[1] != str(data)
            or int(pid_lines[3]) != url.port
            or pid_lines[4] != str(socket)
        ):
            return False
        os.kill(pid, 0)
        kwargs = {
            "dbname": "command_test",
            "user": "command_test",
            "password": url.password,
            "port": url.port,
            "connect_timeout": 3,
        }
        observed = []
        for host in (str(socket), "127.0.0.1"):
            with closing(psycopg2.connect(host=host, **kwargs)) as connection:
                with connection.cursor() as cursor:
                    cursor.execute(_SERVER_IDENTITY)
                    observed.append(cursor.fetchone())
        return (
            observed
            == [(str(data), url.port, identity.get("system_identifier"), "command_test")] * 2
        )
    except (OSError, ValueError, KeyError, TypeError, IndexError, psycopg2.Error):
        return False


def is_isolated_command_url(url: URL) -> bool:
    """Accept the standard CI service or an independently attested local test server."""
    if (
        url.drivername not in {"postgresql", "postgresql+psycopg2"}
        or url.host not in {"localhost", "127.0.0.1"}
        or url.database != "command_test"
        or url.username != "command_test"
        or url.query
        or any(os.getenv(name) for name in _PG_TARGET_ENV)
    ):
        return False
    if (
        os.getenv("GITHUB_ACTIONS") == "true"
        and os.getenv("CI") == "true"
        and not os.getenv("ONE_COMMAND_TEST_PG_MANIFEST")
        and url.host == "127.0.0.1"
        and url.port == 5432
    ):
        # GitHub provides a separate test-only database service for this job.
        return True
    return _owned_cluster_matches(url)


async def _async_server_identity(url: URL) -> tuple:
    connection = await asyncpg.connect(
        url.set(drivername="postgresql").render_as_string(hide_password=False), timeout=3
    )
    try:
        return tuple(await connection.fetchrow(_SERVER_IDENTITY))
    finally:
        await connection.close()


def preflight() -> None:
    """Refuse before pytest if drivers select different PostgreSQL servers."""
    if os.getenv("ONE_COMMAND_TEST_PG_MANIFEST") and any(
        os.getenv(name) for name in _OTHER_TEST_DATABASES
    ):
        raise ValueError("Separate database overrides are not admitted in the local core mirror")
    url = make_url(os.environ["ONE_COMMAND_TEST_DATABASE_URL"])
    if not is_isolated_command_url(url):
        raise ValueError("PostgreSQL test target is not an admitted disposable service")
    with closing(
        psycopg2.connect(
            host=url.host,
            port=url.port,
            dbname=url.database,
            user=url.username,
            password=url.password,
            connect_timeout=3,
        )
    ) as connection:
        with connection.cursor() as cursor:
            cursor.execute(_SERVER_IDENTITY)
            sync_identity = cursor.fetchone()
    if sync_identity != asyncio.run(_async_server_identity(url)):
        raise ValueError("PostgreSQL drivers selected different test servers")
    bootstrap_runtime_roles(url.translate_connect_args(database="dbname", username="user"))


def bootstrap_runtime_roles(params) -> None:
    # Also used by direct pytest. Keep the admin connection here so the
    # xdist router preserves the common lock database across all workers.
    with closing(psycopg2.connect(**params, connect_timeout=3)) as admin, admin:
        _ensure_runtime_roles(admin)


def _ensure_runtime_roles(connection) -> None:
    """Serialize cluster-wide bootstrap on the shard's command database."""
    with connection.cursor() as cur:
        cur.execute("SELECT pg_advisory_xact_lock(%s)", (_template_lock_id("runtime_roles"),))
        for role in ("anon", "authenticated", "service_role"):
            cur.execute(
                "SELECT rolcanlogin, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s",
                (role,),
            )
            flags_found = cur.fetchone()
            if flags_found is not None:
                if flags_found != (False, False, role == "service_role"):
                    raise RuntimeError(f"Incompatible disposable cluster role: {role}")
            else:
                flags = "BYPASSRLS" if role == "service_role" else "NOBYPASSRLS"
                cur.execute(
                    sql.SQL("CREATE ROLE {} NOLOGIN {}").format(
                        sql.Identifier(role), sql.SQL(flags)
                    )
                )


@contextmanager
def temporary_role(connection, prefix):
    """Grant access only within the caller's clone, with a unique cluster name."""
    name = _require_safe_identifier(f"{prefix}_{uuid4().hex}")
    ident = sql.Identifier(name)
    with connection.cursor() as cur:
        cur.execute(sql.SQL("CREATE ROLE {} NOLOGIN NOBYPASSRLS").format(ident))
        try:
            yield name
        finally:
            cur.execute(sql.SQL("DROP OWNED BY {}").format(ident))
            cur.execute(sql.SQL("DROP ROLE {}").format(ident))


@contextmanager
def shard_database():
    """Fresh, empty database per fixture. Never fall back on refused admission."""
    with cloned_test_database(
        os.environ["ONE_COMMAND_TEST_DATABASE_URL"],
        template_name="template0",
        clone_name="fixture_" + uuid4().hex,
    ) as url:
        yield url


_SAFE_IDENTIFIER = re.compile(r"^[a-z0-9_]{1,63}$")


def _require_safe_identifier(name: str) -> str:
    if not _SAFE_IDENTIFIER.fullmatch(name):
        raise ValueError(f"Unsafe disposable PostgreSQL identifier: {name!r}")
    return name


def _template_lock_id(template_name: str) -> int:
    digest = hashlib.sha256(f"hushh-tpl:{template_name}".encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big", signed=True)


def ensure_template_database(
    command_url: str | URL,
    template_name: str,
    populate: Callable[[URL], None] | None = None,
) -> str:
    """Create and populate an immutable template database once on an admitted test server."""
    url = make_url(command_url) if isinstance(command_url, str) else command_url
    if not is_isolated_command_url(url):
        raise ValueError("PostgreSQL test target is not an admitted disposable service")
    safe_template = _require_safe_identifier(template_name)
    lock_id = _template_lock_id(safe_template)

    with closing(
        psycopg2.connect(
            host=url.host,
            port=url.port,
            dbname=url.database,
            user=url.username,
            password=url.password,
            connect_timeout=3,
        )
    ) as admin_conn:
        admin_conn.autocommit = True
        with admin_conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_lock(%s)", (lock_id,))
            try:
                cur.execute(
                    "SELECT datistemplate FROM pg_database WHERE datname = %s",
                    (safe_template,),
                )
                row = cur.fetchone()
                if row is not None and row[0]:
                    return safe_template
                if row is not None:
                    cur.execute(
                        sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(
                            sql.Identifier(safe_template)
                        )
                    )
                cur.execute(
                    sql.SQL("CREATE DATABASE {} ENCODING 'UTF8'").format(
                        sql.Identifier(safe_template)
                    )
                )
                if populate is not None:
                    populate(url.set(database=safe_template))
                cur.execute(
                    "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity "
                    "WHERE datname = %s AND pid <> pg_backend_pid()",
                    (safe_template,),
                )
                cur.execute(
                    "SELECT 1 FROM pg_stat_activity WHERE datname = %s LIMIT 1",
                    (safe_template,),
                )
                if cur.fetchone() is not None:
                    raise RuntimeError("Disposable template still has active sessions")
                cur.execute(
                    sql.SQL("ALTER DATABASE {} WITH IS_TEMPLATE TRUE").format(
                        sql.Identifier(safe_template)
                    )
                )
            finally:
                cur.execute("SELECT pg_advisory_unlock(%s)", (lock_id,))
    return safe_template


@contextmanager
def cloned_test_database(
    command_url: str | URL,
    *,
    template_name: str,
    clone_name: str,
    populate_template: Callable[[URL], None] | None = None,
):
    """Clone a disposable test database via CREATE DATABASE ... TEMPLATE and drop on exit."""
    url = make_url(command_url) if isinstance(command_url, str) else command_url
    if not is_isolated_command_url(url):
        raise ValueError("PostgreSQL test target is not an admitted disposable service")
    safe_clone = _require_safe_identifier(clone_name)
    # PostgreSQL ships template0 immutable. No need to create/populate a template
    # for callers that replay their own SQL in each empty test database.
    if template_name == "template0" and populate_template is None:
        safe_template = template_name
    else:
        safe_template = ensure_template_database(url, template_name, populate_template)

    with closing(
        psycopg2.connect(
            host=url.host,
            port=url.port,
            dbname=url.database,
            user=url.username,
            password=url.password,
            connect_timeout=3,
        )
    ) as admin_conn:
        admin_conn.autocommit = True
        with admin_conn.cursor() as cur:
            # A name collision must never evict another worker's live clone.
            cur.execute(
                sql.SQL("CREATE DATABASE {} TEMPLATE {}").format(
                    sql.Identifier(safe_clone),
                    sql.Identifier(safe_template),
                )
            )
    try:
        yield url.set(database=safe_clone)
    finally:
        with closing(
            psycopg2.connect(
                host=url.host,
                port=url.port,
                dbname=url.database,
                user=url.username,
                password=url.password,
                connect_timeout=3,
            )
        ) as cleanup_conn:
            cleanup_conn.autocommit = True
            with cleanup_conn.cursor() as cur:
                cur.execute(
                    sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(
                        sql.Identifier(safe_clone)
                    )
                )


if __name__ == "__main__":
    try:
        preflight()
        print("PostgreSQL test service and driver identity verified.")
    except Exception:  # noqa: BLE001 -- do not leak a malformed URL or credentials on refusal.
        print("PostgreSQL test service preflight refused the configured target.", file=sys.stderr)
        sys.exit(1)
