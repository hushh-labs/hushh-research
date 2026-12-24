"""Opt-in attention composition over the existing Feed and source authorities."""

from __future__ import annotations

import base64
import hashlib
import json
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
    is_action_required_case,
    is_urgent_case,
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

        return {
            **self.store.runtime(owner),
            "admitted": one_feed_attention_uat_admitted(),
            "policy_revision": POLICY_REVISION,
            "config": asdict(self.config),
            "digest_mode": "overflow_only",
        }

    def _require_enabled(self, owner: str) -> None:
        if self.store.runtime(owner)["enabled"] is not True:
            raise AttentionUnavailable("Attention is disabled")

    def _snapshot(self, owner: str):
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

    def _case(self, case, rows: dict, states: dict, preferences=None, now=None) -> dict:
        latest = case.latest
        people = {event.person_key for event in case.events if event.person_key}
        single_person = next(iter(people)) if len(people) == 1 else None
        is_favourite = bool(
            preferences
            and (
                any(
                    event.person_key in preferences.favourite_people
                    for event in case.events
                    if event.person_key
                )
                or any(event.object_id in preferences.favourite_circles for event in case.events)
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
                    "destination": event.destination,
                    "item": item,
                }
            )
        state, expires = latest.state, latest.expires_at
        if latest.intent == "location_check_in" and len(children) > 1:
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
            "is_favourite": is_favourite,
            "tier": case.tier,
            "why": case.why,
            "state": state,
            "needs_you": case.needs_you,
            "protected": case.protected,
            "is_urgent": is_urgent_case(case, now) if now is not None else case.protected,
            "at": latest.occurred_at.isoformat(),
            "expires_at": expires.isoformat() if expires else None,
            "destination": latest.destination,
            "next_action": latest.next_action,
            "child_count": len(children),
            "children": children,
            "unread": self._unread(case, rows, states),
            "proof": self._proof(case, people),
        }

    def _proof(self, case, people: set[str]) -> dict:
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
            "scope": case.latest.category,
            "money": money,
            "term_expires_at": facts.get("term_expires_at"),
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
    def page(self, owner: str, *, view="for_you", cursor=None, limit: int | None = None) -> dict:
        if view not in {"for_you", "following", "needs_you", "digest"}:
            raise ValueError("Unknown attention view")
        now, events, rows, states, preferences, selection = self._snapshot(owner)
        # Default "for_you" view shows ONLY action-needed items (urgent pinned on top,
        # then latest remaining); passive outcomes stay in digest / searchable All activity.
        digest_cases = [
            *[case for case in selection.visible if not is_action_required_case(case)],
            *selection.digest,
        ]
        cases = {
            "for_you": selection.needs_you,
            "following": selection.following,
            "needs_you": selection.needs_you,
            "digest": digest_cases,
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
        urgent_in_cases = sum(1 for case in cases if is_urgent_case(case, now))
        total_urgent = len(selection.live) + urgent_in_cases
        if view == "for_you" and cursor is None:
            # First load (and full-budget refreshes) enforce one consistent total
            # visible budget across live alerts + action cards, while always showing
            # every urgent card if urgent count exceeds the budget.
            target_total = self.config.act_today_cap if limit is None else max(1, min(limit, 50))
            slots_for_items = max(0, target_total - len(selection.live))
            size = max(slots_for_items, urgent_in_cases)
        else:
            size = max(1, min(limit if limit is not None else 20, 50))
        page = cases[offset : offset + size]
        remaining_count = max(0, len(cases) - (offset + len(page)))
        all_action_cases = [*selection.live, *selection.needs_you]
        result = {
            "items": [self._case(case, rows, states, preferences, now) for case in page],
            "live": [self._case(case, rows, states, preferences, now) for case in selection.live],
            "next_cursor": self._sign_cursor(owner, view, offset + len(page), revision)
            if remaining_count > 0
            else None,
            "remaining_count": remaining_count,
            "total_count": len(cases),
            "urgent_count": total_urgent,
            "revision": revision,
            "view": view,
            "overflow_count": len(digest_cases),
            "following_count": len(selection.following),
            "needs_you_count": len(selection.needs_you),
            "needs_you_preview": [
                self._case(case, rows, states, preferences, now) for case in selection.needs_you[:5]
            ],
            "unread_count": sum(self._unread(case, rows, states) for case in all_action_cases),
            "covered_operation_keys": sorted(
                {rows[event.receipt_id]["thread_key"] for event in events}
            ),
            "seller_digest": build_seller_digest(events, now),
            "config": asdict(self.config),
        }

        self._require_enabled(owner)
        return result

    @legacy_on_missing_schema
    def preferences(self, owner: str) -> dict:
        self._require_enabled(owner)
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
        result = self._case(case, rows, states, preferences, now) if case else None
        self._require_enabled(owner)
        return result

    @legacy_on_missing_schema
    def feedback(self, owner: str, case_id: str, version: str, operation: str) -> dict:
        now, events, _, _, _, _ = self._snapshot(owner)
        include_workspace = operation in {"seen", "favourite_person", "unfavourite_person"}
        case = next(
            (
                case
                for case in group_cases(
                    events, now, self.config, include_workspace=include_workspace
                )
                if case.id == case_id
            ),
            None,
        )
        if case is None or case.material_version != version:
            raise AttentionChanged("This case changed. Review its current state.")
        if case.protected and operation not in {"seen", "favourite_person", "unfavourite_person"}:
            raise AttentionChanged("This live alert or blocking failure must stay visible.")
        if operation in {"seen", "dismiss", "snooze"}:
            until = now + timedelta(days=self.config.snooze_days) if operation == "snooze" else None
            self.store.set_case(
                owner, case.id, case.material_version, operation=operation, until=until
            )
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
        else:
            raise ValueError("Unknown attention feedback")
        return {"status": "updated", "case_id": case.id}
