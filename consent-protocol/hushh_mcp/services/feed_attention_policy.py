"""Typed presentation policy over confirmed owner cases, never action authority.

Source adapters supply the closed facts below. This module cannot send, grant,
pay, classify user prose, or change a source record. Legacy Feed reads do not use
this policy. Attention dismissal is deliberately separate from source history.
"""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Literal

Actionability = Literal["act", "approve", "inform"]
Materiality = Literal["decision", "change", "outcome", "requested_result", "blocker", "routine"]
FeedbackKind = Literal["dismiss", "mute_person", "mute_category", "not_interested", "snooze"]


@dataclass(frozen=True)
class AttentionConfig:
    act_today_cap: int = 5
    informational_batch_hours: int = 4
    max_consecutive_source: int = 2
    snooze_days: int = 30
    expiry_warning_days: tuple[int, ...] = (7, 1)
    digest_times: tuple[str, ...] = ("09:00", "14:00", "19:00")

    @classmethod
    def from_contract(cls, policy: dict) -> "AttentionConfig":
        values = dict(policy["attention_contract"]["defaults"])
        values["expiry_warning_days"] = tuple(values["expiry_warning_days"])
        if "digest_times" in values:
            values["digest_times"] = tuple(values["digest_times"])
        return cls(**values)

    def __post_init__(self) -> None:
        if not 1 <= self.act_today_cap <= 100:
            raise ValueError("Invalid attention cap")
        if not 1 <= self.informational_batch_hours <= 24:
            raise ValueError("Invalid informational window")
        if not 1 <= self.max_consecutive_source <= self.act_today_cap:
            raise ValueError("Invalid consecutive-source limit")
        if not 1 <= self.snooze_days <= 365:
            raise ValueError("Invalid snooze duration")
        if not self.expiry_warning_days or any(day < 1 for day in self.expiry_warning_days):
            raise ValueError("Invalid expiry warnings")
        if not 1 <= len(self.digest_times) <= 4:
            raise ValueError("Invalid digest schedule")


SubagentTierDefault = Literal["default", "digest", "workspace"]


@dataclass(frozen=True)
class AttentionPreferences:
    """Owner Feed schedule, Focus/quiet hours, per-subagent tiers, and favourites."""

    digest_times: tuple[str, ...] = ("09:00", "14:00", "19:00")
    quiet_hours_start: str | None = None
    quiet_hours_end: str | None = None
    focus_mode: bool = False
    subagent_tiers: dict[str, SubagentTierDefault] = field(default_factory=dict)
    favourite_people: frozenset[str] = frozenset()
    favourite_circles: frozenset[str] = frozenset()


def _in_quiet_hours(now: datetime, start: str | None, end: str | None) -> bool:
    if not start or not end:
        return False
    try:
        sh, sm = (int(part) for part in start.split(":", 1))
        eh, em = (int(part) for part in end.split(":", 1))
    except (ValueError, AttributeError):
        return False
    current = now.hour * 60 + now.minute
    start_m = sh * 60 + sm
    end_m = eh * 60 + em
    if start_m == end_m:
        return False
    if start_m < end_m:
        return start_m <= current < end_m
    return current >= start_m or current < end_m


@dataclass(frozen=True)
class AttentionEvent:
    # Required producer contract. IDs are verified source references, not labels.
    intent: str
    object_id: str
    actors: tuple[str, ...]
    subagent: str
    actionability: Actionability
    urgency_deadline: datetime | None
    materiality: Materiality
    session_id: str
    dedupe_key: str
    receipt_id: str
    expires_at: datetime | None
    sensitivity: Literal["normal", "private", "safety"]
    # Closed current-source facts, populated only after owner authorization.
    source_id: str
    source_version: str
    occurred_at: datetime
    state: str
    destination: str
    verified: bool = False
    current: bool = False
    delegated: bool = False
    confirmed: bool = False
    next_action: str | None = None
    exception: bool = False
    active_emergency: bool = False
    schedule_failure: bool = False
    person_key: str | None = None
    category: str = ""
    # Closed, participant-scoped presentation facts for the proof detail
    # (price cents, payout state, term end). Never names, content or values
    # of the shared information. Excluded from identity and equality.
    proof: dict = field(default_factory=dict, compare=False, hash=False)

    @property
    def parent_id(self) -> str:
        return hashlib.sha256(
            json.dumps(
                [self.intent, self.object_id, self.session_id], separators=(",", ":")
            ).encode()
        ).hexdigest()

    @property
    def case_id(self) -> str:
        identity = [self.intent, self.object_id, self.session_id]
        if self.active_emergency or self.exception:
            identity += [self.source_id]
        return hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode()).hexdigest()


