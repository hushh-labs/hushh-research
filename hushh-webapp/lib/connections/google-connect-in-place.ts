"use client";

import { hasPrivateConnectorCustody, ownerUsesPrivateConnectorCustody } from '@/lib/one/connector-custody';
import { requestGoogleConnectorPhoneHandoff } from '@/lib/one/google-connector-intent';
import { snapshotValidatedAuthSessionPrincipal, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { Capacitor } from "@capacitor/core";
import { OAUTH_WINDOW_BLOCKED_COPY } from "@/lib/connections/oauth-window";

import { clearCalendarSetupOAuthReturn } from "@/lib/calendar/calendar-oauth-journey";
import { HushhAuth } from "@/lib/capacitor";
import {
  calendarAccountHash,
  clearGoogleOAuthAttempt,
  consumeStoredGoogleOAuthPopupSettlement,
  createGoogleOAuthPopupAttempt,
  isGoogleOAuthPopupSettlement,
  navigateGoogleOAuthPopup,
  openGoogleOAuthPopup,
  readGoogleOAuthPopupSettlement,
} from "@/lib/google/google-oauth-popup";
import {
  clearGmailOAuthPopupAttempt,
  consumeStoredGmailOAuthPopupSettlement,
  createGmailOAuthPopupAttempt,
  isGmailOAuthPopupSettlement,
  navigateGmailOAuthPopup,
  openGmailOAuthPopup,
  readGmailOAuthPopupSettlementFallback,
  type GmailOAuthPopupSettlement,
} from "@/lib/profile/gmail-oauth-popup";
import { waitForOAuthPopup } from "@/lib/profile/drive-oauth-popup";
import { GmailReceiptsService, type GmailConnectionStatus } from "@/lib/services/gmail-receipts-service";
import { calendarAccountStatus } from "@/lib/calendar/calendar-account-status";
import { privateGoogleAccounts } from '@/lib/services/private-google-connections';
import { GoogleCalendarService } from "@/lib/services/google-calendar-service";
import type { GoogleConnectorConnectOptions } from '@/lib/one/google-native-connect';

const UPDATE_NOTICE = {
  app_update_required: "Update the app before connecting Google.",
  agent_update_required: "Update your private agent before connecting Google.",
} as const;
type GoogleUpdateRequired = keyof typeof UPDATE_NOTICE;

export function googleUpdateRequired(code: string): GoogleUpdateRequired | undefined {
  if (code === "DEVICE_UNSUPPORTED") return "app_update_required";
  if (code === "AGENT_NEEDS_UPDATE") return "agent_update_required";
  return undefined;
}

export function googleUpdateNotice(outcome: InPlaceConnectOutcome): string | undefined {
  return outcome === "agent_update_required" || outcome === "app_update_required" ? UPDATE_NOTICE[outcome] : undefined;
}

/**
 * Connects a Google capability without navigating the current window, so the
 * memory-only vault key, the chat and its draft survive. Used by the chat
 * drawer and by every in-chat connect card.
 *
 * Web opens Google's consent in a popup (a new tab if the popup is refused)
 * SYNCHRONOUSLY when the start function is called, so call it directly inside
 * the click handler, before any await. The existing callback page settles to
 * this window, and the shared handler accepts only the exact origin, window
 * and attempt before expiry. That settlement is a hint: only an
 * owner-authenticated status read confirms a connection. Native uses the
 * platform Google sign-in sheet, which never reloads the WebView.
 */
export type InPlaceConnectOutcome =
  /** The server confirms the requested permission. */
  | "connected"
  /** Cancelled, dismissed, expired, or the permission was not granted. */
  | "not_connected"
  /** The web displayed an intent-only phone handoff. */
  | "phone_handoff"
  | "unlock_required"
  | "cleanup_unconfirmed"
  | "window_blocked"
  | GoogleUpdateRequired
  /** Starting or completing the connection failed. */
  | "failed"
  /** The caller's lifetime ended or the owner changed; do not touch the UI. */
  | "stale";

export type InPlaceConnectStart = {
  /**
   * `window`: a consent popup or tab is open, so show a cancel control.
   * `native`: the platform sheet owns the interaction.
   * `blocked`: both popup and tab were refused; nothing was started.
   * `unsupported`: this capability cannot be granted on this platform.
   */
  surface: "window" | "native" | "blocked" | "unsupported" | "checking";
  result: Promise<InPlaceConnectOutcome>;
};

export type InPlaceConnectOwner = {
  uid: string;
  getIdToken: () => Promise<string>;
  email?: string | null;
  providerData?: ReadonlyArray<{ providerId: string }>;
};

export type ConnectControls = {
  includeCalendarList?: boolean;
  presentation?: "calendar";
  /** Ends the attempt without a UI update (unmount, account switch). */
  signal?: AbortSignal;
  /** The person's explicit "Cancel sign-in"; ends quietly as not connected. */
  cancelSignal?: AbortSignal;
  /** Re-checked after every await; false makes the outcome `stale`. */
  isCurrent?: () => boolean;
  vaultOwnerCapability?: string | null;
  confirmLegacyTransition?: GoogleConnectorConnectOptions['confirmLegacyTransition'];
};

function bindConnectOwner<T extends ConnectControls & { owner: InPlaceConnectOwner }>(request: T) {
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || principal.firebaseUid !== request.owner.uid) return null;
  return { ...request, applicationOwnerId: principal.ownerId,
    isCurrent: () => isValidatedAuthSessionOwnerCurrent(principal) && (request.isCurrent?.() ?? true) };
}

