"""Focused unit tests for direct-message inbox pin and archive metadata."""

from datetime import datetime, timezone

import pytest

from hushh_mcp.services.direct_messages_service import (
    DirectMessagesError,
    DirectMessagesService,
    _decode_inbox_cursor,
    _encode_inbox_cursor,
)


def test_conversation_projection_exposes_pinned_and_archived_timestamps():
    service = DirectMessagesService(db=object())
    pinned_ts = datetime(2026, 12, 16, 12, 0, tzinfo=timezone.utc)
    archived_ts = datetime(2026, 12, 16, 13, 0, tzinfo=timezone.utc)
    projected = service._conversation_projection(
        {
            "id": "00000000-0000-0000-0000-000000000001",
            "participant_a_user_id": "alice",
            "participant_b_user_id": "bob",
            "peer_person_ref": "person_bob",
            "peer_display_name": "Bob",
            "created_at": pinned_ts,
            "last_message_at": archived_ts,
            "pinned_at": pinned_ts,
            "archived_at": archived_ts,
            "can_send": True,
        },
        "alice",
    )
    assert projected["pinnedAt"] == pinned_ts.isoformat()
    assert projected["archivedAt"] == archived_ts.isoformat()


def test_archived_inbox_filter_cursor_round_trips_and_rejects_mismatch():
    row = {
        "id": "00000000-0000-0000-0000-000000000002",
        "last_message_at": datetime(2026, 12, 16, 14, 0, tzinfo=timezone.utc),
    }
    cursor = _encode_inbox_cursor("alice", row, inbox_filter="archived")
    decoded = _decode_inbox_cursor("alice", cursor, inbox_filter="archived")
    assert decoded[1] == row["id"]

    with pytest.raises(DirectMessagesError):
        _decode_inbox_cursor("alice", cursor, inbox_filter="all")


def test_search_conversations_omits_nonexistent_cleared_before_at_and_strips_forwarded_prefix():
    service = DirectMessagesService(db=object())
    captured_sql: list[str] = []

    def fake_execute_many(sql, params):
        captured_sql.append(sql)
        return [
            {
                "id": "00000000-0000-0000-0000-000000000010",
                "conversation_id": "00000000-0000-0000-0000-000000000001",
                "sender_user_id": "alice",
                "created_at": datetime(2026, 12, 25, 10, 0, tzinfo=timezone.utc),
            }
        ]

    service._execute_many = fake_execute_many  # type: ignore[method-assign]
    service._message_projection = lambda row, viewer: {  # type: ignore[method-assign]
        "content": "hushh-forwarded:v1\nMeet at 5pm tomorrow"
    }

    matched = service.search_conversations("alice", query="5pm")
    assert captured_sql and "cleared_before_at" not in captured_sql[0]
    assert matched == {
        "conversationIds": ["00000000-0000-0000-0000-000000000001"],
        "snippets": {"00000000-0000-0000-0000-000000000001": "Meet at 5pm tomorrow"},
    }
    assert service.search_conversations("alice", query="hushh-forwarded") == {
        "conversationIds": [],
        "snippets": {},
    }


def test_notification_preview_strips_forwarded_prefix():
    from hushh_mcp.services.direct_message_notifications import _notification_preview_text
    from hushh_mcp.services.direct_messages_service import _stored_message_content

    assert _notification_preview_text("hushh-forwarded:v1\nDinner at 8") == "Dinner at 8"
    photo_only = _stored_message_content(
        "hushh-forwarded:v1\n",
        {"kind": "photo", "name": "pic.jpg", "mimeType": "image/jpeg", "size": 100},
    )
    assert _notification_preview_text(photo_only) == "Photo"


def test_list_conversations_excludes_archived_from_unread_and_favorites():
    service = DirectMessagesService(db=object())
    captured_sql: list[str] = []

    def fake_execute_many(sql, params):
        captured_sql.append(sql)
        return []

    service._execute_many = fake_execute_many  # type: ignore[method-assign]
    service._execute_one = lambda sql, params=None: {"unread_count": 0}  # type: ignore[method-assign]
    service.list_conversations("alice", inbox_filter="unread")
    assert captured_sql
    assert "preferences.archived_at IS NULL" in captured_sql[0]
