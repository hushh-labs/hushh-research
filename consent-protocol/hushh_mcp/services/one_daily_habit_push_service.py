"""6-Slot Local Dayparting, Grounded Morning Brief & Checkpoint-to-Push Engine.

Executes bounded proactive push sweeps across all registered devices (iOS,
Android, Desktop Web, Mobile PWA) while enforcing:
- User-local timezone dayparting across 6 daily anchors (08:30, 11:00, 14:00,
  17:00, 19:30, 21:30), runtime-tunable via ONE_PROACTIVE_DAILY_SLOTS.
- Minimum spacing (ONE_PROACTIVE_MIN_SPACING_MINUTES=120) and zero same-day
  subagent repetition (`daily_pitched_subagents`).
- Lock-screen tray hygiene via `notification_tag="one-daily-pulse"` collapse
  replacement (`ONE_PROACTIVE_COLLAPSE_TRAY=true`) on dedicated Android channel
  `hushh_daily_briefs_v1` and APNs `apns-collapse-id`.
- 5-minute active-session grace suppression & quiet hours (22:00-08:00 local).
- Bridges unfinished-work checkpoints (`one_workflow_resume_checkpoints`) at
  T+30m and pending lifecycle triggers (`one_lifecycle_email_outbox`) to
  Push-First delivery so backup emails wait 45m and suppress on push tap.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from db.connection import get_pool
from hushh_mcp.services.omnichannel_notification_engine import (
    PROACTIVE_COLLAPSE_TAG,
    ResolvedUserTimeZone,
    active_session_grace_minutes,
    is_user_recently_active,
    is_within_quiet_hours,
    match_current_daypart_slot,
    proactive_collapse_tray_enabled,
    proactive_daily_slots_limit,
    proactive_min_spacing_minutes,
    proactive_push_enabled,
    resolve_user_timezone,
    sanitize_lockscreen_text,
    validate_safe_deep_link,
)
from hushh_mcp.services.push_notifications import send_user_data_push_detailed

logger = logging.getLogger(__name__)

_PROACTIVE_DISPATCH_CONCURRENCY = 8
_PROACTIVE_DISPATCH_TIMEOUT_SECONDS = 10.0


@dataclass(frozen=True)
class ClaimedProactivePush:
    outbox_id: str
    user_id: str
    subagent_key: str
    trigger_key: str
    tier: str
    dedup_key: str
    deep_link: str
    title: str
    body: str
    notification_tag: str
    daypart_slot: int | None
    kind: Literal["meeting_prep", "checkpoint", "daypart", "winback"]
    local_date: date | None = None
    next_pitched: tuple[str, ...] = ()
    next_count: int = 0
    winback_stage: str | None = None


# Grounded Zero-PII copy catalog for the 6 daily local dayparting slots
@dataclass(frozen=True)
class DaypartCandidate:
    subagent_key: str
    trigger_key: str
    title: str
    body: str
    deep_link: str
    priority: str = "normal"
    untouched_title: str | None = None
    untouched_body: str | None = None


# Strict iPhone lock-screen budget: title <= 28 chars (1 line), body <= 68 chars (max 2 lines).
DAYPART_SLOT_ROTATION: dict[str, tuple[DaypartCandidate, ...]] = {
    "morning_brief": (
        DaypartCandidate(
            subagent_key="one",
            trigger_key="habit.morning_brief",
            title="Ready to plan your day?",
            body="Get a 30-second rundown of your schedule and key emails.",
            deep_link="/?brief=morning",
            priority="normal",
        ),
        DaypartCandidate(
            subagent_key="calendar",
            trigger_key="habit.morning_calendar_brief",
            title="What's on your calendar?",
            body="See today's meetings and spot quiet focus time fast.",
            deep_link="/one/calendar",
        ),
    ),
    "mid_morning_action": (
        DaypartCandidate(
            subagent_key="mail",
            trigger_key="habit.mail_triage",
            title="Inbox piling up?",
            body="See only urgent emails and get ready-to-send replies.",
            deep_link="/one/email",
            untouched_title="Tired of sorting emails?",
            untouched_body="Connect Gmail and let One pull out what actually matters.",
        ),
        DaypartCandidate(
            subagent_key="files",
            trigger_key="habit.files_instant_qa",
            title="Need a detail from a PDF?",
            body="Ask a question instead of scrolling through long docs.",
            deep_link="/one/files",
        ),
        DaypartCandidate(
            subagent_key="connect",
            trigger_key="habit.connect_people",
            title="Check in with your people",
            body="See updates from family, friends, and your Circles.",
            deep_link="/one/connect?tab=circles",
        ),
    ),
    "midday_intelligence": (
        DaypartCandidate(
            subagent_key="finance",
            trigger_key="habit.finance_midday_pulse",
            title="How are your stocks doing?",
            body="Get a quick, private look at your holdings and risk.",
            deep_link="/one/finance",
            untouched_title="Want a private money check?",
            untouched_body="Upload a statement for risk insights without bank logins.",
        ),
        DaypartCandidate(
            subagent_key="memory",
            trigger_key="habit.memory_world_model",
            title="Make replies fit you better",
            body="Add one personal preference so One remembers next time.",
            deep_link="/one/pkm",
        ),
        DaypartCandidate(
            subagent_key="career",
            trigger_key="habit.career_profile_pulse",
            title="Prep for your next move",
            body="Keep your resume and bio sharp whenever opportunity hits.",
            deep_link="/one/career",
        ),
    ),
    "evening_commute": (
        DaypartCandidate(
            subagent_key="location",
            trigger_key="habit.location_commute_checkin",
            title="Heading home soon?",
            body="Share your live ETA with family or friends in one tap.",
            deep_link="/one/location",
        ),
        DaypartCandidate(
            subagent_key="wallet",
            trigger_key="habit.wallet_cards_ready",
            title="Need a card or pass handy?",
            body="Keep your IDs and passes ready to pull up in seconds.",
            deep_link="/one/wallet",
        ),
        DaypartCandidate(
            subagent_key="connect",
            trigger_key="habit.connect_evening_circle",
            title="Making plans for tonight?",
            body="Coordinate quickly with your Circle without messy chats.",
            deep_link="/one/connect?tab=circles",
        ),
    ),
    "prime_engagement": (
        DaypartCandidate(
            subagent_key="connect",
            trigger_key="habit.prime_connect_discover",
            title="Less busywork, more time",
            body="Let One handle inbox summaries, schedules, and check-ins.",
            deep_link="/one/connect",
        ),
        DaypartCandidate(
            subagent_key="scheduled",
            trigger_key="habit.prime_scheduled_goal",
            title="Put a daily chore on auto",
            body="Tell One what to check each morning so you don't have to.",
            deep_link="/one/tasks",
        ),
        DaypartCandidate(
            subagent_key="memory",
            trigger_key="habit.prime_memory_vault",
            title="Did One get your info right?",
            body="Review or edit what One remembers about you anytime.",
            deep_link="/one/pkm",
        ),
    ),
    "night_wrap": (
        DaypartCandidate(
            subagent_key="calendar",
            trigger_key="habit.night_tomorrow_prep",
            title="Ready for tomorrow?",
            body="Glance at your first meeting so you wake up stress-free.",
            deep_link="/one/calendar",
        ),
        DaypartCandidate(
            subagent_key="consent",
            trigger_key="habit.night_privacy_check",
            title="Who can see your info?",
            body="Review active shares and turn off access in one tap.",
            deep_link="/one/consent",
        ),
        DaypartCandidate(
            subagent_key="scheduled",
            trigger_key="habit.night_autopilot_setup",
            title="Want a calmer morning?",
            body="Set a morning check so One preps your day before you wake.",
            deep_link="/one/tasks",
        ),
    ),
}

# Zero-PII copy for lifecycle triggers & unfinished checkpoints bridged to Push-First
_CHECKPOINT_SUBAGENT_COPY: dict[str, tuple[str, str, str]] = {
    "location": (
        "Still want to share ETA?",
        "Your check-in is half done. Tap to finish in seconds.",
        "/one/location",
    ),
    "mail": (
        "Forgot to send your email?",
        "Your draft is saved and ready whenever you want to send.",
        "/one/email",
    ),
    "calendar": (
        "Still need to book that?",
        "Pick up right where you left off in your calendar.",
        "/one/calendar",
    ),
    "finance": (
        "Finish checking portfolio?",
        "Your investment review is still open where you left off.",
        "/one/finance",
    ),
    "files": (
        "Still looking at that doc?",
        "Jump right back into your document review in one tap.",
        "/one/files",
    ),
    "consent": (
        "Someone is waiting on you",
        "Tap to approve or decline an open info request.",
        "/one/consent",
    ),
    "connect": (
        "Finish your Circle setup",
        "Jump back in to finish inviting people or advisors.",
        "/one/connect",
    ),
    "wallet": (
        "Finish adding your card",
        "Your card details are saved and ready to wrap up.",
        "/one/wallet",
    ),
    "memory": (
        "Finish saving your note",
        "Tap to save your preference so One remembers it.",
        "/one/pkm",
    ),
    "career": (
        "Finish updating your resume",
        "Your career edits are waiting right where you paused.",
        "/one/career",
    ),
}


def select_daypart_candidate(
    *,
    slot_name: str,
    muted_subagents: set[str],
    daily_pitched_subagents: set[str],
    touched_subagents: set[str],
    local_date: date,
    pending_signals: dict[str, int] | None = None,
) -> DaypartCandidate | None:
    """Pick the highest-value non-repeating Zero-PII candidate for a daypart slot."""
    signals = pending_signals or {}

    # Grounded Morning Brief enriches copy with safe aggregate counts only (zero PII)
    if (
        slot_name == "morning_brief"
        and "one" not in muted_subagents
        and "one" not in daily_pitched_subagents
    ):
        meetings = int(signals.get("meetings_today") or 0)
        pending_actions = int(signals.get("pending_actions") or 0)
        if meetings > 0 and pending_actions > 0:
            meetings_label = "9+" if meetings > 9 else str(meetings)
            items_label = "9+" if pending_actions > 9 else str(pending_actions)
            meeting_word = "meeting" if meetings == 1 else "meetings"
            item_word = "item" if pending_actions == 1 else "items"
            return DaypartCandidate(
                subagent_key="one",
                trigger_key="habit.morning_brief",
                title=f"{meetings_label} {meeting_word}, {items_label} open {item_word}",
                body="Tap for a 30-second rundown before your day gets busy.",
                deep_link="/?brief=morning",
            )
        if meetings > 0:
            meetings_label = "9+" if meetings > 9 else str(meetings)
            meeting_word = "meeting" if meetings == 1 else "meetings"
            return DaypartCandidate(
                subagent_key="one",
                trigger_key="habit.morning_brief",
                title=f"{meetings_label} {meeting_word} on your day",
                body="See who you're meeting and get ready in 30 seconds.",
                deep_link="/?brief=morning",
            )
        if pending_actions > 0:
            items_label = "9+" if pending_actions > 9 else str(pending_actions)
            item_word = "item" if pending_actions == 1 else "items"
            return DaypartCandidate(
                subagent_key="one",
                trigger_key="habit.morning_brief",
                title=f"{items_label} {item_word} waiting for you",
                body="Quick morning check to clear what needs your reply.",
                deep_link="/?brief=morning",
            )
        return DAYPART_SLOT_ROTATION["morning_brief"][0]

    pool = DAYPART_SLOT_ROTATION.get(slot_name, ())
    eligible = [
        c
        for c in pool
        if c.subagent_key not in muted_subagents and c.subagent_key not in daily_pitched_subagents
    ]
    if not eligible:
        # Fall back across other slots without repeating any subagent pitched today
        for other_pool in DAYPART_SLOT_ROTATION.values():
            for cand in other_pool:
                if (
                    cand.subagent_key not in muted_subagents
                    and cand.subagent_key not in daily_pitched_subagents
                ):
                    eligible.append(cand)
        if not eligible:
            return None

    # Prefer untouched subagents for discovery value, rotating deterministically by date
    untouched = [c for c in eligible if c.subagent_key not in touched_subagents]
    ordered = untouched if untouched else eligible
    idx = local_date.toordinal() % len(ordered)
    chosen = ordered[idx]
    if (
        chosen.subagent_key not in touched_subagents
        and chosen.untouched_title
        and chosen.untouched_body
    ):
        return DaypartCandidate(
            subagent_key=chosen.subagent_key,
            trigger_key=chosen.trigger_key,
            title=chosen.untouched_title,
            body=chosen.untouched_body,
            deep_link=chosen.deep_link,
            priority=chosen.priority,
        )
    return chosen


def build_proactive_dedup_key(user_id: str, trigger_key: str, discriminator: str) -> str:
    """Return a full 64-char SHA-256 hex digest matching lifecycle email dedup keys."""
    raw = f"{user_id}:{trigger_key}:{discriminator}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def build_checkpoint_dedup_key(*, subagent_key: str, workflow_kind: str, checkpoint_id: str) -> str:
    """Match `one_lifecycle_reminder_service.build_dedup_key` bit-for-bit (64-char hex)."""
    trigger_key = f"checkpoint.{subagent_key.strip().lower()}.{workflow_kind.strip()}"
    raw = f"{trigger_key.strip().lower()}:{checkpoint_id.strip()}:1"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _can_send_proactive_slot(
    *,
    last_proactive_push_at: datetime | None,
    daily_slots_sent_count: int,
    last_daypart_slot_date: date | None,
    last_daypart_slot_index: int | None,
    local_date: date,
    slot_index: int,
    now: datetime,
    max_slots: int,
    min_spacing_minutes: int,
) -> bool:
    """Enforce daily slot ceiling, single send per slot, and minimum spacing between slots."""
    if max_slots <= 0:
        return False
    same_day = last_daypart_slot_date == local_date
    if same_day:
        if daily_slots_sent_count >= max_slots:
            return False
        if last_daypart_slot_index == slot_index:
            return False
    if last_proactive_push_at is not None:
        utc_now = now.astimezone(timezone.utc) if now.tzinfo else now.replace(tzinfo=timezone.utc)
        utc_last = (
            last_proactive_push_at.astimezone(timezone.utc)
            if last_proactive_push_at.tzinfo
            else last_proactive_push_at.replace(tzinfo=timezone.utc)
        )
        if (utc_now - utc_last) < timedelta(minutes=min_spacing_minutes):
            return False
    return True


async def _reverify_outbox_eligibility(
    conn: Any,
    *,
    user_id: str,
    trigger_key: str,
    subagent_key: str,
    now: datetime,
) -> tuple[bool, str | None]:
    """Re-verify recorded affirmative preferences and local quiet hours immediately before dispatch."""
    pref = await conn.fetchrow(
        """
        SELECT p.agent_activity_enabled, p.daily_brief_enabled,
               p.nudges_and_unfinished_work_enabled, p.proactive_opt_in_at,
               p.quiet_hours_enabled, p.quiet_hours_start, p.quiet_hours_end,
               p.time_zone AS pref_tz, p.time_zone_source, p.muted_subagents,
               ep.time_zone AS email_tz,
               (SELECT i.time_zone FROM user_push_installations i
                 WHERE i.user_id = p.user_id AND i.time_zone IS NOT NULL
                 ORDER BY i.updated_at DESC LIMIT 1) AS device_tz
          FROM one_push_notification_preferences p
          LEFT JOIN one_lifecycle_email_preferences ep ON ep.user_id = p.user_id
         WHERE p.user_id = $1
        """,
        user_id,
    )
    if pref is None:
        return False, "preference_missing"
    if subagent_key in set(pref["muted_subagents"] or []):
        return False, "subagent_muted"

    if trigger_key.startswith("habit."):
        if pref["proactive_opt_in_at"] is None or not bool(pref["daily_brief_enabled"]):
            return False, "daily_brief_opt_in_required"
    elif trigger_key.startswith(("winback.", "checkpoint.", "lifecycle.")):
        if pref["proactive_opt_in_at"] is None or not bool(
            pref["nudges_and_unfinished_work_enabled"]
        ):
            return False, "nudges_opt_in_required"
    elif trigger_key.startswith("calendar."):
        if not bool(pref["agent_activity_enabled"]):
            return False, "agent_activity_disabled"

    resolved_tz = resolve_user_timezone(
        preferred_time_zone=pref["pref_tz"],
        preferred_source=pref["time_zone_source"],
        device_time_zone=pref["device_tz"],
        lifecycle_email_time_zone=pref["email_tz"],
    )
    if is_within_quiet_hours(
        resolved_tz=resolved_tz,
        now=now,
        quiet_hours_enabled=bool(
            True if pref["quiet_hours_enabled"] is None else pref["quiet_hours_enabled"]
        ),
        quiet_hours_start=int(
            pref["quiet_hours_start"] if pref["quiet_hours_start"] is not None else 22
        ),
        quiet_hours_end=int(pref["quiet_hours_end"] if pref["quiet_hours_end"] is not None else 8),
    ):
        return False, "quiet_hours"
    return True, None


async def _claim_proactive_push_outbox(
    conn: Any,
    *,
    user_id: str,
    subagent_key: str,
    trigger_key: str,
    tier: str,
    priority: str,
    dedup_key: str,
    deep_link: str,
    title: str,
    body: str,
    daypart_slot: int | None,
    now: datetime,
    kind: Literal["meeting_prep", "checkpoint", "daypart", "winback"],
    ttl_hours: int = 12,
    use_collapse_tag: bool = True,
    local_date: date | None = None,
    next_pitched: tuple[str, ...] = (),
    next_count: int = 0,
    winback_stage: str | None = None,
) -> ClaimedProactivePush | None:
    """Phase 1 (DB only): insert pending outbox record, re-verify preferences, and claim sending."""
    safe_title = sanitize_lockscreen_text(title, fallback="Update from One", max_length=32)
    safe_body = sanitize_lockscreen_text(
        body, fallback="Open One to see your latest update.", max_length=72
    )
    safe_link = validate_safe_deep_link(deep_link, fallback="/")
    tag = (
        PROACTIVE_COLLAPSE_TAG
        if (use_collapse_tag and proactive_collapse_tray_enabled())
        else f"{trigger_key}:{dedup_key[:12]}"
    )

    row = await conn.fetchrow(
        """
        INSERT INTO one_proactive_push_outbox (
            user_id, subagent_key, trigger_key, tier, priority, dedup_key,
            deep_link, title_safe, body_safe, notification_tag, daypart_slot,
            due_at, expires_at, state, created_at, updated_at
        ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending', $12, NOW()
        )
        ON CONFLICT (user_id, dedup_key)
          WHERE state IN ('pending', 'sending', 'sent', 'suppressed')
          DO NOTHING
        RETURNING outbox_id
        """,
        user_id,
        subagent_key,
        trigger_key,
        tier,
        priority,
        dedup_key,
        safe_link,
        safe_title,
        safe_body,
        tag,
        daypart_slot,
        now,
        now + timedelta(hours=ttl_hours),
    )
    if row is None:
        return None

    outbox_id = str(row["outbox_id"])
    eligible, suppress_reason = await _reverify_outbox_eligibility(
        conn,
        user_id=user_id,
        trigger_key=trigger_key,
        subagent_key=subagent_key,
        now=now,
    )
    if not eligible:
        await conn.execute(
            """
            UPDATE one_proactive_push_outbox
               SET state = 'suppressed', suppress_reason = $2, updated_at = NOW()
             WHERE outbox_id = $1::uuid AND state = 'pending'
            """,
            outbox_id,
            suppress_reason or "ineligible_before_dispatch",
        )
        return None

    claimed = await conn.fetchrow(
        """
        UPDATE one_proactive_push_outbox
           SET state = 'sending', claimed_at = NOW(), updated_at = NOW()
         WHERE outbox_id = $1::uuid AND state = 'pending'
         RETURNING outbox_id
        """,
        outbox_id,
    )
    if claimed is None:
        return None

    return ClaimedProactivePush(
        outbox_id=outbox_id,
        user_id=user_id,
        subagent_key=subagent_key,
        trigger_key=trigger_key,
        tier=tier,
        dedup_key=dedup_key,
        deep_link=safe_link,
        title=safe_title,
        body=safe_body,
        notification_tag=tag,
        daypart_slot=daypart_slot,
        kind=kind,
        local_date=local_date,
        next_pitched=next_pitched,
        next_count=next_count,
        winback_stage=winback_stage,
    )


async def _dispatch_claimed_proactive_pushes(
    jobs: list[ClaimedProactivePush],
    *,
    max_concurrency: int = _PROACTIVE_DISPATCH_CONCURRENCY,
    per_call_timeout: float = _PROACTIVE_DISPATCH_TIMEOUT_SECONDS,
) -> list[tuple[ClaimedProactivePush, int, str]]:
    """Phase 2 (no DB connection held): bounded-concurrency offloaded FCM dispatch."""
    if not jobs:
        return []
    semaphore = asyncio.Semaphore(max(1, int(max_concurrency)))

    async def _dispatch_one(job: ClaimedProactivePush) -> tuple[ClaimedProactivePush, int, str]:
        async with semaphore:
            try:
                sent_count, status = await asyncio.wait_for(
                    asyncio.to_thread(
                        send_user_data_push_detailed,
                        job.user_id,
                        notification_type=job.trigger_key,
                        title=job.title,
                        body=job.body,
                        deep_link=job.deep_link,
                        notification_tag=job.notification_tag,
                        notification_category=f"ONE_PROACTIVE_{job.subagent_key.upper()}",
                        data={
                            "outbox_id": job.outbox_id,
                            "dedup_key": job.dedup_key,
                            "subagent_key": job.subagent_key,
                            "push_tier": job.tier,
                            "proactive_brief": "true",
                            **(
                                {"daypart_slot": str(job.daypart_slot)}
                                if job.daypart_slot is not None
                                else {}
                            ),
                        },
                        show_alert=True,
                        include_user_id=False,
                    ),
                    timeout=per_call_timeout,
                )
                return job, sent_count, status
            except asyncio.TimeoutError:
                logger.warning("proactive_push.dispatch_timeout trigger_key=%s", job.trigger_key)
                return job, 0, "failed"
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "proactive_push.dispatch_failed trigger_key=%s error_type=%s",
                    job.trigger_key,
                    type(exc).__name__,
                )
                return job, 0, "failed"

    return list(await asyncio.gather(*(_dispatch_one(job) for job in jobs)))


async def _mark_cancelled_proactive_jobs_failed(
    pool: Any,
    jobs: list[ClaimedProactivePush],
) -> None:
    """Best-effort release of claimed 'sending' rows if outer drain timeout cancels Phase 2."""
    if not jobs:
        return
    try:
        async with pool.acquire() as conn:
            await conn.execute(
                """
                UPDATE one_proactive_push_outbox
                   SET state = 'failed',
                       suppress_reason = 'dispatch_cancelled',
                       updated_at = NOW()
                 WHERE outbox_id = ANY($1::uuid[])
                   AND state = 'sending'
                """,
                [job.outbox_id for job in jobs],
            )
    except Exception:  # noqa: BLE001
        logger.debug("proactive_push.cancel_cleanup_skipped", exc_info=True)


async def _settle_dispatched_proactive_pushes(
    pool: Any,
    results: list[tuple[ClaimedProactivePush, int, str]],
    *,
    now: datetime,
) -> dict[str, int]:
    """Phase 3 (short DB acquire): settle outbox state, async ledger, and engagement state."""
    counts = {"meeting_prep": 0, "checkpoint": 0, "daypart": 0, "winback": 0}
    if not results:
        return counts
    async with pool.acquire() as conn:
        for job, sent_count, status in results:
            if sent_count > 0:
                await conn.execute(
                    """
                    UPDATE one_proactive_push_outbox
                       SET state = 'sent', sent_at = $2, updated_at = NOW()
                     WHERE outbox_id = $1::uuid
                    """,
                    job.outbox_id,
                    now,
                )
                ledger_tier = job.tier if job.tier in {"P0", "P1", "P2", "P3", "P4"} else "P3"
                try:
                    await conn.execute(
                        """
                        INSERT INTO one_push_engagement_ledger (
                            user_id, outbox_id, notification_type, subagent_key,
                            tier, platform, daypart_slot, dedup_key, dispatched_at
                        ) VALUES (
                            $1, $2::uuid, $3, $4, $5, 'multi', $6, $7, $8
                        )
                        """,
                        job.user_id,
                        job.outbox_id,
                        job.trigger_key[:96],
                        (job.subagent_key[:32] or "one"),
                        ledger_tier,
                        job.daypart_slot,
                        job.dedup_key[:128],
                        now,
                    )
                except Exception as ledger_exc:  # noqa: BLE001
                    logger.debug(
                        "proactive_push.async_ledger_skipped error_type=%s",
                        type(ledger_exc).__name__,
                    )
                if job.kind == "daypart" and job.local_date is not None:
                    await conn.execute(
                        """
                        INSERT INTO one_user_engagement_state (
                            user_id, first_seen_at, last_active_at,
                            last_daypart_slot_date, last_daypart_slot_index,
                            daily_pitched_subagents, daily_slots_sent_count,
                            last_proactive_push_at, updated_at
                        ) VALUES (
                            $1, $2, NULL, $3, $4, $5::text[], $6, $2, NOW()
                        )
                        ON CONFLICT (user_id) DO UPDATE SET
                            last_daypart_slot_date = EXCLUDED.last_daypart_slot_date,
                            last_daypart_slot_index = EXCLUDED.last_daypart_slot_index,
                            daily_pitched_subagents = EXCLUDED.daily_pitched_subagents,
                            daily_slots_sent_count = EXCLUDED.daily_slots_sent_count,
                            last_proactive_push_at = EXCLUDED.last_proactive_push_at,
                            updated_at = NOW()
                        """,
                        job.user_id,
                        now,
                        job.local_date,
                        job.daypart_slot,
                        list(job.next_pitched),
                        job.next_count,
                    )
                elif job.kind == "winback" and job.winback_stage is not None:
                    await conn.execute(
                        """
                        UPDATE one_user_engagement_state
                           SET winback_stage = $2,
                               last_winback_sent_at = $3,
                               last_pitched_subagent = $4,
                               last_proactive_push_at = $3,
                               updated_at = NOW()
                         WHERE user_id = $1
                        """,
                        job.user_id,
                        job.winback_stage,
                        now,
                        job.subagent_key,
                    )
                counts[job.kind] += 1
            elif status == "failed":
                await conn.execute(
                    """
                    UPDATE one_proactive_push_outbox
                       SET state = 'failed',
                           suppress_reason = 'fcm_transient_error',
                           updated_at = NOW()
                     WHERE outbox_id = $1::uuid
                    """,
                    job.outbox_id,
                )
            else:
                reason = (
                    "no_registered_devices"
                    if status == "no_registered_devices"
                    else "preference_suppressed"
                )
                await conn.execute(
                    """
                    UPDATE one_proactive_push_outbox
                       SET state = 'suppressed',
                           suppress_reason = $2,
                           updated_at = NOW()
                     WHERE outbox_id = $1::uuid
                    """,
                    job.outbox_id,
                    reason,
                )
    return counts


async def _claim_due_workflow_checkpoints(
    conn: Any,
    *,
    now: datetime,
    limit: int,
) -> list[ClaimedProactivePush]:
    """Claim Push-First unfinished-work nudges for due Tier-B checkpoints (T+30m+)."""
    has_table = await conn.fetchval(
        "SELECT to_regclass('public.one_workflow_resume_checkpoints') IS NOT NULL"
    )
    if not has_table:
        return []

    rows = await conn.fetch(
        """
        SELECT c.id, c.owner_user_id, c.subagent_key, c.workflow_kind, c.entity_ref, c.resume_path,
               p.nudges_and_unfinished_work_enabled, p.proactive_opt_in_at,
               p.quiet_hours_enabled, p.quiet_hours_start, p.quiet_hours_end,
               p.time_zone, p.time_zone_source, p.muted_subagents,
               e.last_active_at
          FROM one_workflow_resume_checkpoints c
          INNER JOIN one_push_notification_preferences p ON p.user_id = c.owner_user_id
          LEFT JOIN one_user_engagement_state e ON e.user_id = c.owner_user_id
         WHERE c.completed_at IS NULL
           AND c.dismissed_at IS NULL
           AND c.expires_at > $1
           AND c.started_at <= $1::timestamptz - INTERVAL '30 minutes'
           AND p.proactive_opt_in_at IS NOT NULL
           AND p.nudges_and_unfinished_work_enabled = TRUE
           AND NOT EXISTS (
               SELECT 1 FROM account_deletion_tombstones t
                WHERE t.user_id_hash = 'sha256:' || encode(digest(c.owner_user_id, 'sha256'), 'hex')
           )
           AND EXISTS (
               SELECT 1 FROM user_push_installations i WHERE i.user_id = c.owner_user_id
               UNION ALL
               SELECT 1 FROM user_push_tokens u WHERE u.user_id = c.owner_user_id
           )
         ORDER BY c.started_at ASC
         LIMIT $2
        """,
        now,
        limit,
    )
    claimed_jobs: list[ClaimedProactivePush] = []
    for row in rows:
        if row["proactive_opt_in_at"] is None or not bool(
            row["nudges_and_unfinished_work_enabled"]
        ):
            continue
        subagent = str(row["subagent_key"] or "one").strip().lower()
        muted = set(row["muted_subagents"] or [])
        if subagent in muted:
            continue
        if is_user_recently_active(row["last_active_at"], now=now):
            continue
        resolved_tz = resolve_user_timezone(
            preferred_time_zone=row["time_zone"],
            preferred_source=row["time_zone_source"],
        )
        if is_within_quiet_hours(
            resolved_tz=resolved_tz,
            now=now,
            quiet_hours_enabled=bool(
                True if row["quiet_hours_enabled"] is None else row["quiet_hours_enabled"]
            ),
            quiet_hours_start=int(
                row["quiet_hours_start"] if row["quiet_hours_start"] is not None else 22
            ),
            quiet_hours_end=int(
                row["quiet_hours_end"] if row["quiet_hours_end"] is not None else 8
            ),
        ):
            continue

        title, body, default_link = _CHECKPOINT_SUBAGENT_COPY.get(
            subagent,
            (
                "Left something unfinished?",
                "Tap to jump right back to what you were working on.",
                "/",
            ),
        )
        workflow_kind = str(row["workflow_kind"] or "resume")
        trigger_key = f"checkpoint.{subagent}.{workflow_kind}"
        dedup_key = build_checkpoint_dedup_key(
            subagent_key=subagent,
            workflow_kind=workflow_kind,
            checkpoint_id=str(row["id"]),
        )
        job = await _claim_proactive_push_outbox(
            conn,
            user_id=str(row["owner_user_id"]),
            subagent_key=subagent,
            trigger_key=trigger_key,
            tier="P3",
            priority="normal",
            dedup_key=dedup_key,
            deep_link=str(row["resume_path"] or default_link),
            title=title,
            body=body,
            daypart_slot=None,
            now=now,
            kind="checkpoint",
            ttl_hours=24,
            use_collapse_tag=True,
        )
        if job is not None:
            claimed_jobs.append(job)
    return claimed_jobs


async def _claim_upcoming_calendar_meetings(
    conn: Any,
    *,
    now: datetime,
    limit: int,
) -> list[ClaimedProactivePush]:
    """Claim 15-minute pre-meeting prep pushes (`calendar.meeting_prep_15m`) without PII."""
    has_table = await conn.fetchval("SELECT to_regclass('public.calendar_event_index') IS NOT NULL")
    if not has_table:
        return []
    rows = await conn.fetch(
        """
        SELECT c.user_id, c.event_id, c.start_at,
               p.agent_activity_enabled, p.quiet_hours_enabled,
               p.quiet_hours_start, p.quiet_hours_end,
               p.time_zone AS pref_tz, p.time_zone_source, p.muted_subagents,
               ep.time_zone AS email_tz,
               (SELECT i.time_zone FROM user_push_installations i
                 WHERE i.user_id = c.user_id AND i.time_zone IS NOT NULL
                 ORDER BY i.updated_at DESC LIMIT 1) AS device_tz,
               e.last_active_at
          FROM calendar_event_index c
          INNER JOIN one_push_notification_preferences p ON p.user_id = c.user_id
          LEFT JOIN one_lifecycle_email_preferences ep ON ep.user_id = c.user_id
          LEFT JOIN one_user_engagement_state e ON e.user_id = c.user_id
         WHERE c.start_at BETWEEN $1::timestamptz + INTERVAL '10 minutes' AND $1::timestamptz + INTERVAL '20 minutes'
           AND COALESCE(c.status, 'confirmed') <> 'cancelled'
           AND p.agent_activity_enabled = TRUE
           AND NOT EXISTS (
               SELECT 1 FROM account_deletion_tombstones t
                WHERE t.user_id_hash = 'sha256:' || encode(digest(c.user_id, 'sha256'), 'hex')
           )
           AND EXISTS (
               SELECT 1 FROM user_push_installations i WHERE i.user_id = c.user_id
               UNION ALL
               SELECT 1 FROM user_push_tokens u WHERE u.user_id = c.user_id
           )
         ORDER BY c.start_at ASC
         LIMIT $2
        """,
        now,
        limit,
    )
    claimed_jobs: list[ClaimedProactivePush] = []
    for row in rows:
        if not bool(row["agent_activity_enabled"]):
            continue
        if "calendar" in set(row["muted_subagents"] or []):
            continue
        if is_user_recently_active(row["last_active_at"], now=now):
            continue
        resolved_tz = resolve_user_timezone(
            preferred_time_zone=row["pref_tz"],
            preferred_source=row["time_zone_source"],
            device_time_zone=row["device_tz"],
            lifecycle_email_time_zone=row["email_tz"],
        )
        if is_within_quiet_hours(
            resolved_tz=resolved_tz,
            now=now,
            quiet_hours_enabled=bool(
                True if row["quiet_hours_enabled"] is None else row["quiet_hours_enabled"]
            ),
            quiet_hours_start=int(
                row["quiet_hours_start"] if row["quiet_hours_start"] is not None else 22
            ),
            quiet_hours_end=int(
                row["quiet_hours_end"] if row["quiet_hours_end"] is not None else 8
            ),
        ):
            continue
        dedup_key = build_proactive_dedup_key(
            str(row["user_id"]),
            "calendar.meeting_prep_15m",
            str(row["event_id"]),
        )
        job = await _claim_proactive_push_outbox(
            conn,
            user_id=str(row["user_id"]),
            subagent_key="calendar",
            trigger_key="calendar.meeting_prep_15m",
            tier="P2",
            priority="high",
            dedup_key=dedup_key,
            deep_link="/one/calendar",
            title="Meeting starts in 15 min",
            body="Tap for a quick rundown before you join.",
            daypart_slot=None,
            now=now,
            kind="meeting_prep",
            ttl_hours=1,
            use_collapse_tag=False,
        )
        if job is not None:
            claimed_jobs.append(job)
    return claimed_jobs


# Closed allowlist of actionable/decision/blocker feed_events that warrant a
# Morning Brief open-items count (excludes purely informational activity rows).
_MORNING_BRIEF_ACTIONABLE_FEED_EVENTS: tuple[str, ...] = (
    "advisor_review_requested",
    "answer_request_counter_offer",
    "answer_request_payment_ready",
    "answer_request_received",
    "attention_advisor_request",
    "attention_connection_request",
    "calendar_action_failed",
    "calendar_reconnect_required",
    "circle_member_invited",
    "connected_systems_failed",
    "connected_systems_mutation_partial",
    "connector_reconnect_required",
    "consent_requested",
    "document_share_payment_ready",
    "document_share_question",
    "document_share_request",
    "document_share_review_ready",
    "document_share_review_requested",
    "document_share_revocation_outcome",
    "drive_bulk_failed",
    "drive_bulk_partial",
    "drive_question_retry_required",
    "drive_share_failed",
    "drive_share_unconfirmed",
    "drive_trash_failed",
    "drive_trash_unconfirmed",
    "followup_reminder",
    "kai_analysis_failed",
    "location_access_request",
    "mail_delivery_unconfirmed",
    "mail_information_request_detected",
    "mail_mailbox_failed",
    "mail_message_failed",
    "mail_reconnect_required",
    "personal_agent_failed",
    "profile_discovery_failed",
    "profile_discovery_needs_details",
    "wallet_card_request",
)


async def _load_pending_signals_for_users(
    conn: Any,
    *,
    morning_targets: dict[str, tuple[ResolvedUserTimeZone, date]],
    now: datetime,
) -> dict[str, dict[str, int]]:
    """Batch-load safe Zero-PII counts (timed meetings today + actionable unread feed items)."""
    user_ids = list(morning_targets.keys())
    if not user_ids:
        return {}
    signals: dict[str, dict[str, int]] = {}

    try:
        has_cal = await conn.fetchval(
            "SELECT to_regclass('public.calendar_event_index') IS NOT NULL"
        )
        if has_cal:
            window_start = now - timedelta(hours=14)
            window_end = now + timedelta(hours=38)
            cal_rows = await conn.fetch(
                """
                SELECT user_id, start_at
                  FROM calendar_event_index
                 WHERE user_id = ANY($1::text[])
                   AND COALESCE(status, 'confirmed') <> 'cancelled'
                   AND COALESCE(all_day, FALSE) = FALSE
                   AND COALESCE(is_recurring_master, FALSE) = FALSE
                   AND start_at BETWEEN $2::timestamptz AND $3::timestamptz
                """,
                user_ids,
                window_start,
                window_end,
            )
            for cal_row in cal_rows:
                uid = str(cal_row["user_id"])
                start_at = cal_row["start_at"]
                target = morning_targets.get(uid)
                if target is None or not isinstance(start_at, datetime):
                    continue
                resolved_tz, local_date = target
                utc_start = (
                    start_at.astimezone(timezone.utc)
                    if start_at.tzinfo
                    else start_at.replace(tzinfo=timezone.utc)
                )
                try:
                    user_zone: Any = ZoneInfo(resolved_tz.time_zone)
                except (ZoneInfoNotFoundError, ValueError, OSError):
                    user_zone = timezone.utc
                if utc_start.astimezone(user_zone).date() == local_date:
                    bucket = signals.setdefault(uid, {"meetings_today": 0, "pending_actions": 0})
                    bucket["meetings_today"] += 1
    except Exception:  # noqa: BLE001
        logger.debug("daypart.morning_calendar_signals_skipped", exc_info=True)

    try:
        has_feed = await conn.fetchval("SELECT to_regclass('public.feed_events') IS NOT NULL")
        if has_feed:
            feed_rows = await conn.fetch(
                """
                SELECT user_id, COUNT(*)::int AS cnt
                  FROM feed_events
                 WHERE user_id = ANY($1::text[])
                   AND read_at IS NULL
                   AND dismissed_at IS NULL
                   AND event_type = ANY($3::text[])
                   AND created_at >= $2::timestamptz - INTERVAL '7 days'
                 GROUP BY user_id
                """,
                user_ids,
                now,
                list(_MORNING_BRIEF_ACTIONABLE_FEED_EVENTS),
            )
            for feed_row in feed_rows:
                uid = str(feed_row["user_id"])
                cnt = int(feed_row["cnt"] or 0)
                if cnt > 0 and uid in morning_targets:
                    bucket = signals.setdefault(uid, {"meetings_today": 0, "pending_actions": 0})
                    bucket["pending_actions"] = cnt
    except Exception:  # noqa: BLE001
        logger.debug("daypart.morning_feed_signals_skipped", exc_info=True)

    return signals


async def drain_daily_habit_and_checkpoint_pushes(
    *,
    limit: int = 50,
    now: datetime | None = None,
) -> dict[str, int]:
    """Run one bounded 5-minute sweep for 6-slot dayparting, 15m meeting prep, and checkpoints.

    Strictly separates short DB claim, offloaded concurrent network dispatch (no DB
    connection held), and short async DB settlement so sync FCM I/O never blocks
    the asyncio event loop or starves the asyncpg pool.
    """
    if not proactive_push_enabled():
        return {"enabled": 0, "daypart_sent": 0, "checkpoint_sent": 0, "meeting_prep_sent": 0}

    utc_now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    max_slots = proactive_daily_slots_limit()
    min_spacing = proactive_min_spacing_minutes()

    pool = await get_pool()
    claimed_jobs: list[ClaimedProactivePush] = []

    # Phase 1: short DB claim (releases pool connection before any network I/O)
    async with pool.acquire() as conn:
        has_pref_table = await conn.fetchval(
            "SELECT to_regclass('public.one_push_notification_preferences') IS NOT NULL"
        )
        if not has_pref_table:
            return {"enabled": 1, "daypart_sent": 0, "checkpoint_sent": 0, "meeting_prep_sent": 0}

        try:
            claimed_jobs.extend(
                await _claim_upcoming_calendar_meetings(conn, now=utc_now, limit=limit)
            )
        except Exception:
            logger.debug("daypart.meeting_prep_skipped", exc_info=True)

        try:
            claimed_jobs.extend(
                await _claim_due_workflow_checkpoints(conn, now=utc_now, limit=limit)
            )
        except Exception:
            logger.debug("daypart.checkpoint_bridge_skipped", exc_info=True)

        if max_slots > 0:
            grace_minutes = active_session_grace_minutes()
            page_size = max(100, min(500, limit * 4))
            max_scanned = max(2000, limit * 40)
            scanned = 0
            daypart_claimed = 0
            cursor_last_push_epoch: float | None = None
            cursor_user_id: str | None = None

            while daypart_claimed < limit and scanned < max_scanned:
                candidates = await conn.fetch(
                    """
                    SELECT u.user_id,
                           p.daily_brief_enabled, p.quiet_hours_enabled,
                           p.quiet_hours_start, p.quiet_hours_end,
                           p.time_zone AS pref_tz, p.time_zone_source, p.muted_subagents,
                           ep.time_zone AS email_tz,
                           (SELECT i.time_zone FROM user_push_installations i
                             WHERE i.user_id = u.user_id AND i.time_zone IS NOT NULL
                             ORDER BY i.updated_at DESC LIMIT 1) AS device_tz,
                           e.last_active_at, e.touched_subagents, e.winback_stage,
                           e.last_daypart_slot_date, e.last_daypart_slot_index,
                           e.daily_pitched_subagents, e.daily_slots_sent_count,
                           e.last_proactive_push_at,
                           COALESCE(EXTRACT(EPOCH FROM e.last_proactive_push_at), -1.0)::double precision AS sort_push_epoch
                      FROM (
                            SELECT user_id FROM user_push_installations
                            UNION
                            SELECT user_id FROM user_push_tokens
                           ) u
                      INNER JOIN one_push_notification_preferences p ON p.user_id = u.user_id
                      LEFT JOIN one_lifecycle_email_preferences ep ON ep.user_id = u.user_id
                      LEFT JOIN one_user_engagement_state e ON e.user_id = u.user_id
                     WHERE NOT EXISTS (
                           SELECT 1 FROM account_deletion_tombstones t
                            WHERE t.user_id_hash = 'sha256:' || encode(digest(u.user_id, 'sha256'), 'hex')
                     )
                       AND p.proactive_opt_in_at IS NOT NULL
                       AND p.daily_brief_enabled = TRUE
                       AND COALESCE(e.winback_stage, 'active') = 'active'
                       AND (
                           e.last_active_at IS NULL
                           OR (
                               e.last_active_at <= $1::timestamptz - make_interval(mins => $3)
                               AND e.last_active_at > $1::timestamptz - INTERVAL '24 hours'
                           )
                       )
                       AND (
                           e.last_proactive_push_at IS NULL
                           OR e.last_proactive_push_at <= $1::timestamptz - make_interval(mins => $4)
                       )
                       AND (
                           $5::double precision IS NULL
                           OR (
                               COALESCE(EXTRACT(EPOCH FROM e.last_proactive_push_at), -1.0)::double precision,
                               u.user_id
                           ) > ($5::double precision, $6::text)
                       )
                     ORDER BY COALESCE(EXTRACT(EPOCH FROM e.last_proactive_push_at), -1.0)::double precision ASC,
                              u.user_id ASC
                     LIMIT $2
                    """,
                    utc_now,
                    page_size,
                    grace_minutes,
                    min_spacing,
                    cursor_last_push_epoch,
                    cursor_user_id,
                )
                if not candidates:
                    break
                scanned += len(candidates)
                last_row = candidates[-1]
                if "sort_push_epoch" in last_row and last_row["sort_push_epoch"] is not None:
                    cursor_last_push_epoch = float(last_row["sort_push_epoch"])
                elif last_row["last_proactive_push_at"] is not None:
                    ts = last_row["last_proactive_push_at"]
                    cursor_last_push_epoch = float(
                        (
                            ts.astimezone(timezone.utc)
                            if ts.tzinfo
                            else ts.replace(tzinfo=timezone.utc)
                        ).timestamp()
                    )
                else:
                    cursor_last_push_epoch = -1.0
                cursor_user_id = str(last_row["user_id"])

                eligible_entries: list[tuple[Any, ResolvedUserTimeZone, int, str, date]] = []
                for row in candidates:
                    if is_user_recently_active(row["last_active_at"], now=utc_now):
                        continue

                    # Users inactive >= 24h are owned by the Win-Back ladder, not daily habit slots
                    last_active = row["last_active_at"]
                    if last_active is not None:
                        utc_last = (
                            last_active.astimezone(timezone.utc)
                            if last_active.tzinfo
                            else last_active.replace(tzinfo=timezone.utc)
                        )
                        if (utc_now - utc_last) >= timedelta(hours=24):
                            continue

                    resolved_tz: ResolvedUserTimeZone = resolve_user_timezone(
                        preferred_time_zone=row["pref_tz"],
                        preferred_source=row["time_zone_source"],
                        device_time_zone=row["device_tz"],
                        lifecycle_email_time_zone=row["email_tz"],
                    )
                    if is_within_quiet_hours(
                        resolved_tz=resolved_tz,
                        now=utc_now,
                        quiet_hours_enabled=bool(
                            True
                            if row["quiet_hours_enabled"] is None
                            else row["quiet_hours_enabled"]
                        ),
                        quiet_hours_start=int(
                            row["quiet_hours_start"] if row["quiet_hours_start"] is not None else 22
                        ),
                        quiet_hours_end=int(
                            row["quiet_hours_end"] if row["quiet_hours_end"] is not None else 8
                        ),
                    ):
                        continue

                    matched = match_current_daypart_slot(
                        resolved_tz=resolved_tz,
                        now=utc_now,
                        max_slots=max_slots,
                    )
                    if matched is None:
                        continue
                    slot_index, slot_name, local_date = matched

                    if not _can_send_proactive_slot(
                        last_proactive_push_at=row["last_proactive_push_at"],
                        daily_slots_sent_count=int(row["daily_slots_sent_count"] or 0),
                        last_daypart_slot_date=row["last_daypart_slot_date"],
                        last_daypart_slot_index=row["last_daypart_slot_index"],
                        local_date=local_date,
                        slot_index=slot_index,
                        now=utc_now,
                        max_slots=max_slots,
                        min_spacing_minutes=min_spacing,
                    ):
                        continue

                    eligible_entries.append((row, resolved_tz, slot_index, slot_name, local_date))

                morning_targets: dict[str, tuple[ResolvedUserTimeZone, date]] = {
                    str(row["user_id"]): (resolved_tz, local_date)
                    for row, resolved_tz, _slot_index, slot_name, local_date in eligible_entries
                    if slot_name == "morning_brief"
                }
                pending_signals_by_user: dict[str, dict[str, int]] = (
                    await _load_pending_signals_for_users(
                        conn,
                        morning_targets=morning_targets,
                        now=utc_now,
                    )
                    if morning_targets
                    else {}
                )

                for row, _resolved_tz, slot_index, slot_name, local_date in eligible_entries:
                    if daypart_claimed >= limit:
                        break
                    user_id = str(row["user_id"])
                    same_day = row["last_daypart_slot_date"] == local_date
                    daily_pitched = set(row["daily_pitched_subagents"] or []) if same_day else set()
                    muted = set(row["muted_subagents"] or [])
                    touched = set(row["touched_subagents"] or [])

                    candidate = select_daypart_candidate(
                        slot_name=slot_name,
                        muted_subagents=muted,
                        daily_pitched_subagents=daily_pitched,
                        touched_subagents=touched,
                        local_date=local_date,
                        pending_signals=pending_signals_by_user.get(user_id),
                    )
                    if candidate is None:
                        continue

                    dedup_key = build_proactive_dedup_key(
                        user_id,
                        candidate.trigger_key,
                        f"{local_date.isoformat()}:slot{slot_index}",
                    )
                    next_pitched = tuple(sorted({*daily_pitched, candidate.subagent_key}))
                    next_count = (int(row["daily_slots_sent_count"] or 0) + 1) if same_day else 1
                    job = await _claim_proactive_push_outbox(
                        conn,
                        user_id=user_id,
                        subagent_key=candidate.subagent_key,
                        trigger_key=candidate.trigger_key,
                        tier="P3",
                        priority=candidate.priority,
                        dedup_key=dedup_key,
                        deep_link=candidate.deep_link,
                        title=candidate.title,
                        body=candidate.body,
                        daypart_slot=slot_index,
                        now=utc_now,
                        kind="daypart",
                        ttl_hours=6,
                        use_collapse_tag=True,
                        local_date=local_date,
                        next_pitched=next_pitched,
                        next_count=next_count,
                    )
                    if job is not None:
                        claimed_jobs.append(job)
                        daypart_claimed += 1
                if len(candidates) < page_size:
                    break

    if not claimed_jobs:
        return {"enabled": 1, "daypart_sent": 0, "checkpoint_sent": 0, "meeting_prep_sent": 0}

    # Phase 2: offloaded bounded-concurrency network dispatch (ZERO DB connections held)
    try:
        results = await _dispatch_claimed_proactive_pushes(claimed_jobs)
    except asyncio.CancelledError:
        try:
            await asyncio.wait_for(
                asyncio.shield(_mark_cancelled_proactive_jobs_failed(pool, claimed_jobs)),
                timeout=2.0,
            )
        except Exception:  # noqa: BLE001
            pass
        raise

    # Phase 3: short async DB settlement
    counts = await _settle_dispatched_proactive_pushes(pool, results, now=utc_now)
    return {
        "enabled": 1,
        "daypart_sent": counts["daypart"],
        "checkpoint_sent": counts["checkpoint"],
        "meeting_prep_sent": counts["meeting_prep"],
    }
