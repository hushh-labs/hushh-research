"use client";

import { useId, useState } from "react";

import { RECOMMENDED_SCAN_WINDOW, SCAN_WINDOW_CHOICES, type ScanWindowDays } from "@/lib/mail/mail-brief-client";
import styles from "./mail-scan-window.module.css";

const LABEL: Record<ScanWindowDays, string> = {
  1: "Last 24 hours",
  7: "Last 7 days",
  30: "Last 30 days",
  90: "Last 90 days",
};

/**
 * Asked once, when a mailbox is first read: how far back One looks. Nothing is read until the owner
 * answers, and One never reads further back than they chose. 7 days is preselected, with no label on it.
 */
export function MailScanWindowChoice({ busy, onChoose, mailbox }: { busy: boolean; onChoose: (days: ScanWindowDays) => void; mailbox?: string }) {
  const [days, setDays] = useState<ScanWindowDays>(RECOMMENDED_SCAN_WINDOW);
  const group = useId();
  return (
    <form
      className={styles.card}
      data-testid="scan-window"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) onChoose(days);
      }}
    >
      <fieldset className={styles.fieldset} disabled={busy}>
        <legend className={styles.legend}>How far back should One look?</legend>
        <p className={styles.note}>{mailbox ? `For ${mailbox}. ` : ""}One reads this far back once, then only what changes.</p>
        <div className={styles.options} role="radiogroup" aria-label="How far back should One look?">
          {SCAN_WINDOW_CHOICES.map((choice) => (
            <label key={choice} className={styles.option} data-checked={choice === days ? "true" : undefined}>
              <input
                type="radio"
                name={`scan-window-${group}`}
                className={styles.radio}
                value={choice}
                checked={choice === days}
                onChange={() => setDays(choice)}
              />
              <span className={styles.label}>{LABEL[choice]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <button type="submit" className={styles.continue} disabled={busy} data-testid="scan-window-continue">
        Continue
      </button>
    </form>
  );
}
