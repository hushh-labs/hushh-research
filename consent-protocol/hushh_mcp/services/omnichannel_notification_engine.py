"""Omnichannel Push Notification Governance, Multi-Timezone Resolution & Telemetry Engine.

Coordinates all proactive push notifications across iOS, Android, Desktop Web,
and Mobile PWA while enforcing:
- Zero regression and zero throttling on real-time P0/P1/P2 active subagent
  notifications (SOS, DMs, Circle Chat, Consent, Location, Drive, Connections,
  One Replies, Scheduled Runs).
- Canonical IANA timezone normalization (including India Asia/Calcutta ->
  Asia/Kolkata and US/* -> America/* aliases) and a 4-layer timezone waterfall
  with continental-US safe daytime fallback (12:00-20:00 America/New_York =
  09:00-17:00 America/Los_Angeles) when no device timezone has synced yet.
- Runtime-tunable 6-slot daily local dayparting (`ONE_PROACTIVE_DAILY_SLOTS=6`,
  `ONE_PROACTIVE_MIN_SPACING_MINUTES=120`, `ONE_PROACTIVE_COLLAPSE_TRAY=true`,
  `ONE_PROACTIVE_QUIET_HOURS=22-08`) with collapse-tag lock-screen replacement.
- Strict Zero-PII lock-screen copy sanitization.
- 5-minute active-session grace suppression and 45-minute Push-First to
  Email-Fallback de-confliction.
- Durable engagement state (`one_user_engagement_state`) and Zero-PII delivery,
  click, and 24-hour return attribution (`one_push_engagement_ledger`).
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Literal
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from db.connection import get_pool
from hushh_mcp.services.marketing_preferences import PreferenceConflict

logger = logging.getLogger(__name__)

# Runtime-tunable proactive push switches (zero-deploy adjustments via Cloud Run env vars)
PROACTIVE_COLLAPSE_TAG = "one-daily-pulse"
DEFAULT_DAILY_SLOTS = 6
DEFAULT_MIN_SPACING_MINUTES = 120
DEFAULT_QUIET_START_HOUR = 22
DEFAULT_QUIET_END_HOUR = 8
DEFAULT_ACTIVE_SESSION_GRACE_MINUTES = 5
DEFAULT_PUSH_EMAIL_DECONFLICT_MINUTES = 45
DAYPART_SLOT_WINDOW_MINUTES = 25

# Continental US safe daytime window (12:00-20:00 ET = 09:00-17:00 PT)
MULTI_ZONE_SAFE_TZ = "America/New_York"
MULTI_ZONE_SAFE_START_HOUR = 12
MULTI_ZONE_SAFE_END_HOUR = 20

# Six daily local dayparting anchors (hour, minute)
ALL_DAYPART_SLOTS: tuple[tuple[int, int, str], ...] = (
    (8, 30, "morning_brief"),
    (11, 0, "mid_morning_action"),
    (14, 0, "midday_intelligence"),
    (17, 0, "evening_commute"),
    (19, 30, "prime_engagement"),
    (21, 30, "night_wrap"),
)

# Subset slot selection when ONE_PROACTIVE_DAILY_SLOTS is tuned below 6
_SLOT_INDEX_PRESETS: dict[int, tuple[int, ...]] = {
    1: (0,),
    2: (0, 4),
    3: (0, 2, 4),
    4: (0, 1, 3, 5),
    5: (0, 1, 2, 4, 5),
    6: (0, 1, 2, 3, 4, 5),
}

ALLOWED_PUSH_SUBAGENTS: frozenset[str] = frozenset(
    {
        "one",
        "connect",
        "mail",
        "calendar",
        "finance",
        "location",
        "files",
        "memory",
        "wallet",
        "consent",
        "career",
        "scheduled",
        "referrals",
        "digest",
    }
)

TimeZoneSource = Literal[
    "user_override",
    "auto_detected",
    "connector_metadata",
    "geo_fallback",
]

# Legacy CLDR & OS timezone aliases normalized to canonical IANA identifiers
_IANA_ALIAS_MAP: dict[str, str] = {
    "asia/calcutta": "Asia/Kolkata",
    "asia/katmandu": "Asia/Kathmandu",
    "asia/saigon": "Asia/Ho_Chi_Minh",
    "asia/rangoon": "Asia/Yangon",
    "asia/chungking": "Asia/Shanghai",
    "asia/chongqing": "Asia/Shanghai",
    "asia/harbin": "Asia/Shanghai",
    "asia/kashgar": "Asia/Urumqi",
    "asia/macao": "Asia/Macau",
    "asia/dacca": "Asia/Dhaka",
    "asia/thimbu": "Asia/Thimphu",
    "asia/ujung_pandang": "Asia/Makassar",
    "us/pacific": "America/Los_Angeles",
    "us/mountain": "America/Denver",
    "us/central": "America/Chicago",
    "us/eastern": "America/New_York",
    "us/alaska": "America/Anchorage",
    "us/hawaii": "Pacific/Honolulu",
    "us/arizona": "America/Phoenix",
    "us/east-indiana": "America/Indiana/Indianapolis",
    "us/michigan": "America/Detroit",
    "canada/pacific": "America/Vancouver",
    "canada/mountain": "America/Edmonton",
    "canada/central": "America/Winnipeg",
    "canada/eastern": "America/Toronto",
    "canada/atlantic": "America/Halifax",
    "europe/kiev": "Europe/Kyiv",
    "europe/belfast": "Europe/London",
    "gb": "Europe/London",
    "gb-eire": "Europe/London",
    "eire": "Europe/Dublin",
    "australia/act": "Australia/Sydney",
    "australia/nsw": "Australia/Sydney",
    "australia/victoria": "Australia/Melbourne",
    "australia/queensland": "Australia/Brisbane",
    "australia/west": "Australia/Perth",
    "america/buenos_aires": "America/Argentina/Buenos_Aires",
    "america/montreal": "America/Toronto",
    "america/indianapolis": "America/Indiana/Indianapolis",
    "pacific/ponape": "Pacific/Pohnpei",
    "pacific/truk": "Pacific/Chuuk",
    "gmt": "UTC",
    "etc/gmt": "UTC",
    "etc/gmt+0": "UTC",
    "etc/gmt-0": "UTC",
    "etc/gmt0": "UTC",
    "etc/utc": "UTC",
    "etc/uct": "UTC",
    "uct": "UTC",
    "utc": "UTC",
    "z": "UTC",
}

# Single-zone country code -> canonical IANA timezone fallback
_SINGLE_ZONE_COUNTRY_TZ: dict[str, str] = {
    "IN": "Asia/Kolkata",
    "GB": "Europe/London",
    "UK": "Europe/London",
    "IE": "Europe/Dublin",
    "SG": "Asia/Singapore",
    "AE": "Asia/Dubai",
    "JP": "Asia/Tokyo",
    "KR": "Asia/Seoul",
    "DE": "Europe/Berlin",
    "FR": "Europe/Paris",
    "NL": "Europe/Amsterdam",
    "CH": "Europe/Zurich",
    "IT": "Europe/Rome",
    "ES": "Europe/Madrid",
    "SE": "Europe/Stockholm",
    "NO": "Europe/Oslo",
    "IL": "Asia/Jerusalem",
    "HK": "Asia/Hong_Kong",
    "TW": "Asia/Taipei",
    "PH": "Asia/Manila",
    "MY": "Asia/Kuala_Lumpur",
    "NZ": "Pacific/Auckland",
    "ZA": "Africa/Johannesburg",
}

_MULTI_ZONE_COUNTRIES: frozenset[str] = frozenset({"US", "CA", "AU", "BR", "RU", "MX", "ID"})

# Zero-PII lock-screen redaction patterns
_CTRL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_CURRENCY_AMOUNT_RE = re.compile(
    r"(?:(?:[$€£¥₹]|\b(?:USD|INR|EUR|GBP|Rs\.?))\s?\d[\d,]*(?:\.\d{1,2})?"
    r"|\b\d[\d,]*(?:\.\d{1,2})?\s?(?:USD|INR|EUR|GBP|Rs\.?)\b)",
    re.IGNORECASE,
)
_GPS_COORD_RE = re.compile(r"\b-?\d{1,2}\.\d{4,}\s*,\s*-?\d{1,3}\.\d{4,}\b")
_SSN_CARD_RE = re.compile(r"\b(?:\d{3}-\d{2}-\d{4}|(?:\d[ -]?){13,19})\b")
_BEARER_SECRET_RE = re.compile(
    r"\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{10,})\b"
)


def _env_truthy(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return str(raw).strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int, *, minimum: int, maximum: int) -> int:
    raw = os.getenv(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        parsed = int(str(raw).strip())
    except ValueError:
        return default
    return max(minimum, min(maximum, parsed))


def background_push_disabled() -> bool:
    from hushh_mcp.services.push_serving import awaiting_traffic

    return (
        awaiting_traffic()
        or _env_truthy("ONE_BACKGROUND_PUSH_DISABLED", default=False)
        or _env_truthy("HUSHH_DARK_STAGE_REVISION", default=False)
        or str(os.getenv("HUSHH_TRAFFIC_POSTURE") or "").strip().lower() == "stage_dark"
    )


def proactive_push_enabled() -> bool:
    if background_push_disabled():
        return False
    return _env_truthy("ONE_PROACTIVE_PUSH_ENABLED", default=False)


def omnichannel_platform_widening_enabled() -> bool:
    """Gate web/native platform widenings behind the Dev-only rollout switch outside Dev."""
    if background_push_disabled():
        return False
    return proactive_push_enabled()


def proactive_daily_slots_limit() -> int:
    return _env_int("ONE_PROACTIVE_DAILY_SLOTS", DEFAULT_DAILY_SLOTS, minimum=0, maximum=6)


def proactive_min_spacing_minutes() -> int:
    return _env_int(
        "ONE_PROACTIVE_MIN_SPACING_MINUTES",
        DEFAULT_MIN_SPACING_MINUTES,
        minimum=15,
        maximum=720,
    )


def proactive_collapse_tray_enabled() -> bool:
    return _env_truthy("ONE_PROACTIVE_COLLAPSE_TRAY", default=True)


def proactive_default_quiet_hours() -> tuple[int, int]:
    raw = str(
        os.getenv("ONE_PROACTIVE_QUIET_HOURS")
        or f"{DEFAULT_QUIET_START_HOUR}-{DEFAULT_QUIET_END_HOUR}"
    ).strip()
    parts = raw.split("-")
    if len(parts) == 2:
        try:
            start_h = int(parts[0].strip())
            end_h = int(parts[1].strip())
            if 0 <= start_h <= 23 and 0 <= end_h <= 23:
                return start_h, end_h
        except ValueError:
            pass
    return DEFAULT_QUIET_START_HOUR, DEFAULT_QUIET_END_HOUR


def push_email_deconflict_minutes() -> int:
    return _env_int(
        "ONE_PUSH_EMAIL_DECONFLICT_MINUTES",
        DEFAULT_PUSH_EMAIL_DECONFLICT_MINUTES,
        minimum=5,
        maximum=240,
    )


def active_session_grace_minutes() -> int:
    return _env_int(
        "ONE_ACTIVE_SESSION_GRACE_MINUTES",
        DEFAULT_ACTIVE_SESSION_GRACE_MINUTES,
        minimum=1,
        maximum=60,
    )


def normalize_iana_timezone(value: str | None) -> str | None:
    """Normalize a raw timezone string (including legacy CLDR aliases) to a valid IANA name."""
    raw = str(value or "").strip()
    if not raw or len(raw) > 64:
        return None
    mapped = _IANA_ALIAS_MAP.get(raw.lower(), raw)
    try:
        tz = ZoneInfo(mapped)
        return tz.key
    except (ZoneInfoNotFoundError, ValueError, OSError):
        return None


def active_daypart_slots(max_slots: int | None = None) -> tuple[tuple[int, int, int, str], ...]:
    """Return active (slot_index, hour, minute, slot_name) tuples for current slot ceiling."""
    count = proactive_daily_slots_limit() if max_slots is None else max(0, min(6, int(max_slots)))
    if count <= 0:
        return ()
    indices = _SLOT_INDEX_PRESETS.get(count, _SLOT_INDEX_PRESETS[6])
    return tuple((idx, *ALL_DAYPART_SLOTS[idx]) for idx in indices)


@dataclass(frozen=True)
class ResolvedUserTimeZone:
    time_zone: str
    source: TimeZoneSource
    is_multi_zone_fallback: bool = False


def resolve_user_timezone(
    *,
    preferred_time_zone: str | None = None,
    preferred_source: str | None = None,
    device_time_zone: str | None = None,
    connector_time_zone: str | None = None,
    lifecycle_email_time_zone: str | None = None,
    country_code: str | None = None,
) -> ResolvedUserTimeZone:
    """4-layer timezone resolution waterfall (US, India, Global DST safe).

    1. Explicit user_override from preferences.
    2. Auto-detected client/device timezone (Web Intl / iOS / Android).
    3. Connected Google Calendar or non-UTC lifecycle email timezone metadata.
    4. Geo/country fallback (single-zone country -> exact zone; multi-zone
       country like US/CA/AU -> continental-safe daytime window in ET).
    """
    pref_tz = normalize_iana_timezone(preferred_time_zone)
    pref_src = str(preferred_source or "").strip().lower()
    if pref_tz and pref_src == "user_override":
        return ResolvedUserTimeZone(time_zone=pref_tz, source="user_override")

    dev_tz = normalize_iana_timezone(device_time_zone)
    if dev_tz and dev_tz != "UTC":
        return ResolvedUserTimeZone(time_zone=dev_tz, source="auto_detected")

    if pref_tz and pref_src == "auto_detected" and pref_tz != "UTC":
        return ResolvedUserTimeZone(time_zone=pref_tz, source="auto_detected")

    conn_tz = normalize_iana_timezone(connector_time_zone)
    if conn_tz and conn_tz != "UTC":
        return ResolvedUserTimeZone(time_zone=conn_tz, source="connector_metadata")

    email_tz = normalize_iana_timezone(lifecycle_email_time_zone)
    if email_tz and email_tz != "UTC":
        return ResolvedUserTimeZone(time_zone=email_tz, source="connector_metadata")

    if pref_tz and pref_tz != "UTC":
        resolved_src: TimeZoneSource = (
            "connector_metadata" if pref_src == "connector_metadata" else "geo_fallback"
        )
        return ResolvedUserTimeZone(time_zone=pref_tz, source=resolved_src)

    cc = str(country_code or "").strip().upper()
    if cc in _SINGLE_ZONE_COUNTRY_TZ:
        return ResolvedUserTimeZone(time_zone=_SINGLE_ZONE_COUNTRY_TZ[cc], source="geo_fallback")
    if cc in _MULTI_ZONE_COUNTRIES:
        return ResolvedUserTimeZone(
            time_zone=MULTI_ZONE_SAFE_TZ,
            source="geo_fallback",
            is_multi_zone_fallback=True,
        )

    # Unknown timezone & unknown country: default to continental-safe daytime window
    # so proactive notifications never wake US or Europe users overnight.
    return ResolvedUserTimeZone(
        time_zone=MULTI_ZONE_SAFE_TZ,
        source="geo_fallback",
        is_multi_zone_fallback=True,
    )


def _ensure_utc(now: datetime) -> datetime:
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


def is_within_quiet_hours(
    *,
    resolved_tz: ResolvedUserTimeZone,
    now: datetime,
    quiet_hours_enabled: bool = True,
    quiet_hours_start: int = DEFAULT_QUIET_START_HOUR,
    quiet_hours_end: int = DEFAULT_QUIET_END_HOUR,
) -> bool:
    """Return True if proactive push delivery must wait for quiet hours / safe daytime window."""
    utc_now = _ensure_utc(now)
    if resolved_tz.is_multi_zone_fallback:
        ny_now = utc_now.astimezone(ZoneInfo(MULTI_ZONE_SAFE_TZ))
        return not (MULTI_ZONE_SAFE_START_HOUR <= ny_now.hour < MULTI_ZONE_SAFE_END_HOUR)

    if not quiet_hours_enabled:
        return False

    tz = ZoneInfo(resolved_tz.time_zone)
    local_now = utc_now.astimezone(tz)
    start_h = max(0, min(23, int(quiet_hours_start)))
    end_h = max(0, min(23, int(quiet_hours_end)))
    if start_h == end_h:
        return False
    if start_h > end_h:
        # Overnight window (e.g., 22:00 -> 08:00)
        return local_now.hour >= start_h or local_now.hour < end_h
    # Same-day window (e.g., 13:00 -> 15:00)
    return start_h <= local_now.hour < end_h


def compute_next_allowed_utc(
    *,
    resolved_tz: ResolvedUserTimeZone,
    now: datetime,
    quiet_hours_enabled: bool = True,
    quiet_hours_start: int = DEFAULT_QUIET_START_HOUR,
    quiet_hours_end: int = DEFAULT_QUIET_END_HOUR,
) -> datetime | None:
    """Return the next UTC timestamp outside quiet hours, or None if currently allowed."""
    if not is_within_quiet_hours(
        resolved_tz=resolved_tz,
        now=now,
        quiet_hours_enabled=quiet_hours_enabled,
        quiet_hours_start=quiet_hours_start,
        quiet_hours_end=quiet_hours_end,
    ):
        return None

    utc_now = _ensure_utc(now)
    if resolved_tz.is_multi_zone_fallback:
        tz = ZoneInfo(MULTI_ZONE_SAFE_TZ)
        local_now = utc_now.astimezone(tz)
        wake_date = local_now.date()
        if local_now.hour >= MULTI_ZONE_SAFE_END_HOUR:
            wake_date = wake_date + timedelta(days=1)
        wake_local = datetime(
            wake_date.year,
            wake_date.month,
            wake_date.day,
            MULTI_ZONE_SAFE_START_HOUR,
            0,
            0,
            tzinfo=tz,
        )
        return wake_local.astimezone(timezone.utc)

    tz = ZoneInfo(resolved_tz.time_zone)
    local_now = utc_now.astimezone(tz)
    start_h = max(0, min(23, int(quiet_hours_start)))
    end_h = max(0, min(23, int(quiet_hours_end)))
    wake_date = local_now.date()
    if start_h > end_h and local_now.hour >= start_h:
        wake_date = wake_date + timedelta(days=1)
    wake_local = datetime(
        wake_date.year,
        wake_date.month,
        wake_date.day,
        end_h,
        0,
        0,
        tzinfo=tz,
    )
    return wake_local.astimezone(timezone.utc)


def match_current_daypart_slot(
    *,
    resolved_tz: ResolvedUserTimeZone,
    now: datetime,
    max_slots: int | None = None,
    window_minutes: int = DAYPART_SLOT_WINDOW_MINUTES,
) -> tuple[int, str, date] | None:
    """Return `(slot_index, slot_name, local_date)` if `now` sits in an active daypart slot window."""
    utc_now = _ensure_utc(now)
    tz = ZoneInfo(
        MULTI_ZONE_SAFE_TZ if resolved_tz.is_multi_zone_fallback else resolved_tz.time_zone
    )
    local_now = utc_now.astimezone(tz)
    local_minutes = local_now.hour * 60 + local_now.minute

    for slot_idx, hour, minute, slot_name in active_daypart_slots(max_slots=max_slots):
        if resolved_tz.is_multi_zone_fallback and not (
            MULTI_ZONE_SAFE_START_HOUR <= hour < MULTI_ZONE_SAFE_END_HOUR
        ):
            continue
        slot_minutes = hour * 60 + minute
        if slot_minutes <= local_minutes < slot_minutes + window_minutes:
            return slot_idx, slot_name, local_now.date()
    return None


def sanitize_lockscreen_text(
    text: str | None,
    *,
    fallback: str,
    max_length: int,
) -> str:
    """Enforce strict Zero-PII lock-screen text hygiene (no emails, amounts, GPS, or secrets)."""
    cleaned = _CTRL_CHARS_RE.sub(" ", str(text or "")).strip()
    cleaned = " ".join(cleaned.split())
    if not cleaned:
        return fallback[:max_length]
    if (
        _EMAIL_RE.search(cleaned)
        or _CURRENCY_AMOUNT_RE.search(cleaned)
        or _GPS_COORD_RE.search(cleaned)
        or _SSN_CARD_RE.search(cleaned)
        or _BEARER_SECRET_RE.search(cleaned)
    ):
        logger.warning("push.zero_pii_sanitized fallback_applied=true")
        return fallback[:max_length]
    if len(cleaned) > max_length:
        return cleaned[: max(1, max_length - 3)].rstrip() + "..."
    return cleaned


def validate_safe_deep_link(deep_link: str | None, *, fallback: str = "/") -> str:
    candidate = str(deep_link or "").strip()
    if not candidate or "://" in candidate or len(candidate) > 256:
        return fallback
    if (
        candidate == "/"
        or candidate == "/one"
        or candidate.startswith(("/?", "/one/", "/one?", "/ria/"))
    ):
        return candidate
    return fallback


def is_user_recently_active(
    last_active_at: datetime | None,
    *,
    now: datetime,
    grace_minutes: int | None = None,
) -> bool:
    """Return True if user interacted with One within the active-session grace window (default 5m)."""
    if last_active_at is None:
        return False
    window = active_session_grace_minutes() if grace_minutes is None else max(1, int(grace_minutes))
    utc_now = _ensure_utc(now)
    utc_last = _ensure_utc(last_active_at)
    return (utc_now - utc_last) < timedelta(minutes=window)


def _normalize_muted_subagents(values: list[str] | tuple[str, ...] | None) -> list[str]:
    if not values:
        return []
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in values:
        key = str(item or "").strip().lower()
        if key not in ALLOWED_PUSH_SUBAGENTS:
            raise ValueError(f"Unsupported push subagent key: {key!r}")
        if key not in seen:
            seen.add(key)
            cleaned.append(key)
    return cleaned


def _format_preferences_payload(
    *,
    row: dict[str, Any] | None,
    fallback_tz: str | None,
    devices: list[dict[str, Any]],
) -> dict[str, Any]:
    default_quiet_start, default_quiet_end = proactive_default_quiet_hours()
    resolved_tz = (
        normalize_iana_timezone((row or {}).get("time_zone") or fallback_tz or "UTC") or "UTC"
    )
    platforms = sorted(
        {str(d.get("platform") or "").strip().lower() for d in devices if d.get("platform")}
    )
    opt_in_raw = (row or {}).get("proactive_opt_in_at")
    opt_in_iso = (
        opt_in_raw.isoformat()
        if isinstance(opt_in_raw, datetime)
        else (str(opt_in_raw) if opt_in_raw else None)
    )
    return {
        "messagesAndRequestsEnabled": bool((row or {}).get("messages_and_requests_enabled", True)),
        "agentActivityEnabled": bool((row or {}).get("agent_activity_enabled", True)),
        "dailyBriefEnabled": bool((row or {}).get("daily_brief_enabled", False)),
        "nudgesAndUnfinishedWorkEnabled": bool(
            (row or {}).get("nudges_and_unfinished_work_enabled", False)
        ),
        "proactiveOptInAt": opt_in_iso,
        "quietHoursEnabled": bool((row or {}).get("quiet_hours_enabled", True)),
        "quietHoursStart": int((row or {}).get("quiet_hours_start", default_quiet_start)),
        "quietHoursEnd": int((row or {}).get("quiet_hours_end", default_quiet_end)),
        "timeZone": resolved_tz,
        "timeZoneSource": str((row or {}).get("time_zone_source") or "geo_fallback"),
        "mutedSubagents": list((row or {}).get("muted_subagents") or []),
        "revision": int((row or {}).get("revision") or 0),
        "registeredDeviceCount": len(devices),
        "registeredPlatforms": platforms,
        "dailySlotLimit": proactive_daily_slots_limit(),
        "collapseTrayEnabled": proactive_collapse_tray_enabled(),
    }


async def get_push_notification_preferences(user_id: str) -> dict[str, Any]:
    """Read owner's omnichannel push preferences and registered device summary."""
    uid = str(user_id or "").strip()
    if not uid:
        raise PermissionError("Account unavailable")
    pool = await get_pool()
    async with pool.acquire() as conn:
        pref_row = await conn.fetchrow(
            """
            SELECT user_id, messages_and_requests_enabled, agent_activity_enabled,
                   daily_brief_enabled, nudges_and_unfinished_work_enabled,
                   proactive_opt_in_at,
                   quiet_hours_enabled, quiet_hours_start, quiet_hours_end,
                   time_zone, time_zone_source, muted_subagents, revision, updated_at
              FROM one_push_notification_preferences
             WHERE user_id = $1
            """,
            uid,
        )
        fallback_tz = None
        if pref_row is None or str(pref_row["time_zone"] or "UTC") == "UTC":
            email_pref = await conn.fetchrow(
                """
                SELECT time_zone
                  FROM one_lifecycle_email_preferences
                 WHERE user_id = $1
                """,
                uid,
            )
            if email_pref and email_pref["time_zone"]:
                fallback_tz = str(email_pref["time_zone"])
        device_rows = await conn.fetch(
            """
            SELECT DISTINCT platform, token
              FROM (
                SELECT platform, token FROM user_push_installations WHERE user_id = $1
                UNION ALL
                SELECT platform, token FROM user_push_tokens WHERE user_id = $1
              ) devices
            """,
            uid,
        )
    return _format_preferences_payload(
        row=dict(pref_row) if pref_row is not None else None,
        fallback_tz=fallback_tz,
        devices=[dict(r) for r in device_rows],
    )


