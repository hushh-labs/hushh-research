"use client";

import { useState } from "react";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import { MailActionButton } from "./mail-action-button";
import styles from "./mail-brief.module.css";

export function MailDraftTime({ item, busy, onChange }: {
  item: MailFollowup;
  busy: boolean;
  onChange: (plan: MailFollowup["draftPlan"]) => void;
}) {
  const [time, setTime] = useState("");
  const [instruction, setInstruction] = useState(item.fulfilment);
  if (item.draftPlan) return (
    <div className={styles.planDetails}>
      <p>Draft planned for {formatLocalDateTime(item.draftPlan.dueAt)}</p>
      <MailActionButton disabled={busy} onClick={() => onChange(undefined)}>Cancel draft plan</MailActionButton>
    </div>
  );
  return (
    <details className={styles.draftTime}>
      <summary>Prepare a draft later</summary>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!busy && Date.parse(time) > Date.now() && instruction.trim())
          onChange({ dueAt: new Date(time).toISOString(), instruction: instruction.trim() });
      }}>
        <label>Draft time · {Intl.DateTimeFormat().resolvedOptions().timeZone}
          <input type="datetime-local" required value={time} onChange={event => setTime(event.target.value)} />
        </label>
        <label>What would you like to say?
          <textarea maxLength={240} rows={2} required value={instruction} onChange={event => setInstruction(event.target.value)} />
        </label>
        <p>Prepared when your vault is open and the reply is still missing.</p>
        <MailActionButton type="submit" disabled={busy || !(Date.parse(time) > Date.now()) || !instruction.trim()}>Schedule draft</MailActionButton>
      </form>
    </details>
  );
}
