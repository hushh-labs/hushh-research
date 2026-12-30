import base64
import io
import json
import struct
import wave
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from hushh_mcp.services.direct_messages_service import (
    MAX_DIRECT_ATTACHMENT_BASE64_LENGTH,
    DirectMessageCipher,
    DirectMessagesError,
    DirectMessagesService,
    _decode_inbox_cursor,
    _encode_inbox_cursor,
    _inbox_cursor_mac,
    _opened_message_content,
    _stored_message_content,
    normalize_direct_attachment,
)

_CONVERSATION_ID = "11111111-1111-4111-8111-111111111111"
_MESSAGE_ID = "22222222-2222-4222-8222-222222222222"


def test_inbox_cursor_is_owner_bound_and_rejects_invalid_positions_before_database_reads(
    monkeypatch,
):
    row = {"id": _CONVERSATION_ID, "created_at": datetime(2026, 1, 1, tzinfo=timezone.utc)}
    token = _encode_inbox_cursor("alice", row)
    assert _decode_inbox_cursor("alice", token) == (row["created_at"], _CONVERSATION_ID)
    invalid = ["", "x" * 513, "malformed", token[:-1], _encode_inbox_cursor("bob", row)]
    for payload in (
        {"v": 1, "t": "2026-01-01T00:00:00", "i": _CONVERSATION_ID},
        {"v": 1, "t": "2026-01-01T00:00:00Z", "i": "invalid"},
        {"v": True, "t": "2026-01-01T00:00:00Z", "i": _CONVERSATION_ID},
        {"v": 1, "t": [], "i": _CONVERSATION_ID},
    ):
        encoded = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
        invalid.append(encoded + "." + _inbox_cursor_mac("alice", encoded))
    service = _service()
    monkeypatch.setattr(service, "_execute_many", lambda *_a: pytest.fail("Invalid cursor read DB"))
    for cursor in invalid:
        with pytest.raises(DirectMessagesError) as caught:
            service.list_conversations("alice", cursor=cursor)
        assert caught.value.code == "DIRECT_MESSAGE_CURSOR_INVALID"
        assert caught.value.status_code == 400


def test_legacy_tombstone_projection_hides_retained_reactions():
    row = _action_message(deleted_for_everyone_at=datetime(2026, 1, 2, tzinfo=timezone.utc))
    row["reactions"] = [{"emoji": "heart", "count": 2, "reactedByViewer": True}]
    assert _service()._message_projection(row, "alice")["reactions"] == []


@pytest.mark.parametrize(
    "has_delivery,has_read", [(False, False), (False, True), (True, False), (True, True)]
)
def test_message_details_distinguish_recorded_delivery_from_legacy_read_fallback(
    has_delivery, has_read
):
    delivered = datetime(2026, 1, 1, 1, 1, tzinfo=timezone.utc) if has_delivery else None
    read = datetime(2026, 1, 1, 1, 2, tzinfo=timezone.utc) if has_read else None
    row = {**_action_message(), "delivered_at": delivered, "read_at": read}
    result = _service()._message_projection(row, "alice")
    assert result["deliveryAcknowledgedAt"] == (delivered.isoformat() if delivered else None)
    assert result["readAt"] == (read.isoformat() if read else None)
    legacy = delivered or read
    assert result["deliveredAt"] == (legacy.isoformat() if legacy else None)


def test_filtered_inbox_cursor_cannot_be_replayed_for_another_filter_or_owner(monkeypatch):
    row = {"id": _CONVERSATION_ID, "created_at": datetime(2026, 1, 1, tzinfo=timezone.utc)}
    service = _service()
    monkeypatch.setattr(
        service, "_execute_many", lambda *_a: pytest.fail("Invalid filter cursor read DB")
    )
    for selected in ("all", "unread", "favorites"):
        cursor = _encode_inbox_cursor("alice", row, inbox_filter=selected)
        assert _decode_inbox_cursor("alice", cursor, inbox_filter=selected) == (
            row["created_at"],
            _CONVERSATION_ID,
        )
        for changed in {"all", "unread", "favorites"} - {selected}:
            with pytest.raises(DirectMessagesError) as caught:
                service.list_conversations("alice", cursor=cursor, inbox_filter=changed)
            assert caught.value.code == "DIRECT_MESSAGE_CURSOR_INVALID"
        with pytest.raises(DirectMessagesError):
            service.list_conversations("bob", cursor=cursor, inbox_filter=selected)
    with pytest.raises(DirectMessagesError) as caught:
        service.list_conversations("alice", inbox_filter="forged")
    assert caught.value.code == "DIRECT_MESSAGE_FILTER_INVALID"


def _voice_wav(duration_ms=1000):
    output = io.BytesIO()
    with wave.open(output, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16000)
        audio.writeframes(b"\x00\x40" * (duration_ms * 16))
    return output.getvalue()


def test_voice_upload_validates_actual_pcm_and_keeps_a_legacy_readable_envelope():
    raw = _voice_wav()
    payload = {
        "name": "Voice message.wav",
        "mimeType": "audio/wav",
        "data": base64.urlsafe_b64encode(raw).decode().rstrip("="),
    }
    normalized = normalize_direct_attachment(payload)
    assert normalized["durationMs"] == 1000
    assert normalized["kind"] == "audio"
    stored = _stored_message_content("", normalized)
    content, attachment = _opened_message_content(stored)
    assert content == ""
    assert attachment["kind"] == "document"  # Older readers accept and download it.
    assert attachment["durationMs"] == 1000
    wrong_rate = bytearray(raw)
    struct.pack_into("<I", wrong_rate, 24, 48000)
    duplicated_fmt = raw[:36] + raw[12:36] + raw[36:]
    duplicated_fmt = bytearray(duplicated_fmt)
    struct.pack_into("<I", duplicated_fmt, 4, len(duplicated_fmt) - 8)
    for invalid in (raw[:-1], wrong_rate, duplicated_fmt, _voice_wav(60001)):
        with pytest.raises(DirectMessagesError):
            normalize_direct_attachment(
                {**payload, "data": base64.urlsafe_b64encode(invalid).decode().rstrip("=")}
            )
    assert (
        normalize_direct_attachment(
            {**payload, "data": base64.urlsafe_b64encode(_voice_wav(60000)).decode().rstrip("=")}
        )["durationMs"]
        == 60000
    )


