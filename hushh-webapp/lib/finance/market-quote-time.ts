import { formatLocalDateTime } from "@/lib/utils/local-date-time";

export function isSameLocalCalendarDay(
  value: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!value) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  return (
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate()
  );
}

export function formatShortWrittenDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return formatLocalDateTime(value, { month: "short", day: "numeric" });
}

export function formatMarketQuoteTime(
  value: string | null | undefined,
  options?: { alwaysIncludeDate?: boolean; now?: Date },
): string {
  if (!value) return "Time unavailable";
  const includeDate =
    Boolean(options?.alwaysIncludeDate) || !isSameLocalCalendarDay(value, options?.now);
  return (
    formatLocalDateTime(
      value,
      includeDate
        ? { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }
        : { hour: "numeric", minute: "2-digit" },
    ) ?? "Time unavailable"
  );
}

export function formatOverviewAsOf(value: string | null | undefined): string {
  return formatLocalDateTime(value) ?? "Timestamp unavailable";
}
