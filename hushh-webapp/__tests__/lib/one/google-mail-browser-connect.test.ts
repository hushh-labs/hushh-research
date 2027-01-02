// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://uat.one.hussh.ai/one/gmail"}
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { connectGoogleConnector, connectRefusalMessage } from "@/lib/one/google-native-connect";

const { request, prepare, toastError } = vi.hoisted(() => ({ request: vi.fn(), prepare: vi.fn(), toastError: vi.fn() }));
vi.mock("@hushh/morphy/ui/toast-utils", () => ({ morphyToast: { error: toastError } }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: request, apiFetch: prepare } }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getCurrentUser: () => ({ uid: "owner" }) } }));

const id = "1234567890-abcdefghijk.apps.googleusercontent.com";
const opts = { platform: "web", vaultOwnerCapability: "fixture" };
const requestCode = vi.fn();
let includeGrantedScopes: boolean | undefined;
let callback: (response: { code?: string; error?: string }) => void;
let refused: (error?: { type?: string }) => void;

beforeEach(() => {
  vi.resetAllMocks();
  includeGrantedScopes = undefined;
  advanceVaultSessionEpoch();
  publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 0 });
  vi.stubGlobal("google", { accounts: { oauth2: { initCodeClient: (options: { include_granted_scopes: boolean; callback: typeof callback; error_callback: typeof refused }) => {
    includeGrantedScopes = options.include_granted_scopes;
    callback = options.callback;
    refused = options.error_callback;
    return { requestCode };
  } } } });
  request.mockImplementation(async (route, init) => Response.json(init.method === "GET"
    ? { connectorId: route.split("/").at(-1), browserClientId: id, status: "absent" }
    : { connectorId: route.split("/").at(-1), status: "connected" }));
  prepare.mockImplementation(async () => Response.json({ status: "ready", transition: { id: "gct_" + "a".repeat(32), nonce: "b".repeat(43) } }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// Google opens straight from the click that started the connection: no confirmation dialog first.
async function popup() {
  await vi.waitFor(() => expect(requestCode).toHaveBeenCalledOnce());
  expect(includeGrantedScopes).toBe(true);
  expect(document.querySelector("dialog")).toBeNull();
}

it("opens Google straight from the click and sends the code and mailbox intent only to the owner connector", async () => {
  const pending = connectGoogleConnector("gmail", { ...opts, mailAccount: { mode: "add" } });
  await popup();
  callback({ code: "example-code" });
  expect(await pending).toMatchObject({ ok: true });
  const [route, init] = request.mock.calls[1];
  expect(route).toBe("connectors/gmail");
  expect(JSON.parse(init.body)).toMatchObject({ clientProfile: "hussh_web", clientId: id, code: "example-code",
    redirectUri: "https://uat.one.hussh.ai", codeVerifier: null, mailAccount: { mode: "add" } });
  expect(JSON.stringify(prepare.mock.calls)).not.toContain("example-code");
});

it.each(["cancel", "lock"])("discards the result on %s", async (action) => {
  const pending = connectGoogleConnector("gmail", opts);
  await popup();
  if (action === "lock") advanceVaultSessionEpoch();
  callback(action === "cancel" ? { error: "access_denied" } : { code: "late" });
  expect((await pending).ok).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
});

it("reuses existing access before showing a consent prompt", async () => {
  request.mockResolvedValue(Response.json({ connectorId: "gmail", browserClientId: id,
    status: "connected", capabilities: { read: true, manage: true } }));
  expect(await connectGoogleConnector("gmail", opts)).toMatchObject({ ok: true });
  expect(prepare).not.toHaveBeenCalled();
  expect(requestCode).not.toHaveBeenCalled();
});

it("resumes a blocked Mail popup directly from the next click without another dialog", async () => {
  const pending = connectGoogleConnector("gmail", opts);
  await popup();
  refused({ type: "popup_failed_to_open" });
  expect(await pending).toEqual({ ok: false, code: "GOOGLE_POPUP_BLOCKED" });
  expect(document.querySelector("dialog")).toBeNull();
  const retry = connectGoogleConnector("gmail", opts);
  expect(requestCode).toHaveBeenCalledTimes(2);
  expect(prepare).toHaveBeenCalledTimes(1);
  callback({ code: "example-code" });
  expect(await retry).toMatchObject({ ok: true });
});

it("reopens a blocked Calendar popup from the original Connect action without a dialog", async () => {
  const options = { ...opts, includeCalendarList: true };
  const pending = connectGoogleConnector("calendar", options);
  await popup();
  refused({ type: "popup_failed_to_open" });
  expect(await pending).toEqual({ ok: false, code: "GOOGLE_POPUP_BLOCKED" });
  expect(document.querySelector("dialog")).toBeNull();

  const retry = connectGoogleConnector("calendar", options);
  expect(requestCode).toHaveBeenCalledTimes(2);
  expect(prepare).toHaveBeenCalledTimes(1);
  callback({ code: "example-calendar-code" });
  expect(await retry).toMatchObject({ ok: true });
  const [route, init] = request.mock.calls[1];
  expect(route).toBe("connectors/calendar");
  expect(JSON.parse(init.body).scopes).toEqual([
    "openid", "email", "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/calendar.freebusy",
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  ]);
});

it("does not resume a blocked Calendar attempt for a different permission request", async () => {
  const first = connectGoogleConnector("calendar", { ...opts, includeCalendarList: true });
  await popup();
  refused({ type: "popup_failed_to_open" });
  expect(await first).toEqual({ ok: false, code: "GOOGLE_POPUP_BLOCKED" });

  const next = connectGoogleConnector("calendar", opts);
  expect(requestCode).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(requestCode).toHaveBeenCalledTimes(2));
  expect(prepare).toHaveBeenCalledTimes(2);
  callback({ code: "example-calendar-code" });
  expect(await next).toMatchObject({ ok: true });
  expect(JSON.parse(request.mock.calls[2][1].body).scopes)
    .not.toContain("https://www.googleapis.com/auth/calendar.calendarlist.readonly");
});

it.each([true, false])("uses the new Calendar click guard for a prepared retry (current=%s)", async keepCurrent => {
  let requestId = 1;
  const first = connectGoogleConnector("calendar", { ...opts, isCurrent: () => requestId === 1 });
  await popup();
  refused({ type: "popup_failed_to_open" });
  expect(await first).toEqual({ ok: false, code: "GOOGLE_POPUP_BLOCKED" });

  requestId = 2;
  const retry = connectGoogleConnector("calendar", { ...opts, isCurrent: () => requestId === 2 });
  expect(requestCode).toHaveBeenCalledTimes(2);
  expect(prepare).toHaveBeenCalledOnce();
  if (!keepCurrent) requestId = 3;
  callback({ code: "retried-calendar-code" });
  expect(await retry).toMatchObject({ ok: keepCurrent });
  expect(request).toHaveBeenCalledTimes(keepCurrent ? 2 : 1);
  expect(document.querySelector("dialog")).toBeNull();
});

it("keeps client initialization failure separate from popup blocking", async () => {
  request.mockResolvedValueOnce(Response.json({ connectorId: "calendar", browserClientId: id, status: "absent" }));
  vi.stubGlobal("google", { accounts: { oauth2: { initCodeClient() { throw new Error("init"); } } } });
  await expect(connectGoogleConnector("calendar", opts)).resolves.toEqual({ ok: false, code: "SIGN_IN_INCOMPLETE" });
  expect(document.querySelector("dialog")).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

async function blockCalendarPopup() {
  const first = connectGoogleConnector("calendar", opts);
  await popup();
  const firstCallback = callback;
  refused({ type: "popup_failed_to_open" });
  expect(await first).toEqual({ ok: false, code: "GOOGLE_POPUP_BLOCKED" });
  expect(document.querySelector("dialog")).toBeNull();
  return firstCallback;
}

it.each([
  ["popup_failed_to_open", "GOOGLE_POPUP_BLOCKED"],
  ["popup_closed", "SIGN_IN_CANCELLED"],
  ["unknown", "SIGN_IN_INCOMPLETE"],
  ["access_denied", "SIGN_IN_CANCELLED"],
  ["server_error", "SIGN_IN_INCOMPLETE"],
  ["exception", "SIGN_IN_INCOMPLETE"],
] as const)("reports Calendar %s after the initial popup was blocked", async (failure, code) => {
  await blockCalendarPopup();
  if (failure === "exception") requestCode.mockImplementationOnce(() => { throw new Error("init"); });
  const pending = connectGoogleConnector("calendar", opts);
  expect(requestCode).toHaveBeenCalledTimes(2);
  if (failure === "access_denied" || failure === "server_error") callback({ error: failure });
  else if (failure !== "exception") refused({ type: failure });
  expect(await pending).toEqual({ ok: false, code });
  expect(document.querySelector("dialog")).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it("explains how to recover a blocked popup without directing Calendar users to Mail", () => {
  const message = connectRefusalMessage("GOOGLE_POPUP_BLOCKED", "Google Calendar");
  expect(message).toMatch(/allow pop-ups/i);
  expect(message).not.toMatch(/mail/i);
});

it("resumes Drive from the same Connect action and ignores both a stale code and cancellation", async () => {
  const pending = connectGoogleConnector("drive", opts);
  await popup();
  const stale = callback;
  refused({ type: "popup_failed_to_open" });
  expect(await pending).toEqual({ ok: false, code: "GOOGLE_POPUP_BLOCKED" });
  expect(document.querySelector("dialog")).toBeNull();
  const again = connectGoogleConnector("drive", opts);
  expect(requestCode).toHaveBeenCalledTimes(2);
  stale({ code: "stale" });
  refused({ type: "popup_closed" });
  expect(await again).toEqual({ ok: false, code: "SIGN_IN_CANCELLED" });
  expect(request).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledOnce();
});

it.each(["gmail", "calendar", "drive"] as const)("limits a fresh %s retry to the requested permissions only after a scope conflict", async connector => {
  const first = connectGoogleConnector(connector, opts);
  await popup();
  request.mockResolvedValueOnce(Response.json({ code: "GOOGLE_SCOPE_CONFLICT" }, { status: 422 }));
  callback({ code: "first" });
  expect(await first).toEqual({ ok: false, code: "GOOGLE_SCOPE_CONFLICT" });
  expect(requestCode).toHaveBeenCalledOnce();
  const retry = connectGoogleConnector(connector, opts);
  await vi.waitFor(() => expect(requestCode).toHaveBeenCalledTimes(2));
  expect(includeGrantedScopes).toBe(false);
  expect(prepare).toHaveBeenCalledTimes(2);
  callback({ code: "second" });
  expect(await retry).toMatchObject({ ok: true });
  const writes = request.mock.calls.filter(([, init]) => init.method === "PUT").map(([, init]) => JSON.parse(init.body));
  expect(writes.map(body => body.code)).toEqual(["first", "second"]);
  expect(writes[1].scopes).toEqual(writes[0].scopes);
  const later = connectGoogleConnector(connector, opts);
  await vi.waitFor(() => expect(requestCode).toHaveBeenCalledTimes(3));
  expect(includeGrantedScopes).toBe(true);
  callback({ error: "access_denied" });
  expect(await later).toEqual({ ok: false, code: "SIGN_IN_CANCELLED" });
});

it.each(["service", "lock", "list", "intent", "refusal"])("does not carry a scoped retry across a different %s", async change => {
  const first = connectGoogleConnector("calendar", opts);
  await popup();
  const code = change === "refusal" ? "CODE_REFUSED" : "GOOGLE_SCOPE_CONFLICT";
  request.mockResolvedValueOnce(Response.json({ code }, { status: 422 }));
  callback({ code: "first" });
  expect(await first).toEqual({ ok: false, code });
  if (change === "lock") advanceVaultSessionEpoch();
  const later = connectGoogleConnector(change === "service" ? "drive" : "calendar", {
    ...opts,
    includeCalendarList: change === "list",
    ...(change === "intent" ? { mailAccount: { mode: "add" as const } } : {}),
  });
  await vi.waitFor(() => expect(requestCode).toHaveBeenCalledTimes(2));
  expect(includeGrantedScopes).toBe(true);
  callback({ error: "access_denied" });
  expect(await later).toEqual({ ok: false, code: "SIGN_IN_CANCELLED" });
  expect(request).toHaveBeenCalledTimes(3);
});

it("accepts only the retried Calendar authorization", async () => {
  const firstCallback = await blockCalendarPopup();
  const pending = connectGoogleConnector("calendar", opts);
  firstCallback({ code: "stale" });
  callback({ code: "current" });
  expect(await pending).toMatchObject({ ok: true });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]![0]).toBe("connectors/calendar");
  expect(JSON.parse(request.mock.calls[1]![1].body).code).toBe("current");
  expect(document.querySelector("dialog")).toBeNull();
});

it.each(["owner", "lock"])("rejects a late Calendar retry after %s changes", async (change) => {
  await blockCalendarPopup();
  const pending = connectGoogleConnector("calendar", opts);
  if (change === "lock") advanceVaultSessionEpoch();
  else publishValidatedAuthSessionPrincipal({ firebaseUid: "other", ownerId: "other", accountGeneration: 1 });
  callback({ code: "late" });
  expect(await pending).toEqual({ ok: false, code: change === "lock" ? "PRIVATE_AGENT_UNLOCK_REQUIRED" : "POD_OWNER_CHANGED" });
  expect(request).toHaveBeenCalledTimes(1);
});

it("recovers quickly when the Google popup closes silently and focus returns to the app", async () => {
  vi.useFakeTimers();
  try {
    const pending = connectGoogleConnector("gmail", opts);
    await vi.waitFor(() => expect(requestCode).toHaveBeenCalledOnce());
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(5_000);
    // Closing the window is the person's own choice, reported or not.
    expect(await pending).toEqual({ ok: false, code: "SIGN_IN_CANCELLED" });
    expect(toastError).not.toHaveBeenCalled();
    refused({ type: "popup_closed" });
    expect(toastError).not.toHaveBeenCalled();
    // It was still open after all: the sign-in they finished there is lost, so they are told.
    callback({ code: "too-late" });
    expect(toastError).toHaveBeenCalledExactlyOnceWith("Google did not finish signing you in. Try again.");
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("still completes sign-in if the OAuth code arrives during the focus-return grace window", async () => {
  vi.useFakeTimers();
  try {
    const pending = connectGoogleConnector("gmail", opts);
    await vi.waitFor(() => expect(requestCode).toHaveBeenCalledOnce());
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(2_000);
    callback({ code: "arrived-on-return" });
    expect(await pending).toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("says so when Google never answers and the person never came back", async () => {
  vi.useFakeTimers();
  try {
    const pending = connectGoogleConnector("gmail", opts);
    await vi.waitFor(() => expect(requestCode).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await pending).toEqual({ ok: false, code: "SIGN_IN_INCOMPLETE" });
  } finally {
    vi.useRealTimers();
  }
});
