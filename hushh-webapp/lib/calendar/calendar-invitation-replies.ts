import { canReplyToInvitation } from "./calendar-event-status";
import { privateGoogleAccounts } from "@/lib/services/private-google-connections";
import { ApiService } from "@/lib/services/api-service";
import { EmailDeliveryError, EmailDeliveryService, type EmailDraft } from "@/lib/services/email-delivery-service";
import {
  GoogleCalendarError, GoogleCalendarService, privateScheduleRead,
  type CalendarAttendanceResult, type CalendarAttendanceReview, type CalendarHold, type CalendarInvitation,
} from "@/lib/services/google-calendar-service";
import { calendarError } from "@/lib/services/google-calendar-transport";
import { MAX_CALENDAR_DECLINE_REASON_LENGTH } from "@/lib/calendar/calendar-recipient-copy";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { intervalOf, type InvitationOpening } from "./calendar-invitation-model";
import { dayBounds } from "./calendar-schedule-model";

/**
 * Every answer to an invitation, whichever cloud holds the owner's Google login.
 *
 * The same four steps serve both. One writes the email from the owner's one line (nothing is
 * sent), the owner edits it, the exact email is prepared (which proves Mail can send before
 * anything changes), then Calendar is answered and the email sent.
 *
 * A shared owner uses the hub's reviewed flows: a review names exactly what will happen and a
 * confirmation does it once. A private agent does the same on its own login: one etag-guarded
 * Calendar write, a hold that is itself a marked Calendar event, and its own reviewed Gmail send.
 * Nothing in these flows asks for Mail access: a Mail that cannot send is reported, never
 * requested.
 */

import { invitationAccountField, rememberedInvitation } from "./calendar-invitation-reads";

export type ReplyContext = {
  event: CalendarInvitation; custody: "private" | "shared"; zone: string; startAt: string; endAt: string;
  accountId: string; expectedAccountEmail?: string | null; getIdToken: () => Promise<string>; isEffectCurrent?: () => boolean;
  /** The owner's profile name, which signs the emails drafted for them. */
  ownerName?: string | null;
};

export const MAX_REASON = MAX_CALENDAR_DECLINE_REASON_LENGTH;

const ANSWERS = ["accepted", "declined", "tentative"] as const;
const PROPOSED = "\n\nProposed time:";
/** A closing the writer added on its own, with an optional name line, at the end of a passage. */
const CLOSING = /\n+(?:best regards|kind regards|warm regards|best|regards|thank you|thanks|many thanks|sincerely)[ \t]*[,.!]?(?:\n[^\n]{0,80})?\s*$/i;
const SIGNED = /\nBest regards,\n([^\n]{1,80})\s*$/;

export function ownerFirstName(name?: string | null): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  if (!first || first.includes("@")) return "";
  return first === first.toUpperCase() ? first.charAt(0) + first.slice(1).toLowerCase() : first;
}

/** The drafted email closed with "Best regards" and the owner's first name, exactly once. */
export function signedBody(body: string, ownerName?: string | null): string {
  const text = body.trim(), first = ownerFirstName(ownerName);
  if (!first) return text;
  const at = text.indexOf(PROPOSED);
  const prose = (at < 0 ? text : text.slice(0, at)).replace(CLOSING, "").trimEnd();
  const facts = at < 0 ? "" : text.slice(at).replace(CLOSING, "").trimEnd();
  return `${prose}${facts}\n\nBest regards,\n${first}`;
}

function validated(result: CalendarAttendanceResult): CalendarAttendanceResult {
  if (!result || ![...ANSWERS, "failed", "unknown"].includes(result.calendar) || !["sent", "not_sent", "failed", "unknown"].includes(result.email)
    || (result.hold !== undefined && result.hold !== null && typeof result.hold.state !== "string")) {
    throw new GoogleCalendarError("Calendar did not confirm the outcome. Check the invitation before retrying.", "calendar_invalid_response", 502);
  }
  return result;
}

