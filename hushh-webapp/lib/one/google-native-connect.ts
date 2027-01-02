/**
 * Connect Gmail, Calendar, Drive or Contacts to the person's own agent with
 * Hussh's native Google app clients.
 *
 * The phone runs the Google sign-in with PKCE on Hussh's iOS or Android
 * client, which has no client secret. The one-time code and its verifier are
 * sealed to the agent (`connector-credential-seal.ts`) and sent owner-direct to
 * the agent's door (`PUT /api/one/pod/connectors/{connector}`). The agent
 * redeems the code with Google itself, so Hussh's hub never sees the code, the
 * token or anything the connector reads.
 *
 * On the web there is no native client, so the person finishes on their phone
 * (a QR handoff). Native uses a separate public-client authorization adapter; the QR contains
 * only a connector intent.
 */
import { invalidatePrivateGoogleConnectorStatus } from "@/lib/cache/connector-status-cache";
import { googleAccessNeedsRecheck, googleAccessRecheckMessage, googleScopeRetryMessage, googleVerificationPending, recordGoogleReceipt, type ConnectOutcome, type PhoneHandoff } from "@/lib/connections/google-access-receipt";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent, subscribeVaultSessionEpoch } from '@/lib/vault/session-epoch';
import {
  snapshotValidatedAuthSessionPrincipal,
  subscribeAuthSessionGeneration,
  isValidatedAuthSessionOwnerCurrent,
  matchesValidatedFirebaseIdentity,
} from "@/lib/auth/session-owner";
import { desktopAccount, oneWebOrigin } from "@/lib/desktop/account";
import { Capacitor } from "@capacitor/core";
import { preloadGoogleIdentityServices } from "@/lib/contacts/google-contacts-token";
import { ApiService } from "@/lib/services/api-service";
import { AuthService } from '@/lib/services/auth-service';
import { invalidatePrivateGoogleConnectionCache, notifyPrivateGoogleConnectorChanged, ownerPodConnectorGetWithWake } from '@/lib/services/private-google-connections';
import { isHostedWebOAuthOrigin, requestHostedBrowserGoogleCode } from './google-mail-browser-connect';
import { openGoogleConnectorAuth } from './google-connector-auth';
import { base64UrlEncode } from "./ai-selection-seal";
import { googleConnectorTransition, HOSTED_WEB_GOOGLE_CONNECTORS, type GoogleConnectorTransition, type AuthorizationCodePlaintext, type GoogleClientProfile, type GoogleConnector } from "./connector-credential-seal";
import type { MailAccountIntent } from './connector-credential-seal';

/** Prepare the browser SDK without starting OAuth or changing grant custody. */
export function preloadHostedGoogleConnect(): void {
  if (typeof window === "undefined" || Capacitor.isNativePlatform() || desktopAccount() || !isHostedWebOAuthOrigin(oneWebOrigin())) return;
  void preloadGoogleIdentityServices().catch(() => {
    // The initiating connect action can retry SDK loading.
  });
}

const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const G = "https://www.googleapis.com/auth/";
const IDENTITY = ["openid", "email"];
const OTHER_CONTACTS_SCOPE = `${G}contacts.other.readonly`;
const CALENDAR_LIST_SCOPE = `${G}calendar.calendarlist.readonly`;

/** What each connector asks for at sign-in; the agent narrows further per use. */
export const GOOGLE_CONNECTOR_SCOPES: Record<GoogleConnector, string[]> = {
  gmail: [...IDENTITY, `${G}gmail.modify`],
  calendar: [...IDENTITY, `${G}calendar.events`, `${G}calendar.freebusy`],
  drive: [...IDENTITY, `${G}drive`],
  contacts: [...IDENTITY, `${G}contacts.readonly`],
};

function otherContactsScopeEnabled(): boolean {
  return (
    String(process.env.NEXT_PUBLIC_GOOGLE_OTHER_CONTACTS_SCOPE_ENABLED || "")
      .trim()
      .toLowerCase() === "true"
  );
}

