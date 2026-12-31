"use client";

import { canReplyToInvitation, isFinalInvitationResponse } from "@/lib/calendar/calendar-event-status";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { useEffect, useRef, useState } from "react";
import {
  answerMeeting, MailNotConnectedError, noteState, replyNote, sendReplyNote, type MeetingAnswer, type MeetingTarget, type NoteState,
} from "@/lib/calendar/calendar-meeting-reply";
import type { Scope } from "@/lib/calendar/invitation-review";
import { MeetingReplyRow } from "./calendar-meeting-parts";
import { SeriesScope } from "./calendar-series-scope";
import styles from "./calendar-meeting-reply.module.css";

const ANSWERS: { value: MeetingAnswer; label: string }[] = [
  { value: "accepted", label: "Yes" },
  { value: "declined", label: "No" },
  { value: "tentative", label: "Maybe" },
];
const labelOf = (answer: MeetingAnswer) => ANSWERS.find(option => option.value === answer)!.label;

/**
 * Yes, No or Maybe on an invitation. A tap only picks an answer: nothing reaches Calendar until Send, and
 * Not now puts the saved answer back. Send saves the answer first, then sends the note, so a note that
 * fails never loses the answer and can be tried again on its own.
 * A repeating meeting also asks which dates are meant, with this one already picked.
 */
