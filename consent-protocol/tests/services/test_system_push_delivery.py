"""Real PostgreSQL regressions for source-atomic, per-installation alerts."""

import json
import os
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from psycopg2.errors import RaiseException
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError

from db.migration_authority import _replay_sql, build_manifest_entries
from hushh_mcp.services import system_push_delivery as pushes

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def push_db(monkeypatch):
    source = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not source:
        pytest.skip("An isolated PostgreSQL server is required.")
    url = make_url(source).set(drivername="postgresql+psycopg2")
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    name = "system_push_test_" + uuid.uuid4().hex
    with admin.connect() as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    engine = create_engine(url.set(database=name))
    try:
        with engine.begin() as conn:
            conn.execute(
                text("""
                CREATE EXTENSION pgcrypto;
                CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY);
                CREATE TABLE vault_keys(user_id TEXT PRIMARY KEY);
                INSERT INTO actor_profiles VALUES('sender'),('recipient'),('next-owner');
                CREATE TABLE actor_identity_cache(user_id TEXT,display_name TEXT,email TEXT);
                INSERT INTO actor_identity_cache VALUES('sender','Alex',NULL);
                CREATE TABLE one_location_recipient_keys(user_id TEXT,key_id TEXT,status TEXT);
                INSERT INTO one_location_recipient_keys VALUES('recipient','location-key','active');
                CREATE TABLE one_location_share_grants(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                  owner_user_id TEXT DEFAULT 'sender',recipient_user_id TEXT DEFAULT 'recipient',
                  status TEXT DEFAULT 'active',expires_at TIMESTAMPTZ DEFAULT now()+interval '1 hour',
                  duration_hours NUMERIC DEFAULT 1,duration_mode TEXT DEFAULT 'timed',
                  latest_envelope_id UUID DEFAULT gen_random_uuid(),recipient_key_id TEXT DEFAULT 'location-key',
                  created_at TIMESTAMPTZ DEFAULT now(),metadata JSONB DEFAULT '{}');
                CREATE TABLE one_location_access_requests(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                  owner_user_id TEXT DEFAULT 'recipient',requester_user_id TEXT DEFAULT 'sender',
                  status TEXT DEFAULT 'pending',request_revision INTEGER DEFAULT 1,
                  requested_at TIMESTAMPTZ DEFAULT now(),expires_at TIMESTAMPTZ,
                  requested_duration_hours NUMERIC,requested_duration_mode TEXT,extends_grant_id UUID,
                  metadata JSONB DEFAULT '{}');
                CREATE TABLE connection_requests(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                  requester_user_id TEXT DEFAULT 'sender',addressee_user_id TEXT DEFAULT 'recipient',
                  status TEXT DEFAULT 'pending');
                CREATE TABLE one_location_circles(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                  owner_user_id TEXT DEFAULT 'sender',name TEXT DEFAULT 'Family',
                  status TEXT DEFAULT 'active',system_kind TEXT);
                CREATE TABLE one_location_circle_memberships(circle_id UUID,user_id TEXT DEFAULT 'recipient',
                  role TEXT DEFAULT 'member',status TEXT DEFAULT 'active',joined_at TIMESTAMPTZ DEFAULT now(),
                  PRIMARY KEY(circle_id,user_id));
                CREATE TABLE user_push_installations(id BIGSERIAL PRIMARY KEY,user_id TEXT,token TEXT,
                  platform TEXT,device_id UUID DEFAULT gen_random_uuid(),preview_key_id UUID,preview_public_key TEXT,
                  created_at TIMESTAMPTZ DEFAULT now(),updated_at TIMESTAMPTZ DEFAULT now());
                CREATE TABLE user_push_tokens(LIKE user_push_installations INCLUDING ALL);
            """)
            )
        raw = engine.raw_connection()
        with raw.cursor() as cursor:
            cursor.execute((ROOT / "db/migrations/201_account_deletion_tombstones.sql").read_text())
            cursor.execute(
                "ALTER EVENT TRIGGER trg_refresh_account_deletion_guards_after_identity_ddl DISABLE"
            )
            raw.commit()
            entry = build_manifest_entries(ROOT / "db/migrations", ("361_system_push_outbox.sql",))[
                0
            ]
            cursor.execute(_replay_sql(entry))
            cursor.execute((ROOT / "db/migrations/441_sms_alarm_capability.sql").read_text())
        raw.close()

        def execute_raw(sql, params):
            with engine.begin() as conn:
                return SimpleNamespace(
                    data=[dict(row) for row in conn.execute(text(sql), params).mappings()],
                    error=None,
                )

        db = SimpleNamespace(engine=engine, execute_raw=execute_raw)
        monkeypatch.setattr(pushes, "get_db", lambda: db)
        from firebase_admin import messaging

        from api import consent_listener
        from api.utils import firebase_admin
        from hushh_mcp.services.one_location_agent_service import OneLocationAgentService

        monkeypatch.setattr(firebase_admin, "ensure_firebase_admin", lambda: (True, None))
        monkeypatch.setattr(
            OneLocationAgentService,
            "_identity_row",
            lambda self, user: {"user_id": user, "display_name": "Alex"},
        )
        db.sse = []
        db.sent = []
        monkeypatch.setattr(
            consent_listener,
            "publish_user_state_event_threadsafe",
            lambda user, data: db.sse.append((user, data)),
        )
        monkeypatch.setattr(messaging, "send", lambda message: db.sent.append(message))
        yield db
    finally:
        engine.dispose()
        with admin.connect() as conn:
            conn.execute(text(f'DROP DATABASE "{name}" WITH (FORCE)'))
        admin.dispose()


def sql(db, statement, params=None):
    with db.engine.begin() as conn:
        result = conn.execute(text(statement), params or {})
        return [dict(row) for row in result.mappings()] if result.returns_rows else []