function connectorScopes(connector: GoogleConnector, includeOtherContacts?: boolean, includeCalendarList?: boolean): string[] {
  const scopes = GOOGLE_CONNECTOR_SCOPES[connector];
  if (connector === 'contacts' && includeOtherContacts && otherContactsScopeEnabled()) return [...scopes, OTHER_CONTACTS_SCOPE];
  if (connector === 'calendar' && includeCalendarList) return [...scopes, CALENDAR_LIST_SCOPE];
  return scopes;
}

export type NativeGoogleClient = { profile: GoogleClientProfile; clientId: string; redirectUri: string };

export type { ConnectOutcome, PhoneHandoff } from "@/lib/connections/google-access-receipt";

/** The injected native glue: open Google's sign-in sheet, resolve with the final redirect URL. */
export type OpenAuthSession = (authorizationUrl: string, redirectUri: string) => Promise<string>;

export type GoogleConnectorConnectOptions = {
  /** An explicit Reconnect tap must produce a save receipt, even after reload. */
  requireSignIn?: boolean;
  mailAccount?: MailAccountIntent;
  /** Bypass existing-grant reuse when upgrading a legacy hub-bridged grant onto Private Pod custody. */
  upgradeCustody?: boolean;
  openAuthSession?: OpenAuthSession;
  platform?: string;
  includeOtherContacts?: boolean;
  includeCalendarList?: boolean;
  isCurrent?: () => boolean;
  /** Mounted, memory-only owner capability; never recovered from storage. */
  vaultOwnerCapability?: string | null;
};

async function prepareTransition(owner: string, client: NativeGoogleClient, capability: string): Promise<GoogleConnectorTransition> {
  // Older APIs reject this field before touching a grant. Never retry without it.
  const response = await ApiService.apiFetch('/api/one/google/connect/transition/prepare', {
    method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-Hushh-Consent': capability },
    body: JSON.stringify({ user_id: owner, client_profile: client.profile, connect_first: true }),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = refusalCode(body, response.status);
    if (response.status === 422 && code === 'AGENT_UNREACHABLE') throw new Error('AGENT_NEEDS_UPDATE');
    throw new Error(code);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('GOOGLE_TRANSITION_INVALID');
  const record = body as Record<string, unknown>;
  if (record.status === 'ready' && Object.keys(record).length === 2) return googleConnectorTransition(record.transition);
  if (record.status === 'confirmation_required') throw new Error('AGENT_NEEDS_UPDATE');
  throw new Error('GOOGLE_TRANSITION_INVALID');
}

/** Hussh's native client for this device, from the frontend's runtime config. Null on the web. */
export function nativeGoogleClient(platform: string = Capacitor.getPlatform()): NativeGoogleClient | null {
  if (platform === "ios") {
    const clientId = (process.env.NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID ?? "").trim();
    if (!clientId) return null;
    // Google's iOS client redirects only to its own reversed client id scheme.
    const scheme = `com.googleusercontent.apps.${clientId.replace(/\.apps\.googleusercontent\.com$/, "")}`;
    return { profile: "hussh_ios", clientId, redirectUri: `${scheme}:/oauth2redirect` };
  }
  if (platform === "android") {
    const clientId = (process.env.NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID ?? "").trim();
    if (!clientId || !/^[0-9]{4,32}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/.test(clientId)) return null;
    const configuredRedirect = (process.env.NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI ?? "").trim();
    const scheme = `com.googleusercontent.apps.${clientId.replace(/\.apps\.googleusercontent\.com$/, "")}`;
    const reversedRedirect = `${scheme}:/oauth2redirect`;
    if (configuredRedirect && configuredRedirect !== "com.hussh.app:/oauth2redirect" && configuredRedirect !== reversedRedirect) {
      return null;
    }
    const redirectUri = configuredRedirect || reversedRedirect;
    return { profile: "hussh_android", clientId, redirectUri };
  }
  return null;
}

/** RFC 7636: a 43 to 128 character verifier and its S256 challenge. */
export async function createPkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64UrlEncode(globalThis.crypto.getRandomValues(new Uint8Array(48)));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64UrlEncode(new Uint8Array(digest)) };
}

