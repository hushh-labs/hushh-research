import { readOnlyReviewerBridge } from '@/lib/testing/native-test';
import { ApiService, type ApiFetchOptions } from './api-service';
import {
  CALENDAR_WRITE_FAILURE_BY_REASON,
  GoogleCalendarError,
} from './google-calendar-transport';
import { pendingGoogleDisconnect } from '@/lib/connections/google-access-receipt';
import {
  getAuthSessionGeneration, subscribeAuthSessionGeneration,
  snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent,
} from '@/lib/auth/session-owner';
import { isFilesWakingError } from '@/lib/files/local-error';
import type { GoogleConnector } from '@/lib/one/connector-credential-seal';
import { snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from '@/lib/vault/session-epoch';

// A pod that is waking is usually ready within a second or two, so the first looks are quick and the
// waits then lengthen.
const POD_CONNECTOR_WAKE_DELAYS_MS = [400, 800, 1_200, 2_000, 3_000, 4_000, 5_000] as const;
const PRIVATE_GOOGLE_READ_TTL_MS = 15_000;

type CacheEntry<T> = { value: T; expiresAt: number };
const statusCache = new Map<string, CacheEntry<PrivateGoogleStatus>>();
const statusInFlight = new Map<string, Promise<PrivateGoogleStatus>>();
const accountsCache = new Map<string, CacheEntry<PrivateGoogleAccount[]>>();
const accountsInFlight = new Map<string, Promise<PrivateGoogleAccount[]>>();
// A result can still reach a mounted reader after its cache slot is retired.
// The private inventory has four connector keys, independent of login count.
const inventoryRevisions = new Map<GoogleConnector, number>();
let cacheSubscribed = false;

function ensureConnectionCacheSubscribed(): void {
  if (cacheSubscribed || typeof window === 'undefined') return;
  cacheSubscribed = true;
  const clearAll = () => invalidatePrivateGoogleConnectionCache();
  subscribeAuthSessionGeneration(clearAll);
  subscribeVaultSessionEpoch(clearAll);
}

function connectionCacheScope(connector: GoogleConnector): string {
  ensureConnectionCacheSubscribed();
  return `${connector}:${getAuthSessionGeneration()}:${snapshotVaultSessionEpoch()}`;
}

export function invalidatePrivateGoogleConnectionCache(connector?: GoogleConnector): void {
  if (!connector) {
    statusCache.clear();
    statusInFlight.clear();
    accountsCache.clear();
    accountsInFlight.clear();
    inventoryRevisions.clear();
    return;
  }
  inventoryRevisions.set(connector, (inventoryRevisions.get(connector) ?? 0) + 1);
  const prefix = `${connector}:`;
  for (const key of Array.from(statusCache.keys())) if (key.startsWith(prefix)) statusCache.delete(key);
  for (const key of Array.from(statusInFlight.keys())) if (key.startsWith(prefix)) statusInFlight.delete(key);
  for (const key of Array.from(accountsCache.keys())) if (key.startsWith(prefix)) accountsCache.delete(key);
  for (const key of Array.from(accountsInFlight.keys())) if (key.startsWith(prefix)) accountsInFlight.delete(key);
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function retryAfterMs(response: Response): number | null {
  const raw = response.headers.get('retry-after')?.trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1_000, 15_000);
  return null;
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isWakingGatewayResponse(response: Response): boolean {
  if (response.status !== 502 && response.status !== 503 && response.status !== 504) return false;
  const podState = response.headers.get('x-hussh-pod-state')?.trim().toLowerCase();
  if (podState === 'waking') return true;
  if (podState === 'unavailable' || podState === 'error') return false;
  return !(response.headers.get('content-type') ?? '').includes('application/json');
}

/** Read a session-only connector endpoint, silently waking an idle sandbox first when needed. */
export async function ownerPodConnectorGetWithWake(path: string, signal?: AbortSignal): Promise<Response> {
  return readOwnerConnectorWithWake(() => ApiService.ownerPodRequest(path, { method: 'GET', ...(signal && { signal }) }), signal);
}

/** Caller must supply an idempotent read. Never replay provider writes. */
export async function readOwnerConnectorWithWake(read: () => Promise<Response>, signal?: AbortSignal, retryServiceUnavailable = false): Promise<Response> {
  // A sleeping Pod is missing evidence. Do not turn its refusal into a wake or a retry.
  if (readOnlyReviewerBridge()) return read();
  let wokeOnce = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await read();
      if (readOnlyReviewerBridge()) return response;
      const waking = isWakingGatewayResponse(response);
      if (!waking && !(retryServiceUnavailable && [502, 503, 504].includes(response.status) && attempt < 2)) return response;
      const delay = retryServiceUnavailable && attempt >= 2 ? undefined : POD_CONNECTOR_WAKE_DELAYS_MS[attempt];
      if (delay === undefined) return response;
      const waitMs = Math.max(delay, retryAfterMs(response) ?? 0);
      void response.body?.cancel().catch(() => undefined);
      if (waking && !wokeOnce && typeof ApiService.wakePod === 'function') {
        wokeOnce = true;
        void ApiService.wakePod().catch(() => undefined);
      }
      await waitWithSignal(waitMs, signal);
    } catch (error) {
      if (readOnlyReviewerBridge() || signal?.aborted || !isFilesWakingError(error)) throw error;
      const delay = retryServiceUnavailable && attempt >= 2 ? undefined : POD_CONNECTOR_WAKE_DELAYS_MS[attempt];
      if (delay === undefined) throw error;
      if (!wokeOnce && typeof ApiService.wakePod === 'function') {
        wokeOnce = true;
        void ApiService.wakePod().catch(() => undefined);
      }
      await waitWithSignal(delay, signal);
    }
  }
}