async def update_push_notification_preferences(
    user_id: str,
    *,
    messages_and_requests_enabled: bool | None = None,
    agent_activity_enabled: bool | None = None,
    daily_brief_enabled: bool | None = None,
    nudges_and_unfinished_work_enabled: bool | None = None,
    quiet_hours_enabled: bool | None = None,
    quiet_hours_start: int | None = None,
    quiet_hours_end: int | None = None,
    time_zone: str | None = None,
    time_zone_provided: bool = False,
    muted_subagents: list[str] | None = None,
    expected_revision: int | None = None,
) -> dict[str, Any]:
    """Upsert owner's omnichannel push preferences with optimistic revision locking."""
    uid = str(user_id or "").strip()
    if not uid:
        raise PermissionError("Account unavailable")

    normalized_tz: str | None = None
    if time_zone_provided:
        normalized_tz = normalize_iana_timezone(time_zone)
        if not normalized_tz:
            raise ValueError("timeZone must be a valid IANA timezone identifier")

    if quiet_hours_start is not None and not (0 <= int(quiet_hours_start) <= 23):
        raise ValueError("quietHoursStart must be between 0 and 23")
    if quiet_hours_end is not None and not (0 <= int(quiet_hours_end) <= 23):
        raise ValueError("quietHoursEnd must be between 0 and 23")

    normalized_muted = (
        _normalize_muted_subagents(muted_subagents) if muted_subagents is not None else None
    )

    default_quiet_start, default_quiet_end = proactive_default_quiet_hours()
    pool = await get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            existing = await conn.fetchrow(
                """
                SELECT user_id, messages_and_requests_enabled, agent_activity_enabled,
                       daily_brief_enabled, nudges_and_unfinished_work_enabled,
                       proactive_opt_in_at,
                       quiet_hours_enabled, quiet_hours_start, quiet_hours_end,
                       time_zone, time_zone_source, muted_subagents, revision
                  FROM one_push_notification_preferences
                 WHERE user_id = $1
                   FOR UPDATE
                """,
                uid,
            )
            current_rev = int(existing["revision"]) if existing is not None else 0
            if expected_revision is not None and int(expected_revision) != current_rev:
                raise PreferenceConflict(
                    f"Push preference revision mismatch (expected {expected_revision}, current {current_rev})"
                )

            next_messages = (
                bool(messages_and_requests_enabled)
                if messages_and_requests_enabled is not None
                else bool(existing["messages_and_requests_enabled"])
                if existing
                else True
            )
            next_agent = (
                bool(agent_activity_enabled)
                if agent_activity_enabled is not None
                else bool(existing["agent_activity_enabled"])
                if existing
                else True
            )
            next_daily = (
                bool(daily_brief_enabled)
                if daily_brief_enabled is not None
                else bool(existing["daily_brief_enabled"])
                if existing
                else False
            )
            next_nudges = (
                bool(nudges_and_unfinished_work_enabled)
                if nudges_and_unfinished_work_enabled is not None
                else bool(existing["nudges_and_unfinished_work_enabled"])
                if existing
                else False
            )
            # Apple Guideline 4.5.4: proactive/re-engagement categories require a recorded
            # affirmative opt-in timestamp; turning both off clears affirmative opt-in.
            explicit_proactive_opt_in = (
                daily_brief_enabled is True or nudges_and_unfinished_work_enabled is True
            )
            existing_opt_in = existing["proactive_opt_in_at"] if existing is not None else None
            if not next_daily and not next_nudges:
                next_opt_in_at = None
            elif explicit_proactive_opt_in:
                next_opt_in_at = existing_opt_in or datetime.now(timezone.utc)
            else:
                next_opt_in_at = existing_opt_in
            next_quiet = (
                bool(quiet_hours_enabled)
                if quiet_hours_enabled is not None
                else bool(existing["quiet_hours_enabled"])
                if existing
                else True
            )
            next_q_start = (
                int(quiet_hours_start)
                if quiet_hours_start is not None
                else int(existing["quiet_hours_start"])
                if existing
                else default_quiet_start
            )
            next_q_end = (
                int(quiet_hours_end)
                if quiet_hours_end is not None
                else int(existing["quiet_hours_end"])
                if existing
                else default_quiet_end
            )
            if time_zone_provided and normalized_tz is not None:
                next_tz = normalized_tz
                next_tz_source = "user_override"
            elif existing is not None:
                next_tz = str(existing["time_zone"])
                next_tz_source = str(existing["time_zone_source"])
            else:
                next_tz = "UTC"
                next_tz_source = "geo_fallback"

            next_muted = (
                normalized_muted
                if normalized_muted is not None
                else list(existing["muted_subagents"] or [])
                if existing
                else []
            )
            next_rev = current_rev + 1

            updated = await conn.fetchrow(
                """
                INSERT INTO one_push_notification_preferences (
                    user_id, messages_and_requests_enabled, agent_activity_enabled,
                    daily_brief_enabled, nudges_and_unfinished_work_enabled,
                    proactive_opt_in_at,
                    quiet_hours_enabled, quiet_hours_start, quiet_hours_end,
                    time_zone, time_zone_source, muted_subagents, revision, updated_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::text[], $13, NOW()
                )
                ON CONFLICT (user_id) DO UPDATE SET
                    messages_and_requests_enabled = EXCLUDED.messages_and_requests_enabled,
                    agent_activity_enabled = EXCLUDED.agent_activity_enabled,
                    daily_brief_enabled = EXCLUDED.daily_brief_enabled,
                    nudges_and_unfinished_work_enabled = EXCLUDED.nudges_and_unfinished_work_enabled,
                    proactive_opt_in_at = EXCLUDED.proactive_opt_in_at,
                    quiet_hours_enabled = EXCLUDED.quiet_hours_enabled,
                    quiet_hours_start = EXCLUDED.quiet_hours_start,
                    quiet_hours_end = EXCLUDED.quiet_hours_end,
                    time_zone = EXCLUDED.time_zone,
                    time_zone_source = EXCLUDED.time_zone_source,
                    muted_subagents = EXCLUDED.muted_subagents,
                    revision = EXCLUDED.revision,
                    updated_at = NOW()
                RETURNING user_id, messages_and_requests_enabled, agent_activity_enabled,
                          daily_brief_enabled, nudges_and_unfinished_work_enabled,
                          proactive_opt_in_at,
                          quiet_hours_enabled, quiet_hours_start, quiet_hours_end,
                          time_zone, time_zone_source, muted_subagents, revision, updated_at
                """,
                uid,
                next_messages,
                next_agent,
                next_daily,
                next_nudges,
                next_opt_in_at,
                next_quiet,
                next_q_start,
                next_q_end,
                next_tz,
                next_tz_source,
                next_muted,
                next_rev,
            )
            # Keep lifecycle email timezone aligned when user explicitly overrides timezone
            if time_zone_provided and normalized_tz is not None:
                await conn.execute(
                    """
                    UPDATE one_lifecycle_email_preferences
                       SET time_zone = $2, updated_at = NOW()
                     WHERE user_id = $1 AND time_zone = 'UTC'
                    """,
                    uid,
                    normalized_tz,
                )
        device_rows = await conn.fetch(
            """
            SELECT DISTINCT platform, token
              FROM (
                SELECT platform, token FROM user_push_installations WHERE user_id = $1
                UNION ALL
                SELECT platform, token FROM user_push_tokens WHERE user_id = $1
              ) devices
            """,
            uid,
        )
    return _format_preferences_payload(
        row=dict(updated) if updated is not None else None,
        fallback_tz=None,
        devices=[dict(r) for r in device_rows],
    )


