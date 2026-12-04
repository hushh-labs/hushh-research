"""Location source privacy, confirmed incidents and conversation attention."""

import json
import uuid

import pytest
from sqlalchemy import text

from tests import test_feed_account_session_postgres as support

feed_db = support.feed_db
session, OWNER, OTHER = support.session, support.OWNER, support.OTHER


@pytest.mark.parametrize("people", [2, 20, 100])
def test_live_sharing_summary_counts_confirmed_people_before_inventory_limits(feed_db, people):
    from hushh_mcp.services.location_feed_summary import FEED_SUMMARY_SQL, project_feed_summary
    from tests.feed_fixture_support import install_location_publication

    install_location_publication(feed_db)
    with feed_db.begin() as conn:
        conn.execute(
            text("""CREATE TABLE one_location_access_requests (
          owner_user_id text,requester_user_id text,status text,expires_at timestamptz,referred_by_user_id text);
          CREATE TABLE one_location_public_invites(owner_user_id text,status text,expires_at timestamptz);
          INSERT INTO one_location_share_grants(id,owner_user_id,recipient_user_id,recipient_key_id,status,duration_mode,expires_at,metadata)
          SELECT md5(person::text||method)::uuid,:owner,'person-'||person,'key','active','timed',
            now()+person*interval '1 hour',jsonb_build_object('share_kind',method)
          FROM generate_series(1,:people) person CROSS JOIN (VALUES('share'),('sos')) methods(method);
          INSERT INTO one_location_envelopes SELECT md5(id::text||'envelope')::uuid,id,owner_user_id,recipient_user_id
            FROM one_location_share_grants;
          UPDATE one_location_share_grants SET latest_envelope_id=md5(id::text||'envelope')::uuid;
          INSERT INTO one_location_public_invites VALUES(:owner,'active',now()+interval '3 hours');
          INSERT INTO one_location_access_requests VALUES(:owner,'person-1','pending',now()+interval '30 minutes',NULL);
        """),
            {"owner": OWNER, "people": people},
        )
        rows = conn.execute(text(FEED_SUMMARY_SQL), {"user_id": OWNER}).mappings().all()
        summary = project_feed_summary(rows, {f"person-{i}" for i in range(1, people + 1)})
        assert summary["sharingPeopleCount"] == people  # two methods, one stable identity
        assert summary["publicLinkCount"] == 1
        assert (
            summary["pendingRequestCount"] == 0
        )  # requests use the canonical state payload, not raw nullable expiry
        assert summary["nextChangeAt"]
        # Lifecycle filtering and participant-bound envelope checks are both required.
        assert project_feed_summary(rows, set())["sharingPeopleCount"] == 0
        conn.execute(
            text(
                "UPDATE one_location_envelopes SET recipient_user_id='wrong-person' WHERE recipient_user_id='person-1'"
            )
        )
        rows = conn.execute(text(FEED_SUMMARY_SQL), {"user_id": OWNER}).mappings().all()
        assert (
            project_feed_summary(rows, {f"person-{i}" for i in range(1, people + 1)})[
                "sharingPeopleCount"
            ]
            == people - 1
        )
        assert (
            not conn.execute(text(FEED_SUMMARY_SQL), {"user_id": OTHER})
            .mappings()
            .all()[0]["count"]
        )


def test_quiet_contact_history_is_searchable_without_reappearing_unread(feed_db):
    with feed_db.begin() as conn:
        conn.execute(
            text("""INSERT INTO feed_events(user_id,source_domain,event_type,actor_label,source_row_id,metadata,dismissed_at)
          VALUES(:owner,'location','location_sms_contact_added','Ankit',:id,'{}',now())"""),
            {"owner": OWNER, "id": str(uuid.uuid4())},
        )
    reader = session(feed_db)
    assert reader.list_feed(OWNER)["items"] == []
    found = reader.search_activity(OWNER, query="Ank", scope="location")["items"]
    assert len(found) == 1 and found[0]["read"] is True
    assert reader.operation_detail(OWNER, item_id=int(found[0]["id"])) is not None
    assert reader.operation_detail(OTHER, item_id=int(found[0]["id"])) is None
    assert reader.search_activity(OTHER, query="Ank", scope="location")["items"] == []
    assert reader.search_activity(OWNER, scope="location")["items"] == []
    assert reader.list_feed(OWNER)["items"] == []


