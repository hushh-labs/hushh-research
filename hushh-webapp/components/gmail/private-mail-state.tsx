"use client";

import styles from "./mail-brief.module.css";

/**
 * What a tab says when no mailbox can be read. Each cause has its own words and its own
 * next step: a mailbox that lapsed is reconnected, a list that could not be checked is
 * retried, and an owner with none is invited to add one. Nothing is shown as an empty inbox.
 */
export function PrivateMailState({
  cause,
  email,
  busy = false,
  onReconnect,
  onAdd,
  onRetry,
  onShowAll,
}: {
  cause: "checking" | "failed" | "upgrade" | "expired" | "choose" | "none";
  email?: string | null;
  busy?: boolean;
  onReconnect: () => void;
  onAdd: () => void;
  onRetry: () => void;
  /** Missing when no mailbox can be read. */
  onShowAll?: () => void;
}) {
  const showAll = onShowAll && { label: "Show all mailboxes", run: onShowAll };
  const copy = {
    checking: { text: "Checking your mailboxes…", action: null },
    failed: { text: "Couldn’t check your mailboxes. Check the connection to your private agent.", action: { label: "Try again", run: onRetry } },
    upgrade: { text: `${email ? `Reconnect ${email}` : "Reconnect Gmail"} to move your mailbox onto your private agent.`, action: { label: "Reconnect", run: onReconnect } },
    expired: { text: `${email ? `Mail access for ${email}` : "Mail access"} has expired. Reconnect to see its mail.`, action: { label: "Reconnect", run: onReconnect } },
    choose: { text: "The mailbox you chose is not connected.", action: showAll },
    none: { text: "Connect a Google account to see your mail here.", action: { label: "Add account", run: onAdd } },
  }[cause];
  return (
    <div className={styles.state} role={cause === "checking" ? "status" : "alert"} data-testid="private-mail-state" data-cause={cause}>
      <p>{copy.text}</p>
      {copy.action ? (
        <button type="button" className={styles.link} disabled={busy} onClick={copy.action.run}>
          {copy.action.label}
        </button>
      ) : null}
      {cause === "expired" && showAll ? <button type="button" className={styles.link} disabled={busy} onClick={showAll.run}>{showAll.label}</button> : null}
    </div>
  );
}

/**
 * An add or reconnect sign-in that changed nothing. The message says why, and
 * Try again is a real control that repeats the same sign-in.
 */
export function PrivateMailConnectRefusal({
  message,
  busy = false,
  onRetry,
}: {
  message: string;
  busy?: boolean;
  onRetry: (() => void) | null;
}) {
  return (
    <div className={styles.state} role="alert" data-testid="private-mail-connect-refusal">
      <p>{message}</p>
      {onRetry ? (
        <button type="button" className={styles.link} disabled={busy} onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}
