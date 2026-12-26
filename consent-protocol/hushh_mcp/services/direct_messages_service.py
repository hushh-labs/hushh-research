"""Connection-gated, encrypted one-to-one direct messages.

This is deliberately separate from Circle membership.  The only authority to
start or append to a conversation is the current canonical ``connections``
edge with ``status = 'active'``.  Read access is participant-scoped and does
not require that edge to remain active, so ending a connection leaves the
existing history available as read-only.

Message bodies are server-managed AES-256-GCM envelopes.  ``DIRECT_MESSAGE_
ENCRYPTION_KEY_V1`` is a deployment secret, not a browser or vault key; a
missing/invalid key fails closed rather than persisting plaintext.  A future
two-party E2EE envelope can replace this cipher without changing the table or
route contract.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import io
import json
import logging
import os
import re
import secrets
import uuid
import wave
import zipfile
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any, Callable, Iterator

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.runtime_settings import get_core_security_settings
from hushh_mcp.services.answer_request_presentation import answer_request_presentation
from hushh_mcp.services.connection_graph_service import lock_connection_graph_users
from hushh_mcp.services.message_reactions import REACTION_EMOJIS
from hushh_mcp.services.message_safety import MessageSafetyAction, report_message
from hushh_mcp.services.pkm_answer_receiving_queries import PARTICIPANT_PRESENTATIONS

logger = logging.getLogger(__name__)

MAX_DIRECT_MESSAGE_LENGTH = 4_000
FORWARDED_MESSAGE_PREFIX = "hushh-forwarded:v1\n"
MAX_DIRECT_ATTACHMENT_BYTES = 5 * 1024 * 1024
MAX_DIRECT_ATTACHMENT_BASE64_LENGTH = 6_990_508
ATTACHMENT_CONTENT_PREFIX = "\x1eattachment-v1:"
ESCAPED_TEXT_PREFIX = "\x1eescaped-text-v1:"
DEFAULT_MESSAGE_PAGE_SIZE = 50
MAX_MESSAGE_PAGE_SIZE = 100
DIRECT_MESSAGE_ALGORITHM = "aes-256-gcm-aad-v1"
DIRECT_MESSAGE_KEY_ENV = "DIRECT_MESSAGE_ENCRYPTION_KEY_V1"
MAX_INBOX_CURSOR_LENGTH = 512
_ANSWER_REQUEST_REF_RE = re.compile(
    r"^\[answer-request:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]$",
    re.IGNORECASE,
)


def _inbox_cursor_mac(viewer: str, encoded: str) -> str:
    message = json.dumps(["direct-message-inbox-v1", viewer, encoded], separators=(",", ":"))
    digest = hmac.new(
        get_core_security_settings().app_signing_key.encode(), message.encode(), hashlib.sha256
    ).digest()
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


def _encode_inbox_cursor(viewer: str, row: dict[str, Any], *, inbox_filter: str = "all") -> str:
    stamp = row.get("last_message_at") or row["created_at"]
    payload = {"v": 1, "t": stamp.astimezone(UTC).isoformat(), "i": str(row["id"])}
    if inbox_filter != "all":
        payload.update(v=2, f=inbox_filter)
    encoded = (
        base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode())
        .decode()
        .rstrip("=")
    )
    return encoded + "." + _inbox_cursor_mac(viewer, encoded)


def _decode_inbox_cursor(
    viewer: str, cursor: str, *, inbox_filter: str = "all"
) -> tuple[datetime, str]:
    try:
        if not isinstance(cursor, str) or not 1 <= len(cursor) <= MAX_INBOX_CURSOR_LENGTH:
            raise ValueError("cursor length")
        encoded, separator, signature = cursor.rpartition(".")
        if (
            not separator
            or not encoded
            or not hmac.compare_digest(
                signature.encode(), _inbox_cursor_mac(viewer, encoded).encode()
            )
        ):
            raise ValueError("cursor signature")
        payload = json.loads(
            base64.b64decode(
                encoded.encode("ascii") + b"=" * (-len(encoded) % 4),
                altchars=b"-_",
                validate=True,
            )
        )
        filtered = inbox_filter != "all"
        if not isinstance(payload, dict) or set(payload) != (
            {"v", "t", "i", "f"} if filtered else {"v", "t", "i"}
        ):
            raise ValueError("cursor shape")
        if type(payload["v"]) is not int or payload["v"] != (2 if filtered else 1):
            raise ValueError("cursor version")
        if filtered and payload["f"] != inbox_filter:
            raise ValueError("cursor filter")
        if not isinstance(payload["t"], str) or len(payload["t"]) > 40:
            raise ValueError("cursor time")
        stamp = datetime.fromisoformat(payload["t"])
        item_id = str(uuid.UUID(payload["i"]))
        if stamp.tzinfo is None or item_id != payload["i"]:
            raise ValueError("cursor position")
        return stamp.astimezone(UTC), item_id
    except (ValueError, TypeError, AttributeError, UnicodeError, binascii.Error, OverflowError):
        raise DirectMessagesError(
            "DIRECT_MESSAGE_CURSOR_INVALID",
            "This chat list could not be continued. Refresh and try again.",
            status_code=400,
        ) from None


class DirectMessagesError(RuntimeError):
    """A stable, client-safe direct-message failure."""

    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


class DirectMessageCipher:
    """AES-256-GCM encryption under the direct-message deployment key.

    The authenticated data binds a ciphertext to its message, conversation,
    and original sender.  Moving a stored ciphertext to another row therefore
    fails authentication instead of producing a valid-looking message.
    """

    @staticmethod
    def _key() -> bytes:
        raw = str(os.getenv(DIRECT_MESSAGE_KEY_ENV) or "").strip()
        if not raw:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_STORAGE_UNAVAILABLE",
                "Messaging is temporarily unavailable. Please try again.",
                status_code=503,
            )
        try:
            decoded = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
        except Exception as exc:  # noqa: BLE001 - never reveal key parsing detail
            raise DirectMessagesError(
                "DIRECT_MESSAGE_STORAGE_UNAVAILABLE",
                "Messaging is temporarily unavailable. Please try again.",
                status_code=503,
            ) from exc
        # The envelope labels itself AES-256, so do not silently accept an AES-
        # 128/192 deployment key.  Key rotation is represented by a new cipher
        # version and remains an explicit migration rather than a surprise.
        if len(decoded) != 32:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_STORAGE_UNAVAILABLE",
                "Messaging is temporarily unavailable. Please try again.",
                status_code=503,
            )
        return decoded

    @staticmethod
    def _aad(*, conversation_id: str, message_id: str, sender_user_id: str) -> bytes:
        return json.dumps(
            ["direct-message-v1", conversation_id, message_id, sender_user_id],
            separators=(",", ":"),
        ).encode("utf-8")

    def seal(
        self,
        content: str,
        *,
        conversation_id: str,
        message_id: str,
        sender_user_id: str,
    ) -> dict[str, str]:
        nonce = secrets.token_bytes(12)
        ciphertext = AESGCM(self._key()).encrypt(
            nonce,
            content.encode("utf-8"),
            self._aad(
                conversation_id=conversation_id,
                message_id=message_id,
                sender_user_id=sender_user_id,
            ),
        )
        return {
            "content_ciphertext": base64.urlsafe_b64encode(ciphertext).decode("ascii"),
            "content_iv": base64.urlsafe_b64encode(nonce).decode("ascii"),
            "content_algorithm": DIRECT_MESSAGE_ALGORITHM,
        }

    def open(self, row: dict[str, Any]) -> str:
        try:
            if str(row.get("content_algorithm") or "") != DIRECT_MESSAGE_ALGORITHM:
                raise ValueError("unknown direct-message envelope")
            ciphertext = base64.urlsafe_b64decode(
                str(row["content_ciphertext"]) + "=" * (-len(str(row["content_ciphertext"])) % 4)
            )
            nonce = base64.urlsafe_b64decode(
                str(row["content_iv"]) + "=" * (-len(str(row["content_iv"])) % 4)
            )
            plaintext = AESGCM(self._key()).decrypt(
                nonce,
                ciphertext,
                self._aad(
                    conversation_id=str(row["conversation_id"]),
                    message_id=str(row["id"]),
                    sender_user_id=str(row["sender_user_id"]),
                ),
            )
            return plaintext.decode("utf-8")
        except DirectMessagesError:
            raise
        except (InvalidTag, KeyError, UnicodeDecodeError, ValueError, TypeError) as exc:
            # Do not turn a damaged envelope into an empty message.  That would
            # hide tampering/corruption and make the recipient believe the
            # sender wrote nothing.
            raise DirectMessagesError(
                "DIRECT_MESSAGE_CONTENT_UNAVAILABLE",
                "A message could not be opened. Please try again later.",
                status_code=503,
            ) from exc

    @staticmethod
    def _attachment_aad(*, conversation_id: str, message_id: str, sender_user_id: str) -> bytes:
        return json.dumps(
            ["direct-message-attachment-v1", conversation_id, message_id, sender_user_id],
            separators=(",", ":"),
        ).encode("utf-8")

    def seal_attachment(
        self, content: bytes, *, conversation_id: str, message_id: str, sender_user_id: str
    ) -> dict[str, Any]:
        key = self._key()
        nonce = secrets.token_bytes(12)
        return {
            "ciphertext": AESGCM(key).encrypt(
                nonce,
                content,
                self._attachment_aad(
                    conversation_id=conversation_id,
                    message_id=message_id,
                    sender_user_id=sender_user_id,
                ),
            ),
            "iv": nonce,
            "content_digest": self.digest_attachment(content),
            "size_bytes": len(content),
        }

    def digest_attachment(self, content: bytes) -> bytes:
        return hmac.new(self._key(), content, hashlib.sha256).digest()

    def open_attachment(self, row: dict[str, Any]) -> bytes:
        try:
            return AESGCM(self._key()).decrypt(
                bytes(row["iv"]),
                bytes(row["ciphertext"]),
                self._attachment_aad(
                    conversation_id=str(row["conversation_id"]),
                    message_id=str(row["message_id"]),
                    sender_user_id=str(row["sender_user_id"]),
                ),
            )
        except DirectMessagesError:
            raise
        except (InvalidTag, KeyError, ValueError, TypeError) as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_ATTACHMENT_UNAVAILABLE",
                "This attachment could not be opened. Please try again later.",
                status_code=503,
            ) from exc


def _direct_voice_duration_ms(data: bytes) -> int:
    """Validate the existing cross-device recorder's PCM container before encryption."""
    if (
        len(data) < 46
        or data[:4] != b"RIFF"
        or data[8:12] != b"WAVE"
        or int.from_bytes(data[4:8], "little") + 8 != len(data)
    ):
        raise ValueError("invalid WAV length")
    offset, format_seen, data_seen = 12, False, False
    while offset + 8 <= len(data):
        tag = data[offset : offset + 4]
        size = int.from_bytes(data[offset + 4 : offset + 8], "little")
        start, end = offset + 8, offset + 8 + size
        if end > len(data):
            raise ValueError("truncated WAV chunk")
        if tag == b"fmt ":
            if format_seen or size < 16:
                raise ValueError("invalid WAV format")
            fmt = data[start:end]
            if (
                int.from_bytes(fmt[0:2], "little"),
                int.from_bytes(fmt[2:4], "little"),
                int.from_bytes(fmt[4:8], "little"),
                int.from_bytes(fmt[8:12], "little"),
                int.from_bytes(fmt[12:14], "little"),
                int.from_bytes(fmt[14:16], "little"),
            ) != (1, 1, 16000, 32000, 2, 16):
                raise ValueError("unsupported recording format")
            format_seen = True
        if tag == b"data":
            if not format_seen or data_seen or size < 2 or size % 2:
                raise ValueError("invalid WAV samples")
            data_seen = True
        offset = end + size % 2
    if offset != len(data) or not format_seen or not data_seen:
        raise ValueError("invalid WAV chunks")
    with wave.open(io.BytesIO(data), "rb") as recording:
        frames = recording.getnframes()
        if not 0 < frames <= 16000 * 60 or len(recording.readframes(frames)) != frames * 2:
            raise ValueError("invalid recording duration")
        return max(1, (frames + 8) // 16)


def normalize_direct_attachment(value: dict[str, Any] | None) -> dict[str, Any] | None:
    """Validate type and file signature before opening a DB transaction."""

    if value is None:
        return None
    if not isinstance(value, dict):
        raise DirectMessagesError(
            "DIRECT_MESSAGE_ATTACHMENT_INVALID", "Choose a valid file.", status_code=422
        )
    name = str(value.get("name") or "").strip()
    mime_type = str(value.get("mimeType") or "").strip().lower()
    encoded = value.get("data")
    if not name or len(name) > 160 or any(char in name for char in ("/", "\\", "\x00", "\r", "\n")):
        raise DirectMessagesError(
            "DIRECT_MESSAGE_ATTACHMENT_INVALID", "Choose a valid file name.", status_code=422
        )
    if (
        not isinstance(encoded, str)
        or not encoded
        or len(encoded) > MAX_DIRECT_ATTACHMENT_BASE64_LENGTH
    ):
        raise DirectMessagesError(
            "DIRECT_MESSAGE_ATTACHMENT_TOO_LARGE", "Choose a file up to 5 MB.", status_code=413
        )
    try:
        data = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        if base64.urlsafe_b64encode(data).decode("ascii").rstrip("=") != encoded:
            raise ValueError("noncanonical base64url")
    except (ValueError, UnicodeEncodeError, binascii.Error) as exc:
        raise DirectMessagesError(
            "DIRECT_MESSAGE_ATTACHMENT_INVALID", "Choose a valid file.", status_code=422
        ) from exc
    if not data or len(data) > MAX_DIRECT_ATTACHMENT_BYTES:
        raise DirectMessagesError(
            "DIRECT_MESSAGE_ATTACHMENT_TOO_LARGE", "Choose a file up to 5 MB.", status_code=413
        )
    kind: str
    duration_ms: int | None = None
    if mime_type == "image/png" and data.startswith(b"\x89PNG\r\n\x1a\n"):
        kind = "photo"
    elif mime_type == "image/jpeg" and data.startswith(b"\xff\xd8\xff"):
        kind = "photo"
    elif mime_type == "image/webp" and data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        kind = "photo"
    elif mime_type == "video/mp4" and data[4:8] == b"ftyp":
        kind = "video"
    elif mime_type == "video/webm" and data.startswith(b"\x1a\x45\xdf\xa3"):
        kind = "video"
    elif mime_type == "audio/wav":
        try:
            duration_ms = _direct_voice_duration_ms(data)
            kind = "audio"
        except (ValueError, wave.Error, EOFError) as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_ATTACHMENT_INVALID",
                "Choose a valid voice recording up to one minute.",
                status_code=422,
            ) from exc
    elif mime_type == "application/pdf" and data.startswith(b"%PDF-"):
        kind = "document"
    elif mime_type == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                if not {"[Content_Types].xml", "word/document.xml"}.issubset(archive.namelist()):
                    raise ValueError("not a DOCX")
        except (ValueError, zipfile.BadZipFile) as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_ATTACHMENT_INVALID", "Choose a valid DOCX file.", status_code=422
            ) from exc
        kind = "document"
    elif mime_type == "text/plain" and b"\x00" not in data:
        try:
            data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_ATTACHMENT_INVALID", "Choose a UTF-8 text file.", status_code=422
            ) from exc
        kind = "document"
    else:
        raise DirectMessagesError(
            "DIRECT_MESSAGE_ATTACHMENT_INVALID",
            "Choose a JPEG, PNG, WebP, MP4, WebM, PDF, DOCX, or text file.",
            status_code=422,
        )
    return {
        "name": name,
        "mimeType": mime_type,
        "kind": kind,
        "size": len(data),
        "bytes": data,
        **({"durationMs": duration_ms} if duration_ms is not None else {}),
    }


