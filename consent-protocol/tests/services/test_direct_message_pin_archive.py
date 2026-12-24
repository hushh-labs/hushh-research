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
