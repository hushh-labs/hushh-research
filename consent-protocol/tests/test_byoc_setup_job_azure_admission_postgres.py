"""An Azure setup job runs start to recorded under the FULL dev migration chain.

The first live Connect Azure (2026-10-03) was refused at its first write: the
project-grant fence (927) admitted only a Google Cloud project id, and an Azure
job's project_id is a resource group's ARM id. The Azure tests before this one
loaded a partial schema without 927, so they could not see it. This one loads
every parked migration through 951 and drives the real job store and the real
registry publication. A negative control loads the chain WITHOUT 951 and must
be refused, so the test fails if the admission widening is ever lost.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import time
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

from hushh_mcp.services.azure_cloud_publication import record_proven_azure_cloud
from hushh_mcp.services.azure_setup_plan import group_id
from hushh_mcp.services.byoc_setup_job_service import ByocSetupJobRepo, JobSuperseded
from tests.pkm_conformance import postgres_harness
from tests.pkm_conformance.postgres_harness import TempPostgres, _Database, find_pg_bin

psycopg2 = pytest.importorskip("psycopg2")
pytestmark = pytest.mark.skipif(find_pg_bin() is None, reason="local PostgreSQL unavailable")

ROOT = Path(__file__).resolve().parents[1]
PARKED = ROOT / "db/migrations/parked"
OWNER = "synthetic-owner"
HUSHH_ID = "ha1_abcdefghijklmnopqrstuvwxyz234567"
TENANT = "11111111-1111-1111-1111-111111111111"
SUB = "22222222-2222-2222-2222-222222222222"
GROUP = "rg-hussh-one-0123456789abcdef0123"
FIRST = (
    "900_personal_agent_registry.sql", "905_personal_agent_liveness.sql",
    "906_personal_agent_user_cloud.sql", "907_pod_lifecycle_events.sql",
    "908_personal_agent_tombstone_metadata.sql", "911_pod_migration_jobs.sql",
    "912_personal_agent_status_migrating.sql", "914_personal_agent_billing_space_id.sql",
    "916_personal_agent_erasure_admission.sql", "917_personal_agent_provision_admission.sql",
    "909_byoc_setup_jobs.sql",
)  # fmt: skip


class _Client:
    """The ``execute_raw`` surface of the app's DB client, over the temp server."""

    def __init__(self, server: TempPostgres) -> None:
        from sqlalchemy import create_engine

        dbname = getattr(server, "dbname", "postgres")
        self._engine = create_engine(
            f"postgresql+psycopg2://hushh@/{dbname}?host={server.dir}&port={server.port}"
        )

    def execute_raw(self, sql: str, params: dict | None = None) -> SimpleNamespace:
        from sqlalchemy import text

        with self._engine.begin() as conn:
            result = conn.execute(text(sql), params or {})
            rows = [dict(row._mapping) for row in result] if result.returns_rows else []
        return SimpleNamespace(data=rows)

    def table(self, name):
        from db.db_client import TableQuery

        return TableQuery(name, self._engine)


