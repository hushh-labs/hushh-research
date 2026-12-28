"""Opaque Confidential Sandbox scheduled-run notices in the existing durable push outbox."""

from __future__ import annotations

import json
import os
import time
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text

from hushh_mcp.services.hosted_ace_placement import retained_hosted_ace_placement
from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused

if TYPE_CHECKING:
    from db.db_client import DatabaseClient

NOTICE_PATH = "/api/one/pod/schedule-delivery/notice"
NOTICE_KIND = "scheduled_run"
NOTICE_TYPE = "scheduled_run_update"
NOTICE_TTL_SECONDS = 86400


def scheduled_run_notices_enabled() -> bool:
    from hushh_mcp.services.omnichannel_notification_engine import background_push_disabled
    from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
        sandbox_scheduled_delivery_enabled,
    )

    return (
        not background_push_disabled()
        and sandbox_scheduled_delivery_enabled()
        and os.getenv("HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED", "").lower() == "true"
    )


class ScheduledRunNotice(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    schedule_id: str = Field(pattern=r"^schedule_[a-f0-9]{32}$")
    occurrence_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    transition_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    transition: Literal["finished", "review"]
    outcome: Literal["completed", "failed"] | None = None
    settled_at: int = Field(gt=0, le=253402300799)


def _current_dev_placement(conn, user_id: str, pod_id: str, key_id: str | None = None) -> bool:
    from hushh_mcp.services.pod_sandbox_scheduled_delivery import (
        normalize_sandbox_environment,
        sandbox_scheduled_delivery_enabled,
    )

    lane = normalize_sandbox_environment()
    if not sandbox_scheduled_delivery_enabled(lane):
        return False
    row = (
        conn.execute(
            text("""SELECT * FROM personal_agent_registry
        WHERE user_id=:owner AND hushh_id=:pod
          AND (CAST(:key AS TEXT) IS NULL OR pod_signing_key_id=:key)
          AND status='provisioned' FOR SHARE"""),
            {"owner": user_id, "pod": pod_id, "key": key_id},
        )
        .mappings()
        .first()
    )
    placement = retained_hosted_ace_placement(dict(row)) if row else None
    return bool(
        placement
        and normalize_sandbox_environment(placement.environment) == lane
        and placement.hushh_id == pod_id
    )


def enqueue_scheduled_run_notice(
    notice: ScheduledRunNotice,
    *,
    user_id: str,
    pod_id: str,
    key_id: str,
    db: DatabaseClient | None = None,
) -> None:
    from hushh_mcp.services.account_deletion_lifecycle_service import (
        AccountDeletionLifecycleService,
    )

    now = int(time.time())
    if notice.settled_at > now + 60:
        raise ScheduleRefused("SCHEDULE_NOTICE_TIME_REFUSED")
    if notice.settled_at + NOTICE_TTL_SECONDS <= now:
        # An expired receipt cannot be recreated after the outbox purges it.
        return
    revision_parts: list[str] = [
        notice.schedule_id,
        notice.transition,
        notice.transition_id,
        pod_id,
    ]
    if notice.outcome is not None:
        revision_parts.append(notice.outcome)
    revision = json.dumps(revision_parts, separators=(",", ":"))
    if db is None:
        from db.db_client import get_db

        db = get_db()
    with db.engine.begin() as conn:
        AccountDeletionLifecycleService.lock_user_writes_in_transaction(conn, user_ids=[user_id])
        if not _current_dev_placement(conn, user_id, pod_id, key_id):
            raise ScheduleRefused("SCHEDULE_NOTICE_PLACEMENT_REFUSED")
        conn.execute(
            text("""INSERT INTO system_push_outbox
            (source_kind,source_id,source_revision,recipient_user_id,expires_at)
            VALUES(:kind,CAST(:source AS UUID),:revision,:owner,:expires)
            ON CONFLICT DO NOTHING"""),
            {
                "kind": NOTICE_KIND,
                "source": str(UUID(notice.occurrence_id)),
                "revision": revision,
                "owner": user_id,
                "expires": datetime.fromtimestamp(notice.settled_at + NOTICE_TTL_SECONDS, UTC),
            },
        )
        conn.execute(text("SELECT pg_notify('system_push_ready','')"))


def scheduled_run_notice_source(conn, event: dict) -> dict[str, str] | None:
    try:
        parts = json.loads(event["source_revision"])
        if not isinstance(parts, list) or len(parts) not in {4, 5}:
            return None
        schedule_id, transition, transition_id, pod_id = parts[:4]
        outcome = parts[4] if len(parts) == 5 else None
        notice = ScheduledRunNotice(
            schedule_id=schedule_id,
            occurrence_id=UUID(str(event["source_id"])).hex,
            transition=transition,
            outcome=outcome,
            transition_id=transition_id,
            settled_at=1,
        )
    except (KeyError, TypeError, ValueError):
        return None
    if not isinstance(pod_id, str):
        return None
    if not _current_dev_placement(conn, event["recipient_user_id"], pod_id):
        return None
    result = {
        "schedule_id": notice.schedule_id,
        "occurrence_id": notice.occurrence_id,
        "transition": notice.transition,
    }
    if notice.outcome is not None:
        result["outcome"] = notice.outcome
    return result
