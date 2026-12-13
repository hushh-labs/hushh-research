"""Cross-subagent owner-source grouping and retained activity on real PostgreSQL."""

import json
import uuid
from datetime import datetime, timezone

import pytest
from sqlalchemy import text

from tests import test_feed_account_session_postgres as account_fixture
from tests.feed_activity_fixture import cross_agent_activity as cross_agent_activity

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

    apply_fixture_migrations(feed_db, ["489_feed_attention.sql"])
    apply_fixture_migrations(feed_db, ["489_feed_attention.sql"])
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


def test_dev_location_488_keeps_legacy_before_uat_feed_489(feed_db, monkeypatch):
    from db import migrate
    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from tests.feed_fixture_support import apply_fixture_migrations

    _prepare_attention_sources(feed_db, monkeypatch)
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("ENVIRONMENT", "dev")
    location, feed = migrate.release_migration_files("uat")[-2:]
    assert location == "488_one_location_circle_trip_duration_720h.sql"
    assert feed == "489_feed_attention.sql"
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


def test_opt_in_attention_groups_real_sources_retains_proof_and_preserves_legacy(
    attention_db, monkeypatch
):
    from hushh_mcp.services.feed_attention_service import AttentionUnavailable, FeedAttentionService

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


@pytest.mark.parametrize("revoke", ["global", "account"])
def test_attention_revocation_guards_actual_feedback_write_and_keeps_proof(attention_db, revoke):
    from hushh_mcp.services.feed_attention_service import AttentionUnavailable, FeedAttentionService

    attention = FeedAttentionService(session(attention_db))
    attention.store.set_case(OWNER, "a" * 64, "b" * 64, operation="seen")
    attention.store.set_preference(OWNER, "mute_category", "location")
    with attention_db.begin() as connection:
        if revoke == "global":
            connection.execute(text("UPDATE feed_attention_runtime SET enabled=FALSE"))
        else:
            connection.execute(
                text("DELETE FROM feed_attention_activations WHERE user_id=:owner"),
                {"owner": OWNER},
            )
    with pytest.raises(AttentionUnavailable):
        attention.store.set_case(OWNER, "a" * 64, "c" * 64, operation="dismiss")
    with pytest.raises(AttentionUnavailable):
        attention.store.set_preference(OWNER, "not_interested", "connect")
    with attention_db.connect() as connection:
        row = connection.execute(
            text("SELECT seen_version,dismissed_version FROM feed_attention_case_state")
        ).one()
        assert row == ("b" * 64, None)
        assert (
            connection.execute(text("SELECT count(*) FROM feed_attention_preferences")).scalar_one()
            == 1
        )
    assert attention.reader.list_feed(OWNER)["items"] == []


def test_attention_rechecks_activation_after_hydration(attention_db, monkeypatch):
    import hushh_mcp.services.feed_attention_service as module

    attention = module.FeedAttentionService(session(attention_db))
    read = module.read_source_rows

    def revoke(reader, owner):
        rows = read(reader, owner)
        with attention_db.begin() as connection:
            connection.execute(
                text("DELETE FROM feed_attention_activations WHERE user_id=:owner"),
                {"owner": owner},
            )
        return rows

    monkeypatch.setattr(module, "read_source_rows", revoke)
    with pytest.raises(module.AttentionUnavailable):
        attention.page(OWNER)


def test_attention_activation_replay_and_account_erasure_preserve_rollout_boundary(attention_db):
    from pathlib import Path

    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from tests.feed_fixture_support import apply_fixture_migrations

    apply_fixture_migrations(attention_db, ["489_feed_attention.sql"])
    attention = FeedAttentionService(session(attention_db))
    assert attention.capabilities(OWNER)["enabled"] is True
    attention.store.set_case(OWNER, "a" * 64, "b" * 64, operation="seen")
    attention.store.set_preference(OWNER, "mute_category", "location")
    with attention_db.begin() as connection:
        connection.execute(text("UPDATE feed_attention_runtime SET enabled=FALSE"))
    rollback = (
        Path(__file__).resolve().parents[1]
        / "db/migrations/rollback/489_feed_attention.rollback.sql"
    )
    # Schema down is not the application rollback. It refuses to erase a list
    # even while the global switch is off; source/proof tables are untouched.
    with pytest.raises(Exception, match="feed_attention_contains_state"):
        account_fixture.apply(attention_db, rollback)
    with attention_db.begin() as connection:
        assert (
            connection.execute(text("SELECT count(*) FROM feed_attention_activations")).scalar_one()
            == 1
        )
        connection.execute(
            text("DELETE FROM actor_profiles WHERE user_id=:owner"), {"owner": OWNER}
        )
        for table in (
            "feed_attention_activations",
            "feed_attention_case_state",
            "feed_attention_preferences",
        ):
            assert connection.execute(text(f"SELECT count(*) FROM {table}")).scalar_one() == 0