@dataclass(frozen=True)
class AttentionFeedback:
    kind: FeedbackKind
    key: str
    material_version: str | None = None
    until: datetime | None = None


def price_breakdown(
    gross_cents: int | None,
    *,
    fee_bps: int,
    owner_earning_cents: int | None = None,
) -> dict | None:
    """Price, Hussh fee and net for a priced request, never an estimate.

    The Hussh fee uses the same half-up basis-point rounding as the payout
    ledger. The processor fee is only known after payment, so net is reported
    only when the ledger has recorded the owner's actual earning.
    """
    if type(gross_cents) is not int or gross_cents <= 0:
        return None
    fee = (gross_cents * fee_bps + 5000) // 10000
    net = owner_earning_cents if type(owner_earning_cents) is int else None
    processing = gross_cents - fee - net if net is not None else None
    return {
        "price_cents": gross_cents,
        "hussh_fee_cents": fee,
        "hussh_fee_bps": fee_bps,
        "processing_fee_cents": processing if processing is not None and processing >= 0 else None,
        "net_cents": net,
        "currency": "usd",
    }


def why_shown(case: "AttentionCase", now: datetime) -> str:
    """One truthful line explaining why a case is in Feed."""
    if case.tier == 3:
        return "Stored in your history"
    rows = [row for row in case.events if not row.exception or row.case_id == case.id]
    if any(row.active_emergency for row in rows):
        return "An emergency is active"
    if any(row.schedule_failure for row in rows):
        return "A scheduled task did not run"
    if any(row.materiality == "blocker" for row in rows):
        return "Important work is blocked"
    deadlines = [row.urgency_deadline for row in rows if row.urgency_deadline]
    soon = bool(deadlines) and min(deadlines) - now <= timedelta(days=1)
    if any(row.actionability != "inform" for row in rows):
        if any("price" in (row.next_action or "").lower() for row in rows):
            return "A request needs your price"
        return "This expires within a day" if soon else "A decision needs you"
    if soon:
        return "This expires within a day"
    if any(row.materiality == "change" for row in rows):
        return "Something you rely on changed"
    return "Work you requested is confirmed"


@dataclass
class AttentionCase:
    id: str
    events: list[AttentionEvent]
    tier: int
    material_version: str
    why: str

    @property
    def latest(self) -> AttentionEvent:
        return max(self.events, key=lambda event: (event.occurred_at, event.source_id))

    @property
    def needs_you(self) -> bool:
        return any(
            event.actionability != "inform" and (not event.exception or event.case_id == self.id)
            for event in self.events
        )

    @property
    def protected(self) -> bool:
        return any(
            (event.active_emergency or event.schedule_failure)
            and (not event.exception or event.case_id == self.id)
            for event in self.events
        )


@dataclass
class AttentionSelection:
    live: list[AttentionCase] = field(default_factory=list)
    visible: list[AttentionCase] = field(default_factory=list)
    digest: list[AttentionCase] = field(default_factory=list)
    needs_you: list[AttentionCase] = field(default_factory=list)
    following: list[AttentionCase] = field(default_factory=list)
    suppressed: list[str] = field(default_factory=list)