def test_text_matching_attachment_marker_round_trips_as_plain_message():
    for text in ("\x1eattachment-v1:not-json", "\x1eescaped-text-v1:hello"):
        stored = _stored_message_content(text, None)
        assert _opened_message_content(stored) == (text, None)


class _Cipher:
    def __init__(self):
        self.sealed: list[tuple[str, dict]] = []

    def seal(self, content, **kwargs):
        self.sealed.append((content, kwargs))
        return {
            "content_ciphertext": "opaque-ciphertext",
            "content_iv": "opaque-iv",
            "content_algorithm": "aes-256-gcm-aad-v1",
        }

    def open(self, _row):
        return "decrypted text"


def _service(cipher=None, feed_notifier=None):
    # No engine deliberately exercises the service's lightweight unit seam;
    # production paths use one Cloud SQL transaction/graph lock.
    return DirectMessagesService(
        db=SimpleNamespace(),
        cipher=cipher or _Cipher(),
        event_notifier=lambda *_args, **_kwargs: None,
        push_notifier=lambda *_args, **_kwargs: None,
        feed_notifier=feed_notifier,
    )


def _conversation(can_send=True):
    return {
        "id": _CONVERSATION_ID,
        "participant_a_user_id": "alice",
        "participant_b_user_id": "bob",
        "created_at": datetime(2026, 1, 1, tzinfo=timezone.utc),
        "last_message_at": datetime(2026, 1, 1, 1, tzinfo=timezone.utc),
        "peer_person_ref": "33333333-3333-4333-8333-333333333333",
        "peer_display_name": "Bob",
        "peer_photo_url": None,
        "viewer_display_name": "Alice",
        "can_send": can_send,
    }


def _message():
    return {
        "id": _MESSAGE_ID,
        "conversation_id": _CONVERSATION_ID,
        "sender_user_id": "alice",
        "content_ciphertext": "opaque-ciphertext",
        "content_iv": "opaque-iv",
        "content_algorithm": "aes-256-gcm-aad-v1",
        "created_at": datetime(2026, 1, 1, 1, tzinfo=timezone.utc),
        "read_at": None,
    }


def test_cipher_seals_and_opens_without_plaintext_persistence(monkeypatch):
    monkeypatch.setenv(
        "DIRECT_MESSAGE_ENCRYPTION_KEY_V1",
        base64.urlsafe_b64encode(b"m" * 32).decode("ascii"),
    )
    cipher = DirectMessageCipher()
    sealed = cipher.seal(
        "hello private world",
        conversation_id=_CONVERSATION_ID,
        message_id=_MESSAGE_ID,
        sender_user_id="alice",
    )
    assert "hello private world" not in sealed["content_ciphertext"]
    assert (
        cipher.open(
            {
                "id": _MESSAGE_ID,
                "conversation_id": _CONVERSATION_ID,
                "sender_user_id": "alice",
                **sealed,
            }
        )
        == "hello private world"
    )


def test_cipher_fails_closed_when_storage_key_is_missing(monkeypatch):
    monkeypatch.delenv("DIRECT_MESSAGE_ENCRYPTION_KEY_V1", raising=False)
    with pytest.raises(DirectMessagesError) as caught:
        DirectMessageCipher().seal(
            "hello",
            conversation_id=_CONVERSATION_ID,
            message_id=_MESSAGE_ID,
            sender_user_id="alice",
        )
    assert caught.value.code == "DIRECT_MESSAGE_STORAGE_UNAVAILABLE"


def test_attachment_validation_rejects_mismatched_type_and_oversize_before_storage():
    pdf = b"%PDF-1.4\n1 0 obj\n"
    payload = {
        "name": "notes.pdf",
        "mimeType": "application/pdf",
        "data": base64.urlsafe_b64encode(pdf).decode("ascii").rstrip("="),
    }
    assert normalize_direct_attachment(payload) == {
        "name": "notes.pdf",
        "mimeType": "application/pdf",
        "kind": "document",
        "size": len(pdf),
        "bytes": pdf,
    }

    with pytest.raises(DirectMessagesError) as mismatched:
        normalize_direct_attachment({**payload, "mimeType": "image/png"})
    assert mismatched.value.code == "DIRECT_MESSAGE_ATTACHMENT_INVALID"

    with pytest.raises(DirectMessagesError) as oversized:
        normalize_direct_attachment(
            {**payload, "data": "A" * (MAX_DIRECT_ATTACHMENT_BASE64_LENGTH + 1)}
        )
    assert oversized.value.code == "DIRECT_MESSAGE_ATTACHMENT_TOO_LARGE"


def test_attachment_cipher_binds_bytes_to_sender_and_message(monkeypatch):
    monkeypatch.setenv(
        "DIRECT_MESSAGE_ENCRYPTION_KEY_V1",
        base64.urlsafe_b64encode(b"m" * 32).decode("ascii"),
    )
    cipher = DirectMessageCipher()
    document = b"%PDF-1.4\nprivate document"
    sealed = cipher.seal_attachment(
        document,
        conversation_id=_CONVERSATION_ID,
        message_id=_MESSAGE_ID,
        sender_user_id="alice",
    )
    assert document not in sealed["ciphertext"]
    assert (
        cipher.open_attachment(
            {
                **sealed,
                "conversation_id": _CONVERSATION_ID,
                "message_id": _MESSAGE_ID,
                "sender_user_id": "alice",
            }
        )
        == document
    )
    with pytest.raises(DirectMessagesError) as moved:
        cipher.open_attachment(
            {
                **sealed,
                "conversation_id": _CONVERSATION_ID,
                "message_id": _MESSAGE_ID,
                "sender_user_id": "bob",
            }
        )
    assert moved.value.code == "DIRECT_MESSAGE_ATTACHMENT_UNAVAILABLE"