def sync_device_timezone_sync(user_id: str, time_zone: str | None) -> str | None:
    """Best-effort sync of auto-detected device timezone without overriding explicit user choice."""
    uid = str(user_id or "").strip()
    normalized_tz = normalize_iana_timezone(time_zone)
    if not uid or not normalized_tz or normalized_tz == "UTC":
        return None
    try:
        from db.db_client import get_db

        db = get_db()
        db.execute_raw(
            """
            INSERT INTO one_push_notification_preferences (
                user_id, time_zone, time_zone_source, updated_at
            ) VALUES (
                :user_id, :time_zone, 'auto_detected', NOW()
            )
            ON CONFLICT (user_id) DO UPDATE SET
                time_zone = CASE
                    WHEN one_push_notification_preferences.time_zone_source = 'user_override'
                    THEN one_push_notification_preferences.time_zone
                    ELSE EXCLUDED.time_zone
                END,
                time_zone_source = CASE
                    WHEN one_push_notification_preferences.time_zone_source = 'user_override'
                    THEN one_push_notification_preferences.time_zone_source
                    ELSE 'auto_detected'
                END,
                updated_at = NOW()
            """,
            {"user_id": uid, "time_zone": normalized_tz},
        )
        return normalized_tz
    except Exception as exc:  # noqa: BLE001 - never break token registration on pref table errors
        logger.debug("push.sync_device_timezone_skipped error_type=%s", type(exc).__name__)
        return None