function requireReply(ctx: ReplyContext, response: (typeof ANSWERS)[number]) {
  if (!canReplyToInvitation(ctx.event.response_status, response)) {
    throw new GoogleCalendarError("You already answered this invitation.", "calendar_invitation_already_responded", 409);
  }
}

/** A private agent's Calendar answer. A clash is refused until the owner has said they accept it. */
export async function answerPrivately(ctx: ReplyContext, answer: { response: "accepted" | "declined" | "tentative"; reason?: string; acceptConflicts?: boolean }): Promise<CalendarAttendanceResult> {
  requireReply(ctx, answer.response);
  const reason = (answer.reason ?? "").trim();
  const body = JSON.stringify({
    id: ctx.event.id, ...invitationAccountField(ctx.accountId), time_zone: ctx.zone, start_at: ctx.startAt, end_at: ctx.endAt, response_status: answer.response,
    ...(ctx.event.response_status === "tentative" ? { allow_change: true } : {}),
    ...(reason ? { reason } : {}), ...(answer.acceptConflicts ? { accept_conflicts: true } : {}),
    ...(ctx.expectedAccountEmail ? { expected_account_email: ctx.expectedAccountEmail } : {}),
  });
  return rememberedInvitation({ event: ctx.event, timeZone: ctx.zone, accountId: ctx.accountId, isEffectCurrent: ctx.isEffectCurrent }, async () => {
    const response = await ApiService.ownerPodRequest("actions/calendar/invitation-response", {
      method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body,
    }, false, undefined, undefined, ctx.isEffectCurrent);
    if (!response.ok) throw await calendarError(response, "Calendar could not save your response.");
    return validated(await response.json() as CalendarAttendanceResult);
  });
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

/**
 * An offered time as the hub names it: a local date and start and end clock times on that one day. A
 * proposal that ends exactly at the next midnight still ends that day, at 24:00. One that runs past it
 * is refused here, before anything is reviewed.
 */
function offeredTerms(slot: { start: number; end: number }, zone: string) {
  const startsOn = wall(slot.start, zone).date, endOfDay = dayBounds(startsOn, zone).end;
  if (slot.end > endOfDay) throw new GoogleCalendarError("Offer a time that starts and ends on the same day.", "calendar_invalid_time", 422);
  return {
    date: startsOn, startTime: wall(slot.start, zone).time, endTime: slot.end === endOfDay ? "24:00" : wall(slot.end, zone).time,
    // A day with a clock change is 25 hours long; the hub's length stops at 24 and the clock times decide.
    durationMinutes: Math.min(1440, Math.max(1, Math.round((slot.end - slot.start) / 60_000))),
  };
}

function eventTerms(ctx: ReplyContext) {
  const interval = intervalOf(ctx.event.start, ctx.event.end);
  const start = interval ? wall(interval.start, ctx.zone) : null, end = interval ? wall(interval.end, ctx.zone) : null;
  return {
    // An all-day invitation carries its date and no clock times.
    date: start?.date ?? ctx.event.start?.date ?? "", startTime: start?.time ?? "00:00", endTime: end && start && end.date === start.date ? end.time : "24:00",
    durationMinutes: interval ? Math.max(1, Math.round((interval.end - interval.start) / 60_000)) : 30,
  };
}

/** Shared: what accepting would do, including any clash, as the hub sees it now. */
export async function reviewAccept(ctx: ReplyContext): Promise<CalendarAttendanceReview> {
  requireReply(ctx, "accepted");
  return GoogleCalendarService.reviewRsvp({ ...base(ctx, await ctx.getIdToken()), allowChange: ctx.event.response_status === "tentative", responseStatus: "accepted" });
}

/** Shared: the one-time confirmation of a review. */
export async function confirmReview(ctx: ReplyContext, review: CalendarAttendanceReview, kind: "rsvp" | "workspace"): Promise<CalendarAttendanceResult> {
  const params = { firebaseIdToken: await ctx.getIdToken(), accountId: ctx.accountId, reviewId: review.review_id, reviewToken: review.review_token, isEffectCurrent: ctx.isEffectCurrent };
  return kind === "rsvp" ? GoogleCalendarService.confirmRsvp(params) : GoogleCalendarService.confirmWorkspaceAttendance(params);
}

/** Decline on Calendar only, with no email: a shared owner by review and confirmation, a private agent directly. */
export async function declineWithoutEmail(ctx: ReplyContext, reason = ""): Promise<CalendarAttendanceResult> {
  if (ctx.custody === "private") return answerPrivately(ctx, { response: "declined", reason });
  requireReply(ctx, "declined");
  const review = await GoogleCalendarService.reviewRsvp({ ...base(ctx, await ctx.getIdToken()), allowChange: ctx.event.response_status === "tentative", responseStatus: "declined", declineReason: reason.trim() });
  return confirmReview(ctx, review, "rsvp");
}

/** Mark an invitation as tentative (`Maybe`) on Calendar for the matching account. */
export async function answerTentative(ctx: ReplyContext): Promise<CalendarAttendanceResult> {
  if (ctx.custody === "private") return answerPrivately(ctx, { response: "tentative" });
  requireReply(ctx, "tentative");
  const review = await GoogleCalendarService.reviewRsvp({ ...base(ctx, await ctx.getIdToken()), responseStatus: "tentative" });
  return confirmReview(ctx, review, "rsvp");
}

/* ---------------------------------------------------------------------------------------------
 * The email: drafted from one line, edited by the owner, prepared, then sent after Calendar.
 * ------------------------------------------------------------------------------------------- */

export type MailDraft = { recipient: string; subject: string; body: string; senderLabel: string | null };
export type EmailPlan = {
  draft: MailDraft;
  /** The words that go on the Calendar response with the answer. */
  reason: string;
  /** The offered time, or null for a plain decline. */
  opening: InvitationOpening | null;
  /** Shared only: the reviewed plan the hub holds for one confirmation. */
  review: CalendarAttendanceReview | null;
};

/** What an offer says when the owner has not added words of their own. */
export function offerReason(title: string): string {
  return `I can’t make the requested time for ${title.trim() || "our meeting"}, but I can offer another.`;
}

// A new message uses the private agent's active Gmail grant. Never silently
// substitute that mailbox for another Calendar account.
async function privateSender(ctx: ReplyContext) {
  const expected = ctx.expectedAccountEmail?.trim().toLowerCase();
  const accounts = await privateGoogleAccounts("gmail").catch(() => []);
  const sender = accounts.find(account => account.isDefault && account.status === "connected" &&
    account.capabilities.manage && expected && account.email?.trim().toLowerCase() === expected);
  if (!sender?.email) throw new EmailDeliveryError(MAIL_UNAVAILABLE, 409, "GMAIL_NOT_CONNECTED");
  return sender.email;
}

/** One writes the email from the owner's one line. Nothing is sent and nothing changes. */
export async function draftEmail(ctx: ReplyContext, input: { reason: string; opening?: InvitationOpening | null }): Promise<EmailPlan> {
  const reason = input.reason.trim(), opening = input.opening ?? null;
  if (!reason) throw new GoogleCalendarError("Add a one-line reason first.", "calendar_reason_required", 422);
  if (ctx.custody === "private") {
    const senderLabel = await privateSender(ctx);
    const result = await privateScheduleRead<{ recipient?: string; subject?: string; body?: string; reason?: string }>("calendar/invitations/draft", {
      id: ctx.event.id, ...invitationAccountField(ctx.accountId), time_zone: ctx.zone, start_at: ctx.startAt, end_at: ctx.endAt, reason,
      ...(opening ? { offer_start: opening.start_at, offer_end: opening.end_at } : {}),
    }, ctx);
    if (!result?.recipient || !result.subject || !result.body) throw new GoogleCalendarError("The email could not be drafted. Nothing was changed or sent.", "calendar_invalid_response", 502);
    return { draft: { recipient: result.recipient, subject: result.subject, body: signedBody(result.body, ctx.ownerName), senderLabel }, reason: result.reason || reason, opening, review: null };
  }
  const terms = eventTerms(ctx);
  const slot = opening ? intervalOf({ dateTime: opening.start_at }, { dateTime: opening.end_at }) : null;
  if (opening && !slot) throw new GoogleCalendarError("Choose a valid time.", "calendar_invalid_time", 422);
  const offered = slot ? offeredTerms(slot, ctx.zone) : null;
  const signature = ownerFirstName(ctx.ownerName);
  const review = await GoogleCalendarService.reviewWorkspaceAttendance({
    ...base(ctx, await ctx.getIdToken()), ...(offered ?? terms), responseStatus: "declined", offerTimes: Boolean(offered), exactTime: Boolean(offered),
    ...(offered ? { hold: true } : {}), sendMessage: true, composeMessage: true, message: reason, declineReason: reason,
    ...(signature ? { signature } : {}),
  });
  if (!review.recipient || !review.message) throw new GoogleCalendarError("The organizer email could not be prepared. Nothing was sent.", "calendar_mail_review_required", 409);
  if (offered && (review.conflicts?.length || review.unchecked_calendars?.length)) throw new GoogleCalendarError("That time is no longer free on every calendar. Choose another time. Nothing was sent.", "calendar_hold_conflict", 409);
  return { draft: { recipient: review.recipient, subject: review.subject ?? "", body: review.message, senderLabel: review.sender_label ?? null }, reason, opening, review };
}

type PreparedMail = { actionId: string; email: EmailDraft };

/** Prepare the exact email in the owner's own log. This sends nothing, and it fails first when Mail cannot send. */
async function prepareMail(ctx: ReplyContext, draft: MailDraft, body: string): Promise<PreparedMail> {
  const email: EmailDraft = { to: draft.recipient, cc: "", bcc: "", subject: draft.subject, body };
  // A private agent's Mail needs no hub token; only the shared hub path reads these, and that path is not used here.
  const auth = { firebaseIdToken: await ctx.getIdToken(), vaultOwnerToken: "" };
  const prepared = await EmailDeliveryService.prepare({ ...auth, draft: email, idempotencyKey: crypto.randomUUID() });
  return { actionId: prepared.actionId, email };
}

async function sendMail(ctx: ReplyContext, prepared: PreparedMail): Promise<{ email: "sent" | "failed" | "unknown"; email_error: string | null }> {
  try {
    await EmailDeliveryService.send({ firebaseIdToken: await ctx.getIdToken(), vaultOwnerToken: "", actionId: prepared.actionId, draft: prepared.email });
    return { email: "sent", email_error: null };
  } catch (error) {
    if (error instanceof EmailDeliveryError && error.code === "EMAIL_ACTION_OUTCOME_UNKNOWN") return { email: "unknown", email_error: "Check Sent Mail before trying again." };
    return { email: "failed", email_error: "The email was not sent." };
  }
}

/** True when Mail is why the email cannot be sent. The answer is a plain notice, never a request for access. */
export function mailCannotSend(error: unknown): boolean {
  if (error instanceof EmailDeliveryError) return true;
  return error instanceof GoogleCalendarError && /^GMAIL_|^calendar_mail_/i.test(error.reasonCode ?? "");
}

export const MAIL_UNAVAILABLE = "Mail can’t send this email right now, so nothing was changed. You can still answer without an email.";

async function declinePrivatelyWithEmail(ctx: ReplyContext, plan: EmailPlan, body: string): Promise<CalendarAttendanceResult> {
  const mail = await prepareMail(ctx, plan.draft, body);
  const calendar = await answerPrivately(ctx, { response: "declined", reason: plan.reason });
  if (calendar.calendar !== "declined") return { ...calendar, email: "not_sent" };
  return { ...calendar, ...await sendMail(ctx, mail) };
}

async function offerPrivately(ctx: ReplyContext, plan: EmailPlan, body: string): Promise<CalendarAttendanceResult> {
  const opening = plan.opening!;
  const mail = await prepareMail(ctx, plan.draft, body);
  const response = await ApiService.ownerPodRequest("actions/calendar/invitation-offer", {
    method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: ctx.event.id, ...invitationAccountField(ctx.accountId), time_zone: ctx.zone, start_at: ctx.startAt, end_at: ctx.endAt, offer_start: opening.start_at, offer_end: opening.end_at,
      reason: plan.reason, ...(ctx.expectedAccountEmail ? { expected_account_email: ctx.expectedAccountEmail } : {}),
    }),
  }, false, undefined, undefined, ctx.isEffectCurrent);
  if (!response.ok) throw await calendarError(response, "Calendar could not hold that time.");
  const result = validated(await response.json() as CalendarAttendanceResult);
  if (result.calendar !== "declined") return { ...result, email: "not_sent" };
  return { ...result, ...await sendMail(ctx, mail) };
}