def test_attention_pending_connections_exclude_deleted_self_and_foreign_people(attention_db):
    from hushh_mcp.services.feed_attention_service import AttentionUnavailable, FeedAttentionService

    with attention_db.begin() as connection:
        connection.execute(
            text("""CREATE TABLE account_deletion_tombstones(user_id_hash TEXT PRIMARY KEY);
          INSERT INTO account_deletion_tombstones VALUES('sha256:' || encode(sha256(convert_to('deleted-peer','UTF8')),'hex'));""")
        )
        for requester, addressee in (
            (OTHER, OWNER),
            ("deleted-peer", OWNER),
            (OWNER, OWNER),
            ("foreign-one", "foreign-two"),
        ):
            connection.execute(
                text(
                    "INSERT INTO connection_requests(id,requester_user_id,addressee_user_id,status) VALUES(CAST(:id AS UUID),:requester,:addressee,'pending')"
                ),
                {"id": str(uuid.uuid4()), "requester": requester, "addressee": addressee},
            )
    attention = FeedAttentionService(session(attention_db))
    page = attention.page(OWNER, view="needs_you")
    assert len(page["items"]) == page["needs_you_count"] == 1
    assert page["items"][0]["child_count"] == 1
    with pytest.raises(AttentionUnavailable):
        attention.page("unrelated-owner")


def test_cross_agent_groups_search_owner_sources_without_changing_unread(cross_agent_activity):
    scenario = cross_agent_activity
    reader = session(scenario["db"])
    page = reader.list_feed(OWNER, limit=100)
    by_id = {int(item["id"]): item for item in page["items"]}
    assert set(by_id) == {
        scenario["ended_grant"],
        scenario["approved"],
        scenario["consent"],
        scenario["sent"],
        scenario["email"],
        scenario["calendar"],
        scenario["gmail"],
        scenario["external"],
    }
    assert len({item["activity_group_id"] for item in by_id.values()}) == len(by_id)
    assert by_id[scenario["sent"]]["subagent_id"] == "agent_kyc"
    assert by_id[scenario["email"]]["subagent_id"] == "agent_email"
    assert (
        by_id[scenario["ended_grant"]]["activity_group_id"] == "location-grant:" + scenario["grant"]
    )
    assert by_id[scenario["consent"]]["activity_group_id"] == "consent:" + scenario["bundle"]
    assert {scenario["foreign"], scenario["stale"], scenario["noise"]}.isdisjoint(by_id)
    assert set(reader.attention_items(OWNER, list(by_id))) == {
        str(value) for value in by_id if value != scenario["ended_grant"]
    }
    assert reader.attention_items(OTHER, list(by_id)) == {}
    before = reader.unread_count(OWNER)
    matches = reader.search_activity(
        OWNER,
        person="Alex",
        agent="agent_location",
        from_at=datetime(2026, 10, 1, tzinfo=timezone.utc),
        before_at=datetime(2026, 10, 2, tzinfo=timezone.utc),
    )
    assert {int(item["id"]) for item in matches["items"]} == {
        scenario["ended_grant"],
        scenario["approved"],
    }
    assert reader.unread_count(OWNER) == before
    assert reader.search_activity(OTHER, person="Alex")["items"] == []
    assert reader.operation_detail(OTHER, item_id=scenario["sent"]) is None
    detail = reader.operation_detail(OWNER, item_id=scenario["sent"])
    assert detail["item"]["id"] == str(scenario["sent"])
    assert {step["event_type"] for step in detail["milestones"]} == {
        "mail_information_request_detected",
        "mail_message_sent",
    }


