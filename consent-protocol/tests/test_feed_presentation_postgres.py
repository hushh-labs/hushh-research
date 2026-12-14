"""Feed controls and isolation from domain mutations."""

import uuid

import pytest
from sqlalchemy import text

from tests import test_feed_account_session_postgres as account_fixture
from tests.test_feed_attention_postgres import attention_db as attention_db

# Reuse the existing isolated real-PostgreSQL fixture, not a second schema.
feed_db = account_fixture.feed_db
session, seed = account_fixture.session, account_fixture.seed
OWNER, OTHER = account_fixture.OWNER, account_fixture.OTHER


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

    apply_fixture_migrations(attention_db, ["491_feed_attention.sql"])
    attention = FeedAttentionService(session(attention_db))
    assert attention.capabilities(OWNER)["enabled"] is True
    attention.store.set_case(OWNER, "a" * 64, "b" * 64, operation="seen")
    attention.store.set_preference(OWNER, "mute_category", "location")
    with attention_db.begin() as connection:
        connection.execute(text("UPDATE feed_attention_runtime SET enabled=FALSE"))
    rollback = (
        Path(__file__).resolve().parents[1]
        / "db/migrations/rollback/491_feed_attention.rollback.sql"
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