const sameWords = (text: string) => text.trim().replace(/\s+/g, " ");

/** Shared: an edited offer is reviewed again so exactly that text goes out; the hub adds the proposed time itself. */
async function sendOfferShared(ctx: ReplyContext, plan: EmailPlan, body: string): Promise<CalendarAttendanceResult> {
  let review = plan.review!;
  if (body.trim() !== plan.draft.body.trim()) {
    const opening = plan.opening!, slot = intervalOf({ dateTime: opening.start_at }, { dateTime: opening.end_at })!;
    const own = body.includes(PROPOSED) ? body.slice(0, body.indexOf(PROPOSED)) : body;
    // The hub writes everything from the proposed time on, so the owner's closing name is passed back as they left it.
    const signature = body.includes(PROPOSED) ? SIGNED.exec(body)?.[1]?.trim() : undefined;
    review = await GoogleCalendarService.reviewWorkspaceAttendance({
      ...base(ctx, await ctx.getIdToken()), ...offeredTerms(slot, ctx.zone),
      responseStatus: "declined", offerTimes: true, exactTime: true, hold: true, sendMessage: true, composeMessage: false, message: own.trim(), declineReason: plan.reason,
      ...(signature ? { signature } : {}),
    });
    if (review.recipient?.toLowerCase() !== plan.draft.recipient.toLowerCase()) throw new GoogleCalendarError("The organizer changed while the email was edited. Nothing was sent.", "calendar_event_changed", 409);
    if (review.conflicts?.length || review.unchecked_calendars?.length) throw new GoogleCalendarError("That time is no longer free on every calendar. Choose another time. Nothing was sent.", "calendar_hold_conflict", 409);
    // Only the note above the proposed time and the closing name can be carried to the hub. An edit anywhere else
    // would be dropped from the email, so it is refused: what goes out is what the owner approved, or nothing.
    if (body.includes(PROPOSED) && sameWords(review.message ?? "") !== sameWords(body)) throw new GoogleCalendarError("Change only the words above the proposed time, or the name under Best regards. Nothing was sent.", "calendar_message_changed", 409);
  }
  return confirmReview(ctx, review, "workspace");
}

