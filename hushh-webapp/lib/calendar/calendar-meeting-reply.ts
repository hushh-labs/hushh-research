import { calendarResponse, canReplyToInvitation, mergeMeetingResponse } from "./calendar-event-status";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { ownerUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { reviewBoardBooking } from "@/lib/calendar/calendar-board-booking";
import { ApiService } from "@/lib/services/api-service";
import { EmailDeliveryError, EmailDeliveryService, type EmailDraft } from "@/lib/services/email-delivery-service";
import { GoogleCalendarService, type CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { calendarError } from "@/lib/services/google-calendar-transport";
import type { Scope } from "./invitation-review";
import { seriesOutcome } from "./invitation-series";

export type MeetingAnswer = "accepted" | "declined" | "tentative";

export type MeetingTarget = {
  userId: string;
  accountId: string;
  accountEmail: string;
  event: CalendarEventSummary;
  /** The civil day the meeting is listed on, in `zone`. */
  date: string;
  zone: string;
  getIdToken: () => Promise<string>;
  getVaultOwnerToken?: () => string | null;
  /** The owner's answer as the screen knows it, when the guest detail told it more than the day did. */
  answered?: string | null;
  /** Throws when what the owner agreed to is no longer so. Runs right before every write. */
  check?: () => void;
};

/** Whether the person who was signed in at this moment still is. Take it when the question is asked. */
export function ownerSession(userId: string): () => boolean {
  const owner = snapshotValidatedAuthSessionOwner();
  return () => owner ? owner.userId === userId && isValidatedAuthSessionOwnerCurrent(owner) : snapshotValidatedAuthSessionOwner() === null;
}

export const OWNER_CHANGED = "Your signed-in account changed. Try again.";

/**
 * Both checks, the signed-in owner and what they agreed to, carried to the request itself. Opening the private
 * agent can take a while, so the transport asks `stillReady` in the same step that sends. When it says no,
 * nothing was sent, and the owner reads why.
 */
function guardedWrite(target: MeetingTarget, current: () => boolean) {
  const check = () => {
    if (!current()) throw new Error(OWNER_CHANGED);
    target.check?.();
  };
  return async <T>(send: (stillReady: () => boolean) => Promise<T>): Promise<T> => {
    let refused: { reason: unknown } | null = null;
    check();
    try {
      return await send(() => {
        try { check(); return true; }
        catch (reason) { refused = { reason }; return false; }
      });
    } catch (failure) {
      throw refused ? (refused as { reason: unknown }).reason : failure;
    }
  };
}

/** Whether the owner organises this meeting: cancelling it removes it for everyone. */
export function ownsMeeting(event: CalendarEventSummary, accountEmail: string): boolean {
  if (event.can_manage !== undefined && event.can_manage !== null) return event.can_manage === true;
  if (event.organizer?.self) return true;
  return Boolean(accountEmail && event.organizer?.email?.toLowerCase() === accountEmail.toLowerCase());
}

/**
 * Write the owner's Yes, No or Maybe on a meeting they were invited to. Sends no email.
 * A repeating meeting can be answered for more than this date; then what happened comes back in words.
 */
export async function answerMeeting(target: MeetingTarget, answer: MeetingAnswer, scope: Scope = "instance"): Promise<{ ok: boolean; text: string } | null> {
  const { event, accountId, accountEmail, zone, date, userId } = target;
  if (!event.id || event.status === "cancelled" || ownsMeeting(event, accountEmail)) throw new Error("This meeting can't be answered here.");
  const previous = mergeMeetingResponse(calendarResponse(event, accountEmail), target.answered);
  if (!canReplyToInvitation(previous, answer)) throw new Error("You already answered this invitation.");
  const current = ownerSession(userId);
  const write = guardedWrite(target, current);
  const eventId = event.id;
  let calendar: string;
  let problem: string | null = null;
  let series: unknown;
  if (await ownerUsesPrivateConnectorCustody(userId)) {
    const response = await write(stillReady => ApiService.ownerPodRequest("actions/calendar/meeting-response", {
      method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: accountId, time_zone: zone, event_ref: eventId, date, response_status: answer, ...(scope !== "instance" ? { scope } : {}) }),
    }, false, undefined, undefined, stillReady));
    if (!response.ok) throw await calendarError(response, "Your reply couldn't be saved.");
    const value = await response.json() as { calendar?: string; calendar_error?: string | null; series?: unknown };
    calendar = String(value.calendar);
    series = value.series;
    problem = value.calendar_error ?? null;
  } else {
    const firebaseIdToken = await target.getIdToken();
    const review = await write(stillReady => GoogleCalendarService.reviewRsvp({
      firebaseIdToken, eventId, calendarId: event.source_calendar_id || event.calendar_id || "primary",
      accountId, expectedAccountEmail: accountEmail || undefined, responseStatus: answer, timeZone: zone, scope,
      allowChange: previous === "tentative", isEffectCurrent: stillReady,
    }));
    const result = await write(stillReady => GoogleCalendarService.confirmRsvp({
      firebaseIdToken, accountId, reviewId: review.review_id, reviewToken: review.review_token, isEffectCurrent: stillReady,
    }));
    calendar = result.calendar;
    problem = result.calendar_error ?? null;
    series = result.series;
  }
  if (calendar !== answer) throw new Error(problem || "Calendar didn't confirm your reply. Check before trying again.");
  return scope === "instance" ? null : seriesOutcome(answer, series, zone);
}

