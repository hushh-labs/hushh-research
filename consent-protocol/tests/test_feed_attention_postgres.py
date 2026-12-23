"""Admission, grouping and recovery on disposable PostgreSQL."""

import json
import uuid

import pytest
from sqlalchemy import text

from tests import test_feed_account_session_postgres as account_fixture

# Reuse the existing isolated real-PostgreSQL fixture, not a second schema.
feed_db = account_fixture.feed_db
session, seed = account_fixture.session, account_fixture.seed
OWNER, OTHER = account_fixture.OWNER, account_fixture.OTHER


def _prepare_attention_sources(feed_db, monkeypatch):
    """The opt-in contract uses this suite's attested disposable PostgreSQL."""
    for key in ("DEPLOY_ENV", "_DEPLOY_ENV", "APP_ENV"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("ENVIRONMENT", "uat")
    with feed_db.begin() as connection:
        connection.execute(
            text("""
          CREATE TABLE actor_profiles(user_id TEXT PRIMARY KEY);
          INSERT INTO actor_profiles VALUES ('feed-session-owner'),('feed-session-other');
          CREATE FUNCTION install_account_deletion_write_guards() RETURNS void
            LANGUAGE sql AS 'SELECT';
          CREATE TABLE connection_requests(id UUID PRIMARY KEY, requester_user_id TEXT,
            addressee_user_id TEXT,status TEXT,created_at TIMESTAMPTZ DEFAULT now());
        """)
        )


@pytest.fixture
def attention_db(feed_db, monkeypatch):
    _prepare_attention_sources(feed_db, monkeypatch)
    from tests.feed_fixture_support import apply_fixture_migrations

    apply_fixture_migrations(feed_db, ["491_feed_attention.sql"])
    apply_fixture_migrations(feed_db, ["491_feed_attention.sql"])
    with feed_db.begin() as connection:
        assert (
            connection.execute(text("SELECT enabled FROM feed_attention_runtime")).scalar_one()
            is False
        )
        assert (
            connection.execute(text("SELECT count(*) FROM feed_attention_activations")).scalar_one()
            == 0
        )
        connection.execute(text("UPDATE feed_attention_runtime SET enabled=TRUE"))
        connection.execute(
            text("INSERT INTO feed_attention_activations(user_id) VALUES(:owner)"), {"owner": OWNER}
        )
    return feed_db


def test_dev_location_keeps_legacy_before_uat_feed_attention(feed_db, monkeypatch):
    from db import migrate
    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from tests.feed_fixture_support import apply_fixture_migrations

    _prepare_attention_sources(feed_db, monkeypatch)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("ENVIRONMENT", "dev")
    location = "489_one_location_circle_trip_duration_720h.sql"
    feed = "491_feed_attention.sql"
    base_files = migrate.BASE_RELEASE_MIGRATION_FILES
    uat_files = migrate.release_migration_files("uat")
    assert location in base_files and feed not in base_files
    assert uat_files.index(location) < uat_files.index(feed)
    with feed_db.begin() as connection:
        connection.execute(
            text(
                "ALTER TABLE one_location_share_grants ADD COLUMN IF NOT EXISTS source_circle_id UUID"
            )
        )
    seed(feed_db, OWNER, [("result", "kai", "kai_analysis_completed", {})])
    reader = session(feed_db)
    baseline = reader.list_feed(OWNER)
    assert baseline["items"]
    apply_fixture_migrations(feed_db, [location])
    attention = FeedAttentionService(reader)
    assert attention.capabilities(OWNER)["enabled"] is False
    assert reader.list_feed(OWNER)["items"] == baseline["items"]
    with feed_db.connect() as connection:
        assert connection.scalar(text("SELECT to_regclass('feed_attention_runtime')")) is None
        assert connection.scalar(
            text("""
            SELECT pg_get_constraintdef(oid) LIKE '%720%'
            FROM pg_constraint WHERE conrelid = 'one_location_share_grants'::regclass
              AND conname = 'one_location_share_grants_duration_contract'
        """)
        )
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("ENVIRONMENT", "uat")
    apply_fixture_migrations(feed_db, [feed])
    with feed_db.begin() as connection:
        assert connection.scalar(text("SELECT enabled FROM feed_attention_runtime")) is False
        connection.execute(text("UPDATE feed_attention_runtime SET enabled = TRUE"))
        connection.execute(
            text("INSERT INTO feed_attention_activations(user_id) VALUES(:id)"), {"id": OWNER}
        )
    assert attention.capabilities(OWNER)["enabled"] is True
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("ENVIRONMENT", "dev")
    assert attention.capabilities(OWNER)["enabled"] is False
    assert reader.list_feed(OWNER)["items"] == baseline["items"]


def _seed_grouped_cases(attention_db):
    operation = str(uuid.uuid4())
    grants = [str(uuid.uuid4()) for _ in range(10)]
    with attention_db.begin() as connection:
        for index, grant in enumerate(grants):
            connection.execute(
                text("""INSERT INTO one_location_share_grants
              (id,owner_user_id,recipient_user_id,recipient_key_id,expires_at,metadata)
              VALUES(CAST(:id AS UUID),:owner,:peer,'key',now()+interval '2 hours',CAST(:metadata AS JSONB))"""),
                {
                    "id": grant,
                    "owner": OWNER,
                    "peer": f"peer-{index}",
                    "metadata": json.dumps(
                        {"client_operation_id": operation, "share_kind": "share"}
                    ),
                },
            )
    for grant in grants:
        account_fixture.policy_event(
            attention_db, OWNER, "location_share_created", {"share_kind": "share"}, source=grant
        )
    requests = [str(uuid.uuid4()) for _ in range(20)]
    with attention_db.begin() as connection:
        for index, request in enumerate(requests):
            connection.execute(
                text(
                    "INSERT INTO connection_requests(id,requester_user_id,addressee_user_id,status) VALUES(CAST(:id AS UUID),:owner,:peer,'accepted')"
                ),
                {"id": request, "owner": OWNER, "peer": f"connection-peer-{index}"},
            )
    for request in requests:
        account_fixture.policy_event(
            attention_db, OWNER, "connection_accepted", {}, source=request, domain="connections"
        )
    for _ in range(3):
        with attention_db.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO connection_requests VALUES(CAST(:id AS UUID),:peer,:owner,'pending',now())"
                ),
                {"id": str(uuid.uuid4()), "peer": OTHER, "owner": OWNER},
            )
    return grants


