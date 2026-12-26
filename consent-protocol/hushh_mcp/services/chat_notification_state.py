"""Unread presentation metadata; message stores remain the read authority."""

from __future__ import annotations

import logging
import time
from datetime import datetime
from hashlib import sha256

from db.db_client import get_db

logger = logging.getLogger(__name__)

_UNREAD = """
WITH unread AS (
  SELECT 'circle:' || m.circle_id::text AS thread_key
  FROM circle_chat_recipients r
  JOIN circle_chat_messages m ON m.id = r.message_id
  JOIN one_location_circles c ON c.id = m.circle_id AND c.status = 'active'
    AND NOT c.is_system AND c.system_kind IS NULL
  JOIN one_location_circle_memberships member ON member.circle_id = c.id
    AND member.user_id = r.recipient_user_id AND member.status = 'active'
    AND member.joined_at = r.membership_joined_at
  WHERE r.recipient_user_id = :user AND r.read_at IS NULL AND m.sender_user_id <> :user
    AND r.deleted_at IS NULL AND m.deleted_for_everyone_at IS NULL
  UNION ALL
  SELECT 'direct:' || m.conversation_id::text
  FROM messages m JOIN conversations c ON c.id = m.conversation_id
  WHERE :user IN (c.participant_a_user_id, c.participant_b_user_id)
    AND m.sender_user_id <> :user AND m.read_at IS NULL
    AND m.deleted_for_everyone_at IS NULL AND m.deleted_for_recipient_at IS NULL
)
SELECT count(*) AS badge_count,
  count(*) FILTER (WHERE thread_key = :thread) AS thread_count,
  floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS snapshot_at FROM unread
"""


def _read_unread_counts(user: str, thread: str = "", *, db=None) -> dict | None:
    rows = (db or get_db()).execute_raw(_UNREAD, {"user": user, "thread": thread}).data or []
    return rows[0] if rows else None


def unread_message_count(user: str, *, db=None) -> int:
    """Exact owner-scoped People and Circle count; unavailable is never zero."""
    counts = _read_unread_counts(user, db=db)
    if counts is None:
        raise RuntimeError("Unread message count is unavailable")
    return int(counts["badge_count"])


_FEED_UNREAD_SQL = """
SELECT count(*)::bigint AS badge_count
  FROM feed_events
 WHERE user_id = :user AND read_at IS NULL
"""


def alert_badge_count(user: str, *, db=None, conn=None) -> int:
    """Best-effort iOS app badge count for visible non-chat alerts.

    Computes max(1, unread_feed_count, unread_chat_count) so a new alert always
    surfaces a badge on the app icon without clobbering a higher real unread
    count down to 1. Savepoint-safe and resilient to partial test schemas.
    """
    uid = str(user or "").strip()
    if not uid:
        return 1
    feed_unread = 0
    chat_unread = 0
    if conn is not None:
        from sqlalchemy import text as sa_text

        try:
            with conn.begin_nested():
                val = conn.execute(sa_text(_FEED_UNREAD_SQL), {"user": uid}).scalar()
                if val is not None:
                    feed_unread = max(0, int(val))
        except Exception:
            feed_unread = 0
        try:
            with conn.begin_nested():
                row = conn.execute(sa_text(_UNREAD), {"user": uid, "thread": ""}).mappings().first()
                if row and row.get("badge_count") is not None:
                    chat_unread = max(0, int(row["badge_count"]))
        except Exception:
            chat_unread = 0
    else:
        target_db = db or get_db()
        try:
            rows = target_db.execute_raw(_FEED_UNREAD_SQL, {"user": uid}).data or []
            if rows and isinstance(rows[0], dict) and "badge_count" in rows[0]:
                feed_unread = max(0, int(rows[0]["badge_count"] or 0))
        except Exception:
            feed_unread = 0
        try:
            counts = _read_unread_counts(uid, db=target_db)
            if counts and isinstance(counts, dict) and "badge_count" in counts:
                chat_unread = max(0, int(counts["badge_count"] or 0))
        except Exception:
            chat_unread = 0
    return max(1, min(9999, max(feed_unread, chat_unread)))


def chat_notification_counts(user: str, thread: str = "", *, db=None) -> dict[str, str]:
    owner = {"chat_owner": sha256(user.encode()).hexdigest()}
    try:
        counts = _read_unread_counts(user, thread, db=db)
        if counts is None:
            return owner
        return {
            **owner,
            "chat_badge_count": str(min(9999, int(counts["badge_count"]))),
            "chat_unread_count": str(min(9999, int(counts["thread_count"]))),
            "chat_badge_version": str(counts.get("snapshot_at") or int(time.time() * 1000)),
        }
    except Exception as exc:
        # Notification enrichment must never roll back a committed message/read.
        logger.warning("chat.push_counts_unavailable error_type=%s", type(exc).__name__)
        return owner


def sync_chat_read(
    user: str,
    *,
    circle: str = "",
    conversation: str = "",
    sequence: int = 0,
    read_at: datetime | None = None,
    message_id: str = "",
    db=None,
) -> dict:
    from hushh_mcp.services.push_notifications import send_user_data_push

    thread = f"circle:{circle}" if circle else f"direct:{conversation}"
    counts = chat_notification_counts(user, thread, db=db)
    send_user_data_push(
        user,
        notification_type="location_circle_chat_read" if circle else "direct_message_read",
        title="",
        body="",
        deep_link="/one/connect" if circle else "/one/messages",
        notification_tag=f"circle-chat:{circle}" if circle else f"direct-chat:{conversation}",
        notification_category="ONE_MESSAGES",
        show_alert=False,
        include_user_id=False,
        platforms=frozenset({"ios", "android"}),
        data={
            **counts,
            **({"chat_read_before": str(int(read_at.timestamp() * 1000) - 1)} if read_at else {}),
            **(
                {
                    "chat_read_message_id": f"location_circle_message:{message_id}"
                    if circle
                    else f"direct-message:{message_id}"
                }
                if message_id
                else {}
            ),
            "sync_only": "true",
            **(
                {"circle_id": circle, "chat_sequence": str(sequence)}
                if circle
                else {"conversation_id": conversation}
            ),
        },
    )
    return (
        {
            "chatBadgeCount": int(counts["chat_badge_count"]),
            "chatBadgeVersion": int(counts.get("chat_badge_version", "0")),
        }
        if "chat_badge_count" in counts
        else {}
    )