def message_body_too_long(content: str) -> bool:
    """Only the body counts toward the limit, excluding one v1 forwarding marker."""
    return len(content.removeprefix(FORWARDED_MESSAGE_PREFIX)) > MAX_DIRECT_MESSAGE_LENGTH


def _stored_message_content(content: str, attachment: dict[str, Any] | None) -> str:
    if attachment is None:
        return (
            ESCAPED_TEXT_PREFIX + content
            if content.startswith((ATTACHMENT_CONTENT_PREFIX, ESCAPED_TEXT_PREFIX))
            else content
        )
    duration_ms = attachment.get("durationMs")
    preserve_voice_duration = type(duration_ms) is int and (
        attachment["kind"] == "audio"
        or (attachment.get("mimeType") == "audio/wav" and 0 < duration_ms <= 60_000)
    )
    return ATTACHMENT_CONTENT_PREFIX + json.dumps(
        {
            "text": content,
            "attachment": {
                "name": attachment["name"],
                "mimeType": attachment["mimeType"],
                # Keep the v1 file envelope readable by old servers/apps during
                # rollout. New clients recognize voice from WAV + duration.
                "kind": "document" if attachment["kind"] == "audio" else attachment["kind"],
                "size": attachment["size"],
                **({"durationMs": duration_ms} if preserve_voice_duration else {}),
            },
        },
        separators=(",", ":"),
        ensure_ascii=False,
    )


def _opened_message_content(stored: str) -> tuple[str, dict[str, Any] | None]:
    if stored.startswith(ESCAPED_TEXT_PREFIX):
        return stored[len(ESCAPED_TEXT_PREFIX) :], None
    if not stored.startswith(ATTACHMENT_CONTENT_PREFIX):
        return stored, None
    try:
        payload = json.loads(stored[len(ATTACHMENT_CONTENT_PREFIX) :])
        attachment = payload["attachment"]
        if not isinstance(payload["text"], str) or not isinstance(attachment, dict):
            raise ValueError("invalid message attachment metadata")
        if attachment.get("kind") not in {"photo", "video", "document", "audio"}:
            raise ValueError("invalid message attachment kind")
        return payload["text"], attachment
    except (ValueError, KeyError, TypeError) as exc:
        raise DirectMessagesError(
            "DIRECT_MESSAGE_CONTENT_UNAVAILABLE",
            "A message could not be opened. Please try again later.",
            status_code=503,
        ) from exc


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _row_mapping(row: Any) -> dict[str, Any]:
    return dict(getattr(row, "_mapping", row))


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "t", "yes", "y"}


def _default_event_notifier(user_id: str, payload: dict[str, str]) -> None:
    """Wake authenticated message streams; delivery is intentionally best effort."""

    try:
        from api.consent_listener import (
            publish_user_state_event_threadsafe,
            push_to_consent_queue_threadsafe,
        )

        if not publish_user_state_event_threadsafe(user_id, payload):
            push_to_consent_queue_threadsafe(user_id, payload)
    except Exception as exc:  # noqa: BLE001 - message persistence is authoritative
        logger.warning("direct_messages.realtime_notify_failed error=%s", type(exc).__name__)


def _default_push_notifier(
    recipient_user_id: str,
    *,
    conversation_id: str,
    message_id: str,
) -> None:
    """Compatibility hook. Migration 289 queues delivery in the INSERT transaction.

    Network delivery belongs to the durable worker; sending here as well would
    duplicate alerts and lose retries on process failure after commit.
    """


def _default_feed_notifier(
    recipient_user_id: str,
    *,
    actor_label: str,
    conversation_id: str,
    message_id: str,
) -> None:
    """Compatibility hook. Migration 268 projects Feed in the INSERT transaction.

    Repeating that write after commit adds a second DB round trip to every send
    and can delay acceptance of an already durable message. The trigger owns
    recipient fencing, deduplication and the Feed doorbell.
    """