def test_opt_in_attention_groups_real_sources_retains_proof_and_preserves_legacy(
    attention_db, monkeypatch
):
    from hushh_mcp.services.feed_attention_service import AttentionUnavailable, FeedAttentionService

    grants = _seed_grouped_cases(attention_db)
    legacy = session(attention_db)
    baseline = legacy.list_feed(OWNER, limit=100)
    attention = FeedAttentionService(session(attention_db))
    page = attention.page(OWNER)
    assert sorted(case["child_count"] for case in page["items"]) == [3, 10, 20]
    location = next(case for case in page["items"] if case["agent"] == "location")
    assert len({child["source_id"] for child in location["children"]}) == 10
    with pytest.raises(AttentionUnavailable):
        attention.page(OTHER)
    attention.feedback(OWNER, location["id"], location["material_version"], "dismiss")
    assert location["id"] not in {case["id"] for case in attention.page(OWNER)["items"]}
    assert attention.detail(OWNER, location["id"])["child_count"] == 10
    assert len(attention.search_proof(OWNER, scope="location")["items"]) == 10
    with attention_db.connect() as connection:
        assert (
            connection.execute(
                text("SELECT count(*) FROM feed_events WHERE dismissed_at IS NOT NULL")
            ).scalar_one()
            == 0
        )
    # Source change, not a new notification/transport ID, resurfaces the same case.
    with attention_db.begin() as connection:
        connection.execute(
            text(
                "UPDATE one_location_share_grants SET expires_at=expires_at+interval '1 hour' WHERE id=CAST(:id AS UUID)"
            ),
            {"id": grants[0]},
        )
    assert location["id"] in {case["id"] for case in attention.page(OWNER)["items"]}
    assert legacy.list_feed(OWNER, limit=100)["items"] == baseline["items"]
    proof = legacy.search_activity(OWNER, scope="location")["items"]
    assert len(proof) == 10
    with attention_db.begin() as connection:
        connection.execute(text("UPDATE feed_attention_runtime SET enabled=FALSE"))
    with pytest.raises(AttentionUnavailable):
        attention.page(OWNER)

    assert legacy.list_feed(OWNER, limit=100)["items"] == baseline["items"]
    assert legacy.search_activity(OWNER, scope="location")["items"] == proof
    with attention_db.begin() as connection:
        assert (
            connection.execute(text("SELECT count(*) FROM one_location_share_grants")).scalar_one()
            == 10
        )
        assert (
            connection.execute(text("SELECT count(*) FROM feed_attention_case_state")).scalar_one()
            == 1
        )
        connection.execute(text("UPDATE feed_attention_runtime SET enabled=TRUE"))
    assert attention.capabilities(OWNER)["enabled"] is True
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    assert attention.capabilities(OWNER)["enabled"] is False
    with pytest.raises(AttentionUnavailable):
        attention.page(OWNER)


