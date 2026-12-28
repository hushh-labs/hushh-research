/**
 * How a running location share reports the time it has left.
 *
 * Two audiences, two formats. Sighted users get a clock that visibly moves —
 * `47:05` re-rendering every second is the proof that sharing really is
 * time-boxed and really is still running. Screen readers get a coarse sentence
 * instead, because announcing a new value every second is unusable.
 *
 * Pure functions: no clock of its own, no storage, no React. The caller passes
 * the current time so tests are deterministic.
 */

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * The moving part, without a unit word: `47:05`, `1h 47m`, `2d 3h`.
 *
 * Under an hour it counts seconds, which is what makes the status feel live.
 * Above an hour the seconds are noise, so it settles to whole minutes.
 */
export function formatShareDuration(durationMs: number): string {
  const total = Math.max(0, Math.floor(durationMs / SECOND_MS));
  if (durationMs < HOUR_MS) {
    return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
  }
  if (durationMs < DAY_MS) {
    const hours = Math.floor(durationMs / HOUR_MS);
    const minutes = Math.floor((durationMs % HOUR_MS) / MINUTE_MS);
    return `${hours}h ${pad(minutes)}m`;
  }
  const days = Math.floor(durationMs / DAY_MS);
  const hours = Math.floor((durationMs % DAY_MS) / HOUR_MS);
  return `${days}d ${hours}h`;
}

