// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://uat.one.hussh.ai/one/gmail"}
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { connectGoogleConnector } from "@/lib/one/google-native-connect";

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
  request.mockImplementation(async (route, init) => Response.json(init.method === "GET"
    ? { connectorId: route.split("/").at(-1), browserClientId: id, status: "absent" }
    : { status: "connected" }));
  prepare.mockImplementation(async () => Response.json({ status: "ready", transition: { id: "gct_" + "a".repeat(32), nonce: "b".repeat(43) } }));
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
