import { createHash } from "node:crypto";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const placement = vi.hoisted(() => vi.fn(async () => false));
vi.mock('@/lib/services/private-agent-specialist-chat', () => ({ ownerContentIsPrivate: placement }));


const mocks = vi.hoisted(() => ({
  native: false,
  privateConnect: vi.fn(),
  accounts: vi.fn(),
  gmailStartConnect: vi.fn(),
  gmailGetStatus: vi.fn(),
  gmailStartNative: vi.fn(),
  gmailCompleteNative: vi.fn(),
  recordConsentFailure: vi.fn(),
  calendarStartConnect: vi.fn(),
  calendarStatus: vi.fn(),
  calendarStartNative: vi.fn(),
  calendarCompleteNative: vi.fn(),
  connectGmail: vi.fn(),
  connectCalendar: vi.fn(),
}));

vi.mock('@/lib/services/private-google-connections', () => ({ privateGoogleAccounts: mocks.accounts }));
vi.mock('@/lib/one/google-native-connect', () => ({ connectGoogleConnector: mocks.privateConnect }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
}));
vi.mock("@/lib/capacitor", () => ({
  HushhAuth: { connectGmail: mocks.connectGmail, connectCalendar: mocks.connectCalendar },
}));
vi.mock("@/lib/services/gmail-receipts-service", () => ({
  GmailReceiptsService: {
    startConnect: mocks.gmailStartConnect,
    getStatus: mocks.gmailGetStatus,
    startNativeConnect: mocks.gmailStartNative,
    completeNativeConnect: mocks.gmailCompleteNative,
    recordConsentFailure: mocks.recordConsentFailure,
  },
}));
vi.mock("@/lib/services/google-calendar-service", () => ({
  GoogleCalendarService: {
    startConnect: mocks.calendarStartConnect,
    status: mocks.calendarStatus,
    startNativeConnect: mocks.calendarStartNative,
    completeNativeConnect: mocks.calendarCompleteNative,
  },
}));

import {
  inPlaceConnectCopy,
  connectCalendarInPlace,
  connectGmailInPlace,
} from "@/lib/connections/google-connect-in-place";

const GMAIL_ATTEMPT_KEY = "one_gmail_oauth_popup_attempt_v1";
const GOOGLE_ATTEMPT_KEY = "one_google_oauth_popup_attempt_v1";
const GMAIL_SETTLEMENT_KEY = "one_gmail_oauth_popup_settlement_v1";
const authorize = (callback: string) => `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(new URL(callback, window.location.origin).href)}`;
const GMAIL_AUTHORIZE = authorize("/one/profile/gmail/oauth/return");
const CALENDAR_AUTHORIZE = authorize("/one/profile/google/oauth/return");

type FakeWindow = Window & {
  close: ReturnType<typeof vi.fn>;
  location: { replace: ReturnType<typeof vi.fn> };
};
function fakeWindow(): FakeWindow {
  const store = new Map<string, string>();
  const storage = {
    setItem: (key: string, value: string) => void store.set(key, value),
    getItem: (key: string) => store.get(key) ?? null,
    removeItem: (key: string) => void store.delete(key),
  };
  return {
    close: vi.fn(),
    focus: vi.fn(),
    document: { title: "", body: { textContent: "", style: { cssText: "" } } },
    location: { replace: vi.fn() },
    sessionStorage: storage,
    localStorage: storage,
  } as unknown as FakeWindow;
}
const owner = {
  uid: "owner-a",
  getIdToken: vi.fn(async () => "synthetic-firebase-token"),
  email: "owner@synthetic.invalid",
  providerData: [{ providerId: "google.com" }],
};
const attemptIn = (target: Window, key: string) =>
  JSON.parse(target.sessionStorage.getItem(key) || "null") as { attemptId: string };
const post = (data: unknown, source: unknown, origin = window.location.origin) =>
  window.dispatchEvent(new MessageEvent("message", { data, origin, source: source as Window }));
const gmailSettlement = (attemptId: string, outcome = "succeeded") => ({
  schemaVersion: 1,
  type: "gmail_oauth_settlement",
  attemptId,
  outcome,
});
const calendarSettlement = (attemptId: string, outcome = "succeeded") => ({
  schemaVersion: 1,
  type: "google_oauth_settlement",
  attemptId,
  service: "calendar",
  outcome,
});
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

