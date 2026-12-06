"use client";

import styles from "./mail-mailbox-picker.module.css";

/**
 * In All Mail, Follow-ups and Receipts work in one mailbox at a time (a follow-up is written from, and
 * reconciled against, one mailbox). This says which one, and changes it in one tap. It is never shown
 * for a single mailbox.
 */
export function MailMailboxPicker({
  label,
  mailboxes,
  selectedId,
  onChoose,
}: {
  label: string;
  mailboxes: readonly { id: string; address: string }[];
  selectedId: string;
  onChoose: (id: string) => void;
}) {
  if (mailboxes.length < 2) return null;
  return (
    <div className={styles.picker} role="group" aria-label={label} data-testid="mailbox-picker">
      <p className={styles.label}>{label}</p>
      <div className={styles.options}>
        {mailboxes.map((mailbox) => (
          <button
            key={mailbox.id}
            type="button"
            className={styles.option}
            aria-pressed={mailbox.id === selectedId}
            onClick={() => mailbox.id !== selectedId && onChoose(mailbox.id)}
            data-testid="mailbox-picker-option"
          >
            {mailbox.address}
          </button>
        ))}
      </div>
    </div>
  );
}