def test_cross_agent_dismissal_repair_and_ambiguous_delivery_bindings(cross_agent_activity):
    scenario = cross_agent_activity
    reader = session(scenario["db"])
    removal = reader.dismiss(OWNER, item_id=scenario["ended_grant"])
    assert set(removal["dismissed_ids"]) == {
        str(scenario["first_grant"]),
        str(scenario["ended_grant"]),
    }
    assert session(scenario["db"]).operation_detail(OWNER, item_id=scenario["first_grant"])["item"][
        "id"
    ] == str(scenario["ended_grant"])
    assert str(scenario["ended_grant"]) not in {
        item["id"] for item in reader.list_feed(OWNER)["items"]
    }
    assert str(scenario["ended_grant"]) not in {
        item["id"] for item in reader.search_activity(OWNER, agent="agent_location")["items"]
    }
    assert reader.search_activity(OTHER, agent="agent_location")["items"] == []
    revived = scenario["event"](
        "location_share_duration_changed",
        "location",
        scenario["grant"] + ":operation:new",
        day="04",
    )
    assert session(scenario["db"]).operation_detail(OWNER, item_id=scenario["first_grant"])["item"][
        "id"
    ] == str(scenario["ended_grant"])
    revived_detail = session(scenario["db"]).operation_detail(OWNER, item_id=revived)
    assert {row["id"] for row in revived_detail["milestones"]} == {
        str(scenario["first_grant"]),
        str(scenario["ended_grant"]),
        str(revived),
    }
    before_repair_revision = reader.list_feed(OWNER, limit=100)["history_revision"]
    with scenario["db"].begin() as conn:
        conn.execute(
            text(
                "UPDATE google_service_grants SET status='connected';\n            UPDATE kai_gmail_connections SET status='connected';\n            UPDATE user_external_connector_connections SET status='connected';"
            )
        )
    repaired_page = session(scenario["db"]).list_feed(OWNER, limit=100)
    assert repaired_page["history_revision"] != before_repair_revision
    repaired = {int(row["id"]) for row in repaired_page["items"]}
    assert {scenario["calendar"], scenario["gmail"], scenario["external"]}.isdisjoint(repaired)
    assert (
        reader.attention_items(
            OWNER, [scenario["calendar"], scenario["gmail"], scenario["external"]]
        )
        == {}
    )
    assert session(scenario["db"]).search_activity(OWNER, agent="agent_email")["items"][0][
        "id"
    ] == str(scenario["email"])
    with scenario["db"].begin() as conn:
        conn.execute(
            text(
                "INSERT INTO gmail_personal_information_requests VALUES(:workflow,:owner,'sent','kyc-send')"
            ),
            {"workflow": str(uuid.uuid4()), "owner": OWNER},
        )
    ambiguous = session(scenario["db"]).list_feed(OWNER, limit=100)["items"]
    assert sum((row["id"] == str(scenario["sent"]) for row in ambiguous)) == 1
    assert (
        next((row for row in ambiguous if row["id"] == str(scenario["sent"])))["subagent_id"]
        == "agent_email"
    )


def test_meaningful_time_cursor_and_refresh_do_not_repeat_unread(feed_db):
    rows = seed(
        feed_db,
        OWNER,
        [
            ("old", "connections", "connection_accepted", {}),
            ("new", "connections", "connection_accepted", {}),
        ],
    )
    with feed_db.begin() as conn:
        conn.execute(
            text("UPDATE feed_events SET created_at='2026-01-01T00:00:00Z' WHERE user_id=:owner"),
            {"owner": OWNER},
        )
        conn.execute(
            text("UPDATE feed_events SET created_at='2026-02-01T00:00:00Z' WHERE id=:id"),
            {"id": rows["old"]},
        )
    reader = session(feed_db)
    page = reader.list_feed(OWNER, limit=1)
    assert page["items"][0]["id"] == str(rows["old"])
    next_page = reader.list_feed(OWNER, cursor=int(page["next_cursor"]), limit=1)
    assert [item["id"] for item in next_page["items"]] == [str(rows["new"])]
    snapshot = page["read_snapshot"]
    assert snapshot["up_to_id"] == str(rows["new"])
    reader.mark_read(
        OWNER, up_to_id=int(snapshot["up_to_id"]), through_time=snapshot["through_time"]
    )
    for _ in range(2):
        refreshed = session(feed_db).list_feed(OWNER)
        assert refreshed["unread_count"] == 0
        assert len({item["activity_group_id"] for item in refreshed["items"]}) == 2


