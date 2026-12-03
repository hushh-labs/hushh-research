import type { GoogleCalendarStatus } from "@/lib/services/google-calendar-service";

/** Ceiling any runtime may advertise. A runtime that admits fewer reports a smaller `account_limit`. */
export const CALENDAR_ACCOUNT_LIMIT = 5;

/** Accounts this runtime admits: its advertised limit, never above the shared ceiling. */
export function calendarAccountLimit(status: Pick<GoogleCalendarStatus, "account_limit">): number {
  const advertised = status.account_limit;
  return typeof advertised === "number" && Number.isInteger(advertised) && advertised >= 1
    ? Math.min(advertised, CALENDAR_ACCOUNT_LIMIT)
    : CALENDAR_ACCOUNT_LIMIT;
}

/**
 * The account menu beside the profile, like Mail's mailbox menu, offers Add account only while fewer than
 * three accounts are connected and the runtime really admits another. This is a menu rule, not a capacity:
 * the backend keeps its ceiling of five, and an account connected beyond three stays listed and usable.
 * A private agent that holds one Calendar login advertises one, so it is never offered a second.
 */
export const CALENDAR_MENU_ACCOUNT_CAP = 3;
export function calendarMenuAccountLimit(status: Pick<GoogleCalendarStatus, "account_limit">): number {
  return Math.min(calendarAccountLimit(status), CALENDAR_MENU_ACCOUNT_CAP);
}

/** An account inventory is authoritative; its absence supports legacy default only. */
export function calendarAccountStatus(status: GoogleCalendarStatus, accountId = "default") {
  if (Array.isArray(status.accounts)) {
    return status.accounts.find(account => account.account_id === accountId) ?? null;
  }
  return accountId === "default" ? status : null;
}

/** Missing IDs support legacy default cards; explicit malformed IDs never do. */
export function calendarDirectiveAccountId(payload: Record<string, unknown>): string | null {
  const value = payload.accountId;
  if (value === undefined) return "default";
  return typeof value === "string" && value.trim().length > 0 && value.length <= 128 ? value : null;
}