// No grant or mailbox identifiers are exposed to other browser surfaces.
export const PRIVATE_MAIL_GRANTS_CHANGED = 'one:private-mail-grants-changed';
export const PRIVATE_GOOGLE_CONNECTOR_CHANGED = 'one:private-google-connector-changed';

export type PrivateGoogleConnectorChangedDetail = {
  connector: GoogleConnector;
  reason: 'changed' | 'recheck';
  /** Only the Pod's verified sign-in response may resume a waiting conversation. */
  signedIn?: true;
};

/** Read failures ask for verification. Completed grant mutations invalidate immediately. */
export function notifyMailGrantsChanged(reason: 'changed' | 'recheck' = 'changed') {
  invalidatePrivateGoogleConnectionCache('gmail');
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(PRIVATE_MAIL_GRANTS_CHANGED, { detail: reason }));
}

/** Immediate cross-surface invalidation across Chat cards, status caches, and Connectors panels. */
export function notifyPrivateGoogleConnectorChanged(
  connector: GoogleConnector,
  change: 'changed' | 'recheck' | 'signed_in' = 'changed',
) {
  const reason = change === 'signed_in' ? 'changed' : change;
  invalidatePrivateGoogleConnectionCache(connector);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<PrivateGoogleConnectorChangedDetail>(PRIVATE_GOOGLE_CONNECTOR_CHANGED, {
        detail: change === 'signed_in' ? { connector, reason, signedIn: true } : { connector, reason },
      }),
    );
  }
  if (connector === 'gmail') {
    notifyMailGrantsChanged(reason);
  }
}

export class PrivateGoogleUnsupportedError extends Error {
  readonly code = 'PRIVATE_GOOGLE_OPERATION_UNAVAILABLE';
  constructor(operation: string) {
    super(`${operation} is not available for your private agent yet.`);
    this.name = 'PrivateGoogleUnsupportedError';
  }
}

/** Old shared-client exchanges cannot handle a public native PKCE code. */
export async function requireSharedGoogleExchange(): Promise<void> {
  const { ownerUsesPrivateConnectorCustody } = await import('@/lib/one/connector-custody');
  if (await ownerUsesPrivateConnectorCustody()) throw new PrivateGoogleUnsupportedError('This shared Google connection flow');
}

export type PrivateGoogleStatus = {
  connectorId: GoogleConnector;
  status: 'connected' | 'needs_reauth' | 'absent';
  accessLevel: 'read' | 'manage' | null;
  capabilities: { read: boolean; manage: boolean; readOther?: boolean; calendarList?: boolean };
  /** The owner's own Google address. Reported for Calendar only, never for another connector. */
  accountEmail?: string;
  unsupportedAccountCount?: number;
};

type AccountDetails = PrivateGoogleStatus & {
  accountId: string; email: string | null; provider: 'google'; isDefault: boolean; receiptSyncAvailable?: boolean;
};

export type PrivateMailAccount = AccountDetails & { credentialId: string; custody?: 'pod' };
export type PrivateGoogleAccount = PrivateMailAccount | (AccountDetails & { credentialId: null; custody: 'hub' });

