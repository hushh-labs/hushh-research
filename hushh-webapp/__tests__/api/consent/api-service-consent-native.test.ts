import { beforeEach, describe, expect, it, vi } from "vitest";

const plugin = vi.hoisted(() => ({ approve: vi.fn(), deny: vi.fn(), revokeConsent: vi.fn() }));

vi.mock("@capacitor/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@capacitor/core")>()),
  Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios" },
}));
vi.mock("@/lib/capacitor", () => ({
  HushhVault: {},
  HushhAuth: {},
  HushhConsent: plugin,
  HushhNotifications: {},
}));
vi.mock("@/lib/capacitor/kai", () => ({
  Kai: {},
  PORTFOLIO_STREAM_EVENT: "portfolio_stream",
  KAI_STREAM_EVENT: "kai_stream",
}));
vi.mock("@/lib/services/auth-service", () => ({
  AuthService: { getIdToken: vi.fn(async () => "id-token"), getCurrentUser: vi.fn(() => null) },
}));

import { ApiService } from "@/lib/services/api-service";

const ids = { userId: "user_123", requestId: "req_1", vaultOwnerToken: "made-up-token" };
const rejection = (message: string, code?: string) => Object.assign(new Error(message), { code });

describe("consent decisions in the phone app", () => {
  beforeEach(() => vi.resetAllMocks());

  it("does not report a decline the phone says failed", async () => {
    // iPhone builds before this fix resolve every failed decline this way.
    plugin.deny.mockResolvedValue({ success: false });
    expect((await ApiService.denyPendingConsent(ids)).ok).toBe(false);
    plugin.deny.mockResolvedValue({ success: true });
    expect((await ApiService.denyPendingConsent(ids)).ok).toBe(true);
  });

  it("keeps the server's status and code when a stop is refused", async () => {
    plugin.revokeConsent.mockRejectedValue(
      rejection("Backend rejected revoke: HTTP Error: 404", "CONSENT_GRANT_NOT_FOUND"),
    );
    const response = await ApiService.revokeConsent({
      userId: ids.userId,
      scope: "attr.profile.city",
      requestId: ids.requestId,
      token: ids.vaultOwnerToken,
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "CONSENT_GRANT_NOT_FOUND" });
  });

  it("tells a refused allow from one whose answer was lost", async () => {
    plugin.approve.mockRejectedValueOnce(rejection("Backend rejected approval: HTTP Error: 409"));
    expect((await ApiService.approvePendingConsent(ids)).status).toBe(409);
    plugin.approve.mockRejectedValueOnce(rejection("Network request failed"));
    expect((await ApiService.approvePendingConsent(ids)).status).toBe(504);
  });
});
