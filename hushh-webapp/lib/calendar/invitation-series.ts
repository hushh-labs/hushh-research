import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { canReviewInvitation, readReview, submitInvitations, type Decision, type Result, type Review, type ReviewSession, type Scope } from "./invitation-review";

/**
 * Whole-series replies from the Invitations tab. The list already shows a pending series as one
 * row; the server signs that row, and this sends it back through the same reviewed door a chat
 * card uses. An agent that signs nothing keeps answering one date at a time.
 */

const TAB_CHAT = "calendar-invitations";
/** The server refuses a review after 30 minutes; ask for a fresh list a little before that. */
const FRESH_FOR_MS = 25 * 60_000;

export const seriesReview = (value: unknown): Review | undefined => readReview(value, TAB_CHAT);

export function canAnswerSeries(event: CalendarInvitation, review: Review | undefined): boolean {
  return Boolean(event.series_available && review?.rows.some(row => canReviewInvitation(event, row)));
}

/**
 * How one tap can answer more than one date of this invitation, or null when it can't.
 *
 * "review" is the signed row of the list. It can't accept while a calendar is unread, and only the first
 * date of a Maybe series is signed. "meeting" is the door the Schedule uses, which answers from any date.
 * An agent that can't answer "This and following" does not have that door yet.
 */
export function seriesDoor(event: CalendarInvitation, answer: Decision, list: { events: readonly CalendarInvitation[]; complete: boolean; review: Review | undefined }): "review" | "meeting" | null {
  if (canAnswerSeries(event, list.review)) {
    if (answer !== "accepted" || list.complete) return "review";
    return event.following_available ? "meeting" : null;
  }
  const signed = event.response_status === "tentative" && event.can_respond && event.recurring_event_id && list.events.some(other =>
    other.calendar_id === event.calendar_id && other.recurring_event_id === event.recurring_event_id
    && other.response_status === "tentative" && other.following_available && canAnswerSeries(other, list.review));
  return signed ? "meeting" : null;
}

export function reviewExpired(review: Review, now: number): boolean {
  return now - Number(review.card.split(".")[0]) * 1000 > FRESH_FOR_MS;
}

const RULE_TEXT = /\b(RRULE|EXRULE|RDATE|EXDATE)\b|FREQ=/i;
const RULE_WORDS: Record<string, string> = { DAILY: "Daily", WEEKLY: "Weekly", MONTHLY: "Monthly", YEARLY: "Yearly" };

/**
 * How often a series repeats, in plain words. An agent that has not been updated can still send the
 * calendar's own rule ("RRULE:FREQ=DAILY;..."); that is code and is never shown.
 */
export function repeatLabel(summary: string | null | undefined): string {
  const text = summary?.trim() ?? "";
  if (!RULE_TEXT.test(text)) return text;
  const every = /\bINTERVAL=(\d+)/i.exec(text)?.[1] ?? "1";
  const words = RULE_WORDS[/\bFREQ=([A-Z]+)/i.exec(text)?.[1]?.toUpperCase() ?? ""];
  return words && every === "1" && !/\bBYDAY=/i.test(text) ? words : "Recurring";
}

/** "Weekdays · 12 upcoming", from the series as the server read it. */
export function seriesSummary(event: CalendarInvitation): string {
  const count = event.instance_count ?? 0, repeats = repeatLabel(event.recurrence_summary);
  return [repeats !== "Once" ? repeats : "", count > 1 ? `${count} upcoming` : ""].filter(Boolean).join(" · ");
}

/** The next date alone ("Mon, Oct 14"), from the server's own "Mon, Oct 14 · 9:00 AM - 9:30 AM CDT". */
export function nextDate(event: CalendarInvitation): string {
  return event.next_time?.split(" · ")[0] || "this date";
}

/** The three choices for a repeating meeting, in Google's order. */
export const SCOPES: readonly { value: Scope; label: string }[] = [
  { value: "instance", label: "This event" },
  { value: "following", label: "This and following" },
  { value: "series", label: "All events" },
];

const ANSWERED: Record<Decision, string> = { accepted: "Yes", declined: "No", tentative: "Maybe" };
const plural = (count: number) => `${count} date${count === 1 ? "" : "s"}`;

/** What a reply to more than one date did, in one line, or null when the server did not say. */
export function seriesOutcome(answer: Decision, value: unknown, zone: string): { ok: boolean; text: string } | null {
  const said = value as { scope?: string; settled?: boolean; saved?: number; failed?: number | null; through?: string } | null | undefined;
  const label = ANSWERED[answer];
  if (said?.scope === "series") return said.settled
    ? { ok: true, text: `${label} saved for all events.` }
    : { ok: false, text: `${label} saved. Some dates may differ, so check your calendar.` };
  if (said?.scope !== "following" || !Number.isInteger(said.saved)) return null;
  if (said.failed === null) return { ok: false, text: `${label} saved for this date only. Later dates couldn't be checked.` };
  if (said.failed) return { ok: false, text: `${label} saved for ${plural(said.saved!)}. ${plural(said.failed)} couldn't be saved.` };
  const day = /^\d{4}-\d{2}-\d{2}$/.test(said.through ?? "") ? `${said.through}T12:00:00Z` : said.through ?? "";
  const last = Number.isFinite(Date.parse(day)) ? new Intl.DateTimeFormat("en-US", {
    timeZone: day === said.through ? zone : "UTC", month: "short", day: "numeric", year: "numeric",
  }).format(new Date(day)) : "";
  return { ok: true, text: `${label} saved for ${plural(said.saved!)}${last ? `, up to ${last}` : ""}.` };
}

export async function answerSeries(session: ReviewSession, event: CalendarInvitation, response: Decision, note: string, scope: Exclude<Scope, "instance"> = "series"): Promise<Result> {
  const [result] = await submitInvitations(session, [{ event, choice: { response, scope, note: note.trim().replace(/\s+/g, " ") }, attempt: 0 }]);
  return result!;
}

/** Why All events was refused before anything was saved, and what to choose instead. */
export function seriesRefusal(dates: unknown): string | null {
  const refused = (dates as { refused?: string } | null | undefined)?.refused;
  return refused === "answered" ? "You already answered some dates, so nothing was saved. Choose This and following."
    : refused === "unchecked" ? "Some dates couldn’t be checked, so nothing was saved. Choose This event." : null;
}

/** What happened, never more than Calendar confirmed. */
export function seriesNotice(status: Result["status"], dates?: unknown, zone = "UTC"): { ok: boolean; text: string } {
  switch (status) {
    case "accepted": case "declined": case "tentative":
      return seriesOutcome(status, dates, zone) ?? { ok: true, text: `${ANSWERED[status]} saved.` };
    case "changed": return { ok: false, text: "This series changed, so nothing was sent. Check it and reply again." };
    case "failed": return { ok: false, text: seriesRefusal(dates) ?? "Your reply wasn’t saved. Try again." };
    default: return { ok: false, text: "Calendar didn’t confirm your reply. Check the invitation before trying again." };
  }
}

export function seriesFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : "";
  if (reason === "Limited") return "Too many replies at once. Wait a minute and try again.";
  if (reason === "Review changed" || reason === "Review closed") return seriesNotice("changed").text;
  return seriesNotice("unknown").text;
}