describe("connectGmailInPlace (web)", () => {
  let popup: FakeWindow;
  beforeEach(() => {
    placement.mockResolvedValue(false);
    mocks.native = false;
    popup = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(popup);
    mocks.gmailStartConnect.mockReset().mockResolvedValue({
      configured: true,
      authorize_url: GMAIL_AUTHORIZE,
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    });
    mocks.gmailGetStatus.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('shows a private phone intent even when the browser blocks consent windows', async () => {
    placement.mockResolvedValue(true);
    vi.mocked(window.open).mockReturnValue(null);
    mocks.privateConnect.mockResolvedValue({ ok: false, code: 'PHONE_HANDOFF_REQUIRED' });
    const receive = vi.fn();
    window.addEventListener('hushh:google-connector-intent', receive);
    try {
      const start = connectGmailInPlace({ owner, purpose: 'send' });
      await expect(start.result).resolves.toBe('phone_handoff');
      expect(receive.mock.calls[0][0].detail).toBe('hushh://one/connect/google/gmail');
      expect(mocks.gmailStartConnect).not.toHaveBeenCalled();
      expect(mocks.gmailStartNative).not.toHaveBeenCalled();
    } finally { window.removeEventListener('hushh:google-connector-intent', receive); }
  });

  it('completes 1-account hosted-web private Gmail sign-in in Agent Chat and returns connected (regression for boolean->not_connected bug)', async () => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: true, status: 'connected' });
    mocks.gmailGetStatus.mockResolvedValue({
      connected: true,
      scope_csv: '',
      compose_permission_granted: true,
      modify_permission_granted: true,
      send_permission_granted: true,
    });
    const start = connectGmailInPlace({
      owner,
      purpose: 'read',
      vaultOwnerCapability: 'synthetic-capability',
    });
    await expect(start.result).resolves.toBe('connected');
    expect(popup.close).toHaveBeenCalled();
    expect(mocks.privateConnect).toHaveBeenCalledWith('gmail', expect.objectContaining({
      vaultOwnerCapability: 'synthetic-capability',
    }));
    expect(mocks.gmailStartConnect).not.toHaveBeenCalled();
  });

  it('fails a private Gmail recheck without a server verdict', async () => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: true, status: 'connected' });
    mocks.gmailGetStatus.mockRejectedValueOnce(new Error('offline'));
    await expect(connectGmailInPlace({ owner, purpose: 'send' }).result).resolves.toBe('failed');
  });

  it('maps GOOGLE_POPUP_BLOCKED on hosted-web private Gmail sign-in to window_blocked instead of failed', async () => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: false, code: 'GOOGLE_POPUP_BLOCKED' });
    const start = connectGmailInPlace({
      owner,
      purpose: 'read',
      vaultOwnerCapability: 'synthetic-capability',
    });
    await expect(start.result).resolves.toBe('window_blocked');
  });

  it("opens the window synchronously, before any await, and never navigates this window", () => {
    const before = window.location.href;
    const start = connectGmailInPlace({ owner, purpose: "send" });
    // window.open ran inside the call itself: the click keeps its gesture.
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(start.surface).toBe("window");
    expect(mocks.gmailStartConnect).not.toHaveBeenCalled();
    expect(window.location.href).toBe(before);
    void start.result;
  });

  it("settles only the exact attempt from the exact window and origin, then trusts server status", async () => {
    mocks.gmailGetStatus.mockResolvedValue({ connected: true, send_permission_granted: true });
    const start = connectGmailInPlace({ owner, purpose: "send" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalledWith(GMAIL_AUTHORIZE));
    expect(mocks.gmailStartConnect).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: "send", includeGrantedScopes: true, loginHint: "owner@synthetic.invalid" }),
    );
    const { attemptId } = attemptIn(popup, GMAIL_ATTEMPT_KEY);
    const done = vi.fn();
    void start.result.then(done);
    // Negative controls.
    post(gmailSettlement(attemptId), popup, "https://attacker.invalid");
    post(gmailSettlement(attemptId), window);
    post(gmailSettlement("another-valid-attempt"), popup);
    post({ ...gmailSettlement(attemptId), type: "google_oauth_settlement" }, popup);
    await flush();
    expect(done).not.toHaveBeenCalled();
    expect(mocks.gmailGetStatus).not.toHaveBeenCalled();
    post(gmailSettlement(attemptId), popup);
    await expect(start.result).resolves.toBe("connected");
    expect(mocks.gmailGetStatus).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    expect(popup.close).toHaveBeenCalled();
  });

  it("does not claim sending when the callback says success but the grant is missing", async () => {
    mocks.gmailGetStatus.mockResolvedValue({ connected: true, send_permission_granted: false });
    const start = connectGmailInPlace({ owner, purpose: "send" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    post(gmailSettlement(attemptIn(popup, GMAIL_ATTEMPT_KEY).attemptId), popup);
    await expect(start.result).resolves.toBe("not_connected");
  });

  // A switched-off send still reads as connected with the send scope, so the
  // status cannot tell a refused consent from a granted one.
  it.each([
    ["cancelled", "not_connected"],
    ["failed", "not_connected"],
    ["succeeded", "connected"],
  ] as const)("reports a %s send consent as %s when status already shows the send scope", async (outcome, expected) => {
    mocks.gmailGetStatus.mockResolvedValue({ connected: true, send_permission_granted: true });
    const start = connectGmailInPlace({ owner, purpose: "send" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    post(gmailSettlement(attemptIn(popup, GMAIL_ATTEMPT_KEY).attemptId, outcome), popup);
    await expect(start.result).resolves.toBe(expected);
  });

  it("verifies the modify grant for mailbox changes and settles through storage when the opener is severed", async () => {
    mocks.gmailGetStatus.mockResolvedValue({ connected: true, modify_permission_granted: true });
    const start = connectGmailInPlace({ owner, purpose: "modify" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    expect(mocks.gmailStartConnect).toHaveBeenCalledWith(expect.objectContaining({ purpose: "modify" }));
    const { attemptId } = attemptIn(popup, GMAIL_ATTEMPT_KEY);
    window.dispatchEvent(new StorageEvent("storage", {
      key: GMAIL_SETTLEMENT_KEY,
      newValue: JSON.stringify({ ...gmailSettlement(attemptId), sentAt: Date.now() }),
    }));
    await expect(start.result).resolves.toBe("connected");
  });

  it("requests full Mail scopes on web and accepts partial Google checkbox grants when read is present", async () => {
    mocks.gmailGetStatus.mockResolvedValue({
      connected: true,
      scope_csv: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send",
      send_permission_granted: true,
      compose_permission_granted: false,
      modify_permission_granted: false,
    });
    const start = connectGmailInPlace({ owner, purpose: "full" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    expect(mocks.gmailStartConnect).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: "full", includeGrantedScopes: true }),
    );
    post(gmailSettlement(attemptIn(popup, GMAIL_ATTEMPT_KEY).attemptId, "succeeded"), popup);
    await expect(start.result).resolves.toBe("connected");
  });

  it("cancel ends quietly as not connected, and a late callback changes nothing", async () => {
    const cancel = new AbortController();
    const start = connectGmailInPlace({ owner, purpose: "send", cancelSignal: cancel.signal });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    const { attemptId } = attemptIn(popup, GMAIL_ATTEMPT_KEY);
    cancel.abort();
    await expect(start.result).resolves.toBe("not_connected");
    post(gmailSettlement(attemptId), popup);
    await flush();
    expect(mocks.gmailGetStatus).not.toHaveBeenCalled();
  });

  it("is stale, not connected, when the owner changes while the window is open", async () => {
    let current = true;
    mocks.gmailGetStatus.mockResolvedValue({ connected: true, send_permission_granted: true });
    const start = connectGmailInPlace({ owner, purpose: "send", isCurrent: () => current });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    current = false;
    post(gmailSettlement(attemptIn(popup, GMAIL_ATTEMPT_KEY).attemptId), popup);
    await expect(start.result).resolves.toBe("stale");
  });

  it("refuses a non-Google authorize URL without navigating the window", async () => {
    mocks.gmailStartConnect.mockResolvedValue({
      configured: true,
      authorize_url: "https://attacker.invalid/o/oauth2/v2/auth",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const start = connectGmailInPlace({ owner, purpose: "send" });
    await expect(start.result).resolves.toBe("failed");
    expect(popup.location.replace).not.toHaveBeenCalled();
    expect(popup.close).toHaveBeenCalled();
  });

  it("reports blocked, without any request, when popup and tab are both refused", async () => {
    vi.mocked(window.open).mockReturnValue(null);
    const before = window.location.href;
    const start = connectGmailInPlace({ owner, purpose: "send" });
    expect(start.surface).toBe("checking");
    await expect(start.result).resolves.toBe("window_blocked");
    expect(window.open).toHaveBeenCalledTimes(2);
    expect(mocks.gmailStartConnect).not.toHaveBeenCalled();
    expect(window.location.href).toBe(before);
  });
});

describe("connectGmailInPlace (native)", () => {
  beforeEach(() => {
    placement.mockResolvedValue(false);
    mocks.native = true;
    vi.spyOn(window, "open");
    mocks.gmailGetStatus.mockReset().mockResolvedValue({ connected: true, modify_permission_granted: true });
    mocks.gmailStartNative.mockReset().mockResolvedValue({ configured: true, server_client_id: "native-client", purpose: "send" });
    mocks.connectGmail.mockReset();
    mocks.gmailCompleteNative.mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  it('routes a private native modify grant through PKCE without the shared server-code exchange', async () => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: true, status: 'connected' });
    mocks.gmailGetStatus.mockResolvedValue({ connected: true, modify_permission_granted: true });
    const confirmLegacyTransition = vi.fn();
    const start = connectGmailInPlace({ owner, purpose: 'modify', vaultOwnerCapability: 'synthetic-capability', confirmLegacyTransition });
    await expect(start.result).resolves.toBe('connected');
    expect(mocks.privateConnect).toHaveBeenCalledWith('gmail', { isCurrent: expect.any(Function),
      vaultOwnerCapability: 'synthetic-capability', confirmLegacyTransition });
    expect(mocks.connectGmail).not.toHaveBeenCalled();
    expect(mocks.gmailStartNative).not.toHaveBeenCalled();
    expect(mocks.gmailCompleteNative).not.toHaveBeenCalled();
  });

  it("grants sending through the platform sheet, preserving modify, without a window", async () => {
    mocks.connectGmail.mockResolvedValue({ serverAuthCode: "synthetic-auth-code" });
    mocks.gmailCompleteNative.mockResolvedValue({ connected: true, send_permission_granted: true });
    const start = connectGmailInPlace({ owner, purpose: "send" });
    expect(start.surface).toBe("native");
    await expect(start.result).resolves.toBe("connected");
    expect(mocks.connectGmail).toHaveBeenCalledWith({
      serverClientId: "native-client",
      purpose: "send",
      preserveModify: true,
      loginHint: "owner@synthetic.invalid",
    });
    expect(window.open).not.toHaveBeenCalled();
  });

  it("treats a dismissed sheet as quietly not connected", async () => {
    mocks.connectGmail.mockRejectedValue(Object.assign(new Error("cancelled"), { code: "USER_CANCELLED" }));
    const start = connectGmailInPlace({ owner, purpose: "send" });
    await expect(start.result).resolves.toBe("not_connected");
    expect(mocks.gmailCompleteNative).not.toHaveBeenCalled();
  });

  it("does not start a modify grant the native plugins would reject", async () => {
    const start = connectGmailInPlace({ owner, purpose: "modify" });
    expect(start.surface).toBe("native");
    await expect(start.result).resolves.toBe("not_connected");
    expect(mocks.gmailStartNative).not.toHaveBeenCalled();
  });
});

describe("connectCalendarInPlace", () => {
  let popup: FakeWindow;
  beforeEach(() => {
    placement.mockResolvedValue(false);
    mocks.native = false;
    popup = fakeWindow();
    vi.spyOn(window, "open").mockReturnValue(popup);
    mocks.calendarStartConnect.mockReset().mockResolvedValue({
      authorize_url: CALENDAR_AUTHORIZE,
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    });
    mocks.calendarStatus.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it.each([
    ["DEVICE_UNSUPPORTED", "app_update_required", "Update the app"],
    ["AGENT_NEEDS_UPDATE", "agent_update_required", "Update your private agent"],
  ] as const)("explains %s without treating a refused review as a grant", async (code, expected, instruction) => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: false, code });
    const outcome = await connectCalendarInPlace({ owner, accessLevel: "manage" }).result;
    expect(outcome).toBe(expected);
    expect(inPlaceConnectCopy("calendar", expected)).toContain(instruction);
    expect(inPlaceConnectCopy("gmail_read", expected)).toContain(instruction);
    expect(mocks.calendarStatus).not.toHaveBeenCalled();
    expect(mocks.calendarStartConnect).not.toHaveBeenCalled();
  });

  it("reports a blocked private Calendar retry without checking for a grant", async () => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: false, code: "GOOGLE_POPUP_BLOCKED" });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage" });
    await expect(start.result).resolves.toBe("window_blocked");
    expect(mocks.calendarStatus).not.toHaveBeenCalled();
    expect(mocks.calendarStartConnect).not.toHaveBeenCalled();
  });

  it("keeps a replacement owner's popup and status cache separate from Firebase UID", async () => {
    const ownerId = "acct_" + "a".repeat(32);
    publishValidatedAuthSessionPrincipal({ firebaseUid: owner.uid, ownerId, accountGeneration: 1 });
    mocks.calendarStatus.mockResolvedValue({ connected: true, status: "connected", access_level: "manage" });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    const attempt = JSON.parse(popup.sessionStorage.getItem(GOOGLE_ATTEMPT_KEY) || "null");
    expect(attempt.ownerId).toBe(ownerId);
    post(calendarSettlement(attempt.attemptId), popup);
    await expect(start.result).resolves.toBe("connected");
    expect(mocks.calendarStatus).toHaveBeenCalledWith(expect.any(String), ownerId);
  });

  it.each(["disconnected", "needs_reauth", "connected", "empty"])("requests onboarding Mail only for a new Calendar connection (%s)", async (priorStatus) => {
    mocks.calendarStatus.mockResolvedValueOnce({ connected: priorStatus === "connected", status: priorStatus === "empty" ? "disconnected" : priorStatus, access_level: "manage", ...(priorStatus === "empty" ? { accounts: [] } : {}) })
      .mockResolvedValue({ connected: true, status: "connected", access_level: "manage" });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage", includeMeetingFiles: true, includeMailAccess: true });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    expect(mocks.calendarStartConnect.mock.calls[0][0].includeMailAccess).toBe(["disconnected", "empty"].includes(priorStatus) ? true : undefined);
    const { attemptId } = attemptIn(popup, GOOGLE_ATTEMPT_KEY);
    post(calendarSettlement(attemptId), popup);
    await expect(start.result).resolves.toBe("connected");
  });

  it("does not start consent after cancellation during the initial grant check", async () => {
    let finish!: (value: unknown) => void;
    mocks.calendarStatus.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const cancel = new AbortController();
    const start = connectCalendarInPlace({ owner, accessLevel: "manage", includeMailAccess: true, cancelSignal: cancel.signal });
    await vi.waitFor(() => expect(mocks.calendarStatus).toHaveBeenCalledOnce());
    cancel.abort();
    finish({ connected: false, status: "disconnected", accounts: [] });
    await expect(start.result).resolves.toBe("not_connected");
    expect(mocks.calendarStartConnect).not.toHaveBeenCalled();
    expect(popup.location.replace).not.toHaveBeenCalled();
  });

  it("requires manage access for a scheduling connect", async () => {
    mocks.calendarStatus.mockResolvedValue({ connected: true, status: "connected", access_level: "read" });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    const { attemptId } = attemptIn(popup, GOOGLE_ATTEMPT_KEY);
    post({ ...calendarSettlement(attemptId), service: "gmail_send" }, popup);
    await flush();
    expect(mocks.calendarStatus).not.toHaveBeenCalled();
    post(calendarSettlement(attemptId), popup);
    await expect(start.result).resolves.toBe("not_connected");
    expect(inPlaceConnectCopy("calendar", "not_connected")).toBe(
      "The requested Google Calendar permission was not enabled.",
    );
  });

  it.each([
    [{ connected: true, status: "connected", access_level: "manage" }, "connected"],
    [{ connected: false, status: "needs_reauth", access_level: "manage" }, "not_connected"],
  ] as const)("uses the server-verified Calendar grant after consent (%s)", async (status, expected) => {
    mocks.calendarStatus.mockResolvedValue(status);
    const start = connectCalendarInPlace({ owner, accessLevel: "manage" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    const { attemptId } = attemptIn(popup, GOOGLE_ATTEMPT_KEY);
    post(calendarSettlement(attemptId), popup);
    await expect(start.result).resolves.toBe(expected);
  });

  it.each(["account-b", "account-c"])("reconnects only %s and rejects a successful primary grant", async accountId => {
    mocks.calendarStatus.mockResolvedValue({ connected: true, status: "connected", access_level: "manage", accounts: [
      { account_id: "default", connected: true, status: "connected", access_level: "manage" },
      { account_id: accountId, connected: false, status: "needs_reauth", access_level: "manage" },
    ] });
    const start = connectCalendarInPlace({ owner, accountId, accessLevel: "manage" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    expect(mocks.calendarStartConnect).toHaveBeenCalledWith(expect.objectContaining({ accountId, additional: true }));
    const { attemptId } = attemptIn(popup, GOOGLE_ATTEMPT_KEY);
    post(calendarSettlement(attemptId), popup);
    await expect(start.result).resolves.toBe("not_connected");
  });

  it("verifies the same additional account after native consent", async () => {
    mocks.native = true;
    mocks.calendarStartNative.mockResolvedValue({ server_client_id: "native-client", access_level: "manage", state: "selected-state" });
    mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "synthetic-auth-code" });
    mocks.calendarCompleteNative.mockResolvedValue({ connected: false, accounts: [
      { account_id: "account-b", connected: true, status: "connected", access_level: "manage" },
    ] });
    const start = connectCalendarInPlace({ owner, accountId: "account-b", accessLevel: "manage" });
    await expect(start.result).resolves.toBe("connected");
    expect(mocks.calendarStartNative).toHaveBeenCalledWith(expect.objectContaining({ accountId: "account-b", additional: true }));
    expect(mocks.connectCalendar).toHaveBeenCalledWith(expect.objectContaining({ forceSelectAccount: true }));
  });

  it("adds a new secondary Google account natively with combined Calendar + Mail access and fresh account chooser", async () => {
    mocks.native = true;
    mocks.calendarStartNative.mockResolvedValue({
      server_client_id: "native-client",
      access_level: "manage",
      state: "additional-state",
      include_calendar_list: true,
      include_meeting_files: true,
      include_mail_access: true,
    });
    mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "synthetic-auth-code" });
    mocks.calendarCompleteNative.mockResolvedValue({
      connected: true,
      completed_account_id: "acct_secondary",
      accounts: [
        { account_id: "default", connected: true, status: "connected", access_level: "manage", calendar_list_access: true },
        { account_id: "acct_secondary", connected: true, status: "connected", access_level: "manage", calendar_list_access: true },
      ],
    });
    const start = connectCalendarInPlace({
      owner,
      accessLevel: "manage",
      additional: true,
      forceSelectAccount: true,
      includeCalendarList: true,
      includeMeetingFiles: true,
      includeMailAccess: true,
    });
    await expect(start.result).resolves.toBe("connected");
    expect(mocks.calendarStartNative).toHaveBeenCalledWith(
      expect.objectContaining({
        additional: true,
        includeCalendarList: true,
        includeMeetingFiles: true,
        includeMailAccess: true,
      }),
    );
    expect(mocks.connectCalendar).toHaveBeenCalledWith({
      serverClientId: "native-client",
      accessLevel: "manage",
      includeCalendarList: true,
      includeMeetingFiles: true,
      includeMailAccess: true,
      forceSelectAccount: true,
    });
  });

  it.each([
    ["only the Mail scope the owner lacks", ["send"], { mailScopes: ["send"] }],
    ["only read when send is already held", ["read"], { mailScopes: ["read"] }],
    ["the whole pair in a stable order", ["send", "read"], { mailScopes: ["read", "send"] }],
    ["nothing the plugin does not know", ["modify", "compose", 7], {}],
    ["the plain pair when an older backend names no scopes", undefined, {}],
  ])("asks natively for %s", async (_label, scopes, expected) => {
    mocks.native = true;
    mocks.calendarStatus.mockReset().mockResolvedValue({ connected: false, status: "disconnected", accounts: [] });
    mocks.calendarStartNative.mockResolvedValue({
      server_client_id: "native-client", access_level: "manage", state: "narrow-state",
      include_mail_access: true, ...(scopes === undefined ? {} : { mail_scopes: scopes }),
    });
    mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "synthetic-auth-code" });
    mocks.calendarCompleteNative.mockResolvedValue({ connected: true, status: "connected", access_level: "manage" });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage", includeMailAccess: true });
    await expect(start.result).resolves.toBe("connected");
    const options = mocks.connectCalendar.mock.calls[0][0];
    expect(options.includeMailAccess).toBe(true);
    expect(options.mailScopes).toEqual((expected as { mailScopes?: string[] }).mailScopes);
  });

  it("sends no Mail scope names when the backend asks for no Mail", async () => {
    mocks.native = true;
    mocks.calendarStatus.mockReset().mockResolvedValue({ connected: false, status: "disconnected", accounts: [] });
    mocks.calendarStartNative.mockResolvedValue({ server_client_id: "native-client", access_level: "manage", state: "no-mail", mail_scopes: ["read", "send"] });
    mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "synthetic-auth-code" });
    mocks.calendarCompleteNative.mockResolvedValue({ connected: true, status: "connected", access_level: "manage" });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage", includeMailAccess: true });
    await expect(start.result).resolves.toBe("connected");
    const options = mocks.connectCalendar.mock.calls[0][0];
    expect(options).not.toHaveProperty("includeMailAccess");
    expect(options).not.toHaveProperty("mailScopes");
  });

  it("does not report connected after denied Calendar consent", async () => {
    mocks.calendarStatus.mockResolvedValue({ connected: true, status: "connected", access_level: "manage" });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    const { attemptId } = attemptIn(popup, GOOGLE_ATTEMPT_KEY);
    post(calendarSettlement(attemptId, "cancelled"), popup);
    await expect(start.result).resolves.not.toBe("connected");
  });

  it.each([
    ["added", "manage", "connected"],
    ["added", "read", "not_connected"],
    ["absent", "manage", "failed"],
    ["duplicate", "manage", "failed"],
    ["default", "manage", "failed"],
  ] as const)("checks the popup's exact secondary %s with %s access", async (id, level, expected) => {
    const row = { connected: true, status: "connected", access_level: "manage", calendar_list_access: true };
    mocks.calendarStatus.mockResolvedValue({ accounts: [
      { ...row, account_id: "default" },
      { ...row, account_id: "added", access_level: level },
      { ...row, account_id: "duplicate" },
      { ...row, account_id: "duplicate" },
    ] });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage", additional: true, includeCalendarList: true });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    const { attemptId } = attemptIn(popup, GOOGLE_ATTEMPT_KEY);
    const calendarAccountHash = createHash("sha256").update(JSON.stringify([attemptId, owner.uid, id])).digest("hex");
    post({ ...calendarSettlement(attemptId), calendarAccountHash }, popup);
    await expect(start.result).resolves.toBe(expected);
  });

  it.each(["empty", "failed"])("rechecks a hosted %s inventory without restarting consent", async mode => {
    if (mode === "empty") mocks.calendarStatus.mockResolvedValueOnce({ accounts: [] });
    else mocks.calendarStatus.mockRejectedValueOnce(new Error("offline"));
    mocks.calendarStatus.mockResolvedValue({ accounts: [
      { account_id: "default", connected: true, status: "connected", access_level: "manage" },
    ] });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage" });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    post(calendarSettlement(attemptIn(popup, GOOGLE_ATTEMPT_KEY).attemptId), popup);
    await expect(start.result).resolves.toBe("connected");
    expect(mocks.calendarStatus).toHaveBeenCalledTimes(2);
    expect(mocks.calendarStartConnect).toHaveBeenCalledTimes(1);
  });

  it('does not infer an added account from a successful popup and existing permissions', async () => {
    mocks.calendarStatus.mockResolvedValue({ accounts: [
      { account_id: 'default', status: 'connected', connected: true, access_level: 'manage' },
      { account_id: 'existing', status: 'connected', connected: true, access_level: 'manage' },
    ] });
    const start = connectCalendarInPlace({ owner, accessLevel: 'manage', additional: true });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    post(calendarSettlement(attemptIn(popup, GOOGLE_ATTEMPT_KEY).attemptId), popup);
    await expect(start.result).resolves.toBe('failed');
    expect(inPlaceConnectCopy('calendar', 'failed')).toContain('Refresh Calendar');
  });

  const primary = {
    accountId: 'a'.repeat(32), isDefault: true, status: 'connected',
    capabilities: { read: true, manage: true, calendarList: true },
  };
  const secondary = { ...primary, accountId: 'b'.repeat(32), isDefault: false, credentialId: 'synthetic' };

  it.each(["missing", "reauth", "read", "manage", "list", "persistent"])(
    "rechecks only the delivered secondary Calendar grant (%s)", async mode => {
      placement.mockResolvedValue(true);
      mocks.native = true;
      mocks.privateConnect.mockReset().mockResolvedValue({ ok: true, accountId: secondary.accountId });
      const stale = mode === "missing" ? [primary] : [primary, {
        ...secondary, status: mode === "reauth" ? "needs_reauth" : "connected",
        capabilities: { read: mode !== "read", manage: mode !== "manage" && mode !== "persistent", calendarList: mode !== "list" },
      }];
      mocks.accounts.mockReset().mockResolvedValueOnce(stale)
        .mockResolvedValue(mode === "persistent" ? stale : [primary, secondary]);
      const start = connectCalendarInPlace({ owner, accessLevel: "manage", includeCalendarList: true, additional: true });
      await expect(start.result).resolves.toBe(mode === "persistent" ? "not_connected" : "connected");
      expect(mocks.accounts).toHaveBeenCalledTimes(2);
      expect(mocks.calendarStatus).not.toHaveBeenCalled();
      expect(mocks.privateConnect).toHaveBeenCalledOnce();
    },
  );

  it.each(["recovered", "persistent", "swapped"])(
    "pins the private primary through inventory and status rechecks (%s)", async mode => {
      placement.mockResolvedValue(true);
      mocks.native = true;
      mocks.privateConnect.mockReset().mockResolvedValue({ ok: true, accountId: primary.accountId });
      mocks.accounts.mockReset().mockResolvedValueOnce([{ ...primary, status: "needs_reauth" }, secondary])
        .mockResolvedValue(mode === "swapped" ? [{ ...secondary, isDefault: true }] : [primary, secondary]);
      const grant = { connected: true, status: "connected", access_level: "manage", calendar_list_access: true };
      const stale = { accounts: [{ ...grant, account_id: "default", access_level: "read" }, { ...grant, account_id: secondary.accountId }] };
      mocks.calendarStatus.mockResolvedValueOnce(stale)
        .mockResolvedValue(mode === "persistent" ? stale : { accounts: [{ ...grant, account_id: "default" }] });
      const start = connectCalendarInPlace({ owner, accessLevel: "manage", includeCalendarList: true });
      await expect(start.result).resolves.toBe(mode === "swapped" ? "failed" : mode === "persistent" ? "not_connected" : "connected");
      expect(mocks.accounts).toHaveBeenCalledTimes(2);
      expect(mocks.calendarStatus).toHaveBeenCalledTimes(mode === "swapped" ? 0 : 2);
      expect(mocks.privateConnect).toHaveBeenCalledOnce();
    },
  );

  it.each(["primary", "secondary", "role-change", "wrong-email", "wrong-id"])(
    "keeps the explicit private reconnect bound to its original login (%s)", async mode => {
      placement.mockResolvedValue(true);
      mocks.native = true;
      const first = { ...primary, email: "first@example.test", credentialId: "first" };
      const target = mode === "secondary" || mode === "role-change" ? secondary : first;
      const stale = { ...target, status: "needs_reauth" };
      mocks.privateConnect.mockReset().mockResolvedValue({
        ok: true, accountId: mode === "wrong-id" ? secondary.accountId : target.accountId,
      });
      mocks.accounts.mockReset().mockResolvedValueOnce([stale]).mockResolvedValueOnce([stale])
        .mockResolvedValue(mode === "role-change" ? [{ ...secondary, isDefault: true }] : [first, secondary]);
      mocks.calendarStatus.mockResolvedValue({ accounts: [{
        account_id: "default", status: "connected", connected: true, access_level: "manage",
        google_email: mode === "wrong-email" ? "other@example.test" : first.email,
      }] });
      const start = connectCalendarInPlace({ owner, accountId: target.accountId, accessLevel: "manage" });
      const expected = mode === "wrong-id" || mode === "role-change" ? "failed"
        : mode === "wrong-email" ? "not_connected" : "connected";
      await expect(start.result).resolves.toBe(expected);
      expect(mocks.privateConnect).toHaveBeenCalledOnce();
      expect(mocks.accounts).toHaveBeenCalledTimes(mode === "wrong-id" ? 1 : 3);
      expect(mocks.calendarStatus).toHaveBeenCalledTimes(mode === "primary" ? 1 : mode === "wrong-email" ? 2 : 0);
    },
  );

  it.each(["missing", "blank", "recovered", "changed-inventory"])(
    "retains known primary email across incomplete private reads (%s)", async mode => {
      placement.mockResolvedValue(true);
      mocks.native = true;
      const first = { ...primary, email: "first@example.test", credentialId: "first" };
      mocks.privateConnect.mockReset().mockResolvedValue({ ok: true, accountId: first.accountId });
      mocks.accounts.mockReset().mockResolvedValueOnce([first]).mockResolvedValue([
        { ...first, email: mode === "changed-inventory" ? "other@example.test" : null },
      ]);
      const status = { connected: true, status: "connected", access_level: "manage" };
      mocks.calendarStatus.mockResolvedValueOnce(status).mockResolvedValue({
        ...status, google_email: mode === "recovered" ? "FIRST@example.test" : mode === "blank" ? " " : undefined,
      });
      const start = connectCalendarInPlace({ owner, accountId: first.accountId, accessLevel: "manage" });
      await expect(start.result).resolves.toBe(mode === "recovered" ? "connected" : mode === "changed-inventory" ? "failed" : "not_connected");
      expect(mocks.calendarStatus).toHaveBeenCalledTimes(mode === "changed-inventory" ? 0 : 2);
      expect(mocks.privateConnect).toHaveBeenCalledOnce();
    },
  );

  it.each([1, 2])("honors cancellation when authenticated read %i rejects", async read => {
    placement.mockResolvedValue(true);
    mocks.native = true;
    const cancel = new AbortController();
    mocks.privateConnect.mockReset().mockResolvedValue({ ok: true, accountId: secondary.accountId });
    mocks.accounts.mockReset();
    if (read === 2) mocks.accounts.mockResolvedValueOnce([primary]);
    mocks.accounts.mockImplementationOnce(async () => {
      cancel.abort();
      throw new Error("offline");
    });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage", additional: true, cancelSignal: cancel.signal });
    await expect(start.result).resolves.toBe("not_connected");
    expect(mocks.accounts).toHaveBeenCalledTimes(read);
    expect(mocks.privateConnect).toHaveBeenCalledOnce();
  });

  it("never selects a replacement primary when delivery omitted its ID", async () => {
    placement.mockResolvedValue(true);
    mocks.native = true;
    mocks.privateConnect.mockReset().mockResolvedValue({ ok: true });
    mocks.accounts.mockReset().mockResolvedValueOnce([{ ...primary, status: "needs_reauth" }])
      .mockResolvedValue([{ ...secondary, isDefault: true }]);
    mocks.calendarStatus.mockResolvedValue({ connected: true, status: "connected", access_level: "manage" });
    await expect(connectCalendarInPlace({ owner, accessLevel: "manage" }).result).resolves.toBe("failed");
    expect(mocks.calendarStatus).not.toHaveBeenCalled();
    expect(mocks.privateConnect).toHaveBeenCalledOnce();
  });

  it("rechecks a hosted addition against the attempt hash when only the primary is visible", async () => {
    const row = { connected: true, status: "connected", access_level: "manage", calendar_list_access: true };
    const first = { ...row, account_id: "default" };
    mocks.calendarStatus.mockResolvedValueOnce({ accounts: [first] })
      .mockResolvedValue({ accounts: [first, { ...row, account_id: "added" }] });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage", additional: true, includeCalendarList: true });
    await vi.waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    const { attemptId } = attemptIn(popup, GOOGLE_ATTEMPT_KEY);
    const calendarAccountHash = createHash("sha256").update(JSON.stringify([attemptId, owner.uid, "added"])).digest("hex");
    post({ ...calendarSettlement(attemptId), calendarAccountHash }, popup);
    await expect(start.result).resolves.toBe("connected");
    expect(mocks.calendarStatus).toHaveBeenCalledTimes(2);
    expect(mocks.calendarStartConnect).toHaveBeenCalledOnce();
  });

  it.each(["empty", "failed", "cancelled", "persistent"])(
    "bounds the post-delivery inventory retry for %s reads", async mode => {
      placement.mockResolvedValue(true);
      mocks.native = true;
      const cancel = new AbortController();
      mocks.privateConnect.mockReset().mockResolvedValue({ ok: true, accountId: secondary.accountId });
      mocks.accounts.mockReset().mockImplementationOnce(async () => {
        if (mode === "cancelled") cancel.abort();
        if (mode === "failed") throw new Error("offline");
        return [];
      }).mockResolvedValue(mode === "persistent" ? [] : [primary, secondary]);
      const start = connectCalendarInPlace({ owner, accessLevel: "manage", additional: true, cancelSignal: cancel.signal });
      await expect(start.result).resolves.toBe(
        mode === "cancelled" ? "not_connected" : mode === "persistent" ? "failed" : "connected"
      );
      expect(mocks.accounts).toHaveBeenCalledTimes(mode === "cancelled" ? 1 : 2);
      expect(mocks.privateConnect).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    [true, true, true, 'connected'],
    [false, true, true, 'not_connected'],
    [true, false, true, 'not_connected'],
    [true, true, false, 'not_connected'],
  ] as const)('checks the private reconnect target for read=%s manage=%s list=%s', async (read, manage, calendarList, expected) => {
    placement.mockResolvedValue(true);
    mocks.native = true;
    mocks.privateConnect.mockResolvedValue({ ok: true, status: 'connected', accountId: secondary.accountId });
    mocks.accounts.mockResolvedValue([primary, { ...secondary, capabilities: { read, manage, calendarList } }]);
    const start = connectCalendarInPlace({ owner, accountId: secondary.accountId, accessLevel: 'manage', includeCalendarList: true });
    await expect(start.result).resolves.toBe(expected);
    expect(mocks.privateConnect).toHaveBeenCalledWith('calendar', expect.objectContaining({
      mailAccount: { mode: 'reconnect', accountId: secondary.accountId, credentialId: secondary.credentialId },
    }));
  });

  it.each([undefined, primary.accountId, 'c'.repeat(32)])('rejects an unverified added account %s', async accountId => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: true, status: 'connected', accountId });
    mocks.accounts.mockResolvedValue([primary, secondary]);
    mocks.calendarStatus.mockResolvedValue({ accounts: [{ account_id: 'default', status: 'connected', connected: true, access_level: 'manage' }] });
    await expect(connectCalendarInPlace({ owner, additional: true, accessLevel: 'manage' }).result).resolves.not.toBe('connected');
  });

  it('fails a private Calendar recheck without a server verdict', async () => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: true, status: 'connected' });
    mocks.accounts.mockResolvedValue([primary]);
    mocks.calendarStatus.mockRejectedValue(new Error('offline'));
    await expect(connectCalendarInPlace({ owner, accessLevel: 'manage' }).result).resolves.toBe('failed');
  });

  it("discards a failed inventory after the owner changes", async () => {
    placement.mockResolvedValue(true);
    mocks.native = true;
    mocks.privateConnect.mockReset().mockResolvedValue({ ok: true, accountId: secondary.accountId });
    mocks.accounts.mockReset().mockImplementationOnce(async () => {
      publishValidatedAuthSessionPrincipal({ firebaseUid: owner.uid, ownerId: "replacement", accountGeneration: 1 });
      throw new Error("offline");
    });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage", additional: true });
    await expect(start.result).resolves.toBe("stale");
    expect(mocks.accounts).toHaveBeenCalledTimes(1);
    expect(mocks.privateConnect).toHaveBeenCalledTimes(1);
  });

  it("completes 1-account and multi-account hosted-web private Calendar sign-in in Agent Chat and returns connected", async () => {
    placement.mockResolvedValue(true);
    mocks.privateConnect.mockResolvedValue({ ok: true, status: "connected" });
    mocks.calendarStatus.mockResolvedValue({
      connected: true,
      status: "connected",
      access_level: "manage",
      calendar_list_access: true,
      accounts: [
        { account_id: "default", connected: true, status: "connected", access_level: "manage", calendar_list_access: true },
        { account_id: "acct_2", connected: true, status: "connected", access_level: "manage", calendar_list_access: true },
      ],
    });
    mocks.accounts.mockResolvedValue([primary, secondary]);
    const single = connectCalendarInPlace({
      owner,
      accessLevel: "manage",
      includeCalendarList: true,
      vaultOwnerCapability: "synthetic-capability",
    });
    await expect(single.result).resolves.toBe("connected");
    expect(mocks.privateConnect).toHaveBeenCalledWith(
      "calendar",
      expect.objectContaining({
        includeCalendarList: true,
        vaultOwnerCapability: "synthetic-capability",
      }),
    );

    mocks.privateConnect.mockResolvedValueOnce({ ok: true, status: 'connected', accountId: secondary.accountId });
    const additional = connectCalendarInPlace({
      owner,
      accessLevel: "manage",
      additional: true,
      includeCalendarList: true,
      vaultOwnerCapability: "synthetic-capability",
    });
    await expect(additional.result).resolves.toBe("connected");
    expect(mocks.privateConnect).toHaveBeenLastCalledWith(
      "calendar",
      expect.objectContaining({
        mailAccount: { mode: "add" },
        includeCalendarList: true,
        vaultOwnerCapability: "synthetic-capability",
      }),
    );
  });

  it("connects natively through the platform sheet", async () => {
    mocks.native = true;
    mocks.calendarStartNative.mockResolvedValue({ server_client_id: "native-client", access_level: "manage", state: "signed-state" });
    mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "synthetic-auth-code" });
    mocks.calendarCompleteNative.mockResolvedValue({ connected: true, status: "connected", access_level: "manage" });
    const start = connectCalendarInPlace({ owner, accessLevel: "manage" });
    expect(start.surface).toBe("native");
    await expect(start.result).resolves.toBe("connected");
    expect(window.open).not.toHaveBeenCalled();
    expect(mocks.calendarCompleteNative).toHaveBeenCalledWith(
      expect.objectContaining({ accessLevel: "manage", state: "signed-state" }),
    );
  });
});

// Invitations enumerate accessible calendars and request that scope only on recovery.
it("preserves Calendar List permission through native in-chat recovery", async () => {
  mocks.native = true;
  mocks.calendarStartNative.mockResolvedValue({ server_client_id: "native-client", access_level: "read", state: "signed-state", include_calendar_list: true });
  mocks.connectCalendar.mockResolvedValue({ serverAuthCode: "synthetic-auth-code" });
  mocks.calendarCompleteNative.mockResolvedValue({ connected: true, status: "connected", access_level: "read", calendar_list_access: false });
  const start = connectCalendarInPlace({ owner, accessLevel: "read", includeCalendarList: true });
  await expect(start.result).resolves.toBe("not_connected");
  expect(mocks.calendarStartNative).toHaveBeenCalledWith(expect.objectContaining({ includeCalendarList: true }));
  expect(mocks.connectCalendar).toHaveBeenCalledWith(expect.objectContaining({ includeCalendarList: true }));
});

beforeEach(() => publishValidatedAuthSessionPrincipal({ firebaseUid: owner.uid, ownerId: owner.uid, accountGeneration: 0 }));
