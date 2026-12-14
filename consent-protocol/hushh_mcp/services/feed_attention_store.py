"""Owner presentation metadata in Postgres; sources and proof remain elsewhere.

The request reads the runtime switch without a process cache. This Postgres
port can later use the existing shared cache adapter with revision invalidation;
an unqualified distributed cache must never lengthen kill-switch visibility.
"""

from __future__ import annotations

import logging
from datetime import datetime

from hushh_mcp.one_feature_settings import one_feed_attention_uat_admitted
from hushh_mcp.services.feed_attention_policy import AttentionFeedback

logger = logging.getLogger(__name__)

# All fields read/written by migration 489. Do not cache schema or membership:
# rollout removal and rollback must affect the next request.
REQUIRED_SCHEMA = {
    "feed_attention_runtime": {"feature", "enabled", "revision", "updated_at"},
    "feed_attention_activations": {"user_id", "created_at"},
    "feed_attention_case_state": {
        "user_id",
        "case_id",
        "seen_version",
        "dismissed_version",
        "snoozed_until",
        "revision",
        "updated_at",
    },
    "feed_attention_preferences": {"user_id", "kind", "scope_key", "updated_at"},
}


class AttentionUnavailable(ValueError):
    """The owner must use the existing legacy Feed."""


def schema_missing_error(exc: BaseException) -> bool:
    """Recognize typed driver errors, without parsing private SQL or parameters."""
    pending = [exc]
    seen: set[int] = set()
    while pending:
        error = pending.pop()
        if id(error) in seen:
            continue
        seen.add(id(error))
        if getattr(error, "sqlstate", None) in {"42P01", "42703"} or getattr(
            error, "pgcode", None
        ) in {"42P01", "42703"}:
            return True
        for name in ("__cause__", "__context__", "orig"):
            cause = getattr(error, name, None)
            if isinstance(cause, BaseException):
                pending.append(cause)
    return False


def log_schema_fallback() -> None:
    logger.warning(
        "Feed attention is using legacy Feed because a required table or column is missing."
    )


class FeedAttentionStore:
    def __init__(self, db):
        self.db = db

    def runtime(self, owner: str | None = None) -> dict:
        if not one_feed_attention_uat_admitted():
            return {"enabled": False, "revision": "off"}
        try:
            columns = (
                self.db.execute_raw(
                    """SELECT table_name,column_name FROM information_schema.columns
                WHERE table_schema='public' AND table_name=ANY(CAST(:tables AS text[]))""",
                    {"tables": list(REQUIRED_SCHEMA)},
                ).data
                or []
            )
            available: dict[str, set[str]] = {}
            for column in columns:
                available.setdefault(column["table_name"], set()).add(column["column_name"])
            if any(
                not fields <= available.get(table, set())
                for table, fields in REQUIRED_SCHEMA.items()
            ):
                log_schema_fallback()
                return {"enabled": False, "revision": "schema_unavailable"}
            row = next(
                iter(
                    self.db.execute_raw(
                        """SELECT enabled,revision,EXISTS(
                          SELECT 1 FROM feed_attention_activations WHERE user_id=:owner
                        ) AS account_enabled
                        FROM feed_attention_runtime WHERE feature='attention_v1'""",
                        {"owner": owner},
                    ).data
                    or []
                ),
                None,
            )
        except Exception as exc:
            if schema_missing_error(exc):
                log_schema_fallback()
            else:
                logger.warning(
                    "Feed attention is using legacy Feed because its rollout configuration could not be read."
                )
            return {"enabled": False, "revision": "unavailable"}
        return {
            "enabled": bool(
                owner and row and row["enabled"] is True and row["account_enabled"] is True
            ),
            "revision": str(row["revision"]) if row else "off",
        }

    def states(self, owner: str) -> dict[str, dict]:
        return {
            row["case_id"]: row
            for row in self.db.execute_raw(
                "SELECT case_id,seen_version,dismissed_version,snoozed_until,revision FROM feed_attention_case_state WHERE user_id=:owner",
                {"owner": owner},
            ).data
            or []
        }

    def feedback(self, owner: str, states: dict[str, dict]) -> list[AttentionFeedback]:
        values = []
        for key, row in states.items():
            if row["dismissed_version"]:
                values.append(AttentionFeedback("dismiss", key, row["dismissed_version"]))
            if row["snoozed_until"]:
                values.append(AttentionFeedback("snooze", key, until=row["snoozed_until"]))
        for row in (
            self.db.execute_raw(
                "SELECT kind,scope_key FROM feed_attention_preferences WHERE user_id=:owner",
                {"owner": owner},
            ).data
            or []
        ):
            values.append(AttentionFeedback(row["kind"], row["scope_key"]))
        return values

    def set_case(
        self,
        owner: str,
        case_id: str,
        version: str,
        *,
        operation: str,
        until: datetime | None = None,
    ) -> None:
        # Auth and the current-source material revision are checked by the
        # owning service. Callers cannot supply a field name or preference key.
        fields = {"seen": "seen_version", "dismiss": "dismissed_version", "snooze": "snoozed_until"}
        if operation not in fields:
            raise ValueError("Unknown attention action")
        column = fields[operation]
        result = self.db.execute_raw(
            f"""WITH admitted AS (
              SELECT r.feature FROM feed_attention_runtime r
              JOIN feed_attention_activations a ON a.user_id=:owner
              WHERE r.feature='attention_v1' AND r.enabled
              FOR SHARE OF r,a
            )
            INSERT INTO feed_attention_case_state(user_id,case_id,{column})
              SELECT :owner,:case_id,:value WHERE EXISTS(SELECT 1 FROM admitted)
              ON CONFLICT(user_id,case_id) DO UPDATE SET {column}=EXCLUDED.{column},
                revision=feed_attention_case_state.revision+1,updated_at=now()
              RETURNING case_id""",  # nosec B608 -- closed column map; owner/value are bound.
            {
                "owner": owner,
                "case_id": case_id,
                "value": until if operation == "snooze" else version,
            },
        )
        if not result.data:
            raise AttentionUnavailable("Attention is disabled")

    def set_preference(self, owner: str, kind: str, key: str) -> None:
        if kind not in {"mute_person", "mute_category", "not_interested"}:
            raise ValueError("Unknown attention preference")
        result = self.db.execute_raw(
            """WITH admitted AS (
              SELECT r.feature FROM feed_attention_runtime r
              JOIN feed_attention_activations a ON a.user_id=:owner
              WHERE r.feature='attention_v1' AND r.enabled
              FOR SHARE OF r,a
            )
            INSERT INTO feed_attention_preferences(user_id,kind,scope_key)
              SELECT :owner,:kind,:key WHERE EXISTS(SELECT 1 FROM admitted)
              ON CONFLICT(user_id,kind,scope_key) DO UPDATE SET updated_at=now()
              RETURNING kind""",
            {"owner": owner, "kind": kind, "key": key},
        )
        if not result.data:
            raise AttentionUnavailable("Attention is disabled")
