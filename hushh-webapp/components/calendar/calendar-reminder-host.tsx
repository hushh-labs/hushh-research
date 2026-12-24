"use client";

import { useEffect, useState } from "react";
import { Bell } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/hooks/use-auth";
import { forgetSentNotes } from "@/lib/calendar/calendar-meeting-reply";
import { dismissReminder, dueReminder, forgetReminders, hasReminders, subscribeReminders, type ReminderMeeting } from "@/lib/calendar/calendar-reminders";
import { usePeriodicTask } from "@/lib/perf/use-periodic-task";
import { useVault } from "@/lib/vault/vault-context";
import { CalendarJoinLink } from "./calendar-join-link";
import styles from "./calendar-reminder-host.module.css";

/** A meeting reminder in the middle of the screen, wherever the owner is in One. No sound. */
export function CalendarReminderHost() {
  const { userId } = useAuth();
  const { isVaultUnlocked } = useVault();
  // Meeting names and join links belong to an unlocked session, never to the lock screen.
  const owner = userId && isVaultUnlocked ? userId : "";
  const [due, setDue] = useState<ReminderMeeting | null>(null);
  const [watching, setWatching] = useState(false);

  useEffect(() => {
    setDue(null);
    if (!owner) return;
    // Locked, signed out or switched: what this session held goes with it.
    return () => { forgetReminders(); forgetSentNotes(); };
  }, [owner]);
  useEffect(() => {
    const check = () => {
      setWatching(hasReminders());
      setDue(dueReminder(owner, Date.now()));
    };
    check();
    return subscribeReminders(check);
  }, [owner]);
  usePeriodicTask("calendar-reminders", 15_000, () => setDue(dueReminder(owner, Date.now())), { enabled: watching });

  if (!due || !owner) return null;
  const minutes = Math.max(0, Math.ceil((due.startAt - Date.now()) / 60_000));
  const time = new Date(due.startAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return <Dialog modal open onOpenChange={open => { if (!open) dismissReminder(due); }}>
    <DialogContent showCloseButton={false} className={styles.dialog} data-one-type-scale="16-14-12" data-calendar-reminder>
      <span className={styles.bell} aria-hidden="true"><Bell /></span>
      <DialogHeader className={styles.header}>
        <DialogTitle className={styles.title}>{due.title}</DialogTitle>
        <DialogDescription className={styles.when}>{minutes ? `Starts in ${minutes} min` : "Starting now"} · {time}</DialogDescription>
      </DialogHeader>
      <div className={styles.actions}>
        <Button variant="outline" onClick={() => dismissReminder(due)}>Dismiss</Button>
        {due.joinUrl ? <CalendarJoinLink url={due.joinUrl} accountEmail={due.accountEmail} label="Join meeting" className={styles.join}>Join</CalendarJoinLink> : null}
      </div>
    </DialogContent>
  </Dialog>;
}