def test_renewal_suppresses_expiry_only_after_publication_and_keeps_search_receipt(feed_db):
    from tests.feed_fixture_support import install_location_publication

    install_location_publication(feed_db)
    old, renewed, envelope = [str(uuid.uuid4()) for _ in range(3)]
    with feed_db.begin() as conn:
        conn.execute(
            text("""INSERT INTO one_location_share_grants
          (id,owner_user_id,recipient_user_id,recipient_key_id,status,duration_mode,created_at,metadata)
          VALUES(:old,:owner,:other,'key','expired','timed',now()-interval '2 hours','{"share_kind":"share"}'),
            (:renewed,:owner,:other,'key','active','until_stopped',now(),'{"share_kind":"share"}');
          INSERT INTO feed_events(user_id,source_domain,event_type,source_row_id,actor_label,metadata)
          VALUES(:owner,'location','location_share_expired',:old,'Ankit','{}');"""),
            {"old": old, "renewed": renewed, "owner": OWNER, "other": OTHER},
        )
    reader = session(feed_db)
    assert len(reader.list_feed(OWNER)["items"]) == 1  # unpublished replacement is not sharing
    with feed_db.begin() as conn:
        conn.execute(
            text("""INSERT INTO one_location_envelopes VALUES(:envelope,:renewed,:owner,:other);
          UPDATE one_location_share_grants SET latest_envelope_id=:envelope WHERE id=:renewed"""),
            {"envelope": envelope, "renewed": renewed, "owner": OWNER, "other": OTHER},
        )
    assert session(feed_db).list_feed(OWNER)["items"] == []
    assert len(session(feed_db).search_activity(OWNER, query="Ank", scope="location")["items"]) == 1


def test_pending_requests_form_one_server_queue_and_resolved_actions_leave_browse(feed_db):
    from tests.feed_fixture_support import install_location_publication

    install_location_publication(feed_db)
    with feed_db.begin() as conn:
        conn.execute(
            text("""CREATE TABLE one_location_access_requests(id uuid PRIMARY KEY,
          owner_user_id text,requester_user_id text,status text,expires_at timestamptz);
          INSERT INTO one_location_access_requests
            SELECT md5('request-'||n)::uuid,:owner,'requester-'||n,'pending',now()+interval '1 hour'
            FROM generate_series(1,100) n;
          INSERT INTO feed_events(user_id,source_domain,event_type,actor_label,source_row_id,metadata)
            SELECT :owner,'location','location_access_request','Ankit',id::text,'{}'
            FROM one_location_access_requests"""),
            {"owner": OWNER},
        )
    reader = session(feed_db)
    page = reader.list_feed(OWNER, limit=1)
    assert len(page["items"]) == 1
    assert page["items"][0]["activity_group_id"] == f"location-pending-requests:{OWNER}"
    assert page["next_cursor"] is None and reader.unread_count(OWNER) == 1
    assert reader.list_feed(OTHER)["items"] == []
    with feed_db.begin() as conn:
        conn.execute(text("UPDATE one_location_access_requests SET status='denied'"))
    assert reader.list_feed(OWNER)["items"] == [] and reader.unread_count(OWNER) == 0
    history = reader.search_activity(OWNER, query="location request", scope="location", limit=5)
    assert len(history["items"]) == 5 and history["next_cursor"]
    assert all(item["read"] for item in history["items"])


def _audit_incident(conn, sender, grant, event, envelope=None):
    conn.execute(
        text("""INSERT INTO one_location_events(owner_user_id,actor_user_id,recipient_user_id,grant_id,envelope_id,event_type,metadata)
      VALUES(:sender,:sender,:owner,:grant,:envelope,:event,'{"share_kind":"sos","reason":"sos_panic"}'::jsonb)"""),
        {
            "sender": sender,
            "owner": OWNER,
            "grant": grant,
            "envelope": envelope,
            "event": event,
        },
    )


