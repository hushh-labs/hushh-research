"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { invitationResourceKey, loadInvitationResource } from "@/lib/calendar/calendar-invitations-resource";
import { answerOf, canReviewInvitation, submitInvitations, type ReviewSession } from "@/lib/calendar/invitation-review";
import { reviewExpired, seriesReview } from "@/lib/calendar/invitation-series";
import type { FollowupMailbox } from "@/lib/mail/mail-followup-model";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { privateGoogleAccounts } from "@/lib/services/private-google-connections";
import { failedNotice, sessionGuard } from "./mail-undo";

export type InvitationAnswer = "accepted" | "declined";
/** One invitation in the list, as the calendar has it. */
export type MailInvitation = {
  /** The answer to display, or null when a signed invitation can be answered. */
  answer: "accepted" | "declined" | "tentative" | null;
  /** What it overlaps, or why it cannot be accepted here. */
  note: string;
  /** A short inbox label. Opening the message shows the full calendar note. */
  rowNote?: string;
  canAccept: boolean;
  busy: boolean;
};
type Found = { view: MailInvitation; event: CalendarInvitation; session?: ReviewSession };
/** Null is an invitation the calendar does not have. */
type Read = ReadonlyMap<string, Found | null>;

const nameOf = ({ account, connection }: FollowupMailbox, invitation: string) => JSON.stringify([account, connection, invitation]);
const CHANGED = "This invitation changed, so nothing was sent. Check it and answer again.";
const NOT_CONFIRMED = "Calendar didn’t confirm your answer. Check the invitation before trying again.";

function viewOf(event: CalendarInvitation, complete: boolean, signed: boolean): MailInvitation {
  const tentative = event.response_status === "tentative" ? "You said maybe" : "";
  const conflict = event.conflicts.length ? event.conflict_summary || "Time conflict" : complete ? "" : "Some calendars couldn’t be checked";
  const rowNote = !complete ? "Check calendars" : event.conflicts.length ? "Time conflict" : tentative;
  return {
    answer: signed || event.response_status === "needsAction" ? null : event.response_status,
    note: signed ? [tentative, conflict].filter(Boolean).join(" · ") : "",
    rowNote: signed ? rowNote : "",
    canAccept: complete, busy: false,
  };
}

/** Multiple dates may carry the same signed series reply. A different target is never interchangeable. */
function sameReply(a: CalendarInvitation, b: CalendarInvitation): boolean {
  return a.calendar_id === b.calendar_id && a.review_ref === b.review_ref &&
    a.review_revision === b.review_revision && a.response_status === b.response_status &&
    (a.recurring_event_id ? a.recurring_event_id === b.recurring_event_id : !b.recurring_event_id && a.id === b.id);
}

/** The calendar of this mailbox, read once for all of its invitations. */
async function readBox(owner: string, box: FollowupMailbox, invitations: readonly string[], isCurrent: () => boolean, force: boolean): Promise<Read> {
  const accounts = await privateGoogleAccounts("calendar", undefined, { cacheTtlMs: 60_000 });
  const account = accounts.find(({ email, capabilities }) => capabilities.manage && email?.trim().toLowerCase() === box.address.trim().toLowerCase());
  const none = new Map(invitations.map((invitation) => [nameOf(box, invitation), null]));
  if (!account) return none;
  const accountId = account.isDefault ? "default" : account.accountId;
  const zone = calendarTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const data = await loadInvitationResource(invitationResourceKey(owner, ["mail", accountId, account.credentialId, zone]),
    { firebaseIdToken: "", timeZone: zone, accountId, isEffectCurrent: isCurrent }, account.email, force);
  const review = seriesReview(data.review);
  const session = review && { owner, custody: "private" as const, account: accountId, zone, start: data.start_at, end: data.end_at, review, current: isCurrent };
  return new Map(invitations.map((invitation): [string, Found | null] => {
    const same = data.events.filter((event) => event.mail_ref === invitation);
    // An unanswered exception cannot mask a signed series or authorize an answer for its master.
    const recurring = same.some((event) => event.recurring_event_id);
    const eligible = same.filter((event) =>
      (!recurring || (event.recurring_event_id && event.series_available)) &&
      review?.rows.some((row) => canReviewInvitation(event, row)));
    const [candidate] = eligible;
    const key = nameOf(box, invitation);
    if (candidate && eligible.every((event) => sameReply(candidate, event))) {
      return [key, { event: candidate, view: viewOf(candidate, data.complete, true), session }];
    }
    // Without one signed target, only display an answer that all matching dates agree on.
    const [event] = same;
    if (!event || event.response_status === "needsAction" || same.some((item) => item.response_status !== event.response_status)) {
      return [key, null];
    }
    return [key, { event, view: viewOf(event, data.complete, false) }];
  }));
}

