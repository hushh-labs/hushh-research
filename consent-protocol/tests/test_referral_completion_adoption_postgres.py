"""Real catalog proof for the one registered deferred-trigger successor."""

import os
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url

from db.migration_authority import MigrationAuthorityError, build_manifest_entries
from db.private_agent_adoption import private_agent_adoption_sql
from db.referral_completion_adoption import qualification_sql, qualify_foundation_sql

pytestmark = pytest.mark.db
MIGRATIONS = Path(__file__).resolve().parents[1] / "db/migrations"
FOUNDATION = "420_private_agent_lifecycle_foundation.sql"


@pytest.fixture
def catalog():
    url = os.getenv("REFERRAL_TEST_DATABASE_URL") or os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not url:
        pytest.skip("isolated PostgreSQL required")
    name = "referral_adoption_" + uuid4().hex
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.exec_driver_sql("CREATE DATABASE " + name)
    engine = create_engine(make_url(url).set(database=name), isolation_level="AUTOCOMMIT")
    roles = []
    try:
        with engine.connect() as connection:
            connection.exec_driver_sql("""
              CREATE TABLE public.one_action_directive_ledger(
                directive_id TEXT,state TEXT,settlement_status TEXT,user_id TEXT,operation_id TEXT)
            """)
            yield connection, roles
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.exec_driver_sql("DROP DATABASE " + name + " WITH (FORCE)")
            for role in roles:
                connection.exec_driver_sql('DROP ROLE "' + role + '"')
        admin.dispose()


def _install(connection):
    source = (MIGRATIONS / "482_one_referral_domain_completions.sql").read_text(encoding="utf-8")
    start = source.index("CREATE OR REPLACE FUNCTION one_referral_location_completion")
    final = "EXECUTE FUNCTION one_referral_location_completion();"
    end = source.index(final, start) + len(final)
    connection.connection.cursor().execute(
        source[start:end]
        + "\nREVOKE ALL ON FUNCTION one_referral_location_completion() FROM PUBLIC;"
    )


def _guards(*, adapted):
    entry = build_manifest_entries(MIGRATIONS, (FOUNDATION,))[0]
    source = private_agent_adoption_sql(entry) if adapted else entry.sql
    lines = [
        line
        for line in source.splitlines()
        if line.startswith(" IF EXISTS(SELECT 1 FROM pg_constraint k JOIN pg_class c")
        or line.startswith(" IF EXISTS(SELECT 1 FROM (SELECT c.relname,t.tgname FROM pg_trigger t ")
    ]
    assert len(lines) == 2
    return (qualification_sql() if adapted else "") + (
        "DO $actual_inventory$ BEGIN\n" + "\n".join(lines) + "\nEND $actual_inventory$;"
    )


def _run(connection, *, adapted=True):
    connection.connection.cursor().execute(_guards(adapted=adapted))


def test_original_inventory_reproduces_new_constraint_collision(catalog):
    connection, _ = catalog
    _run(connection, adapted=False)
    _install(connection)
    with pytest.raises(Exception, match="Unqualified private-agent constraint drift"):
        _run(connection, adapted=False)
    _run(connection)


@pytest.mark.parametrize("search_path", ["public", "pg_catalog"])
def test_exact_successor_is_retained_and_replay_is_idempotent(catalog, search_path):
    connection, _ = catalog
    _install(connection)
    connection.exec_driver_sql("SET search_path=" + search_path)
    query = """SELECT t.oid,t.tgfoid,p.proowner,p.proacl::text,
      pg_get_functiondef(p.oid),pg_get_triggerdef(t.oid,false)
      FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='public.one_action_directive_ledger'::regclass
        AND t.tgname='one_referral_location_completion'"""
    before = connection.exec_driver_sql(query).all()
    _run(connection)
    _run(connection)
    assert connection.exec_driver_sql(query).all() == before


@pytest.mark.parametrize(
    "mutation",
    [
        "ALTER TABLE one_action_directive_ledger DISABLE TRIGGER one_referral_location_completion",
        "ALTER FUNCTION one_referral_location_completion() SECURITY DEFINER",
        "ALTER FUNCTION one_referral_location_completion() STABLE",
        "ALTER FUNCTION one_referral_location_completion() PARALLEL SAFE",
        "ALTER FUNCTION one_referral_location_completion() SET search_path=public",
        "GRANT EXECUTE ON FUNCTION one_referral_location_completion() TO PUBLIC",
        "CREATE OR REPLACE FUNCTION one_referral_location_completion() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$",
        "DROP TRIGGER one_referral_location_completion ON one_action_directive_ledger",
        """DROP TRIGGER one_referral_location_completion ON one_action_directive_ledger;
           CREATE CONSTRAINT TRIGGER one_referral_location_completion
           AFTER UPDATE ON one_action_directive_ledger DEFERRABLE INITIALLY IMMEDIATE
           FOR EACH ROW EXECUTE FUNCTION one_referral_location_completion()""",
        """DROP TRIGGER one_referral_location_completion ON one_action_directive_ledger;
           CREATE CONSTRAINT TRIGGER one_referral_location_completion
           AFTER UPDATE ON one_action_directive_ledger DEFERRABLE INITIALLY DEFERRED
           FOR EACH ROW WHEN (new.state='settled')
           EXECUTE FUNCTION one_referral_location_completion()""",
    ],
)
def test_changed_trigger_or_routine_is_not_admitted(catalog, mutation):
    connection, _ = catalog
    _install(connection)
    connection.connection.cursor().execute(mutation)
    with pytest.raises(Exception, match="Unqualified referral completion successor"):
        _run(connection)


def test_changed_function_owner_is_not_admitted(catalog):
    connection, roles = catalog
    _install(connection)
    role = "referral_other_" + uuid4().hex
    connection.exec_driver_sql('CREATE ROLE "' + role + '" NOLOGIN')
    roles.append(role)
    connection.exec_driver_sql(
        'ALTER FUNCTION one_referral_location_completion() OWNER TO "' + role + '"'
    )
    with pytest.raises(Exception, match="Unqualified referral completion successor"):
        _run(connection)


def test_unrelated_constraint_drift_is_still_refused(catalog):
    connection, _ = catalog
    _install(connection)
    connection.exec_driver_sql(
        "ALTER TABLE one_action_directive_ledger ADD CONSTRAINT unreviewed CHECK(state IS NOT NULL)"
    )
    with pytest.raises(Exception, match="Unqualified private-agent constraint drift"):
        _run(connection)


def test_unrelated_trigger_drift_is_still_refused(catalog):
    connection, _ = catalog
    _install(connection)
    connection.connection.cursor().execute("""
      CREATE FUNCTION unreviewed() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$;
      CREATE TRIGGER unreviewed AFTER UPDATE ON one_action_directive_ledger
        FOR EACH ROW EXECUTE FUNCTION unreviewed();
    """)
    with pytest.raises(Exception, match="Unqualified private-agent triggers"):
        _run(connection)


def test_missing_successor_keeps_pre482_inventory(catalog):
    connection, _ = catalog
    _run(connection)


def test_source_pin_cannot_silently_adopt_a_changed_migration(monkeypatch):
    import db.referral_completion_adoption as adoption

    monkeypatch.setattr(adoption, "SOURCE_SHA256", "0" * 64)
    with pytest.raises(MigrationAuthorityError, match="migration source changed"):
        qualify_foundation_sql((MIGRATIONS / FOUNDATION).read_text(encoding="utf-8"))
