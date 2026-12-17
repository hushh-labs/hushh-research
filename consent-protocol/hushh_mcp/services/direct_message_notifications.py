"""Transactional direct-message outbox dispatcher; no plaintext persistence."""

import asyncio
import hashlib
import json
import logging
from contextlib import nullcontext

from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.services.chat_push_delivery import deliver_chat_push, seal_preview, thumbnail
from hushh_mcp.services.direct_message_route_cipher import DirectMessageRouteCipher
from hushh_mcp.services.direct_messages_service import DirectMessageCipher, _opened_message_content


def _notification_preview_text(raw_content: str) -> str:
    """Decode stored direct-message envelopes into human-readable push text."""
    body, attachment = _opened_message_content(raw_content)
    if body.strip():
        return body[:160]
    if attachment:
        if attachment.get("mimeType") == "audio/wav" or attachment.get("kind") == "audio":
            return "Voice message"
        kind = attachment.get("kind")
        if kind == "photo":
            return "Photo"
        if kind == "video":
            return "Video"
        name = str(attachment.get("name") or "").strip()
        return (name or "Attachment")[:160]
    return body[:160]


def _push_preview_text(source, is_wallet_request: bool) -> str:
    if is_wallet_request:
        return "A connection requested access to a card"
    return _notification_preview_text(DirectMessageCipher().open(dict(source)))


logger = logging.getLogger(__name__)
_wakeup: asyncio.Event | None = None
_grace_wakeup: asyncio.TimerHandle | None = None


def _wallet_request_status(conn, message: str, sender: str, recipient: str):
    """Classify by the authoritative request row, never by message text."""
    return conn.execute(
        text("""SELECT CASE WHEN status='pending' AND expires_at<=now() THEN 'expired'
                            ELSE status END FROM wallet_card_requests
                WHERE message_id=CAST(:message AS uuid) AND requester_user_id=:sender
                  AND target_user_id=:recipient"""),
        {"message": message, "sender": sender, "recipient": recipient},
    ).scalar()


def wake_direct_message_push_worker() -> None:
    """Reuse the commit doorbell; preserve the outbox's two-second read grace."""
    global _grace_wakeup
    if _wakeup is None:
        return
    _wakeup.set()
    # A commit arrives before migration 290's initial due_at. One bounded
    # timer per process sweeps again when that grace ends, not five seconds
    # later. Bursts never allocate one timer per recipient/message.
    if _grace_wakeup is None:

        def grace_elapsed() -> None:
            global _grace_wakeup
            _grace_wakeup = None
            if _wakeup is not None:
                _wakeup.set()

        _grace_wakeup = asyncio.get_running_loop().call_later(2, grace_elapsed)


