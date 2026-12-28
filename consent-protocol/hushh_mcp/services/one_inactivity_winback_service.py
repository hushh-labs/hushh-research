"""Systematic Inactivity & Win-Back Ladder (`24h -> 72h -> 7d -> 14d -> 30d`).

Brings back users who have not opened Hussh One for 24+ hours or 1 week+ by
pitching specific, concrete benefits of Hussh One's 11 subagents (Connect Tab,
Mail, Calendar, Finance, Location, Memory, Files, Wallet, Scheduled Goals,
Privacy & Access, Career), enforcing:
- Durable inactivity tracking via `one_user_engagement_state` (never expires
  after 7 days).
- Strict anti-repeat subagent rotation (`last_pitched_subagent` never repeated
  back-to-back).
- Local-timezone quiet hours & continental-US safe daytime window enforcement.
- Immediate automatic reset to `winback_stage = 'active'` on app open or tap.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Literal

from db.connection import get_pool
from hushh_mcp.services.omnichannel_notification_engine import (
    is_within_quiet_hours,
    proactive_push_enabled,
    resolve_user_timezone,
)
from hushh_mcp.services.one_daily_habit_push_service import (
    ClaimedProactivePush,
    _claim_proactive_push_outbox,
    _dispatch_claimed_proactive_pushes,
    _mark_cancelled_proactive_jobs_failed,
    _settle_dispatched_proactive_pushes,
    build_proactive_dedup_key,
)

logger = logging.getLogger(__name__)

WinbackStage = Literal["active", "24h", "72h", "7d", "14d", "30d"]

# Ordered inactivity ladder thresholds (hours since last_active_at)
WINBACK_LADDER: tuple[tuple[WinbackStage, int], ...] = (
    ("24h", 24),
    ("72h", 72),
    ("7d", 24 * 7),
    ("14d", 24 * 14),
    ("30d", 24 * 30),
)

_STAGE_RANK: dict[str, int] = {
    "active": 0,
    "24h": 1,
    "72h": 2,
    "7d": 3,
    "14d": 4,
    "30d": 5,
}

# Minimum cooldown between win-back pushes at each stage (hours)
_STAGE_COOLDOWN_HOURS: dict[WinbackStage, int] = {
    "active": 0,
    "24h": 20,
    "72h": 44,
    "7d": 72,
    "14d": 144,
    "30d": 336,
}


@dataclass(frozen=True)
class SubagentBenefitPitch:
    subagent_key: str
    title_24h: str
    body_24h: str
    title_7d: str
    body_7d: str
    deep_link: str
    base_weight: int


# Full 11-Subagent Benefit Pitch Catalog (human-facing copy always says "One", zero PII)
# Strict iPhone lock-screen budget: title <= 28 chars (1 line), body <= 68 chars (max 2 lines).
SUBAGENT_WINBACK_CATALOG: tuple[SubagentBenefitPitch, ...] = (
    SubagentBenefitPitch(
        subagent_key="connect",
        title_24h="Your Circle is one tap away",
        body_24h="Invite family, friends, or advisors to share updates privately.",
        title_7d="We missed you in Connect",
        body_7d="Build your private Circle for quick check-ins and updates.",
        deep_link="/one/connect?tab=circles",
        base_weight=100,
    ),
    SubagentBenefitPitch(
        subagent_key="mail",
        title_24h="Clear your inbox in 30s",
        body_24h="One Mail summarizes unread mail and drafts clean replies.",
        title_7d="Catch up on your inbox",
        body_7d="See priority mail summaries and follow-ups in One Mail.",
        deep_link="/one/email",
        base_weight=98,
    ),
    SubagentBenefitPitch(
        subagent_key="calendar",
        title_24h="Never enter a meeting cold",
        body_24h="See today's schedule, booking links, and prep in One Calendar.",
        title_7d="Start next week calm",
        body_7d="Review meetings, protect focus time, and share booking links.",
        deep_link="/one/calendar",
        base_weight=96,
    ),
    SubagentBenefitPitch(
        subagent_key="finance",
        title_24h="Portfolio checkup is ready",
        body_24h="Import statements privately for risk and holdings insights.",
        title_7d="See what shifted in Finance",
        body_7d="Run a private holdings check without sharing credentials.",
        deep_link="/one/finance",
        base_weight=94,
    ),
    SubagentBenefitPitch(
        subagent_key="location",
        title_24h="Share your live ETA",
        body_24h="Set a timed Circle check-in or SMS (Save My Soul) contact in one tap.",
        title_7d="Stay connected safely",
        body_7d="Share live location temporarily and save favorite places.",
        deep_link="/one/location",
        base_weight=90,
    ),
    SubagentBenefitPitch(
        subagent_key="memory",
        title_24h="Make One smarter for you",
        body_24h="Save key preferences privately so One adapts to you.",
        title_7d="Your Memory vault is ready",
        body_7d="Teach One your preferences once for better answers everywhere.",
        deep_link="/one/pkm",
        base_weight=88,
    ),
    SubagentBenefitPitch(
        subagent_key="files",
        title_24h="Ask across PDFs and Drive",
        body_24h="Connect a file in One Files for instant private answers.",
        title_7d="Find doc answers in seconds",
        body_7d="Search contracts, receipts, and PDFs privately in One Files.",
        deep_link="/one/files",
        base_weight=86,
    ),
    SubagentBenefitPitch(
        subagent_key="wallet",
        title_24h="Keep essential cards ready",
        body_24h="Store cards and share temporary access in One Wallet.",
        title_7d="Your passes in One Wallet",
        body_7d="Access saved cards and timed sharing controls in one tap.",
        deep_link="/one/wallet",
        base_weight=84,
    ),
    SubagentBenefitPitch(
        subagent_key="scheduled",
        title_24h="Put your brief on autopilot",
        body_24h="Ask One Tasks to check mail, calendar, or goals each morning.",
        title_7d="Put your week on autopilot",
        body_7d="Set a recurring goal or morning brief in One Tasks.",
        deep_link="/one/tasks",
        base_weight=82,
    ),
    SubagentBenefitPitch(
        subagent_key="consent",
        title_24h="Permissions in one place",
        body_24h="See who has access to your info and pause any grant fast.",
        title_7d="Privacy dashboard is ready",
        body_7d="Check active sharing grants and requests in One.",
        deep_link="/one/consent",
        base_weight=80,
    ),
    SubagentBenefitPitch(
        subagent_key="career",
        title_24h="Sharpen your career profile",
        body_24h="Add your resume privately to organize your next move.",
        title_7d="Update your career context",
        body_7d="Keep your career notes ready for bios and opportunities.",
        deep_link="/one/career",
        base_weight=78,
    ),
)


def compute_due_winback_stage(
    *,
    last_active_at: datetime,
    current_stage: str,
    last_winback_sent_at: datetime | None,
    now: datetime,
) -> WinbackStage | None:
    """Return the next due win-back stage (`24h -> 72h -> 7d -> 14d -> 30d`) or None."""
    utc_now = now.astimezone(timezone.utc) if now.tzinfo else now.replace(tzinfo=timezone.utc)
    utc_last = (
        last_active_at.astimezone(timezone.utc)
        if last_active_at.tzinfo
        else last_active_at.replace(tzinfo=timezone.utc)
    )
    inactive_hours = (utc_now - utc_last).total_seconds() / 3600.0
    if inactive_hours < 24.0:
        return None

    target_stage: WinbackStage | None = None
    for stage, threshold_hours in WINBACK_LADDER:
        if inactive_hours >= threshold_hours:
            target_stage = stage
    if target_stage is None:
        return None

    current_rank = _STAGE_RANK.get(str(current_stage or "active").strip().lower(), 0)
    target_rank = _STAGE_RANK[target_stage]

    # Do not re-fire the same stage except gentle 30d monthly re-engagement
    if target_rank <= current_rank:
        if target_stage != "30d":
            return None
        if last_winback_sent_at is not None:
            utc_sent = (
                last_winback_sent_at.astimezone(timezone.utc)
                if last_winback_sent_at.tzinfo
                else last_winback_sent_at.replace(tzinfo=timezone.utc)
            )
            if (utc_now - utc_sent) < timedelta(days=30):
                return None

    if last_winback_sent_at is not None:
        utc_sent = (
            last_winback_sent_at.astimezone(timezone.utc)
            if last_winback_sent_at.tzinfo
            else last_winback_sent_at.replace(tzinfo=timezone.utc)
        )
        cooldown_hours = _STAGE_COOLDOWN_HOURS[target_stage]
        if (utc_now - utc_sent) < timedelta(hours=cooldown_hours):
            return None

    return target_stage


def select_winback_pitch(
    *,
    stage: WinbackStage,
    touched_subagents: set[str],
    muted_subagents: set[str],
    last_pitched_subagent: str | None,
) -> tuple[str, str, str, str]:
    """Select the highest-scoring non-repeating subagent pitch for a win-back stage.

    Returns `(subagent_key, title, body, deep_link)`.
    """
    eligible = [p for p in SUBAGENT_WINBACK_CATALOG if p.subagent_key not in muted_subagents]
    if not eligible:
        return (
            "one",
            "We missed you in One",
            "Catch up on open updates and your daily brief in one tap.",
            "/?brief=weekly_return" if stage in {"7d", "14d", "30d"} else "/",
        )

    last_key = str(last_pitched_subagent or "").strip().lower()
    scored: list[tuple[int, SubagentBenefitPitch]] = []
    for pitch in eligible:
        score = pitch.base_weight
        # Strongly prioritize untouched subagents so users discover high-value benefits
        if pitch.subagent_key not in touched_subagents:
            score += 40
        # Penalize repeating the immediately preceding pitched subagent
        if pitch.subagent_key == last_key:
            score -= 200
        scored.append((score, pitch))

    scored.sort(key=lambda item: item[0], reverse=True)
    chosen = scored[0][1]

    if stage == "7d":
        return (
            chosen.subagent_key,
            chosen.title_7d,
            chosen.body_7d,
            "/?brief=weekly_return",
        )
    if stage in {"14d", "30d"}:
        return (
            chosen.subagent_key,
            chosen.title_7d,
            chosen.body_7d,
            chosen.deep_link,
        )
    return (
        chosen.subagent_key,
        chosen.title_24h,
        chosen.body_24h,
        chosen.deep_link,
    )


async def drain_inactivity_winback_pushes(
    *,
    limit: int = 50,
    now: datetime | None = None,
) -> dict[str, int]:
    """Sweep inactive users (`24h -> 72h -> 7d -> 14d -> 30d`) and send local-daytime win-back pushes.

    Uses decoupled DB claim, offloaded concurrent network dispatch (no DB connection
    held), and short async DB settlement so sync FCM I/O never blocks the event loop.
    """
    if not proactive_push_enabled():
        return {"enabled": 0, "winback_sent": 0}

    utc_now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    pool = await get_pool()
    claimed_jobs: list[ClaimedProactivePush] = []

    # Phase 1: short DB claim (releases pool connection before any network I/O)
    async with pool.acquire() as conn:
        has_state_table = await conn.fetchval(
            "SELECT to_regclass('public.one_user_engagement_state') IS NOT NULL"
        )
        if not has_state_table:
            return {"enabled": 1, "winback_sent": 0}

        # Filter directly in SQL to due win-back stages and paginate by keyset cursor so
        # already-reminded long-away accounts can never starve newly inactive 24h users.
        page_size = max(100, min(500, limit * 4))
        max_scanned = max(2000, limit * 40)
        scanned = 0
        cursor_last_active: datetime | None = None
        cursor_user_id: str | None = None

        while len(claimed_jobs) < limit and scanned < max_scanned:
            rows = await conn.fetch(
                """
                SELECT e.user_id, e.last_active_at, e.touched_subagents,
                       e.winback_stage, e.last_winback_sent_at, e.last_pitched_subagent,
                       p.nudges_and_unfinished_work_enabled, p.quiet_hours_enabled,
                       p.quiet_hours_start, p.quiet_hours_end,
                       p.time_zone AS pref_tz, p.time_zone_source, p.muted_subagents,
                       ep.time_zone AS email_tz,
                       (SELECT i.time_zone FROM user_push_installations i
                         WHERE i.user_id = e.user_id AND i.time_zone IS NOT NULL
                         ORDER BY i.updated_at DESC LIMIT 1) AS device_tz
                  FROM one_user_engagement_state e
                  INNER JOIN one_push_notification_preferences p ON p.user_id = e.user_id
                  LEFT JOIN one_lifecycle_email_preferences ep ON ep.user_id = e.user_id
                 WHERE e.last_active_at IS NOT NULL
                   AND e.last_active_at <= $1::timestamptz - INTERVAL '24 hours'
                   AND p.proactive_opt_in_at IS NOT NULL
                   AND p.nudges_and_unfinished_work_enabled = TRUE
                   AND (
                       (COALESCE(e.winback_stage, 'active') = 'active'
                        AND (e.last_winback_sent_at IS NULL OR e.last_winback_sent_at <= $1::timestamptz - INTERVAL '20 hours'))
                       OR (e.winback_stage = '24h'
                           AND e.last_active_at <= $1::timestamptz - INTERVAL '72 hours'
                           AND (e.last_winback_sent_at IS NULL OR e.last_winback_sent_at <= $1::timestamptz - INTERVAL '44 hours'))
                       OR (e.winback_stage = '72h'
                           AND e.last_active_at <= $1::timestamptz - INTERVAL '7 days'
                           AND (e.last_winback_sent_at IS NULL OR e.last_winback_sent_at <= $1::timestamptz - INTERVAL '72 hours'))
                       OR (e.winback_stage = '7d'
                           AND e.last_active_at <= $1::timestamptz - INTERVAL '14 days'
                           AND (e.last_winback_sent_at IS NULL OR e.last_winback_sent_at <= $1::timestamptz - INTERVAL '144 hours'))
                       OR (e.winback_stage = '14d'
                           AND e.last_active_at <= $1::timestamptz - INTERVAL '30 days'
                           AND (e.last_winback_sent_at IS NULL OR e.last_winback_sent_at <= $1::timestamptz - INTERVAL '336 hours'))
                       OR (e.winback_stage = '30d'
                           AND e.last_active_at <= $1::timestamptz - INTERVAL '30 days'
                           AND (e.last_winback_sent_at IS NULL OR e.last_winback_sent_at <= $1::timestamptz - INTERVAL '30 days'))
                   )
                   AND (
                       $3::timestamptz IS NULL
                       OR (e.last_active_at, e.user_id) > ($3::timestamptz, $4::text)
                   )
                   AND NOT EXISTS (
                       SELECT 1 FROM account_deletion_tombstones t
                        WHERE t.user_id_hash = 'sha256:' || encode(digest(e.user_id, 'sha256'), 'hex')
                   )
                   AND EXISTS (
                       SELECT 1 FROM user_push_installations i WHERE i.user_id = e.user_id
                       UNION ALL
                       SELECT 1 FROM user_push_tokens u WHERE u.user_id = e.user_id
                   )
                 ORDER BY e.last_active_at ASC, e.user_id ASC
                 LIMIT $2
                """,
                utc_now,
                page_size,
                cursor_last_active,
                cursor_user_id,
            )
            if not rows:
                break
            scanned += len(rows)
            cursor_last_active = rows[-1]["last_active_at"]
            cursor_user_id = str(rows[-1]["user_id"])

            for row in rows:
                if len(claimed_jobs) >= limit:
                    break
                user_id = str(row["user_id"])
                due_stage = compute_due_winback_stage(
                    last_active_at=row["last_active_at"],
                    current_stage=str(row["winback_stage"] or "active"),
                    last_winback_sent_at=row["last_winback_sent_at"],
                    now=utc_now,
                )
                if due_stage is None:
                    continue

                resolved_tz = resolve_user_timezone(
                    preferred_time_zone=row["pref_tz"],
                    preferred_source=row["time_zone_source"],
                    device_time_zone=row["device_tz"],
                    lifecycle_email_time_zone=row["email_tz"],
                )
                if is_within_quiet_hours(
                    resolved_tz=resolved_tz,
                    now=utc_now,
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

                subagent_key, title, body, deep_link = select_winback_pitch(
                    stage=due_stage,
                    touched_subagents=set(row["touched_subagents"] or []),
                    muted_subagents=set(row["muted_subagents"] or []),
                    last_pitched_subagent=row["last_pitched_subagent"],
                )
                trigger_key = f"winback.{due_stage}"
                discriminator = (
                    f"{due_stage}:{utc_now.date().isoformat()[:7]}"
                    if due_stage == "30d"
                    else f"{due_stage}:{row['last_active_at'].date().isoformat()}"
                )
                dedup_key = build_proactive_dedup_key(user_id, trigger_key, discriminator)

                job = await _claim_proactive_push_outbox(
                    conn,
                    user_id=user_id,
                    subagent_key=subagent_key,
                    trigger_key=trigger_key,
                    tier="P4",
                    priority="normal",
                    dedup_key=dedup_key,
                    deep_link=deep_link,
                    title=title,
                    body=body,
                    daypart_slot=None,
                    now=utc_now,
                    kind="winback",
                    ttl_hours=48,
                    use_collapse_tag=True,
                    winback_stage=due_stage,
                )
                if job is not None:
                    claimed_jobs.append(job)
            if len(rows) < page_size:
                break

    if not claimed_jobs:
        return {"enabled": 1, "winback_sent": 0}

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
    return {"enabled": 1, "winback_sent": counts["winback"]}