@pytest.fixture
def feed_digest_db(push_db, monkeypatch):
    from datetime import datetime, timezone

    from hushh_mcp.services import feed_service
    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from hushh_mcp.services.feed_attention_store import FeedAttentionStore

    for key in ("DEPLOY_ENV", "_DEPLOY_ENV", "APP_ENV"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("ENVIRONMENT", "uat")
    for file in (
        "491_feed_attention.sql",
        "499_feed_attention_settings.sql",
        "500_feed_attention_digest.sql",
        "500_feed_attention_digest.sql",
    ):
        raw = push_db.engine.raw_connection()
        try:
            with raw.cursor() as cursor:
                cursor.execute((ROOT / "db/migrations" / file).read_text())
            raw.commit()
        finally:
            raw.close()
    sql(push_db, "UPDATE feed_attention_runtime SET enabled=TRUE")
    sql(push_db, "INSERT INTO feed_attention_activations(user_id) VALUES('recipient')")
    now = datetime.now(timezone.utc)
    store = FeedAttentionStore(push_db)
    store.update_settings(
        "recipient",
        time_zone="UTC",
        digest_enabled=True,
        digest_times=[now.strftime("%H:%M")],
        default_digest_times=("09:00",),
    )
    monkeypatch.setattr(feed_service, "get_db", lambda: push_db)
    case = SimpleNamespace(id="a" * 64, material_version="b" * 64, protected=False)
    push_db.current_digest = [case]

    def snapshot(self, owner, **options):
        self._require_enabled(owner)
        prefs = self.store.load_preferences(owner, default_digest_times=("09:00",))
        return now, [], {}, {}, prefs, SimpleNamespace(digest=push_db.current_digest)

    monkeypatch.setattr(FeedAttentionService, "_snapshot", snapshot)
    push_db.digest_now, push_db.digest_store = now, store
    return push_db


def test_feed_digest_atomic_claims_are_unique_and_receipts_contain_only_structural_versions(
    feed_digest_db,
):
    from concurrent.futures import ThreadPoolExecutor

    from hushh_mcp.services.feed_attention_digest import queue_owner_digest

    db = feed_digest_db
    reader = SimpleNamespace(_get_db=lambda: db)
    with ThreadPoolExecutor(max_workers=2) as workers:
        results = list(
            workers.map(lambda _: queue_owner_digest(reader, "recipient", db.digest_now), range(2))
        )
    assert sorted(results) == [False, True]
    assert (
        sql(db, "SELECT count(*) AS count FROM system_push_outbox WHERE source_kind='feed_digest'")[
            0
        ]["count"]
        == 1
    )
    receipt = sql(db, "SELECT case_versions FROM feed_attention_digest_deliveries")[0][
        "case_versions"
    ]
    assert receipt == [{"case_id": "a" * 64, "version": "b" * 64}]
    # PostgreSQL must reject private payloads, malformed hashes and structural
    # lookalikes, including lax JSONPath array unwrapping and SQL NULL checks.
    valid = {"case_id": "a" * 64, "version": "b" * 64}
    for invalid in (
        None,
        {},
        [],
        [None],
        [[valid]],
        [valid, None],
        [{"case_id": "a" * 64}],
        [{"version": "b" * 64}],
        [{**valid, "case_id": ["a" * 64]}],
        [{**valid, "version": None}],
        [{**valid, "version": "B" * 64}],
        [{**valid, "case_id": "a" * 63}],
        [{**valid, "title": "private"}],
        [valid] * 21,
    ):
        with pytest.raises(IntegrityError):
            sql(
                db,
                """UPDATE feed_attention_digest_deliveries
                   SET case_versions=CAST(:value AS JSONB)""",
                {"value": json.dumps(invalid)},
            )
    sql(
        db,
        "UPDATE feed_attention_digest_deliveries SET case_versions=CAST(:value AS JSONB)",
        {"value": json.dumps([valid] * 20)},
    )
    assert sql(
        db, "SELECT relrowsecurity FROM pg_class WHERE relname='feed_attention_digest_deliveries'"
    )[0]["relrowsecurity"]


def test_feed_digest_dispatch_rechecks_owner_source_revision_optout_and_has_generic_copy(
    feed_digest_db, monkeypatch
):
    from hushh_mcp.services.feed_attention_digest import queue_owner_digest

    db = feed_digest_db
    assert queue_owner_digest(SimpleNamespace(_get_db=lambda: db), "recipient", db.digest_now)
    event = sql(db, "SELECT * FROM system_push_outbox WHERE source_kind='feed_digest'")[0]
    with db.engine.begin() as conn:
        source = pushes._source(conn, event)
        assert source
        notification = pushes._notification(conn, event, source)
        assert notification["request_url"] == "/one/feed"
        assert notification["body"] == "Open Feed to review your updates."
        assert set(notification["data"]) == {"digest_id"}
        assert pushes._source(conn, {**event, "recipient_user_id": "sender"}) is None
    db.current_digest = []
    with db.engine.begin() as conn:
        assert pushes._source(conn, event) is None
    db.current_digest = [SimpleNamespace(id="a" * 64, material_version="b" * 64, protected=False)]
    db.digest_store.update_settings(
        "recipient", digest_enabled=False, default_digest_times=("09:00",)
    )
    with db.engine.begin() as conn:
        assert pushes._source(conn, event) is None
    # Stored receipt and source proof survive opt-out.
    assert (
        sql(db, "SELECT count(*) AS count FROM feed_attention_digest_deliveries")[0]["count"] == 1
    )


def test_feed_digest_preference_retries_are_idempotent_and_concurrent_patches_do_not_lose_updates(
    feed_digest_db,
):
    from concurrent.futures import ThreadPoolExecutor

    store = feed_digest_db.digest_store
    before = store.load_preferences("recipient", default_digest_times=("09:00",))
    same = store.update_settings(
        "recipient",
        time_zone="UTC",
        digest_enabled=True,
        digest_times=list(before.digest_times),
        default_digest_times=("09:00",),
    )
    assert same.schedule_revision == before.schedule_revision
    with ThreadPoolExecutor(max_workers=2) as workers:
        results = [
            workers.submit(
                store.update_settings, "recipient", default_digest_times=("09:00",), **patch
            )
            for patch in ({"focus_mode": True}, {"digest_times": ["04:12"]})
        ]
        for result in results:
            result.result()
    after = store.load_preferences("recipient", default_digest_times=("09:00",))
    assert after.focus_mode and after.digest_times == ("04:12",) and after.digest_enabled
    assert after.schedule_revision == before.schedule_revision + 2
    assert not store.load_preferences("sender", default_digest_times=("09:00",)).digest_enabled


def test_feed_digest_migration_retains_delivery_state_and_deletion_fence(feed_digest_db):
    from sqlalchemy.exc import DBAPIError

    from hushh_mcp.services.feed_attention_digest import queue_owner_digest

    db = feed_digest_db
    assert queue_owner_digest(SimpleNamespace(_get_db=lambda: db), "recipient", db.digest_now)
    with pytest.raises(DBAPIError, match="feed_digest_has_state"):
        with db.engine.begin() as conn:
            conn.exec_driver_sql(
                (ROOT / "db/migrations/rollback/500_feed_attention_digest.rollback.sql").read_text()
            )
    assert (
        sql(db, "SELECT count(*) AS count FROM feed_attention_digest_deliveries")[0]["count"] == 1
    )
    sql(
        db,
        "INSERT INTO account_deletion_tombstones(user_id_hash) VALUES('sha256:' || encode(digest('sender','sha256'),'hex'))",
    )
    with pytest.raises(IntegrityError) as refused:
        sql(
            db,
            """INSERT INTO feed_attention_digest_deliveries
          (id,user_id,local_date,slot_time,time_zone,scheduled_for,schedule_revision,case_versions)
          SELECT gen_random_uuid(),'sender',local_date,slot_time,time_zone,scheduled_for,schedule_revision,case_versions
          FROM feed_attention_digest_deliveries LIMIT 1""",
        )
    assert refused.value.orig.diag.constraint_name == "account_deletion_tombstone_guard"

    # Account deletion removes only this owner's structural receipts and metrics.
    sql(
        db,
        """INSERT INTO feed_attention_digest_deliveries
        (id,user_id,local_date,slot_time,time_zone,scheduled_for,schedule_revision,case_versions)
        SELECT gen_random_uuid(),'next-owner',local_date,slot_time,time_zone,scheduled_for,schedule_revision,case_versions
        FROM feed_attention_digest_deliveries WHERE user_id='recipient'""",
    )
    sql(
        db,
        """INSERT INTO feed_attention_decision_metrics
        (user_id,source_key,reviewed_case_id,reviewed_version,reviewed_at)
        SELECT owner,repeat('a',64),repeat('b',64),repeat('c',64),now()
        FROM (VALUES ('recipient'),('next-owner')) owners(owner)""",
    )
    sql(db, "DELETE FROM actor_profiles WHERE user_id='recipient'")
    for table in ("feed_attention_digest_deliveries", "feed_attention_decision_metrics"):
        assert sql(db, f"SELECT user_id FROM {table}") == [{"user_id": "next-owner"}]


def test_feed_review_metrics_settle_only_verified_sources_once_after_explicit_review(
    feed_digest_db,
):
    from concurrent.futures import ThreadPoolExecutor
    from dataclasses import replace
    from datetime import timedelta

    from hushh_mcp.services.feed_attention_metrics import observe_resolutions, record_review
    from tests.test_feed_attention_preferences import _event

    db = feed_digest_db
    pending = _event(
        "review-source", actionability="approve", state="pending", materiality="decision"
    )
    case = SimpleNamespace(needs_you=True, events=[pending], id="a" * 64, material_version="c" * 64)
    record_review(db, "recipient", case, db.digest_now)
    record_review(db, "recipient", case, db.digest_now + timedelta(seconds=1))
    record_review(db, "sender", case, db.digest_now)
    assert sql(db, "SELECT count(*) AS count FROM feed_attention_decision_metrics")[0]["count"] == 1

    # A still-blocked/uncertain run is not a resolved problem.
    observe_resolutions(
        db,
        "recipient",
        [replace(pending, state="completed", actionability="act", materiality="blocker")],
        db.digest_now,
    )
    assert (
        sql(db, "SELECT observed_resolved_at FROM feed_attention_decision_metrics")[0][
            "observed_resolved_at"
        ]
        is None
    )
    confirmed = replace(pending, state="approved", actionability="inform", materiality="routine")
    with ThreadPoolExecutor(max_workers=2) as workers:
        list(
            workers.map(
                lambda _: observe_resolutions(
                    db, "recipient", [confirmed], db.digest_now + timedelta(seconds=30)
                ),
                range(2),
            )
        )
    row = sql(
        db,
        "SELECT outcome,EXTRACT(EPOCH FROM observed_resolved_at-reviewed_at) AS seconds FROM feed_attention_decision_metrics",
    )[0]
    assert row["outcome"] == "approved" and row["seconds"] == 30
    assert sql(db, "SELECT count(*) AS count FROM feed_attention_decision_metrics")[0]["count"] == 1


def add_devices(db):
    sql(
        db,
        """INSERT INTO user_push_installations(user_id,token,platform)
        VALUES('recipient','iphone','ios'),('recipient','android','android')""",
    )


def retry_now(db):
    sql(db, "UPDATE system_push_outbox SET due_at=now() WHERE status IN ('pending','leased')")


def replay_migration(db):
    entry = build_manifest_entries(ROOT / "db/migrations", ("361_system_push_outbox.sql",))[0]
    raw = db.engine.raw_connection()
    try:
        with raw.cursor() as cursor:
            cursor.execute(_replay_sql(entry))
        raw.commit()
    finally:
        raw.close()


def test_foreground_sms_read_requires_fresh_publication_and_live_recipient_authority(
    push_db, monkeypatch
):
    from hushh_mcp.services import one_location_agent_service

    db = push_db
    monkeypatch.setattr(one_location_agent_service, "get_db", lambda: db)
    service = one_location_agent_service.OneLocationAgentService()
    grant = sql(
        db,
        """INSERT INTO one_location_share_grants(metadata, latest_envelope_id)
           VALUES('{"share_kind":"sos"}', NULL) RETURNING id""",
    )[0]["id"]
    assert service.list_recent_received_sms_alerts(recipient_user_id="recipient") == []
    sql(db, "INSERT INTO one_location_share_grants DEFAULT VALUES")
    sql(
        db,
        "UPDATE one_location_share_grants SET latest_envelope_id=gen_random_uuid() WHERE id=:id",
        {"id": grant},
    )
    alerts = service.list_recent_received_sms_alerts(recipient_user_id="recipient")
    assert len(alerts) == 1
    assert alerts[0] == {
        "type": "location_share_created",
        "grant_id": str(grant),
        "owner_user_id": "sender",
        "user_id": "recipient",
        "share_kind": "sos",
        "owner_display_label": "Alex",
        "expires_at": alerts[0]["expires_at"],
    }
    assert service.list_recent_received_sms_alerts(recipient_user_id="next-owner") == []
    sql(db, "UPDATE one_location_recipient_keys SET status='revoked'")
    assert service.list_recent_received_sms_alerts(recipient_user_id="recipient") == []
    sql(db, "UPDATE one_location_recipient_keys SET status='active'")
    sql(db, "UPDATE system_push_outbox SET created_at=now()-interval '5 minutes'")
    sql(
        db,
        "UPDATE one_location_share_grants SET latest_envelope_id=gen_random_uuid() WHERE id=:id",
        {"id": grant},
    )
    assert service.list_recent_received_sms_alerts(recipient_user_id="recipient") == []
    sql(db, "UPDATE system_push_outbox SET created_at=now()")
    sql(db, "UPDATE one_location_share_grants SET status='revoked' WHERE id=:id", {"id": grant})
    assert service.list_recent_received_sms_alerts(recipient_user_id="recipient") == []


def test_migration_replay_preserves_intents_and_accepted_devices(push_db):
    db = push_db
    add_devices(db)
    grant = sql(db, "INSERT INTO one_location_share_grants DEFAULT VALUES RETURNING id")[0]["id"]
    pushes.dispatch_system_pushes(db)
    sql(db, "INSERT INTO connection_requests DEFAULT VALUES")
    request = sql(db, "INSERT INTO one_location_access_requests DEFAULT VALUES RETURNING id")[0][
        "id"
    ]
    sql(
        db,
        """UPDATE system_push_outbox SET status='leased',attempts=3,lease_id=:lease
        WHERE source_id=:source""",
        {"lease": uuid.uuid4(), "source": request},
    )
    intents = sql(db, "SELECT * FROM system_push_outbox ORDER BY id")
    accepted = sql(db, "SELECT * FROM system_push_device_deliveries ORDER BY event_id,device_id")
    assert {row["status"] for row in intents} == {"pending", "leased", "sent"}
    assert len(accepted) == 2
    triggers = sql(
        db,
        """SELECT oid,tgname FROM pg_trigger WHERE tgname LIKE 'system_push_%' ORDER BY tgname""",
    )
    for _ in range(2):
        replay_migration(db)
        assert sql(db, "SELECT * FROM system_push_outbox ORDER BY id") == intents
        assert (
            sql(db, "SELECT * FROM system_push_device_deliveries ORDER BY event_id,device_id")
            == accepted
        )
        assert (
            sql(
                db,
                "SELECT oid,tgname FROM pg_trigger WHERE tgname LIKE 'system_push_%' ORDER BY tgname",
            )
            == triggers
        )
    # A later point on an existing grant must not ring again after deployment.
    sql(
        db,
        "UPDATE one_location_share_grants SET latest_envelope_id=gen_random_uuid() WHERE id=:id",
        {"id": grant},
    )
    assert sql(db, "SELECT * FROM system_push_outbox ORDER BY id") == intents
    sql(db, "INSERT INTO connection_requests DEFAULT VALUES")
    assert len(sql(db, "SELECT * FROM system_push_outbox")) == 4
    assert len(db.sent) == 2


def test_migration_replay_creates_missing_trigger_and_rejects_drift(push_db):
    db = push_db
    sql(db, "DROP TRIGGER system_push_connection_request ON connection_requests")
    replay_migration(db)
    sql(db, "INSERT INTO connection_requests DEFAULT VALUES")
    assert len(sql(db, "SELECT * FROM system_push_outbox")) == 1
    sql(db, "ALTER TABLE connection_requests DISABLE TRIGGER system_push_connection_request")
    with pytest.raises(RaiseException, match="System push trigger has unexpected definition"):
        replay_migration(db)
    assert len(sql(db, "SELECT * FROM system_push_outbox")) == 1
    assert sql(
        db,
        "SELECT tgenabled FROM pg_trigger WHERE tgname='system_push_connection_request'",
    ) == [{"tgenabled": "D"}]


@pytest.mark.parametrize("replay", [False, True])
def test_new_outbox_rejects_deleted_recipient_even_with_retained_actor_root(push_db, replay):
    db = push_db
    if replay:
        replay_migration(db)
    sql(
        db,
        """INSERT INTO account_deletion_tombstones(user_id_hash)
        VALUES ('sha256:' || encode(digest('recipient','sha256'),'hex'))""",
    )
    insert = """INSERT INTO system_push_outbox(source_kind,source_id,recipient_user_id)
        VALUES ('share',:source,:user)"""
    with pytest.raises(IntegrityError) as rejected:
        sql(db, insert, {"source": uuid.uuid4(), "user": "recipient"})
    assert rejected.value.orig.pgcode == "23514"
    assert rejected.value.orig.diag.constraint_name == "account_deletion_tombstone_guard"
    sql(db, insert, {"source": uuid.uuid4(), "user": "sender"})
    assert sql(db, "SELECT recipient_user_id FROM system_push_outbox") == [
        {"recipient_user_id": "sender"}
    ]


def test_transition_and_alert_commit_or_rollback_together_and_no_history_replay(push_db):
    db = push_db
    with pytest.raises(RuntimeError), db.engine.begin() as conn:
        conn.execute(text("INSERT INTO one_location_share_grants DEFAULT VALUES"))
        assert conn.execute(text("SELECT count(*) FROM system_push_outbox")).scalar() == 1
        raise RuntimeError("request rolled back")
    assert sql(db, "SELECT * FROM system_push_outbox") == []
    grant = sql(db, "INSERT INTO one_location_share_grants DEFAULT VALUES RETURNING id")[0]["id"]
    # Replaying the operation or publishing another point does not create an alert.
    sql(db, "UPDATE one_location_share_grants SET metadata='{}' WHERE id=:id", {"id": grant})
    assert len(sql(db, "SELECT * FROM system_push_outbox")) == 1
    assert (
        pushes.durable_push_receipt("recipient", "location_share_created", {"grant_id": str(grant)})
        == 0
    )


def test_partial_provider_failure_retries_only_unaccepted_installations(push_db, monkeypatch):
    db = push_db
    add_devices(db)
    sql(db, 'INSERT INTO one_location_share_grants(metadata) VALUES(\'{"share_kind":"sos"}\')')
    from firebase_admin import messaging

    attempts = []

    def send(message):
        attempts.append(message.token)
        if message.token == "android" and attempts.count("android") == 1:
            raise TimeoutError("provider temporarily unavailable")

    monkeypatch.setattr(messaging, "send", send)
    assert pushes.dispatch_system_pushes(db) == 1
    assert sql(db, "SELECT status FROM system_push_outbox")[0]["status"] == "pending"
    retry_now(db)
    assert pushes.dispatch_system_pushes(db) == 1
    assert attempts.count("iphone") == 1
    assert attempts.count("android") == 2
    assert sql(db, "SELECT status FROM system_push_outbox")[0]["status"] == "sent"
    assert len(sql(db, "SELECT * FROM system_push_device_deliveries")) == 2
    assert db.sse[0][1]["message_id"] == db.sse[1][1]["message_id"]
    assert db.sse[0][1]["notification_profile"] == "one_location_sms_emergency"


def test_scheduled_run_notice_uses_one_opaque_web_delivery_for_the_active_pod(push_db, monkeypatch):
    import hashlib
    import json
    import time

    from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused
    from hushh_mcp.services.scheduled_run_notice import (
        ScheduledRunNotice,
        enqueue_scheduled_run_notice,
    )

    db = push_db
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    sql(db, (ROOT / "db/migrations/486_scheduled_run_notifications.sql").read_text())
    sql(
        db,
        """CREATE TABLE personal_agent_registry (
        user_id text, hushh_id text, pod_signing_key_id text, status text,
        deployment_target text, backend text, backend_metadata jsonb
    )""",
    )
    pod, owner, key = "pod-for-notice-test", "recipient", "live-key"
    url = f"https://sandbox.example.test/u/{pod}"
    admission = {
        "version": 1,
        "environment": "dev",
        "ownerId": owner,
        "ownerHash": "sha256:" + hashlib.sha256(owner.encode()).hexdigest(),
        "hushhId": pod,
        "url": url,
    }
    sql(
        db,
        """INSERT INTO personal_agent_registry
        VALUES (:owner,:pod,:key,'provisioned','ace','ace',CAST(:metadata AS JSONB))""",
        {
            "owner": owner,
            "pod": pod,
            "key": key,
            "metadata": json.dumps(
                {"tenancy": "hussh-hosted", "url": url, "hostedAceAdmission": admission}
            ),
        },
    )
    add_devices(db)
    sql(
        db,
        "INSERT INTO user_push_installations(user_id,token,platform) VALUES ('recipient','browser','web')",
    )
    notice = ScheduledRunNotice(
        schedule_id="schedule_" + "a" * 32,
        occurrence_id="b" * 32,
        transition_id="c" * 32,
        transition="finished",
        settled_at=int(time.time()),
    )
    with pytest.raises(ScheduleRefused, match="SCHEDULE_NOTICE_PLACEMENT_REFUSED"):
        enqueue_scheduled_run_notice(
            notice, user_id=owner, pod_id=pod, key_id="replaced-key", db=db
        )
    assert sql(db, "SELECT status FROM system_push_outbox") == []
    enqueue_scheduled_run_notice(notice, user_id=owner, pod_id=pod, key_id=key, db=db)
    enqueue_scheduled_run_notice(notice, user_id=owner, pod_id=pod, key_id=key, db=db)
    assert pushes.dispatch_system_pushes(db) == 1
    assert sql(db, "SELECT status FROM system_push_outbox") == [{"status": "sent"}]
    assert [message.token for message in db.sent] == ["browser"]
    assert db.sent[0].data["occurrence_id"] == notice.occurrence_id
    assert db.sent[0].data["schedule_id"] == notice.schedule_id
    assert db.sent[0].data["user_id"] == owner
    assert "title" not in db.sent[0].data or db.sent[0].data["title"] == "Scheduled run updated"


@pytest.mark.parametrize(
    "metadata", [{}, {"share_kind": "sos"}, {"share_kind": " ", "reason": "sos_panic"}]
)
def test_predeployment_share_point_does_not_replay_an_old_alert(push_db, metadata):
    import json

    db = push_db
    grant = sql(
        db,
        "INSERT INTO one_location_share_grants(metadata) VALUES(CAST(:metadata AS JSONB)) RETURNING id",
        {"metadata": json.dumps(metadata)},
    )[0]["id"]
    # A predeployment source has no intent or acceptance history to deduplicate.
    sql(db, "DELETE FROM system_push_outbox")
    sql(
        db,
        "UPDATE one_location_share_grants SET latest_envelope_id=gen_random_uuid() WHERE id=:id",
        {"id": grant},
    )
    assert sql(db, "SELECT * FROM system_push_outbox") == []


def test_public_request_suppression_is_atomic_and_next_direct_ask_can_alert(push_db):
    db = push_db
    request = sql(
        db,
        """INSERT INTO one_location_access_requests(metadata)
        VALUES('{"notify_owner": false}') RETURNING id""",
    )[0]["id"]
    assert sql(db, "SELECT * FROM system_push_outbox") == []
    sql(
        db,
        """UPDATE one_location_access_requests SET request_revision=2,
        metadata='{"notify_owner": true}' WHERE id=:id""",
        {"id": request},
    )
    assert len(sql(db, "SELECT * FROM system_push_outbox")) == 1
    # A source suppression set before a leased attempt must also fence retries.
    sql(
        db,
        "UPDATE one_location_access_requests SET metadata='{\"notify_owner\": false}' WHERE id=:id",
        {"id": request},
    )
    add_devices(db)
    pushes.dispatch_system_pushes(db)
    assert db.sent == []
    assert sql(db, "SELECT status FROM system_push_outbox")[0]["status"] == "suppressed"


def test_sms_waits_for_encryption_and_an_active_recipient_key(push_db):
    db = push_db
    add_devices(db)
    grant = sql(
        db,
        """INSERT INTO one_location_share_grants(metadata,latest_envelope_id)
        VALUES('{"share_kind":"sos"}',NULL) RETURNING id""",
    )[0]["id"]
    assert sql(db, "SELECT * FROM system_push_outbox") == []
    assert pushes.dispatch_system_pushes(db) == 0
    sql(
        db,
        "UPDATE one_location_share_grants SET latest_envelope_id=gen_random_uuid() WHERE id=:id",
        {"id": grant},
    )
    assert len(sql(db, "SELECT * FROM system_push_outbox")) == 1
    sql(
        db,
        "UPDATE one_location_share_grants SET latest_envelope_id=gen_random_uuid() WHERE id=:id",
        {"id": grant},
    )
    assert len(sql(db, "SELECT * FROM system_push_outbox")) == 1
    sql(db, "UPDATE one_location_recipient_keys SET status='revoked'")
    pushes.dispatch_system_pushes(db)
    assert db.sent == []
    assert sql(db, "SELECT status FROM system_push_outbox")[0]["status"] == "suppressed"


@pytest.mark.parametrize("stop", ["status='revoked'", "expires_at=now()-interval '1 second'"])
def test_revoked_or_expired_sms_never_alerts_on_retry(push_db, monkeypatch, stop):
    db = push_db
    add_devices(db)
    grant = sql(
        db,
        'INSERT INTO one_location_share_grants(metadata) VALUES(\'{"share_kind":"sos"}\') RETURNING id',
    )[0]["id"]
    from api.utils import firebase_admin

    monkeypatch.setattr(firebase_admin, "ensure_firebase_admin", lambda: (False, None))
    pushes.dispatch_system_pushes(db)
    sql(db, f"UPDATE one_location_share_grants SET {stop} WHERE id=:id", {"id": grant})
    monkeypatch.setattr(firebase_admin, "ensure_firebase_admin", lambda: (True, None))
    retry_now(db)
    pushes.dispatch_system_pushes(db)
    assert db.sent == []
    assert sql(db, "SELECT status FROM system_push_outbox")[0]["status"] == "suppressed"


def test_registration_recovery_keeps_live_sms_independent_of_firebase(push_db):
    db = push_db
    sql(db, 'INSERT INTO one_location_share_grants(metadata) VALUES(\'{"share_kind":"sos"}\')')
    pushes.dispatch_system_pushes(db)
    assert db.sse[0][0] == "recipient"
    assert db.sse[0][1]["share_kind"] == "sos"
    assert db.sent == []
    assert sql(db, "SELECT status FROM system_push_outbox")[0]["status"] == "pending"
    add_devices(db)
    retry_now(db)
    pushes.dispatch_system_pushes(db)
    assert {message.token for message in db.sent} == {"iphone", "android"}


def test_account_transfer_is_rechecked_before_provider_send(push_db, monkeypatch):
    db = push_db
    add_devices(db)
    sql(db, "INSERT INTO connection_requests DEFAULT VALUES")
    from api.utils import firebase_admin

    def change_owner_before_send():
        sql(
            db,
            """WITH moved AS (DELETE FROM user_push_installations WHERE token='iphone'
              RETURNING token,platform,device_id)
            INSERT INTO user_push_installations(user_id,token,platform,device_id)
            SELECT 'next-owner',token,platform,device_id FROM moved""",
        )
        return True, None

    monkeypatch.setattr(firebase_admin, "ensure_firebase_admin", change_owner_before_send)
    pushes.dispatch_system_pushes(db)
    assert [message.token for message in db.sent] == ["android"]


def test_last_device_transfer_does_not_claim_a_successful_alert(push_db, monkeypatch):
    db = push_db
    sql(
        db,
        "INSERT INTO user_push_installations(user_id,token,platform) VALUES('recipient','iphone','ios')",
    )
    sql(db, "INSERT INTO connection_requests DEFAULT VALUES")
    from api.utils import firebase_admin

    def change_owner_before_send():
        sql(
            db,
            """WITH moved AS (DELETE FROM user_push_installations RETURNING token,platform,device_id)
            INSERT INTO user_push_installations(user_id,token,platform,device_id)
            SELECT 'next-owner',token,platform,device_id FROM moved""",
        )
        return True, None

    monkeypatch.setattr(firebase_admin, "ensure_firebase_admin", change_owner_before_send)
    pushes.dispatch_system_pushes(db)
    assert db.sent == []
    assert sql(db, "SELECT status FROM system_push_outbox")[0]["status"] == "pending"


def test_expired_worker_lease_recovers_without_replaying_an_accepted_device(push_db):
    db = push_db
    add_devices(db)
    sql(db, "INSERT INTO connection_requests DEFAULT VALUES")
    old_lease = uuid.uuid4()
    event = sql(
        db,
        """UPDATE system_push_outbox SET status='leased',attempts=1,
        lease_id=:lease,due_at=now()-interval '1 second' RETURNING id""",
        {"lease": old_lease},
    )[0]["id"]
    sql(
        db,
        """INSERT INTO system_push_device_deliveries(event_id,device_id)
        SELECT :event,device_id FROM user_push_installations WHERE token='iphone'""",
        {"event": event},
    )
    assert pushes.dispatch_system_pushes(db) == 1
    assert [message.token for message in db.sent] == ["android"]
    current = sql(db, "SELECT * FROM system_push_outbox")[0]
    assert current["status"] == "sent"
    assert current["attempts"] == 2
    assert current["lease_id"] != old_lease
    # A late completion from the dead worker cannot overwrite the new lease.
    sql(
        db,
        "UPDATE system_push_outbox SET status='pending' WHERE id=:id AND lease_id=:lease",
        {"id": event, "lease": old_lease},
    )
    assert sql(db, "SELECT status FROM system_push_outbox")[0]["status"] == "sent"


def test_approval_does_not_duplicate_its_own_location_alert(push_db):
    db = push_db
    sql(
        db,
        'INSERT INTO one_location_share_grants(metadata) VALUES(\'{"reason":"request_approved"}\')',
    )
    assert sql(db, "SELECT * FROM system_push_outbox") == []


def test_request_revision_and_membership_epoch_bound_recovery(push_db):
    db = push_db
    request = sql(db, "INSERT INTO one_location_access_requests DEFAULT VALUES RETURNING id")[0][
        "id"
    ]
    sql(
        db,
        "UPDATE one_location_access_requests SET request_revision=2 WHERE id=:id",
        {"id": request},
    )
    circle = sql(db, "INSERT INTO one_location_circles DEFAULT VALUES RETURNING id")[0]["id"]
    sql(db, "INSERT INTO one_location_circle_memberships(circle_id) VALUES(:id)", {"id": circle})
    sql(
        db,
        "UPDATE one_location_circle_memberships SET status='removed' WHERE circle_id=:id",
        {"id": circle},
    )
    sql(
        db,
        "UPDATE one_location_circle_memberships SET status='active',joined_at=now() WHERE circle_id=:id",
        {"id": circle},
    )
    add_devices(db)
    pushes.dispatch_system_pushes(db)
    statuses = [
        row["status"]
        for row in sql(db, "SELECT status FROM system_push_outbox ORDER BY created_at,id")
    ]
    assert statuses.count("suppressed") == 2
    assert statuses.count("sent") == 2
    assert len(db.sent) == 4


def test_location_request_alert_preserves_the_requested_duration(push_db):
    db = push_db
    add_devices(db)
    sql(
        db,
        """INSERT INTO one_location_access_requests(requested_duration_hours,requested_duration_mode)
        VALUES(2,'timed')""",
    )
    pushes.dispatch_system_pushes(db)
    assert len(db.sent) == 2
    assert db.sent[0].notification.title == "Location access request"
    assert db.sent[0].notification.body == "Alex is asking to view your location for 2 hours."
    assert db.sent[0].data["requested_duration_hours"] == "2.0"


def test_migration_rollback_removes_only_delivery_infrastructure(push_db):
    db = push_db
    sql(db, "INSERT INTO connection_requests DEFAULT VALUES")
    raw = db.engine.raw_connection()
    with raw.cursor() as cursor:
        cursor.execute(
            (ROOT / "db/migrations/rollback/361_system_push_outbox.rollback.sql").read_text()
        )
    raw.close()
    assert sql(db, "SELECT count(*) AS n FROM connection_requests")[0]["n"] == 1
    sql(db, "INSERT INTO connection_requests DEFAULT VALUES")


def test_feed_digest_zero_state_stays_quiet_and_provider_acceptance_does_not_repeat_unchanged_cases(
    feed_digest_db,
):
    from datetime import timedelta

    from hushh_mcp.services.feed_attention_digest import queue_owner_digest

    db = feed_digest_db
    reader = SimpleNamespace(_get_db=lambda: db)
    saved = db.current_digest
    db.current_digest = []
    assert queue_owner_digest(reader, "recipient", db.digest_now) is False
    assert not sql(db, "SELECT id FROM feed_attention_digest_deliveries")
    db.current_digest = saved
    add_devices(db)
    assert queue_owner_digest(reader, "recipient", db.digest_now)
    assert pushes.dispatch_system_pushes(db) == 1
    assert db.sent
    assert (
        sql(db, "SELECT accepted_at FROM feed_attention_digest_deliveries")[0]["accepted_at"]
        is not None
    )
    sent = len(db.sent)
    assert pushes.dispatch_system_pushes(db) == 0 and len(db.sent) == sent
    later = db.digest_now + timedelta(hours=1)
    db.digest_store.update_settings(
        "recipient", digest_times=[later.strftime("%H:%M")], default_digest_times=("09:00",)
    )
    assert queue_owner_digest(reader, "recipient", later) is False
    assert len(sql(db, "SELECT id FROM feed_attention_digest_deliveries")) == 1


def test_feed_digest_empty_schema_down_path_preserves_base_attention_and_can_replay(feed_digest_db):
    from hushh_mcp.services.feed_attention_digest import schema_ready

    db = feed_digest_db
    sql(db, "DELETE FROM feed_attention_settings WHERE user_id='recipient'")
    raw = db.engine.raw_connection()
    try:
        raw.autocommit = True
        with raw.cursor() as cursor:
            cursor.execute(
                (ROOT / "db/migrations/rollback/500_feed_attention_digest.rollback.sql").read_text()
            )
    finally:
        raw.close()
    with db.engine.begin() as conn:
        assert not schema_ready(conn)
    assert sql(db, "SELECT enabled FROM feed_attention_runtime")[0]["enabled"] is True
    prefs = db.digest_store.update_settings(
        "recipient", focus_mode=True, default_digest_times=("09:00",)
    )
    assert prefs.focus_mode and not prefs.digest_enabled
    raw = db.engine.raw_connection()
    try:
        with raw.cursor() as cursor:
            cursor.execute((ROOT / "db/migrations/500_feed_attention_digest.sql").read_text())
        raw.commit()
    finally:
        raw.close()
    with db.engine.begin() as conn:
        assert schema_ready(conn)
    assert db.digest_store.load_preferences("recipient", default_digest_times=("09:00",)).focus_mode


def test_feed_digest_retained_deleted_owner_is_refused_before_source_read_and_provider(
    feed_digest_db, monkeypatch
):
    from hushh_mcp.services.feed_attention_digest import queue_owner_digest
    from hushh_mcp.services.feed_attention_service import FeedAttentionService

    db = feed_digest_db
    assert queue_owner_digest(SimpleNamespace(_get_db=lambda: db), "recipient", db.digest_now)
    event = sql(db, "SELECT * FROM system_push_outbox WHERE source_kind='feed_digest'")[0]
    add_devices(db)
    sql(
        db,
        "INSERT INTO account_deletion_tombstones(user_id_hash) VALUES('sha256:' || encode(digest('recipient','sha256'),'hex'))",
    )

    def forbidden_snapshot(*args, **kwargs):
        pytest.fail("Deleted owner must be refused before Feed source reads")

    monkeypatch.setattr(FeedAttentionService, "_snapshot", forbidden_snapshot)
    with db.engine.begin() as conn:
        assert pushes._source(conn, event) is None
    pushes.dispatch_system_pushes(db)
    assert db.sent == []
    assert (
        sql(db, "SELECT status FROM system_push_outbox WHERE source_kind='feed_digest'")[0][
            "status"
        ]
        == "suppressed"
    )


def test_feed_digest_old_accepted_versions_survive_more_than_a_thousand_newer_summaries(
    feed_digest_db,
):
    from datetime import timedelta

    from hushh_mcp.services.feed_attention_digest import queue_owner_digest

    db = feed_digest_db
    reader = SimpleNamespace(_get_db=lambda: db)
    assert queue_owner_digest(reader, "recipient", db.digest_now)
    sql(
        db,
        "UPDATE feed_attention_digest_deliveries SET accepted_at=now(),created_at=now()-interval '2000 days'",
    )
    sql(db, "DELETE FROM system_push_outbox WHERE source_kind='feed_digest'")
    sql(
        db,
        """INSERT INTO feed_attention_digest_deliveries
      (id,user_id,local_date,slot_time,time_zone,scheduled_for,schedule_revision,case_versions,accepted_at)
      SELECT gen_random_uuid(),'recipient',CURRENT_DATE-i,'09:00','UTC',now(),1,
        jsonb_build_array(jsonb_build_object('case_id',encode(digest(i::text,'sha256'),'hex'),'version',repeat('d',64))),now()
      FROM generate_series(1,1001) i""",
    )
    assert not queue_owner_digest(reader, "recipient", db.digest_now + timedelta(days=1))
    assert (
        sql(db, "SELECT count(*) AS count FROM system_push_outbox WHERE source_kind='feed_digest'")[
            0
        ]["count"]
        == 0
    )


def test_feed_preferences_do_not_checkout_another_connection_inside_the_owner_write(feed_digest_db):
    from hushh_mcp.services.feed_attention_store import FeedAttentionStore

    engine = create_engine(feed_digest_db.engine.url, pool_size=1, max_overflow=0, pool_timeout=0.5)
    try:

        def execute_raw(statement, params):
            with engine.begin() as conn:
                return SimpleNamespace(
                    data=[dict(row) for row in conn.execute(text(statement), params).mappings()]
                )

        store = FeedAttentionStore(SimpleNamespace(engine=engine, execute_raw=execute_raw))
        result = store.update_settings(
            "recipient", focus_mode=True, default_digest_times=("09:00",)
        )
        assert result.focus_mode and result.digest_enabled
    finally:
        engine.dispose()


@pytest.mark.asyncio
async def test_feed_digest_shutdown_drains_a_real_source_read_blocked_by_ddl(
    feed_digest_db, monkeypatch
):
    import asyncio
    import threading
    import time
    from concurrent.futures import ThreadPoolExecutor

    from hushh_mcp.services import feed_attention_digest, feed_attention_push
    from hushh_mcp.services.feed_attention_service import FeedAttentionService

    db = feed_digest_db
    locked, release, drained = threading.Event(), threading.Event(), threading.Event()
    original = FeedAttentionService._snapshot

    def snapshot(self, owner, **options):
        self.reader._get_db().execute_raw("SELECT count(*) FROM one_location_share_grants", {})
        return original(self, owner, **options)

    def hold_source():
        with db.engine.begin() as conn:
            conn.execute(text("LOCK TABLE one_location_share_grants IN ACCESS EXCLUSIVE MODE"))
            locked.set()
            release.wait(5)  # Rescue a regressed worker so the test itself cannot hang.

    def sweep(**options):
        try:
            return feed_attention_digest.queue_owner_digest(
                SimpleNamespace(_get_db=lambda: db),
                "recipient",
                db.digest_now,
                stop_event=options["stop_event"],
            )
        finally:
            drained.set()

    monkeypatch.setattr(FeedAttentionService, "_snapshot", snapshot)
    monkeypatch.setattr(feed_attention_digest, "run_digest_sweep", sweep)
    with ThreadPoolExecutor(max_workers=1) as pool:
        holder = pool.submit(hold_source)
        task = None
        try:
            assert await asyncio.to_thread(locked.wait, 2)
            task = asyncio.create_task(
                feed_attention_push._digest_tick(feed_attention_digest.DigestSweepCursor())
            )
            deadline = time.monotonic() + 2
            waiting = False
            while time.monotonic() < deadline:
                waiting = bool(
                    await asyncio.to_thread(
                        sql,
                        db,
                        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query='SELECT count(*) FROM one_location_share_grants'",
                    )
                )
                if waiting:
                    break
                await asyncio.sleep(0.02)
            assert waiting, "The actual source SELECT must be waiting behind DDL"
            started = time.monotonic()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert drained.is_set() and not release.is_set()
            assert time.monotonic() - started < 3
        finally:
            release.set()
            if task and not task.done():
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            holder.result(timeout=2)
