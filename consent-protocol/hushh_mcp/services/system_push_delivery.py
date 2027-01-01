"""Source-bound system alerts for SMS, Location and relationship transitions.

Postgres is the delivery authority. NOTIFY is only a latency aid; leased rows
survive restarts and successful installations are never retried for a peer's
failure. Provider acceptance does not establish receipt, sound or a read.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import uuid
from typing import cast
from urllib.parse import urlencode

from sqlalchemy import text

from api.utils.fcm_messages import build_push_message
from db.db_client import get_db
from hushh_mcp.services.desktop_push import send_push
from hushh_mcp.services.push_tokens_service import (
    LEGACY_REGISTRY_OWNER_FILTER,
    PUSH_TOKEN_REGISTRY_SQL,
    remove_stale_push_token,
)
from hushh_mcp.services.scheduled_run_notice import (
    NOTICE_KIND,
    NOTICE_TYPE,
    scheduled_run_notice_source,
)

logger = logging.getLogger(__name__)
_wakeup: asyncio.Event | None = None

_SOURCE_TYPES = {
    "calendar_email_follow_up": ("calendar_email_followup", "followup_request_id"),
    "location_share_created": ("share", "grant_id"),
    "location_access_request": ("location_request", "request_id"),
    "location_circle_member_added": ("circle_member", "circle_id"),
    "location_sms_contact_added": ("circle_member", "circle_id"),
    "connection_request": ("connection_request", "request_id"),
    "answer_request_received": ("answer_request", "request_id"),
}
SYSTEM_PUSH_NOTIFICATION_TYPES = frozenset(_SOURCE_TYPES) | {NOTICE_TYPE}


def durable_push_event_id(user_id: str, notification_type: str, data: dict) -> str | None:
    source = _SOURCE_TYPES.get(notification_type)
    if not source or not data.get(source[1]):
        return None
    try:
        source_id = str(uuid.UUID(str(data[source[1]])))
    except ValueError:
        return None
    with get_db().engine.begin() as conn:
        event_id = conn.execute(
            text("""SELECT id FROM system_push_outbox
            WHERE source_kind=:kind AND source_id=CAST(:source AS UUID)
              AND recipient_user_id=:user ORDER BY created_at DESC LIMIT 1"""),
            {"kind": source[0], "source": source_id, "user": user_id},
        ).scalar()
    return str(event_id) if event_id else None


def durable_push_receipt(user_id: str, notification_type: str, data: dict) -> int | None:
    """Use the source-transaction intent instead of a second best-effort send.

    None preserves legacy callers without a canonical source reference. Zero
    means an intent exists but no installation is currently reachable; it is
    still retried after registration. This is never a device receipt.
    """
    source = _SOURCE_TYPES.get(notification_type)
    if not source:
        return None
    if notification_type == "location_sms_contact_added" and data.get("owner_user_id"):
        with get_db().engine.begin() as conn:
            source_id = conn.execute(
                text("""SELECT id FROM one_location_circles WHERE
                owner_user_id=:owner AND system_kind='sms' AND status='active' LIMIT 1"""),
                {"owner": data["owner_user_id"]},
            ).scalar()
        if source_id:
            data = {**data, "circle_id": str(source_id)}
    if not data.get(source[1]):
        return None
    try:
        source_id = str(uuid.UUID(str(data[source[1]])))
    except ValueError:
        return None
    with get_db().engine.begin() as conn:
        status = conn.execute(
            text("""SELECT status FROM system_push_outbox
            WHERE source_kind=:kind AND source_id=CAST(:source AS UUID)
              AND recipient_user_id=:user ORDER BY created_at DESC LIMIT 1"""),
            {"kind": source[0], "source": source_id, "user": user_id},
        ).scalar()
        if status is None:
            return None
        if status in {"failed", "suppressed"}:
            return 0
        count = conn.execute(
            # Only the fixed registry query is composed; identity is bound.
            text(f"SELECT count(*) FROM ({PUSH_TOKEN_REGISTRY_SQL}) p WHERE user_id=:user"),  # nosec B608
            {"user": user_id},
        ).scalar()
    return int(count or 0)


def _source(conn, event: dict) -> dict | None:
    """Recheck live authority, including the exact request/membership epoch."""
    kind = event["source_kind"]
    if kind == NOTICE_KIND:
        # The notice reader is outside mypy's import set.
        return cast("dict[str, str] | None", scheduled_run_notice_source(conn, event))
    params = {
        "source": event["source_id"],
        "user": event["recipient_user_id"],
        "revision": event["source_revision"],
    }
    if kind == "share":
        sql = """SELECT s.* FROM one_location_share_grants s WHERE id=:source
            AND recipient_user_id=:user AND status='active'
            AND (expires_at IS NULL OR expires_at>now())
            AND (COALESCE(NULLIF(BTRIM(metadata->>'share_kind'),''),CASE WHEN metadata->>'reason'='sos_panic' THEN 'sos' ELSE 'share' END)<>'sos'
              OR (latest_envelope_id IS NOT NULL AND EXISTS (SELECT 1 FROM one_location_recipient_keys k
                WHERE k.user_id=s.recipient_user_id AND k.key_id=s.recipient_key_id AND k.status='active')))
            FOR SHARE OF s"""
    elif kind == "location_request":
        sql = """SELECT s.* FROM one_location_access_requests s WHERE id=:source
            AND owner_user_id=:user AND status='pending'
            AND COALESCE(metadata->>'notify_owner','true') <> 'false'
            AND COALESCE(request_revision,1)::TEXT=:revision
            AND (expires_at IS NULL OR expires_at>now()) FOR SHARE OF s"""
    elif kind == "connection_request":
        sql = """SELECT s.* FROM connection_requests s WHERE id=:source
            AND addressee_user_id=:user AND status='pending' FOR SHARE OF s"""
    elif kind == "circle_member":
        sql = """SELECT s.*,c.name AS circle_name,c.owner_user_id,c.system_kind
            FROM one_location_circle_memberships s JOIN one_location_circles c ON c.id=s.circle_id
            WHERE s.circle_id=:source AND s.user_id=:user AND s.status='active'
              AND s.role='member' AND EXTRACT(EPOCH FROM s.joined_at)::TEXT=:revision AND c.status='active'
              AND c.system_kind IS DISTINCT FROM 'trusted' FOR SHARE OF s,c"""
    elif kind == "calendar_email_followup":
        account_id = conn.execute(
            text("""SELECT account_id FROM calendar_email_followup_requests
            WHERE id=:source AND user_id=:user"""),
            params,
        ).scalar()
        if not account_id:
            return None
        # Acquire grant rows before the request/monitor locks below. Every
        # disconnect and identity replacement must serialize with each alert.
        if account_id == "default":
            for statement in (
                "SELECT 1 FROM google_provider_connections WHERE user_id=:user AND provider='google' FOR SHARE",
                "SELECT 1 FROM google_service_grants WHERE user_id=:user AND provider='google' AND service='calendar' FOR SHARE",
                "SELECT 1 FROM kai_gmail_connections WHERE user_id=:user FOR SHARE",
            ):
                if not conn.execute(text(statement), params).first():
                    return None
        elif not conn.execute(
            text("""SELECT 1 FROM google_calendar_additional_accounts
            WHERE user_id=:user AND account_id=:account_id FOR SHARE"""),
            {**params, "account_id": account_id},
        ).first():
            return None
        else:
            # The selected Calendar may use this owner's same-subject Mail.
            # A dedicated additional grant works even without a primary row.
            conn.execute(
                text("SELECT 1 FROM kai_gmail_connections WHERE user_id=:user FOR SHARE"), params
            )
        sql = """SELECT r.* FROM calendar_email_followup_requests r
            JOIN calendar_email_followup_monitors m
              ON m.user_id=r.user_id AND m.account_id=r.account_id
            WHERE r.id=:source AND r.user_id=:user
              AND r.state IN ('pending','snoozed') AND r.suppressed_at IS NULL
              AND r.revision::text=:revision
              AND r.reminder_sent_revision=r.revision
              AND r.reminder_at<=now() AND m.enabled=TRUE
              AND m.notifications_enabled=TRUE
              AND calendar_email_followup_grant_current(m)
            FOR SHARE OF r,m"""
    elif kind == "answer_request":
        sql = """SELECT r.request_id AS id, r.owner_user_id, r.requester_user_id, r.status
            FROM pkm_answer_requests r
            WHERE r.request_id=:source
              AND :user IN (r.owner_user_id, r.requester_user_id)
              AND r.status IN ('awaiting_owner', 'awaiting_owner_engagement', 'approved', 'answered')
              AND (r.expires_at IS NULL OR r.expires_at > now())
            FOR SHARE OF r"""
    else:
        return None
    result = conn.execute(text(sql), params).mappings().first()
    return dict(result) if result else None


def _notification(conn, event: dict, source: dict) -> dict:
    if event["source_kind"] == NOTICE_KIND:
        schedule_id, occurrence_id = source["schedule_id"], source["occurrence_id"]
        transition = str(source.get("transition") or "").strip().lower()
        outcome = str(source.get("outcome") or "").strip().lower()
        if transition == "review":
            title = "Routine needs approval"
            body = "Your routine is waiting for your OK. Tap to review."
        elif outcome == "failed":
            title = "Routine didn't finish"
            body = "A routine hit an issue. Tap to check what happened."
        elif transition == "finished" and outcome == "completed":
            title = "Your routine finished"
            body = "Tap to see what One wrapped up for you."
        else:
            title = "Routine update"
            body = "Tap to check your routine's latest status in Tasks."
        query = urlencode({"scheduled": schedule_id, "occurrence": occurrence_id})
        notice_data = {"schedule_id": schedule_id, "occurrence_id": occurrence_id}
        if transition in {"finished", "review"}:
            notice_data["transition"] = transition
        if outcome in {"completed", "failed"}:
            notice_data["outcome"] = outcome
        return {
            "user_id": event["recipient_user_id"],
            "notification_type": NOTICE_TYPE,
            "title": title,
            "body": body,
            "request_url": "/one/tasks?" + query,
            "notification_tag": "scheduled-run:" + occurrence_id,
            "data": notice_data,
            "show_alert": True,
        }
    if event["source_kind"] == "calendar_email_followup":
        request_id = str(source["id"])
        return {
            "user_id": event["recipient_user_id"],
            "notification_type": "calendar_email_follow_up",
            # Only the kind of request is named, never anything from the email.
            "title": "Meeting waiting to book"
            if source.get("kind") == "meeting"
            else "Email follow-up waiting",
            "body": "Someone emailed about a meeting. Tap to schedule it."
            if source.get("kind") == "meeting"
            else "You have a follow-up from your inbox waiting in One.",
            "request_url": "/one/calendar?"
            + urlencode(
                {
                    "followupAccount": source["account_id"],
                    "followupRequest": request_id,
                }
            ),
            "notification_tag": f"calendar-followup:{request_id}:{event['source_revision']}",
            "data": {
                "message_id": str(event["id"]),
                "user_id": event["recipient_user_id"],
                "followup_request_id": request_id,
                "account_id": source["account_id"],
            },
            "show_alert": True,
        }
    if event["source_kind"] == "answer_request":
        req_id = str(source["id"])
        status_val = str(source.get("status") or "").strip().lower()
        if status_val == "answered":
            ntype = "answer_delivered"
            title = "Your private answer is here"
            body = "Tap to open and read your private reply in One."
            req_url = f"/one/feed?answerRequestId={req_id}"
        elif status_val == "approved":
            ntype = "answer_request_payment_ready"
            title = "Payment needed to unlock"
            body = "Complete payment in One to unlock your private reply."
            req_url = f"/one/feed?answerPaymentRequestId={req_id}"
        else:
            ntype = "answer_request_received"
            title = "Someone asked you a question"
            body = "Tap to review the request and decide if you'll reply."
            req_url = f"/one/consent?tab=requests&answerRequestId={req_id}"
        return {
            "user_id": event["recipient_user_id"],
            "notification_type": ntype,
            "title": title,
            "body": body,
            "request_url": req_url,
            "notification_tag": f"answer-request:{req_id}:{status_val or 'open'}",
            "data": {
                "message_id": str(event["id"]),
                "user_id": event["recipient_user_id"],
                "request_id": req_id,
                "subagent_key": "consent",
            },
            "show_alert": True,
        }
    from hushh_mcp.services.one_location_agent_service import (
        OneLocationAgentService,
        _access_ask_summary,
        _identity_notification_label,
        _remaining_label,
    )

    user = event["recipient_user_id"]
    kind = event["source_kind"]
    counterpart = source.get("requester_user_id") or source.get("owner_user_id")
    if kind == "circle_member" and source.get("system_kind") != "sms":
        counterpart = (source.get("metadata") or {}).get("addedBy")
    identity = (
        conn.execute(
            text("SELECT user_id,display_name,email FROM actor_identity_cache WHERE user_id=:user"),
            {"user": counterpart},
        )
        .mappings()
        .first()
    )
    label = _identity_notification_label(dict(identity) if identity else {})
    data = {"message_id": str(event["id"]), "user_id": user}
    if kind == "share":
        service = OneLocationAgentService()
        grant = service._grant_payload(source)
        if grant is None:
            raise ValueError("Share source cannot be represented")
        payload = service._location_share_created_notification(
            grant=grant,
            owner_user_id=source["owner_user_id"],
            recipient_user_id=user,
            duration=grant["durationHours"],
            reason=(source.get("metadata") or {}).get("reason"),
            resolved_kind=grant["shareKind"],
        )
        payload["data"] = {**payload["data"], **data}
        return payload
    if kind == "location_request":
        if source.get("extends_grant_id"):
            expiry = conn.execute(
                text("""SELECT expires_at FROM one_location_share_grants
                    WHERE id=:id AND owner_user_id=:owner AND recipient_user_id=:requester
                      AND status='active'"""),
                {
                    "id": source["extends_grant_id"],
                    "owner": user,
                    "requester": source["requester_user_id"],
                },
            ).scalar()
            source = {**source, "extends_grant_expires_at": expiry}
        request = OneLocationAgentService._request_payload(source)
        if request is None:
            raise ValueError("Location request source cannot be represented")
        data.update(
            {
                key: str(value)
                for key, value in {
                    "requested_duration_hours": request.get("requestedDurationHours"),
                    "requested_duration_mode": request.get("requestedDurationMode"),
                    "notification_revision": request.get("requestRevision"),
                    "extends_grant_id": request.get("extendsGrantId"),
                    "extends_grant_expires_at": request.get("extendsGrantExpiresAt"),
                    "referred_by_user_id": request.get("referredByUserId"),
                    "is_extension": "true" if request.get("isExtension") else None,
                }.items()
                if value is not None
            }
        )
        data.update(request_id=str(source["id"]), requester_display_label=label)
        title = (
            "More location time requested" if request["isExtension"] else "Location access request"
        )
        summary = _access_ask_summary(
            requested_duration_hours=request["requestedDurationHours"],
            requested_duration_mode=request["requestedDurationMode"],
            is_extension=request["isExtension"],
            remaining_label=_remaining_label(source.get("extends_grant_expires_at")),
        )
        body = f"{label} {summary}"
        notification_type = "location_access_request"
        link = f"/one/location?section=approvals&requestId={source['id']}"
        tag = f"one-location-request:{source['id']}"
    elif kind == "connection_request":
        from hushh_mcp.branding import connection_request_body

        data.update(request_id=str(source["id"]), requester_label=label)
        title, body = "New connection request", connection_request_body(label)
        notification_type = "connection_request"
        link = f"/one/consent?tab=pending&requestId={source['id']}"
        tag = f"connection-request:{source['id']}"
    else:
        sms = source.get("system_kind") == "sms"
        notification_type = "location_sms_contact_added" if sms else "location_circle_member_added"
        data.update(
            circle_id=str(source["circle_id"]),
            circle_name=source["circle_name"],
            owner_display_label=label,
            added_by_label=label,
        )
        title = "Added to an SMS Circle" if sms else "Added to a Circle"
        body = (
            f"{label} will send you their SMS alert."
            if sms
            else (
                f"{label} added you to {source['circle_name']}."
                if counterpart
                else f"You joined {source['circle_name']}."
            )
        )
        link = f"/one/location?view=people&action=circle-detail&circleId={source['circle_id']}"
        tag = f"location-circle-member-added:{source['circle_id']}:{user}"
    return dict(
        user_id=user,
        notification_type=notification_type,
        title=title,
        body=body,
        request_url=link,
        notification_tag=tag,
        data=data,
        show_alert=True,
    )


def _deliver(db, event: dict) -> str:
    from api.consent_listener import (
        publish_user_state_event_in_transaction,
        publish_user_state_event_threadsafe,
    )
    from api.utils.firebase_admin import ensure_firebase_admin
    from hushh_mcp.services.account_deletion_lifecycle_service import (
        AccountDeletionLifecycleService,
    )
    from hushh_mcp.services.omnichannel_notification_engine import (
        background_push_disabled,
        check_transactional_push_allowed_conn,
        omnichannel_platform_widening_enabled,
    )

    user = event["recipient_user_id"]
    if background_push_disabled():
        return "deferred"
    if event["source_kind"] == "calendar_email_followup":
        freshness = _followup_freshness(event)
        if freshness != "ready":
            return "suppressed" if freshness == "unavailable" else "deferred"
    web_only = event["source_kind"] == NOTICE_KIND and not omnichannel_platform_widening_enabled()
    with db.engine.begin() as conn:
        source = _source(conn, event)
        if not source:
            return "suppressed"
        payload = _notification(conn, event, source)
        push_allowed = check_transactional_push_allowed_conn(
            conn,
            user,
            notification_type=payload["notification_type"],
            data=payload["data"],
            show_alert=True,
        )
        ids = (
            conn.execute(
                # Only the fixed registry query is composed; identity is bound.
                # Web-only outside Dev for scheduled run notices; widens behind rollout gate.
                text(
                    f"""SELECT id,source FROM ({PUSH_TOKEN_REGISTRY_SQL}) p
                    WHERE user_id=:user AND (NOT :web_only OR platform='web')"""  # nosec B608
                ),
                {"user": user, "web_only": web_only},
            )
            .mappings()
            .all()
            if push_allowed
            else []
        )
        from hushh_mcp.services.chat_notification_state import alert_badge_count

        badge_count = str(alert_badge_count(user, conn=conn))
        data = {
            **{k: str(v) for k, v in payload["data"].items() if v is not None},
            "type": payload["notification_type"],
            "user_id": user,
            "message_id": str(event["id"]),
            "request_url": payload["request_url"],
            "notification_tag": payload["notification_tag"],
            "notification_presentation": "alert",
            "badge_count": badge_count,
        }
        if event["source_kind"] in {"calendar_email_followup", NOTICE_KIND}:
            # Queue NOTIFY in the same transaction as the source/grant locks.
            # PostgreSQL emits it at commit, before a waiting revoke can commit.
            publish_user_state_event_in_transaction(
                conn, user, {**data, "title": payload["title"], "body": payload["body"]}
            )
    if event["source_kind"] not in {"calendar_email_followup", NOTICE_KIND}:
        # Preserve the established delivery behavior for existing alert types.
        publish_user_state_event_threadsafe(
            user, {**data, "title": payload["title"], "body": payload["body"]}
        )
    if not push_allowed:
        return "suppressed"
    if not ids or not ensure_firebase_admin()[0]:
        return "pending"
    from firebase_admin import messaging

    complete = True
    for registration in ids:
        if event["source_kind"] == "calendar_email_followup":
            # A later email can arrive between the in-app alert and a device
            # send. Re-read that thread before each recipient transport send.
            freshness = _followup_freshness(event)
            if freshness != "ready":
                return "suppressed" if freshness == "unavailable" else "deferred"
        modern = registration["source"] == "installation"
        table = "user_push_installations" if modern else "user_push_tokens"
        predicate = "" if modern else f"AND {LEGACY_REGISTRY_OWNER_FILTER}"
        stale = None
        device_id = None
        token = None
        platform = None
        sms_alarm_version = 0
        # Short TX 1: fence account deletion/transfer, refresh lease, verify source
        # and read device row, then release ALL DB locks BEFORE calling FCM over HTTP.
        with db.engine.begin() as conn:
            owners = sorted(
                {user, str(source.get("owner_user_id") or source.get("requester_user_id") or user)}
            )
            AccountDeletionLifecycleService.lock_user_writes_in_transaction(conn, user_ids=owners)
            if conn.execute(
                text("SELECT 1 FROM account_deletion_tombstones WHERE user_id_hash=ANY(:hashes)"),
                {
                    "hashes": [
                        "sha256:" + hashlib.sha256(owner.encode()).hexdigest() for owner in owners
                    ]
                },
            ).scalar():
                return "suppressed"
            current = conn.execute(
                text("""UPDATE system_push_outbox SET due_at=now()+interval '60 seconds'
                WHERE id=:id AND lease_id=:lease AND status='leased' AND expires_at>now() RETURNING id"""),
                {"id": event["id"], "lease": event["lease_id"]},
            ).scalar()
            if not current:
                return "suppressed"
            row = (
                conn.execute(
                    text(
                        # Two fixed internal variants; identity remains bound.
                        f"SELECT l.* FROM {table} l WHERE id=:id AND user_id=:user {predicate}"  # nosec B608
                    ),
                    {"id": registration["id"], "user": user},
                )
                .mappings()
                .first()
            )
            if not row or (web_only and row["platform"] != "web"):
                continue
            params = {"event": event["id"], "device": row["device_id"]}
            if conn.execute(
                text(
                    "SELECT 1 FROM system_push_device_deliveries WHERE event_id=:event AND device_id=:device"
                ),
                params,
            ).scalar():
                continue
            if not _source(conn, event):
                return "suppressed"
            device_id = row["device_id"]
            token = row["token"]
            platform = row["platform"]
            sms_alarm_version = int(row.get("sms_alarm_version") or 0)

        message = build_push_message(
            messaging,
            token=token,
            platform=platform,
            data=data,
            title=payload["title"],
            body=payload["body"],
            request_url=payload["request_url"],
            notification_tag=payload["notification_tag"],
            show_alert=True,
            sms_alarm_version=sms_alarm_version,
        )
        # Network I/O executes strictly outside any open DB transaction.
        delivered_ok = False
        try:
            send_push(messaging, message)
            delivered_ok = True
        except (messaging.UnregisteredError, messaging.SenderIdMismatchError):
            stale = token
        except Exception as exc:
            complete = False
            logger.warning(
                "system_push.device_failed kind=%s platform=%s error_type=%s",
                event["source_kind"],
                platform,
                type(exc).__name__,
            )
        # Short TX 2: durably record delivery or prune stale token.
        if delivered_ok and device_id is not None:
            with db.engine.begin() as conn:
                conn.execute(
                    text(
                        "INSERT INTO system_push_device_deliveries(event_id,device_id) VALUES(:event,:device) ON CONFLICT DO NOTHING"
                    ),
                    {"event": event["id"], "device": device_id},
                )
        if stale:
            remove_stale_push_token(db, user, stale)
    with db.engine.begin() as conn:
        accepted = conn.execute(
            text("SELECT 1 FROM system_push_device_deliveries WHERE event_id=:id LIMIT 1"),
            {"id": event["id"]},
        ).scalar()
    return "sent" if complete and accepted else "pending"


def _followup_freshness(event: dict) -> str:
    from hushh_mcp.services.calendar_email_followup_reminders import (  # noqa: PLC0415
        verify_pending_push_source,
    )

    return asyncio.run(  # type: ignore[no-any-return]
        verify_pending_push_source(
            user_id=event["recipient_user_id"],
            request_id=str(event["source_id"]),
            revision=int(event["source_revision"]),
        )
    )


def dispatch_system_pushes(db=None) -> int:
    from hushh_mcp.services.omnichannel_notification_engine import background_push_disabled

    # Short-circuit before leasing or modifying any shared-DB outbox rows on dark-stage revisions.
    if background_push_disabled():
        return 0
    db = db or get_db()
    processed = 0
    with db.engine.begin() as conn:
        conn.execute(
            text("DELETE FROM system_push_outbox WHERE expires_at<now()-interval '3 days'")
        )
        conn.execute(
            text(
                "UPDATE system_push_outbox SET status='failed' WHERE status IN ('pending','leased') AND (expires_at<=now() OR attempts>=12) AND due_at<=now()"
            )
        )
    with db.engine.begin() as conn:
        claimed_rows = (
            conn.execute(
                text("""WITH due AS (SELECT id FROM system_push_outbox
            WHERE status IN ('pending','leased') AND due_at<=now() AND expires_at>now() AND attempts<12
            ORDER BY due_at LIMIT 20 FOR UPDATE SKIP LOCKED)
            UPDATE system_push_outbox o SET status='leased',attempts=attempts+1,
              lease_id=gen_random_uuid(),due_at=now()+interval '60 seconds'
            FROM due WHERE o.id=due.id RETURNING o.*""")
            )
            .mappings()
            .all()
        )
    for event_row in claimed_rows:
        processed += 1
        event = dict(event_row)
        try:
            status = _deliver(db, event)
        except Exception as exc:
            status = "pending"
            logger.warning(
                "system_push.dispatch_failed kind=%s error_type=%s",
                event["source_kind"],
                type(exc).__name__,
            )
        with db.engine.begin() as conn:
            if status == "deferred":
                conn.execute(
                    text("""UPDATE system_push_outbox SET status='pending',
                    attempts=GREATEST(attempts-1,0),due_at=now()+interval '5 minutes'
                    WHERE id=:id AND lease_id=:lease AND status='leased'"""),
                    {"id": event["id"], "lease": event["lease_id"]},
                )
            else:
                conn.execute(
                    text("""UPDATE system_push_outbox SET status=:status,
                    due_at=now()+make_interval(secs=>LEAST(300,5*CAST(power(2,LEAST(attempts,6)) AS INTEGER)))
                    WHERE id=:id AND lease_id=:lease AND status='leased'"""),
                    {"status": status, "id": event["id"], "lease": event["lease_id"]},
                )
        logger.info(
            "system_push.attempt kind=%s outcome=%s attempt=%s",
            event["source_kind"],
            status,
            event["attempts"],
        )
    return processed


def wake_system_push_worker() -> None:
    if _wakeup is not None:
        _wakeup.set()


async def run_system_push_worker() -> None:
    from hushh_mcp.services.omnichannel_notification_engine import background_push_disabled

    if background_push_disabled():
        logger.info("system_push.worker_disabled dark_stage_or_disabled=true")
        return
    global _wakeup
    _wakeup = asyncio.Event()
    while True:
        try:
            count = await asyncio.to_thread(dispatch_system_pushes)
            if count == 20:
                continue
        except Exception as exc:
            logger.warning("system_push.sweep_failed error_type=%s", type(exc).__name__)
        try:
            await asyncio.wait_for(_wakeup.wait(), timeout=5)
        except TimeoutError:
            pass
        _wakeup.clear()
