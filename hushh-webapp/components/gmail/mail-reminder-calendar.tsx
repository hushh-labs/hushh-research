"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo } from "react";
import { toast } from "sonner";

import { CalendarBookingDialog } from "@/components/calendar/calendar-booking-dialog";
import { useAuth } from "@/hooks/use-auth";
import { notifyCalendarChanged } from "@/lib/calendar/calendar-refresh";
import { useCalendarConnectionStatus } from "@/lib/calendar/use-calendar-connection-status";
import { localInstant, type ReminderRow } from "@/lib/mail/mail-reminder-model";
import { ROUTES } from "@/lib/navigation/routes";
import { knownConnectorCustody } from "@/lib/one/connector-custody";
import { useVault } from "@/lib/vault/vault-context";
import { BriefDialog } from "./mail-brief-menu";
import menuStyles from "./mail-brief-menu.module.css";
import briefStyles from "./mail-brief.module.css";
import styles from "./mail-reminders.module.css";

const NOBODY = new Map();
const HALF_HOUR = 30 * 60_000;

/** Nine in the morning of its day, or the time the owner gave it. Once that has passed, the next half hour. */
function startOf(row: ReminderRow, now: Date): Date {
  const at = localInstant(row.date, row.task?.time || "09:00");
  return at && at > now ? at : new Date(Math.ceil((now.getTime() + 60_000) / HALF_HOUR) * HALF_HOUR);
}

/**
 * Puts a reminder's date in the owner's Google Calendar, through Calendar's own review: nothing is created before
 * they confirm it. Without a connected calendar it offers to connect one. No AI is asked.
 */
export function MailReminderCalendar({ row, now, onClose, onUnlock }: { row: ReminderRow; now: Date; onClose: () => void; onUnlock: () => void }) {
  const router = useRouter();
  const { user, userId } = useAuth();
  const { vaultOwnerToken } = useVault();
  const idToken = useCallback(() => user!.getIdToken(), [user]);
  const calendar = useCalendarConnectionStatus({ userId: userId ?? null, idTokenProvider: user ? idToken : null });
  const accounts = calendar.status?.accounts ?? [];
  const account = accounts.find((item) => item.connected && item.access_level === "manage") ?? accounts.find((item) => item.connected);
  const start = useMemo(() => startOf(row, now), [row]); // eslint-disable-line react-hooks/exhaustive-deps -- The clock must not move a time being edited.
  const privateOwner = Boolean(userId && knownConnectorCustody(userId));

  if (userId && account && (vaultOwnerToken || privateOwner)) return (
    <CalendarBookingDialog
      opening={{
        start_at: start.toISOString(), end_at: new Date(start.getTime() + HALF_HOUR).toISOString(),
        accountId: account.account_id, scope: accounts.length > 1 ? "all" : "account", titleHint: row.title, reviewFirst: true, personal: true,
      }}
      accounts={accounts}
      people={NOBODY}
      accountPeople={NOBODY}
      userId={userId}
      token={vaultOwnerToken ?? null}
      privateOwner={privateOwner}
      timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone}
      alternatives={[]}
      onClose={onClose}
      onConflict={() => undefined}
      onRequireWrite={() => router.push(ROUTES.CALENDAR)}
      onConfirmed={() => {
        notifyCalendarChanged(userId);
        toast.success("Added to your calendar");
        onClose();
      }}
    />
  );
  return (
    <BriefDialog open onOpenChange={(open) => { if (!open) onClose(); }} title="Add to calendar" description={row.title}>
      {account ? (
        <div className={menuStyles.actions}>
          <button type="button" className={menuStyles.primary} onClick={onUnlock}>Unlock your vault</button>
        </div>
      ) : calendar.error ? (
        <p className={styles.problem} role="alert">Couldn’t reach Calendar. <button type="button" className={briefStyles.link} onClick={calendar.refresh}>Try again</button></p>
      ) : calendar.loaded ? (
        <>
          <p className={styles.note}>Connect Google Calendar to add this date.</p>
          <div className={`${menuStyles.actions} mt-4`}>
            <Link href={ROUTES.CALENDAR} className={menuStyles.primary} data-testid="reminder-connect-calendar">Connect Calendar</Link>
          </div>
        </>
      ) : <p className={styles.note} role="status">Checking Calendar</p>}
    </BriefDialog>
  );
}