def test_attention_flag_missing_or_conflicting_lane_fails_closed(attention_db, monkeypatch):
    from hushh_mcp.services.feed_attention_service import FeedAttentionService

    attention = FeedAttentionService(session(attention_db))
    monkeypatch.delenv("HUSHH_DEPLOY_ENV")
    assert attention.capabilities(OWNER)["enabled"] is False
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("DEPLOY_ENV", "dev")
    assert attention.capabilities(OWNER)["enabled"] is False


@pytest.mark.parametrize(
    "missing",
    [
        "feed_attention_runtime",
        "feed_attention_activations",
        "feed_attention_case_state",
        "feed_attention_preferences",
    ],
)
def test_attention_missing_or_partial_schema_selects_legacy(attention_db, missing, caplog):
    from unittest.mock import patch

    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from tests.routes.test_feed_route import _client

    reader = session(attention_db)
    attention = FeedAttentionService(reader)
    assert attention.capabilities(OWNER)["enabled"] is True  # negative control
    baseline = reader.list_feed(OWNER)
    with attention_db.begin() as connection:
        connection.execute(text(f'DROP TABLE "{missing}"'))
    # The other tables remain: partial installation must never enable preview.
    assert attention.capabilities(OWNER)["enabled"] is False
    with patch("api.routes.one.feed_attention.service", return_value=attention):
        client = _client(OWNER)
        assert client.get("/api/one/feed/attention/capabilities").json()["enabled"] is False
        response = client.get("/api/one/feed/attention")
    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "FEED_ATTENTION_DISABLED"
    legacy = reader.list_feed(OWNER)
    assert legacy["items"] == baseline["items"]
    assert legacy["unread_count"] == baseline["unread_count"]
    assert legacy["read_snapshot"]["fingerprint"] == baseline["read_snapshot"]["fingerprint"]
    assert "required table or column is missing" in caplog.text


@pytest.mark.parametrize(
    "table,column",
    [
        ("feed_attention_runtime", "revision"),
        ("feed_attention_activations", "created_at"),
        ("feed_attention_case_state", "dismissed_version"),
        ("feed_attention_preferences", "scope_key"),
    ],
)
def test_attention_missing_required_column_selects_legacy(attention_db, table, column):
    from hushh_mcp.services.feed_attention_service import AttentionUnavailable, FeedAttentionService

    attention = FeedAttentionService(session(attention_db))
    assert attention.capabilities(OWNER)["enabled"] is True
    with attention_db.begin() as connection:
        connection.execute(text(f'ALTER TABLE "{table}" DROP COLUMN "{column}" CASCADE'))
    assert attention.capabilities(OWNER)["enabled"] is False
    with pytest.raises(AttentionUnavailable):
        attention.page(OWNER)


