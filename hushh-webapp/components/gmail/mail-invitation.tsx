"use client";

import type { InvitationAnswer, MailInvitation as Invitation } from "./use-mail-invitations";
import styles from "./mail-invitation.module.css";

const ANSWERED = { accepted: "You accepted", declined: "You declined", tentative: "You said maybe" } as const;

/** Accept or Decline an invitation without opening it, or what the owner answered. `null` is nothing to answer. */
export function MailInvitation({ invitation, subject, inert, onAct }: {
  /** Undefined while the calendar is being read: its line is already there, so nothing moves when it comes. */
  invitation: Invitation | null | undefined;
  subject: string;
  inert?: boolean;
  onAct: (wants: InvitationAnswer | "undo") => void;
}) {
  if (invitation === null) return null;
  const { answer, note, canAccept, canUndo, busy } = invitation ?? { answer: null, note: "", canAccept: false, canUndo: false, busy: true };
  return (
    <div className={styles.line} role="group" aria-label={`Invitation: ${subject}`} aria-busy={busy || undefined} inert={inert}>
      {!invitation ? null : answer ? (
        <>
          <span role="status">{ANSWERED[answer]}</span>
          {canUndo ? <button type="button" className={styles.undo} aria-label={`Undo your answer to ${subject}`} onClick={() => onAct("undo")}>Undo</button> : null}
        </>
      ) : (
        <>
          <button type="button" className={styles.accept} aria-label={`Accept ${subject}`} disabled={busy || !canAccept} onClick={() => onAct("accepted")}>Accept</button>
          <button type="button" aria-label={`Decline ${subject}`} disabled={busy} onClick={() => onAct("declined")}>Decline</button>
          {note ? <span className={styles.note} title={note}>{note}</span> : null}
        </>
      )}
    </div>
  );
}
