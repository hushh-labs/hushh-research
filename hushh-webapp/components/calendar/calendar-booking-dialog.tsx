"use client";

import { vaultUnlockPrompt } from "@/lib/vault/vault-copy";
import { CalendarFollowupsService, FollowupRequestError } from "@/lib/services/calendar-followups-service";
import presentationStyles from "./calendar-presentation.module.css";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { trackEvent } from "@/lib/observability/client";
import type { EventResult } from "@/lib/observability/events";
import type { CalendarBoardBookingInput, CalendarBoardBookingReview } from "@/lib/calendar/calendar-board-booking";
import { bookingDefaultDuration, bookingInstant, bookingLocalFields } from "@/lib/calendar/calendar-booking-time";
import { GoogleCalendarError } from "@/lib/services/google-calendar-transport";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { calendarTimeZone } from "@/lib/calendar/calendar-time-zone";
import { verifiedCalendarAccountPhoto, type CalendarHusshPeople } from "@/lib/calendar/calendar-hussh-people";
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
};
type Draft = {
  accountId: string; title: string; date: string; time: string; duration: 15 | 30 | 45 | 60;
  timeZone: string; guests: string[]; description: string;
  meetingType: CalendarBoardBookingInput["meetingType"]; meetingLink: string; location: string;
};

function initialDraft(opening: BookingOpening, timeZone: string): Draft {
  const local = bookingLocalFields(opening.start_at, timeZone);
  return {
    accountId: opening.accountId || "", title: opening.titleHint || "", date: local.date, time: local.time,
    duration: bookingDefaultDuration(opening), timeZone: calendarTimeZone(timeZone), guests: [], description: "",
    // A call with no number adds nothing to the event, so it stays a plain entry.
    meetingType: opening.personal ? "phone" : "google_meet", meetingLink: "", location: "",
  };
}