export function googleAuthorizationUrl(input: {
  client: NativeGoogleClient;
  connector: GoogleConnector;
  challenge: string;
  state: string;
  includeOtherContacts?: boolean;
  includeCalendarList?: boolean;
}): string {
  const params = new URLSearchParams({
    client_id: input.client.clientId,
    redirect_uri: input.client.redirectUri,
    response_type: "code",
    scope: connectorScopes(input.connector, input.includeOtherContacts, input.includeCalendarList).join(" "),
    code_challenge: input.challenge,
    code_challenge_method: "S256",
    state: input.state,
    // A refresh token is what the agent keeps; consent makes Google issue one.
    access_type: "offline",
    prompt: "consent select_account",
    // Each connector is its own narrow login, never the union of past grants.
    include_granted_scopes: "false",
  });
  return `${AUTH_ENDPOINT}?${params.toString()}`;
}

/** The code from Google's redirect, only when the state is the one this sign-in sent. */
export function codeFromRedirect(redirectUrl: string, expectedState: string, expectedRedirectUri?: string): string {
  let params: URLSearchParams;
  try {
    const redirect = new URL(redirectUrl);
    params = new URLSearchParams(redirect.search);
    if (redirect.hash || redirect.username || redirect.password ||
        [...params.keys()].some((key) => params.getAll(key).length !== 1)) throw new Error('SIGN_IN_INCOMPLETE');
    redirect.search = '';
    if (expectedRedirectUri && redirect.toString() !== expectedRedirectUri) throw new Error('SIGN_IN_INCOMPLETE');
  } catch {
    throw new Error("SIGN_IN_INCOMPLETE");
  }
  if (params.get("error")) throw new Error("SIGN_IN_CANCELLED");
  if (params.get("state") !== expectedState) throw new Error("SIGN_IN_INCOMPLETE");
  const code = params.get("code");
  if (!code) throw new Error("SIGN_IN_INCOMPLETE");
  return code;
}

function refusalCode(body: unknown, status: number): string {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const detail = record.detail && typeof record.detail === "object" ? (record.detail as Record<string, unknown>) : record;
  const code = String(detail.code ?? record.code ?? "");
  if (code) return code;
  return status === 404 || status === 405 ? "AGENT_NEEDS_UPDATE" : "AGENT_UNREACHABLE";
}

