import { bookingInstant } from "@/lib/calendar/calendar-booking-time";
import type { BriefReminder } from "@/lib/mail/mail-brief-client";

/**
 * The time of day an email states for a date, read from the words quoted beside that date. Pure, and no AI is
 * asked. Anything that can be read two ways gives null, so the caller keeps its usual time.
 */

export type StatedTime = { start: Date; end: Date };

const HALF_HOUR = 30 * 60_000;
const NOON = 12 * 60;
/** Stands in for the date once it is found, so its own numbers are never read as a time. */
const DAY = "\u00a6";

/** An hour, its minutes, am or pm, or noon, then a time zone when one follows. */
const CLOCK = /(?:(\d{1,2})(?::([0-5]\d)(?::[0-5]\d)?)?(?:\s*([aApP])\.?[mM]\b\.?)?|\b([nN]oon)\b)(?:\s*\(?((?:UTC|GMT)\s*[+-]\s*\d|(?!AT\b)[A-Z]{1,4}T\b|UTC\b|Z\b|[A-Z][A-Za-z]+\/[A-Z][A-Za-z_]+(?:\/[A-Z][A-Za-z_]+)?|[A-Z][a-z]+(?:\s[A-Z][a-z]+){0,2}\s[Tt]ime\b|(?:Eastern|Central|Mountain|Pacific)(?=\s*(?:[),.;]|$))))?/g;

/** Zones as emails write them. One that is not here is not guessed. IST is India's, as Google writes it. */
const ZONES: Record<string, string> = {
  ET: "America/New_York", EST: "America/New_York", EDT: "America/New_York", eastern: "America/New_York",
  CT: "America/Chicago", CST: "America/Chicago", CDT: "America/Chicago", central: "America/Chicago",
  MT: "America/Denver", MDT: "America/Denver", MST: "America/Phoenix", mountain: "America/Denver",
  PT: "America/Los_Angeles", PST: "America/Los_Angeles", PDT: "America/Los_Angeles", pacific: "America/Los_Angeles",
  UTC: "UTC", GMT: "UTC", Z: "UTC", BST: "Europe/London", CET: "Europe/Paris", CEST: "Europe/Paris", IST: "Asia/Kolkata",
};

const WEEKDAY = "(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?";
const NEAR_DAY = `(?:${WEEKDAY}|today|tomorrow|tonight)`;
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
/** The weekday of the same date: "Tuesday, 3 March" or "3 March (Tuesday)". */
const DAY_BEFORE = new RegExp(`\\b${NEAR_DAY}\\.?[\\s,(]*(?:the\\s+)?${DAY}`, "gi");
const DAY_AFTER = new RegExp(`${DAY}[\\s,]*\\(?${NEAR_DAY}\\)?(?=\\s*(?:[,.;)]|at\\b|from\\b|$))`, "gi");
const OTHER_DAY = new RegExp(`\\b${NEAR_DAY}\\b|\\b${MONTH}\\s+\\d|\\d(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}(?![a-z])|\\d[/-]\\d{1,2}[/-]\\d|\\b\\d{1,2}/\\d{1,2}\\b`, "i");