def test_attachment_read_denies_nonparticipant_before_fetching_bytes(monkeypatch):
    service = _service()
    monkeypatch.setattr(service, "_message_for_participant", lambda *_args, **_kwargs: None)
    monkeypatch.setattr(
        service,
        "_execute_one",
        lambda *_args, **_kwargs: pytest.fail(
            "attachment bytes fetched without participant access"
        ),
    )

    with pytest.raises(DirectMessagesError) as denied:
        service.get_attachment("mallory", _CONVERSATION_ID, _MESSAGE_ID)

    assert denied.value.status_code in {403, 404}


@pytest.mark.parametrize("column", ["deleted_for_recipient_at", "deleted_for_everyone_at"])
def test_attachment_read_denies_hidden_message_before_fetching_bytes(monkeypatch, column):
    service = _service()
    monkeypatch.setattr(
        service,
        "_message_for_participant",
        lambda *_args, **_kwargs: {"sender_user_id": "alice", column: datetime.now(timezone.utc)},
    )
    monkeypatch.setattr(
        service, "_execute_one", lambda *_args, **_kwargs: pytest.fail("hidden attachment fetched")
    )
    with pytest.raises(DirectMessagesError) as denied:
        service.get_attachment("bob", _CONVERSATION_ID, _MESSAGE_ID)
    assert denied.value.code == "DIRECT_MESSAGE_NOT_FOUND"


def test_send_rejects_self_and_empty_messages_before_a_database_write():
    service = _service()
    with pytest.raises(DirectMessagesError) as caught:
        service.send_message("alice", recipient_user_id="alice", content="hello")
    assert caught.value.code == "DIRECT_MESSAGE_NO_SELF"

    with pytest.raises(DirectMessagesError) as caught:
        service.send_message("alice", recipient_user_id="bob", content=" \n ")
    assert caught.value.code == "DIRECT_MESSAGE_EMPTY"


def test_send_requires_current_accepted_connection_and_never_reaches_insert(monkeypatch):
    service = _service()
    inserted = []
    monkeypatch.setattr(
        service,
        "_require_active_connection",
        lambda *_args: (_ for _ in ()).throw(
            DirectMessagesError(
                "DIRECT_MESSAGE_CONNECTION_REQUIRED",
                "You can only message an accepted connection.",
                status_code=403,
            )
        ),
    )
    monkeypatch.setattr(
        service, "_execute_one", lambda sql, *_args, **_kwargs: inserted.append(sql)
    )

    with pytest.raises(DirectMessagesError) as caught:
        service.send_message("alice", recipient_user_id="bob", content="hello")

    assert caught.value.code == "DIRECT_MESSAGE_CONNECTION_REQUIRED"
    assert inserted == []


@pytest.mark.parametrize("use_default_feed", [False, True])
def test_send_encrypts_content_and_returns_a_participant_safe_projection(
    monkeypatch, use_default_feed
):
    cipher = _Cipher()
    feed_events = []
    duplicate_feed_writes = []
    monkeypatch.setattr(
        "hushh_mcp.services.feed_service.FeedService.record_event",
        lambda *_args, **kwargs: duplicate_feed_writes.append(kwargs),
    )
    service = _service(
        cipher,
        feed_notifier=(
            None
            if use_default_feed
            else lambda recipient, **event: feed_events.append((recipient, event))
        ),
    )
    calls: list[tuple[str, dict]] = []
    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "connection-id")
    monkeypatch.setattr(service, "_conversation_by_pair", lambda *_args: _conversation())

    def execute_one(sql, params=None):
        calls.append((sql, params or {}))
        if "SELECT id\n                    FROM conversations" in sql:
            return {"id": _CONVERSATION_ID}
        if "INSERT INTO messages" in sql:
            return _message()
        return None

    monkeypatch.setattr(service, "_execute_one", execute_one)

    result = service.send_message("alice", recipient_user_id="bob", content="  hello Bob  ")

    assert cipher.sealed[0][0] == "hello Bob"
    message_insert_params = next(params for sql, params in calls if "INSERT INTO messages" in sql)
    assert message_insert_params["content_ciphertext"] == "opaque-ciphertext"
    assert "content" not in message_insert_params
    assert result["message"]["content"] == "decrypted text"
    assert result["message"]["senderIsViewer"] is True
    assert "senderUserId" not in result["message"]
    assert "_peerUserId" not in result["conversation"]
    assert duplicate_feed_writes == []
    assert feed_events == (
        []
        if use_default_feed
        else [
            (
                "bob",
                {
                    "actor_label": "Alice",
                    "conversation_id": _CONVERSATION_ID,
                    "message_id": _MESSAGE_ID,
                },
            )
        ]
    )


def test_send_persists_a_reply_only_after_the_target_is_checked_in_the_same_conversation(
    monkeypatch,
):
    cipher = _Cipher()
    service = _service(cipher)
    reply_id = "33333333-3333-4333-8333-333333333333"
    reply_row = {**_action_message(sender_user_id="bob"), "id": reply_id}
    sent_row = {
        **_action_message(),
        "id": "44444444-4444-4444-8444-444444444444",
        "reply_to_message_id": reply_id,
    }
    calls: list[tuple[str, dict]] = []

    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "connection-id")
    monkeypatch.setattr(service, "_conversation_by_pair", lambda *_args: _conversation())
    monkeypatch.setattr(
        service,
        "_message_for_participant",
        lambda viewer, conversation_id, message_id: (
            reply_row
            if (viewer, conversation_id, message_id) == ("alice", _CONVERSATION_ID, reply_id)
            else None
        ),
    )

    def execute_one(sql, params=None):
        calls.append((sql, params or {}))
        if "SELECT id\n                    FROM conversations" in sql:
            return {"id": _CONVERSATION_ID}
        if "INSERT INTO messages" in sql:
            return sent_row
        return None

    monkeypatch.setattr(service, "_execute_one", execute_one)

    result = service.send_message(
        "alice",
        recipient_user_id="bob",
        content="I agree",
        reply_to_message_id=reply_id,
    )

    insert_params = next(params for sql, params in calls if "INSERT INTO messages" in sql)
    assert insert_params["reply_to_message_id"] == reply_id
    assert result["message"]["replyTo"] == {
        "id": reply_id,
        "content": "decrypted text",
        "senderIsViewer": False,
        "deletedForEveryoneAt": None,
    }


