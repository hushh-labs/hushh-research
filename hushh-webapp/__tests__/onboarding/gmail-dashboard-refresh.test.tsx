import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useCapabilitySetupStates } from "@/lib/onboarding/use-capability-setup-states";
import { useGmailConnectorStatus } from "@/lib/profile/gmail-connector-store";
import { ApiService } from "@/lib/services/api-service";

vi.mock("@/lib/firebase/auth-context", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/auth/session-owner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session-owner")>()),
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner" }),
  snapshotValidatedAuthSessionPrincipal: () => ({ ownerId: "owner", generation: 1 }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: true, getVaultKey: () => null, getVaultOwnerToken: () => null }),
}));
vi.mock("@/lib/consent/use-consent-pending-summary-count", () => ({ useConsentPendingSummaryCount: () => 0 }));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({
  PreVaultUserStateService: { bootstrapState: async () => ({ setupCapabilityIds: [], setupCapabilityDeclinedIds: [] }) },
}));
vi.mock("@/lib/services/capability-tour-service", () => ({ CapabilityTourService: { loadExploredIds: async () => [] } }));
vi.mock("@/lib/services/auth-service", () => ({ AuthService: { getIdToken: async () => "synthetic" } }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { apiFetch: vi.fn() } }));
vi.mock("@/lib/services/google-calendar-service", () => ({ GoogleCalendarService: { status: async () => null } }));
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: async () => false }));

it("updates the open Dashboard when Profile refresh finds that Gmail was revoked elsewhere", async () => {
  const fetch = vi.mocked(ApiService.apiFetch);
  fetch.mockResolvedValueOnce(Response.json({ connected: true, revoked: false }));
  const dashboard = renderHook(() => useCapabilitySetupStates({ enrichOauth: true }));
  await waitFor(() => expect(dashboard.result.current.byId.gmail.state).toBe("in-progress"));

  const profile = renderHook(() => useGmailConnectorStatus({ userId: "owner", idTokenProvider: async () => "synthetic" }));
  await waitFor(() => expect(profile.result.current.status?.connected).toBe(true));
  fetch.mockResolvedValueOnce(Response.json({ connected: false, revoked: true }));
  await act(async () => { await profile.result.current.refreshStatus({ force: true }); });
  expect(profile.result.current.status?.connected).toBe(false);
  await waitFor(() => expect(dashboard.result.current.byId.gmail.state).toBe("not-started"));
  expect(fetch).toHaveBeenCalledTimes(2);
});
