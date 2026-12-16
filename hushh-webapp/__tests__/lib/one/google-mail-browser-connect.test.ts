// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://uat.one.hussh.ai/one/gmail"}
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { connectGoogleConnector, connectRefusalMessage } from "@/lib/one/google-native-connect";

const { request, prepare } = vi.hoisted(() => ({ request: vi.fn(), prepare: vi.fn() }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: request, apiFetch: prepare } }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getCurrentUser: () => ({ uid: "owner" }) } }));

const id = "1234567890-abcdefghijk.apps.googleusercontent.com";
const opts = { platform: "web", vaultOwnerCapability: "fixture" };
const requestCode = vi.fn();
let callback: (response: { code?: string; error?: string }) => void;
let refused: (error?: { type?: string }) => void;

beforeEach(() => {
  vi.resetAllMocks();
  publishValidatedAuthSessionPrincipal({ firebaseUid: "owner", ownerId: "owner", accountGeneration: 0 });
  vi.stubGlobal("google", { accounts: { oauth2: { initCodeClient: (options: { callback: typeof callback; error_callback: typeof refused }) => {
    callback = options.callback;
    refused = options.error_callback;
    return { requestCode };
  } } } });
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  request.mockImplementation(async (_route, init) => Response.json(init.method === "GET"
    ? { connectorId: "gmail", browserClientId: id, status: "absent" }
    : { status: "connected" }));
  prepare.mockResolvedValue(Response.json({ status: "ready", transition: { id: "gct_" + "a".repeat(32), nonce: "b".repeat(43) } }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// Google opens straight from the click that started the connection: no confirmation dialog first.
async function popup() {
  await vi.waitFor(() => expect(requestCode).toHaveBeenCalledOnce());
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

it("keeps client initialization failure separate from popup blocking", async () => {
  request.mockResolvedValueOnce(Response.json({ connectorId: "calendar", browserClientId: id, status: "absent" }));
  vi.stubGlobal("google", { accounts: { oauth2: { initCodeClient() { throw new Error("init"); } } } });
  await expect(connectGoogleConnector("calendar", opts)).resolves.toEqual({ ok: false, code: "SIGN_IN_INCOMPLETE" });
  expect(document.querySelector("dialog")).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

async function blockedCalendar() {
  request.mockResolvedValueOnce(Response.json({ connectorId: "calendar", browserClientId: id, status: "absent" }));
  const pending = connectGoogleConnector("calendar", opts);
  await popup();
  const firstCallback = callback;
  refused({ type: "popup_failed_to_open" });
  const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-label="Connect Google Calendar"]')!;
  expect(dialog.open).toBe(true);
  const [allow, cancel] = dialog.querySelectorAll("button");
  return { pending, firstCallback, allow: allow!, cancel: cancel! };
}

it.each([
  ["popup_failed_to_open", "GOOGLE_POPUP_BLOCKED"],
  ["popup_closed", "SIGN_IN_CANCELLED"],
  ["unknown", "SIGN_IN_INCOMPLETE"],
  ["access_denied", "SIGN_IN_CANCELLED"],
  ["server_error", "SIGN_IN_INCOMPLETE"],
  ["exception", "SIGN_IN_INCOMPLETE"],
  ["cancel", "SIGN_IN_CANCELLED"],
] as const)("reports Calendar %s after the initial popup was blocked", async (failure, code) => {
  const { pending, allow, cancel } = await blockedCalendar();
  if (failure === "exception") requestCode.mockImplementationOnce(() => { throw new Error("init"); });
  if (failure === "cancel") cancel.click();
  else {
    allow.click();
    if (failure === "access_denied" || failure === "server_error") callback({ error: failure });
    else if (failure !== "exception") refused({ type: failure });
  }
  expect(await pending).toEqual({ ok: false, code });
  expect(document.querySelector("dialog")).toBeNull();
  expect(requestCode).toHaveBeenCalledTimes(failure === "cancel" ? 1 : 2);
  expect(request).toHaveBeenCalledTimes(1);
});

it("explains how to recover a blocked popup without directing Calendar users to Mail", () => {
  const message = connectRefusalMessage("GOOGLE_POPUP_BLOCKED", "Google Calendar");
  expect(message).toMatch(/allow pop-ups/i);
  expect(message).not.toMatch(/mail/i);
});

it("accepts only the retried Calendar authorization", async () => {
  const { pending, firstCallback, allow } = await blockedCalendar();
  allow.click();
  firstCallback({ code: "stale" });
  callback({ code: "current" });
  expect(await pending).toMatchObject({ ok: true });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]![0]).toBe("connectors/calendar");
  expect(JSON.parse(request.mock.calls[1]![1].body).code).toBe("current");
  expect(document.querySelector("dialog")).toBeNull();
});

it.each(["owner", "lock"])("rejects a late Calendar retry after %s changes", async (change) => {
  const { pending, allow } = await blockedCalendar();
  allow.click();
  if (change === "lock") advanceVaultSessionEpoch();
  else publishValidatedAuthSessionPrincipal({ firebaseUid: "other", ownerId: "other", accountGeneration: 1 });
  callback({ code: "late" });
  expect(await pending).toEqual({ ok: false, code: change === "lock" ? "PRIVATE_AGENT_UNLOCK_REQUIRED" : "POD_OWNER_CHANGED" });
  expect(request).toHaveBeenCalledTimes(1);
});