async def record_user_presence_heartbeat(
    user_id: str,
    *,
    time_zone: str | None = None,
    touched_subagent: str | None = None,
    platform: str | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Update durable engagement state, reset win-back stage to active, and sync auto timezone."""
    uid = str(user_id or "").strip()
    if not uid:
        raise PermissionError("Account unavailable")
    utc_now = _ensure_utc(now or datetime.now(timezone.utc))
    normalized_tz = normalize_iana_timezone(time_zone)
    clean_subagent = str(touched_subagent or "").strip().lower()
    if clean_subagent and clean_subagent not in ALLOWED_PUSH_SUBAGENTS:
        clean_subagent = ""

    local_hour: int | None = None
    if normalized_tz:
        local_hour = utc_now.astimezone(ZoneInfo(normalized_tz)).hour

    pool = await get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            if normalized_tz and normalized_tz != "UTC":
                await conn.execute(
                    """
                    INSERT INTO one_push_notification_preferences (
                        user_id, time_zone, time_zone_source, updated_at
                    ) VALUES (
                        $1, $2, 'auto_detected', NOW()
                    )
                    ON CONFLICT (user_id) DO UPDATE SET
                        time_zone = CASE
                            WHEN one_push_notification_preferences.time_zone_source = 'user_override'
                            THEN one_push_notification_preferences.time_zone
                            ELSE EXCLUDED.time_zone
                        END,
                        time_zone_source = CASE
                            WHEN one_push_notification_preferences.time_zone_source = 'user_override'
                            THEN one_push_notification_preferences.time_zone_source
                            ELSE 'auto_detected'
                        END,
                        updated_at = NOW()
                    """,
                    uid,
                    normalized_tz,
                )

            existing = await conn.fetchrow(
                """
                SELECT last_active_at, current_streak_days, touched_subagents
                  FROM one_user_engagement_state
                 WHERE user_id = $1
                   FOR UPDATE
                """,
                uid,
            )
            streak = 1
            touched: list[str] = []
            if existing is not None:
                if existing["last_active_at"] is not None:
                    prev_active = _ensure_utc(existing["last_active_at"])
                    tz_obj = ZoneInfo(normalized_tz) if normalized_tz else timezone.utc
                    prev_day = prev_active.astimezone(tz_obj).date()
                    curr_day = utc_now.astimezone(tz_obj).date()
                    delta_days = (curr_day - prev_day).days
                    prev_streak = int(existing["current_streak_days"] or 0)
                    if delta_days == 0:
                        streak = max(1, prev_streak)
                    elif delta_days == 1:
                        streak = max(1, prev_streak + 1)
                    else:
                        streak = 1
                touched = list(existing["touched_subagents"] or [])
            if clean_subagent and clean_subagent not in touched:
                touched.append(clean_subagent)

            await conn.execute(
                """
                INSERT INTO one_user_engagement_state (
                    user_id, first_seen_at, last_active_at, last_active_local_hour,
                    current_streak_days, touched_subagents, winback_stage, updated_at
                ) VALUES (
                    $1, $2, $2, $3, $4, $5::text[], 'active', NOW()
                )
                ON CONFLICT (user_id) DO UPDATE SET
                    last_active_at = EXCLUDED.last_active_at,
                    last_active_local_hour = COALESCE(EXCLUDED.last_active_local_hour, one_user_engagement_state.last_active_local_hour),
                    current_streak_days = EXCLUDED.current_streak_days,
                    touched_subagents = EXCLUDED.touched_subagents,
                    winback_stage = 'active',
                    updated_at = NOW()
                """,
                uid,
                utc_now,
                local_hour,
                streak,
                touched,
            )

            # Close the attribution loop: any push sent in the last 24h earned a return!
            await conn.execute(
                """
                UPDATE one_push_engagement_ledger
                   SET returned_within_24h = TRUE
                 WHERE user_id = $1
                   AND returned_within_24h = FALSE
                   AND dispatched_at >= $2::timestamptz - INTERVAL '24 hours'
                """,
                uid,
                utc_now,
            )

    return {
        "ok": True,
        "timeZone": normalized_tz,
        "platform": str(platform or "").strip().lower() or None,
        "currentStreakDays": streak,
        "winbackStage": "active",
    }


async def record_push_notification_clicked(
    user_id: str,
    *,
    delivery_id: str | None = None,
    outbox_id: str | None = None,
    dedup_key: str | None = None,
    notification_type: str | None = None,
    subagent_key: str | None = None,
    platform: str | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Record Zero-PII notification click attribution and reset inactivity win-back."""
    uid = str(user_id or "").strip()
    if not uid:
        raise PermissionError("Account unavailable")
    utc_now = _ensure_utc(now or datetime.now(timezone.utc))

    parsed_delivery_id: str | None = None
    if delivery_id:
        try:
            parsed_delivery_id = str(UUID(str(delivery_id).strip()))
        except (ValueError, TypeError):
            parsed_delivery_id = None

    parsed_outbox_id: str | None = None
    if outbox_id:
        try:
            parsed_outbox_id = str(UUID(str(outbox_id).strip()))
        except (ValueError, TypeError):
            parsed_outbox_id = None

    clean_dedup = str(dedup_key or "").strip()[:128] or None
    clean_type = str(notification_type or "").strip()[:96] or None
    clean_subagent = str(subagent_key or "").strip().lower()[:32] or None
    clean_platform = str(platform or "").strip().lower()
    if clean_platform not in {"web", "ios", "android"}:
        clean_platform = "multi"

    pool = await get_pool()
    async with pool.acquire() as conn:
        async with conn.transaction():
            updated_rows = 0
            if parsed_delivery_id:
                res = await conn.execute(
                    """
                    UPDATE one_push_engagement_ledger
                       SET clicked_at = COALESCE(clicked_at, $2),
                           returned_within_24h = TRUE
                     WHERE delivery_id = $1::uuid AND user_id = $3
                    """,
                    parsed_delivery_id,
                    utc_now,
                    uid,
                )
                updated_rows += int(res.split()[-1]) if res else 0

            if parsed_outbox_id:
                await conn.execute(
                    """
                    UPDATE one_proactive_push_outbox
                       SET clicked_at = COALESCE(clicked_at, $2), updated_at = NOW()
                     WHERE outbox_id = $1::uuid AND user_id = $3
                    """,
                    parsed_outbox_id,
                    utc_now,
                    uid,
                )
                res = await conn.execute(
                    """
                    UPDATE one_push_engagement_ledger
                       SET clicked_at = COALESCE(clicked_at, $2),
                           returned_within_24h = TRUE
                     WHERE outbox_id = $1::uuid AND user_id = $3
                    """,
                    parsed_outbox_id,
                    utc_now,
                    uid,
                )
                updated_rows += int(res.split()[-1]) if res else 0

            if clean_dedup and updated_rows == 0:
                await conn.execute(
                    """
                    UPDATE one_proactive_push_outbox
                       SET clicked_at = COALESCE(clicked_at, $2), updated_at = NOW()
                     WHERE user_id = $1 AND dedup_key = $3
                    """,
                    uid,
                    utc_now,
                    clean_dedup,
                )
                res = await conn.execute(
                    """
                    UPDATE one_push_engagement_ledger
                       SET clicked_at = COALESCE(clicked_at, $2),
                           returned_within_24h = TRUE
                     WHERE user_id = $1 AND dedup_key = $3
                    """,
                    uid,
                    utc_now,
                    clean_dedup,
                )
                updated_rows += int(res.split()[-1]) if res else 0

            if updated_rows == 0 and clean_type:
                await conn.execute(
                    """
                    UPDATE one_push_engagement_ledger
                       SET clicked_at = COALESCE(clicked_at, $2),
                           returned_within_24h = TRUE
                     WHERE delivery_id = (
                         SELECT delivery_id
                           FROM one_push_engagement_ledger
                          WHERE user_id = $1
                            AND notification_type = $3
                            AND clicked_at IS NULL
                            AND dispatched_at >= $2::timestamptz - INTERVAL '24 hours'
                          ORDER BY dispatched_at DESC
                          LIMIT 1
                     )
                    """,
                    uid,
                    utc_now,
                    clean_type,
                )

            await conn.execute(
                """
                INSERT INTO one_user_engagement_state (
                    user_id, first_seen_at, last_active_at, winback_stage, updated_at
                ) VALUES (
                    $1, $2, $2, 'active', NOW()
                )
                ON CONFLICT (user_id) DO UPDATE SET
                    last_active_at = GREATEST(
                        COALESCE(one_user_engagement_state.last_active_at, EXCLUDED.last_active_at),
                        EXCLUDED.last_active_at
                    ),
                    winback_stage = 'active',
                    updated_at = NOW()
                """,
                uid,
                utc_now,
            )

    return {
        "ok": True,
        "recorded": True,
        "notificationType": clean_type,
        "subagentKey": clean_subagent,
        "platform": clean_platform,
    }


def log_push_delivery_ledger_sync(
    *,
    user_id: str,
    notification_type: str,
    subagent_key: str,
    tier: Literal["P0", "P1", "P2", "P3", "P4"],
    platform: str,
    daypart_slot: int | None = None,
    dedup_key: str | None = None,
    outbox_id: str | None = None,
) -> None:
    """Best-effort Zero-PII ledger write when any push is dispatched; never raises."""
    uid = str(user_id or "").strip()
    ntype = str(notification_type or "").strip()[:96]
    subagent = str(subagent_key or "one").strip().lower()[:32] or "one"
    plat = str(platform or "multi").strip().lower()
    if plat not in {"web", "ios", "android", "multi"}:
        plat = "multi"
    if not uid or not ntype:
        return
    try:
        from db.db_client import get_db

        get_db().execute_raw(
            """
            INSERT INTO one_push_engagement_ledger (
                user_id, outbox_id, notification_type, subagent_key,
                tier, platform, daypart_slot, dedup_key, dispatched_at
            ) VALUES (
                :user_id, CAST(:outbox_id AS uuid), :notification_type, :subagent_key,
                :tier, :platform, :daypart_slot, :dedup_key, NOW()
            )
            """,
            {
                "user_id": uid,
                "outbox_id": outbox_id,
                "notification_type": ntype,
                "subagent_key": subagent,
                "tier": tier,
                "platform": plat,
                "daypart_slot": daypart_slot,
                "dedup_key": (str(dedup_key).strip()[:128] if dedup_key else None),
            },
        )
    except Exception as exc:  # noqa: BLE001 - ledger telemetry must never fail push delivery
        logger.debug("push.ledger_write_skipped error_type=%s", type(exc).__name__)


async def check_push_first_email_deconflict(
    conn: Any,
    *,
    owner_user_id: str,
    dedup_key: str,
    now: datetime,
    grace_minutes: int | None = None,
) -> tuple[Literal["allow", "suppress_clicked", "defer_grace"], datetime | None]:
    """Push-First -> Email-Fallback de-confliction check (default 45m unopened window).

    - If a proactive push with the same `dedup_key` was tapped (`clicked_at IS NOT NULL`)
      or the user returned to One after it was sent, return `("suppress_clicked", None)`
      so the backup email is suppressed cleanly.
    - If a proactive push with the same `dedup_key` was sent `< 45 minutes` ago and not
      yet clicked, return `("defer_grace", sent_at + 45m)` so email waits before firing.
    - Otherwise return `("allow", None)` (user has no push or did not open push within 45m).
    """
    uid = str(owner_user_id or "").strip()
    key = str(dedup_key or "").strip()
    if not uid or not key:
        return "allow", None
    window = (
        push_email_deconflict_minutes() if grace_minutes is None else max(1, int(grace_minutes))
    )
    utc_now = _ensure_utc(now)

    try:
        table_exists = await conn.fetchval(
            "SELECT to_regclass('public.one_proactive_push_outbox') IS NOT NULL"
        )
        if not table_exists:
            return "allow", None
        row = await conn.fetchrow(
            """
            SELECT o.sent_at, o.clicked_at,
                   EXISTS (
                       SELECT 1
                         FROM one_push_engagement_ledger l
                        WHERE l.user_id = o.user_id
                          AND l.dedup_key = o.dedup_key
                          AND (l.clicked_at IS NOT NULL OR l.returned_within_24h = TRUE)
                   ) AS engaged
              FROM one_proactive_push_outbox o
             WHERE o.user_id = $1
               AND o.dedup_key = $2
               AND o.state = 'sent'
             ORDER BY o.sent_at DESC NULLS LAST
             LIMIT 1
            """,
            uid,
            key,
        )
    except Exception as exc:  # noqa: BLE001 - fail open so email never stalls on missing migration
        logger.debug("push.email_deconflict_skipped error_type=%s", type(exc).__name__)
        return "allow", None

    if row is None or row["sent_at"] is None:
        return "allow", None

    if row["clicked_at"] is not None or bool(row["engaged"]):
        return "suppress_clicked", None

    sent_at = _ensure_utc(row["sent_at"])
    grace_until = sent_at + timedelta(minutes=window)
    if utc_now < grace_until:
        return "defer_grace", grace_until
    return "allow", None


def check_proactive_user_eligible_sync(
    user_id: str,
    *,
    category: Literal["daily_brief", "nudges", "agent_activity"],
    subagent_key: str,
    now: datetime | None = None,
) -> bool:
    """Synchronous eligibility gate enforcing proactive feature flag, affirmative opt-in,
    muted subagents, and local quiet hours (fail-closed on missing preferences or errors).
    """
    uid = str(user_id or "").strip()
    if not uid or not proactive_push_enabled():
        return False
    utc_now = _ensure_utc(now or datetime.now(timezone.utc))
    clean_subagent = str(subagent_key or "").strip().lower()
    try:
        from db.db_client import get_db

        rows = (
            get_db()
            .execute_raw(
                """
                SELECT p.agent_activity_enabled, p.daily_brief_enabled,
                       p.nudges_and_unfinished_work_enabled, p.proactive_opt_in_at,
                       p.quiet_hours_enabled, p.quiet_hours_start, p.quiet_hours_end,
                       p.time_zone AS pref_tz, p.time_zone_source, p.muted_subagents,
                       (SELECT i.time_zone FROM user_push_installations i
                         WHERE i.user_id = p.user_id AND i.time_zone IS NOT NULL
                         ORDER BY i.updated_at DESC LIMIT 1) AS device_tz
                  FROM one_push_notification_preferences p
                 WHERE p.user_id = :user_id
                 LIMIT 1
                """,
                {"user_id": uid},
            )
            .data
            or []
        )
    except Exception as exc:  # noqa: BLE001 - fail closed when preferences cannot be verified
        logger.debug("push.proactive_eligibility_check_failed error_type=%s", type(exc).__name__)
        return False

    if not rows:
        return False
    row = rows[0]
    if clean_subagent and clean_subagent in set(row.get("muted_subagents") or []):
        return False
    if category == "daily_brief":
        if not row.get("proactive_opt_in_at") or not bool(row.get("daily_brief_enabled")):
            return False
    elif category == "nudges":
        if not row.get("proactive_opt_in_at") or not bool(
            row.get("nudges_and_unfinished_work_enabled")
        ):
            return False
    elif category == "agent_activity":
        if not bool(row.get("agent_activity_enabled")):
            return False

    resolved_tz = resolve_user_timezone(
        preferred_time_zone=row.get("pref_tz"),
        preferred_source=row.get("time_zone_source"),
        device_time_zone=row.get("device_tz"),
    )
    return not is_within_quiet_hours(
        resolved_tz=resolved_tz,
        now=utc_now,
        quiet_hours_enabled=bool(
            True if row.get("quiet_hours_enabled") is None else row.get("quiet_hours_enabled")
        ),
        quiet_hours_start=int(
            row["quiet_hours_start"] if row.get("quiet_hours_start") is not None else 22
        ),
        quiet_hours_end=int(
            row["quiet_hours_end"] if row.get("quiet_hours_end") is not None else 8
        ),
    )


_SOS_EMERGENCY_NOTIFICATION_TYPES: frozenset[str] = frozenset(
    {
        "location_sos",
        "location_sos_alert",
        "sos_alert",
    }
)

_MESSAGES_AND_REQUESTS_TYPES: frozenset[str] = frozenset(
    {
        "direct_message",
        "location_circle_message",
        "connection_request",
        "consent_request",
        "consent_granted",
        "information_request_updated",
        "location_access_request",
        "location_share_created",
        "location_circle_invite",
        "location_circle_member_added",
        "location_circle_member_removed",
        "location_circle_member_left",
        "location_circle_renamed",
        "location_circle_deleted",
        "location_sms_contact_added",
        "wallet_card_request",
        "wallet_card_shared",
        "wallet_card_revoked",
        "answer_request_received",
        "answer_request_payment_ready",
        "answer_delivered",
        "document_request_received",
        "document_request_approved",
        "document_request_denied",
        "drive_share_received",
        "drive_share_updated",
    }
)

_AGENT_ACTIVITY_TYPES: frozenset[str] = frozenset(
    {
        "one_reply",
        "one_feed_attention",
        "scheduled_run_notice",
        "scheduled_run_update",
        "calendar_email_follow_up",
        "calendar.meeting_prep_15m",
        "kai_analysis_completed",
        "portfolio_import_ready",
        "world_model_ready",
        "advisor_review_updated",
        "career_resume_ready",
        "personal_agent_ready",
        "personal_agent_updated",
        "personal_agent_failed",
        "kyc_status_changed",
        "pod_drafts_ready",
        "circle_rule_fulfilled",
        "information_request_ready",
        "pod_brief_updated",
    }
)


def is_emergency_sos_push(notification_type: str, data: dict[str, Any] | None = None) -> bool:
    """Return True for P0 SOS safety alerts that must never be muted by preference toggles."""
    ntype = str(notification_type or "").strip().lower()
    if ntype in _SOS_EMERGENCY_NOTIFICATION_TYPES:
        return True
    payload = data or {}
    if str(payload.get("share_kind") or "").strip().lower() == "sos":
        return True
    if str(payload.get("reason") or "").strip().lower() == "sos_panic":
        return True
    return str(payload.get("push_tier") or "").strip().upper() == "P0"


def infer_push_subagent_key(
    notification_type: str,
    data: dict[str, Any] | None = None,
    subagent_key: str | None = None,
) -> str:
    """Resolve canonical subagent key for preference and muted_subagents enforcement."""
    explicit = str(subagent_key or (data or {}).get("subagent_key") or "").strip().lower()
    if explicit:
        return explicit
    ntype = str(notification_type or "").strip().lower()
    if ntype.startswith(("location", "circle_")):
        return "location"
    if ntype.startswith(("document_", "drive_")):
        return "files"
    if ntype.startswith(("connection_", "advisor_")):
        return "connect"
    if ntype.startswith(("consent", "answer_", "information_")):
        return "consent"
    if ntype.startswith("wallet_"):
        return "wallet"
    if ntype.startswith(("kai_", "portfolio_")):
        return "finance"
    if ntype.startswith("calendar"):
        return "calendar"
    if ntype.startswith("mail"):
        return "mail"
    if ntype.startswith("world_model"):
        return "memory"
    if ntype.startswith("career_"):
        return "career"
    if ntype.startswith("scheduled_"):
        return "scheduled"
    if ntype.startswith("referral_"):
        return "referrals"
    return "one"


def classify_transactional_push_category(
    notification_type: str,
    data: dict[str, Any] | None = None,
) -> Literal["emergency", "messages_and_requests", "agent_activity", "proactive"]:
    """Map any push notification_type to its user-facing preference toggle category."""
    if is_emergency_sos_push(notification_type, data):
        return "emergency"
    ntype = str(notification_type or "").strip().lower()
    if str((data or {}).get("proactive_brief", "")).strip().lower() == "true" or ntype.startswith(
        ("habit.", "winback.", "checkpoint.", "lifecycle.")
    ):
        return "proactive"
    if ntype in _MESSAGES_AND_REQUESTS_TYPES or ntype.startswith(
        (
            "document_request_",
            "document_share_",
            "drive_share_",
            "wallet_card_",
            "location_circle_",
            "connection_",
        )
    ):
        return "messages_and_requests"
    if ntype in _AGENT_ACTIVITY_TYPES:
        return "agent_activity"
    return "agent_activity"


def evaluate_transactional_preference_row(
    row: dict[str, Any] | None,
    *,
    notification_type: str,
    data: dict[str, Any] | None = None,
    subagent_key: str | None = None,
    show_alert: bool = True,
) -> bool:
    """Evaluate a preference row for a transactional/agent push without touching DB.

    - Silent sync notifications (`show_alert=False` or `sync_only=true`) always pass.
    - P0 SOS emergency alerts always pass regardless of preference toggles.
    - Missing preference rows default to allowed (transactional categories default ON).
    - Explicit `messages_and_requests_enabled=False` suppresses DMs/Circles/requests.
    - Explicit `agent_activity_enabled=False` or `subagent_key in muted_subagents`
      suppresses subagent replies/updates.
    """
    if not show_alert or str((data or {}).get("sync_only", "")).strip().lower() == "true":
        return True
    category = classify_transactional_push_category(notification_type, data)
    if category in {"emergency", "proactive"}:
        return True
    if not row or not isinstance(row, dict):
        return True
    if (
        "messages_and_requests_enabled" not in row
        and "agent_activity_enabled" not in row
        and "muted_subagents" not in row
    ):
        return True

    resolved_subagent = infer_push_subagent_key(notification_type, data, subagent_key=subagent_key)
    muted = {str(item).strip().lower() for item in (row.get("muted_subagents") or []) if item}

    if category == "messages_and_requests":
        if row.get("messages_and_requests_enabled") is False:
            return False
        # Wallet requests also honor explicit per-subagent mute of `wallet`.
        if resolved_subagent == "wallet" and "wallet" in muted:
            return False
        return True

    if row.get("agent_activity_enabled") is False:
        return False
    if resolved_subagent and resolved_subagent in muted:
        return False
    return True


def check_transactional_push_allowed_sync(
    user_id: str,
    *,
    notification_type: str,
    data: dict[str, Any] | None = None,
    subagent_key: str | None = None,
    show_alert: bool = True,
) -> bool:
    """Synchronously enforce `messages_and_requests_enabled`, `agent_activity_enabled`,
    and `muted_subagents` for visible transactional and subagent pushes.

    Never mutes P0 SOS safety alerts or silent sync pushes. Gracefully allows when
    migration 504 is absent or no preference row has been created yet.
    """
    uid = str(user_id or "").strip()
    if not uid:
        return False
    if not show_alert or str((data or {}).get("sync_only", "")).strip().lower() == "true":
        return True
    category = classify_transactional_push_category(notification_type, data)
    if category in {"emergency", "proactive"}:
        return True
    try:
        from db.db_client import get_db

        rows = (
            get_db()
            .execute_raw(
                """
                SELECT messages_and_requests_enabled, agent_activity_enabled, muted_subagents
                  FROM one_push_notification_preferences
                 WHERE user_id = :user_id
                 LIMIT 1
                """,
                {"user_id": uid},
            )
            .data
            or []
        )
    except Exception as exc:  # noqa: BLE001 - pre-504 schema or mocked DB stays fail-open for transactional alerts
        logger.debug("push.transactional_pref_check_skipped error_type=%s", type(exc).__name__)
        return True

    row = dict(rows[0]) if rows and isinstance(rows[0], dict) else None
    return evaluate_transactional_preference_row(
        row,
        notification_type=notification_type,
        data=data,
        subagent_key=subagent_key,
        show_alert=show_alert,
    )


def check_transactional_push_allowed_conn(
    conn: Any,
    user_id: str,
    *,
    notification_type: str,
    data: dict[str, Any] | None = None,
    subagent_key: str | None = None,
    show_alert: bool = True,
) -> bool:
    """Enforce preferences on an existing SQLAlchemy connection using a SAVEPOINT so
    pre-504 test schemas never abort an active transaction."""
    uid = str(user_id or "").strip()
    if not uid:
        return False
    if not show_alert or str((data or {}).get("sync_only", "")).strip().lower() == "true":
        return True
    category = classify_transactional_push_category(notification_type, data)
    if category in {"emergency", "proactive"}:
        return True
    try:
        from sqlalchemy import text

        with conn.begin_nested():
            row_map = (
                conn.execute(
                    text(
                        """
                        SELECT messages_and_requests_enabled, agent_activity_enabled, muted_subagents
                          FROM one_push_notification_preferences
                         WHERE user_id = :user_id
                         LIMIT 1
                        """
                    ),
                    {"user_id": uid},
                )
                .mappings()
                .first()
            )
    except Exception as exc:  # noqa: BLE001 - pre-504 schema safely rolls back savepoint only
        logger.debug("push.transactional_pref_conn_skipped error_type=%s", type(exc).__name__)
        return True

    row = dict(row_map) if row_map is not None else None
    return evaluate_transactional_preference_row(
        row,
        notification_type=notification_type,
        data=data,
        subagent_key=subagent_key,
        show_alert=show_alert,
    )