/** The invitations among these emails, read from the calendar after the list is on screen, and the ways to answer them. */
export function useMailInvitations(items: readonly InboxItem[]) {
  const mail = usePrivateMailSession();
  const owner = mail?.private ? mail.owner : null;
  const [read, setRead] = useState<Read>(new Map());
  const latest = useRef(read);
  const put = useCallback((next: Read) => { setRead(latest.current = new Map([...latest.current, ...next])); }, []);
  const session = useRef<() => boolean>(() => false);
  useEffect(() => {
    let mounted = true;
    const same = sessionGuard();
    session.current = () => mounted && same();
    return () => { mounted = false; };
  }, []);

  const wanted = new Map<string, { box: FollowupMailbox; invitations: Set<string> }>();
  for (const { box, invitation } of owner ? items : []) {
    if (!invitation || read.has(nameOf(box, invitation))) continue;
    const key = JSON.stringify([box.account, box.connection]);
    wanted.set(key, { box, invitations: (wanted.get(key)?.invitations ?? new Set()).add(invitation) });
  }
  const asked = JSON.stringify([...wanted.values()].map(({ box, invitations }) => [box, [...invitations].sort()]));
  useEffect(() => {
    if (!owner) return;
    for (const [box, invitations] of JSON.parse(asked) as [FollowupMailbox, string[]][]) {
      // Not read is not answered: the row then stays the plain email it was.
      const none = () => new Map(invitations.map((invitation) => [nameOf(box, invitation), null]));
      void readBox(owner, box, invitations, session.current, false).catch(none).then((found) => { if (session.current()) put(found); });
    }
  }, [asked, owner, put]);

  /** Read again after an answer that did not land, so the row shows what the calendar has. */
  const again = useCallback(async ({ box, invitation }: InboxItem, publish = true) => {
    const found = await readBox(owner!, box, [invitation!], session.current, true).catch(() => null);
    if (!session.current()) return null;
    if (publish) put(found ?? new Map([[nameOf(box, invitation!), null]]));
    return found?.get(nameOf(box, invitation!)) ?? null;
  }, [owner, put]);

  const act = useCallback(async (item: InboxItem, wants: InvitationAnswer) => {
    const key = nameOf(item.box, item.invitation!);
    let held = latest.current.get(key);
    if (!held?.session || held.view.busy || held.view.answer || (wants === "accepted" && !held.view.canAccept)) return;
    const shown = held.view;
    let signedSession = held.session;
    // The row answers at once. What the calendar says replaces it.
    put(new Map([[key, { ...held, view: { ...shown, answer: wants, busy: true } }]]));
    const failed = async (text: string) => { failedNotice(text); await again(item); };
    try {
      if (reviewExpired(signedSession.review, Date.now())) {
        // Keep the row locked while replacing an expired signature for the same invitation.
        const fresh = await again(item, false);
        if (!session.current()) return;
        if (!fresh?.session || !sameReply(held.event, fresh.event) || (wants === "accepted" && !fresh.view.canAccept)) {
          put(new Map([[key, fresh]]));
          return failedNotice(CHANGED);
        }
        held = fresh;
        signedSession = fresh.session;
      }
      const { event } = held;
      const [result] = await submitInvitations(signedSession, [{ event, attempt: 0, choice: { response: wants, scope: event.recurring_event_id ? "series" : "instance", note: "" } }]);
      const answer = answerOf(result);
      if (!answer) return await failed(result?.status === "unknown" ? NOT_CONFIRMED : result?.status === "failed" ? "Your answer wasn’t saved. Try again." : CHANGED);
      put(new Map([[key, { ...held, session: undefined, view: { ...shown, answer, note: "", busy: false } }]]));
    } catch (error) {
      if (!session.current()) return;
      const reason = error instanceof Error ? error.message : "";
      await failed(reason === "Limited" ? "Too many answers at once. Wait a minute and try again."
        : reason === "Review changed" ? CHANGED : NOT_CONFIRMED);
    }
  }, [again, put]);

  /** Undefined while the calendar is being read. */
  const of = (item: InboxItem) => (item.invitation && owner ? read.get(nameOf(item.box, item.invitation))?.view ?? (read.has(nameOf(item.box, item.invitation)) ? null : undefined) : null);
  return { of, act };
}