const WINDOW_WAIT_LIMIT_MS = 10 * 60_000;

function isGoogleAuthorizeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === "https://accounts.google.com" &&
      url.pathname === "/o/oauth2/v2/auth"
    );
  } catch {
    return false;
  }
}

function isCancelled(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "USER_CANCELLED"
  );
}

function started(
  surface: InPlaceConnectStart["surface"],
  run: () => Promise<InPlaceConnectOutcome>,
): InPlaceConnectStart {
  return { surface, result: run() };
}

/** Wraps one attempt so every await is fenced by lifetime and owner. */
async function fenced(
  controls: ConnectControls,
  close: () => void,
  body: (current: () => boolean) => Promise<InPlaceConnectOutcome>,
): Promise<InPlaceConnectOutcome> {
  const current = () =>
    !controls.signal?.aborted && (controls.isCurrent?.() ?? true);
  if (!current()) { close(); return "stale"; }
  controls.signal?.addEventListener("abort", close, { once: true });
  try {
    const outcome = await body(current);
    if (!current()) return "stale";
    return controls.cancelSignal?.aborted ? "not_connected" : outcome;
  } catch (error) {
    if (!current()) return "stale";
    return controls.cancelSignal?.aborted || isCancelled(error) ? "not_connected" : "failed";
  } finally {
    controls.signal?.removeEventListener("abort", close);
    close();
  }
}

/** A private native or hosted-web grant is redeemed inside the pod; non-hosted web publishes a phone intent. */
async function connectPrivate(
  connector: 'gmail' | 'calendar',
  current: () => boolean,
  controls: ConnectControls,
  mailAccount?: GoogleConnectorConnectOptions['mailAccount'],
): Promise<false | { accountId?: string } | 'phone_handoff' | 'unlock_required' | 'cleanup_unconfirmed' | 'window_blocked' | GoogleUpdateRequired> {
  if (!current() || controls.cancelSignal?.aborted) return false;
  const { connectGoogleConnector } = await import('@/lib/one/google-native-connect');
  if (!current() || controls.cancelSignal?.aborted) return false;
  let onCancelAbort: (() => void) | null = null;
  const cancelPromise = new Promise<'cancelled'>((resolve) => {
    if (!controls.cancelSignal) return;
    if (controls.cancelSignal.aborted) {
      resolve('cancelled');
      return;
    }
    onCancelAbort = () => resolve('cancelled');
    controls.cancelSignal.addEventListener('abort', onCancelAbort, { once: true });
  });
  let outcome: Awaited<ReturnType<typeof connectGoogleConnector>> | 'cancelled';
  try {
    outcome = await Promise.race([
      connectGoogleConnector(connector, {
        isCurrent: () => current() && !controls.cancelSignal?.aborted,
        vaultOwnerCapability: controls.vaultOwnerCapability,
        confirmLegacyTransition: controls.confirmLegacyTransition,
        ...(mailAccount ? { mailAccount } : {}),
        ...(connector === 'calendar' && controls.includeCalendarList ? { includeCalendarList: true } : {}),
      }),
      cancelPromise,
    ]);
  } finally {
    if (onCancelAbort && controls.cancelSignal) {
      controls.cancelSignal.removeEventListener('abort', onCancelAbort);
    }
  }
  if (outcome === 'cancelled' || !current() || controls.cancelSignal?.aborted) return false;
  if (!outcome.ok && outcome.code === 'PHONE_HANDOFF_REQUIRED') {
    requestGoogleConnectorPhoneHandoff(connector, controls.presentation, controls.includeCalendarList);
    return 'phone_handoff';
  }
  if (!outcome.ok && outcome.code === 'PRIVATE_AGENT_UNLOCK_REQUIRED') return 'unlock_required';
  const update = !outcome.ok && googleUpdateRequired(outcome.code);
  if (update) return update;
  if (!outcome.ok && outcome.code === 'GOOGLE_POPUP_BLOCKED') return 'window_blocked';
  if (!outcome.ok && outcome.code === 'MAIL_ACCOUNT_ALREADY_CONNECTED') return false;
  if (!outcome.ok && outcome.code !== 'SIGN_IN_CANCELLED') throw new Error('Google connection could not be completed.');
  if (outcome.ok && outcome.legacyCleanup === 'unconfirmed') return 'cleanup_unconfirmed';
  return outcome.ok ? outcome : false;
}