def test_send_reply_returns_a_projection_when_insert_row_lacks_joined_reply_envelope(
    monkeypatch,
):
    """A reply acknowledgement must not decrypt fields INSERT RETURNING lacks."""
    monkeypatch.setenv(
        "DIRECT_MESSAGE_ENCRYPTION_KEY_V1",
        base64.urlsafe_b64encode(b"r" * 32).decode("ascii"),
    )
    cipher = DirectMessageCipher()
    service = _service(cipher)
    reply_id = "33333333-3333-4333-8333-333333333333"
    sent_id = "44444444-4444-4444-8444-444444444444"
    reply_row = {
        **_action_message(sender_user_id="bob"),
        "id": reply_id,
        **cipher.seal(
            "Original message",
            conversation_id=_CONVERSATION_ID,
            message_id=reply_id,
            sender_user_id="bob",
        ),
    }
    sent_row = {
        **_action_message(),
        "id": sent_id,
        "reply_to_message_id": reply_id,
        **cipher.seal(
            "I agree",
            conversation_id=_CONVERSATION_ID,
            message_id=sent_id,
            sender_user_id="alice",
        ),
    }

    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "connection-id")
    monkeypatch.setattr(service, "_conversation_by_pair", lambda *_args: _conversation())
    monkeypatch.setattr(service, "_message_for_participant", lambda *_args: reply_row)
    monkeypatch.setattr(
        service,
        "_execute_one",
        lambda sql, *_args, **_kwargs: (
            {"id": _CONVERSATION_ID}
            if "SELECT id\n                    FROM conversations" in sql
            else sent_row
            if "INSERT INTO messages" in sql
            else None
        ),
    )

    result = service.send_message(
        "alice",
        recipient_user_id="bob",
        content="I agree",
        reply_to_message_id=reply_id,
    )

    assert result["message"]["content"] == "I agree"
    assert result["message"]["replyTo"] == {
        "id": reply_id,
        "content": "Original message",
        "senderIsViewer": False,
        "deletedForEveryoneAt": None,
    }


@pytest.mark.parametrize("target_sender", ["alice", "bob"])
def test_committed_reply_retry_redacts_a_hidden_target_without_authorizing_a_new_reply(
    monkeypatch, target_sender
):
    service = _service()
    reply_id = "33333333-3333-4333-8333-333333333333"
    replayed = {
        **_action_message(),
        "reply_to_message_id": reply_id,
        "reply_sender_user_id": target_sender,
        "reply_hidden_for_viewer": True,
    }
    lookups = []
    notifications = []
    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "connection-id")
    monkeypatch.setattr(service, "_conversation_by_pair", lambda *_args: _conversation())
    monkeypatch.setattr(
        service, "_event_notifier", lambda *args, **kwargs: notifications.append(args)
    )

    def participant_message(viewer, conversation_id, message_id):
        assert (viewer, conversation_id) == ("alice", _CONVERSATION_ID)
        lookups.append(message_id)
        return replayed if message_id == _MESSAGE_ID else None

    def execute_one(sql, params=None):
        if "INSERT INTO conversations" in sql:
            return None
        if "SELECT id\n                    FROM conversations" in sql:
            return {"id": _CONVERSATION_ID}
        if "FROM messages WHERE id" in sql:
            return replayed if params["message_id"] == _MESSAGE_ID else None
        pytest.fail("A committed reply retry must not insert or rewrite a message")

    monkeypatch.setattr(service, "_message_for_participant", participant_message)
    monkeypatch.setattr(service, "_execute_one", execute_one)
    args = dict(
        recipient_user_id="bob",
        content="decrypted text",
        client_message_id=_MESSAGE_ID,
        reply_to_message_id=reply_id,
    )
    result = service.send_message("alice", **args)
    assert result["message"]["id"] == _MESSAGE_ID
    assert result["message"]["replyTo"] == {
        "id": reply_id,
        "content": "This message was deleted.",
        "senderIsViewer": target_sender == "alice",
        "deletedForEveryoneAt": None,
    }
    assert lookups == [_MESSAGE_ID]
    assert notifications == []
    with pytest.raises(DirectMessagesError) as caught:
        service.send_message(
            "alice", **{**args, "client_message_id": "44444444-4444-4444-8444-444444444444"}
        )
    assert caught.value.code == "DIRECT_MESSAGE_REPLY_NOT_FOUND"
    with pytest.raises(DirectMessagesError) as caught:
        service.send_message("alice", **{**args, "content": "Different reply"})
    assert caught.value.code == "DIRECT_MESSAGE_RETRY_CONFLICT"


def test_history_is_readable_but_reported_read_only_after_disconnect(monkeypatch):
    service = _service()
    monkeypatch.setattr(
        service, "_conversation_for_participant", lambda *_args: _conversation(False)
    )
    monkeypatch.setattr(service, "_execute_many", lambda *_args, **_kwargs: [_message()])

    result = service.list_messages("alice", _CONVERSATION_ID)

    assert result["items"][0]["content"] == "decrypted text"
    assert result["canSend"] is False
    assert result["disconnectedNotice"] is True


def test_active_connection_query_also_requires_no_direct_message_block(monkeypatch):
    service = _service()
    captured = {}

    def execute_one(sql, params=None):
        captured["sql"] = sql
        captured["params"] = params
        return {"id": "connection-id"}

    monkeypatch.setattr(service, "_execute_one", execute_one)
    assert service._active_connection_id("alice", "bob") == "connection-id"
    assert "direct_message_blocks" in captured["sql"]
    assert captured["params"] == {"sender_user_id": "alice", "recipient_user_id": "bob"}