def test_attention_only_runtime_present_selects_legacy(attention_db):
    from hushh_mcp.services.feed_attention_service import FeedAttentionService

    with attention_db.begin() as connection:
        connection.execute(
            text(
                "DROP TABLE feed_attention_activations,feed_attention_case_state,feed_attention_preferences"
            )
        )
    assert FeedAttentionService(session(attention_db)).capabilities(OWNER)["enabled"] is False


def test_attention_account_activation_and_global_rollback_apply_on_next_request(attention_db):
    from unittest.mock import patch

    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from tests.routes.test_feed_route import _client

    attention = FeedAttentionService(session(attention_db))
    path = "/api/one/feed/attention"
    with patch("api.routes.one.feed_attention.service", return_value=attention):
        listed, other = _client(OWNER), _client(OTHER)
        assert listed.get(path + "/capabilities").json()["enabled"] is True
        assert listed.get(path).status_code == 200
        assert other.get(path + "/capabilities").json()["enabled"] is False
        assert other.get(path).status_code == 404
        detail = other.get(path + "/" + "a" * 64)
        assert detail.status_code == 404
        assert detail.json()["detail"]["code"] == "FEED_ATTENTION_DISABLED"
        assert (
            other.post(
                path + "/" + "a" * 64 + "/feedback",
                json={"operation": "dismiss", "material_version": "b" * 64},
            ).status_code
            == 404
        )
        with patch(
            "hushh_mcp.services.feed_attention_service.FeedAttentionService", return_value=attention
        ):
            assert (
                other.post("/api/one/feed/search", json={"attention_proof": True}).status_code
                == 404
            )
        with attention_db.begin() as connection:
            connection.execute(text("UPDATE feed_attention_runtime SET enabled=FALSE"))
        assert listed.get(path + "/capabilities").json()["enabled"] is False
        assert listed.get(path).status_code == other.get(path).status_code == 404
        with attention_db.begin() as connection:
            connection.execute(text("UPDATE feed_attention_runtime SET enabled=TRUE"))
            connection.execute(
                text("DELETE FROM feed_attention_activations WHERE user_id=:owner"),
                {"owner": OWNER},
            )
        assert listed.get(path + "/capabilities").json()["enabled"] is False
        assert listed.get(path).status_code == 404
        # Global ON with a default-empty activation list admits nobody.
        assert other.get(path).status_code == 404
    with attention_db.connect() as connection:
        assert (
            connection.execute(text("SELECT count(*) FROM feed_attention_activations")).scalar_one()
            == 0
        )


@pytest.mark.parametrize("operation", ["page", "detail", "feedback", "proof"])
def test_attention_schema_removed_after_admission_is_disabled_not_503(
    attention_db, monkeypatch, operation
):
    from unittest.mock import patch

    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from tests.routes.test_feed_route import _client

    attention = FeedAttentionService(session(attention_db))
    check = attention._require_enabled

    def checked(owner):
        check(owner)
        with attention_db.begin() as connection:
            connection.execute(text("DROP TABLE IF EXISTS feed_attention_case_state"))

    monkeypatch.setattr(attention, "_require_enabled", checked)
    path = "/api/one/feed/attention"
    with (
        patch("api.routes.one.feed_attention.service", return_value=attention),
        patch(
            "hushh_mcp.services.feed_attention_service.FeedAttentionService", return_value=attention
        ),
    ):
        client = _client(OWNER)
        if operation == "page":
            response = client.get(path)
        elif operation == "detail":
            response = client.get(path + "/" + "a" * 64)
        elif operation == "feedback":
            response = client.post(
                path + "/" + "a" * 64 + "/feedback",
                json={"operation": "dismiss", "material_version": "b" * 64},
            )
        else:
            response = client.post("/api/one/feed/search", json={"attention_proof": True})
    assert response.status_code == 404, response.json()
    assert response.json()["detail"]["code"] == "FEED_ATTENTION_DISABLED"