const POD_CREDENTIAL = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// Older agents returned broker references in the local credential field. Consume
// only the known default grant shapes and never pass a reference to a mutation.
function legacyHubGrant(connector: GoogleConnector, id: string, connected: boolean): boolean {
  switch (connector) {
    case 'calendar': return connected ? /^hub-calendar:default:[a-f0-9]{16}$/.test(id) : id === 'hub-calendar:default:reauth';
    case 'gmail': return connected ? /^hub-gmail:(?:default:)?[a-f0-9]{16}$/.test(id) : id === 'hub-gmail:default:reauth';
    case 'drive': return connected && /^hub-drive:[1-9][0-9]*$/.test(id);
    default: return false;
  }
}

/**
 * The agent has no account list at all (an older agent). This is the only failure that means "single login by
 * design"; any other failed read is transient and says nothing about how many logins the agent holds.
 */
export class PrivateGoogleAccountListUnsupportedError extends Error {
  constructor(connector: GoogleConnector) {
    super(`Your private agent could not load your ${connector} accounts. Update your agent if this continues.`);
    this.name = 'PrivateGoogleAccountListUnsupportedError';
  }
}

const ACCOUNT_LIST_ABSENT = [404, 405, 501];

export async function privateGoogleAccounts(
  connector: GoogleConnector,
  signal?: AbortSignal,
  options?: { force?: boolean; cacheTtlMs?: number; isCurrent?: () => boolean },
): Promise<PrivateGoogleAccount[]> {
  if (!options?.isCurrent) return readAccountRows(connector, signal, options);
  const scope = connectionCacheScope(connector);
  const current = () => !signal?.aborted && options.isCurrent?.() && scope === connectionCacheScope(connector);
  for (let attempt = 0; attempt < 2 && current(); attempt++) {
    const revision = inventoryRevisions.get(connector);
    const rows = await readAccountRows(connector, signal, options);
    if (current() && revision === inventoryRevisions.get(connector)) return rows;
  }
  throw new Error("The Google account list changed. Check again.");
}

async function readAccountRows(
  connector: GoogleConnector,
  signal?: AbortSignal,
  options?: { force?: boolean; cacheTtlMs?: number },
): Promise<PrivateGoogleAccount[]> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  const key = connectionCacheScope(connector);
  const now = Date.now();
  const cacheTtlMs = options?.cacheTtlMs ?? 0;
  if (!options?.force) {
    if (cacheTtlMs > 0) {
      const cached = accountsCache.get(key);
      if (cached && cached.expiresAt > now) return cached.value;
    }
    const inflight = accountsInFlight.get(key);
    if (inflight) return raceAbort(inflight, signal);
  }
  const fetchPromise = (async (): Promise<PrivateGoogleAccount[]> => {
    const response = await ownerPodConnectorGetWithWake(`connectors/${connector}/accounts`);
    if (ACCOUNT_LIST_ABSENT.includes(response.status)) throw new PrivateGoogleAccountListUnsupportedError(connector);
    if (!response.ok) throw new Error(`Your private agent could not load your ${connector} accounts. Update your agent if this continues.`);
    const value: unknown = await response.json();
    const accounts = (value as { accounts?: unknown } | null)?.accounts;
    if (!Array.isArray(accounts) || accounts.length > 20) throw new Error('Unsupported account list.');
    const ids = new Set<string>();
    const parsed = accounts.map((item: Omit<PrivateGoogleAccount, 'connectorId'>): PrivateGoogleAccount => {
      if (!item || typeof item.accountId !== 'string' || !/^[a-f0-9]{32}$/.test(item.accountId) || ids.has(item.accountId) ||
          item.provider !== 'google' || !['connected', 'needs_reauth'].includes(item.status) ||
          typeof item.isDefault !== 'boolean' || (item.email !== null && typeof item.email !== 'string'))
        throw new Error('Unsupported account list.');
      ids.add(item.accountId);
      const connected = item.status === 'connected';
      const id = item.credentialId;
      const hosted = connector !== 'contacts' && accounts.length === 1 && item.isDefault && (
        (item.custody === 'hub' && id === null) ||
        (item.custody === undefined && typeof id === 'string' && legacyHubGrant(connector, id, connected))
      );
      const details: AccountDetails = {
        accountId: item.accountId, isDefault: item.isDefault, email: item.email, provider: 'google',
        status: item.status, connectorId: connector,
        accessLevel: connected && (item.accessLevel === 'read' || item.accessLevel === 'manage') ? item.accessLevel : null,
        capabilities: {
          read: connected && item.capabilities?.read === true,
          manage: connected && item.capabilities?.manage === true,
          ...(connector === 'contacts' && { readOther: connected && item.capabilities?.readOther === true }),
          ...(connector === 'calendar' && { calendarList: connected && item.capabilities?.calendarList === true }),
        },
      };
      if (hosted) return { ...details, custody: 'hub', credentialId: null };
      if ((item.custody !== undefined && item.custody !== 'pod') || typeof id !== 'string' || !POD_CREDENTIAL.test(id))
        throw new Error('Unsupported account list.');
      return { ...details, credentialId: id,
        ...(connector === 'gmail' && { receiptSyncAvailable: connected && item.receiptSyncAvailable === true }) };
    });
    return parsed;
  })().then(parsed => {
    if (accountsInFlight.get(key) === fetchPromise && connectionCacheScope(connector) === key) {
      accountsCache.set(key, { value: parsed, expiresAt: Date.now() + PRIVATE_GOOGLE_READ_TTL_MS });
    }
    return parsed;
  }).finally(() => {
    if (accountsInFlight.get(key) === fetchPromise) accountsInFlight.delete(key);
  });
  accountsInFlight.set(key, fetchPromise);
  return raceAbort(fetchPromise, signal);
}

