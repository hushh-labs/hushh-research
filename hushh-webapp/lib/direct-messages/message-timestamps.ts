const NAIVE_ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const FUTURE_CLOCK_SKEW_CLAMP_MS = 5 * 60_000;

/** Parses an ISO message timestamp, treating timezone-less ISO strings as UTC so
 * naive server timestamps never jump into the future or flip across local zones. */
export function parseMessageTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = NAIVE_ISO_DATETIME_RE.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function clampFutureClockSkew(date: Date, now: Date): Date {
  const aheadMs = date.getTime() - now.getTime();
  if (aheadMs > 0 && aheadMs <= FUTURE_CLOCK_SKEW_CLAMP_MS) {
    return now;
  }
  return date;
}

/** Per-message metadata always uses a clock time. Repeating a calendar date
 * below every historical bubble makes a thread much harder to scan. */
export function formatMessageTime(value: string | null | undefined): string {
  const parsed = parseMessageTimestamp(value);
  if (!parsed) return "";
  const date = clampFutureClockSkew(parsed, new Date());
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true });
}

export function formatMessageFeedMarker(value: string | null | undefined): string {
  const parsed = parseMessageTimestamp(value);
  if (!parsed) return "";
  const now = new Date();
  const date = clampFutureClockSkew(parsed, now);
  if (date.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

export function formatConversationTime(value: string | null | undefined): string {
  const parsed = parseMessageTimestamp(value);
  if (!parsed) return "";
  const now = new Date();
  const date = clampFutureClockSkew(parsed, now);
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}
