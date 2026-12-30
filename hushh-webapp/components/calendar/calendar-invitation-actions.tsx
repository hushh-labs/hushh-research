"use client";

import type { CalendarAttendanceHandoff } from "@/lib/calendar/calendar-invitation-handoff";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CalendarClock, CheckCircle, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { CalendarCompactAction } from "./calendar-compact-action";
import presentationStyles from "./calendar-presentation.module.css";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { userSafeToastErrorMessage } from "@/lib/services/owner-pod-crypto";
import { isFinalInvitationResponse } from "@/lib/calendar/calendar-event-status";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { MAX_CALENDAR_DECLINE_REASON_LENGTH, sameCalendarInvitationOccurrence } from "@/lib/calendar/calendar-recipient-copy";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { GoogleCalendarService, GoogleCalendarError, type CalendarAttendanceResult, type CalendarAttendanceReview, type CalendarInvitation } from "@/lib/services/google-calendar-service";
import { calendarDate, eventTime, shiftCalendarDate, timeRangeLabel } from "./calendar-schedule-presentation";
import { CalendarInvitationAvailabilityNotice } from "./calendar-invitation-availability";
import styles from "./calendar-invitations.module.css";

export type InvitationTerms = { date?: string; startTime?: string; endTime?: string; durationMinutes?: number; message?: string };
export type InvitationDecision = "view" | "accepted" | "declined" | "tentative" | "offer_times";
export function attendanceResultMessage(result: CalendarAttendanceResult) {
  const calendar = result.calendar === "accepted" ? "Your invitation was accepted." : result.calendar === "declined" ? "Your attendance was declined." : result.calendar === "tentative" ? "Your response is tentative." : result.calendar === "unknown" ? "Calendar response could not be confirmed. Check the invitation before trying again." : "Your Calendar response was not updated.";
  const mail = result.email === "sent" ? "Your email was sent to the organizer." : result.email === "failed" ? "The organizer's email was not sent." : result.email === "unknown" ? "Email delivery could not be confirmed. Check Sent Mail before trying again." : result.calendar === "declined" ? "The organizer email was not sent." : "";
  return [calendar, result.calendar_error, mail, result.email_error, holdResultMessage(result.hold)].filter(Boolean).join(" ");
}

/** Say what happened to the time that was held, never more than Calendar confirmed. */
export function holdResultMessage(hold: CalendarAttendanceResult["hold"]) {
  if (!hold) return "";
  if (hold.state === "active") return `That time is held privately on your calendar until ${new Date(hold.expires_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}. Nobody was notified.`;
  if (hold.state === "failed") return "The time could not be held.";
  if (hold.state === "released" || hold.state === "expired" || hold.state === "confirmed") return "The hold on that time has been removed.";
  return "The hold on that time could not be confirmed. Check your calendar.";
}

type Props = {
  event: CalendarInvitation; userId: string; token: string | null; zone: string; getIdToken: () => Promise<string>;
  workspaceLayout?: boolean;
  accountId?: string;
  expectedAccountEmail?: string | null; onBusyChange?: (busy: boolean) => void;
  onSend?: (handoff: CalendarAttendanceHandoff) => void;
  initialTerms?: InvitationTerms; initialDecision?: InvitationDecision; onOfferTimes?: () => void; onResult?: (result: CalendarAttendanceResult) => void;
  onConnect: (access: "read" | "manage", includeCalendarList?: boolean) => void; onMailConnect?: () => void;
};

