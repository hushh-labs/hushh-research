"use client";

import { useState } from "react";

import type { SmartReply } from "@/lib/services/mail-followups-service";
import styles from "./mail-smart-replies.module.css";

/**
 * A few short replies for an email that asks the owner something. They were written with the draft,
 * so choosing one only fills the message: no model call, nothing sent, and the owner can still edit
 * every word. A choice never overwrites the owner's own edits without asking.
 */
export function MailSmartReplies({
  suggestions,
  body,
  generated,
  onChoose,
}: {
  suggestions: readonly SmartReply[];
  /** The message as it is now. */
  body: string;
  /** The message as it was written for the owner, before any edit. */
  generated: string;
  onChoose: (body: string) => void;
}) {
  const [asking, setAsking] = useState<SmartReply | null>(null);
  if (!suggestions.length) return null;
  // Text that is still what was written for the owner (the default, or one of the suggestions) is
  // not the owner's own work, so replacing it needs no question.
  const untouched = !body.trim() || body === generated || suggestions.some((item) => item.body === body);
  function choose(item: SmartReply) {
    if (untouched) {
      setAsking(null);
      onChoose(item.body);
    } else setAsking(item);
  }
  return (
    <div className={styles.wrap} data-testid="smart-replies">
      <span className={styles.label} id="smart-replies-label">Suggested replies</span>
      <ul className={styles.chips} aria-labelledby="smart-replies-label">
        {suggestions.map((item) => (
          <li key={item.label}>
            <button type="button" className={styles.chip} aria-pressed={body === item.body} onClick={() => choose(item)}>
              {item.label}
            </button>
          </li>
        ))}
      </ul>
      {asking && (
        <p className={styles.confirm} role="alert">
          Replace your edits with “{asking.label}”?
          <button type="button" onClick={() => { onChoose(asking.body); setAsking(null); }}>Replace</button>
          <button type="button" onClick={() => setAsking(null)}>Keep mine</button>
        </p>
      )}
    </div>
  );
}