/**
 * Matches one Gmail attempt's callback and keeps the outcome it reported.
 * Status cannot see a switched-off send: that row already reads as connected
 * with the send scope, so only the callback says a send consent was
 * cancelled or failed.
 */
function gmailSettlementMatcher(attemptId: string) {
  let outcome: GmailOAuthPopupSettlement["outcome"] | null = null;
  return {
    matches: (value: unknown) => {
      if (!isGmailOAuthPopupSettlement(value) || value.attemptId !== attemptId) return false;
      outcome = value.outcome;
      return true;
    },
    succeeded: () => outcome === "succeeded",
  };
}

/**
 * Gmail sending (`send`) or mailbox organisation (`modify`) on top of the
 * existing grant. Shared uses the existing provider flow. Private native connections use
 * public-client PKCE and request management access for drafts and sending.
 */
export function connectGmailInPlace(
  request: ConnectControls & {
    owner: InPlaceConnectOwner;
    purpose: "read" | "send" | "compose" | "modify" | "settings" | "full";
    forceSelectAccount?: boolean;
  },
): InPlaceConnectStart {
  const input = bindConnectOwner(request);
  if (!input) return started("unsupported", async () => "stale");
  const { owner, purpose } = input;
  const resolvedLoginHint = input.forceSelectAccount
    ? undefined
    : owner.email?.trim() || undefined;
  const granted = (status: {
    connected?: boolean;
    scope_csv?: string;
    send_permission_granted?: boolean;
    compose_permission_granted?: boolean;
    modify_permission_granted?: boolean;
    settings_permission_granted?: boolean;
  }) =>
    status.connected === true &&
    (purpose === "read" || purpose === "full"
      ? typeof status.scope_csv === "string" &&
        status.scope_csv.replaceAll(",", " ").split(/\s+/).includes("https://www.googleapis.com/auth/gmail.readonly")
      : purpose === "send" ? status.send_permission_granted === true
        : purpose === "compose" ? status.compose_permission_granted === true
          : purpose === "settings" ? status.settings_permission_granted === true
            : status.modify_permission_granted === true);
  // A confirmed connection reaches the shared connector status, which starts this device's receipt sync.
  const settle = (status: GmailConnectionStatus, current: () => boolean): InPlaceConnectOutcome => {
    if (status.connected === true && current()) void import("@/lib/profile/gmail-connector-store")
      .then(store => { if (current()) store.primeConnectorStatus({ userId: input.applicationOwnerId, status }); }).catch(() => undefined);
    return granted(status) ? "connected" : "not_connected";
  };

  const finalizePrivateGmail = async (
    result: Awaited<ReturnType<typeof connectPrivate>>,
    current: () => boolean,
  ): Promise<InPlaceConnectOutcome> => {
    if (typeof result === 'string') return result;
    if (!result) return 'not_connected';
    if (!current()) return 'stale';
    const idToken = await owner.getIdToken();
    if (!current()) return 'stale';
    if (input.cancelSignal?.aborted) return 'not_connected';
    const status = await GmailReceiptsService.getStatus({
      idToken,
      userId: input.applicationOwnerId,
      force: true,
    }).catch(() => null);
    if (!current()) return 'stale';
    if (input.cancelSignal?.aborted) return 'not_connected';
    if (status?.connected === true) {
      void import("@/lib/profile/gmail-connector-store")
        .then((store) => {
          if (current()) store.primeConnectorStatus({ userId: input.applicationOwnerId, status });
        })
        .catch(() => undefined);
    }
    if (!status) return 'failed';
    return status.connected && (purpose === 'read' || purpose === 'full' || granted(status))
      ? 'connected'
      : 'not_connected';
  };

  if (Capacitor.isNativePlatform()) {
    return started("native", () =>
      fenced(input, () => undefined, async (current) => {
        const privateAgent = await ownerUsesPrivateConnectorCustody(input.applicationOwnerId);
        if (!current()) return 'stale';
        if (privateAgent) {
          const connection = await connectPrivate('gmail', current, input);
          return finalizePrivateGmail(connection, current);
        }
        if (purpose === 'modify' || purpose === 'compose' || purpose === 'settings') return 'not_connected';
        const idToken = await owner.getIdToken();
        if (!current()) return "stale";
        const before = await GmailReceiptsService.getStatus({
          idToken,
          userId: input.applicationOwnerId,
          force: true,
        }).catch(() => null);
        if (!current()) return "stale";
        const nativePurpose: "read" | "send" = purpose === "read" ? "read" : "send";
        const start = await GmailReceiptsService.startNativeConnect({
          idToken,
          userId: input.applicationOwnerId,
          purpose: nativePurpose,
        });
        if (!current()) return "stale";
        if (!start.configured) return "failed";
        let result: Awaited<ReturnType<typeof HushhAuth.connectGmail>>;
        try {
          result = await HushhAuth.connectGmail({
            serverClientId: start.server_client_id,
            purpose: start.purpose,
            preserveModify: before?.modify_permission_granted === true,
            ...(resolvedLoginHint ? { loginHint: resolvedLoginHint } : {}),
            ...(input.forceSelectAccount ? { forceSelectAccount: true } : {}),
          });
        } catch (error) {
          GmailReceiptsService.recordConsentFailure(error, input.applicationOwnerId);
          throw error;
        }
        if (!current()) return "stale";
        if (!result.serverAuthCode?.trim()) return "not_connected";
        const status = await GmailReceiptsService.completeNativeConnect({
          idToken,
          userId: input.applicationOwnerId,
          serverAuthCode: result.serverAuthCode,
        });
        return settle(status, current);
      }),
    );
  }

  if (hasPrivateConnectorCustody(input.applicationOwnerId)) {
    return started('checking', () => fenced(input, () => undefined, async (current) => {
      const result = await connectPrivate('gmail', current, input);
      return finalizePrivateGmail(result, current);
    }));
  }

  // The return page only verifies `send` itself; for `modify` it records a
  // plain connection and the status read below checks the modify grant.
  const attempt = createGmailOAuthPopupAttempt(
    input.applicationOwnerId,
    purpose === "send" ? "send" : "read",
    input.presentation,
  );
  const popup = openGmailOAuthPopup(attempt);
  if (!popup) return started('checking', () => fenced(input, () => undefined, async (current) => {
    const privateAgent = await ownerUsesPrivateConnectorCustody(input.applicationOwnerId);
    if (!current()) return 'stale';
    if (privateAgent) {
      const result = await connectPrivate('gmail', current, input);
      return finalizePrivateGmail(result, current);
    }
    return 'window_blocked';
  }));
  return started("window", () =>
    fenced(input, () => popup.close(), async (current) => {
      try {
        const privateAgent = await ownerUsesPrivateConnectorCustody(input.applicationOwnerId);
        if (!current()) return 'stale';
        if (privateAgent) {
          popup.close();
          const result = await connectPrivate('gmail', current, input);
          return finalizePrivateGmail(result, current);
        }
        const idToken = await owner.getIdToken();
        if (!current()) return "stale";
        const start = await GmailReceiptsService.startConnect({
          idToken,
          userId: input.applicationOwnerId,
          loginHint: resolvedLoginHint ?? null,
          includeGrantedScopes: true,
          purpose,
        });
        if (!current()) return "stale";
        if (!start.configured || !isGoogleAuthorizeUrl(start.authorize_url))
          return "failed";
        navigateGmailOAuthPopup(popup, start.authorize_url);
        const settlement = gmailSettlementMatcher(attempt.attemptId);
        await waitForOAuthPopup({
          popup,
          signal: input.signal ?? new AbortController().signal,
          cancelSignal: input.cancelSignal,
          expiresAt: Math.min(
            Date.parse(start.expires_at),
            attempt.startedAt + WINDOW_WAIT_LIMIT_MS,
          ),
          matches: settlement.matches,
          storageValue: readGmailOAuthPopupSettlementFallback,
          readStoredSettlement: () =>
            consumeStoredGmailOAuthPopupSettlement(attempt.attemptId),
        });
        if (!current()) return "stale";
        if (input.cancelSignal?.aborted) return "not_connected";
        if (!settlement.succeeded()) return "not_connected";
        const status = await GmailReceiptsService.getStatus({
          idToken: await owner.getIdToken(),
          userId: input.applicationOwnerId,
          force: true,
        });
        return settle(status, current);
      } finally {
        clearGmailOAuthPopupAttempt();
      }
    }),
  );
}

