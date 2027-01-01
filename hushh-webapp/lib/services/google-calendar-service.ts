import { oneWebOrigin } from "@/lib/desktop/account";
import { MAX_CALENDAR_ACCOUNTS, calendarAccountLimit } from "@/lib/calendar/calendar-account-status";
import { forgetCalendarCopies } from "@/lib/calendar/calendar-schedule-resource";
import { reviewBoardBooking, type CalendarBoardBookingInput, type CalendarBoardBookingReview, type CalendarExecution } from "@/lib/calendar/calendar-board-booking";
export type { CalendarBoardBookingInput, CalendarBoardBookingReview, CalendarExecution } from "@/lib/calendar/calendar-board-booking";
import {
  captureConnectorCustodyScope,
  hasPrivateConnectorCustody,
  ownerUsesPrivateConnectorCustody,
  rememberPrivateConnectorCustody,
  sessionUsesPrivateConnectorCustody,
} from '@/lib/one/connector-custody';
import { privateGoogleStatus, privateGoogleAccounts, disconnectPrivateGoogle, disconnectPrivateGoogleAccount, confirmPrivateGoogleAction, cancelPrivateCalendarAction, requireCalendarReviewCancelled, requireSharedGoogleExchange, readOwnerConnectorWithWake, PrivateGoogleUnsupportedError, PrivateGoogleAccountListUnsupportedError, type PrivateGoogleAccount } from './private-google-connections';
import { privateCalendarEvents } from "./private-google-task-sources";
import { ApiService } from "@/lib/services/api-service";
import type { GoogleConnectionStatus } from "@/lib/services/google-connection-service";
import { GoogleCalendarError, calendarError, scheduleRead, scheduleRequest, type CalendarSource } from "@/lib/services/google-calendar-transport";
export { GoogleCalendarError, calendarFailure } from "@/lib/services/google-calendar-transport";
export type { CalendarReadRecovery, CalendarSource } from "@/lib/services/google-calendar-transport";

export type GoogleCalendarAccount = {
  account_id: string;
  google_email: string | null;
  google_email_verified?: boolean;
  profile_photo_url?: string | null;
  status: "connected" | "needs_reauth" | "disconnected";
  connected: boolean;
  access_level: "read" | "manage" | null;
  calendar_list_access: boolean;
  gmail_read_enabled?: boolean;
  guest_photo_access?: boolean;
  scope_csv?: string;
  grant_generation?: string;
  provider_subject_sha256?: string;
  hosted_domain?: string | null;
  /** A private agent's own id for this login. A removal is reviewed against it, so another login is never removed in its place. */
  credential_id?: string;
};
/**
 * What the owner reviewed before removing a Calendar account on a private agent. The removal goes through only
 * while the agent still holds this same login; otherwise the owner reviews it again.
 */
export type CalendarDisconnectReview = {
  credentialId: string | null;
  email: string | null;
  /** The agent has no account list, so it holds one login by design. Not the same as a list that failed to load. */
  legacy: boolean;
};
export type GoogleCalendarStatus = GoogleConnectionStatus & {
  /** How a private agent answered the account list: it listed them, it cannot list them, or the read failed. */
  account_list?: "listed" | "legacy" | "unavailable";
  accounts?: GoogleCalendarAccount[];
  account_limit?: number;
  over_limit?: boolean;
  reason_code?: "account_cap_exceeded" | "calendar_account_unavailable";
  unsupported_account_count?: number;
  /** The hub holds no Calendar credential for this owner: their Google custody is the private agent. */
  private_agent_required?: boolean;
};

type OAuthStart = {
  authorize_url: string;
  redirect_uri: string;
  expires_at: string;
};
export type NativeMailScope = "read" | "send";

type NativeOAuthStart = {
  configured: boolean;
  server_client_id: string;
  service: "calendar";
  access_level: "read" | "manage";
  state: string;
  include_calendar_list?: boolean;
  include_guest_photos?: boolean;
  include_meeting_files?: boolean;
  include_mail_access?: boolean;
  /** Only the Mail scopes this owner's Mail does not hold yet. Absent means the whole pair. */
  mail_scopes?: NativeMailScope[];
};

import type { CalendarEventTime, CalendarEventSummary, CalendarEventsResponse } from "@/lib/calendar/calendar-event-types";
export type { CalendarEventTime, CalendarEventSummary, CalendarEventsResponse } from "@/lib/calendar/calendar-event-types";

