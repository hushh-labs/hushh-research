import { ApiService } from "@/lib/services/api-service";
import {
  GoogleCalendarError, GoogleCalendarService,
  type CalendarAttendanceResult, type CalendarAttendanceReview, type CalendarHold, type CalendarInvitation,
} from "@/lib/services/google-calendar-service";
import { calendarError } from "@/lib/services/google-calendar-transport";
import { MAX_CALENDAR_DECLINE_REASON_LENGTH } from "@/lib/calendar/calendar-recipient-copy";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { intervalOf, type InvitationOpening } from "./calendar-invitation-model";

/**
 * Every answer to an invitation, whichever cloud holds the owner's Google login.
 *
 * A private agent answers on its own Calendar login: one etag-guarded write that carries the
 * owner's one-line reason, no email and no hold (those need the hub's Mail and Calendar, which a
 * private agent does not have, so the board does not offer them). A shared owner uses the hub's
 * reviewed flows: a review names exactly what will happen, a confirmation does it once.
 */

export type ReplyContext = {
  event: CalendarInvitation; custody: "private" | "shared"; zone: string; startAt: string; endAt: string;
  accountId: string; expectedAccountEmail?: string | null; getIdToken: () => Promise<string>; isEffectCurrent?: () => boolean;
};

export const MAX_REASON = MAX_CALENDAR_DECLINE_REASON_LENGTH;

const FINAL = ["accepted", "declined", "tentative"] as const;

function validated(result: CalendarAttendanceResult): CalendarAttendanceResult {
  if (!result || ![...FINAL, "failed", "unknown"].includes(result.calendar) || !["sent", "not_sent", "failed", "unknown"].includes(result.email)) {
    throw new GoogleCalendarError("Calendar did not confirm the outcome. Check the invitation before retrying.", "calendar_invalid_response", 502);
  }
  return result;
}

/** A private agent's answer: Calendar only. A clash is refused until the owner has said they accept it. */
export async function answerPrivately(ctx: ReplyContext, answer: { response: "accepted" | "declined" | "tentative"; reason?: string; acceptConflicts?: boolean }): Promise<CalendarAttendanceResult> {
  const reason = (answer.reason ?? "").trim();
  const response = await ApiService.ownerPodRequest("actions/calendar/invitation-response", {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: ctx.event.id, time_zone: ctx.zone, start_at: ctx.startAt, end_at: ctx.endAt, response_status: answer.response,
      ...(reason ? { reason } : {}), ...(answer.acceptConflicts ? { accept_conflicts: true } : {}),
      ...(ctx.expectedAccountEmail ? { expected_account_email: ctx.expectedAccountEmail } : {}),
    }),
  }, false, undefined, undefined, ctx.isEffectCurrent);
  if (!response.ok) throw await calendarError(response, "Calendar could not save your response.");
  return validated(await response.json() as CalendarAttendanceResult);
}

function base(ctx: ReplyContext, firebaseIdToken: string) {
  return {
    firebaseIdToken, eventId: ctx.event.id!, calendarId: ctx.event.calendar_id, accountId: ctx.accountId,
    expectedAccountEmail: ctx.expectedAccountEmail || undefined, timeZone: ctx.zone, isEffectCurrent: ctx.isEffectCurrent,
  };
}

