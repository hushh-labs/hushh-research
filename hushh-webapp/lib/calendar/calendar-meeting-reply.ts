import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { ownerUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { reviewBoardBooking } from "@/lib/calendar/calendar-board-booking";
import { ApiService } from "@/lib/services/api-service";
import { EmailDeliveryError, EmailDeliveryService, type EmailDraft } from "@/lib/services/email-delivery-service";
import { GoogleCalendarService, type CalendarEventSummary } from "@/lib/services/google-calendar-service";
import { calendarError } from "@/lib/services/google-calendar-transport";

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
};

function sessionGuard(userId: string): () => boolean {
  const owner = snapshotValidatedAuthSessionOwner();
  return () => !owner || (owner.userId === userId && isValidatedAuthSessionOwnerCurrent(owner));
}

/** Whether the owner organises this meeting: cancelling it removes it for everyone. */
export function ownsMeeting(event: CalendarEventSummary, accountEmail: string): boolean {
  if (event.can_manage !== undefined && event.can_manage !== null) return event.can_manage === true;
  if (event.organizer?.self) return true;
  return Boolean(accountEmail && event.organizer?.email?.toLowerCase() === accountEmail.toLowerCase());
}

/** Write the owner's Yes, No or Maybe on a meeting they were invited to. Sends no email. */
export async function answerMeeting(target: MeetingTarget, answer: MeetingAnswer): Promise<void> {
  const { event, accountId, accountEmail, zone, date, userId } = target;
  if (!event.id) throw new Error("This meeting can't be answered here.");
  const current = sessionGuard(userId);
  let calendar: string;
  let problem: string | null = null;
  if (await ownerUsesPrivateConnectorCustody(userId)) {
    const response = await ApiService.ownerPodRequest("actions/calendar/meeting-response", {
      method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: accountId, time_zone: zone, event_ref: event.id, date, response_status: answer }),
    });
    if (!response.ok) throw await calendarError(response, "Your reply couldn't be saved.");
    const value = await response.json() as { calendar?: string; calendar_error?: string | null };
    calendar = String(value.calendar);
    problem = value.calendar_error ?? null;
  } else {
    const firebaseIdToken = await target.getIdToken();
    const review = await GoogleCalendarService.reviewRsvp({
      firebaseIdToken, eventId: event.id, calendarId: event.source_calendar_id || event.calendar_id || "primary",
      accountId, expectedAccountEmail: accountEmail || undefined, responseStatus: answer, timeZone: zone,
      allowChange: true, isEffectCurrent: current,
    });
    if (!current()) throw new Error("Your signed-in account changed. Try again.");
    const result = await GoogleCalendarService.confirmRsvp({
      firebaseIdToken, accountId, reviewId: review.review_id, reviewToken: review.review_token, isEffectCurrent: current,
    });
    calendar = result.calendar;
  }
  if (calendar !== answer) throw new Error(problem || "Calendar didn't confirm your reply. Check before trying again.");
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
  const current = sessionGuard(userId);
  const vaultOwnerToken = target.getVaultOwnerToken?.() ?? "";
  if (!vaultOwnerToken && !(await ownerUsesPrivateConnectorCustody(userId))) throw new Error("Unlock your vault to cancel this meeting.");
  const review = await reviewBoardBooking({
    vaultOwnerToken, userId, accountId, checkedAccountIds: [accountId], selectedDate: date,
    title: event.title, startAt: event.start.dateTime, endAt: event.end.dateTime, timeZone: zone,
    attendees: [], description: "", meetingType: "google_meet", meetingLink: "", location: "",
    change: { kind: "cancel", id: event.id, date, calendarId: event.source_calendar_id || event.calendar_id || "primary" },
    cancelReason: reason,
  });
  if (!current()) throw new Error("Your signed-in account changed. Try again.");
  const result = await GoogleCalendarService.executeProposal({
    vaultOwnerToken, userId, proposalId: review.proposal_id, accountId, isEffectCurrent: current,
    ...(review.review_contract === 1 ? { reviewContract: 1 as const } : {}),
  });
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
 * Notes this tab has sent, or could not confirm, so a reopened meeting never offers the same one again.
 * Held as one owner's hashes, never as the words, and dropped when the vault locks.
 */
const sentNotes = new Map<string, NoteState>();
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

const noteHash = (userId: string, eventId: string, answer: MeetingAnswer, body: string) =>
  digest(JSON.stringify([userId, eventId, answer, body]));

export async function noteState(userId: string, eventId: string, answer: MeetingAnswer, body: string): Promise<NoteState | null> {
  return sentNotes.get(await noteHash(userId, eventId, answer, body)) ?? null;
}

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
  const hash = await noteHash(input.userId, input.eventId, input.answer, input.body);
  const earlier = sentNotes.get(hash);
  if (earlier) return earlier;
  const current = sessionGuard(input.userId);
  const privateOwner = await ownerUsesPrivateConnectorCustody(input.userId);
  const draft: EmailDraft = {
    to: input.to.trim().toLowerCase(), cc: "", bcc: "", subject: input.subject, body: input.body,
    ...(privateOwner ? { proposalId: `gmod_${hash.slice(0, 40)}`, senderMailbox: await senderMailbox(input.accountEmail) } : {}),
  };
  const auth = { firebaseIdToken: await input.getIdToken(), vaultOwnerToken: input.getVaultOwnerToken?.() ?? "" };
  if (!privateOwner && !auth.vaultOwnerToken) throw new Error("Unlock your vault to send this.");
  if (!current()) throw new Error("Your signed-in account changed. Try again.");
  let state: NoteState;
  try {
    const prepared = await EmailDeliveryService.prepare({ ...auth, draft, idempotencyKey: `calendar-reply-${hash.slice(0, 48)}`, intent: "send" });
    if (!current()) throw new Error("Your signed-in account changed. Try again.");
    // A shared send goes from whichever Gmail is connected, so it must be the address that was invited.
    const from = prepared.senderLabel?.trim().toLowerCase();
    const invited = input.accountEmail.trim().toLowerCase();
    if (!privateOwner && from && invited && from !== invited) throw new OtherMailboxError(from, invited);
    const sent = await EmailDeliveryService.send({ ...auth, actionId: prepared.actionId, draft, senderToken: prepared.senderToken });
    state = sent.outcomeUnknown ? "unconfirmed" : "sent";
  } catch (failure) {
    if (failure instanceof EmailDeliveryError && /connect|reconnect|permission|scope|allow/i.test(failure.message)) throw new MailNotConnectedError();
    throw failure;
  }
  sentNotes.set(hash, state);
  return state;
}
