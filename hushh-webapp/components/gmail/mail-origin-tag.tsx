import type { MailOrigin } from "@/lib/mail/mail-brief-client";
import { MailboxFullName } from "./mailbox-name";
import styles from "./mail-origin-tag.module.css";

/**
 * Which mailbox an item belongs to, shown only in All Mail where several mailboxes share a list.
 * It is plain text on its own line, so a long address wraps or is cut, never overlapping an action.
 */
export function MailOriginTag({ origin, wrap = false, showLabel = false }: {
  origin?: MailOrigin;
  wrap?: boolean;
  showLabel?: boolean;
}) {
  if (!origin?.address) return null;
  return (
    <p className={wrap ? `${styles.tag} ${styles.wrap}` : styles.tag} data-testid="mail-origin">
      <span className={showLabel ? styles.label : "sr-only"}>{showLabel ? "Mailbox" : "Mailbox: "}</span>
      <MailboxFullName address={origin.address} />
    </p>
  );
}