/** What comes just before a time that is not when it happens, and before one that is when it ends. */
const NOT_THEN = /(?:\b(?:not|cannot|never|instead of|rather than|originally|previously|was)\b|n['’]t\b)(?:\s+[\w¦]+){0,5}\s*$|\b(?:moved|changed|rescheduled|shifted|pushed|postponed|brought forward)\b[^.;]*\bfrom\s*$/i;
const ENDS_THEN = /\b(?:by|before|until|till|than|due|deadline|closes?|ends?|expires?)\b[\s,:]*(?:on\s+)?(?:¦(?:st|nd|rd|th)?[\s,]*(?:\d{4}[\s,]*)?)?(?:at\s+)?$/i;

const plain = (value: string) => value.replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s+/g, " ").trim();

type Clock = { from: number; to: number; hour: number; minute: number | null; half: string | null; zone: string | null };

/** Minutes from midnight, or null when morning and evening are both possible. */
function certain({ hour, minute, half }: Clock, text: string, from: number): number | null {
  if (half) return hour >= 1 && hour <= 12 ? (hour % 12) * 60 + (minute ?? 0) + (half === "p" ? NOON : 0) : null;
  return minute !== null && hour < 24 && (hour > 12 || text[from] === "0") ? hour * 60 + minute : null;
}

function clocks(text: string): Clock[] {
  return [...text.matchAll(CLOCK)].flatMap((match) => {
    const from = match.index, to = from + match[0].length;
    // Part of a longer number, a price or a decimal.
    if (match[1] && (/[\d:.$€£]/.test(text[from - 1] ?? "") || /[\d:]/.test(text[to] ?? ""))) return [];
    return [{
      from, to, zone: match[5] ?? null,
      hour: match[4] ? 12 : Number(match[1]), minute: match[2] ? Number(match[2]) : null, half: match[4] ? "p" : match[3]?.toLowerCase() ?? null,
    }];
  }).filter((clock, index, all) => {
    // "12 noon" is one time.
    const next = all[index + 1];
    return !(next && clock.hour === 12 && !clock.half && clock.minute === null && next.half && /^\s*noon/i.test(text.slice(clock.to, next.to)));
  });
}

/** Minutes the first time of a range starts at, when only its end says which half of the day it is. */
function rangeStart(first: Clock, end: number, second: Clock, text: string): number | null {
  const own = certain(first, text, first.from);
  if (own !== null || first.half) return own;
  const minutes = first.hour * 60 + (first.minute ?? 0);
  if (!second.half) return first.hour < 24 ? minutes : null;
  if (first.hour < 1 || first.hour > 12) return null;
  const morning = (first.hour % 12) * 60 + (first.minute ?? 0), evening = morning + NOON;
  return evening < end ? evening : morning < end ? morning : evening;
}

function zoneOf(name: string | null, own: string): string | null {
  if (!name) return own;
  if (name.includes("/")) return name;
  return ZONES[name] ?? ZONES[name.toLowerCase().replace(/\s+(?:standard|daylight)\b|\s+time$/g, "")] ?? null;
}

/** The one time these words give for this date, or null. `timeZone` is the owner's, for a time with no zone. */
export function statedTime(
  reminder: Pick<BriefReminder, "eventDate" | "dateText" | "kind" | "evidence">,
  timeZone: string,
): StatedTime | null {
  const date = plain(reminder.dateText);
  const quote = reminder.evidence.map((item) => plain(item.quote)).find((words) => words.toLowerCase().includes(date.toLowerCase()));
  if (!date || !quote) return null;
  const text = quote.replace(new RegExp(date.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), DAY)
    .replace(DAY_BEFORE, DAY).replace(DAY_AFTER, DAY);
  // Another day in the same words: the time may be that day's.
  if (OTHER_DAY.test(text) || /\bmidnight\b/i.test(text)) return null;

  const found = clocks(text);
  const times: (StatedTime & { ranged: boolean })[] = [];
  for (let index = 0; index < found.length; index += 1) {
    const first = found[index]!, second = found[index + 1];
    const before = text.slice(0, first.from);
    const joined = second ? text.slice(first.to, second.from).replace(/^\)/, "").trim().toLowerCase() : "";
    const end = second && (["-", "to", "until", "till"].includes(joined) || (joined === "and" && /\bbetween\s*$/i.test(before)))
      ? certain(second, text, second.from) ?? (certain(first, text, first.from) !== null && !first.half && second.minute !== null && second.hour < 24 ? second.hour * 60 + second.minute : null)
      : null;
    const start = end !== null ? rangeStart(first, end, second!, text) : certain(first, text, first.from);
    if (start === null) {
      // A number on its own is not a time. "3:00" is, but not a certain one.
      if (first.minute === null && !first.half && end === null) continue;
      return null;
    }
    // "March 3-5pm" may be two days or two hours.
    if (NOT_THEN.test(before) || (end === null && /\S-$/.test(before))) return null;
    const zone = zoneOf(first.zone ?? (end !== null ? second!.zone : null), timeZone);
    if (!zone || (end !== null && first.zone && second!.zone && zoneOf(second!.zone, timeZone) !== zone)) return null;
    let at: Date;
    try {
      at = new Date(bookingInstant(reminder.eventDate, `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`, zone));
    } catch {
      return null; // Skipped or repeated by daylight saving.
    }
    const length = end === null ? 0 : (end - start + 1440) % 1440;
    if (length > 0) times.push({ start: at, end: new Date(at.getTime() + length * 60_000), ranged: true });
    // Something due by five is done before five, so it ends then.
    else if (reminder.kind === "deadline" || reminder.kind === "expiry" || ENDS_THEN.test(before)) times.push({ start: new Date(at.getTime() - HALF_HOUR), end: at, ranged: false });
    else times.push({ start: at, end: new Date(at.getTime() + HALF_HOUR), ranged: false });
    if (end !== null) index += 1;
  }
  // The same moment said twice, or in two zones, is one time, and a stated end wins. Two moments are a question for the owner.
  const time = times.find((item) => item.ranged) ?? times[0];
  return time && times.every((other) => other.start.getTime() === time.start.getTime()) ? { start: time.start, end: time.end } : null;
}
