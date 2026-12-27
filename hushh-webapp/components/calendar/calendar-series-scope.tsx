"use client";

import type { Scope } from "@/lib/calendar/invitation-review";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { nextDate } from "@/lib/calendar/invitation-series";
import styles from "./calendar-invitation-detail-dialog.module.css";

/** Which dates of a repeating invitation a reply covers. The same choice the chat review offers. */
export function SeriesScope({ event, scope, started = false, seriesDisabled = false, busy, onScope }: {
  event: CalendarInvitation; scope: Scope;
  /** The next date has begun: it can no longer be answered on its own. */
  started?: boolean; seriesDisabled?: boolean; busy: boolean; onScope: (scope: Scope) => void;
}) {
  const options = [
    { value: "series", label: "Whole series", disabled: seriesDisabled },
    { value: "instance", label: `Only ${nextDate(event)}`, disabled: started },
  ] as const;
  return (
    <div className={`${styles.quickPills} ${styles.scope}`} role="radiogroup" aria-label="Reply to">
      {options.map(option => (
        <button key={option.value} type="button" role="radio" aria-checked={scope === option.value} className={styles.quickPill}
          data-active={scope === option.value || undefined} disabled={busy || option.disabled} onClick={() => onScope(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}
