"""Opt-in attention composition over the existing Feed and source authorities."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import time
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from functools import wraps
from typing import Callable, ParamSpec, TypeVar

from hushh_mcp.services.feed_activity_policy import POLICY, POLICY_REVISION
from hushh_mcp.services.feed_attention_policy import (
    AttentionConfig,
    AttentionFeedback,
    build_seller_digest,
    group_cases,
    price_breakdown,
    select_attention,
)
from hushh_mcp.services.feed_attention_sources import read_source_rows, source_event
from hushh_mcp.services.feed_attention_store import (
    AttentionUnavailable,
    FeedAttentionStore,
    log_schema_fallback,
    schema_missing_error,
)
from hushh_mcp.services.feed_search_contract import cursor_mac

P = ParamSpec("P")
R = TypeVar("R")
logger = logging.getLogger(__name__)


def legacy_on_missing_schema(method: Callable[P, R]) -> Callable[P, R]:
    """A schema rollout race selects legacy just like the admission check."""

    @wraps(method)
    def guarded(*args: P.args, **kwargs: P.kwargs) -> R:
        try:
            return method(*args, **kwargs)
        except Exception as exc:
            if not schema_missing_error(exc):
                raise
            log_schema_fallback()
            raise AttentionUnavailable("Attention is disabled") from None

    return guarded


class AttentionChanged(ValueError):
    pass


class FeedAttentionService:
    def __init__(self, reader, *, clock=None):
        self.reader = reader
        self.store = FeedAttentionStore(reader._get_db())
        self.config = AttentionConfig.from_contract(POLICY)
        self.fee_bps = int(POLICY["attention_contract"]["commerce"]["hussh_fee_bps"])
        self.clock = clock or (lambda: datetime.now(timezone.utc))

    def capabilities(self, owner: str) -> dict:
        from hushh_mcp.one_feature_settings import one_feed_attention_uat_admitted
        from hushh_mcp.services.feed_attention_digest import schema_ready

        runtime = self.store.runtime(owner)
        digest_available = False
        if runtime["enabled"] and one_feed_attention_uat_admitted():
            with self.reader._get_db().engine.begin() as conn:
                digest_available = schema_ready(conn)

        return {
            **runtime,
            "admitted": one_feed_attention_uat_admitted(),
            "policy_revision": POLICY_REVISION,
            "config": asdict(self.config),
            "digest_mode": "scheduled" if digest_available else "overflow_only",
        }

    def _require_enabled(self, owner: str) -> None:
        if self.store.runtime(owner)["enabled"] is not True:
            raise AttentionUnavailable("Attention is disabled")

    def _snapshot(self, owner: str, *, measure: bool = True):
        self._require_enabled(owner)
        now = self.clock()
        rows = read_source_rows(self.reader, owner)
        events, by_source = [], {}
        for row in rows:
            event = source_event(row, owner, self.config, now)
            if event is not None:
                events.append(event)
                by_source[event.receipt_id] = row
        states = self.store.states(owner)
        feedback = self.store.feedback(owner, states)
        preferences = self.store.load_preferences(
            owner, default_digest_times=self.config.digest_times
        )
        if preferences.time_zone:
            from hushh_mcp.services.feed_attention_digest import validated_zone

            now = now.astimezone(validated_zone(preferences.time_zone))
        # Opening a confirmed informational result collapses that material
        # revision. Unresolved decisions remain available in Needs you.
        for case in group_cases(events, now, self.config):
            legacy_read = all(
                by_source[event.receipt_id].get("read_at") is not None for event in case.events
            )
            if not case.needs_you and (
                states.get(case.id, {}).get("seen_version") == case.material_version
                or (case.id not in states and legacy_read)
            ):
                feedback.append(AttentionFeedback("dismiss", case.id, case.material_version))
        selection = select_attention(events, feedback, now, self.config, preferences=preferences)
        from hushh_mcp.services.feed_attention_metrics import observe_resolutions

        if measure:
            observe_resolutions(self.reader._get_db(), owner, events, now)
        return now, events, by_source, states, preferences, selection

    def _sign_cursor(self, owner: str, view: str, offset: int, revision: str) -> str:
        payload = {
            "v": 1,
            "view": view,
            "offset": offset,
            "revision": revision,
            "expires": int(time.time()) + 900,
        }
        encoded = (
            base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode())
            .decode()
            .rstrip("=")
        )
        return f"{encoded}.{cursor_mac(encoded, 'feed-attention-v1:' + owner)}"

    def _offset(self, owner: str, view: str, cursor: str | None, revision: str) -> int:
        if cursor is None:
            return 0
        import hmac

        try:
            if len(cursor) > 1024:
                raise ValueError
            encoded, signature = cursor.rsplit(".", 1)
            if not hmac.compare_digest(
                signature, cursor_mac(encoded, "feed-attention-v1:" + owner)
            ):
                raise ValueError
            value = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
            if set(value) != {"v", "view", "offset", "revision", "expires"} or value["v"] != 1:
                raise ValueError
            if (
                value["view"] != view
                or value["revision"] != revision
                or value["expires"] <= time.time()
            ):
                raise ValueError
            if type(value["offset"]) is not int or value["offset"] < 0:
                raise ValueError
            return value["offset"]
        except (ValueError, TypeError, KeyError):
            raise AttentionChanged("Feed changed. Refresh this view.") from None

    def _case(self, case, rows: dict, states: dict, preferences=None) -> dict:
        latest = case.latest
        people = {event.person_key for event in case.events if event.person_key}
        single_person = next(iter(people)) if len(people) == 1 else None
        circles = {
            event.proof["circle_key"] for event in case.events if event.proof.get("circle_key")
        }
        single_circle = next(iter(circles)) if len(circles) == 1 else None
        is_favourite = bool(
            preferences
            and (
                (single_person and single_person in preferences.favourite_people)
                or (single_circle and single_circle in preferences.favourite_circles)
            )
        )
        children = []
        for event in sorted(
            case.events, key=lambda value: (value.occurred_at, value.source_id), reverse=True
        ):
            row = rows[event.receipt_id]
            item = (
                self.reader._to_item(row, str(row["user_id"])) if str(row["id"]).isdigit() else None
            )
            children.append(
                {
                    "source_id": event.source_id,
                    "receipt_id": event.receipt_id,
                    "operation_key": row["thread_key"],
                    "state": event.state,
                    "destination": event.proof.get("source_destination"),
                    "item": item,
                    "location_grant": {
                        "id": row["attention_location"]["id"],
                        "owned": row["attention_location"].get("owner") is True,
                        "active": row["attention_location"].get("active") is True,
                        "kind": row["attention_location"].get("kind", "share"),
                        "expires_at": row["attention_location"].get("expires_at"),
                    }
                    if (row.get("attention_location") or {}).get("id")
                    else None,
                }
            )
        state, expires = latest.state, latest.expires_at
        if latest.intent in {"location_share", "location_check_in"} and len(children) > 1:
            states_of_grants = {event.state for event in case.events}
            if len(states_of_grants) > 1:
                state = "partially active" if "active" in states_of_grants else "ended"
            if len({event.expires_at for event in case.events}) > 1:
                expires = None
        return {
            "id": case.id,
            "material_version": case.material_version,
            "intent": latest.intent,
            "object_id": latest.object_id,
            "session_id": latest.session_id,
            "agent": latest.subagent,
            "category": latest.category,
            "person_key": single_person,
            "circle_key": single_circle,
            "is_favourite": is_favourite,
            "is_favourite_person": bool(
                preferences and single_person in preferences.favourite_people
            ),
            "is_favourite_circle": bool(
                preferences and single_circle in preferences.favourite_circles
            ),
            "tier": case.tier,
            "why": case.why,
            "state": state,
            "needs_you": case.needs_you,
            "protected": case.protected,
            "at": latest.occurred_at.isoformat(),
            "expires_at": expires.isoformat() if expires else None,
            "destination": latest.destination,
            "next_action": latest.next_action,
            "child_count": len(children),
            "children": children,
            "unread": self._unread(case, rows, states),
            "proof": self._proof(case, people, rows),
        }

    def _proof(self, case, people: set[str], rows: dict) -> dict:
        """Who, what, money, term and history, answerable from detail alone."""
        facts: dict = {}
        for event in sorted(case.events, key=lambda value: (value.occurred_at, value.source_id)):
            facts.update(event.proof)
        money = price_breakdown(
            facts.get("price_cents"),
            fee_bps=self.fee_bps,
            owner_earning_cents=facts.get("owner_earning_cents"),
        )
        return {
            "people_count": len(people),
            "actor_labels": sorted(
                {
                    " ".join(
                        str(
                            (rows[event.receipt_id].get("metadata") or {}).get(
                                "search_current_name"
                            )
                            or rows[event.receipt_id].get("actor_label")
                            or ""
                        ).split()
                    )[:160]
                    for event in case.events
                }
                - {""}
            )[:20],
            "scope": case.latest.category,
            "money": money,
            "commerce_money": facts.get("commerce_money"),
            "term_expires_at": facts.get("term_expires_at"),
            "request_expires_at": facts.get("request_expires_at"),
            "requested_access_days": facts.get("requested_access_days"),
            "approved_access_days": facts.get("approved_access_days"),
            "payout_state": facts.get("payout_state"),
            "negotiation": facts.get("negotiation"),
            "history": [
                {"state": event.state, "at": event.occurred_at.isoformat()}
                for event in sorted(
                    case.events,
                    key=lambda value: (value.occurred_at, value.source_id),
                    reverse=True,
                )[:20]
            ],
        }

    @staticmethod
    def _unread(case, rows, states) -> bool:
        if case.id in states and states[case.id].get("seen_version") is not None:
            return bool(states[case.id]["seen_version"] != case.material_version)
        return any(rows[event.receipt_id].get("read_at") is None for event in case.events)

    @legacy_on_missing_schema
    def page(self, owner: str, *, view="for_you", cursor=None, limit=20) -> dict:
        if view not in {"for_you", "following", "needs_you", "digest"}:
            raise ValueError("Unknown attention view")
        now, events, rows, states, preferences, selection = self._snapshot(owner)
        cases = {
            "for_you": selection.visible,
            "following": selection.following,
            "needs_you": selection.needs_you,
            "digest": selection.digest,
        }[view]
        revision = hashlib.sha256(
            json.dumps(
                [
                    POLICY_REVISION,
                    view,
                    [(case.id, case.material_version) for case in cases],
                    selection.suppressed,
                ],
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        offset = self._offset(owner, view, cursor, revision)
        size = max(1, min(limit, 100))
        page = cases[offset : offset + size]
        all_cases = [*selection.live, *selection.visible, *selection.digest]
        result = {
            "items": [self._case(case, rows, states, preferences) for case in page],
            "live": [self._case(case, rows, states, preferences) for case in selection.live],
            "next_cursor": self._sign_cursor(owner, view, offset + size, revision)
            if offset + size < len(cases)
            else None,
            "revision": revision,
            "view": view,
            "overflow_count": len(selection.digest),
            "following_count": len(selection.following),
            "needs_you_count": len(selection.needs_you),
            # Persistent across every view: a pending decision never hides
            # behind a tab, a load state or search.
            "needs_you_preview": [
                self._case(case, rows, states, preferences)
                for case in [
                    case for case in selection.needs_you if case.id not in selection.suppressed
                ][:3]
            ],
            "unread_count": sum(self._unread(case, rows, states) for case in all_cases),
            "covered_operation_keys": sorted(
                {rows[event.receipt_id]["thread_key"] for event in events}
            ),
            "seller_digest": build_seller_digest(events, now),
            "config": asdict(self.config),
        }

        self._require_enabled(owner)
        ids = [case.id for case in all_cases]
        logger.info(
            "feed.attention_page view=%s cards=%s needs_you=%s digest=%s duplicate_cases=%s",
            view,
            len(page),
            len(selection.needs_you),
            len(selection.digest),
            len(ids) - len(set(ids)),
        )
        return result

    @legacy_on_missing_schema
    def preferences(self, owner: str) -> dict:
        self._require_enabled(owner)
        from hushh_mcp.services.feed_attention_digest import schema_ready

        with self.reader._get_db().engine.begin() as conn:
            digest_available = schema_ready(conn)
        prefs = self.store.load_preferences(owner, default_digest_times=self.config.digest_times)
        muted = self.store.list_muted(owner)
        self._require_enabled(owner)
        return {
            "digest_times": list(prefs.digest_times),
            "quiet_hours_start": prefs.quiet_hours_start,
            "quiet_hours_end": prefs.quiet_hours_end,
            "focus_mode": prefs.focus_mode,
            "subagent_tiers": dict(prefs.subagent_tiers),
            "favourite_people": sorted(prefs.favourite_people),
            "favourite_circles": sorted(prefs.favourite_circles),
            "time_zone": prefs.time_zone,
            "digest_enabled": prefs.digest_enabled,
            "schedule_revision": prefs.schedule_revision,
            "digest_available": digest_available,
            "muted": muted,
        }

    @legacy_on_missing_schema
    def update_preferences(
        self,
        owner: str,
        *,
        digest_times: list[str] | None = None,
        quiet_hours_start: str | None = None,
        quiet_hours_end: str | None = None,
        clear_quiet_hours: bool = False,
        focus_mode: bool | None = None,
        subagent_tiers: dict[str, str] | None = None,
        time_zone: str | None = None,
        digest_enabled: bool | None = None,
    ) -> dict:
        self._require_enabled(owner)
        self.store.update_settings(
            owner,
            digest_times=digest_times,
            quiet_hours_start=quiet_hours_start,
            quiet_hours_end=quiet_hours_end,
            clear_quiet_hours=clear_quiet_hours,
            focus_mode=focus_mode,
            subagent_tiers=subagent_tiers,
            time_zone=time_zone,
            digest_enabled=digest_enabled,
            default_digest_times=self.config.digest_times,
        )
        return self.preferences(owner)

    @legacy_on_missing_schema
    def delete_preference(self, owner: str, kind: str, scope_key: str) -> dict:
        self._require_enabled(owner)
        self.store.delete_preference(owner, kind, scope_key)
        return {"status": "deleted", "kind": kind, "scope_key": scope_key}

    @legacy_on_missing_schema
    def search_proof(self, owner: str, **criteria) -> dict:
        self._require_enabled(owner)
        # Exact source authorization is still applied. Preferences and
        # attention dismissal deliberately do not filter this proof reader.
        result = self.reader._activity_reader(
            historical=True, include_dismissed=True
        ).search_activity(owner, **criteria)
        if not isinstance(result, dict):
            raise AttentionUnavailable("Proof search is unavailable")
        logger.info("feed.proof_records_returned count=%s", len(result.get("items", [])))
        self._require_enabled(owner)
        return result

    @legacy_on_missing_schema
    def detail(self, owner: str, case_id: str) -> dict | None:
        now, events, rows, states, preferences, _ = self._snapshot(owner)
        case = next(
            (
                case
                for case in group_cases(events, now, self.config, include_workspace=True)
                if case.id == case_id
            ),
            None,
        )
        result = self._case(case, rows, states, preferences) if case else None
        if result:
            receipts = [
                int(event.receipt_id)
                for event in sorted(case.events, key=lambda value: value.occurred_at, reverse=True)
                if event.receipt_id.isdigit()
            ]
            if receipts:
                history = self.reader._activity_reader(
                    historical=True, include_dismissed=True
                ).operation_histories(owner, item_ids=receipts[:1000])
                if history:
                    result["recorded_history"] = history["milestones"]
                    result["more_history"] = history["more_milestones"] or len(receipts) > 1000
        self._require_enabled(owner)
        return result

    @legacy_on_missing_schema
    def feedback(self, owner: str, case_id: str, version: str, operation: str) -> dict:
        now, events, _, _, _, _ = self._snapshot(owner)
        case = next(
            (case for case in group_cases(events, now, self.config) if case.id == case_id), None
        )
        if case is None or case.material_version != version:
            raise AttentionChanged("This case changed. Review its current state.")
        if case.protected and operation not in {
            "seen",
            "favourite_person",
            "unfavourite_person",
            "favourite_circle",
            "unfavourite_circle",
        }:
            raise AttentionChanged("This live alert or blocking failure must stay visible.")
        if operation in {"seen", "dismiss", "snooze"}:
            until = now + timedelta(days=self.config.snooze_days) if operation == "snooze" else None
            self.store.set_case(
                owner, case.id, case.material_version, operation=operation, until=until
            )
            if operation == "seen":
                from hushh_mcp.services.feed_attention_metrics import record_review

                record_review(self.reader._get_db(), owner, case, now)
        elif operation in {"mute_person", "mute_category", "not_interested"}:
            people = {event.person_key for event in case.events if event.person_key}
            key = {
                "mute_person": next(iter(people)) if len(people) == 1 else None,
                "mute_category": case.latest.category,
                "not_interested": case.latest.intent,
            }[operation]
            if not key:
                raise AttentionChanged("Choose a person from the case detail.")
            self.store.set_preference(owner, operation, key)
        elif operation in {"favourite_person", "unfavourite_person"}:
            people = {event.person_key for event in case.events if event.person_key}
            key = next(iter(people)) if len(people) == 1 else None
            if not key:
                raise AttentionChanged("Choose a person from the case detail.")
            self.store.set_favourite(
                owner, "person", key, enabled=(operation == "favourite_person")
            )
        elif operation in {"favourite_circle", "unfavourite_circle"}:
            circles = {
                event.proof["circle_key"] for event in case.events if event.proof.get("circle_key")
            }
            if len(circles) != 1:
                raise AttentionChanged("Choose a circle from the case detail.")
            self.store.set_favourite(
                owner, "circle", next(iter(circles)), enabled=operation == "favourite_circle"
            )
        else:
            raise ValueError("Unknown attention feedback")
        logger.info("feed.presentation_feedback operation=%s", operation)
        return {"status": "updated", "case_id": case.id}
