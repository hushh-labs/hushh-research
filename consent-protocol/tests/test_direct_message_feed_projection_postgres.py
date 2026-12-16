"""Database trigger proof for the Direct Message recipient Feed projection."""

from __future__ import annotations

import base64
import io
import os
import time
import uuid
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier, Event
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError

from tests.feed_fixture_support import add_followup_fence_relations, apply_fixture_migrations

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("adapter", ["sync", "async"])
@pytest.mark.parametrize("projection_db", ["canonical_location"], indirect=True)
def test_request_card_borrows_creation_transaction_and_deduplicates(
    projection_db, monkeypatch, adapter
):
    import asyncio

    import asyncpg

    from hushh_mcp.services.people_card_mirror import mirror_people_card, mirror_people_card_async

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    with projection_db.engine.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE one_information_request_bundles(bundle_id UUID PRIMARY KEY,requester_user_id TEXT,subject_user_id TEXT)"
            )
        )
    resource = str(uuid.uuid4())
    card = dict(sender="alice", recipient="bob", kind="info-request", resource_id=resource)
    insert = "INSERT INTO one_information_request_bundles VALUES(CAST(:id AS UUID),'alice','bob')"

    def write(fail=False):
        if adapter == "sync":
            with projection_db.engine.begin() as connection:
                connection.execute(text(insert + " ON CONFLICT DO NOTHING"), {"id": resource})
                result = mirror_people_card(connection, **card)
                if fail:
                    raise RuntimeError("synthetic failure before commit")
                return result

        async def run():
            conn = await asyncpg.connect(
                projection_db.engine.url.set(drivername="postgresql").render_as_string(
                    hide_password=False
                )
            )
            try:
                async with conn.transaction():
                    await conn.execute(
                        "INSERT INTO one_information_request_bundles VALUES($1::uuid,'alice','bob') ON CONFLICT DO NOTHING",
                        resource,
                    )
                    result = await mirror_people_card_async(conn, **card)
                    if fail:
                        raise RuntimeError("synthetic failure before commit")
                    return result
            finally:
                await conn.close()

        return asyncio.run(run())

    with pytest.raises(RuntimeError, match="synthetic failure"):
        write(fail=True)
    with projection_db.engine.connect() as connection:
        for table in (
            "one_information_request_bundles",
            "messages",
            "conversations",
            "direct_message_push_outbox",
        ):
            assert connection.execute(text(f"SELECT count(*) FROM {table}")).scalar_one() == 0
    first = write()
    assert write() == first
    with projection_db.engine.connect() as connection:
        assert (
            connection.execute(
                text(
                    "SELECT status FROM direct_message_push_outbox WHERE message_id=CAST(:id AS UUID)"
                ),
                {"id": first},
            ).scalar_one()
            == "suppressed"
        )
        assert connection.execute(text("SELECT count(*) FROM messages")).scalar_one() == 1
        conversation = connection.execute(text("SELECT id FROM conversations")).scalar_one()
    history = service.list_messages("bob", str(conversation))
    assert history["items"][0]["content"] == f"[info-request:{resource}]"


@pytest.mark.parametrize("projection_db", ["canonical_location"], indirect=True)
def test_people_request_card_suppresses_only_its_authoritative_recipient(
    projection_db, monkeypatch
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError
    from hushh_mcp.services.people_card_mirror import mirror_people_card

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    resource = str(uuid.uuid4())
    with projection_db.engine.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE pkm_answer_requests(request_id UUID PRIMARY KEY,requester_user_id TEXT,owner_user_id TEXT)"
            )
        )
        connection.execute(
            text("INSERT INTO pkm_answer_requests VALUES(CAST(:id AS UUID),'alice','bob')"),
            {"id": resource},
        )
    request = service.send_message(
        "alice", recipient_user_id="bob", content=f"[answer-request:{resource}]"
    )
    with pytest.raises(DirectMessagesError) as forbidden:
        service.send_message(
            "alice", recipient_user_id="carol", content=f"[answer-request:{resource}]"
        )
    assert forbidden.value.code == "DIRECT_MESSAGE_REFERENCE_FORBIDDEN"
    ordinary = service.send_message("alice", recipient_user_id="bob", content="An ordinary message")
    with projection_db.engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO one_location_share_grants(id,owner_user_id,recipient_user_id,recipient_key_id,duration_hours,expires_at) VALUES(CAST(:id AS UUID),'alice','bob','fixture-key',1,now()+interval '1 hour')"
            ),
            {"id": resource},
        )
        share = mirror_people_card(
            connection,
            sender="alice",
            recipient="bob",
            kind="location-share",
            resource_id=resource,
        )
        connection.execute(
            text(
                "INSERT INTO one_location_access_requests(id,owner_user_id,requester_user_id) VALUES(CAST(:id AS UUID),'bob','alice')"
            ),
            {"id": resource},
        )
        location_request = mirror_people_card(
            connection,
            sender="alice",
            recipient="bob",
            kind="location-request",
            resource_id=resource,
        )
        statuses = {
            str(row[0]): row[1]
            for row in connection.execute(
                text("SELECT message_id,status FROM direct_message_push_outbox")
            )
        }
    assert statuses[request["message"]["id"]] == "suppressed"
    assert statuses[share] == "suppressed"
    assert statuses[location_request] == "suppressed"
    for message in (ordinary["message"]["id"],):
        assert statuses[message] == "pending"
    service.block_user("bob", blocked_user_id="alice")
    with projection_db.engine.begin() as connection:
        assert (
            mirror_people_card(
                connection,
                sender="alice",
                recipient="bob",
                kind="location-share",
                resource_id=str(uuid.uuid4()),
            )
            is None
        )