export class PrivateMailCustodyUpgradeRequiredError extends Error {
  readonly code = 'MAIL_PRIVATE_CUSTODY_REQUIRED' as const;
  readonly accounts: PrivateGoogleAccount[];
  readonly email: string | null;
  constructor(accounts: PrivateGoogleAccount[]) {
    super('Reconnect Gmail to move your mailbox onto your private agent.');
    this.name = 'PrivateMailCustodyUpgradeRequiredError';
    this.accounts = accounts;
    this.email = accounts.find((account) => account.custody === 'hub' && account.email)?.email ?? null;
  }
}

export async function privateMailAccounts(signal?: AbortSignal): Promise<PrivateMailAccount[]> {
  const accounts = await privateGoogleAccounts('gmail', signal);
  if (!accounts.every((account): account is PrivateMailAccount => account.custody !== 'hub'))
    throw new PrivateMailCustodyUpgradeRequiredError(accounts);
  return accounts;
}

export async function disconnectPrivateGoogleAccount(
  connector: GoogleConnector,
  accountId: string,
  credentialId: string,
): Promise<{ disconnected: boolean; providerRevoked: boolean | null }> {
  if (!/^[a-f0-9]{32}$/.test(accountId)) throw new Error('Unsupported account.');
  if (typeof credentialId !== 'string' || !POD_CREDENTIAL.test(credentialId)) throw new Error('Unsupported account connection.');
  const session = snapshotValidatedAuthSessionOwner();
  const release = session && pendingGoogleDisconnect(session.userId, connector, accountId);
  const response = await ApiService.ownerPodRequest(`connectors/${connector}/accounts/${accountId}?credential_id=${credentialId}`, { method: 'DELETE' });
  if (!response.ok) throw new Error('Your private agent could not disconnect this account.');
  const value = await response.json() as { accountId?: string; status?: string; providerRevoked?: unknown };
  if (value.accountId !== accountId || !['absent', 'connected', 'needs_reauth'].includes(value.status ?? '') ||
      ![true, false, null].includes(value.providerRevoked as boolean | null)) throw new Error('Your private agent could not confirm the disconnect. Refresh and try again.');
  if (value.status === 'absent' && session && isValidatedAuthSessionOwnerCurrent(session)) release?.();
  if (value.status === 'absent' || value.status === 'needs_reauth') {
    notifyPrivateGoogleConnectorChanged(connector);
  }
  return { disconnected: value.status === 'absent', providerRevoked: value.providerRevoked as boolean | null };
}

export async function disconnectPrivateMailAccount(accountId: string, credentialId: string): Promise<{ disconnected: boolean; providerRevoked: boolean | null }> {
  return disconnectPrivateGoogleAccount('gmail', accountId, credentialId);
}

