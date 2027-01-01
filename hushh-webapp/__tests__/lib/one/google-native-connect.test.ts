import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
/**
 * Native Google connect: PKCE on Hussh's phone client, state checked, the code
 * sent only to the agent's own door, and a web visitor sent to their phone.
 */
import { peekPrivateGoogleConnectorStatuses, writePrivateGoogleConnectorStatuses } from "@/lib/cache/connector-status-cache";
import { advanceVaultSessionEpoch, snapshotVaultSessionEpoch } from '@/lib/vault/session-epoch';
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ownerPodRequest, apiFetch, nativeOpen, owner } = vi.hoisted(() => ({ ownerPodRequest: vi.fn(), apiFetch: vi.fn(), nativeOpen: vi.fn(), owner: { uid: 'owner' } }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch: (...args: unknown[]) => apiFetch(...args), ownerPodRequest: (...args: unknown[]) => ownerPodRequest(...args) } }));
vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => "web" }, registerPlugin: () => ({ open: nativeOpen }) }));
vi.mock('@/lib/services/auth-service', () => ({ AuthService: { getCurrentUser: () => owner } }));

import {
  addAccountResult,
  codeFromRedirect,
  connectGoogleConnector,
  connectRefusalMessage,
  createPkce,
  googleAuthorizationUrl,
  nativeGoogleClient,
} from "@/lib/one/google-native-connect";
import { privateGoogleAccounts } from "@/lib/services/private-google-connections";
import { openGoogleConnectorAuth } from "@/lib/one/google-connector-auth";
import { googleConnectorIntent, parseGoogleConnectorIntent, googleConnectorWantsCalendarList, googleConnectorWantsOtherContacts } from '@/lib/one/google-connector-intent';
import { base64UrlEncode } from "@/lib/one/ai-selection-seal";

const TRANSITION = { id: `gct_${'a'.repeat(32)}`, nonce: 'b'.repeat(43) };
const CAPABILITY = 'synthetic-owner-capability';

const IOS_CLIENT = "123456789012-abcdefghijklmnop.apps.googleusercontent.com";

beforeEach(() => {
  apiFetch.mockReset().mockImplementation(async () => new Response(JSON.stringify({ status: 'ready', transition: TRANSITION })));
  ownerPodRequest.mockReset();
  ownerPodRequest.mockResolvedValue(new Response(JSON.stringify({ connectorId: 'gmail', status: 'connected' })));
  owner.uid = 'owner';
  publishValidatedAuthSessionPrincipal({ firebaseUid: owner.uid, ownerId: owner.uid, accountGeneration: 0 });
  nativeOpen.mockReset();
  nativeOpen.mockRejectedValue(new Error('SIGN_IN_CANCELLED'));
  vi.stubEnv("NEXT_PUBLIC_GOOGLE_IOS_CONNECTOR_CLIENT_ID", IOS_CLIENT);
});