export type CalendarOpening = { start_at: string; end_at: string; available_until?: string };
export type CalendarDailyResponse = CalendarEventsResponse & { date: string; time_zone: string; calendars: CalendarSource[]; unreadable_calendars: CalendarSource[]; calendar_options?: CalendarSource[] };
export type CalendarAvailability = { windows: (CalendarOpening & { duration_minutes: number })[]; full_count: number; requested_duration_minutes: number; time_zone: string; date: string; time_min: string; time_max: string; calendars: CalendarSource[]; calendar_options?: CalendarSource[] };
export type CalendarBoardAccount = {
  account_id: string;
  google_email: string;
  profile_photo_url?: string | null;
  connection_status: string;
  status: "complete" | "incomplete" | "needs_reauth";
  events: CalendarEventSummary[];
  calendars?: CalendarSource[];
  calendar_options?: CalendarSource[];
  unreadable_calendars: CalendarSource[];
  free_windows: CalendarOpening[];
  checked_at?: string;
  error?: string;
  reason_code?: string;
};
export type CalendarBoardConflict = {
  left: { account_id: string; calendar_id: string; event_id: string };
  right: { account_id: string; calendar_id: string; event_id: string };
  start_at: string;
  end_at: string;
};
export type CalendarBoardDay = {
  over_limit?: boolean; reason_code?: "account_cap_exceeded" | "calendar_account_unavailable";
  date: string; time_zone: string; duration_minutes: 15 | 30 | 60;
  accounts: CalendarBoardAccount[]; people?: CalendarInvitationsResponse["people"]; complete: boolean; conflicts_complete: boolean;
  conflicts: CalendarBoardConflict[]; shared_free_windows: CalendarOpening[]; checked_at: string;
};
/** Events on every connected account across inclusive civil dates; free time and conflicts stay with the day read. */
export type CalendarBoardRangeAccount = {
  account_id: string; google_email: string; connection_status: string; status: "complete" | "incomplete" | "needs_reauth";
  events: CalendarEventSummary[]; unreadable_calendars: CalendarSource[]; error?: string; reason_code?: string;
};
export type CalendarBoardRange = { over_limit?: boolean; reason_code?: "account_cap_exceeded"; start_date: string; end_date: string; time_zone: string; accounts: CalendarBoardRangeAccount[]; complete: boolean; checked_at: string };
export type CalendarEventRef = { account_id: string; calendar_id: string; event_id: string };
export type CalendarConflictPreview = {
  kind: "keep" | "decline"; ref: CalendarEventRef; title: string;
  account_email: string; start: CalendarEventTime; end: CalendarEventTime;
  action: string; recipient?: string; sender_label?: string; subject?: string; message?: string;
};
export type CalendarConflictReview = {
  review_id: string; review_token: string; expires_at: string; previews: CalendarConflictPreview[];
};
export type CalendarConflictOutcome = {
  kind: "keep" | "decline"; ref: CalendarEventRef;
  calendar: "kept" | "accepted" | "declined" | "failed" | "unknown";
  email: "not_sent" | "sent" | "failed" | "unknown";
  calendar_error?: string | null; email_error?: string | null; error?: string;
};
export type CalendarConflictResult = { results: CalendarConflictOutcome[]; complete: boolean };
export type CalendarInvitation = CalendarEventSummary & {
  next_time?: string; recurrence_summary?: string; instance_count?: number; conflict_summary?: string;
  review_ref?: string; review_revision?: string; series_available?: boolean; following_available?: boolean; daily_block?: boolean;
  /** The name its email in the Inbox carries for it. */ mail_ref?: string;
  attendees_omitted?: boolean;
 id: string; calendar_id: string; response_status: "needsAction" | "accepted" | "declined" | "tentative"; can_respond: boolean; conflicts: CalendarEventSummary[] };
export type CalendarInvitationsResponse = { /** Signed rows for whole-series replies. Absent from an older agent, which answers one date at a time. */ review?: unknown; receipts?:import("@/lib/calendar/invitation-review").Result[]; account_email?: string; events: CalendarInvitation[]; people?: Record<string, { userId: string; displayName: string | null; photoUrl: string | null }>; pending_count: number; time_zone: string; start_at: string; end_at: string; complete: boolean; unreadable_calendars: CalendarSource[] };
export type CalendarInvitationAvailability = {
  /** `free` only when every connected account and calendar was read; otherwise `unknown`, never free. */
  state: "free" | "busy" | "unknown"; complete: boolean; checked_at: string;
  accounts: { account_id: string; account_email: string | null; invited: boolean; status: "checked" | "incomplete" | "unavailable"; reason_code?: string; calendars: { id: string; name: string }[]; unchecked_calendars: { id: string; name: string }[] }[];
  suggested_openings: { start_at: string; end_at: string }[];
};
export type CalendarHold = { hold_id: string; state: "creating" | "active" | "releasing" | "uncertain" | "released" | "expired" | "confirmed" | "failed"; reason: string | null; calendar_id: string; start_at: string; end_at: string; expires_at: string; /** The invitation this time was offered for: the hub names its calendar and event, a private agent its keyed digest. */ invitation?: { calendar_id?: string; event_id?: string; id?: string } | null };
/** One change after a position: identifiers, status and times only. Event content is never in the feed. */
export type CalendarSyncChange = { event_id: string; status: string; start_at: string | null; end_at: string | null; all_day: boolean; recurring_event_id: string | null; is_recurring_master: boolean; change_seq: number };
export type CalendarSyncResult = { sync: { state: "ready" | "busy" | "failed" | "gone"; changed: number; full: boolean; reason?: string } | null; change_seq: number; changes: CalendarSyncChange[]; complete: boolean };
const SYNC_STATES = ["ready", "busy", "failed", "gone"];
const HOLD_STATES = ["creating", "active", "releasing", "uncertain", "released", "expired", "confirmed", "failed"];
export type CalendarAttendanceReview = { exact_time?: boolean; /** Present only when a private hold of the offered time was requested. */ hold?: { hours: number }; response_status?: "accepted" | "declined" | "tentative"; calendar_id?: string; conflicts?: (CalendarEventSummary & { account_id?: string; account_email?: string })[]; unchecked_calendars?: string[]; availability?: CalendarInvitationAvailability | null; openings?: CalendarOpening[]; review_id: string; review_token: string; title: string; start?: CalendarEventTime; end?: CalendarEventTime; recipient: string | null; subject: string | null; message: string | null; rescheduling_link: string | null; sender_label: string | null; expires_at: string };
export type CalendarAttendanceResult = { hold?: CalendarHold; calendar: "accepted" | "declined" | "tentative" | "failed" | "unknown"; email: "not_sent" | "sent" | "failed" | "unknown"; calendar_error: string | null; email_error: string | null; /** What a reply to more than one date did. */ series?: unknown };
export type CalendarWindowParams = { vaultOwnerToken: string; date: string; timeZone: string; startTime: string; endTime: string; durationMinutes: 15 | 30 | 60 };
type AttendanceReviewInput = Omit<CalendarWindowParams, "durationMinutes"> & { durationMinutes: number; accountId?: string; expectedAccountEmail?: string; responseStatus?: "accepted" | "declined" | "tentative"; firebaseIdToken: string; signal?: AbortSignal; isEffectCurrent?: () => boolean; eventId: string; calendarId?: string; offerTimes: boolean; sendMessage?: boolean; mailOnlyRetry?: boolean; exactTime?: boolean; message: string; declineReason?: string; composeMessage?: boolean; hold?: boolean; signature?: string };

