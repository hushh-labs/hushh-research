"use client";

import { canReplyToInvitation } from "@/lib/calendar/calendar-event-status";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { useEffect, useRef, useState } from "react";
import {
  answerMeeting, MailNotConnectedError, noteState, replyNote, sendReplyNote, type MeetingAnswer, type MeetingTarget, type NoteState,
} from "@/lib/calendar/calendar-meeting-reply";
import { MeetingReplyRow } from "./calendar-meeting-parts";
import styles from "./calendar-meeting-reply.module.css";

const ANSWERS: { value: MeetingAnswer; label: string }[] = [
  { value: "accepted", label: "Yes" },
  { value: "declined", label: "No" },
  { value: "tentative", label: "Maybe" },
];

/**
 * Yes, No or Maybe on an invitation. The answer saves as soon as it is tapped, then a short note to the
 * organiser opens underneath: send it as written, change it, or leave it. Sending asks nothing twice.
 */
export function CalendarMeetingReply({ target, organizerEmail, current, disabled, onAnswered, onConnectMail }: {
  target: MeetingTarget; organizerEmail: string | null; current: MeetingAnswer | null; disabled: boolean;
  onAnswered: (answer: MeetingAnswer) => void; onConnectMail?: () => Promise<void>;
}) {
  const [answer, setAnswer] = useState(current);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ answer: MeetingAnswer; body: string } | null>(null);
  const [sending, setSending] = useState<"idle" | "sending" | NoteState>("idle");
  // Moves with every new draft, so a slow send or lookup can never mark a later one.
  const attempt = useRef(0);
  const [mailError, setMailError] = useState<string | null>(null);
  const [needsMail, setNeedsMail] = useState(false);
  const busy = useRef(false);
  const sendingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (!busy.current) setAnswer(current); }, [current]);

  const to = organizerEmail && organizerEmail.toLowerCase() !== target.accountEmail.toLowerCase() ? organizerEmail : null;
  const title = target.event.title ?? "";

  const choose = async (next: MeetingAnswer) => {
    if (busy.current || sendingRef.current || disabled || stale || !canReplyToInvitation(answer, next)) return;
    const mine = ++attempt.current;
    const before = answer;
    busy.current = true;
    setSaving(true);
    setError(null);
    setMailError(null);
    setNeedsMail(false);
    setAnswer(next);
    const body = replyNote(next, title).body;
    setDraft(to ? { answer: next, body } : null);
    setSending("idle");
    void noteState(target.userId, target.event.id ?? "", next, async () => ({
      firebaseIdToken: await target.getIdToken(), vaultOwnerToken: target.getVaultOwnerToken?.() ?? "",
    })).then(state => {
      if (state && mounted.current && attempt.current === mine) setSending(state);
    });
    try {
      await answerMeeting(target, next);
      onAnswered(next);
    } catch (failure) {
      if (!mounted.current) return;
      if (failure && typeof failure === "object" && "reasonCode" in failure && failure.reasonCode === "calendar_invitation_already_responded") {
        setStale(true);
        notifyCalendarChanged(target.userId);
      }
      setAnswer(before);
      setDraft(null);
      setError(failure instanceof Error ? failure.message : "Your reply couldn't be saved.");
    } finally {
      busy.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  const send = async () => {
    if (busy.current || sendingRef.current || disabled || sending !== "idle" || !draft || !to || !draft.body.trim()) return;
    sendingRef.current = true;
    const mine = attempt.current;
    setSending("sending");
    setMailError(null);
    setNeedsMail(false);
    try {
      const state = await sendReplyNote({
        userId: target.userId, accountEmail: target.accountEmail, eventId: target.event.id ?? "", answer: draft.answer,
        to, subject: replyNote(draft.answer, title).subject, body: draft.body.trim(),
        getIdToken: target.getIdToken, getVaultOwnerToken: target.getVaultOwnerToken,
      });
      if (mounted.current && attempt.current === mine) setSending(state);
    } catch (failure) {
      if (!mounted.current || attempt.current !== mine) return;
      setSending("idle");
      if (failure instanceof MailNotConnectedError) setNeedsMail(true);
      else setMailError(failure instanceof Error ? failure.message : "Couldn't send. Check Sent Mail before trying again.");
    } finally {
      sendingRef.current = false;
    }
  };

  return <section className={styles.reply} aria-label="Your reply" data-calendar-reply>
    <MeetingReplyRow>
      {ANSWERS.map(option => <button key={option.value} type="button" role="radio" aria-checked={answer === option.value}
        disabled={disabled || saving || stale || sending === "sending" || !canReplyToInvitation(answer, option.value)} onClick={() => void choose(option.value)}>{option.label}</button>)}
    </MeetingReplyRow>
    {error ? <p className={styles.error} role="alert">{error}</p> : null}
    {draft && to ? <div className={styles.note}>
      <p className={styles.to}>To: {to}</p>
      {sending === "sent" ? <p className={styles.sent} role="status">Sent</p>
        : sending === "unconfirmed" ? <p className={styles.error} role="status">Not confirmed. Check Sent Mail.</p> : <>
        <textarea aria-label="Note to the organiser" rows={2} maxLength={1000} value={draft.body} disabled={sending === "sending"}
          onChange={event => { setDraft({ ...draft, body: event.target.value }); setMailError(null); }} />
        {needsMail ? <p className={styles.error} role="status">Connect Gmail to send this.
          {onConnectMail ? <button type="button" className={styles.link} onClick={() => void onConnectMail()}>Connect</button> : null}</p> : null}
        {mailError ? <p className={styles.error} role="alert">{mailError}</p> : null}
        <div className={styles.actions}>
          <button type="button" className={styles.quiet} disabled={sending === "sending"} onClick={() => setDraft(null)}>Not now</button>
          <button type="button" className={styles.send} disabled={disabled || sending === "sending" || saving || !draft.body.trim()} onClick={() => void send()}>
            {sending === "sending" ? "Sending…" : "Send"}
          </button>
        </div>
      </>}
    </div> : null}
  </section>;
}