/** Page and Chat use this exact review/confirmation flow. Tokens stay in React memory. */
export function CalendarInvitationActions({ event, userId, token, zone, getIdToken, workspaceLayout = false, accountId = "default", initialDecision = "view", initialTerms, expectedAccountEmail, onBusyChange, onOfferTimes, onSend, onResult, onConnect, onMailConnect }: Props) {
  const [decision, setDecision] = useState<InvitationDecision>(initialDecision);
  const [date, setDate] = useState(() => initialTerms?.date || shiftCalendarDate(calendarDate(Date.now(), zone), 1));
  const [startTime, setStartTime] = useState(initialTerms?.startTime || "09:00"), [endTime, setEndTime] = useState(initialTerms?.endTime || "17:00");
  const [message, setMessage] = useState(initialTerms?.message || "");
  // Reserve the offered time until the organizer answers. Private, no guests, removed automatically.
  const [hold, setHold] = useState(true);
  const [releasing, setReleasing] = useState(false);
  const [review, setReview] = useState<CalendarAttendanceReview | null>(null);
  const [result, setResult] = useState<CalendarAttendanceResult | null>(null);
  const [responseCommitted, setResponseCommitted] = useState(false);
  const [markedMaybe, setMarkedMaybe] = useState(false);
  const [failure, setFailure] = useState<GoogleCalendarError | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewRequired, setReviewRequired] = useState(false);
  const busyCallback = useRef(onBusyChange); busyCallback.current = onBusyChange;
  const handedOff = useRef(false);
  const reviewTransport = useRef<"rsvp" | "workspace" | "vault">("rsvp");
  const flight = useRef(false), lifetime = useRef({ current: 0 });
  useEffect(() => { const scope = lifetime.current; scope.current++; return () => { scope.current++; busyCallback.current?.(false); }; }, []);
  const duration = event.start?.dateTime && event.end?.dateTime ? Math.round((Date.parse(event.end.dateTime) - Date.parse(event.start.dateTime)) / 60000) : 30;
  const offer = decision === "offer_times";
  const run = async (work: (current: () => boolean) => Promise<void>, needsVault = false) => {
    if (flight.current || handedOff.current) return;
    const epoch = snapshotVaultSessionEpoch(), owner = snapshotValidatedAuthSessionOwner(), mounted = lifetime.current.current;
    const current = () => mounted === lifetime.current.current &&
      (!owner || isValidatedAuthSessionOwnerCurrent(owner)) &&
      (!needsVault || isVaultSessionEpochCurrent(epoch));
    flight.current = true; setBusy(true); busyCallback.current?.(true); setFailure(null);
    try { await work(current); }
    catch (error) {
      if (current()) {
        const failure = error instanceof GoogleCalendarError ? error : new GoogleCalendarError("Calendar could not complete this request. Please try again.", null, 503);
        if (failure.reasonCode === "calendar_invitation_already_responded") {
          setResponseCommitted(true);
          notifyCalendarChanged(userId);
        }
        setFailure(failure);
        if (failure.reasonCode === "calendar_review_expired") { setReview(null); setReviewRequired(true); }
        // A row action uses the shared transient feedback owner.
        morphyToast.error(
          userSafeToastErrorMessage(
            failure,
            "Calendar could not complete this request. Please try again.",
          ),
          { className: presentationStyles.toast },
        );
      }
    } finally { flight.current = false; if (current() && !handedOff.current) { setBusy(false); busyCallback.current?.(false); } }
  };
  const prepare = (next: InvitationDecision, send = false) => {
    const transport = !workspaceLayout ? "vault" : next === "offer_times" || send ? "workspace" : "rsvp";
    const needsVault = transport === "vault";
    return run(async current => {
    setDecision(next); setReview(null); setResult(null);
    if (needsVault && !token) throw new GoogleCalendarError("Unlock your vault to send an organizer email.", "calendar_owner_required", 401);
    const firebaseIdToken = await getIdToken();
    if (!current()) return;
    const clockMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const proposedEndTime = endTime === "00:00" ? "24:00" : endTime;
    const outgoingMessage = message;
    const responseStatus = next === "tentative" || next === "accepted" ? next : "declined" as const;
    const mailReview = {
      firebaseIdToken, eventId: event.id, calendarId: event.calendar_id, accountId,
      expectedAccountEmail: expectedAccountEmail || undefined,
      responseStatus,
      offerTimes: next === "offer_times", exactTime: next === "offer_times", ...(next === "offer_times" && hold ? { hold: true } : {}),
      sendMessage: next === "declined" || next === "offer_times",
      message: outgoingMessage, composeMessage: send, date, timeZone: zone, startTime, endTime: proposedEndTime,
      // The owner's own words are also kept with the RSVP so every copy of the meeting can explain the decline.
      ...((next === "declined" || next === "offer_times") && send ? { declineReason: message.trim() } : {}),
      // The service derives elapsed duration in the selected zone, including DST.
      durationMinutes: next === "offer_times" ? Math.max(1, clockMinutes(proposedEndTime) - clockMinutes(startTime)) : Math.max(1, Math.min(1440, duration)),
      isEffectCurrent: current,
    };
    const prepared = transport === "vault"
      ? await GoogleCalendarService.reviewAttendance({ ...mailReview, vaultOwnerToken: token! })
      : transport === "workspace"
        ? await GoogleCalendarService.reviewWorkspaceAttendance(mailReview)
        : await GoogleCalendarService.reviewRsvp({
      firebaseIdToken, eventId: event.id, calendarId: event.calendar_id, accountId,
      expectedAccountEmail: expectedAccountEmail || undefined,
      responseStatus, timeZone: zone,
      isEffectCurrent: current,
    });
    if (!current()) return;
    if (send && !prepared.recipient) throw new GoogleCalendarError("The organizer email could not be prepared. Nothing was sent. Try again after updating Calendar.", "calendar_mail_review_required", 409);
    if (send && !sameCalendarInvitationOccurrence(event, prepared)) {
      throw new GoogleCalendarError("This invitation changed while the email was prepared. Refresh Calendar and review it again; nothing was sent.", "calendar_event_changed", 409);
    }
    if (send && prepared.unchecked_calendars?.length) throw new GoogleCalendarError("Some calendars could not be checked. Try again before sending this proposal.", "calendar_coverage_incomplete", 409);
    reviewTransport.current = transport;
    if (!send || prepared.conflicts?.length) setReview(prepared);
    if (send && prepared.recipient?.toLowerCase() === event.organizer?.email?.toLowerCase() && !prepared.conflicts?.length && !prepared.unchecked_calendars?.length) await execute(prepared, current);
    }, needsVault);
  };
  const execute = async (review: CalendarAttendanceReview, current: () => boolean) => {
    if (reviewTransport.current === "vault" && !token) throw new GoogleCalendarError("Unlock your vault to send an organizer email.", "calendar_owner_required", 401);
    const firebaseIdToken = await getIdToken();
    if (!current()) return;
    const epoch = snapshotVaultSessionEpoch();
    const confirmation = reviewTransport.current === "vault"
      ? GoogleCalendarService.confirmAttendance({ firebaseIdToken, vaultOwnerToken: token!, accountId, reviewId: review.review_id, reviewToken: review.review_token, isEffectCurrent: onSend ? () => isVaultSessionEpochCurrent(epoch) : current })
      : reviewTransport.current === "workspace"
        ? GoogleCalendarService.confirmWorkspaceAttendance({ firebaseIdToken, accountId, reviewId: review.review_id, reviewToken: review.review_token, isEffectCurrent: current })
        : GoogleCalendarService.confirmRsvp({ firebaseIdToken, accountId, reviewId: review.review_id, reviewToken: review.review_token, isEffectCurrent: current });
    if (onSend && review.recipient) {
      const outcome = confirmation.then(result => {
        if (isVaultSessionEpochCurrent(epoch) && ["accepted", "declined", "tentative"].includes(result.calendar)) notifyCalendarChanged(userId);
        return { result };
      }).catch(error => ({ error: userSafeToastErrorMessage(error, "The response could not be confirmed. Check Calendar and Sent Mail before retrying.") }));
      handedOff.current = true;
      onSend({ ownerId: userId, epoch, title: review.title, recipient: review.recipient, outcome });
      return;
    }
    // Settlement owns the feedback; the inline result retains partial outcomes.
    const feedback = confirmation.then(response => {
      if (["failed", "unknown"].includes(response.calendar) || ["failed", "unknown"].includes(response.email)) throw new Error(attendanceResultMessage(response));
      return response;
    });
    morphyToast.promise(feedback, { className: presentationStyles.toast, loading: "Updating your invitation…", success: response => attendanceResultMessage(response), error: error => userSafeToastErrorMessage(error, "Your response could not be confirmed.") });
    const response = await confirmation;
    if (!current()) return;
    if (!["accepted", "declined", "tentative", "failed", "unknown"].includes(response.calendar) || !["sent", "not_sent", "failed", "unknown"].includes(response.email)) throw new GoogleCalendarError("Calendar did not confirm the outcome. Check the invitation before retrying.", null, 502);
    if (isFinalInvitationResponse(response.calendar)) setResponseCommitted(true);
    if (response.calendar === "tentative") setMarkedMaybe(true);
    setReview(null); setResult(response);
    if (["accepted", "declined", "tentative"].includes(response.calendar)) notifyCalendarChanged(userId);
    onResult?.(response);
  };
  const confirm = () => run(async current => { if (review) await execute(review, current); }, reviewTransport.current === "vault");
  const releaseHold = async () => {
    const held = result?.hold;
    if (!held || releasing) return;
    setReleasing(true);
    try {
      const released = await GoogleCalendarService.releaseHold({ firebaseIdToken: await getIdToken(), holdId: held.hold_id, accountId });
      setResult(previous => previous ? { ...previous, hold: released } : previous);
    } catch (error) {
      morphyToast.error(userSafeToastErrorMessage(error, "The hold could not be released. Check your calendar."), { className: presentationStyles.toast });
    } finally { setReleasing(false); }
  };
  const edit = () => { reviewTransport.current = "rsvp"; setReview(null); setResult(null); };
  if ((responseCommitted || isFinalInvitationResponse(event.response_status)) && !result) return null;
  return <div className={styles.actions} data-workspace={workspaceLayout} aria-label="Invitation actions" aria-busy={busy}>
    {result ? <div className={styles.review} role="status"><p>{attendanceResultMessage(result)}</p>{result.hold?.state === "active" ? <Button variant="ghost" size="compact" className={presentationStyles.utility} disabled={releasing} onClick={() => void releaseHold()}>{releasing ? "Releasing…" : "Release hold"}</Button> : null}<Button variant="ghost" size="compact" className={presentationStyles.utility} onClick={() => { setResult(null); setDecision("view"); }}>Done</Button></div> : review ? <div className={styles.review}>
      <h3>{review.response_status === "tentative" ? "Respond Maybe?" : review.response_status === "accepted" ? "Accept invitation?" : "Decline invitation?"}</h3><p>{review.title}</p><p className={styles.muted}>{eventTime(event, zone)}</p>
      {review.conflicts?.length ? <div className={styles.conflict} role="alert"><AlertTriangle aria-hidden className="size-4 shrink-0" /><div><strong>This time is already booked</strong>{review.conflicts.map((conflict, index) => <p key={index}>{conflict.title} · {eventTime(conflict, zone)}{conflict.account_email && (review.availability?.accounts.length ?? 0) > 1 ? ` · ${conflict.account_email}` : ""}</p>)}</div></div> : null}
      {review.availability ? <CalendarInvitationAvailabilityNotice availability={review.availability} zone={zone} /> : review.unchecked_calendars?.length ? <p role="alert">Some calendars could not be checked for conflicts.</p> : null}
      {review.recipient && !review.conflicts?.length ? <><p className={styles.muted}>To: {review.recipient}</p><p>{review.subject}</p><p className={styles.message}>{review.message}</p><ul className={styles.openings}>{review.openings?.map(slot => <li key={slot.start_at}>{new Date(slot.start_at).toLocaleDateString(undefined, { timeZone: zone, dateStyle: "medium" })} · {timeRangeLabel(slot.start_at, slot.end_at, zone)}</li>)}</ul>{offer ? <p className={styles.muted}>The organizer must confirm the proposed time and update their invitation.</p> : null}</> : null}
      {review.hold ? <p className={styles.muted}>This time will be held privately on your calendar for {review.hold.hours} hours without notifying anyone, and removed when the organizer answers or you release it.</p> : null}
      <div className="flex flex-wrap gap-2"><Button disabled={busy} onClick={() => void confirm()}>{busy ? "Confirming…" : review.recipient ? review.conflicts?.length ? "Continue & send email" : "Decline & send email" : review.response_status === "accepted" ? review.conflicts?.length || review.availability?.state === "unknown" ? "Accept anyway" : "Confirm accept" : review.response_status === "tentative" ? "Confirm Maybe" : "Confirm decline"}</Button><Button disabled={busy} variant="ghost" size="compact" className={presentationStyles.utility} onClick={edit}>{review.conflicts?.length ? "Change time" : "Edit"}</Button></div>
    </div> : offer && !onOfferTimes ? <div className={styles.review}>
      <h3>Offer another time</h3>{failure?.reasonCode && ["GMAIL_NOT_CONNECTED", "GMAIL_SEND_PERMISSION_REQUIRED", "GMAIL_REAUTH_REQUIRED", "GMAIL_SEND_DISABLED", "GMAIL_SENDER_UNAVAILABLE"].includes(failure.reasonCode) && onMailConnect ? <div className={styles.mailRecovery}><p>Connect Gmail to send your proposal. Your message stays here.</p><CalendarCompactAction disabled={busy} onClick={onMailConnect}>Connect Gmail</CalendarCompactAction></div> : null}<p className={styles.muted}>Choose the exact time to propose. The duration is calculated automatically.</p>
      <div className={styles.timeFields}><label className={styles.dateField}><span>Date</span><Input disabled={busy} aria-label="Alternative date" type="date" value={date} onChange={e => { setDate(e.target.value); edit(); }} /></label><label className={styles.timeField}><span>From</span><Input disabled={busy} aria-label="Alternative start time" type="time" value={startTime} onChange={e => { setStartTime(e.target.value); edit(); }} /></label><label className={styles.timeField}><span>Until</span><Input disabled={busy} aria-label="Alternative end time" type="time" value={endTime} onChange={e => { setEndTime(e.target.value); edit(); }} /></label></div>
      <label className="block space-y-1"><span>Reason and message to organiser</span><Textarea disabled={busy} aria-label="Message to organiser" className={styles.offerMessage} placeholder="Add a brief note for the organiser" value={message} maxLength={8000} onChange={e => { setMessage(e.target.value); edit(); }} /></label>
      <label className={styles.holdOption}><input type="checkbox" disabled={busy} checked={hold} onChange={e => { setHold(e.target.checked); edit(); }} /><span>Hold this time on my calendar while they decide</span></label>
      <div className="flex flex-wrap gap-2"><Button disabled={busy || (!workspaceLayout && !token) || !date || (endTime !== "00:00" && startTime >= endTime) || !message.trim()} onClick={() => void prepare("offer_times", true)}>{busy ? "Checking availability…" : reviewRequired ? "Review again" : "Check time & send email"}</Button><Button disabled={busy} variant="ghost" size="compact" className={presentationStyles.utility} onClick={() => setDecision("view")}>Back</Button></div>
    </div> : decision === "declined" ? <div className={styles.review}>
      <h3>Why can’t you attend?</h3>
      <p className={styles.muted}>Declining shares your reason and sends an email to {event.organizer?.email || "the organizer"}.</p>
      <label className="block space-y-1"><span>Reason for declining</span><Textarea disabled={busy} aria-label="Reason for declining" value={message} maxLength={onSend ? 8000 : MAX_CALENDAR_DECLINE_REASON_LENGTH} onChange={e => { setMessage(e.target.value); edit(); }} /></label>
      <div className="flex flex-wrap gap-2"><Button disabled={busy || !message.trim() || (!workspaceLayout && !token)} onClick={() => void prepare("declined", true)}>{busy ? "Declining…" : "Decline"}</Button><Button disabled={busy} variant="ghost" size="compact" className={presentationStyles.utility} onClick={() => setDecision("view")}>Back</Button></div>
    </div> : <>
      {initialDecision !== "view" ? <p className={styles.muted}>Review your {initialDecision === "tentative" ? "Maybe" : initialDecision === "accepted" ? "accept" : "decline"} response before confirming.</p> : null}
      <div className={styles.actionPair}><CalendarCompactAction className={styles.declineAction} data-voice-control-id="calendar_invitation_decline" disabled={busy || (!workspaceLayout && !token) || !event.can_respond || event.response_status === "declined"} onClick={() => { setDecision("declined"); edit(); }}><X aria-hidden className="size-4" />Decline</CalendarCompactAction><CalendarCompactAction className={styles.acceptAction} data-voice-control-id="calendar_invitation_accept" disabled={busy || (!workspaceLayout && !token) || !event.can_respond || event.response_status === "accepted"} onClick={() => void prepare("accepted")}><CheckCircle aria-hidden weight="fill" className="size-4" />Accept</CalendarCompactAction></div>
      <CalendarCompactAction disabled={busy || (!workspaceLayout && !token) || !event.can_respond || markedMaybe || event.response_status === "tentative"} onClick={() => void prepare("tentative")}>Maybe</CalendarCompactAction>
      <CalendarCompactAction data-voice-control-id="calendar_invitation_offer" className={styles.offerButton} disabled={busy || (!workspaceLayout && !token) || !event.can_respond} onClick={() => { if (onOfferTimes) onOfferTimes(); else { setDecision("offer_times"); edit(); } }}><CalendarClock aria-hidden className="size-4 shrink-0" />Decline & offer another time</CalendarCompactAction>
    </>}
    {failure ? <p role="alert">{failure.message}</p> : null}
    {!event.can_respond ? <p className={styles.muted}>This calendar only allows viewing. Respond from your own Calendar invitation.</p> : null}
    {failure?.recovery === "permission" || failure?.recovery === "reconnect" || failure?.recovery === "connect" ? <CalendarCompactAction disabled={busy} onClick={() => onConnect("manage", true)}>Allow Calendar access</CalendarCompactAction> : null}
    {(!offer || review || result || onOfferTimes) && failure?.reasonCode && ["GMAIL_NOT_CONNECTED", "GMAIL_SEND_PERMISSION_REQUIRED", "GMAIL_REAUTH_REQUIRED", "GMAIL_SEND_DISABLED", "GMAIL_SENDER_UNAVAILABLE"].includes(failure.reasonCode) && onMailConnect ? <CalendarCompactAction disabled={busy} onClick={onMailConnect}>Connect Gmail</CalendarCompactAction> : null}
  </div>;
}
