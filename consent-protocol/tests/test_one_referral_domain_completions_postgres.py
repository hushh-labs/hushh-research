"""Domain settlement receipts award once, with the existing period transaction."""

# ruff: noqa: F811 -- reuse the isolated-schema PostgreSQL fixture

import json
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import text

from tests.test_one_referral_lifecycle_postgres import _actor, _sent_mail, _start_activity_period
from tests.test_one_referral_lifecycle_postgres import db as referral_database  # noqa: F401

pytestmark = pytest.mark.db
MIGRATIONS = Path(__file__).resolve().parents[1] / "db/migrations"
MIGRATION = MIGRATIONS / "482_one_referral_domain_completions.sql"


@pytest.fixture
def domain_database(referral_database):
    """Only this lane's source stubs; never replace the shared referral fixture."""
    with referral_database.begin() as conn:
        conn.exec_driver_sql("""
          CREATE TABLE one_action_directive_ledger(
            directive_id TEXT PRIMARY KEY,user_id TEXT,operation_id TEXT,channel TEXT,
            command_effect TEXT,action_id TEXT,state TEXT,settlement_status TEXT,
            settlement_reason_code TEXT,settled_at TIMESTAMPTZ,effect_request_hmac TEXT,
            effect_receipt JSONB,membership_receipts JSONB DEFAULT '{}',
            document_request_id UUID,document_request_revision BIGINT,
            confirmed_at TIMESTAMPTZ,consumed_at TIMESTAMPTZ);
          CREATE TABLE connected_system_intents(intent_id TEXT PRIMARY KEY,user_id TEXT,
            action TEXT,status TEXT,result_class TEXT,approval_id TEXT,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
          CREATE TABLE connected_system_audit_events(event_id TEXT PRIMARY KEY,user_id TEXT,
            intent_id TEXT,approval_id TEXT,action TEXT,status TEXT,mcp_result_class TEXT,
            readback_result_class TEXT,created_at TIMESTAMPTZ DEFAULT clock_timestamp());
          CREATE TABLE drive_share_permission_operations(operation_id UUID PRIMARY KEY,user_id TEXT,
            request_id UUID,review_revision BIGINT,batch_id TEXT,kind TEXT,state TEXT,
            receipt_envelope JSONB,settled_at TIMESTAMPTZ);
          CREATE TABLE drive_share_reviews(directive_id TEXT,request_id UUID,revision BIGINT,
            user_id TEXT,decision TEXT);
        """)
        conn.connection.cursor().execute(MIGRATION.read_text(encoding="utf-8"))
    return referral_database


def _start(db, monkeypatch):
    _actor(db, "owner")
    _start_activity_period(db, monkeypatch)


def _receipts(db):
    with db.connect() as conn:
        return list(
            conn.execute(
                text("""SELECT c.user_id,c.source_kind,c.source_key,s.points
          FROM one_referral_completions c LEFT JOIN one_referral_activity_receipts r ON r.completion_id=c.id
          LEFT JOIN one_referral_score_events s ON s.id=r.score_event_id ORDER BY c.id""")
            ).tuples()
        )


def _location(conn, key="location-op", **changes):
    row = {
        "directive_id": key,
        "user_id": "owner",
        "operation_id": key,
        "channel": "command",
        "command_effect": "action",
        "action_id": "location.rename_circle",
        "state": "consumed",
        "effect_request_hmac": "bound-effect",
        "effect_receipt": {"result": "renamed"},
        "membership_receipts": {},
        "settlement_status": "succeeded",
        "settlement_reason_code": None,
    } | changes
    conn.execute(
        text("""INSERT INTO one_action_directive_ledger
      (directive_id,user_id,operation_id,channel,command_effect,action_id,state,effect_request_hmac,
        effect_receipt,membership_receipts,settlement_reason_code)
      VALUES(:directive_id,:user_id,:operation_id,:channel,:command_effect,:action_id,'consumed',
        :effect_request_hmac,CAST(:effect_receipt AS JSONB),CAST(:membership_receipts AS JSONB),:settlement_reason_code)"""),
        row
        | {
            "effect_receipt": json.dumps(row["effect_receipt"])
            if row["effect_receipt"] is not None
            else None,
            "membership_receipts": json.dumps(row["membership_receipts"]),
        },
    )
    conn.execute(
        text("""UPDATE one_action_directive_ledger SET state=:state,
      settlement_status=:settlement_status,settled_at=clock_timestamp() WHERE directive_id=:directive_id"""),
        row | {"state": changes.get("state", "settled")},
    )