@pytest.mark.parametrize(
    "display_name, photo_url, expected_name, expected_photo",
    [
        ("  Bob  ", " https://example.com/bob.jpg ", "Bob", "https://example.com/bob.jpg"),
        (None, " https://example.com/bob.jpg ", "Hussh member", "https://example.com/bob.jpg"),
        (None, None, "Hussh member", None),
    ],
)
def test_connected_person_draft_includes_safe_identity_before_first_message(
    monkeypatch, display_name, photo_url, expected_name, expected_photo
):
    service = _service()
    person_ref = _conversation()["peer_person_ref"]
    connection_id = "44444444-4444-4444-8444-444444444444"
    monkeypatch.setattr(service, "_resolve_recipient", lambda **_kwargs: ("bob", person_ref))
    monkeypatch.setattr(service, "_conversation_by_pair", lambda *_args: None)
    monkeypatch.setattr(service, "_active_connection_id", lambda *_args: connection_id)
    queries = []

    def execute_one(sql, params=None):
        queries.append((sql, params))
        return {
            "peer_person_ref": person_ref,
            "peer_display_name": display_name,
            "peer_photo_url": photo_url,
        }

    monkeypatch.setattr(service, "_execute_one", execute_one)
    result = service.open_with_person("alice", recipient_person_ref=person_ref)

    assert result == {
        "conversation": None,
        "peerPersonRef": person_ref,
        "peerDisplayName": expected_name,
        "peerPhotoUrl": expected_photo,
        "canSend": True,
        "disconnectedNotice": False,
    }
    assert len(queries) == 1
    sql, params = queries[0]
    assert params == {
        "viewer_user_id": "alice",
        "peer_user_id": "bob",
        "connection_id": connection_id,
    }
    assert "connection.status = 'active'" in sql
    assert "direct_message_blocks" in sql
    assert "block.blocker_user_id = :viewer_user_id" in sql
    assert "block.blocker_user_id = :peer_user_id" in sql
    assert "NULLIF(BTRIM(peer_identity.custom_photo_url), '')" in sql
    assert "NULLIF(BTRIM(peer_identity.photo_url), '')" in sql
    assert "public_profile_status" not in sql
    assert not any(command in sql.upper() for command in ("INSERT ", "UPDATE ", "DELETE "))


def test_unavailable_person_draft_does_not_read_identity(monkeypatch):
    service = _service()
    person_ref = _conversation()["peer_person_ref"]
    monkeypatch.setattr(service, "_resolve_recipient", lambda **_kwargs: ("bob", person_ref))
    monkeypatch.setattr(service, "_conversation_by_pair", lambda *_args: None)
    monkeypatch.setattr(service, "_active_connection_id", lambda *_args: None)
    monkeypatch.setattr(
        service,
        "_execute_one",
        lambda *_args: pytest.fail("Identity read without an accepted, unblocked connection"),
    )

    assert service.open_with_person("alice", recipient_person_ref=person_ref) == {
        "conversation": None,
        "peerPersonRef": person_ref,
        "canSend": False,
        "disconnectedNotice": True,
    }


def test_person_draft_fails_closed_when_connection_changes_before_identity_read(monkeypatch):
    service = _service()
    person_ref = _conversation()["peer_person_ref"]
    monkeypatch.setattr(service, "_resolve_recipient", lambda **_kwargs: ("bob", person_ref))
    monkeypatch.setattr(service, "_conversation_by_pair", lambda *_args: None)
    monkeypatch.setattr(service, "_active_connection_id", lambda *_args: "connection-id")
    monkeypatch.setattr(service, "_execute_one", lambda *_args: None)

    assert service.open_with_person("alice", recipient_person_ref=person_ref) == {
        "conversation": None,
        "peerPersonRef": person_ref,
        "canSend": False,
        "disconnectedNotice": True,
    }


@pytest.mark.parametrize("viewer, peer_name", [("alice", "Bob"), ("bob", "Alice")])
@pytest.mark.parametrize("can_send", [True, False])
def test_open_person_keeps_existing_participant_conversation(
    monkeypatch, viewer, peer_name, can_send
):
    service = _service()
    peer = "bob" if viewer == "alice" else "alice"
    row = {**_conversation(can_send), "peer_display_name": peer_name}
    person_ref = row["peer_person_ref"]
    monkeypatch.setattr(service, "_resolve_recipient", lambda **_kwargs: (peer, person_ref))
    monkeypatch.setattr(service, "_conversation_by_pair", lambda *_args: row)
    monkeypatch.setattr(
        service, "_active_connection_id", lambda *_args: "connection-id" if can_send else None
    )
    monkeypatch.setattr(
        service,
        "_execute_one",
        lambda *_args: pytest.fail("Existing history must not use the draft identity lookup"),
    )

    result = service.open_with_person(viewer, recipient_person_ref=person_ref)

    assert result["conversation"]["id"] == _CONVERSATION_ID
    assert result["conversation"]["peerDisplayName"] == result["peerDisplayName"] == peer_name
    assert result["peerPhotoUrl"] is None
    assert result["canSend"] is can_send
    assert result["disconnectedNotice"] is not can_send
    assert "_peerUserId" not in result["conversation"]


def _action_message(*, sender_user_id="alice", deleted_for_everyone_at=None):
    return {
        **_message(),
        "sender_user_id": sender_user_id,
        "edited_at": None,
        "reply_to_message_id": None,
        "deleted_for_sender_at": None,
        "deleted_for_recipient_at": None,
        "deleted_for_everyone_at": deleted_for_everyone_at,
        "participant_a_user_id": "alice",
        "participant_b_user_id": "bob",
        "reactions": [],
    }


def test_sender_only_actions_reject_a_participant_who_did_not_send_the_message(monkeypatch):
    service = _service()
    monkeypatch.setattr(
        service,
        "_message_action_row",
        lambda *_args: _action_message(sender_user_id="bob"),
    )
    monkeypatch.setattr(
        service,
        "_execute_one",
        lambda *_args, **_kwargs: pytest.fail("unauthorized action reached a database write"),
    )

    with pytest.raises(DirectMessagesError) as caught:
        service.edit_message("alice", _CONVERSATION_ID, _MESSAGE_ID, content="edited")

    assert caught.value.code == "DIRECT_MESSAGE_ACTION_FORBIDDEN"


