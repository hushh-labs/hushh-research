import type { MailOrigin } from "@/lib/mail/mail-brief-client";
import { MailboxFullName } from "./mailbox-name";
import styles from "./mail-origin-tag.module.css";

/**
 * Which mailbox an item belongs to, shown only in All Mail where several mailboxes share a list.
 */
export function MailOriginTag({ origin, showLabel = false }: {
  origin?: MailOrigin;
  showLabel?: boolean;
}) {
  if (!origin?.address) return null;
  return (
    <p className={styles.tag} data-testid="mail-origin">
      <span className={showLabel ? styles.label : "sr-only"}>{showLabel ? "Mailbox" : "Mailbox: "}</span>
      <MailboxFullName address={origin.address} />
    </p>
  );
}
