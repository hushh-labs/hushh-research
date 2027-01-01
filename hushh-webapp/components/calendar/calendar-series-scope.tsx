"use client";

import { useId } from "react";
import type { Scope } from "@/lib/calendar/invitation-review";
import { SCOPES } from "@/lib/calendar/invitation-series";
import { moveRadioFocus } from "./calendar-meeting-parts";
import styles from "./calendar-series-scope.module.css";

export const SCOPE_HINTS: Record<Scope, string> = {
  instance: "",
  following: "Up to 60 dates in the next year.",
  series: "Dates you already answered stay the same.",
};

/** Google's own choice for a repeating meeting: this event, this and following, or all events. */
export function SeriesScope({ scope, date, following = true, off = [], busy, onScope }: {
  scope: Scope;
  /** The one date "This event" means, where the screen does not already show it. */
  date?: string;
  /** False on a server that can't answer the later dates yet: the choice is not shown. */
  following?: boolean;
  /** Choices that can't be made now. */
  off?: readonly Scope[];
  busy: boolean; onScope: (scope: Scope) => void;
}) {
  const hint = scope === "instance" ? date : SCOPE_HINTS[scope];
  const hintId = useId();
  return (
    <div className={styles.group}>
      <div className={styles.options} role="radiogroup" aria-label="Reply to" aria-describedby={hint ? hintId : undefined} onKeyDown={moveRadioFocus}>
        {SCOPES.filter(option => following || option.value !== "following").map(option => (
          <button key={option.value} type="button" role="radio" aria-checked={scope === option.value} className={styles.option}
            disabled={busy || off.includes(option.value)} onClick={() => onScope(option.value)}>
            {option.label}
          </button>
        ))}
      </div>
      {hint ? <p id={hintId} className={styles.hint}>{hint}</p> : null}
    </div>
  );
}
