"use client";

import { useMailboxNames } from "@/lib/mail/use-mailbox-names";
import { MailboxName } from "./mailbox-name";
import styles from "./mail-mailbox-status.module.css";

/**
 * Mailboxes the owner chose that cannot be read, named above the mail that is shown. Mail never switches to
 * another mailbox in their place without a word.
 */
export function MailboxesUnavailable({ mailboxes, busy, onSignIn }: {
  mailboxes: readonly { id: string; address: string }[];
  busy: boolean;
  onSignIn: (id: string) => void;
}) {
  const { nameOf, fullOf } = useMailboxNames();
  if (!mailboxes.length) return null;
  return (
    <ul className={styles.list} aria-label="Mailboxes not shown" data-testid="mailboxes-unavailable">
      {mailboxes.map(({ id, address }) => (
        <li key={id} className={styles.item}>
          <div className={styles.row}>
            <MailboxName className={styles.address} address={address} />
            {nameOf(address) === address ? null : <span className={styles.meta}>{address}</span>}
            <span className={styles.meta}>Needs sign-in. Its mail is not shown.</span>
          </div>
          <button type="button" className={styles.retry} disabled={busy} onClick={() => onSignIn(id)} aria-label={`Sign in to ${fullOf(address)}`}>
            Sign in
          </button>
        </li>
      ))}
    </ul>
  );
}

export type MailboxStatus = {
  id: string;
  address: string;
  /** How many cards wait on the owner in this mailbox. Null until the mailbox has been read. */
  waiting: number | null;
  updating: boolean;
  failed: boolean;
};

/**
 * All Mail never lists its mailboxes: each card already names the mailbox it came from, and a list on
 * top only pushed the owner's real work down the screen. The one thing worth interrupting for is a
 * mailbox that could not be read, because its cards would otherwise go missing without a word. That
 * mailbox is named here with a way to try again; when every mailbox is fine nothing renders.
 */
export function MailMailboxStatus({
  lanes,
  onOpen,
  onRetry,
}: {
  lanes: readonly MailboxStatus[];
  onOpen: (id: string) => void;
  onRetry: () => void;
}) {
  const { fullOf } = useMailboxNames();
  const failed = lanes.filter((lane) => lane.failed);
  if (lanes.length < 2 || !failed.length) return null;
  return (
    <ul className={styles.list} aria-label="Mailboxes that could not be checked" data-testid="mailbox-status">
      {failed.map((lane) => (
        <li key={lane.id} className={styles.item} data-failed="true">
          <button
            type="button"
            className={styles.row}
            onClick={() => onOpen(lane.id)}
            aria-label={`${fullOf(lane.address)}, could not be checked. Open this mailbox`}
            data-testid="mailbox-status-row"
          >
            <MailboxName className={styles.address} address={lane.address} />
            <span className={styles.meta}>Could not check</span>
          </button>
          <button type="button" className={styles.retry} onClick={onRetry} data-testid="mailbox-status-retry">
            Try again
          </button>
        </li>
      ))}
    </ul>
  );
}