/** One Calendar login the agent holds, as the board names it: the primary is `default`, every other is its own public id. */
function privateCalendarAccount(account: PrivateGoogleAccount): GoogleCalendarAccount {
  const connected = account.status === 'connected' && account.capabilities.read;
  return {
    account_id: account.isDefault ? 'default' : account.accountId,
    google_email: account.email,
    ...(account.credentialId ? { credential_id: account.credentialId } : {}),
    status: connected ? 'connected' : 'needs_reauth',
    connected,
    access_level: connected ? account.accessLevel : null,
    calendar_list_access: connected && account.capabilities.calendarList === true,
  };
}

type PrivateCalendarList = { state: "listed"; accounts: GoogleCalendarAccount[] } | { state: "legacy" | "unavailable" };

/** Every Calendar login the agent holds. An older agent that has no list is told apart from a read that failed. */
async function privateCalendarAccounts(): Promise<PrivateCalendarList> {
  try { return { state: "listed", accounts: (await privateGoogleAccounts('calendar')).map(privateCalendarAccount) }; }
  catch (error) { return { state: error instanceof PrivateGoogleAccountListUnsupportedError ? "legacy" : "unavailable" }; }
}

/** The private agent's own account(s) of Calendar; the hub never sees these credentials. */
async function privateCalendarStatus(): Promise<GoogleCalendarStatus> {
  const [value, list] = await Promise.all([privateGoogleStatus('calendar'), privateCalendarAccounts()]);
  const listed = list.state === "listed" ? list.accounts : null;
  const connected = value.status === 'connected' && value.capabilities.read;
  const calendarListAccess = connected && value.capabilities.calendarList === true;
  const primary = connected
    ? { account_id: 'default', google_email: value.accountEmail ?? null, status: 'connected' as const, connected: true as const,
        access_level: value.accessLevel, calendar_list_access: calendarListAccess }
    : null;
  // The agent's own list names every login it holds. Without it, only the primary is known and the
  // others are reported as not checked, never as absent.
  const accounts = listed ?? (primary ? [primary] : []);
  const unchecked = listed ? 0 : value.unsupportedAccountCount ?? 0;
  const overLimit = accounts.length + unchecked > MAX_CALENDAR_ACCOUNTS;
  return {
    configured: true,
    connected,
    status:
      value.status === 'absent'
        ? 'disconnected'
        : value.status === 'connected' && !value.capabilities.read
          ? 'needs_reauth'
          : value.status,
    access_level: value.accessLevel,
    scope_csv: '',
    calendar_list_access: calendarListAccess,
    ...(value.accountEmail ? { google_email: value.accountEmail } : {}),
    account_list: list.state,
    account_limit: listed ? MAX_CALENDAR_ACCOUNTS : 1,
    ...(unchecked ? { unsupported_account_count: unchecked } : {}),
    ...(overLimit ? { over_limit: true, reason_code: "account_cap_exceeded" as const }
      : unchecked ? { reason_code: "calendar_account_unavailable" as const } : {}),
    accounts,
  };
}

const accountChanged = () => new GoogleCalendarError(
  "This Calendar account changed. Review it again before disconnecting.", "calendar_connection_changed", 409);
const accountUnverified = () => new GoogleCalendarError(
  "Your agent's Calendar accounts could not be checked, so nothing was disconnected. Try again.", "calendar_account_unverified", 503);

/**
 * Disconnect one Calendar login on the agent. The login removed is the one the owner reviewed: when the agent
 * now holds a different one under that name (the primary moved, an account was swapped), nothing is removed and
 * the owner reviews again. A list that fails to load is never read as "one login".
 */
async function disconnectPrivateCalendarAccount(boardAccountId: string, review?: CalendarDisconnectReview): Promise<void> {
  let held: PrivateGoogleAccount[];
  try { held = await privateGoogleAccounts('calendar'); }
  catch (error) {
    if (!(error instanceof PrivateGoogleAccountListUnsupportedError)) throw accountUnverified();
    // An agent with no account list holds one login by design, and only the primary can be named. It is
    // removed only when the agent confirms no other login is held and it is still the one reviewed.
    if (boardAccountId !== 'default') throw new GoogleCalendarError("This Calendar account is unavailable here.", "calendar_account_unavailable", 422);
    if (review?.credentialId) throw accountChanged();
    const own = await privateGoogleStatus('calendar');
    if ((own.unsupportedAccountCount ?? 0) > 0)
      throw new GoogleCalendarError("This Calendar account is unavailable here.", "calendar_account_unavailable", 422);
    if (review?.email && own.accountEmail && review.email.toLowerCase() !== own.accountEmail.toLowerCase()) throw accountChanged();
    await disconnectPrivateGoogle('calendar');
    return;
  }
  const account = held.find(item => boardAccountId === 'default' ? item.isDefault : item.accountId === boardAccountId);
  if (review) {
    if (!account || (review.credentialId ?? null) !== (account.credentialId ?? null) ||
        (review.email && account.email && review.email.toLowerCase() !== account.email.toLowerCase())) throw accountChanged();
  }
  if (!account || account.custody === 'hub' || !account.credentialId) {
    if (boardAccountId !== 'default' || held.length > 1)
      throw new GoogleCalendarError("This Calendar account is unavailable here.", "calendar_account_unavailable", 422);
    await disconnectPrivateGoogle('calendar');
    return;
  }
  const receipt = await disconnectPrivateGoogleAccount('calendar', account.accountId, account.credentialId);
  if (!receipt.disconnected) throw new GoogleCalendarError("Calendar disconnection could not be verified.", null, 502);
}