def _intent(conn, key="crm-op", **changes):
    row = {
        "key": key,
        "uid": "owner",
        "action": "update",
        "approval": "approval",
        "status": "pending",
        "result": None,
    } | changes
    conn.execute(
        text("""INSERT INTO connected_system_intents
      (intent_id,user_id,action,status,result_class,approval_id)
      VALUES(:key,:uid,:action,:status,:result,:approval)"""),
        row,
    )


def _intent_success(conn, key="crm-op"):
    conn.execute(
        text(
            "UPDATE connected_system_intents SET status='succeeded',result_class='succeeded',updated_at=NOW() WHERE intent_id=:key"
        ),
        {"key": key},
    )


def _audit(conn, key="crm-op", **changes):
    row = {
        "event": uuid4().hex,
        "key": key,
        "uid": "owner",
        "approval": "approval",
        "action": "update",
        "status": "succeeded",
        "mcp": "succeeded",
        "readback": "succeeded",
    } | changes
    conn.execute(
        text("""INSERT INTO connected_system_audit_events
      (event_id,user_id,intent_id,approval_id,action,status,mcp_result_class,readback_result_class)
      VALUES(:event,:uid,:key,:approval,:action,:status,:mcp,:readback)"""),
        row,
    )


def _drive(conn, *, key=None, **changes):
    row = {
        "key": key or uuid4(),
        "uid": "owner",
        "request": uuid4(),
        "revision": 1,
        "directive": uuid4().hex,
        "batch": uuid4().hex,
        "kind": "grant",
        "state": "succeeded",
        "receipt": '{"sealed":"provider-receipt"}',
        "decision": "approved",
        "review_owner": "owner",
        "directive_state": "consumed",
        "directive_action": "documents.share_originals",
    } | changes
    conn.execute(
        text("""INSERT INTO one_action_directive_ledger
      (directive_id,user_id,operation_id,channel,action_id,state,document_request_id,
       document_request_revision,confirmed_at,consumed_at)
      VALUES(:directive,:uid,:batch,'document_review',:directive_action,:directive_state,:request,
        :revision,clock_timestamp(),clock_timestamp())"""),
        row,
    )
    conn.execute(
        text("""INSERT INTO drive_share_permission_operations
      VALUES(:key,:uid,:request,:revision,:batch,:kind,'dispatching',NULL,NULL)"""),
        row,
    )
    # The deferred trigger must see approval even when it lands after settlement.
    conn.execute(
        text("""UPDATE drive_share_permission_operations SET state=:state,
      receipt_envelope=CAST(:receipt AS JSONB),settled_at=clock_timestamp() WHERE operation_id=:key"""),
        row,
    )
    conn.execute(
        text("""INSERT INTO drive_share_reviews
      VALUES(:directive,:request,:revision,:review_owner,:decision)"""),
        row,
    )
    return row["key"]


def test_all_domain_effects_award_ten_atomically_and_retries_deduplicate(
    domain_database, monkeypatch
):
    db = domain_database
    _start(db, monkeypatch)
    with db.begin() as conn:
        _location(conn)
        _intent(conn)
        _intent_success(conn)
        _audit(conn)
        drive_key = _drive(conn)
        assert conn.execute(text("SELECT COUNT(*) FROM one_referral_completions")).scalar_one() == 0
    assert _receipts(db) == [
        ("owner", "location_operation", "location-op", 10),
        ("owner", "crm_intent", "crm-op", 10),
        ("owner", "drive_permission", str(drive_key), 10),
    ]
    with db.begin() as conn:
        _audit(conn)
        conn.execute(
            text(
                "UPDATE one_action_directive_ledger SET state='consumed' WHERE directive_id='location-op'"
            )
        )
        conn.execute(
            text(
                "UPDATE one_action_directive_ledger SET state='settled' WHERE directive_id='location-op'"
            )
        )
        conn.execute(
            text(
                "UPDATE drive_share_permission_operations SET state='unknown' WHERE operation_id=:id"
            ),
            {"id": drive_key},
        )
        conn.execute(
            text(
                "UPDATE drive_share_permission_operations SET state='succeeded' WHERE operation_id=:id"
            ),
            {"id": drive_key},
        )
    assert len(_receipts(db)) == 3


