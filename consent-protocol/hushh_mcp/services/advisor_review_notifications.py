"""Reference-only advisor Feed notices; financial contents stay in sealed snapshots."""

import logging

from sqlalchemy import text

logger = logging.getLogger(__name__)


def notify_review(conn, recipient, request_id, event, *, role, source_id=None):
    conn.execute(
        text("""INSERT INTO feed_events(user_id,source_domain,event_type,metadata,source_row_id)
        VALUES(:viewer,'connections',:type,jsonb_build_object('advisorReviewId',:id,'viewerRole',:role),:source)
        ON CONFLICT DO NOTHING"""),
        {
            "viewer": recipient,
            "type": event,
            "id": request_id,
            "role": role,
            "source": source_id or request_id,
        },
    )


def notify_counterpart(conn, row, actor, *, source_id):
    owner = row["owner_user_id"]
    recipient = row["advisor_user_id"] if actor == owner else owner
    role = "advisor" if recipient == row["advisor_user_id"] else "owner"
    notify_review(
        conn,
        recipient,
        str(row["id"]),
        "advisor_review_updated",
        role=role,
        source_id=source_id,
    )
    return {
        "recipient_user_id": str(recipient),
        "review_id": str(row["id"]),
        "role": role,
    }


def dispatch_advisor_review_push(pending: dict[str, str] | None) -> int:
    """Dispatch the counterpart push notification only after the DB transaction commits."""
    if not pending:
        return 0
    try:
        from hushh_mcp.services.push_notifications import send_advisor_review_push

        return send_advisor_review_push(
            str(pending["recipient_user_id"]),
            review_id=str(pending["review_id"]),
            role=str(pending["role"]),
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "advisor_review.push_dispatch_failed error_type=%s",
            type(exc).__name__,
        )
        return 0