def test_read_snapshot_does_not_acknowledge_an_unseen_same_id_update(feed_db):
    row = seed(feed_db, OWNER, [("profile", "profile_discovery", "profile_discovery_ready", {})])[
        "profile"
    ]
    reader = session(feed_db)
    # A real writer starts before GET, but remains invisible until afterwards.
    with feed_db.connect() as writer:
        transaction = writer.begin()
        writer.execute(
            text(
                "UPDATE feed_events SET metadata=jsonb_build_object('progress_revision',2),created_at=now(),read_at=NULL WHERE id=:id"
            ),
            {"id": row},
        )
        snapshot = reader.list_feed(OWNER)["read_snapshot"]
        transaction.commit()
    receipt = dict(
        up_to_id=int(snapshot["up_to_id"]),
        through_time=snapshot["through_time"],
        snapshot_fingerprint=snapshot["fingerprint"],
    )
    reader.mark_read(OWNER, **receipt)
    assert session(feed_db).unread_count(OWNER) == 1
    assert reader.clear(OWNER, **receipt)["snapshot_changed"] is True
    assert len(reader.list_feed(OWNER)["items"]) == 1
    latest = reader.list_feed(OWNER)["read_snapshot"]
    assert latest["fingerprint"] != snapshot["fingerprint"]
    reader.mark_read(
        OWNER,
        up_to_id=row,
        through_time=latest["through_time"],
        snapshot_fingerprint=latest["fingerprint"],
    )
    assert session(feed_db).unread_count(OWNER) == 0


def test_location_grant_is_the_result_of_its_verified_request(feed_db):
    grant, request = str(uuid.uuid4()), str(uuid.uuid4())
    with feed_db.begin() as conn:
        conn.execute(
            text("""CREATE TABLE one_location_access_requests(id UUID PRIMARY KEY,owner_user_id TEXT,
            requester_user_id TEXT,approved_grant_id UUID);
            INSERT INTO one_location_access_requests VALUES(:request,:owner,:other,:grant);
            INSERT INTO one_location_share_grants(id,owner_user_id,recipient_user_id,recipient_key_id,status)
            VALUES(:grant,:owner,:other,'test','revoked');"""),
            dict(request=request, grant=grant, owner=OWNER, other=OTHER),
        )
        for event, source in [
            ("location_access_request", request),
            ("location_share_created", grant),
            ("location_share_revoked", grant),
            ("location_access_approved", request),
        ]:
            conn.execute(
                text("""INSERT INTO feed_events(user_id,source_domain,event_type,source_row_id)
                VALUES(:owner,'location',:event,:source)"""),
                dict(owner=OWNER, event=event, source=source),
            )
    reader = session(feed_db)
    [row] = reader.list_feed(OWNER)["items"]
    assert row["activity_group_id"] == "location-request:" + request
    assert (
        row["event_type"] == "location_share_revoked"
    )  # a delayed approval cannot undo access loss
    assert len(reader.operation_detail(OWNER, item_id=int(row["id"]))["milestones"]) == 4
    assert reader.list_feed(OTHER)["items"] == []


def test_normal_arrivals_preserve_visibility_revision_and_clear_uses_global_snapshot(feed_db):
    reader = session(feed_db)
    first = seed(feed_db, OWNER, [("first", "connections", "connection_accepted", {})])["first"]
    before = reader.list_feed(OWNER, limit=1)
    second = seed(feed_db, OWNER, [("older", "connections", "connection_accepted", {})])["older"]
    with feed_db.begin() as conn:
        conn.execute(
            text("UPDATE feed_events SET created_at='2020-01-01T00:00:00Z' WHERE id=:id"),
            {"id": second},
        )
    after = reader.list_feed(OWNER, limit=1)
    assert after["items"][0]["id"] == str(first)
    assert after["history_revision"] == before["history_revision"]
    snapshot = after["read_snapshot"]
    assert snapshot["up_to_id"] == str(second)
    receipt = reader.clear(
        OWNER, up_to_id=int(snapshot["up_to_id"]), through_time=snapshot["through_time"]
    )
    cleared = reader.list_feed(OWNER)
    assert cleared["clear_version"] == receipt["clear_version"]
    assert cleared["items"] == []
    assert reader.search_activity(OWNER)["items"] == []
    assert reader.search_activity(OTHER)["items"] == []


