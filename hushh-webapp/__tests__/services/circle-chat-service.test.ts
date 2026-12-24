import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ native: true, json: vi.fn(), seal: vi.fn(), preview: vi.fn() }));
vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return { ...actual, Capacitor: { ...actual.Capacitor, isNativePlatform: () => mocks.native, getPlatform: () => mocks.native ? "ios" : "web" } };
});
vi.mock("@/lib/services/api-client", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/services/api-client")>(), apiJson: mocks.json }));
vi.mock("@/lib/cache/cache-sync-service", () => ({ CacheSyncService: {} }));
vi.mock("@/lib/one-location/key-bootstrap", () => ({ bootstrapCurrentUserLocationRecipientKey: vi.fn() }));
vi.mock("@/lib/circle-chat/crypto", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/circle-chat/crypto")>(), sealChatMessage: mocks.seal,
}));
vi.mock("@/lib/notifications/chat-preview", () => ({ sealNotificationPreview: mocks.preview }));

import { CircleChatService } from "@/lib/services/circle-chat-service";
import type { ChatMessage } from "@/lib/circle-chat/crypto";

beforeEach(() => { vi.resetAllMocks(); mocks.native = true; });

it.each([
  ["image/png", "Photo"], ["image/jpeg", "Photo"], ["image/webp", "Photo"],
  ["video/mp4", "Video"], ["video/webm", "Video"],
  ["application/pdf", "Document"], ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Document"], ["text/plain", "Document"],
])("seals the correct notification label for a captionless %s attachment", async (mime, label) => {
  const device = { userId: "bob", keyId: "device-key", publicKey: "fixture-public-key" };
  mocks.json.mockResolvedValue({ members: [], rosterVersion: "v1", notificationDevices: [device] });
  mocks.seal.mockResolvedValue({ clientMessageId: "prepared" });
  mocks.preview.mockResolvedValue("opaque-preview");
  const file = new File(["fixture"], "attachment", { type: mime });
  const session = { userId: "alice", circleId: "circle", vaultKey: "fixture", vaultOwnerToken: "fixture" };
  const result = await CircleChatService.prepare(session, "  ", file);
  expect(mocks.seal).toHaveBeenCalledWith(expect.objectContaining({ file }));
  expect(mocks.preview).toHaveBeenCalledWith(device, "circle:circle:prepared", { sender: "", text: label });
  expect(result.notificationPreviews).toEqual({ "device-key": "opaque-preview" });
});

it("keeps a caption ahead of the attachment label and does not notify before sealing succeeds", async () => {
  mocks.json.mockResolvedValue({ members: [], rosterVersion: "v1", notificationDevices: [{ keyId: "device-key" }] });
  mocks.seal.mockResolvedValueOnce({ clientMessageId: "prepared" }).mockRejectedValueOnce(new Error("Attachment refused"));
  mocks.preview.mockResolvedValue("opaque-preview");
  const session = { userId: "alice", circleId: "circle", vaultKey: "fixture", vaultOwnerToken: "fixture" };
  const file = new File(["fixture"], "document.pdf", { type: "application/pdf" });
  const caption = "🙂".repeat(170);
  await CircleChatService.prepare(session, ` ${caption} `, file);
  expect(mocks.preview.mock.calls[0]?.[2]).toEqual({ sender: "", text: "🙂".repeat(160) });
  mocks.preview.mockClear();
  await expect(CircleChatService.prepare(session, "", file)).rejects.toThrow("Attachment refused");
  expect(mocks.preview).not.toHaveBeenCalled();
});

it("awaits a non-cancelable native wait through caller abort while still propagating web cancellation", async () => {
  let finish!: (value: unknown) => void;
  mocks.json.mockImplementation((_url, options: RequestInit) => new Promise((resolve, reject) => {
    finish = resolve;
    options.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  const session = { userId: "alice", circleId: "circle", vaultKey: "fixture", vaultOwnerToken: "fixture" };
  const nativeAbort = new AbortController();
  let settled = false;
  const native = CircleChatService.wait(session, 0, nativeAbort.signal).then(() => { settled = true; });
  nativeAbort.abort();
  await Promise.resolve();
  expect(settled).toBe(false);
  finish({ latestSequence: 1, changed: true });
  await native;
  mocks.native = false;
  const webAbort = new AbortController();
  const web = CircleChatService.wait(session, 1, webAbort.signal);
  webAbort.abort();
  await expect(web).rejects.toMatchObject({ name: "AbortError" });
});

it("keeps a native image transport awaited after abort and discards late bytes before decryption", async () => {
  mocks.native = true;
  let finish!: (value: unknown) => void;
  mocks.json.mockImplementation((_url, options: RequestInit) => {
    expect(options.signal).toBeUndefined();
    return new Promise((resolve) => { finish = resolve; });
  });
  const abort = new AbortController();
  const session = { userId: "alice", circleId: "circle", vaultKey: "fixture", vaultOwnerToken: "fixture" };
  let settled = false;
  const image = CircleChatService.image(session, { id: "image" } as ChatMessage, "image/png", abort.signal)
    .finally(() => { settled = true; });
  const rejected = expect(image).rejects.toMatchObject({ name: "AbortError" });
  abort.abort();
  await Promise.resolve();
  expect(settled).toBe(false);
  finish({ ciphertext: "late opaque bytes", iv: "opaque" });
  await rejected;
});


it("bounds inbox reads in 50-circle batches and never sends a vault key", async () => {
  mocks.json.mockResolvedValue({ items: [] });
  const session = { userId: "alice", vaultKey: "fixture-secret-vault-key", vaultOwnerToken: "fixture-token" };
  await CircleChatService.inbox(session, Array.from({ length: 101 }, (_, i) => `circle-${i}`));
  expect(mocks.json).toHaveBeenCalledTimes(3);
  expect(mocks.json.mock.calls.map(([url]) => new URL(url, "http://localhost").searchParams.getAll("circleIds").length)).toEqual([50, 50, 1]);
  expect(mocks.json.mock.calls.every(([url, options]) => !url.includes(session.vaultKey) && options.headers.Authorization === "Bearer fixture-token" && options.cache === "no-store")).toBe(true);
  mocks.json.mockClear();
  await expect(CircleChatService.inbox(session, [])).resolves.toEqual({ items: [] });
  expect(mocks.json).not.toHaveBeenCalled();
});