def eligible(event: AttentionEvent, now: datetime) -> bool:
    if not event.verified or not event.current:
        return False
    if not all(
        (
            event.intent,
            event.object_id,
            event.actors,
            event.subagent,
            event.state,
            event.session_id,
            event.dedupe_key,
            event.source_id,
            event.receipt_id,
            event.source_version,
            event.destination,
            event.category,
        )
    ):
        return False
    if not event.destination.startswith("/") or event.destination.startswith("//"):
        return False
    if event.active_emergency:
        return event.sensitivity == "safety" and event.confirmed
    if event.actionability != "inform" and event.expires_at and event.expires_at <= now:
        return False
    if event.materiality == "routine":
        return False
    if event.materiality == "decision":
        return event.actionability != "inform" and bool(event.next_action)
    if event.materiality == "blocker":
        return bool(event.next_action)
    if event.materiality in {"outcome", "requested_result"}:
        return event.delegated and event.confirmed
    return event.materiality == "change" and event.confirmed


def material_version(events: list[AttentionEvent], now: datetime, config: AttentionConfig) -> str:
    """Source material revisions and deadline buckets, never transport/event IDs.

    Adapters must keep source_version stable for progress, polling and retries.
    Crossing a configured expiry boundary is a material revision without a write.
    """
    versions = []
    for event in events:
        remaining = event.urgency_deadline - now if event.urgency_deadline else None
        warning = next(
            (
                day
                for day in sorted(config.expiry_warning_days)
                if remaining is not None and remaining <= timedelta(days=day)
            ),
            None,
        )
        versions.append((event.dedupe_key, event.source_version, warning))
    return hashlib.sha256(json.dumps(sorted(versions), separators=(",", ":")).encode()).hexdigest()


def group_cases(
    events: list[AttentionEvent],
    now: datetime,
    config: AttentionConfig,
    *,
    include_workspace: bool = False,
) -> list[AttentionCase]:
    groups: dict[str, dict[str, AttentionEvent]] = defaultdict(dict)
    for event in events:
        # Group current source children before eligibility. A quiet intermediate
        # or failed child belongs in its parent's detail even though it must not
        # independently become a success card.
        if (
            not event.verified
            or not event.current
            or not all(
                (
                    event.intent,
                    event.object_id,
                    event.actors,
                    event.subagent,
                    event.state,
                    event.session_id,
                    event.dedupe_key,
                    event.source_id,
                    event.receipt_id,
                    event.source_version,
                    event.category,
                )
            )
        ):
            continue
        if not event.destination.startswith("/") or event.destination.startswith("//"):
            continue
        keys = [event.case_id]
        if event.exception and not event.active_emergency:
            keys.append(event.parent_id)
        for key in keys:
            previous = groups[key].get(event.dedupe_key)
            if previous is None or (event.occurred_at, event.source_id) > (
                previous.occurred_at,
                previous.source_id,
            ):
                groups[key][event.dedupe_key] = event
    result = []
    for identity, children in groups.items():
        rows = list(children.values())
        representatives = [row for row in rows if not row.exception or row.case_id == identity]
        admitted = any(eligible(row, now) for row in representatives)
        if not admitted and not include_workspace:
            continue
        live = any(row.active_emergency for row in representatives)
        blocker = any(row.materiality == "blocker" for row in representatives)
        decision = any(row.actionability != "inform" for row in representatives)
        tier = 3 if not admitted else 0 if live or blocker else 1 if decision else 2
        case = AttentionCase(identity, rows, tier, material_version(rows, now, config), "")
        case.why = why_shown(case, now)
        result.append(case)
    return result


def _hidden(case: AttentionCase, feedback: list[AttentionFeedback], now: datetime) -> bool:
    if case.protected:
        return False
    for value in feedback:
        if value.until is not None and value.until <= now:
            continue
        if (
            value.kind == "dismiss"
            and value.key == case.id
            and value.material_version == case.material_version
        ):
            return True
        if value.kind == "snooze" and value.key == case.id:
            return True
        people = {row.person_key for row in case.events if row.person_key}
        if value.kind == "mute_person" and people == {value.key}:
            return True
        if value.kind == "mute_category" and any(row.category == value.key for row in case.events):
            return True
        if value.kind == "not_interested" and any(row.intent == value.key for row in case.events):
            return True
    return False