def test_operation_detail_pages_recorded_steps_without_cross_operation_cursors(feed_db):
    rows = seed(
        feed_db,
        OWNER,
        [
            (str(index), "consent", "consent_granted", {"bundle_id": "same-bundle"})
            for index in range(102)
        ],
    )
    other = seed(
        feed_db, OTHER, [("other", "consent", "consent_granted", {"bundle_id": "same-bundle"})]
    )["other"]
    reader = session(feed_db)
    first = reader.operation_detail(OWNER, item_id=rows["101"])
    assert len(first["milestones"]) == 100
    assert first["more_milestones"] is True
    second = reader.operation_detail(
        OWNER, item_id=rows["101"], before_id=int(first["next_cursor"])
    )
    assert len(second["milestones"]) == 2 and second["next_cursor"] is None
    assert len({item["id"] for item in first["milestones"] + second["milestones"]}) == 102
    assert reader.operation_detail(OWNER, item_id=rows["101"], before_id=other) is None


def test_transfer_progress_stays_in_the_same_detail_without_extra_attention(feed_db):
    with feed_db.begin() as conn:
        for state in ("pending", "completed", "processing"):
            conn.execute(
                text("""INSERT INTO feed_events(user_id,source_domain,event_type,source_row_id,metadata)
                VALUES(:owner,'kai','funding_transfer_status',:source,CAST(:meta AS jsonb))"""),
                {
                    "owner": OWNER,
                    "source": "transfer-one:" + state,
                    "meta": json.dumps({"user_facing_status": state}),
                },
            )
    reader = session(feed_db)
    [row] = reader.list_feed(OWNER)["items"]
    assert row["metadata"]["user_facing_status"] == "completed"
    assert reader.unread_count(OWNER) == 0
    detail = reader.operation_detail(OWNER, item_id=int(row["id"]))
    assert {item["metadata"]["user_facing_status"] for item in detail["milestones"]} == {
        "pending",
        "completed",
        "processing",
    }


def test_routine_and_foreign_chat_stay_hidden_including_historical_search(feed_db):
    conversation, message, foreign_conversation, foreign_message = [
        str(uuid.uuid4()) for _ in range(4)
    ]
    with feed_db.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO conversations VALUES(:conversation,:owner,:other),(:foreign,'foreign-a','foreign-b'); INSERT INTO messages VALUES(:message,:conversation,:other,NULL,NULL),(:foreign_message,:foreign,'foreign-a',NULL,NULL)"
            ),
            dict(
                conversation=conversation,
                owner=OWNER,
                other=OTHER,
                foreign=foreign_conversation,
                message=message,
                foreign_message=foreign_message,
            ),
        )
    rows = seed(
        feed_db,
        OWNER,
        [
            (message, "connections", "direct_message_received", {}),
            (foreign_message, "connections", "direct_message_received", {}),
        ],
    )
    with feed_db.begin() as conn:
        for source, row_id in rows.items():
            conn.execute(
                text("UPDATE feed_events SET source_row_id=:source WHERE id=:id"),
                {"source": source, "id": row_id},
            )
    reader = session(feed_db)
    # Routine Chat is not a Feed outcome, including through historical search.
    # Real card-backed messages remain covered by wallet_card_access_postgres.
    assert reader.list_feed(OWNER)["items"] == []
    assert reader.search_activity(OWNER)["items"] == []
    assert reader.unread_count(OWNER) == 0
    reader.clear(OWNER, up_to_id=rows[foreign_message])
    assert reader.list_feed(OWNER)["items"] == []
    assert reader.search_activity(OWNER)["items"] == []
    assert reader.search_activity(OTHER)["items"] == []
    with feed_db.begin() as conn:
        conn.execute(
            text(
                "UPDATE messages SET deleted_for_recipient_at=clock_timestamp() WHERE id=:message"
            ),
            {"message": message},
        )
    assert reader.search_activity(OWNER)["items"] == []
    assert reader.operation_detail(OWNER, item_id=rows[message]) is None


