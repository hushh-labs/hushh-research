"""Current-period recovery uses product effects and bounded presence, not replies."""

# ruff: noqa: F811 -- shared isolated PostgreSQL fixture

from contextlib import contextmanager
from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import text

from hushh_mcp.services import one_referral_activity_service as activity
from hushh_mcp.services import one_referral_maintenance_service as maintenance
from hushh_mcp.services import one_referral_presence_service as presence
from hushh_mcp.services.pkm_mutation_contracts import derive_pkm_mutation_commit_id
from tests.test_one_referral_lifecycle_postgres import (
    _actor,
    _invite,
    _reply,
    _sent_mail,
    _settle,
    _start_activity_period,
)
from tests.test_one_referral_lifecycle_postgres import db as referral_database  # noqa: F401

pytestmark = pytest.mark.db


def _status(db, user_id="member"):
    with db.begin() as conn:
        return conn.execute(
            text("SELECT status FROM one_referral_relationships WHERE referred_user_id=:uid"),
            {"uid": user_id},
        ).scalar_one()


def _current_member(db, monkeypatch):
    _actor(db, "referrer")
    _start_activity_period(db, monkeypatch)
    _invite(db, "referrer", "member")


def _past_window(db):
    """Construct retained period/signup history in the disposable schema only."""
    _actor(db, "referrer")
    with db.begin() as conn:
        conn.execute(
            text("""INSERT INTO one_referral_scoring_periods
          (period_id,starts_at,completion_floor,score_floor,deployment_sha,environment)
          VALUES('historical-start',NOW()-INTERVAL '8 days',0,0,:sha,'uat')"""),
            {"sha": "a" * 40},
        )
    _invite(db, "referrer", "member")
    with db.begin() as conn:
        conn.execute(
            text("""UPDATE one_referral_relationships SET
          created_at=NOW()-INTERVAL '7 days 1 hour',signed_up_at=NOW()-INTERVAL '7 days 1 hour'
          WHERE referred_user_id='member'""")
        )
        conn.execute(
            text("""UPDATE one_referral_attributions a SET
          first_seen_at=r.created_at-INTERVAL '1 second',bound_at=r.created_at
          FROM one_referral_relationships r WHERE a.id=r.attribution_id AND r.referred_user_id='member'""")
        )
        conn.execute(
            text("""UPDATE vault_keys SET setup_completed_at=
          EXTRACT(EPOCH FROM NOW()-INTERVAL '7 days 2 hours')::BIGINT*1000 WHERE user_id='member'""")
        )
        return conn.execute(
            text("""SELECT created_at+INTERVAL '7 days'
          FROM one_referral_relationships WHERE referred_user_id='member'""")
        ).scalar_one()


def test_provider_send_without_reply_recovers_once_without_referrer_bonus(
    referral_database, monkeypatch
):
    db = referral_database
    _current_member(db, monkeypatch)
    _sent_mail(db, "member", "confirmed-send")
    assert _status(db) == "signed_up"
    assert maintenance.reconcile_pending_activity() == 1
    assert _status(db) == "qualified"
    assert maintenance.reconcile_pending_activity() == 0
    _settle()
    _settle()
    assert activity.get_balances("member")["points"] == 10
    assert activity.get_balances("referrer")["points"] == 0
    with db.begin() as conn:
        assert (
            conn.execute(
                text("SELECT COUNT(*) FROM one_referral_events WHERE event_type='qualified'")
            ).scalar_one()
            == 1
        )
        assert (
            conn.execute(text("SELECT COUNT(*) FROM one_referral_scoring_jobs")).scalar_one() == 1
        )


def test_presence_earned_before_deadline_survives_lost_final_response(
    referral_database, monkeypatch
):
    db = referral_database
    window_end = _past_window(db)
    origin = (window_end - timedelta(seconds=960)).replace(microsecond=0)
    clock = [origin]

    @contextmanager
    def connection():
        with db.begin() as conn:
            yield conn

    monkeypatch.setattr(presence, "get_db_connection", connection)
    monkeypatch.setattr(presence, "_server_now", lambda _: clock[0])
    client = uuid4()
    for index in range(31):
        clock[0] = origin + timedelta(seconds=index * 30)
        result = presence.record_presence(
            "member",
            client_session_id=client,
            sequence=index,
            foreground=True,
            recent_interaction=True,
        )
    assert result["qualified_by_presence"]
    assert _status(db) == "signed_up"
    assert maintenance.reconcile_pending_activity() == 1
    assert _status(db) == "qualified"
    _settle()
    assert activity.get_balances("member")["points"] == 0
    assert activity.get_balances("referrer")["points"] == 0