/** Bounded Schedule reads on the owner's admitted pod. Idempotent, so an idle sandbox may be woken and retried. */
export async function privateScheduleRead<T>(path: string, body: object, auth: { signal?: AbortSignal; isEffectCurrent?: () => boolean }): Promise<T> {
  if (auth.isEffectCurrent?.() === false) throw new DOMException("Superseded", "AbortError");
  const response = await readOwnerConnectorWithWake(() => ApiService.ownerPodRequest(path, {
    method: "POST", cache: "no-store", signal: auth.signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }, false, undefined, undefined, auth.isEffectCurrent), auth.signal, true);
  if (!response.ok) throw await calendarError(response, "Calendar could not complete this request.");
  return response.json() as Promise<T>;
}

/** Typed transport for the Calendar API. Components never call fetch directly. */
export class GoogleCalendarService {
  static async status(
    idToken: string,
    userId: string,
  ): Promise<GoogleCalendarStatus> {
    const requireCurrent = captureConnectorCustodyScope();
    if (await ownerUsesPrivateConnectorCustody(userId)) {
      const own = await privateCalendarStatus();
      return hasPrivateConnectorCustody(userId) ? { ...own, private_agent_required: true } : own;
    }
    const response = await ApiService.apiFetch(
      `/api/one/calendar/status/${encodeURIComponent(userId)}`,
      {
        headers: { Authorization: `Bearer ${idToken}` },
      },
    );
    if (!response.ok)
      throw await calendarError(response, "Unable to load Calendar connection.");
    const shared = await response.json() as GoogleCalendarStatus;
    if (shared.private_agent_required !== true) {
      const limit = calendarAccountLimit(shared);
      return { ...shared, account_limit: limit, ...((shared.accounts?.length ?? 0) > limit
        ? { over_limit: true, reason_code: "account_cap_exceeded" as const } : {}) };
    }
    requireCurrent();
    rememberPrivateConnectorCustody(userId);
    return { ...(await privateCalendarStatus()), private_agent_required: true };
  }

