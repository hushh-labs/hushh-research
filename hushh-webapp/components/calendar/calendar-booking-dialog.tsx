"use client";

import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";
import { CalendarFollowupsService, FollowupRequestError } from "@/lib/services/calendar-followups-service";
import presentationStyles from "./calendar-presentation.module.css";
import { useEffect, useId, useMemo, useRef, useState, type FocusEvent, type MouseEvent, type PointerEvent } from "react";
import { Button } from "@/components/ui/button";
import { cancelGuestNote, NO_CANCEL_REASON } from "./calendar-cancel-copy";
import { CalendarGuestPicker, guestEmail } from "./calendar-guest-picker";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { trackEvent } from "@/lib/observability/client";
import type { EventResult } from "@/lib/observability/events";
import { AGENT_UPDATE_NEEDED, type CalendarBoardBookingInput, type CalendarBoardBookingReview } from "@/lib/calendar/calendar-board-booking";
import { openAgentUpdates } from "./calendar-agent-updates";
import { bookingInstant, bookingLocalFields, minutesOf, timeOfMinutes } from "@/lib/calendar/calendar-booking-time";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { verifiedCalendarAccountPhoto, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
import { meetingFamiliarity, withMetPeople } from "@/lib/calendar/calendar-met-people";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";
import { GoogleCalendarService, type CalendarExecution, type GoogleCalendarAccount, type CalendarOpening } from "@/lib/services/google-calendar-service";
import styles from "./calendar-booking-dialog.module.css";
import connectTypography from "@hushh/morphy/ui/connect-type-scale.module.css";
import { CalendarSelect } from "./calendar-select";
import { CalendarPersonAvatar } from "./calendar-person-avatar";
import type { ClashNote } from "@/lib/calendar/calendar-timeline-model";

export type BookingOpening = CalendarOpening & {
  accountId: string | null; scope: "account" | "all"; titleHint?: string; timeZoneHint?: string; followupRequest?: { id: string; revision: number }; reviewFirst?: boolean; change?: CalendarBoardBookingInput["change"];
  /** The time or reason was already chosen in the inspector: run the review as soon as this opens, then wait for the owner's confirmation. */
  autoReview?: boolean;
  /** An entry for the owner alone, like a date from an email: no guests and no place to ask for. */
  personal?: boolean;
  /** A cancellation reason the owner already wrote in the inspector. */
  cancelReason?: string;
  /** Guests besides the owner, when the inspector knows them. */
  guestCount?: number;
  /** What the meeting says now. Present when the owner is editing it, so only what they change is sent. */
  original?: { title: string; description: string; location: string; attendees: string[] };
};
type Draft = {
  accountId: string; title: string; date: string; time: string; end: string;
  timeZone: string; guests: string[]; description: string;
  meetingType: CalendarBoardBookingInput["meetingType"]; meetingLink: string; location: string; phone: string;
};

/** The length a new meeting opens with: the slot that was picked when it is a meeting's length, else 30 minutes. */
function openingMinutes(opening: BookingOpening): number {
  const minutes = Math.round((Date.parse(opening.end_at) - Date.parse(opening.start_at)) / 60_000);
  return opening.change || (minutes >= 5 && minutes <= 180) ? minutes : 30;
}

/** Midnight closes the day; an earlier end runs into the next one, for up to 12 hours. */
function lengthOf(draft: { time: string; end: string }): number {
  const start = minutesOf(draft.time), end = minutesOf(draft.end);
  if (start === null || end === null) return 0;
  if (end === 0) return 1440 - start;
  if (end > start) return end - start;
  const overnight = end < start ? end + 1440 - start : 0;
  return overnight <= 720 ? overnight : 0;
}

function initialDraft(opening: BookingOpening, timeZone: string): Draft {
  const local = bookingLocalFields(opening.start_at, timeZone);
  const original = opening.original;
  return {
    accountId: opening.accountId || "", title: original?.title ?? opening.titleHint ?? "", date: local.date, time: local.time,
    end: timeOfMinutes((minutesOf(local.time) ?? 0) + openingMinutes(opening)), timeZone: calendarTimeZone(timeZone),
    guests: original?.attendees ?? [], description: original?.description ?? "",
    // A call with no number adds nothing to the event, so it stays a plain entry.
    meetingType: opening.personal ? "phone" : "google_meet", meetingLink: "", location: original?.location ?? "", phone: "",
  };
}

/** Only the guests an edit adds or takes away, so one added elsewhere since is never dropped. */
function guestChanges(before: string[], after: string[]) {
  const had = new Set(before.map(email => email.toLowerCase())), has = new Set(after.map(email => email.toLowerCase()));
  const added = after.filter(email => !had.has(email.toLowerCase())), removed = before.filter(email => !has.has(email.toLowerCase()));
  return { ...(added.length ? { add_attendees: added } : {}), ...(removed.length ? { remove_attendees: removed } : {}) };
}

/** "Central Time": the zone's everyday name, the same all year. UTC and fixed offsets only have a long one. */
function zoneName(timeZone: string, at: Date): string {
  const named = (timeZoneName: "longGeneric" | "long") => new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName })
    .formatToParts(at).find(part => part.type === "timeZoneName")?.value ?? "";
  const name = named("longGeneric");
  return !name || name.startsWith("GMT") ? named("long") || timeZone : name;
}