class _ClonedDatabase(_Database):
    """Per-test database cloned from a warm template on a module-scoped server."""

    def __init__(
        self, pool: "_TemplateServerPool", server: TempPostgres, dbname: str, conn
    ) -> None:
        super().__init__(conn)
        self._pool = pool
        self._server = server
        self.dir = server.dir
        self.port = server.port
        self.dbname = dbname
        self._closed = False

    def stop(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if self._conn is not None and not self._conn.closed:
                self._conn.close()
        finally:
            self._pool.drop_database(self._server, self.dbname)


class _TemplateServerPool:
    """Single-owner disposable Postgres cluster handing out cloned test DBs."""

    def __init__(self) -> None:
        self.server: TempPostgres | None = None
        self._recipe_key: str | None = None
        self._admin_conn = None
        self._counter = 0
        self.scoped_depth = 0

    def ensure(self, recipe_key: str, populate) -> None:
        if self.server is not None and self._recipe_key == recipe_key:
            return
        self.release()
        server = TempPostgres()
        admin = None
        try:
            server.start_with_recipe(recipe_key, populate)
            if server._conn is not None and not server._conn.closed:
                server._conn.close()
            server._conn = None
            admin = psycopg2.connect(
                host=server.dir, port=server.port, user="hushh", dbname="template1"
            )
            admin.autocommit = True
        except BaseException:
            try:
                if admin is not None and not admin.closed:
                    admin.close()
            finally:
                server.stop()
            raise
        self.server = server
        self._recipe_key = recipe_key
        self._admin_conn = admin
        self._counter = 0

    def lease(self, recipe_key: str, populate) -> _ClonedDatabase:
        self.ensure(recipe_key, populate)
        assert self.server is not None and self._admin_conn is not None
        self._counter += 1
        dbname = f"t_{self._counter}"
        with self._admin_conn.cursor() as cur:
            cur.execute(f"CREATE DATABASE {dbname} TEMPLATE postgres")
        conn = None
        try:
            conn = psycopg2.connect(
                host=self.server.dir, port=self.server.port, user="hushh", dbname=dbname
            )
            conn.autocommit = True
        except BaseException:
            try:
                if conn is not None and not conn.closed:
                    conn.close()
            finally:
                self.drop_database(self.server, dbname)
            raise
        return _ClonedDatabase(self, self.server, dbname, conn)

    def drop_database(self, server: TempPostgres, dbname: str) -> None:
        if self.server is not server or self._admin_conn is None or self._admin_conn.closed:
            return
        with self._admin_conn.cursor() as cur:
            try:
                cur.execute(f"DROP DATABASE IF EXISTS {dbname} WITH (FORCE)")
            except psycopg2.Error:
                cur.execute(
                    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                    "WHERE datname=%s AND pid <> pg_backend_pid()",
                    (dbname,),
                )
                cur.execute(f"DROP DATABASE IF EXISTS {dbname}")

    def release(self) -> None:
        admin, self._admin_conn = self._admin_conn, None
        server, self.server = self.server, None
        self._recipe_key = None
        try:
            if admin is not None and not admin.closed:
                admin.close()
        finally:
            if server is not None:
                server.stop()


_TEMPLATE_POOL = _TemplateServerPool()


@contextmanager
def module_template_pool_scope():
    _TEMPLATE_POOL.scoped_depth += 1
    try:
        yield _TEMPLATE_POOL
    finally:
        _TEMPLATE_POOL.scoped_depth -= 1
        if _TEMPLATE_POOL.scoped_depth == 0:
            _TEMPLATE_POOL.release()


def release_template_pool() -> None:
    _TEMPLATE_POOL.release()


def lease_template_database(recipe_key: str, populate):
    if _TEMPLATE_POOL.scoped_depth > 0:
        return _TEMPLATE_POOL.lease(recipe_key, populate)
    server = TempPostgres()
    server.start_with_recipe(recipe_key, populate)
    return server


def _server_migration_paths(*, last: int) -> list[Path]:
    paths: list[Path] = [
        ROOT / "db/migrations/201_account_deletion_tombstones.sql",
        PARKED / "915_personal_agent_renewal_authority.sql",
        *(PARKED / name for name in FIRST),
    ]
    for path in sorted(PARKED.glob("*.sql")):
        number = int(path.name.split("_", 1)[0])
        # 944 (chat-history cutover) and 945 (MCP action authority) need chat and
        # action tables this fixture omits; neither touches setup jobs or the registry.
        if 918 <= number <= last and number not in (944, 945):
            paths.append(path)
    return paths


def _recipe_digest(prefix: str, files: list[Path], extra_sql: tuple[str, ...] = ()) -> str:
    digest = hashlib.sha256()
    digest.update(prefix.encode("utf-8"))
    digest.update(b"\0")
    for path in files:
        digest.update(str(path).encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    for statement in extra_sql:
        digest.update(statement.encode("utf-8"))
        digest.update(b"\0")
    return f"{prefix}:{digest.hexdigest()}"


def _server_recipe_key(
    *, last: int, extra_files: tuple[Path, ...] = (), extra_sql: tuple[str, ...] = ()
) -> str:
    files = [
        postgres_harness.PRELUDE,
        ROOT / "db/legacy/init_legacy_schema.sql",
        *_server_migration_paths(last=last),
        *extra_files,
    ]
    return _recipe_digest(f"byoc-setup:{last}", files, extra_sql)


def _populate_server(server: TempPostgres, *, last: int, apply_prelude: bool = True) -> None:
    if apply_prelude:
        server.apply_file(postgres_harness.PRELUDE)
    schema = (ROOT / "db/legacy/init_legacy_schema.sql").read_text()
    table = schema.split("CREATE TABLE IF NOT EXISTS consent_audit (", 1)[1].split(";", 1)[0]
    server.execute("CREATE TABLE IF NOT EXISTS consent_audit (" + table)
    server.execute("CREATE TABLE IF NOT EXISTS actor_profiles (user_id TEXT PRIMARY KEY)")
    for path in _server_migration_paths(last=last):
        server.apply_file(path)


def _canonical_pre420_recipe_key() -> str:
    from db import migrate

    migrations = [
        ROOT / "db/migrations" / name
        for name in migrate.RELEASE_MIGRATION_FILES
        if int(name.split("_", 1)[0]) < 420
    ]
    return _recipe_digest(
        "canonical-pre420", [ROOT / "db/legacy/init_legacy_schema.sql", *migrations]
    )


def _populate_canonical_pre420(server: TempPostgres) -> None:
    import asyncpg

    from db import migrate

    server.execute(
        "CREATE ROLE service_role NOLOGIN BYPASSRLS; "
        "CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN"
    )
    server.apply_file(ROOT / "db/legacy/init_legacy_schema.sql")
    original_release = migrate.release_migration_files
    env_updates = {
        "DB_USER": "hushh",
        "DB_PASSWORD": "synthetic",
        "DB_HOST": "127.0.0.1",
        "DB_PORT": str(server.port),
        "DB_NAME": "postgres",
        "DB_UNIX_SOCKET": server.dir,
        "GCP_PROJECT_ID": "local-schema-qualification",
        "ENVIRONMENT": "test",
        "HUSHH_RELEASE_ENVIRONMENT": "production",
        "HUSHH_MIGRATION_MODE": "replay",
    }
    previous_env = {key: os.environ.get(key) for key in env_updates}
    migrate.release_migration_files = lambda _environment: tuple(
        name for name in migrate.RELEASE_MIGRATION_FILES if int(name.split("_", 1)[0]) < 420
    )
    os.environ.update(env_updates)

    async def initialize():
        pool = await asyncpg.create_pool(
            host=server.dir,
            port=server.port,
            user="hushh",
            database="postgres",
            min_size=1,
            max_size=2,
            command_timeout=60,
        )
        try:
            await migrate.run_init_migration(pool)
        finally:
            await pool.close()

    try:
        asyncio.run(initialize())
    finally:
        migrate.release_migration_files = original_release
        for key, old in previous_env.items():
            if old is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = old


def apply_canonical_env(monkeypatch, server, database: str) -> None:
    from db import migrate

    monkeypatch.setattr(
        migrate,
        "release_migration_files",
        lambda _environment: tuple(
            name for name in migrate.RELEASE_MIGRATION_FILES if int(name.split("_", 1)[0]) < 420
        ),
    )
    for key, value in {
        "DB_USER": "hushh",
        "DB_PASSWORD": "synthetic",
        "DB_HOST": "127.0.0.1",
        "DB_PORT": str(server.port),
        "DB_NAME": database,
        "DB_UNIX_SOCKET": server.dir,
        "GCP_PROJECT_ID": "local-schema-qualification",
        "ENVIRONMENT": "test",
        "HUSHH_RELEASE_ENVIRONMENT": "production",
        "HUSHH_MIGRATION_MODE": "replay",
    }.items():
        monkeypatch.setenv(key, value)


def _server(monkeypatch, *, last: int) -> TempPostgres:
    monkeypatch.setattr(postgres_harness, "MIGRATIONS", [])
    server = TempPostgres()
    if not hasattr(server, "start_with_recipe"):
        try:
            server.start()
            _populate_server(server, last=last, apply_prelude=False)
            return server
        except BaseException:
            server.stop()
            raise
    release_template_pool()
    recipe_key = _server_recipe_key(last=last)
    server.start_with_recipe(recipe_key, lambda cluster: _populate_server(cluster, last=last))
    return server


@pytest.fixture(scope="module", autouse=True)
def _byoc_module_template_pool():
    with module_template_pool_scope():
        yield


def test_failed_schema_setup_closes_its_temporary_database(monkeypatch):
    from unittest.mock import Mock

    failed = RuntimeError("synthetic schema setup failure")
    server = SimpleNamespace(start=Mock(), execute=Mock(side_effect=failed), stop=Mock())
    monkeypatch.setattr(f"{__name__}.TempPostgres", lambda: server)
    with pytest.raises(RuntimeError, match="synthetic schema setup failure"):
        _server(monkeypatch, last=951)
    server.stop.assert_called_once_with()


def test_template_pool_stops_server_if_admin_connect_fails(tmp_path, monkeypatch):
    from unittest.mock import Mock

    server = SimpleNamespace(
        dir=str(tmp_path),
        port=5432,
        _conn=None,
        start_with_recipe=Mock(),
        stop=Mock(),
    )
    monkeypatch.setattr(f"{__name__}.TempPostgres", lambda: server)
    monkeypatch.setattr(
        psycopg2,
        "connect",
        Mock(side_effect=RuntimeError("synthetic admin connect failure")),
    )
    pool = _TemplateServerPool()
    with pytest.raises(RuntimeError, match="synthetic admin connect failure"):
        pool.ensure("synthetic-recipe", lambda _cluster: None)
    server.stop.assert_called_once_with()
    assert pool.server is None
    assert pool._admin_conn is None


@pytest.fixture
def pg(monkeypatch):
    recipe_key = _server_recipe_key(last=951)
    db = lease_template_database(recipe_key, lambda cluster: _populate_server(cluster, last=951))
    try:
        yield db
    finally:
        db.stop()


def _reserved_owner(pg: TempPostgres) -> None:
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status) VALUES (%s,%s,'unprovisioned')",
        (OWNER, HUSHH_ID),
    )