/**
 * Take one meeting off the owner's day: their own meeting is cancelled for everyone, someone else's is declined.
 * Returns what happened, so the screen can say it plainly.
 */
export async function removeMeeting(target: MeetingTarget, reason: string): Promise<"cancelled" | "declined"> {
  const { event, accountId, accountEmail, date, zone, userId } = target;
  if (!ownsMeeting(event, accountEmail)) {
    await answerMeeting(target, "declined");
    return "declined";
  }
  if (!event.id || !event.start?.dateTime || !event.end?.dateTime) throw new Error("This meeting can't be cancelled here.");
  const current = ownerSession(userId);
  const write = guardedWrite(target, current);
  const vaultOwnerToken = target.getVaultOwnerToken?.() ?? "";
  if (!vaultOwnerToken && !(await ownerUsesPrivateConnectorCustody(userId))) throw new Error("Unlock your vault to cancel this meeting.");
  const start = event.start.dateTime, end = event.end.dateTime, id = event.id;
  const review = await write(stillReady => reviewBoardBooking({
    vaultOwnerToken, userId, accountId, checkedAccountIds: [accountId], selectedDate: date,
    title: event.title, startAt: start, endAt: end, timeZone: zone,
    attendees: [], description: "", meetingType: "google_meet", meetingLink: "", location: "",
    change: { kind: "cancel", id, date, calendarId: event.source_calendar_id || event.calendar_id || "primary" },
    cancelReason: reason, isEffectCurrent: stillReady,
  }));
  const result = await write(stillReady => GoogleCalendarService.executeProposal({
    vaultOwnerToken, userId, proposalId: review.proposal_id, accountId, isEffectCurrent: stillReady,
    ...(review.review_contract === 1 ? { reviewContract: 1 as const } : {}),
  }));
  if (result.action !== "cancel") throw new Error("Calendar didn't confirm the change. Check before trying again.");
  return "cancelled";
}

const NOTES: Record<MeetingAnswer, { subject: string; body: string }> = {
  accepted: { subject: "Accepted", body: "Yes, I'll be there. See you then." },
  declined: { subject: "Declined", body: "Sorry, I can't make it this time. Thank you for inviting me." },
  tentative: { subject: "Maybe", body: "I might be able to join. I'll confirm soon." },
};

export function replyNote(answer: MeetingAnswer, title: string): { subject: string; body: string } {
  const note = NOTES[answer];
  return { subject: `${note.subject}: ${title.trim() || "Meeting"}`.slice(0, 200), body: note.body };
}

export type NoteState = "sent" | "unconfirmed";

/**
 * Notes this tab has sent, or could not confirm, so a reopened meeting never offers one again.
 * Held as hashes with the send's id, never as the words, and dropped when the vault locks.
 */
const sentNotes = new Map<string, { state: NoteState; actionId?: string }>();
export const forgetSentNotes = () => sentNotes.clear();

export class MailNotConnectedError extends Error {
  constructor() { super("Connect Gmail to send this."); this.name = "MailNotConnectedError"; }
}