  static async startConnect(params: {
    idToken: string;
    userId: string;
    accessLevel: "read" | "manage";
    additional?: boolean;
    accountId?: string;
    loginHint?: string;
    includeMeetingFiles?: boolean;
    /** Ask for Gmail in the same Google consent. Follow-up monitoring stays off until the owner turns it on for the account. */
    includeMailAccess?: boolean;
  }): Promise<OAuthStart> {
    await requireSharedGoogleExchange();
    const response = await ApiService.apiFetch(
      "/api/one/calendar/connect/start",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.idToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: params.userId,
          access_level: params.accessLevel,
          ...(params.additional ? { additional: true } : {}),
          ...(params.accountId ? { account_id: params.accountId } : {}),
          ...(params.loginHint ? { login_hint: params.loginHint } : {}),
          ...(params.includeMeetingFiles ? { include_meeting_files: true } : {}),
          ...(params.includeMailAccess ? { include_mail_access: true } : {}),
          redirect_uri: typeof window === "undefined" ? undefined
            : `${oneWebOrigin()}/one/profile/google/oauth/return`,
        }),
      },
    );
    if (!response.ok)
      throw await calendarError(response, "Unable to start Calendar connection.");
    return response.json() as Promise<OAuthStart>;
  }

  static async completeConnect(params: {
    idToken: string;
    userId: string;
    code: string;
    state: string;
  }): Promise<GoogleCalendarStatus> {
    await requireSharedGoogleExchange();
    const response = await ApiService.apiFetch(
      "/api/one/calendar/connect/complete",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.idToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: params.userId,
          code: params.code,
          state: params.state,
          redirect_uri: typeof window === "undefined" ? undefined
            : `${oneWebOrigin()}/one/profile/google/oauth/return`,
        }),
      },
    );
    if (!response.ok)
      throw await calendarError(response, "Unable to finish Calendar connection.");
    return response.json() as Promise<GoogleCalendarStatus>;
  }

  static async startNativeConnect(params: {
    idToken: string;
    accessLevel: "read" | "manage";
    includeCalendarList?: boolean;
    includeMeetingFiles?: boolean;
    includeMailAccess?: boolean;
    additional?: boolean;
    accountId?: string;
  }): Promise<NativeOAuthStart> {
    await requireSharedGoogleExchange();
    const response = await ApiService.apiFetch(
      "/api/one/calendar/connect/native/start",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.idToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ access_level: params.accessLevel, ...(params.includeCalendarList ? { include_calendar_list: true } : {}), ...(params.includeMeetingFiles ? { include_meeting_files: true } : {}), ...(params.includeMailAccess ? { include_mail_access: true } : {}), ...(params.additional ? { additional: true } : {}), ...(params.accountId ? { account_id: params.accountId } : {}) }),
      },
    );
    if (!response.ok)
      throw await calendarError(response, "Unable to start Calendar connection.");
    const start = (await response.json()) as NativeOAuthStart;
    if (typeof start.state !== "string" || !start.state.trim()) {
      throw new Error(
        "Google connection could not be prepared. Please try again.",
      );
    }
    return start;
  }

  static async completeNativeConnect(params: {
    idToken: string;
    userId: string;
    accessLevel: "read" | "manage";
    serverAuthCode: string;
    state: string;
  }): Promise<GoogleCalendarStatus> {
    await requireSharedGoogleExchange();
    if (!params.state.trim()) {
      throw new Error("Restart the Google connection to continue.");
    }
    const response = await ApiService.apiFetch(
      "/api/one/calendar/connect/native/complete",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.idToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: params.userId,
          access_level: params.accessLevel,
          server_auth_code: params.serverAuthCode,
          state: params.state,
        }),
      },
    );
    if (!response.ok)
      throw await calendarError(response, "Unable to finish Calendar connection.");
    return response.json() as Promise<GoogleCalendarStatus>;
  }

  static async disconnect(
    idToken: string,
    userId: string,
    accountId = "default",
    /** The account the owner reviewed, for a private agent. Without it the agent's current list still names the login. */
    review?: CalendarDisconnectReview,
  ): Promise<GoogleCalendarStatus> {
    // Both Calendar and Connectors remove an account here. The copies go even when the outcome is unknown: they only paint.
    try { return await this.removeAccount(idToken, userId, accountId, review); }
    finally { forgetCalendarCopies(userId); }
  }

  private static async removeAccount(idToken: string, userId: string, accountId: string, review?: CalendarDisconnectReview): Promise<GoogleCalendarStatus> {
    if (await ownerUsesPrivateConnectorCustody(userId)) {
      await disconnectPrivateCalendarAccount(accountId, review);
      return this.status(idToken, userId);
    }
    const response = await ApiService.apiFetch("/api/one/calendar/disconnect", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_id: userId, account_id: accountId }),
    });
    if (!response.ok)
      throw await calendarError(response, "Unable to disconnect Google Calendar.");
    const status = await response.json() as GoogleCalendarStatus;
    if (status.accounts?.some(account => account.account_id === accountId && account.connected)) throw new GoogleCalendarError("Calendar disconnection could not be verified.", null, 502);
    if (!status.accounts && status.connected !== false) throw new GoogleCalendarError("Calendar disconnection could not be verified.", null, 502);
    return status;
  }

  /** Prepare a Board booking through the existing short-lived Calendar proposal ledger. */
  static reviewBoardBooking(params: CalendarBoardBookingInput): Promise<CalendarBoardBookingReview> {
    return reviewBoardBooking(params);
  }

  /** Expire a Calendar proposal the owner rejected. Resolves only when it can no longer run. */
  static async cancelProposal(params: {
    vaultOwnerToken: string;
    userId: string;
    proposalId: string;
  }): Promise<void> {
    if (await ownerUsesPrivateConnectorCustody(params.userId)) {
      return cancelPrivateCalendarAction(params.proposalId);
    }
    const response = await ApiService.apiFetch(
      `/api/one/calendar/proposals/${encodeURIComponent(params.proposalId)}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${params.vaultOwnerToken}` } },
    );
    if (!response.ok) throw await calendarError(response, "Unable to cancel this Calendar review.");
    requireCalendarReviewCancelled((await response.json())?.status);
  }

  /** Execute one short-lived Calendar proposal after an owner confirms it. */
  static async executeProposal(params: {
    vaultOwnerToken: string;
    userId: string;
    proposalId: string;
    accountId?: string;
    reviewContract?: 1;
    isEffectCurrent?: () => boolean;
  }): Promise<CalendarExecution> {
    const privateOwner = await ownerUsesPrivateConnectorCustody(params.userId);
    if (params.isEffectCurrent?.() === false) {
      throw new DOMException("The Calendar account changed.", "AbortError");
    }
    if (privateOwner) {
      const value = await confirmPrivateGoogleAction(params.proposalId, 'calendar', params.reviewContract, params.accountId, params.isEffectCurrent);
      if (!['create', 'reschedule', 'cancel'].includes(String(value.action)) || !value.event || typeof value.event !== 'object') throw new Error('Your agent could not confirm the Calendar outcome.');
      return value as CalendarExecution;
    }
    const response = await ApiService.apiFetch(
      "/api/one/calendar/proposals/execute",
      {
        method: "POST",
        isEffectCurrent: params.isEffectCurrent,
        headers: {
          Authorization: `Bearer ${params.vaultOwnerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          user_id: params.userId,
          proposal_id: params.proposalId,
          ...(params.accountId ? { account_id: params.accountId } : {}),
          ...(params.reviewContract === 1 ? { review_contract: 1 } : {}),
        }),
      },
    );
    if (!response.ok)
      throw await calendarError(response, "Unable to apply Calendar change.");
    return response.json() as Promise<CalendarExecution>;
  }

  /**
   * List the caller's own upcoming events in a time range. Mirrors
   * executeProposal's vaultOwnerToken-auth shape, not status's idToken
   * shape -- POST /api/one/calendar/events is
   * Depends(require_vault_owner_token) (api/routes/one/calendar.py),
   * unlike status/connect/disconnect. user_id is derived from the
   * validated token server-side, so it is not sent here.
   *
   * The REST route ignores calendar filtering and result-count caps for
   * this endpoint -- list_events() always queries the primary calendar
   * with an internal default/cap server-side -- so no calendarIds or
   * maxResults param is exposed here; it would promise a capability the
   * backend doesn't honor.
   */
  static async listEvents(params: {
    vaultOwnerToken: string;
    startAt: string;
    endAt: string;
    signal?: AbortSignal;
  }): Promise<CalendarEventsResponse> {
    if (await sessionUsesPrivateConnectorCustody()) return privateCalendarEvents(params);
    const response = await ApiService.apiFetch("/api/one/calendar/events", {
      method: "POST",
      signal: params.signal,
      headers: {
        Authorization: `Bearer ${params.vaultOwnerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        start_at: params.startAt,
        end_at: params.endAt,
      }),
    });
    if (!response.ok)
      throw await calendarError(response, "Unable to load Calendar events.");
    return response.json() as Promise<CalendarEventsResponse>;
  }
  static async today(params: { firebaseIdToken: string; signal?: AbortSignal; isEffectCurrent?: () => boolean; date: string; timeZone: string }): Promise<CalendarDailyResponse> {
    const body = { date: params.date, time_zone: params.timeZone };
    const result = await sessionUsesPrivateConnectorCustody()
      ? await privateScheduleRead<CalendarDailyResponse>("calendar/schedule/today", body, params)
      : await scheduleRead<CalendarDailyResponse>("schedule/today", body, params);
    if (!result || result.date !== params.date || result.time_zone !== params.timeZone || !Array.isArray(result.events) || !Array.isArray(result.calendars) || !result.calendars.length || !Array.isArray(result.unreadable_calendars)) throw new GoogleCalendarError("Calendar events could not be checked.", "calendar_invalid_response", 502);
    return result;
  }

  private static windowBody(params: Omit<CalendarWindowParams, "vaultOwnerToken" | "durationMinutes"> & { durationMinutes: number }) {
    return { date: params.date, time_zone: params.timeZone, start_time: params.startTime, end_time: params.endTime, duration_minutes: params.durationMinutes };
  }

  private static isFullLocalDay(result: CalendarAvailability, date: string, zone: string) {
    try {
      if (typeof result.time_min !== "string" || typeof result.time_max !== "string") return false;
      const start = Date.parse(result.time_min), end = Date.parse(result.time_max);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false;
      const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
      const day = (instant: number) => {
        const parts = formatter.formatToParts(new Date(instant));
        return ["year", "month", "day"].map(type => parts.find(part => part.type === type)!.value.padStart(type === "year" ? 4 : 2, "0")).join("-");
      };
      // Verify the civil-date transitions, including skipped/repeated midnight.
      // A clipped 9–5 response or a rolling 24-hour response cannot pass.
      return day(start) === date && day(start - 1) < date && day(end - 1) === date && day(end) > date;
    } catch { return false; }
  }

  static async availability(params: Omit<CalendarWindowParams, "vaultOwnerToken"> & { calendarOverrides?: Record<string, boolean>; firebaseIdToken: string; signal?: AbortSignal; isEffectCurrent?: () => boolean }): Promise<CalendarAvailability> {
    const body = { ...this.windowBody({ ...params, startTime: "00:00", endTime: "24:00" }), ...(params.calendarOverrides && Object.keys(params.calendarOverrides).length ? { calendar_overrides: params.calendarOverrides } : {}) };
    const result = await sessionUsesPrivateConnectorCustody()
      ? await privateScheduleRead<CalendarAvailability>("calendar/schedule/availability", body, params)
      : await scheduleRead<CalendarAvailability>("schedule/availability", body, params);
    if (!result || !this.isFullLocalDay(result, params.date, params.timeZone) || result.date !== params.date || result.time_zone !== params.timeZone || !Array.isArray(result.windows) || result.windows.length > 3 || !Number.isInteger(result.full_count) || result.full_count < result.windows.length || result.requested_duration_minutes !== params.durationMinutes || !Array.isArray(result.calendars) || !result.calendars.length || result.windows.some(window => !Number.isFinite(Date.parse(window.start_at)) || !Number.isFinite(Date.parse(window.end_at)) || Date.parse(window.end_at) <= Date.parse(window.start_at) || Date.parse(window.start_at) < Date.parse(result.time_min) || Date.parse(window.end_at) > Date.parse(result.time_max) || window.duration_minutes < params.durationMinutes || Math.floor((Date.parse(window.end_at) - Date.parse(window.start_at)) / 60000) !== window.duration_minutes)) throw new GoogleCalendarError("Availability could not be checked.", "calendar_invalid_response", 502);
    return result;
  }

  static async invitations(params: { review?: { card:string;chat:string }; firebaseIdToken: string; timeZone: string; accountId?: string; selectedCalendarId?: string; selectedEventId?: string; startAt?: string; endAt?: string; signal?: AbortSignal; isEffectCurrent?: () => boolean }): Promise<CalendarInvitationsResponse> {
    if (await sessionUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError("Calendar invitation review");
    const result = await scheduleRead<CalendarInvitationsResponse>("invitations", { time_zone: params.timeZone, ...(params.review ? {review_card:params.review.card,review_chat:params.review.chat} : {}), ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}), ...(params.selectedCalendarId ? { selected_calendar_id: params.selectedCalendarId } : {}), ...(params.selectedEventId ? { selected_event_id: params.selectedEventId } : {}), ...(params.startAt ? { start_at: params.startAt } : {}), ...(params.endAt ? { end_at: params.endAt } : {}) }, params);
    if (!result || !Array.isArray(result.events) || !Number.isInteger(result.pending_count) || !Array.isArray(result.unreadable_calendars) || result.events.some(event => !event.id || !event.calendar_id || !["needsAction", "accepted", "declined", "tentative"].includes(event.response_status))) throw new GoogleCalendarError("Invitations could not be checked.", "calendar_invalid_response", 502);
    return result;
  }

  private static attendanceReviewBody(params: Omit<AttendanceReviewInput, "vaultOwnerToken">) {
    return { ...this.windowBody(params), ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}), event_id: params.eventId, calendar_id: params.calendarId || "primary", offer_times: params.offerTimes, send_message: params.sendMessage ?? false, mail_only_retry: params.mailOnlyRetry ?? false, exact_time: params.exactTime ?? false, message: params.message, compose_message: params.composeMessage ?? false, ...(params.hold ? { hold: true } : {}), ...(params.signature ? { signature: params.signature } : {}), ...(params.declineReason?.trim() ? { decline_reason: params.declineReason.trim() } : {}), ...(params.expectedAccountEmail ? { expected_account_email: params.expectedAccountEmail } : {}), ...(params.responseStatus ? { response_status: params.responseStatus } : {}) };
  }

  static reviewAttendance(params: AttendanceReviewInput): Promise<CalendarAttendanceReview> {
    return scheduleRequest("attendance/review", params.vaultOwnerToken, this.attendanceReviewBody(params), params);
  }

  static reviewWorkspaceAttendance(params: Omit<AttendanceReviewInput, "vaultOwnerToken">): Promise<CalendarAttendanceReview> {
    return scheduleRequest("attendance/workspace/review", null, this.attendanceReviewBody(params), params);
  }

  static reviewRsvp(params: { firebaseIdToken: string; eventId: string; calendarId: string; accountId?: string; expectedAccountEmail?: string; responseStatus: "accepted" | "declined" | "tentative"; timeZone: string; scope?: "instance" | "following" | "series"; allowChange?: boolean; declineReason?: string; isEffectCurrent?: () => boolean }): Promise<CalendarAttendanceReview> {
    return scheduleRequest("attendance/rsvp/review", null, {
      ...(params.scope && params.scope !== "instance" ? { scope: params.scope } : {}),
      ...(params.declineReason ? { decline_reason: params.declineReason } : {}),
      ...(params.allowChange ? { allow_change: true } : {}),
      event_id: params.eventId, calendar_id: params.calendarId,
      ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}),
      ...(params.expectedAccountEmail ? { expected_account_email: params.expectedAccountEmail } : {}),
      response_status: params.responseStatus, time_zone: params.timeZone,
    }, params);
  }

  static async confirmRsvp(params: { firebaseIdToken: string; accountId?: string; reviewId: string; reviewToken: string; isEffectCurrent?: () => boolean }): Promise<CalendarAttendanceResult> {
    const result = await scheduleRequest<CalendarAttendanceResult>("attendance/rsvp/confirm", null, {
      ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}),
      review_id: params.reviewId, review_token: params.reviewToken,
    }, params);
    return this.validatedAttendanceResult(result);
  }

  static async confirmWorkspaceAttendance(params: { firebaseIdToken: string; accountId?: string; reviewId: string; reviewToken: string; isEffectCurrent?: () => boolean }): Promise<CalendarAttendanceResult> {
    const result = await scheduleRequest<CalendarAttendanceResult>("attendance/workspace/confirm", null, {
      ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}),
      review_id: params.reviewId, review_token: params.reviewToken,
    }, params);
    return this.validatedAttendanceResult(result);
  }

  private static validatedAttendanceResult(result: CalendarAttendanceResult): CalendarAttendanceResult {
    if (!result || !["accepted", "declined", "tentative", "failed", "unknown"].includes(result.calendar) || !["sent", "not_sent", "failed", "unknown"].includes(result.email) || (result.hold !== undefined && !HOLD_STATES.includes(result.hold?.state))) throw new GoogleCalendarError("Calendar did not confirm the outcome. Check Calendar and Sent Mail before retrying.", "calendar_invalid_response", 502);
    return result;
  }

  /** The owner's open holds for one account, brought up to date first (expired holds are removed). */
  static async holds(params: { firebaseIdToken: string; accountId?: string; signal?: AbortSignal; isEffectCurrent?: () => boolean }): Promise<{ holds: CalendarHold[]; hold_hours: number; /** False while an operator has switched new holds off; existing holds are still settled. */ enabled?: boolean }> {
    const result = await scheduleRequest<{ holds: CalendarHold[]; hold_hours: number; enabled?: boolean }>("holds", null, { ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}) }, params);
    if (!result || !Array.isArray(result.holds) || result.holds.some(hold => !HOLD_STATES.includes(hold?.state))) throw new GoogleCalendarError("Holds could not be checked.", "calendar_invalid_response", 502);
    return result;
  }

  /** Bring one account's change feed up to date and name what changed after `sinceSeq`. `run: false` only reads. */
  static async sync(params: { firebaseIdToken: string; accountId?: string; sinceSeq: number; run?: boolean; signal?: AbortSignal; isEffectCurrent?: () => boolean }): Promise<CalendarSyncResult> {
    const privateOwner = await sessionUsesPrivateConnectorCustody();
    if (privateOwner && params.accountId !== undefined && params.accountId !== "default")
      throw new GoogleCalendarError("Only the default Calendar feed is available here.", "calendar_account_unavailable", 422);
    const result = privateOwner
      ? await privateScheduleRead<CalendarSyncResult>("calendar/sync", { since_seq: params.sinceSeq, run: params.run !== false }, params)
      : await scheduleRequest<CalendarSyncResult>("sync", null, { since_seq: params.sinceSeq, run: params.run !== false, ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}) }, params);
    const valid = result && Number.isSafeInteger(result.change_seq) && result.change_seq >= 0 && Array.isArray(result.changes) && typeof result.complete === "boolean"
      && (result.sync === null || SYNC_STATES.includes(result.sync?.state));
    if (!valid) throw new GoogleCalendarError("Calendar changes could not be checked.", "calendar_invalid_response", 502);
    return result;
  }

  /** Withdraw a hold. It stays listed until Google confirms the event is gone. */
  static async releaseHold(params: { firebaseIdToken: string; holdId: string; accountId?: string; signal?: AbortSignal; isEffectCurrent?: () => boolean }): Promise<CalendarHold> {
    const result = await scheduleRequest<{ hold: CalendarHold }>("holds/release", null, { hold_id: params.holdId, ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}) }, params);
    if (!result?.hold || !HOLD_STATES.includes(result.hold.state)) throw new GoogleCalendarError("The hold could not be checked. Check your calendar before trying again.", "calendar_invalid_response", 502);
    return result.hold;
  }

  static async confirmAttendance(params: { firebaseIdToken: string; signal?: AbortSignal; isEffectCurrent?: () => boolean; vaultOwnerToken: string; accountId?: string; reviewId: string; reviewToken: string }): Promise<CalendarAttendanceResult> {
    const result = await scheduleRequest<CalendarAttendanceResult>("attendance/confirm", params.vaultOwnerToken, { ...(params.accountId && params.accountId !== "default" ? { account_id: params.accountId } : {}), review_id: params.reviewId, review_token: params.reviewToken }, params);
    return this.validatedAttendanceResult(result);
  }

  static async boardDay(params: { firebaseIdToken: string; date: string; timeZone: string; durationMinutes: 15 | 30 | 60; calendarOverridesByAccount?: Record<string, Record<string, boolean>>; signal?: AbortSignal; isEffectCurrent?: () => boolean }): Promise<CalendarBoardDay> {
    if (await sessionUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError("The account board");
    const result = await scheduleRead<CalendarBoardDay>("board/day", { date: params.date, time_zone: params.timeZone, duration_minutes: params.durationMinutes, ...(params.calendarOverridesByAccount ? { calendar_overrides_by_account: params.calendarOverridesByAccount } : {}) }, params);
    if (!result || result.date !== params.date || result.time_zone !== params.timeZone ||
        !Array.isArray(result.accounts) || result.accounts.length < 1 ||
        !Array.isArray(result.conflicts) || !Array.isArray(result.shared_free_windows) ||
        result.accounts.some(account => !account.account_id || !Array.isArray(account.events) || !Array.isArray(account.free_windows))) {
      throw new GoogleCalendarError("Calendar board could not be checked.", "calendar_invalid_response", 502);
    }
    if (result.accounts.length > MAX_CALENDAR_ACCOUNTS || result.over_limit) {
      return { ...result, complete: false, conflicts_complete: false, over_limit: true, reason_code: "account_cap_exceeded",
        accounts: result.accounts.map(account => ({ ...account, free_windows: [] })), shared_free_windows: [] };
    }
    if (!result.complete || new Set(result.accounts.map(account => account.account_id)).size !== result.accounts.length ||
        result.accounts.some(account => account.status !== "complete" || account.connection_status !== "connected" || account.unreadable_calendars?.length)) {
      return { ...result, complete: false, conflicts_complete: false, shared_free_windows: [] };
    }
    return result;
  }

  static async reviewConflict(params: { firebaseIdToken: string; vaultOwnerToken: string; date: string; timeZone: string; keep: CalendarEventRef; decline: (CalendarEventRef & { message: string; reason?: string })[]; isEffectCurrent?: () => boolean }): Promise<CalendarConflictReview> {
    const result = await scheduleRequest<CalendarConflictReview>("conflicts/review", params.vaultOwnerToken, {
      date: params.date, time_zone: params.timeZone, keep: params.keep, decline: params.decline,
    }, params);
    if (!result?.review_id || !result.review_token || !Array.isArray(result.previews)) throw new GoogleCalendarError("Conflict review could not be prepared.", "calendar_invalid_response", 502);
    return result;
  }

  static async reviewWorkspaceConflict(params: Omit<Parameters<typeof GoogleCalendarService.reviewConflict>[0], "vaultOwnerToken">): Promise<CalendarConflictReview> {
    const result = await scheduleRequest<CalendarConflictReview>("conflicts/workspace/review", null, {
      date: params.date, time_zone: params.timeZone, keep: params.keep, decline: params.decline,
    }, params);
    if (!result?.review_id || !result.review_token || !Array.isArray(result.previews)) throw new GoogleCalendarError("Conflict review could not be prepared.", "calendar_invalid_response", 502);
    return result;
  }

  static async confirmConflict(params: { firebaseIdToken: string; vaultOwnerToken: string; reviewId: string; reviewToken: string; isEffectCurrent?: () => boolean }): Promise<CalendarConflictResult> {
    const result = await scheduleRequest<CalendarConflictResult>("conflicts/confirm", params.vaultOwnerToken, {
      review_id: params.reviewId, review_token: params.reviewToken,
    }, params);
    if (!result || !Array.isArray(result.results) || typeof result.complete !== "boolean") throw new GoogleCalendarError("Conflict outcome could not be confirmed. Check Calendar and Sent Mail.", "calendar_invalid_response", 502);
    return result;
  }

  static async confirmWorkspaceConflict(params: Omit<Parameters<typeof GoogleCalendarService.confirmConflict>[0], "vaultOwnerToken">): Promise<CalendarConflictResult> {
    const result = await scheduleRequest<CalendarConflictResult>("conflicts/workspace/confirm", null, {
      review_id: params.reviewId, review_token: params.reviewToken,
    }, params);
    if (!result || !Array.isArray(result.results) || typeof result.complete !== "boolean") throw new GoogleCalendarError("Conflict outcome could not be confirmed. Check Calendar and Sent Mail.", "calendar_invalid_response", 502);
    return result;
  }

  static publicReschedulingOptions(token: string): Promise<{ openings: CalendarOpening[]; time_zone: string; reply_to: string; event_link?: string }> {
    return scheduleRequest("rescheduling/options", null, { token });
  }

}