def _unpublished_incidents(feed_db):
    sender = "qa-emergency-sender"
    with feed_db.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO actor_profiles VALUES(:sender),(:owner); INSERT INTO actor_identity_cache(user_id,display_name) VALUES(:sender,'Ankit'),(:owner,'Recipient')"
            ),
            {"sender": sender, "owner": OWNER},
        )
    grants = [str(uuid.uuid4()) for _ in range(2)]

    for grant in grants:
        with feed_db.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO one_location_share_grants(id,owner_user_id,recipient_user_id,recipient_key_id,status,duration_mode,metadata) VALUES(:id,:sender,:owner,'key','active','until_stopped',CAST(:meta AS JSONB))"
                ),
                {
                    "id": grant,
                    "sender": sender,
                    "owner": OWNER,
                    "meta": json.dumps({"share_kind": "sos"}),
                },
            )
            _audit_incident(conn, sender, grant, "location_share_created")
    return sender, grants


def test_emergencies_require_publication_and_clear_never_hides_two_live_incidents(feed_db):
    from tests.feed_fixture_support import install_location_publication

    install_location_publication(feed_db)
    sender, grants = _unpublished_incidents(feed_db)
    assert session(feed_db).list_feed(OWNER)["items"] == []
    for grant in grants:
        with feed_db.begin() as conn:
            envelope = str(uuid.uuid4())
            conn.execute(
                text(
                    "INSERT INTO one_location_envelopes VALUES(:id,:grant,:sender,:owner); UPDATE one_location_share_grants SET latest_envelope_id=:id WHERE id=:grant"
                ),
                {"id": envelope, "grant": grant, "sender": sender, "owner": OWNER},
            )
            _audit_incident(conn, sender, grant, "location_envelope_updated", envelope)
    # Stale projection hints are not operation authority. Circle metadata must
    # never combine separate grants, and a stored kind cannot rename an SOS.
    with feed_db.begin() as conn:
        conn.execute(
            text("""UPDATE feed_events SET metadata=metadata||
          '{"membership_key":"same-circle","check_in_operation_id":"not-authority","share_kind":"check_in"}'::jsonb
          WHERE user_id=:owner"""),
            {"owner": OWNER},
        )
    reader = session(feed_db)
    page = reader.list_feed(OWNER)
    assert len(page["items"]) == 2
    assert all(
        item["metadata"]["share_kind"] == "sos"
        and item["activity_group_id"].startswith("location-grant:")
        for item in page["items"]
    )
    reader.clear(OWNER, up_to_id=int(page["read_snapshot"]["up_to_id"]))
    live = reader.live_incidents(OWNER)["items"]
    assert {row["metadata"]["grant_id"] for row in live} == set(grants)

    # Two incidents remain visible even behind more than fifty newer outcomes.
    with feed_db.begin() as conn:
        conn.execute(
            text("""INSERT INTO feed_events(user_id,source_domain,event_type,metadata,created_at)
          SELECT :owner,'kai','kai_analysis_completed','{}',clock_timestamp()
          FROM generate_series(1,60)"""),
            {"owner": OWNER},
        )
    assert len(reader.list_feed(OWNER, limit=20)["items"]) == 20
    assert {
        row["metadata"]["grant_id"] for row in reader.list_feed(OWNER)["live_incidents"]["items"]
    } == set(grants)

    # Both legacy Clear and snapshot Clear preserve the incident's eventual history.
    current = reader.list_feed(OWNER)
    protected = reader.clear(
        OWNER,
        up_to_id=int(current["read_snapshot"]["up_to_id"]),
        snapshot_fingerprint=current["read_snapshot"]["fingerprint"],
    )
    assert protected["snapshot_changed"] is False
    for item in page["items"]:
        assert reader.dismiss(OWNER, item_id=int(item["id"]))["dismissal_token"] is None
    with feed_db.begin() as conn:
        assert (
            conn.execute(
                text(
                    "SELECT count(*) FROM feed_events WHERE user_id=:owner AND source_domain='location' AND dismissed_at IS NOT NULL"
                ),
                {"owner": OWNER},
            ).scalar_one()
            == 0
        )
        # Same-lane supersession changes the source without producing another end event.
        conn.execute(
            text("UPDATE one_location_share_grants SET status='revoked' WHERE id=:id"),
            {"id": grants[0]},
        )
    superseded = reader.search_activity(OWNER, query="Ankit")["items"]
    assert any(
        item["activity_group_id"] == "location-grant:" + grants[0]
        and item["metadata"]["current_location_status"] == "revoked"
        for item in superseded
    )

    # An unpublished draft ending must not manufacture a delivered incident.
    draft = str(uuid.uuid4())
    with feed_db.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO one_location_share_grants(id,owner_user_id,recipient_user_id,recipient_key_id,status,metadata) VALUES(:id,:sender,:owner,'key','revoked','{\"share_kind\":\"sos\"}')"
            ),
            {"id": draft, "sender": sender, "owner": OWNER},
        )
        _audit_incident(conn, sender, draft, "location_share_revoked")
        for grant, event in zip(
            grants, ("location_share_revoked", "location_share_expired"), strict=True
        ):
            conn.execute(
                text("UPDATE one_location_share_grants SET status=:status WHERE id=:id"),
                {"id": grant, "status": "revoked" if event.endswith("revoked") else "expired"},
            )
            _audit_incident(conn, sender, grant, event)
    ended = reader.list_feed(OWNER)
    assert len(ended["items"]) == 2
    keys = {item["activity_group_id"] for item in ended["items"]}
    assert keys == {"location-grant:" + grant for grant in grants}
    # Normal source retention must not split incident history or restore a map.
    with feed_db.begin() as conn:
        conn.execute(
            text(
                "DELETE FROM one_location_events; DELETE FROM one_location_envelopes; DELETE FROM one_location_share_grants"
            )
        )
    retained = session(feed_db).search_activity(OWNER, agent="agent_location")["items"]
    assert {item["activity_group_id"] for item in retained} == keys
    for item in retained:
        assert "grant_id" not in item["metadata"]
        detail = session(feed_db).operation_detail(OWNER, item_id=int(item["id"]))
        assert len(detail["milestones"]) == 2


