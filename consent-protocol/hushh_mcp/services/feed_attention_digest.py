"""Scheduled, explicit-owner-opt-in Feed summaries over existing source authorities.

Only structural case/version hashes and slot identity enter the durable outbox.
No send executes inside the claim transaction; the established delivery worker
rechecks current authority and retains per-device provider acceptance receipts.
"""

from __future__ import annotations

import json
import logging
import threading
import time as monotonic_time
import uuid
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone
from types import SimpleNamespace

from sqlalchemy import text

from hushh_mcp.one_feature_settings import one_feed_attention_uat_admitted
from hushh_mcp.services.feed_attention_policy import (
    AttentionPreferences,
    _in_quiet_hours,
    validated_zone,
)

logger = logging.getLogger(__name__)
CATCHUP_MINUTES = 15
MAX_CASES = 20
OWNER_BATCH = 50


@dataclass(frozen=True)
class DigestSlot:
    local_date: date
    slot_time: str
    scheduled_for: datetime


@dataclass
class DigestSweepCursor:
    after: str = ""


def due_slot(now: datetime, prefs: AttentionPreferences) -> DigestSlot | None:
    if now.tzinfo is None:
        raise ValueError("Digest clock must include a time zone")
    if not prefs.digest_enabled or not prefs.time_zone or prefs.focus_mode:
        return None
    zone = validated_zone(prefs.time_zone)
    local = now.astimezone(zone)
    if _in_quiet_hours(local, prefs.quiet_hours_start, prefs.quiet_hours_end):
        return None
    candidates = []
    for day in (local.date() - timedelta(days=1), local.date()):
        for slot in sorted(set(prefs.digest_times)):
            hour, minute = map(int, slot.split(":"))
            wall = datetime.combine(day, time(hour, minute))
            # A skipped spring time moves to the first valid minute, at most 3h.
            for shift in range(181):
                shifted = wall + timedelta(minutes=shift)
                instants = {
                    shifted.replace(tzinfo=zone, fold=fold).astimezone(timezone.utc)
                    for fold in (0, 1)
                    if shifted.replace(tzinfo=zone, fold=fold)
                    .astimezone(timezone.utc)
                    .astimezone(zone)
                    .replace(tzinfo=None)
                    == shifted
                }
                if instants:
                    for instant in instants:
                        if timedelta(0) <= now - instant <= timedelta(minutes=CATCHUP_MINUTES):
                            candidates.append(DigestSlot(day, slot, instant))
                    break
    return max(candidates, key=lambda slot: slot.scheduled_for) if candidates else None


def schema_ready(conn) -> bool:
    return bool(
        conn.execute(
            text("""SELECT
      (SELECT count(*)=10 FROM information_schema.columns WHERE table_schema='public'
        AND table_name='feed_attention_digest_deliveries' AND column_name IN
          ('id','user_id','local_date','slot_time','time_zone','scheduled_for','schedule_revision','case_versions','accepted_at','created_at'))
      AND (SELECT count(*)=3 FROM information_schema.columns WHERE table_schema='public'
        AND table_name='feed_attention_settings' AND column_name IN ('time_zone','digest_enabled','schedule_revision'))""")
        ).scalar()
    )


def _versions(selection) -> list[dict[str, str]]:
    return [
        {"case_id": case.id, "version": case.material_version}
        for case in selection.digest
        if not case.protected
    ]


def _locked_settings(conn, owner):
    from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash

    return (
        conn.execute(
            text("""SELECT s.* FROM feed_attention_settings s
      JOIN feed_attention_activations a ON a.user_id=s.user_id
      JOIN feed_attention_runtime r ON r.feature='attention_v1' AND r.enabled
      WHERE s.user_id=:owner AND s.digest_enabled
        AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones WHERE user_id_hash=:owner_hash)
      FOR SHARE OF s,a,r"""),
            {"owner": owner, "owner_hash": account_deletion_user_hash(owner)},
        )
        .mappings()
        .first()
    )


class _DigestReadStopped(RuntimeError):
    pass


def _read_limits(conn, deadline, stop_event=None):
    remaining = deadline - monotonic_time.monotonic()
    if remaining <= 0 or (stop_event and stop_event.is_set()):
        raise _DigestReadStopped("Digest read budget ended")
    conn.execute(
        text(
            "SELECT set_config('statement_timeout',:statement,TRUE),set_config('lock_timeout',:lock,TRUE)"
        ),
        {
            "statement": str(max(1, min(5000, int(remaining * 1000)))) + "ms",
            "lock": str(max(1, min(2000, int(remaining * 1000)))) + "ms",
        },
    )