/** Shared: an edited decline is reviewed again so exactly that text is what goes out. */
async function sendDeclineShared(ctx: ReplyContext, plan: EmailPlan, body: string): Promise<CalendarAttendanceResult> {
  let review = plan.review!;
  if (body.trim() !== plan.draft.body.trim()) {
    review = await GoogleCalendarService.reviewWorkspaceAttendance({
      ...base(ctx, await ctx.getIdToken()), ...eventTerms(ctx), responseStatus: "declined", offerTimes: false, exactTime: false,
      sendMessage: true, composeMessage: false, message: body.trim(), declineReason: plan.reason,
    });
    if (review.recipient?.toLowerCase() !== plan.draft.recipient.toLowerCase()) throw new GoogleCalendarError("The organizer changed while the email was edited. Nothing was sent.", "calendar_event_changed", 409);
  }
  return confirmReview(ctx, review, "workspace");
}

/** Answer the invitation and send the owner's reviewed email. A decline, or an offered time held while the organizer decides. */
export async function sendEmailReply(ctx: ReplyContext, plan: EmailPlan, body: string): Promise<CalendarAttendanceResult> {
  if (!body.trim()) throw new GoogleCalendarError("The message can’t be empty.", "calendar_reason_required", 422);
  if (ctx.custody === "private") {
    if (!plan.draft.senderLabel || (await privateSender(ctx)) !== plan.draft.senderLabel) {
      throw new EmailDeliveryError(MAIL_UNAVAILABLE, 409, "GMAIL_MAILBOX_CONNECTION_CHANGED");
    }
    return plan.opening ? offerPrivately(ctx, plan, body) : declinePrivatelyWithEmail(ctx, plan, body);
  }
  if (!plan.review) throw new EmailDeliveryError(MAIL_UNAVAILABLE, 409, "GMAIL_NOT_CONNECTED");
  return plan.opening ? sendOfferShared(ctx, plan, body) : sendDeclineShared(ctx, plan, body);
}

