"""Push delivery to the One desktop app, which cannot receive FCM.

A desktop message waits in ``desktop_push_inbox``. The app is then told to look
through a signal channel that carries a random value and nothing else: no user,
no type and no count. The app reads its inbox from One with its own credential.

The channel is any address that streams server-sent events. Only
``signal_address`` and ``_signal`` know that it is Firebase Realtime Database
today, so replacing it does not change the app.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import secrets
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from sqlalchemy import text

logger = logging.getLogger(__name__)

# The same limits FCM applies to an offline device.
MAX_TTL_SECONDS = 28 * 86400
MAX_PENDING = 100
SIGNAL_DATABASE_URL_ENV = "DESKTOP_SIGNAL_DATABASE_URL"


@dataclass(frozen=True)
class DesktopPush:
    """What ``build_push_message`` returns for a desktop installation.

    A newer message replaces an unread one with the same ``slot``.
    """

    token: str
    slot: str
    title: str
    body: str
    data: dict[str, str]
    ttl_seconds: int = MAX_TTL_SECONDS


def _digest(purpose: str, value: str) -> str:
    raw = hashlib.sha256(f"hussh-desktop-{purpose}:{value}".encode()).digest()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def token_for_credential(credential: str) -> str:
    """The app keeps the credential. One stores only this hash of it."""
    return "desktop:" + _digest("push", credential)


def signal_address(token: str) -> str | None:
    """Address the app listens to, or None while no channel is configured."""
    base = os.getenv(SIGNAL_DATABASE_URL_ENV, "").strip()
    if not base:
        return None
    parts = urlsplit(base)
    path = f"/desktop_signals/{_digest('signal', token)}.json"
    return urlunsplit((parts.scheme, parts.netloc, path, parts.query, ""))


def _signal(token: str) -> None:
    base = os.getenv(SIGNAL_DATABASE_URL_ENV, "").strip()
    if not base:
        return
    try:
        from firebase_admin import db as realtime

        from api.utils.firebase_admin import ensure_firebase_admin

        if ensure_firebase_admin()[0]:
            realtime.reference(f"/desktop_signals/{_digest('signal', token)}", url=base).set(
                secrets.token_hex(8)
            )
    except Exception as exc:
        # The message is already stored, and the app also checks on its own.
        logger.warning("desktop_push.signal_failed error_type=%s", type(exc).__name__)


def deliver(message: DesktopPush, db: Any = None) -> None:
    """Store the message, then tell the app to look. Raises if it was not stored."""
    if message.ttl_seconds <= 0:
        return
    from db.db_client import get_db

    with (db or get_db()).engine.begin() as conn:
        conn.execute(
            text("""DELETE FROM desktop_push_inbox WHERE id IN (SELECT id FROM desktop_push_inbox
            WHERE expires_at<now() ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)""")
        )
        conn.execute(
            text("""INSERT INTO desktop_push_inbox(token,slot,message,expires_at)
            VALUES(:token,:slot,CAST(:message AS JSONB),now()+make_interval(secs=>:ttl))
            ON CONFLICT(token,slot) DO UPDATE SET message=EXCLUDED.message,
              expires_at=EXCLUDED.expires_at,id=EXCLUDED.id"""),
            {
                "token": message.token,
                "slot": message.slot,
                "message": json.dumps(
                    {"title": message.title, "body": message.body, "data": message.data}
                ),
                "ttl": min(message.ttl_seconds, MAX_TTL_SECONDS),
            },
        )
        conn.execute(
            text("""DELETE FROM desktop_push_inbox WHERE token=:token AND id NOT IN
            (SELECT id FROM desktop_push_inbox WHERE token=:token ORDER BY id DESC LIMIT :keep)"""),
            {"token": message.token, "keep": MAX_PENDING},
        )
    _signal(message.token)


def send_push(messaging: Any, message: Any) -> None:
    """Send one built message on the transport its platform uses."""
    if isinstance(message, DesktopPush):
        deliver(message)
    else:
        messaging.send(message)


def read_inbox(credential: str, received: list[int], db: Any = None) -> dict[str, Any] | None:
    """Drop what the app already has and return the rest. None if it is not registered."""
    from db.db_client import get_db

    token = token_for_credential(credential)
    with (db or get_db()).engine.begin() as conn:
        if not conn.execute(
            text("SELECT 1 FROM user_push_installations WHERE token=:token AND platform='desktop'"),
            {"token": token},
        ).scalar():
            return None
        conn.execute(
            text("DELETE FROM desktop_push_inbox WHERE token=:token AND id=ANY(:received)"),
            {"token": token, "received": received},
        )
        rows = conn.execute(
            text("""SELECT id,message,
              CEIL(EXTRACT(EPOCH FROM expires_at-now()))::int AS seconds_left
            FROM desktop_push_inbox WHERE token=:token AND expires_at>now() ORDER BY id"""),
            {"token": token},
        ).mappings()
        items = [
            {
                "id": row["id"],
                "seconds_left": row["seconds_left"],
                **row["message"],
            }
            for row in rows
        ]
    return {"items": items, "signal": signal_address(token)}


def notify_call(call_id: str, *, ringing: bool, db: Any = None) -> None:
    """Ring the callee's desktop apps, or stop the ring. Never raises.

    Like the iPhone path this is an opaque hint. The page still reads the call
    from One and checks the caller's device before it answers.
    """
    try:
        from db.db_client import get_db
        from hushh_mcp.services.direct_calls_service import release_available
        from hushh_mcp.services.omnichannel_notification_engine import background_push_disabled
        from hushh_mcp.services.requester_identity import label_from_identity_row

        if background_push_disabled() or not release_available():
            return
        db = db or get_db()
        with db.engine.connect() as conn:
            rows = (
                conn.execute(
                    text("""SELECT p.token,c.callee_user_id,c.caller_user_id,c.state,
                      CEIL(EXTRACT(EPOCH FROM c.expires_at-now()))::int AS seconds_left,
                      n.display_name FROM direct_calls c
                    JOIN user_push_installations p
                      ON p.user_id=c.callee_user_id AND p.platform='desktop'
                    LEFT JOIN actor_identity_cache n ON n.user_id=c.caller_user_id
                    WHERE c.id=CAST(:id AS UUID)"""),
                    {"id": call_id},
                )
                .mappings()
                .all()
            )
        for row in rows:
            if ringing != (row["state"] == "ringing" and row["seconds_left"] > 0):
                continue
            caller = label_from_identity_row(
                {"user_id": row["caller_user_id"], "display_name": row["display_name"]},
                allow_email_handle=False,
                fallback="Someone",
            )
            deliver(
                DesktopPush(
                    token=row["token"],
                    # One slot for both, so the end of a call replaces its ring.
                    slot=f"call:{call_id}",
                    title=caller if ringing else "",
                    body="Incoming voice call" if ringing else "",
                    data={
                        "type": "incoming_call" if ringing else "call_ended",
                        "call_id": call_id,
                        "user_id": row["callee_user_id"],
                    },
                    # An app that was closed must not ring later, but it does need
                    # the end of a call it is ringing for now.
                    ttl_seconds=row["seconds_left"] if ringing else 60,
                ),
                db=db,
            )
    except Exception as exc:
        logger.warning("desktop_push.call_failed error_type=%s", type(exc).__name__)
