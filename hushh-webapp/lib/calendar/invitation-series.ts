import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { readReview, submitInvitations, type Decision, type Result, type Review, type ReviewSession } from "./invitation-review";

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
  return Boolean(review && event.series_available && event.can_respond && event.response_status === "needsAction" &&
    review.rows.some(row => row.ref === event.review_ref && row.revision === event.review_revision));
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

export async function answerSeries(session: ReviewSession, event: CalendarInvitation, response: Decision, note: string): Promise<Result> {
  const [result] = await submitInvitations(session, [{ event, choice: { response, scope: "series", note: note.trim().replace(/\s+/g, " ") }, attempt: 0 }]);
  return result!;
}

/** What happened, never more than Calendar confirmed. */
export function seriesNotice(status: Result["status"]): { ok: boolean; text: string } {
  switch (status) {
    case "accepted": return { ok: true, text: "Whole series accepted." };
    case "declined": return { ok: true, text: "Whole series declined." };
    case "tentative": return { ok: true, text: "Whole series marked as maybe." };
    case "changed": return { ok: false, text: "This series changed, so nothing was sent. Check it and reply again." };
    case "failed": return { ok: false, text: "Your reply wasn’t saved. Try again." };
    default: return { ok: false, text: "Calendar didn’t confirm your reply. Check the invitation before trying again." };
  }
}

export function seriesFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : "";
  if (reason === "Limited") return "Too many replies at once. Wait a minute and try again.";
  if (reason === "Review changed" || reason === "Review closed") return seriesNotice("changed").text;
  return seriesNotice("unknown").text;
}
