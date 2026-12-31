import { formatLocalDateTime, localDateTimeFormatter } from "@/lib/utils/local-date-time";

/**
 * Local-midnight day offset of `date` from `now`: 0 = today, 1 = yesterday,
 * 2+ = older, negative = future. Shared by every Today/Yesterday
 * classification in the feed so the calendar-day arithmetic exists in
 * exactly one place.
 */
export function daysSinceToday(date: Date, now: Date = new Date()): number {
  const startOfDay = (input: Date) =>
    new Date(input.getFullYear(), input.getMonth(), input.getDate()).getTime();
  return Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000);
}

/**
 * Renders a feed row's local time only. The section header already owns the
 * calendar day, so repeating "Today" or "Yesterday" on every row adds noise.
 * A 12-hour clock with no leading zero; FeedRowTimestamp holds the column width.
 */
export function formatFeedTimestamp(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const label =
    formatLocalDateTime(date, {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }) || "";
  return label.replace(/\b(am|pm)\b/iu, (meridiem) =>
    meridiem.toUpperCase(),
  );
}

/** A source date only; unknown times must never imply January 1970. */
export function feedDayLabel(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Pending";
  const days = daysSinceToday(date);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  // The weekday places a recent day; the year only matters once it is not this one.
  return localDateTimeFormatter(date.getFullYear() === new Date().getFullYear()
    ? { weekday: "long", month: "long", day: "numeric" }
    : { month: "long", day: "numeric", year: "numeric" }).format(date);
}