def test_inbox_continuation_reaches_101st_unread_and_survives_removed_anchor(
    projection_db, monkeypatch
):
    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    peers = [f"pagination-peer-{index:03d}" for index in range(101)]
    with projection_db.engine.begin() as connection:
        for peer in peers:
            connection.execute(
                text("INSERT INTO actor_profiles(user_id) VALUES(:peer)"), {"peer": peer}
            )
            connection.execute(
                text("INSERT INTO actor_identity_cache(user_id,display_name) VALUES(:peer,:peer)"),
                {"peer": peer},
            )
            connection.execute(
                text("INSERT INTO connections(user_a_id,user_b_id) VALUES('alice',:peer)"),
                {"peer": peer},
            )
    oldest = service.send_message(peers[0], recipient_user_id="alice", content="Oldest unread")
    for peer in peers[1:]:
        service.send_message("alice", recipient_user_id=peer, content="Outgoing")
    first = service.list_conversations("alice")
    assert len(first["items"]) == 100 and first["unreadCount"] == 1 and first["nextCursor"]
    assert sum(item["unreadCount"] for item in first["items"]) == 0
    anchor = first["items"][-1]["id"]
    service.delete_conversation("alice", anchor)
    last = service.list_conversations("alice", cursor=first["nextCursor"])
    assert [item["id"] for item in last["items"]] == [oldest["conversation"]["id"]]
    assert last["items"][0]["unreadCount"] == last["unreadCount"] == 1
    assert last["nextCursor"] is None

    # Tied timestamps still have one stable UUID order, including limit=1.
    with projection_db.engine.begin() as connection:
        connection.execute(
            text(
                "UPDATE conversations SET last_message_at=(SELECT max(last_message_at) + interval '1 second' FROM conversations)"
            )
        )
    seen = []
    cursor = None
    while True:
        page = service.list_conversations("alice", limit=7, cursor=cursor)
        seen.extend(item["id"] for item in page["items"])
        cursor = page["nextCursor"]
        if cursor is None:
            break
    assert len(seen) == len(set(seen)) == 100
    assert seen == sorted(seen, reverse=True)
    assert service.list_conversations("alice", limit=1)["nextCursor"]

    # These collections must query the whole inbox, not filter the first100 rows.
    from hushh_mcp.services.direct_message_preferences import DirectMessagePreferencesService

    preferences = DirectMessagePreferencesService(projection_db)
    unread = service.list_conversations("alice", inbox_filter="unread")
    assert unread["filter"] == "unread"
    assert [item["id"] for item in unread["items"]] == [oldest["conversation"]["id"]]
    assert unread["nextCursor"] is None and unread["unreadCount"] == 1
    other = next(item for item in first["items"] if item["id"] != anchor)
    preferences.update("alice", oldest["conversation"]["id"], {"favorite": True})
    preferences.update("alice", other["id"], {"favorite": True})
    # A peer's private favorite must not change the viewer's collection.
    foreign = next(item for item in first["items"] if item["id"] not in {anchor, other["id"]})
    with projection_db.engine.connect() as connection:
        peer = connection.execute(
            text("SELECT participant_b_user_id FROM conversations WHERE id=CAST(:id AS uuid)"),
            {"id": foreign["id"]},
        ).scalar_one()
    preferences.update(peer, foreign["id"], {"favorite": True})
    favorite_head = service.list_conversations("alice", inbox_filter="favorites", limit=1)
    assert favorite_head["filter"] == "favorites"
    favorite_tail = service.list_conversations(
        "alice", inbox_filter="favorites", limit=1, cursor=favorite_head["nextCursor"]
    )
    assert {item["id"] for item in favorite_head["items"] + favorite_tail["items"]} == {
        oldest["conversation"]["id"],
        other["id"],
    }
    assert all(item["favorite"] for item in favorite_head["items"] + favorite_tail["items"])
    assert favorite_tail["nextCursor"] is None
    preferences.update("alice", other["id"], {"favorite": False})
    assert [
        item["id"]
        for item in service.list_conversations("alice", inbox_filter="favorites")["items"]
    ] == [oldest["conversation"]["id"]]


@pytest.mark.parametrize("viewer,peer", [("alice", "bob"), ("bob", "alice")])
def test_private_message_delete_refreshes_only_the_owners_sessions(
    projection_db, monkeypatch, viewer, peer
):
    _seed_people(projection_db)
    events = []
    service = _message_service(projection_db, monkeypatch, events)
    sent = service.send_message("alice", recipient_user_id="bob", content="Private visibility")
    conversation, message = sent["conversation"]["id"], sent["message"]["id"]
    events.clear()
    assert service.delete_message(viewer, conversation, message, scope="me") == {
        "scope": "me",
        "message": None,
    }
    assert [owner for owner, _event in events] == [viewer]
    assert events[0][1]["direct_message_id"] == message
    assert service.list_messages(viewer, conversation)["items"] == []
    assert [item["id"] for item in service.list_messages(peer, conversation)["items"]] == [message]


