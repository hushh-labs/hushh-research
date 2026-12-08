import type { MailOrigin } from "@/lib/mail/mail-brief-client";
import styles from "./mail-origin-tag.module.css";

/**
 * Which mailbox an item belongs to, shown only in All Mail where several mailboxes share a list.
 * It is plain text on its own line, so a long address wraps or is cut, never overlapping an action.
 */
export function MailOriginTag({ origin }: { origin?: MailOrigin }) {
  if (!origin?.address) return null;
  return (
    <p className={styles.tag} data-testid="mail-origin">
      <span className="sr-only">Mailbox: </span>
      {origin.address}
    </p>
  );
}