def test_confirmed_task_save_recovers_without_chat_or_duplicate_activity(
    referral_database, monkeypatch
):
    db = referral_database
    _current_member(db, monkeypatch)
    plan = "pkm_recovery_task_plan_1234"
    commit = derive_pkm_mutation_commit_id(user_id="member", domain="one_todos", plan_id=plan)
    with db.begin() as conn:
        conn.execute(
            text("""INSERT INTO pkm_events(user_id,domain,operation_type,metadata)
          VALUES('member','one_todos','content_write',jsonb_build_object('data_version',1,
            'provenance',jsonb_build_object('authorization_mode','owner_confirmed',
              'mutation_plan_id',:plan,'confirmation_receipt_id','confirmed')))"""),
            {"plan": plan},
        )
        conn.execute(
            text("""INSERT INTO pkm_domain_commits
          (commit_id,user_id,domain,commit_kind,result_content_revision)
          VALUES(:commit,'member','one_todos','mutation',1)"""),
            {"commit": commit},
        )
    assert maintenance.reconcile_pending_activity() == 1
    assert _status(db) == "qualified"
    assert maintenance.reconcile_pending_activity() == 0
    _settle()
    assert activity.get_balances("member")["points"] == 10
    assert activity.get_balances("referrer")["points"] == 0


@pytest.mark.parametrize("reply_status", ["complete", "error"])
def test_generic_reply_neither_qualifies_nor_protects_expiry(referral_database, reply_status):
    db = referral_database
    window_end = _past_window(db)
    _reply(db, "member", status=reply_status)
    with db.begin() as conn:
        # A historical, completed reply inside the valid window is still not
        # proof that the owner finished a product action in this period.
        conn.execute(
            text("""UPDATE one_referral_events SET server_timestamp=:at
          WHERE user_id='member' AND event_type='product_usage'"""),
            {"at": window_end - timedelta(seconds=60)},
        )
    assert maintenance.reconcile_pending_activity() == 0
    assert _status(db) == "expired"
    assert activity.get_balances("member")["points"] == 0
    assert activity.get_balances("referrer")["points"] == 0


def test_old_referral_does_not_qualify_from_new_period_activity(referral_database, monkeypatch):
    db = referral_database
    _actor(db, "referrer")
    _invite(db, "referrer", "member")
    _start_activity_period(db, monkeypatch)
    _sent_mail(db, "member", "new-period-action")
    assert maintenance.reconcile_pending_activity() == 0
    assert _status(db) == "signed_up"
    assert activity.get_balances("member")["points"] == 10
    assert activity.get_balances("referrer")["points"] == 0


def test_generic_reply_backlog_cannot_starve_bounded_ready_candidates(
    referral_database, monkeypatch
):
    db = referral_database
    _actor(db, "referrer")
    _start_activity_period(db, monkeypatch)
    _invite(db, "referrer", "aaa-chat-only")
    _invite(db, "referrer", "zzz-completed")
    for _ in range(3):
        _reply(db, "aaa-chat-only")
    _sent_mail(db, "zzz-completed", "ready-action")
    assert maintenance.reconcile_pending_activity(limit=1) == 1
    assert _status(db, "zzz-completed") == "qualified"
    assert _status(db, "aaa-chat-only") == "signed_up"


def test_completion_outside_deadline_does_not_prevent_expiry(referral_database):
    db = referral_database
    _past_window(db)
    _sent_mail(db, "member", "too-late")
    assert maintenance.reconcile_pending_activity() == 0
    assert _status(db) == "expired"


def test_elapsed_worker_deadline_and_tombstone_preserve_recovery_bounds(
    referral_database, monkeypatch
):
    db = referral_database
    _current_member(db, monkeypatch)
    _sent_mail(db, "member", "ready")
    assert maintenance.reconcile_pending_activity(deadline=0) == 0
    assert _status(db) == "signed_up"
    with db.begin() as conn:
        conn.execute(
            text("""INSERT INTO account_deletion_tombstones VALUES
          ('sha256:'||encode(sha256(convert_to('member','UTF8')),'hex'))""")
        )
    assert maintenance.reconcile_pending_activity() == 0
    assert _status(db) == "signed_up"
