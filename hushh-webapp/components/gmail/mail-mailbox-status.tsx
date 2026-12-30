"use client";

import { NO_AI_CREDIT } from "@/lib/mail/mail-overview-copy";
import type { usePrivateMailSession } from "@/lib/mail/private-mail-session";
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

export function MailMailboxStatus({ session }: {
  session: NonNullable<ReturnType<typeof usePrivateMailSession>>;
}) {
  const { fullOf } = useMailboxNames();
  const failed = session.viewAll ? session.lanes.filter(lane => lane.error)
    : session.selected && session.briefError ? [{ mailbox: session.selected, error: session.briefError }] : [];
  if (!failed.length) return null;
  return (
    <ul className={styles.list} aria-label="Mailboxes that could not be checked" data-testid="mailbox-status">
      {failed.map(({ mailbox, error }) => {
        const address = mailbox.email ?? "";
        const reason = error === "no_credit" ? NO_AI_CREDIT : error === "waking" ? "One is waking up." : "Could not check";
        return (
          <li key={mailbox.accountId} className={styles.item} data-failed="true">
            {session.viewAll ? (
              <button
                type="button"
                className={styles.row}
                onClick={() => session.choose(mailbox.accountId)}
                aria-label={`${fullOf(address)}, ${reason} Open this mailbox`}
                data-testid="mailbox-status-row"
              >
                <MailboxName className={styles.address} address={address} />
                <span className={styles.meta}>{reason}</span>
              </button>
            ) : <div className={styles.row}>{reason}</div>}
            <button type="button" className={styles.retry} onClick={() => session.retryMailbox(mailbox.accountId)} data-testid="mailbox-status-retry">
              Try again
            </button>
          </li>
        );
      })}
    </ul>
  );
}
