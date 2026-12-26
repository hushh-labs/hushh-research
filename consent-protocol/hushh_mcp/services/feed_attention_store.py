"""Owner presentation metadata in Postgres; sources and proof remain elsewhere.

The request reads the runtime switch without a process cache. This Postgres
port can later use the existing shared cache adapter with revision invalidation;
an unqualified distributed cache must never lengthen kill-switch visibility.
"""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime

from hushh_mcp.one_feature_settings import one_feed_attention_uat_admitted
from hushh_mcp.services.feed_attention_policy import AttentionFeedback, AttentionPreferences

logger = logging.getLogger(__name__)
_HHMM = re.compile(r"^([01][0-9]|2[0-3]):[0-5][0-9]$")
_VALID_TIERS = {"default", "digest", "workspace"}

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

    def delete_preference(self, owner: str, kind: str, key: str) -> None:
        if kind not in {"mute_person", "mute_category", "not_interested"}:
            raise ValueError("Unknown attention preference")
        self.db.execute_raw(
            """DELETE FROM feed_attention_preferences
            WHERE user_id=:owner AND kind=:kind AND scope_key=:key""",
            {"owner": owner, "kind": kind, "key": key},
        )

    def list_muted(self, owner: str) -> list[dict]:
        rows = (
            self.db.execute_raw(
                """SELECT kind, scope_key, updated_at
                FROM feed_attention_preferences
                WHERE user_id=:owner
                ORDER BY updated_at DESC""",
                {"owner": owner},
            ).data
            or []
        )
        return [
            {
                "kind": row["kind"],
                "scope_key": row["scope_key"],
                "updated_at": (
                    row["updated_at"].isoformat()
                    if hasattr(row["updated_at"], "isoformat")
                    else str(row["updated_at"])
                ),
            }
            for row in rows
        ]

    def load_preferences(
        self, owner: str, *, default_digest_times: tuple[str, ...]
    ) -> AttentionPreferences:
        digest_times = default_digest_times
        quiet_start: str | None = None
        quiet_end: str | None = None
        focus_mode = False
        subagent_tiers: dict[str, str] = {}
        fav_people: set[str] = set()
        fav_circles: set[str] = set()
        try:
            row = next(
                iter(
                    self.db.execute_raw(
                        """SELECT digest_times, quiet_hours_start, quiet_hours_end,
                          focus_mode, subagent_tiers
                        FROM feed_attention_settings WHERE user_id=:owner""",
                        {"owner": owner},
                    ).data
                    or []
                ),
                None,
            )
            if row:
                raw_times = row.get("digest_times") or []
                valid_times = tuple(t for t in raw_times if isinstance(t, str) and _HHMM.match(t))
                if 1 <= len(valid_times) <= 4:
                    digest_times = valid_times
                quiet_start = row.get("quiet_hours_start")
                quiet_end = row.get("quiet_hours_end")
                focus_mode = row.get("focus_mode") is True
                raw_tiers = row.get("subagent_tiers")
                if isinstance(raw_tiers, str):
                    raw_tiers = json.loads(raw_tiers)
                if isinstance(raw_tiers, dict):
                    subagent_tiers = {
                        str(k): str(v) for k, v in raw_tiers.items() if str(v) in _VALID_TIERS
                    }
        except Exception as exc:
            if not schema_missing_error(exc):
                raise
        try:
            fav_rows = (
                self.db.execute_raw(
                    """SELECT scope_kind, scope_key
                    FROM feed_attention_favourites WHERE user_id=:owner""",
                    {"owner": owner},
                ).data
                or []
            )
            for fav in fav_rows:
                if fav["scope_kind"] == "person":
                    fav_people.add(str(fav["scope_key"]))
                elif fav["scope_kind"] == "circle":
                    fav_circles.add(str(fav["scope_key"]))
        except Exception as exc:
            if not schema_missing_error(exc):
                raise
        return AttentionPreferences(
            digest_times=digest_times,
            quiet_hours_start=quiet_start,
            quiet_hours_end=quiet_end,
            focus_mode=focus_mode,
            subagent_tiers=subagent_tiers,  # type: ignore[arg-type]
            favourite_people=frozenset(fav_people),
            favourite_circles=frozenset(fav_circles),
        )

    def update_settings(
        self,
        owner: str,
        *,
        digest_times: list[str] | None = None,
        quiet_hours_start: str | None = None,
        quiet_hours_end: str | None = None,
        clear_quiet_hours: bool = False,
        focus_mode: bool | None = None,
        subagent_tiers: dict[str, str] | None = None,
        default_digest_times: tuple[str, ...],
    ) -> AttentionPreferences:
        current = self.load_preferences(owner, default_digest_times=default_digest_times)
        next_times = list(current.digest_times)
        if digest_times is not None:
            if not (1 <= len(digest_times) <= 4) or any(
                not isinstance(t, str) or not _HHMM.match(t) for t in digest_times
            ):
                raise ValueError("Invalid digest schedule")
            next_times = sorted(set(digest_times))
        next_start = (
            None
            if clear_quiet_hours
            else (quiet_hours_start if quiet_hours_start is not None else current.quiet_hours_start)
        )
        next_end = (
            None
            if clear_quiet_hours
            else (quiet_hours_end if quiet_hours_end is not None else current.quiet_hours_end)
        )
        if (
            (next_start is not None and not _HHMM.match(next_start))
            or (next_end is not None and not _HHMM.match(next_end))
            or ((next_start is None) != (next_end is None))
            or (next_start is not None and next_start == next_end)
        ):
            raise ValueError("Invalid quiet hours")
        next_focus = current.focus_mode if focus_mode is None else bool(focus_mode)
        next_tiers = dict(current.subagent_tiers)
        if subagent_tiers is not None:
            for agent, tier in subagent_tiers.items():
                if tier not in _VALID_TIERS:
                    raise ValueError("Invalid subagent tier")
                if tier == "default":
                    next_tiers.pop(agent, None)
                else:
                    next_tiers[agent] = tier
        result = self.db.execute_raw(
            """WITH admitted AS (
              SELECT r.feature FROM feed_attention_runtime r
              JOIN feed_attention_activations a ON a.user_id=:owner
              WHERE r.feature='attention_v1' AND r.enabled
              FOR SHARE OF r,a
            )
            INSERT INTO feed_attention_settings(
              user_id, digest_times, quiet_hours_start, quiet_hours_end, focus_mode, subagent_tiers
            )
            SELECT :owner, CAST(:digest_times AS text[]), :quiet_start, :quiet_end, :focus_mode,
              CAST(:subagent_tiers AS jsonb)
            WHERE EXISTS(SELECT 1 FROM admitted)
            ON CONFLICT(user_id) DO UPDATE SET
              digest_times=EXCLUDED.digest_times,
              quiet_hours_start=EXCLUDED.quiet_hours_start,
              quiet_hours_end=EXCLUDED.quiet_hours_end,
              focus_mode=EXCLUDED.focus_mode,
              subagent_tiers=EXCLUDED.subagent_tiers,
              updated_at=now()
            RETURNING user_id""",
            {
                "owner": owner,
                "digest_times": next_times,
                "quiet_start": next_start,
                "quiet_end": next_end,
                "focus_mode": next_focus,
                "subagent_tiers": json.dumps(next_tiers),
            },
        )
        if not result.data:
            raise AttentionUnavailable("Attention is disabled")
        return self.load_preferences(owner, default_digest_times=default_digest_times)

    def set_favourite(self, owner: str, scope_kind: str, scope_key: str, *, enabled: bool) -> None:
        if scope_kind not in {"person", "circle"} or not (1 <= len(scope_key) <= 256):
            raise ValueError("Invalid favourite")
        if not enabled:
            self.db.execute_raw(
                """DELETE FROM feed_attention_favourites
                WHERE user_id=:owner AND scope_kind=:kind AND scope_key=:key""",
                {"owner": owner, "kind": scope_kind, "key": scope_key},
            )
            return
        result = self.db.execute_raw(
            """WITH admitted AS (
              SELECT r.feature FROM feed_attention_runtime r
              JOIN feed_attention_activations a ON a.user_id=:owner
              WHERE r.feature='attention_v1' AND r.enabled
              FOR SHARE OF r,a
            )
            INSERT INTO feed_attention_favourites(user_id, scope_kind, scope_key)
              SELECT :owner, :kind, :key WHERE EXISTS(SELECT 1 FROM admitted)
              ON CONFLICT(user_id, scope_kind, scope_key) DO NOTHING
              RETURNING scope_key""",
            {"owner": owner, "kind": scope_kind, "key": scope_key},
        )
        if not result.data and self.runtime(owner)["enabled"] is not True:
            raise AttentionUnavailable("Attention is disabled")