export function CalendarBookingDialog({ opening, accounts, people, accountPeople, userId, token, getIdToken, timeZone, alternatives, privateOwner = false, clashFor, onClose, onConfirmed, onConflict, onRequireWrite }: {
  opening: BookingOpening;
  accounts: GoogleCalendarAccount[];
  people: CalendarHusshPeople;
  accountPeople: CalendarHusshPeople;
  userId: string;
  token: string | null;
  getIdToken?: () => Promise<string>;
  privateOwner?: boolean;
  timeZone: string;
  alternatives: CalendarOpening[];
  /** Meetings on any connected calendar that would overlap this slot, or null when that day is not loaded. */
  clashFor?: (slot: { start: number; end: number }, date: string, timeZone: string) => ClashNote[] | null;
  onClose: () => void;
  onConfirmed: (result: CalendarExecution, startAt: string, accountId: string, accountEmail: string) => void;
  onConflict: () => void;
  onRequireWrite: (accountId: string) => void;
}) {
  // With one account connected there is nothing to choose, so it shows in a fixed box.
  const connected = accounts.filter(item => item.connected);
  const only = connected.length === 1 ? connected[0]! : null;
  const [untouched] = useState(() => {
    const first = initialDraft(opening, timeZone);
    return first.accountId || !only ? first : { ...first, accountId: only.account_id };
  });
  const [draft, setDraft] = useState(untouched);
  const change = opening.change;
  const cancelling = change?.kind === "cancel";
  const original = change?.kind === "reschedule" ? opening.original : undefined;
  const title = cancelling ? "Cancel meeting" : original ? "Edit meeting" : change ? "Move meeting" : opening.personal ? "Add to calendar" : "Schedule meeting";
  const [reason, setReason] = useState(opening.cancelReason ?? "");
  const [review, setReview] = useState<{ value: CalendarBoardBookingReview; accountKey: string; token: string | null; epoch: ReturnType<typeof snapshotVaultSessionEpoch> } | null>(null);
  const [liveAlternatives, setLiveAlternatives] = useState<CalendarOpening[]>([]);
  // Review found a clash: one short line says so, in place of the live warning.
  const [clashed, setClashed] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [guestInput, setGuestInput] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const fieldId = useId();
  const account = accounts.find(item => item.account_id === draft.accountId);
  const accountEmail = account?.google_email || "Google account";
  const accountPhoto = verifiedCalendarAccountPhoto(account, accountEmail, accountPeople);
  const accountKey = accounts.map(item => `${item.account_id}:${item.google_email}:${item.connected}:${item.access_level}:${item.grant_generation}`).join("|");
  const liveContext = useRef({ accountKey, token, userId });
  liveContext.current = { accountKey, token, userId };
  const edit = (change: Partial<Draft>) => {
    setDraft(current => ({ ...current, ...change }));
    setReview(null);
    setLiveAlternatives([]);
    setClashed(false);
    if (!uncertain) setError(null);
  };
  // A moved or cancelled meeting keeps its own title, so only a new or edited one can be missing it.
  const titleMissing = (!change || Boolean(original)) && !draft.title.trim();
  const [titleTried, setTitleTried] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Leaving the title for another field counts; reaching for Close or Cancel does not.
  const leaveTitle = (event: FocusEvent<HTMLInputElement>) => {
    if (event.relatedTarget && bodyRef.current?.contains(event.relatedTarget)) setTitleTried(true);
  };
  // A disabled button gives no click of its own, so the press on it is what says the owner tried.
  const pressActions = (event: PointerEvent<HTMLDivElement>) => {
    if (titleMissing && !(event.target as HTMLElement).closest("button:not(:disabled)")) setTitleTried(true);
  };
  const mail = usePrivateMailSession();
  const mailLanes = mail?.owner === userId && mail.private === privateOwner ? mail.readableLanes : undefined;
  // A follow-up is booked through the shared hub, so a private agent's people are never offered for one.
  const offerMet = !(privateOwner && opening.followupRequest);
  const guestPeople = useMemo(() => offerMet ? withMetPeople(people, {
    ownerId: userId, lanes: mailLanes ?? [],
    own: [...accounts.map(item => item.google_email), ...(mailLanes ?? []).map(lane => lane.mailbox.email),
      ...[...accountPeople].flatMap(([email, person]) => person.userId === userId ? [email] : [])],
  }) : people, [offerMet, people, userId, mailLanes, accounts, accountPeople]);
  const [familiarity] = useState(() => meetingFamiliarity(userId, Date.now()));
  // Work the owner would lose. Once a write may have gone through there is nothing left to save here.
  const unsaved = !uncertain && (JSON.stringify(draft) !== JSON.stringify(untouched) ||
    Boolean(guestInput.trim()) || reason !== (opening.cancelReason ?? ""));
  const [discarding, setDiscarding] = useState(false);
  const discardFrom = useRef<HTMLElement | null>(null);
  const close = () => {
    if (busyRef.current || discarding) return;
    if (!unsaved) { onClose(); return; }
    discardFrom.current = document.activeElement as HTMLElement | null;
    setDiscarding(true);
  };
  useBackLayer(opening.personal ? ROUTES.GMAIL : ROUTES.CALENDAR, 2, () => { close(); return true; });

  const checkedAlternatives = alternatives.filter(window => {
    if (Date.parse(window.start_at) <= Date.now()) return false;
    try { return bookingLocalFields(window.start_at, draft.timeZone).date === draft.date; }
    catch { return false; }
  });
  // The slot the owner is typing, checked against every connected calendar the board already read.
  const liveClashes = (() => {
    if (!clashFor || change) return [];
    try {
      const zone = calendarTimeZone(draft.timeZone);
      const start = Date.parse(bookingInstant(draft.date, draft.time, zone));
      return clashFor({ start, end: start + lengthOf(draft) * 60_000 }, draft.date, zone) ?? [];
    } catch { return []; }
  })();
  // A new start keeps the length, so the end moves with it, even while the time is half typed.
  const meetingLength = useRef(lengthOf(draft));
  if (lengthOf(draft) > 0) meetingLength.current = lengthOf(draft);
  const chooseStart = (time: string) => {
    const from = minutesOf(time);
    edit(from === null ? { time } : { time, end: timeOfMinutes(from + Math.max(15, meetingLength.current)) });
  };
  // The whole box opens the time list, not only the small clock in it.
  const openTimeList = (event: MouseEvent<HTMLInputElement>) => {
    try { event.currentTarget.showPicker?.(); } catch { /* The clock button still opens it. */ }
  };
  // Both are "HH:MM", so they compare as text.
  const endsNextDay = draft.end !== "00:00" && draft.end < draft.time && lengthOf(draft) > 0;
  const displayTime = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: draft.timeZone });

  const schedule = async () => {
    if (busyRef.current || uncertain) return;
    const followup = opening.followupRequest;
    if ((!followup && !token && !privateOwner) || (followup && !getIdToken)) { setError(vaultUnlockPrompt("before scheduling a Calendar event.")); return; }
    if (!account?.connected || !account.google_email) { setError("Reconnect the selected Calendar account."); return; }
    if (account.access_level !== "manage") { setError("Allow scheduling on this Calendar account first. Nothing has been created."); return; }
    if (cancelling && /[\r\n]/.test(reason)) { setError("Write the reason on one line."); return; }
    if (titleMissing) { setTitleTried(true); return; }
    if (!draft.title.trim()) { setError("Enter a meeting title."); return; }
    if (draft.meetingType === "external_link" && !draft.meetingLink.trim()) { setError("Enter your existing meeting link."); return; }
    if (draft.meetingType === "in_person" && !draft.location.trim()) { setError("Enter the in-person location."); return; }
    const pendingGuest = guestInput.trim() ? guestEmail(guestInput) : null;
    if (guestInput.trim() && !pendingGuest) { setError("Enter a valid guest email address."); return; }
    const guests = pendingGuest ? [...new Set([...draft.guests, pendingGuest])] : draft.guests;
    if (pendingGuest) { setDraft(current => ({ ...current, guests })); setGuestInput(""); }
    // An edit that leaves the time alone keeps the meeting's own instants, however long it runs.
    const opened = original ? initialDraft(opening, timeZone) : null;
    const asOpened = cancelling || Boolean(opened && draft.date === opened.date && draft.time === opened.time &&
      draft.end === opened.end && draft.timeZone === opened.timeZone);
    let startAt: string;
    const nextZone = calendarTimeZone(draft.timeZone);
    try { startAt = asOpened ? opening.start_at : bookingInstant(draft.date, draft.time, nextZone); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Choose a valid time."); return; }
    // A moved meeting has no End box, so it keeps its own length.
    const minutes = asOpened || (change && !original) ? (Date.parse(opening.end_at) - Date.parse(opening.start_at)) / 60_000 : lengthOf(draft);
    if (minutes <= 0) { setError("End must be after start."); return; }
    const endAt = new Date(Date.parse(startAt) + minutes * 60_000).toISOString();
    // Only what changed is sent, so an edit never rewrites the fields the owner left alone.
    const edits = original ? {
      ...(draft.title.trim() !== original.title.trim() ? { title: draft.title.trim() } : {}),
      ...(draft.description.trim() !== original.description.trim() ? { description: draft.description.trim() } : {}),
      ...(draft.location.trim() !== original.location.trim() ? { location: draft.location.trim() } : {}),
      ...guestChanges(original.attendees, guests),
    } : undefined;
    const keepTime = Boolean(original) && Date.parse(startAt) === Date.parse(opening.start_at) && Date.parse(endAt) === Date.parse(opening.end_at);
    if (keepTime && !Object.keys(edits ?? {}).length) { setError("Nothing has changed."); return; }
    if (!cancelling && !keepTime && Date.parse(startAt) <= Date.now()) { setError("Choose a future time."); return; }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setClashed(false);
    const owner = snapshotValidatedAuthSessionOwner();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const current = () => mounted.current && (Boolean(followup) || isVaultSessionEpochCurrent(vaultEpoch)) &&
      (!owner || isValidatedAuthSessionOwnerCurrent(owner)) &&
      liveContext.current.accountKey === accountKey && (Boolean(followup) || liveContext.current.token === token) && liveContext.current.userId === userId;
    let observed = false;
    const observe = (result: EventResult) => {
      if (change || observed || !owner || owner.userId !== userId || !current() || !isVaultSessionEpochCurrent(vaultEpoch)) return;
      observed = true;
      trackEvent("one_calendar_action", { route_id: "one_calendar", action: "booking_create", result });
    };
    const flagUncertain = () => {
      if (!mounted.current) return;
      setUncertain(true);
      setError(change ? "Check Google Calendar before trying again. The change may already have been saved." : "Check Google Calendar before booking again. The event may have been created.");
    };
    let executing = false;
    try {
      const input: Omit<CalendarBoardBookingInput, "vaultOwnerToken"> = {
        userId, accountId: draft.accountId,
        checkedAccountIds: accounts.map(item => item.account_id), selectedDate: draft.date,
        title: draft.title.trim(), startAt, endAt, timeZone: nextZone,
        attendees: guests, description: draft.description.trim(), meetingType: draft.meetingType,
        meetingLink: draft.meetingType === "external_link" ? draft.meetingLink.trim() : "",
        location: opening.personal ? "" : draft.meetingType === "phone" ? (draft.phone.trim() || "Phone") : draft.meetingType === "in_person" ? draft.location.trim() : "",
        reviewFirst: opening.reviewFirst, change, cancelReason: cancelling ? reason.trim() || NO_CANCEL_REASON : undefined, edits, keepTime,
      };
      const idToken = followup ? await getIdToken!() : null;
      if (!current()) return;
      if (review && (review.accountKey !== accountKey || review.token !== token || !isVaultSessionEpochCurrent(review.epoch))) {
        setReview(null);
        setError("Calendar access changed. Review the meeting again.");
        return;
      }
      const proposed = review?.value ?? (followup
        ? await CalendarFollowupsService.reviewBooking(input, followup, idToken!)
        : await GoogleCalendarService.reviewBoardBooking({ ...input, vaultOwnerToken: token ?? "" }));
      if (!current()) return;
      if (proposed.plan.account_id !== draft.accountId ||
          (!cancelling && !keepTime && (Date.parse(proposed.plan.start_at) !== Date.parse(startAt) ||
          Date.parse(proposed.plan.end_at) !== Date.parse(endAt))) ||
          !(Date.parse(proposed.expires_at) > Date.now())) {
        observe("expected_error");
        setReview(null);
        setError("Calendar details changed. Review the meeting again.");
        return;
      }
      if (proposed.plan.board_conflicts?.length) {
        observe("expected_error");
        const [first, ...rest] = proposed.plan.board_conflicts;
        setClashed(true);
        setLiveAlternatives(proposed.alternatives ?? proposed.plan.alternatives ?? []);
        setError(`Busy: ${first!.title || "another meeting"}${accounts.length > 1 ? ` · ${first!.account_email}` : ""}${rest.length ? ` and ${rest.length} more` : ""}. Choose another time.`);
        onConflict();
        return;
      }
      if (!review && !followup && !original && (opening.reviewFirst || change)) {
        setReview({ value: proposed, accountKey, token, epoch: vaultEpoch });
        return;
      }
      if (followup && (!("review_token" in proposed) || typeof proposed.review_token !== "string" || !proposed.review_token)) {
        throw new Error("Calendar review was incomplete. Review the meeting again.");
      }
      executing = true;
      const result = followup && "review_token" in proposed
        ? await CalendarFollowupsService.executeBooking(userId, draft.accountId, followup, proposed.proposal_id, proposed.review_token as string, idToken!, current)
        : await GoogleCalendarService.executeProposal({
          vaultOwnerToken: token ?? "", userId, proposalId: proposed.proposal_id, accountId: draft.accountId, isEffectCurrent: current,
          ...(("review_contract" in proposed && proposed.review_contract === 1 ||
            "review_contract" in proposed.plan && [1, 2].includes(Number(proposed.plan.review_contract))) ? { reviewContract: 1 as const } : {}),
        });
      if (!current()) { flagUncertain(); return; }
      if (result.action !== (change?.kind ?? "create") || !result.event?.id) throw new Error("Calendar did not confirm the event.");
      if (typeof result.event.id === "string" && result.event.id.trim()) observe("success");
      onConfirmed(result, result.event.start?.dateTime || startAt, draft.accountId, account.google_email);
    } catch (failure) {
      if (!current()) {
        if (executing) flagUncertain();
        return;
      }
      const blockedFollowup = failure instanceof FollowupRequestError && ["request_changed", "mail_grant_changed", "monitor_changed", "selected_mail_permission_required", "monitoring_off", "calendar_availability_changed", "calendar_accounts_changed", "calendar_selection_changed", "calendar_destination_read_only", "calendar_permission_required"].includes(failure.code);
      const blockedBeforeWrite = blockedFollowup || failure instanceof GoogleCalendarError && [
        "calendar_availability_changed", "calendar_accounts_changed", "calendar_selection_changed",
        "calendar_destination_read_only", "calendar_permission_required", "calendar_review_version_required",
      ].includes(failure.reasonCode || "");
      if (executing && !blockedBeforeWrite) {
        flagUncertain();
      } else {
        // An unconfirmed post-write result is never a failed/confirmed booking.
        observe(blockedBeforeWrite ? "expected_error" : "error");
        setError(blockedFollowup ? "Calendar or follow-up details changed. Review the meeting and try again." : failure instanceof Error ? failure.message : "Couldn’t schedule the meeting. Try again.");
      }
      setReview(null);
      onConflict();
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  // An inspector Move or Cancel arrives with its answer already given: review it once, on open, and wait for the confirmation.
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!opening.autoReview || autoStarted.current) return;
    autoStarted.current = true;
    void scheduleRef.current();
  }, [opening.autoReview]);

  const chooseAlternative = (window: CalendarOpening) => {
    const local = bookingLocalFields(window.start_at, draft.timeZone);
    edit({ date: local.date, time: local.time, end: timeOfMinutes((minutesOf(local.time) ?? 0) + meetingLength.current) });
  };

  return <Dialog modal open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className={`${styles.dialog} ${presentationStyles.portal} ${connectTypography.surface}`} data-one-type-scale="16-14-12" data-connect-type-scale="page" onEscapeKeyDown={event => {
      // Escape closes an open guest list first, not the dialog around it.
      if (busy || (event.target as HTMLElement | null)?.getAttribute?.("aria-expanded") === "true") event.preventDefault();
    }} onInteractOutside={event => { if (busy) event.preventDefault(); }} onOpenAutoFocus={event => {
      // Mail fills the title in, and a phone's keyboard would cover the times the owner came to check.
      if (!opening.personal) return;
      event.preventDefault();
      (event.currentTarget as HTMLElement).focus();
    }}>
      <DialogHeader className={styles.header}><DialogTitle className={styles.title}>{title}</DialogTitle><DialogDescription>{original ? (draft.guests.length ? "Guests get an update." : "Change what you need.") : change ? draft.title : opening.personal ? "Check the date and time." : "Review the date, time and guests."}</DialogDescription></DialogHeader>
      <div ref={bodyRef} className={styles.body} data-calendar-booking-body aria-busy={busy}>
      <fieldset className={styles.fields} disabled={busy || Boolean(review)}>
        {cancelling ? <>
          {opening.cancelReason ? <p className={presentationStyles.support}>Reason: {opening.cancelReason}</p>
            : <label>Reason (optional)<Input autoFocus value={reason} onChange={event => setReason(event.target.value)} maxLength={240} placeholder="For you, shown in Insights" /></label>}
          <p className={presentationStyles.support}>{cancelGuestNote(opening.guestCount)}</p>
        </> : null}
        {!change || original ? <div className={styles.titleField}>
          <label>Title<Input autoFocus={!opening.personal} required maxLength={512} value={draft.title} onChange={event => { edit({ title: event.target.value }); setTitleTried(true); }} onBlur={leaveTitle} onKeyDown={event => { if (event.key === "Enter") setTitleTried(true); }}
            aria-invalid={titleMissing && titleTried ? true : undefined} aria-describedby={titleMissing && titleTried ? `${fieldId}-title-error` : undefined} placeholder="Project planning meeting" disabled={busy} /></label>
          {titleMissing && titleTried ? <p id={`${fieldId}-title-error`} className={styles.error} role="alert">Enter a meeting title.</p> : null}
        </div> : null}
        {!change && only && draft.accountId === only.account_id
          ? <label>Calendar<Textarea rows={1} className={styles.fixed} readOnly tabIndex={-1} onMouseDown={event => event.preventDefault()} value={accountEmail} /></label>
          : <>
            {!change && opening.scope === "all" ? <label>Calendar<CalendarSelect value={draft.accountId} onChange={event => edit({ accountId: event.target.value })} disabled={busy}>
              <option value="">Choose a writable account</option>
              {accounts.map(item => <option key={item.account_id} value={item.account_id}>{item.google_email || "Google account"}{item.access_level === "manage" ? "" : " · Allow scheduling"}</option>)}
            </CalendarSelect></label> : null}
            {account && (change || opening.scope !== "all") ? <p className={styles.accountIdentity}><CalendarPersonAvatar name={accountEmail} photoUrl={accountPhoto} source="hussh" /><span>{accountEmail}</span></p> : null}
          </>}
        {account && account.access_level !== "manage" ? <Button variant="outline" disabled={busy} onClick={() => onRequireWrite(account.account_id)}>Allow scheduling</Button> : null}
        {!cancelling ? <div className={styles.timeGrid}>
          <label>Date<Input type="date" value={draft.date} onChange={event => edit({ date: event.target.value })} disabled={busy} /></label>
          <label>Start<Input type="time" value={draft.time} onClick={openTimeList} onChange={event => chooseStart(event.target.value)} disabled={busy} /></label>
          {!change || original ? <label>End<Input type="time" value={draft.end} onClick={openTimeList} onChange={event => edit({ end: event.target.value })} disabled={busy} /></label> : null}
        </div> : null}
        {!cancelling ? <p className={presentationStyles.support}>{endsNextDay ? "Ends next day. " : ""}Times are in {zoneName(draft.timeZone, new Date(opening.start_at))}.</p> : null}
        {liveClashes.length && !clashed ? <p className={styles.clash} role="status" data-calendar-live-clash>{liveClashes.slice(0, 2).map(item => `Overlaps ${item.title}${item.accountEmail ? ` · ${item.accountEmail}` : ""}`).join(". ")}{liveClashes.length > 2 ? ` and ${liveClashes.length - 2} more` : ""}. Review will not book over it.</p> : null}
        {(!change || original) && !opening.personal ? <><div className={styles.guestField}>
          <label htmlFor={`${fieldId}-guest`}>Guests</label>
          <CalendarGuestPicker inputId={`${fieldId}-guest`} guests={draft.guests} onChange={guests => edit({ guests })} people={guestPeople} familiarity={familiarity} userId={userId} text={guestInput} onText={setGuestInput} disabled={busy || Boolean(review)} />
        </div>
        {!original && (draft.guests.length > 0 || guestEmail(guestInput)) ? <p className={presentationStyles.support}>Guests will receive an invitation.</p> : null}
        {original ? <label>Location<Input value={draft.location} onChange={event => edit({ location: event.target.value })} placeholder="Where to meet" disabled={busy} /></label> : <>
          <label>Where<CalendarSelect popoverSide="top" value={draft.meetingType} onChange={event => edit({ meetingType: event.target.value as Draft["meetingType"] })} disabled={busy}><option value="google_meet">Google Meet</option><option value="external_link">Existing Meet, Zoom, or Teams link</option><option value="phone">Phone</option><option value="in_person">In person</option></CalendarSelect></label>
          {draft.meetingType === "external_link" ? <label>Meeting link<Input type="url" value={draft.meetingLink} onChange={event => edit({ meetingLink: event.target.value })} placeholder="https://zoom.us/j/123456789" disabled={busy} /></label> : null}
          {draft.meetingType === "phone" ? <label>Phone number<Input type="tel" value={draft.phone} onChange={event => edit({ phone: event.target.value })} placeholder="+1 (555) 123-4567" disabled={busy} /></label> : null}
          {draft.meetingType === "in_person" ? <label>Location<Input value={draft.location} onChange={event => edit({ location: event.target.value })} placeholder="Where to meet" disabled={busy} /></label> : null}
        </>}
        <label>Description (optional)<Textarea className={styles.descriptionInput} rows={1} aria-label="Description" placeholder="Agenda or notes" maxLength={8000} value={draft.description} onChange={event => edit({ description: event.target.value })} disabled={busy} /></label></> : null}
      </fieldset>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {error === AGENT_UPDATE_NEEDED ? <div className={styles.alternatives}><Button variant="outline" onClick={() => { onClose(); openAgentUpdates(); }}>Update agent</Button></div> : null}
      {liveAlternatives.length ? <div className={styles.alternatives}>{liveAlternatives.slice(0, 3).map(window =>
        <Button key={window.start_at} variant="outline" onClick={() => chooseAlternative(window)} disabled={busy}>Use {displayTime(window.start_at)}</Button>
      )}</div> : null}
      {error && !uncertain && !liveAlternatives.length && !opening.reviewFirst && !change && checkedAlternatives.length ? <div className={styles.alternatives}><p>Other checked openings on {draft.date}</p>{checkedAlternatives.slice(0, 3).map(window => <Button key={`${window.start_at}:${window.end_at}`} variant="outline" onClick={() => chooseAlternative(window)} disabled={busy}>{displayTime(window.start_at)}</Button>)}</div> : null}
      </div>
      <div className={styles.actions} data-calendar-booking-actions data-personal={opening.personal || undefined} data-review-footer={!change && !opening.personal && !uncertain && Boolean(opening.reviewFirst) && !review ? "true" : undefined} data-schedule-meeting-footer={!change && !opening.personal && !uncertain && !opening.reviewFirst && !review ? "true" : undefined} onPointerDown={pressActions}>
        <Button variant="outline" onClick={close} disabled={busy}>{uncertain ? "Close" : "Cancel"}</Button>
        {review && !opening.cancelReason ? <Button variant="ghost" disabled={busy} onClick={() => setReview(null)}>Edit</Button> : null}
        <Button onClick={() => void schedule()} disabled={busy || uncertain || !draft.accountId || titleMissing}>
          {original ? (busy ? "Saving" : "Save") : busy ? (review ? (cancelling ? "Cancelling" : change ? "Moving" : opening.personal ? "Adding" : "Scheduling") : opening.reviewFirst || change ? "Checking Calendar" : "Scheduling") : review ? (cancelling ? "Confirm cancellation" : change ? "Confirm move" : opening.personal ? "Add to calendar" : "Confirm meeting") : opening.reviewFirst || change ? "Review" : title}
        </Button>
      </div>
      <AlertDialog open={discarding} onOpenChange={setDiscarding}>
        <AlertDialogContent size="sm" className={styles.discard} onCloseAutoFocus={event => {
          if (discardFrom.current?.isConnected) { event.preventDefault(); discardFrom.current.focus(); }
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>Discard your changes?</AlertDialogTitle>
            <AlertDialogDescription>What you entered here will not be saved.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={onClose}>Discard</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DialogContent>
  </Dialog>;
}