@pytest.mark.parametrize(
    "changes",
    [
        {"channel": "typed_chat"},
        {"command_effect": "navigation"},
        {"settlement_status": "failed"},
        {"effect_request_hmac": None},
        {"effect_receipt": None},
        {"action_id": "location.open_map"},
        {
            "action_id": "location.checkout_nearby",
            "effect_receipt": {"checkout_transitioned": False},
        },
        {"action_id": "location.add_emergency_contact", "effect_receipt": {"changed": False}},
        {"action_id": "location.remove_emergency_contact", "effect_receipt": {"changed": False}},
        {
            "action_id": "location.add_to_circle",
            "settlement_reason_code": "verified_membership_receipts",
            "membership_receipts": {"0": {"result": {"addedUserIds": []}}},
        },
    ],
)
def test_location_missing_effect_or_noop_never_awards(domain_database, monkeypatch, changes):
    _start(domain_database, monkeypatch)
    with domain_database.begin() as conn:
        _location(conn, **changes)
    assert _receipts(domain_database) == []


@pytest.mark.parametrize(
    ("action", "receipt", "reason", "members"),
    [
        ("location.checkout_nearby", {"checkout_transitioned": True}, None, {}),
        ("location.add_emergency_contact", {"changed": True}, None, {}),
        (
            "location.add_to_circle",
            None,
            "verified_membership_receipts",
            {"0": {"result": {"addedUserIds": ["peer"]}}},
        ),
        ("location.share", None, "verified_audience_receipts", {}),
    ],
)
def test_location_domain_specific_changed_receipts_are_admitted(
    domain_database, monkeypatch, action, receipt, reason, members
):
    _start(domain_database, monkeypatch)
    with domain_database.begin() as conn:
        _location(
            conn,
            action_id=action,
            effect_receipt=receipt,
            settlement_reason_code=reason,
            membership_receipts=members,
        )
    assert _receipts(domain_database) == [("owner", "location_operation", "location-op", 10)]


@pytest.mark.parametrize("order", ["audit_first", "intent_first", "same_transaction"])
def test_crm_needs_both_proofs_regardless_of_commit_order(domain_database, monkeypatch, order):
    db = domain_database
    _start(db, monkeypatch)
    with db.begin() as conn:
        _intent(conn)
        if order == "audit_first":
            _audit(conn)
        else:
            _intent_success(conn)
        if order == "same_transaction":
            _audit(conn)
    if order != "same_transaction":
        assert _receipts(db) == []
        with db.begin() as conn:
            if order == "audit_first":
                _intent_success(conn)
            else:
                _audit(conn)
    assert _receipts(db) == [("owner", "crm_intent", "crm-op", 10)]


@pytest.mark.parametrize("earlier_proof", ["intent", "audit"])
def test_delayed_crm_proof_cannot_move_a_preperiod_action_into_new_scores(
    domain_database, monkeypatch, earlier_proof
):
    db = domain_database
    _actor(db, "owner")
    with db.begin() as conn:
        _intent(conn)
        if earlier_proof == "intent":
            _intent_success(conn)
            original_at = conn.execute(
                text("SELECT updated_at FROM connected_system_intents WHERE intent_id='crm-op'")
            ).scalar_one()
        else:
            _audit(conn)
            original_at = conn.execute(
                text(
                    "SELECT MIN(created_at) FROM connected_system_audit_events WHERE intent_id='crm-op'"
                )
            ).scalar_one()
    period = _start_activity_period(db, monkeypatch)
    assert original_at < period.starts_at
    with db.begin() as conn:
        if earlier_proof == "intent":
            _audit(conn)
        else:
            _intent_success(conn)
    # Keep the late-arriving receipt for deduplication, with its original
    # completion time. Neither publication order may create an active award.
    assert _receipts(db) == [("owner", "crm_intent", "crm-op", None)]
    with db.begin() as conn:
        assert (
            conn.execute(
                text(
                    "SELECT completed_at FROM one_referral_completions WHERE source_kind='crm_intent'"
                )
            ).scalar_one()
            == original_at
        )
        assert (
            conn.execute(text("SELECT COUNT(*) FROM one_referral_activity_receipts")).scalar_one()
            == 0
        )
        assert (
            conn.execute(
                text("SELECT COALESCE(SUM(points),0) FROM one_referral_visible_scores")
            ).scalar_one()
            == 0
        )


@pytest.mark.parametrize(
    "changes",
    [
        {"uid": "other"},
        {"approval": "other"},
        {"approval": ""},
        {"action": "read"},
        {"action": "create"},
        {"status": "failed"},
        {"mcp": "failed"},
        {"readback": "partial"},
    ],
)
def test_crm_owner_approval_action_and_provider_readback_are_required(
    domain_database, monkeypatch, changes
):
    _start(domain_database, monkeypatch)
    with domain_database.begin() as conn:
        _intent(conn)
        _intent_success(conn)
        _audit(conn, **changes)
    assert _receipts(domain_database) == []


