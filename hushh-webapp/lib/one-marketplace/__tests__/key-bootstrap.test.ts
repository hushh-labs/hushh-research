import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  bootstrapCurrentUserMarketplaceRecipientKey,
  canReceiveWithMarketplaceKey,
} from "@/lib/one-marketplace/key-bootstrap";

const ports = vi.hoisted(() => ({
  key: vi.fn(), register: vi.fn(), adopt: vi.fn(), has: vi.fn(), seal: vi.fn(), backup: vi.fn(), desktop: vi.fn(),
}));
vi.mock("@/lib/one-marketplace/encryption", () => ({
  ensureMarketplaceRecipientKey: ports.key, adoptMarketplaceRecipientKey: ports.adopt,
  hasMarketplaceRecipientKey: ports.has, sealMarketplaceRecipientKey: ports.seal,
}));
vi.mock("@/lib/one-marketplace/service", () => ({ OneMarketplaceService: {
  registerRecipientKey: ports.register, getRecipientKeyBackup: ports.backup,
} }));
vi.mock("@/lib/desktop/runtime", () => ({ isDesktopRuntime: ports.desktop }));
const key = { keyId: "published-key", publicKeyJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" }, algorithm: "ECDH-P256-AES256-GCM" };
beforeEach(() => {
  vi.resetAllMocks();
  ports.key.mockResolvedValue(key);
  ports.register.mockResolvedValue({ userId: "requester", ...key });
});
afterEach(() => vi.useRealTimers());

it("accepts only an acknowledgement bound to this owner and exact public key", async () => {
  await expect(bootstrapCurrentUserMarketplaceRecipientKey({ userId: "requester", vaultOwnerToken: "owner-token", vaultKey: null })).resolves.toMatchObject(key);
  expect(ports.register).toHaveBeenCalledWith({ vaultOwnerToken: "owner-token", ...key, encryptedPrivateKey: undefined });
  ports.register.mockResolvedValue({ userId: "different-owner", ...key });
  await expect(bootstrapCurrentUserMarketplaceRecipientKey({ userId: "requester", vaultOwnerToken: "owner-token", vaultKey: null })).rejects.toThrow("could not be verified");
  ports.register.mockResolvedValue({ userId: "requester", ...key, publicKeyJwk: { ...key.publicKeyJwk, x: "different-key" } });
  await expect(bootstrapCurrentUserMarketplaceRecipientKey({ userId: "requester", vaultOwnerToken: "owner-token", vaultKey: null })).rejects.toThrow("could not be verified");
});

it("does not publish when custody changes during local key lookup", async () => {
  let active = true;
  ports.key.mockImplementation(async () => { active = false; return key; });
  await expect(bootstrapCurrentUserMarketplaceRecipientKey({ userId: "requester", vaultOwnerToken: "owner-token", vaultKey: null, isCurrent: () => active })).rejects.toThrow("Session changed");
  expect(ports.register).not.toHaveBeenCalled();
});

it("bounds stalled storage and retires publication when it resolves after timeout", async () => {
  vi.useFakeTimers();
  let resolveKey!: (value: typeof key) => void;
  ports.key.mockReturnValue(new Promise(resolve => { resolveKey = resolve; }));
  const result = bootstrapCurrentUserMarketplaceRecipientKey({ userId: "requester", vaultOwnerToken: "owner-token", vaultKey: null });
  const rejected = expect(result).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(15_000);
  await rejected;
  resolveKey(key);
  await Promise.resolve();
  expect(ports.register).not.toHaveBeenCalled();
});

const owner = { userId: "requester", vaultOwnerToken: "owner-token", vaultKey: "vault-key" };

it("seals this device's key for the account's other devices when none is shared yet", async () => {
  ports.backup.mockResolvedValue({ supported: true, backup: null });
  ports.seal.mockResolvedValue("sealed");
  await bootstrapCurrentUserMarketplaceRecipientKey(owner);
  expect(ports.register).toHaveBeenCalledWith({ vaultOwnerToken: "owner-token", ...key, encryptedPrivateKey: "sealed" });
});

it("takes over the shared key and leaves the active one in place", async () => {
  const backup = { userId: "requester", ...key, active: true };
  ports.backup.mockResolvedValue({ supported: true, backup });
  ports.adopt.mockResolvedValue(true);
  await expect(bootstrapCurrentUserMarketplaceRecipientKey(owner)).resolves.toBe(backup);
  expect(ports.register).not.toHaveBeenCalled();
  ports.backup.mockResolvedValue({ supported: true, backup: { ...backup, active: false } });
  await bootstrapCurrentUserMarketplaceRecipientKey(owner);
  expect(ports.register).toHaveBeenCalledOnce();
});

it("never replaces the active key when the shared one could not be checked", async () => {
  ports.backup.mockRejectedValue(new Error("offline"));
  await expect(bootstrapCurrentUserMarketplaceRecipientKey(owner)).rejects.toThrow("offline");
  ports.desktop.mockReturnValue(true);
  ports.backup.mockResolvedValue({ supported: false, backup: null });
  await expect(bootstrapCurrentUserMarketplaceRecipientKey(owner)).rejects.toThrow("isn't available on this computer");
  expect(ports.key).not.toHaveBeenCalled();
  expect(ports.register).not.toHaveBeenCalled();
});

it("recovers only the exact key an answer was sealed for", async () => {
  ports.has.mockResolvedValue(false);
  ports.adopt.mockResolvedValue(true);
  ports.backup.mockResolvedValue({ supported: true, backup: { ...key, active: true } });
  await expect(canReceiveWithMarketplaceKey({ ...owner, keyId: "another-key" })).resolves.toBe(false);
  expect(ports.adopt).not.toHaveBeenCalled();
  await expect(canReceiveWithMarketplaceKey({ ...owner, keyId: key.keyId })).resolves.toBe(true);
  expect(ports.register).not.toHaveBeenCalled();
});