/** What a screen reader hears, refreshed at most once a minute. */
export function describeShareRemaining(remainingMs: number): string {
  if (remainingMs <= 0) return "Sharing is stopping now";
  if (remainingMs < MINUTE_MS) return "Less than a minute left";
  const minutes = Math.round(remainingMs / MINUTE_MS);
  if (minutes < 60) {
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"} left`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const hourPart = `${hours} ${hours === 1 ? "hour" : "hours"}`;
  if (!rest) return `${hourPart} left`;
  return `${hourPart} ${rest} ${rest === 1 ? "minute" : "minutes"} left`;
}

/** What a screen reader hears for a share that runs until you stop it. */
export function describeShareElapsed(elapsedMs: number): string {
  if (elapsedMs < MINUTE_MS) return "Sharing for less than a minute";
  const minutes = Math.round(elapsedMs / MINUTE_MS);
  if (minutes < 60) {
    return `Sharing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  const hours = Math.floor(minutes / 60);
  return `Sharing for ${hours} ${hours === 1 ? "hour" : "hours"}`;
}

/**
 * How much of the share is already spent, 0 to 1.
 *
 * Returns null when there is nothing to fill against — an open-ended share, or
 * a window with no measurable length.
 */
export function shareProgressRatio(
  startedAtMs: number | null,
  endsAtMs: number | null,
  nowMs: number,
): number | null {
  if (startedAtMs === null || endsAtMs === null) return null;
  const total = endsAtMs - startedAtMs;
  if (!Number.isFinite(total) || total <= 0) return null;
  const spent = (nowMs - startedAtMs) / total;
  return Math.min(1, Math.max(0, spent));
}

function isSameLocalCalendarDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

/**
 * Absolute wall-clock end time with explicit AM/PM, local timezone, and short
 * calendar date whenever the window crosses midnight (`9:04 PM IST` or
 * `Dec 28, 9:04 PM IST`).
 */
export function formatShareEndsAt(
  endsAtMs: number,
  nowMs: number = Date.now(),
): string {
  const endDate = new Date(endsAtMs);
  const nowDate = new Date(nowMs);
  const timeText = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(endDate);
  if (!isSameLocalCalendarDay(endDate, nowDate)) {
    const dateText = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(endDate);
    return `${dateText}, ${timeText}`;
  }
  return timeText;
}

/**
 * Canonical "Expires ..." read-back for invite links and public links, using
 * the same AM/PM, cross-day date, and local timezone grammar as live shares.
 */
export function formatExpiresAtLabel(
  value: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  const parsed = parseTimestamp(value);
  if (parsed === null) return "Active";
  return `Expires ${formatShareEndsAt(parsed, nowMs)}`;
}

/**
 * Canonical precision copy shared by Settings, Share review, Now, and Active
 * shares so every screen uses one vocabulary (`Exact spot` vs
 * `Nearby area (~1 km)`).
 */
export function formatLocationPrecisionLabel(
  precision: string | null | undefined,
): string {
  if (precision === "approximate") return "Nearby area (~1 km)";
  if (precision === "city") return "City area";
  return "Exact spot";
}

export type EffectiveGrantPrecision =
  | "precise"
  | "approximate"
  | "city"
  | "unknown";

function isSmsGrantKind(shareKind: string | null | undefined): boolean {
  return String(shareKind || "").trim().toLowerCase() === "sos";
}

function isFixedPinGrant(grant: {
  shareKind?: string | null;
  shareMode?: string | null;
}): boolean {
  const kind = String(grant.shareKind || "").trim().toLowerCase();
  const mode = String(grant.shareMode || "").trim().toLowerCase();
  return kind === "pin" || mode === "static_pin";
}

function parseKnownPrecision(
  value: string | null | undefined,
): "precise" | "approximate" | "city" | null {
  if (value === "precise" || value === "approximate" || value === "city") {
    return value;
  }
  return null;
}

/**
 * Resolve the actual precision disclosed by a single grant.
 *
 * Emergency SMS shares always disclose the exact spot, fixed pins disclose
 * their reviewed pin spot unless explicitly tagged otherwise, and any
 * unrecognized non-empty precision tag from an older or newer Pod is reported
 * as `"unknown"` so the UI never understates disclosure as Nearby area.
 */
export function resolveEffectiveGrantPrecision(
  grant: {
    shareKind?: string | null;
    shareMode?: string | null;
    precision?: string | null;
  },
  accountPrecision?: string | null,
): EffectiveGrantPrecision {
  if (isSmsGrantKind(grant.shareKind)) return "precise";
  const explicit = parseKnownPrecision(grant.precision);
  if (explicit) return explicit;
  if (grant.precision && String(grant.precision).trim()) return "unknown";
  if (isFixedPinGrant(grant)) return "precise";
  return parseKnownPrecision(accountPrecision) ?? "unknown";
}

/**
 * Summarize disclosure precision across a set of active owner grants without
 * ever understating exact or emergency sharing.
 *
 * Returns `null` when server grants have not loaded yet (`serverLoaded: false`)
 * or when precision is unknown on non-SMS grants, so the UI withholds a
 * misleading card-level label instead of guessing Nearby area.
 */
export function summarizeActiveSharesPrecision(
  grants: ReadonlyArray<{
    shareKind?: string | null;
    shareMode?: string | null;
    precision?: string | null;
  }>,
  accountPrecision: string | null | undefined,
  options?: { serverLoaded?: boolean },
): string | null {
  if (options?.serverLoaded === false) return null;
  if (grants.length === 0) {
    const fallback = parseKnownPrecision(accountPrecision);
    return fallback ? formatLocationPrecisionLabel(fallback) : null;
  }

  let smsCount = 0;
  const nonSmsPrecisions = new Set<EffectiveGrantPrecision>();
  for (const grant of grants) {
    if (isSmsGrantKind(grant.shareKind)) {
      smsCount += 1;
    } else {
      nonSmsPrecisions.add(
        resolveEffectiveGrantPrecision(grant, accountPrecision),
      );
    }
  }

  if (smsCount > 0 && nonSmsPrecisions.size === 0) {
    return "Exact spot";
  }

  if (nonSmsPrecisions.has("unknown")) {
    return smsCount > 0 ? "Mixed precision (SMS: exact spot)" : null;
  }

  if (nonSmsPrecisions.size === 1) {
    const [only] = [...nonSmsPrecisions];
    if (only === "precise") return "Exact spot";
    const baseLabel = formatLocationPrecisionLabel(only);
    return smsCount > 0 ? `${baseLabel} (SMS: exact spot)` : baseLabel;
  }

  if (smsCount > 0) {
    return "Mixed precision (exact spot & SMS active)";
  }
  if (nonSmsPrecisions.has("precise")) {
    return "Mixed precision (exact spot active)";
  }
  return "Mixed precision (Nearby & City)";
}

const OFFSET_LESS_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;

export function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  const normalized = OFFSET_LESS_ISO_RE.test(trimmed) ? `${trimmed}Z` : trimmed;
  const time = new Date(normalized).getTime();
  return Number.isFinite(time) ? time : null;
}