/** An instant as the civil date and clock time it has in the owner's zone. */
function wall(instant: number, zone: string) {
  const read = new Intl.DateTimeFormat("en-CA", { timeZone: calendarTimeZone(zone), year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(instant));
  const part = (type: string) => read.find(item => item.type === type)?.value ?? "00";
  return { date: `${part("year")}-${part("month")}-${part("day")}`, time: `${part("hour")}:${part("minute")}` };
}

function eventTerms(ctx: ReplyContext) {
  const interval = intervalOf(ctx.event.start, ctx.event.end);
  const start = interval ? wall(interval.start, ctx.zone) : null, end = interval ? wall(interval.end, ctx.zone) : null;
  return {
    date: start?.date ?? "", startTime: start?.time ?? "00:00", endTime: end && start && end.date === start.date ? end.time : "24:00",
    durationMinutes: interval ? Math.max(1, Math.round((interval.end - interval.start) / 60_000)) : 30,
  };
}

/** Shared: what accepting would do, including any clash, as the hub sees it now. */
export async function reviewAccept(ctx: ReplyContext): Promise<CalendarAttendanceReview> {
  return GoogleCalendarService.reviewRsvp({ ...base(ctx, await ctx.getIdToken()), responseStatus: "accepted" });
}

/** Shared: the one-time confirmation of a review. */
export async function confirmReview(ctx: ReplyContext, review: CalendarAttendanceReview, kind: "rsvp" | "workspace"): Promise<CalendarAttendanceResult> {
  const params = { firebaseIdToken: await ctx.getIdToken(), accountId: ctx.accountId, reviewId: review.review_id, reviewToken: review.review_token, isEffectCurrent: ctx.isEffectCurrent };
  return kind === "rsvp" ? GoogleCalendarService.confirmRsvp(params) : GoogleCalendarService.confirmWorkspaceAttendance(params);
}

/** Shared: decline on Calendar only, with no email. */
export async function declineWithoutEmail(ctx: ReplyContext): Promise<CalendarAttendanceResult> {
  const review = await GoogleCalendarService.reviewRsvp({ ...base(ctx, await ctx.getIdToken()), responseStatus: "declined" });
  return confirmReview(ctx, review, "rsvp");
}

/** Shared: One turns the owner's one line into an email to the organizer. Nothing is sent yet. */
export async function draftDecline(ctx: ReplyContext, reason: string): Promise<CalendarAttendanceReview> {
  const terms = eventTerms(ctx), line = reason.trim();
  if (!line) throw new GoogleCalendarError("Add a one-line reason first.", "calendar_reason_required", 422);
  const review = await GoogleCalendarService.reviewWorkspaceAttendance({
    ...base(ctx, await ctx.getIdToken()), ...terms, responseStatus: "declined", offerTimes: false, exactTime: false,
    sendMessage: true, composeMessage: true, message: line, declineReason: line,
  });
  if (!review.recipient || !review.message) throw new GoogleCalendarError("The organizer email could not be prepared. Nothing was sent.", "calendar_mail_review_required", 409);
  return review;
}

/** Shared: send the reviewed email. An edited body is reviewed again so exactly that text is what goes out. */
export async function sendDecline(ctx: ReplyContext, draft: CalendarAttendanceReview, reason: string, body: string): Promise<CalendarAttendanceResult> {
  let review = draft;
  if (body.trim() !== (draft.message ?? "").trim()) {
    review = await GoogleCalendarService.reviewWorkspaceAttendance({
      ...base(ctx, await ctx.getIdToken()), ...eventTerms(ctx), responseStatus: "declined", offerTimes: false, exactTime: false,
      sendMessage: true, composeMessage: false, message: body.trim(), declineReason: reason.trim(),
    });
    if (review.recipient?.toLowerCase() !== draft.recipient?.toLowerCase()) throw new GoogleCalendarError("The organizer changed while the email was edited. Nothing was sent.", "calendar_event_changed", 409);
  }
  return confirmReview(ctx, review, "workspace");
}

/** Shared: offer one exact time, holding it privately on the owner's calendar while the organizer decides. */
export async function sendOffer(ctx: ReplyContext, opening: InvitationOpening, note: string): Promise<CalendarAttendanceResult> {
  const slot = intervalOf({ dateTime: opening.start_at }, { dateTime: opening.end_at });
  if (!slot) throw new GoogleCalendarError("Choose a valid time.", "calendar_invalid_time", 422);
  const start = wall(slot.start, ctx.zone), end = wall(slot.end, ctx.zone);
  if (end.date !== start.date) throw new GoogleCalendarError("Offer a time that starts and ends on the same day.", "calendar_invalid_time", 422);
  const review = await GoogleCalendarService.reviewWorkspaceAttendance({
    ...base(ctx, await ctx.getIdToken()), responseStatus: "declined", offerTimes: true, exactTime: true, hold: true, sendMessage: true, composeMessage: false,
    message: note.trim(), declineReason: note.trim(), date: start.date, startTime: start.time, endTime: end.time,
    durationMinutes: Math.max(1, Math.round((slot.end - slot.start) / 60_000)),
  });
  if (!review.recipient) throw new GoogleCalendarError("The organizer email could not be prepared. Nothing was sent.", "calendar_mail_review_required", 409);
  if (review.conflicts?.length || review.unchecked_calendars?.length) throw new GoogleCalendarError("That time is no longer free on every calendar. Choose another time. Nothing was sent.", "calendar_hold_conflict", 409);
  return confirmReview(ctx, review, "workspace");
}

/** Shared: take the offer back and release the hold. The invitation itself still needs a reply. */
export async function withdrawOffer(ctx: ReplyContext, holdId: string): Promise<CalendarHold> {
  return GoogleCalendarService.releaseHold({ firebaseIdToken: await ctx.getIdToken(), holdId, accountId: ctx.accountId });
}

/** What happened, in words the owner would use, never more than Calendar confirmed. */
export function outcomeNotice(result: CalendarAttendanceResult, organizerFirst: string): { ok: boolean; text: string } {
  const calendar = result.calendar, email = result.email;
  if (calendar === "unknown") return { ok: false, text: "Calendar didn’t confirm your response. Check the invitation before trying again." };
  if (calendar === "failed") return { ok: false, text: result.calendar_error || "Your response was not saved." };
  if (email === "failed" || email === "unknown") return { ok: false, text: `${calendar === "declined" ? "Declined" : "Answered"}, but the email to ${organizerFirst} ${email === "failed" ? "wasn’t sent" : "couldn’t be confirmed"}. Check Sent Mail before trying again.` };
  if (calendar === "declined") return { ok: true, text: email === "sent" ? `Invitation declined. Reply sent to ${organizerFirst}.` : "Invitation declined." };
  if (calendar === "tentative") return { ok: true, text: "Marked as maybe." };
  return { ok: true, text: "Invitation accepted." };
}
