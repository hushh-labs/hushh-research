/** The private agent answered that this mailbox must be connected again before it can be read. */
export const MAIL_ACCESS_CHANGED_CODES: ReadonlySet<string> = new Set([
  "MAIL_CONNECTION_CHANGED",
  "MAIL_RECONNECT_REQUIRED",
  "MAIL_CONNECT_REQUIRED",
]);

/**
 * Asking again cannot help until the connection changes, so automatic reads stop.
 * The message stays the one the screens already show.
 */
export class MailAccessChangedError extends Error {
  readonly code: string;
  constructor(code: string) {
    super("Mailbox access changed. Check your connection.");
    this.name = "MailAccessChangedError";
    this.code = code;
  }
}

export function isMailAccessChanged(error: unknown): error is MailAccessChangedError {
  return error instanceof MailAccessChangedError;
}
