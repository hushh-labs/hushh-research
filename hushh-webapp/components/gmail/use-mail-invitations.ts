"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { invitationResourceKey, loadInvitationResource } from "@/lib/calendar/calendar-invitations-resource";
import { answerOf, canUndo, submitInvitations, undoReply, type Result, type ReviewSession } from "@/lib/calendar/invitation-review";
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
  /** The owner's answer, or null while it waits for one. */
  answer: "accepted" | "declined" | "tentative" | null;
  /** What it overlaps, or why it cannot be accepted here. */
  note: string;
  canAccept: boolean;
  canUndo: boolean;
  busy: boolean;
};
type Found = { view: MailInvitation; event: CalendarInvitation; session: ReviewSession; result?: Result };
/** Null is an invitation the calendar does not have. */
type Read = ReadonlyMap<string, Found | null>;

const nameOf = ({ account, connection }: FollowupMailbox, invitation: string) => JSON.stringify([account, connection, invitation]);
const CHANGED = "This invitation changed, so nothing was sent. Check it and answer again.";
const NOT_CONFIRMED = "Calendar didn’t confirm your answer. Check the invitation before trying again.";

function viewOf(event: CalendarInvitation, complete: boolean): MailInvitation {
  const waiting = event.response_status === "needsAction";
  return {
    answer: waiting ? null : event.response_status as MailInvitation["answer"],
    note: !waiting ? "" : event.conflicts.length ? event.conflict_summary ?? "" : complete ? "" : "Some calendars couldn’t be checked",
    canAccept: complete, canUndo: false, busy: false,
  };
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
  return new Map(invitations.map((invitation) => {
    const same = data.events.filter((event) => event.mail_ref === invitation);
    const waiting = same.find((event) => event.response_status === "needsAction");
    const event = waiting ?? same[0];
    // A date of a series is only answered with its series, which is what the email asks about.
    const signed = !waiting || (waiting.can_respond && (!waiting.recurring_event_id || waiting.series_available) &&
      review?.rows.some((row) => row.ref === waiting.review_ref && row.revision === waiting.review_revision));
    return [nameOf(box, invitation), event && signed ? { event, view: viewOf(event, data.complete), session: session! } : null];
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
  const again = useCallback(async ({ box, invitation }: InboxItem) => {
    const found = await readBox(owner!, box, [invitation!], session.current, true).catch(() => null);
    if (!session.current()) return null;
    put(found ?? new Map([[nameOf(box, invitation!), null]]));
    return found?.get(nameOf(box, invitation!)) ?? null;
  }, [owner, put]);

  const act = useCallback(async (item: InboxItem, wants: InvitationAnswer | "undo") => {
    const key = nameOf(item.box, item.invitation!);
    let held = latest.current.get(key);
    if (!held || held.view.busy) return;
    const shown = held.view;
    // The row answers at once. What the calendar says replaces it.
    put(new Map([[key, { ...held, view: { ...shown, answer: wants === "undo" ? null : wants, canUndo: false, busy: true } }]]));
    const failed = async (text: string) => { failedNotice(text); await again(item); };
    try {
      if (wants === "undo") {
        const undone = await undoReply(held.session, held.result!);
        // A new answer needs a new signature, so the invitation is read again either way.
        return undone.status === "needsAction" ? void await again(item) : await failed("Couldn’t undo that. Check the invitation.");
      }
      if (reviewExpired(held.session.review, Date.now())) {
        const fresh = await again(item);
        // The owner answered what was on screen. If that is no longer so, they look again first.
        if (fresh?.event.review_revision !== held.event.review_revision) return failedNotice(CHANGED);
        held = fresh!;
      }
      const { event } = held;
      const [result] = await submitInvitations(held.session, [{ event, attempt: 0, choice: { response: wants, scope: event.recurring_event_id ? "series" : "instance", note: "" } }]);
      const answer = answerOf(result);
      if (!answer) return await failed(result?.status === "unknown" ? NOT_CONFIRMED : result?.status === "failed" ? "Your answer wasn’t saved. Try again." : CHANGED);
      put(new Map([[key, { ...held, result, view: { ...shown, answer, note: "", canUndo: canUndo(result), busy: false } }]]));
    } catch (error) {
      if (!session.current()) return;
      const reason = error instanceof Error ? error.message : "";
      await failed(reason === "Limited" ? "Too many answers at once. Wait a minute and try again."
        : reason === "Over" ? "This answer can’t be undone here any more. Change it in Calendar."
        : reason === "Review changed" ? CHANGED : NOT_CONFIRMED);
    }
  }, [again, put]);

  /** Undefined while the calendar is being read. */
  const of = (item: InboxItem) => (item.invitation && owner ? read.get(nameOf(item.box, item.invitation))?.view ?? (read.has(nameOf(item.box, item.invitation)) ? null : undefined) : null);
  return { of, act };
}
