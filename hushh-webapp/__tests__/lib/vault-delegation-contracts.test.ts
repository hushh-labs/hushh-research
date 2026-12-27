import { afterEach, expect, it, vi } from "vitest";
import {
  delegationEnabled, isActiveLease, isDelegationRequest, isDurationMinutes, isHistoryEntry,
  type DelegationRequest,
} from "@/lib/vault-delegation/contracts";

const request: DelegationRequest = {
  ownerId: crypto.randomUUID(), requesterId: crypto.randomUUID(), connectionId: crypto.randomUUID(),
  credentialId: crypto.randomUUID(), requestId: crypto.randomUUID(), credentialName: "Travel portal",
  verifiedHandle: "@casey", maxUses: 1, purpose: "sign_in", origin: "https://travel.example",
};
afterEach(() => vi.unstubAllEnvs());

it("requires an explicit Dev build opt-in", () => {
  vi.stubEnv("NEXT_PUBLIC_VAULT_DELEGATION_ENABLED", "true");
  for (const lane of [undefined, "production", "stage_dark", "uat", "development", ""]) {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", lane);
    expect(delegationEnabled()).toBe(false);
  }
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "dev");
  expect(delegationEnabled()).toBe(true);
  for (const flag of [undefined, "", "false", "1", "TRUE"]) {
    vi.stubEnv("NEXT_PUBLIC_VAULT_DELEGATION_ENABLED", flag);
    expect(delegationEnabled()).toBe(false);
  }
});

it("limits the picker to whole minutes within the server ceiling", () => {
  for (const minutes of [1, 15, 60, 1440]) expect(isDurationMinutes(minutes)).toBe(true);
  for (const minutes of [-1, 0, 1.2, 1441, NaN, Infinity, true, "15"]) expect(isDurationMinutes(minutes)).toBe(false);
});

it("refuses spoofed subjects, ambiguous scopes and extra fields without evaluating them", () => {
  expect(isDelegationRequest(request)).toBe(true);
  const read = vi.fn();
  const withGetter = Object.defineProperty({ ...request }, "credentialName", { get: read });
  const extra = Object.defineProperty({ ...request }, "unexpected", { get: read });
  for (const value of [
    extra, withGetter, null, [], { ...request, requesterId: request.ownerId },
    { ...request, ownerId: "Casey" }, { ...request, connectionId: "" }, { ...request, verifiedHandle: "Casey" },
    { ...request, purpose: "any" }, { ...request, maxUses: 0 }, { ...request, maxUses: true },
    { ...request, credentialName: "Travel\nportal" }, { ...request, credentialName: "a\u202eb" },
    ...["http://travel.example", "https://user@travel.example", "https://travel.example/",
      "https://travel.example:443", "https://127.0.0.1", "https://*.example"]
      .map(origin => ({ ...request, origin })),
  ]) expect(isDelegationRequest(value)).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

it("keeps lease and owner history shapes separate from request decisions", () => {
  const at = 1_800_000_000;
  const lease = { ...request, leaseId: crypto.randomUUID(), expiresAt: at, usedCount: 0 };
  expect(isActiveLease(lease)).toBe(true);
  expect(isDelegationRequest(lease)).toBe(false);
  expect(isActiveLease({ ...lease, usedCount: 2 })).toBe(false);
  expect(isActiveLease({ ...lease, expiresAt: at * 1000 })).toBe(false);
  const event = { request, ownerId: request.ownerId, id: crypto.randomUUID(), event: "consumed", at, usedCount: 1 };
  expect(isHistoryEntry(event)).toBe(true);
  expect(isHistoryEntry({ ...event, ownerId: request.requesterId })).toBe(false);
  expect(isHistoryEntry({ ...event, usedCount: 0 })).toBe(false);
  expect(isHistoryEntry({ ...event, event: "emergency_revoked_all", usedCount: 0 })).toBe(false);
});