def test_location_search_matches_workflows_without_indexing_private_presence(cross_agent_activity):
    scenario = cross_agent_activity
    circle_id = str(uuid.uuid4())
    scenario["event"](
        "location_circle_member_invite_accepted",
        "location",
        "membership:qa",
        metadata={"circle_id": circle_id, "circle_name": "Family Circle"},
    )
    check_in = scenario["event"](
        "location_share_created",
        "location",
        scenario["grant"],
        metadata={
            "share_kind": "check_in",
            "check_in_operation_id": str(uuid.uuid4()),
            "private_note": "orchid-secret-note",
            "place_name": "orchid-secret-place",
            "coordinates": {"latitude": 37.7351, "longitude": -122.4352},
        },
    )
    # Nearby presence is deliberately not durable owner activity, even on old cached rows.
    scenario["event"](
        "location_nearby_checked_in",
        "location",
        "nearby:qa",
        metadata={"circle_name": "orchid-nearby-presence"},
    )
    scenario["event"](
        "circle_member_left",
        "location",
        "nested-label:qa",
        metadata={
            "circle_name": {"private_note": "orchid-nested-label"},
            "display_name": ["orchid-nested-label"],
            "counterpart_label": {"private_note": "orchid-nested-label"},
        },
    )
    reader = session(scenario["db"])
    # Server search uses safe labels from an earlier admitted milestone after
    # the visible row changes, without returning private source contents.
    local = next(
        row
        for row in reader.search_activity(OWNER, agent="agent_location")["items"]
        if int(row["id"]) == scenario["ended_grant"]
    )
    assert local["scope_id"] == "location"
    assert "orchid-secret" not in str(local) and "37.7351" not in str(local)
    assert "orchid-nested-label" not in str(reader.search_activity(OWNER)["items"])
    assert (
        reader.search_activity(
            OWNER,
            agent="agent_location",
            query="revoked",
            from_at=datetime(2026, 10, 1, tzinfo=timezone.utc),
            before_at=datetime(2026, 10, 2, tzinfo=timezone.utc),
        )["items"]
        == []
    )
    assert (
        len(reader.search_activity(OWNER, query="Family Circle", agent="agent_location")["items"])
        == 1
    )
    for query in ("Check-In", "check_in", "check in"):
        assert {
            int(row["id"])
            for row in reader.search_activity(OWNER, query=query, agent="agent_location")["items"]
        } == {scenario["ended_grant"]}
    detail = reader.operation_detail(OWNER, item_id=check_in)
    assert str(check_in) in {step["id"] for step in detail["milestones"]}
    for query in (
        "orchid-secret-note",
        "orchid-secret-place",
        "37.7351",
        "122.4352",
        "orchid-nearby-presence",
        "orchid-nested-label",
    ):
        assert reader.search_activity(OWNER, query=query)["items"] == []
    assert reader.search_activity(OTHER, query="Family Circle")["items"] == []


@pytest.fixture
def guarded_feed_sources(attention_db):
    """Populate domain records, then audit even a write followed by rollback."""
    from tests.feed_fixture_support import apply_fixture_migrations

    with attention_db.begin() as conn:
        conn.execute(text("CREATE TABLE google_service_grants(access_level text)"))
    apply_fixture_migrations(
        attention_db, ["120_fabric_consent_requests.sql", "171_google_gmail_send_actions.sql"]
    )
    with attention_db.begin() as conn:
        conn.execute(
            text("""
            CREATE TABLE consent_audit(id BIGSERIAL PRIMARY KEY, user_id TEXT, request_id TEXT,
                action TEXT, metadata JSONB);
            INSERT INTO consent_audit(user_id, request_id, action) VALUES (:owner,'req','REQUEST');
            INSERT INTO fabric_consent_requests(request_id,pairing_code,subscriber_id,purpose,user_id,expires_at)
                VALUES ('req','test-code','subscriber','test',:owner,now()+interval '1 day');
            INSERT INTO google_email_send_actions(action_id,user_id,payload_hmac,idempotency_hmac,recipient_count,expires_at)
                VALUES ('draft',:owner,'payload','unique',1,now()+interval '1 hour');
            INSERT INTO messages(id,sender_user_id) VALUES (gen_random_uuid(),:owner);
            INSERT INTO drive_share_requests(request_id,user_id,recipient_user_id,status,payment_required)
                VALUES (:request,:owner,:peer,'pending',true);
            INSERT INTO drive_request_payment_orders(request_id,status,amount_cents)
                VALUES (:request,'pending',250);
            INSERT INTO drive_bulk_shares(share_id,user_id,origin_request_id)
                VALUES (:share,:owner,:request);
            INSERT INTO drive_bulk_share_effects VALUES (:share,:owner,1,:peer,'pending');
            INSERT INTO one_location_share_grants(owner_user_id,recipient_user_id,recipient_key_id,expires_at)
                VALUES (:owner,:peer,'key',now()+interval '1 hour');
            INSERT INTO connection_requests VALUES (gen_random_uuid(),:peer,:owner,'pending',now());
        """),
            dict(owner=OWNER, peer=OTHER, request=uuid.uuid4(), share=uuid.uuid4()),
        )
    event_id = account_fixture.policy_event(
        attention_db, OWNER, "connection_accepted", {}, domain="connections"
    )
    with attention_db.begin() as conn:
        # Sequence increments survive rollback. Detect transient writes as well as final changes.
        conn.execute(
            text("""
            CREATE SEQUENCE domain_writes;
            CREATE FUNCTION record_domain_write() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              PERFORM nextval('domain_writes');
              RETURN NULL;
            END $$;
            DO $$ DECLARE t text; BEGIN
              FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public'
                AND tablename NOT IN ('feed_attention_case_state','feed_attention_preferences','feed_events')
              LOOP
                EXECUTE format('CREATE TRIGGER watch_writes AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE
                  ON %I FOR EACH STATEMENT EXECUTE FUNCTION record_domain_write()',t);
              END LOOP;
            END $$;
        """)
        )
        watched = set(
            conn.execute(
                text(
                    "SELECT event_object_table FROM information_schema.triggers WHERE trigger_name='watch_writes'"
                )
            ).scalars()
        )
        assert {
            "drive_request_payment_orders",
            "consent_audit",
            "fabric_consent_requests",
            "google_email_send_actions",
            "messages",
            "drive_share_requests",
            "drive_bulk_share_effects",
            "one_location_share_grants",
            "connection_requests",
        } <= watched
        assert len(watched) >= 25
    return event_id


