"use client";

import { PersonAvatar } from "@/components/app-ui/person-avatar";
import { personTone } from "@/lib/calendar/calendar-person-tone";
import { cn } from "@/lib/utils";
import styles from "./calendar-person-avatar.module.css";

/**
 * One guest's face in Calendar: their Hussh photo when this screen has it, else their initials on a colour of
 * their own. The colour follows the name shown, so it does not change when the guest's address arrives later.
 */
export function CalendarGuestAvatar({ name, email, photoUrl, className }: {
  name: string; email?: string | null; photoUrl?: string | null; className?: string;
}) {
  return <PersonAvatar fallback="initials" className={cn(styles.guest, className)} fallbackClassName={styles.guestInitials}
    data-tone={personTone(name || email || "")} name={name} email={email} photoUrl={photoUrl} />;
}
