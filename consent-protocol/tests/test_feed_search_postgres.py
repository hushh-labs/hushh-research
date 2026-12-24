"""Full owner history search, source identity and stable ranked cursors."""

import json
import uuid

import pytest
from sqlalchemy import text

from hushh_mcp.services.feed_search_contract import FeedSearchError
from tests.feed_activity_fixture import cross_agent_activity as cross_agent_activity
from tests.feed_activity_fixture import ranked_search_activity as ranked_search_activity
from tests.test_feed_activity_postgres import OTHER, OWNER, seed, session
from tests.test_feed_activity_postgres import feed_db as feed_db


def test_ranked_scope_search_reads_all_history_and_keeps_opaque_page_boundaries(
    ranked_search_activity,
):
    from hushh_mcp.services.feed_search_contract import FeedSearchError

    scenario = ranked_search_activity
    reader = session(scenario["db"])
    unread = reader.unread_count(OWNER)
    first = reader.search_activity(OWNER, query="Ankit", scope="location", limit=1)
    assert first["items"][0]["id"] == str(scenario["exact"])
    assert first["top_hit"]["item"]["id"] == str(scenario["exact"])
    cursor = first["next_cursor"]
    assert cursor and not cursor.isdecimal()
    scenario["event"](
        "location_share_expired", "location", str(uuid.uuid4()), actor="Ankit", day="03"
    )
    second = reader.search_activity(
        OWNER, query="Ankit", scope="location", limit=100, cursor=cursor
    )
    assert {int(row["id"]) for row in second["items"]} == set(scenario["prefixes"])
    assert second["top_hit"] is None and second["next_cursor"] is None
    assert reader.search_activity(OWNER, query="Singh aNk", scope="location")["items"]
    assert reader.search_activity(OWNER, query="Ankti", scope="location")["suggestion"] == "ankit"
    assert reader.search_activity(OWNER, query="Mom check-in", scope="location")["items"] == []
    assert reader.search_activity(OTHER, query="Ankit", scope="location")["items"] == []
    for criteria in [
        {"query": "Kumar"},
        {"scope": "finance"},
        {"cursor": cursor[:-1] + ("x" if cursor[-1] != "x" else "y")},
        {"owner": OTHER},
    ]:
        with pytest.raises(FeedSearchError):
            reader.search_activity(
                criteria.get("owner", OWNER),
                query=criteria.get("query", "Ankit"),
                scope=criteria.get("scope", "location"),
                cursor=criteria.get("cursor", cursor),
            )
    assert reader.unread_count(OWNER) == unread  # A new dated expiry is quiet.


def test_current_account_name_search_requires_a_current_confirmed_relationship(feed_db):
    with feed_db.begin() as conn:
        conn.execute(
            text("""CREATE TABLE actor_identity_cache(user_id TEXT PRIMARY KEY,display_name TEXT,custom_photo_url TEXT,photo_url TEXT);
          CREATE TABLE connections(user_a_id TEXT,user_b_id TEXT,status TEXT);
          CREATE TABLE IF NOT EXISTS feed_event_counterparts(feed_event_id BIGINT,counterpart_user_id TEXT);
          INSERT INTO actor_identity_cache VALUES(:other,'Current Name',NULL,NULL);
          INSERT INTO connections VALUES(:owner,:other,'active');"""),
            {"owner": OWNER, "other": OTHER},
        )
        row = conn.execute(
            text("""INSERT INTO feed_events(user_id,source_domain,event_type,actor_label,source_row_id)
          VALUES(:owner,'location','location_share_expired','Recorded Name',:id) RETURNING id"""),
            {"owner": OWNER, "id": str(uuid.uuid4())},
        ).scalar_one()
        conn.execute(
            text("INSERT INTO feed_event_counterparts VALUES(:id,:other)"),
            {"id": row, "other": OTHER},
        )
    reader = session(feed_db)
    assert [
        item["id"]
        for item in reader.search_activity(OWNER, query="Current", scope="location")["items"]
    ] == [str(row)]
    assert reader.search_activity(OWNER, person="expired")["items"] == []
    with feed_db.begin() as conn:
        conn.execute(text("UPDATE connections SET status='revoked'"))
    assert reader.search_activity(OWNER, query="Current", scope="location")["items"] == []
    assert reader.search_activity(OWNER, query="Recorded", scope="location")["items"][0][
        "id"
    ] == str(row)


