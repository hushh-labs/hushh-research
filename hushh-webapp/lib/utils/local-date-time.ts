/**
 * User-facing instant formatting.
 *
 * This formatter intentionally delegates locale and time-zone resolution to the
 * browser. Do not add `timeZone` or `timeZoneName` here: product UI presents
 * each instant in the device's local settings without a zone label. Calendar
 * dates (`YYYY-MM-DD`) are not instants and must keep their own formatter.
 */
export type LocalDateTimeInput = Date | string | number | null | undefined;

export type LocalDateTimeOptions = Omit<
  Intl.DateTimeFormatOptions,
  "timeZone" | "timeZoneName"
>;

function toValidDate(value: LocalDateTimeInput): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

let formatters = new Map<string, Intl.DateTimeFormat>();
let dayWords = new Map<string, Intl.RelativeTimeFormat>();
let formattersFrom = 0;

function dropOldFormatters() {
  const now = Date.now();
  if (Math.abs(now - formattersFrom) <= 60_000) return;
  formatters = new Map();
  dayWords = new Map();
  formattersFrom = now;
}

/**
 * One formatter per format. Building one is the slow part, and a list builds
 * hundreds. Kept for a minute, so a new time zone shows without a restart.
 */
export function localDateTimeFormatter(options: Intl.DateTimeFormatOptions, locale?: string): Intl.DateTimeFormat {
  dropOldFormatters();
  const key = `${locale ?? ""}${JSON.stringify(options)}`;
  const known = formatters.get(key);
  if (known) return known;
  const made = new Intl.DateTimeFormat(locale, options);
  formatters.set(key, made);
  return made;
}

/** "Today" and "yesterday", kept the same way. */
export function localDayWordFormatter(locale?: string): Intl.RelativeTimeFormat {
  dropOldFormatters();
  const key = locale ?? "";
  const known = dayWords.get(key);
  if (known) return known;
  const made = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  dayWords.set(key, made);
  return made;
}

export function formatLocalDateTime(
  value: LocalDateTimeInput,
  options: LocalDateTimeOptions = {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  },
): string | null {
  const date = toValidDate(value);
  if (!date) return null;
  return localDateTimeFormatter(options).format(date);
}
