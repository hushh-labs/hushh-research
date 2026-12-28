"use client";

import { useMemo, useState } from "react";

import type { AttentionItem } from "@/lib/mail/mail-brief-client";
import { dueReminderTime, localInstant } from "@/lib/mail/mail-reminder-model";
import { BriefDialog, MenuItem, MenuList, WhenChoices, remindChoices, snoozeOptions } from "./mail-brief-menu";
import brief from "./mail-brief.module.css";
import styles from "./mail-reminders.module.css";

export type CardActions = {
  /** Hide the card until this time. It comes back sooner if the conversation moves on. */
  snooze: (card: AttentionItem, when: Date) => Promise<void>;
  /** Hide the card. It comes back only if there is something new to answer. */
  dismiss: (card: AttentionItem) => Promise<void>;
  /** Undo a dismissal. */
  restore: (card: AttentionItem, isCurrent?: () => boolean) => Promise<void>;
  /** Add a reminder for the card's due date, as an ordinary reminder with a link to the email. */
  remindDue: (card: AttentionItem, when: Date) => Promise<void>;
  openEmail: (card: AttentionItem) => void;
  track?: (card: AttentionItem) => void;
  /** Opens "Why this?". */
  why?: (card: AttentionItem) => void;
  deleteEmail?: (card: AttentionItem) => void;
  /** Marks what One tracks for this card done. Null when it is not one follow-up. */
  done?: (card: AttentionItem) => (() => void) | null;
};

type Mode = "menu" | "snooze" | "remind";

/**
 * What the owner can do with one card: ask why it is here, snooze it, be reminded of its due date, open the email or
 * dismiss it. Dismissing and snoozing never complete the request, send anything or change the email.
 */
export function MailCardMenu({
  card,
  now,
  actions,
  canWrite,
  onUnlock,
  onClose,
  onCloseAutoFocus,
}: {
  card: AttentionItem | null;
  now: Date;
  actions: CardActions;
  canWrite: boolean;
  onUnlock: () => void;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [mode, setMode] = useState<Mode>("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dueDate = card?.due?.date ?? null;
  const latest = dueDate ? localInstant(dueDate, "23:59") : null;
  const dueIsAhead = Boolean(latest && latest.getTime() > now.getTime());
  const remind = useMemo(
    () => (dueDate && dueIsAhead ? remindChoices(now, latest, dueReminderTime(dueDate, now)) : []),
    [dueDate, dueIsAhead, latest, now],
  );
  const run = async (work: () => Promise<void>) => {
    if (!canWrite) {
      setError("Unlock your vault to save this.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await work();
      setMode("menu");
      onClose();
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : "That did not save. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const finish = card && actions.done?.(card);
  const back = () => { setMode("menu"); setError(null); };
  const done = () => {
    if (busy) return;
    setMode("menu");
    setError(null);
    onClose();
  };
  return (
    <BriefDialog
      open={card !== null}
      onOpenChange={(next) => {
        if (!next) done();
      }}
      title={mode === "snooze" ? "Snooze" : mode === "remind" ? "Remind me" : "More"}
      description={card?.title}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {card && mode === "menu" ? (
        <MenuList label="This card">
          {finish ? <MenuItem label="Mark done" onSelect={() => { done(); finish(); }} testId="card-done" /> : null}
          <MenuItem label="Snooze" note="Hide it until later" onSelect={() => setMode("snooze")} testId="card-snooze" />
          {dueIsAhead && card.due ? (
            <MenuItem label="Remind me about the due date" note={card.due.label} onSelect={() => setMode("remind")} testId="card-remind" />
          ) : null}
          <MenuItem label="View conversation" onSelect={() => { done(); actions.openEmail(card); }} testId="card-open-email" />
          {actions.why ? <MenuItem label="Why am I seeing this?" onSelect={() => { done(); actions.why?.(card); }} /> : null}
          {actions.track ? <MenuItem label="Track" onSelect={() => { done(); actions.track?.(card); }} /> : null}
          {actions.deleteEmail ? <MenuItem label="Delete email" danger onSelect={() => { done(); actions.deleteEmail?.(card); }} /> : null}
          <MenuItem label="Dismiss" note="Hide it. This does not mark it done." danger disabled={busy} onSelect={() => void run(() => actions.dismiss(card))} testId="card-dismiss" />
        </MenuList>
      ) : null}
      {card && mode === "snooze" ? (
        <WhenChoices options={snoozeOptions(now)} now={now} busy={busy} onBack={back} onPick={(when) => void run(() => actions.snooze(card, when))} />
      ) : null}
      {card && mode === "remind" ? (
        <WhenChoices options={remind} now={now} busy={busy} onBack={back} latest={latest ?? undefined} onPick={(when) => void run(() => actions.remindDue(card, when))} />
      ) : null}
      {error ? (
        <p className={styles.problem} role="alert">
          {error}{" "}
          {!canWrite ? (
            <button type="button" className={brief.link} onClick={onUnlock}>
              Unlock
            </button>
          ) : null}
        </p>
      ) : null}
      {mode === "remind" ? <p className={styles.note}>You are reminded in One while your vault is unlocked.</p> : null}
    </BriefDialog>
  );
}