export function CalendarMeetingReply({ target, organizerEmail, current, disabled, onAnswered, onConnectMail }: {
  target: MeetingTarget; organizerEmail: string | null; current: MeetingAnswer | null; disabled: boolean;
  onAnswered: (answer: MeetingAnswer) => void; onConnectMail?: () => Promise<void>;
}) {
  /** The answer this screen saved itself, and for which dates. Only this one may have its note sent, or tried again, on its own. */
  const [own, setOwn] = useState<{ answer: MeetingAnswer; scope: Scope } | null>(null);
  const confirmed = own?.answer ?? null;
  const [stale, setStale] = useState(false);
  const [draft, setDraft] = useState<{ answer: MeetingAnswer; body: string; scope: Scope } | null>(null);
  const [step, setStep] = useState<"idle" | "saving" | "sending">("idle");
  /** What became of the note, once there is one. */
  const [note, setNote] = useState<NoteState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsMail, setNeedsMail] = useState(false);
  /** What a reply to more than one date did, once Calendar has said so. */
  const [dates, setDates] = useState<{ ok: boolean; text: string } | null>(null);
  // Moves with every new pick, so a slow send or lookup can never mark a later one.
  const attempt = useRef(0);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // What Calendar says now. A late read never takes back the answer just saved, and a final one always wins.
  const saved = isFinalInvitationResponse(current) ? current : confirmed ?? current;
  const latest = useRef(saved);
  latest.current = saved;

  const to = organizerEmail && organizerEmail.toLowerCase() !== target.accountEmail.toLowerCase() ? organizerEmail : null;
  const title = target.event.title ?? "";
  const working = step !== "idle";
  // The guest list can arrive after a pick and say the invitation was answered already. That pick is dropped.
  const outdated = Boolean(draft && !working && (confirmed === draft.answer ? saved !== draft.answer : !canReplyToInvitation(saved, draft.answer)));
  const shown = outdated ? null : draft;
  const picked = shown?.answer ?? saved;
  /** This screen saved the answer and only its note is left. */
  const noteOnly = Boolean(shown && own?.answer === shown.answer && own.scope === shown.scope);
  useEffect(() => {
    if (!outdated || !saved) return;
    attempt.current += 1;
    setDraft(null);
    setNote(null);
    setNeedsMail(false);
    setError(confirmed ? null : `Calendar already has your reply: ${labelOf(saved)}. Nothing was sent.`);
  }, [outdated, saved, confirmed]);

  const pick = (next: MeetingAnswer) => {
    if (busy.current || disabled || stale || next === draft?.answer || !canReplyToInvitation(saved, next)) return;
    const mine = ++attempt.current;
    setDraft({ answer: next, body: to ? replyNote(next, title).body : "", scope: draft && !noteOnly ? draft.scope : "instance" });
    setDates(null);
    setNote(null);
    setError(null);
    setNeedsMail(false);
    if (!to) return;
    void noteState(target.userId, target.event.id ?? "", next, async () => ({
      firebaseIdToken: await target.getIdToken(), vaultOwnerToken: target.getVaultOwnerToken?.() ?? "",
    })).then(state => {
      if (state && mounted.current && attempt.current === mine) setNote(state);
    });
  };

  const cancel = () => {
    if (busy.current) return;
    attempt.current += 1;
    setDraft(null);
    setNote(null);
    setError(null);
    setNeedsMail(false);
  };

  const send = async () => {
    if (busy.current || disabled || stale || !draft || outdated) return;
    const { answer, scope } = draft;
    const body = draft.body.trim();
    busy.current = true;
    setError(null);
    setNeedsMail(false);
    let answered = noteOnly;
    try {
      if (!answered) {
        setStep("saving");
        const outcome = await answerMeeting({ ...target, answered: latest.current, check: () => {
          if (!canReplyToInvitation(latest.current, answer)) throw new Error("You already answered this invitation.");
        } }, answer, scope);
        answered = true;
        if (mounted.current) { setOwn({ answer, scope }); setDates(outcome); }
        onAnswered(answer);
      }
      // An emptied note means the answer goes on its own.
      if (!to || !body || note) {
        if (mounted.current && !note) setDraft(null);
        return;
      }
      if (mounted.current) setStep("sending");
      const state = await sendReplyNote({
        userId: target.userId, accountEmail: target.accountEmail, eventId: target.event.id ?? "", answer,
        to, subject: replyNote(answer, title).subject, body,
        getIdToken: target.getIdToken, getVaultOwnerToken: target.getVaultOwnerToken,
      });
      if (mounted.current) setNote(state);
    } catch (failure) {
      if (!mounted.current) return;
      if (!answered && failure && typeof failure === "object" && "reasonCode" in failure && failure.reasonCode === "calendar_invitation_already_responded") {
        setStale(true);
        setDraft(null);
        notifyCalendarChanged(target.userId);
      }
      if (answered && failure instanceof MailNotConnectedError) setNeedsMail(true);
      else setError(failure instanceof Error ? failure.message
        : answered ? "Couldn't send. Check Sent Mail before trying again." : "Your reply couldn't be saved.");
    } finally {
      busy.current = false;
      if (mounted.current) setStep("idle");
    }
  };

  // A note that already went out, or may have, is never offered twice; the answer may still need saving.
  const settled = Boolean(note && noteOnly);
  return <section className={styles.reply} aria-label="Your reply" data-calendar-reply>
    <MeetingReplyRow>
      {ANSWERS.map(option => <button key={option.value} type="button" role="radio" aria-checked={picked === option.value}
        disabled={disabled || working || stale || !canReplyToInvitation(saved, option.value)} onClick={() => pick(option.value)}>{option.label}</button>)}
    </MeetingReplyRow>
    {dates ? <p className={`${dates.ok ? styles.sent : styles.error} ${styles.dates}`} role="status">{dates.text}</p> : null}
    {!shown && error ? <p className={styles.error} role="alert">{error}</p> : null}
    {shown && target.event.recurring_event_id && target.event.series_reply && !noteOnly
      ? <SeriesScope scope={shown.scope} busy={working} onScope={scope => { setDraft({ ...shown, scope }); setError(null); }} /> : null}
    {shown ? <div className={styles.note}>
      {to ? <p className={styles.to}>To: {to}</p> : null}
      {note === "sent" ? <p className={styles.sent} role="status">Sent</p>
        : note === "unconfirmed" ? <p className={styles.error} role="status">Not confirmed. Check Sent Mail.</p>
          : to ? <textarea aria-label="Note to the organiser" rows={2} maxLength={1000} value={shown.body} disabled={working}
            onChange={event => { setDraft({ ...shown, body: event.target.value }); setError(null); }} /> : null}
      {noteOnly && !note && !working ? <p className={styles.sent} role="status">{labelOf(shown.answer)} is saved.{needsMail ? " Connect Gmail to send your note." : " Your note was not sent."}
        {needsMail && onConnectMail ? <button type="button" className={styles.link} onClick={() => void onConnectMail()}>Connect</button> : null}</p> : null}
      {error ? <p className={styles.error} role="alert">{error}</p> : null}
      {settled ? null : <div className={styles.actions}>
        <button type="button" className={styles.quiet} disabled={working} onClick={cancel}>Not now</button>
        <button type="button" className={styles.send} disabled={disabled || working || (noteOnly && !shown.body.trim())} onClick={() => void send()}>
          {working ? "Sending" : "Send"}
        </button>
      </div>}
    </div> : null}
  </section>;
}
