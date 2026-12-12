"""Owner presentation metadata in Postgres; sources and proof remain elsewhere.

The request reads the runtime switch without a process cache. This Postgres
port can later use the existing shared cache adapter with revision invalidation;
an unqualified distributed cache must never lengthen kill-switch visibility.
"""

from __future__ import annotations

from datetime import datetime

from hushh_mcp.one_feature_settings import one_feed_attention_uat_admitted
from hushh_mcp.services.feed_attention_policy import AttentionFeedback


class FeedAttentionStore:
    def __init__(self, db):
        self.db = db

    def runtime(self) -> dict:
        if not one_feed_attention_uat_admitted():
            return {"enabled": False, "revision": "off"}
        try:
            row = next(
                iter(
                    self.db.execute_raw(
                        "SELECT enabled,revision FROM feed_attention_runtime WHERE feature='attention_v1'",
                        {},
                    ).data
                    or []
                ),
                None,
            )
        except Exception:
            # Old schema or unavailable switch must not enable the new reader.
            return {"enabled": False, "revision": "unavailable"}
        return {
            "enabled": bool(row and row["enabled"] is True),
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
        self.db.execute_raw(
            f"""INSERT INTO feed_attention_case_state(user_id,case_id,{column})
              VALUES(:owner,:case_id,:value)
              ON CONFLICT(user_id,case_id) DO UPDATE SET {column}=EXCLUDED.{column},
                revision=feed_attention_case_state.revision+1,updated_at=now()""",  # nosec B608 -- closed column map, bound owner and values.
            {
                "owner": owner,
                "case_id": case_id,
                "value": until if operation == "snooze" else version,
            },
        )

    def set_preference(self, owner: str, kind: str, key: str) -> None:
        if kind not in {"mute_person", "mute_category", "not_interested"}:
            raise ValueError("Unknown attention preference")
        self.db.execute_raw(
            """INSERT INTO feed_attention_preferences(user_id,kind,scope_key)
              VALUES(:owner,:kind,:key) ON CONFLICT(user_id,kind,scope_key)
              DO UPDATE SET updated_at=now()""",
            {"owner": owner, "kind": kind, "key": key},
        )