def test_search_normalizes_unicode_and_respects_classified_agent_scopes(feed_db):
    rows = seed(
        feed_db,
        OWNER,
        [
            ("unicode", "connections", "connection_accepted", {}),
            ("accent", "connections", "connection_accepted", {}),
        ],
    )
    with feed_db.begin() as conn:
        conn.execute(
            text("UPDATE feed_events SET actor_label=:name WHERE id=:id"),
            {"name": "Straße", "id": rows["unicode"]},
        )
        conn.execute(
            text("UPDATE feed_events SET actor_label=:name WHERE id=:id"),
            {"name": "Jose\u0301 García", "id": rows["accent"]},
        )
    reader = session(feed_db)
    assert reader.search_activity(OWNER, query="Straße")["items"][0]["id"] == str(rows["unicode"])
    assert reader.search_activity(OWNER, query="García José")["items"][0]["id"] == str(
        rows["accent"]
    )
    from hushh_mcp.services.feed_activity_dto import activity_fields
    from hushh_mcp.services.feed_search_contract import scope_sql

    # The source-verified classified owner must override a shared message event.
    with feed_db.connect() as conn:
        scope = conn.execute(
            text(
                "SELECT "
                + scope_sql("g")
                + " FROM (SELECT 'agent_wallet'::text AS subagent_id,'direct_message_received'::text AS event_type,'{}'::jsonb AS metadata) g"
            )
        ).scalar_one()
    assert scope == "wallet"
    assert (
        activity_fields(
            {"subagent_id": "agent_wallet", "event_type": "direct_message_received"}, {}
        )["scope_id"]
        == scope
    )


def test_clear_fences_old_labels_suggestions_and_cursor_without_erasing_exact_detail(feed_db):
    def event(name, key):
        with feed_db.begin() as conn:
            return conn.execute(
                text("""INSERT INTO feed_events(user_id,source_domain,event_type,actor_label,metadata)
                VALUES(:owner,'connected_systems','calendar_event_created',:name,jsonb_build_object('calendar_event_key',CAST(:key AS text))) RETURNING id"""),
                {"owner": OWNER, "name": name, "key": key},
            ).scalar_one()

    old = event("Alpha", "same-operation")
    event("Zed", "independent-operation")
    reader = session(feed_db)
    cursor = reader.search_activity(OWNER, scope="calendar", limit=1)["next_cursor"]
    assert cursor
    assert reader.search_activity(OWNER, query="Alpha")["items"]
    token = reader.dismiss(OWNER, item_id=old)["dismissal_token"]
    new = event("Maya", "same-operation")
    assert reader.search_activity(OWNER, query="Alpha")["items"] == []
    assert reader.search_activity(OWNER, query="Alhpa")["suggestion"] is None
    assert [row["id"] for row in reader.search_activity(OWNER, query="Maya")["items"]] == [str(new)]
    with pytest.raises(FeedSearchError):
        reader.search_activity(OWNER, scope="calendar", limit=1, cursor=cursor)
    assert {row["id"] for row in reader.operation_detail(OWNER, item_id=new)["milestones"]} == {
        str(old),
        str(new),
    }
    assert reader.restore(OWNER, item_id=old, dismissal_token=token)["restored"] is True
    assert reader.search_activity(OWNER, query="Alpha")["items"]