/** Display only grants confirmed by the owner-authenticated pod response. */
export async function privateGoogleStatus(
  connector: GoogleConnector,
  signal?: AbortSignal,
  options?: { force?: boolean; cacheTtlMs?: number },
): Promise<PrivateGoogleStatus> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  const key = connectionCacheScope(connector);
  const now = Date.now();
  const cacheTtlMs = options?.cacheTtlMs ?? 0;
  if (!options?.force) {
    if (cacheTtlMs > 0) {
      const cached = statusCache.get(key);
      if (cached && cached.expiresAt > now) return cached.value;
    }
    const inflight = statusInFlight.get(key);
    if (inflight) return raceAbort(inflight, signal);
  }
  const fetchPromise = (async (): Promise<PrivateGoogleStatus> => {
    const response = await ownerPodConnectorGetWithWake(`connectors/${connector}`);
    if (!response.ok) throw new Error('Your private agent could not confirm this Google connection.');
    const value = await response.json() as Partial<PrivateGoogleStatus>;
    if (value.connectorId !== connector || !['connected', 'needs_reauth', 'absent'].includes(value.status ?? ''))
      throw new Error('Your private agent returned an unsupported connection status.');
    const connected = value.status === 'connected';
    const parsed: PrivateGoogleStatus = {
      connectorId: connector, status: value.status!,
      ...(connector === 'calendar' && Number.isSafeInteger(value.unsupportedAccountCount) && value.unsupportedAccountCount! > 0
        ? { unsupportedAccountCount: value.unsupportedAccountCount } : {}),
      accessLevel: connected && (value.accessLevel === 'read' || value.accessLevel === 'manage') ? value.accessLevel : null,
      capabilities: {
        read: connected && value.capabilities?.read === true,
        manage: connected && value.capabilities?.manage === true,
        ...(connector === 'contacts' && { readOther: connected && value.capabilities?.readOther === true }),
        ...(connector === 'calendar' && { calendarList: connected && value.capabilities?.calendarList === true }),
      },
      ...(connector === 'calendar' && connected && typeof value.accountEmail === 'string' && /^[^\s@]{1,64}@[^\s@]{1,255}$/.test(value.accountEmail)
        ? { accountEmail: value.accountEmail } : {}),
    };
    return parsed;
  })().then(parsed => {
    if (statusInFlight.get(key) === fetchPromise && connectionCacheScope(connector) === key) {
      statusCache.set(key, { value: parsed, expiresAt: Date.now() + PRIVATE_GOOGLE_READ_TTL_MS });
    }
    return parsed;
  }).finally(() => {
    if (statusInFlight.get(key) === fetchPromise) statusInFlight.delete(key);
  });
  statusInFlight.set(key, fetchPromise);
  return raceAbort(fetchPromise, signal);
}

export async function disconnectPrivateGoogle(connector: GoogleConnector): Promise<void> {
  const response = await ApiService.ownerPodRequest(`connectors/${connector}`, { method: 'DELETE' });
  if (!response.ok) throw new Error('Your private agent could not disconnect Google.');
  notifyPrivateGoogleConnectorChanged(connector);
}

const PRIVATE_CALENDAR_ACTION_TIMEOUT_MS = 100_000;
const KNOWN_CALENDAR_409_REFUSAL_CODES = new Set([
  'calendar_accounts_changed',
  'calendar_availability_changed',
  'calendar_selection_changed',
  'calendar_review_version_required',
  'calendar_cancelled_requires_review',
  'calendar_diverged_requires_review',
  'calendar_undo_out_of_date',
]);

