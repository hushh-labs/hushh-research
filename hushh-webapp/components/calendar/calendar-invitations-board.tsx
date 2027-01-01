"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";
import { CalendarCompactAction } from "./calendar-compact-action";
import { CalendarLoading } from "./calendar-loading";
import { EmailMeetingRow, InvitationCard } from "./calendar-invitation-card";
import { AcceptSheet, DraftReplySheet, EmailMeetingSheet, OverlapSheet, SeriesReplySheet, WithdrawSheet } from "./calendar-invitation-sheets";
import { DeclineInvitationDialog, InvitationDetailDialog } from "./calendar-invitation-detail-dialog";
import { CalendarConnectorRequiredDialog } from "./calendar-connector-required-dialog";
import { ProposeDaySheet, ProposeTimeSheet, type Proposed } from "./calendar-proposal-sheet";
import { reviewProposal, sendProposal, type Proposal } from "@/lib/calendar/calendar-proposal-mail";
import { invitationDateParts } from "./calendar-invitation-detail";
import { CalendarDateField } from "./calendar-date-dialog";
import { calendarNativeDayControls, NativeCalendarLayer, useNativeCalendarEnabled, type CalendarNativeRow, type CalendarNativeSection } from "./native-calendar-workspace";
import presentationStyles from "./calendar-presentation.module.css";
import styles from "./calendar-invitations-board.module.css";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { coalescedInsightsRead } from "@/lib/calendar/calendar-insights-resource";
import { CacheService } from "@/lib/services/cache-service";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { calendarRefreshKey, notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { calendarEventPeople, invitationGuestAddress, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import { useInvitationGuests } from "@/lib/calendar/use-invitation-guests";
import { INVITATION_SNAPSHOT_TTL, invitationBoardKey, invitationWindow, pendingInvitationRead, type InvitationOffers, type InvitationSnapshot, type LoadedInvitations } from "@/lib/calendar/calendar-warm-reads";
import { bookingWindow, dismissEmailMeeting, readEmailMeetings, senderName, type EmailMeeting } from "@/lib/calendar/calendar-invitation-email";
import type { FollowupRequest } from "@/lib/services/calendar-followups-service";
import {
  GoogleCalendarError, type CalendarAttendanceResult, type CalendarAttendanceReview, type CalendarInvitation,
} from "@/lib/services/google-calendar-service";
import {
  invitationKey, readInvitationCheck, readInvitationDayView, readInvitationHolds, readInvitationOpenings, readInvitations, type InvitationWindow,
} from "@/lib/calendar/calendar-invitation-reads";
import {
  answerPrivately, answerTentative, confirmReview, declineWithoutEmail, draftEmail, MAIL_UNAVAILABLE, mailCannotSend, outcomeNotice, reviewAccept, sendEmailReply, withdrawOffer,
  type EmailPlan, type ReplyContext,
} from "@/lib/calendar/calendar-invitation-replies";
import {
  civilDate, compactRange, dayLabel, intervalOf, invitationStatus, occursOnDay, offerMode, offerRange, organizerFirstName, organizerName,
  type InvitationCheck, type InvitationClash, type InvitationHold, type InvitationOpening, type InvitationStatus,
} from "@/lib/calendar/calendar-invitation-model";
import { answerSeries, canAnswerSeries, reviewExpired, seriesFailure, seriesNotice, seriesReview } from "@/lib/calendar/invitation-series";
import type { Decision } from "@/lib/calendar/invitation-review";
import { shiftDate, todayIn } from "@/lib/calendar/calendar-schedule-model";
import { availabilityFor, type Availability } from "@/lib/calendar/calendar-invitation-availability";
import type { InvitationDayView } from "@/lib/calendar/calendar-invitation-day";

/** What one account's board says about the day on screen, for the page's hero banner. */
export type InvitationSummary = { accountId: string; date: string; needs: number; overlaps: number; ready: boolean; /** The day could not be read, so it is not known to be empty. */ failed: boolean; /** Everything this account lists for the day: replies needed, waiting, responded and email suggestions. */ total: number };

type Props = {
  getVaultOwnerToken?: () => string | null;
  userId: string; accountId?: string; accountEmail?: string | null; zone: string; now: number; getIdToken: () => Promise<string>;
  busy?: boolean; connectionRevision?: number; sharedDate?: string;
  /** The colour this account carries across Calendar (its dot in the switcher and on the timeline). */
  accountDot?: string;
  /** The page already shows "Needs your reply" with its Booking control, so the first list is not titled again. */
  hideNeedsTitle?: boolean;
  /** Reports how many invitations need a reply on the day on screen, and how many of those overlap the owner's calendars. */
  onSummary?: (summary: InvitationSummary) => void;
  onConnect: (access: "read" | "manage", includeCalendarList?: boolean) => void;
  /** Sign one of the owner's accounts in again, by its account id. Without it only this account can be offered. */
  onReconnectAccount?: (accountId: string) => void;
  /** Connect one more Google account, offered when a colleague's calendar needs their work account. */
  onAddAccount?: () => void;
  /** The signed-in owner's profile name, which signs the emails One drafts for them. */
  ownerName?: string | null;
  /** Open the Schedule on a day. */
  onSchedule: (date: string) => void; onBusyChange?: (busy: boolean) => void;
  /** Open the reviewed booking for a meeting an email suggested. Without it, suggestions are not shown. */
  onReviewFollowupMeeting?: (request: FollowupRequest, startAt: string, endAt: string, timeZone: string) => void;
  /** The owner's own addresses and their Connections' verified ones, already on this device. */
  knownPeople?: CalendarHusshPeople;
};

type Loaded = LoadedInvitations;
type Sheet =
  | { kind: "detail" | "overlaps" | "withdraw"; event: CalendarInvitation }
  /** Offering another time. `again` is the time it opens on: the card's suggestion, or what the owner had chosen. */
  | { kind: "suggest"; event: CalendarInvitation; again?: Proposed }
  | { kind: "accept"; event: CalendarInvitation; clashes: InvitationClash[]; unchecked: boolean; review?: CalendarAttendanceReview }
  /** A repeating invitation: every date, or only the next one. */
  | { kind: "series"; event: CalendarInvitation; response: "accepted" | "tentative" }
  | { kind: "decline"; event: CalendarInvitation; reason: string }
  | { kind: "draft"; event: CalendarInvitation; plan: EmailPlan }
  | { kind: "proposal"; event: CalendarInvitation; proposal: Proposal }
  | { kind: "mail_connector"; event: CalendarInvitation; reason: string }
  | { kind: "email"; meeting: EmailMeeting };

function needsFreshReview(sheet: Sheet | null): boolean {
  return sheet?.kind === "accept" || sheet?.kind === "series";
}

function sameInvitationTime(a: CalendarInvitation, b: CalendarInvitation): boolean {
  return (["start", "end"] as const).every(key =>
    a[key]?.dateTime === b[key]?.dateTime && a[key]?.date === b[key]?.date && a[key]?.timeZone === b[key]?.timeZone);
}

type Offers = InvitationOffers;
type Snapshot = InvitationSnapshot;
const CHECKS_AT_ONCE = 3;
const FINAL = ["accepted", "declined", "tentative"];

type AcceptFacts = { clashes: InvitationClash[]; unchecked: boolean };
/** What a check of one invitation's time found. No check, or a failed one, is never called free. */
function acceptFacts(entry: InvitationCheck | "failed" | undefined): AcceptFacts {
  return entry && entry !== "failed" ? { clashes: entry.clashes, unchecked: !entry.complete || (entry.state !== "free" && !entry.clashes.length) }
    : { clashes: [], unchecked: true };
}
/** The same facts from a shared account's accept review. */
function reviewFacts(review: CalendarAttendanceReview): AcceptFacts {
  return {
    clashes: (review.conflicts ?? []).map(clash => ({ title: clash.title, start: clash.start, end: clash.end, accountEmail: clash.account_email ?? null })),
    unchecked: !review.availability?.complete || review.availability.state === "unknown"
      || (review.availability.state === "busy" && !review.conflicts?.length) || Boolean(review.unchecked_calendars?.length),
  };
}

export function CalendarInvitationsBoard(props: Props) {
  const { userId, accountId = "default", accountEmail, zone, now, getIdToken, busy, accountDot, hideNeedsTitle, onSummary, onConnect, onReconnectAccount, onSchedule, onBusyChange, onReviewFollowupMeeting, knownPeople } = props;
  const nativeEnabled = useNativeCalendarEnabled();
  const today = todayIn(now, zone);
  // The day on screen. It starts on today and is kept through replies, refreshes and every sheet.
  const [ownDate, pinDate] = useState<string | null>(null);
  const setDate = (day: string) => pinDate(day === today ? null : day);
  const date = props.sharedDate ?? ownDate ?? today;
  // One read covers the next 60 days, so moving between those days is instant; the warm-up reads the same window.
  const window_ = useMemo<InvitationWindow>(() => invitationWindow(today, date, zone), [today, date, zone]);
  // A short-lived, memory-only snapshot: coming back to the tab shows what was read a moment ago
  // instead of a spinner, and a confirmed Calendar change drops it so the next read is live.
  const resourceKey = invitationBoardKey(userId, { accountId, accountEmail, zone, window: window_, connectionRevision: props.connectionRevision });
  const [seed] = useState(() => CacheService.getInstance().peek<Snapshot>(resourceKey)?.data ?? null);
  const [data, setData] = useState<Loaded | null>(seed?.data ?? null);
  const [offers, setOffers] = useState<Offers>(seed?.offers ?? { open: new Map(), offersEnabled: false });
  const [checks, setChecks] = useState<Record<string, InvitationCheck | "failed">>(seed?.checks ?? {});
  const [email, setEmail] = useState<EmailMeeting[]>(seed?.email ?? []);
  const [emailFailed, setEmailFailed] = useState(false);
  const [checkRun, setCheckRun] = useState(0);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(!seed);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => { setNotice(null); }, [sheet?.kind]);
  const [working, setWorking] = useState(false);
  // Who is free for each suggested time: one read of that day per invitation, run after the check that found the opening.
  const [dayViews, setDayViews] = useState<Record<string, InvitationDayView | "failed">>(seed?.dayViews ?? {});
  // The list this board read from the server itself. Only that may be stored: storing a copy again would make it look new.
  const readHere = useRef("");
  // Replies wait for that read; an older list on screen only paints.
  const held = working || loading || Boolean(busy);
  const flight = useRef(false), request = useRef(0), controller = useRef<AbortController | null>(null);
  const tokenGetter = useRef(getIdToken); tokenGetter.current = getIdToken;
  const nowRef = useRef(now); nowRef.current = now;

  const load = useCallback(async (force = false) => {
    controller.current?.abort();
    const abort = new AbortController(); controller.current = abort;
    const number = ++request.current, owner = snapshotValidatedAuthSessionOwner();
    const current = () => !abort.signal.aborted && number === request.current && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    setError(null);
    const readMail = (list: Loaded, token?: string) => {
      if (!onReviewFollowupMeeting || list.custody === "private") { setEmail([]); setEmailFailed(false); return; }
      void (async () => {
        const idToken = token ?? await tokenGetter.current();
        if (!current()) return;
        const found = await readEmailMeetings({ userId, accountId, idToken, zone, now: nowRef.current, signal: abort.signal });
        if (current()) { setEmail(found); setEmailFailed(false); }
      })().catch(() => { if (current()) { setEmail([]); setEmailFailed(true); } });
    };
    // Confirmations expire on refresh. Keep unfinished edits while the invitation is unchanged.
    setSheet(previous => needsFreshReview(previous) ? null : previous);
    const cached = CacheService.getInstance().peek<Snapshot>(resourceKey);
    if (!force && cached?.isFresh) {
      readHere.current = "";
      setData(cached.data.data);
      setOffers(cached.data.offers);
      setChecks(cached.data.checks);
      setDayViews(cached.data.dayViews ?? {});
      readMail(cached.data.data);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      // A background warm-up of this very read is already on its way: wait for it rather than ask twice.
      const warming = force ? null : pendingInvitationRead(resourceKey);
      if (warming) {
        await warming.catch(() => undefined);
        if (!current()) return;
        const warmed = CacheService.getInstance().peek<Snapshot>(resourceKey);
        if (warmed?.isFresh) {
          readHere.current = "";
          setData(warmed.data.data);
          setOffers(warmed.data.offers);
          setChecks(warmed.data.checks);
          setDayViews(warmed.data.dayViews ?? {});
          readMail(warmed.data.data);
          return;
        }
      }
      const firebaseIdToken = await tokenGetter.current();
      if (!current()) return;
      const auth = { firebaseIdToken, signal: abort.signal, isEffectCurrent: current };
      const [list, holds] = await Promise.all([
        readInvitations({ ...auth, ...window_, timeZone: zone, accountId, accountEmail }),
        // A hold that cannot be read is never invented: the invitation just shows as needing a reply.
        readInvitationHolds({ ...auth, accountId }).catch(() => ({ open: new Map<string, InvitationHold>(), offersEnabled: false })),
      ]);
      if (!current()) return;
      readHere.current = resourceKey;
      setData({ ...list, window: window_ }); setOffers(holds); setChecks({}); setDayViews({});
      readMail({ ...list, window: window_ }, firebaseIdToken);
    } catch (failure) {
      if (current()) { setData(null); setError(failure instanceof Error ? failure : new Error("Invitations could not be loaded.")); }
    } finally { if (current()) setLoading(false); }
  }, [window_, zone, accountId, accountEmail, resourceKey, userId, onReviewFollowupMeeting]);

  useEffect(() => { void load(); return () => { controller.current?.abort(); }; }, [load]);
  useEffect(() => CacheService.getInstance().subscribe(event => { if (event.type === "set" && event.key === calendarRefreshKey(userId)) void load(true); }), [userId, load]);
  useEffect(() => {
    if (readHere.current === resourceKey && data && data.window.startAt === window_.startAt && data.window.endAt === window_.endAt) {
      CacheService.getInstance().set<Snapshot>(resourceKey, { data, offers, checks, email, dayViews }, INVITATION_SNAPSHOT_TTL);
    }
  }, [resourceKey, data, offers, checks, email, dayViews, window_.startAt, window_.endAt]);

  const emailOf = data?.account_email || accountEmail;
  // Only real HUSSH profile photos; anyone without one gets their initials, never an invented face.
  // The hub matches guests to HUSSH profiles for a shared account. A private agent's guest list is
  // never sent to the hub, so its faces come from the owner's own Connections, matched on this device.
  const people = useMemo(() => calendarEventPeople(knownPeople ?? new Map(), data?.people, userId,
    { privateAgent: data?.custody === "private" }), [data?.custody, data?.people, knownPeople, userId]);
  const photoOf = (address: string | null | undefined) => (address && people.get(address.trim().toLowerCase())?.photoUrl) || null;
  // A Change tap or an early detail tap may arrive without a background check.
  const checkTime = useCallback(async (event: CalendarInvitation, signal: AbortSignal): Promise<InvitationCheck | "failed"> => {
    if (!data || signal.aborted) return "failed";
    const key = JSON.stringify(["invitation-check", resourceKey, data.custody, event.calendar_id, event.id, event.start, event.end]);
    try {
      return await coalescedInsightsRead(key, signal, async sharedSignal => {
        const firebaseIdToken = await tokenGetter.current();
        sharedSignal.throwIfAborted();
        return readInvitationCheck({
          firebaseIdToken, ...data.window, event, timeZone: zone, custody: data.custody,
          accountId, expectedAccountEmail: emailOf, signal: sharedSignal,
        });
      });
    } catch {
      return "failed";
    }
  }, [data, resourceKey, zone, accountId, emailOf]);

  // Check visible invitations that still need a reply, a few at a time, against every connected calendar.
  // Deduplicates concurrent decision checks per invitation+window and aborts cleanly on unmount/window change.
  useEffect(() => {
    if (!data) return;
    const wanted = data.events.filter(event => {
      const span = intervalOf(event.start, event.end);
      const inView = occursOnDay(event, date, zone);
      return event.response_status === "needsAction" && event.can_respond && span && span.start > nowRef.current && inView && !checks[invitationKey(event.calendar_id, event.id!)];
    });
    if (!wanted.length) return;
    const abort = new AbortController();
    const queue = [...wanted];
    const worker = async () => {
      for (let event = queue.shift(); event && !abort.signal.aborted; event = queue.shift()) {
        const key = invitationKey(event.calendar_id, event.id!);
        const value = await checkTime(event, abort.signal);
        if (!abort.signal.aborted) setChecks(previous => ({ ...previous, [key]: value }));
      }
    };
    void Promise.all(Array.from({ length: Math.min(CHECKS_AT_ONCE, queue.length) }, worker));
    return () => { abort.abort(); };
    // `checks` is read only to skip finished invitations; a result must not restart the queue.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, date, zone, checkRun, checkTime]);

  // Read the day of the first suggested time for each clashing invitation on screen, a few at a time. A person who
  // cannot be read stays Unknown; nothing is called free until it was read.
  useEffect(() => {
    if (!data) return;
    const wanted: { id: string; event: CalendarInvitation; day: string }[] = [];
    for (const event of data.events) {
      const entry = checks[invitationKey(event.calendar_id, event.id!)];
      const opening = entry && entry !== "failed" && entry.state === "busy" ? entry.openings[0] : undefined;
      if (!opening || !occursOnDay(event, date, zone)) continue;
      const day = civilDate(Date.parse(opening.start_at), zone);
      const id = `${invitationKey(event.calendar_id, event.id!)}:${day}`;
      if (!dayViews[id]) wanted.push({ id, event, day });
    }
    if (!wanted.length) return;
    const abort = new AbortController();
    const worker = async () => {
      while (!abort.signal.aborted) {
        const next = wanted.shift();
        if (!next) break;
        const { id, event, day } = next;
        let value: InvitationDayView | "failed";
        try {
          const token = await tokenGetter.current();
          if (abort.signal.aborted) return;
          value = await readInvitationDayView({
            firebaseIdToken: token, ...data.window, event, timeZone: zone,
            custody: data.custody, accountId, expectedAccountEmail: emailOf, date: day,
            signal: abort.signal,
          });
        } catch (err) {
          if (abort.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
          value = "failed";
        }
        if (!abort.signal.aborted) setDayViews(previous => ({ ...previous, [id]: value }));
      }
    };
    void Promise.all(Array.from({ length: Math.min(CHECKS_AT_ONCE, wanted.length) }, worker));
    return () => { abort.abort(); };
    // `dayViews` is read only to skip finished days; a result must not restart the queue.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, checks, date, zone, accountId, emailOf]);

  const rows = useMemo(() => (data?.events ?? []).map(event => {
    const key = invitationKey(event.calendar_id, event.id!);
    const entry = checks[key], check = entry && entry !== "failed" ? entry : null, hold = offers.open.get(key) ?? null;
    const status = invitationStatus({ reply: event.response_status, interval: intervalOf(event.start, event.end), now, check, hold });
    return { event, key, check, hold, failed: entry === "failed", status };
  }).sort((a, b) => (intervalOf(a.event.start, a.event.end)?.start ?? 0) - (intervalOf(b.event.start, b.event.end)?.start ?? 0)), [data, checks, offers, now]);

  // The cached window is wider than the selected civil day. Offers follow their original invitation.
  const dayRows = rows.filter(row => occursOnDay(row.event, date, zone));
  const needs = dayRows.filter(row => !row.hold && row.event.response_status === "needsAction");
  const waiting = dayRows.filter(row => row.status === "waiting" || (row.hold && row.status === "expired"));
  // A clash is what the card itself shows: the full check once it has landed, the list's own overlaps until then.
  const overlapCount = needs.filter(row => row.check ? row.check.state === "busy" : row.event.conflicts.length > 0).length;
  const responded = dayRows.filter(row => !row.hold && FINAL.includes(row.event.response_status));
  const waitingNames = new Set(waiting.map(row => organizerFirstName(row.event.organizer)));
  const waitingTitle = waitingNames.size === 1 ? `Waiting for ${[...waitingNames][0]}` : "Waiting for a reply";
  // Meetings an email suggested belong to the day they are suggested for.
  const dayEmail = email.filter(meeting => civilDate(Date.parse(meeting.startAt), zone) === date);
  const listResetKey = `${userId}:${accountId}:${date}`;
  const needsList = useLongList(needs.length, `${listResetKey}:needs`);
  const waitingList = useLongList(waiting.length, `${listResetKey}:waiting`);
  const respondedList = useLongList(responded.length, `${listResetKey}:responded`);
  const emailList = useLongList(dayEmail.length, `${listResetKey}:email`);
  // A window read for another day is still arriving: say so instead of calling the day empty.
  const reading = !data || data.window.startAt !== window_.startAt || data.window.endAt !== window_.endAt;
  // A revalidation of data already on screen is not "checking": the figures stay.
  const summaryReady = Boolean(error) || !reading;
  // Partial reads can report known invitations, but cannot establish that none are pending.
  const summaryFailed = Boolean(error || (data && (!data.complete || data.unreadable_calendars.length)));
  const needsCount = needs.length;
  const listedCount = dayRows.length + dayEmail.length;
  // Before paint: a count already on hand goes straight into the banner instead of after a "Checking" frame.
  useLayoutEffect(() => { onSummary?.({ accountId, date, needs: needsCount, overlaps: overlapCount, ready: summaryReady, failed: summaryFailed, total: listedCount }); }, [onSummary, accountId, date, needsCount, overlapCount, summaryReady, summaryFailed, listedCount]);

  const reply = useMemo<(event: CalendarInvitation) => ReplyContext>(() => (event) => ({
    event, custody: data?.custody ?? "shared", zone, startAt: data?.window.startAt ?? window_.startAt, endAt: data?.window.endAt ?? window_.endAt,
    accountId, expectedAccountEmail: emailOf, getIdToken: () => tokenGetter.current(), ownerName: props.ownerName,
  }), [data, zone, window_, accountId, emailOf, props.ownerName]);

  const run = async (work: () => Promise<void>) => {
    if (flight.current || loading) return;
    flight.current = true; setWorking(true); onBusyChange?.(true);
    try { await work(); }
    catch (failure) {
      if (failure instanceof GoogleCalendarError && failure.reasonCode === "calendar_invitation_already_responded") {
        setSheet(null);
        notifyCalendarChanged(userId);
      }
      const message = failure instanceof GoogleCalendarError || failure instanceof Error ? failure.message : "Calendar could not complete this request.";
      morphyToast.error(message, { className: presentationStyles.toast });
    } finally { flight.current = false; setWorking(false); onBusyChange?.(false); }
  };

  const finish = (result: CalendarAttendanceResult, event: CalendarInvitation) => {
    const notice = outcomeNotice(result, organizerFirstName(event.organizer));
    (notice.ok ? morphyToast.success : morphyToast.error)(notice.text, { className: presentationStyles.toast });
    if (FINAL.includes(result.calendar) || result.calendar === "unknown") { setSheet(null); notifyCalendarChanged(userId); }
  };

  const accept = (event: CalendarInvitation, confirmed?: { review?: CalendarAttendanceReview }) => run(async () => {
    const signal = controller.current?.signal;
    const owner = snapshotValidatedAuthSessionOwner();
    const current = () => !signal?.aborted && (!owner || isValidatedAuthSessionOwnerCurrent(owner));
    if (!signal || !current() || loading || !data?.events.includes(event)) return;
    const context = reply(event);
    if (context.custody === "private") {
      const key = invitationKey(event.calendar_id, event.id!);
      if (!confirmed) {
        const entry = checks[key] ?? await checkTime(event, signal);
        if (!current()) return;
        const facts = acceptFacts(entry);
        if (facts.unchecked || facts.clashes.length) { setSheet({ kind: "accept", event, ...facts }); return; }
      }
      try { finish(await answerPrivately(context, { response: "accepted", acceptConflicts: Boolean(confirmed) }), event); }
      catch (failure) {
        // The time was booked since it was last checked: ask again with the clash in view.
        if (failure instanceof GoogleCalendarError && failure.reasonCode === "calendar_conflict_unconfirmed") {
          const latest = await checkTime(event, signal);
          if (!current()) return;
          setChecks(previous => ({ ...previous, [key]: latest }));
          setSheet({ kind: "accept", event, ...acceptFacts(latest) });
          return;
        }
        throw failure;
      }
      return;
    }
    const review = confirmed?.review ?? await reviewAccept(context);
    if (!current()) return;
    const facts = reviewFacts(review);
    if (!confirmed && (facts.clashes.length || facts.unchecked)) { setSheet({ kind: "accept", event, ...facts, review }); return; }
    finish(await confirmReview(context, review, "rsvp"), event);
  });

  const review = useMemo(() => seriesReview(data?.review), [data?.review]);
  const isSeries = (event: CalendarInvitation) => canAnswerSeries(event, review);
  const hasStarted = (event: CalendarInvitation) => { const span = intervalOf(event.start, event.end); return Boolean(span && span.start <= now); };
  /** Answer more than one date of a repeating invitation at once. The list is read again after any outcome. */
  const answerAll = (event: CalendarInvitation, response: Decision, scope: "following" | "series", note = "") => run(async () => {
    if (!data || !review) return;
    const owner = snapshotValidatedAuthSessionOwner();
    let notice: { ok: boolean; text: string };
    let refreshed = false;
    if (reviewExpired(review, Date.now())) notice = { ok: false, text: "This list was out of date, so nothing was sent. Reply again." };
    else {
      try {
        const result = await answerSeries({
          owner: userId, custody: data.custody, getIdToken: () => tokenGetter.current(), account: accountId, zone: data.time_zone, start: data.start_at, end: data.end_at,
          review, current: () => !owner || isValidatedAuthSessionOwnerCurrent(owner),
        }, event, response, note, scope);
        refreshed = true;
        notice = seriesNotice(result.status, result.dates, data.time_zone);
      } catch (failure) { notice = { ok: false, text: seriesFailure(failure) }; }
    }
    (notice.ok ? morphyToast.success : morphyToast.error)(notice.text, { className: presentationStyles.toast });
    setSheet(null);
    if (!refreshed) void load(true);
  });
  const startAccept = (event: CalendarInvitation) => { if (isSeries(event)) setSheet({ kind: "series", event, response: "accepted" }); else void accept(event); };
  const startMaybe = (event: CalendarInvitation) => { if (isSeries(event)) setSheet({ kind: "series", event, response: "tentative" }); else void maybe(event); };
  /** Answer on Calendar only: the owner's reason goes on the response and no email is sent. */
  const decline = (event: CalendarInvitation, reason: string) => run(async () => { finish(await declineWithoutEmail(reply(event), reason), event); });
  /** Mark tentative (`Maybe`) on Calendar for this invitation's account. */
  const maybe = (event: CalendarInvitation) => run(async () => { finish(await answerTentative(reply(event)), event); });
  const draft = (event: CalendarInvitation, reason: string) => run(async () => {
    setNotice(null);
    try { setSheet({ kind: "draft", event, plan: await draftEmail(reply(event), { reason }) }); }
    catch (failure) {
      if (mailCannotSend(failure)) setSheet({ kind: "mail_connector", event, reason });
      else throw failure;
    }
  });
  const send = (event: CalendarInvitation, plan: EmailPlan, body: string) => run(async () => {
    try { finish(await sendEmailReply(reply(event), plan, body), event); }
    catch (failure) {
      if (mailCannotSend(failure)) setNotice(MAIL_UNAVAILABLE);
      else throw failure;
    }
  });
  const proposalContext = (event: CalendarInvitation) => {
    const snapshot = controller.current;
    return {
      ...reply(event), userId, getVaultOwnerToken: props.getVaultOwnerToken,
      isEffectCurrent: () => snapshot === controller.current && !snapshot?.signal.aborted,
    };
  };
  const propose = (event: CalendarInvitation, opening: InvitationOpening) => run(async () => {
    setNotice(null);
    const context = proposalContext(event);
    const proposal = await reviewProposal(context, opening);
    if (context.isEffectCurrent()) setSheet({ kind: "proposal", event, proposal });
  });
  const submitProposal = (event: CalendarInvitation, proposal: Proposal, body: string) => run(async () => {
    const problem = await sendProposal(proposalContext(event), proposal, body);
    if (problem) {
      setSheet({ kind: "proposal", event, proposal: { ...proposal, problem } });
      return;
    }
    setSheet(null);
    morphyToast.success(`Proposal sent to ${organizerFirstName(event.organizer)}.`, { className: presentationStyles.toast });
  });
  const withdraw = (event: CalendarInvitation, hold: InvitationHold) => run(async () => {
    await withdrawOffer(reply(event), hold.holdId);
    morphyToast.success(`Offer withdrawn. ${organizerFirstName(event.organizer)}’s original invitation still needs a reply.`, { className: presentationStyles.toast });
    setSheet(null); notifyCalendarChanged(userId);
  });

  /** Adding opens the existing reviewed booking, which checks every connected calendar before anything is booked. */
  const addEmailMeeting = (meeting: EmailMeeting, minutes: number) => {
    if (!onReviewFollowupMeeting) return;
    const window = bookingWindow(meeting, minutes);
    setSheet(null);
    onReviewFollowupMeeting(meeting.request, window.startAt, window.endAt, window.timeZone);
  };
  const dismissEmail = (meeting: EmailMeeting) => run(async () => {
    await dismissEmailMeeting({ userId, accountId, idToken: await tokenGetter.current(), meeting });
    setEmail(previous => previous.filter(item => item.key !== meeting.key));
    setSheet(null);
    morphyToast.success("Dismissed. It won’t come back.", { className: presentationStyles.toast });
  });

  const retryCheck = (key: string) => { setChecks(previous => { const next = { ...previous }; delete next[key]; return next; }); setCheckRun(value => value + 1); };
  const canOffer = Boolean(data);
  const recover = () => onConnect("manage", error instanceof GoogleCalendarError && error.reasonCode === "calendar_list_permission_required");
  // An account that needs signing in again: any of the owner's accounts where the page can do that, else this one.
  const reconnect = onReconnectAccount ?? ((id: string) => { if (id === accountId || id === "default") onConnect("manage"); });

  /** Who is free for the card's first suggested time, from the day read for it; null when there is no suggestion. */
  const availabilityOf = (row: typeof rows[number]): Availability | "loading" | "failed" | null => {
    const opening = row.check?.state === "busy" ? row.check.openings[0] : undefined;
    if (!opening) return null;
    const view = dayViews[`${row.key}:${civilDate(Date.parse(opening.start_at), zone)}`];
    if (!view) return "loading";
    if (view === "failed") return "failed";
    return availabilityFor(view, { start: Date.parse(opening.start_at), end: Date.parse(opening.end_at) });
  };
  const card = (row: typeof rows[number]) => <li key={row.key}><InvitationCard event={row.event} zone={zone} organizerPhoto={photoOf(row.event.organizer?.email)} organizerName={organizerName(row.event.organizer)} accountEmail={emailOf} status={row.status as InvitationStatus | null} check={row.check} checkFailed={row.failed} hold={row.hold} canOffer={canOffer} busy={held} dot={accountDot} availability={availabilityOf(row)}
    onSchedule={onSchedule} onDetail={() => setSheet({ kind: "detail", event: row.event })} onOverlaps={() => setSheet({ kind: "overlaps", event: row.event })} onRetry={() => retryCheck(row.key)}
    onOffer={opening => setSheet({ kind: "suggest", event: row.event, ...(opening ? { again: { opening } } : {}) })}
    onOpenDecline={() => setSheet({ kind: "decline", event: row.event, reason: "" })}
    series={isSeries(row.event)} onAccept={() => startAccept(row.event)} onMaybe={() => startMaybe(row.event)} onWithdraw={() => setSheet({ kind: "withdraw", event: row.event })} /></li>;
  const group = (title: string, items: typeof rows, extra?: React.ReactNode) => items.length ? <section className={styles.group} aria-label={title}>
    {title === "Needs your reply" && hideNeedsTitle ? null : <h2 className={styles.groupTitle}>{title}</h2>}
    <ul className={styles.list}>{items.map(card)}</ul>{extra}</section> : null;

  const sheetEvent = sheet && "event" in sheet ? sheet.event : null;
  const active = sheetEvent ? rows.find(({ key, event }) =>
    needsFreshReview(sheet) ? event === sheetEvent :
    key === invitationKey(sheetEvent.calendar_id, sheetEvent.id!) && sameInvitationTime(event, sheetEvent)
    && event.organizer?.email === sheetEvent.organizer?.email && event.can_respond === sheetEvent.can_respond
    && event.response_status === sheetEvent.response_status) : undefined;
  const guestEvent = useInvitationGuests({ event: sheet?.kind === "detail" || sheet?.kind === "suggest" ? active?.event ?? null : null,
    enabled: data?.custody === "private", zone, accountId, getIdToken });
  useEffect(() => { if (sheetEvent && !active) setSheet(null); }, [sheetEvent, active]);
  const sheetView = !sheet ? null : sheet.kind === "email" ? <EmailMeetingSheet meeting={sheet.meeting} zone={zone} busy={held} notice={null}
    onAdd={minutes => addEmailMeeting(sheet.meeting, minutes)} onDismiss={() => void dismissEmail(sheet.meeting)} onClose={() => { if (!working) setSheet(null); }} /> : !active ? null : (() => {
    const event = active.event, first = organizerFirstName(event.organizer), name = organizerName(event.organizer), span = intervalOf(event.start, event.end);
    const when = span ? `${dayLabel(span.start, zone)} · ${compactRange(span, zone)}` : "";
    const close = () => { if (!working) setSheet(null); };
    switch (sheet.kind) {
      case "detail": {
        const clashes = active?.check?.clashes?.length
          ? active.check.clashes
          : event.conflicts.map(clash => ({ title: clash.title, start: clash.start, end: clash.end }));
        const suggestedOpening = active?.check?.openings?.[0];
        return <InvitationDetailDialog
          photoFor={photoOf}
          event={guestEvent ?? event}
          zone={zone}
          accountEmail={emailOf}
          clashes={clashes}
          suggestedOpening={suggestedOpening}
          series={isSeries(event)}
          busy={held}
          onAccept={() => startAccept(event)}
          onDeclineNo={() => setSheet({ kind: "decline", event, reason: "" })}
          onMaybe={() => startMaybe(event)}
          onOfferTime={canOffer && offerMode(event) ? () => setSheet({ kind: "suggest", event, ...(suggestedOpening ? { again: { opening: suggestedOpening } } : {}) }) : undefined}
          onClose={close}
        />;
      }
      case "overlaps": return <OverlapSheet title={event.title} when={when} clashes={active?.check?.clashes ?? []} zone={zone} onClose={close} />;
      case "accept": return <AcceptSheet clashes={sheet.clashes} unchecked={sheet.unchecked} zone={zone} busy={held} onConfirm={() => void accept(event, sheet.review || sheet.clashes.length || sheet.unchecked ? { review: sheet.review } : undefined)} onClose={close} />;
      case "series": return <SeriesReplySheet event={event} response={sheet.response} incomplete={!data?.complete} started={hasStarted(event)} busy={held} onClose={close}
        onConfirm={scope => { if (scope !== "instance") void answerAll(event, sheet.response, scope); else void (sheet.response === "accepted" ? accept(event) : maybe(event)); }} />;
      case "decline": return <DeclineInvitationDialog event={event} organizer={name} accountEmail={emailOf} initial={sheet.reason} series={isSeries(event)} started={hasStarted(event)} busy={held} notice={notice}
        onDecline={(reason, scope) => void (scope !== "instance" ? answerAll(event, "declined", scope, reason) : decline(event, reason))}
        onDraftEmail={reason => void draft(event, reason)} onClose={close} />;
      case "mail_connector": return <CalendarConnectorRequiredDialog open connector="mail" secondaryLabel="Decline on Calendar only" secondaryBusy={held}
        onSecondaryAction={() => void decline(event, sheet.reason)} onClose={close} />;
      case "draft": return <DraftReplySheet draft={sheet.plan.draft} offer={false} organizerFirst={first} busy={held} notice={notice}
        onSend={body => void send(event, sheet.plan, body)}
        onBack={() => { setNotice(null); setSheet({ kind: "decline", event, reason: sheet.plan.reason }); }} onClose={close} />;
      case "proposal": return <DraftReplySheet draft={sheet.proposal.draft} offer organizerFirst={first} busy={held}
        problem={sheet.proposal.problem} notice={sheet.proposal.problem?.message ?? null}
        onRetry={() => void propose(event, sheet.proposal.opening)} onSend={body => void submitProposal(event, sheet.proposal, body)}
        onBack={() => { setNotice(null); setSheet({ kind: "suggest", event, again: { opening: sheet.proposal.opening } }); }} onClose={close} />;
      case "suggest": {
        // The day is read for the date the owner picks: suggested times and the owner's accounts across every
        // connected calendar, and the other people on the invitation as those accounts may see them. The original request
        // being free (or busy) does not decide whether there is anything to propose.
        const read = async () => ({ firebaseIdToken: await tokenGetter.current(), ...(data?.window ?? window_), event, timeZone: zone, custody: data?.custody ?? "shared" as const, accountId, expectedAccountEmail: emailOf });
        if (offerMode(event) === "day") return <ProposeDaySheet event={event} organizer={name} zone={zone} today={today} initial={sheet.again}
          loadDayView={async day => readInvitationDayView({ ...(await read()), date: day })} revision={props.connectionRevision} onReconnect={reconnect}
          busy={held} notice={notice} onSend={({ opening }) => void propose(event, opening)} onClose={close} />;
        return <ProposeTimeSheet event={event} organizer={name} zone={zone} today={today} now={now} initial={sheet.again}
          photoFor={(key, label) => photoOf(key === "you" ? emailOf : invitationGuestAddress(guestEvent ?? event, label))}
          loadOpenings={async day => readInvitationOpenings({ ...(await read()), date: day })} loadDayView={async day => readInvitationDayView({ ...(await read()), date: day })}
          onReconnect={reconnect} onAddAccount={props.onAddAccount} revision={props.connectionRevision} busy={held} notice={notice}
          onSend={({ opening }) => void propose(event, opening)} onClose={close} />;
      }
      case "withdraw": return active?.hold ? <WithdrawSheet organizerFirst={first} label={`${event.title} · ${dayLabel(Date.parse(active.hold.startAt), zone)} · ${offerRange({ start: Date.parse(active.hold.startAt), end: Date.parse(active.hold.endAt) }, zone)}`} busy={held} onWithdraw={() => void withdraw(event, active.hold!)} onClose={close} /> : null;
    }
  })();

  const failure = error ? <div role="alert" className={`${styles.problem} min-w-0 [overflow-wrap:anywhere]`}><p>{accountEmail ? `Invitations for ${accountEmail} could not be loaded.` : "Invitations could not be loaded."}</p><p className={styles.notice}>{error.message}</p>
    {error instanceof GoogleCalendarError && error.recovery !== "retry" ? <CalendarCompactAction disabled={busy} onClick={recover}>Allow Calendar access</CalendarCompactAction> : <CalendarCompactAction onClick={() => void load()}>Retry</CalendarCompactAction>}</div> : null;

  const content = <section className={styles.board} aria-label={props.sharedDate ? accountEmail || "Calendar invitations" : "Invitations"} aria-busy={loading}>
    <h1 className="sr-only">Invitations</h1>
    {failure ?? <>
      {/* The date on screen opens the same Choose date dialog as the Schedule's month. A shared date is drawn once by the page. */}
      {!props.sharedDate ? <div className={styles.dateNav}><CalendarDateField date={date} today={today} disabled={working || Boolean(busy)} onChange={setDate} /></div> : null}
      {!data || reading ? <CalendarLoading label="Invitations loading" /> : <>
        {data.unreadable_calendars.length ? <p className={styles.notice}>Some calendars allow only free/busy access. Their invitation details and conflicts could not be checked.</p> : null}
        {/* Under the page's shared date the page says "No invitations" once, for every account together. */}
        {!props.sharedDate && !dayRows.length && !needs.length && !waiting.length && !dayEmail.length ? <p className={styles.empty}>No invitations {date === today ? "today" : "on this day"}.</p> : null}
        {group("Needs your reply", needs.slice(0, needsList.count), <LongListEnd shown={needsList.count} hasMore={needsList.hasMore} onMore={needsList.showMore} />)}
        {group(waitingTitle, waiting.slice(0, waitingList.count), <LongListEnd shown={waitingList.count} hasMore={waitingList.hasMore} onMore={waitingList.showMore} />)}
        {group("Responded", responded.slice(0, respondedList.count), <LongListEnd shown={respondedList.count} hasMore={respondedList.hasMore} onMore={respondedList.showMore} />)}
        {dayEmail.length ? <section className={styles.group} aria-label="Found in email"><h2 className={`${styles.groupTitle} ${styles.mailTitle}`}>Found in email</h2>
          <ul className={styles.list}>{dayEmail.slice(0, emailList.count).map(meeting => <li key={meeting.key}><EmailMeetingRow meeting={meeting} zone={zone} onOpen={() => setSheet({ kind: "email", meeting })} /></li>)}</ul>
          <LongListEnd shown={emailList.count} hasMore={emailList.hasMore} onMore={emailList.showMore} /></section> : null}
        {emailFailed ? <p className={styles.notice} role="status">Meetings suggested by email couldn’t be checked right now.</p> : null}
      </>}
    </>}
    {sheetView}
  </section>;

  if (!nativeEnabled || props.sharedDate) return content;
  const sections: CalendarNativeSection[] = [];
  if (error) sections.push({ key: "invitation-error", rows: [{ key: "error", label: "Invitations could not be loaded.", detail: error.message }, error instanceof GoogleCalendarError && error.recovery !== "retry" ? { key: "access", label: "Allow Calendar access", enabled: !busy, web: true, run: recover } : { key: "retry", label: "Retry", run: () => load() }] });
  else if (!data || reading) sections.push(calendarNativeDayControls({ previous: () => setDate(shiftDate(date, -1)), today: () => setDate(today), next: () => setDate(shiftDate(date, 1)), enabled: !working }), { key: "invitation-loading", rows: [{ key: "loading", label: "Invitations loading", pending: true }] });
  else {
    sections.push(calendarNativeDayControls({ previous: () => setDate(shiftDate(date, -1)), today: () => setDate(today), next: () => setDate(shiftDate(date, 1)), enabled: !working }));
    const nativeRows = (items: typeof rows): CalendarNativeRow[] => items.map(row => {
      const parts = invitationDateParts(row.event, zone), name = organizerName(row.event.organizer), span = intervalOf(row.event.start, row.event.end);
      const label = row.event.response_status === "needsAction" ? (row.status === "waiting" ? "Waiting" : undefined) : row.event.response_status === "accepted" ? "Accepted" : row.event.response_status === "declined" ? "Declined" : "Maybe";
      return { key: `invitation:${row.key}`, label: row.event.title, detail: [span ? `${dayLabel(span.start, zone)} · ${compactRange(span, zone)}` : null, `From ${name}`].filter(Boolean).join("\n"),
        ...(label ? { trailing: label } : {}), calendarEvent: { ...parts, organizer: name, muted: row.event.response_status === "declined" }, enabled: !working, web: true, run: () => setSheet({ kind: "detail", event: row.event }) };
    });
    if (data.unreadable_calendars.length) sections.push({ key: "invitation-coverage", rows: [{ key: "coverage", label: "Some calendars allow only free/busy access. Their invitation details and conflicts could not be checked." }] });
    const add = (key: string, title: string, items: typeof rows, list: ReturnType<typeof useLongList>) => {
      if (!items.length) return;
      const pageRows = nativeRows(items.slice(0, list.count));
      if (list.hasMore) pageRows.push({ key: `${key}:more`, label: "Show more", run: list.showMore });
      sections.push({ key, title, layout: "cards", rows: pageRows });
    };
    add("invitation-needs", "Needs your reply", needs, needsList);
    add("invitation-waiting", waitingTitle, waiting, waitingList);
    add("invitation-responded", "Responded", responded, respondedList);
    if (dayEmail.length) {
      const emailRows: CalendarNativeRow[] = dayEmail.slice(0, emailList.count).map(meeting => ({
        key: `email:${meeting.key}`, label: meeting.request.title || meeting.subject, detail: [`${dayLabel(Date.parse(meeting.startAt), zone)}`, `From ${senderName(meeting.sender)}`].join("\n"),
        trailing: "Review", enabled: !working, web: true, run: () => setSheet({ kind: "email", meeting }),
      }));
      if (emailList.hasMore) emailRows.push({ key: "invitation-email:more", label: "Show more", run: emailList.showMore });
      sections.push({ key: "invitation-email", title: "Found in email", layout: "cards", rows: emailRows });
    }
    if (!dayRows.length && !waiting.length && !dayEmail.length) sections.push({ key: "invitation-empty", rows: [{ key: "empty", label: `No invitations ${date === today ? "today" : "on this day"}.` }] });
  }
  return <NativeCalendarLayer active title="Invitations" sections={sections} webChild={Boolean(sheet)} fallback={content} />;
}