def test_circle_chat_uses_current_unread_membership_not_feed_acknowledgement(feed_db):
    circle, message, later = [str(uuid.uuid4()) for _ in range(3)]
    with feed_db.begin() as conn:
        conn.execute(
            text("""ALTER TABLE one_location_circles ADD COLUMN status TEXT, ADD COLUMN is_system BOOLEAN, ADD COLUMN system_kind TEXT;
          CREATE TABLE one_location_circle_memberships(circle_id UUID,user_id TEXT,status TEXT,joined_at TIMESTAMPTZ);
          CREATE TABLE circle_chat_messages(id UUID PRIMARY KEY,circle_id UUID,sender_user_id TEXT,deleted_for_everyone_at TIMESTAMPTZ);
          CREATE TABLE circle_chat_recipients(message_id UUID,recipient_user_id TEXT,membership_joined_at TIMESTAMPTZ,read_at TIMESTAMPTZ,deleted_at TIMESTAMPTZ,feed_event_id BIGINT);
          INSERT INTO one_location_circles(id,owner_user_id,status,is_system,system_kind) VALUES(:circle,:owner,'active',FALSE,NULL);
          INSERT INTO one_location_circle_memberships VALUES(:circle,:owner,'active','2026-01-01');
          INSERT INTO circle_chat_messages VALUES(:message,:circle,:other,NULL),(:later,:circle,:other,NULL);"""),
            dict(circle=circle, owner=OWNER, other=OTHER, message=message, later=later),
        )
        for source in (message, later):
            row = conn.execute(
                text(
                    "INSERT INTO feed_events(user_id,source_domain,event_type,source_row_id,metadata) VALUES(:owner,'location','location_circle_message',:source,jsonb_build_object('circle_id',CAST(:circle AS TEXT),'circle_name','Family Circle')) RETURNING id"
                ),
                dict(owner=OWNER, source=f"circle-chat:{source}:{OWNER}", circle=circle),
            ).scalar_one()
            conn.execute(
                text(
                    "INSERT INTO circle_chat_recipients VALUES(:message,:owner,'2026-01-01',NULL,NULL,:id)"
                ),
                dict(message=source, owner=OWNER, id=row),
            )
    reader = session(feed_db)
    assert len(reader.list_feed(OWNER)["items"]) == 1
    with feed_db.begin() as conn:
        conn.execute(
            text("UPDATE feed_events SET read_at=now() WHERE user_id=:owner"), dict(owner=OWNER)
        )
    current = reader.list_feed(OWNER)
    assert len(current["items"]) == 1 and current["items"][0]["metadata"]["chat_unread_count"] == 2
    assert reader.unread_count(OWNER) == 1
    assert reader.search_activity(OWNER)["items"] == []
    with feed_db.begin() as conn:
        conn.execute(text("UPDATE circle_chat_recipients SET read_at=now()"))
    assert reader.list_feed(OWNER)["items"] == []

    with feed_db.begin() as conn:
        conn.execute(
            text(
                "UPDATE circle_chat_recipients SET read_at=NULL; UPDATE one_location_circle_memberships SET joined_at='2026-02-01'"
            )
        )
    assert reader.list_feed(OWNER)["items"] == []