/** Only the two names the native plugins understand, each once, in a stable order. */
function nativeMailScopes(scopes: unknown): { mailScopes?: Array<"read" | "send"> } {
  if (!Array.isArray(scopes)) return {};
  const wanted = (["read", "send"] as const).filter((name) => scopes.includes(name));
  return wanted.length > 0 ? { mailScopes: wanted } : {};
}

/** Calendar setup keeps scheduling, meeting files and optional Mail in one consent. */
export function connectCalendarInPlace(
  request: ConnectControls & {
    owner: InPlaceConnectOwner;
    accessLevel: "read" | "manage";
    accountId?: string;
    additional?: boolean;
    forceSelectAccount?: boolean;
    includeCalendarList?: boolean;
    includeMeetingFiles?: boolean;
    /** Include Follow-ups Mail permission for a new shared-web Calendar connection. */
    includeMailAccess?: boolean;
  },
): InPlaceConnectStart {
  const input = bindConnectOwner(request);
  if (!input) return started("unsupported", async () => "stale");
  const { owner, accessLevel, includeCalendarList, includeMeetingFiles } = input;
  const accountId = input.accountId ?? "default";
  const isAdditional = Boolean(input.additional || accountId !== "default");
  const forceAccountPicker = Boolean(input.forceSelectAccount || isAdditional);
  const resolvedLoginHint = forceAccountPicker
    ? undefined
    : owner.email?.trim() || undefined;
  const resolveIncludeMailAccess = async (
    idToken: string,
    current: () => boolean,
  ): Promise<boolean | "stale" | "cancelled"> => {
    if (!input.includeMailAccess) return false;
    if (input.additional && accountId === "default") return true;
    const prior = await GoogleCalendarService.status(idToken, input.applicationOwnerId);
    if (!current()) return "stale";
    if (input.cancelSignal?.aborted) return "cancelled";
    const selected = calendarAccountStatus(prior, accountId);
    if (isAdditional) {
      return Boolean(
        !selected ||
          selected.status === "disconnected" ||
          ("gmail_read_enabled" in selected && selected.gmail_read_enabled),
      );
    }
    // A targeted renewal must not silently expand an existing grant.
    return !selected || selected.status === "disconnected";
  };
  const granted = (
    status: Awaited<ReturnType<typeof GoogleCalendarService.status>> & {
      completed_account_id?: string;
    },
    targetId = input.additional && accountId === "default" ? status.completed_account_id : accountId,
    expectedEmail?: string | null,
  ) => {
    const adding = input.additional && accountId === "default";
    if (!targetId || (adding && targetId === "default") ||
        (status.completed_account_id && status.completed_account_id !== targetId)) return false;
    if (status.accounts && status.accounts.filter(row => row.account_id === targetId).length !== 1) return false;
    const selected = calendarAccountStatus(status, targetId);
    return (
      selected?.connected === true &&
      (!expectedEmail || selected.google_email?.trim().toLowerCase() === expectedEmail) &&
      selected.status === "connected" &&
      (accessLevel !== "manage" || selected.access_level === "manage") &&
      (!includeCalendarList || selected.calendar_list_access === true)
    );
  };

  // Delivery can precede inventory visibility. Retry only the read, once.
  const readAfterConsent = async (
    current: () => boolean,
    read: () => Promise<InPlaceConnectOutcome>,
  ): Promise<InPlaceConnectOutcome> => {
    try {
      const value = await read();
      if (value === "connected" || !current() || input.cancelSignal?.aborted) return value;
    } catch (error) {
      if (!current() || input.cancelSignal?.aborted || isCancelled(error)) throw error;
    }
    return read();
  };

  const readCalendarStatus = (
    current: () => boolean,
    token: string,
    targetId: string,
    expectedEmail?: string | null,
  ) => readAfterConsent(current, async () => {
    const status = await GoogleCalendarService.status(token, input.applicationOwnerId);
    if (!current()) return "stale";
    if (input.cancelSignal?.aborted) return "not_connected";
    if (!status) return "failed";
    return granted(status, targetId, expectedEmail) ? "connected" : "not_connected";
  });

  const connectPrivateCalendar = async (current: () => boolean): Promise<InPlaceConnectOutcome> => {
    let intent: GoogleConnectorConnectOptions['mailAccount'];
    let expectPrimary = !isAdditional;
    let primaryEmail: string | undefined;
    if (accountId !== 'default') {
      const accounts = await privateGoogleAccounts('calendar', input.signal);
      if (!current()) return 'stale';
      const target = accounts.find(account => account.accountId === accountId);
      if (!target || target.custody === 'hub') return 'failed';
      expectPrimary = target.isDefault;
      if (expectPrimary) primaryEmail = target.email?.trim().toLowerCase();
      intent = { mode: 'reconnect', accountId, credentialId: target.credentialId };
    } else if (input.additional) {
      intent = { mode: 'add' };
    }
    const result = await connectPrivate('calendar', current, input, intent);
    if (typeof result === 'string') return result;
    if (!result || input.cancelSignal?.aborted) return 'not_connected';
    if (!current()) return 'stale';
    if (intent && !result.accountId) return 'failed';
    if (intent?.mode === 'reconnect' && result.accountId !== accountId) return 'failed';

    // A nonempty inventory may still describe only the other login. Pin an
    // ID-less primary delivery to the first unique default we actually observe.
    let deliveredId = result.accountId;
    const checkGrant = async (): Promise<InPlaceConnectOutcome> => {
      const rows = await privateGoogleAccounts("calendar", input.signal);
      const matches = rows.filter(row => expectPrimary ? row.isDefault : row.accountId === deliveredId);
      const selected = matches.length === 1 ? matches[0] : undefined;
      if (!selected || selected.isDefault !== expectPrimary ||
          (deliveredId && selected.accountId !== deliveredId)) return "failed";
      deliveredId = selected.accountId;
      if (expectPrimary) {
        // A later partial inventory must not erase an already known identity.
        const email = selected.email?.trim().toLowerCase();
        if (primaryEmail && email && email !== primaryEmail) return "failed";
        primaryEmail ||= email;
      }
      if (selected.status !== "connected" || !selected.capabilities.read ||
          (accessLevel === "manage" && !selected.capabilities.manage) ||
          (includeCalendarList && !selected.capabilities.calendarList)) return "not_connected";
      return "connected";
    };
    const grant = await readAfterConsent(current, checkGrant);
    if (!current()) return 'stale';
    if (input.cancelSignal?.aborted) return 'not_connected';
    if (grant !== "connected" || !expectPrimary) return grant;
    const idToken = await owner.getIdToken();
    if (!current()) return 'stale';
    if (input.cancelSignal?.aborted) return 'not_connected';
    // Private status projects the verified primary ID into the default slot.
    return readCalendarStatus(current, idToken, "default", primaryEmail);
  };

  if (Capacitor.isNativePlatform()) {
    return started("native", () =>
      fenced(input, () => undefined, async (current) => {
        const privateAgent = await ownerUsesPrivateConnectorCustody(input.applicationOwnerId);
        if (!current()) return 'stale';
        if (privateAgent) {
          return connectPrivateCalendar(current);
        }
        const idToken = await owner.getIdToken();
        if (!current()) return "stale";
        const includeMailAccess = await resolveIncludeMailAccess(idToken, current);
        if (includeMailAccess === "stale") return "stale";
        if (includeMailAccess === "cancelled") return "not_connected";
        const start = await GoogleCalendarService.startNativeConnect({
          idToken,
          accessLevel,
          ...(isAdditional ? { additional: true } : {}),
          ...(accountId !== "default" ? { accountId } : {}),
          ...(includeCalendarList ? { includeCalendarList: true } : {}),
          ...(includeMeetingFiles ? { includeMeetingFiles: true } : {}),
          ...(includeMailAccess ? { includeMailAccess: true } : {}),
        });
        if (!current()) return "stale";
        const result = await HushhAuth.connectCalendar({
          serverClientId: start.server_client_id,
          accessLevel: start.access_level,
          ...(start.include_calendar_list ? { includeCalendarList: true } : {}),
          ...(start.include_guest_photos ? { includeGuestPhotos: true } : {}),
          ...(start.include_meeting_files ? { includeMeetingFiles: true } : {}),
          ...(start.include_mail_access ? { includeMailAccess: true } : {}),
          ...(start.include_mail_access ? nativeMailScopes(start.mail_scopes) : {}),
          ...(resolvedLoginHint ? { loginHint: resolvedLoginHint } : {}),
          ...(forceAccountPicker ? { forceSelectAccount: true } : {}),
        });
        if (!current()) return "stale";
        const status = await GoogleCalendarService.completeNativeConnect({
          idToken,
          userId: input.applicationOwnerId,
          accessLevel,
          serverAuthCode: result.serverAuthCode,
          state: start.state,
        });
        return granted(status) ? "connected" : "not_connected";
      }),
    );
  }

  if (hasPrivateConnectorCustody(input.applicationOwnerId)) {
    return started('checking', () => fenced(input, () => undefined, connectPrivateCalendar));
  }

  const attempt = createGoogleOAuthPopupAttempt("calendar", {
    ownerId: input.applicationOwnerId,
    accessLevel,
    ...(isAdditional ? { calendarAdditional: true } : {}),
    ...(accountId !== "default" ? { targetAccountId: accountId } : {}),
    ...(includeMeetingFiles ? { meetingFiles: true } : {}),
  });
  const popup = openGoogleOAuthPopup(attempt);
  if (!popup) return started('checking', () => fenced(input, () => undefined, async (current) => {
    const privateAgent = await ownerUsesPrivateConnectorCustody(input.applicationOwnerId);
    if (!current()) return 'stale';
    if (privateAgent) {
      return connectPrivateCalendar(current);
    }
    return 'window_blocked';
  }));
  return started("window", () =>
    fenced(input, () => popup.close(), async (current) => {
      try {
        const privateAgent = await ownerUsesPrivateConnectorCustody(input.applicationOwnerId);
        if (!current()) return 'stale';
        if (privateAgent) {
          popup.close();
          return connectPrivateCalendar(current);
        }
        // A popup callback settles to this window; it never routes to the
        // onboarding setup page.
        clearCalendarSetupOAuthReturn();
        const idToken = await owner.getIdToken();
        if (!current()) return "stale";
        const includeMailAccess = await resolveIncludeMailAccess(idToken, current);
        if (includeMailAccess === "stale") return "stale";
        if (includeMailAccess === "cancelled") return "not_connected";
        const start = await GoogleCalendarService.startConnect({
          idToken,
          userId: input.applicationOwnerId,
          accessLevel,
          ...(isAdditional ? { additional: true } : {}),
          ...(accountId !== "default" ? { accountId } : {}),
          ...(resolvedLoginHint ? { loginHint: resolvedLoginHint } : {}),
          ...(includeMeetingFiles ? { includeMeetingFiles: true } : {}),
          ...(includeMailAccess ? { includeMailAccess: true } : {}),
        });
        if (!current()) return "stale";
        if (!isGoogleAuthorizeUrl(start.authorize_url)) return "failed";
        navigateGoogleOAuthPopup(popup, start.authorize_url);
        let succeeded = false;
        let accountHash: string | undefined;
        await waitForOAuthPopup({
          popup,
          signal: input.signal ?? new AbortController().signal,
          cancelSignal: input.cancelSignal,
          expiresAt: Math.min(
            Date.parse(start.expires_at),
            attempt.startedAt + WINDOW_WAIT_LIMIT_MS,
          ),
          matches: (value) => {
            if (!isGoogleOAuthPopupSettlement(value) || value.service !== "calendar" ||
                value.attemptId !== attempt.attemptId) return false;
            succeeded = value.outcome === "succeeded";
            accountHash = value.calendarAccountHash;
            return true;
          },
          storageValue: readGoogleOAuthPopupSettlement,
          readStoredSettlement: () =>
            consumeStoredGoogleOAuthPopupSettlement(attempt.attemptId),
        });
        if (!current()) return "stale";
        if (!succeeded || input.cancelSignal?.aborted) return "not_connected";
        const adding = input.additional && accountId === "default";
        if (adding && !accountHash) return "failed";
        const token = await owner.getIdToken();
        if (!current()) return "stale";
        if (input.cancelSignal?.aborted) return "not_connected";
        if (!adding) return await readCalendarStatus(current, token, accountId);
        // The popup binds the new login by hash. Another managed account
        // cannot establish that this particular grant has reached the list.
        const checkAdded = async (): Promise<InPlaceConnectOutcome> => {
          const status = await GoogleCalendarService.status(token, input.applicationOwnerId);
          if (!current()) return "stale";
          if (input.cancelSignal?.aborted) return "not_connected";
          if (!Array.isArray(status.accounts)) return "failed";
          const matches: string[] = [];
          for (const row of status.accounts) {
            const id = row.account_id;
            if (typeof id === "string" && id !== "default" && /^[A-Za-z0-9_-]{1,128}$/.test(id) &&
                await calendarAccountHash(attempt, id) === accountHash) matches.push(id);
          }
          if (matches.length !== 1) return "failed";
          return granted(status, matches[0]) ? "connected" : "not_connected";
        };
        return await readAfterConsent(current, checkAdded);
      } finally {
        clearGoogleOAuthAttempt(attempt.attemptId);
        consumeStoredGoogleOAuthPopupSettlement(attempt.attemptId);
      }
    }),
  );
}