def dispatch_direct_message_pushes() -> int:
    db = get_db()
    processed = 0
    wallet_requests_installed = None
    for _ in range(20):
        with db.engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE direct_message_push_outbox SET status = 'failed' WHERE status IN ('pending','leased') AND attempts >= 5 AND due_at <= now()"
                )
            )
            row = (
                conn.execute(
                    text("""
              WITH due AS (SELECT message_id FROM direct_message_push_outbox
                WHERE status IN ('pending','leased') AND attempts < 5 AND due_at <= now()
                ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
              UPDATE direct_message_push_outbox o SET status='leased', attempts=attempts+1,
                due_at=now()+interval '60 seconds' FROM due WHERE o.message_id=due.message_id
              RETURNING o.*
            """)
                )
                .mappings()
                .first()
            )
        if not row:
            break
        processed += 1
        with db.engine.begin() as conn:
            if wallet_requests_installed is None:
                wallet_requests_installed = bool(
                    conn.execute(text("SELECT to_regclass('public.wallet_card_requests')")).scalar()
                )
            source = (
                conn.execute(
                    text(
                        """
              SELECT m.*, NULLIF(i.display_name, m.sender_user_id) AS sender_name,
                COALESCE(i.custom_photo_url, i.photo_url) AS sender_photo
              FROM messages m JOIN conversations c ON c.id=m.conversation_id
              JOIN connections edge ON edge.user_a_id=c.participant_a_user_id
                AND edge.user_b_id=c.participant_b_user_id AND edge.status='active'
              LEFT JOIN actor_identity_cache i ON i.user_id=m.sender_user_id
              WHERE m.id=:message AND m.read_at IS NULL
                AND m.deleted_for_everyone_at IS NULL AND m.deleted_for_recipient_at IS NULL
                AND m.created_at > now() - interval '1 day'
                AND :user IN (c.participant_a_user_id,c.participant_b_user_id)
                AND :user <> m.sender_user_id
                AND NOT EXISTS (SELECT 1 FROM direct_message_conversation_preferences p
                  WHERE p.user_id=:user AND p.conversation_id=c.id AND p.muted)
                AND NOT EXISTS (SELECT 1 FROM direct_message_blocks b
                  WHERE (b.blocker_user_id=m.sender_user_id AND b.blocked_user_id=:user)
                     OR (b.blocker_user_id=:user AND b.blocked_user_id=m.sender_user_id))
                AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones t
                  WHERE t.user_id_hash IN ('sha256:' || encode(digest(:user,'sha256'),'hex'),
                    'sha256:' || encode(digest(m.sender_user_id,'sha256'),'hex')))
            """
                    ),
                    {"message": row["message_id"], "user": row["recipient_user_id"]},
                )
                .mappings()
                .first()
            )
            wallet_status = (
                _wallet_request_status(
                    conn, str(row["message_id"]), source["sender_user_id"], row["recipient_user_id"]
                )
                if source and wallet_requests_installed
                else None
            )
        status = "suppressed"
        if source:
            message = str(row["message_id"])
            conversation = str(source["conversation_id"])
            context = f"direct:{conversation}:{message}"
            preview = None
            is_wallet_request = wallet_status is not None
            wallet_ineligible = is_wallet_request and wallet_status != "pending"

            def eligible(
                renew,
                connection=None,
                row=row,
                is_wallet_request=is_wallet_request,
                message=message,
                sender=source["sender_user_id"],
            ):
                nonlocal wallet_ineligible
                with (
                    nullcontext(connection) if connection is not None else db.engine.begin()
                ) as conn:
                    head = (
                        "UPDATE direct_message_push_outbox o SET due_at=now()+interval '60 seconds' FROM"
                        if renew
                        else "SELECT o.message_id FROM direct_message_push_outbox o,"
                    )
                    tail = " RETURNING o.message_id" if renew else ""
                    if (
                        is_wallet_request
                        and _wallet_request_status(conn, message, sender, row["recipient_user_id"])
                        != "pending"
                    ):
                        wallet_ineligible = True
                        return False
                    return bool(
                        conn.execute(
                            text(
                                head  # nosec B608 # Static SELECT/UPDATE variants share fixed authority predicates; values are bound.
                                + """ messages m, conversations c WHERE o.message_id=:message AND o.status='leased' AND o.attempts=:attempt
                      AND m.id=o.message_id AND m.read_at IS NULL AND c.id=m.conversation_id
                      AND m.deleted_for_everyone_at IS NULL AND m.deleted_for_recipient_at IS NULL
                      AND m.created_at>now()-interval '1 day'
                      AND NOT EXISTS (SELECT 1 FROM direct_message_conversation_preferences p
                        WHERE p.user_id=o.recipient_user_id AND p.conversation_id=c.id AND p.muted)
                      AND EXISTS (SELECT 1 FROM connections e WHERE e.user_a_id=c.participant_a_user_id AND e.user_b_id=c.participant_b_user_id AND e.status='active')
                      AND NOT EXISTS (SELECT 1 FROM direct_message_blocks b WHERE (b.blocker_user_id=m.sender_user_id AND b.blocked_user_id=o.recipient_user_id)
                        OR (b.blocker_user_id=o.recipient_user_id AND b.blocked_user_id=m.sender_user_id))
                      AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones t WHERE t.user_id_hash IN
                        ('sha256:' || encode(digest(o.recipient_user_id,'sha256'),'hex'), 'sha256:' || encode(digest(m.sender_user_id,'sha256'),'hex'))) """
                                + tail
                            ),
                            {"message": row["message_id"], "attempt": row["attempts"]},
                        ).scalar()
                    )

            def for_device(
                device, source=source, context=context, is_wallet_request=is_wallet_request
            ):
                nonlocal preview
                if not device.get("preview_public_key"):
                    return None
                if preview is None:
                    preview = {
                        "sender": str(source["sender_name"] or "Your connection")[:80],
                        "text": _push_preview_text(source, is_wallet_request),
                        "senderRef": hashlib.sha256(source["sender_user_id"].encode()).hexdigest(),
                        "avatar": thumbnail(source["sender_photo"]),
                    }
                    if len(json.dumps(preview, ensure_ascii=False).encode()) > 1700:
                        preview["avatar"] = ""
                return seal_preview(
                    device["preview_public_key"], str(device["preview_key_id"]), context, preview
                )

            route_token = (
                None
                if is_wallet_request
                else DirectMessageRouteCipher().seal(
                    row["recipient_user_id"], "conversation", conversation
                )
            )
            ok = not wallet_ineligible and deliver_chat_push(
                db,
                row["recipient_user_id"],
                event_id=f"direct-message:{message}",
                kind="wallet_card_request" if is_wallet_request else "direct_message",
                link="/" if is_wallet_request else f"/one/messages?token={route_token}",
                tag=f"direct-chat:{conversation}",
                context=context,
                data={
                    **({"route_token": route_token} if route_token else {}),
                    "conversation_id": conversation,
                    "direct_message_id": message,
                    "chat_sent_at": str(int(source["created_at"].timestamp() * 1000)),
                    "chat_expires_at": str(int(source["created_at"].timestamp()) + 86400),
                },
                preview_for=for_device,
                eligible=eligible,
            )
            status = (
                "suppressed"
                if wallet_ineligible
                else "sent"
                if ok
                else ("failed" if row["attempts"] >= 5 else "pending")
            )
        with db.engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE direct_message_push_outbox SET status=:status, due_at=now()+make_interval(secs=>:delay) WHERE message_id=:message AND status='leased' AND attempts=:attempt"
                ),
                {
                    "status": status,
                    "delay": 30 * 2 ** row["attempts"],
                    "message": row["message_id"],
                    "attempt": row["attempts"],
                },
            )
    return processed


async def run_direct_message_push_worker():
    global _wakeup, _grace_wakeup
    _wakeup = asyncio.Event()
    ready = False
    idle_delay = 1
    try:
        while True:
            _wakeup.clear()
            try:
                processed = await asyncio.to_thread(dispatch_direct_message_pushes)
                if processed >= 20:
                    continue  # Drain committed bursts without a poll between batches.
                delay = 1 if processed else idle_delay
                idle_delay = 1 if processed else min(5, idle_delay * 2)
                if not ready:
                    logger.info("direct_message.push_worker_ready max_idle_s=5")
                    ready = True
            except Exception as exc:
                logger.warning("direct_message.push_sweep_failed error_type=%s", type(exc).__name__)
                delay = idle_delay
                idle_delay = min(5, idle_delay * 2)
            try:
                await asyncio.wait_for(_wakeup.wait(), timeout=delay)
            except TimeoutError:
                pass
    finally:
        _wakeup = None
        if _grace_wakeup is not None:
            _grace_wakeup.cancel()
            _grace_wakeup = None