def test_edit_reencrypts_and_reaction_is_persisted_for_the_authenticated_participant(monkeypatch):
    cipher = _Cipher()
    service = _service(cipher)
    action_row = _action_message()
    calls: list[tuple[str, dict]] = []
    monkeypatch.setattr(service, "_message_action_row", lambda *_args: action_row)
    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "conn-1")

    def execute_one(sql, params=None):
        calls.append((sql, params or {}))
        if "UPDATE messages" in sql:
            return {"id": _MESSAGE_ID}
        if "INSERT INTO direct_message_reactions" in sql:
            return {"message_id": _MESSAGE_ID}
        return None

    monkeypatch.setattr(service, "_execute_one", execute_one)

    edited = service.edit_message("alice", _CONVERSATION_ID, _MESSAGE_ID, content="updated")
    reacted = service.react_to_message("alice", _CONVERSATION_ID, _MESSAGE_ID, emoji="👍")

    assert cipher.sealed == [
        (
            "updated",
            {
                "conversation_id": _CONVERSATION_ID,
                "message_id": _MESSAGE_ID,
                "sender_user_id": "alice",
            },
        )
    ]
    assert edited["message"]["content"] == "decrypted text"
    assert reacted["message"]["content"] == "decrypted text"
    edit_params = next(params for sql, params in calls if "UPDATE messages" in sql)
    reaction_params = next(
        params for sql, params in calls if "INSERT INTO direct_message_reactions" in sql
    )
    assert edit_params["content_ciphertext"] == "opaque-ciphertext"
    assert "content" not in edit_params
    assert reaction_params == {
        "message_id": _MESSAGE_ID,
        "viewer_user_id": "alice",
        "emoji": "👍",
    }


def test_edit_preserves_encrypted_attachment_metadata(monkeypatch):
    cipher = _Cipher()
    attachment = {"name": "photo.png", "mimeType": "image/png", "kind": "photo", "size": 42}
    monkeypatch.setattr(
        cipher, "open", lambda _row: _stored_message_content("old caption", attachment)
    )
    service = _service(cipher)
    monkeypatch.setattr(service, "_message_action_row", lambda *_args: _action_message())
    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "conn-1")
    monkeypatch.setattr(service, "_execute_one", lambda *_args, **_kwargs: {"id": _MESSAGE_ID})

    service.edit_message("alice", _CONVERSATION_ID, _MESSAGE_ID, content="new caption")

    assert _opened_message_content(cipher.sealed[0][0]) == ("new caption", attachment)


def test_edit_preserves_voice_duration_metadata(monkeypatch):
    cipher = _Cipher()
    raw = _voice_wav(1000)
    normalized = normalize_direct_attachment(
        {
            "name": "Voice message.wav",
            "mimeType": "audio/wav",
            "data": base64.urlsafe_b64encode(raw).decode().rstrip("="),
        }
    )
    monkeypatch.setattr(
        cipher, "open", lambda _row: _stored_message_content("initial note", normalized)
    )
    service = _service(cipher)
    monkeypatch.setattr(service, "_message_action_row", lambda *_args: _action_message())
    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "conn-1")
    monkeypatch.setattr(service, "_execute_one", lambda *_args, **_kwargs: {"id": _MESSAGE_ID})

    service.edit_message("alice", _CONVERSATION_ID, _MESSAGE_ID, content="updated note")

    assert _opened_message_content(cipher.sealed[0][0]) == (
        "updated note",
        {
            "name": "Voice message.wav",
            "mimeType": "audio/wav",
            "kind": "document",
            "size": normalized["size"],
            "durationMs": 1000,
        },
    )

    doc_cipher = _Cipher()
    pdf_attachment = {
        "name": "doc.pdf",
        "mimeType": "application/pdf",
        "kind": "document",
        "size": 99,
    }
    monkeypatch.setattr(
        doc_cipher, "open", lambda _row: _stored_message_content("old pdf note", pdf_attachment)
    )
    doc_service = _service(doc_cipher)
    monkeypatch.setattr(doc_service, "_message_action_row", lambda *_args: _action_message())
    monkeypatch.setattr(doc_service, "_require_active_connection", lambda *_args: "conn-1")
    monkeypatch.setattr(doc_service, "_execute_one", lambda *_args, **_kwargs: {"id": _MESSAGE_ID})

    with pytest.raises(DirectMessagesError) as caught:
        doc_service.edit_message("alice", _CONVERSATION_ID, _MESSAGE_ID, content="new pdf note")
    assert caught.value.code == "DIRECT_MESSAGE_EDIT_UNSUPPORTED"
    assert caught.value.status_code == 409
    assert doc_cipher.sealed == []


@pytest.mark.parametrize("emoji", ["❤️", "👍🏽", "👩🏽‍💻", "🇮🇳", "1️⃣", "👨‍👩‍👧‍👦"])
def test_reaction_adds_a_distinct_emoji_without_replacing_existing_reactions(monkeypatch, emoji):
    service = _service()
    action_row = _action_message()
    calls: list[tuple[str, dict]] = []
    monkeypatch.setattr(service, "_message_action_row", lambda *_args: action_row)
    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "conn-1")

    def execute_one(sql, params=None):
        calls.append((sql, params or {}))
        return None

    monkeypatch.setattr(service, "_execute_one", execute_one)

    service.react_to_message("alice", _CONVERSATION_ID, _MESSAGE_ID, emoji=emoji)

    reaction_sql, reaction_params = next(
        (sql, params) for sql, params in calls if "INSERT INTO direct_message_reactions" in sql
    )
    assert "ON CONFLICT (message_id, user_id, emoji)" in reaction_sql
    assert reaction_params["emoji"] == emoji