@pytest.mark.parametrize(
    "operation",
    [
        "tap",
        "seen",
        "dismiss",
        "mute_person",
        "mute_category",
        "not_interested",
        "snooze",
        "clear",
        "legacy_dismiss",
    ],
)
def test_feed_presentation_never_writes_domain_records(
    attention_db, guarded_feed_sources, operation
):
    from unittest.mock import patch

    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from tests.routes.test_feed_route import _client

    legacy = session(attention_db)
    event_id = guarded_feed_sources
    proof = text("""SELECT to_jsonb(e) - 'read_at' - 'dismissed_at' - 'dismissal_token'
                    FROM feed_events e ORDER BY id""")
    with attention_db.connect() as conn:
        before = conn.execute(proof).scalars().all()
        assert before
    root = "/api/one/feed"
    with (
        patch("api.routes.one.feed_attention.service", return_value=FeedAttentionService(legacy)),
        patch("api.routes.one.feed._service", return_value=legacy),
        _client(OWNER) as client,
    ):
        page = client.get(root + "/attention")
        assert page.status_code == 200
        case = next(item for item in page.json()["items"] if item["intent"] == "review_connections")
        url = root + "/attention/" + case["id"]
        detail = client.get(url)
        assert detail.status_code == 200 and detail.json()["id"] == case["id"]
        if operation == "clear":
            response = client.post(root + "/clear", json={"up_to_id": str(event_id)})
        elif operation == "legacy_dismiss":
            response = client.post(f"{root}/{event_id}/dismiss")
        elif operation == "tap":
            response = detail
        else:
            response = client.post(
                url + "/feedback",
                json={"operation": operation, "material_version": case["material_version"]},
            )
        assert response.status_code == 200, response.text
    with attention_db.connect() as conn:
        assert not conn.execute(text("SELECT is_called FROM domain_writes")).scalar_one()
        assert conn.execute(proof).scalars().all() == before
        if operation in {"legacy_dismiss", "clear"}:
            assert conn.execute(
                text("SELECT dismissed_at FROM feed_events WHERE id=:id"), dict(id=event_id)
            ).scalar_one()
        elif operation in {"mute_person", "mute_category", "not_interested"}:
            assert (
                conn.execute(text("SELECT kind FROM feed_attention_preferences")).scalar_one()
                == operation
            )
        elif operation != "tap":
            state = conn.execute(text("SELECT * FROM feed_attention_case_state")).mappings().one()
            field = {
                "seen": "seen_version",
                "dismiss": "dismissed_version",
                "snooze": "snoozed_until",
            }[operation]
            assert state[field] is not None

    # Positive control: a no-row statement still trips the detector even after rollback.
    with attention_db.connect() as conn:
        conn.execute(text("UPDATE consent_audit SET action=action WHERE false"))
        conn.rollback()
        assert conn.execute(text("SELECT is_called FROM domain_writes")).scalar_one()