/** PUT the login to the agent. The owner-direct transport seals it to the agent first. */
export async function sendConnectorCredentialToAgent(
  connector: GoogleConnector,
  plaintext: AuthorizationCodePlaintext & { transition?: GoogleConnectorTransition },
  expectedFirebaseUid?: string,
  isCurrent?: () => boolean,
  allowNativePrincipalFallback = false,
): Promise<ConnectOutcome> {
  let response: Response;
  const firebaseMatches = !expectedFirebaseUid || matchesValidatedFirebaseIdentity(
    expectedFirebaseUid,
    AuthService.getCurrentUser()?.uid,
    { isNative: allowNativePrincipalFallback, initialJsFirebaseUid: allowNativePrincipalFallback ? null : expectedFirebaseUid },
  );
  if (isCurrent?.() === false || !firebaseMatches) return { ok: false, code: 'POD_OWNER_CHANGED' };
  try {
    response = await ApiService.ownerPodRequest(`connectors/${connector}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(plaintext),
    }, false, undefined, undefined, isCurrent);
  } catch (error) {
    const value = error instanceof Error ? ('code' in error ? String(error.code) : error.message) : '';
    const code = value === 'POD_VAULT_SESSION_CHANGED' ? 'PRIVATE_AGENT_UNLOCK_REQUIRED' : value;
    return {
      ok: false,
      code: [
        'DEVICE_UNSUPPORTED',
        'POD_OWNER_CHANGED',
        'PRIVATE_AGENT_UNLOCK_REQUIRED',
        'OWNER_SESSION_REQUIRED',
        'AGENT_KEY_MISMATCH',
        'CONTACTS_OWNER_CLOUD_ONLY',
        'CONNECTOR_CUSTODY_UNSUPPORTED',
      ].includes(code)
        ? code
        : 'AGENT_UNREACHABLE',
    };
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.ok && body?.status === "connected") {
    if (body.connectorId !== connector ||
        (plaintext.mailAccount?.mode === 'reconnect' && body.accountId !== plaintext.mailAccount.accountId)) {
      return { ok: false, code: "SIGN_IN_INCOMPLETE" };
    }
    return {
      ok: true, status: "connected",
      ...(typeof body.accountId === 'string' && /^[a-f0-9]{32}$/.test(body.accountId) ? { accountId: body.accountId } : {}),
      ...(body.legacyCleanup === 'unconfirmed' ? { legacyCleanup: 'unconfirmed' as const } : {}),
    };
  }
  if (body?.code === "MAIL_ACCOUNT_ALREADY_CONNECTED" && typeof body.accountId === "string" && /^[a-f0-9]{32}$/.test(body.accountId)) {
    return { ok: false, code: body.code, accountId: body.accountId };
  }
  return { ok: false, code: refusalCode(body, response.status) };
}

/** Intent only: the phone resolves its own owner and agent, never a QR-supplied endpoint. */
export function phoneHandoff(connector: GoogleConnector, includeOtherContacts?: boolean, includeCalendarList?: boolean, addMailbox = false): PhoneHandoff {
  const suffix = addMailbox ? '/add' : connector === 'contacts' && includeOtherContacts ? '/other' : connector === 'calendar' && includeCalendarList ? '/list' : '';
  return { connector, deepLink: `hushh://one/connect/google/${connector}${suffix}` };
}

// A blocked popup has no code yet and needs a fresh gesture. A rejected
// exchange must start over, retaining only the scope choice for the next tap.
type GoogleRetry =
  | { kind: "blocked"; key: string; resume: (current: () => boolean) => Promise<ConnectOutcome> }
  | { kind: "scoped"; key: string; clientId: string };

let pendingRetry: { retry: GoogleRetry; dispose: () => void } | undefined;

function takeGoogleRetry() {
  const pending = pendingRetry;
  pendingRetry = undefined;
  pending?.dispose();
  return pending?.retry;
}

function rememberGoogleRetry(retry: GoogleRetry) {
  takeGoogleRetry();
  const timer = setTimeout(takeGoogleRetry, 60_000);
  const stopVault = subscribeVaultSessionEpoch(takeGoogleRetry);
  const stopOwner = subscribeAuthSessionGeneration(takeGoogleRetry);
  pendingRetry = {
    retry,
    dispose() {
      clearTimeout(timer);
      stopVault();
      stopOwner();
    },
  };
}

/** Sign in on this phone, seal the code to the agent, and let the agent redeem it. */
export async function connectGoogleConnector(
  connector: GoogleConnector,
  deps: GoogleConnectorConnectOptions = {},
): Promise<ConnectOutcome> {
  const platform = deps.platform ?? Capacitor.getPlatform();
  const webOrigin = typeof window !== "undefined" ? oneWebOrigin() : "";
  const browserSupported =
    platform === "web" &&
    (HOSTED_WEB_GOOGLE_CONNECTORS as readonly string[]).includes(connector) &&
    isHostedWebOAuthOrigin(webOrigin);
  if (platform === 'web' && !browserSupported && deps.mailAccount?.mode === 'reconnect') return { ok: false, code: 'MAIL_RECONNECT_ON_PHONE' };
  if (platform === 'web' && !browserSupported) return { ok: false, code: "PHONE_HANDOFF_REQUIRED", handoff: phoneHandoff(connector, deps.includeOtherContacts, deps.includeCalendarList, deps.mailAccount?.mode === 'add') };
  let client = nativeGoogleClient(platform);
  if (!client && !browserSupported) return { ok: false, code: 'NATIVE_CLIENT_NOT_CONFIGURED' };
  const vaultEpoch = snapshotVaultSessionEpoch();
  const principal = snapshotValidatedAuthSessionPrincipal();
  const isNativePlatform = platform === "ios" || platform === "android";
  const initialJsUid = AuthService.getCurrentUser()?.uid || undefined;
  const allowNativePrincipalFallback = isNativePlatform && !initialJsUid;
  const firebaseUid = initialJsUid ?? (isNativePlatform ? principal?.firebaseUid : undefined);
  const owner = principal?.ownerId;
  const ownerSessionCurrent = () => Boolean(
    principal &&
    isValidatedAuthSessionOwnerCurrent(principal) &&
    firebaseUid === principal.firebaseUid &&
    matchesValidatedFirebaseIdentity(firebaseUid, AuthService.getCurrentUser()?.uid, {
      isNative: isNativePlatform,
      initialJsFirebaseUid: initialJsUid,
    }) &&
    isVaultSessionEpochCurrent(vaultEpoch),
  );
  const current = () => ownerSessionCurrent() && (deps.isCurrent?.() ?? true);
  const changedCode = () => !isVaultSessionEpochCurrent(vaultEpoch) ? 'PRIVATE_AGENT_UNLOCK_REQUIRED' : 'POD_OWNER_CHANGED';
  if (!owner) return { ok: false, code: 'PRIVATE_AGENT_SIGN_IN_REQUIRED' };
  const capability = deps.vaultOwnerCapability;
  if (!capability) return { ok: false, code: 'PRIVATE_AGENT_UNLOCK_REQUIRED' };
  if (!current()) return { ok: false, code: changedCode() };
  const requestedScopes = connectorScopes(connector, deps.includeOtherContacts, deps.includeCalendarList);
  const popupKey = JSON.stringify([
    owner, principal.generation, vaultEpoch, connector, requestedScopes, deps.mailAccount ?? null,
    Boolean(deps.upgradeCustody), Boolean(deps.requireSignIn), webOrigin,
  ]);
  const retry = takeGoogleRetry();
  // Only a pre-code block may reuse preparation, with this click's guard.
  if (browserSupported && retry?.kind === "blocked" && retry.key === popupKey) return retry.resume(current);
  // Prove this installation can reach its owner's session-only connector door
  // before asking Google for any new authority.
  try {
    const ready = await ownerPodConnectorGetWithWake(`connectors/${connector}`);
    if (!ready.ok) return { ok: false, code: refusalCode(await ready.json().catch(() => null), ready.status) };
    if (browserSupported || (connector === "gmail" && !deps.mailAccount)) {
      const status = await ready.json().catch(() => null);
      if (!current()) return { ok: false, code: changedCode() };
      if (connector === "gmail" && !deps.mailAccount && !deps.upgradeCustody && !deps.requireSignIn && status?.connectorId === "gmail" && status.status === "connected" &&
          status.legacyCleanup !== "unconfirmed" && !googleVerificationPending(owner, connector) &&
          status.capabilities?.manage === true && status.capabilities?.read === true) {
        return { ok: true, status: "connected" };
      }
      if (browserSupported && status?.connectorId === connector) {
        if (!("browserClientId" in status) || !status.browserClientId) {
          if (deps.mailAccount?.mode === "reconnect") return { ok: false, code: "MAIL_RECONNECT_ON_PHONE" };
          return { ok: false, code: "PHONE_HANDOFF_REQUIRED", handoff: phoneHandoff(connector, deps.includeOtherContacts, deps.includeCalendarList, deps.mailAccount?.mode === "add") };
        }
        if (typeof status.browserClientId === "string" &&
            /^[0-9]{4,32}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/.test(status.browserClientId)) {
          client = { profile: "hussh_web", clientId: status.browserClientId, redirectUri: webOrigin };
        }
      }
    }
  } catch { return { ok: false, code: 'AGENT_UNREACHABLE' }; }
  if (!current()) return { ok: false, code: changedCode() };
  if (!client) return { ok: false, code: "MAIL_BROWSER_NOT_CONFIGURED" };
  let transition: GoogleConnectorTransition;
  try {
    transition = await prepareTransition(owner, client, capability);
    if (!current()) return { ok: false, code: changedCode() };
  } catch (error) {
    return { ok: false, code: current() ? (error instanceof Error ? error.message : 'GOOGLE_TRANSITION_UNAVAILABLE') : changedCode() };
  }
  const approvedClient = client;
  const includeGrantedScopes = retry?.kind !== "scoped" || retry.key !== popupKey || retry.clientId !== approvedClient.clientId;
  async function authorize(operationIsCurrent: () => boolean): Promise<ConnectOutcome> {
    let verifier: string | null = null;
    let code: string;

    try {
      if (!operationIsCurrent()) throw new Error(changedCode());
      if (browserSupported) {
        code = await requestHostedBrowserGoogleCode(approvedClient.clientId, requestedScopes, operationIsCurrent, { includeGrantedScopes });
      } else {
        const pkce = await createPkce();
        verifier = pkce.verifier;
        if (!operationIsCurrent()) throw new Error(changedCode());
        const state = base64UrlEncode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
        const redirect = await (deps.openAuthSession ?? openGoogleConnectorAuth)(
          googleAuthorizationUrl({ client: approvedClient, connector, challenge: pkce.challenge, state, includeOtherContacts: deps.includeOtherContacts, includeCalendarList: deps.includeCalendarList }),
          approvedClient.redirectUri,
        );
        code = codeFromRedirect(redirect, state, approvedClient.redirectUri);
      }
      if (!operationIsCurrent()) throw new Error(changedCode());
    } catch (error) {
      if (browserSupported && !operationIsCurrent()) return { ok: false, code: changedCode() };
      if (browserSupported && error instanceof Error && error.message === "GOOGLE_POPUP_BLOCKED" && operationIsCurrent()) {
        rememberGoogleRetry({ kind: "blocked", key: popupKey, resume: authorize });
      }
      return { ok: false, code: error instanceof Error ? error.message : "SIGN_IN_INCOMPLETE" };
    }
    const delivered = await sendConnectorCredentialToAgent(connector, {
      kind: "authorization_code",
      clientProfile: approvedClient.profile,
      clientId: approvedClient.clientId,
      code,
      codeVerifier: verifier,
      redirectUri: approvedClient.redirectUri,
      scopes: requestedScopes,
      ...(deps.mailAccount ? { mailAccount: deps.mailAccount } : {}),
      transition,
    }, firebaseUid, operationIsCurrent, allowNativePrincipalFallback);
    if (ownerSessionCurrent() && owner) recordGoogleReceipt(owner, connector, delivered);
    if (!operationIsCurrent()) {
      // The Pod may have saved the login while the owner left this chat.
      // Drop stale reads without sending a sign-in event to another chat.
      if (ownerSessionCurrent() && owner) {
        invalidatePrivateGoogleConnectionCache(connector);
        invalidatePrivateGoogleConnectorStatus(owner, vaultEpoch, connector);
      }
      return { ok: false, code: changedCode() };
    }
    if (browserSupported && !desktopAccount() && !delivered.ok && delivered.code === "GOOGLE_SCOPE_CONFLICT") {
      rememberGoogleRetry({ kind: "scoped", key: popupKey, clientId: approvedClient.clientId });
    }
    if (delivered.ok || delivered.code === "MAIL_ACCOUNT_ALREADY_CONNECTED") {
      const confirmed = owner && delivered.ok && !googleAccessNeedsRecheck(delivered) &&
        !googleVerificationPending(owner, connector);
      notifyPrivateGoogleConnectorChanged(connector, confirmed ? 'signed_in' : 'recheck');
    }
    return delivered;
  }
  return authorize(current);
}

/**
 * What an "Add another account" sign-in actually did. Every surface that offers
 * one reads this, so none of them reports an account as added when the agent
 * kept only the accounts it already had.
 */
export type AddAccountResult =
  | { status: "added"; accountId?: string }
  | { status: "handoff"; handoff: PhoneHandoff }
  /** Nothing was added. `existingAccountId` names the account Google signed in again. */
  | { status: "not_added"; message: string; existingAccountId?: string };

export function addAccountResult(outcome: ConnectOutcome, connectorName: string): AddAccountResult {
  if (googleAccessNeedsRecheck(outcome)) {
    return { status: "not_added", message: googleAccessRecheckMessage(connectorName) };
  }
  if (outcome.ok) return { status: "added", ...(outcome.accountId ? { accountId: outcome.accountId } : {}) };
  if ("handoff" in outcome) return { status: "handoff", handoff: outcome.handoff };
  return {
    status: "not_added",
    message: connectRefusalMessage(outcome.code, connectorName),
    ...(outcome.code === "MAIL_ACCOUNT_ALREADY_CONNECTED" && outcome.accountId
      ? { existingAccountId: outcome.accountId }
      : {}),
  };
}

/** Closing or cancelling Google's window is the person's own choice, so nothing is reported as failed. */
export const signInWasCancelled = (code: string) => code === "SIGN_IN_CANCELLED";

/** Plain words for every outcome the person can see. */
export function connectRefusalMessage(code: string, connectorName: string): string {
  switch (code) {
    case "GOOGLE_POPUP_BLOCKED": return "Google sign-in was blocked. Allow pop-ups for this site, then try again.";
    case 'MAIL_BROWSER_NOT_CONFIGURED': return 'Browser sign-in is not configured on this private agent yet.';
    case 'MAIL_ACCOUNT_ALREADY_CONNECTED': return `This ${connectorName} account is already connected. Choose another Google account.`;
    case 'MAIL_ACCOUNT_MISMATCH': return `Choose the same Google account to reconnect this ${connectorName} account.`;
    case 'MAIL_ACCOUNT_CHANGED': return `This ${connectorName} connection changed. Refresh before reconnecting.`;
    case 'MAIL_ACCOUNT_LIMIT': return `You can connect up to 20 accounts per connector. Disconnect one before adding another.`;
    case 'MAIL_RECONNECT_ON_PHONE': return 'Open Mail on your phone to reconnect this mailbox.';
    case "PHONE_HANDOFF_REQUIRED": return `Finish connecting ${connectorName} on your phone. Scan the code with the Hussh app.`;
    case "SIGN_IN_CANCELLED": return `${connectorName} was not connected. You can try again any time.`;
    case "SIGN_IN_INCOMPLETE": return `Google did not finish signing you in. Try again.`;
    case "NATIVE_SIGN_IN_UNAVAILABLE": return `This version of the app does not support connecting ${connectorName} yet. Update the app, then try again.`;
    case 'NATIVE_CLIENT_NOT_CONFIGURED': return `Google sign-in is not configured for this app build.`;
    case 'ANDROID_CONNECTOR_DEV_REQUIRED': return `Connecting Google on Android is available in the development build after Google enables this client.`;
    case 'PRIVATE_AGENT_UNLOCK_REQUIRED': return `Your vault session changed. Unlock your vault and start connecting again.`;
    case 'PRIVATE_AGENT_SIGN_IN_REQUIRED': return `Sign in before connecting Google to your private agent.`;
    case 'GOOGLE_TRANSITION_PROVIDER_UNCONFIRMED': return `Google could not confirm the previous connection was removed. Try again before signing in.`;
    case 'GOOGLE_TRANSITION_BUSY': return `Another Google connection change is still finishing. Try again shortly.`;
    case 'GOOGLE_TRANSITION_CONNECTION_CHANGED': return `Your Google connection changed. Review it again before continuing.`;
    case 'GOOGLE_TRANSITION_PRIVATE_POD_REQUIRED': return `Set up your private agent before connecting Google.`;
    case 'CONTACTS_OWNER_CLOUD_ONLY': return `Google Contacts is available when your private agent runs in your own cloud.`;
    case 'CONNECTOR_CUSTODY_UNSUPPORTED': return `${connectorName} requires your private agent workspace. Check your agent settings and try again.`;
    case 'DEVICE_UNSUPPORTED': return `This app cannot protect the Google connection on this device. Update the app and try again.`;
    case 'OWNER_SESSION_REQUIRED': return `Your private agent session needs to be refreshed. Re-unlock your vault and try again.`;
    case 'AGENT_KEY_MISMATCH': return `Your private agent's verification key changed. Refresh its connection and try again.`;
    case 'POD_OWNER_CHANGED': return `Your signed-in account changed. Start connecting again.`;
    case "SCOPE_NOT_GRANTED": return `Google did not grant access to ${connectorName}. Try again and allow access.`;
    case "REFRESH_TOKEN_MISSING": return `Google did not give your agent lasting access. Try again.`;
    case "GOOGLE_SCOPE_CONFLICT": return googleScopeRetryMessage(connectorName);
    case "CODE_REFUSED": return "This Google sign-in could not be verified. Try again.";
    case "ACCOUNT_UNVERIFIED": return `Your agent could not confirm which Google account signed in. Try again.`;
    case "PROVIDER_UNREACHABLE": return `Google could not be reached. Try again in a moment.`;
    case "STALE_CREDENTIAL": return `This sign-in changed on another device. Try again.`;
    case "BAD_ENVELOPE": return `Your agent could not read this request. Refresh the app and try again.`;
    case "AGENT_NEEDS_UPDATE": return `Your agent needs an update to connect ${connectorName}.`;
    default: return `Your private agent could not be reached. Try again in a moment.`;
  }
}