def test_location_feed_uses_server_expiry_before_retention_settles_raw_status(feed_db):
    from tests.feed_fixture_support import install_location_publication

    install_location_publication(feed_db)
    sender, grants = _unpublished_incidents(feed_db)
    with feed_db.begin() as conn:
        for grant in grants:
            envelope = str(uuid.uuid4())
            conn.execute(
                text(
                    "INSERT INTO one_location_envelopes VALUES(:id,:grant,:sender,:owner); UPDATE one_location_share_grants SET latest_envelope_id=:id WHERE id=:grant"
                ),
                {"id": envelope, "grant": grant, "sender": sender, "owner": OWNER},
            )
            _audit_incident(conn, sender, grant, "location_envelope_updated", envelope)
        conn.execute(
            text(
                "UPDATE one_location_share_grants SET duration_mode='timed',expires_at=clock_timestamp()-interval '1 second' WHERE id=:id"
            ),
            {"id": grants[0]},
        )
    items = {
        item["metadata"]["recorded_grant_id"]: item
        for item in session(feed_db).list_feed(OWNER)["items"]
    }
    assert items[grants[0]]["metadata"]["current_location_status"] == "expired"
    assert items[grants[1]]["metadata"]["current_location_status"] == "active"
    with feed_db.begin() as conn:
        conn.execute(
            text(
                "UPDATE one_location_share_grants SET expires_at=NULL,duration_mode='timed' WHERE id=:id"
            ),
            {"id": grants[0]},
        )
    assert (
        next(
            item
            for item in session(feed_db).list_feed(OWNER)["items"]
            if item["metadata"]["recorded_grant_id"] == grants[0]
        )["metadata"]["current_location_status"]
        == "expired"
    )


def test_check_in_grouping_uses_source_operations_only_for_the_owner(feed_db):
    operation = str(uuid.uuid4())
    grants = [str(uuid.uuid4()) for _ in range(3)]
    with feed_db.begin() as conn:
        for index, grant in enumerate(grants):
            recipient = OTHER if index != 1 else "third-recipient"
            facts = (
                {
                    "share_kind": "check_in",
                    "client_operation_id": operation,
                    "confirmed_at": "2026-11-20T00:00:00Z",
                }
                if index < 2
                else {"share_kind": "share"}
            )
            conn.execute(
                text("""INSERT INTO one_location_share_grants
              (id,owner_user_id,recipient_user_id,recipient_key_id,status,duration_mode,metadata)
              VALUES(:id,:owner,:recipient,'qa-key','active','until_stopped',CAST(:facts AS jsonb))"""),
                {"id": grant, "owner": OWNER, "recipient": recipient, "facts": json.dumps(facts)},
            )
            for viewer in (OWNER, recipient):
                conn.execute(
                    text("""INSERT INTO feed_events(user_id,source_domain,event_type,source_row_id,metadata)
                  VALUES(:viewer,'location','location_share_created',:id,CAST(:meta AS jsonb))"""),
                    {
                        "viewer": viewer,
                        "id": grant,
                        "meta": json.dumps(
                            {
                                "check_in_operation_id": "unverified-hint",
                                "membership_key": "same-circle",
                                "share_kind": "check_in",
                            }
                        ),
                    },
                )
    reader = session(feed_db)
    owner = reader.list_feed(OWNER)["items"]
    assert len(owner) == 1  # ordinary current sharing lives in the live summary
    grouped = next(
        item for item in owner if item["activity_group_id"] == f"check-in:{OWNER}:{operation}"
    )
    assert grouped["metadata"]["share_kind"] == "check_in"
    ordinary = next(
        item
        for item in reader.search_activity(OWNER, query="location shared")["items"]
        if item["activity_group_id"] == f"location-grant:{grants[2]}"
    )
    assert ordinary["metadata"]["share_kind"] == "share"
    assert "check_in_operation_id" not in ordinary["metadata"]
    received = reader.list_feed(OTHER)["items"]
    assert {item["activity_group_id"] for item in received} == {
        f"location-grant:{grants[0]}",
        f"location-grant:{grants[2]}",
    }
