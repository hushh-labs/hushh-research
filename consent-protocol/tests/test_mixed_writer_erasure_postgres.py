"""Exercise 508 on the existing disposable canonical replay cluster, never a configured DB."""

import hashlib
from pathlib import Path

import psycopg2
import pytest

from db.mixed_writer_erasure_adoption import QUALIFIED_ERASURE, mixed_writer_qualification_sql

ROOT = Path(__file__).resolve().parents[1] / "db/migrations"
SQL = ROOT / "508_mixed_writer_erasure_hooks.sql"
DOWN = ROOT / "rollback/508_mixed_writer_erasure_hooks.rollback.sql"


def test_immutable_replay_proof_pins_the_exact_trigger_body():
    _, body, _ = SQL.read_bytes().split(b"$erase$")
    assert hashlib.sha256(body).hexdigest() in QUALIFIED_ERASURE


def verify_mixed_writer_erasure(conn):
    """Called by the 420 replay suite after a real 504 -> 508 migration."""
    from tests.private_agent_release_postgres_support import seed_current_cleanup_receipt

    def q(sql, args=None):
        with conn.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchall() if cur.description else []

    def rejected(sql, error, args=None):
        q("SAVEPOINT rejection")
        try:
            with pytest.raises(error):
                q(sql, args)
        finally:
            q("ROLLBACK TO rejection")
            q("RELEASE rejection")

    def receipt(sql, args):
        # The shared fixture first submits an intentionally incomplete receipt.
        q("SAVEPOINT receipt")
        try:
            return q(sql, args)
        except psycopg2.Error:
            q("ROLLBACK TO receipt")
            raise
        finally:
            q("RELEASE receipt")

    add = """INSERT INTO public.information_subscriptions
        (owner_user_id,subscriber_id,piece_ref,scope,cadence,term_starts_at,term_ends_at,
         price_amount_cents,price_currency,consent_request_id,consent_token)
        VALUES (%s,%s,'piece','scope','monthly',now(),now()+interval '30 days',
                0,'USD','fixture',gen_random_uuid()::text)"""
    budget = "INSERT INTO connection_request_budgets VALUES(%s,%s,now(),1)"
    advance = """UPDATE account_deletion_tombstones SET erasure_phase='local_erasure'
                 WHERE account_owner_id=%s RETURNING erasure_phase"""

    def counts(owner):
        return q(
            """SELECT
            (SELECT count(*) FROM connection_request_budgets WHERE user_id=%s),
            (SELECT count(*) FROM information_subscriptions WHERE owner_user_id=%s),
            (SELECT count(*) FROM information_subscriptions WHERE subscriber_id=%s)""",
            (owner, owner, owner),
        )[0]

    q("BEGIN")
    try:
        assert q(QUALIFIED_ERASURE) == [(True,)]
        q(DOWN.read_text())
        q(DOWN.read_text())
        q(mixed_writer_qualification_sql())
        q("CREATE ROLE owner508 NOLOGIN NOSUPERUSER NOBYPASSRLS")
        q("CREATE ROLE writer508 NOLOGIN NOSUPERUSER NOBYPASSRLS")
        q("GRANT USAGE ON SCHEMA public TO owner508,writer508")
        q("GRANT CREATE ON SCHEMA public TO owner508")
        q("GRANT TRIGGER ON account_deletion_tombstones TO owner508")
        q("ALTER TABLE information_subscriptions OWNER TO owner508")
        q("ALTER TABLE connection_request_budgets OWNER TO owner508")
        rejected(SQL.read_text(), psycopg2.errors.RaiseException)
        q("SET LOCAL ROLE owner508")
        q(SQL.read_text())
        q(SQL.read_text())
        q("RESET ROLE")
        assert q(QUALIFIED_ERASURE) == [(True,)]
        q(mixed_writer_qualification_sql())
        q("GRANT SELECT,UPDATE(erasure_phase) ON account_deletion_tombstones TO writer508")
        q("GRANT EXECUTE ON FUNCTION account_provider_cleanup_live_inventory(text) TO writer508")
        q("GRANT SELECT ON personal_agent_registry TO writer508")
        q("GRANT SELECT,DELETE ON user_push_tokens,user_push_installations TO writer508")
        # 418 writes these legacy RLS tables as invoker. Model the existing
        # application owner, distinct from the new 505 and 507 table owner.
        q("ALTER TABLE one_marketing_preferences OWNER TO writer508")
        q("ALTER TABLE one_marketing_changes OWNER TO writer508")
        # Existing 418 reads these sources FOR UPDATE. Do not grant ownership or BYPASSRLS.
        q("""GRANT SELECT,UPDATE ON google_provider_connections,google_calendar_additional_accounts,
            kai_gmail_connections,user_external_connector_connections,external_connector_oauth_attempts TO writer508""")
        q("SET LOCAL ROLE writer508")
        assert q("SELECT current_user, current_setting('row_security')") == [("writer508", "on")]
        assert q(
            "SELECT has_function_privilege('public.erase_mixed_writer_owner_rows()', 'EXECUTE')"
        ) == [(False,)]
        q("CREATE TEMP TABLE decoy(id int)")
        binding = """CREATE TRIGGER erase_mixed_writer_owner_rows AFTER UPDATE ON decoy
            FOR EACH ROW EXECUTE FUNCTION public.erase_mixed_writer_owner_rows()"""
        rejected(binding, psycopg2.errors.InsufficientPrivilege)
        q("RESET ROLE")
        q("SAVEPOINT drift")
        q("GRANT EXECUTE ON FUNCTION public.erase_mixed_writer_owner_rows() TO writer508")
        rejected(mixed_writer_qualification_sql(), psycopg2.errors.RaiseException)
        q("ROLLBACK TO drift")
        q("ALTER TABLE account_deletion_tombstones DISABLE TRIGGER erase_mixed_writer_owner_rows")
        rejected(mixed_writer_qualification_sql(), psycopg2.errors.RaiseException)
        q("ROLLBACK TO drift")
        q("ALTER TABLE account_deletion_tombstones DISABLE TRIGGER account_provider_cleanup_phase")
        rejected(mixed_writer_qualification_sql(), psycopg2.errors.RaiseException)
        q("ROLLBACK TO drift")
        # Even a privileged misbinding cannot turn the definer into a general delete primitive.
        q(binding)
        q("INSERT INTO decoy VALUES(1)")
        rejected("UPDATE decoy SET id=2", psycopg2.errors.InsufficientPrivilege)
        q("ROLLBACK TO drift")
        q(budget, ("keep508", "keep508"))
        q(add, ("keep508", "other508"))
        q("""INSERT INTO account_deletion_tombstones
             (user_id_hash,cleanup_intent_kind,expected_phone_digest,firebase_uid)
             VALUES('sha256:'||encode(digest('keep508','sha256'),'hex'),
                    'phone_orphan','hmac-sha256:'||repeat('0',64),'keep508')""")
        q("UPDATE account_deletion_tombstones SET updated_at=now() WHERE firebase_uid='keep508'")
        assert counts("keep508") == (1, 1, 0)
        for uid in ("old508", "new508"):
            if uid == "new508":
                q(
                    "GRANT SELECT, DELETE ON information_subscriptions,connection_request_budgets TO writer508"
                )
            q(budget, (uid, uid))
            q(add, (uid, "other508"))
            q(add, ("other508", uid))
            seed_current_cleanup_receipt(receipt, uid)
            assert counts(uid) == (1, 1, 1)
            rejected(
                """UPDATE account_deletion_tombstones SET erasure_phase='local_erasure',
                     user_id_hash='sha256:'||repeat('0',64) WHERE account_owner_id=%s""",
                psycopg2.errors.InsufficientPrivilege,
                (uid,),
            )
            assert counts(uid) == (1, 1, 1)
            q("SAVEPOINT pending")
            q("SET LOCAL ROLE writer508")
            if uid == "new508":
                assert q("SELECT count(*) FROM information_subscriptions") == [(0,)]
            else:
                rejected(
                    "DELETE FROM information_subscriptions", psycopg2.errors.InsufficientPrivilege
                )
            assert q(advance, (uid,)) == [("local_erasure",)]
            q("RESET ROLE")
            assert counts(uid) == (0, 0, 0)
            q("ROLLBACK TO pending")
            assert counts(uid) == (1, 1, 1)
            q("SET LOCAL ROLE writer508")
            assert q(advance, (uid,)) == [("local_erasure",)]
            if uid == "new508":
                q("DELETE FROM connection_request_budgets WHERE user_id=%s", (uid,))
                q(
                    "DELETE FROM information_subscriptions WHERE owner_user_id=%s OR subscriber_id=%s",
                    (uid, uid),
                )
            q("RESET ROLE")
            q(
                """UPDATE account_deletion_tombstones SET erasure_phase='erased',
                cleanup_status='quarantined',firebase_uid=NULL,provider_cleanup_next_attempt_at=NULL,
                cleanup_next_attempt_at=NULL,cleanup_claim_token=NULL,cleanup_claimed_at=NULL,
                cleanup_last_outcome='identity_retained',
                cleanup_last_classification='firebase_shared_identity_retained',updated_at=now()
                WHERE account_owner_id=%s AND erasure_phase='local_erasure'""",
                (uid,),
            )
            assert counts(uid) == (0, 0, 0)
            rejected(budget, psycopg2.errors.CheckViolation, (uid, uid))
            rejected(add, psycopg2.errors.CheckViolation, (uid, "other508"))
            rejected(add, psycopg2.errors.CheckViolation, ("other508", uid))
            assert counts("keep508") == (1, 1, 0)
        q("SET CONSTRAINTS ALL IMMEDIATE")
    finally:
        q("ROLLBACK")