@pytest.mark.parametrize("emoji", ["hello", "👍👍", "🏽", "", "🇮", "👩\u200dhello", "x" * 100])
def test_reaction_rejects_non_catalogue_values_before_storage(monkeypatch, emoji):
    service = _service()

    def unexpected_storage(*_args, **_kwargs):
        pytest.fail("Invalid reaction reached storage")

    monkeypatch.setattr(service, "_message_action_row", unexpected_storage)
    with pytest.raises(DirectMessagesError) as error:
        service.react_to_message("alice", _CONVERSATION_ID, _MESSAGE_ID, emoji=emoji)
    assert error.value.status_code == 422
    assert error.value.code == "DIRECT_MESSAGE_REACTION_INVALID"


@pytest.mark.parametrize("viewer", ["alice", "bob"])
def test_delete_for_me_uses_the_viewers_participant_visibility_field(monkeypatch, viewer):
    from contextlib import contextmanager

    monkeypatch.setenv(
        "DIRECT_MESSAGE_ROUTE_KEY_V1", base64.urlsafe_b64encode(b"\x11" * 32).decode()
    )
    service = _service()
    calls: list[tuple[str, dict]] = []
    events = []
    order = []

    @contextmanager
    def transaction():
        yield
        order.append("committed")

    def notify(owner, event):
        order.append("notified")
        events.append((owner, event))

    monkeypatch.setattr(service, "_transaction", transaction)
    monkeypatch.setattr(service, "_event_notifier", notify)
    monkeypatch.setattr(
        service,
        "_message_action_row",
        lambda *_args, **_kwargs: _action_message(sender_user_id="alice"),
    )
    monkeypatch.setattr(
        service,
        "_execute_one",
        lambda sql, params=None: calls.append((sql, params or {})) or {"id": _MESSAGE_ID},
    )

    result = service.delete_message(viewer, _CONVERSATION_ID, _MESSAGE_ID, scope="me")

    assert result == {"scope": "me", "message": None}
    field = "sender" if viewer == "alice" else "recipient"
    assert f"SET deleted_for_{field}_at = NOW()" in calls[0][0]
    assert order == ["committed", "notified"]
    assert [owner for owner, _event in events] == [viewer]
    event = events[0][1]
    assert event["type"] == "direct_message"
    assert event["conversation_id"] == _CONVERSATION_ID
    assert event["direct_message_id"] == _MESSAGE_ID


@pytest.mark.parametrize("failure", ["write", "notification"])
def test_private_delete_only_notifies_after_success_and_tolerates_notification_failure(
    monkeypatch, failure
):
    monkeypatch.setenv(
        "DIRECT_MESSAGE_ROUTE_KEY_V1", base64.urlsafe_b64encode(b"\x11" * 32).decode()
    )
    service = _service()
    events = []
    monkeypatch.setattr(service, "_message_action_row", lambda *_a, **_k: _action_message())

    def write(*_args, **_kwargs):
        if failure == "write":
            raise RuntimeError("Fixture write refused")
        return {"id": _MESSAGE_ID}

    def notify(owner, _event):
        events.append(owner)
        raise RuntimeError("Fixture notification unavailable")

    monkeypatch.setattr(service, "_execute_one", write)
    monkeypatch.setattr(service, "_event_notifier", notify)
    if failure == "write":
        with pytest.raises(DirectMessagesError):
            service.delete_message("alice", _CONVERSATION_ID, _MESSAGE_ID, scope="me")
        assert events == []
    else:
        assert service.delete_message("alice", _CONVERSATION_ID, _MESSAGE_ID, scope="me") == {
            "scope": "me",
            "message": None,
        }
        assert events == ["alice"]


def test_block_requires_an_existing_relationship_and_persists_a_directed_row(monkeypatch):
    service = _service()
    monkeypatch.setattr(service, "_message_relationship_exists", lambda *_args: True)
    calls = []

    def execute_one(sql, params=None):
        calls.append((sql, params or {}))
        if "SELECT id, created_at\n                    FROM direct_message_blocks" in sql:
            return {
                "id": "44444444-4444-4444-8444-444444444444",
                "created_at": "2026-01-01T00:00:00Z",
            }
        return None

    monkeypatch.setattr(service, "_execute_one", execute_one)
    result = service.block_user("alice", blocked_user_id="bob")

    assert result["blocked"] is True
    assert any("INSERT INTO direct_message_blocks" in sql for sql, _ in calls)


@pytest.mark.parametrize("action", ["edit", "react", "remove_reaction"])
@pytest.mark.parametrize(
    ("blocked_row", "active_row", "expected_code"),
    [
        ({"blocked": 1}, None, "DIRECT_MESSAGE_BLOCKED"),
        (None, None, "DIRECT_MESSAGE_CONNECTION_REQUIRED"),
    ],
)
def test_edit_and_reactions_reject_blocked_or_disconnected_pair_before_write(
    monkeypatch, action, blocked_row, active_row, expected_code
):
    service = _service()
    action_row = _action_message()
    calls: list[str] = []
    monkeypatch.setattr(service, "_message_action_row", lambda *_args: action_row)

    def execute_one(sql, _params=None):
        calls.append(sql)
        if "FROM direct_message_blocks" in sql:
            return blocked_row
        if "FROM connections" in sql:
            return active_row
        pytest.fail(f"mutation SQL reached despite {expected_code}: {sql}")

    monkeypatch.setattr(service, "_execute_one", execute_one)

    with pytest.raises(DirectMessagesError) as error:
        if action == "edit":
            service.edit_message("alice", _CONVERSATION_ID, _MESSAGE_ID, content="updated")
        elif action == "react":
            service.react_to_message("alice", _CONVERSATION_ID, _MESSAGE_ID, emoji="❤️")
        else:
            service.remove_reaction("alice", _CONVERSATION_ID, _MESSAGE_ID, emoji="❤️")

    assert error.value.status_code == 403
    assert error.value.code == expected_code
    assert not any(
        token in sql
        for sql in calls
        for token in (
            "UPDATE messages",
            "INSERT INTO direct_message_reactions",
            "DELETE FROM direct_message_reactions",
        )
    )