def _bounded_snapshot(db, conn, owner, now, deadline, stop_event=None):
    from hushh_mcp.services.feed_attention_service import FeedAttentionService
    from hushh_mcp.services.feed_service import FeedService

    def execute_raw(statement, params=None):
        _read_limits(conn, deadline, stop_event)
        rows = conn.execute(text(statement), params or {})
        return SimpleNamespace(data=[dict(value) for value in rows.mappings()], error=None)

    reader = FeedService()
    reader._db = SimpleNamespace(engine=db.engine, execute_raw=execute_raw)
    return FeedAttentionService(reader, clock=lambda: now)._snapshot(owner, measure=False)


def queue_owner_digest(
    reader,
    owner: str,
    now: datetime,
    *,
    stop_event: threading.Event | None = None,
    deadline: float | None = None,
) -> bool:
    from hushh_mcp.services.account_deletion_lifecycle_service import (
        AccountDeletionLifecycleService,
    )

    if not one_feed_attention_uat_admitted() or (stop_event and stop_event.is_set()):
        return False
    deadline = deadline or monotonic_time.monotonic() + 20
    db = reader._get_db()
    with db.engine.begin() as conn:
        conn.execute(text("SET TRANSACTION READ ONLY"))
        _read_limits(conn, deadline, stop_event)
        _, _, _, _, prefs, selection = _bounded_snapshot(db, conn, owner, now, deadline, stop_event)
    if not due_slot(now, prefs):
        return False
    with reader._get_db().engine.begin() as conn:
        conn.execute(text("SET LOCAL lock_timeout='2s'"))
        conn.execute(text("SET LOCAL statement_timeout='5s'"))
        if stop_event and stop_event.is_set():
            return False
        AccountDeletionLifecycleService.lock_user_writes_in_transaction(conn, user_ids=[owner])
        conn.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:key,0))"),
            {"key": "feed_digest:" + owner},
        )
        settings = _locked_settings(conn, owner)
        if not settings or settings["schedule_revision"] != prefs.schedule_revision:
            return False
        slot = due_slot(now, prefs)
        if not slot:
            return False
        candidates = _versions(selection)
        if not candidates:
            return False
        # Look up only current candidate pairs, without dropping older acceptance
        # receipts after an arbitrary number of scheduled summaries.
        previous = (
            conn.execute(
                text("""SELECT candidate FROM jsonb_array_elements(CAST(:candidates AS jsonb)) candidate
          WHERE EXISTS (SELECT 1 FROM feed_attention_digest_deliveries d
            WHERE d.user_id=:owner AND d.case_versions @> jsonb_build_array(candidate)
              AND (d.accepted_at IS NOT NULL OR EXISTS (
                SELECT 1 FROM system_push_outbox o WHERE o.source_kind='feed_digest'
                  AND o.source_id=d.id AND o.recipient_user_id=d.user_id
                  AND o.status IN ('pending','leased') AND o.expires_at>:now)))"""),
                {"owner": owner, "now": now, "candidates": json.dumps(candidates)},
            )
            .scalars()
            .all()
        )
        covered = {(pair["case_id"], pair["version"]) for pair in previous}
        versions = [
            pair for pair in candidates if (pair["case_id"], pair["version"]) not in covered
        ][:MAX_CASES]
        if not versions:
            return False
        if stop_event and stop_event.is_set():
            return False
        identity = str(uuid.uuid4())
        inserted = conn.execute(
            text("""INSERT INTO feed_attention_digest_deliveries
          (id,user_id,local_date,slot_time,time_zone,scheduled_for,schedule_revision,case_versions)
          VALUES(CAST(:id AS uuid),:owner,:day,:slot,:zone,:at,:revision,CAST(:versions AS jsonb))
          ON CONFLICT(user_id,local_date,slot_time) DO NOTHING RETURNING id"""),
            {
                "id": identity,
                "owner": owner,
                "day": slot.local_date,
                "slot": slot.slot_time,
                "zone": prefs.time_zone,
                "at": slot.scheduled_for,
                "revision": prefs.schedule_revision,
                "versions": json.dumps(versions),
            },
        ).scalar()
        if not inserted:
            return False
        conn.execute(
            text("""INSERT INTO system_push_outbox
          (source_kind,source_id,source_revision,recipient_user_id,expires_at)
          VALUES('feed_digest',CAST(:id AS uuid),:revision,:owner,:expires) ON CONFLICT DO NOTHING"""),
            {
                "id": identity,
                "revision": str(prefs.schedule_revision),
                "owner": owner,
                "expires": now + timedelta(hours=2),
            },
        )
        conn.execute(text("SELECT pg_notify('system_push_ready','')"))
    return True