def _is_favourite(case: AttentionCase, prefs: AttentionPreferences) -> bool:
    if not prefs.favourite_people and not prefs.favourite_circles:
        return False
    for row in case.events:
        if row.person_key and row.person_key in prefs.favourite_people:
            return True
        if row.object_id and row.object_id in prefs.favourite_circles:
            return True
    return False


def is_urgent_case(case: AttentionCase, now: datetime) -> bool:
    """SOS, blocking failures, and deadlines under 24h are pinned on top."""
    if case.protected or case.tier == 0:
        return True
    rows = [row for row in case.events if not row.exception or row.case_id == case.id]
    if any(row.materiality == "blocker" for row in rows):
        return True
    deadlines = [row.urgency_deadline for row in rows if row.urgency_deadline]
    return bool(deadlines) and min(deadlines) - now <= timedelta(hours=24)


def is_action_required_case(case: AttentionCase) -> bool:
    """True only when the case requires a real user action (never passive outcomes)."""
    if case.protected or case.needs_you:
        return True
    rows = [row for row in case.events if not row.exception or row.case_id == case.id]
    return any(row.materiality == "blocker" and bool(row.next_action) for row in rows)


def _is_time_sensitive(case: AttentionCase, now: datetime) -> bool:
    return is_urgent_case(case, now)


_CONTEXT_WINDOWS: tuple[tuple[int, int, frozenset[str]], ...] = (
    (6, 12, frozenset({"calendar", "email", "mail"})),
    (12, 18, frozenset({"location", "wallet"})),
    (18, 24, frozenset({"goals", "finance"})),
)


def context_rank(subagent: str, now: datetime) -> int:
    """Smart-Stack time-of-day context relevance (0 = in-window boost, 1 = neutral)."""
    hour = now.hour
    for start, end, agents in _CONTEXT_WINDOWS:
        if start <= hour < end and subagent in agents:
            return 0
    return 1


def taste_penalty(case: AttentionCase, feedback: list[AttentionFeedback]) -> int:
    """Bounded deterministic affinity penalty from negative feedback, never hiding safety."""
    if case.protected or case.tier == 0:
        return 0
    category = case.latest.category
    intent = case.latest.intent
    penalties = 0
    for item in feedback:
        if item.kind in {"dismiss", "snooze"} and item.key == case.id:
            penalties += 1
        elif item.kind == "not_interested" and item.key == intent:
            penalties += 2
        elif item.kind == "mute_category" and item.key == category:
            penalties += 2
    return min(penalties, 3)


def build_seller_digest(
    events: list[AttentionEvent], now: datetime, *, window_days: int = 7
) -> dict | None:
    """Quiet weekly seller earnings digest. Zero-state never produces a card."""
    cutoff = now - timedelta(days=window_days)
    subscribers: set[str] = set()
    scopes: set[str] = set()
    earned_cents = 0
    seen_receipts: set[str] = set()
    for event in events:
        if not event.verified or not event.current or event.occurred_at < cutoff:
            continue
        if event.receipt_id in seen_receipts:
            continue
        earning = event.proof.get("owner_earning_cents") if isinstance(event.proof, dict) else None
        if type(earning) is int and earning > 0 and event.state == "paid":
            seen_receipts.add(event.receipt_id)
            earned_cents += earning
            if event.person_key:
                subscribers.add(event.person_key)
            if event.category:
                scopes.add(event.category)
    if earned_cents <= 0 and not subscribers:
        return None
    return {
        "subscriber_count": max(1, len(subscribers)),
        "earned_cents": earned_cents,
        "scopes": sorted(scopes),
        "window_days": window_days,
    }