def test_verified_person_filter_matches_counterpart_before_pagination_without_replacing_group_summary(
    feed_db, monkeypatch
):
    from hushh_mcp.services import person_profile_service
    from hushh_mcp.services.person_profile_service import PersonProfileService

    with feed_db.begin() as conn:
        conn.execute(
            text("""CREATE TABLE connections(id TEXT,created_at TIMESTAMPTZ,user_a_id TEXT,user_b_id TEXT,status TEXT);
          CREATE TABLE connection_requests(id TEXT,requester_user_id TEXT,addressee_user_id TEXT,status TEXT,created_at TIMESTAMPTZ);
          CREATE TABLE IF NOT EXISTS feed_event_counterparts(feed_event_id BIGINT,counterpart_user_id TEXT);
          INSERT INTO connections VALUES('one',now(),LEAST(:owner,:peer),GREATEST(:owner,:peer),'active');"""),
            {"owner": OWNER, "peer": OTHER},
        )
    # Resolve only the opaque profile lookup; real canonical connection SQL remains authoritative.
    monkeypatch.setattr(
        PersonProfileService,
        "_profile_row",
        lambda self, ref: {"user_id": OTHER} if ref == "person-one" else {"user_id": "foreign"},
    )
    monkeypatch.setattr(person_profile_service, "get_db", lambda: session(feed_db)._get_db())
    rows = seed(
        feed_db,
        OWNER,
        [
            ("one", "connections", "connection_accepted", {}),
            ("two", "connections", "connection_accepted", {}),
        ],
    )
    foreign = seed(feed_db, OTHER, [("foreign", "connections", "connection_accepted", {})])
    with feed_db.begin() as conn:
        conn.execute(
            text("INSERT INTO feed_event_counterparts VALUES(:one,:peer),(:foreign,:peer)"),
            {"one": rows["one"], "foreign": foreign["foreign"], "peer": OTHER},
        )
    reader = session(feed_db)
    unread = reader.unread_count(OWNER)
    page = reader.search_activity(OWNER, person_ref="person-one", limit=1)
    assert [item["id"] for item in page["items"]] == [str(rows["one"])]
    assert page["next_cursor"] is None and page["matched_person_ref"] == "person-one"
    assert reader.search_activity(OWNER, person_ref="foreign")["items"] == []
    assert reader.search_activity(OTHER, person_ref="person-one")["items"] == []
    assert reader.unread_count(OWNER) == unread
    with feed_db.begin() as conn:
        conn.execute(text("UPDATE connections SET status='revoked'"))
    assert reader.search_activity(OWNER, person_ref="person-one")["items"] == []


def test_search_ignores_internal_event_type_words_and_midword_substrings_while_matching_sos(
    feed_db,
):
    share_grant = str(uuid.uuid4())
    sos_grant = str(uuid.uuid4())
    with feed_db.begin() as conn:
        conn.execute(
            text("""INSERT INTO feed_events(user_id,source_domain,event_type,actor_label,source_row_id,metadata,created_at)
            VALUES
              (:owner,'location','location_share_created','Neelesh Meena',:share,'{}'::jsonb,'2026-12-18T10:00:00Z'),
              (:owner,'location','location_share_expired','Neelesh Meena',:share,'{}'::jsonb,'2026-12-18T12:00:00Z'),
              (:owner,'location','location_share_created','Ankit Kumar Singh',:sos,CAST(:sos_created_meta AS jsonb),'2026-11-20T10:00:00Z'),
              (:owner,'location','location_share_expired','Ankit Kumar Singh',:sos,CAST(:sos_expired_meta AS jsonb),'2026-11-20T12:00:00Z'),
              (:owner,'consent','consent_granted','Consent Partner',:consent,'{}'::jsonb,'2026-12-23T12:00:00Z')"""),
            {
                "owner": OWNER,
                "share": share_grant,
                "sos": sos_grant,
                "sos_created_meta": json.dumps(
                    {
                        "share_kind": "sos",
                        "feed_audience": "recipient",
                        "feed_sms_confirmed": True,
                    }
                ),
                "sos_expired_meta": json.dumps(
                    {
                        "share_kind": "sos",
                        "feed_audience": "recipient",
                    }
                ),
                "consent": str(uuid.uuid4()),
            },
        )
    reader = session(feed_db)
    # Typing "crea" must not match hidden internal "location_share_created" milestones.
    assert reader.search_activity(OWNER, query="crea")["items"] == []
    # Mid-word substrings ("at" inside "location", "ea" inside "created") must not match.
    assert reader.search_activity(OWNER, query="at")["items"] == []
    assert reader.search_activity(OWNER, query="ea")["items"] == []
    # Punctuation-only person filter must not return all activity.
    assert reader.search_activity(OWNER, person="---")["items"] == []
    # Visible SOS, consent ("Sharing started"), and location labels remain searchable by word prefix.
    sos_hits = reader.search_activity(OWNER, query="emergency")["items"]
    assert len(sos_hits) == 1
    assert sos_hits[0]["actor_label"] == "Ankit Kumar Singh"
    sharing_hits = reader.search_activity(OWNER, query="Sharing")["items"]
    assert "consent_granted" in {item["event_type"] for item in sharing_hits}
    started_hits = reader.search_activity(OWNER, query="Sharing started")["items"]
    assert len(started_hits) == 1
    assert started_hits[0]["event_type"] == "consent_granted"
    expired_hits = reader.search_activity(OWNER, query="expired")["items"]
    assert len(expired_hits) == 2