export class OtherMailboxError extends Error {
  constructor(mailbox: string, invited: string) {
    super(`Gmail here is ${mailbox}. The invite went to ${invited}, so nothing was sent.`);
    this.name = "OtherMailboxError";
  }
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

type NoteAuth = () => Promise<{ firebaseIdToken: string; vaultOwnerToken: string }>;

/** One entry per meeting and answer, so rewording a note never offers a second copy. */
const noteKey = (userId: string, eventId: string, answer: MeetingAnswer) => digest(JSON.stringify([userId, eventId, answer]));

/**
 * What became of the note for this answer. An unconfirmed send is checked against its own record
 * first: only one the server says never went out is offered again.
 */
export async function noteState(userId: string, eventId: string, answer: MeetingAnswer, auth?: NoteAuth): Promise<NoteState | null> {
  const key = await noteKey(userId, eventId, answer);
  const held = sentNotes.get(key);
  if (!held) return null;
  if (held.state === "sent" || !held.actionId || !auth) return held.state;
  try {
    const { state } = await EmailDeliveryService.sendStatus({ ...await auth(), actionId: held.actionId });
    if (state === "sent") { sentNotes.set(key, { state: "sent" }); return "sent"; }
    if (state === "failed" || state === "expired" || state === "cancelled") { sentNotes.delete(key); return null; }
  } catch {
    // Still unknown, so it stays held.
  }
  return "unconfirmed";
}

/** The server refused before anything left. Every other failure may have sent the mail. */
const refused = (failure: unknown) =>
  failure instanceof EmailDeliveryError && failure.status >= 400 && failure.status < 500
  && failure.code !== "EMAIL_ACTION_OUTCOME_UNKNOWN" && failure.code !== "EMAIL_ACTION_ALREADY_USED";

/** The owner's mailbox with the same address as the calendar that was invited, never a default one. */
async function senderMailbox(accountEmail: string) {
  const address = accountEmail.trim().toLowerCase();
  const { privateMailAccounts } = await import("@/lib/services/private-google-connections");
  const account = (await privateMailAccounts()).find(row => row.status === "connected" && row.capabilities.manage && row.email?.toLowerCase() === address);
  if (!account) throw new MailNotConnectedError();
  const { MailFollowupsService } = await import("@/lib/services/mail-followups-service");
  const box = await MailFollowupsService.account(account.accountId, account.credentialId, new AbortController().signal);
  if (box.address.toLowerCase() !== address) throw new MailNotConnectedError();
  return { account: box.account, connection: box.connection, address: box.address };
}

/**
 * Send the short note to the organiser, once. The same meeting, answer and words always carry the same
 * send key, so a double tap or a retry can never put two copies in their inbox.
 */
export async function sendReplyNote(input: {
  userId: string; accountEmail: string; eventId: string; answer: MeetingAnswer; to: string; subject: string; body: string;
  getIdToken: () => Promise<string>; getVaultOwnerToken?: () => string | null;
}): Promise<NoteState> {
  const auth: NoteAuth = async () => ({ firebaseIdToken: await input.getIdToken(), vaultOwnerToken: input.getVaultOwnerToken?.() ?? "" });
  const earlier = await noteState(input.userId, input.eventId, input.answer, auth);
  if (earlier) return earlier;
  const key = await noteKey(input.userId, input.eventId, input.answer);
  const hash = await digest(JSON.stringify([input.userId, input.eventId, input.answer, input.body]));
  const current = ownerSession(input.userId);
  const privateOwner = await ownerUsesPrivateConnectorCustody(input.userId);
  const draft: EmailDraft = {
    to: input.to.trim().toLowerCase(), cc: "", bcc: "", subject: input.subject, body: input.body,
    ...(privateOwner ? { proposalId: `gmod_${hash.slice(0, 40)}`, senderMailbox: await senderMailbox(input.accountEmail) } : {}),
  };
  const signed = await auth();
  if (!privateOwner && !signed.vaultOwnerToken) throw new Error("Unlock your vault to send this.");
  if (!current()) throw new Error(OWNER_CHANGED);
  let state: NoteState;
  // Known from the start for a private send, and from the review for a shared one.
  let actionId = draft.proposalId;
  let sending = false;
  try {
    const prepared = await EmailDeliveryService.prepare({ ...signed, draft, idempotencyKey: `calendar-reply-${hash.slice(0, 48)}`, intent: "send" });
    actionId = prepared.actionId;
    if (!current()) throw new Error(OWNER_CHANGED);
    // A shared send goes from whichever Gmail is connected, so it must be the address that was invited.
    const from = prepared.senderLabel?.trim().toLowerCase();
    const invited = input.accountEmail.trim().toLowerCase();
    if (!privateOwner && from && invited && from !== invited) throw new OtherMailboxError(from, invited);
    sending = true;
    const sent = await EmailDeliveryService.send({ ...signed, actionId: prepared.actionId, draft, senderToken: prepared.senderToken });
    state = sent.outcomeUnknown ? "unconfirmed" : "sent";
  } catch (failure) {
    const unknown = failure instanceof EmailDeliveryError && failure.code === "EMAIL_ACTION_OUTCOME_UNKNOWN";
    if (!unknown && (!sending || refused(failure))) {
      if (failure instanceof EmailDeliveryError && /connect|reconnect|permission|scope|allow/i.test(failure.message)) throw new MailNotConnectedError();
      throw failure;
    }
    // The mail may be on its way: hold the send's id and ask what happened before offering another.
    sentNotes.set(key, { state: "unconfirmed", actionId });
    return await noteState(input.userId, input.eventId, input.answer, auth) ?? "unconfirmed";
  }
  sentNotes.set(key, { state, actionId });
  return state;
}