function emailAddress(value: string) {
  const email = value.trim().toLowerCase();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) && email.length <= 320 ? email : null;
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
  const [draft, setDraft] = useState(() => initialDraft(opening, timeZone));
  const change = opening.change;
  const cancelling = change?.kind === "cancel";
  const title = cancelling ? "Cancel meeting" : change ? "Move meeting" : opening.personal ? "Add to calendar" : "Schedule meeting";
  const [reason, setReason] = useState(opening.cancelReason ?? "");
  const [review, setReview] = useState<{ value: CalendarBoardBookingReview; accountKey: string; token: string | null; epoch: ReturnType<typeof snapshotVaultSessionEpoch> } | null>(null);
  const [liveAlternatives, setLiveAlternatives] = useState<CalendarOpening[]>([]);
  const [conflicts, setConflicts] = useState<CalendarBoardBookingReview["plan"]["board_conflicts"]>([]);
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
  const contactsId = useId();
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
    setConflicts([]);
    if (!uncertain) setError(null);
  };
  const close = () => { if (!busyRef.current) onClose(); };
  useBackLayer(opening.personal ? ROUTES.GMAIL : ROUTES.CALENDAR, 2, () => { close(); return true; });

  const addGuest = () => {
    const email = emailAddress(guestInput);
    if (!email) { setError("Enter a valid guest email address."); return; }
    if (!draft.guests.includes(email)) edit({ guests: [...draft.guests, email] });
    setGuestInput("");
  };
  const contacts = [...people].filter(([, person]) => person.userId !== userId);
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
      return clashFor({ start, end: start + draft.duration * 60_000 }, draft.date, zone) ?? [];
    } catch { return []; }
  })();
  const displayTime = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: draft.timeZone });

  const schedule = async () => {
    if (busyRef.current || uncertain) return;
    const followup = opening.followupRequest;
    if ((!followup && !token && !privateOwner) || (followup && !getIdToken)) { setError(vaultUnlockPrompt("before scheduling a Calendar event.")); return; }
    if (!account?.connected || !account.google_email) { setError("Reconnect the selected Calendar account."); return; }
    if (account.access_level !== "manage") { setError("Allow scheduling on this Calendar account first. Nothing has been created."); return; }
    if (cancelling && (!reason.trim() || /[\r\n]/.test(reason))) { setError("Enter a one-line cancellation reason."); return; }
    if (!draft.title.trim()) { setError("Enter a meeting title."); return; }
    if (draft.meetingType === "external_link" && !draft.meetingLink.trim()) { setError("Enter your existing meeting link."); return; }
    if (draft.meetingType === "in_person" && !draft.location.trim()) { setError("Enter the in-person location."); return; }
    const pendingGuest = guestInput.trim() ? emailAddress(guestInput) : null;
    if (guestInput.trim() && !pendingGuest) { setError("Enter a valid guest email address."); return; }
    const guests = pendingGuest ? [...new Set([...draft.guests, pendingGuest])] : draft.guests;
    if (pendingGuest) { setDraft(current => ({ ...current, guests })); setGuestInput(""); }
    let startAt: string;
    const nextZone = calendarTimeZone(draft.timeZone);
    try { startAt = cancelling ? opening.start_at : bookingInstant(draft.date, draft.time, nextZone); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Choose a valid time."); return; }
    if (!cancelling && Date.parse(startAt) <= Date.now()) { setError("Choose a future time."); return; }
    const minutes = change ? (Date.parse(opening.end_at) - Date.parse(opening.start_at)) / 60_000 : draft.duration;
    const endAt = new Date(Date.parse(startAt) + minutes * 60_000).toISOString();
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setConflicts([]);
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
        location: opening.personal ? "" : draft.meetingType === "phone" ? "Phone" : draft.meetingType === "in_person" ? draft.location.trim() : "",
        reviewFirst: opening.reviewFirst, change, cancelReason: cancelling ? reason.trim() : undefined,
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
          (!cancelling && (Date.parse(proposed.plan.start_at) !== Date.parse(startAt) ||
          Date.parse(proposed.plan.end_at) !== Date.parse(endAt))) ||
          !(Date.parse(proposed.expires_at) > Date.now())) {
        observe("expected_error");
        setReview(null);
        setError("Calendar details changed. Review the meeting again.");
        return;
      }
      if (proposed.plan.board_conflicts.length) {
        observe("expected_error");
        setConflicts(proposed.plan.board_conflicts);
        setLiveAlternatives(proposed.alternatives ?? proposed.plan.alternatives ?? []);
        setError("This time overlaps a checked calendar. Choose another time.");
        onConflict();
        return;
      }
      if (!review && !followup && (opening.reviewFirst || change)) {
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
    edit({ date: local.date, time: local.time, duration: bookingDefaultDuration(window) });
  };

  return <Dialog modal open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className={`${styles.dialog} ${presentationStyles.portal} ${connectTypography.surface}`} data-one-type-scale="16-14-12" data-connect-type-scale="page" onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onInteractOutside={event => { if (busy) event.preventDefault(); }}>
      <DialogHeader className={styles.header}><DialogTitle className={styles.title}>{title}</DialogTitle><DialogDescription>{change ? draft.title : opening.personal ? "Check the date and time." : "Review the date, time and guests."}</DialogDescription></DialogHeader>
      <div className={styles.body} data-calendar-booking-body aria-busy={busy}>
      <fieldset className={styles.fields} disabled={busy || Boolean(review)}>
        {cancelling ? <label>Cancellation reason<Input autoFocus value={reason} onChange={event => setReason(event.target.value)} maxLength={240} required /></label> : null}
        {!change ? <label>Title<Input autoFocus required maxLength={512} value={draft.title} onChange={event => edit({ title: event.target.value })} placeholder="Project planning meeting" disabled={busy} /></label> : null}
        {!change && opening.scope === "all" ? <label>Calendar account and destination<CalendarSelect value={draft.accountId} onChange={event => edit({ accountId: event.target.value })} disabled={busy}>
          <option value="">Choose a writable account</option>
          {accounts.map(item => <option key={item.account_id} value={item.account_id}>{item.google_email || "Google account"}{item.access_level === "manage" ? "" : " · Allow scheduling"}</option>)}
        </CalendarSelect></label> : null}
        {account ? <p className={styles.accountIdentity}><CalendarPersonAvatar name={accountEmail} photoUrl={accountPhoto} source="hussh" /><span>{accountEmail}</span></p> : null}
        {account && account.access_level !== "manage" ? <Button variant="outline" disabled={busy} onClick={() => onRequireWrite(account.account_id)}>Allow scheduling</Button> : null}
        {!cancelling ? <div className={styles.timeGrid}><label>Date<Input type="date" value={draft.date} onChange={event => edit({ date: event.target.value })} disabled={busy} /></label><label>Start<Input type="time" value={draft.time} onChange={event => edit({ time: event.target.value })} disabled={busy} /></label>{!change ? <label>Duration<CalendarSelect value={draft.duration} onChange={event => edit({ duration: Number(event.target.value) as Draft["duration"] })} disabled={busy}><option value={15}>15 min</option><option value={30}>30 min</option><option value={45}>45 min</option><option value={60}>60 min</option></CalendarSelect></label> : null}</div> : null}
        {liveClashes.length ? <p className={styles.clash} role="status" data-calendar-live-clash>{liveClashes.slice(0, 2).map(item => `Overlaps ${item.title}${item.accountEmail ? ` · ${item.accountEmail}` : ""}`).join(". ")}{liveClashes.length > 2 ? ` and ${liveClashes.length - 2} more` : ""}. Review will not book over it.</p> : null}
        {!change && !opening.personal ? <><div className={styles.guestField}>
          <label htmlFor={`${contactsId}-guest`}>Guests</label>
          <div className={styles.guestEntry}><Input id={`${contactsId}-guest`} type="email" list={contactsId} value={guestInput} onChange={event => setGuestInput(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); addGuest(); } }} placeholder="name@example.com" disabled={busy} /><Button type="button" variant="outline" onClick={addGuest} disabled={busy}>Add</Button></div>
        </div>
        <datalist id={contactsId}>{contacts.map(([email, person]) => <option key={email} value={email} label={person.displayName || email} />)}</datalist>
        {draft.guests.length ? <ul className={styles.guests}>{draft.guests.map(email => <li key={email}><span>{email}</span><button type="button" aria-label={`Remove ${email}`} disabled={busy} onClick={() => edit({ guests: draft.guests.filter(value => value !== email) })}>×</button></li>)}</ul> : null}
        {draft.guests.length > 0 || emailAddress(guestInput) ? <p className={presentationStyles.support}>Guests will receive an invitation.</p> : null}
        <label>Where<CalendarSelect value={draft.meetingType} onChange={event => edit({ meetingType: event.target.value as Draft["meetingType"] })} disabled={busy}><option value="google_meet">Google Meet</option><option value="external_link">Existing Meet, Zoom, or Teams link</option><option value="phone">Phone</option><option value="in_person">In person</option></CalendarSelect></label>
        {draft.meetingType === "external_link" ? <label>Meeting link<Input type="url" value={draft.meetingLink} onChange={event => edit({ meetingLink: event.target.value })} placeholder="https://zoom.us/j/123456789" disabled={busy} /></label> : null}
        {draft.meetingType === "in_person" ? <label>Location<Input value={draft.location} onChange={event => edit({ location: event.target.value })} placeholder="Where to meet" disabled={busy} /></label> : null}
        <details className={styles.description}><summary>Description (optional)</summary><Textarea maxLength={8000} value={draft.description} onChange={event => edit({ description: event.target.value })} disabled={busy} /></details></> : null}
      </fieldset>
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {conflicts.length ? <div className={styles.alternatives}><strong>From One</strong><ul className={styles.conflicts}>
        {conflicts.map((item, index) => <li key={`${item.account_id}:${index}`}>{item.title || "Busy"} · {item.account_email} · {displayTime(item.start_at)}</li>)}
      </ul></div> : null}
      {liveAlternatives.length ? <div className={styles.alternatives}>{liveAlternatives.slice(0, 3).map(window =>
        <Button key={window.start_at} variant="outline" onClick={() => chooseAlternative(window)} disabled={busy}>Use {displayTime(window.start_at)}</Button>
      )}</div> : null}
      {error && !uncertain && !liveAlternatives.length && !opening.reviewFirst && !change && checkedAlternatives.length ? <div className={styles.alternatives}><p>Other checked openings on {draft.date}</p>{checkedAlternatives.slice(0, 3).map(window => <Button key={`${window.start_at}:${window.end_at}`} variant="outline" onClick={() => chooseAlternative(window)} disabled={busy}>{displayTime(window.start_at)}</Button>)}</div> : null}
      </div>
      <div className={styles.actions} data-calendar-booking-actions>
        <Button variant="outline" onClick={close} disabled={busy}>{uncertain ? "Close" : "Cancel"}</Button>
        {review ? <Button variant="ghost" disabled={busy} onClick={() => setReview(null)}>Edit</Button> : null}
        <Button onClick={() => void schedule()} disabled={busy || uncertain || !draft.accountId}>
          {busy ? (review ? (cancelling ? "Cancelling…" : change ? "Moving…" : opening.personal ? "Adding…" : "Scheduling…") : opening.reviewFirst || change ? "Checking Calendar…" : "Scheduling…") : review ? (cancelling ? "Confirm cancellation" : change ? "Confirm move" : opening.personal ? "Add to calendar" : "Confirm meeting") : opening.reviewFirst || change ? "Review" : title}
        </Button>
      </div>
    </DialogContent>
  </Dialog>;
}