@pytest.mark.parametrize("action", ["edit", "react", "remove_reaction"])
def test_edit_and_reactions_lock_connection_graph_before_message_row(monkeypatch, action):
    from contextlib import contextmanager

    import hushh_mcp.services.direct_messages_service as dm_module

    service = _service()
    sentinel_conn = object()
    order: list[object] = []

    @contextmanager
    def tx():
        yield sentinel_conn

    def fake_lock(conn, *, user_ids):
        assert conn is sentinel_conn
        order.append(("lock_connection_graph_users", sorted(user_ids)))

    def fake_action_row(*_args):
        order.append("_message_action_row")
        return _action_message()

    def fake_require_active(viewer, peer):
        order.append(("_require_active_connection", viewer, peer))
        return "conn-1"

    def fake_execute_one(sql, _params=None):
        if "FROM conversations" in sql and "FOR" not in sql:
            order.append("pair_lookup")
            return {"participant_a_user_id": "alice", "participant_b_user_id": "bob"}
        if any(
            token in sql
            for token in (
                "UPDATE messages",
                "INSERT INTO direct_message_reactions",
                "DELETE FROM direct_message_reactions",
            )
        ):
            order.append("mutation")
            return {"id": _MESSAGE_ID, "message_id": _MESSAGE_ID}
        return None

    monkeypatch.setattr(dm_module, "lock_connection_graph_users", fake_lock)
    monkeypatch.setattr(service, "_transaction", tx)
    monkeypatch.setattr(service, "_message_action_row", fake_action_row)
    monkeypatch.setattr(service, "_require_active_connection", fake_require_active)
    monkeypatch.setattr(service, "_execute_one", fake_execute_one)

    if action == "edit":
        service.edit_message("alice", _CONVERSATION_ID, _MESSAGE_ID, content="updated")
    elif action == "react":
        service.react_to_message("alice", _CONVERSATION_ID, _MESSAGE_ID, emoji="👍")
    else:
        service.remove_reaction("alice", _CONVERSATION_ID, _MESSAGE_ID, emoji="👍")

    assert order[:5] == [
        "pair_lookup",
        ("lock_connection_graph_users", ["alice", "bob"]),
        "_message_action_row",
        ("_require_active_connection", "alice", "bob"),
        "mutation",
    ]


def test_list_messages_validates_before_as_message_id(monkeypatch):
    service = _service()
    monkeypatch.setattr(
        service,
        "_conversation_for_participant",
        lambda *_a: pytest.fail("Invalid before cursor read DB"),
    )
    with pytest.raises(DirectMessagesError) as caught:
        service.list_messages("alice", _CONVERSATION_ID, before="not-a-uuid")
    assert caught.value.code == "DIRECT_MESSAGE_NOT_FOUND"
    assert caught.value.status_code == 404


def test_delete_message_syncs_unread_badges_and_emits_utc_action_event(monkeypatch):
    from contextlib import contextmanager

    import hushh_mcp.services.chat_notification_state as notif_state
    import hushh_mcp.services.direct_message_route_cipher as route_cipher

    events: list[tuple[str, dict]] = []
    badge_syncs: list[tuple[str, str, str]] = []
    service = _service()
    service._event_notifier = lambda uid, payload: events.append((uid, payload))
    monkeypatch.setattr(route_cipher.DirectMessageRouteCipher, "seal", lambda *_a: "sealed-tok")

    @contextmanager
    def tx():
        yield SimpleNamespace()

    monkeypatch.setattr(service, "_transaction", tx)
    monkeypatch.setattr(service, "_message_action_row", lambda *_a, **_kw: _action_message())
    monkeypatch.setattr(service, "_execute_one", lambda *_a, **_kw: {"id": _MESSAGE_ID})
    monkeypatch.setattr(
        notif_state,
        "sync_chat_read",
        lambda uid, *, conversation="", message_id="", **_kw: (
            badge_syncs.append((uid, conversation, message_id)) or {}
        ),
    )

    result = service.delete_message("alice", _CONVERSATION_ID, _MESSAGE_ID, scope="everyone")
    assert result["scope"] == "everyone"
    assert sorted(badge_syncs) == [
        ("alice", _CONVERSATION_ID, _MESSAGE_ID),
        ("bob", _CONVERSATION_ID, _MESSAGE_ID),
    ]
    assert events and all(payload["at"].endswith("+00:00") for _uid, payload in events)


@pytest.mark.parametrize(
    "prefix",
    [
        "[answer-request:",
        "[info-request:",
        "[wallet-request:",
        "[location-share:",
        "[wallet-access:",
        "[advisor-review:",
        "[finance-share:",
        "[wallet-card:",
        "hushh-wallet-card:v1:",
        "hushh-advisor-review:v1:",
        "hushh-finance:v1:",
        "hushh-login-share:v1:",
    ],
)
@pytest.mark.parametrize("replace_reference", [False, True])
def test_edit_cannot_change_shared_requests_or_convert_text_into_a_shared_request(
    monkeypatch, prefix, replace_reference
):
    cipher = _Cipher()
    reference = prefix + _MESSAGE_ID + "]"
    original, replacement = (
        (reference, "replacement") if replace_reference else ("ordinary message", reference)
    )
    monkeypatch.setattr(cipher, "open", lambda _row: original)
    service = _service(cipher)
    monkeypatch.setattr(service, "_message_action_row", lambda *_args: _action_message())
    monkeypatch.setattr(service, "_require_active_connection", lambda *_args: "conn-1")
    monkeypatch.setattr(
        service,
        "_execute_one",
        lambda *_args, **_kwargs: pytest.fail("Read-only message reached a write"),
    )
    with pytest.raises(DirectMessagesError) as caught:
        service.edit_message("alice", _CONVERSATION_ID, _MESSAGE_ID, content=replacement)
    assert caught.value.code == "DIRECT_MESSAGE_EDIT_UNSUPPORTED"
    assert cipher.sealed == []