@pytest.mark.parametrize(
    "changes",
    [
        {"kind": "revoke"},
        {"state": "preexisting"},
        {"state": "unknown"},
        {"receipt": None},
        {"decision": "declined"},
        {"review_owner": "other"},
        {"directive_state": "confirmed"},
        {"directive_action": "documents.preview"},
    ],
)
def test_drive_requires_actual_grant_and_exact_owner_approval(
    domain_database, monkeypatch, changes
):
    _start(domain_database, monkeypatch)
    with domain_database.begin() as conn:
        _drive(conn, **changes)
    assert _receipts(domain_database) == []


@pytest.mark.parametrize("owner_state", ["missing", "tombstoned"])
def test_all_producers_refuse_unavailable_owner(domain_database, monkeypatch, owner_state):
    db = domain_database
    if owner_state == "tombstoned":
        _start(db, monkeypatch)
        with db.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO account_deletion_tombstones VALUES('sha256:'||encode(sha256(convert_to('owner','UTF8')),'hex'))"
                )
            )
    with db.begin() as conn:
        _location(conn)
        _intent(conn)
        _intent_success(conn)
        _audit(conn)
        _drive(conn)
    assert _receipts(db) == []


def test_rollback_and_migration_replay_preserve_completion_history(domain_database, monkeypatch):
    db = domain_database
    _start(db, monkeypatch)
    with db.begin() as conn:
        _location(conn)
    _sent_mail(db, "owner", "mail-original")
    before = _receipts(db)
    with db.begin() as conn:
        for name in ("480_one_referral_activity_period.sql", MIGRATION.name, MIGRATION.name):
            conn.connection.cursor().execute((MIGRATIONS / name).read_text(encoding="utf-8"))
    assert _receipts(db) == before
    with pytest.raises(Exception, match="482 rollback refused"), db.begin() as conn:
        conn.connection.cursor().execute(
            (MIGRATIONS / "rollback/482_one_referral_domain_completions.rollback.sql").read_text(
                encoding="utf-8"
            )
        )
    assert _receipts(db) == before


def test_install_and_replay_never_scan_historical_terminal_sources(domain_database, monkeypatch):
    db = domain_database
    _actor(db, "owner")
    with db.begin() as conn:
        # Model effects predating the new producer, in this test's isolated
        # schema. Installation must not turn retained records into new actions.
        for trigger, table in (
            ("one_referral_location_completion", "one_action_directive_ledger"),
            ("one_referral_crm_intent_completion", "connected_system_intents"),
            ("one_referral_crm_audit_completion", "connected_system_audit_events"),
            ("one_referral_drive_completion", "drive_share_permission_operations"),
        ):
            conn.exec_driver_sql(f"DROP TRIGGER {trigger} ON {table}")
        _location(conn)
        _intent(conn)
        _intent_success(conn)
        _audit(conn)
        _drive(conn)
    with db.begin() as conn:
        for number in (480, 482, 482):
            path = next(MIGRATIONS.glob(f"{number}_*.sql"))
            conn.connection.cursor().execute(path.read_text(encoding="utf-8"))
    assert _receipts(db) == []
    _start_activity_period(db, monkeypatch)
    with db.begin() as conn:
        conn.execute(text("UPDATE one_action_directive_ledger SET settled_at=clock_timestamp()"))
        conn.execute(text("UPDATE connected_system_intents SET status='succeeded'"))
        conn.execute(
            text("UPDATE drive_share_permission_operations SET settled_at=clock_timestamp()")
        )
    assert _receipts(db) == []
    with db.begin() as conn:
        _location(conn, key="new-effect")
    assert _receipts(db) == [("owner", "location_operation", "new-effect", 10)]


def test_domain_receipts_and_scores_roll_back_with_the_effect_transaction(
    domain_database, monkeypatch
):
    db = domain_database
    _start(db, monkeypatch)
    with pytest.raises(RuntimeError, match="source rolled back"), db.begin() as conn:
        _location(conn)
        _intent(conn)
        _intent_success(conn)
        _audit(conn)
        _drive(conn)
        raise RuntimeError("source rolled back")
    assert _receipts(db) == []
    with db.connect() as conn:
        assert (
            conn.execute(text("SELECT COUNT(*) FROM one_referral_score_events")).scalar_one() == 0
        )


def test_unawarded_installation_rolls_back_without_touching_prior_sources(domain_database):
    db = domain_database
    _actor(db, "owner")
    _sent_mail(db, "owner", "original")
    before = _receipts(db)
    with db.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        conn.connection.cursor().execute(
            (MIGRATIONS / "rollback/482_one_referral_domain_completions.rollback.sql").read_text(
                encoding="utf-8"
            )
        )
    assert _receipts(db) == before
    with db.begin() as conn:
        _location(conn)
    assert _receipts(db) == before