export async function confirmPrivateGoogleAction(proposalId: string, kind: 'calendar' | 'gmail_mailbox', reviewContract?: 1, accountId?: string, isCurrent?: () => boolean, onDispatch?: () => void): Promise<Record<string, unknown>> {
  const prefix = kind === 'calendar' ? 'gcal' : 'gmod';
  const serviceLabel = kind === 'calendar' ? 'Google Calendar' : 'Gmail';
  if (!new RegExp(`^${prefix}_[A-Za-z0-9_-]{16,64}$`).test(proposalId)) {
    throw new Error('This confirmation is no longer valid. Ask One to prepare it again.');
  }
  const request: ApiFetchOptions = {
    method: 'POST',
    // Called in the step that sends, so an error before it means Google was never asked.
    ...(onDispatch ? { beforeDispatch: async () => onDispatch() } : {}),
    ...(kind === 'calendar' && typeof AbortSignal.timeout === 'function'
      ? { signal: AbortSignal.timeout(PRIVATE_CALENDAR_ACTION_TIMEOUT_MS) }
      : {}),
    ...(kind === 'calendar' && (reviewContract === 1 || accountId !== undefined) ? {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ review_contract: reviewContract, account_id: accountId }),
    } : {}),
  };
  const path = `actions/${proposalId}/confirm`;
  // `isCurrent` is asked by the transport in the same step that sends. False means nothing is sent.
  const response = await (isCurrent ? ApiService.ownerPodRequest(path, request, false, undefined, undefined, isCurrent)
    : ApiService.ownerPodRequest(path, request));
  onDispatch?.();
  if (kind === 'calendar' && (response.status === 413 || response.status === 422)) {
    const code = (await response.json().catch(() => null))?.detail?.code;
    if (code === 'ACTION_CONFIRMATION_INVALID' || code === 'ACTION_CONFIRMATION_TOO_LARGE') {
      throw Object.assign(new Error('Could not confirm this event.'), { beforeExecution: true });
    }
  }
  if (kind === 'calendar' && response.status === 409) {
    const code = (await response.json().catch(() => null))?.detail?.code;
    if (typeof code === 'string' && KNOWN_CALENDAR_409_REFUSAL_CODES.has(code)) {
      const message = CALENDAR_WRITE_FAILURE_BY_REASON[code]
        ?? 'Your Calendar changed after this review, so nothing was added. Ask One to prepare the meeting again.';
      throw Object.assign(new GoogleCalendarError(message, code, 409), { calendarRefusal: true });
    }
  }
  if (!response.ok) {
    throw new Error(`Could not save this ${serviceLabel} change right now. Check ${serviceLabel} before trying again.`);
  }
  const value = await response.json() as { proposalId?: string; kind?: string; result?: unknown };
  if (value.proposalId !== proposalId || value.kind !== kind || !value.result || typeof value.result !== 'object' || Array.isArray(value.result)) {
    throw new Error(`Could not verify whether this ${serviceLabel} change went through. Check ${serviceLabel} before trying again.`);
  }
  return value.result as Record<string, unknown>;
}

/** Turn a cancelled review's final status into success or an honest error. */
export function requireCalendarReviewCancelled(status: unknown): void {
  if (status === 'expired') return;
  if (status === 'executing') {
    throw new Error('This Calendar change is being saved right now, so it could not be cancelled. Check Google Calendar in a moment.');
  }
  if (status === 'executed') {
    throw new Error('This Calendar change already went ahead. Check Google Calendar.');
  }
  if (status === 'failed' || status === 'unknown') {
    throw new Error('This Calendar review is no longer open. Check Google Calendar to see whether anything changed.');
  }
  throw new Error('Could not cancel this Calendar review. It may still be open for a few minutes.');
}

/** Expire a rejected Calendar review on the owner's agent, so nothing can confirm it later. */
export async function cancelPrivateCalendarAction(proposalId: string): Promise<void> {
  if (!/^gcal_[A-Za-z0-9_-]{16,64}$/.test(proposalId)) return requireCalendarReviewCancelled(null);
  const response = await ApiService.ownerPodRequest(`actions/${proposalId}/cancel`, {
    method: 'POST',
    ...(typeof AbortSignal.timeout === 'function'
      ? { signal: AbortSignal.timeout(PRIVATE_CALENDAR_ACTION_TIMEOUT_MS) }
      : {}),
  });
  const value = response.ok ? await response.json().catch(() => null) : null;
  requireCalendarReviewCancelled(value?.proposalId === proposalId ? value.status : null);
}

export async function readPrivateCalendarReplyStatus(proposalId: string): Promise<{
  calendar: 'created' | 'prepared' | 'expired' | 'outcome_unknown';
  gmail: 'sent' | 'not_sent' | 'outcome_unknown';
}> {
  if (!/^gcal_[A-Za-z0-9_-]{16,64}$/.test(proposalId)) throw new Error('Invalid Calendar review');
  const response = await ApiService.ownerPodRequest(`actions/${proposalId}/status`, { method: 'GET' });
  if (!response.ok) throw new Error('The Calendar review could not be checked.');
  const value = await response.json();
  if (value?.proposalId !== proposalId || value?.kind !== 'calendar' ||
    !['created', 'prepared', 'expired', 'outcome_unknown'].includes(value.calendar) ||
    !['sent', 'not_sent', 'outcome_unknown'].includes(value.gmail)) throw new Error('Invalid Calendar outcome');
  return { calendar: value.calendar, gmail: value.gmail };
}
