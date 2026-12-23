"""Structural Feed review -> observed source-resolution measurements.

No card text, request fields, actor names or raw source IDs enter telemetry.
This measures verified resolution after a Feed review, not causal attribution
to a particular button or an invented exact domain-decision timestamp.
"""

from __future__ import annotations

import hashlib
import json
import logging

from sqlalchemy import text

from hushh_mcp.one_feature_settings import one_feed_attention_uat_admitted

logger = logging.getLogger(__name__)
_CLOSED = {
    "approved": "approved",
    "accepted": "approved",
    "declined": "declined",
    "denied": "declined",
    "rejected": "declined",
    "cancelled": "cancelled",
    "revoked": "revoked",
    "expired": "expired",
    "completed": "completed",
    "paid": "completed",
    "answered": "completed",
}
_ADMITTED = """SELECT r.feature FROM feed_attention_runtime r
  JOIN feed_attention_activations a ON a.user_id=:owner
  WHERE r.feature='attention_v1' AND r.enabled FOR SHARE OF r,a"""


def _key(owner, event):
    return hashlib.sha256(
        (owner + "\x1fFeed-review\x1f" + event.category + "\x1f" + event.source_id).encode()
    ).hexdigest()


def record_review(db, owner, case, now) -> None:
    if not one_feed_attention_uat_admitted() or not case.needs_you:
        return
    try:
        with db.engine.begin() as conn:
            from hushh_mcp.services.account_deletion_lifecycle_service import (
                AccountDeletionLifecycleService,
            )

            conn.execute(text("SET LOCAL lock_timeout='2s'"))
            conn.execute(text("SET LOCAL statement_timeout='5s'"))
            AccountDeletionLifecycleService.lock_user_writes_in_transaction(conn, user_ids=[owner])
            if not conn.execute(
                text("SELECT to_regclass('public.feed_attention_decision_metrics')")
            ).scalar():
                return
            for event in case.events:
                if (
                    event.actionability not in {"act", "approve"}
                    or not event.verified
                    or not event.current
                ):
                    continue
                conn.execute(
                    text(f"""WITH admitted AS ({_ADMITTED})
                  INSERT INTO feed_attention_decision_metrics
                    (user_id,source_key,reviewed_case_id,reviewed_version,reviewed_at,was_blocker)
                  SELECT :owner,:key,:case,:version,:now,:blocked WHERE EXISTS(SELECT 1 FROM admitted)
                  ON CONFLICT(user_id,source_key) DO UPDATE SET reviewed_version=EXCLUDED.reviewed_version,
                    was_blocker=feed_attention_decision_metrics.was_blocker OR EXCLUDED.was_blocker
                  WHERE feed_attention_decision_metrics.observed_resolved_at IS NULL"""),  # nosec B608 -- _ADMITTED is authored SQL; every value is bound below.
                    {
                        "owner": owner,
                        "key": _key(owner, event),
                        "case": case.id,
                        "version": case.material_version,
                        "now": now,
                        "blocked": event.materiality == "blocker",
                    },
                )
    except Exception as exc:
        logger.warning("feed.review_metrics_unavailable error_type=%s", type(exc).__name__)


def observe_resolutions(db, owner, events, now) -> None:
    if not one_feed_attention_uat_admitted():
        return
    values = {
        _key(owner, event): _CLOSED[event.state]
        for event in events
        if event.state in _CLOSED
        and event.verified
        and event.current
        and event.actionability == "inform"
        and event.materiality != "blocker"
    }
    if not values:
        return
    try:
        with db.engine.begin() as conn:
            from hushh_mcp.services.account_deletion_lifecycle_service import (
                AccountDeletionLifecycleService,
            )

            conn.execute(text("SET LOCAL lock_timeout='2s'"))
            conn.execute(text("SET LOCAL statement_timeout='5s'"))
            AccountDeletionLifecycleService.lock_user_writes_in_transaction(conn, user_ids=[owner])
            if not conn.execute(
                text("SELECT to_regclass('public.feed_attention_decision_metrics')")
            ).scalar():
                return
            pairs = [{"key": key, "outcome": outcome} for key, outcome in values.items()]
            for offset in range(0, len(pairs), 500):
                rows = (
                    conn.execute(
                        text(f"""WITH admitted AS ({_ADMITTED})
                  UPDATE feed_attention_decision_metrics m SET observed_resolved_at=GREATEST(:now,m.reviewed_at),outcome=v.outcome
                  FROM jsonb_to_recordset(CAST(:values AS jsonb)) AS v(key text,outcome text)
                  WHERE m.user_id=:owner AND m.source_key=v.key AND m.observed_resolved_at IS NULL
                    AND EXISTS(SELECT 1 FROM admitted)
                  RETURNING m.was_blocker,EXTRACT(EPOCH FROM m.observed_resolved_at-m.reviewed_at) AS seconds"""),  # nosec B608 -- _ADMITTED is authored SQL; owner/outcomes use bind parameters.
                        {
                            "owner": owner,
                            "now": now,
                            "values": json.dumps(pairs[offset : offset + 500]),
                        },
                    )
                    .mappings()
                    .all()
                )
                if rows:
                    logger.info(
                        "feed.review_resolution_observed count=%s blockers=%s total_review_seconds=%s",
                        len(rows),
                        sum(bool(row["was_blocker"]) for row in rows),
                        round(sum(float(row["seconds"]) for row in rows)),
                    )
    except Exception as exc:
        logger.warning("feed.resolution_metrics_unavailable error_type=%s", type(exc).__name__)