@pytest.mark.parametrize(
    ("kind", "intent"), [("check_in", "location_check_in"), ("share", "location_share")]
)
@pytest.mark.parametrize("end_state", ["revoked", "expired"])
def test_group_retains_each_authorized_grant_and_mixed_state(attention_db, kind, intent, end_state):
    from hushh_mcp.services.feed_attention_service import FeedAttentionService

    with attention_db.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY, display_name TEXT, email TEXT, photo_url TEXT, custom_photo_url TEXT)"
            )
        )
    operation = str(uuid.uuid4())
    grants = [str(uuid.uuid4()) for _ in range(11)]
    for index, grant in enumerate(grants):
        owner = OWNER if index < 10 else OTHER
        with attention_db.begin() as conn:
            conn.execute(
                text("""
                INSERT INTO one_location_share_grants
                    (id,owner_user_id,recipient_user_id,recipient_key_id,duration_mode,metadata)
                VALUES (:id,:owner,:peer,'key','until_stopped',CAST(:facts AS jsonb))
            """),
                {
                    "id": grant,
                    "owner": owner,
                    "peer": f"peer-{index}",
                    "facts": json.dumps({"client_operation_id": operation, "share_kind": kind}),
                },
            )
        account_fixture.policy_event(
            attention_db, owner, "location_share_created", {"share_kind": kind}, source=grant
        )
    reader = session(attention_db)
    if kind == "check_in":
        assert len(reader.list_feed(OWNER)["items"]) == 1
    service = FeedAttentionService(reader)
    page = service.page(OWNER)
    assert page["unread_count"] == 1
    (case,) = page["items"]
    assert case["child_count"] == 10
    assert case["intent"] == intent
    assert case["state"] == "active"
    with attention_db.begin() as conn:
        conn.execute(
            text("UPDATE one_location_share_grants SET status=:state WHERE id=:id"),
            {"id": grants[9], "state": end_state},
        )
    account_fixture.policy_event(
        attention_db, OWNER, f"location_share_{end_state}", {"share_kind": kind}, source=grants[9]
    )
    detail = service.detail(OWNER, case["id"])
    assert detail["child_count"] == 10
    assert detail["state"] == "partially active"
    assert {child["source_id"]: child["state"] for child in detail["children"]} == {
        grant: "active" if index < 9 else end_state for index, grant in enumerate(grants[:10])
    }
    (updated,) = service.page(OWNER)["items"]
    assert updated["id"] == case["id"]
    assert updated["material_version"] != case["material_version"]


def test_attention_detail_keeps_all_intent_milestones_and_excludes_another_owner(attention_db):
    from hushh_mcp.services.feed_attention_service import FeedAttentionService

    _seed_grouped_cases(attention_db)
    reader = session(attention_db)
    attention = FeedAttentionService(reader)
    case = next(item for item in attention.page(OWNER)["items"] if item["child_count"] == 10)
    detail = attention.detail(OWNER, case["id"])
    expected = {child["item"]["id"] for child in detail["children"]}
    assert expected <= {item["id"] for item in detail["recorded_history"]}
    other = seed(attention_db, OTHER, [("foreign", "kai", "kai_analysis_completed", {})])["foreign"]
    history = reader._activity_reader(historical=True, include_dismissed=True).operation_histories(
        OWNER, item_ids=[int(next(iter(expected))), other]
    )
    assert str(other) not in {str(item["id"]) for item in history["milestones"]}