def run_digest_sweep(
    db=None,
    *,
    stop_event: threading.Event | None = None,
    cursor: DigestSweepCursor | None = None,
    budget_seconds: float = 20,
) -> int:
    if not one_feed_attention_uat_admitted() or (stop_event and stop_event.is_set()):
        return 0
    from db.db_client import get_db
    from hushh_mcp.services.feed_service import FeedService

    db = db or get_db()
    deadline = monotonic_time.monotonic() + budget_seconds
    with db.engine.begin() as conn:
        _read_limits(conn, deadline, stop_event)
        if not schema_ready(conn):
            return 0
    count = 0
    cursor = cursor or DigestSweepCursor()
    while True:
        if (stop_event and stop_event.is_set()) or monotonic_time.monotonic() >= deadline:
            break
        with db.engine.begin() as conn:
            _read_limits(conn, deadline, stop_event)
            owners = (
                conn.execute(
                    text("""SELECT s.* FROM feed_attention_settings s
              JOIN feed_attention_activations a ON a.user_id=s.user_id
              JOIN feed_attention_runtime r ON r.feature='attention_v1' AND r.enabled
              WHERE s.digest_enabled AND s.time_zone IS NOT NULL AND s.user_id>:after
              ORDER BY s.user_id LIMIT :limit"""),
                    {"after": cursor.after, "limit": OWNER_BATCH},
                )
                .mappings()
                .all()
            )
        if not owners:
            cursor.after = ""
            break
        for settings in owners:
            if (stop_event and stop_event.is_set()) or monotonic_time.monotonic() >= deadline:
                return count
            owner = settings["user_id"]
            reader = FeedService()
            reader._db = db
            try:
                now = datetime.now(timezone.utc)
                prefs = AttentionPreferences(
                    time_zone=settings["time_zone"],
                    digest_enabled=True,
                    focus_mode=settings["focus_mode"],
                    digest_times=tuple(settings["digest_times"]),
                    quiet_hours_start=settings["quiet_hours_start"],
                    quiet_hours_end=settings["quiet_hours_end"],
                )
                slot = due_slot(now, prefs)
                if not slot:
                    continue
                with db.engine.begin() as conn:
                    _read_limits(conn, deadline, stop_event)
                    existing = conn.execute(
                        text("""SELECT 1 FROM feed_attention_digest_deliveries
                      WHERE user_id=:owner AND local_date=:day AND slot_time=:slot"""),
                        {"owner": owner, "day": slot.local_date, "slot": slot.slot_time},
                    ).scalar()
                if not existing:
                    count += int(
                        queue_owner_digest(
                            reader, owner, now, stop_event=stop_event, deadline=deadline
                        )
                    )
            except Exception as exc:
                logger.warning("feed.digest_owner_skipped error_type=%s", type(exc).__name__)
            finally:
                cursor.after = owner
    return count


def digest_source(conn, event: dict) -> dict | None:
    if not one_feed_attention_uat_admitted():
        return None
    if event["expires_at"] <= datetime.now(timezone.utc):
        return None
    deadline = monotonic_time.monotonic() + 20
    _read_limits(conn, deadline)
    settings = _locked_settings(conn, event["recipient_user_id"])
    if not settings or str(settings["schedule_revision"]) != event["source_revision"]:
        return None
    receipt = conn.execute(
        text("""SELECT case_versions FROM feed_attention_digest_deliveries
      WHERE id=CAST(:id AS uuid) AND user_id=:owner AND schedule_revision=:revision"""),
        {
            "id": event["source_id"],
            "owner": event["recipient_user_id"],
            "revision": settings["schedule_revision"],
        },
    ).scalar()
    if not receipt:
        return None
    now = datetime.now(timezone.utc)
    db = SimpleNamespace(engine=conn.engine)
    _, _, _, _, prefs, selection = _bounded_snapshot(
        db, conn, event["recipient_user_id"], now, deadline
    )
    now = datetime.now(timezone.utc)
    if (
        not prefs.time_zone
        or prefs.focus_mode
        or _in_quiet_hours(
            now.astimezone(validated_zone(prefs.time_zone)),
            prefs.quiet_hours_start,
            prefs.quiet_hours_end,
        )
    ):
        return None
    current = {(pair["case_id"], pair["version"]) for pair in _versions(selection)}
    captured = json.loads(receipt) if isinstance(receipt, str) else receipt
    return (
        {"digest_id": str(event["source_id"])}
        if any((pair["case_id"], pair["version"]) in current for pair in captured)
        else None
    )
