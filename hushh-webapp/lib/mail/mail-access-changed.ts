/** The private agent answered that this mailbox must be connected again before it can be read. */
export const MAIL_ACCESS_CHANGED_CODES: ReadonlySet<string> = new Set([
  "MAIL_CONNECTION_CHANGED",
  "MAIL_RECONNECT_REQUIRED",
  "MAIL_CONNECT_REQUIRED",
]);

/**
 * The mailbox's connection is not the one this read was for. When `code` says it must be
 * connected again, asking cannot help until then, so automatic reads stop.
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