def test_consent_current_transition_ignores_reads_and_owner_bound_paid_term_updates_same_case(
    attention_db,
):
    from datetime import datetime, timedelta, timezone

    from hushh_mcp.services.feed_attention_service import FeedAttentionService

    now = datetime.now(timezone.utc)
    with attention_db.begin() as conn:
        conn.execute(
            text("""CREATE TABLE consent_audit(id BIGINT PRIMARY KEY,user_id TEXT,request_id TEXT,
          action TEXT,scope TEXT,issued_at TIMESTAMPTZ,metadata JSONB DEFAULT '{}');
          CREATE TABLE scope_commerce_purchases(purchase_id UUID PRIMARY KEY,request_id TEXT,
          owner_user_id TEXT,payer_user_id TEXT,machine_scope TEXT,status TEXT,erased_at TIMESTAMPTZ,
          price_cents INTEGER,fee_micro_usd BIGINT,refunded_cents INTEGER,earnings_settled_at TIMESTAMPTZ,
          activation_at TIMESTAMPTZ,expires_at TIMESTAMPTZ);
          INSERT INTO consent_audit VALUES(1,:owner,'scope-request','REQUESTED','memory:test',:now,'{}');"""),
            {"owner": OWNER, "now": now},
        )
    account_fixture.policy_event(
        attention_db, OWNER, "consent_requested", {}, source="1", domain="consent"
    )
    attention = FeedAttentionService(session(attention_db), clock=lambda: now)
    (case,) = attention.page(OWNER)["items"]
    assert case["needs_you"] and case["state"] == "pending"
    with attention_db.begin() as conn:
        conn.execute(
            text("""INSERT INTO consent_audit VALUES(2,:owner,'scope-request','CONSENT_DENIED','memory:test',:at,'{}'),
          (3,:other,'scope-request','REQUESTED','memory:test',:at,'{}')"""),
            {"owner": OWNER, "other": OTHER, "at": now + timedelta(seconds=1)},
        )
    ended = attention.detail(OWNER, case["id"])
    assert ended["state"] == "denied" and not ended["needs_you"]
    with attention_db.begin() as conn:
        conn.execute(
            text("""INSERT INTO consent_audit VALUES(4,:owner,'scope-request','CONSENT_GRANTED','memory:test',:at,'{}'),
          (5,:owner,'scope-request','EXPORT_READ','memory:test',:later,'{}');
          INSERT INTO scope_commerce_purchases VALUES(gen_random_uuid(),'scope-request',:owner,:other,'memory:test',
          'staged',NULL,1000,90000,0,NULL,:start,:end)"""),
            {
                "owner": OWNER,
                "other": OTHER,
                "at": now + timedelta(seconds=2),
                "later": now + timedelta(seconds=3),
                "start": now - timedelta(days=1),
                "end": now + timedelta(hours=23),
            },
        )
    warning = attention.detail(OWNER, case["id"])
    assert warning["state"] == "term ending" and warning["next_action"] == "Review sharing"
    assert warning["proof"]["money"] is None
    assert warning["proof"]["commerce_money"]["processing_fee_micro_usd"] == 90000
    assert warning["children"][0]["destination"] == "/one/consent?commerceRequestId=scope-request"


def test_background_snapshot_reuses_real_authorized_feed_queries_in_one_read_transaction(
    attention_db,
):
    import time
    from datetime import datetime, timezone

    from hushh_mcp.services.feed_attention_digest import _bounded_snapshot
    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from tests.feed_fixture_support import apply_fixture_migrations

    apply_fixture_migrations(attention_db, ["499_feed_attention_settings.sql"])
    _seed_grouped_cases(attention_db)
    reader = session(attention_db)
    now = datetime.now(timezone.utc)
    expected = FeedAttentionService(reader, clock=lambda: now)._snapshot(OWNER, measure=False)[-1]
    with attention_db.begin() as conn:
        conn.execute(text("SET TRANSACTION READ ONLY"))
        actual = _bounded_snapshot(reader._get_db(), conn, OWNER, now, time.monotonic() + 20)[-1]
    assert [case.id for case in actual.visible] == [case.id for case in expected.visible]
    assert sorted(len(case.events) for case in actual.visible) == [3, 10, 20]