def select_attention(
    events: list[AttentionEvent],
    feedback: list[AttentionFeedback],
    now: datetime,
    config: AttentionConfig,
    preferences: AttentionPreferences | None = None,
) -> AttentionSelection:
    """Normalize source volume before the cap; caller paginates the result.

    Deadline and source-local order are deterministic. Round-robin source ranks
    keep a hundred Mail cases from outvoting one Calendar case. Diversity has no
    effect on eligibility, proof, source actions or the full Needs-you inventory.
    """
    prefs = preferences or AttentionPreferences(digest_times=config.digest_times)
    quiet = prefs.focus_mode or _in_quiet_hours(now, prefs.quiet_hours_start, prefs.quiet_hours_end)
    result = AttentionSelection()
    buckets: dict[str, list[AttentionCase]] = defaultdict(list)
    deferred_digest: list[AttentionCase] = []
    for case in group_cases(events, now, config):
        if any(row.active_emergency for row in case.events):
            result.live.append(case)
            continue
        if _hidden(case, feedback, now):
            result.suppressed.append(case.id)
            continue
        subagent_pref = prefs.subagent_tiers.get(case.latest.subagent, "default")
        action_needed = is_action_required_case(case)
        if not case.protected and subagent_pref == "workspace":
            result.suppressed.append(case.id)
            continue
        if action_needed:
            result.needs_you.append(case)
        if _is_favourite(case, prefs):
            result.following.append(case)
        # An action-needed card is never deferred or hidden in a digest.
        if not case.protected and not action_needed:
            if subagent_pref == "digest":
                deferred_digest.append(case)
                continue
            if quiet and not _is_time_sensitive(case, now):
                deferred_digest.append(case)
                continue
        buckets[case.latest.subagent].append(case)

    def order(case: AttentionCase) -> tuple:
        deadlines = [row.urgency_deadline for row in case.events if row.urgency_deadline]
        fav_rank = 0 if _is_favourite(case, prefs) else 1
        ctx_rank = context_rank(case.latest.subagent, now)
        penalty = taste_penalty(case, feedback)
        return (
            case.tier,
            min(deadlines).timestamp() if deadlines else float("inf"),
            fav_rank,
            penalty,
            ctx_rank,
            -case.latest.occurred_at.timestamp(),
            case.id,
        )

    normalized = []
    for agent, cases in buckets.items():
        for rank, case in enumerate(sorted(cases, key=order)):
            normalized.append((case.tier, rank, order(case), agent, case))
    remaining = deque(row[-1] for row in sorted(normalized, key=lambda row: row[:-1]))
    while remaining and len(result.visible) < config.act_today_cap:
        selected = None
        for _ in range(len(remaining)):
            candidate = remaining.popleft()
            tail = result.visible[-config.max_consecutive_source :]
            agent_repeat = len(tail) == config.max_consecutive_source and all(
                row.latest.subagent == candidate.latest.subagent for row in tail
            )
            person = candidate.latest.person_key
            person_repeat = (
                person is not None
                and len(tail) == config.max_consecutive_source
                and all(row.latest.person_key == person for row in tail)
            )
            if candidate.protected or not (agent_repeat or person_repeat):
                selected = candidate
                break
            remaining.append(candidate)
        if selected is None:
            break
        result.visible.append(selected)
    # A settled schedule failure or action-needed card cannot be deferred into digest.
    protected = [case for case in remaining if case.protected]
    result.visible.extend(protected)
    result.digest = sorted(
        [
            *deferred_digest,
            *(
                case
                for case in remaining
                if not case.protected and not is_action_required_case(case)
            ),
        ],
        key=order,
    )
    result.live.sort(key=order)

    # Action-needed inbox: urgent (SOS/blocking failures/deadlines <24h) pinned on top,
    # followed by non-urgent action-needed cards sorted strictly newest-first.
    def needs_you_order(case: AttentionCase) -> tuple:
        if is_urgent_case(case, now):
            deadlines = [row.urgency_deadline for row in case.events if row.urgency_deadline]
            return (
                0,
                0 if case.protected else 1,
                min(deadlines).timestamp() if deadlines else float("inf"),
                -case.latest.occurred_at.timestamp(),
                case.id,
            )
        return (1, 0, 0.0, -case.latest.occurred_at.timestamp(), case.id)

    result.needs_you.sort(key=needs_you_order)
    # Following is strictly chronological newest-first (no engagement ranking).
    result.following.sort(key=lambda case: (-case.latest.occurred_at.timestamp(), case.id))
    return result