/* ---------------------------------------------------------------------------------------------
 * Holds
 * ------------------------------------------------------------------------------------------- */

/** Take an offer back and release its hold. The invitation itself still needs a reply. */
export async function withdrawOffer(ctx: ReplyContext, holdId: string): Promise<CalendarHold> {
  if (ctx.custody === "private") {
    const response = await ApiService.ownerPodRequest("actions/calendar/holds/release", {
      method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hold_id: holdId, ...invitationAccountField(ctx.accountId) }),
    }, false, undefined, undefined, ctx.isEffectCurrent);
    if (!response.ok) throw await calendarError(response, "The hold could not be released. Check your calendar.");
    const result = await response.json() as { hold?: CalendarHold };
    if (!result?.hold || typeof result.hold.state !== "string") throw new GoogleCalendarError("The hold could not be checked. Check your calendar before trying again.", "calendar_invalid_response", 502);
    return result.hold;
  }
  return GoogleCalendarService.releaseHold({ firebaseIdToken: await ctx.getIdToken(), holdId, accountId: ctx.accountId });
}

/** What happened, in words the owner would use, never more than Calendar confirmed. */
export function outcomeNotice(result: CalendarAttendanceResult, organizerFirst: string): { ok: boolean; text: string } {
  const calendar = result.calendar, email = result.email, offered = Boolean(result.hold && result.hold.state === "active");
  if (calendar === "unknown") return { ok: false, text: "Calendar didn’t confirm your response. Check the invitation before trying again." };
  if (calendar === "failed") return { ok: false, text: result.calendar_error || "Your response was not saved." };
  if (email === "failed" || email === "unknown") {
    return { ok: false, text: `${offered ? "Offered and held" : calendar === "declined" ? "Declined" : "Answered"}, but the email to ${organizerFirst} ${email === "failed" ? "wasn’t sent" : "couldn’t be confirmed"}. ${email === "failed" ? "Send it from Mail." : "Check Sent Mail before trying again."}` };
  }
  if (calendar === "declined") {
    if (offered) return { ok: true, text: email === "sent" ? `Suggestion sent to ${organizerFirst}. The time is held for you.` : "The time is held for you." };
    return { ok: true, text: email === "sent" ? `Invitation declined. Reply sent to ${organizerFirst}.` : "Invitation declined." };
  }
  return { ok: true, text: `${calendar === "tentative" ? "Marked as maybe." : "Invitation accepted."}${email === "sent" ? ` Reply sent to ${organizerFirst}.` : ""}` };
}