def test_global_delete_atomically_clears_reactions_but_private_delete_preserves_them(
    projection_db, monkeypatch
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    sent = service.send_message("alice", recipient_user_id="bob", content="Reacted message")
    conversation, message = sent["conversation"]["id"], sent["message"]["id"]
    service.react_to_message("bob", conversation, message, emoji="👍")
    service.delete_message("bob", conversation, message, scope="me")
    assert service.list_messages("alice", conversation)["items"][0]["reactions"]
    with pytest.raises(DirectMessagesError):
        service.delete_message("outsider", conversation, message, scope="everyone")
    deleted = service.delete_message("alice", conversation, message, scope="everyone")
    assert deleted["message"]["reactions"] == []
    assert service.list_messages("alice", conversation)["items"][0]["reactions"] == []
    with projection_db.engine.connect() as connection:
        assert (
            connection.execute(
                text(
                    "SELECT count(*) FROM direct_message_reactions WHERE message_id=CAST(:id AS UUID)"
                ),
                {"id": message},
            ).scalar_one()
            == 0
        )
    with pytest.raises(DirectMessagesError) as caught:
        service.react_to_message("alice", conversation, message, emoji="👍")
    assert caught.value.code == "DIRECT_MESSAGE_DELETED"


@pytest.mark.parametrize("delete_first", [False, True])
def test_reaction_and_global_delete_serialize_without_retained_rows(
    projection_db, monkeypatch, delete_first
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    first = _message_service(projection_db, monkeypatch)
    second = _message_service(projection_db, monkeypatch)
    sent = first.send_message("alice", recipient_user_id="bob", content="Race")
    conversation, message = sent["conversation"]["id"], sent["message"]["id"]
    admitted, release, attempted = Event(), Event(), Event()
    pids = {}
    original = first._message_action_row

    def hold(*args, **kwargs):
        row = original(*args, **kwargs)
        pids["leader"] = first._transaction_connection.execute(
            text("SELECT pg_backend_pid()")
        ).scalar_one()
        admitted.set()
        assert release.wait(10)
        return row

    monkeypatch.setattr(first, "_message_action_row", hold)

    def mutate(service, deleting):
        try:
            return (
                service.delete_message("alice", conversation, message, scope="everyone")
                if deleting
                else service.react_to_message("bob", conversation, message, emoji="👍")
            )
        except DirectMessagesError as error:
            return error.code

    original_second = second._message_action_row

    def competing_row(*args, **kwargs):
        pids["contender"] = second._transaction_connection.execute(
            text("SELECT pg_backend_pid()")
        ).scalar_one()
        attempted.set()
        return original_second(*args, **kwargs)

    monkeypatch.setattr(second, "_message_action_row", competing_row)
    with ThreadPoolExecutor(max_workers=2) as pool:
        leading = pool.submit(mutate, first, delete_first)
        try:
            assert admitted.wait(10)
            trailing = pool.submit(mutate, second, not delete_first)
            assert attempted.wait(10)
            deadline = time.monotonic() + 5
            with projection_db.engine.connect() as monitor:
                while time.monotonic() < deadline:
                    blockers = monitor.execute(
                        text("SELECT pg_blocking_pids(:pid)"), {"pid": pids["contender"]}
                    ).scalar_one()
                    if pids["leader"] in blockers:
                        break
                    time.sleep(0.02)
                else:
                    pytest.fail("Contending mutation never waited for the message lock")
        finally:
            release.set()
        assert isinstance(leading.result(timeout=10), dict)
        result = trailing.result(timeout=10)
    assert result == "DIRECT_MESSAGE_DELETED" if delete_first else isinstance(result, dict)
    assert first.list_messages("alice", conversation)["items"][0]["reactions"] == []
    with projection_db.engine.connect() as connection:
        assert (
            connection.execute(text("SELECT count(*) FROM direct_message_reactions")).scalar_one()
            == 0
        )


def test_failed_reaction_cleanup_rolls_back_the_global_tombstone(projection_db, monkeypatch):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    sent = service.send_message("alice", recipient_user_id="bob", content="Keep on rollback")
    conversation, message = sent["conversation"]["id"], sent["message"]["id"]
    service.react_to_message("bob", conversation, message, emoji="👍")
    original = service._execute_one

    def fail_cleanup(sql, params=None):
        if "DELETE FROM direct_message_reactions" in sql:
            raise RuntimeError("Synthetic cleanup failure")
        return original(sql, params)

    with monkeypatch.context() as patch:
        patch.setattr(service, "_execute_one", fail_cleanup)
        with pytest.raises(DirectMessagesError):
            service.delete_message("alice", conversation, message, scope="everyone")
    history = service.list_messages("bob", conversation)["items"][0]
    assert history["deletedForEveryoneAt"] is None
    assert history["content"] == "Keep on rollback" and history["reactions"]


def test_reaction_and_whole_chat_delete_use_parent_first_lock_order(projection_db, monkeypatch):
    _seed_people(projection_db)
    reacting = _message_service(projection_db, monkeypatch)
    deleting = _message_service(projection_db, monkeypatch)
    sent = reacting.send_message("alice", recipient_user_id="bob", content="Concurrent chat delete")
    conversation, message = sent["conversation"]["id"], sent["message"]["id"]
    admitted, release, attempted = Event(), Event(), Event()
    pids = {}
    original = reacting._message_action_row

    def hold(*args, **kwargs):
        row = original(*args, **kwargs)
        pids["reaction"] = reacting._transaction_connection.execute(
            text("SELECT pg_backend_pid()")
        ).scalar_one()
        admitted.set()
        assert release.wait(10)
        return row

    monkeypatch.setattr(reacting, "_message_action_row", hold)
    original_delete = deleting._execute_one

    def observe_delete(sql, params=None):
        if "FOR UPDATE" in sql:
            pids["delete"] = deleting._transaction_connection.execute(
                text("SELECT pg_backend_pid()")
            ).scalar_one()
            attempted.set()
        return original_delete(sql, params)

    monkeypatch.setattr(deleting, "_execute_one", observe_delete)
    with ThreadPoolExecutor(max_workers=2) as pool:
        reaction = pool.submit(reacting.react_to_message, "bob", conversation, message, emoji="👍")
        try:
            assert admitted.wait(10)
            deletion = pool.submit(deleting.delete_conversation, "alice", conversation)
            assert attempted.wait(10)
            deadline = time.monotonic() + 5
            with projection_db.engine.connect() as monitor:
                while time.monotonic() < deadline:
                    blockers = monitor.execute(
                        text("SELECT pg_blocking_pids(:pid)"), {"pid": pids["delete"]}
                    ).scalar_one()
                    if pids["reaction"] in blockers:
                        break
                    time.sleep(0.02)
                else:
                    pytest.fail("Chat deletion never waited for the reaction transaction")
        finally:
            release.set()
        assert reaction.result(timeout=10)["message"]["reactions"]
        assert deletion.result(timeout=10)["deleted"] is True
    assert reacting.list_messages("alice", conversation)["items"] == []
    peer = reacting.list_messages("bob", conversation)["items"][0]
    assert peer["content"] == "Concurrent chat delete" and peer["reactions"]


@pytest.mark.parametrize("viewer,peer", [("alice", "bob"), ("bob", "alice")])
def test_delete_chat_is_viewer_only_durable_and_new_messages_restore_it(
    projection_db, monkeypatch, viewer, peer
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError
    from hushh_mcp.services.feed_service import _GROUPED_FEED_COUNT_SQL, FeedService

    _seed_people(projection_db)
    events = []
    service = _message_service(projection_db, monkeypatch, events=events)
    ids = {name: str(uuid.uuid4()) for name in ("alice", "bob")}
    first = service.send_message(
        "alice",
        recipient_user_id="bob",
        content="Old Alice body",
        client_message_id=ids["alice"],
        attachment={
            "name": "note.pdf",
            "mimeType": "application/pdf",
            "data": base64.urlsafe_b64encode(b"%PDF-1.4\nfixture").decode().rstrip("="),
        },
    )
    second = service.send_message(
        "bob", recipient_user_id="alice", content="Old Bob body", client_message_id=ids["bob"]
    )
    other = service.send_message(viewer, recipient_user_id="carol", content="Keep this other chat")
    conversation = first["conversation"]["id"]
    peer_before = service.list_messages(peer, conversation)["items"]
    with projection_db.engine.begin() as connection:
        connection.execute(text("ALTER TABLE feed_events ADD COLUMN dismissed_at timestamptz"))
        connection.execute(text("ALTER TABLE actor_identity_cache ADD COLUMN email text"))
    feed = FeedService()
    monkeypatch.setattr(feed, "_get_db", lambda: projection_db)
    before_revision = feed.list_feed(viewer, cursor=0)["history_revision"]
    peer_revision = feed.list_feed(peer, cursor=0)["history_revision"]
    events.clear()
    assert service.delete_conversation(viewer, conversation) == {
        "conversationId": conversation,
        "deleted": True,
        "scope": "me",
    }
    assert events and {event[0] for event in events} == {viewer}
    assert any(event[1].get("action") == "conversation_deleted" for event in events)
    assert any(
        event[1]["type"] == "feed_changed" and event[1].get("reason") == "history_mutated"
        for event in events
    )
    assert service.list_messages(viewer, conversation)["items"] == []
    assert service.list_messages(peer, conversation)["items"] == peer_before
    assert (
        service.list_conversations(viewer, limit=1)["items"][0]["id"] == other["conversation"]["id"]
    )
    assert service.list_conversations(viewer)["unreadCount"] == 0
    after_revision = feed.list_feed(viewer, cursor=0)["history_revision"]
    assert isinstance(after_revision, str) and after_revision != before_revision
    assert feed.list_feed(peer, cursor=0)["history_revision"] == peer_revision
    assert service.delete_conversation(viewer, conversation)["deleted"] is True
    assert feed.list_feed(viewer, cursor=0)["history_revision"] == after_revision
    with pytest.raises(DirectMessagesError):
        service.delete_conversation("outsider", conversation)
    for operation in (
        lambda: service.get_attachment(viewer, conversation, first["message"]["id"]),
        lambda: service.edit_message(
            viewer, conversation, first["message"]["id"], content="Changed"
        ),
        lambda: service.react_to_message(viewer, conversation, second["message"]["id"], emoji="👍"),
        lambda: service.send_message(
            viewer,
            recipient_user_id=peer,
            content="Reply",
            reply_to_message_id=first["message"]["id"],
        ),
        lambda: service.send_message(
            viewer,
            recipient_user_id=peer,
            content="Old Alice body" if viewer == "alice" else "Old Bob body",
            client_message_id=ids[viewer],
        ),
    ):
        with pytest.raises(DirectMessagesError):
            operation()
    # Feed uses source visibility before grouping/counting and before decrypting.
    with projection_db.engine.begin() as connection:
        assert (
            connection.execute(text(_GROUPED_FEED_COUNT_SQL), {"user_id": viewer}).scalar_one() == 0
        )
    source = first if viewer == "bob" else second
    enriched = feed._with_direct_message_previews(
        viewer,
        [
            {
                "source_domain": "connections",
                "event_type": "direct_message_received",
                "source_row_id": source["message"]["id"],
            }
        ],
    )
    assert "_direct_message_preview" not in enriched[0]
    new = service.send_message(peer, recipient_user_id=viewer, content="A fresh message")
    assert feed.list_feed(viewer, cursor=0)["history_revision"] == after_revision
    assert [item["content"] for item in service.list_messages(viewer, conversation)["items"]] == [
        "A fresh message"
    ]
    assert service.list_messages(viewer, conversation, before=new["message"]["id"])["items"] == []
    assert service.list_conversations(viewer)["items"][0]["id"] == conversation
    # A new message restores the Chat unread state. Ordinary chat remains in
    # Chat; it must not create unread Feed noise under the shared Feed policy.
    assert service.list_conversations(viewer)["unreadCount"] == 1
    with projection_db.engine.connect() as connection:
        assert (
            connection.execute(text(_GROUPED_FEED_COUNT_SQL), {"user_id": viewer}).scalar_one() == 0
        )


def test_send_ordered_after_chat_delete_remains_visible(projection_db, monkeypatch):
    _seed_people(projection_db)
    deleting = _message_service(projection_db, monkeypatch)
    sending = _message_service(projection_db, monkeypatch)
    first = sending.send_message("alice", recipient_user_id="bob", content="Before deletion")
    locked, release, send_waiting = Event(), Event(), Event()
    delete_execute, send_execute = deleting._execute_one, sending._execute_one

    def delete_sql(sql, params=None):
        if "WITH hidden AS" in sql:
            locked.set()
            assert release.wait(5)
        return delete_execute(sql, params)

    def send_sql(sql, params=None):
        if "FOR UPDATE" in sql and "participant_a_user_id" in sql:
            send_waiting.set()
        return send_execute(sql, params)

    monkeypatch.setattr(deleting, "_execute_one", delete_sql)
    monkeypatch.setattr(sending, "_execute_one", send_sql)
    with ThreadPoolExecutor(max_workers=2) as pool:
        deleted = pool.submit(deleting.delete_conversation, "bob", first["conversation"]["id"])
        try:
            assert locked.wait(5)
            sent = pool.submit(
                sending.send_message, "alice", recipient_user_id="bob", content="After deletion"
            )
            assert send_waiting.wait(5)
        finally:
            release.set()
        assert deleted.result(timeout=5)["deleted"] is True
        sent.result(timeout=5)
    assert [
        item["content"]
        for item in sending.list_messages("bob", first["conversation"]["id"])["items"]
    ] == ["After deletion"]


def test_delivery_is_recipient_scoped_atomic_and_monotonic(projection_db, monkeypatch):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    first = service.send_message("alice", recipient_user_id="bob", content="Received body")
    own = service.send_message("bob", recipient_user_id="alice", content="Own body")
    other = service.send_message("alice", recipient_user_id="carol", content="Other conversation")
    conversation, message = first["conversation"]["id"], first["message"]["id"]
    assert first["message"]["deliveredAt"] is None
    for viewer, ids in [
        ("alice", [message]),
        ("outsider", [message]),
        ("bob", [message, own["message"]["id"]]),
        ("bob", [message, other["message"]["id"]]),
    ]:
        with pytest.raises(DirectMessagesError):
            service.acknowledge_delivery(viewer, conversation, message_ids=ids)
    with projection_db.engine.connect() as connection:
        assert (
            connection.execute(
                text("SELECT delivered_at FROM messages WHERE id=CAST(:id AS UUID)"),
                {"id": message},
            ).scalar_one()
            is None
        )
    result = service.acknowledge_delivery("bob", conversation, message_ids=[message, message])
    assert result["deliveredCount"] == 1
    assert (
        service.acknowledge_delivery("bob", conversation, message_ids=[message])["deliveredCount"]
        == 0
    )
    for value in ("NULL", "clock_timestamp() + interval '1 second'"):
        with pytest.raises(DBAPIError, match="DIRECT_MESSAGE_DELIVERY_INVALID"):
            with projection_db.engine.begin() as connection:
                connection.execute(
                    text(f"UPDATE messages SET delivered_at={value} WHERE id=CAST(:id AS UUID)"),
                    {"id": message},
                )
    hidden = service.send_message("alice", recipient_user_id="bob", content="Hidden body")
    service.delete_message("bob", conversation, hidden["message"]["id"], scope="me")
    with pytest.raises(DirectMessagesError):
        service.acknowledge_delivery("bob", conversation, message_ids=[hidden["message"]["id"]])


def test_concurrent_read_and_delivery_keep_the_first_delivery_time(projection_db, monkeypatch):
    _seed_people(projection_db)
    sender = _message_service(projection_db, monkeypatch)
    sent = sender.send_message("alice", recipient_user_id="bob", content="Concurrent receipt")
    conversation, message = sent["conversation"]["id"], sent["message"]["id"]
    barrier = Barrier(2)

    def update(read):
        reader = _message_service(projection_db, monkeypatch)
        barrier.wait(timeout=5)
        return (
            reader.mark_as_read("bob", conversation, through_message_id=message)
            if read
            else reader.acknowledge_delivery("bob", conversation, message_ids=[message])
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        read, delivery = list(executor.map(update, [True, False]))
    with projection_db.engine.connect() as connection:
        row = connection.execute(
            text("SELECT created_at,delivered_at,read_at FROM messages WHERE id=CAST(:id AS UUID)"),
            {"id": message},
        ).one()
    assert row.created_at <= row.delivered_at <= row.read_at
    assert read["readCount"] == 1
    if delivery["deliveredCount"]:
        assert (
            delivery["deliveredAt"]
            == sender.list_messages("alice", conversation)["items"][0]["deliveredAt"]
        )
    assert (
        sender.acknowledge_delivery("bob", conversation, message_ids=[message])["deliveredCount"]
        == 0
    )


def test_delivery_replay_and_rollback_preserve_encrypted_history_and_rls(
    projection_db, monkeypatch
):
    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    sent = service.send_message(
        "alice", recipient_user_id="bob", content="Preserved encrypted history"
    )
    message = sent["message"]["id"]
    service.acknowledge_delivery("bob", sent["conversation"]["id"], message_ids=[message])
    query = text(
        "SELECT id,content_ciphertext,content_iv,content_algorithm,read_at FROM messages WHERE id=CAST(:id AS UUID)"
    )
    with projection_db.engine.connect() as connection:
        original = connection.execute(query, {"id": message}).one()
        delivered = connection.execute(
            text("SELECT delivered_at FROM messages WHERE id=CAST(:id AS UUID)"), {"id": message}
        ).scalar_one()
        authority = connection.execute(
            text("SELECT relrowsecurity,relacl FROM pg_class WHERE oid='messages'::regclass")
        ).one()
    projection_db.apply_migrations(["327_direct_message_delivery_receipts.sql"])
    with projection_db.engine.connect() as connection:
        assert (
            connection.execute(
                text("SELECT delivered_at FROM messages WHERE id=CAST(:id AS UUID)"),
                {"id": message},
            ).scalar_one()
            == delivered
        )
        connection.exec_driver_sql(
            (
                ROOT / "db/migrations/rollback/327_direct_message_delivery_receipts.rollback.sql"
            ).read_text()
        )
        assert connection.execute(query, {"id": message}).one() == original
        assert (
            connection.execute(
                text("SELECT relrowsecurity,relacl FROM pg_class WHERE oid='messages'::regclass")
            ).one()
            == authority
        )
        assert (
            connection.execute(
                text(
                    "SELECT count(*) FROM pg_attribute WHERE attrelid='messages'::regclass AND attname='delivered_at' AND NOT attisdropped"
                )
            ).scalar_one()
            == 0
        )
    projection_db.apply_migrations(["327_direct_message_delivery_receipts.sql"])
    assert (
        service.list_messages("alice", sent["conversation"]["id"])["items"][0]["content"]
        == "Preserved encrypted history"
    )


@pytest.mark.parametrize(
    "visibility_column", ["deleted_for_recipient_at", "deleted_for_everyone_at"]
)
def test_attachment_read_waits_for_competing_deletion(
    projection_db, monkeypatch, visibility_column
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    raw = b"%PDF-1.4\nprivate document"
    sent = service.send_message(
        "alice",
        recipient_user_id="bob",
        content="",
        attachment={
            "name": "private.pdf",
            "mimeType": "application/pdf",
            "data": base64.urlsafe_b64encode(raw).decode().rstrip("="),
        },
    )
    conversation, message = sent["conversation"]["id"], sent["message"]["id"]
    entered = Event()
    original = service._message_for_participant

    def observe(*args, **kwargs):
        entered.set()
        return original(*args, **kwargs)

    monkeypatch.setattr(service, "_message_for_participant", observe)
    # Hold the row until after the concurrent reader tries to acquire its
    # share lock. The reader must observe the committed deletion, not bytes.
    with ThreadPoolExecutor(max_workers=1) as pool:
        with projection_db.engine.begin() as connection:
            connection.execute(
                text(
                    f"UPDATE messages SET {visibility_column}=clock_timestamp() WHERE id=CAST(:id AS UUID)"
                ),
                {"id": message},
            )
            read = pool.submit(service.get_attachment, "bob", conversation, message)
            assert entered.wait(5)
            time.sleep(0.2)
            assert not read.done()
        with pytest.raises(DirectMessagesError) as denied:
            read.result(timeout=5)
    assert denied.value.code == "DIRECT_MESSAGE_NOT_FOUND"


def test_voice_bytes_reply_and_attachment_authority_round_trip(projection_db, monkeypatch):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    output = io.BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16000)
        audio.writeframes(b"\x00\x40" * 16000)
    raw = output.getvalue()
    sent = service.send_message(
        "alice",
        recipient_user_id="bob",
        content="",
        attachment={
            "name": "Voice message.wav",
            "mimeType": "audio/wav",
            "data": base64.urlsafe_b64encode(raw).decode().rstrip("="),
        },
    )
    conversation, message = sent["conversation"]["id"], sent["message"]["id"]
    assert sent["message"]["attachment"]["kind"] == "document"
    assert sent["message"]["attachment"]["durationMs"] == 1000
    assert service.get_attachment("bob", conversation, message)["content"] == raw
    with pytest.raises(DirectMessagesError):
        service.get_attachment("outsider", conversation, message)
    reply = service.send_message(
        "bob", recipient_user_id="alice", content="Voice reply", reply_to_message_id=message
    )
    assert reply["message"]["replyTo"]["content"] == "Voice message"
    with projection_db.engine.connect() as connection:
        stored = connection.execute(
            text(
                "SELECT ciphertext FROM direct_message_attachments WHERE message_id=CAST(:id AS UUID)"
            ),
            {"id": message},
        ).scalar_one()
        assert bytes(stored) != raw


@pytest.fixture
def projection_db(request):
    source = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not source:
        pytest.skip("An isolated PostgreSQL server is required.")
    url = make_url(source).set(drivername="postgresql+psycopg2")
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    name = "direct_message_feed_test_" + uuid.uuid4().hex
    with admin.connect() as connection:
        connection.execute(text(f'CREATE DATABASE "{name}"'))
    engine = create_engine(url.set(database=name))
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    """
                    CREATE TABLE actor_profiles (user_id TEXT PRIMARY KEY, public_person_ref UUID DEFAULT gen_random_uuid());
                    CREATE TABLE vault_keys(user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id));
                    CREATE TABLE actor_identity_cache (user_id TEXT PRIMARY KEY REFERENCES actor_profiles(user_id), display_name TEXT, photo_url TEXT, custom_photo_url TEXT);
                    CREATE TABLE connections (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_a_id TEXT, user_b_id TEXT, status TEXT DEFAULT 'active', UNIQUE(user_a_id,user_b_id));
                    INSERT INTO connections(user_a_id,user_b_id) VALUES('alice','bob');
                    CREATE TABLE circle_chat_messages(id UUID PRIMARY KEY);
                    CREATE TABLE circle_chat_recipients(push_due_at TIMESTAMPTZ);
                    CREATE TABLE feed_events (
                      id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL,
                      source_domain TEXT NOT NULL,
                      event_type TEXT NOT NULL,
                      actor_label TEXT,
                      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
                      source_row_id TEXT,
                      read_at TIMESTAMPTZ,
                      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                    );
                    CREATE UNIQUE INDEX uq_feed_events_source_projection
                      ON feed_events (user_id, source_domain, event_type, source_row_id)
                      WHERE source_row_id IS NOT NULL;
                    CREATE TABLE feed_event_counterparts (
                      feed_event_id BIGINT PRIMARY KEY REFERENCES feed_events(id) ON DELETE CASCADE,
                      counterpart_user_id TEXT NOT NULL REFERENCES actor_profiles(user_id) ON DELETE CASCADE
                    );
                    """
                )
            )

        def apply_migrations(filenames):
            return apply_fixture_migrations(engine, filenames)

        # Use the canonical Location relations, so a mirror cannot pass by
        # inventing a matching fake grant table in its own test.
        if getattr(request, "param", None) == "canonical_location":
            apply_migrations(["061_one_location_agent.sql"])
        with engine.begin() as connection:
            add_followup_fence_relations(connection)

        for _ in range(2):
            apply_migrations(
                [
                    "012_user_push_tokens.sql",
                    "201_account_deletion_tombstones.sql",
                    "264_direct_messages.sql",
                    "268_direct_message_feed_projection.sql",
                    "282_direct_message_actions.sql",
                    "284_direct_message_multiple_reactions.sql",
                    "290_chat_push_delivery.sql",
                    "441_sms_alarm_capability.sql",
                    "295_direct_message_attachments.sql",
                    "327_direct_message_delivery_receipts.sql",
                    "494_direct_message_conversation_preferences.sql",
                ]
            )

        def execute_raw(sql, params):
            with engine.begin() as connection:
                result = connection.execute(text(sql), params)
                return SimpleNamespace(
                    data=[dict(row) for row in result.mappings()] if result.returns_rows else []
                )

        yield SimpleNamespace(
            engine=engine, execute_raw=execute_raw, apply_migrations=apply_migrations
        )
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.execute(text(f'DROP DATABASE "{name}" WITH (FORCE)'))
        admin.dispose()


def test_direct_message_insert_and_source_delete_keep_recipient_feed_in_lockstep(
    projection_db,
) -> None:
    conversation_id = str(uuid.uuid4())
    message_id = str(uuid.uuid4())
    with projection_db.engine.begin() as connection:
        connection.execute(text("INSERT INTO actor_profiles VALUES ('alice'), ('bob')"))
        connection.execute(
            text(
                """
                INSERT INTO conversations(id, participant_a_user_id, participant_b_user_id)
                VALUES (CAST(:conversation_id AS UUID), 'alice', 'bob')
                """
            ),
            {"conversation_id": conversation_id},
        )
        connection.execute(
            text(
                """
                INSERT INTO messages(
                  id, conversation_id, sender_user_id, content_ciphertext,
                  content_iv, content_algorithm
                )
                VALUES (
                  CAST(:message_id AS UUID), CAST(:conversation_id AS UUID),
                  'alice', 'opaque', 'opaque', 'aes-256-gcm-aad-v1'
                )
                """
            ),
            {"message_id": message_id, "conversation_id": conversation_id},
        )
        projection = (
            connection.execute(
                text(
                    """
                SELECT user_id, source_domain, event_type, actor_label, metadata, source_row_id
                FROM feed_events
                """
                )
            )
            .mappings()
            .all()
        )
        counterpart = connection.execute(
            text("SELECT counterpart_user_id FROM feed_event_counterparts")
        ).scalar_one()

        assert [dict(row) for row in projection] == [
            {
                "user_id": "bob",
                "source_domain": "connections",
                "event_type": "direct_message_received",
                "actor_label": None,
                "metadata": {},
                "source_row_id": message_id,
            }
        ]
        assert counterpart == "alice"

        connection.execute(
            text("DELETE FROM messages WHERE id = CAST(:message_id AS UUID)"),
            {"message_id": message_id},
        )
        assert connection.execute(text("SELECT count(*) FROM feed_events")).scalar_one() == 0
        assert (
            connection.execute(text("SELECT count(*) FROM feed_event_counterparts")).scalar_one()
            == 0
        )


def _message_service(db, monkeypatch, events=None, pushes=None):
    from hushh_mcp.services.direct_messages_service import DirectMessagesService

    monkeypatch.setenv(
        "DIRECT_MESSAGE_ENCRYPTION_KEY_V1", base64.urlsafe_b64encode(b"m" * 32).decode()
    )
    return DirectMessagesService(
        db=db,
        event_notifier=lambda *args, **kwargs: events.append(args) if events is not None else None,
        push_notifier=lambda *args, **kwargs: pushes.append(args) if pushes is not None else None,
        # This fixture exercises the actual database Feed trigger, without the global DB callback.
        feed_notifier=lambda *args, **kwargs: None,
    )


def _seed_people(db):
    with db.engine.begin() as connection:
        connection.execute(
            text(
                "INSERT INTO actor_profiles(user_id) VALUES('alice'),('bob'),('carol'),('outsider')"
            )
        )
        connection.execute(
            text(
                "INSERT INTO actor_identity_cache(user_id,display_name) SELECT user_id,user_id FROM actor_profiles"
            )
        )
        connection.execute(
            text(
                "INSERT INTO connections(user_a_id,user_b_id) VALUES('alice','carol'),('bob','carol')"
            )
        )


def test_attachment_migration_replay_preserves_encrypted_rows_and_authorization(
    projection_db, monkeypatch
):
    def apply_migration():
        projection_db.apply_migrations(("295_direct_message_attachments.sql",))

    apply_migration()
    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    first_id, second_id = str(uuid.uuid4()), str(uuid.uuid4())
    for message_id in (first_id, second_id):
        service.send_message(
            "alice",
            recipient_user_id="bob",
            content="Encrypted attachment",
            client_message_id=message_id,
        )
    insert_attachment = text(
        """
        INSERT INTO direct_message_attachments(message_id,ciphertext,iv,content_digest,size_bytes)
        VALUES(CAST(:message_id AS UUID),:ciphertext,:iv,:digest,1)
        """
    )
    payload = {"ciphertext": b"c" * 17, "iv": b"i" * 12, "digest": b"d" * 32}
    with projection_db.engine.begin() as connection:
        connection.execute(insert_attachment, {"message_id": first_id, **payload})
        original = connection.execute(text("SELECT * FROM direct_message_attachments")).one()
        table_oid = connection.execute(
            text("SELECT 'public.direct_message_attachments'::regclass::oid")
        ).scalar_one()
        original_acl = connection.execute(
            text("SELECT relacl FROM pg_class WHERE oid=:oid"), {"oid": table_oid}
        ).scalar_one()

    # Deploy replays the migration over existing attachment history.
    apply_migration()
    apply_migration()
    with projection_db.engine.begin() as connection:
        assert (
            connection.execute(text("SELECT * FROM direct_message_attachments")).one() == original
        )
        assert (
            connection.execute(
                text("SELECT 'public.direct_message_attachments'::regclass::oid")
            ).scalar_one()
            == table_oid
        )
        assert (
            connection.execute(
                text("SELECT relrowsecurity FROM pg_class WHERE oid=:oid"), {"oid": table_oid}
            ).scalar_one()
            is True
        )
        assert (
            connection.execute(
                text("SELECT relacl FROM pg_class WHERE oid=:oid"), {"oid": table_oid}
            ).scalar_one()
            == original_acl
        )
        assert connection.execute(
            text("""
                SELECT polname, pg_get_expr(polqual,polrelid), pg_get_expr(polwithcheck,polrelid)
                FROM pg_policy WHERE polrelid=:oid
            """),
            {"oid": table_oid},
        ).all() == [("direct_message_attachments_deny_all", "false", "false")]
        # Even a role with read access to every table cannot read encrypted history through RLS.
        connection.execute(text("SET LOCAL ROLE pg_read_all_data"))
        assert (
            connection.execute(text("SELECT count(*) FROM direct_message_attachments")).scalar_one()
            == 0
        )

    with pytest.raises(DBAPIError, match="row-level security policy") as denied:
        with projection_db.engine.begin() as connection:
            connection.execute(
                text("GRANT INSERT ON direct_message_attachments TO pg_read_all_data")
            )
            connection.execute(text("SET LOCAL ROLE pg_read_all_data"))
            connection.execute(insert_attachment, {"message_id": second_id, **payload})
    assert denied.value.orig.pgcode == "42501"

    with pytest.raises(DBAPIError, match="DIRECT_MESSAGE_ATTACHMENT_IMMUTABLE") as immutable:
        with projection_db.engine.begin() as connection:
            connection.execute(
                text("UPDATE direct_message_attachments SET ciphertext=:ciphertext"), payload
            )
    assert immutable.value.orig.pgcode == "42501"
    with projection_db.engine.begin() as connection:
        connection.execute(text("UPDATE connections SET status='revoked'"))
    with pytest.raises(DBAPIError, match="DIRECT_MESSAGE_CONNECTION_REQUIRED") as revoked:
        with projection_db.engine.begin() as connection:
            connection.execute(insert_attachment, {"message_id": second_id, **payload})
    assert revoked.value.orig.pgcode == "42501"


def test_concurrent_uuid_replay_commits_one_message_feed_and_push(projection_db, monkeypatch):
    _seed_people(projection_db)
    events, pushes = [], []
    barrier = Barrier(2)
    message_id = str(uuid.uuid4())

    def send():
        service = _message_service(projection_db, monkeypatch, events, pushes)
        barrier.wait(timeout=5)
        return service.send_message(
            "alice",
            recipient_user_id="bob",
            content="  Hello again  ",
            client_message_id=message_id,
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        first, second = list(executor.map(lambda _: send(), range(2)))
    assert first == second
    replay = _message_service(projection_db, monkeypatch, events, pushes).send_message(
        "alice", recipient_user_id="bob", content="Hello again", client_message_id=message_id
    )
    assert replay == first
    assert len(events) == len(pushes) == 1
    with projection_db.engine.connect() as connection:
        for table in ["messages", "conversations", "feed_events", "direct_message_push_outbox"]:
            assert connection.execute(text(f"SELECT count(*) FROM {table}")).scalar_one() == 1
        assert (
            "Hello again"
            not in connection.execute(text("SELECT content_ciphertext FROM messages")).scalar_one()
        )


def test_send_replay_returns_current_reactions_without_repeating_delivery(
    projection_db, monkeypatch
):
    _seed_people(projection_db)
    events, pushes = [], []
    service = _message_service(projection_db, monkeypatch, events, pushes)
    message_id = str(uuid.uuid4())
    sent = service.send_message(
        "alice", recipient_user_id="bob", content="React before retry", client_message_id=message_id
    )
    conversation = sent["conversation"]["id"]
    service.react_to_message("bob", conversation, message_id, emoji="👍")
    service.react_to_message("alice", conversation, message_id, emoji="👍")
    service.react_to_message("bob", conversation, message_id, emoji="❤️")
    events.clear()
    pushes.clear()

    def replay():
        result = service.send_message(
            "alice",
            recipient_user_id="bob",
            content="React before retry",
            client_message_id=message_id,
        )
        assert result["message"]["id"] == sent["message"]["id"]
        assert result["message"]["content"] == sent["message"]["content"]
        assert events == pushes == []
        return {reaction["emoji"]: reaction for reaction in result["message"]["reactions"]}

    reactions = replay()
    assert reactions == {
        "👍": {"emoji": "👍", "count": 2, "reactedByViewer": True},
        "❤️": {"emoji": "❤️", "count": 1, "reactedByViewer": False},
    }
    service.remove_reaction("bob", conversation, message_id, emoji="👍")
    service.remove_reaction("alice", conversation, message_id, emoji="👍")
    service.remove_reaction("bob", conversation, message_id, emoji="❤️")
    events.clear()
    assert replay() == {}
    with projection_db.engine.connect() as connection:
        for table in ["messages", "feed_events", "direct_message_push_outbox"]:
            assert connection.execute(text(f"SELECT count(*) FROM {table}")).scalar_one() == 1


def test_uuid_conflicts_do_not_replace_content_or_cross_recipient_authority(
    projection_db, monkeypatch
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    message_id = str(uuid.uuid4())
    sent = service.send_message(
        "alice", recipient_user_id="bob", content="Original", client_message_id=message_id
    )
    errors = []
    for sender, peer, content in [
        ("alice", "bob", "Changed"),
        ("alice", "carol", "Original"),
        ("bob", "alice", "Original"),
        ("bob", "carol", "Original"),
    ]:
        with pytest.raises(DirectMessagesError) as caught:
            service.send_message(
                sender, recipient_user_id=peer, content=content, client_message_id=message_id
            )
        errors.append((caught.value.code, caught.value.status_code, str(caught.value)))
    assert len(set(errors)) == 1
    assert errors[0][0:2] == ("DIRECT_MESSAGE_RETRY_CONFLICT", 409)
    with projection_db.engine.begin() as connection:
        assert connection.execute(text("SELECT count(*) FROM conversations")).scalar_one() == 1
        assert connection.execute(text("SELECT count(*) FROM messages")).scalar_one() == 1
        connection.execute(
            text(
                "INSERT INTO direct_message_blocks(blocker_user_id,blocked_user_id) VALUES('bob','alice')"
            )
        )
    with pytest.raises(DirectMessagesError) as blocked:
        service.send_message(
            "alice", recipient_user_id="bob", content="Original", client_message_id=message_id
        )
    assert blocked.value.status_code == 403
    with projection_db.engine.begin() as connection:
        connection.execute(text("DELETE FROM direct_message_blocks"))
        connection.execute(
            text(
                "UPDATE connections SET status='revoked' WHERE user_a_id='alice' AND user_b_id='bob'"
            )
        )
    with pytest.raises(DirectMessagesError) as revoked:
        service.send_message(
            "alice", recipient_user_id="bob", content="Original", client_message_id=message_id
        )
    assert revoked.value.status_code == 403
    assert (
        service.list_messages("alice", sent["conversation"]["id"])["items"][0]["content"]
        == "Original"
    )


def test_read_boundary_keeps_later_tied_messages_unread_and_handles_older_transaction(
    projection_db, monkeypatch
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    sender = _message_service(projection_db, monkeypatch)
    reader = _message_service(projection_db, monkeypatch)
    first = sender.send_message("alice", recipient_user_id="bob", content="First")
    conversation = first["conversation"]["id"]
    tied_ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
    ]
    with projection_db.engine.begin() as connection:
        timestamp = connection.execute(text("SELECT clock_timestamp()")).scalar_one()
        for message_id in tied_ids:
            envelope = sender._cipher.seal(
                "Tied", conversation_id=conversation, message_id=message_id, sender_user_id="alice"
            )
            connection.execute(
                text("""INSERT INTO messages(id,conversation_id,sender_user_id,content_ciphertext,content_iv,content_algorithm,created_at)
              VALUES(CAST(:id AS UUID),CAST(:conversation AS UUID),'alice',:content_ciphertext,:content_iv,:content_algorithm,:created)"""),
                {"id": message_id, "conversation": conversation, "created": timestamp, **envelope},
            )
    own = reader.send_message("bob", recipient_user_id="alice", content="Own reply")
    result = reader.mark_as_read("bob", conversation, through_message_id=tied_ids[1])
    assert result["readCount"] == 3
    assert result["readThroughCreatedAt"] is not None
    with projection_db.engine.connect() as connection:
        unread = set(
            map(
                str,
                connection.execute(text("SELECT id FROM messages WHERE read_at IS NULL")).scalars(),
            )
        )
        assert unread == {tied_ids[2], own["message"]["id"]}
    foreign = sender.send_message("alice", recipient_user_id="carol", content="Other conversation")
    for viewer, boundary in [("outsider", tied_ids[2]), ("bob", foreign["message"]["id"])]:
        with pytest.raises(DirectMessagesError) as caught:
            reader.mark_as_read(viewer, conversation, through_message_id=boundary)
        assert caught.value.status_code == 404
    # Start a read transaction before a separate sender commits. NOW() would
    # violate migration264's read_at >= created_at; wall-clock receipt must pass.
    with reader._transaction() as connection:
        started = connection.execute(text("SELECT now()")).scalar_one()
        newest = sender.send_message(
            "alice", recipient_user_id="bob", content="Arrived after read transaction started"
        )
        result = reader.mark_as_read(
            "bob", conversation, through_message_id=newest["message"]["id"]
        )
        assert result["readCount"] == 2
        assert result["readAt"] > started.isoformat()


@pytest.mark.parametrize("target_sender", ["alice", "bob"])
def test_reply_retry_retains_its_identity_after_the_original_is_hidden(
    projection_db, monkeypatch, target_sender
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    events, pushes = [], []
    service = _message_service(projection_db, monkeypatch, events=events, pushes=pushes)
    target = service.send_message(
        target_sender,
        recipient_user_id="bob" if target_sender == "alice" else "alice",
        content="Original",
    )
    args = dict(
        recipient_user_id="bob",
        content="Reply",
        client_message_id=str(uuid.uuid4()),
        reply_to_message_id=target["message"]["id"],
    )
    sent = service.send_message("alice", **args)
    conversation_id = sent["conversation"]["id"]
    service.delete_message("alice", conversation_id, target["message"]["id"], scope="me")
    notification_counts = (len(events), len(pushes))
    retry = service.send_message("alice", **args)
    assert retry["message"]["id"] == sent["message"]["id"]
    assert retry["message"]["content"] == "Reply"
    assert retry["message"]["replyTo"] == {
        "id": target["message"]["id"],
        "content": "This message was deleted.",
        "senderIsViewer": target_sender == "alice",
        "deletedForEveryoneAt": None,
    }
    assert (len(events), len(pushes)) == notification_counts
    with projection_db.engine.connect() as connection:
        assert (
            connection.execute(
                text("SELECT count(*) FROM messages WHERE id=CAST(:id AS uuid)"),
                {"id": sent["message"]["id"]},
            ).scalar_one()
            == 1
        )
    with pytest.raises(DirectMessagesError) as caught:
        service.send_message("alice", **{**args, "client_message_id": str(uuid.uuid4())})
    assert caught.value.code == "DIRECT_MESSAGE_REPLY_NOT_FOUND"
    with pytest.raises(DirectMessagesError) as caught:
        service.send_message("alice", **{**args, "content": "Different reply"})
    assert caught.value.code == "DIRECT_MESSAGE_RETRY_CONFLICT"


def test_reply_retry_preserves_original_target_and_rejects_changed_target(
    projection_db, monkeypatch
):
    from hushh_mcp.services.direct_messages_service import DirectMessagesError

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    first = service.send_message("alice", recipient_user_id="bob", content="First")
    second = service.send_message("alice", recipient_user_id="bob", content="Second")
    message_id = str(uuid.uuid4())
    args = dict(
        recipient_user_id="bob",
        content="Reply",
        client_message_id=message_id,
        reply_to_message_id=first["message"]["id"],
    )
    reply = service.send_message("alice", **args)
    assert service.send_message("alice", **args) == reply
    with pytest.raises(DirectMessagesError) as caught:
        service.send_message("alice", **{**args, "reply_to_message_id": second["message"]["id"]})
    assert caught.value.status_code == 409


@pytest.mark.parametrize("scope", ["everyone", "me"])
def test_direct_push_skips_deleted_messages(projection_db, monkeypatch, scope):
    from firebase_admin import messaging

    from api.utils import firebase_admin as bootstrap
    from hushh_mcp.services import direct_message_notifications as worker

    _seed_people(projection_db)
    service = _message_service(projection_db, monkeypatch)
    sent = service.send_message("alice", recipient_user_id="bob", content="Deleted before delivery")
    service.delete_message(
        "alice" if scope == "everyone" else "bob",
        sent["conversation"]["id"],
        sent["message"]["id"],
        scope=scope,
    )
    with projection_db.engine.begin() as connection:
        connection.execute(text("UPDATE direct_message_push_outbox SET due_at=now()"))
        connection.execute(
            text(
                "INSERT INTO user_push_tokens(user_id,token,platform) VALUES('bob','fixture-device','android')"
            )
        )
    monkeypatch.setattr(worker, "get_db", lambda: projection_db)
    monkeypatch.setattr(bootstrap, "ensure_firebase_admin", lambda: (True, "fixture"))
    delivered = []
    monkeypatch.setattr(messaging, "send", lambda push: delivered.append(push))
    worker.dispatch_direct_message_pushes()
    assert delivered == []
    with projection_db.engine.connect() as connection:
        assert (
            connection.execute(text("SELECT status FROM direct_message_push_outbox")).scalar()
            == "suppressed"
        )
