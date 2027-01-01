"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Bell, CalendarClock, Clock, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { clearConfirmedChanges } from "@/lib/calendar/calendar-confirmed-changes";
import { forgetSentNotes } from "@/lib/calendar/calendar-meeting-reply";
import {
  dismissReminder,
  dueReminder,
  forgetReminders,
  hasReminders,
  snoozeReminder,
  subscribeReminders,
  type ReminderMeeting,
} from "@/lib/calendar/calendar-reminders";
import { ROUTES } from "@/lib/navigation/routes";
import { usePeriodicTask } from "@/lib/perf/use-periodic-task";
import { useVault } from "@/lib/vault/vault-context";
import { CalendarJoinLink } from "./calendar-join-link";
import styles from "./calendar-reminder-host.module.css";

function formatRange(startAt: number, endAt?: number): string {
  const fmt = (ms: number) =>
    new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return endAt && endAt > startAt ? `${fmt(startAt)} – ${fmt(endAt)}` : fmt(startAt);
}

function guestSummary(meeting: ReminderMeeting): string | null {
  const names = (meeting.guestNames ?? []).filter(Boolean);
  const count = meeting.guestCount ?? names.length;
  if (!count) return null;
  if (names.length === 1) return `With ${names[0]}`;
  if (names.length > 1) {
    const rest = Math.max(0, count - 1);
    return rest > 0 ? `With ${names[0]} + ${rest} ${rest === 1 ? "other" : "others"}` : `With ${names[0]}`;
  }
  return `${count} ${count === 1 ? "guest" : "guests"}`;
}

/** Compact non-blocking floating reminder card so the owner can keep working in Calendar. No sound. */
export function CalendarReminderHost() {
  const { userId } = useAuth();
  const { isVaultUnlocked } = useVault();
  let router: ReturnType<typeof useRouter> | null = null;
  try {
    // Standalone unit tests may mount without App Router context.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }
  // Meeting names and join links belong to an unlocked session, never to the lock screen.
  const owner = userId && isVaultUnlocked ? userId : "";
  const [due, setDue] = useState<ReminderMeeting | null>(null);
  const [watching, setWatching] = useState(false);

  useEffect(() => {
    setDue(null);
    if (!owner) return;
    // Locked, signed out or switched: what this session held goes with it.
    return () => { forgetReminders(); forgetSentNotes(); clearConfirmedChanges(); };
  }, [owner]);
  // A private agent's owner can change Calendar with the vault locked, so signing out clears these too.
  useEffect(() => clearConfirmedChanges, [userId]);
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
  const timeRange = formatRange(due.startAt, due.endAt);
  const guests = guestSummary(due);
  const handleMove = () => {
    dismissReminder(due);
    const params = new URLSearchParams();
    if (due.date) params.set("date", due.date);
    if (due.eventId) params.set("move", due.eventId);
    const query = params.toString();
    router?.push?.(query ? `${ROUTES.CALENDAR}?${query}` : ROUTES.CALENDAR);
  };

  return (
    <aside
      role="region"
      aria-live="polite"
      aria-label="Meeting reminder"
      data-one-type-scale="16-14-12"
      data-calendar-reminder
      className={styles.banner}
    >
      <div className={styles.topRow}>
        <span className={styles.bell} aria-hidden="true"><Bell /></span>
        <div className={styles.copy}>
          <h2 className={styles.title}>{due.title}</h2>
          <p className={styles.when}>
            {minutes ? `Starts in ${minutes} min` : "Starting now"} · {timeRange}
          </p>
          {guests ? <p className={styles.guests}>{guests}</p> : null}
        </div>
        <button
          type="button"
          className={styles.closeBtn}
          aria-label="Dismiss reminder"
          title="Dismiss"
          onClick={() => dismissReminder(due)}
        >
          <X aria-hidden size={16} />
        </button>
      </div>
      <div className={styles.actions}>
        <Button size="compact" variant="outline" onClick={() => snoozeReminder(due, 5 * 60_000)}>
          <Clock aria-hidden size={14} className="mr-1" />Snooze 5m
        </Button>
        {due.canManage !== false ? (
          <Button size="compact" variant="outline" onClick={handleMove}>
            <CalendarClock aria-hidden size={14} className="mr-1" />Move
          </Button>
        ) : null}
        {due.joinUrl ? (
          <CalendarJoinLink url={due.joinUrl} accountEmail={due.accountEmail} />
        ) : null}
        <Button size="compact" variant="ghost" onClick={() => dismissReminder(due)}>Dismiss</Button>
      </div>
    </aside>
  );
}
