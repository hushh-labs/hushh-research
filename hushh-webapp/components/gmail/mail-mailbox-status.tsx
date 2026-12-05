"use client";

import styles from "./mail-mailbox-status.module.css";

export type MailboxStatus = {
  id: string;
  address: string;
  /** How many cards wait on the owner in this mailbox. Null until the mailbox has been read. */
  waiting: number | null;
  updating: boolean;
  failed: boolean;
  /** The mailbox is waiting for the owner to say how far back to look. */
  window: boolean;
};

/**
 * All Mail's one line per mailbox: how many things wait on the owner, and whether that mailbox is
 * being checked, could not be checked, or is waiting on a choice. Each mailbox is read on its own, so
 * one that fails is named here and never makes the others look unfinished. Choosing a row opens that
 * mailbox by itself.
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
  if (lanes.length < 2) return null;
  return (
    <ul className={styles.list} aria-label="Mailboxes" data-testid="mailbox-status">
      {lanes.map((lane) => {
        const state = lane.failed ? "could not be checked" : lane.window ? "waiting for you" : lane.updating ? "checking" : null;
        return (
          <li key={lane.id} className={styles.item} data-failed={lane.failed ? "true" : undefined}>
            <button
              type="button"
              className={styles.row}
              onClick={() => onOpen(lane.id)}
              aria-label={`${lane.address}${lane.waiting ? `, ${lane.waiting} need you` : ""}${state ? `, ${state}` : ""}. Open this mailbox`}
              data-testid="mailbox-status-row"
            >
              <span className={styles.address}>{lane.address}</span>
              <span className={styles.meta}>
                {lane.failed ? "Could not check" : lane.window ? "Choose how far back" : lane.updating && lane.waiting === null ? "Checking…" : lane.waiting ? `${lane.waiting} need you` : "Nothing waiting"}
              </span>
            </button>
            {lane.failed ? (
              <button type="button" className={styles.retry} onClick={onRetry} data-testid="mailbox-status-retry">
                Try again
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