class DirectMessagesService:
    """Persistence and authorization boundary for one-to-one messaging."""

    def __init__(
        self,
        db: Any | None = None,
        *,
        cipher: DirectMessageCipher | None = None,
        event_notifier: Callable[[str, dict[str, str]], None] | None = None,
        push_notifier: Callable[..., None] | None = None,
        feed_notifier: Callable[..., None] | None = None,
        connection: Any | None = None,
        defer_notifications: bool = False,
    ) -> None:
        self._db = db
        self._cipher = cipher or DirectMessageCipher()
        self._event_notifier = event_notifier or _default_event_notifier
        self._push_notifier = push_notifier or _default_push_notifier
        self._feed_notifier = feed_notifier or _default_feed_notifier
        if connection is not None and not defer_notifications:
            raise ValueError("outer_message_transaction_requires_deferred_notifications")
        self._transaction_connection: Any | None = connection
        self._defer_notifications = defer_notifications

    @property
    def db(self) -> Any:
        if self._db is None:
            self._db = get_db()
        return self._db

    def _execute_one(self, sql: str, params: dict[str, Any] | None = None) -> dict[str, Any] | None:
        connection = self._transaction_connection
        if connection is not None:
            result = connection.execute(text(sql), params or {})
            if not getattr(result, "returns_rows", True):
                return None
            mappings = getattr(result, "mappings", None)
            if callable(mappings):
                row = mappings().first()
                return _row_mapping(row) if row is not None else None
            rows = result.fetchall()
            return _row_mapping(rows[0]) if rows else None
        result = self.db.execute_raw(sql, params or {})
        rows = getattr(result, "data", None) or []
        return dict(rows[0]) if rows else None

    def _execute_many(self, sql: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        connection = self._transaction_connection
        if connection is not None:
            result = connection.execute(text(sql), params or {})
            if not getattr(result, "returns_rows", True):
                return []
            mappings = getattr(result, "mappings", None)
            if callable(mappings):
                return [_row_mapping(row) for row in mappings().all()]
            return [_row_mapping(row) for row in result.fetchall()]
        result = self.db.execute_raw(sql, params or {})
        return [dict(row) for row in (getattr(result, "data", None) or [])]

    @contextmanager
    def _transaction(self) -> Iterator[Any | None]:
        if self._transaction_connection is not None:
            yield self._transaction_connection
            return
        engine = getattr(self.db, "engine", None)
        if engine is None:
            # Lightweight unit doubles do not have a transaction-capable
            # engine.  Production Cloud SQL clients do, and all state changes
            # below run on that one connection.
            yield None
            return
        with engine.begin() as connection:
            self._transaction_connection = connection
            try:
                yield connection
            finally:
                self._transaction_connection = None

    @staticmethod
    def _normalize_user_id(value: object, *, field: str) -> str:
        normalized = str(value or "").strip()
        if not normalized:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_RECIPIENT_REQUIRED",
                f"{field} is required.",
                status_code=422,
            )
        if len(normalized) > 256:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_RECIPIENT_INVALID",
                "The message recipient is invalid.",
                status_code=422,
            )
        return normalized

    @staticmethod
    def _normalize_conversation_id(value: object) -> str:
        try:
            return str(uuid.UUID(str(value or "").strip()))
        except (TypeError, ValueError, AttributeError) as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_CONVERSATION_NOT_FOUND",
                "Conversation was not found.",
                status_code=404,
            ) from exc

    @staticmethod
    def _normalize_message_id(value: object) -> str:
        try:
            return str(uuid.UUID(str(value or "").strip()))
        except (TypeError, ValueError, AttributeError) as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_NOT_FOUND",
                "Message was not found.",
                status_code=404,
            ) from exc

    @staticmethod
    def _normalize_person_ref(value: object) -> str:
        try:
            return str(uuid.UUID(str(value or "").strip()))
        except (TypeError, ValueError, AttributeError) as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_RECIPIENT_NOT_FOUND",
                "Person was not found.",
                status_code=404,
            ) from exc

    @staticmethod
    def _normalize_content(value: object, *, allow_empty: bool = False) -> str:
        raw = str(value or "")
        body = raw.removeprefix(FORWARDED_MESSAGE_PREFIX).strip()
        if not body and not allow_empty:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_EMPTY",
                "Message content cannot be empty.",
                status_code=422,
            )
        content = (
            FORWARDED_MESSAGE_PREFIX + body if raw.startswith(FORWARDED_MESSAGE_PREFIX) else body
        )
        if message_body_too_long(content):
            raise DirectMessagesError(
                "DIRECT_MESSAGE_TOO_LONG",
                f"Message content must be at most {MAX_DIRECT_MESSAGE_LENGTH} characters.",
                status_code=422,
            )
        return content

    def _resolve_recipient(
        self,
        *,
        recipient_user_id: str | None = None,
        recipient_person_ref: str | None = None,
    ) -> tuple[str, str | None]:
        raw_user_id = str(recipient_user_id or "").strip()
        raw_person_ref = str(recipient_person_ref or "").strip()
        if bool(raw_user_id) == bool(raw_person_ref):
            raise DirectMessagesError(
                "DIRECT_MESSAGE_RECIPIENT_REQUIRED",
                "Provide exactly one message recipient.",
                status_code=422,
            )
        if raw_user_id:
            return self._normalize_user_id(raw_user_id, field="recipientUserId"), None

        person_ref = self._normalize_person_ref(raw_person_ref)
        row = self._execute_one(
            """
            SELECT user_id, public_person_ref
            FROM actor_profiles
            WHERE public_person_ref = CAST(:person_ref AS UUID)
            LIMIT 1
            """,
            {"person_ref": person_ref},
        )
        if not row or not str(row.get("user_id") or "").strip():
            raise DirectMessagesError(
                "DIRECT_MESSAGE_RECIPIENT_NOT_FOUND",
                "Person was not found.",
                status_code=404,
            )
        return self._normalize_user_id(row["user_id"], field="recipientUserId"), person_ref

    @staticmethod
    def _reject_self(sender_user_id: str, recipient_user_id: str) -> None:
        if sender_user_id == recipient_user_id:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_NO_SELF",
                "You cannot message yourself.",
                status_code=422,
            )

    def _active_connection_id(self, sender_user_id: str, recipient_user_id: str) -> str | None:
        row = self._execute_one(
            """
            SELECT id
            FROM connections
            WHERE status = 'active'
              AND user_a_id = LEAST(:sender_user_id, :recipient_user_id)
              AND user_b_id = GREATEST(:sender_user_id, :recipient_user_id)
              AND NOT EXISTS (
                SELECT 1
                FROM direct_message_blocks block
                WHERE (block.blocker_user_id = :sender_user_id
                       AND block.blocked_user_id = :recipient_user_id)
                   OR (block.blocker_user_id = :recipient_user_id
                       AND block.blocked_user_id = :sender_user_id)
              )
            LIMIT 1
            """,
            {
                "sender_user_id": sender_user_id,
                "recipient_user_id": recipient_user_id,
            },
        )
        return str(row.get("id") or "") if row else None

    def _pair_is_blocked(self, sender_user_id: str, recipient_user_id: str) -> bool:
        row = self._execute_one(
            """
            SELECT 1 AS blocked
            FROM direct_message_blocks block
            WHERE (block.blocker_user_id = :sender_user_id
                   AND block.blocked_user_id = :recipient_user_id)
               OR (block.blocker_user_id = :recipient_user_id
                   AND block.blocked_user_id = :sender_user_id)
            LIMIT 1
            """,
            {
                "sender_user_id": sender_user_id,
                "recipient_user_id": recipient_user_id,
            },
        )
        return bool(row)

    def _require_active_connection(self, sender_user_id: str, recipient_user_id: str) -> str:
        if self._pair_is_blocked(sender_user_id, recipient_user_id):
            raise DirectMessagesError(
                "DIRECT_MESSAGE_BLOCKED",
                "Messaging is unavailable for this connection.",
                status_code=403,
            )
        connection_id = self._active_connection_id(sender_user_id, recipient_user_id)
        if not connection_id:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_CONNECTION_REQUIRED",
                "You can only message an accepted connection.",
                status_code=403,
            )
        return connection_id

    def require_active_connection(self, sender_user_id: str, recipient_user_id: str) -> str:
        """Canonical accepted-edge/block policy for transactional domain sends."""
        return self._require_active_connection(sender_user_id, recipient_user_id)

    @staticmethod
    def _connection_gate_error(exc: BaseException) -> DirectMessagesError | None:
        message = str(exc)
        if "DIRECT_MESSAGE_CONNECTION_REQUIRED" in message:
            return DirectMessagesError(
                "DIRECT_MESSAGE_CONNECTION_REQUIRED",
                "You can only message an accepted connection.",
                status_code=403,
            )
        if "DIRECT_MESSAGE_SENDER_FORBIDDEN" in message:
            return DirectMessagesError(
                "DIRECT_MESSAGE_SENDER_FORBIDDEN",
                "Only conversation participants can send messages.",
                status_code=403,
            )
        if "DIRECT_MESSAGE_BLOCKED" in message:
            return DirectMessagesError(
                "DIRECT_MESSAGE_BLOCKED",
                "Messaging is unavailable for this connection.",
                status_code=403,
            )
        return None

    def _conversation_by_pair(
        self, viewer_user_id: str, peer_user_id: str
    ) -> dict[str, Any] | None:
        return self._execute_one(
            """
            SELECT
              conversation.id,
              conversation.participant_a_user_id,
              conversation.participant_b_user_id,
              conversation.created_at,
              conversation.last_message_at,
              peer_profile.public_person_ref AS peer_person_ref,
              peer_identity.display_name AS peer_display_name,
              COALESCE(peer_identity.custom_photo_url, peer_identity.photo_url) AS peer_photo_url,
              sender_identity.display_name AS viewer_display_name,
              EXISTS (
                SELECT 1 FROM connections connection
                WHERE connection.status = 'active'
                  AND connection.user_a_id = LEAST(:viewer_user_id, :peer_user_id)
                  AND connection.user_b_id = GREATEST(:viewer_user_id, :peer_user_id)
                  AND NOT EXISTS (
                    SELECT 1 FROM direct_message_blocks block
                    WHERE (block.blocker_user_id = :viewer_user_id
                           AND block.blocked_user_id = :peer_user_id)
                       OR (block.blocker_user_id = :peer_user_id
                           AND block.blocked_user_id = :viewer_user_id)
                  )
              ) AS can_send
            FROM conversations conversation
            LEFT JOIN actor_profiles peer_profile
              ON peer_profile.user_id = CASE
                WHEN conversation.participant_a_user_id = :viewer_user_id
                THEN conversation.participant_b_user_id
                ELSE conversation.participant_a_user_id
              END
            LEFT JOIN actor_identity_cache peer_identity
              ON peer_identity.user_id = peer_profile.user_id
                        LEFT JOIN actor_identity_cache sender_identity
                            ON sender_identity.user_id = :viewer_user_id
            WHERE conversation.participant_a_user_id = LEAST(:viewer_user_id, :peer_user_id)
              AND conversation.participant_b_user_id = GREATEST(:viewer_user_id, :peer_user_id)
            LIMIT 1
            """,
            {"viewer_user_id": viewer_user_id, "peer_user_id": peer_user_id},
        )

    def _conversation_for_participant(
        self, viewer_user_id: str, conversation_id: str
    ) -> dict[str, Any] | None:
        return self._execute_one(
            """
            SELECT
              conversation.id,
              conversation.participant_a_user_id,
              conversation.participant_b_user_id,
              conversation.created_at,
              conversation.last_message_at,
              peer_profile.public_person_ref AS peer_person_ref,
              peer_identity.display_name AS peer_display_name,
              COALESCE(peer_identity.custom_photo_url, peer_identity.photo_url) AS peer_photo_url,
              EXISTS (
                SELECT 1 FROM connections connection
                WHERE connection.status = 'active'
                  AND connection.user_a_id = LEAST(
                    conversation.participant_a_user_id, conversation.participant_b_user_id
                  )
                  AND connection.user_b_id = GREATEST(
                    conversation.participant_a_user_id, conversation.participant_b_user_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM direct_message_blocks block
                    WHERE (block.blocker_user_id = conversation.participant_a_user_id
                           AND block.blocked_user_id = conversation.participant_b_user_id)
                       OR (block.blocker_user_id = conversation.participant_b_user_id
                           AND block.blocked_user_id = conversation.participant_a_user_id)
                  )
              ) AS can_send
            FROM conversations conversation
            LEFT JOIN actor_profiles peer_profile
              ON peer_profile.user_id = CASE
                WHEN conversation.participant_a_user_id = :viewer_user_id
                THEN conversation.participant_b_user_id
                ELSE conversation.participant_a_user_id
              END
            LEFT JOIN actor_identity_cache peer_identity
              ON peer_identity.user_id = peer_profile.user_id
            WHERE conversation.id = CAST(:conversation_id AS UUID)
              AND :viewer_user_id IN (
                conversation.participant_a_user_id,
                conversation.participant_b_user_id
              )
            LIMIT 1
            """,
            {"viewer_user_id": viewer_user_id, "conversation_id": conversation_id},
        )

    @staticmethod
    def _peer_user_id(row: dict[str, Any], viewer_user_id: str) -> str:
        participant_a = str(row.get("participant_a_user_id") or "")
        participant_b = str(row.get("participant_b_user_id") or "")
        if viewer_user_id == participant_a:
            return participant_b
        if viewer_user_id == participant_b:
            return participant_a
        raise DirectMessagesError(
            "DIRECT_MESSAGE_CONVERSATION_NOT_FOUND",
            "Conversation was not found.",
            status_code=404,
        )

    def _conversation_projection(self, row: dict[str, Any], viewer_user_id: str) -> dict[str, Any]:
        can_send = _truthy(row.get("can_send"))
        return {
            "id": str(row.get("id") or ""),
            "peerPersonRef": str(row.get("peer_person_ref") or "") or None,
            "peerDisplayName": str(row.get("peer_display_name") or "").strip() or "Hussh member",
            "peerPhotoUrl": str(row.get("peer_photo_url") or "").strip() or None,
            "createdAt": _iso(row.get("created_at")),
            "lastMessageAt": _iso(row.get("last_message_at")),
            "pinnedAt": _iso(row.get("pinned_at")),
            "archivedAt": _iso(row.get("archived_at")),
            "muted": _truthy(row.get("muted")),
            "canSend": can_send,
            "disconnectedNotice": not can_send,
            # This is intentionally used only internally when callers need to
            # issue a send.  Route projections strip it before returning data.
            "_peerUserId": self._peer_user_id(row, viewer_user_id),
        }

    def _message_projection(self, row: dict[str, Any], viewer_user_id: str) -> dict[str, Any]:
        deleted_for_everyone_at = _iso(row.get("deleted_for_everyone_at"))
        reply_to = None
        reply_id = str(row.get("reply_to_message_id") or "").strip()
        if reply_id:
            reply_deleted_at = _iso(row.get("reply_deleted_for_everyone_at"))
            reply_hidden_for_viewer = bool(row.get("reply_hidden_for_viewer"))
            reply_content = "This message was deleted."
            if not reply_deleted_at and not reply_hidden_for_viewer:
                reply_content, reply_attachment = _opened_message_content(
                    self._cipher.open(
                        {
                            "id": reply_id,
                            "conversation_id": row.get("conversation_id"),
                            "sender_user_id": row.get("reply_sender_user_id"),
                            "content_ciphertext": row.get("reply_content_ciphertext"),
                            "content_iv": row.get("reply_content_iv"),
                            "content_algorithm": row.get("reply_content_algorithm"),
                        }
                    )
                )
                if not reply_content and reply_attachment:
                    reply_content = (
                        "Voice message"
                        if reply_attachment.get("mimeType") == "audio/wav"
                        else str(reply_attachment.get("name") or "File")
                    )
            reply_to = {
                "id": reply_id,
                "content": reply_content,
                "senderIsViewer": str(row.get("reply_sender_user_id") or "") == viewer_user_id,
                "deletedForEveryoneAt": reply_deleted_at,
            }

        raw_reactions = [] if deleted_for_everyone_at else row.get("reactions")
        if isinstance(raw_reactions, str):
            try:
                raw_reactions = json.loads(raw_reactions)
            except ValueError:
                raw_reactions = []
        reactions = []
        if isinstance(raw_reactions, list):
            for reaction in raw_reactions:
                if not isinstance(reaction, dict):
                    continue
                emoji = str(reaction.get("emoji") or "").strip()
                count = int(reaction.get("count") or 0)
                if emoji and count > 0:
                    reactions.append(
                        {
                            "emoji": emoji,
                            "count": count,
                            "reactedByViewer": bool(reaction.get("reactedByViewer")),
                        }
                    )
        content, attachment = (
            ("This message was deleted.", None)
            if deleted_for_everyone_at
            else _opened_message_content(self._cipher.open(row))
        )
        return {
            "id": str(row.get("id") or ""),
            "conversationId": str(row.get("conversation_id") or ""),
            "senderIsViewer": str(row.get("sender_user_id") or "") == viewer_user_id,
            "content": content,
            "attachment": attachment,
            "createdAt": _iso(row.get("created_at")),
            "readAt": _iso(row.get("read_at")),
            "deliveredAt": _iso(row.get("delivered_at") or row.get("read_at")),
            # Keep the legacy status fallback while exposing a real recorded
            # acknowledgement separately for participant-authorized details.
            "deliveryAcknowledgedAt": _iso(row.get("delivered_at")),
            "editedAt": _iso(row.get("edited_at")),
            "deletedForEveryoneAt": deleted_for_everyone_at,
            "replyTo": reply_to,
            "reactions": reactions,
        }

    @staticmethod
    def _public_conversation(conversation: dict[str, Any]) -> dict[str, Any]:
        return {key: value for key, value in conversation.items() if key != "_peerUserId"}

    def _message_by_id(self, message_id: str) -> dict[str, Any] | None:
        return self._execute_one(
            """
            SELECT id, conversation_id, sender_user_id, content_ciphertext,
                   content_iv, content_algorithm, created_at, read_at, delivered_at, edited_at,
                   reply_to_message_id, deleted_for_sender_at,
                   deleted_for_recipient_at, deleted_for_everyone_at
            FROM messages
            WHERE id = CAST(:message_id AS UUID)
            LIMIT 1
            """,
            {"message_id": message_id},
        )

    def _message_for_participant(
        self,
        viewer_user_id: str,
        conversation_id: str,
        message_id: str,
        *,
        include_hidden: bool = False,
        for_update: bool = False,
        for_share: bool = False,
    ) -> dict[str, Any] | None:
        """Read one message through the same participant-only projection as history."""

        if for_update or for_share:
            # Whole-chat deletion locks conversation before messages. Hold the
            # same parent-first order before the reaction trigger reads it too.
            conversation = self._execute_one(
                """
                SELECT conversation.id FROM conversations conversation
                WHERE conversation.id = CAST(:conversation_id AS UUID)
                  AND :viewer_user_id IN (
                    conversation.participant_a_user_id, conversation.participant_b_user_id
                  )
                FOR KEY SHARE OF conversation
                """,
                {"viewer_user_id": viewer_user_id, "conversation_id": conversation_id},
            )
            if conversation is None:
                return None
            if for_update:
                lock_query = """
                SELECT message.id
                FROM messages message
                JOIN conversations conversation ON conversation.id = message.conversation_id
                WHERE message.id = CAST(:message_id AS UUID)
                  AND message.conversation_id = CAST(:conversation_id AS UUID)
                  AND :viewer_user_id IN (
                    conversation.participant_a_user_id, conversation.participant_b_user_id
                  )
                FOR UPDATE OF message
                """
            else:
                lock_query = """
                SELECT message.id
                FROM messages message
                JOIN conversations conversation ON conversation.id = message.conversation_id
                WHERE message.id = CAST(:message_id AS UUID)
                  AND message.conversation_id = CAST(:conversation_id AS UUID)
                  AND :viewer_user_id IN (
                    conversation.participant_a_user_id, conversation.participant_b_user_id
                  )
                FOR SHARE OF message
                """
            locked = self._execute_one(
                lock_query,
                {
                    "viewer_user_id": viewer_user_id,
                    "conversation_id": conversation_id,
                    "message_id": message_id,
                },
            )
            if locked is None:
                return None
            # Read visibility and reactions after acquiring the lock, including
            # any deletion committed while this transaction was waiting.
        return self._execute_one(
            """
            SELECT
              message.id,
              message.conversation_id,
              message.sender_user_id,
              message.content_ciphertext,
              message.content_iv,
              message.content_algorithm,
              message.created_at,
              message.read_at,
              message.delivered_at,
              message.edited_at,
              message.reply_to_message_id,
              message.deleted_for_sender_at,
              message.deleted_for_recipient_at,
              message.deleted_for_everyone_at,
              conversation.participant_a_user_id,
              conversation.participant_b_user_id,
              reply.sender_user_id AS reply_sender_user_id,
              reply.content_ciphertext AS reply_content_ciphertext,
              reply.content_iv AS reply_content_iv,
              reply.content_algorithm AS reply_content_algorithm,
              reply.deleted_for_everyone_at AS reply_deleted_for_everyone_at,
              (
                (reply.sender_user_id = :viewer_user_id AND reply.deleted_for_sender_at IS NOT NULL)
                OR (reply.sender_user_id <> :viewer_user_id AND reply.deleted_for_recipient_at IS NOT NULL)
              ) AS reply_hidden_for_viewer,
              COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'emoji', reaction_summary.emoji,
                      'count', reaction_summary.count,
                      'reactedByViewer', reaction_summary.reacted_by_viewer
                    )
                    ORDER BY reaction_summary.emoji
                  )
                  FROM (
                    SELECT
                      reaction.emoji,
                      COUNT(*)::INTEGER AS count,
                      BOOL_OR(reaction.user_id = :viewer_user_id) AS reacted_by_viewer
                    FROM direct_message_reactions reaction
                    WHERE reaction.message_id = message.id
                    GROUP BY reaction.emoji
                  ) AS reaction_summary
                ),
                '[]'::JSONB
              ) AS reactions
            FROM messages message
            JOIN conversations conversation ON conversation.id = message.conversation_id
            LEFT JOIN messages reply ON reply.id = message.reply_to_message_id
            WHERE message.id = CAST(:message_id AS UUID)
              AND message.conversation_id = CAST(:conversation_id AS UUID)
              AND (:include_hidden OR NOT (
                (message.sender_user_id = :viewer_user_id AND message.deleted_for_sender_at IS NOT NULL)
                OR (message.sender_user_id <> :viewer_user_id AND message.deleted_for_recipient_at IS NOT NULL)
              ))
              AND :viewer_user_id IN (
                conversation.participant_a_user_id,
                conversation.participant_b_user_id
              )
            LIMIT 1
            """,
            {
                "viewer_user_id": viewer_user_id,
                "conversation_id": conversation_id,
                "message_id": message_id,
                "include_hidden": include_hidden,
            },
        )

    def open_with_person(
        self,
        viewer_user_id: str,
        *,
        recipient_user_id: str | None = None,
        recipient_person_ref: str | None = None,
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        peer, person_ref = self._resolve_recipient(
            recipient_user_id=recipient_user_id,
            recipient_person_ref=recipient_person_ref,
        )
        self._reject_self(viewer, peer)
        row = self._conversation_by_pair(viewer, peer)
        connection_id = self._active_connection_id(viewer, peer)
        can_send = bool(connection_id)
        if row:
            conversation = self._public_conversation(self._conversation_projection(row, viewer))
            # The query's graph snapshot is authoritative for its own result,
            # but reusing the simple pair query maintains the exact same
            # connection definition as the no-conversation draft path.
            conversation["canSend"] = can_send
            conversation["disconnectedNotice"] = not can_send
            return {
                "conversation": conversation,
                "peerPersonRef": conversation["peerPersonRef"] or person_ref,
                "peerDisplayName": conversation["peerDisplayName"],
                "peerPhotoUrl": conversation["peerPhotoUrl"],
                "canSend": can_send,
                "disconnectedNotice": not can_send,
            }
        if connection_id:
            # A first-message draft needs the same identity as Connect. Fence
            # this read too: a revoke/block between the two queries must not
            # disclose a now-unavailable peer's profile or claim it is writable.
            profile = self._execute_one(
                """
                SELECT
                  peer_profile.public_person_ref AS peer_person_ref,
                  peer_identity.display_name AS peer_display_name,
                  COALESCE(
                    NULLIF(BTRIM(peer_identity.custom_photo_url), ''),
                    NULLIF(BTRIM(peer_identity.photo_url), '')
                  ) AS peer_photo_url
                FROM connections connection
                LEFT JOIN actor_profiles peer_profile
                  ON peer_profile.user_id = :peer_user_id
                LEFT JOIN actor_identity_cache peer_identity
                  ON peer_identity.user_id = :peer_user_id
                WHERE connection.id = CAST(:connection_id AS UUID)
                  AND connection.status = 'active'
                  AND connection.user_a_id = LEAST(:viewer_user_id, :peer_user_id)
                  AND connection.user_b_id = GREATEST(:viewer_user_id, :peer_user_id)
                  AND NOT EXISTS (
                    SELECT 1 FROM direct_message_blocks block
                    WHERE (block.blocker_user_id = :viewer_user_id
                           AND block.blocked_user_id = :peer_user_id)
                       OR (block.blocker_user_id = :peer_user_id
                           AND block.blocked_user_id = :viewer_user_id)
                  )
                LIMIT 1
                """,
                {"viewer_user_id": viewer, "peer_user_id": peer, "connection_id": connection_id},
            )
            if profile:
                return {
                    "conversation": None,
                    "peerPersonRef": str(profile.get("peer_person_ref") or "").strip()
                    or person_ref,
                    "peerDisplayName": str(profile.get("peer_display_name") or "").strip()
                    or "Hussh member",
                    "peerPhotoUrl": str(profile.get("peer_photo_url") or "").strip() or None,
                    "canSend": True,
                    "disconnectedNotice": False,
                }
        return {
            "conversation": None,
            "peerPersonRef": person_ref,
            "canSend": False,
            "disconnectedNotice": True,
        }

    def _message_relationship_exists(self, user_id: str, peer_user_id: str) -> bool:
        """Keep block creation scoped to a relationship the caller already has.

        A person may block an accepted connection before either side sends a
        message, and may keep a block after disconnecting.  Public profile
        references alone are not enough to create arbitrary block rows.
        """

        row = self._execute_one(
            """
            SELECT 1 AS relationship_exists
            WHERE EXISTS (
              SELECT 1 FROM connections connection
              WHERE connection.user_a_id = LEAST(:user_id, :peer_user_id)
                AND connection.user_b_id = GREATEST(:user_id, :peer_user_id)
            )
               OR EXISTS (
                 SELECT 1 FROM conversations conversation
                 WHERE conversation.participant_a_user_id = LEAST(:user_id, :peer_user_id)
                   AND conversation.participant_b_user_id = GREATEST(:user_id, :peer_user_id)
               )
            """,
            {"user_id": user_id, "peer_user_id": peer_user_id},
        )
        return bool(row)

    def message_safety(self, user: str, conversation: str, payload: MessageSafetyAction) -> dict:
        row = self._message_for_participant(user, conversation, str(payload.message_id))
        if (
            not row
            or not row["sender_user_id"]
            or row["sender_user_id"] == user
            or row["deleted_for_everyone_at"] is not None
        ):
            raise DirectMessagesError(
                "MESSAGE_UNAVAILABLE", "Message unavailable.", status_code=404
            )
        sender = row["sender_user_id"]
        if payload.action == "block":
            receipt = self.block_user(user, blocked_user_id=sender)
            return {"blocked": receipt["blocked"]}
        return report_message("direct", user, sender, conversation, payload)

    def block_user(
        self,
        blocker_user_id: str,
        *,
        blocked_user_id: str | None = None,
        blocked_person_ref: str | None = None,
    ) -> dict[str, Any]:
        """Disable both directions of new messages while retaining history."""

        blocker = self._normalize_user_id(blocker_user_id, field="blockerUserId")
        blocked, person_ref = self._resolve_recipient(
            recipient_user_id=blocked_user_id,
            recipient_person_ref=blocked_person_ref,
        )
        self._reject_self(blocker, blocked)
        block_id = str(uuid.uuid4())
        try:
            with self._transaction() as connection:
                if connection is not None:
                    lock_connection_graph_users(connection, user_ids=[blocker, blocked])
                if not self._message_relationship_exists(blocker, blocked):
                    raise DirectMessagesError(
                        "DIRECT_MESSAGE_BLOCK_TARGET_FORBIDDEN",
                        "You can only block someone you have connected with.",
                        status_code=403,
                    )
                self._execute_one(
                    """
                    INSERT INTO direct_message_blocks (
                      id, blocker_user_id, blocked_user_id, created_at
                    )
                    VALUES (
                      CAST(:block_id AS UUID), :blocker_user_id, :blocked_user_id, NOW()
                    )
                    ON CONFLICT (blocker_user_id, blocked_user_id) DO NOTHING
                    RETURNING id, created_at
                    """,
                    {
                        "block_id": block_id,
                        "blocker_user_id": blocker,
                        "blocked_user_id": blocked,
                    },
                )
                row = self._execute_one(
                    """
                    SELECT id, created_at
                    FROM direct_message_blocks
                    WHERE blocker_user_id = :blocker_user_id
                      AND blocked_user_id = :blocked_user_id
                    LIMIT 1
                    """,
                    {"blocker_user_id": blocker, "blocked_user_id": blocked},
                )
        except DirectMessagesError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("direct_messages.block_failed error=%s", type(exc).__name__)
            raise DirectMessagesError(
                "DIRECT_MESSAGE_BLOCK_FAILED",
                "Messaging preferences could not be updated. Please try again.",
                status_code=503,
            ) from exc
        if not row:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_BLOCK_FAILED", "Block could not be verified.", status_code=503
            )
        return {
            "blocked": True,
            "peerPersonRef": person_ref,
            "createdAt": _iso((row or {}).get("created_at")),
        }

    def unblock_user(
        self,
        blocker_user_id: str,
        *,
        blocked_user_id: str | None = None,
        blocked_person_ref: str | None = None,
    ) -> dict[str, Any]:
        blocker = self._normalize_user_id(blocker_user_id, field="blockerUserId")
        blocked, person_ref = self._resolve_recipient(
            recipient_user_id=blocked_user_id,
            recipient_person_ref=blocked_person_ref,
        )
        self._reject_self(blocker, blocked)
        try:
            with self._transaction() as connection:
                if connection is not None:
                    lock_connection_graph_users(connection, user_ids=[blocker, blocked])
                row = self._execute_one(
                    """
                    DELETE FROM direct_message_blocks
                    WHERE blocker_user_id = :blocker_user_id
                      AND blocked_user_id = :blocked_user_id
                    RETURNING id
                    """,
                    {"blocker_user_id": blocker, "blocked_user_id": blocked},
                )
        except DirectMessagesError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("direct_messages.unblock_failed error=%s", type(exc).__name__)
            raise DirectMessagesError(
                "DIRECT_MESSAGE_BLOCK_FAILED",
                "Messaging preferences could not be updated. Please try again.",
                status_code=503,
            ) from exc
        return {
            "blocked": False,
            "peerPersonRef": person_ref,
            "changed": bool(row),
        }

    def send_message(
        self,
        sender_user_id: str,
        *,
        content: str,
        recipient_user_id: str | None = None,
        recipient_person_ref: str | None = None,
        reply_to_message_id: str | None = None,
        client_message_id: str | None = None,
        attachment: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        sender = self._normalize_user_id(sender_user_id, field="senderUserId")
        recipient, _person_ref = self._resolve_recipient(
            recipient_user_id=recipient_user_id,
            recipient_person_ref=recipient_person_ref,
        )
        self._reject_self(sender, recipient)
        normalized_attachment = normalize_direct_attachment(attachment)
        normalized_content = self._normalize_content(
            content, allow_empty=normalized_attachment is not None
        )
        stored_content = _stored_message_content(normalized_content, normalized_attachment)
        normalized_reply_to_message_id = None
        if reply_to_message_id is not None:
            try:
                normalized_reply_to_message_id = str(uuid.UUID(str(reply_to_message_id).strip()))
            except (TypeError, ValueError, AttributeError) as exc:
                raise DirectMessagesError(
                    "DIRECT_MESSAGE_REPLY_NOT_FOUND",
                    "The message you are replying to is no longer available.",
                    status_code=404,
                ) from exc
        conversation_id = str(uuid.uuid4())
        try:
            message_id = (
                str(uuid.UUID(client_message_id))
                if client_message_id is not None
                else str(uuid.uuid4())
            )
        except (ValueError, TypeError, AttributeError) as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_INVALID_ID", "Message could not be verified.", status_code=422
            ) from exc
        inserted = False
        message_row: dict[str, Any] | None = None
        conversation_row: dict[str, Any] | None = None
        reply_to: dict[str, Any] | None = None

        try:
            with self._transaction() as connection:
                # This is the same graph lock used by connection acceptance,
                # revocation, and account cleanup.  A revocation cannot slip
                # between our active-edge test and message insert.
                if connection is not None:
                    lock_connection_graph_users(connection, user_ids=[sender, recipient])
                self._require_active_connection(sender, recipient)

                self._execute_one(
                    """
                    INSERT INTO conversations (
                      id, participant_a_user_id, participant_b_user_id,
                      created_at, last_message_at
                    )
                    VALUES (
                      CAST(:conversation_id AS UUID),
                      LEAST(:sender_user_id, :recipient_user_id),
                      GREATEST(:sender_user_id, :recipient_user_id),
                      clock_timestamp(), NULL
                    )
                    ON CONFLICT (participant_a_user_id, participant_b_user_id)
                    DO NOTHING
                    RETURNING id
                    """,
                    {
                        "conversation_id": conversation_id,
                        "sender_user_id": sender,
                        "recipient_user_id": recipient,
                    },
                )
                # Lock the canonical pair row so two first sends cannot each
                # see a different write order around the conversation/message
                # pair.  The migration's unique pair remains the final fence.
                pair_row = self._execute_one(
                    """
                    SELECT id
                    FROM conversations
                    WHERE participant_a_user_id = LEAST(:sender_user_id, :recipient_user_id)
                      AND participant_b_user_id = GREATEST(:sender_user_id, :recipient_user_id)
                    FOR UPDATE
                    """,
                    {"sender_user_id": sender, "recipient_user_id": recipient},
                )
                if not pair_row or not str(pair_row.get("id") or ""):
                    raise RuntimeError("direct-message conversation was not materialized")
                conversation_id = str(pair_row["id"])

                def replay() -> dict[str, Any] | None:
                    row = self._execute_one(
                        """SELECT id, conversation_id, sender_user_id, content_ciphertext,
                                  content_iv, content_algorithm, created_at, read_at, delivered_at, reply_to_message_id,
                                  edited_at, deleted_for_sender_at, deleted_for_recipient_at,
                                  deleted_for_everyone_at,
                                  COALESCE((
                                    SELECT jsonb_agg(jsonb_build_object(
                                      'emoji', reaction_summary.emoji,
                                      'count', reaction_summary.count,
                                      'reactedByViewer', reaction_summary.reacted_by_viewer
                                    ) ORDER BY reaction_summary.emoji)
                                    FROM (
                                      SELECT reaction.emoji, COUNT(*)::INTEGER AS count,
                                        BOOL_OR(reaction.user_id = :sender_user_id) AS reacted_by_viewer
                                      FROM direct_message_reactions reaction
                                      WHERE reaction.message_id = messages.id
                                      GROUP BY reaction.emoji
                                    ) AS reaction_summary
                                  ), '[]'::JSONB) AS reactions
                           FROM messages WHERE id=CAST(:message_id AS UUID)
                             AND conversation_id=CAST(:conversation_id AS UUID)
                             AND sender_user_id=:sender_user_id""",
                        {
                            "message_id": message_id,
                            "conversation_id": conversation_id,
                            "sender_user_id": sender,
                        },
                    )
                    if row and row.get("deleted_for_sender_at") is not None:
                        raise DirectMessagesError(
                            "DIRECT_MESSAGE_RETRY_CONFLICT",
                            "This message could not be retried. Send it as a new message.",
                            status_code=409,
                        )
                    if row and (
                        self._cipher.open(row) != stored_content
                        or str(row.get("reply_to_message_id") or "")
                        != str(normalized_reply_to_message_id or "")
                    ):
                        raise DirectMessagesError(
                            "DIRECT_MESSAGE_RETRY_CONFLICT",
                            "This message could not be retried. Send it as a new message.",
                            status_code=409,
                        )
                    if row and normalized_attachment is not None:
                        saved_attachment = self._execute_one(
                            "SELECT content_digest FROM direct_message_attachments WHERE message_id=CAST(:message_id AS UUID)",
                            {"message_id": message_id},
                        )
                        if not saved_attachment or not hmac.compare_digest(
                            bytes(saved_attachment["content_digest"]),
                            self._cipher.digest_attachment(normalized_attachment["bytes"]),
                        ):
                            raise DirectMessagesError(
                                "DIRECT_MESSAGE_RETRY_CONFLICT",
                                "This message could not be retried. Send it as a new message.",
                                status_code=409,
                            )
                    return row

                message_row = replay() if client_message_id is not None else None
                if message_row is None:
                    if normalized_reply_to_message_id:
                        reply_row = self._message_for_participant(
                            sender, conversation_id, normalized_reply_to_message_id
                        )
                        if not reply_row:
                            raise DirectMessagesError(
                                "DIRECT_MESSAGE_REPLY_NOT_FOUND",
                                "The message you are replying to is no longer available.",
                                status_code=404,
                            )
                        reply_to = self._message_projection(reply_row, sender)
                    envelope = self._cipher.seal(
                        stored_content,
                        conversation_id=conversation_id,
                        message_id=message_id,
                        sender_user_id=sender,
                    )
                    message_row = self._execute_one(
                        """
                    INSERT INTO messages (
                      id, conversation_id, sender_user_id, content_ciphertext,
                      content_iv, content_algorithm, created_at, read_at,
                      reply_to_message_id
                    )
                    VALUES (
                      CAST(:message_id AS UUID), CAST(:conversation_id AS UUID),
                      :sender_user_id, :content_ciphertext, :content_iv,
                      :content_algorithm, clock_timestamp(), NULL,
                      CAST(:reply_to_message_id AS UUID)
                    )
                    ON CONFLICT (id) DO NOTHING
                    RETURNING id, conversation_id, sender_user_id, content_ciphertext,
                              content_iv, content_algorithm, created_at, read_at, delivered_at,
                              edited_at, reply_to_message_id,
                              deleted_for_sender_at, deleted_for_recipient_at,
                              deleted_for_everyone_at
                    """,
                        {
                            "message_id": message_id,
                            "conversation_id": conversation_id,
                            "sender_user_id": sender,
                            "reply_to_message_id": normalized_reply_to_message_id,
                            **envelope,
                        },
                    )
                    inserted = bool(message_row)
                    if inserted and normalized_attachment is not None:
                        sealed_attachment = self._cipher.seal_attachment(
                            normalized_attachment["bytes"],
                            conversation_id=conversation_id,
                            message_id=message_id,
                            sender_user_id=sender,
                        )
                        self._execute_one(
                            """INSERT INTO direct_message_attachments
                               (message_id, ciphertext, iv, content_digest, size_bytes)
                               VALUES (CAST(:message_id AS UUID), :ciphertext, :iv, :content_digest, :size_bytes)
                               RETURNING message_id""",
                            {"message_id": message_id, **sealed_attachment},
                        )
                    if message_row is None:
                        message_row = replay()
                        if message_row is None:
                            raise DirectMessagesError(
                                "DIRECT_MESSAGE_RETRY_CONFLICT",
                                "This message could not be retried. Send it as a new message.",
                                status_code=409,
                            )
                if not inserted:
                    # Hydrate the owned message, whose joined reply projection
                    # redacts targets hidden after the original send committed.
                    message_row = self._message_for_participant(sender, conversation_id, message_id)
                    if message_row is None:
                        raise DirectMessagesError(
                            "DIRECT_MESSAGE_RETRY_CONFLICT",
                            "This message could not be retried. Send it as a new message.",
                            status_code=409,
                        )
                conversation_row = self._conversation_by_pair(sender, recipient)
                if not conversation_row:
                    raise RuntimeError("direct-message conversation disappeared")
        except DirectMessagesError:
            raise
        except Exception as exc:  # database trigger error has the stable machine code
            mapped = self._connection_gate_error(exc)
            if mapped is not None:
                raise mapped from exc
            logger.exception("direct_messages.send_failed error=%s", type(exc).__name__)
            raise DirectMessagesError(
                "DIRECT_MESSAGE_SEND_FAILED",
                "Message could not be sent. Please try again.",
                status_code=503,
            ) from exc

        if message_row is None or conversation_row is None:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_SEND_FAILED",
                "Message could not be sent. Please try again.",
                status_code=503,
            )
        conversation = self._public_conversation(
            self._conversation_projection(conversation_row, sender)
        )
        # INSERT ... RETURNING includes the reply id but not the joined reply
        # envelope fields used by ``_message_projection``. The reply target was
        # already participant-validated and projected in this transaction, so
        # build the new message without an unavailable joined envelope and
        # attach that safe preview below. Otherwise a reply can commit and then
        # return a false 503 while its client retries the durable message.
        message = self._message_projection(
            {**message_row, "reply_to_message_id": None} if inserted else message_row, sender
        )
        if inserted and reply_to:
            message["replyTo"] = {
                "id": reply_to["id"],
                "content": reply_to["content"]
                or (
                    "Voice message"
                    if (reply_to.get("attachment") or {}).get("mimeType") == "audio/wav"
                    else (reply_to.get("attachment") or {}).get("name", "")
                ),
                "senderIsViewer": reply_to["senderIsViewer"],
                "deletedForEveryoneAt": reply_to["deletedForEveryoneAt"],
            }
        if not inserted or self._defer_notifications:
            return {"conversation": conversation, "message": message}
        try:
            self._feed_notifier(
                recipient,
                actor_label=(
                    str(conversation_row.get("viewer_display_name") or "").strip() or "A connection"
                ),
                conversation_id=conversation_id,
                message_id=message["id"],
            )
        except Exception as exc:  # noqa: BLE001 - Feed is a best-effort projection
            logger.warning("direct_messages.feed_event_failed error=%s", type(exc).__name__)
        # The message INSERT trigger emits the recipient's transactional,
        # metadata-only Postgres doorbell.  Wake the sender's other tabs here
        # after commit; the recipient alone receives an OS push.
        event_time = message["createdAt"] or ""
        from hushh_mcp.services.direct_message_route_cipher import DirectMessageRouteCipher

        try:
            self._event_notifier(
                sender,
                {
                    "type": "direct_message",
                    "message_id": f"direct-message:{message_id}",
                    "conversation_id": conversation_id,
                    "direct_message_id": message_id,
                    "at": event_time,
                    "deep_link": f"/one/messages?token={DirectMessageRouteCipher().seal(sender, 'conversation', conversation_id)}",
                    "request_url": f"/one/messages?token={DirectMessageRouteCipher().seal(sender, 'conversation', conversation_id)}",
                },
            )
        except Exception as exc:  # noqa: BLE001 - a committed message must remain sent
            logger.warning("direct_messages.sender_event_failed error=%s", type(exc).__name__)
        try:
            self._push_notifier(
                recipient,
                conversation_id=conversation_id,
                message_id=message_id,
            )
        except Exception as exc:  # noqa: BLE001 - FCM is best effort
            logger.warning("direct_messages.recipient_push_failed error=%s", type(exc).__name__)
        return {"conversation": conversation, "message": message}

    def _message_action_row(
        self,
        viewer_user_id: str,
        conversation_id: str,
        message_id: str,
        *,
        include_hidden: bool = False,
    ) -> dict[str, Any]:
        row = self._message_for_participant(
            viewer_user_id,
            conversation_id,
            message_id,
            include_hidden=include_hidden,
            # Serialize reactions with global deletion before checking visibility.
            for_update=True,
        )
        if not row:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_NOT_FOUND",
                "Message was not found.",
                status_code=404,
            )
        return row

    def _notify_message_action(
        self, row: dict[str, Any], *, owner_user_id: str | None = None
    ) -> None:
        """Wake admitted participants after an already-committed message mutation."""

        conversation_id = str(row.get("conversation_id") or "").strip()
        message_id = str(row.get("id") or "").strip()
        if not conversation_id or not message_id:
            return
        from hushh_mcp.services.direct_message_route_cipher import DirectMessageRouteCipher

        participants = {
            str(row.get("participant_a_user_id") or "").strip(),
            str(row.get("participant_b_user_id") or "").strip(),
        } - {""}
        if owner_user_id is not None:
            participants &= {owner_user_id}
        for participant in participants:
            try:
                self._event_notifier(
                    participant,
                    {
                        "type": "direct_message",
                        # A mutation needs a distinct doorbell from the message
                        # creation event so a long-lived SSE stream does not
                        # dedupe an edit, reaction, or global deletion away.
                        "message_id": f"direct-message-action:{message_id}:{uuid.uuid4()}",
                        "conversation_id": conversation_id,
                        "direct_message_id": message_id,
                        "at": _iso(datetime.now(UTC)) or "",
                        "deep_link": f"/one/messages?token={DirectMessageRouteCipher().seal(participant, 'conversation', conversation_id)}",
                        "request_url": f"/one/messages?token={DirectMessageRouteCipher().seal(participant, 'conversation', conversation_id)}",
                    },
                )
            except Exception as exc:  # noqa: BLE001 - persistence is authoritative
                logger.warning("direct_messages.action_event_failed error=%s", type(exc).__name__)

    @staticmethod
    def _require_message_sender(row: dict[str, Any], viewer_user_id: str) -> None:
        if str(row.get("sender_user_id") or "") != viewer_user_id:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_ACTION_FORBIDDEN",
                "Only the sender can change this message.",
                status_code=403,
            )

    def _require_active_message_row(
        self,
        connection: Any,
        viewer_user_id: str,
        conversation_id: str,
        message_id: str,
        *,
        require_sender: bool = False,
        deleted_error_message: str,
    ) -> dict[str, Any]:
        """Acquire connection-graph lock before locking a message row and enforce active edge."""
        if connection is not None:
            pair = self._execute_one(
                """
                SELECT participant_a_user_id, participant_b_user_id
                FROM conversations
                WHERE id = CAST(:conversation_id AS UUID)
                  AND :viewer_user_id IN (participant_a_user_id, participant_b_user_id)
                LIMIT 1
                """,
                {"conversation_id": conversation_id, "viewer_user_id": viewer_user_id},
            )
            if not pair:
                raise DirectMessagesError(
                    "DIRECT_MESSAGE_NOT_FOUND",
                    "Message was not found.",
                    status_code=404,
                )
            lock_connection_graph_users(
                connection,
                user_ids=[viewer_user_id, self._peer_user_id(pair, viewer_user_id)],
            )
        current = self._message_action_row(viewer_user_id, conversation_id, message_id)
        if require_sender:
            self._require_message_sender(current, viewer_user_id)
        if current.get("deleted_for_everyone_at") is not None:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_DELETED",
                deleted_error_message,
                status_code=409,
            )
        self._require_active_connection(
            viewer_user_id,
            self._peer_user_id(current, viewer_user_id),
        )
        return current

    def edit_message(
        self,
        viewer_user_id: str,
        conversation_id: str,
        message_id: str,
        *,
        content: str,
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        message_key = self._normalize_message_id(message_id)
        normalized_content = self._normalize_content(content)
        try:
            with self._transaction() as connection:
                current = self._require_active_message_row(
                    connection,
                    viewer,
                    conversation_key,
                    message_key,
                    require_sender=True,
                    deleted_error_message="A deleted message cannot be edited.",
                )
                previous_content, attachment = _opened_message_content(self._cipher.open(current))
                # Older clients may omit the marker when the encoded text exceeds 4000.
                was_forwarded = previous_content.startswith(FORWARDED_MESSAGE_PREFIX)
                previous_body = previous_content.removeprefix(FORWARDED_MESSAGE_PREFIX)
                edited_body = normalized_content.removeprefix(FORWARDED_MESSAGE_PREFIX)
                read_only_prefixes = self._OPAQUE_SHARE_PREFIXES + (
                    "[wallet-access:",
                    "[advisor-review:",
                    "[finance-share:",
                )
                read_only_document = (
                    attachment
                    and attachment.get("kind") == "document"
                    and not str(attachment.get("mimeType") or "").startswith("audio/")
                )
                if (
                    read_only_document
                    or previous_body.strip().lower().startswith(read_only_prefixes)
                    or edited_body.lower().startswith(read_only_prefixes)
                ):
                    raise DirectMessagesError(
                        "DIRECT_MESSAGE_EDIT_UNSUPPORTED",
                        "Documents and shared request cards cannot be edited in Messages.",
                        status_code=409,
                    )
                if was_forwarded:
                    normalized_content = FORWARDED_MESSAGE_PREFIX + edited_body
                envelope = self._cipher.seal(
                    _stored_message_content(normalized_content, attachment),
                    conversation_id=conversation_key,
                    message_id=message_key,
                    sender_user_id=viewer,
                )
                changed = self._execute_one(
                    """
                    UPDATE messages
                    SET content_ciphertext = :content_ciphertext,
                        content_iv = :content_iv,
                        content_algorithm = :content_algorithm,
                        edited_at = NOW()
                    WHERE id = CAST(:message_id AS UUID)
                      AND conversation_id = CAST(:conversation_id AS UUID)
                      AND sender_user_id = :viewer_user_id
                      AND deleted_for_everyone_at IS NULL
                    RETURNING id
                    """,
                    {
                        "message_id": message_key,
                        "conversation_id": conversation_key,
                        "viewer_user_id": viewer,
                        **envelope,
                    },
                )
                if not changed:
                    raise DirectMessagesError(
                        "DIRECT_MESSAGE_NOT_FOUND",
                        "Message was not found.",
                        status_code=404,
                    )
                updated = self._message_action_row(viewer, conversation_key, message_key)
        except DirectMessagesError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("direct_messages.edit_failed error=%s", type(exc).__name__)
            raise DirectMessagesError(
                "DIRECT_MESSAGE_EDIT_FAILED",
                "Message could not be edited. Please try again.",
                status_code=503,
            ) from exc
        message = self._message_projection(updated, viewer)
        self._notify_message_action(updated)
        return {"message": message}

    def delete_message(
        self,
        viewer_user_id: str,
        conversation_id: str,
        message_id: str,
        *,
        scope: str,
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        message_key = self._normalize_message_id(message_id)
        if scope not in {"me", "everyone"}:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_DELETE_SCOPE_INVALID",
                "Choose whether to delete this message for you or everyone.",
                status_code=422,
            )
        try:
            with self._transaction():
                current = self._message_action_row(
                    viewer,
                    conversation_key,
                    message_key,
                    include_hidden=scope == "me",
                )
                if scope == "everyone":
                    self._require_message_sender(current, viewer)
                    if current.get("deleted_for_everyone_at") is not None:
                        raise DirectMessagesError(
                            "DIRECT_MESSAGE_DELETED",
                            "This message has already been deleted.",
                            status_code=409,
                        )
                    changed = self._execute_one(
                        """
                        UPDATE messages
                        SET deleted_for_everyone_at = NOW()
                        WHERE id = CAST(:message_id AS UUID)
                          AND conversation_id = CAST(:conversation_id AS UUID)
                          AND sender_user_id = :viewer_user_id
                          AND deleted_for_everyone_at IS NULL
                        RETURNING id
                        """,
                        {
                            "message_id": message_key,
                            "conversation_id": conversation_key,
                            "viewer_user_id": viewer,
                        },
                    )
                    if not changed:
                        raise DirectMessagesError(
                            "DIRECT_MESSAGE_NOT_FOUND",
                            "Message was not found.",
                            status_code=404,
                        )
                    self._execute_one(
                        """DELETE FROM direct_message_reactions
                           WHERE message_id = CAST(:message_id AS UUID)
                           RETURNING message_id""",
                        {"message_id": message_key},
                    )
                    updated = self._message_action_row(viewer, conversation_key, message_key)
                    result: dict[str, Any] = {
                        "scope": "everyone",
                        "message": self._message_projection(updated, viewer),
                    }
                else:
                    if str(current.get("sender_user_id") or "") == viewer:
                        self._execute_one(
                            """
                            UPDATE messages
                            SET deleted_for_sender_at = NOW()
                            WHERE id = CAST(:message_id AS UUID)
                              AND conversation_id = CAST(:conversation_id AS UUID)
                              AND deleted_for_sender_at IS NULL
                            RETURNING id
                            """,
                            {
                                "message_id": message_key,
                                "conversation_id": conversation_key,
                            },
                        )
                    else:
                        self._execute_one(
                            """
                            UPDATE messages
                            SET deleted_for_recipient_at = NOW()
                            WHERE id = CAST(:message_id AS UUID)
                              AND conversation_id = CAST(:conversation_id AS UUID)
                              AND deleted_for_recipient_at IS NULL
                            RETURNING id
                            """,
                            {
                                "message_id": message_key,
                                "conversation_id": conversation_key,
                            },
                        )
                    result = {"scope": "me", "message": None}

        except DirectMessagesError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("direct_messages.delete_failed error=%s", type(exc).__name__)
            raise DirectMessagesError(
                "DIRECT_MESSAGE_DELETE_FAILED",
                "Message could not be deleted. Please try again.",
                status_code=503,
            ) from exc
        if result["scope"] == "everyone":
            self._notify_message_action(updated)
            badge_targets = {
                str(updated.get("participant_a_user_id") or "").strip(),
                str(updated.get("participant_b_user_id") or "").strip(),
            } - {""}
        else:
            self._notify_message_action(current, owner_user_id=viewer)
            badge_targets = {viewer}
        if self._transaction_connection is None:
            from hushh_mcp.services.chat_notification_state import sync_chat_read

            for target_user_id in sorted(badge_targets):
                try:
                    sync_chat_read(
                        target_user_id,
                        conversation=conversation_key,
                        message_id=message_key,
                        db=self.db,
                    )
                except Exception as exc:  # noqa: BLE001 - deletion is already committed
                    logger.warning(
                        "direct_messages.delete_badge_sync_failed error=%s",
                        type(exc).__name__,
                    )
        return result

    def react_to_message(
        self,
        viewer_user_id: str,
        conversation_id: str,
        message_id: str,
        *,
        emoji: str,
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        message_key = self._normalize_message_id(message_id)
        normalized_emoji = str(emoji or "").strip()
        if normalized_emoji not in REACTION_EMOJIS:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_REACTION_INVALID",
                "Choose a valid reaction.",
                status_code=422,
            )
        try:
            with self._transaction() as connection:
                self._require_active_message_row(
                    connection,
                    viewer,
                    conversation_key,
                    message_key,
                    deleted_error_message="A deleted message cannot be reacted to.",
                )
                # PUT is intentionally idempotent: a retry after a lost
                # response must not remove a reaction that was already saved.
                # The widened key lets the same participant add other emojis.
                self._execute_one(
                    """
                    INSERT INTO direct_message_reactions (
                      message_id, user_id, emoji, created_at, updated_at
                    )
                    VALUES (CAST(:message_id AS UUID), :viewer_user_id, :emoji, NOW(), NOW())
                    ON CONFLICT (message_id, user_id, emoji) DO NOTHING
                    RETURNING message_id
                    """,
                    {
                        "message_id": message_key,
                        "viewer_user_id": viewer,
                        "emoji": normalized_emoji,
                    },
                )
                updated = self._message_action_row(viewer, conversation_key, message_key)
        except DirectMessagesError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("direct_messages.reaction_failed error=%s", type(exc).__name__)
            raise DirectMessagesError(
                "DIRECT_MESSAGE_REACTION_FAILED",
                "Reaction could not be saved. Please try again.",
                status_code=503,
            ) from exc
        message = self._message_projection(updated, viewer)
        self._notify_message_action(updated)
        return {"message": message}

    def remove_reaction(
        self,
        viewer_user_id: str,
        conversation_id: str,
        message_id: str,
        *,
        emoji: str,
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        message_key = self._normalize_message_id(message_id)
        normalized_emoji = str(emoji or "").strip()
        if not normalized_emoji or len(normalized_emoji) > 32:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_REACTION_INVALID", "Choose a valid reaction.", status_code=422
            )
        try:
            with self._transaction() as connection:
                self._require_active_message_row(
                    connection,
                    viewer,
                    conversation_key,
                    message_key,
                    deleted_error_message="A deleted message cannot be reacted to.",
                )
                changed = self._execute_one(
                    """DELETE FROM direct_message_reactions
                       WHERE message_id=CAST(:message_id AS UUID)
                         AND user_id=:viewer_user_id AND emoji=:emoji
                       RETURNING message_id""",
                    {
                        "message_id": message_key,
                        "viewer_user_id": viewer,
                        "emoji": normalized_emoji,
                    },
                )
                updated = self._message_action_row(viewer, conversation_key, message_key)
        except DirectMessagesError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("direct_messages.reaction_remove_failed error=%s", type(exc).__name__)
            raise DirectMessagesError(
                "DIRECT_MESSAGE_REACTION_FAILED",
                "Reaction could not be removed. Please try again.",
                status_code=503,
            ) from exc
        if changed:
            self._notify_message_action(updated)
        return {"message": self._message_projection(updated, viewer)}

    def get_attachment(
        self, viewer_user_id: str, conversation_id: str, message_id: str
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        message_key = self._normalize_message_id(message_id)
        # Keep the participant's visibility decision and byte read in one
        # transaction. The shared row lock allows concurrent readers while a
        # delete waits, and rechecks visibility if a deletion won the race.
        with self._transaction() as connection:
            row = self._message_for_participant(
                viewer, conversation_key, message_key, for_share=connection is not None
            )
            hidden = row and (
                row.get("deleted_for_everyone_at") is not None
                or row.get("deleted_for_sender_at") is not None
                and row.get("sender_user_id") == viewer
                or row.get("deleted_for_recipient_at") is not None
                and row.get("sender_user_id") != viewer
            )
            if not row or hidden:
                raise DirectMessagesError(
                    "DIRECT_MESSAGE_NOT_FOUND", "Message was not found.", status_code=404
                )
            _, metadata = _opened_message_content(self._cipher.open(row))
            if not metadata:
                raise DirectMessagesError(
                    "DIRECT_MESSAGE_ATTACHMENT_NOT_FOUND",
                    "Attachment was not found.",
                    status_code=404,
                )
            stored = self._execute_one(
                """SELECT ciphertext, iv, size_bytes FROM direct_message_attachments
                   WHERE message_id=CAST(:message_id AS UUID)""",
                {"message_id": message_key},
            )
            if not stored:
                raise DirectMessagesError(
                    "DIRECT_MESSAGE_ATTACHMENT_UNAVAILABLE",
                    "This attachment could not be opened. Please try again later.",
                    status_code=503,
                )
            content = self._cipher.open_attachment(
                {
                    **stored,
                    "conversation_id": conversation_key,
                    "message_id": message_key,
                    "sender_user_id": row["sender_user_id"],
                }
            )
            if len(content) != int(stored["size_bytes"]) or len(content) != metadata["size"]:
                raise DirectMessagesError(
                    "DIRECT_MESSAGE_ATTACHMENT_UNAVAILABLE",
                    "This attachment could not be opened. Please try again later.",
                    status_code=503,
                )
            return {"content": content, "mimeType": metadata["mimeType"], "name": metadata["name"]}

    def delete_conversation(self, viewer_user_id: str, conversation_id: str) -> dict[str, Any]:
        """Hide existing history for this participant; preserve the peer's copy.

        Sends take the same conversation lock before inserting. A send ordered
        after this transaction remains visible and can restore the inbox row.
        """
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        try:
            with self._transaction():
                conversation = self._execute_one(
                    """SELECT id FROM conversations
                    WHERE id = CAST(:conversation_id AS UUID)
                      AND :viewer_user_id IN (participant_a_user_id, participant_b_user_id)
                    FOR UPDATE""",
                    {"viewer_user_id": viewer, "conversation_id": conversation_key},
                )
                if not conversation:
                    raise DirectMessagesError(
                        "DIRECT_MESSAGE_CONVERSATION_NOT_FOUND",
                        "Conversation was not found.",
                        status_code=404,
                    )
                self._execute_one(
                    """WITH hidden AS (
                      UPDATE messages SET
                        deleted_for_sender_at = CASE WHEN sender_user_id = :viewer_user_id
                          THEN COALESCE(deleted_for_sender_at, clock_timestamp())
                          ELSE deleted_for_sender_at END,
                        deleted_for_recipient_at = CASE WHEN sender_user_id <> :viewer_user_id
                          THEN COALESCE(deleted_for_recipient_at, clock_timestamp())
                          ELSE deleted_for_recipient_at END
                      WHERE conversation_id = CAST(:conversation_id AS UUID)
                        AND CASE WHEN sender_user_id = :viewer_user_id
                          THEN deleted_for_sender_at ELSE deleted_for_recipient_at END IS NULL
                      RETURNING id
                    ) SELECT count(*) AS hidden_count FROM hidden""",
                    {"viewer_user_id": viewer, "conversation_id": conversation_key},
                )
        except DirectMessagesError:
            raise
        except Exception as exc:  # noqa: BLE001 - keep database details private
            logger.exception("direct_messages.delete_chat_failed error=%s", type(exc).__name__)
            raise DirectMessagesError(
                "DIRECT_MESSAGE_DELETE_FAILED",
                "Chat could not be deleted. Please try again.",
                status_code=503,
            ) from exc
        try:
            self._event_notifier(
                viewer,
                {
                    "type": "direct_message",
                    "message_id": f"direct-message-conversation-delete:{uuid.uuid4()}",
                    "conversation_id": conversation_key,
                    "action": "conversation_deleted",
                },
            )
            self._event_notifier(viewer, {"type": "feed_changed", "reason": "history_mutated"})
        except Exception as exc:  # noqa: BLE001 - committed state is authoritative
            logger.warning("direct_messages.delete_chat_event_failed error=%s", type(exc).__name__)
        return {"conversationId": conversation_key, "deleted": True, "scope": "me"}

    def list_conversations(
        self,
        viewer_user_id: str,
        *,
        limit: int = 100,
        cursor: str | None = None,
        inbox_filter: str = "all",
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        if inbox_filter not in {"all", "unread", "favorites", "archived"}:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_FILTER_INVALID",
                "Choose All, Unread, Favorites, or Archived.",
                status_code=422,
            )
        bounded_limit = max(1, min(int(limit or 100), 100))
        position = (
            _decode_inbox_cursor(viewer, cursor, inbox_filter=inbox_filter)
            if cursor is not None
            else None
        )
        rows = self._execute_many(
            """
            SELECT
              conversation.id,
              conversation.participant_a_user_id,
              conversation.participant_b_user_id,
              conversation.created_at,
              conversation.last_message_at,
              COALESCE(preferences.favorite, FALSE) AS favorite,
              COALESCE(preferences.muted, FALSE) AS muted,
              preferences.pinned_at AS pinned_at,
              preferences.archived_at AS archived_at,
              peer_profile.public_person_ref AS peer_person_ref,
              peer_identity.display_name AS peer_display_name,
              COALESCE(peer_identity.custom_photo_url, peer_identity.photo_url) AS peer_photo_url,
              latest.id AS latest_message_id,
              latest.conversation_id AS latest_conversation_id,
              latest.sender_user_id AS latest_sender_user_id,
              latest.content_ciphertext AS latest_content_ciphertext,
              latest.content_iv AS latest_content_iv,
              latest.content_algorithm AS latest_content_algorithm,
              latest.created_at AS latest_created_at,
              latest.read_at AS latest_read_at,
              latest.delivered_at AS latest_delivered_at,
              latest.edited_at AS latest_edited_at,
              latest.deleted_for_everyone_at AS latest_deleted_for_everyone_at,
              COALESCE(unread.unread_count, 0) AS unread_count,
              EXISTS (
                SELECT 1 FROM connections connection
                WHERE connection.status = 'active'
                  AND connection.user_a_id = LEAST(
                    conversation.participant_a_user_id, conversation.participant_b_user_id
                  )
                  AND connection.user_b_id = GREATEST(
                    conversation.participant_a_user_id, conversation.participant_b_user_id
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM direct_message_blocks block
                    WHERE (block.blocker_user_id = conversation.participant_a_user_id
                           AND block.blocked_user_id = conversation.participant_b_user_id)
                       OR (block.blocker_user_id = conversation.participant_b_user_id
                           AND block.blocked_user_id = conversation.participant_a_user_id)
                  )
              ) AS can_send
            FROM conversations conversation
            LEFT JOIN direct_message_conversation_preferences preferences
              ON preferences.conversation_id = conversation.id AND preferences.user_id = :viewer_user_id
            LEFT JOIN actor_profiles peer_profile
              ON peer_profile.user_id = CASE
                WHEN conversation.participant_a_user_id = :viewer_user_id
                THEN conversation.participant_b_user_id
                ELSE conversation.participant_a_user_id
              END
            LEFT JOIN actor_identity_cache peer_identity
              ON peer_identity.user_id = peer_profile.user_id
            LEFT JOIN LATERAL (
              SELECT id, conversation_id, sender_user_id, content_ciphertext,
                     content_iv, content_algorithm, created_at, read_at, delivered_at, edited_at,
                     deleted_for_everyone_at
              FROM messages
              WHERE conversation_id = conversation.id
                AND NOT (
                  (sender_user_id = :viewer_user_id AND deleted_for_sender_at IS NOT NULL)
                  OR (sender_user_id <> :viewer_user_id AND deleted_for_recipient_at IS NOT NULL)
                )
              ORDER BY created_at DESC, id DESC
              LIMIT 1
            ) latest ON TRUE
            LEFT JOIN LATERAL (
              SELECT COUNT(*)::INTEGER AS unread_count
              FROM messages unread_message
              WHERE unread_message.conversation_id = conversation.id
                AND unread_message.sender_user_id <> :viewer_user_id
                AND unread_message.read_at IS NULL
                AND unread_message.deleted_for_everyone_at IS NULL
                AND unread_message.deleted_for_recipient_at IS NULL
            ) unread ON TRUE
            WHERE :viewer_user_id IN (
              conversation.participant_a_user_id,
              conversation.participant_b_user_id
            )
              AND latest.id IS NOT NULL
              AND (:inbox_filter <> 'unread' OR COALESCE(unread.unread_count, 0) > 0)
              AND (:inbox_filter <> 'favorites' OR COALESCE(preferences.favorite, FALSE))
              AND (:inbox_filter <> 'archived' OR preferences.archived_at IS NOT NULL)
              AND (
                CAST(:cursor_time AS TIMESTAMPTZ) IS NULL
                OR (COALESCE(conversation.last_message_at, conversation.created_at), conversation.id)
                   < (CAST(:cursor_time AS TIMESTAMPTZ), CAST(:cursor_id AS UUID))
              )
            ORDER BY COALESCE(conversation.last_message_at, conversation.created_at) DESC,
                     conversation.id DESC
            LIMIT :limit
            """,
            {
                "viewer_user_id": viewer,
                "inbox_filter": inbox_filter,
                "limit": bounded_limit + 1,
                "cursor_time": position[0] if position else None,
                "cursor_id": position[1] if position else None,
            },
        )
        has_more = len(rows) > bounded_limit
        rows = rows[:bounded_limit]
        items: list[dict[str, Any]] = []
        for row in rows:
            conversation = self._public_conversation(self._conversation_projection(row, viewer))
            latest = None
            if row.get("latest_message_id"):
                latest = self._message_projection(
                    {
                        "id": row.get("latest_message_id"),
                        "conversation_id": row.get("latest_conversation_id"),
                        "sender_user_id": row.get("latest_sender_user_id"),
                        "content_ciphertext": row.get("latest_content_ciphertext"),
                        "content_iv": row.get("latest_content_iv"),
                        "content_algorithm": row.get("latest_content_algorithm"),
                        "created_at": row.get("latest_created_at"),
                        "read_at": row.get("latest_read_at"),
                        "delivered_at": row.get("latest_delivered_at"),
                        "edited_at": row.get("latest_edited_at"),
                        "deleted_for_everyone_at": row.get("latest_deleted_for_everyone_at"),
                    },
                    viewer,
                )
            items.append(
                {
                    **conversation,
                    "latestMessage": latest,
                    "unreadCount": int(row.get("unread_count") or 0),
                    "favorite": row.get("favorite") is True,
                }
            )
        self._attach_answer_request_presentations(
            viewer,
            [
                item["latestMessage"]
                for item in items
                if isinstance(item.get("latestMessage"), dict)
            ],
        )
        unread = self._execute_one(
            """
            SELECT COUNT(*)::INTEGER AS unread_count
            FROM messages message
            JOIN conversations conversation ON conversation.id = message.conversation_id
            WHERE :viewer_user_id IN (
              conversation.participant_a_user_id,
              conversation.participant_b_user_id
            )
              AND message.sender_user_id <> :viewer_user_id
              AND message.read_at IS NULL
              AND message.deleted_for_everyone_at IS NULL
              AND message.deleted_for_recipient_at IS NULL
            """,
            {"viewer_user_id": viewer},
        )
        return {
            "items": items,
            "unreadCount": int((unread or {}).get("unread_count") or 0),
            "nextCursor": _encode_inbox_cursor(viewer, rows[-1], inbox_filter=inbox_filter)
            if has_more
            else None,
            **({"filter": inbox_filter} if inbox_filter != "all" else {}),
        }

    _OPAQUE_SHARE_PREFIXES = (
        "[answer-request:",
        "[info-request:",
        "[location-share:",
        "[wallet-request:",
        "[wallet-card:",
        "hushh-wallet-card:v1:",
        "hushh-advisor-review:v1:",
        "hushh-finance:v1:",
    )

    def _attach_answer_request_presentations(
        self,
        viewer: str,
        messages: list[dict[str, Any]],
    ) -> None:
        """Batch-hydrate participant-visible answer request metadata on message payloads."""
        refs: list[tuple[dict[str, Any], str]] = []
        seen_ids: list[str] = []
        seen_set: set[str] = set()
        for message in messages:
            if not isinstance(message, dict) or message.get("deletedForEveryoneAt"):
                continue
            content = str(message.get("content") or "").strip()
            match = _ANSWER_REQUEST_REF_RE.fullmatch(content)
            if not match:
                continue
            req_id = match.group(1).lower()
            refs.append((message, req_id))
            if req_id not in seen_set:
                seen_set.add(req_id)
                seen_ids.append(req_id)
        if not seen_ids:
            return
        try:
            rows = self._execute_many(
                PARTICIPANT_PRESENTATIONS,
                {"requests": seen_ids, "user": viewer},
            )
        except Exception:
            return
        by_id: dict[str, dict[str, Any]] = {}
        for row in rows:
            req_id = str(row.get("request_id") or "").lower()
            if not req_id:
                continue
            by_id[req_id] = answer_request_presentation(row, viewer, request_id=req_id)
        for message, req_id in refs:
            presentation = by_id.get(req_id)
            if presentation is not None:
                message["requestPresentation"] = presentation

    def search_conversations(
        self,
        viewer_user_id: str,
        *,
        query: str,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Search decrypted human plaintext messages across the viewer's conversations."""
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        needle = str(query or "").strip().lower()
        bounded_limit = max(1, min(int(limit or 50), 100))
        if not needle:
            return {"conversationIds": [], "snippets": {}}
        rows = self._execute_many(
            """
            SELECT
              message.id,
              message.conversation_id,
              message.sender_user_id,
              message.content_ciphertext,
              message.content_iv,
              message.content_algorithm,
              message.created_at,
              message.read_at,
              message.delivered_at,
              message.edited_at,
              message.deleted_for_everyone_at
            FROM messages message
            JOIN conversations conversation ON conversation.id = message.conversation_id
            LEFT JOIN direct_message_conversation_preferences preferences
              ON preferences.conversation_id = conversation.id
             AND preferences.user_id = :viewer_user_id
            WHERE :viewer_user_id IN (
              conversation.participant_a_user_id,
              conversation.participant_b_user_id
            )
              AND message.deleted_for_everyone_at IS NULL
              AND (
                (message.sender_user_id = :viewer_user_id AND message.deleted_for_sender_at IS NULL)
                OR (message.sender_user_id <> :viewer_user_id AND message.deleted_for_recipient_at IS NULL)
              )
              AND (
                preferences.cleared_before_at IS NULL
                OR message.created_at > preferences.cleared_before_at
              )
            ORDER BY message.created_at DESC, message.id DESC
            LIMIT 2500
            """,
            {"viewer_user_id": viewer},
        )
        matched_ids: list[str] = []
        snippets: dict[str, str] = {}
        seen: set[str] = set()
        for row in rows:
            conv_id = str(row.get("conversation_id") or "")
            if not conv_id or conv_id in seen:
                continue
            projected = self._message_projection(row, viewer)
            content = str(projected.get("content") or "").strip()
            if not content:
                continue
            lowered = content.lower()
            if any(lowered.startswith(prefix) for prefix in self._OPAQUE_SHARE_PREFIXES):
                continue
            if needle in lowered:
                seen.add(conv_id)
                matched_ids.append(conv_id)
                snippets[conv_id] = content[:160]
                if len(matched_ids) >= bounded_limit:
                    break
        return {"conversationIds": matched_ids, "snippets": snippets}

    def list_messages(
        self,
        viewer_user_id: str,
        conversation_id: str,
        *,
        before: str | None = None,
        limit: int = DEFAULT_MESSAGE_PAGE_SIZE,
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        bounded_limit = max(1, min(int(limit or DEFAULT_MESSAGE_PAGE_SIZE), MAX_MESSAGE_PAGE_SIZE))
        if before is not None:
            before = self._normalize_message_id(before)
        conversation_row = self._conversation_for_participant(viewer, conversation_key)
        if not conversation_row:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_CONVERSATION_NOT_FOUND",
                "Conversation was not found.",
                status_code=404,
            )
        rows = self._execute_many(
            """
            SELECT
              message.id,
              message.conversation_id,
              message.sender_user_id,
              message.content_ciphertext,
              message.content_iv,
              message.content_algorithm,
              message.created_at,
              message.read_at,
              message.delivered_at,
              message.edited_at,
              message.reply_to_message_id,
              message.deleted_for_sender_at,
              message.deleted_for_recipient_at,
              message.deleted_for_everyone_at,
              reply.sender_user_id AS reply_sender_user_id,
              reply.content_ciphertext AS reply_content_ciphertext,
              reply.content_iv AS reply_content_iv,
              reply.content_algorithm AS reply_content_algorithm,
              reply.deleted_for_everyone_at AS reply_deleted_for_everyone_at,
              (
                (reply.sender_user_id = :viewer_user_id AND reply.deleted_for_sender_at IS NOT NULL)
                OR (reply.sender_user_id <> :viewer_user_id AND reply.deleted_for_recipient_at IS NOT NULL)
              ) AS reply_hidden_for_viewer,
              COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'emoji', reaction_summary.emoji,
                      'count', reaction_summary.count,
                      'reactedByViewer', reaction_summary.reacted_by_viewer
                    )
                    ORDER BY reaction_summary.emoji
                  )
                  FROM (
                    SELECT
                      reaction.emoji,
                      COUNT(*)::INTEGER AS count,
                      BOOL_OR(reaction.user_id = :viewer_user_id) AS reacted_by_viewer
                    FROM direct_message_reactions reaction
                    WHERE reaction.message_id = message.id
                    GROUP BY reaction.emoji
                  ) AS reaction_summary
                ),
                '[]'::JSONB
              ) AS reactions
            FROM messages message
            LEFT JOIN messages reply ON reply.id = message.reply_to_message_id
            WHERE message.conversation_id = CAST(:conversation_id AS UUID)
              AND NOT (
                (message.sender_user_id = :viewer_user_id AND message.deleted_for_sender_at IS NOT NULL)
                OR (message.sender_user_id <> :viewer_user_id AND message.deleted_for_recipient_at IS NOT NULL)
              )
              AND (
                CAST(:before_message_id AS UUID) IS NULL
                OR (message.created_at, message.id) < (
                  SELECT previous.created_at, previous.id
                  FROM messages previous
                  WHERE previous.id = CAST(:before_message_id AS UUID)
                    AND previous.conversation_id = CAST(:conversation_id AS UUID)
                )
              )
            ORDER BY message.created_at DESC, message.id DESC
            LIMIT :limit
            """,
            {
                "conversation_id": conversation_key,
                "before_message_id": before,
                "viewer_user_id": viewer,
                "limit": bounded_limit,
            },
        )
        # The index wants DESC (newest first); bubbles want chronological order.
        rows.reverse()
        messages = [self._message_projection(row, viewer) for row in rows]
        self._attach_answer_request_presentations(viewer, messages)
        conversation = self._public_conversation(
            self._conversation_projection(conversation_row, viewer)
        )
        return {
            "conversation": conversation,
            "items": messages,
            "nextBefore": messages[0]["id"] if len(messages) == bounded_limit else None,
            "canSend": conversation["canSend"],
            "disconnectedNotice": conversation["disconnectedNotice"],
        }

    def mark_as_read(
        self, viewer_user_id: str, conversation_id: str, *, through_message_id: str | None = None
    ) -> dict[str, Any]:
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        conversation_row = self._conversation_for_participant(viewer, conversation_key)
        if not conversation_row:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_CONVERSATION_NOT_FOUND",
                "Conversation was not found.",
                status_code=404,
            )
        through = None
        with self._transaction():
            if through_message_id is not None:
                try:
                    through_message_id = str(uuid.UUID(through_message_id))
                except (ValueError, TypeError, AttributeError) as exc:
                    raise DirectMessagesError(
                        "DIRECT_MESSAGE_INVALID_ID",
                        "Message could not be verified.",
                        status_code=422,
                    ) from exc
                through = self._execute_one(
                    "SELECT created_at FROM messages WHERE id=CAST(:message_id AS UUID) AND conversation_id=CAST(:conversation_id AS UUID)",
                    {"message_id": through_message_id, "conversation_id": conversation_key},
                )
                if not through:
                    raise DirectMessagesError(
                        "DIRECT_MESSAGE_CONVERSATION_NOT_FOUND",
                        "Message was not found.",
                        status_code=404,
                    )
            updated = self._execute_many(
                """
                UPDATE messages
                SET read_at = clock_timestamp(),
                    delivered_at = COALESCE(delivered_at, statement_timestamp())
                WHERE conversation_id = CAST(:conversation_id AS UUID)
                  AND sender_user_id <> :viewer_user_id
                  AND read_at IS NULL
                  AND deleted_for_everyone_at IS NULL
                  AND deleted_for_recipient_at IS NULL
                  AND (CAST(:through_message_id AS UUID) IS NULL OR (created_at, id) <= (
                    SELECT boundary.created_at, boundary.id FROM messages boundary
                    WHERE boundary.id=CAST(:through_message_id AS UUID)
                      AND boundary.conversation_id=CAST(:conversation_id AS UUID)
                  ))
                RETURNING id, read_at, created_at
                """,
                {
                    "conversation_id": conversation_key,
                    "viewer_user_id": viewer,
                    "through_message_id": through_message_id,
                },
            )
        if updated:
            self._notify_message_action(
                {
                    **conversation_row,
                    "id": str(updated[0]["id"]),
                    "conversation_id": conversation_key,
                }
            )
        frontier_at = through["created_at"] if through else None
        frontier_id = through_message_id or ""
        if not through and updated:
            latest = max(updated, key=lambda row: (row["created_at"], str(row["id"])))
            frontier_at, frontier_id = latest["created_at"], str(latest["id"])
        sync = {}
        if self._transaction_connection is None:
            from hushh_mcp.services.chat_notification_state import sync_chat_read

            sync = sync_chat_read(
                viewer,
                conversation=conversation_key,
                read_at=frontier_at,
                message_id=frontier_id,
                db=self.db,
            )
        return {
            **sync,
            "readCount": len(updated),
            "readAt": _iso(updated[0].get("read_at")) if updated else None,
            **(
                {"readThroughCreatedAt": _iso(frontier_at), "readThroughMessageId": frontier_id}
                if frontier_at
                else {}
            ),
        }

    def acknowledge_delivery(
        self, viewer_user_id: str, conversation_id: str, *, message_ids: list[str]
    ) -> dict[str, Any]:
        """Recipient acknowledgment after an authenticated client received the bodies.

        The durable timestamp belongs to the existing message row; NOTIFY is
        only a replaceable doorbell, not delivery authority or a Redis budget.
        """
        viewer = self._normalize_user_id(viewer_user_id, field="viewerUserId")
        conversation_key = self._normalize_conversation_id(conversation_id)
        if not isinstance(message_ids, list) or not 1 <= len(message_ids) <= 100:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_INVALID_ID", "Choose received messages.", status_code=422
            )
        try:
            ids = list(dict.fromkeys(str(uuid.UUID(value)) for value in message_ids))
        except (ValueError, TypeError, AttributeError) as exc:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_INVALID_ID", "Messages could not be verified.", status_code=422
            ) from exc
        conversation = self._conversation_for_participant(viewer, conversation_key)
        if not conversation:
            raise DirectMessagesError(
                "DIRECT_MESSAGE_CONVERSATION_NOT_FOUND",
                "Conversation was not found.",
                status_code=404,
            )
        with self._transaction():
            received = self._execute_many(
                """SELECT id FROM messages
                   WHERE conversation_id=CAST(:conversation_id AS UUID)
                     AND id=ANY(CAST(:message_ids AS UUID[])) AND sender_user_id<>:viewer_user_id
                     AND deleted_for_recipient_at IS NULL AND deleted_for_everyone_at IS NULL
                   FOR KEY SHARE""",
                {"conversation_id": conversation_key, "message_ids": ids, "viewer_user_id": viewer},
            )
            if len(received) != len(ids):
                raise DirectMessagesError(
                    "DIRECT_MESSAGE_CONVERSATION_NOT_FOUND",
                    "Messages were not found.",
                    status_code=404,
                )
            updated = self._execute_many(
                """UPDATE messages SET delivered_at=clock_timestamp()
                   WHERE conversation_id=CAST(:conversation_id AS UUID)
                     AND id=ANY(CAST(:message_ids AS UUID[])) AND sender_user_id<>:viewer_user_id
                     AND delivered_at IS NULL AND deleted_for_recipient_at IS NULL AND deleted_for_everyone_at IS NULL
                   RETURNING id, delivered_at""",
                {"conversation_id": conversation_key, "message_ids": ids, "viewer_user_id": viewer},
            )
        if updated:
            self._notify_message_action(
                {**conversation, "id": str(updated[0]["id"]), "conversation_id": conversation_key}
            )
        return {
            "deliveredCount": len(updated),
            "deliveredAt": _iso(updated[0]["delivered_at"]) if updated else None,
        }


__all__ = [
    "DEFAULT_MESSAGE_PAGE_SIZE",
    "DIRECT_MESSAGE_ALGORITHM",
    "DIRECT_MESSAGE_KEY_ENV",
    "MAX_DIRECT_MESSAGE_LENGTH",
    "DirectMessageCipher",
    "DirectMessagesError",
    "DirectMessagesService",
]
