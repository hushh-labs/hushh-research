import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, test, vi } from "vitest";

const google = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "key", vaultOwnerToken: "token" }) }));
vi.mock("@/lib/vault/session-epoch", () => ({ snapshotVaultSessionEpoch: () => 1, isVaultSessionEpochCurrent: () => true }));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "owner", generation: 1 }),
  isValidatedAuthSessionOwnerCurrent: () => true,
}));
vi.mock("@/lib/cache/connector-status-cache", () => ({
  fetchPrivateGoogleConnectorStatuses: vi.fn(async () => ({ statuses: { gmail: "connected" }, readable: {}, managed: {} })),
  peekPrivateGoogleConnectorStatuses: () => undefined,
}));
vi.mock("@/lib/services/private-google-connections", async (original) => ({
  ...await original<typeof import("@/lib/services/private-google-connections")>(),
  privateGoogleAccounts: vi.fn(async () => []),
}));
vi.mock("@/lib/services/pod-background-config", async (original) => ({
  ...await original<typeof import("@/lib/services/pod-background-config")>(),
  readPodBackgroundConfig: vi.fn(async () => ({})),
}));
vi.mock("@/lib/one/google-native-connect", async (original) => ({
  ...await original<typeof import("@/lib/one/google-native-connect")>(),
  connectGoogleConnector: google.connect,
}));

import { usePrivateGoogleConnectorsModel } from "@/components/connections/private-google-connectors-panel";

beforeEach(() => google.connect.mockReset());

test("a refused second account offers Try again that adds an account again", async () => {
  google.connect.mockResolvedValueOnce({ ok: false, code: "SCOPE_NOT_GRANTED" }).mockResolvedValueOnce({ ok: true });
  const { result } = renderHook(() => usePrivateGoogleConnectorsModel({ open: true, visitKey: "gmail" }));
  await act(async () => { await result.current.addConnectorAccount("gmail"); });
  expect(result.current.message).toBe("Google did not grant access to Gmail. Try again and allow access.");
  expect(result.current.retrySignIn).toBeTypeOf("function");
  await act(async () => { result.current.retrySignIn?.(); });
  await waitFor(() => expect(google.connect).toHaveBeenCalledTimes(2));
  expect(google.connect.mock.calls[1]?.[1]).toMatchObject({ mailAccount: { mode: "add" } });
  await waitFor(() => expect(result.current.retrySignIn).toBeNull());
});

test("a phone handoff is not a failure and offers no retry", async () => {
  google.connect.mockResolvedValueOnce({ ok: false, handoff: { url: "https://example.com", code: "x" } });
  const { result } = renderHook(() => usePrivateGoogleConnectorsModel({ open: true, visitKey: "gmail" }));
  await act(async () => { await result.current.addConnectorAccount("gmail"); });
  expect(result.current.retrySignIn).toBeNull();
});
