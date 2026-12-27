/**
 * Centered time separators for the One transcript.
 *
 * A separator sits above the first item of each time group instead of a stamp
 * under every bubble. Only real times are used: a live message's send moment,
 * a restored row's `created_at`, or when an onboarding turn was first shown.
 * An item without a time never opens a group and never invents one; the
 * exception is the very first item, which may show the label it already had.
 */

/**
 * Reads a chat time from the backend. ADK session and event times are epoch
 * seconds (floats, or numeric strings); ISO strings and epoch milliseconds are
 * accepted too. `Date.parse` on an epoch-seconds value is NaN, which once
 * dated every history row as unknown ("Older", no time).
 */
/** Maximum millisecond epoch accepted by ECMAScript Date (`8.64e15`). */
export const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;

function normalizeNumericEpochMs(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  let ms: number;
  if (raw < 1e12) {
    ms = raw * 1_000;
  } else if (raw >= 1e14 && raw < 1e17) {
    ms = Math.trunc(raw / 1_000);
  } else if (raw >= 1e17) {
    ms = Math.trunc(raw / 1_000_000);
  } else {
    ms = Math.trunc(raw);
  }
  return ms > 0 && ms <= MAX_VALID_EPOCH_MS ? ms : null;
}

export function parseChatTimestamp(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const numeric = typeof value === "number" ? value
    : typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : null;
  if (numeric !== null) {
    const ms = normalizeNumericEpochMs(numeric);
    if (ms === null) return null;
    const date = new Date(ms);
    const time = date.getTime();
    return Number.isNaN(time) || time <= 0 || time > MAX_VALID_EPOCH_MS ? null : date;
  }
  const date = new Date(String(value));
  const time = date.getTime();
  return Number.isNaN(time) || time <= 0 || time > MAX_VALID_EPOCH_MS ? null : date;
}

/** Safe ISO serializer that returns undefined instead of throwing RangeError on out-of-bounds ms. */
export function safeIsoTimestamp(ms: number | null | undefined): string | undefined {
  if (!isTime(ms)) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** A new group starts after this much quiet between two timed items. */
export const CHAT_TIME_GROUP_GAP_MS = 30 * 60 * 1000;

export type ChatTimelineItem = {
  id: string;
  /** Epoch ms, when known. */
  atMs?: number | null;
  /** The label the item was already stamped with, used only without a time. */
  label?: string | null;
};

export type ChatTimeSeparator = {
  /** Visible text, e.g. "Today, 9:23 PM" or "25 Sept, 19:50". */
  text: string;
  /** Full, unambiguous reading for assistive tech and the tooltip. */
  accessibleLabel: string;
  /** ISO string for `<time dateTime>`, when the time is known. */
  dateTime?: string;
};

function isTime(value: number | null | undefined): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_VALID_EPOCH_MS
  );
}

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function calendarDayDelta(ms: number, nowMs: number): number {
  // Round, not floor: a DST shift makes a calendar day 23 or 25 hours long.
  return Math.round((startOfDay(nowMs) - startOfDay(ms)) / 86_400_000);
}

function capitalize(text: string): string {
  return text ? `${text.slice(0, 1).toLocaleUpperCase()}${text.slice(1)}` : text;
}

/** Locale- and timezone-aware separator text for a known time. */
export function formatChatTimeSeparator(
  ms: number,
  nowMs: number = Date.now(),
  locale?: string,
): ChatTimeSeparator {
  return createChatTimeSeparatorFormatter(nowMs, locale)(ms);
}

// Intl construction is expensive on mobile. Reuse within a synchronous batch,
// keeping later calls responsive to changes in the system locale or timezone.
function createChatTimeSeparatorFormatter(nowMs: number, locale?: string) {
  let clock: Intl.DateTimeFormat | undefined;
  let relative: Intl.RelativeTimeFormat | undefined;
  let shortDate: Intl.DateTimeFormat | undefined;
  let yearDate: Intl.DateTimeFormat | undefined;
  let fullDate: Intl.DateTimeFormat | undefined;

  return (ms: number): ChatTimeSeparator => {
    const date = new Date(ms);
    const time = (clock ??= new Intl.DateTimeFormat(locale, {
      hour: "numeric",
      minute: "2-digit",
      ...(locale ? {} : { hour12: true }),
    })).format(date);
    const delta = calendarDayDelta(ms, nowMs);
    let day: string;
    if (delta === 0 || delta === 1) {
      day = capitalize(
        (relative ??= new Intl.RelativeTimeFormat(locale, { numeric: "auto" })).format(-delta, "day"),
      );
    } else {
      const sameYear = date.getFullYear() === new Date(nowMs).getFullYear();
      const format = sameYear
        ? (shortDate ??= new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }))
        : (yearDate ??= new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }));
      day = format.format(date);
    }
    const full = (fullDate ??= new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "short" })).format(date);
    return {
      text: `${day}, ${time}`,
      accessibleLabel: `Messages from ${full}`,
      dateTime: date.toISOString(),
    };
  };
}

/**
 * Which items open a time group, keyed by item id.
 *
 * Rules: the first timed item opens a group; a later timed item opens one when
 * it falls on another calendar day than the previous timed item, or at least
 * `CHAT_TIME_GROUP_GAP_MS` after it. Untimed items join the current group.
 */
export function computeChatTimeSeparators(
  items: readonly ChatTimelineItem[],
  nowMs: number = Date.now(),
  locale?: string,
): Map<string, ChatTimeSeparator> {
  const separators = new Map<string, ChatTimeSeparator>();
  const seenIds = new Set<string>();
  const format = createChatTimeSeparatorFormatter(nowMs, locale);
  let previousMs: number | null = null;
  let emittedIndex = 0;
  for (const item of items) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    const currentIndex = emittedIndex;
    emittedIndex += 1;
    if (!isTime(item.atMs)) {
      const label = item.label?.trim();
      if (currentIndex === 0 && label) {
        separators.set(item.id, { text: label, accessibleLabel: `Messages from ${label}` });
      }
      continue;
    }
    const opensGroup =
      previousMs === null ||
      startOfDay(item.atMs) !== startOfDay(previousMs) ||
      item.atMs - previousMs >= CHAT_TIME_GROUP_GAP_MS;
    if (opensGroup) {
      separators.set(item.id, format(item.atMs));
    }
    previousMs = item.atMs;
  }
  return separators;
}