describe("google native connect", () => {
  it("reuses a verified private Gmail grant before transition or Google consent", async () => {
    ownerPodRequest.mockResolvedValueOnce(new Response(JSON.stringify({
      connectorId: "gmail", status: "connected", capabilities: { read: true, manage: true },
    })));
    const openAuthSession = vi.fn();
    await expect(connectGoogleConnector("gmail", {platform: "ios", vaultOwnerCapability: CAPABILITY, openAuthSession}))
      .resolves.toEqual({ok: true, status: "connected"});
    expect(apiFetch).not.toHaveBeenCalled();
    expect(openAuthSession).not.toHaveBeenCalled();
  });

  it("does not reuse permission flags on an explicit reconnect after unlock", async () => {
    advanceVaultSessionEpoch();
    ownerPodRequest.mockResolvedValueOnce(Response.json({
      connectorId: "gmail", status: "connected", capabilities: { read: true, manage: true },
    }));
    const openAuthSession = vi.fn().mockRejectedValue(new Error("SIGN_IN_CANCELLED"));
    await expect(connectGoogleConnector("gmail", {
      platform: "ios", vaultOwnerCapability: CAPABILITY, openAuthSession, requireSignIn: true,
    })).resolves.toEqual({ ok: false, code: "SIGN_IN_CANCELLED" });
    expect(openAuthSession).toHaveBeenCalledOnce();
  });

  it("requires a confirmed Gmail receipt after an unfinished transition even when permissions are present", async () => {
    const openAuthSession = vi.fn(async (url: string, redirect: string) =>
      `${redirect}?code=synthetic&state=${new URL(url).searchParams.get("state")}`);
    const connect = () => connectGoogleConnector("gmail", { platform: "ios", vaultOwnerCapability: CAPABILITY, openAuthSession });
    const ready = { connectorId: "gmail", status: "connected", capabilities: { read: true, manage: true } };
    ownerPodRequest
      .mockResolvedValueOnce(Response.json({ connectorId: "gmail", status: "absent" }))
      .mockResolvedValueOnce(Response.json({ ...ready, legacyCleanup: "unconfirmed" }))
      .mockResolvedValueOnce(Response.json(ready))
      .mockResolvedValueOnce(Response.json({ ...ready, legacyCleanup: "unconfirmed" }))
      .mockResolvedValueOnce(Response.json(ready))
      .mockResolvedValueOnce(Response.json(ready))
      .mockResolvedValueOnce(Response.json(ready));
    try {
      expect(await connect()).toMatchObject({ legacyCleanup: "unconfirmed" });
      advanceVaultSessionEpoch({ renewal: true });
      expect(await connect()).toMatchObject({ legacyCleanup: "unconfirmed" });
      expect(await connect()).toEqual({ ok: true, status: "connected" });
      expect(await connect()).toEqual({ ok: true, status: "connected" });
      expect(openAuthSession).toHaveBeenCalledTimes(3);
    } finally {
      advanceVaultSessionEpoch();
    }
  });

  it("bypasses existing-grant reuse when upgrading a legacy hub-bridged Gmail grant onto Private Pod custody", async () => {
    ownerPodRequest
      .mockResolvedValueOnce(new Response(JSON.stringify({
        connectorId: "gmail", status: "connected", capabilities: { read: true, manage: true },
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        connectorId: "gmail", status: "connected",
      })));
    const openAuthSession = vi.fn(async (authorizationUrl: string) => {
      const state = new URL(authorizationUrl).searchParams.get("state");
      return `${nativeGoogleClient("ios")!.redirectUri}?code=4/0Aupgrade&state=${state}`;
    });
    await expect(connectGoogleConnector("gmail", {
      platform: "ios",
      vaultOwnerCapability: CAPABILITY,
      upgradeCustody: true,
      openAuthSession,
    })).resolves.toEqual({ ok: true, status: "connected" });
    expect(apiFetch).toHaveBeenCalledOnce();
    expect(openAuthSession).toHaveBeenCalledOnce();
    const putCall = ownerPodRequest.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall?.[1]?.body)).mailAccount).toBeUndefined();
  });

  it("binds transition authority to the application owner and preserves Firebase proof identity", async () => {
    const ownerId = "acct_" + "f".repeat(32);
    publishValidatedAuthSessionPrincipal({ firebaseUid: owner.uid, ownerId, accountGeneration: 1 });
    await connectGoogleConnector("gmail", { platform: "ios", vaultOwnerCapability: CAPABILITY,
      openAuthSession: async () => { throw new Error("SIGN_IN_CANCELLED"); } });
    expect(apiFetch).toHaveBeenCalledOnce();
    expect(JSON.parse(apiFetch.mock.calls[0][1].body).user_id).toBe(ownerId);
    expect(owner.uid).toBe("owner");
  });

  it('requires the mounted owner capability before admission or Google authorization', async () => {
    const openAuthSession = vi.fn();
    await expect(connectGoogleConnector('gmail', { platform: 'ios', openAuthSession })).resolves.toEqual({ ok: false, code: 'PRIVATE_AGENT_UNLOCK_REQUIRED' });
    expect(ownerPodRequest).not.toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(openAuthSession).not.toHaveBeenCalled();
  });

  it.each([
    [422, { detail: [{ type: 'extra_forbidden', loc: ['body', 'connect_first'] }] }],
    [200, { status: 'confirmation_required', services: ['gmail'], scope: 'all_google_project_grants' }],
  ] as const)('never authorizes grant removal on a legacy API (%s)', async (status, body) => {
    const openAuthSession = vi.fn();
    apiFetch.mockResolvedValueOnce(Response.json(body, { status }));
    await expect(connectGoogleConnector('calendar', { platform: 'ios', vaultOwnerCapability: CAPABILITY, openAuthSession }))
      .resolves.toEqual({ ok: false, code: 'AGENT_NEEDS_UPDATE' });
    expect(apiFetch).toHaveBeenCalledOnce();
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({
      user_id: 'owner', client_profile: 'hussh_ios', connect_first: true,
    });
    expect(openAuthSession).not.toHaveBeenCalled();
  });

  it('cancels Google sign-in without publishing an account change or writing a credential', async () => {
    const changed = vi.fn();
    window.addEventListener('one:private-google-connector-changed', changed);
    try {
      const openAuthSession = vi.fn().mockRejectedValue(new Error('SIGN_IN_CANCELLED'));
      await expect(connectGoogleConnector('gmail', { platform: 'ios', vaultOwnerCapability: CAPABILITY, openAuthSession }))
        .resolves.toEqual({ ok: false, code: 'SIGN_IN_CANCELLED' });
      expect(apiFetch).toHaveBeenCalledOnce();
      expect(openAuthSession).toHaveBeenCalledOnce();
      expect(ownerPodRequest.mock.calls.some(([, init]) => init.method !== 'GET')).toBe(false);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('one:private-google-connector-changed', changed);
    }
  });

  it('refuses stale vault epoch during transition and credential-bearing transition metadata before PKCE', async () => {
    const openAuthSession = vi.fn();
    apiFetch.mockImplementation(async () => {
      advanceVaultSessionEpoch();
      return new Response(JSON.stringify({ status: 'ready', transition: TRANSITION }));
    });
    await expect(connectGoogleConnector('gmail', { platform: 'ios', vaultOwnerCapability: CAPABILITY, openAuthSession }))
      .resolves.toEqual({ ok: false, code: 'PRIVATE_AGENT_UNLOCK_REQUIRED' });
    expect(apiFetch).toHaveBeenCalledTimes(1);
    apiFetch.mockImplementation(async () => new Response(JSON.stringify({ status: 'ready', transition: { ...TRANSITION, code: 'never-accepted' } })));
    await expect(connectGoogleConnector('gmail', { platform: 'ios', vaultOwnerCapability: CAPABILITY, openAuthSession }))
      .resolves.toEqual({ ok: false, code: 'GOOGLE_TRANSITION_INVALID' });
    expect(openAuthSession).not.toHaveBeenCalled();
  });

  it('discards the provider code if the vault session locks during authorization', async () => {
    const outcome = await connectGoogleConnector('gmail', { platform: 'ios', vaultOwnerCapability: CAPABILITY, openAuthSession: async (url, redirect) => {
      const state = new URL(url).searchParams.get('state');
      advanceVaultSessionEpoch();
      return `${redirect}?code=never-delivered&state=${state}`;
    } });
    expect(outcome).toEqual({ ok: false, code: 'PRIVATE_AGENT_UNLOCK_REQUIRED' });
    expect(ownerPodRequest).toHaveBeenCalledTimes(1); // preflight only
    expect(ownerPodRequest.mock.calls[0][1].method).toBe('GET');
  });

  it.each(["gmail", undefined])("refuses a Calendar sign-in receipt with connectorId %s", async (connectorId) => {
    const changed = vi.fn();
    window.addEventListener("one:private-google-connector-changed", changed);
    try {
      ownerPodRequest
        .mockResolvedValueOnce(Response.json({ connectorId: "calendar", status: "absent" }))
        .mockResolvedValueOnce(Response.json({ connectorId, status: "connected" }));
      const outcome = await connectGoogleConnector("calendar", {
        platform: "ios", vaultOwnerCapability: CAPABILITY,
        openAuthSession: async (url, redirect) => `${redirect}?code=synthetic&state=${new URL(url).searchParams.get("state")}`,
      });
      expect(outcome).toMatchObject({ ok: false, code: "SIGN_IN_INCOMPLETE" });
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("one:private-google-connector-changed", changed);
    }
  });

  it("distinguishes an actual Google sign-in from a duplicate account recheck", async () => {
    const changed = vi.fn();
    window.addEventListener('one:private-google-connector-changed', changed);
    try {
      const connected = { connectorId: "calendar", status: "connected" };
      ownerPodRequest
        .mockResolvedValueOnce(Response.json(connected))
        .mockResolvedValueOnce(Response.json({ code: "MAIL_ACCOUNT_ALREADY_CONNECTED", accountId: "a".repeat(32) }, { status: 409 }))
        .mockResolvedValueOnce(Response.json(connected))
        .mockResolvedValueOnce(Response.json({ ...connected, accountId: "a".repeat(32), legacyCleanup: "unconfirmed" }))
        .mockResolvedValueOnce(Response.json(connected))
        .mockResolvedValueOnce(Response.json({ ...connected, accountId: "b".repeat(32) }))
        .mockResolvedValueOnce(Response.json(connected))
        .mockResolvedValueOnce(Response.json({ ...connected, accountId: "a".repeat(32) }));
      const add = () => connectGoogleConnector("calendar", {
        platform: "ios", vaultOwnerCapability: CAPABILITY, mailAccount: { mode: "add" },
        openAuthSession: async (url, redirect) => `${redirect}?code=synthetic&state=${new URL(url).searchParams.get("state")}`,
      });
      await expect(add()).resolves.toMatchObject({ ok: false, code: "MAIL_ACCOUNT_ALREADY_CONNECTED" });
      const pending = await add();
      expect(pending).toMatchObject({ ok: true, legacyCleanup: "unconfirmed" });
      expect(addAccountResult(pending, "Calendar")).toEqual({
        status: "not_added", message: "Sign in to Calendar again to verify your Google access.",
      });
      await expect(add()).resolves.toMatchObject({ ok: true, accountId: "b".repeat(32) });
      expect(changed.mock.calls.at(-1)?.[0].detail).toEqual({ connector: "calendar", reason: "recheck" });
      await expect(add()).resolves.toMatchObject({ ok: true, accountId: "a".repeat(32) });
      expect(changed.mock.calls.map(([event]) => event.detail)).toEqual([
        { connector: "calendar", reason: "recheck" },
        { connector: "calendar", reason: "recheck" },
        { connector: "calendar", reason: "recheck" },
        { connector: "calendar", reason: "changed", signedIn: true },
      ]);
    } finally {
      window.removeEventListener('one:private-google-connector-changed', changed);
    }
  });

  it("drops cached accounts after a late save without resuming another chat", async () => {
    let current = true;
    const changed = vi.fn();
    const accounts = () => privateGoogleAccounts("calendar", undefined, { cacheTtlMs: 60_000 });
    const epoch = snapshotVaultSessionEpoch();
    const cachedCalendar = () => peekPrivateGoogleConnectorStatuses(owner.uid, epoch)?.data.statuses.calendar;
    writePrivateGoogleConnectorStatuses(owner.uid, epoch, {
      statuses: { calendar: "absent" }, readable: { calendar: false }, managed: { calendar: false },
    });
    expect(cachedCalendar()).toBe("absent");
    const before = { connectorId: "calendar", status: "absent" };
    const saved = { connectorId: "calendar", status: "connected" };
    ownerPodRequest
      .mockResolvedValueOnce(Response.json({ accounts: [] }))
      .mockResolvedValueOnce(Response.json(before))
      .mockImplementationOnce(async () => {
        current = false;
        return Response.json(saved);
      })
      .mockResolvedValueOnce(Response.json({ accounts: [] }));
    window.addEventListener("one:private-google-connector-changed", changed);
    try {
      await accounts();
      await accounts();
      expect(ownerPodRequest).toHaveBeenCalledOnce();
      const result = await connectGoogleConnector("calendar", {
        platform: "ios", vaultOwnerCapability: CAPABILITY, isCurrent: () => current,
        openAuthSession: async (url, redirect) => `${redirect}?code=synthetic&state=${new URL(url).searchParams.get("state")}`,
      });
      expect(result.ok).toBe(false);
      expect(changed).not.toHaveBeenCalled();
      expect(cachedCalendar()).toBeUndefined();
      await accounts();
      expect(ownerPodRequest).toHaveBeenCalledTimes(4);
      expect(ownerPodRequest.mock.calls[3][0]).toBe("connectors/calendar/accounts");
    } finally {
      window.removeEventListener("one:private-google-connector-changed", changed);
    }
  });

  it("makes an RFC 7636 S256 pair", async () => {
    const { verifier, challenge } = await createPkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    expect(challenge).toBe(base64UrlEncode(digest));
  });

  it("asks Google for a narrow, offline, PKCE login on the iOS client", () => {
    const client = nativeGoogleClient("ios")!;
    expect(client.redirectUri).toBe("com.googleusercontent.apps.123456789012-abcdefghijklmnop:/oauth2redirect");
    const url = new URL(googleAuthorizationUrl({ client, connector: "gmail", challenge: "c", state: "s" }));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: IOS_CLIENT,
      code_challenge_method: "S256",
      access_type: "offline",
      include_granted_scopes: "false",
      scope: "openid email https://www.googleapis.com/auth/gmail.modify",
    });
    expect(url.searchParams.has("client_secret")).toBe(false);
  });

  it("accepts a code only with the state this sign-in sent", () => {
    expect(codeFromRedirect("x:/cb?code=abc&state=s1", "s1")).toBe("abc");
    expect(() => codeFromRedirect("x:/cb?code=abc&state=other", "s1")).toThrow("SIGN_IN_INCOMPLETE");
    expect(() => codeFromRedirect("x:/cb?error=access_denied&state=s1", "s1")).toThrow("SIGN_IN_CANCELLED");
  });

  it("sends the code and verifier only to the agent's connector door", async () => {
    ownerPodRequest.mockImplementation(async () => new Response(JSON.stringify({ connectorId: "gmail", status: "connected" }), { status: 200 }));
    const openAuthSession = vi.fn(async (authorizationUrl: string) => {
      const state = new URL(authorizationUrl).searchParams.get("state");
      return `${nativeGoogleClient('ios')!.redirectUri}?code=4/0Acode&state=${state}`;
    });
    const outcome = await connectGoogleConnector("gmail", { platform: "ios", vaultOwnerCapability: CAPABILITY, openAuthSession });
    expect(outcome).toEqual({ ok: true, status: "connected" });
    const [route, init] = ownerPodRequest.mock.calls.find(([, init]) => init.method === 'PUT') as [string, RequestInit];
    expect(route).toBe("connectors/gmail");
    expect(init.method).toBe("PUT");
    const sent = JSON.parse(String(init.body));
    expect(sent).toMatchObject({ kind: "authorization_code", clientProfile: "hussh_ios", clientId: IOS_CLIENT, code: "4/0Acode" });
    expect(sent.transition).toEqual(TRANSITION);
    expect(sent.mailAccount).toBeUndefined(); // Existing permission upgrades keep their legacy behavior.
    expect(apiFetch).toHaveBeenCalledWith('/api/one/google/connect/transition/prepare', expect.objectContaining({
      headers: expect.objectContaining({ 'X-Hushh-Consent': CAPABILITY }),
      body: JSON.stringify({ user_id: 'owner', client_profile: 'hussh_ios', connect_first: true }),
    }));
    expect(JSON.stringify(apiFetch.mock.calls)).not.toContain('4/0Acode');
    expect(sent.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
  });

  it.each(['a'.repeat(32), 'b'.repeat(32), undefined])('matches a reconnect receipt to the requested account (%s)', async (accountId) => {
    const mailAccount = { mode: 'reconnect' as const, accountId: 'a'.repeat(32), credentialId: '11111111-2222-4333-8444-555555555555' };
    ownerPodRequest.mockImplementation(async () => Response.json({ connectorId: "gmail", status: "connected", accountId }));
    const outcome = await connectGoogleConnector('gmail', { platform: 'ios', vaultOwnerCapability: CAPABILITY, mailAccount,
      openAuthSession: async url => `${nativeGoogleClient('ios')!.redirectUri}?code=synthetic&state=${new URL(url).searchParams.get('state')}` });
    expect(outcome.ok).toBe(accountId === mailAccount.accountId);
    if (!outcome.ok) expect(outcome.code).toBe("SIGN_IN_INCOMPLETE");
    const [, init] = ownerPodRequest.mock.calls.find(([, options]) => options.method === 'PUT')!;
    expect(JSON.parse(init.body).mailAccount).toEqual(mailAccount);
    expect(JSON.stringify(apiFetch.mock.calls)).not.toContain(mailAccount.accountId);
  });

  it("passes the agent's refusal code through and words it plainly", async () => {
    ownerPodRequest.mockResolvedValue(new Response(JSON.stringify({ code: "SCOPE_NOT_GRANTED" }), { status: 422 }));
    const openAuthSession = async (u: string) => `${nativeGoogleClient('ios')!.redirectUri}?code=c&state=${new URL(u).searchParams.get("state")}`;
    const outcome = await connectGoogleConnector("drive", { platform: "ios", vaultOwnerCapability: CAPABILITY, openAuthSession });
    expect(outcome).toEqual({ ok: false, code: "SCOPE_NOT_GRANTED" });
    expect(connectRefusalMessage("SCOPE_NOT_GRANTED", "Drive")).toBe("Google did not grant access to Drive. Try again and allow access.");
  });

  it("sends a web visitor to their phone and never calls the agent", async () => {
    const outcome = await connectGoogleConnector("calendar", { platform: "web" });
    expect(outcome).toMatchObject({ ok: false, code: "PHONE_HANDOFF_REQUIRED", handoff: { connector: "calendar" } });
    expect(ownerPodRequest).not.toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('requests Other Contacts only when explicitly enabled via env and never emits drive.readonly', async () => {
    const scope = 'https://www.googleapis.com/auth/contacts.other.readonly';
    const request = { client: nativeGoogleClient('ios')!, connector: 'contacts' as const, challenge: 'challenge', state: 'state' };
    const driveUrl = new URL(googleAuthorizationUrl({ ...request, connector: 'drive' }));
    expect(driveUrl.searchParams.get('scope')?.split(' ')).toContain('https://www.googleapis.com/auth/drive');
    expect(driveUrl.searchParams.get('scope')?.split(' ')).not.toContain('https://www.googleapis.com/auth/drive.readonly');

    const prevEnv = process.env.NEXT_PUBLIC_GOOGLE_OTHER_CONTACTS_SCOPE_ENABLED;
    delete process.env.NEXT_PUBLIC_GOOGLE_OTHER_CONTACTS_SCOPE_ENABLED;
    try {
      const base = new URL(googleAuthorizationUrl(request));
      const gatedUpgrade = new URL(googleAuthorizationUrl({ ...request, includeOtherContacts: true }));
      expect(base.searchParams.get('scope')?.split(' ')).not.toContain(scope);
      expect(gatedUpgrade.searchParams.get('scope')?.split(' ')).not.toContain(scope);

      process.env.NEXT_PUBLIC_GOOGLE_OTHER_CONTACTS_SCOPE_ENABLED = 'true';
      const upgrade = new URL(googleAuthorizationUrl({ ...request, includeOtherContacts: true }));
      expect(upgrade.searchParams.get('scope')?.split(' ')).toContain(scope);
      expect(upgrade.searchParams.get('include_granted_scopes')).toBe('false');
    } finally {
      if (prevEnv === undefined) delete process.env.NEXT_PUBLIC_GOOGLE_OTHER_CONTACTS_SCOPE_ENABLED;
      else process.env.NEXT_PUBLIC_GOOGLE_OTHER_CONTACTS_SCOPE_ENABLED = prevEnv;
    }

    const outcome = await connectGoogleConnector('contacts', { platform: 'web', includeOtherContacts: true });
    expect(outcome).toMatchObject({ ok: false, code: 'PHONE_HANDOFF_REQUIRED' });
    if (outcome.ok || !('handoff' in outcome)) throw new Error('expected handoff');
    const { deepLink } = outcome.handoff;
    expect(googleConnectorIntent(deepLink)).toBe('contacts');
    expect(googleConnectorWantsOtherContacts(deepLink)).toBe(true);
    expect(googleConnectorWantsOtherContacts(`${deepLink}?owner=other`)).toBe(false);
    expect(googleConnectorIntent('hushh://one/connect/google/gmail/other')).toBeNull();
  });

  it('carries optional subscribed-Calendar consent through the phone handoff without changing a base grant', async () => {
    const scope = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly';
    const request = { client: nativeGoogleClient('ios')!, connector: 'calendar' as const, challenge: 'challenge', state: 'state' };
    expect(new URL(googleAuthorizationUrl(request)).searchParams.get('scope')?.split(' ')).not.toContain(scope);
    expect(new URL(googleAuthorizationUrl({ ...request, includeCalendarList: true })).searchParams.get('scope')?.split(' ')).toContain(scope);
    const result = await connectGoogleConnector('calendar', { platform: 'web', includeCalendarList: true });
    if (result.ok || !('handoff' in result)) throw new Error('expected handoff');
    expect(googleConnectorIntent(result.handoff.deepLink)).toBe('calendar');
    expect(googleConnectorWantsCalendarList(result.handoff.deepLink)).toBe(true);
  });

  it("uses the separate native public-client adapter and handles cancellation", async () => {
    const outcome = await connectGoogleConnector("gmail", { platform: "ios", vaultOwnerCapability: CAPABILITY });
    expect(outcome).toEqual({ ok: false, code: "SIGN_IN_CANCELLED" });
    expect(nativeOpen).toHaveBeenCalledOnce();
    expect(ownerPodRequest.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false);
  });
  it('refuses callback substitution, duplicate state and owner changes before credentials leave', async () => {
    const base = nativeGoogleClient('ios')!.redirectUri;
    expect(() => codeFromRedirect(`evil:/cb?code=secret&state=s`, 's', base)).toThrow();
    expect(() => codeFromRedirect(`${base}?code=secret&state=s&state=s`, 's', base)).toThrow();
    const outcome = await connectGoogleConnector('gmail', { platform: 'ios', vaultOwnerCapability: CAPABILITY, openAuthSession: async (url) => {
      owner.uid = 'other';
      return `${base}?code=secret&state=${new URL(url).searchParams.get('state')}`;
    } });
    expect(outcome).toEqual({ ok: false, code: 'POD_OWNER_CHANGED' });
    expect(ownerPodRequest.mock.calls.some(([, init]) => init.method === 'PUT')).toBe(false);
  });
  it('accepts only connector intent in a QR, without any owner, endpoint or OAuth material', () => {
    expect(parseGoogleConnectorIntent('hushh://one/connect/google/gmail/add')).toEqual({ connector: 'gmail', addMailbox: true });
    expect(parseGoogleConnectorIntent('hushh://one/connect/google/drive/add')).toEqual({ connector: 'drive', addMailbox: true });
    expect(parseGoogleConnectorIntent('hushh://one/connect/google/calendar/add')).toEqual({ connector: 'calendar', addMailbox: true });
    expect(parseGoogleConnectorIntent('hushh://one/connect/google/contacts/add')).toEqual({ connector: 'contacts', addMailbox: true });
    expect(parseGoogleConnectorIntent('hushh://one/connect/google/gmail/add?accountId=owner')).toBeNull();
    expect(googleConnectorIntent('hushh://one/connect/google/drive')).toBe('drive');
    for (const suffix of ['?code=secret', '?owner=user', '?endpoint=https://evil', '#verifier']) {
      expect(googleConnectorIntent(`hushh://one/connect/google/drive${suffix}`)).toBeNull();
    }
    expect(googleConnectorIntent('https://evil/connect/google/drive')).toBeNull();
  });
  it('resolves Android public PKCE client across dev, uat, stage_dark, and production with reversed-client default and custom-scheme override', () => {
    const reversedScheme = `com.googleusercontent.apps.${IOS_CLIENT.replace(/\.apps\.googleusercontent\.com$/, '')}`;
    const reversedRedirect = `${reversedScheme}:/oauth2redirect`;
    vi.stubEnv('NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID', '');
    expect(nativeGoogleClient('android')).toBeNull();

    vi.stubEnv('NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_CLIENT_ID', IOS_CLIENT);
    vi.stubEnv('NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI', '');
    for (const environment of ['dev', 'development', 'uat', 'production']) {
      vi.stubEnv('NEXT_PUBLIC_APP_ENV', environment);
      expect(nativeGoogleClient('android')).toEqual({
        profile: 'hussh_android',
        clientId: IOS_CLIENT,
        redirectUri: reversedRedirect,
      });
    }

    vi.stubEnv('NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI', 'com.hussh.app:/oauth2redirect');
    expect(nativeGoogleClient('android')).toEqual({
      profile: 'hussh_android',
      clientId: IOS_CLIENT,
      redirectUri: 'com.hussh.app:/oauth2redirect',
    });

    vi.stubEnv('NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_REDIRECT_URI', 'https://evil.example/callback');
    expect(nativeGoogleClient('android')).toBeNull();
  });
  it('forwards authorization request cleanly to the native adapter across environments', async () => {
    const authorizationUrl = 'https://accounts.google.com/o/oauth2/v2/auth';
    const redirectUri = 'com.hussh.app:/oauth2redirect';
    nativeOpen.mockResolvedValue({ redirectUrl: redirectUri });
    for (const [environment, flag, devEnabled] of [
      ['uat', 'true', true],
      ['uat', 'false', false],
      ['production', '', true],
    ] as const) {
      vi.stubEnv('NEXT_PUBLIC_APP_ENV', environment);
      vi.stubEnv('NEXT_PUBLIC_GOOGLE_ANDROID_CONNECTOR_DEV_ENABLED', flag);
      await expect(openGoogleConnectorAuth(authorizationUrl, redirectUri)).resolves.toBe(redirectUri);
      expect(nativeOpen).toHaveBeenLastCalledWith({
        authorizationUrl, redirectUri, expectedUserId: owner.uid, devEnabled,
      });
    }
    expect(nativeOpen).toHaveBeenCalledTimes(3);
  });

  it('proceeds on iOS native when Firebase auth lives only in Capacitor SDK (JS currentUser is empty) and still fences mid-flight account changes', async () => {
    // Simulate Capacitor iOS native session: validated principal is published,
    // while web firebase/auth `auth.currentUser` is empty/unpopulated.
    owner.uid = '' as string;
    publishValidatedAuthSessionPrincipal({ firebaseUid: 'ios-native-uid', ownerId: 'ios-native-uid', accountGeneration: 0 });
    const openAuthSession = vi.fn().mockRejectedValueOnce(new Error('SIGN_IN_CANCELLED'));
    await expect(
      connectGoogleConnector('gmail', { platform: 'ios', vaultOwnerCapability: CAPABILITY, openAuthSession }),
    ).resolves.toEqual({ ok: false, code: 'SIGN_IN_CANCELLED' });
    expect(openAuthSession).toHaveBeenCalledOnce();

    // If the native session changes/signs out during the OAuth sheet, fail closed with POD_OWNER_CHANGED.
    const openWithSignOut = vi.fn(async (authUrl: string, redirectUri: string) => {
      const state = new URL(authUrl).searchParams.get('state')!;
      publishValidatedAuthSessionPrincipal(null);
      return `${redirectUri}?code=test-code&state=${encodeURIComponent(state)}`;
    });
    await expect(
      connectGoogleConnector('gmail', { platform: 'ios', vaultOwnerCapability: CAPABILITY, openAuthSession: openWithSignOut }),
    ).resolves.toEqual({ ok: false, code: 'POD_OWNER_CHANGED' });
  });
});
