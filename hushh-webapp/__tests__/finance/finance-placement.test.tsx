import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { prewarmKaiPlacement, useKaiPlacement } from "@/lib/finance/finance-placement";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const check = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("@/lib/services/private-agent-specialist-chat", () => ({ ownerContentIsPrivate: check }));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getPersonalAgentStatus: async () => { throw new Error("unavailable"); } },
}));

const owner = { firebaseUid: "owner", ownerId: "owner", accountGeneration: 0 };
beforeEach(() => {
  check.mockReset();
  publishValidatedAuthSessionPrincipal(owner);
});
afterEach(() => {
  cleanup();
  publishValidatedAuthSessionPrincipal(null);
});

it("joins the unlock read but never reuses a settled admission on a later open", async () => {
  let resolve!: (value: boolean) => void;
  check.mockReturnValueOnce(new Promise<boolean>((done) => { resolve = done; }));
  prewarmKaiPlacement();
  const first = renderHook(() => useKaiPlacement(owner));
  expect(first.result.current).toBe("checking");
  expect(check).toHaveBeenCalledTimes(1);
  await act(async () => resolve(false));
  expect(first.result.current).toBe("available");
  first.unmount();

  check.mockRejectedValueOnce(new Error("AGENT_PRIVATE_RUNTIME_REQUIRED"));
  const second = renderHook(() => useKaiPlacement(owner));
  expect(second.result.current).toBe("checking");
  await waitFor(() => expect(second.result.current).toBe("unverified"));
  expect(check).toHaveBeenCalledTimes(2);
});

it("removes available on unreadable retry and does not retain a closed fallback", async () => {
  check.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const view = renderHook((attempt: number) => useKaiPlacement(owner, attempt), { initialProps: 0 });
  await waitFor(() => expect(view.result.current).toBe("available"));
  view.rerender(1);
  expect(view.result.current).toBe("checking");
  await waitFor(() => expect(view.result.current).toBe("unverified"));
  view.rerender(2);
  await waitFor(() => expect(view.result.current).toBe("private"));
  view.rerender(3);
  expect(view.result.current).toBe("checking");
  await waitFor(() => expect(view.result.current).toBe("available"));
});

it("fences a late answer on session change and never prewarms a missing owner", async () => {
  let resolve!: (value: boolean) => void;
  check.mockReturnValueOnce(new Promise<boolean>((done) => { resolve = done; }))
    .mockRejectedValueOnce(new Error("offline"));
  const view = renderHook(() => useKaiPlacement(owner));
  act(() => advanceVaultSessionEpoch());
  await waitFor(() => expect(view.result.current).toBe("unverified"));
  await act(async () => resolve(false));
  expect(view.result.current).toBe("unverified");
  act(() => publishValidatedAuthSessionPrincipal(null));
  prewarmKaiPlacement();
  expect(view.result.current).toBe("checking");
  expect(check).toHaveBeenCalledTimes(2);
});