export type InPlaceConnectKind =
  | "gmail_read"
  | "gmail_send"
  | "gmail_modify"
  | "gmail_compose"
  | "gmail_settings"
  | "calendar";

/** The chat's one line of feedback for each finished in-place connect. */
export function inPlaceConnectCopy(
  kind: InPlaceConnectKind,
  outcome: Exclude<InPlaceConnectOutcome, 'stale'>,
): string {
  if (outcome === "agent_update_required" || outcome === "app_update_required") return UPDATE_NOTICE[outcome];
  const copy: Record<InPlaceConnectKind, Record<typeof outcome, string>> = {
    gmail_read: {
      unlock_required: "Unlock your vault, then connect Gmail again.",
      cleanup_unconfirmed: "Refresh Gmail in Connectors to verify your Google access.",
      window_blocked: OAUTH_WINDOW_BLOCKED_COPY,
      phone_handoff: "Finish connecting Gmail on your phone, then ask One again.",
      connected: "Gmail connected. Ask One again to check your inbox.",
      not_connected: "Gmail was not connected.",
      failed: "Could not connect Gmail. Try again.",
    },
    gmail_send: {
      unlock_required: 'Unlock your vault, then connect Gmail again.',
      cleanup_unconfirmed: 'Refresh Gmail in Connectors to verify your Google access.',
      window_blocked: OAUTH_WINDOW_BLOCKED_COPY,
      phone_handoff: "Finish connecting Gmail on your phone, then return to review your message.",
      connected: "Gmail sending enabled. Review your message, then send.",
      not_connected: "Gmail sending was not enabled.",
      failed: "Could not enable Gmail sending. Try again.",
    },
    gmail_modify: {
      unlock_required: 'Unlock your vault, then connect Gmail again.',
      cleanup_unconfirmed: 'Refresh Gmail in Connectors to verify your Google access.',
      window_blocked: OAUTH_WINDOW_BLOCKED_COPY,
      phone_handoff: "Finish connecting Gmail on your phone, then ask your private agent again.",
      connected: "Gmail changes allowed. Ask One again to organize your mailbox.",
      not_connected: "Gmail changes were not allowed.",
      failed: "Unable to request Gmail permission. Please try again.",
    },
    gmail_compose: {
      unlock_required: 'Unlock your vault, then connect Gmail again.',
      cleanup_unconfirmed: 'Refresh Gmail in Connectors to verify your Google access.',
      window_blocked: OAUTH_WINDOW_BLOCKED_COPY,
      phone_handoff: "Finish connecting Gmail on your phone, then ask your private agent again.",
      connected: "Gmail drafts allowed. Ask One again to create or update your draft.",
      not_connected: "Gmail drafts permission was not allowed.",
      failed: "Unable to request Gmail drafts permission. Please try again.",
    },
    gmail_settings: {
      unlock_required: 'Unlock your vault, then connect Gmail again.',
      cleanup_unconfirmed: 'Refresh Gmail in Connectors to verify your Google access.',
      window_blocked: OAUTH_WINDOW_BLOCKED_COPY,
      phone_handoff: "Finish connecting Gmail on your phone, then ask your private agent again.",
      connected: "Gmail settings access allowed. Ask One again to manage filters, signatures, or vacation responder.",
      not_connected: "Gmail settings permission was not allowed.",
      failed: "Unable to request Gmail settings permission. Please try again.",
    },
    calendar: {
      unlock_required: 'Unlock your vault, then connect Google Calendar again.',
      cleanup_unconfirmed: 'Refresh Calendar in Connectors to verify your Google access.',
      window_blocked: OAUTH_WINDOW_BLOCKED_COPY,
      phone_handoff: "Finish connecting Google Calendar on your phone, then ask your private agent again.",
      connected: "Google Calendar connected. Ask One again to continue.",
      not_connected: "The requested Google Calendar permission was not enabled.",
      failed: "Could not verify Calendar access. Refresh Calendar in Connectors before trying again.",
    },
  };
  return copy[kind][outcome];
}
