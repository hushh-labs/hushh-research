import type { CalendarDisconnectReview, GoogleCalendarStatus } from "@/lib/services/google-calendar-service";

/** Ceiling any runtime may advertise. A runtime that admits fewer reports a smaller `account_limit`. */
export const MAX_CALENDAR_ACCOUNTS = 3;
export const CALENDAR_ACCOUNT_LIMIT = MAX_CALENDAR_ACCOUNTS;

/** Accounts this runtime admits: its advertised limit, never above the shared ceiling. */
export function calendarAccountLimit(status: Pick<GoogleCalendarStatus, "account_limit">): number {
  const advertised = status.account_limit;
  return typeof advertised === "number" && Number.isInteger(advertised) && advertised >= 1
    ? Math.min(advertised, CALENDAR_ACCOUNT_LIMIT)
    : CALENDAR_ACCOUNT_LIMIT;
}

export const CALENDAR_MENU_ACCOUNT_CAP = MAX_CALENDAR_ACCOUNTS;
export const calendarMenuAccountLimit = calendarAccountLimit;

/** An account inventory is authoritative; its absence supports legacy default only. */
export function calendarAccountStatus(status: GoogleCalendarStatus, accountId = "default") {
  if (Array.isArray(status.accounts)) {
    return status.accounts.find(account => account.account_id === accountId) ?? null;
  }
  return accountId === "default" ? status : null;
}

/**
 * What a screen says about Calendar as a whole. It works while any account works; lapsed accounts are noted beside
 * that. Reads and actions bound to the main account keep checking the main account itself.
 */
export function calendarConnection(status: GoogleCalendarStatus | null | undefined) {
  const accounts = status?.accounts ?? [];
  const mainWorks = status?.connected === true && status.status !== "needs_reauth";
  const working = accounts.filter(account => account.connected && account.status !== "needs_reauth");
  const lapsed = accounts.filter(account => account.status === "needs_reauth").map(account => account.google_email);
  if (status?.status === "needs_reauth" && !accounts.some(account => account.account_id === "default")) {
    lapsed.unshift(status.google_email ?? null);
  }
  const connected = mainWorks || working.length > 0;
  return {
    connected,
    needsReconnect: !connected && lapsed.length > 0,
    email: (mainWorks ? status?.google_email : working[0]?.google_email)?.trim() || null,
    workingCount: working.length,
    lapsed,
    lapsedNote: connected ? lapsedAccountsNote(lapsed) : null,
  };
}

/** Names the one account to reconnect, or counts them. */
export function lapsedAccountsNote(emails: readonly (string | null | undefined)[]): string | null {
  if (!emails.length) return null;
  if (emails.length > 1) return `${emails.length} accounts need reconnecting`;
  return `${emails[0]?.trim() || "1 account"} needs reconnecting`;
}

/** Missing IDs support legacy default cards; explicit malformed IDs never do. */
export function calendarDirectiveAccountId(payload: Record<string, unknown>): string | null {
  const value = payload.accountId;
  if (value === undefined) return "default";
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128 ? value : null;
}

/** What the owner reviews before removing a Calendar account, taken from the status they are looking at. */
export function calendarDisconnectReview(status: GoogleCalendarStatus | null | undefined, accountId: string): CalendarDisconnectReview {
  const account = status?.accounts?.find(item => item.account_id === accountId);
  return { credentialId: account?.credential_id ?? null, email: account?.google_email ?? (accountId === "default" ? status?.google_email ?? null : null), legacy: status?.account_list === "legacy" };
}