def _start(pg: TempPostgres, project_id: str, job: str = "job-1") -> bool:
    repo = ByocSetupJobRepo(client=_Client(pg))
    return asyncio.run(repo.start(user_id=OWNER, job_id=job, project_id=project_id))


@pytest.mark.parametrize("files_enabled", [False, True])
def test_an_azure_setup_job_runs_from_start_to_recorded(pg, files_enabled):
    _reserved_owner(pg)
    repo = ByocSetupJobRepo(client=_Client(pg))
    group_ref = group_id(SUB, GROUP)

    # The insert the live run was refused at, through the real store.
    assert asyncio.run(
        repo.start(user_id=OWNER, job_id="job-1", project_id=group_ref, files_enabled=files_enabled)
    )
    if not files_enabled:
        asyncio.run(
            repo._guarded_update(
                user_id=OWNER, job_id="job-1", data={"stages": []}, expected_stages=[]
            )
        )
    for stage in ("creating_resource_group", "deploying_agent", "proving"):
        asyncio.run(repo.advance(user_id=OWNER, job_id="job-1", stage=stage))
    asyncio.run(
        record_proven_azure_cloud(
            repo, user_id=OWNER, job_id="job-1", tenant_id=TENANT, subscription_id=SUB,
            resource_group=GROUP, location="eastus2", model_credential_mode="user_azure_mi",
            files_enabled=files_enabled,
        )
    )  # fmt: skip
    asyncio.run(repo.finish(user_id=OWNER, job_id="job-1", status="recorded"))

    [job] = pg.execute("SELECT status, project_id FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))
    assert job == ("recorded", group_ref)
    [row] = pg.execute(
        "SELECT deployment_target, user_cloud_subscription_id, user_cloud_resource_group,"
        " user_cloud_project FROM personal_agent_registry WHERE user_id=%s",
        (OWNER,),
    )
    assert row == ("user_azure", SUB, GROUP, None)
    from hushh_mcp.services.pod_files.selection import selected_for_row

    [stored] = pg.execute(
        "SELECT row_to_json(r) FROM personal_agent_registry r WHERE user_id=%s", (OWNER,)
    )
    assert selected_for_row(stored[0]) is files_enabled
    changed = {**stored[0], "user_cloud_subscription_id": TENANT}
    assert selected_for_row(changed) is False


def test_a_google_cloud_project_is_still_admitted(pg):
    _reserved_owner(pg)
    assert _start(pg, "owner-project-123")


def test_setup_binding_survives_erasure_and_stops_further_cloud_mutations(pg):
    pg.apply_file(PARKED / "961_azure_setup_erasure_binding.sql")
    # An unused migration can roll back; retained bindings below must refuse it.
    pg.apply_file(ROOT / "db/migrations/rollback/961_azure_setup_erasure_binding.rollback.sql")
    pg.apply_file(PARKED / "961_azure_setup_erasure_binding.sql")
    _reserved_owner(pg)
    assert _start(pg, group_id(SUB, GROUP))
    repo = ByocSetupJobRepo(client=_Client(pg))
    intent = {
        "version": 1,
        "jobId": "job-1",
        "hushhId": HUSHH_ID,
        "tenantId": TENANT,
        "subscriptionId": SUB,
        "resourceGroup": GROUP,
        "location": "eastus2",
        "setupNonce": "0" * 16,
    }

    def retain(value, owner=OWNER, job="job-1"):
        return asyncio.run(repo.retain_azure_setup_intent(user_id=owner, job_id=job, intent=value))

    with pytest.raises(JobSuperseded):
        asyncio.run(repo.assert_azure_worker_admitted(user_id=OWNER, job_id="job-1"))
    pg.execute("ALTER TABLE byoc_setup_jobs DISABLE TRIGGER zw_byoc_azure_erasure")
    assert retain(intent) is False
    pg.execute("ALTER TABLE byoc_setup_jobs ENABLE TRIGGER zw_byoc_azure_erasure")
    assert retain(intent) is True and retain(intent) is True
    pg.execute(
        "ALTER TABLE personal_agent_registry DISABLE TRIGGER zz_personal_agent_erasure_registry"
    )
    with pytest.raises(JobSuperseded):
        asyncio.run(repo.assert_azure_worker_admitted(user_id=OWNER, job_id="job-1"))
    pg.execute(
        "ALTER TABLE personal_agent_registry ENABLE TRIGGER zz_personal_agent_erasure_registry"
    )
    for changed in (
        {**intent, "setupNonce": "1" * 16},
        {**intent, "jobId": "job-2"},
        {**intent, "ownerToken": "forbidden"},
        {**intent, "resourceGroup": "foreign"},
    ):
        assert retain(changed) is False
    assert retain(intent, owner="foreign") is False
    asyncio.run(repo.assert_azure_worker_admitted(user_id=OWNER, job_id="job-1"))
    pg.execute("SELECT reserve_personal_agent_erasure(%s,%s)", (OWNER, "attempt-1"))
    assert retain(intent) is False
    with pytest.raises(JobSuperseded):
        asyncio.run(repo.assert_azure_worker_admitted(user_id=OWNER, job_id="job-1"))
    # No job replacement/deletion may discard the original evidence during cleanup.
    for query in (
        "DELETE FROM byoc_setup_jobs WHERE user_id=%s",
        "UPDATE byoc_setup_jobs SET job_id='replacement' WHERE user_id=%s",
    ):
        with pytest.raises(psycopg2.errors.InsufficientPrivilege, match="fenced for erasure"):
            pg.execute(query, (OWNER,))
    stages = pg.execute("SELECT stages FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0]
    assert stages == [{"stage": "azure_setup_intent", "intent": intent}]
    pg.execute("UPDATE byoc_setup_jobs SET status='failed' WHERE user_id=%s", (OWNER,))
    rollback = ROOT / "db/migrations/rollback/961_azure_setup_erasure_binding.rollback.sql"
    with pytest.raises(psycopg2.errors.RaiseException, match="forward recovery"):
        pg.apply_file(rollback)


def test_raw_job_replacement_cannot_race_an_erasure_owner_lock(pg):
    pg.apply_file(PARKED / "961_azure_setup_erasure_binding.sql")
    _reserved_owner(pg)
    assert _start(pg, group_id(SUB, GROUP))
    blocker = psycopg2.connect(
        host=str(pg.dir), port=pg.port, user="hushh", dbname=pg._conn.info.dbname
    )
    try:
        with blocker.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,171))", (OWNER,))
        with pytest.raises(psycopg2.errors.InsufficientPrivilege, match="admission is busy"):
            pg.execute(
                "UPDATE byoc_setup_jobs SET job_id='replacement',stages='[]'::jsonb "
                "WHERE user_id=%s",
                (OWNER,),
            )
        assert (
            pg.execute("SELECT job_id FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0]
            == "job-1"
        )
    finally:
        blocker.rollback()
        blocker.close()


@pytest.mark.parametrize("method", ["advance", "touch", "finish"])
async def test_progress_waits_for_owner_lock_and_preserves_concurrent_worker_receipt(pg, method):
    from tests.fixtures.azure_hosted_worker import _prepared_worker

    repo, _ = await _prepared_worker(pg)
    blocker = psycopg2.connect(
        host=str(pg.dir), port=pg.port, user="hushh", dbname=pg._conn.info.dbname
    )
    task = None
    try:
        with blocker.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s,171))", (OWNER,))
        options = {"stage": "importing_image"} if method == "advance" else {}
        if method == "finish":
            options = {"status": "recorded"}
        task = asyncio.create_task(getattr(repo, method)(user_id=OWNER, job_id="job-1", **options))
        deadline = time.monotonic() + 5
        while True:
            if task.done():
                await task  # the original row-first implementation is refused here
                pytest.fail("progress did not wait for its owner lock")
            waiting = pg.execute(
                "SELECT count(*) FROM pg_stat_activity WHERE wait_event='advisory' "
                "AND query LIKE '%%byoc_setup_jobs%%'"
            )[0][0]
            if waiting:
                break
            assert time.monotonic() < deadline, "progress never reached its lock"
            await asyncio.sleep(0.01)
        with blocker.cursor() as cursor:
            cursor.execute(
                "SELECT begin_byoc_azure_worker(%s,%s,%s)",
                (OWNER, "job-1", "11111111-1111-4111-8111-111111111111"),
            )
            assert cursor.fetchone()[0] is True
        blocker.commit()
        result = await asyncio.wait_for(task, 5)
        if method == "touch":
            assert result is True
        journal = pg.execute("SELECT stages FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0]
        assert journal[0]["stage"] == "azure_setup_intent"
        assert journal[1]["stage"] == "azure_worker_started"
        assert journal[1]["executionId"] == "11111111-1111-4111-8111-111111111111"
        assert [event["stage"] for event in journal[2:]] == (
            ["importing_image"] if method == "advance" else []
        )
        with pytest.raises(JobSuperseded):
            await repo.advance(user_id=OWNER, job_id="wrong-job", stage="proving")
        assert await repo.touch(user_id="other-owner", job_id="job-1") is False
    finally:
        blocker.rollback()
        blocker.close()
        if task is not None and not task.done():
            await asyncio.wait_for(task, 5)
        repo._db()._engine.dispose()


async def test_progress_keeps_erasure_refusal_and_stage_replacement_cas(pg):
    from sqlalchemy.exc import ProgrammingError

    from tests.fixtures.azure_hosted_worker import _prepared_worker

    repo, _ = await _prepared_worker(pg)
    old = pg.execute("SELECT stages FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0]
    await repo.advance(user_id=OWNER, job_id="job-1", stage="importing_image")
    with pytest.raises(JobSuperseded):
        await repo._guarded_update(
            user_id=OWNER, job_id="job-1", data={"stages": old}, expected_stages=old
        )
    with pytest.raises(ValueError, match="observed journal"):
        await repo._guarded_update(user_id=OWNER, job_id="job-1", data={"stages": []})
    retained = pg.execute("SELECT stages FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0]
    assert len(retained) == 2 and retained[0] == old[0]
    pg.execute("SELECT reserve_personal_agent_erasure(%s,%s)", (OWNER, "attempt-progress"))
    with pytest.raises(ProgrammingError, match="fenced for erasure") as refusal:
        await repo.advance(user_id=OWNER, job_id="job-1", stage="proving")
    assert isinstance(refusal.value.orig, psycopg2.errors.InsufficientPrivilege)
    with pytest.raises(ProgrammingError, match="fenced for erasure") as refusal:
        await repo.finish(user_id=OWNER, job_id="job-1", status="recorded")
    assert isinstance(refusal.value.orig, psycopg2.errors.InsufficientPrivilege)
    await repo.finish(user_id=OWNER, job_id="job-1", status="failed")
    assert (
        pg.execute("SELECT stages FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0]
        == retained
    )
    repo._db()._engine.dispose()


@pytest.mark.parametrize(
    "project_id",
    [
        "/subscriptions/not-a-guid/resourceGroups/rg-x",
        f"/subscriptions/{SUB}/resourceGroups/",
        f"/subscriptions/{SUB}/resourceGroups/rg-ends-with-dot.",
        f"/subscriptions/{SUB}/resourceGroups/{GROUP}/providers/Microsoft.App/containerApps/x",
        f"/subscriptions/{SUB}/resourceGroups/rg;drop",
        "Owner-Project",
    ],
)
def test_a_malformed_target_is_refused(pg, project_id):
    _reserved_owner(pg)
    with pytest.raises(Exception, match="project grant admission unavailable"):
        _start(pg, project_id)


def test_an_erasure_reserving_the_group_still_refuses_admission(pg):
    group_ref = group_id(SUB, GROUP)
    pg.execute(
        "INSERT INTO personal_agent_registry(user_id,hushh_id,status) VALUES ('other','ha1_other','unprovisioned')"
    )
    pg.execute("ALTER TABLE personal_agent_registry DISABLE TRIGGER USER")
    pg.execute(
        "UPDATE personal_agent_registry SET backend_metadata=jsonb_build_object('erasure',"
        " jsonb_build_object('grantRelease', jsonb_build_object('project', %s::text)))"
        " WHERE user_id='other'",
        (group_ref,),
    )
    pg.execute("ALTER TABLE personal_agent_registry ENABLE TRIGGER USER")
    _reserved_owner(pg)
    with pytest.raises(Exception, match="project grant release reserved"):
        _start(pg, group_ref)


def test_without_951_an_azure_job_is_refused(monkeypatch):
    """Negative control: the chain through 950 reproduces the live refusal."""
    server = _server(monkeypatch, last=950)
    try:
        _reserved_owner(server)
        with pytest.raises(Exception, match="project grant admission unavailable"):
            _start(server, group_id(SUB, GROUP))
    finally:
        server.stop()


async def test_retry_preserves_original_azure_setup_binding_and_refuses_stale_running_reset(pg):
    pg.apply_file(PARKED / "961_azure_setup_erasure_binding.sql")
    _reserved_owner(pg)
    repo = ByocSetupJobRepo(client=_Client(pg))
    target = group_id(SUB, GROUP)
    assert await repo.start(user_id=OWNER, job_id="original", project_id=target)
    intent = {
        "version": 1,
        "jobId": "original",
        "hushhId": HUSHH_ID,
        "tenantId": TENANT,
        "subscriptionId": SUB,
        "resourceGroup": GROUP,
        "location": "eastus2",
        "setupNonce": "0" * 16,
    }
    assert await repo.retain_azure_setup_intent(user_id=OWNER, job_id="original", intent=intent)
    pg.execute(
        "UPDATE byoc_setup_jobs SET updated_at=now()-interval '1 hour' WHERE user_id=%s", (OWNER,)
    )
    assert await repo.start(user_id=OWNER, job_id="retry", project_id=target) is False
    assert (
        pg.execute("SELECT job_id FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0]
        == "original"
    )
    # A terminal local failure can retry in the same cloud without discarding
    # which resources the previous attempt may have created.
    pg.execute("UPDATE byoc_setup_jobs SET status='failed' WHERE user_id=%s", (OWNER,))
    assert await repo.start(user_id=OWNER, job_id="retry", project_id=target)
    history = [{"stage": "azure_setup_prior_intent", "intent": intent}]
    assert (
        pg.execute("SELECT stages FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0] == history
    )
    next_intent = {**intent, "jobId": "retry", "setupNonce": "1" * 16}
    assert await repo.retain_azure_setup_intent(user_id=OWNER, job_id="retry", intent=next_intent)
    for query in (
        "UPDATE byoc_setup_jobs SET stages='[]'::jsonb WHERE user_id=%s",
        "UPDATE byoc_setup_jobs SET project_id='owner-project-123' WHERE user_id=%s",
        "DELETE FROM byoc_setup_jobs WHERE user_id=%s",
    ):
        with pytest.raises(psycopg2.errors.InsufficientPrivilege, match="Azure setup recovery"):
            pg.execute(query, (OWNER,))
    pg.execute("UPDATE byoc_setup_jobs SET status='failed' WHERE user_id=%s", (OWNER,))
    assert await repo.start(user_id=OWNER, job_id="third", project_id=target)
    assert pg.execute("SELECT stages FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,))[0][0] == [
        *history,
        {"stage": "azure_setup_prior_intent", "intent": next_intent},
    ]


async def test_setup_history_cap_refuses_new_writes_but_allows_failure_settlement(pg):
    pg.apply_file(PARKED / "961_azure_setup_erasure_binding.sql")
    _reserved_owner(pg)
    repo = ByocSetupJobRepo(client=_Client(pg))
    target = group_id(SUB, GROUP)
    for number in range(64):
        job = f"attempt-{number}"
        assert await repo.start(user_id=OWNER, job_id=job, project_id=target)
        intent = {
            "version": 1,
            "jobId": job,
            "hushhId": HUSHH_ID,
            "tenantId": TENANT,
            "subscriptionId": SUB,
            "resourceGroup": GROUP,
            "location": "eastus2",
            "setupNonce": format(number, "016x"),
        }
        assert await repo.retain_azure_setup_intent(user_id=OWNER, job_id=job, intent=intent)
        pg.execute("UPDATE byoc_setup_jobs SET status='failed' WHERE user_id=%s", (OWNER,))
    assert await repo.start(user_id=OWNER, job_id="overflow", project_id=target)
    assert (
        await repo.retain_azure_setup_intent(
            user_id=OWNER,
            job_id="overflow",
            intent={**intent, "jobId": "overflow"},
        )
        is False
    )
    # Refusing the 65th binding must not wedge the job's terminal bookkeeping.
    pg.execute("UPDATE byoc_setup_jobs SET status='failed' WHERE user_id=%s", (OWNER,))
    status, stages = pg.execute(
        "SELECT status,stages FROM byoc_setup_jobs WHERE user_id=%s", (OWNER,)
    )[0]
    assert status == "failed" and len(stages) == 64
