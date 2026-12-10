"use client";

import { useEffect, useState } from "react";

import { Bell } from "@/components/icons";
import { reminderSoundOn, setReminderSoundOn, silenceReminderAlarms, syncReminderAlarms } from "@/lib/mail/mail-reminder-sound";
import { whenLabel, snoozeOptions } from "./mail-brief-menu";
import styles from "./mail-reminder-prompt.module.css";

/** One reminder that has come due. `key` is the task and reminder it is about, so one is never shown twice. */
export type DueReminder = { key: string; title: string };

/**
 * Reminders that came due, as one prompt at the top of the screen. It does not go away by itself: it
 * stays until the owner chooses Open, Snooze or Dismiss for each reminder, so a reminder cannot be missed
 * the way a toast that closes after a few seconds can. Several that came due together are one prompt
 * with one row each. Snooze offers the same ready times as the Mail Overview (Later today, Tomorrow,
 * Next week); nothing is saved until one is picked.
 */
export function MailReminderPrompt({
  items,
  onOpen,
  onSnooze,
  onDismiss,
}: {
  items: readonly DueReminder[];
  onOpen: (item: DueReminder) => void;
  /** Saves the new time. Rejects with a message the owner can read when it could not be saved. */
  onSnooze: (item: DueReminder, when: Date) => Promise<void>;
  onDismiss: (item: DueReminder) => void;
}) {
  const [choosing, setChoosing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ key: string; message: string } | null>(null);
  // The owner's own setting on this device, read before anything can ring so a muted owner never hears one tone.
  const [sound, setSound] = useState(reminderSoundOn);
  // One alarm for each reminder waiting, and none for one that was opened, snoozed or dismissed.
  const keys = items.map((item) => item.key).join("\u0000");
  useEffect(() => {
    syncReminderAlarms(keys ? keys.split("\u0000") : [], sound);
  }, [keys, sound]);
  // Gone from the screen (the vault locked, or the prompt left) means quiet.
  useEffect(() => silenceReminderAlarms, []);
  if (!items.length) return null;
  const now = new Date();
  const snooze = async (item: DueReminder, when: Date) => {
    setBusy(item.key);
    setProblem(null);
    try {
      await onSnooze(item, when);
      setChoosing(null);
    } catch (failure) {
      setProblem({ key: item.key, message: failure instanceof Error && failure.message ? failure.message : "That did not save. Try again." });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className={styles.shell}>
      <section className={styles.card} aria-label="Reminders due" aria-live="assertive" data-testid="reminder-prompt">
        <button
          type="button"
          className={styles.sound}
          aria-pressed={sound}
          aria-label={sound ? "Mute reminder sound" : "Turn reminder sound on"}
          onClick={() => {
            setReminderSoundOn(!sound);
            setSound(!sound);
          }}
          data-testid="reminder-prompt-sound"
        >
          {sound ? "Sound on" : "Sound off"}
        </button>
        {items.map((item) => (
          <div key={item.key} className={styles.row} data-testid="reminder-prompt-row">
            <div className={styles.head}>
              <span className={styles.bell} aria-hidden="true">
                <Bell className="size-5" />
              </span>
              <div className={styles.text}>
                <p className={styles.kicker}>Reminder</p>
                <p className={styles.title}>{item.title}</p>
              </div>
            </div>
            <div className={styles.actions}>
              <button type="button" className={styles.button} onClick={() => onOpen(item)} data-testid="reminder-prompt-open">
                Open
              </button>
              <button
                type="button"
                className={styles.button}
                aria-expanded={choosing === item.key}
                onClick={() => setChoosing(choosing === item.key ? null : item.key)}
                data-testid="reminder-prompt-snooze"
              >
                Snooze
              </button>
              <button type="button" className={styles.button} data-quiet="true" onClick={() => onDismiss(item)} data-testid="reminder-prompt-dismiss">
                Dismiss
              </button>
            </div>
            {choosing === item.key ? (
              <ul className={styles.choices} aria-label={`Snooze ${item.title}`}>
                {snoozeOptions(now).map((option) => (
                  <li key={option.key}>
                    <button
                      type="button"
                      className={styles.choice}
                      disabled={busy === item.key}
                      onClick={() => void snooze(item, option.when)}
                      data-testid={`reminder-prompt-when-${option.key}`}
                    >
                      <span>{option.label}</span>
                      <span className={styles.choiceNote}>{option.note ?? whenLabel(option.when, now)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            {problem?.key === item.key ? (
              <p className={styles.problem} role="alert">
                {problem.message}
              </p>
            ) : null}
          </div>
        ))}
      </section>
    </div>
  );
}
